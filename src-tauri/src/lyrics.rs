use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use encoding_rs::{EUC_KR, GBK, SHIFT_JIS, WINDOWS_1252};
use quick_xml::events::Event;
use quick_xml::Reader;

use crate::db::normalize_path_str;
use crate::library::tags::{extract_embedded_lyrics_from_tagged, extract_synced_lyrics_from_file};
use crate::models::{LyricLine, LyricWord, LyricsData};

static LRC_SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

fn strip_bom_and_norm_start(s: String) -> String {
    s.trim_start_matches('\u{feff}').to_string()
}

fn contains_kana(s: &str) -> bool {
    s.chars()
        .any(|c| ('\u{3040}'..='\u{30FF}').contains(&c) || ('\u{FF65}'..='\u{FF9F}').contains(&c))
}

fn contains_hangul(s: &str) -> bool {
    s.chars().any(|c| ('\u{AC00}'..='\u{D7AF}').contains(&c))
}

fn contains_cjk_ideograph(s: &str) -> bool {
    s.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c))
}

fn detect_encoding_hint(bytes: &[u8]) -> Option<&'static encoding_rs::Encoding> {
    let prefix_len = bytes.len().min(512);
    let ascii_prefix: String = bytes[..prefix_len]
        .iter()
        .map(|&b| if b < 0x80 { b as char } else { ' ' })
        .collect();
    let lower = ascii_prefix.to_ascii_lowercase();
    let idx = lower.find("[encoding:")?;
    let rest = &lower[idx + 10..];
    let end = rest.find(']')?;
    let tag = rest[..end].trim();
    if tag.contains("shift") || tag.contains("sjis") || tag.contains("cp932") {
        Some(SHIFT_JIS)
    } else if tag.contains("gbk") || tag.contains("gb2312") || tag.contains("gb18030") {
        Some(GBK)
    } else if tag.contains("euc-kr") || tag.contains("cp949") || tag.contains("uhc") {
        Some(EUC_KR)
    } else if tag.contains("1252") || tag.contains("latin") || tag.contains("iso-8859-1") {
        Some(WINDOWS_1252)
    } else {
        None
    }
}

fn decode_lyrics_bytes(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return strip_bom_and_norm_start(String::from_utf8_lossy(&bytes[3..]).to_string());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let mut units = Vec::with_capacity(bytes.len() / 2);
        for chunk in bytes[2..].chunks_exact(2) {
            units.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        return strip_bom_and_norm_start(String::from_utf16_lossy(&units));
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let mut units = Vec::with_capacity(bytes.len() / 2);
        for chunk in bytes[2..].chunks_exact(2) {
            units.push(u16::from_be_bytes([chunk[0], chunk[1]]));
        }
        return strip_bom_and_norm_start(String::from_utf16_lossy(&units));
    }
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return strip_bom_and_norm_start(utf8.to_string());
    }

    if let Some(hint) = detect_encoding_hint(bytes) {
        if let Some(decoded) = hint.decode_without_bom_handling_and_without_replacement(bytes) {
            return strip_bom_and_norm_start(decoded.into_owned());
        }
        let (decoded, _) = hint.decode_without_bom_handling(bytes);
        return strip_bom_and_norm_start(decoded.into_owned());
    }

    let mut cjk_high_pairs = 0usize;
    let mut latin_word_pairs = 0usize;
    for w in bytes.windows(2) {
        if w[0] >= 0x81 && w[1] >= 0x80 {
            cjk_high_pairs += 1;
        }
        if w[0] >= 0xC0 && w[1].is_ascii_alphabetic() {
            latin_word_pairs += 1;
        }
    }

    if let Some(decoded) = SHIFT_JIS.decode_without_bom_handling_and_without_replacement(bytes) {
        if contains_kana(&decoded)
            || (cjk_high_pairs > latin_word_pairs && contains_cjk_ideograph(&decoded))
        {
            return strip_bom_and_norm_start(decoded.into_owned());
        }
    }

    if let Some(decoded) = EUC_KR.decode_without_bom_handling_and_without_replacement(bytes) {
        if contains_hangul(&decoded) {
            return strip_bom_and_norm_start(decoded.into_owned());
        }
    }

    if let Some(decoded) = GBK.decode_without_bom_handling_and_without_replacement(bytes) {
        if cjk_high_pairs > latin_word_pairs && contains_cjk_ideograph(&decoded) {
            return strip_bom_and_norm_start(decoded.into_owned());
        }
    }

    if let Some(decoded) = WINDOWS_1252.decode_without_bom_handling_and_without_replacement(bytes) {
        return strip_bom_and_norm_start(decoded.into_owned());
    }

    for enc in [SHIFT_JIS, GBK, EUC_KR] {
        if let Some(decoded) = enc.decode_without_bom_handling_and_without_replacement(bytes) {
            return strip_bom_and_norm_start(decoded.into_owned());
        }
    }

    let (decoded, _) = WINDOWS_1252.decode_without_bom_handling(bytes);
    strip_bom_and_norm_start(decoded.into_owned())
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).ok().and_then(|m| m.modified().ok())
}

fn lyrics_richness_score(lines: &[LyricLine], is_synced: bool) -> u8 {
    if lines.is_empty() {
        return 0;
    }
    if lines.iter().any(|l| !l.words.is_empty()) {
        return 3;
    }
    if is_synced {
        2
    } else {
        1
    }
}

fn parse_lyrics_auto(raw: &str) -> (Vec<LyricLine>, bool) {
    let trimmed = raw.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with('<') && (trimmed.contains("<tt") || trimmed.contains("<tt:")) {
        let (lines, synced) = parse_ttml_content(raw);
        if !lines.is_empty() {
            return (lines, synced);
        }
    }
    parse_lrc_content(raw)
}

