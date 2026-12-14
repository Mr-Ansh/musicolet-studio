use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub file_path: String,
    pub folder_path: String,
    pub file_name: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: String,
    pub year: Option<u32>,
    pub track_number: Option<u32>,
    pub duration_sec: f64,
    pub bitrate_kbps: Option<u32>,
    pub sample_rate: Option<u32>,
    #[serde(default)]
    pub disc_number: Option<u32>,
    #[serde(default)]
    pub bit_depth: Option<u32>,
    #[serde(default)]
    pub channels: Option<u16>,
    #[serde(default)]
    pub replay_gain_db: Option<f32>,
    pub format: String,
    pub cover_path: Option<String>,
    pub has_lyrics: bool,
    pub is_favorite: bool,
    pub play_count: u32,
    pub last_played_at: Option<i64>,
    pub added_at: i64,
    pub file_modified_at: i64,
    pub file_size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub id: String,
    pub name: String,
    pub track_ids: Vec<String>,
    pub current_index: usize,
    pub saved_position_sec: f64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub track_ids: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqConfig {
    pub enabled: bool,
    pub preset_name: String,
    pub preamp_db: f32,
    pub bass_boost: f32,
    pub bands: [f32; 10],
}

impl Default for EqConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            preset_name: "Flat".to_string(),
            preamp_db: 0.0,
            bass_boost: 0.0,
            bands: [0.0; 10],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub active_queue_id: String,
    pub current_track_id: Option<String>,
    pub current_index: usize,
    pub is_playing: bool,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub volume: f32,
    pub speed: f32,
    pub shuffle: bool,
    pub repeat_mode: String,
    pub loop_a: Option<f64>,
    pub loop_b: Option<f64>,
    pub sleep_timer_remaining_sec: Option<f64>,
    pub sleep_after_track: bool,
}

impl Default for PlayerState {
    fn default() -> Self {
        Self {
            active_queue_id: "main".to_string(),
            current_track_id: None,
            current_index: 0,
            is_playing: false,
            position_sec: 0.0,
            duration_sec: 0.0,
            volume: 0.85,
            speed: 1.0,
            shuffle: false,
            repeat_mode: "off".to_string(),
            loop_a: None,
            loop_b: None,
            sleep_timer_remaining_sec: None,
            sleep_after_track: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricWord {
    pub time_sec: Option<f64>,
    #[serde(default)]
    pub end_time_sec: Option<f64>,
    pub text: String,
    #[serde(default)]
    pub is_background: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time_sec: Option<f64>,
    #[serde(default)]
    pub end_time_sec: Option<f64>,
    pub text: String,
    #[serde(default)]
    pub words: Vec<LyricWord>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub is_background: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsData {
    pub track_id: String,
    pub source: String,
    pub lrc_path: String,
    pub is_synced: bool,
    pub raw_content: String,
    pub lines: Vec<LyricLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String,
    pub use_dynamic_accent: bool,
    pub custom_accent: String,
    #[serde(default)]
    pub lyrics_offset_sec: f64,
    #[serde(default)]
    pub crossfade_sec: f32,
    #[serde(default)]
    pub sound_check: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "dark".to_string(),
            use_dynamic_accent: true,
            custom_accent: "#fa2d48".to_string(),
            lyrics_offset_sec: 0.0,
            crossfade_sec: 0.0,
            sound_check: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryBootstrap {
    pub tracks: Vec<Track>,
    pub folders: Vec<String>,
    pub queues: Vec<Queue>,
    pub active_queue_id: String,
    pub playlists: Vec<Playlist>,
    pub eq: EqConfig,
    pub player: PlayerState,
    pub settings: AppSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressPayload {
    pub scanned: usize,
    pub total: usize,
    pub current_file: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagUpdatePayload {
    pub track_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: String,
    pub year: Option<u32>,
    pub track_number: Option<u32>,
    pub new_cover_path: Option<String>,
    pub remove_cover: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerTickPayload {
    pub position_sec: f64,
    pub duration_sec: f64,
    pub is_playing: bool,
    pub current_track_id: Option<String>,
    pub current_index: usize,
    pub active_queue_id: String,
    pub sleep_timer_remaining_sec: Option<f64>,
    pub sleep_after_track: bool,
    pub loop_a: Option<f64>,
    pub loop_b: Option<f64>,
    pub speed: f32,
    pub server_time_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpectrumPayload {
    pub bars: Vec<f32>,
}
