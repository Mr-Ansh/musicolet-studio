pub mod audio;
pub mod db;
pub mod library;
pub mod lyrics;
pub mod models;

use std::path::Path;
use std::process::Command;

use tauri::{AppHandle, Manager, State, Theme, WindowEvent};

use audio::engine::AudioEngineHandle;
use db::Database;
use models::{
    AppSettings, EqConfig, LibraryBootstrap, LyricsData, PlayerState, Playlist, Queue,
    TagUpdatePayload, Track,
};

pub struct AppState {
    pub db: Database,
    pub audio: AudioEngineHandle,
}

fn sync_active_queue_after_library_change(state: &AppState) -> Result<(), String> {
    let cur_state = state.audio.snapshot_state();
    if let Some(q) = state.db.get_queue(&cur_state.active_queue_id)? {
        let cur_tid = cur_state.current_track_id.as_deref();
        let still_at_same_track = cur_tid
            .and_then(|tid| q.track_ids.get(q.current_index).map(|qid| qid == tid))
            .unwrap_or(false);
        let track_still_exists = cur_tid
            .map(|tid| q.track_ids.iter().any(|id| id == tid))
            .unwrap_or(false);

        if cur_tid.is_some() && !track_still_exists {
            let _ = state.audio.sync_queue_mutation(q, Some(false), true);
        } else if !still_at_same_track || cur_state.current_index != q.current_index {
            let _ = state.audio.sync_queue_mutation(q, None, false);
        }
    }
    Ok(())
}

pub(crate) fn format_windows_explorer_select_arg(raw_path: &str) -> Result<String, String> {
    let clean = db::normalize_path_str(raw_path);
    if clean.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    if clean.contains('"') || clean.contains('\0') || clean.contains('\r') || clean.contains('\n') {
        return Err("Invalid characters in file path".to_string());
    }
    Ok(format!("/select,\"{clean}\""))
}

fn sanitize_eq_config(mut cfg: EqConfig) -> EqConfig {
    let clamp_db = |v: f32, min: f32, max: f32| -> f32 {
        if v.is_finite() {
            v.clamp(min, max)
        } else {
            0.0
        }
    };
    cfg.preamp_db = clamp_db(cfg.preamp_db, -24.0, 24.0);
    cfg.bass_boost = clamp_db(cfg.bass_boost, -24.0, 24.0);
    for b in &mut cfg.bands {
        *b = clamp_db(*b, -24.0, 24.0);
    }
    if cfg.preset_name.trim().is_empty() {
        cfg.preset_name = "Custom".to_string();
    }
    cfg
}

fn validate_ab_loop(
    point_a: Option<f64>,
    point_b: Option<f64>,
) -> Result<(Option<f64>, Option<f64>), String> {
    let clean_a = match point_a {
        Some(v) if !v.is_finite() => return Err("Invalid loop start position".to_string()),
        Some(v) => Some(v.max(0.0)),
        None => None,
    };
    let clean_b = match point_b {
        Some(v) if !v.is_finite() => return Err("Invalid loop end position".to_string()),
        Some(v) => Some(v.max(0.0)),
        None => None,
    };
    if let (Some(a), Some(b)) = (clean_a, clean_b) {
        if b <= a {
            return Err("Loop point B must be after point A".to_string());
        }
    }
    Ok((clean_a, clean_b))
}

fn is_valid_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'#') {
        return false;
    }
    let hex = &bytes[1..];
    (hex.len() == 3 || hex.len() == 6) && hex.iter().all(|b| b.is_ascii_hexdigit())
}

fn sanitize_app_settings(mut settings: AppSettings) -> AppSettings {
    settings.theme = match settings.theme.trim() {
        "light" => "light".to_string(),
        "amoled" => "amoled".to_string(),
        _ => "dark".to_string(),
    };
    let accent = settings.custom_accent.trim();
    if is_valid_hex_color(accent) {
        settings.custom_accent = accent.to_string();
    } else {
        settings.custom_accent = "#fa2d48".to_string();
    }
    settings.lyrics_offset_sec = if settings.lyrics_offset_sec.is_finite() {
        settings.lyrics_offset_sec.clamp(-2.0, 2.0)
    } else {
        0.0
    };
    settings.crossfade_sec = if settings.crossfade_sec.is_finite() {
        settings.crossfade_sec.clamp(0.0, 12.0)
    } else {
        0.0
    };
    settings
}

