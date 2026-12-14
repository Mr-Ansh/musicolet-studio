use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use rayon::prelude::*;
use tauri::{AppHandle, Emitter};
use walkdir::WalkDir;

use crate::db::{folder_dedup_key, is_path_under, make_track_id, Database};
use crate::library::tags::{
    extract_track_metadata_with_folder_cache, find_and_cache_folder_cover, has_embedded_lyrics,
};
use crate::models::{ScanProgressPayload, Track};

const AUDIO_EXTENSIONS: [&str; 8] = ["mp3", "flac", "wav", "ogg", "m4a", "aac", "aiff", "aif"];

static SCAN_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();

fn scan_lock() -> &'static Mutex<()> {
    SCAN_MUTEX.get_or_init(|| Mutex::new(()))
}

fn is_supported_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            let lower = ext.to_ascii_lowercase();
            AUDIO_EXTENSIONS.iter().any(|allowed| *allowed == lower)
        })
        .unwrap_or(false)
}

fn is_nonempty_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

fn gc_orphaned_covers(db: &Database, surviving_tracks: &[Track]) {
    let mut keep_names: HashSet<String> = HashSet::new();
    for track in surviving_tracks {
        if let Some(ref c) = track.cover_path {
            if let Some(name) = Path::new(c).file_name().and_then(|n| n.to_str()) {
                let key = if cfg!(target_os = "windows") {
                    name.to_ascii_lowercase()
                } else {
                    name.to_string()
                };
                keep_names.insert(key);
            }
        }
    }

    if let Ok(entries) = std::fs::read_dir(&db.covers_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.ends_with(".tmp") {
                continue;
            }
            let key = if cfg!(target_os = "windows") {
                name.to_ascii_lowercase()
            } else {
                name.to_string()
            };
            if !keep_names.contains(&key) {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

pub fn scan_library(app: &AppHandle, db: &Database) -> Result<Vec<Track>, String> {
    let _scan_guard = scan_lock()
        .lock()
        .map_err(|_| "Scan mutex poisoned".to_string())?;

    let folders = db.get_folders()?;
    let (online_folders, offline_folders): (Vec<String>, Vec<String>) = folders
        .into_iter()
        .partition(|f| Path::new(f).is_dir());

    let existing_tracks = db.get_all_tracks()?;
    let offline_preserved_ids: Vec<String> = existing_tracks
        .iter()
        .filter(|t| {
            let under_online = online_folders
                .iter()
                .any(|f| is_path_under(&t.file_path, f));
            let under_offline = offline_folders
                .iter()
                .any(|f| is_path_under(&t.file_path, f));
            !under_online && under_offline
        })
        .map(|t| t.id.clone())
        .collect();

    let existing_map: HashMap<String, Track> = existing_tracks
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect();

    let mut seen_paths = HashSet::new();
    let mut candidate_paths: Vec<PathBuf> = Vec::new();

    for folder in &online_folders {
        for entry in WalkDir::new(folder).follow_links(false).into_iter().flatten() {
            if entry.file_type().is_file() && is_supported_audio(entry.path()) {
                let key = folder_dedup_key(&entry.path().to_string_lossy());
                if seen_paths.insert(key) {
                    candidate_paths.push(entry.path().to_path_buf());
                }
            }
        }
    }

    let total = candidate_paths.len();
    let _ = app.emit(
        "library://scan-progress",
        ScanProgressPayload {
            scanned: 0,
            total,
            current_file: String::new(),
            done: false,
        },
    );

    let counter = AtomicUsize::new(0);
    let covers_dir = db.covers_dir.clone();
    let folder_cover_cache: Mutex<HashMap<PathBuf, Option<String>>> = Mutex::new(HashMap::new());

    let parsed_tracks: Vec<Track> = candidate_paths
        .par_iter()
        .filter_map(|path| {
            let id = make_track_id(path);
            let existing = existing_map.get(&id);

            let track = if let Some(prev) = existing {
                if let Ok(meta) = std::fs::metadata(path) {
                    let mtime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    let size = meta.len();
                    let cover_valid = prev
                        .cover_path
                        .as_ref()
                        .map(|c| is_nonempty_file(Path::new(c)))
                        .unwrap_or(true);

                    if mtime == prev.file_modified_at
                        && size == prev.file_size_bytes
                        && prev.channels.is_some()
                        && cover_valid
                    {
                        let mut reused = prev.clone();
                        let sidecar_exists = is_nonempty_file(&path.with_extension("lrc"))
                            || is_nonempty_file(&path.with_extension("ttml"));
                        reused.has_lyrics = if sidecar_exists {
                            true
                        } else if prev.has_lyrics {
                            has_embedded_lyrics(path)
                        } else {
                            false
                        };

                        if reused.cover_path.is_none() {
                            if let Some(parent) = path.parent() {
                                let parent_buf = parent.to_path_buf();
                                let cached_hit = {
                                    folder_cover_cache
                                        .lock()
                                        .ok()
                                        .and_then(|g| g.get(&parent_buf).cloned())
                                };
                                reused.cover_path = match cached_hit {
                                    Some(val) => val,
                                    None => {
                                        let found =
                                            find_and_cache_folder_cover(parent, &covers_dir);
                                        if let Ok(mut g) = folder_cover_cache.lock() {
                                            g.entry(parent_buf).or_insert_with(|| found.clone());
                                        }
                                        found
                                    }
                                };
                            }
                        }

                        Some(reused)
                    } else {
                        extract_track_metadata_with_folder_cache(
                            path,
                            &covers_dir,
                            Some(prev.added_at),
                            Some(&folder_cover_cache),
                        )
                        .map(|mut t| {
                            t.is_favorite = prev.is_favorite;
                            t.play_count = prev.play_count;
                            t.last_played_at = prev.last_played_at;
                            t
                        })
                    }
                } else {
                    None
                }
            } else {
                extract_track_metadata_with_folder_cache(
                    path,
                    &covers_dir,
                    None,
                    Some(&folder_cover_cache),
                )
            };

            let done_count = counter.fetch_add(1, Ordering::Relaxed) + 1;
            if done_count % 15 == 0 || done_count == total {
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                let _ = app.emit(
                    "library://scan-progress",
                    ScanProgressPayload {
                        scanned: done_count.min(total),
                        total,
                        current_file: name,
                        done: false,
                    },
                );
            }

            track
        })
        .collect();

    let mut valid_ids: HashSet<String> = parsed_tracks.iter().map(|t| t.id.clone()).collect();
    valid_ids.extend(offline_preserved_ids);
    let upsert_res = db.upsert_scanned_tracks(&parsed_tracks, &valid_ids);

    let _ = app.emit(
        "library://scan-progress",
        ScanProgressPayload {
            scanned: total,
            total,
            current_file: String::new(),
            done: true,
        },
    );

    upsert_res?;
    let all_tracks = db.get_all_tracks()?;
    gc_orphaned_covers(db, &all_tracks);
    Ok(all_tracks)
}
