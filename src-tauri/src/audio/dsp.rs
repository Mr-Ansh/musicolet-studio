use std::f64::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use rodio::source::SeekError;
use rodio::Source;
use rustfft::num_complex::Complex;
use rustfft::FftPlanner;

use crate::models::EqConfig;

pub const EQ_BAND_FREQS: [f64; 10] = [
    31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

pub const FFT_SIZE: usize = 2048;
pub const SPECTRUM_BARS: usize = 32;

const MAX_EQ_DB: f64 = 24.0;
const LIMIT_THRESH: f64 = 0.96;
const LIMIT_HEADROOM: f64 = 1.0 - LIMIT_THRESH; // 0.04 => C1-continuous derivative = 1.0 at knee

#[inline]
fn sanitize_db(db: f32) -> f64 {
    if db.is_finite() {
        f64::from(db).clamp(-MAX_EQ_DB, MAX_EQ_DB)
    } else {
        0.0
    }
}

#[derive(Clone, Copy)]
struct BiquadCoeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    bypass: bool,
}

impl Default for BiquadCoeffs {
    fn default() -> Self {
        Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            bypass: true,
        }
    }
}

impl BiquadCoeffs {
    fn peaking(fs: f64, f0: f64, q: f64, gain_db: f64) -> Self {
        if !gain_db.is_finite()
            || !fs.is_finite()
            || !f0.is_finite()
            || !q.is_finite()
            || gain_db.abs() < 0.01
            || fs <= 0.0
            || q <= 0.05
            || f0 <= 0.0
            || f0 >= fs * 0.48
        {
            return Self::default();
        }
        let gain_db = gain_db.clamp(-MAX_EQ_DB, MAX_EQ_DB);
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f0 / fs;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / (2.0 * q);

        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cos_w0;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha / a;

        if a0.abs() < 1e-12 {
            return Self::default();
        }

        Self {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
            bypass: false,
        }
    }

    fn lerp_toward(&mut self, target: &Self, t: f64) {
        self.b0 += (target.b0 - self.b0) * t;
        self.b1 += (target.b1 - self.b1) * t;
        self.b2 += (target.b2 - self.b2) * t;
        self.a1 += (target.a1 - self.a1) * t;
        self.a2 += (target.a2 - self.a2) * t;
        self.bypass = false;
    }