// ---------------- Library Commands ----------------

#[tauri::command]
fn get_library_bootstrap(state: State<'_, AppState>) -> Result<LibraryBootstrap, String> {
    let tracks = state.db.get_all_tracks()?;
    let folders = state.db.get_folders()?;
    let queues = state.db.get_all_queues()?;
    let stored_active = state.db.get_setting("active_queue_id")?;
    let active_queue_id = stored_active
        .filter(|id| queues.iter().any(|q| q.id == *id))
        .or_else(|| queues.first().map(|q| q.id.clone()))
        .unwrap_or_else(|| "main".to_string());
    let playlists = state.db.get_all_playlists()?;
    let eq = state.db.get_eq_config()?;
    let player = state.audio.snapshot_state();
    let settings = state.db.get_app_settings()?;

    Ok(LibraryBootstrap {
        tracks,
        folders,
        queues,
        active_queue_id,
        playlists,
        eq,
        player,
        settings,
    })
}

#[tauri::command]
async fn add_music_folders(
    app: AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<Track>, String> {
    if paths.is_empty() {
        return state.db.get_all_tracks();
    }

    let valid_paths: Vec<String> = paths
        .into_iter()
        .map(|p| db::normalize_path_str(&p))
        .filter(|p| !p.is_empty() && Path::new(p).is_dir())
        .collect();

    if valid_paths.is_empty() {
        return Err("No valid music folders selected".to_string());
    }

    state.db.add_folders(&valid_paths)?;
    let db = state.db.clone();
    let tracks = tauri::async_runtime::spawn_blocking(move || library::scanner::scan_library(&app, &db))
        .await
        .map_err(|e| format!("Scan task failed: {e}"))??;
    sync_active_queue_after_library_change(&state)?;
    Ok(tracks)
}

#[tauri::command]
fn remove_music_folder(state: State<'_, AppState>, path: String) -> Result<Vec<Track>, String> {
    state.db.remove_folder(&path)?;
    sync_active_queue_after_library_change(&state)?;
    state.db.get_all_tracks()
}

#[tauri::command]
async fn rescan_library(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let db = state.db.clone();
    let tracks = tauri::async_runtime::spawn_blocking(move || library::scanner::scan_library(&app, &db))
        .await
        .map_err(|e| format!("Rescan task failed: {e}"))??;
    sync_active_queue_after_library_change(&state)?;
    Ok(tracks)
}

#[tauri::command]
fn toggle_favorite(state: State<'_, AppState>, track_id: String) -> Result<bool, String> {
    state.db.toggle_favorite(&track_id)
}

#[tauri::command]
fn reveal_in_explorer(file_path: String) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("File path cannot be empty".to_string());
    }
    let path = Path::new(trimmed);
    if !path.exists() {
        return Err("File does not exist on disk".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        let resolved = std::fs::canonicalize(path)
            .map(|p| db::normalize_path_str(&p.to_string_lossy()))
            .unwrap_or_else(|_| db::normalize_path_str(trimmed));
        let arg = format_windows_explorer_select_arg(&resolved)?;
        Command::new("explorer")
            .raw_arg(arg)
            .spawn()
            .map_err(|e| format!("Failed opening Explorer: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", trimmed])
            .spawn()
            .map_err(|e| format!("Failed opening Finder: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(parent) = path.parent() {
            Command::new("xdg-open")
                .arg(parent)
                .spawn()
                .map_err(|e| format!("Failed opening file manager: {e}"))?;
        }
        return Ok(());
    }
}

fn apply_window_theme(app: &AppHandle, theme_name: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let native_theme = if theme_name == "light" {
            Theme::Light
        } else {
            Theme::Dark
        };
        let _ = win.set_theme(Some(native_theme));
    }
}