pub fn get_lyrics(track_id: &str, audio_file_path: &str) -> Result<LyricsData, String> {
    let audio_path = Path::new(audio_file_path);
    let ttml_path = audio_path.with_extension("ttml");
    let lrc_path = audio_path.with_extension("lrc");
    let lrc_path_str = normalize_path_str(&lrc_path.to_string_lossy());

    let ttml_raw = if ttml_path.is_file() {
        let bytes = fs::read(&ttml_path).map_err(|e| format!("Failed reading .ttml file: {e}"))?;
        let raw = decode_lyrics_bytes(&bytes);
        (!raw.trim().is_empty()).then_some(raw)
    } else {
        None
    };

    let lrc_raw = if lrc_path.is_file() {
        let bytes = fs::read(&lrc_path).map_err(|e| format!("Failed reading .lrc file: {e}"))?;
        let raw = decode_lyrics_bytes(&bytes);
        (!raw.trim().is_empty()).then_some(raw)
    } else {
        None
    };

    // Prefer .ttml sidecar over .lrc unless .lrc was modified strictly more recently (e.g. user edit).
    let prefer_lrc_over_ttml = match (&lrc_raw, &ttml_raw) {
        (Some(_), Some(_)) => matches!(
            (file_mtime(&lrc_path), file_mtime(&ttml_path)),
            (Some(lm), Some(tm)) if lm > tm
        ),
        (Some(_), None) => true,
        _ => false,
    };

    if !prefer_lrc_over_ttml {
        if let Some(ref raw) = ttml_raw {
            let (lines, is_synced) = parse_ttml_content(raw);
            if !lines.is_empty() {
                return Ok(LyricsData {
                    track_id: track_id.to_string(),
                    source: "ttml".to_string(),
                    lrc_path: lrc_path_str,
                    is_synced,
                    raw_content: raw.clone(),
                    lines,
                });
            }
        }
    }

    if let Some(raw) = lrc_raw {
        let (lines, is_synced) = parse_lrc_content(&raw);
        return Ok(LyricsData {
            track_id: track_id.to_string(),
            source: "lrc".to_string(),
            lrc_path: lrc_path_str,
            is_synced,
            raw_content: raw,
            lines,
        });
    }

    if let Some(raw) = ttml_raw {
        let (lines, is_synced) = parse_ttml_content(&raw);
        if !lines.is_empty() {
            return Ok(LyricsData {
                track_id: track_id.to_string(),
                source: "ttml".to_string(),
                lrc_path: lrc_path_str,
                is_synced,
                raw_content: raw,
                lines,
            });
        }
    }

    if audio_path.is_file() {
        let sylt_candidate = extract_synced_lyrics_from_file(audio_path).map(|raw| {
            let (lines, is_synced) = parse_lrc_content(&raw);
            (raw, lines, is_synced)
        });
        let tag_candidate = lofty::read_from_path(audio_path)
            .ok()
            .and_then(|tagged| extract_embedded_lyrics_from_tagged(&tagged))
            .map(|raw| {
                let (lines, is_synced) = parse_lyrics_auto(&raw);
                (raw, lines, is_synced)
            });

        let chosen = match (sylt_candidate, tag_candidate) {
            (Some(s), Some(t)) => {
                let s_score = lyrics_richness_score(&s.1, s.2);
                let t_score = lyrics_richness_score(&t.1, t.2);
                if t_score > s_score {
                    Some(t)
                } else {
                    Some(s)
                }
            }
            (Some(s), None) => Some(s),
            (None, Some(t)) => Some(t),
            (None, None) => None,
        };

        if let Some((raw, lines, is_synced)) = chosen {
            return Ok(LyricsData {
                track_id: track_id.to_string(),
                source: "embedded".to_string(),
                lrc_path: lrc_path_str,
                is_synced,
                raw_content: raw,
                lines,
            });
        }
    }

    Ok(LyricsData {
        track_id: track_id.to_string(),
        source: "none".to_string(),
        lrc_path: lrc_path_str,
        is_synced: false,
        raw_content: String::new(),
        lines: Vec::new(),
    })
}