    fn low_shelf(fs: f64, f0: f64, slope: f64, gain_db: f64) -> Self {
        if !gain_db.is_finite()
            || !fs.is_finite()
            || !f0.is_finite()
            || !slope.is_finite()
            || gain_db.abs() < 0.01
            || fs <= 0.0
            || slope <= 0.05
            || f0 <= 0.0
            || f0 >= fs * 0.48
        {
            return Self::default();
        }
        let gain_db = gain_db.clamp(-MAX_EQ_DB, MAX_EQ_DB);
        let a = 10f64.powf(gain_db / 40.0);
        let w0 = 2.0 * PI * f0 / fs;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let inner = ((a + 1.0 / a) * (1.0 / slope - 1.0) + 2.0).max(0.001);
        let alpha = (sin_w0 / 2.0) * inner.sqrt();
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;

        let b0 = a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha);
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0);
        let b2 = a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha);
        let a0 = (a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0);
        let a2 = (a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha;

        if a0.abs() < 1e-12 {
            return Self::default();
        }

        Self {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
            bypass: false,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct BiquadState {
    z1: f64,
    z2: f64,
}

impl BiquadState {
    #[inline]
    fn process(&mut self, x: f64, c: &BiquadCoeffs) -> f64 {
        if c.bypass {
            return x;
        }
        let x = if x.is_finite() { x } else { 0.0 };
        let y = c.b0 * x + self.z1;
        let next_z1 = c.b1 * x - c.a1 * y + self.z2;
        let next_z2 = c.b2 * x - c.a2 * y;

        if !y.is_finite() || !next_z1.is_finite() || !next_z2.is_finite() {
            self.reset();
            return 0.0;
        }

        self.z1 = if next_z1.abs() < 1e-24 { 0.0 } else { next_z1 };
        self.z2 = if next_z2.abs() < 1e-24 { 0.0 } else { next_z2 };
        y
    }

    #[inline]
    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }
}

pub struct SpectrumRing {
    samples: [f32; FFT_SIZE],
    write_idx: usize,
    sample_rate: u32,
}

impl Default for SpectrumRing {
    fn default() -> Self {
        Self {
            samples: [0.0; FFT_SIZE],
            write_idx: 0,
            sample_rate: 44100,
        }
    }
}

impl SpectrumRing {
    pub fn push_block(&mut self, block: &[f32], sample_rate: u32) {
        self.sample_rate = sample_rate.max(8000);
        for &s in block {
            self.samples[self.write_idx] = if s.is_finite() { s } else { 0.0 };
            self.write_idx = (self.write_idx + 1) % FFT_SIZE;
        }
    }

    pub fn clear(&mut self) {
        self.samples.fill(0.0);
        self.write_idx = 0;
    }

    pub fn snapshot_ordered(&self, out: &mut [f32; FFT_SIZE]) -> u32 {
        let split = self.write_idx;
        let first_len = FFT_SIZE - split;
        out[..first_len].copy_from_slice(&self.samples[split..]);
        out[first_len..].copy_from_slice(&self.samples[..split]);
        self.sample_rate
    }
}

pub struct SpectrumAnalyzer {
    fft: Arc<dyn rustfft::Fft<f32>>,
    hann_window: [f32; FFT_SIZE],
    scratch: Vec<Complex<f32>>,
    prev_bars: [f32; SPECTRUM_BARS],
}

impl SpectrumAnalyzer {
    pub fn new() -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(FFT_SIZE);
        let mut hann_window = [0.0f32; FFT_SIZE];
        for (i, w) in hann_window.iter_mut().enumerate() {
            let phase = (2.0 * std::f32::consts::PI * i as f32) / (FFT_SIZE - 1) as f32;
            *w = 0.5 * (1.0 - phase.cos());
        }
        Self {
            fft,
            hann_window,
            scratch: vec![Complex::new(0.0, 0.0); FFT_SIZE],
            prev_bars: [0.0; SPECTRUM_BARS],
        }
    }

    pub fn compute_bars(&mut self, ring: &Mutex<SpectrumRing>, is_playing: bool) -> (Vec<f32>, bool) {
        if !is_playing {
            let mut any_active = false;
            for bar in &mut self.prev_bars {
                if !bar.is_finite() {
                    *bar = 0.0;
                    continue;
                }
                *bar *= 0.72;
                if *bar < 0.005 {
                    *bar = 0.0;
                } else {
                    any_active = true;
                }
            }
            return (self.prev_bars.to_vec(), any_active);
        }

        let mut ordered = [0.0f32; FFT_SIZE];
        let sample_rate = if let Ok(guard) = ring.lock() {
            guard.snapshot_ordered(&mut ordered)
        } else {
            44100
        }
        .max(8000);

        for i in 0..FFT_SIZE {
            let s = if ordered[i].is_finite() {
                ordered[i]
            } else {
                0.0
            };
            self.scratch[i] = Complex::new(s * self.hann_window[i], 0.0);
        }
        self.fft.process(&mut self.scratch);

        let nyquist = (sample_rate as f32 * 0.5).min(18_000.0).max(2_000.0);
        let min_freq = 32.0f32;
        let bin_hz = sample_rate as f32 / FFT_SIZE as f32;
        let max_bin = (FFT_SIZE / 2 - 1) as f32;
        let scale = 2.0 / FFT_SIZE as f32;

        for b in 0..SPECTRUM_BARS {
            let t0 = b as f32 / SPECTRUM_BARS as f32;
            let t1 = (b + 1) as f32 / SPECTRUM_BARS as f32;
            let f_lo = min_freq * (nyquist / min_freq).powf(t0);
            let f_hi = min_freq * (nyquist / min_freq).powf(t1);
            let f_mid = 0.5 * (f_lo + f_hi);

            let bin_lo = (f_lo / bin_hz).clamp(1.0, max_bin);
            let bin_hi = (f_hi / bin_hz).clamp(bin_lo, max_bin);

            let mag = if (bin_hi - bin_lo) < 1.0 {
                // Smooth linear interpolation between adjacent FFT bins at low frequencies
                let exact = (f_mid / bin_hz).clamp(1.0, max_bin - 0.001);
                let i0 = exact.floor() as usize;
                let i1 = (i0 + 1).min(FFT_SIZE / 2 - 1);
                let frac = exact - i0 as f32;
                let m0 = self.scratch[i0].norm() * scale;
                let m1 = self.scratch[i1].norm() * scale;
                m0 * (1.0 - frac) + m1 * frac
            } else {
                let i0 = bin_lo.floor() as usize;
                let i1 = (bin_hi.ceil() as usize).min(FFT_SIZE / 2 - 1);
                let mut sum = 0.0f32;
                let mut count = 0usize;
                for idx in i0..=i1 {
                    sum += self.scratch[idx].norm() * scale;
                    count += 1;
                }
                if count > 0 {
                    sum / count as f32
                } else {
                    0.0
                }
            };

            let safe_mag = if mag.is_finite() { mag.max(0.0) } else { 0.0 };
            let db = 20.0 * (safe_mag + 1e-6).log10();
            let norm = ((db + 64.0) / 58.0).clamp(0.0, 1.0);
            // Boost perceived energy slightly in high frequencies for musical visual balance
            let tilt = 0.88 + 0.35 * t0;
            let target = (norm * tilt).clamp(0.0, 1.0);

            let prev = if self.prev_bars[b].is_finite() {
                self.prev_bars[b]
            } else {
                0.0
            };
            self.prev_bars[b] = if target > prev {
                prev * 0.25 + target * 0.75
            } else {
                prev * 0.78 + target * 0.22
            };
        }

        (self.prev_bars.to_vec(), true)
    }
}