#[tauri::command]
fn save_app_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<(), String> {
    let clean = sanitize_app_settings(settings);
    apply_window_theme(&app, &clean.theme);
    state
        .audio
        .set_audio_preferences(clean.crossfade_sec, clean.sound_check);
    state.db.save_app_settings(&clean)
}

// ---------------- Multiple Independent Queues ----------------

#[tauri::command]
fn get_queues(state: State<'_, AppState>) -> Result<Vec<Queue>, String> {
    state.db.get_all_queues()
}

#[tauri::command]
fn create_queue(state: State<'_, AppState>, name: String) -> Result<Queue, String> {
    state.db.create_queue(&name)
}

#[tauri::command]
fn switch_queue(state: State<'_, AppState>, queue_id: String) -> Result<PlayerState, String> {
    state.audio.switch_queue(queue_id)
}

#[tauri::command]
fn rename_queue(state: State<'_, AppState>, queue_id: String, name: String) -> Result<(), String> {
    state.db.rename_queue(&queue_id, &name)
}

#[tauri::command]
fn duplicate_queue(state: State<'_, AppState>, queue_id: String) -> Result<Queue, String> {
    state.db.duplicate_queue(&queue_id)
}

#[tauri::command]
fn delete_queue(state: State<'_, AppState>, queue_id: String) -> Result<PlayerState, String> {
    let active = state.audio.snapshot_state().active_queue_id;
    state.db.delete_queue(&queue_id)?;
    if active == queue_id {
        let next_active = state
            .db
            .get_setting("active_queue_id")?
            .unwrap_or_else(|| "main".to_string());
        return state.audio.switch_queue(next_active);
    }
    Ok(state.audio.snapshot_state())
}

#[tauri::command]
fn set_queue_tracks(
    state: State<'_, AppState>,
    queue_id: String,
    track_ids: Vec<String>,
    start_index: usize,
    auto_play: bool,
) -> Result<(Queue, PlayerState), String> {
    let updated = state
        .db
        .set_queue_tracks(&queue_id, &track_ids, start_index, 0.0)?;
    let p_state = if queue_id == state.audio.snapshot_state().active_queue_id {
        state
            .audio
            .sync_queue_mutation(updated.clone(), Some(auto_play), true)?
    } else {
        state.audio.snapshot_state()
    };
    Ok((updated, p_state))
}

#[tauri::command]
fn enqueue_tracks(
    state: State<'_, AppState>,
    queue_id: String,
    track_ids: Vec<String>,
    mode: String,
) -> Result<Queue, String> {
    let (updated, was_empty) = state
        .db
        .enqueue_tracks_checked(&queue_id, &track_ids, &mode)?;
    if !track_ids.is_empty() && queue_id == state.audio.snapshot_state().active_queue_id {
        let auto_play = if was_empty { Some(false) } else { None };
        let _ = state
            .audio
            .sync_queue_mutation(updated.clone(), auto_play, was_empty);
    }
    Ok(updated)
}

#[tauri::command]
fn reorder_queue_track(
    state: State<'_, AppState>,
    queue_id: String,
    from_index: usize,
    to_index: usize,
) -> Result<Queue, String> {
    let updated = state
        .db
        .reorder_queue_track(&queue_id, from_index, to_index)?;
    if queue_id == state.audio.snapshot_state().active_queue_id {
        let _ = state
            .audio
            .sync_queue_mutation(updated.clone(), None, false);
    }
    Ok(updated)
}

#[tauri::command]
fn remove_queue_track(
    state: State<'_, AppState>,
    queue_id: String,
    index: usize,
) -> Result<(Queue, PlayerState), String> {
    let (updated, removed_current) = state.db.remove_queue_track(&queue_id, index)?;
    let p_state = if queue_id == state.audio.snapshot_state().active_queue_id {
        state
            .audio
            .sync_queue_mutation(updated.clone(), None, removed_current)?
    } else {
        state.audio.snapshot_state()
    };
    Ok((updated, p_state))
}

