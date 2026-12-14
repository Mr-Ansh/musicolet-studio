use std::f32::consts::FRAC_PI_2;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait};
use crossbeam_channel::{Receiver, RecvTimeoutError, Sender};
use rand::RngExt;
use rodio::{OutputStream, OutputStreamHandle, Sink, Source};
use tauri::{AppHandle, Emitter};

use crate::audio::decoder::{HiResDecoder, StudioAudioSource};
use crate::audio::dsp::{DspSource, SharedDspParams, SpectrumAnalyzer, SpectrumRing};
use crate::db::Database;
use crate::models::{
    EqConfig, PlayerState, PlayerTickPayload, Queue, SpectrumPayload, Track,
};

const SLEEP_FADE_SECS: f32 = 10.0;
const MAX_SLEEP_MINUTES: u32 = 1440;

#[inline]
fn sanitize_non_negative_sec(v: f64) -> f64 {
    if v.is_finite() {
        v.max(0.0)
    } else {
        0.0
    }
}

#[inline]
fn sanitize_ab_loop(point_a: Option<f64>, point_b: Option<f64>) -> (Option<f64>, Option<f64>) {
    let a = point_a.filter(|v| v.is_finite()).map(|v| v.max(0.0));
    let b = point_b.filter(|v| v.is_finite()).map(|v| v.max(0.0));
    (a, b)
}

#[inline]
fn compute_effective_volume(base_volume: f32, sleep_deadline: Option<Instant>, now: Instant) -> f32 {
    let base = if base_volume.is_finite() {
        base_volume.clamp(0.0, 1.0)
    } else {
        0.85
    };
    if let Some(deadline) = sleep_deadline {
        if deadline <= now {
            return 0.0;
        }
        let rem = (deadline - now).as_secs_f32();
        if rem < SLEEP_FADE_SECS {
            return base * (rem / SLEEP_FADE_SECS).clamp(0.0, 1.0);
        }
    }
    base
}

#[inline]
fn compute_sleep_remaining_sec(sleep_deadline: Option<Instant>, now: Instant) -> Option<f64> {
    sleep_deadline.map(|d| {
        if d > now {
            (d - now).as_secs_f64()
        } else {
            0.0
        }
    })
}

#[inline]
fn compute_sleep_deadline(minutes: Option<u32>, now: Instant) -> Option<Instant> {
    minutes
        .filter(|&m| m > 0)
        .map(|m| now + Duration::from_secs(u64::from(m.min(MAX_SLEEP_MINUTES)) * 60))
}

#[inline]
fn should_loop_ab(
    loop_a: Option<f64>,
    loop_b: Option<f64>,
    pos_sec: f64,
    track_ended: bool,
) -> Option<f64> {
    if let (Some(a), Some(b)) = (loop_a, loop_b) {
        if b > a + 0.05 && (pos_sec >= b || track_ended) {
            return Some(a);
        }
    }
    None
}

#[inline]
fn linear_gain_for_volume(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0).powf(2.2)
    } else {
        0.0
    }
}

#[derive(Debug, Clone)]
pub struct OsMediaUpdate {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub cover_path: Option<String>,
    pub duration_sec: f64,
    pub position_sec: f64,
    pub is_playing: bool,
    pub has_track: bool,
    pub metadata_changed: bool,
}

pub type OsMediaCallback = Arc<dyn Fn(OsMediaUpdate) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct QueueTrackTarget {
    queue_id: String,
    index: usize,
    track_id: String,
    from_repeat_one: bool,
}

struct PredecodedReady {
    target: QueueTrackTarget,
    track: Track,
    decoder_dur: f64,
    sample_rate: u32,
    counter: Arc<AtomicU64>,
    dsp: DspSource<StudioAudioSource>,
    out_ch: u16,
    out_sr: u32,
}

struct QueuedGaplessTrack {
    target: QueueTrackTarget,
    track: Track,
    decoder_dur: f64,
    sample_rate: u32,
    counter: Arc<AtomicU64>,
}

struct CrossfadeOut {
    sink: Sink,
    started_at: Instant,
    duration_sec: f32,
}

pub enum AudioCmd {
    LoadInitial,
    PlayIndex {
        index: usize,
        reply: Sender<Result<PlayerState, String>>,
    },
    TogglePause {
        reply: Sender<Result<PlayerState, String>>,
    },
    SetPlaying {
        playing: bool,
        reply: Sender<Result<PlayerState, String>>,
    },
    Next {
        reply: Sender<Result<PlayerState, String>>,
    },
    Prev {
        reply: Sender<Result<PlayerState, String>>,
    },
    Seek {
        position_sec: f64,
        reply: Sender<Result<PlayerState, String>>,
    },
    Jump {
        delta_sec: f64,
        reply: Sender<Result<PlayerState, String>>,
    },
    SetVolume {
        volume: f32,
        reply: Sender<Result<PlayerState, String>>,
    },
    SetSpeed {
        speed: f32,
        reply: Sender<Result<PlayerState, String>>,
    },
    SetShuffle {
        enabled: bool,
        reply: Sender<Result<PlayerState, String>>,
    },
    SetRepeat {
        mode: String,
        reply: Sender<Result<PlayerState, String>>,
    },
    SetAbLoop {
        point_a: Option<f64>,
        point_b: Option<f64>,
        reply: Sender<Result<PlayerState, String>>,
    },
    SetEq {
        config: EqConfig,
        reply: Sender<Result<(), String>>,
    },
    SetAudioPreferences {
        crossfade_sec: f32,
        sound_check: bool,
    },
    SetOsMediaHandler {
        callback: OsMediaCallback,
    },
    SetSleepTimer {
        minutes: Option<u32>,
        stop_after_track: bool,
        reply: Sender<Result<PlayerState, String>>,
    },
    SwitchQueue {
        queue_id: String,
        reply: Sender<Result<PlayerState, String>>,
    },
    SyncQueueMutation {
        queue: Queue,
        auto_play: Option<bool>,
        reload_current: bool,
        reply: Sender<Result<PlayerState, String>>,
    },
    SuspendForTagEdit {
        track_id: String,
        reply: Sender<Option<(f64, bool)>>,
    },
    ResumeAfterTagEdit {
        track: Track,
        position_sec: f64,
        was_playing: bool,
        reply: Sender<Result<PlayerState, String>>,
    },
    FlushCursor {
        reply: Sender<()>,
    },
}

#[derive(Clone)]
pub struct AudioEngineHandle {
    tx: Sender<AudioCmd>,
    state: Arc<RwLock<PlayerState>>,
}

impl AudioEngineHandle {
    pub fn spawn(app: AppHandle, db: Database) -> Self {
        let initial_eq = db.get_eq_config().unwrap_or_default();
        let active_queue_id = db
            .get_setting("active_queue_id")
            .ok()
            .flatten()
            .unwrap_or_else(|| "main".to_string());
        let saved_vol = db
            .get_setting("player_volume")
            .ok()
            .flatten()
            .and_then(|s| s.parse::<f32>().ok())
            .filter(|v| v.is_finite())
            .unwrap_or(0.85)
            .clamp(0.0, 1.0);
        let saved_speed = db
            .get_setting("player_speed")
            .ok()
            .flatten()
            .and_then(|s| s.parse::<f32>().ok())
            .filter(|v| v.is_finite())
            .unwrap_or(1.0)
            .clamp(0.5, 2.0);
        let saved_shuffle = db
            .get_setting("player_shuffle")
            .ok()
            .flatten()
            .map(|s| s == "true")
            .unwrap_or(false);
        let saved_repeat = db
            .get_setting("player_repeat")
            .ok()
            .flatten()
            .filter(|s| s == "off" || s == "all" || s == "one")
            .unwrap_or_else(|| "off".to_string());

        let initial_state = PlayerState {
            active_queue_id,
            volume: saved_vol,
            speed: saved_speed,
            shuffle: saved_shuffle,
            repeat_mode: saved_repeat,
            ..PlayerState::default()
        };

        let state = Arc::new(RwLock::new(initial_state));
        let (tx, rx) = crossbeam_channel::unbounded();

        let state_clone = state.clone();
        std::thread::Builder::new()
            .name("musicolet-audio-engine".to_string())
            .spawn(move || {
                run_audio_thread(app, db, rx, state_clone, initial_eq);
            })
            .expect("Failed spawning audio engine thread");

        let handle = Self { tx, state };
        let _ = handle.tx.send(AudioCmd::LoadInitial);
        handle
    }

    pub fn snapshot_state(&self) -> PlayerState {
        self.state.read().map(|g| g.clone()).unwrap_or_default()
    }

    fn request<T>(&self, f: impl FnOnce(Sender<T>) -> AudioCmd) -> Result<T, String> {
        let (reply_tx, reply_rx) = crossbeam_channel::bounded(1);
        self.tx
            .send(f(reply_tx))
            .map_err(|e| format!("Audio engine channel closed: {e}"))?;
        reply_rx
            .recv()
            .map_err(|e| format!("Audio engine failed to reply: {e}"))
    }

