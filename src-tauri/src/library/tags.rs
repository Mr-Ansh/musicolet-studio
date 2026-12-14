use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use chrono::Utc;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat};
use lofty::config::{ParseOptions, ParsingMode, WriteOptions};
use lofty::file::{AudioFile, FileType, TaggedFileExt};
use lofty::id3::v2::{
    Frame, FrameFlags, Id3v2Tag, SyncTextContentType, SynchronizedTextFrame, TimestampFormat,
};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::*;
use lofty::tag::items::Timestamp;
use lofty::tag::{ItemKey, Tag, TagType};

use crate::db::{make_track_id, normalize_path_str};
use crate::models::{TagUpdatePayload, Track};

static COVER_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

fn cover_lock() -> &'static Mutex<()> {
    COVER_WRITE_LOCK.get_or_init(|| Mutex::new(()))
}

fn has_alpha_transparency(img: &DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    img.to_rgba8().pixels().any(|p| p.0[3] < 255)
}

fn downscale_if_larger(img: DynamicImage, max_dim: u32) -> DynamicImage {
    if img.width() > max_dim || img.height() > max_dim {
        img.resize(max_dim, max_dim, FilterType::Lanczos3)
    } else {
        img
    }
}

fn encode_cover_image(img: &DynamicImage, max_dim: u32) -> Result<(Vec<u8>, ImageFormat, MimeType, &'static str), String> {
    let transparent = has_alpha_transparency(img);
    let resized = downscale_if_larger(img.clone(), max_dim);
    let mut encoded = Cursor::new(Vec::new());
    if transparent {
        resized
            .to_rgba8()
            .write_to(&mut encoded, ImageFormat::Png)
            .map_err(|e| format!("Failed encoding PNG cover image: {e}"))?;
        Ok((encoded.into_inner(), ImageFormat::Png, MimeType::Png, "png"))
    } else {
        resized
            .to_rgb8()
            .write_to(&mut encoded, ImageFormat::Jpeg)
            .map_err(|e| format!("Failed encoding JPEG cover image: {e}"))?;
        Ok((encoded.into_inner(), ImageFormat::Jpeg, MimeType::Jpeg, "jpg"))
    }
}

fn is_nonempty_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

pub fn cache_cover_bytes(bytes: &[u8], covers_dir: &Path) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    if fs::create_dir_all(covers_dir).is_err() {
        return None;
    }

    let hash = format!("{:x}", md5::compute(bytes));
    let out_png = covers_dir.join(format!("{hash}.png"));
    if is_nonempty_file(&out_png) {
        return Some(normalize_path_str(&out_png.to_string_lossy()));
    }
    let out_jpg = covers_dir.join(format!("{hash}.jpg"));
    if is_nonempty_file(&out_jpg) {
        return Some(normalize_path_str(&out_jpg.to_string_lossy()));
    }

    let img = image::load_from_memory(bytes).ok()?;
    let transparent = has_alpha_transparency(&img);
    let out_path = if transparent {
        out_png
    } else {
        out_jpg
    };

    let (encoded_bytes, _, _, _) = encode_cover_image(&img, 1024).ok()?;

    let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = covers_dir.join(format!("{hash}.{}.{seq}.tmp", std::process::id()));
    if fs::write(&tmp_path, &encoded_bytes).is_ok() {
        let _guard = cover_lock().lock();
        if !is_nonempty_file(&out_path) {
            if fs::rename(&tmp_path, &out_path).is_err() && !is_nonempty_file(&out_path) {
                let _ = fs::remove_file(&tmp_path);
                return None;
            }
        } else {
            let _ = fs::remove_file(&tmp_path);
        }
        if is_nonempty_file(&out_path) {
            return Some(normalize_path_str(&out_path.to_string_lossy()));
        }
    }
    let _ = fs::remove_file(&tmp_path);
    None
}