#[tauri::command]
fn clear_queue(
    state: State<'_, AppState>,
    queue_id: String,
) -> Result<(Queue, PlayerState), String> {
    let updated = state.db.clear_queue(&queue_id)?;
    let p_state = if queue_id == state.audio.snapshot_state().active_queue_id {
        state
            .audio
            .sync_queue_mutation(updated.clone(), Some(false), true)?
    } else {
        state.audio.snapshot_state()
    };
    Ok((updated, p_state))
}

// ---------------- Playback & DSP Commands ----------------

#[tauri::command]
fn player_play_index(state: State<'_, AppState>, index: usize) -> Result<PlayerState, String> {
    state.audio.play_index(index)
}

#[tauri::command]
fn player_toggle_pause(state: State<'_, AppState>) -> Result<PlayerState, String> {
    state.audio.toggle_pause()
}

#[tauri::command]
fn player_next(state: State<'_, AppState>) -> Result<PlayerState, String> {
    state.audio.next()
}

#[tauri::command]
fn player_prev(state: State<'_, AppState>) -> Result<PlayerState, String> {
    state.audio.prev()
}

#[tauri::command]
fn player_seek(state: State<'_, AppState>, position_sec: f64) -> Result<PlayerState, String> {
    if !position_sec.is_finite() {
        return Err("Invalid seek position".to_string());
    }
    state.audio.seek(position_sec.max(0.0))
}

#[tauri::command]
fn player_jump(state: State<'_, AppState>, delta_sec: f64) -> Result<PlayerState, String> {
    if !delta_sec.is_finite() {
        return Err("Invalid jump offset".to_string());
    }
    state.audio.jump(delta_sec)
}

#[tauri::command]
fn player_set_volume(state: State<'_, AppState>, volume: f32) -> Result<PlayerState, String> {
    if !volume.is_finite() {
        return Err("Invalid volume value".to_string());
    }
    state.audio.set_volume(volume.clamp(0.0, 1.0))
}

#[tauri::command]
fn player_set_speed(state: State<'_, AppState>, speed: f32) -> Result<PlayerState, String> {
    if !speed.is_finite() {
        return Err("Invalid playback speed".to_string());
    }
    state.audio.set_speed(speed.clamp(0.5, 2.0))
}

#[tauri::command]
fn player_set_shuffle(state: State<'_, AppState>, enabled: bool) -> Result<PlayerState, String> {
    state.audio.set_shuffle(enabled)
}

#[tauri::command]
fn player_set_repeat(state: State<'_, AppState>, mode: String) -> Result<PlayerState, String> {
    state.audio.set_repeat(mode)
}

#[tauri::command]
fn player_set_ab_loop(
    state: State<'_, AppState>,
    point_a: Option<f64>,
    point_b: Option<f64>,
) -> Result<PlayerState, String> {
    let (clean_a, clean_b) = validate_ab_loop(point_a, point_b)?;
    state.audio.set_ab_loop(clean_a, clean_b)
}

#[tauri::command]
fn player_set_eq(state: State<'_, AppState>, config: EqConfig) -> Result<(), String> {
    state.audio.set_eq(sanitize_eq_config(config))
}

#[tauri::command]
fn player_set_sleep_timer(
    state: State<'_, AppState>,
    minutes: Option<u32>,
    stop_after_track: bool,
) -> Result<PlayerState, String> {
    state.audio.set_sleep_timer(minutes, stop_after_track)
}

// ---------------- Playlists, Lyrics & Tags ----------------

#[tauri::command]
fn create_playlist(state: State<'_, AppState>, name: String) -> Result<Playlist, String> {
    state.db.create_playlist(&name)
}

#[tauri::command]
fn rename_playlist(state: State<'_, AppState>, id: String, name: String) -> Result<(), String> {
    state.db.rename_playlist(&id, &name)
}

#[tauri::command]
fn delete_playlist(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.db.delete_playlist(&id)
}