    pub fn play_index(&self, index: usize) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::PlayIndex { index, reply })?
    }

    pub fn toggle_pause(&self) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::TogglePause { reply })?
    }

    pub fn set_playing(&self, playing: bool) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetPlaying { playing, reply })?
    }

    pub fn set_audio_preferences(&self, crossfade_sec: f32, sound_check: bool) {
        let clamped = if crossfade_sec.is_finite() {
            crossfade_sec.clamp(0.0, 12.0)
        } else {
            0.0
        };
        let _ = self.tx.send(AudioCmd::SetAudioPreferences {
            crossfade_sec: clamped,
            sound_check,
        });
    }

    pub fn set_os_media_handler(&self, callback: OsMediaCallback) {
        let _ = self.tx.send(AudioCmd::SetOsMediaHandler { callback });
    }

    pub fn next(&self) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::Next { reply })?
    }

    pub fn prev(&self) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::Prev { reply })?
    }

    pub fn seek(&self, position_sec: f64) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::Seek {
            position_sec,
            reply,
        })?
    }

    pub fn jump(&self, delta_sec: f64) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::Jump { delta_sec, reply })?
    }

    pub fn set_volume(&self, volume: f32) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetVolume { volume, reply })?
    }

    pub fn set_speed(&self, speed: f32) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetSpeed { speed, reply })?
    }

    pub fn set_shuffle(&self, enabled: bool) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetShuffle { enabled, reply })?
    }

    pub fn set_repeat(&self, mode: String) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetRepeat { mode, reply })?
    }

    pub fn set_ab_loop(
        &self,
        point_a: Option<f64>,
        point_b: Option<f64>,
    ) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetAbLoop {
            point_a,
            point_b,
            reply,
        })?
    }

    pub fn set_eq(&self, config: EqConfig) -> Result<(), String> {
        self.request(|reply| AudioCmd::SetEq { config, reply })?
    }

    pub fn set_sleep_timer(
        &self,
        minutes: Option<u32>,
        stop_after_track: bool,
    ) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SetSleepTimer {
            minutes,
            stop_after_track,
            reply,
        })?
    }

    pub fn switch_queue(&self, queue_id: String) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SwitchQueue { queue_id, reply })?
    }

    pub fn sync_queue_mutation(
        &self,
        queue: Queue,
        auto_play: Option<bool>,
        reload_current: bool,
    ) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::SyncQueueMutation {
            queue,
            auto_play,
            reload_current,
            reply,
        })?
    }

    pub fn suspend_for_tag_edit(&self, track_id: &str) -> Option<(f64, bool)> {
        self.request(|reply| AudioCmd::SuspendForTagEdit {
            track_id: track_id.to_string(),
            reply,
        })
        .ok()
        .flatten()
    }

    pub fn resume_after_tag_edit(
        &self,
        track: Track,
        position_sec: f64,
        was_playing: bool,
    ) -> Result<PlayerState, String> {
        self.request(|reply| AudioCmd::ResumeAfterTagEdit {
            track,
            position_sec,
            was_playing,
            reply,
        })?
    }

    pub fn flush_cursor(&self) {
        let (reply_tx, reply_rx) = crossbeam_channel::bounded(1);
        if self.tx.send(AudioCmd::FlushCursor { reply: reply_tx }).is_ok() {
            let _ = reply_rx.recv_timeout(Duration::from_millis(250));
        }
    }
}

const DEFAULT_OUTPUT_LATENCY_SEC: f64 = 0.075;

fn audible_position_with_latency(
    decoded_pos: f64,
    anchor_pos: f64,
    output_latency_sec: f64,
    speed: f32,
    duration_sec: f64,
) -> f64 {
    let safe_decoded = sanitize_non_negative_sec(decoded_pos);
    let safe_anchor = sanitize_non_negative_sec(anchor_pos);
    let safe_latency = if output_latency_sec.is_finite() {
        output_latency_sec.clamp(0.0, 0.25)
    } else {
        DEFAULT_OUTPUT_LATENCY_SEC
    };
    let safe_speed = if speed.is_finite() {
        f64::from(speed.clamp(0.25, 4.0))
    } else {
        1.0
    };
    let compensated = (safe_decoded - safe_latency * safe_speed).max(safe_anchor);
    if duration_sec.is_finite() && duration_sec > 0.0 {
        compensated.clamp(0.0, duration_sec)
    } else {
        compensated.max(0.0)
    }
}

struct EngineContext {
    app: AppHandle,
    db: Database,
    shared_state: Arc<RwLock<PlayerState>>,
    shared_eq: Arc<SharedDspParams>,
    spectrum_ring: Arc<Mutex<SpectrumRing>>,
    spectrum_analyzer: SpectrumAnalyzer,
    frame_pos_counter: Arc<AtomicU64>,
    loaded_sample_rate: u32,
    output_channels: u16,
    output_sample_rate: u32,
    output_latency_sec: f64,
    active_device_name: Option<String>,
    device_poll_ticks: u8,
    anchor_pos_sec: f64,
    _output_stream: Option<OutputStream>,
    stream_handle: Option<OutputStreamHandle>,
    sink: Option<Sink>,
    state: PlayerState,
    current_track: Option<Track>,
    track_loaded: bool,
    crossfade_sec: f32,
    shuffle_queue_id: String,
    shuffle_queue_len: usize,
    shuffle_order: Vec<usize>,
    shuffle_pos: usize,
    pending_wrap_order: Option<Vec<usize>>,
    predecode_tx: Sender<PredecodedReady>,
    predecode_rx: Receiver<PredecodedReady>,
    preloading_target: Option<QueueTrackTarget>,
    predecoded_ready: Option<PredecodedReady>,
    queued_gapless: Option<QueuedGaplessTrack>,
    crossfade_out: Option<CrossfadeOut>,
    track_listened_sec: f64,
    track_play_counted: bool,
    last_listen_tick: Instant,
    os_media_cb: Option<OsMediaCallback>,
    last_os_media_sync: Instant,
    spectrum_active: bool,
    sleep_deadline: Option<Instant>,
    last_db_cursor_save: Instant,
    pending_db_volume_save: Option<Instant>,
    pending_db_speed_save: Option<Instant>,
    pending_db_eq_save: Option<Instant>,
    epoch_start: Instant,
    tick_divider: u8,
}

fn current_default_device_name() -> Option<String> {
    cpal::default_host()
        .default_output_device()
        .and_then(|d| d.name().ok())
}

fn fisher_yates_shuffle(items: &mut [usize]) {
    let mut rng = rand::rng();
    for i in (1..items.len()).rev() {
        let j = rng.random_range(0..=i);
        items.swap(i, j);
    }
}

fn build_shuffle_cycle(len: usize, anchor_idx: Option<usize>, avoid_first: Option<usize>) -> Vec<usize> {
    if len == 0 {
        return Vec::new();
    }
    if let Some(anchor) = anchor_idx {
        let a = anchor.min(len - 1);
        let mut rest: Vec<usize> = (0..len).filter(|&i| i != a).collect();
        fisher_yates_shuffle(&mut rest);
        let mut out = Vec::with_capacity(len);
        out.push(a);
        out.extend(rest);
        return out;
    }
    let mut out: Vec<usize> = (0..len).collect();
    fisher_yates_shuffle(&mut out);
    if len > 1 {
        if let Some(avoid) = avoid_first {
            if out.first().copied() == Some(avoid) {
                let mut rng = rand::rng();
                let swap_idx = rng.random_range(1..len);
                out.swap(0, swap_idx);
            }
        }
    }
    out
}

impl EngineContext {
    fn ensure_sink(&mut self) -> Result<(), String> {
        if self.sink.is_some() {
            return Ok(());
        }

        let (stream, handle, out_ch, out_sr, latency_sec) = open_best_output_stream()?;
        let sink = Sink::try_new(&handle)
            .map_err(|e| format!("Failed creating audio sink: {e}"))?;
        sink.set_volume(linear_gain_for_volume(self.effective_volume()));
        sink.set_speed(self.state.speed);
        sink.pause();
        self.output_channels = out_ch;
        self.output_sample_rate = out_sr;
        self.output_latency_sec = latency_sec;
        self.active_device_name = current_default_device_name();
        self._output_stream = Some(stream);
        self.stream_handle = Some(handle);
        self.sink = Some(sink);
        Ok(())
    }

    fn current_pos_sec(&self) -> f64 {
        if !self.track_loaded {
            return sanitize_non_negative_sec(self.state.position_sec);
        }
        let frames = self.frame_pos_counter.load(Ordering::Relaxed);
        let decoded_pos = frames as f64 / f64::from(self.loaded_sample_rate.max(8000));
        audible_position_with_latency(
            decoded_pos,
            self.anchor_pos_sec,
            self.output_latency_sec,
            self.state.speed,
            self.state.duration_sec,
        )
    }