pub fn find_and_cache_folder_cover(folder: &Path, covers_dir: &Path) -> Option<String> {
    const PRIORITY_STEMS: [&str; 8] = [
        "cover",
        "folder",
        "front",
        "album",
        "artwork",
        "cover_front",
        "albumart",
        "thumb",
    ];
    const IMAGE_EXTS: [&str; 5] = ["jpg", "jpeg", "png", "webp", "bmp"];

    let entries = fs::read_dir(folder).ok()?;
    let mut matches: Vec<(usize, usize, String, std::path::PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(ext) = p.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        let ext_lower = ext.to_ascii_lowercase();
        let Some(ext_prio) = IMAGE_EXTS.iter().position(|&e| e == ext_lower) else {
            continue;
        };
        let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let stem_lower = stem.to_ascii_lowercase();
        let Some(stem_prio) = PRIORITY_STEMS.iter().position(|&s| s == stem_lower) else {
            continue;
        };
        let name_lower = p
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        matches.push((stem_prio, ext_prio, name_lower, p));
    }

    matches.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));

    for (_, _, _, path) in matches {
        if let Ok(bytes) = fs::read(&path) {
            if let Some(cached) = cache_cover_bytes(&bytes, covers_dir) {
                return Some(cached);
            }
        }
    }
    None
}

pub fn extract_embedded_lyrics_from_tagged(tagged: &lofty::file::TaggedFile) -> Option<String> {
    let from_tag = |tag: &Tag| -> Option<String> {
        tag.get_string(ItemKey::Lyrics)
            .or_else(|| tag.get_string(ItemKey::UnsyncLyrics))
            .map(str::to_string)
            .filter(|s| !s.trim().is_empty())
    };

    tagged
        .primary_tag()
        .and_then(from_tag)
        .or_else(|| tagged.tags().iter().find_map(from_tag))
}

fn format_lrc_ms_timestamp(ms: u32) -> String {
    let total_secs = ms / 1000;
    let mins = total_secs / 60;
    let secs = total_secs % 60;
    let millis = ms % 1000;
    format!("{mins:02}:{secs:02}.{millis:03}")
}

fn flush_sylt_line(chunks: &[(u32, String)], out: &mut Vec<String>) {
    let has_text = chunks.iter().any(|(_, text)| !text.is_empty());
    if !has_text {
        return;
    }
    let start_ms = chunks[0].0;
    if chunks.len() == 1 {
        out.push(format!(
            "[{}]{}",
            format_lrc_ms_timestamp(start_ms),
            chunks[0].1
        ));
        return;
    }
    let mut line = format!("[{}]", format_lrc_ms_timestamp(start_ms));
    for (ms, text) in chunks {
        line.push('<');
        line.push_str(&format_lrc_ms_timestamp(*ms));
        line.push('>');
        line.push_str(text);
    }
    out.push(line);
}

pub fn sylt_frame_to_lrc(frame: &SynchronizedTextFrame<'_>) -> Option<String> {
    if frame.timestamp_format != TimestampFormat::MS || frame.content.is_empty() {
        return None;
    }
    if !matches!(
        frame.content_type,
        SyncTextContentType::Lyrics
            | SyncTextContentType::TextTranscription
            | SyncTextContentType::Other
    ) {
        return None;
    }

    let has_newlines = frame
        .content
        .iter()
        .any(|(_, text)| text.contains('\n') || text.contains('\r'));

    let mut lines: Vec<String> = Vec::new();
    if !has_newlines {
        for (ms, text) in &frame.content {
            let trimmed = text.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                continue;
            }
            lines.push(format!("[{}]{}", format_lrc_ms_timestamp(*ms), trimmed));
        }
    } else {
        let mut current_line: Vec<(u32, String)> = Vec::new();
        for (ms, raw_text) in &frame.content {
            let norm = raw_text.replace("\r\n", "\n").replace('\r', "\n");
            let mut parts = norm.split('\n').peekable();
            while let Some(part) = parts.next() {
                if !part.is_empty() {
                    current_line.push((*ms, part.to_string()));
                } else if parts.peek().is_some() && !current_line.is_empty() {
                    // Explicit end timestamp preceding line break (e.g. (end_ms, "\n"))
                    if current_line.last().is_some_and(|(_, t)| !t.is_empty()) {
                        current_line.push((*ms, String::new()));
                    }
                }
                if parts.peek().is_some() {
                    flush_sylt_line(&current_line, &mut lines);
                    current_line.clear();
                }
            }
        }
        flush_sylt_line(&current_line, &mut lines);
    }

    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