pub fn save_lyrics(
    track_id: &str,
    audio_file_path: &str,
    content: &str,
) -> Result<LyricsData, String> {
    let audio_path = Path::new(audio_file_path);
    let lrc_path = audio_path.with_extension("lrc");
    let lrc_path_str = normalize_path_str(&lrc_path.to_string_lossy());

    if content.trim().is_empty() {
        if lrc_path.is_file() {
            fs::remove_file(&lrc_path).map_err(|e| format!("Failed removing .lrc file: {e}"))?;
        }
        return get_lyrics(track_id, audio_file_path);
    }

    let parent = lrc_path
        .parent()
        .ok_or_else(|| "Invalid lyrics destination path".to_string())?;
    let seq = LRC_SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let stem = lrc_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("lyrics.lrc");
    let tmp_path = parent.join(format!(".{stem}.{}.{seq}.tmp", std::process::id()));

    let write_res = (|| -> Result<(), String> {
        let mut f = fs::File::create(&tmp_path)
            .map_err(|e| format!("Failed creating temporary .lrc file: {e}"))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("Failed writing .lrc file: {e}"))?;
        let _ = f.sync_all();
        drop(f);
        fs::rename(&tmp_path, &lrc_path)
            .map_err(|e| format!("Failed committing .lrc file: {e}"))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let (lines, is_synced) = parse_lrc_content(content);
    Ok(LyricsData {
        track_id: track_id.to_string(),
        source: "lrc".to_string(),
        lrc_path: lrc_path_str,
        is_synced,
        raw_content: content.to_string(),
        lines,
    })
}

pub fn parse_lrc_content(raw: &str) -> (Vec<LyricLine>, bool) {
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");

    struct ParsedEntry {
        raw_time_sec: Option<f64>,
        anchor_raw_sec: Option<f64>,
        line_idx: usize,
        sub_idx: usize,
        end_time_sec: Option<f64>,
        text: String,
        words: Vec<LyricWord>,
    }

    let mut entries: Vec<ParsedEntry> = Vec::new();
    let mut has_any_timed = false;
    let mut offset_sec = 0.0_f64;
    let mut last_raw_timed_sec: Option<f64> = None;

    for (line_idx, raw_line) in normalized.split('\n').enumerate() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        // Handle [offset:ms] (case-insensitive)
        if line.len() > 9 && line[..8].eq_ignore_ascii_case("[offset:") && line.ends_with(']') {
            let val_str = &line[8..line.len() - 1];
            if let Ok(ms) = val_str.trim().parse::<f64>() {
                if ms.is_finite() {
                    offset_sec = ms / 1000.0;
                }
            }
            continue;
        }

        // Skip standard LRC metadata tags like [ar:...], [ti:...], [al:...], [au:...], [length:...], [by:...], [re:...], [ve:...]
        if line.starts_with('[') && line.ends_with(']') {
            let inner = &line[1..line.len() - 1];
            if parse_lrc_timestamp(inner).is_none() {
                if let Some((tag_name, _)) = inner.split_once(':') {
                    if is_lrc_metadata_tag(tag_name) {
                        continue;
                    }
                }
            }
        }

        let mut remaining = line;
        let mut timestamps = Vec::new();
        while remaining.starts_with('[') {
            if let Some(close_idx) = remaining.find(']') {
                let tag = &remaining[1..close_idx];
                if let Some(t) = parse_lrc_timestamp(tag) {
                    timestamps.push(t);
                    remaining = remaining[close_idx + 1..].trim_start();
                    continue;
                }
            }
            break;
        }

        if !timestamps.is_empty() {
            has_any_timed = true;
            let (text, base_words, base_end) = parse_enhanced_lrc_line(remaining.trim());
            let first_t = timestamps[0];
            for (sub_idx, t) in timestamps.into_iter().enumerate() {
                last_raw_timed_sec = Some(t);
                let delta = t - first_t;
                let words = if base_words.is_empty() || delta.abs() < 1e-9 {
                    base_words.clone()
                } else {
                    base_words
                        .iter()
                        .map(|w| LyricWord {
                            time_sec: w.time_sec.map(|wt| wt + delta),
                            end_time_sec: w.end_time_sec.map(|we| we + delta),
                            text: w.text.clone(),
                            is_background: w.is_background,
                        })
                        .collect()
                };
                let line_end = base_end.map(|e| if delta.abs() < 1e-9 { e } else { e + delta });
                entries.push(ParsedEntry {
                    raw_time_sec: Some(t),
                    anchor_raw_sec: Some(t),
                    line_idx,
                    sub_idx,
                    end_time_sec: line_end,
                    text: text.clone(),
                    words,
                });
            }
        } else {
            entries.push(ParsedEntry {
                raw_time_sec: None,
                anchor_raw_sec: last_raw_timed_sec,
                line_idx,
                sub_idx: 0,
                end_time_sec: None,
                text: line.to_string(),
                words: Vec::new(),
            });
        }
    }

    if has_any_timed {
        let mut sortable: Vec<(f64, usize, usize, LyricLine)> = entries
            .into_iter()
            .map(|e| {
                let adj_time = e.raw_time_sec.map(|t| (t - offset_sec).max(0.0));
                let adj_end = e.end_time_sec.map(|end_t| {
                    let shifted = (end_t - offset_sec).max(0.0);
                    adj_time.map_or(shifted, |st| shifted.max(st))
                });
                let mut words = e.words;
                for w in &mut words {
                    if let Some(wt) = w.time_sec.as_mut() {
                        *wt = (*wt - offset_sec).max(0.0);
                    }
                    if let Some(we) = w.end_time_sec.as_mut() {
                        *we = (*we - offset_sec).max(0.0);
                        if let Some(ws) = w.time_sec {
                            *we = (*we).max(ws);
                        }
                    }
                }
                let sort_key = match e.anchor_raw_sec {
                    Some(t) => (t - offset_sec).max(0.0),
                    None => -1.0,
                };
                (
                    sort_key,
                    e.line_idx,
                    e.sub_idx,
                    LyricLine {
                        time_sec: adj_time,
                        end_time_sec: adj_end,
                        text: e.text,
                        words,
                        agent: None,
                        is_background: false,
                    },
                )
            })
            .collect();

        sortable.sort_by(|a, b| {
            a.0.partial_cmp(&b.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| a.2.cmp(&b.2))
        });

        let lines = sortable.into_iter().map(|(_, _, _, line)| line).collect();
        (lines, true)
    } else {
        let lines = entries
            .into_iter()
            .map(|e| LyricLine {
                time_sec: None,
                end_time_sec: None,
                text: e.text,
                words: Vec::new(),
                agent: None,
                is_background: false,
            })
            .collect();
        (lines, false)
    }
}

fn is_lrc_metadata_tag(tag_name: &str) -> bool {
    let t = tag_name.trim().to_ascii_lowercase();
    matches!(
        t.as_str(),
        "ti" | "ar"
            | "al"
            | "au"
            | "by"
            | "length"
            | "re"
            | "ve"
            | "la"
            | "tool"
            | "id"
            | "lyricist"
            | "encoding"
    ) || t.starts_with("x-")
}

fn parse_enhanced_lrc_line(input: &str) -> (String, Vec<LyricWord>, Option<f64>) {
    if !input.contains('<') {
        return (input.to_string(), Vec::new(), None);
    }

    let mut clean_text = String::with_capacity(input.len());
    let mut raw_segments: Vec<(Option<f64>, String)> = Vec::new();
    let mut current_time: Option<f64> = None;
    let mut current_buf = String::new();
    let mut has_word_tags = false;

    let mut rest = input;
    while let Some(open) = rest.find('<') {
        let before = &rest[..open];
        clean_text.push_str(before);
        current_buf.push_str(before);

        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find('>') {
            let inner = &after_open[..close];
            if let Some(ts) = parse_lrc_timestamp(inner) {
                has_word_tags = true;
                // Push even empty or whitespace segments when a timestamp preceded them so explicit pause/end timestamps survive.
                if !current_buf.is_empty() || current_time.is_some() {
                    raw_segments.push((current_time, std::mem::take(&mut current_buf)));
                }
                current_time = Some(ts);
                rest = &after_open[close + 1..];
                continue;
            }
        }
        clean_text.push('<');
        current_buf.push('<');
        rest = after_open;
    }

    clean_text.push_str(rest);
    current_buf.push_str(rest);
    if !current_buf.is_empty() || current_time.is_some() {
        raw_segments.push((current_time, current_buf));
    }

    let final_text = clean_text.trim().to_string();
    if !has_word_tags || final_text.is_empty() {
        let trailing_line_end = raw_segments
            .last()
            .and_then(|(ts, seg)| if seg.trim().is_empty() { *ts } else { None });
        return (final_text, Vec::new(), trailing_line_end);
    }

    let mut words: Vec<LyricWord> = Vec::with_capacity(raw_segments.len());
    for (idx, (time_sec, seg_text)) in raw_segments.iter().enumerate() {
        if seg_text.trim().is_empty() {
            if let Some(last) = words.last_mut() {
                if !seg_text.is_empty() {
                    last.text.push_str(seg_text);
                }
                if let Some(ts) = *time_sec {
                    let valid_ts = last.time_sec.map_or(ts, |st| ts.max(st));
                    last.end_time_sec.get_or_insert(valid_ts);
                }
            }
            let _ = idx;
            continue;
        }
        let pushed_text = if words.is_empty() {
            seg_text.trim_start().to_string()
        } else {
            seg_text.clone()
        };
        words.push(LyricWord {
            time_sec: *time_sec,
            end_time_sec: None,
            text: pushed_text,
            is_background: false,
        });
    }

    if let Some(last) = words.last_mut() {
        last.text = last.text.trim_end().to_string();
    }

    let line_end_time_sec = raw_segments
        .last()
        .and_then(|(ts, seg)| if seg.trim().is_empty() { *ts } else { None })
        .map(|end_t| {
            words
                .last()
                .and_then(|w| w.time_sec)
                .map_or(end_t, |st| end_t.max(st))
        });

    (final_text, words, line_end_time_sec)
}