    fn effective_volume(&self) -> f32 {
        compute_effective_volume(self.state.volume, self.sleep_deadline, Instant::now())
    }

    fn apply_sink_volume(&self) {
        let master = linear_gain_for_volume(self.effective_volume());
        if let Some(ref cf) = self.crossfade_out {
            let t = (cf.started_at.elapsed().as_secs_f32() / cf.duration_sec.max(0.05)).clamp(0.0, 1.0);
            let angle = t * FRAC_PI_2;
            cf.sink.set_volume(master * angle.cos());
            if let Some(ref sink) = self.sink {
                sink.set_volume(master * angle.sin());
            }
        } else if let Some(ref sink) = self.sink {
            sink.set_volume(master);
        }
    }

    fn invalidate_preloads(&mut self) {
        self.preloading_target = None;
        self.predecoded_ready = None;
        self.queued_gapless = None;
    }

    fn stop_crossfade_out(&mut self) {
        if let Some(cf) = self.crossfade_out.take() {
            cf.sink.stop();
        }
    }

    fn notify_os_media(&mut self, metadata_changed: bool) {
        let Some(ref cb) = self.os_media_cb else {
            return;
        };
        self.last_os_media_sync = Instant::now();
        let update = if let Some(ref tr) = self.current_track {
            OsMediaUpdate {
                title: Some(tr.title.clone()),
                artist: Some(tr.artist.clone()),
                album: Some(tr.album.clone()),
                cover_path: tr.cover_path.clone(),
                duration_sec: self.state.duration_sec,
                position_sec: self.state.position_sec,
                is_playing: self.state.is_playing,
                has_track: true,
                metadata_changed,
            }
        } else {
            OsMediaUpdate {
                title: None,
                artist: None,
                album: None,
                cover_path: None,
                duration_sec: 0.0,
                position_sec: 0.0,
                is_playing: false,
                has_track: false,
                metadata_changed,
            }
        };
        cb(update);
    }

    fn reset_shuffle_cycle(&mut self) {
        self.shuffle_queue_id.clear();
        self.shuffle_queue_len = 0;
        self.shuffle_order.clear();
        self.shuffle_pos = 0;
        self.pending_wrap_order = None;
    }

    fn ensure_shuffle_order(&mut self, queue_id: &str, len: usize, anchor_idx: usize) {
        if !self.state.shuffle || len == 0 {
            return;
        }
        let anchor = anchor_idx.min(len - 1);
        let needs_rebuild = self.shuffle_queue_id != queue_id
            || self.shuffle_queue_len != len
            || self.shuffle_order.len() != len;
        if needs_rebuild {
            self.shuffle_order = build_shuffle_cycle(len, Some(anchor), None);
            self.shuffle_queue_id = queue_id.to_string();
            self.shuffle_queue_len = len;
            self.shuffle_pos = 0;
            self.pending_wrap_order = None;
        } else if self.shuffle_order.get(self.shuffle_pos).copied() != Some(anchor) {
            if let Some(found) = self.shuffle_order.iter().position(|&idx| idx == anchor) {
                self.shuffle_pos = found;
            } else {
                self.shuffle_order = build_shuffle_cycle(len, Some(anchor), None);
                self.shuffle_pos = 0;
                self.pending_wrap_order = None;
            }
        }
    }

    fn unload_audio(&mut self) {
        self.stop_crossfade_out();
        self.invalidate_preloads();
        if let Some(ref sink) = self.sink {
            sink.clear();
            sink.pause();
            sink.set_volume(linear_gain_for_volume(self.effective_volume()));
        }
        self.track_loaded = false;
        self.state.is_playing = false;
    }

    fn clear_empty_queue_state(&mut self) {
        self.unload_audio();
        self.current_track = None;
        self.anchor_pos_sec = 0.0;
        self.state.current_index = 0;
        self.state.current_track_id = None;
        self.state.position_sec = 0.0;
        self.state.duration_sec = 0.0;
        self.state.loop_a = None;
        self.state.loop_b = None;
        self.reset_shuffle_cycle();
        self.publish_state(true);
        self.notify_os_media(true);
    }

    fn load_track(
        &mut self,
        track: &Track,
        start_pos_sec: f64,
        auto_play: bool,
        reset_listen_stats: bool,
    ) -> Result<(), String> {
        self.stop_crossfade_out();
        self.invalidate_preloads();
        self.ensure_sink()?;
        if let Some(ref sink) = self.sink {
            sink.clear();
            sink.pause();
        }
        self.track_loaded = false;
        self.state.is_playing = false;

        let path = Path::new(&track.file_path);
        if !path.is_file() {
            self.publish_state(true);
            return Err(format!("Audio file not found: {}", track.file_path));
        }

        let decoder = match HiResDecoder::open(path) {
            Ok(d) => d,
            Err(err) => {
                self.publish_state(true);
                return Err(err);
            }
        };
        let decoder_dur = decoder
            .total_duration()
            .map(|d| d.as_secs_f64())
            .filter(|d| d.is_finite() && *d > 0.0)
            .unwrap_or_else(|| sanitize_non_negative_sec(track.duration_sec));

        let studio_src = StudioAudioSource::new(
            decoder,
            self.output_channels,
            self.output_sample_rate,
        );
        let sample_rate = studio_src.sample_rate().max(8000);

        self.loaded_sample_rate = sample_rate;
        let clean_start = sanitize_non_negative_sec(start_pos_sec);
        let clamped_start = if decoder_dur > 0.0 {
            clean_start.clamp(0.0, (decoder_dur - 0.1).max(0.0))
        } else {
            clean_start
        };

        self.frame_pos_counter.store(0, Ordering::Release);
        let mut dsp = DspSource::with_replay_gain(
            studio_src,
            self.shared_eq.clone(),
            self.spectrum_ring.clone(),
            self.frame_pos_counter.clone(),
            track.replay_gain_db,
        );

        let actual_start = if clamped_start > 0.02 {
            if dsp.try_seek(Duration::from_secs_f64(clamped_start)).is_ok() {
                clamped_start
            } else {
                0.0
            }
        } else {
            0.0
        };

        if let Some(ref sink) = self.sink {
            sink.set_speed(self.state.speed);
            sink.set_volume(linear_gain_for_volume(self.effective_volume()));
            sink.append(dsp);
            if auto_play {
                sink.play();
            } else {
                sink.pause();
            }
        }

        self.current_track = Some(track.clone());
        self.track_loaded = true;
        self.anchor_pos_sec = actual_start;
        self.state.current_track_id = Some(track.id.clone());
        self.state.duration_sec = decoder_dur;
        self.state.position_sec = actual_start;
        self.state.is_playing = auto_play;

        if reset_listen_stats {
            self.track_listened_sec = 0.0;
            self.track_play_counted = false;
        }
        self.last_listen_tick = Instant::now();

        self.publish_state(true);
        self.notify_os_media(true);
        Ok(())
    }

    fn load_queue_index(
        &mut self,
        queue: &Queue,
        index: usize,
        start_pos_sec: f64,
        auto_play: bool,
        count_play: bool,
    ) -> Result<(), String> {
        self.state.active_queue_id = queue.id.clone();
        self.state.loop_a = None;
        self.state.loop_b = None;

        if queue.track_ids.is_empty() {
            self.clear_empty_queue_state();
            return Ok(());
        }

        let clamped_idx = index.min(queue.track_ids.len() - 1);
        self.state.current_index = clamped_idx;
        let track_id = &queue.track_ids[clamped_idx];
        self.state.current_track_id = Some(track_id.clone());

        let track = match self.db.get_track_by_id(track_id)? {
            Some(t) => t,
            None => {
                self.unload_audio();
                self.state.current_track_id = None;
                self.state.position_sec = 0.0;
                self.state.duration_sec = 0.0;
                self.publish_state(true);
                return Err("Track missing from database".to_string());
            }
        };

        self.load_track(&track, start_pos_sec, auto_play, count_play)?;
        let _ = self
            .db
            .save_queue_playback_cursor(&queue.id, clamped_idx, self.state.position_sec);
        Ok(())
    }

    fn refresh_sleep_remaining(&mut self) {
        self.state.sleep_timer_remaining_sec =
            compute_sleep_remaining_sec(self.sleep_deadline, Instant::now());
    }

    fn publish_state(&mut self, emit_tick: bool) {
        self.refresh_sleep_remaining();
        self.sync_shared_state();
        if emit_tick {
            self.emit_tick();
        }
    }