#[tauri::command]
fn add_to_playlist(
    state: State<'_, AppState>,
    playlist_id: String,
    track_ids: Vec<String>,
) -> Result<(), String> {
    state.db.add_to_playlist(&playlist_id, &track_ids)
}

#[tauri::command]
fn remove_from_playlist(
    state: State<'_, AppState>,
    playlist_id: String,
    track_id: String,
) -> Result<(), String> {
    state.db.remove_from_playlist(&playlist_id, &track_id)
}

#[tauri::command]
fn get_lyrics(state: State<'_, AppState>, track_id: String) -> Result<LyricsData, String> {
    let track = state
        .db
        .get_track_by_id(&track_id)?
        .ok_or_else(|| "Track not found".to_string())?;
    lyrics::get_lyrics(&track_id, &track.file_path)
}

#[tauri::command]
fn save_lyrics(
    state: State<'_, AppState>,
    track_id: String,
    content: String,
) -> Result<LyricsData, String> {
    let track = state
        .db
        .get_track_by_id(&track_id)?
        .ok_or_else(|| "Track not found".to_string())?;
    let res = lyrics::save_lyrics(&track_id, &track.file_path, &content)?;
    state
        .db
        .set_track_has_lyrics(&track_id, !res.raw_content.trim().is_empty())?;
    Ok(res)
}

#[tauri::command]
async fn update_track_tags(
    state: State<'_, AppState>,
    payload: TagUpdatePayload,
) -> Result<Track, String> {
    let existing = state
        .db
        .get_track_by_id(&payload.track_id)?
        .ok_or_else(|| "Track not found".to_string())?;

    // Unload file handle on Windows if this track is currently open in the audio engine
    let suspended = state.audio.suspend_for_tag_edit(&payload.track_id);

    let existing_for_write = existing.clone();
    let covers_dir = state.db.covers_dir.clone();
    let write_res = tauri::async_runtime::spawn_blocking(move || {
        library::tags::write_track_tags(&existing_for_write, &payload, &covers_dir)
    })
    .await
    .map_err(|e| format!("Tag edit task failed: {e}"))?;

    match write_res {
        Ok(updated) => {
            let db_res = state.db.update_single_track(&updated);
            if let Some((saved_pos, was_playing)) = suspended {
                let _ = state
                    .audio
                    .resume_after_tag_edit(updated.clone(), saved_pos, was_playing);
            }
            db_res?;
            Ok(updated)
        }
        Err(err) => {
            if let Some((saved_pos, was_playing)) = suspended {
                let _ = state
                    .audio
                    .resume_after_tag_edit(existing, saved_pos, was_playing);
            }
            Err(err)
        }
    }
}

thread_local! {
    static OS_MEDIA_CONTROLS: std::cell::RefCell<Option<souvlaki::MediaControls>> =
        const { std::cell::RefCell::new(None) };
}

fn path_to_file_uri(path: &std::path::Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    encode_path_str_to_file_uri(&path.to_string_lossy())
}

fn encode_path_str_to_file_uri(raw: &str) -> Option<String> {
    if raw.trim().is_empty() {
        return None;
    }
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    let slashed = stripped.replace('\\', "/");
    let mut uri = String::with_capacity(slashed.len() + 12);
    if slashed.starts_with('/') {
        uri.push_str("file://");
    } else {
        uri.push_str("file:///");
    }
    for ch in slashed.chars() {
        match ch {
            '%' => uri.push_str("%25"),
            ' ' => uri.push_str("%20"),
            '#' => uri.push_str("%23"),
            '?' => uri.push_str("%3F"),
            _ => uri.push(ch),
        }
    }
    Some(uri)
}