fn extract_sylt_from_id3v2_tag(id3v2: &Id3v2Tag) -> Option<String> {
    let mut fallback: Option<String> = None;
    for frame in id3v2 {
        if frame.id_str() == "SYLT" {
            if let Frame::Binary(bin) = frame {
                if let Ok(parsed) = SynchronizedTextFrame::parse(
                    &bin.data,
                    ParsingMode::BestAttempt,
                    FrameFlags::default(),
                ) {
                    if let Some(lrc) = sylt_frame_to_lrc(&parsed) {
                        if parsed.content_type == SyncTextContentType::Lyrics {
                            return Some(lrc);
                        }
                        if fallback.is_none() {
                            fallback = Some(lrc);
                        }
                    }
                }
            }
        }
    }
    fallback
}

pub fn extract_synced_lyrics_from_file(path: &Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let probe = lofty::probe::Probe::new(&mut reader).guess_file_type().ok()?;
    let file_type = probe.file_type()?;
    let mut reader = probe.into_inner();
    let opts = ParseOptions::new();

    match file_type {
        FileType::Mpeg => lofty::mpeg::MpegFile::read_from(&mut reader, opts)
            .ok()
            .and_then(|f| f.id3v2().and_then(extract_sylt_from_id3v2_tag)),
        FileType::Aac => lofty::aac::AacFile::read_from(&mut reader, opts)
            .ok()
            .and_then(|f| f.id3v2().and_then(extract_sylt_from_id3v2_tag)),
        FileType::Flac => lofty::flac::FlacFile::read_from(&mut reader, opts)
            .ok()
            .and_then(|f| f.id3v2().and_then(extract_sylt_from_id3v2_tag)),
        FileType::Wav => lofty::iff::wav::WavFile::read_from(&mut reader, opts)
            .ok()
            .and_then(|f| f.id3v2().and_then(extract_sylt_from_id3v2_tag)),
        FileType::Aiff => lofty::iff::aiff::AiffFile::read_from(&mut reader, opts)
            .ok()
            .and_then(|f| f.id3v2().and_then(extract_sylt_from_id3v2_tag)),
        FileType::Ape => lofty::ape::ApeFile::read_from(&mut reader, opts)
            .ok()
            .and_then(|f| f.id3v2().and_then(extract_sylt_from_id3v2_tag)),
        _ => None,
    }
}

pub fn has_embedded_lyrics(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    if extract_synced_lyrics_from_file(path).is_some() {
        return true;
    }
    lofty::read_from_path(path)
        .ok()
        .and_then(|tagged| extract_embedded_lyrics_from_tagged(&tagged))
        .is_some()
}

fn parse_year_from_str(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let digits: String = trimmed
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit())
        .take(4)
        .collect();
    if digits.len() == 4 {
        if let Ok(y) = digits.parse::<u32>() {
            if (1..=9999).contains(&y) {
                return Some(y);
            }
        }
    }
    None
}

fn extract_year_from_tag(tag: &Tag) -> Option<u32> {
    if let Some(d) = tag.date() {
        if d.year > 0 && d.year <= 9999 {
            return Some(u32::from(d.year));
        }
    }
    for key in [
        ItemKey::Year,
        ItemKey::RecordingDate,
        ItemKey::OriginalReleaseDate,
        ItemKey::ReleaseDate,
    ] {
        if let Some(val) = tag.get_string(key) {
            if let Some(y) = parse_year_from_str(val) {
                return Some(y);
            }
        }
    }
    None
}

fn extract_track_num_from_tag(tag: &Tag) -> Option<u32> {
    tag.track().or_else(|| {
        tag.get_string(ItemKey::TrackNumber)
            .and_then(|s| s.split('/').next())
            .and_then(|s| s.trim().parse::<u32>().ok())
    })
}

fn extract_disc_num_from_tag(tag: &Tag) -> Option<u32> {
    tag.disk().or_else(|| {
        tag.get_string(ItemKey::DiscNumber)
            .and_then(|s| s.split('/').next())
            .and_then(|s| s.trim().parse::<u32>().ok())
    })
}