    fn seek_to(&mut self, target_sec: f64) -> Result<(), String> {
        let clean_target = sanitize_non_negative_sec(target_sec);
        let clamped = if self.state.duration_sec > 0.0 {
            clean_target.clamp(0.0, self.state.duration_sec)
        } else {
            clean_target
        };

        self.stop_crossfade_out();
        let had_queued_gapless = self.queued_gapless.is_some();
        self.invalidate_preloads();

        let sink_active = !had_queued_gapless && self.sink.as_ref().is_some_and(|s| !s.empty());
        if !self.track_loaded || !sink_active {
            let resume_play = self.track_loaded && self.state.is_playing;
            if let Some(ref tid) = self.state.current_track_id.clone() {
                if let Some(track) = self.db.get_track_by_id(tid)? {
                    self.load_track(&track, clamped, resume_play, false)?;
                    return Ok(());
                }
            }
            self.state.position_sec = clamped;
            self.publish_state(true);
            self.notify_os_media(false);
            return Ok(());
        }

        let seek_ok = if let Some(ref sink) = self.sink {
            let speed_adjusted = Duration::from_secs_f64(
                (clamped / f64::from(self.state.speed.max(0.1))).max(0.0),
            );
            sink.try_seek(speed_adjusted).is_ok()
        } else {
            false
        };

        if !seek_ok {
            // Fallback: reload file cleanly at exact requested timestamp
            if let Some(ref tid) = self.state.current_track_id.clone() {
                if let Some(track) = self.db.get_track_by_id(tid)? {
                    let was_playing = self.state.is_playing;
                    self.load_track(&track, clamped, was_playing, false)?;
                    return Ok(());
                }
            }
        }

        let new_frames = (clamped * f64::from(self.loaded_sample_rate.max(8000)))
            .round()
            .max(0.0) as u64;
        self.frame_pos_counter.store(new_frames, Ordering::Release);
        self.anchor_pos_sec = clamped;
        self.state.position_sec = clamped;
        self.last_listen_tick = Instant::now();
        self.publish_state(true);
        self.notify_os_media(false);
        Ok(())
    }

    fn compute_next_target(
        &mut self,
        manual: bool,
        peek_only: bool,
    ) -> Result<Option<QueueTrackTarget>, String> {
        let queue = match self.db.get_queue(&self.state.active_queue_id)? {
            Some(q) => q,
            None => return Ok(None),
        };
        if queue.track_ids.is_empty() {
            return Ok(None);
        }

        if !manual && self.state.repeat_mode == "one" {
            let idx = self.state.current_index.min(queue.track_ids.len() - 1);
            return Ok(Some(QueueTrackTarget {
                queue_id: queue.id,
                index: idx,
                track_id: queue.track_ids[idx].clone(),
                from_repeat_one: true,
            }));
        }

        let len = queue.track_ids.len();
        let next_idx = if self.state.shuffle {
            if len == 1 {
                if self.state.repeat_mode == "all" {
                    Some(0)
                } else {
                    None
                }
            } else {
                self.ensure_shuffle_order(&queue.id, len, self.state.current_index);
                if self.shuffle_pos + 1 < len {
                    let pos = self.shuffle_pos + 1;
                    if !peek_only {
                        self.shuffle_pos = pos;
                    }
                    self.shuffle_order.get(pos).copied()
                } else if self.state.repeat_mode == "all" {
                    if self.pending_wrap_order.as_ref().is_none_or(|o| o.len() != len) {
                        self.pending_wrap_order =
                            Some(build_shuffle_cycle(len, None, Some(self.state.current_index)));
                    }
                    if peek_only {
                        self.pending_wrap_order.as_ref().and_then(|o| o.first().copied())
                    } else if let Some(cycle) = self.pending_wrap_order.take() {
                        let first = cycle.first().copied();
                        self.shuffle_order = cycle;
                        self.shuffle_pos = 0;
                        first
                    } else {
                        None
                    }
                } else {
                    None
                }
            }
        } else if self.state.current_index + 1 < len {
            Some(self.state.current_index + 1)
        } else if self.state.repeat_mode == "all" {
            Some(0)
        } else {
            None
        };

        Ok(next_idx.and_then(|idx| {
            queue.track_ids.get(idx).map(|tid| QueueTrackTarget {
                queue_id: queue.id,
                index: idx,
                track_id: tid.clone(),
                from_repeat_one: false,
            })
        }))
    }

    fn commit_target_transition_indices(&mut self, target: &QueueTrackTarget) {
        if target.from_repeat_one || !self.state.shuffle {
            self.state.current_index = target.index;
            return;
        }
        let len = self.shuffle_queue_len;
        if len > 1 && self.shuffle_queue_id == target.queue_id {
            if self.shuffle_order.get(self.shuffle_pos + 1).copied() == Some(target.index) {
                self.shuffle_pos += 1;
            } else if self
                .pending_wrap_order
                .as_ref()
                .and_then(|o| o.first().copied())
                == Some(target.index)
            {
                if let Some(cycle) = self.pending_wrap_order.take() {
                    self.shuffle_order = cycle;
                    self.shuffle_pos = 0;
                }
            } else if let Some(pos) = self.shuffle_order.iter().position(|&i| i == target.index) {
                self.shuffle_pos = pos;
            }
        }
        self.state.current_index = target.index;
    }

    fn spawn_predecode_if_needed(&mut self) {
        if !self.state.is_playing
            || self.state.sleep_after_track
            || self.crossfade_out.is_some()
            || self.queued_gapless.is_some()
            || self.state.duration_sec <= 0.5
        {
            return;
        }
        if self.state.loop_a.is_some() && self.state.loop_b.is_some() {
            return;
        }

        let remaining = (self.state.duration_sec - self.state.position_sec).max(0.0);
        let preload_window = (f64::from(self.crossfade_sec) + 4.5).max(4.5);
        if remaining > preload_window {
            return;
        }

        let target = match self.compute_next_target(false, true) {
            Ok(Some(t)) => t,
            _ => return,
        };

        if self.predecoded_ready.as_ref().is_some_and(|r| {
            r.target == target
                && r.out_ch == self.output_channels
                && r.out_sr == self.output_sample_rate
        }) {
            return;
        }
        if self.preloading_target.as_ref() == Some(&target) {
            return;
        }

        let track = match self.db.get_track_by_id(&target.track_id) {
            Ok(Some(t)) => t,
            _ => return,
        };

        self.predecoded_ready = None;
        self.preloading_target = Some(target.clone());

        let tx = self.predecode_tx.clone();
        let out_ch = self.output_channels;
        let out_sr = self.output_sample_rate;
        let shared_eq = self.shared_eq.clone();
        let spectrum_ring = self.spectrum_ring.clone();

        std::thread::Builder::new()
            .name("musicolet-predecode".to_string())
            .spawn(move || {
                let path = Path::new(&track.file_path);
                if !path.is_file() {
                    return;
                }
                let Ok(decoder) = HiResDecoder::open(path) else {
                    return;
                };
                let decoder_dur = decoder
                    .total_duration()
                    .map(|d| d.as_secs_f64())
                    .filter(|d| d.is_finite() && *d > 0.0)
                    .unwrap_or_else(|| sanitize_non_negative_sec(track.duration_sec));
                let studio_src = StudioAudioSource::new(decoder, out_ch, out_sr);
                let sample_rate = studio_src.sample_rate().max(8000);
                let counter = Arc::new(AtomicU64::new(0));
                let dsp = DspSource::with_replay_gain(
                    studio_src,
                    shared_eq,
                    spectrum_ring,
                    counter.clone(),
                    track.replay_gain_db,
                );
                let _ = tx.send(PredecodedReady {
                    target,
                    track,
                    decoder_dur,
                    sample_rate,
                    counter,
                    dsp,
                    out_ch,
                    out_sr,
                });
            })
            .ok();
    }

    fn activate_preloaded_metadata(
        &mut self,
        target: QueueTrackTarget,
        track: Track,
        decoder_dur: f64,
        sample_rate: u32,
        counter: Arc<AtomicU64>,
    ) {
        self.commit_target_transition_indices(&target);
        self.frame_pos_counter = counter;
        self.loaded_sample_rate = sample_rate;
        self.anchor_pos_sec = 0.0;
        self.current_track = Some(track.clone());
        self.track_loaded = true;
        self.state.current_track_id = Some(track.id.clone());
        self.state.duration_sec = decoder_dur;
        self.state.position_sec = 0.0;
        self.state.loop_a = None;
        self.state.loop_b = None;
        self.state.is_playing = true;
        self.track_listened_sec = 0.0;
        self.track_play_counted = false;
        self.last_listen_tick = Instant::now();
        self.preloading_target = None;
        self.predecoded_ready = None;
        let _ = self
            .db
            .save_queue_playback_cursor(&target.queue_id, target.index, 0.0);
        self.publish_state(true);
        self.notify_os_media(true);
    }