fn init_os_media_controls(app: &AppHandle, audio: AudioEngineHandle) {
    use souvlaki::{
        MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition,
        PlatformConfig, SeekDirection,
    };

    #[cfg(target_os = "windows")]
    let hwnd = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as *mut std::ffi::c_void);
    #[cfg(not(target_os = "windows"))]
    let hwnd: Option<*mut std::ffi::c_void> = None;

    #[cfg(target_os = "windows")]
    if hwnd.is_none() {
        return;
    }

    let config = PlatformConfig {
        display_name: "Musicolet Studio",
        dbus_name: "com.musicolet.studio",
        hwnd,
    };

    let Ok(mut controls) = MediaControls::new(config) else {
        return;
    };

    let event_audio = audio.clone();
    let event_app = app.clone();
    if controls
        .attach(move |event: MediaControlEvent| match event {
            MediaControlEvent::Play => {
                let _ = event_audio.set_playing(true);
            }
            MediaControlEvent::Pause | MediaControlEvent::Stop => {
                let _ = event_audio.set_playing(false);
            }
            MediaControlEvent::Toggle => {
                let _ = event_audio.toggle_pause();
            }
            MediaControlEvent::Next => {
                let _ = event_audio.next();
            }
            MediaControlEvent::Previous => {
                let _ = event_audio.prev();
            }
            MediaControlEvent::Seek(dir) => {
                let delta = match dir {
                    SeekDirection::Forward => 10.0,
                    SeekDirection::Backward => -10.0,
                };
                let _ = event_audio.jump(delta);
            }
            MediaControlEvent::SeekBy(dir, dur) => {
                let d = dur.as_secs_f64();
                let delta = match dir {
                    SeekDirection::Forward => d,
                    SeekDirection::Backward => -d,
                };
                let _ = event_audio.jump(delta);
            }
            MediaControlEvent::SetPosition(MediaPosition(pos)) => {
                let _ = event_audio.seek(pos.as_secs_f64());
            }
            MediaControlEvent::Raise => {
                if let Some(win) = event_app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            _ => {}
        })
        .is_err()
    {
        return;
    }

    OS_MEDIA_CONTROLS.with(|cell| {
        *cell.borrow_mut() = Some(controls);
    });

    let app_for_updates = app.clone();
    let cb: audio::engine::OsMediaCallback = std::sync::Arc::new(move |update| {
        let _ = app_for_updates.run_on_main_thread(move || {
            OS_MEDIA_CONTROLS.with(|cell| {
                let mut borrow = cell.borrow_mut();
                let Some(ref mut controls) = *borrow else {
                    return;
                };
                if !update.has_track {
                    let _ = controls.set_playback(MediaPlayback::Stopped);
                    return;
                }
                if update.metadata_changed {
                    let cover_url = update
                        .cover_path
                        .as_ref()
                        .and_then(|p| path_to_file_uri(std::path::Path::new(p)));
                    let dur = if update.duration_sec.is_finite() && update.duration_sec > 0.0 {
                        Some(std::time::Duration::from_secs_f64(update.duration_sec))
                    } else {
                        None
                    };
                    let _ = controls.set_metadata(MediaMetadata {
                        title: update.title.as_deref(),
                        artist: update.artist.as_deref(),
                        album: update.album.as_deref(),
                        cover_url: cover_url.as_deref(),
                        duration: dur,
                    });
                }
                let pos_sec = if update.position_sec.is_finite() {
                    update.position_sec.max(0.0)
                } else {
                    0.0
                };
                let pos = Some(MediaPosition(std::time::Duration::from_secs_f64(pos_sec)));
                let playback = if update.is_playing {
                    MediaPlayback::Playing { progress: pos }
                } else {
                    MediaPlayback::Paused { progress: pos }
                };
                let _ = controls.set_playback(playback);
            });
        });
    });
    audio.set_os_media_handler(cb);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let db = Database::init().map_err(std::io::Error::other)?;
            if let Ok(settings) = db.get_app_settings() {
                apply_window_theme(app.handle(), &settings.theme);
            }
            let audio = AudioEngineHandle::spawn(app.handle().clone(), db.clone());
            init_os_media_controls(app.handle(), audio.clone());
            app.manage(AppState { db, audio });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                if let Some(state) = window.try_state::<AppState>() {
                    state.audio.flush_cursor();
                    let snap = state.audio.snapshot_state();
                    if !snap.active_queue_id.is_empty() {
                        let _ = state.db.save_queue_playback_cursor(
                            &snap.active_queue_id,
                            snap.current_index,
                            snap.position_sec,
                        );
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_library_bootstrap,
            add_music_folders,
            remove_music_folder,
            rescan_library,
            toggle_favorite,
            reveal_in_explorer,
            save_app_settings,
            get_queues,
            create_queue,
            switch_queue,
            rename_queue,
            duplicate_queue,
            delete_queue,
            set_queue_tracks,
            enqueue_tracks,
            reorder_queue_track,
            remove_queue_track,
            clear_queue,
            player_play_index,
            player_toggle_pause,
            player_next,
            player_prev,
            player_seek,
            player_jump,
            player_set_volume,
            player_set_speed,
            player_set_shuffle,
            player_set_repeat,
            player_set_ab_loop,
            player_set_eq,
            player_set_sleep_timer,
            create_playlist,
            rename_playlist,
            delete_playlist,
            add_to_playlist,
            remove_from_playlist,
            get_lyrics,
            save_lyrics,
            update_track_tags,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_explorer_arg_quotes_spaces_commas_and_strips_extended_prefix() {
        assert_eq!(
            format_windows_explorer_select_arg(r"\\?\C:\My Music\Artist, The\01, Song & Co.mp3")
                .unwrap(),
            r#"/select,"C:\My Music\Artist, The\01, Song & Co.mp3""#
        );
        assert_eq!(
            format_windows_explorer_select_arg("C:/Music/Track.flac").unwrap(),
            r#"/select,"C:\Music\Track.flac""#
        );
        assert!(format_windows_explorer_select_arg("").is_err());
        assert!(format_windows_explorer_select_arg(r#"C:\bad"path.mp3"#).is_err());
    }

    #[test]
    fn eq_and_ab_loop_validation_sanitize_non_finite_and_out_of_bounds() {
        let dirty = EqConfig {
            enabled: true,
            preset_name: "  ".to_string(),
            preamp_db: f32::NAN,
            bass_boost: 50.0,
            bands: [f32::INFINITY, -50.0, 6.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        };
        let clean = sanitize_eq_config(dirty);
        assert_eq!(clean.preset_name, "Custom");
        assert_eq!(clean.preamp_db, 0.0);
        assert_eq!(clean.bass_boost, 24.0);
        assert_eq!(clean.bands[0], 0.0);
        assert_eq!(clean.bands[1], -24.0);
        assert_eq!(clean.bands[2], 6.0);

        assert!(validate_ab_loop(Some(f64::NAN), None).is_err());
        assert!(validate_ab_loop(Some(20.0), Some(10.0)).is_err());
        assert_eq!(
            validate_ab_loop(Some(-2.0), Some(10.0)).unwrap(),
            (Some(0.0), Some(10.0))
        );
    }

    #[test]
    fn sanitize_app_settings_validates_hex_and_file_uri_encodes_special_chars() {
        let mut bad = AppSettings::default();
        bad.custom_accent = "javascript:alert(1)".to_string();
        bad.theme = "neon".to_string();
        let clean = sanitize_app_settings(bad);
        assert_eq!(clean.custom_accent, "#fa2d48");
        assert_eq!(clean.theme, "dark");

        let mut short_hex = AppSettings::default();
        short_hex.custom_accent = "#abc".to_string();
        assert_eq!(sanitize_app_settings(short_hex).custom_accent, "#abc");

        assert_eq!(
            encode_path_str_to_file_uri(r"\\?\C:\My Music\100% #1?\cover art.jpg").unwrap(),
            "file:///C:/My%20Music/100%25%20%231%3F/cover%20art.jpg"
        );
        assert_eq!(
            encode_path_str_to_file_uri("/home/user/Music Folder/art #2.png").unwrap(),
            "file:///home/user/Music%20Folder/art%20%232.png"
        );
    }
}