fn parse_replay_gain_db_str(raw: &str) -> Option<f32> {
    let token = raw.trim().split_whitespace().next()?;
    let val = token.parse::<f32>().ok()?;
    if val.is_finite() {
        Some(val.clamp(-24.0, 18.0))
    } else {
        None
    }
}

fn extract_replay_gain_db_from_tag(tag: &Tag) -> Option<f32> {
    for key in [ItemKey::ReplayGainTrackGain, ItemKey::ReplayGainAlbumGain] {
        if let Some(val) = tag.get_string(key).and_then(parse_replay_gain_db_str) {
            return Some(val);
        }
    }
    None
}

fn cache_first_valid_picture(tag: &Tag, covers_dir: &Path) -> Option<String> {
    if let Some(front) = tag.get_picture_type(PictureType::CoverFront) {
        if let Some(cached) = cache_cover_bytes(front.data(), covers_dir) {
            return Some(cached);
        }
    }
    for pic in tag.pictures() {
        if let Some(cached) = cache_cover_bytes(pic.data(), covers_dir) {
            return Some(cached);
        }
    }
    None
}

pub fn extract_track_metadata(
    path: &Path,
    covers_dir: &Path,
    existing_added_at: Option<i64>,
) -> Option<Track> {
    extract_track_metadata_with_folder_cache(path, covers_dir, existing_added_at, None)
}