    fn advance_next(&mut self, manual: bool) -> Result<(), String> {
        self.stop_crossfade_out();
        self.queued_gapless = None;

        let target = self.compute_next_target(manual, false)?;
        if let Some(target) = target {
            if let Some(ready) = self.predecoded_ready.take() {
                if ready.target == target
                    && ready.out_ch == self.output_channels
                    && ready.out_sr == self.output_sample_rate
                {
                    self.ensure_sink()?;
                    if let Some(ref sink) = self.sink {
                        sink.clear();
                        sink.set_speed(self.state.speed);
                        sink.set_volume(linear_gain_for_volume(self.effective_volume()));
                        sink.append(ready.dsp);
                        sink.play();
                    }
                    self.activate_preloaded_metadata(
                        ready.target,
                        ready.track,
                        ready.decoder_dur,
                        ready.sample_rate,
                        ready.counter,
                    );
                    return Ok(());
                }
            }
            self.state.current_index = target.index;
            let track = match self.db.get_track_by_id(&target.track_id)? {
                Some(t) => t,
                None => return Err("Track missing from database".to_string()),
            };
            self.load_track(&track, 0.0, true, true)?;
            let _ = self
                .db
                .save_queue_playback_cursor(&target.queue_id, target.index, 0.0);
            Ok(())
        } else {
            let queue = match self.db.get_queue(&self.state.active_queue_id)? {
                Some(q) => q,
                None => return Ok(()),
            };
            if queue.track_ids.is_empty() {
                self.clear_empty_queue_state();
                return Ok(());
            }
            // Reached end of queue with repeat off
            self.unload_audio();
            self.state.current_index = 0;
            if self.state.shuffle {
                self.reset_shuffle_cycle();
            }
            if self.load_queue_index(&queue, 0, 0.0, false, false).is_err() {
                self.current_track = None;
                self.state.current_track_id = None;
                self.state.position_sec = 0.0;
                self.state.duration_sec = 0.0;
                self.publish_state(true);
                self.notify_os_media(true);
            }
            Ok(())
        }
    }

    fn advance_prev(&mut self) -> Result<(), String> {
        let cur_pos = self.current_pos_sec();
        if cur_pos > 3.5 {
            return self.seek_to(0.0);
        }
        let queue = match self.db.get_queue(&self.state.active_queue_id)? {
            Some(q) => q,
            None => return Ok(()),
        };
        if queue.track_ids.is_empty() {
            self.clear_empty_queue_state();
            return Ok(());
        }

        let len = queue.track_ids.len();
        let prev_idx = if self.state.shuffle {
            if len == 1 {
                0
            } else {
                self.ensure_shuffle_order(&queue.id, len, self.state.current_index);
                if self.shuffle_pos > 0 {
                    self.shuffle_pos -= 1;
                    self.shuffle_order[self.shuffle_pos]
                } else if self.state.repeat_mode == "all" {
                    self.shuffle_pos = len - 1;
                    self.shuffle_order[self.shuffle_pos]
                } else {
                    self.shuffle_order[0]
                }
            }
        } else if self.state.current_index > 0 {
            self.state.current_index - 1
        } else if self.state.repeat_mode == "all" {
            len - 1
        } else {
            0
        };

        self.load_queue_index(&queue, prev_idx, 0.0, true, true)
    }

    fn hot_swap_audio_device(&mut self, next_dev_name: Option<String>) {
        let cur_pos = self.current_pos_sec();
        let was_playing = self.state.is_playing;
        self.stop_crossfade_out();
        self.invalidate_preloads();
        self.sink = None;
        self.stream_handle = None;
        self._output_stream = None;
        self.active_device_name = next_dev_name;

        if self.ensure_sink().is_ok() {
            if let Some(track) = self.current_track.clone() {
                let _ = self.load_track(&track, cur_pos, was_playing, false);
            }
        }
    }

    fn sync_shared_state(&self) {
        if let Ok(mut guard) = self.shared_state.write() {
            *guard = self.state.clone();
        }
    }

    fn emit_tick(&mut self) {
        self.refresh_sleep_remaining();
        let payload = PlayerTickPayload {
            position_sec: self.state.position_sec,
            duration_sec: self.state.duration_sec,
            is_playing: self.state.is_playing,
            current_track_id: self.state.current_track_id.clone(),
            current_index: self.state.current_index,
            active_queue_id: self.state.active_queue_id.clone(),
            sleep_timer_remaining_sec: self.state.sleep_timer_remaining_sec,
            sleep_after_track: self.state.sleep_after_track,
            loop_a: self.state.loop_a,
            loop_b: self.state.loop_b,
            speed: self.state.speed,
            server_time_ms: self.epoch_start.elapsed().as_millis() as u64,
        };
        let _ = self.app.emit("player://tick", payload);
    }

    fn save_active_cursor_to_db(&self) {
        let pos = self.current_pos_sec();
        let _ = self.db.save_queue_playback_cursor(
            &self.state.active_queue_id,
            self.state.current_index,
            pos,
        );
    }

    fn flush_pending_settings_to_db(&mut self, force: bool) {
        let now = Instant::now();
        let debounce = Duration::from_millis(300);

        if let Some(deadline) = self.pending_db_volume_save {
            if force || now.saturating_duration_since(deadline) >= debounce {
                let _ = self.db.set_setting("player_volume", &self.state.volume.to_string());
                self.pending_db_volume_save = None;
            }
        }
        if let Some(deadline) = self.pending_db_speed_save {
            if force || now.saturating_duration_since(deadline) >= debounce {
                let _ = self.db.set_setting("player_speed", &self.state.speed.to_string());
                self.pending_db_speed_save = None;
            }
        }
        if let Some(deadline) = self.pending_db_eq_save {
            if force || now.saturating_duration_since(deadline) >= debounce {
                let cfg = self.shared_eq.snapshot();
                let _ = self.db.save_eq_config(&cfg);
                self.pending_db_eq_save = None;
            }
        }
    }