fn is_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn parse_seconds_field(raw: &str) -> Option<f64> {
    let normalized = raw.trim().replace(',', ".");
    let (int_part, frac_part) = match normalized.split_once('.') {
        Some((i, f)) => {
            if !is_ascii_digits(i) || !is_ascii_digits(f) {
                return None;
            }
            (i, Some(f))
        }
        None => {
            if !is_ascii_digits(&normalized) {
                return None;
            }
            (normalized.as_str(), None)
        }
    };
    if int_part.len() != 2 {
        return None;
    }
    let whole: u32 = int_part.parse().ok()?;
    if whole >= 60 {
        return None;
    }
    let frac: f64 = match frac_part {
        Some(f) => format!("0.{f}").parse().ok()?,
        None => 0.0,
    };
    Some(f64::from(whole) + frac)
}

fn parse_lrc_timestamp(tag: &str) -> Option<f64> {
    let trimmed = tag.trim();
    let mut parts = trimmed.split(':');
    let p1 = parts.next()?.trim();
    let p2 = parts.next()?.trim();
    let p3 = parts.next().map(str::trim);
    if parts.next().is_some() {
        return None;
    }

    match p3 {
        None => {
            if !is_ascii_digits(p1) {
                return None;
            }
            let mins: f64 = p1.parse().ok()?;
            let secs = parse_seconds_field(p2)?;
            let total = mins * 60.0 + secs;
            total.is_finite().then_some(total)
        }
        Some(p3) => {
            // [hh:mm:ss.xx] if p3 has fractional separator, else [mm:ss:cc]
            if p3.contains('.') || p3.contains(',') {
                if !is_ascii_digits(p1) || !is_ascii_digits(p2) || p2.len() != 2 {
                    return None;
                }
                let hours: f64 = p1.parse().ok()?;
                let mins: u32 = p2.parse().ok()?;
                if mins >= 60 {
                    return None;
                }
                let secs = parse_seconds_field(p3)?;
                let total = hours * 3600.0 + f64::from(mins) * 60.0 + secs;
                total.is_finite().then_some(total)
            } else {
                if !is_ascii_digits(p1) || !is_ascii_digits(p2) || !is_ascii_digits(p3) {
                    return None;
                }
                if p2.len() != 2 {
                    return None;
                }
                let mins: f64 = p1.parse().ok()?;
                let secs_whole: u32 = p2.parse().ok()?;
                if secs_whole >= 60 {
                    return None;
                }
                let frac: f64 = format!("0.{p3}").parse().ok()?;
                let total = mins * 60.0 + f64::from(secs_whole) + frac;
                total.is_finite().then_some(total)
            }
        }
    }
}