pub fn extract_track_metadata_with_folder_cache(
    path: &Path,
    covers_dir: &Path,
    existing_added_at: Option<i64>,
    folder_cover_cache: Option<&Mutex<HashMap<PathBuf, Option<String>>>>,
) -> Option<Track> {
    let meta = fs::metadata(path).ok()?;
    let file_size_bytes = meta.len();
    let file_modified_at = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let file_path = normalize_path_str(&path.to_string_lossy());
    let folder_path = path
        .parent()
        .map(|p| normalize_path_str(&p.to_string_lossy()))
        .unwrap_or_default();
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "Unknown".to_string());
    let fallback_title = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| file_name.clone());
    let format = path
        .extension()
        .map(|e| e.to_string_lossy().to_uppercase())
        .unwrap_or_else(|| "AUDIO".to_string());

    let id = make_track_id(path);
    let added_at = existing_added_at.unwrap_or_else(|| Utc::now().timestamp());

    let mut title = fallback_title;
    let mut artist = "Unknown Artist".to_string();
    let mut album = "Unknown Album".to_string();
    let mut album_artist = String::new();
    let mut genre = "Unknown".to_string();
    let mut year: Option<u32> = None;
    let mut track_number: Option<u32> = None;
    let mut duration_sec = 0.0;
    let mut bitrate_kbps: Option<u32> = None;
    let mut sample_rate: Option<u32> = None;
    let mut disc_number: Option<u32> = None;
    let mut bit_depth: Option<u32> = None;
    let mut channels: Option<u16> = None;
    let mut replay_gain_db: Option<f32> = None;
    let mut cover_path: Option<String> = None;
    let mut has_embedded_lyrics_flag = false;

    if let Ok(tagged_file) = lofty::read_from_path(path) {
        let props = tagged_file.properties();
        let dur = props.duration().as_secs_f64();
        duration_sec = if dur.is_finite() { dur.max(0.0) } else { 0.0 };
        bitrate_kbps = props.audio_bitrate().or_else(|| props.overall_bitrate());
        sample_rate = props.sample_rate();
        bit_depth = props.bit_depth().map(u32::from);
        channels = props.channels().map(u16::from);

        let tag_opt = tagged_file.primary_tag().or_else(|| tagged_file.first_tag());
        if let Some(tag) = tag_opt {
            if let Some(t) = tag.title() {
                let s = t.trim();
                if !s.is_empty() {
                    title = s.to_string();
                }
            }
            if let Some(a) = tag.artist() {
                let s = a.trim();
                if !s.is_empty() {
                    artist = s.to_string();
                }
            }
            if let Some(al) = tag.album() {
                let s = al.trim();
                if !s.is_empty() {
                    album = s.to_string();
                }
            }
            if let Some(aa) = tag.get_string(ItemKey::AlbumArtist) {
                album_artist = aa.trim().to_string();
            }
            if let Some(g) = tag.genre() {
                let s = g.trim();
                if !s.is_empty() {
                    genre = s.to_string();
                }
            }
            year = extract_year_from_tag(tag);
            track_number = extract_track_num_from_tag(tag);
            disc_number = extract_disc_num_from_tag(tag);
            replay_gain_db = extract_replay_gain_db_from_tag(tag);
            cover_path = cache_first_valid_picture(tag, covers_dir);
        }

        if disc_number.is_none() || replay_gain_db.is_none() {
            for t in tagged_file.tags() {
                if disc_number.is_none() {
                    disc_number = extract_disc_num_from_tag(t);
                }
                if replay_gain_db.is_none() {
                    replay_gain_db = extract_replay_gain_db_from_tag(t);
                }
            }
        }

        if cover_path.is_none() {
            for t in tagged_file.tags() {
                if let Some(cached) = cache_first_valid_picture(t, covers_dir) {
                    cover_path = Some(cached);
                    break;
                }
            }
        }

        has_embedded_lyrics_flag = extract_embedded_lyrics_from_tagged(&tagged_file).is_some()
            || (tagged_file.tag(TagType::Id3v2).is_some()
                && extract_synced_lyrics_from_file(path).is_some());
    }

    if album_artist.is_empty() {
        album_artist = artist.clone();
    }

    if cover_path.is_none() {
        if let Some(parent) = path.parent() {
            if let Some(cache_mutex) = folder_cover_cache {
                let parent_buf = parent.to_path_buf();
                let cached_hit = cache_mutex
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&parent_buf).cloned());
                cover_path = match cached_hit {
                    Some(val) => val,
                    None => {
                        let found = find_and_cache_folder_cover(parent, covers_dir);
                        if let Ok(mut g) = cache_mutex.lock() {
                            g.entry(parent_buf).or_insert_with(|| found.clone());
                        }
                        found
                    }
                };
            } else {
                cover_path = find_and_cache_folder_cover(parent, covers_dir);
            }
        }
    }

    let lrc_exists = is_nonempty_file(&path.with_extension("lrc"))
        || is_nonempty_file(&path.with_extension("ttml"));
    let has_lyrics = lrc_exists || has_embedded_lyrics_flag;

    Some(Track {
        id,
        file_path,
        folder_path,
        file_name,
        title,
        artist,
        album,
        album_artist,
        genre,
        year,
        track_number,
        duration_sec,
        bitrate_kbps,
        sample_rate,
        disc_number,
        bit_depth,
        channels,
        replay_gain_db,
        format,
        cover_path,
        has_lyrics,
        is_favorite: false,
        play_count: 0,
        last_played_at: None,
        added_at,
        file_modified_at,
        file_size_bytes,
    })
}