    fn handle_cmd(&mut self, cmd: AudioCmd) {
        match cmd {
            AudioCmd::LoadInitial => {
                if let Ok(Some(q)) = self.db.get_queue(&self.state.active_queue_id) {
                    let _ = self.load_queue_index(
                        &q,
                        q.current_index,
                        q.saved_position_sec,
                        false,
                        false,
                    );
                }
            }
            AudioCmd::PlayIndex { index, reply } => {
                let res = (|| {
                    let q = self
                        .db
                        .get_queue(&self.state.active_queue_id)?
                        .ok_or_else(|| "Active queue not found".to_string())?;
                    if self.state.shuffle && !q.track_ids.is_empty() {
                        self.ensure_shuffle_order(&q.id, q.track_ids.len(), index.min(q.track_ids.len() - 1));
                    }
                    self.load_queue_index(&q, index, 0.0, true, true)?;
                    Ok(self.state.clone())
                })();
                let _ = reply.send(res);
            }
            AudioCmd::TogglePause { reply } => {
                let res = self.set_playing_internal(!self.state.is_playing);
                let _ = reply.send(res);
            }
            AudioCmd::SetPlaying { playing, reply } => {
                let res = self.set_playing_internal(playing);
                let _ = reply.send(res);
            }
            AudioCmd::Next { reply } => {
                let res = self.advance_next(true).map(|_| self.state.clone());
                let _ = reply.send(res);
            }
            AudioCmd::Prev { reply } => {
                let res = self.advance_prev().map(|_| self.state.clone());
                let _ = reply.send(res);
            }
            AudioCmd::Seek {
                position_sec,
                reply,
            } => {
                let res = self.seek_to(position_sec).map(|_| self.state.clone());
                let _ = reply.send(res);
            }
            AudioCmd::Jump { delta_sec, reply } => {
                let delta = if delta_sec.is_finite() { delta_sec } else { 0.0 };
                let target = self.current_pos_sec() + delta;
                let res = self.seek_to(target).map(|_| self.state.clone());
                let _ = reply.send(res);
            }
            AudioCmd::SetVolume { volume, reply } => {
                let clamped = if volume.is_finite() {
                    volume.clamp(0.0, 1.0)
                } else {
                    self.state.volume
                };
                self.state.volume = clamped;
                self.apply_sink_volume();
                self.pending_db_volume_save = Some(Instant::now());
                self.publish_state(false);
                let _ = reply.send(Ok(self.state.clone()));
            }
            AudioCmd::SetSpeed { speed, reply } => {
                let clamped = if speed.is_finite() {
                    speed.clamp(0.5, 2.0)
                } else {
                    self.state.speed
                };
                self.state.speed = clamped;
                if let Some(ref sink) = self.sink {
                    sink.set_speed(clamped);
                }
                if let Some(ref cf) = self.crossfade_out {
                    cf.sink.set_speed(clamped);
                }
                self.pending_db_speed_save = Some(Instant::now());
                self.publish_state(true);
                let _ = reply.send(Ok(self.state.clone()));
            }
            AudioCmd::SetShuffle { enabled, reply } => {
                self.state.shuffle = enabled;
                self.reset_shuffle_cycle();
                self.invalidate_preloads();
                if enabled {
                    if let Ok(Some(q)) = self.db.get_queue(&self.state.active_queue_id) {
                        self.ensure_shuffle_order(&q.id, q.track_ids.len(), self.state.current_index);
                    }
                }
                let _ = self
                    .db
                    .set_setting("player_shuffle", if enabled { "true" } else { "false" });
                self.publish_state(false);
                let _ = reply.send(Ok(self.state.clone()));
            }
            AudioCmd::SetRepeat { mode, reply } => {
                let valid = if mode == "all" || mode == "one" {
                    mode
                } else {
                    "off".to_string()
                };
                self.state.repeat_mode = valid.clone();
                self.invalidate_preloads();
                let _ = self.db.set_setting("player_repeat", &valid);
                self.publish_state(false);
                let _ = reply.send(Ok(self.state.clone()));
            }
            AudioCmd::SetAbLoop {
                point_a,
                point_b,
                reply,
            } => {
                let (a, b) = sanitize_ab_loop(point_a, point_b);
                self.state.loop_a = a;
                self.state.loop_b = b;
                if a.is_some() && b.is_some() {
                    self.invalidate_preloads();
                }
                self.publish_state(true);
                let _ = reply.send(Ok(self.state.clone()));
            }
            AudioCmd::SetEq { config, reply } => {
                self.shared_eq.update(config);
                self.pending_db_eq_save = Some(Instant::now());
                let _ = reply.send(Ok(()));
            }
            AudioCmd::SetAudioPreferences {
                crossfade_sec,
                sound_check,
            } => {
                self.crossfade_sec = if crossfade_sec.is_finite() {
                    crossfade_sec.clamp(0.0, 12.0)
                } else {
                    0.0
                };
                self.shared_eq.set_sound_check(sound_check);
                self.invalidate_preloads();
            }
            AudioCmd::SetOsMediaHandler { callback } => {
                self.os_media_cb = Some(callback);
                self.notify_os_media(true);
            }
            AudioCmd::SetSleepTimer {
                minutes,
                stop_after_track,
                reply,
            } => {
                self.sleep_deadline = compute_sleep_deadline(minutes, Instant::now());
                self.state.sleep_after_track = stop_after_track;
                self.apply_sink_volume();
                self.publish_state(true);
                let _ = reply.send(Ok(self.state.clone()));
            }
            AudioCmd::SwitchQueue { queue_id, reply } => {
                let res = (|| {
                    if queue_id == self.state.active_queue_id {
                        return Ok(self.state.clone());
                    }
                    // Save outgoing queue cursor and exact timestamp first!
                    if !self.state.active_queue_id.is_empty() {
                        let exact_pos = self.current_pos_sec();
                        self.db.save_queue_playback_cursor(
                            &self.state.active_queue_id,
                            self.state.current_index,
                            exact_pos,
                        )?;
                    }
                    let was_playing = self.state.is_playing;
                    let incoming = self
                        .db
                        .get_queue(&queue_id)?
                        .ok_or_else(|| "Target queue not found".to_string())?;
                    self.db.set_setting("active_queue_id", &queue_id)?;
                    self.reset_shuffle_cycle();
                    self.load_queue_index(
                        &incoming,
                        incoming.current_index,
                        incoming.saved_position_sec,
                        was_playing,
                        false,
                    )?;
                    Ok(self.state.clone())
                })();
                let _ = reply.send(res);
            }
            AudioCmd::SyncQueueMutation {
                queue,
                auto_play,
                reload_current,
                reply,
            } => {
                let res = (|| {
                    if queue.id == self.state.active_queue_id {
                        self.invalidate_preloads();
                        if queue.track_ids.is_empty() {
                            self.clear_empty_queue_state();
                        } else if reload_current {
                            self.reset_shuffle_cycle();
                            let play_now = auto_play.unwrap_or(self.state.is_playing);
                            self.load_queue_index(
                                &queue,
                                queue.current_index,
                                0.0,
                                play_now,
                                play_now,
                            )?;
                        } else {
                            self.state.current_index = queue.current_index;
                            self.reset_shuffle_cycle();
                            if self.state.shuffle {
                                self.ensure_shuffle_order(
                                    &queue.id,
                                    queue.track_ids.len(),
                                    queue.current_index,
                                );
                            }
                            if self.state.current_track_id.is_none() {
                                let play_now = auto_play.unwrap_or(false);
                                self.load_queue_index(
                                    &queue,
                                    queue.current_index,
                                    queue.saved_position_sec,
                                    play_now,
                                    play_now,
                                )?;
                            } else {
                                self.publish_state(true);
                            }
                        }
                    }
                    Ok(self.state.clone())
                })();
                let _ = reply.send(res);
            }
            AudioCmd::SuspendForTagEdit { track_id, reply } => {
                if self.state.current_track_id.as_deref() == Some(track_id.as_str()) {
                    let pos = self.current_pos_sec();
                    let was_playing = self.state.is_playing;
                    self.unload_audio();
                    // Drop Sink + OutputStream synchronously so CPAL's thread terminates and
                    // releases every decoded File handle deterministically before tag edits.
                    self.sink = None;
                    self.stream_handle = None;
                    self._output_stream = None;
                    self.state.position_sec = pos;
                    self.publish_state(false);
                    let _ = reply.send(Some((pos, was_playing)));
                } else {
                    let _ = reply.send(None);
                }
            }
            AudioCmd::ResumeAfterTagEdit {
                track,
                position_sec,
                was_playing,
                reply,
            } => {
                let res = self
                    .load_track(&track, position_sec, was_playing, false)
                    .map(|_| self.state.clone());
                let _ = reply.send(res);
            }
            AudioCmd::FlushCursor { reply } => {
                self.flush_pending_settings_to_db(true);
                self.save_active_cursor_to_db();
                let _ = reply.send(());
            }
        }
    }

    fn set_playing_internal(&mut self, playing: bool) -> Result<PlayerState, String> {
        if !self.track_loaded {
            if !playing {
                self.state.is_playing = false;
                self.publish_state(true);
                self.notify_os_media(false);
                return Ok(self.state.clone());
            }
            let q = self
                .db
                .get_queue(&self.state.active_queue_id)?
                .ok_or_else(|| "Active queue not found".to_string())?;
            if !q.track_ids.is_empty() {
                self.load_queue_index(&q, q.current_index, q.saved_position_sec, true, true)?;
            }
            return Ok(self.state.clone());
        }

        if self.state.is_playing == playing {
            return Ok(self.state.clone());
        }

        if !playing {
            if let Some(ref sink) = self.sink {
                sink.pause();
            }
            if let Some(ref cf) = self.crossfade_out {
                cf.sink.pause();
            }
            self.state.is_playing = false;
            self.state.position_sec = self.current_pos_sec();
            self.save_active_cursor_to_db();
        } else {
            if self.sink.as_ref().is_some_and(|s| s.empty()) {
                if let Some(ref tid) = self.state.current_track_id.clone() {
                    if let Some(track) = self.db.get_track_by_id(tid)? {
                        let pos = self.state.position_sec;
                        self.load_track(&track, pos, true, false)?;
                        return Ok(self.state.clone());
                    }
                }
            }
            self.apply_sink_volume();
            if let Some(ref sink) = self.sink {
                sink.play();
            }
            if let Some(ref cf) = self.crossfade_out {
                cf.sink.play();
            }
            self.last_listen_tick = Instant::now();
            self.state.is_playing = true;
        }
        self.publish_state(true);
        self.notify_os_media(false);
        Ok(self.state.clone())
    }