fn parse_ttml_time(raw: &str) -> Option<f64> {
    let trimmed = raw.trim().replace(',', ".");
    if trimmed.is_empty() {
        return None;
    }
    if let Some(ms_str) = trimmed.strip_suffix("ms") {
        let ms: f64 = ms_str.trim().parse().ok()?;
        let secs = ms / 1000.0;
        return (secs.is_finite() && secs >= 0.0).then_some(secs);
    }
    if let Some(s_str) = trimmed.strip_suffix('s') {
        let secs: f64 = s_str.trim().parse().ok()?;
        return (secs.is_finite() && secs >= 0.0).then_some(secs);
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    match parts.len() {
        1 => {
            let secs: f64 = parts[0].trim().parse().ok()?;
            (secs.is_finite() && secs >= 0.0).then_some(secs)
        }
        2 => {
            let mins: f64 = parts[0].trim().parse().ok()?;
            let secs: f64 = parts[1].trim().parse().ok()?;
            let total = mins * 60.0 + secs;
            (total.is_finite() && total >= 0.0).then_some(total)
        }
        3 => {
            let hours: f64 = parts[0].trim().parse().ok()?;
            let mins: f64 = parts[1].trim().parse().ok()?;
            let secs: f64 = parts[2].trim().parse().ok()?;
            let total = hours * 3600.0 + mins * 60.0 + secs;
            (total.is_finite() && total >= 0.0).then_some(total)
        }
        _ => None,
    }
}

fn collapse_xml_whitespace(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_space = false;
    for ch in input.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out
}

pub fn parse_ttml_content(raw: &str) -> (Vec<LyricLine>, bool) {
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");

    #[derive(Clone)]
    struct SpanState {
        begin: Option<f64>,
        end: Option<f64>,
        is_bg: bool,
        has_timing: bool,
    }

    struct ActiveParagraph {
        begin: Option<f64>,
        end: Option<f64>,
        agent: Option<String>,
        is_bg: bool,
        spans: Vec<SpanState>,
        words: Vec<LyricWord>,
        plain_buf: String,
    }

    let mut reader = Reader::from_str(&normalized);
    let mut lines: Vec<LyricLine> = Vec::new();
    let mut head_depth = 0usize;
    let mut agent_map: HashMap<String, String> = HashMap::new();
    let mut next_person_idx = 1usize;
    let mut active_p: Option<ActiveParagraph> = None;
    let mut pending_text = String::new();

    let mut normalize_agent = |raw_id: &str| -> String {
        let trimmed = raw_id.trim();
        if trimmed == "v1" || trimmed == "v2" {
            return trimmed.to_string();
        }
        if let Some(mapped) = agent_map.get(trimmed) {
            return mapped.clone();
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("v2") {
            let v = "v2".to_string();
            agent_map.insert(trimmed.to_string(), v.clone());
            return v;
        }
        if lower.starts_with("v1") {
            let v = "v1".to_string();
            agent_map.insert(trimmed.to_string(), v.clone());
            return v;
        }
        let assigned = format!("v{next_person_idx}");
        next_person_idx = (next_person_idx + 1).min(2);
        agent_map.insert(trimmed.to_string(), assigned.clone());
        assigned
    };

    let flush_pending_into_p = |p: &mut ActiveParagraph, buf: &mut String| {
        if buf.is_empty() {
            return;
        }
        let collapsed = collapse_xml_whitespace(buf);
        buf.clear();
        if collapsed.is_empty() {
            return;
        }

        let current_timed_span = p.spans.iter().rev().find(|s| s.has_timing).cloned();
        let in_bg = p.is_bg || p.spans.iter().any(|s| s.is_bg);

        if let Some(span) = current_timed_span {
            if collapsed.trim().is_empty() {
                if let Some(last) = p.words.last_mut() {
                    if !last.text.ends_with(char::is_whitespace) {
                        last.text.push(' ');
                    }
                }
                return;
            }
            let text_piece = if p.words.is_empty() {
                collapsed.trim_start().to_string()
            } else {
                collapsed
            };
            if let Some(last) = p.words.last_mut() {
                // Coalesce multiple text/entity nodes inside the same timed <span>
                if last.time_sec == span.begin
                    && last.end_time_sec == span.end
                    && last.is_background == in_bg
                {
                    last.text.push_str(&text_piece);
                    return;
                }
            }
            p.words.push(LyricWord {
                time_sec: span.begin,
                end_time_sec: span.end,
                text: text_piece,
                is_background: in_bg,
            });
        } else {
            // Text outside timed <span> inside <p> (inter-word spaces or line-synced TTML)
            if collapsed.trim().is_empty() {
                if !p.words.is_empty() {
                    if let Some(last) = p.words.last_mut() {
                        if !last.text.ends_with(char::is_whitespace) {
                            last.text.push(' ');
                        }
                    }
                } else if !p.plain_buf.is_empty() && !p.plain_buf.ends_with(char::is_whitespace) {
                    p.plain_buf.push(' ');
                }
            } else {
                if !p.words.is_empty() {
                    p.words.push(LyricWord {
                        time_sec: p.begin,
                        end_time_sec: p.end,
                        text: collapsed.clone(),
                        is_background: in_bg,
                    });
                }
                p.plain_buf.push_str(&collapsed);
            }
        }
    };

    let finish_paragraph = |mut p: ActiveParagraph, out: &mut Vec<LyricLine>| {
        if !p.words.is_empty() {
            if let Some(last) = p.words.last_mut() {
                last.text = last.text.trim_end().to_string();
            }
            p.words.retain(|w| !w.text.is_empty());
        }
        let line_text = if !p.words.is_empty() {
            p.words
                .iter()
                .map(|w| w.text.as_str())
                .collect::<String>()
                .trim()
                .to_string()
        } else {
            p.plain_buf.trim().to_string()
        };

        if line_text.is_empty() && p.words.is_empty() {
            return;
        }

        let start_time = p
            .begin
            .or_else(|| p.words.iter().find_map(|w| w.time_sec));
        let end_time = p
            .end
            .or_else(|| p.words.iter().rev().find_map(|w| w.end_time_sec))
            .map(|end_t| start_time.map_or(end_t, |st| end_t.max(st)));

        let all_bg = p.is_bg
            || (!p.words.is_empty() && p.words.iter().all(|w| w.is_background));

        out.push(LyricLine {
            time_sec: start_time,
            end_time_sec: end_time,
            text: line_text,
            words: p.words,
            agent: p.agent,
            is_background: all_bg,
        });
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if let Some(p) = active_p.as_mut() {
                    flush_pending_into_p(p, &mut pending_text);
                } else {
                    pending_text.clear();
                }

                let local = e.local_name().as_ref().to_ascii_lowercase();
                if local == "head" {
                    head_depth += 1;
                    continue;
                }
                if head_depth > 0 {
                    if local == "agent" {
                        let mut id_attr: Option<String> = None;
                        let mut type_attr: Option<String> = None;
                        for attr in e.attributes().flatten() {
                            let k = attr.key.local_name().as_ref().to_ascii_lowercase();
                            if let Ok(v) = attr.normalized_value(quick_xml::XmlVersion::Implicit1_0) {
                                if k == "id" {
                                    id_attr = Some(v.into_owned());
                                } else if k == "type" {
                                    type_attr = Some(v.into_owned());
                                }
                            }
                        }
                        if let Some(id) = id_attr {
                            if type_attr.as_deref() != Some("group") {
                                let _ = normalize_agent(&id);
                            }
                        }
                    }
                    continue;
                }

                if local == "p" {
                    let mut begin = None;
                    let mut end = None;
                    let mut dur = None;
                    let mut agent = None;
                    let mut is_bg = false;
                    for attr in e.attributes().flatten() {
                        let k = attr.key.local_name().as_ref().to_ascii_lowercase();
                        if let Ok(v) = attr.normalized_value(quick_xml::XmlVersion::Implicit1_0) {
                            match k.as_str() {
                                "begin" => begin = parse_ttml_time(v.as_ref()),
                                "end" => end = parse_ttml_time(v.as_ref()),
                                "dur" => dur = parse_ttml_time(v.as_ref()),
                                "agent" => agent = Some(normalize_agent(v.as_ref())),
                                "role" => {
                                    if v.as_ref().split_whitespace().any(|r| r == "x-bg") {
                                        is_bg = true;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    if end.is_none() {
                        if let (Some(b), Some(d)) = (begin, dur) {
                            end = Some(b + d);
                        }
                    }
                    active_p = Some(ActiveParagraph {
                        begin,
                        end,
                        agent,
                        is_bg,
                        spans: Vec::new(),
                        words: Vec::new(),
                        plain_buf: String::new(),
                    });
                } else if local == "span" {
                    if let Some(p) = active_p.as_mut() {
                        let mut begin = None;
                        let mut end = None;
                        let mut dur = None;
                        let mut is_bg = false;
                        for attr in e.attributes().flatten() {
                            let k = attr.key.local_name().as_ref().to_ascii_lowercase();
                            if let Ok(v) = attr.normalized_value(quick_xml::XmlVersion::Implicit1_0) {
                                match k.as_str() {
                                    "begin" => begin = parse_ttml_time(v.as_ref()),
                                    "end" => end = parse_ttml_time(v.as_ref()),
                                    "dur" => dur = parse_ttml_time(v.as_ref()),
                                    "role" => {
                                        if v.as_ref().split_whitespace().any(|r| r == "x-bg") {
                                            is_bg = true;
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        if end.is_none() {
                            if let (Some(b), Some(d)) = (begin, dur) {
                                end = Some(b + d);
                            }
                        }
                        let has_timing = begin.is_some();
                        p.spans.push(SpanState {
                            begin,
                            end,
                            is_bg,
                            has_timing,
                        });
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                if let Some(p) = active_p.as_mut() {
                    flush_pending_into_p(p, &mut pending_text);
                } else {
                    pending_text.clear();
                }

                let local = e.local_name().as_ref().to_ascii_lowercase();
                if head_depth > 0 && local == "agent" {
                    let mut id_attr: Option<String> = None;
                    let mut type_attr: Option<String> = None;
                    for attr in e.attributes().flatten() {
                        let k = attr.key.local_name().as_ref().to_ascii_lowercase();
                        if let Ok(v) = attr.normalized_value(quick_xml::XmlVersion::Implicit1_0) {
                            if k == "id" {
                                id_attr = Some(v.into_owned());
                            } else if k == "type" {
                                type_attr = Some(v.into_owned());
                            }
                        }
                    }
                    if let Some(id) = id_attr {
                        if type_attr.as_deref() != Some("group") {
                            let _ = normalize_agent(&id);
                        }
                    }
                } else if local == "br" {
                    if let Some(p) = active_p.as_mut() {
                        if let Some(last) = p.words.last_mut() {
                            if !last.text.ends_with(char::is_whitespace) {
                                last.text.push(' ');
                            }
                        } else if !p.plain_buf.ends_with(char::is_whitespace) {
                            p.plain_buf.push(' ');
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                if let Some(p) = active_p.as_mut() {
                    flush_pending_into_p(p, &mut pending_text);
                } else {
                    pending_text.clear();
                }

                let local = e.local_name().as_ref().to_ascii_lowercase();
                if local == "head" && head_depth > 0 {
                    head_depth -= 1;
                } else if local == "span" {
                    if let Some(p) = active_p.as_mut() {
                        let _ = p.spans.pop();
                    }
                } else if local == "p" {
                    if let Some(p) = active_p.take() {
                        finish_paragraph(p, &mut lines);
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if head_depth == 0 && active_p.is_some() {
                    pending_text.push_str(&e);
                }
            }
            Ok(Event::CData(e)) => {
                if head_depth == 0 && active_p.is_some() {
                    pending_text.push_str(&e);
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if head_depth == 0 && active_p.is_some() {
                    if let Ok(Some(ch)) = e.resolve_char_ref() {
                        pending_text.push(ch);
                    } else if let Some(resolved) =
                        quick_xml::escape::resolve_predefined_entity(&*e)
                    {
                        pending_text.push_str(resolved);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return (Vec::new(), false),
            _ => {}
        }
    }

    lines.sort_by(|a, b| {
        match (a.time_sec, b.time_sec) {
            (Some(ta), Some(tb)) => ta.partial_cmp(&tb).unwrap_or(std::cmp::Ordering::Equal),
            (None, Some(_)) => std::cmp::Ordering::Less,
            (Some(_), None) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        }
    });
    let is_synced = lines.iter().any(|l| l.time_sec.is_some());
    (lines, is_synced)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static LYRICS_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempLyricsDir(PathBuf);

    impl TempLyricsDir {
        fn new(label: &str) -> Self {
            let seq = LYRICS_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir =
                std::env::temp_dir().join(format!("musicolet_lyrics_test_{label}_{nanos}_{seq}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempLyricsDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn parses_standard_multi_stamp_colon_centiseconds_and_enhanced_lrc() {
        let raw = "\u{feff}[ti:Test Song]\r\n[ar:Test Artist]\r\n[la:en]\r\n[00:10.50]First line\r\n[00:25.00] [01:05:25] Chorus line\r\n[00:05,25]<00:05.25>Early <00:06.00>bird\r\n[00:15.00]\r\n";
        let (lines, synced) = parse_lrc_content(raw);
        assert!(synced);
        assert_eq!(lines.len(), 5);

        assert!((lines[0].time_sec.unwrap() - 5.25).abs() < 1e-6);
        assert_eq!(lines[0].text, "Early bird");
        assert_eq!(lines[0].words.len(), 2);
        assert_eq!(lines[0].words[0].text, "Early ");
        assert_eq!(lines[0].words[1].text, "bird");

        assert!((lines[1].time_sec.unwrap() - 10.5).abs() < 1e-6);
        assert_eq!(lines[1].text, "First line");
        assert!(lines[1].words.is_empty());

        assert!((lines[2].time_sec.unwrap() - 15.0).abs() < 1e-6);
        assert_eq!(lines[2].text, "");

        assert!((lines[3].time_sec.unwrap() - 25.0).abs() < 1e-6);
        assert_eq!(lines[3].text, "Chorus line");

        assert!((lines[4].time_sec.unwrap() - 65.25).abs() < 1e-6);
        assert_eq!(lines[4].text, "Chorus line");
    }

    #[test]
    fn offset_applies_globally_and_clamps_to_zero() {
        let raw = "[00:01.00]Intro\r[00:10.00]Verse\r[OFFSET:2500]\r";
        let (lines, synced) = parse_lrc_content(raw);
        assert!(synced);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].time_sec, Some(0.0));
        assert!((lines[1].time_sec.unwrap() - 7.5).abs() < 1e-6);

        let neg_raw = "[offset:-1500]\n[00:02.00]Delayed";
        let (lines, _) = parse_lrc_content(neg_raw);
        assert!((lines[0].time_sec.unwrap() - 3.5).abs() < 1e-6);
    }

    #[test]
    fn plain_lyrics_reject_bogus_timestamps_and_preserve_text() {
        let raw = "[:emptytag]\n[2024:1] Live in Tokyo\n[Note: verse 1]\n[NaN:10] Weird line\nPlain line <3";
        let (lines, synced) = parse_lrc_content(raw);
        assert!(!synced);
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0].text, "[:emptytag]");
        assert_eq!(lines[1].text, "[2024:1] Live in Tokyo");
        assert_eq!(lines[2].text, "[Note: verse 1]");
        assert_eq!(lines[3].text, "[NaN:10] Weird line");
        assert_eq!(lines[4].text, "Plain line <3");
    }

    #[test]
    fn handles_utf16_lrc_and_deleting_empty_lrc_save() {
        let dir = TempLyricsDir::new("io");
        let audio_path = dir.0.join("song.mp3");
        let lrc_path = dir.0.join("song.lrc");
        fs::write(&audio_path, b"dummy").unwrap();

        let text = "[00:03.00]UTF-16 line";
        let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
        for unit in text.encode_utf16() {
            utf16_bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(&lrc_path, utf16_bytes).unwrap();

        let loaded = get_lyrics("t1", &audio_path.to_string_lossy()).unwrap();
        assert_eq!(loaded.source, "lrc");
        assert!(loaded.is_synced);
        assert_eq!(loaded.lines[0].text, "UTF-16 line");

        // Saving empty/whitespace deletes the .lrc file cleanly
        let cleared = save_lyrics("t1", &audio_path.to_string_lossy(), "   \n").unwrap();
        assert_eq!(cleared.source, "none");
        assert!(!lrc_path.exists());
    }

    #[test]
    fn parses_enhanced_lrc_words_across_formats_and_applies_offset() {
        let raw = concat!(
            "[00:10.00]<00:10.000>Beau<00:10:30>ti<00:10.60>ful <01:02:03.50>day<01:02:04.00>\n",
            "[00:20.00]Lead <00:20.50>I <3 <00:21.00>you\n",
            "[00:30.00][01:00.00]<00:30.00>Chorus <00:30.50>now\n",
            "[00:40.00]Plain <3 synced line\n",
            "[offset:500]\n"
        );
        let (lines, synced) = parse_lrc_content(raw);
        assert!(synced);
        assert_eq!(lines.len(), 5);

        // Line 0: syllable splits + mm:ss.xxx + mm:ss:xx + hh:mm:ss.xx + trailing end marker + offset(-0.5s)
        assert!((lines[0].time_sec.unwrap() - 9.5).abs() < 1e-6);
        assert_eq!(lines[0].text, "Beautiful day");
        assert_eq!(lines[0].words.len(), 4);
        assert_eq!(lines[0].words[0].text, "Beau");
        assert!((lines[0].words[0].time_sec.unwrap() - 9.5).abs() < 1e-6);
        assert_eq!(lines[0].words[1].text, "ti");
        assert!((lines[0].words[1].time_sec.unwrap() - 9.8).abs() < 1e-6);
        assert_eq!(lines[0].words[2].text, "ful ");
        assert!((lines[0].words[2].time_sec.unwrap() - 10.1).abs() < 1e-6);
        assert_eq!(lines[0].words[3].text, "day");
        assert!((lines[0].words[3].time_sec.unwrap() - 3723.0).abs() < 1e-6);
        assert!((lines[0].words[3].end_time_sec.unwrap() - 3723.5).abs() < 1e-6);
        assert!((lines[0].end_time_sec.unwrap() - 3723.5).abs() < 1e-6);

        // Line 1: untagged prefix gets time_sec None, literal <3 stays intact
        assert!((lines[1].time_sec.unwrap() - 19.5).abs() < 1e-6);
        assert_eq!(lines[1].text, "Lead I <3 you");
        assert_eq!(lines[1].words.len(), 3);
        assert_eq!(lines[1].words[0].time_sec, None);
        assert_eq!(lines[1].words[0].text, "Lead ");
        assert!((lines[1].words[1].time_sec.unwrap() - 20.0).abs() < 1e-6);
        assert_eq!(lines[1].words[1].text, "I <3 ");
        assert!((lines[1].words[2].time_sec.unwrap() - 20.5).abs() < 1e-6);
        assert_eq!(lines[1].words[2].text, "you");

        // Line 2 & 4: multi-stamp line shifts word timestamps for the repeated chorus + offset
        assert!((lines[2].time_sec.unwrap() - 29.5).abs() < 1e-6);
        assert!((lines[2].words[0].time_sec.unwrap() - 29.5).abs() < 1e-6);
        assert!((lines[2].words[1].time_sec.unwrap() - 30.0).abs() < 1e-6);

        assert!((lines[4].time_sec.unwrap() - 59.5).abs() < 1e-6);
        assert!((lines[4].words[0].time_sec.unwrap() - 59.5).abs() < 1e-6);
        assert!((lines[4].words[1].time_sec.unwrap() - 60.0).abs() < 1e-6);

        // Line 3: standard line without word stamps leaves words empty and keeps <3
        assert!((lines[3].time_sec.unwrap() - 39.5).abs() < 1e-6);
        assert_eq!(lines[3].text, "Plain <3 synced line");
        assert!(lines[3].words.is_empty());
    }

    #[test]
    fn preserves_explicit_word_end_timestamps_and_pause_gaps() {
        let raw = concat!(
            "[00:10.00]<00:10.00>Hello <00:10.60>world<00:12.40>\n",
            "[00:13.00]<00:13.00>Wait<00:13.50> <00:15.50>here<00:16.10>\n",
            "[00:20.00][01:20.00]<00:20.00>Echo<00:21.25>\n",
        );
        let (lines, synced) = parse_lrc_content(raw);
        assert!(synced);
        assert_eq!(lines.len(), 4);

        assert_eq!(lines[0].text, "Hello world");
        assert!((lines[0].end_time_sec.unwrap() - 12.40).abs() < 1e-6);
        assert_eq!(lines[0].words[0].end_time_sec, None);
        assert!((lines[0].words[1].end_time_sec.unwrap() - 12.40).abs() < 1e-6);

        // Whitespace pause between <00:13.50> and <00:15.50> preserves end_time_sec on "Wait "
        assert_eq!(lines[1].text, "Wait here");
        assert_eq!(lines[1].words.len(), 2);
        assert_eq!(lines[1].words[0].text, "Wait ");
        assert!((lines[1].words[0].time_sec.unwrap() - 13.00).abs() < 1e-6);
        assert!((lines[1].words[0].end_time_sec.unwrap() - 13.50).abs() < 1e-6);
        assert_eq!(lines[1].words[1].text, "here");
        assert!((lines[1].words[1].time_sec.unwrap() - 15.50).abs() < 1e-6);
        assert!((lines[1].words[1].end_time_sec.unwrap() - 16.10).abs() < 1e-6);
        assert!((lines[1].end_time_sec.unwrap() - 16.10).abs() < 1e-6);

        // Multi-stamp chorus shifts explicit word and line end_time_sec
        assert!((lines[3].time_sec.unwrap() - 80.00).abs() < 1e-6);
        assert!((lines[3].end_time_sec.unwrap() - 81.25).abs() < 1e-6);
        assert!((lines[3].words[0].end_time_sec.unwrap() - 81.25).abs() < 1e-6);
    }

    #[test]
    fn preserves_untimed_lines_in_mixed_lrc_and_decodes_non_utf8() {
        let mixed = "Intro header\n[00:05.00]First timed\nSpoken ad-lib\n[00:10.00]Second timed\n";
        let (lines, synced) = parse_lrc_content(mixed);
        assert!(synced);
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].time_sec, None);
        assert_eq!(lines[0].text, "Intro header");
        assert_eq!(lines[1].time_sec, Some(5.0));
        assert_eq!(lines[1].text, "First timed");
        assert_eq!(lines[2].time_sec, None);
        assert_eq!(lines[2].text, "Spoken ad-lib");
        assert_eq!(lines[3].time_sec, Some(10.0));

        // Shift-JIS bytes for Japanese lyrics
        let (sjis_bytes, _, _) = SHIFT_JIS.encode("[00:01.00]君のメロディー\n");
        let decoded_sjis = decode_lyrics_bytes(&sjis_bytes);
        assert!(decoded_sjis.contains("君のメロディー"));

        // Windows-1252 accented Western European text (e.g. Señor / Café) must not decode as CJK
        let (latin_bytes, _, _) = WINDOWS_1252.encode("[00:02.00]Señorita at the Café\n");
        let decoded_latin = decode_lyrics_bytes(&latin_bytes);
        assert!(decoded_latin.contains("Señorita at the Café"));
    }

    #[test]
    fn parses_apple_music_ttml_sidecar_and_atomic_lrc_save() {
        let dir = TempLyricsDir::new("ttml");
        let audio_path = dir.0.join("track.flac");
        let ttml_path = dir.0.join("track.ttml");
        fs::write(&audio_path, b"dummy").unwrap();

        let ttml = r#"<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
  <head>
    <metadata>
      <ttm:agent xml:id="v1" type="person"/>
      <ttm:agent xml:id="v2" type="person"/>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:12.340" end="00:15.800" ttm:agent="v1">
        <span begin="00:12.340" end="00:12.890">Hel</span><span begin="00:12.890" end="00:13.450">lo</span>
        <span begin="13.600s" end="14.200s">you&apos;re</span>
        <span ttm:role="x-bg"><span begin="00:00:14.300" end="00:00:15.100">(yeah)</span></span>
      </p>
      <p begin="00:16.000" end="00:18.500" ttm:agent="v2">
        <span begin="16000ms" end="18500ms">Answering</span>
      </p>
    </div>
  </body>
</tt>"#;
        fs::write(&ttml_path, ttml.as_bytes()).unwrap();

        let loaded = get_lyrics("t_ttml", &audio_path.to_string_lossy()).unwrap();
        assert_eq!(loaded.source, "ttml");
        assert!(loaded.is_synced);
        assert_eq!(loaded.lines.len(), 2);

        let l0 = &loaded.lines[0];
        assert_eq!(l0.agent.as_deref(), Some("v1"));
        assert!((l0.time_sec.unwrap() - 12.34).abs() < 1e-6);
        assert!((l0.end_time_sec.unwrap() - 15.8).abs() < 1e-6);
        assert_eq!(l0.text, "Hello you're (yeah)");
        assert_eq!(l0.words.len(), 4);
        assert_eq!(l0.words[0].text, "Hel");
        assert_eq!(l0.words[1].text, "lo ");
        assert_eq!(l0.words[2].text, "you're ");
        assert!((l0.words[2].time_sec.unwrap() - 13.6).abs() < 1e-6);
        assert!((l0.words[2].end_time_sec.unwrap() - 14.2).abs() < 1e-6);
        assert!(l0.words[3].is_background);
        assert!((l0.words[3].time_sec.unwrap() - 14.3).abs() < 1e-6);

        let l1 = &loaded.lines[1];
        assert_eq!(l1.agent.as_deref(), Some("v2"));
        assert!((l1.time_sec.unwrap() - 16.0).abs() < 1e-6);
        assert!((l1.end_time_sec.unwrap() - 18.5).abs() < 1e-6);

        // Atomic save overwrite works cleanly
        let lrc1 = save_lyrics("t1", &audio_path.to_string_lossy(), "[00:01.00]First").unwrap();
        assert_eq!(lrc1.lines[0].text, "First");
        let lrc2 = save_lyrics("t1", &audio_path.to_string_lossy(), "[00:02.00]Updated").unwrap();
        assert_eq!(lrc2.lines[0].text, "Updated");
    }
}