pub fn write_track_tags(
    track: &Track,
    payload: &TagUpdatePayload,
    covers_dir: &Path,
) -> Result<Track, String> {
    let path = Path::new(&track.file_path);
    if !path.is_file() {
        return Err("Audio file does not exist on disk".to_string());
    }

    let mut tagged_file =
        lofty::read_from_path(path).map_err(|e| format!("Failed reading audio tags: {e}"))?;

    let primary_type = tagged_file.primary_tag_type();
    if !tagged_file.tag_support(primary_type).is_writable() {
        return Err("Audio format does not support writable tags".to_string());
    }
    if tagged_file.tag(primary_type).is_none() {
        tagged_file.insert_tag(Tag::new(primary_type));
    }

    let title = payload.title.trim().to_string();
    let artist = payload.artist.trim().to_string();
    let album = payload.album.trim().to_string();
    let album_artist = payload.album_artist.trim().to_string();
    let genre = payload.genre.trim().to_string();
    let valid_year = payload.year.filter(|&y| (1..=9999).contains(&y));
    let valid_track_num = payload.track_number.filter(|&n| n > 0);

    let new_cover_file = payload
        .new_cover_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut updated_cover_path = track.cover_path.clone();
    let mut prepared_cover: Option<(Vec<u8>, MimeType)> = None;

    if payload.remove_cover {
        updated_cover_path = None;
    } else if let Some(cover_file) = new_cover_file {
        let raw_bytes = fs::read(cover_file)
            .map_err(|e| format!("Failed reading selected cover image: {e}"))?;
        let img = image::load_from_memory(&raw_bytes)
            .map_err(|e| format!("Unsupported cover image format: {e}"))?;
        let (encoded_bytes, _, mime, _) = encode_cover_image(&img, 1024)?;
        let cached_path = cache_cover_bytes(&encoded_bytes, covers_dir)
            .ok_or_else(|| "Failed caching cover image".to_string())?;
        updated_cover_path = Some(cached_path);
        prepared_cover = Some((encoded_bytes, mime));
    }

    if payload.remove_cover || prepared_cover.is_some() {
        let writable_types: Vec<_> = tagged_file
            .tags()
            .iter()
            .map(|t| t.tag_type())
            .filter(|tt| tagged_file.tag_support(*tt).is_writable())
            .collect();
        for tt in writable_types {
            if let Some(t) = tagged_file.tag_mut(tt) {
                while t.picture_count() > 0 {
                    let _ = t.remove_picture(0);
                }
            }
        }
    }

    {
        let tag = tagged_file
            .tag_mut(primary_type)
            .ok_or_else(|| "Audio format does not support writable tags".to_string())?;

        if title.is_empty() {
            tag.remove_title();
        } else {
            tag.set_title(title.clone());
        }

        if artist.is_empty() {
            tag.remove_artist();
        } else {
            tag.set_artist(artist.clone());
        }

        if album.is_empty() {
            tag.remove_album();
        } else {
            tag.set_album(album.clone());
        }

        if album_artist.is_empty() {
            tag.remove_key(ItemKey::AlbumArtist);
        } else {
            tag.insert_text(ItemKey::AlbumArtist, album_artist.clone());
        }

        if genre.is_empty() {
            tag.remove_genre();
        } else {
            tag.set_genre(genre.clone());
        }

        if let Some(y) = valid_year {
            tag.set_date(Timestamp {
                year: y as u16,
                ..Default::default()
            });
        } else {
            tag.remove_date();
        }

        if let Some(tn) = valid_track_num {
            tag.set_track(tn);
        } else {
            tag.remove_track();
        }

        if let Some((pic_bytes, mime)) = prepared_cover {
            let pic = Picture::unchecked(pic_bytes)
                .pic_type(PictureType::CoverFront)
                .mime_type(mime)
                .build();
            tag.push_picture(pic);
        }
    }

    tagged_file
        .save_to_path(path, WriteOptions::default())
        .map_err(|e| format!("Failed saving tags to audio file: {e}"))?;

    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    let file_size_bytes = meta.len();
    let file_modified_at = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(track.file_modified_at);

    let fallback_title = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| track.file_name.clone());

    let mut next_track = track.clone();
    next_track.title = if title.is_empty() {
        fallback_title
    } else {
        title
    };
    next_track.artist = if artist.is_empty() {
        "Unknown Artist".to_string()
    } else {
        artist
    };
    next_track.album = if album.is_empty() {
        "Unknown Album".to_string()
    } else {
        album
    };
    next_track.album_artist = if album_artist.is_empty() {
        next_track.artist.clone()
    } else {
        album_artist
    };
    next_track.genre = if genre.is_empty() {
        "Unknown".to_string()
    } else {
        genre
    };
    next_track.year = valid_year;
    next_track.track_number = valid_track_num;
    next_track.cover_path = updated_cover_path;
    next_track.file_modified_at = file_modified_at;
    next_track.file_size_bytes = file_size_bytes;

    Ok(next_track)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir =
                std::env::temp_dir().join(format!("musicolet_tags_test_{label}_{nanos}_{seq}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn make_png_bytes(transparent: bool) -> Vec<u8> {
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_fn(16, 16, |x, _| {
            if transparent && x < 8 {
                Rgba([255, 0, 0, 0])
            } else {
                Rgba([20, 140, 220, 255])
            }
        });
        let mut buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img)
            .write_to(&mut buf, ImageFormat::Png)
            .unwrap();
        buf.into_inner()
    }

    fn make_webp_bytes(transparent: bool) -> Vec<u8> {
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_fn(16, 16, |x, _| {
            if transparent && x < 8 {
                Rgba([0, 255, 0, 0])
            } else {
                Rgba([200, 60, 90, 255])
            }
        });
        let mut buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img)
            .write_to(&mut buf, ImageFormat::WebP)
            .unwrap();
        buf.into_inner()
    }

    fn write_minimal_wav(path: &Path) {
        let sample_rate: u32 = 44100;
        let channels: u16 = 1;
        let bits_per_sample: u16 = 16;
        let data_bytes: u32 = 4;
        let byte_rate = sample_rate * u32::from(channels) * u32::from(bits_per_sample / 8);
        let block_align = channels * (bits_per_sample / 8);
        let riff_size = 36 + data_bytes;

        let mut wav = Vec::with_capacity(48);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&riff_size.to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&channels.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&byte_rate.to_le_bytes());
        wav.extend_from_slice(&block_align.to_le_bytes());
        wav.extend_from_slice(&bits_per_sample.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        wav.extend_from_slice(&[0u8; 4]);
        fs::write(path, wav).unwrap();
    }

    #[test]
    fn cover_cache_preserves_png_and_webp_transparency_and_caches_opaque_as_jpeg() {
        let dir = TempDirGuard::new("cover_alpha");
        let covers_dir = dir.0.join("covers");

        let png_alpha = make_png_bytes(true);
        let cached_png = cache_cover_bytes(&png_alpha, &covers_dir).expect("png alpha cached");
        assert!(cached_png.ends_with(".png"));
        let decoded_png = image::open(&cached_png).unwrap();
        assert!(has_alpha_transparency(&decoded_png));

        let webp_alpha = make_webp_bytes(true);
        let cached_webp = cache_cover_bytes(&webp_alpha, &covers_dir).expect("webp alpha cached");
        assert!(cached_webp.ends_with(".png"));
        let decoded_webp = image::open(&cached_webp).unwrap();
        assert!(has_alpha_transparency(&decoded_webp));

        let opaque_png = make_png_bytes(false);
        let cached_jpg = cache_cover_bytes(&opaque_png, &covers_dir).expect("opaque cached");
        assert!(cached_jpg.ends_with(".jpg"));

        assert!(cache_cover_bytes(&[], &covers_dir).is_none());
        assert!(cache_cover_bytes(b"not-an-image", &covers_dir).is_none());
    }

    #[test]
    fn folder_cover_fallback_skips_corrupt_and_supports_webp() {
        let dir = TempDirGuard::new("folder_art");
        let album_dir = dir.0.join("album");
        let covers_dir = dir.0.join("covers");
        fs::create_dir_all(&album_dir).unwrap();

        // Corrupt cover.jpg should not block fallback to Folder.webp
        fs::write(album_dir.join("cover.jpg"), b"corrupt bytes").unwrap();
        fs::write(album_dir.join("Folder.webp"), make_webp_bytes(false)).unwrap();

        let cached = find_and_cache_folder_cover(&album_dir, &covers_dir);
        assert!(cached.is_some());
        assert!(Path::new(&cached.unwrap()).is_file());
    }

    #[test]
    fn wav_tag_roundtrip_writes_and_reads_tags_cover_and_uslt_lyrics() {
        let dir = TempDirGuard::new("wav_roundtrip");
        let wav_path = dir.0.join("01 Test Song.wav");
        let covers_dir = dir.0.join("covers");
        let cover_src_path = dir.0.join("art.png");
        write_minimal_wav(&wav_path);
        fs::write(&cover_src_path, make_png_bytes(true)).unwrap();

        let initial = extract_track_metadata(&wav_path, &covers_dir, None).unwrap();
        assert_eq!(initial.title, "01 Test Song");

        let payload = TagUpdatePayload {
            track_id: initial.id.clone(),
            title: "Midnight Echo".to_string(),
            artist: "Studio Artist".to_string(),
            album: "Studio Album".to_string(),
            album_artist: "Various".to_string(),
            genre: "Electronic".to_string(),
            year: Some(2025),
            track_number: Some(3),
            new_cover_path: Some(cover_src_path.to_string_lossy().to_string()),
            remove_cover: false,
        };

        let updated = write_track_tags(&initial, &payload, &covers_dir).unwrap();
        assert_eq!(updated.title, "Midnight Echo");
        assert!(updated.cover_path.as_deref().unwrap().ends_with(".png"));

        // Re-read from disk
        let reread = extract_track_metadata(&wav_path, &covers_dir, Some(initial.added_at)).unwrap();
        assert_eq!(reread.title, "Midnight Echo");
        assert_eq!(reread.artist, "Studio Artist");
        assert_eq!(reread.album, "Studio Album");
        assert_eq!(reread.album_artist, "Various");
        assert_eq!(reread.genre, "Electronic");
        assert_eq!(reread.year, Some(2025));
        assert_eq!(reread.track_number, Some(3));
        assert!(reread.cover_path.is_some());

        // Clear title & remove cover -> title should fall back to file stem (without .wav)
        let clear_payload = TagUpdatePayload {
            track_id: reread.id.clone(),
            title: "".to_string(),
            artist: "Studio Artist".to_string(),
            album: "Studio Album".to_string(),
            album_artist: "".to_string(),
            genre: "".to_string(),
            year: Some(10000),
            track_number: None,
            new_cover_path: None,
            remove_cover: true,
        };
        let cleared = write_track_tags(&reread, &clear_payload, &covers_dir).unwrap();
        assert_eq!(cleared.title, "01 Test Song");
        assert_eq!(cleared.year, None);
        assert_eq!(cleared.cover_path, None);

        // Write USLT lyrics to ID3v2 tag and verify has_embedded_lyrics detects it
        let mut tf = lofty::read_from_path(&wav_path).unwrap();
        let tag = tf.primary_tag_mut().unwrap();
        tag.insert_text(ItemKey::UnsyncLyrics, "[00:01.00]Hello ID3v2".to_string());
        tf.save_to_path(&wav_path, WriteOptions::default()).unwrap();

        assert!(has_embedded_lyrics(&wav_path));
        let with_lyr = extract_track_metadata(&wav_path, &covers_dir, None).unwrap();
        assert!(with_lyr.has_lyrics);
    }

    #[test]
    fn converts_id3v2_sylt_line_and_word_frames_to_lrc() {
        use lofty::id3::v2::{BinaryFrame, FrameId};
        use lofty::TextEncoding;
        use std::borrow::Cow;

        let line_sylt = SynchronizedTextFrame::new(
            TextEncoding::UTF8,
            *b"eng",
            TimestampFormat::MS,
            SyncTextContentType::Lyrics,
            None,
            vec![
                (1250, "First line\n".to_string()),
                (4500, "Second line\n".to_string()),
            ],
        );
        let lrc_lines = sylt_frame_to_lrc(&line_sylt).unwrap();
        assert_eq!(lrc_lines, "[00:01.250]First line\n[00:04.500]Second line");

        let word_sylt = SynchronizedTextFrame::new(
            TextEncoding::UTF8,
            *b"eng",
            TimestampFormat::MS,
            SyncTextContentType::Lyrics,
            None,
            vec![
                (10000, "Hel".to_string()),
                (10350, "lo ".to_string()),
                (10600, "world\n".to_string()),
                (12400, "".to_string()),
            ],
        );
        let bytes = word_sylt.as_bytes(WriteOptions::default()).unwrap();
        let mut id3 = Id3v2Tag::new();
        id3.insert(Frame::Binary(BinaryFrame::new(
            FrameId::Valid(Cow::Borrowed("SYLT")),
            bytes,
        )));
        let parsed = extract_sylt_from_id3v2_tag(&id3).unwrap();
        assert_eq!(
            parsed,
            "[00:10.000]<00:10.000>Hel<00:10.350>lo <00:10.600>world"
        );
    }
}