pub struct SharedDspParams {
    pub config: RwLock<EqConfig>,
    pub version: AtomicU64,
    pub sound_check: AtomicBool,
}

impl SharedDspParams {
    pub fn new(initial: EqConfig) -> Self {
        Self {
            config: RwLock::new(initial),
            version: AtomicU64::new(1),
            sound_check: AtomicBool::new(false),
        }
    }

    pub fn update(&self, next: EqConfig) {
        if let Ok(mut guard) = self.config.write() {
            *guard = next;
        }
        self.version.fetch_add(1, Ordering::Release);
    }

    pub fn set_sound_check(&self, enabled: bool) {
        self.sound_check.store(enabled, Ordering::Release);
    }

    pub fn is_sound_check_enabled(&self) -> bool {
        self.sound_check.load(Ordering::Acquire)
    }

    pub fn snapshot(&self) -> EqConfig {
        self.config
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

pub struct DspSource<S> {
    inner: S,
    shared_eq: Arc<SharedDspParams>,
    last_eq_version: u64,
    eq_enabled: bool,
    eq_is_flat: bool,
    preamp_linear: f64,
    target_preamp_linear: f64,
    track_replay_gain_linear: f64,
    bass_coeffs: BiquadCoeffs,
    target_bass_coeffs: BiquadCoeffs,
    band_coeffs: [BiquadCoeffs; 10],
    target_band_coeffs: [BiquadCoeffs; 10],
    target_eq_enabled: bool,
    target_eq_is_flat: bool,
    smooth_frames_rem: u32,
    // Per-channel biquad filter state: [bass, band0..band9]
    channel_states: Vec<[BiquadState; 11]>,
    channels: u16,
    sample_rate: u32,
    current_channel: u16,
    mono_accum: f32,
    mono_scratch: [f32; 128],
    mono_scratch_len: usize,
    spectrum_ring: Arc<Mutex<SpectrumRing>>,
    frame_pos_counter: Arc<AtomicU64>,
    local_frames: u64,
}

impl<S> DspSource<S>
where
    S: Source<Item = f32>,
{
    pub fn new(
        inner: S,
        shared_eq: Arc<SharedDspParams>,
        spectrum_ring: Arc<Mutex<SpectrumRing>>,
        frame_pos_counter: Arc<AtomicU64>,
    ) -> Self {
        Self::with_replay_gain(inner, shared_eq, spectrum_ring, frame_pos_counter, None)
    }

    pub fn with_replay_gain(
        inner: S,
        shared_eq: Arc<SharedDspParams>,
        spectrum_ring: Arc<Mutex<SpectrumRing>>,
        frame_pos_counter: Arc<AtomicU64>,
        replay_gain_db: Option<f32>,
    ) -> Self {
        let channels = inner.channels().max(1);
        let sample_rate = inner.sample_rate().max(8000);
        let track_replay_gain_linear = match replay_gain_db {
            Some(db) if db.is_finite() => 10f64.powf(f64::from(db.clamp(-24.0, 18.0)) / 20.0),
            _ => 1.0,
        };
        let mut src = Self {
            inner,
            shared_eq,
            last_eq_version: 0,
            eq_enabled: true,
            eq_is_flat: true,
            preamp_linear: 1.0,
            target_preamp_linear: 1.0,
            track_replay_gain_linear,
            bass_coeffs: BiquadCoeffs::default(),
            target_bass_coeffs: BiquadCoeffs::default(),
            band_coeffs: [BiquadCoeffs::default(); 10],
            target_band_coeffs: [BiquadCoeffs::default(); 10],
            target_eq_enabled: true,
            target_eq_is_flat: true,
            smooth_frames_rem: 0,
            channel_states: vec![[BiquadState::default(); 11]; channels as usize],
            channels,
            sample_rate,
            current_channel: 0,
            mono_accum: 0.0,
            mono_scratch: [0.0; 128],
            mono_scratch_len: 0,
            spectrum_ring,
            frame_pos_counter,
            local_frames: 0,
        };
        src.sync_eq_if_needed();
        src
    }

    fn sync_eq_if_needed(&mut self) {
        let ver = self.shared_eq.version.load(Ordering::Acquire);
        if ver == self.last_eq_version {
            return;
        }
        let cfg = match self.shared_eq.config.read() {
            Ok(g) => g.clone(),
            Err(_) => return,
        };
        let initial_load = self.last_eq_version == 0;
        let was_active = self.eq_enabled && !self.eq_is_flat;

        self.last_eq_version = ver;
        let fs = f64::from(self.sample_rate);
        let preamp_db = if cfg.enabled { sanitize_db(cfg.preamp_db) } else { 0.0 };
        let bass_db = if cfg.enabled { sanitize_db(cfg.bass_boost) } else { 0.0 };
        let next_preamp = 10f64.powf(preamp_db / 20.0);
        let next_bass = BiquadCoeffs::low_shelf(fs, 85.0, 0.85, bass_db);
        let mut next_bands = [BiquadCoeffs::default(); 10];
        for (i, &freq) in EQ_BAND_FREQS.iter().enumerate() {
            let band_db = if cfg.enabled { sanitize_db(cfg.bands[i]) } else { 0.0 };
            next_bands[i] = BiquadCoeffs::peaking(fs, freq, 1.414, band_db);
        }
        let next_is_flat = preamp_db.abs() < 0.01
            && next_bass.bypass
            && next_bands.iter().all(|c| c.bypass);

        self.target_eq_enabled = cfg.enabled;
        self.target_eq_is_flat = next_is_flat;
        self.target_preamp_linear = next_preamp;
        self.target_bass_coeffs = next_bass;
        self.target_band_coeffs = next_bands;

        if initial_load {
            self.eq_enabled = cfg.enabled;
            self.eq_is_flat = next_is_flat;
            self.preamp_linear = next_preamp;
            self.bass_coeffs = next_bass;
            self.band_coeffs = next_bands;
            self.smooth_frames_rem = 0;
            return;
        }

        let now_active = cfg.enabled && !next_is_flat;
        if !was_active && now_active {
            for ch in &mut self.channel_states {
                for st in ch.iter_mut() {
                    st.reset();
                }
            }
            self.preamp_linear = 1.0;
            self.bass_coeffs = BiquadCoeffs::default();
            self.band_coeffs = [BiquadCoeffs::default(); 10];
        }

        self.eq_enabled = true;
        self.eq_is_flat = false;
        self.smooth_frames_rem = ((self.sample_rate * 15) / 1000).max(64);
    }

    #[inline]
    fn step_eq_smoothing(&mut self) {
        if self.smooth_frames_rem == 0 {
            return;
        }
        let rem = self.smooth_frames_rem;
        if rem == 1 {
            self.preamp_linear = self.target_preamp_linear;
            self.bass_coeffs = self.target_bass_coeffs;
            self.band_coeffs = self.target_band_coeffs;
            self.eq_enabled = self.target_eq_enabled;
            self.eq_is_flat = self.target_eq_is_flat;
            self.smooth_frames_rem = 0;
            return;
        }
        let t = 1.0 / f64::from(rem);
        self.preamp_linear += (self.target_preamp_linear - self.preamp_linear) * t;
        self.bass_coeffs.lerp_toward(&self.target_bass_coeffs, t);
        for i in 0..10 {
            self.band_coeffs[i].lerp_toward(&self.target_band_coeffs[i], t);
        }
        self.smooth_frames_rem = rem - 1;
    }

    fn refresh_stream_format(&mut self) {
        let ch = self.inner.channels().max(1);
        let sr = self.inner.sample_rate().max(8000);
        if ch != self.channels || sr != self.sample_rate {
            self.channels = ch;
            self.sample_rate = sr;
            self.channel_states
                .resize(ch as usize, [BiquadState::default(); 11]);
            for chan in &mut self.channel_states {
                for st in chan.iter_mut() {
                    st.reset();
                }
            }
            self.current_channel = 0;
            self.mono_accum = 0.0;
            self.last_eq_version = 0;
            self.sync_eq_if_needed();
        }
    }

    fn reset_filters(&mut self) {
        for ch in &mut self.channel_states {
            for st in ch.iter_mut() {
                st.reset();
            }
        }
        self.current_channel = 0;
        self.mono_accum = 0.0;
        self.mono_scratch_len = 0;
    }

    #[inline]
    fn soft_limit(x: f64) -> f32 {
        let ax = x.abs();
        let limited = if ax > LIMIT_THRESH {
            x.signum() * (LIMIT_THRESH + LIMIT_HEADROOM * ((ax - LIMIT_THRESH) / LIMIT_HEADROOM).tanh())
        } else {
            x
        };
        if limited.is_finite() {
            limited as f32
        } else {
            0.0
        }
    }

    #[inline]
    fn flush_mono_scratch(&mut self) {
        if self.mono_scratch_len > 0 {
            if let Ok(mut ring) = self.spectrum_ring.try_lock() {
                ring.push_block(&self.mono_scratch[..self.mono_scratch_len], self.sample_rate);
            }
            self.mono_scratch_len = 0;
        }
    }
}

impl<S> Iterator for DspSource<S>
where
    S: Source<Item = f32>,
{
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        let raw_sample = match self.inner.next() {
            Some(s) => s,
            None => {
                self.flush_mono_scratch();
                return None;
            }
        };

        // Sync format & EQ at frame boundary so L/R channels always share identical parameters
        if self.current_channel == 0 {
            self.refresh_stream_format();
            self.sync_eq_if_needed();
            self.step_eq_smoothing();
        }

        let sample = if raw_sample.is_finite() {
            raw_sample
        } else {
            0.0
        };

        let ch_idx = (self.current_channel as usize).min(self.channel_states.len().saturating_sub(1));
        let sound_check_gain = if self.shared_eq.is_sound_check_enabled() {
            self.track_replay_gain_linear
        } else {
            1.0
        };

        let processed = if self.eq_enabled && !self.eq_is_flat {
            let states = &mut self.channel_states[ch_idx];
            let mut x = f64::from(sample) * sound_check_gain * self.preamp_linear;
            x = states[0].process(x, &self.bass_coeffs);
            for i in 0..10 {
                x = states[i + 1].process(x, &self.band_coeffs[i]);
            }
            Self::soft_limit(x)
        } else if (sound_check_gain - 1.0).abs() > 1e-6 {
            Self::soft_limit(f64::from(sample) * sound_check_gain)
        } else {
            // Bit-transparent passthrough when EQ is disabled/Flat and Sound Check is inactive
            sample
        };

        self.mono_accum += processed;
        self.current_channel += 1;
        if self.current_channel >= self.channels {
            let mono = self.mono_accum / f32::from(self.channels);
            self.mono_accum = 0.0;
            self.current_channel = 0;

            self.local_frames += 1;
            if self.local_frames == 1 || self.local_frames & 63 == 0 {
                self.frame_pos_counter
                    .store(self.local_frames, Ordering::Relaxed);
            }

            self.mono_scratch[self.mono_scratch_len] = mono;
            self.mono_scratch_len += 1;
            if self.mono_scratch_len == self.mono_scratch.len() {
                self.flush_mono_scratch();
            }
        }

        Some(processed)
    }

    #[inline]
    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<S> Source for DspSource<S>
where
    S: Source<Item = f32>,
{
    #[inline]
    fn current_frame_len(&self) -> Option<usize> {
        self.inner.current_frame_len()
    }

    #[inline]
    fn channels(&self) -> u16 {
        self.inner.channels()
    }

    #[inline]
    fn sample_rate(&self) -> u32 {
        self.inner.sample_rate()
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        let res = self.inner.try_seek(pos);
        if res.is_ok() {
            self.reset_filters();
            if let Ok(mut ring) = self.spectrum_ring.lock() {
                ring.clear();
            }
            self.sample_rate = self.inner.sample_rate().max(8000);
            self.channels = self.inner.channels().max(1);
            if self.channel_states.len() != self.channels as usize {
                self.channel_states
                    .resize(self.channels as usize, [BiquadState::default(); 11]);
            }
            let new_frames = (pos.as_secs_f64() * f64::from(self.sample_rate))
                .round()
                .max(0.0) as u64;
            self.local_frames = new_frames;
            self.frame_pos_counter.store(new_frames, Ordering::Release);
        }
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;

    fn sine_buffer(sr: u32, channels: u16, freq: f64, amp: f32, n_frames: usize) -> SamplesBuffer<f32> {
        let mut data = Vec::with_capacity(n_frames * channels as usize);
        for i in 0..n_frames {
            let s = (2.0 * PI * freq * i as f64 / f64::from(sr)).sin() as f32 * amp;
            for _ in 0..channels {
                data.push(s);
            }
        }
        SamplesBuffer::new(channels, sr, data)
    }

    fn rms(samples: &[f32]) -> f64 {
        if samples.is_empty() {
            return 0.0;
        }
        let sum: f64 = samples.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        (sum / samples.len() as f64).sqrt()
    }

    #[test]
    fn flat_and_disabled_eq_are_bit_exact_passthrough() {
        let input: Vec<f32> = (0..256).map(|i| ((i as f32) * 0.13).sin() * 0.7).collect();
        let src = SamplesBuffer::new(2, 48000, input.clone());
        let eq = Arc::new(SharedDspParams::new(EqConfig::default()));
        let ring = Arc::new(Mutex::new(SpectrumRing::default()));
        let counter = Arc::new(AtomicU64::new(0));

        let dsp = DspSource::new(src, eq.clone(), ring.clone(), counter.clone());
        let out: Vec<f32> = dsp.collect();
        assert_eq!(out, input);

        // Disabled EQ with huge gains is still bit-exact passthrough
        let mut cfg = EqConfig::default();
        cfg.enabled = false;
        cfg.preamp_db = 12.0;
        cfg.bass_boost = 12.0;
        cfg.bands = [12.0; 10];
        eq.update(cfg);

        let src2 = SamplesBuffer::new(2, 48000, input.clone());
        let dsp2 = DspSource::new(src2, eq, ring, counter);
        let out2: Vec<f32> = dsp2.collect();
        assert_eq!(out2, input);
    }

    #[test]
    fn peaking_and_low_shelf_eq_boost_target_frequencies_cleanly() {
        let sr = 48000u32;
        let eq = Arc::new(SharedDspParams::new(EqConfig {
            enabled: true,
            preset_name: "Boost1k".to_string(),
            preamp_db: 0.0,
            bass_boost: 0.0,
            bands: [0.0, 0.0, 0.0, 0.0, 0.0, 6.0, 0.0, 0.0, 0.0, 0.0], // band 5 = 1000 Hz +6 dB
        }));
        let ring = Arc::new(Mutex::new(SpectrumRing::default()));
        let counter = Arc::new(AtomicU64::new(0));

        // 1 kHz sine at 0.2 amplitude -> should boost by ~+6 dB (~2x RMS)
        let out_1k: Vec<f32> = DspSource::new(
            sine_buffer(sr, 2, 1000.0, 0.2, 4800),
            eq.clone(),
            ring.clone(),
            counter.clone(),
        )
        .collect();
        let in_rms_1k = 0.2 / 2.0f64.sqrt();
        let out_rms_1k = rms(&out_1k[2000..]);
        let gain_db_1k = 20.0 * (out_rms_1k / in_rms_1k).log10();
        assert!(
            (gain_db_1k - 6.0).abs() < 0.6,
            "1kHz peaking filter gain unexpected: {gain_db_1k:.2} dB"
        );

        // 62 Hz sine -> should remain nearly unity (~0 dB)
        let out_62: Vec<f32> = DspSource::new(
            sine_buffer(sr, 2, 62.0, 0.2, 9600),
            eq,
            ring,
            counter,
        )
        .collect();
        let out_rms_62 = rms(&out_62[4000..]);
        let gain_db_62 = 20.0 * (out_rms_62 / in_rms_1k).log10();
        assert!(
            gain_db_62.abs() < 0.3,
            "62Hz bled into 1kHz band: {gain_db_62:.2} dB"
        );
    }

    #[test]
    fn non_finite_inputs_and_extreme_eq_gains_stay_stable_and_bounded() {
        let mut samples = vec![0.5f32; 512];
        samples[20] = f32::NAN;
        samples[21] = f32::INFINITY;
        samples[22] = f32::NEG_INFINITY;

        let eq = Arc::new(SharedDspParams::new(EqConfig {
            enabled: true,
            preset_name: "Extreme".to_string(),
            preamp_db: f32::NAN,
            bass_boost: 50.0, // clamped to +24 dB
            bands: [30.0; 10], // clamped to +24 dB
        }));
        let ring = Arc::new(Mutex::new(SpectrumRing::default()));
        let counter = Arc::new(AtomicU64::new(0));

        let out: Vec<f32> = DspSource::new(
            SamplesBuffer::new(2, 48000, samples),
            eq,
            ring.clone(),
            counter,
        )
        .collect();

        for (i, &s) in out.iter().enumerate() {
            assert!(s.is_finite(), "non-finite DSP output at sample {i}");
            assert!(s.abs() <= 1.0, "soft limiter exceeded 1.0 at {i}: {s}");
        }
        // Verify filter recovered to clean finite audio after NaN injection
        assert!(out[400].is_finite() && out[400].abs() > 0.01);

        // Check soft limiter C1 continuity at LIMIT_THRESH (0.96)
        let eps = 1e-5;
        let y_below = DspSource::<SamplesBuffer<f32>>::soft_limit((LIMIT_THRESH - eps) as f64);
        let y_at = DspSource::<SamplesBuffer<f32>>::soft_limit(LIMIT_THRESH);
        let y_above = DspSource::<SamplesBuffer<f32>>::soft_limit((LIMIT_THRESH + eps) as f64);
        let slope_left = (f64::from(y_at) - f64::from(y_below)) / eps;
        let slope_right = (f64::from(y_above) - f64::from(y_at)) / eps;
        assert!(
            (slope_left - slope_right).abs() < 0.02,
            "soft limiter derivative kink: {slope_left} vs {slope_right}"
        );
    }

    #[test]
    fn dsp_seek_resets_filter_state_and_updates_frame_counter() {
        let mut data = vec![0.8f32; 4800 * 2];
        // Second half is silence
        for s in &mut data[4800..] {
            *s = 0.0;
        }
        let eq = Arc::new(SharedDspParams::new(EqConfig {
            enabled: true,
            preset_name: "Bass".to_string(),
            preamp_db: 0.0,
            bass_boost: 12.0,
            bands: [12.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        }));
        let ring = Arc::new(Mutex::new(SpectrumRing::default()));
        let counter = Arc::new(AtomicU64::new(0));

        let mut dsp = DspSource::new(
            SamplesBuffer::new(2, 48000, data),
            eq,
            ring,
            counter.clone(),
        );
        // Pump non-zero samples so biquad z1/z2 accumulate energy
        for _ in 0..400 {
            assert!(dsp.next().is_some());
        }
        // Seek into silent second half (0.06s = frame 2880)
        dsp.try_seek(Duration::from_secs_f64(0.06)).unwrap();
        assert_eq!(counter.load(Ordering::Acquire), 2880);
        // First sample after seek into silence must be 0.0 (no ringing from pre-seek state)
        assert_eq!(dsp.next().unwrap(), 0.0);
    }

    #[test]
    fn spectrum_analyzer_detects_tone_decays_on_pause_and_guards_nan() {
        let ring = Mutex::new(SpectrumRing::default());
        let mut block = [0.0f32; FFT_SIZE];
        for (i, s) in block.iter_mut().enumerate() {
            *s = (2.0 * PI * 1000.0 * i as f64 / 44100.0).sin() as f32 * 0.9;
        }
        ring.lock().unwrap().push_block(&block, 44100);

        let mut analyzer = SpectrumAnalyzer::new();
        let (bars, active) = analyzer.compute_bars(&ring, true);
        assert!(active);
        assert_eq!(bars.len(), SPECTRUM_BARS);

        // Peak bar should be near middle-upper region (~1 kHz on 32..18000 Hz log scale -> ~bar 16-19)
        let peak_idx = bars
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(idx, _)| idx)
            .unwrap();
        assert!(
            (14..=20).contains(&peak_idx),
            "1kHz peak landed at unexpected bar {peak_idx}: {bars:?}"
        );

        // Pause decay eventually reaches zero
        let mut still_active = true;
        for _ in 0..64 {
            let (decayed, act) = analyzer.compute_bars(&ring, false);
            still_active = act;
            assert!(decayed.iter().all(|v| v.is_finite() && *v >= 0.0));
        }
        assert!(!still_active);

        // NaN injection into ring never produces NaN bars
        ring.lock().unwrap().push_block(&[f32::NAN; 64], 44100);
        let (safe_bars, _) = analyzer.compute_bars(&ring, true);
        assert!(safe_bars.iter().all(|v| v.is_finite()));
    }
}