    fn on_tick_33ms(&mut self) {
        self.flush_pending_settings_to_db(false);

        while let Ok(ready) = self.predecode_rx.try_recv() {
            if self.preloading_target.as_ref() == Some(&ready.target)
                && ready.out_ch == self.output_channels
                && ready.out_sr == self.output_sample_rate
            {
                self.predecoded_ready = Some(ready);
            }
        }

        if self.state.is_playing {
            self.device_poll_ticks = self.device_poll_ticks.wrapping_add(1);
            if self.device_poll_ticks >= 45 {
                self.device_poll_ticks = 0;
                let cur_dev = current_default_device_name();
                if let Some(ref name) = cur_dev {
                    if self.active_device_name.as_deref() != Some(name.as_str()) {
                        self.hot_swap_audio_device(cur_dev);
                    }
                }
            }

            if let Some(ref cf) = self.crossfade_out {
                if cf.started_at.elapsed().as_secs_f32() >= cf.duration_sec {
                    self.stop_crossfade_out();
                    self.apply_sink_volume();
                } else {
                    self.apply_sink_volume();
                }
            }

            let gapless_switched = self.queued_gapless.as_ref().is_some_and(|q| {
                q.counter.load(Ordering::Acquire) > 0
                    || self.sink.as_ref().is_some_and(|s| s.len() <= 1)
            });
            if gapless_switched {
                if let Some(q) = self.queued_gapless.take() {
                    self.activate_preloaded_metadata(
                        q.target,
                        q.track,
                        q.decoder_dur,
                        q.sample_rate,
                        q.counter,
                    );
                }
            }

            let now = Instant::now();
            let dt = (now - self.last_listen_tick).as_secs_f64().clamp(0.0, 0.25);
            self.last_listen_tick = now;
            self.track_listened_sec += dt * f64::from(self.state.speed.max(0.5));
            if !self.track_play_counted {
                let threshold = if self.state.duration_sec > 1.0 {
                    30.0f64.min(self.state.duration_sec * 0.5)
                } else {
                    30.0
                };
                if self.track_listened_sec >= threshold {
                    self.track_play_counted = true;
                    if let Some(ref tid) = self.state.current_track_id {
                        let _ = self.db.record_track_play(tid);
                        let _ = self.app.emit("library://track-played", tid.clone());
                    }
                }
            }

            self.state.position_sec = self.current_pos_sec();

            // Sleep timer countdown & 10-second smooth fade-out
            if let Some(deadline) = self.sleep_deadline {
                let now = Instant::now();
                if deadline <= now {
                    self.sleep_deadline = None;
                    if let Some(ref sink) = self.sink {
                        sink.pause();
                    }
                    if let Some(ref cf) = self.crossfade_out {
                        cf.sink.pause();
                    }
                    self.apply_sink_volume();
                    self.state.is_playing = false;
                    self.save_active_cursor_to_db();
                    self.publish_state(true);
                    self.notify_os_media(false);
                } else {
                    self.apply_sink_volume();
                }
            }

            // Only advance/loop/preload if sleep timer did not pause playback on this tick
            if self.state.is_playing {
                let loop_active = self.state.loop_a.is_some()
                    && self.state.loop_b.is_some()
                    && self.state.loop_b.unwrap_or(0.0) > self.state.loop_a.unwrap_or(0.0) + 0.05;
                let ended = self.track_loaded
                    && self.queued_gapless.is_none()
                    && self.sink.as_ref().is_some_and(|s| s.empty());

                if let Some(loop_start) = should_loop_ab(
                    self.state.loop_a,
                    self.state.loop_b,
                    self.state.position_sec,
                    ended && !self.state.sleep_after_track,
                ) {
                    let _ = self.seek_to(loop_start);
                } else if ended {
                    if self.state.sleep_after_track {
                        self.state.sleep_after_track = false;
                        self.sleep_deadline = None;
                        self.unload_audio();
                        self.apply_sink_volume();
                        self.anchor_pos_sec = 0.0;
                        self.state.position_sec = 0.0;
                        self.save_active_cursor_to_db();
                        self.publish_state(true);
                        self.notify_os_media(false);
                    } else {
                        let _ = self.advance_next(false);
                    }
                } else if !loop_active && !self.state.sleep_after_track {
                    self.spawn_predecode_if_needed();
                    let rem = (self.state.duration_sec - self.state.position_sec).max(0.0);

                    if self.crossfade_sec >= 0.1
                        && self.crossfade_out.is_none()
                        && self.queued_gapless.is_none()
                        && rem > 0.05
                        && rem <= f64::from(self.crossfade_sec)
                        && rem < self.state.duration_sec * 0.45
                    {
                        if let Ok(Some(target)) = self.compute_next_target(false, true) {
                            let ready_ok = self.predecoded_ready.as_ref().is_some_and(|r| {
                                r.target == target
                                    && r.out_ch == self.output_channels
                                    && r.out_sr == self.output_sample_rate
                            });
                            if ready_ok {
                                if let Some(ready) = self.predecoded_ready.take() {
                                    if let Ok(next_sink) = self
                                        .stream_handle
                                        .as_ref()
                                        .ok_or(())
                                        .and_then(|handle| Sink::try_new(handle).map_err(|_| ()))
                                    {
                                        let xf_dur = self.crossfade_sec.min((rem as f32).max(0.25));
                                        next_sink.set_speed(self.state.speed);
                                        next_sink.set_volume(0.0);
                                        next_sink.append(ready.dsp);
                                        next_sink.play();
                                        let prev_sink = self.sink.replace(next_sink);
                                        if let Some(out) = prev_sink {
                                            self.crossfade_out = Some(CrossfadeOut {
                                                sink: out,
                                                started_at: Instant::now(),
                                                duration_sec: xf_dur,
                                            });
                                        }
                                        self.activate_preloaded_metadata(
                                            ready.target,
                                            ready.track,
                                            ready.decoder_dur,
                                            ready.sample_rate,
                                            ready.counter,
                                        );
                                    }
                                }
                            }
                        }
                    } else if self.crossfade_sec < 0.1
                        && self.crossfade_out.is_none()
                        && self.queued_gapless.is_none()
                        && rem > 0.0
                        && rem <= 0.40
                        && self.sink.as_ref().is_some_and(|s| s.len() == 1)
                    {
                        if let Ok(Some(target)) = self.compute_next_target(false, true) {
                            let ready_ok = self.predecoded_ready.as_ref().is_some_and(|r| {
                                r.target == target
                                    && r.out_ch == self.output_channels
                                    && r.out_sr == self.output_sample_rate
                            });
                            if ready_ok {
                                if let (Some(ready), Some(sink)) =
                                    (self.predecoded_ready.take(), self.sink.as_ref())
                                {
                                    sink.append(ready.dsp);
                                    self.queued_gapless = Some(QueuedGaplessTrack {
                                        target: ready.target,
                                        track: ready.track,
                                        decoder_dur: ready.decoder_dur,
                                        sample_rate: ready.sample_rate,
                                        counter: ready.counter,
                                    });
                                }
                            }
                        }
                    }
                }
            }

            if self.last_os_media_sync.elapsed() >= Duration::from_secs(1) {
                self.notify_os_media(false);
            }

            // Periodically persist cursor position to SQLite (~every 2s)
            if self.state.is_playing && self.last_db_cursor_save.elapsed() >= Duration::from_secs(2)
            {
                self.save_active_cursor_to_db();
                self.last_db_cursor_save = Instant::now();
            }
        } else if let Some(deadline) = self.sleep_deadline {
            if deadline <= Instant::now() {
                self.sleep_deadline = None;
                self.apply_sink_volume();
                self.publish_state(true);
            }
        }

        // Emit 30fps live FFT spectrum bars (or smooth decay when paused)
        let (bars, active) = self
            .spectrum_analyzer
            .compute_bars(&self.spectrum_ring, self.state.is_playing);
        self.spectrum_active = active;
        if self.state.is_playing || active {
            let _ = self
                .app
                .emit("player://spectrum", SpectrumPayload { bars });
        }

        // Emit ~15fps player tick
        self.tick_divider = self.tick_divider.wrapping_add(1);
        if self.tick_divider % 2 == 0 {
            self.refresh_sleep_remaining();
            self.sync_shared_state();
            if self.state.is_playing || self.sleep_deadline.is_some() {
                self.emit_tick();
            }
        }
    }
}

fn run_audio_thread(
    app: AppHandle,
    db: Database,
    rx: Receiver<AudioCmd>,
    shared_state: Arc<RwLock<PlayerState>>,
    initial_eq: EqConfig,
) {
    let initial_state = shared_state.read().map(|g| g.clone()).unwrap_or_default();
    let app_settings = db.get_app_settings().unwrap_or_default();
    let shared_eq = Arc::new(SharedDspParams::new(initial_eq));
    shared_eq.set_sound_check(app_settings.sound_check);
    let (predecode_tx, predecode_rx) = crossbeam_channel::unbounded();

    let mut ctx = EngineContext {
        app,
        db,
        shared_state,
        shared_eq,
        spectrum_ring: Arc::new(Mutex::new(SpectrumRing::default())),
        spectrum_analyzer: SpectrumAnalyzer::new(),
        frame_pos_counter: Arc::new(AtomicU64::new(0)),
        loaded_sample_rate: 48000,
        output_channels: 2,
        output_sample_rate: 48000,
        output_latency_sec: DEFAULT_OUTPUT_LATENCY_SEC,
        active_device_name: current_default_device_name(),
        device_poll_ticks: 0,
        anchor_pos_sec: 0.0,
        _output_stream: None,
        stream_handle: None,
        sink: None,
        state: initial_state,
        current_track: None,
        track_loaded: false,
        crossfade_sec: if app_settings.crossfade_sec.is_finite() {
            app_settings.crossfade_sec.clamp(0.0, 12.0)
        } else {
            0.0
        },
        shuffle_queue_id: String::new(),
        shuffle_queue_len: 0,
        shuffle_order: Vec::new(),
        shuffle_pos: 0,
        pending_wrap_order: None,
        predecode_tx,
        predecode_rx,
        preloading_target: None,
        predecoded_ready: None,
        queued_gapless: None,
        crossfade_out: None,
        track_listened_sec: 0.0,
        track_play_counted: false,
        last_listen_tick: Instant::now(),
        os_media_cb: None,
        last_os_media_sync: Instant::now(),
        spectrum_active: false,
        sleep_deadline: None,
        last_db_cursor_save: Instant::now(),
        pending_db_volume_save: None,
        pending_db_speed_save: None,
        pending_db_eq_save: None,
        epoch_start: Instant::now(),
        tick_divider: 0,
    };

    let _ = ctx.ensure_sink();

    loop {
        let is_idle = !ctx.state.is_playing
            && ctx.crossfade_out.is_none()
            && ctx.sleep_deadline.is_none()
            && !ctx.spectrum_active
            && ctx.pending_db_volume_save.is_none()
            && ctx.pending_db_speed_save.is_none()
            && ctx.pending_db_eq_save.is_none();

        if is_idle {
            match rx.recv() {
                Ok(cmd) => {
                    ctx.handle_cmd(cmd);
                    while let Ok(more) = rx.try_recv() {
                        ctx.handle_cmd(more);
                    }
                    ctx.on_tick_33ms();
                }
                Err(_) => {
                    ctx.flush_pending_settings_to_db(true);
                    ctx.save_active_cursor_to_db();
                    break;
                }
            }
        } else {
            match rx.recv_timeout(Duration::from_millis(33)) {
                Ok(cmd) => {
                    ctx.handle_cmd(cmd);
                    while let Ok(more) = rx.try_recv() {
                        ctx.handle_cmd(more);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    ctx.flush_pending_settings_to_db(true);
                    ctx.save_active_cursor_to_db();
                    break;
                }
            }
            ctx.on_tick_33ms();
        }
    }
}

fn estimate_output_latency_sec(config: &cpal::SupportedStreamConfig) -> f64 {
    let sr = f64::from(config.sample_rate().0.max(8000));
    let est = match config.buffer_size() {
        cpal::SupportedBufferSize::Range { min, max: _ } => {
            if *min > 0 {
                ((f64::from(*min) * 3.0) / sr).clamp(0.025, 0.075) + 0.020
            } else {
                0.065
            }
        }
        cpal::SupportedBufferSize::Unknown => return DEFAULT_OUTPUT_LATENCY_SEC,
    };
    est.clamp(0.045, 0.110)
}

fn try_open_device_f32_preferred(
    device: &cpal::Device,
) -> Option<(OutputStream, OutputStreamHandle, u16, u32, f64)> {
    let default_cfg = device.default_output_config().ok()?;
    let preferred_sr = default_cfg.sample_rate();

    // Prefer native F32 WASAPI shared-mode configuration if available
    let chosen = if default_cfg.sample_format() == cpal::SampleFormat::F32 {
        default_cfg
    } else if let Ok(configs) = device.supported_output_configs() {
        configs
            .filter(|c| {
                c.sample_format() == cpal::SampleFormat::F32
                    && c.channels() >= 2
                    && c.min_sample_rate() <= preferred_sr
                    && c.max_sample_rate() >= preferred_sr
            })
            .map(|c| c.with_sample_rate(preferred_sr))
            .next()
            .unwrap_or(default_cfg)
    } else {
        default_cfg
    };

    let out_ch = chosen.channels().max(1);
    let out_sr = chosen.sample_rate().0.max(8000);
    let latency_sec = estimate_output_latency_sec(&chosen);
    let (stream, handle) = OutputStream::try_from_device_config(device, chosen).ok()?;
    Some((stream, handle, out_ch, out_sr, latency_sec))
}

fn open_best_output_stream() -> Result<(OutputStream, OutputStreamHandle, u16, u32, f64), String> {
    let host = cpal::default_host();
    if let Some(device) = host.default_output_device() {
        if let Some(res) = try_open_device_f32_preferred(&device) {
            return Ok(res);
        }
    }

    if let Ok(devices) = host.output_devices() {
        for device in devices {
            if let Some(res) = try_open_device_f32_preferred(&device) {
                return Ok(res);
            }
        }
    }

    let (stream, handle) = OutputStream::try_default()
        .map_err(|e| format!("Failed opening audio output device: {e}"))?;
    let (out_ch, out_sr, latency_sec) = host
        .default_output_device()
        .and_then(|d| d.default_output_config().ok())
        .map(|c| {
            let lat = estimate_output_latency_sec(&c);
            (c.channels().max(1), c.sample_rate().0.max(8000), lat)
        })
        .unwrap_or((2, 48000, DEFAULT_OUTPUT_LATENCY_SEC));
    Ok((stream, handle, out_ch, out_sr, latency_sec))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspect_windows_default_audio_device() {
        let host = cpal::default_host();
        if let Some(dev) = host.default_output_device() {
            let name = dev.name().unwrap_or_default();
            let def = dev.default_output_config().ok();
            println!("Default audio device: {name}, config: {def:?}");
            if let Some(cfg) = def {
                assert!(cfg.sample_rate().0 >= 16000);
            }
        }
    }

    #[test]
    fn sleep_timer_fade_and_volume_restore_behave_smoothly() {
        let now = Instant::now();
        let base = 0.8f32;

        // No active timer -> exact base volume
        assert!((compute_effective_volume(base, None, now) - base).abs() < 1e-6);

        // Above 10s remaining -> full base volume
        let far_deadline = Some(now + Duration::from_secs(30));
        assert!((compute_effective_volume(base, far_deadline, now) - base).abs() < 1e-6);

        // At 5s remaining -> 50% of base volume
        let half_fade = Some(now + Duration::from_secs(5));
        assert!((compute_effective_volume(base, half_fade, now) - 0.4).abs() < 1e-3);

        // At deadline -> 0.0 volume
        assert_eq!(compute_effective_volume(base, Some(now), now), 0.0);

        // Cancelled / expired -> restoring deadline to None immediately restores base volume
        assert!((compute_effective_volume(base, None, now) - base).abs() < 1e-6);
    }

    #[test]
    fn sleep_timer_deadline_clamps_extreme_minutes_and_zero() {
        let now = Instant::now();
        assert!(compute_sleep_deadline(None, now).is_none());
        assert!(compute_sleep_deadline(Some(0), now).is_none());

        // u32::MAX must not panic on Instant addition
        let max_deadline = compute_sleep_deadline(Some(u32::MAX), now).unwrap();
        let rem = compute_sleep_remaining_sec(Some(max_deadline), now).unwrap();
        assert!(rem <= f64::from(MAX_SLEEP_MINUTES) * 60.0 + 1.0);
    }

    #[test]
    fn sanitizers_and_ab_loop_handle_nan_and_end_of_track() {
        assert_eq!(sanitize_non_negative_sec(f64::NAN), 0.0);
        assert_eq!(sanitize_non_negative_sec(f64::INFINITY), 0.0);
        assert_eq!(sanitize_non_negative_sec(-5.0), 0.0);
        assert_eq!(sanitize_non_negative_sec(12.5), 12.5);

        let (a, b) = sanitize_ab_loop(Some(f64::NAN), Some(-3.0));
        assert_eq!(a, None);
        assert_eq!(b, Some(0.0));

        // Normal A-B trigger
        assert_eq!(should_loop_ab(Some(5.0), Some(15.0), 15.01, false), Some(5.0));
        // Before B and not ended -> do not loop
        assert_eq!(should_loop_ab(Some(5.0), Some(15.0), 10.0, false), None);
        // Track ended while B was near/at end of track -> still loops to A
        assert_eq!(should_loop_ab(Some(5.0), Some(20.0), 19.95, true), Some(5.0));
        // Degenerate A-B (< 50ms span) -> ignored
        assert_eq!(should_loop_ab(Some(5.0), Some(5.02), 5.03, false), None);
    }

    #[test]
    fn audible_position_compensates_latency_without_underflow_at_anchor() {
        // Fresh load or immediate post-seek at anchor (0 frames buffered ahead yet)
        assert_eq!(
            audible_position_with_latency(10.0, 10.0, 0.095, 1.0, 180.0),
            10.0
        );
        // Once decoder fills ~95ms output buffer, audible position matches speaker time
        let steady = audible_position_with_latency(15.095, 10.0, 0.095, 1.0, 180.0);
        assert!((steady - 15.0).abs() < 1e-6);
        // Double playback speed compresses 95ms speaker buffer to 190ms of track audio
        let fast = audible_position_with_latency(15.190, 10.0, 0.095, 2.0, 180.0);
        assert!((fast - 15.0).abs() < 1e-6);
        // Clamped cleanly to duration
        assert_eq!(
            audible_position_with_latency(185.0, 0.0, 0.095, 1.0, 180.0),
            180.0
        );
    }

    #[test]
    fn perceptual_volume_and_fisher_yates_shuffle_behave_correctly() {
        assert_eq!(linear_gain_for_volume(0.0), 0.0);
        assert_eq!(linear_gain_for_volume(1.0), 1.0);
        let half = linear_gain_for_volume(0.5);
        assert!(half > 0.20 && half < 0.24);

        let cycle = build_shuffle_cycle(12, Some(7), None);
        assert_eq!(cycle.len(), 12);
        assert_eq!(cycle[0], 7);
        let mut sorted = cycle.clone();
        sorted.sort_unstable();
        assert_eq!(sorted, (0..12).collect::<Vec<_>>());

        let next_cycle = build_shuffle_cycle(8, None, Some(3));
        assert_ne!(next_cycle[0], 3);
    }
}
