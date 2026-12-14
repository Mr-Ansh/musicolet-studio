use std::collections::HashMap;
use std::f64::consts::PI;
use std::fs::File;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use rodio::source::SeekError;
use rodio::Source;
use symphonia::core::audio::{AudioBufferRef, Channels, SampleBuffer, SignalSpec};
use symphonia::core::codecs::{CodecParameters, Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::{Error as SymphError, SeekErrorKind};
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, SeekedTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{self, Time, TimeBase};

const MAX_DECODE_RETRIES: usize = 3;

/// High-resolution native `f32` Symphonia decoder (never truncates 24-bit/32-bit audio to i16).
pub struct HiResDecoder {
    decoder: Box<dyn Decoder>,
    format: Box<dyn FormatReader>,
    track_id: u32,
    time_base: Option<TimeBase>,
    start_ts: u64,
    total_frames: Option<u64>,
    spec: SignalSpec,
    buffer: SampleBuffer<f32>,
    offset: usize,
    total_duration: Option<Duration>,
    total_time: Option<Time>,
    eof: bool,
}

impl HiResDecoder {
    pub fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| format!("Failed opening audio file: {e}"))?;
        let mss = MediaSourceStream::new(Box::new(file), Default::default());

        let mut hint = Hint::new();
        if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            hint.with_extension(ext);
        }

        let format_opts = FormatOptions {
            enable_gapless: true,
            ..Default::default()
        };
        let metadata_opts = MetadataOptions::default();

        let probed = symphonia::default::get_probe()
            .format(&hint, mss, &format_opts, &metadata_opts)
            .map_err(|e| format!("Failed probing audio format: {e}"))?;

        let mut format = probed.format;

        let track = select_audio_track(&*format)
            .ok_or_else(|| "No supported audio track found".to_string())?;

        let mut track_id = track.id;
        let codec_params = track.codec_params.clone();
        let mut time_base = resolve_time_base(&codec_params);
        let mut start_ts = codec_params.start_ts;
        let total_frames = codec_params.n_frames;

        let total_time = time_base
            .zip(total_frames)
            .map(|(base, frames)| base.calc_time(frames));

        let total_duration = total_time.map(time_to_duration);

        let mut decoder = symphonia::default::get_codecs()
            .make(&codec_params, &DecoderOptions::default())
            .map_err(|e| format!("Failed creating audio decoder: {e}"))?;

        let mut fallback_spec = spec_from_codec_params(&codec_params);
        let mut buffer: Option<SampleBuffer<f32>> = None;
        let mut eof = false;
        let mut decode_errors = 0usize;

        loop {
            let packet = match format.next_packet() {
                Ok(p) => p,
                Err(SymphError::IoError(ref err)) if err.kind() == ErrorKind::UnexpectedEof => {
                    eof = true;
                    break;
                }
                Err(SymphError::DecodeError(_)) => {
                    decode_errors += 1;
                    if decode_errors > MAX_DECODE_RETRIES {
                        return Err("Too many initial packet errors".to_string());
                    }
                    continue;
                }
                Err(SymphError::ResetRequired) => {
                    if !reset_track_and_decoder(
                        &*format,
                        &mut track_id,
                        &mut time_base,
                        &mut start_ts,
                        &mut decoder,
                    ) {
                        return Err("Stream reset failed during open".to_string());
                    }
                    continue;
                }
                Err(e) => return Err(format!("Failed reading first packet: {e}")),
            };

            if packet.track_id() != track_id {
                continue;
            }

            match decoder.decode(&packet) {
                Ok(decoded) => {
                    decode_errors = 0;
                    let spec = *decoded.spec();
                    if spec.rate > 0 && spec.channels.count() > 0 {
                        fallback_spec = Some(spec);
                    }
                    if decoded.frames() == 0 {
                        // Priming packet (e.g., first Vorbis audio packet after init): keep pulling.
                        continue;
                    }
                    let mut buf = SampleBuffer::<f32>::new(
                        units::Duration::from(decoded.capacity().max(decoded.frames()) as u64),
                        spec,
                    );
                    buf.copy_interleaved_ref(decoded);
                    buffer = Some(buf);
                    break;
                }
                Err(SymphError::DecodeError(_)) => {
                    decode_errors += 1;
                    if decode_errors > MAX_DECODE_RETRIES {
                        return Err("Too many initial decode errors".to_string());
                    }
                }
                Err(SymphError::ResetRequired) => {
                    if !reset_track_and_decoder(
                        &*format,
                        &mut track_id,
                        &mut time_base,
                        &mut start_ts,
                        &mut decoder,
                    ) {
                        return Err("Stream reset failed during initial decode".to_string());
                    }
                }
                Err(e) => return Err(format!("Failed decoding first packet: {e}")),
            }
        }

        let spec = fallback_spec
            .filter(|s| s.rate > 0 && s.channels.count() > 0)
            .ok_or_else(|| "Audio stream contains no decodable audio frames".to_string())?;

        let buffer = match buffer {
            Some(b) => b,
            None => SampleBuffer::<f32>::new(units::Duration::from(0u64), spec),
        };

        Ok(Self {
            decoder,
            format,
            track_id,
            time_base,
            start_ts,
            total_frames,
            spec,
            buffer,
            offset: 0,
            total_duration,
            total_time,
            eof,
        })
    }

    pub fn channels(&self) -> u16 {
        (self.spec.channels.count() as u16).max(1)
    }

    pub fn sample_rate(&self) -> u32 {
        self.spec.rate.max(8000)
    }

    pub fn total_duration(&self) -> Option<Duration> {
        self.total_duration
    }

    /// Reads next interleaved frame (one sample per channel) into `out`.
    pub fn next_frame(&mut self, out: &mut Vec<f32>) -> bool {
        let ch = self.channels() as usize;
        out.clear();
        for _ in 0..ch {
            if let Some(s) = self.next_sample() {
                out.push(if s.is_finite() { s } else { 0.0 });
            } else {
                out.clear();
                return false;
            }
        }
        true
    }

    #[inline]
    fn next_sample(&mut self) -> Option<f32> {
        while self.offset >= self.buffer.len() {
            if self.eof || !self.decode_next_packet() {
                return None;
            }
        }
        let s = *self.buffer.samples().get(self.offset)?;
        self.offset += 1;
        Some(s)
    }

    fn handle_reset_required(&mut self) -> bool {
        reset_track_and_decoder(
            &*self.format,
            &mut self.track_id,
            &mut self.time_base,
            &mut self.start_ts,
            &mut self.decoder,
        )
    }

    fn decode_next_packet(&mut self) -> bool {
        let mut errors = 0usize;
        loop {
            let packet = match self.format.next_packet() {
                Ok(p) => p,
                Err(SymphError::DecodeError(_)) => {
                    errors += 1;
                    if errors > MAX_DECODE_RETRIES {
                        self.eof = true;
                        return false;
                    }
                    continue;
                }
                Err(SymphError::ResetRequired) => {
                    if !self.handle_reset_required() {
                        self.eof = true;
                        return false;
                    }
                    continue;
                }
                Err(_) => {
                    self.eof = true;
                    return false;
                }
            };
            if packet.track_id() != self.track_id {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(decoded) => {
                    errors = 0;
                    let spec = *decoded.spec();
                    if spec.rate > 0 && spec.channels.count() > 0 {
                        self.spec = spec;
                    }
                    let usable_spec = self.spec;
                    copy_into_f32_buffer(decoded, &usable_spec, &mut self.buffer);
                    self.offset = 0;
                    if self.buffer.len() > 0 {
                        return true;
                    }
                }
                Err(SymphError::DecodeError(_)) => {
                    errors += 1;
                    if errors > MAX_DECODE_RETRIES {
                        self.eof = true;
                        return false;
                    }
                }
                Err(SymphError::ResetRequired) => {
                    if !self.handle_reset_required() {
                        self.eof = true;
                        return false;
                    }
                }
                Err(_) => {
                    self.eof = true;
                    return false;
                }
            }
        }
    }

    pub fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        let seek_beyond_end = self
            .total_duration
            .is_some_and(|dur| dur.saturating_sub(pos).as_millis() < 2);

        let seek_to = if let Some(tb) = self.time_base {
            let ticks = (pos.as_secs_f64() * f64::from(tb.denom) / f64::from(tb.numer))
                .round()
                .max(0.0) as u64;
            let clamped_ticks = if let Some(max_f) = self.total_frames {
                if seek_beyond_end {
                    max_f.saturating_sub(1)
                } else {
                    ticks.min(max_f)
                }
            } else {
                ticks
            };
            SeekTo::TimeStamp {
                ts: self.start_ts.saturating_add(clamped_ticks),
                track_id: self.track_id,
            }
        } else {
            let time = if seek_beyond_end {
                if let Some(t) = self.total_time {
                    if t.seconds == 0 && t.frac <= 0.001 {
                        Time {
                            seconds: 0,
                            frac: 0.0,
                        }
                    } else if t.frac >= 0.001 {
                        Time {
                            seconds: t.seconds,
                            frac: t.frac - 0.001,
                        }
                    } else {
                        Time {
                            seconds: t.seconds - 1,
                            frac: t.frac + 0.999,
                        }
                    }
                } else {
                    pos.as_secs_f64().into()
                }
            } else {
                pos.as_secs_f64().into()
            };
            SeekTo::Time {
                time,
                track_id: Some(self.track_id),
            }
        };

        let seeked = match self.format.seek(SeekMode::Accurate, seek_to) {
            Ok(s) => s,
            Err(SymphError::SeekError(SeekErrorKind::OutOfRange))
            | Err(SymphError::IoError(_))
                if seek_beyond_end
                    || self
                        .total_duration
                        .is_some_and(|dur| pos + Duration::from_millis(500) >= dur) =>
            {
                self.buffer.clear();
                self.offset = 0;
                self.eof = true;
                return Ok(());
            }
            Err(e) => return Err(SeekError::Other(Box::new(e))),
        };

        self.eof = false;
        self.buffer.clear();
        self.offset = 0;
        self.decoder.reset();
        self.refine_after_seek(seeked)
    }

    fn refine_after_seek(&mut self, seeked: SeekedTo) -> Result<(), SeekError> {
        let mut fallback_frames_to_skip = ts_delta_to_frames(
            self.time_base,
            seeked.required_ts.saturating_sub(seeked.actual_ts),
            self.sample_rate(),
        );
        let mut decode_errors = 0usize;

        loop {
            let packet = loop {
                match self.format.next_packet() {
                    Ok(pkt) => {
                        if pkt.track_id() == self.track_id {
                            break pkt;
                        }
                    }
                    Err(SymphError::DecodeError(_)) => {
                        decode_errors += 1;
                        if decode_errors > MAX_DECODE_RETRIES {
                            return Err(SeekError::Other(Box::new(std::io::Error::new(
                                ErrorKind::InvalidData,
                                "Too many packet errors while seeking",
                            ))));
                        }
                    }
                    Err(SymphError::ResetRequired) => {
                        if !self.handle_reset_required() {
                            self.buffer.clear();
                            self.offset = 0;
                            self.eof = true;
                            return Ok(());
                        }
                    }
                    Err(SymphError::IoError(ref err)) if err.kind() == ErrorKind::UnexpectedEof => {
                        self.buffer.clear();
                        self.offset = 0;
                        self.eof = true;
                        return Ok(());
                    }
                    Err(e) => return Err(SeekError::Other(Box::new(e))),
                }
            };

            let pkt_ts = packet.ts();
            let pkt_dur = packet.dur();

            // Always decode intermediate pre-roll packets between actual_ts and required_ts
            // so MP3 bit reservoirs and Vorbis/AAC MDCT overlap buffers are properly primed.
            let decoded = match self.decoder.decode(&packet) {
                Ok(d) => {
                    decode_errors = 0;
                    d
                }
                Err(SymphError::DecodeError(_)) => {
                    decode_errors += 1;
                    if decode_errors > MAX_DECODE_RETRIES {
                        return Err(SeekError::Other(Box::new(std::io::Error::new(
                            ErrorKind::InvalidData,
                            "Too many decode errors while seeking",
                        ))));
                    }
                    let sr = self.sample_rate();
                    let pkt_frames = ts_delta_to_frames(self.time_base, pkt_dur, sr);
                    fallback_frames_to_skip = fallback_frames_to_skip.saturating_sub(pkt_frames);
                    continue;
                }
                Err(SymphError::ResetRequired) => {
                    if !self.handle_reset_required() {
                        self.buffer.clear();
                        self.offset = 0;
                        self.eof = true;
                        return Ok(());
                    }
                    continue;
                }
                Err(e) => return Err(SeekError::Other(Box::new(e))),
            };

            let spec = *decoded.spec();
            let decoded_frames = decoded.frames();
            if spec.rate > 0 && spec.channels.count() > 0 {
                self.spec = spec;
            }

            if decoded_frames == 0 {
                continue;
            }

            let skip_in_this_packet = if pkt_ts >= seeked.required_ts {
                0
            } else if pkt_ts > 0 || seeked.actual_ts == 0 {
                let delta_ts = seeked.required_ts.saturating_sub(pkt_ts);
                ts_delta_to_frames(self.time_base, delta_ts, self.spec.rate.max(8000))
            } else {
                fallback_frames_to_skip
            };

            if skip_in_this_packet >= decoded_frames {
                fallback_frames_to_skip = fallback_frames_to_skip.saturating_sub(decoded_frames);
                continue;
            }

            let usable_spec = self.spec;
            copy_into_f32_buffer(decoded, &usable_spec, &mut self.buffer);
            let ch = self.channels() as usize;
            self.offset = (skip_in_this_packet * ch).min(self.buffer.len());
            return Ok(());
        }
    }
}

#[inline]
fn ts_delta_to_frames(time_base: Option<TimeBase>, delta_ts: u64, sample_rate: u32) -> usize {
    if delta_ts == 0 {
        return 0;
    }
    let sr = sample_rate.max(8000);
    if let Some(tb) = time_base {
        if tb.numer == 1 && tb.denom == sr {
            return delta_ts as usize;
        }
        let t = tb.calc_time(delta_ts);
        let secs = t.seconds as f64 + t.frac;
        (secs * f64::from(sr)).round().max(0.0) as usize
    } else {
        delta_ts as usize
    }
}

fn select_audio_track(format: &dyn FormatReader) -> Option<&symphonia::core::formats::Track> {
    format
        .default_track()
        .filter(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .or_else(|| {
            format
                .tracks()
                .iter()
                .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        })
}

fn resolve_time_base(params: &CodecParameters) -> Option<TimeBase> {
    params
        .time_base
        .or_else(|| params.sample_rate.map(|sr| TimeBase::new(1, sr.max(1))))
}

fn spec_from_codec_params(params: &CodecParameters) -> Option<SignalSpec> {
    let rate = params.sample_rate.filter(|&r| r > 0)?;
    let channels = params
        .channels
        .or_else(|| params.channel_layout.map(|l| l.into_channels()))
        .filter(|c| c.count() > 0)
        .unwrap_or(Channels::FRONT_LEFT | Channels::FRONT_RIGHT);
    Some(SignalSpec::new(rate, channels))
}

fn reset_track_and_decoder(
    format: &dyn FormatReader,
    track_id: &mut u32,
    time_base: &mut Option<TimeBase>,
    start_ts: &mut u64,
    decoder: &mut Box<dyn Decoder>,
) -> bool {
    let Some(track) = select_audio_track(format) else {
        return false;
    };
    let params = track.codec_params.clone();
    let Ok(new_dec) = symphonia::default::get_codecs().make(&params, &DecoderOptions::default())
    else {
        return false;
    };
    *track_id = track.id;
    *time_base = resolve_time_base(&params);
    *start_ts = params.start_ts;
    *decoder = new_dec;
    true
}

#[inline]
fn time_to_duration(t: Time) -> Duration {
    let frac_nanos = if t.frac.is_finite() {
        (t.frac.clamp(0.0, 0.999_999_999) * 1_000_000_000.0).round() as u64
    } else {
        0
    };
    Duration::from_secs(t.seconds) + Duration::from_nanos(frac_nanos)
}

#[inline]
fn copy_into_f32_buffer(
    decoded: AudioBufferRef<'_>,
    spec: &SignalSpec,
    buffer: &mut SampleBuffer<f32>,
) {
    let n_frames = decoded.frames();
    let n_channels = spec.channels.count();
    if n_frames == 0 || n_channels == 0 {
        buffer.clear();
        return;
    }
    let needed = n_frames * n_channels;
    if buffer.capacity() < needed {
        let cap_frames = decoded.capacity().max(n_frames) as u64;
        *buffer = SampleBuffer::<f32>::new(units::Duration::from(cap_frames), *spec);
    }
    buffer.copy_interleaved_ref(decoded);
}

// ---------------- Studio 64-Tap Blackman-Harris Windowed-Sinc Resampler ----------------

const SINC_TAPS: usize = 64;
const SINC_HALF: usize = SINC_TAPS / 2; // 32
const SINC_PHASES: usize = 1024;

struct SincTable {
    /// Flattened [SINC_PHASES + 1][SINC_TAPS] for seamless linear phase interpolation
    coeffs: Vec<f32>,
}

impl SincTable {
    fn build(in_rate: u32, out_rate: u32) -> Arc<Self> {
        let ratio = (out_rate as f64 / in_rate.max(1) as f64).min(1.0);
        let cutoff = 0.90 * ratio;
        let rows = SINC_PHASES + 1;
        let mut coeffs = vec![0.0f32; rows * SINC_TAPS];

        // 4-term Blackman-Harris window coefficients (>92 dB stopband rejection)
        const A0: f64 = 0.35875;
        const A1: f64 = 0.48829;
        const A2: f64 = 0.14128;
        const A3: f64 = 0.01168;

        for p in 0..rows {
            let frac = p as f64 / SINC_PHASES as f64;
            let row_start = p * SINC_TAPS;
            let mut sum = 0.0f64;

            for k in 0..SINC_TAPS {
                // Tap k relative to center between (SINC_HALF - 1) and SINC_HALF
                let rel = (k as f64 - (SINC_HALF as f64 - 1.0)) - frac;
                let u = (rel + SINC_HALF as f64) / SINC_TAPS as f64;

                let w = if u <= 0.0 || u >= 1.0 {
                    0.0
                } else {
                    A0 - A1 * (2.0 * PI * u).cos()
                        + A2 * (4.0 * PI * u).cos()
                        - A3 * (6.0 * PI * u).cos()
                };

                let sinc = if rel.abs() < 1e-9 {
                    cutoff
                } else {
                    (PI * cutoff * rel).sin() / (PI * rel)
                };

                let val = sinc * w;
                coeffs[row_start + k] = val as f32;
                sum += val;
            }

            if sum.abs() > 1e-12 {
                let inv = (1.0 / sum) as f32;
                for k in 0..SINC_TAPS {
                    coeffs[row_start + k] *= inv;
                }
            }
        }

        Arc::new(Self { coeffs })
    }

    fn cached(in_rate: u32, out_rate: u32) -> Arc<Self> {
        static CACHE: OnceLock<Mutex<HashMap<(u32, u32), Arc<SincTable>>>> = OnceLock::new();
        let mutex = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        let key = (in_rate.max(1), out_rate.max(1));
        if let Ok(guard) = mutex.lock() {
            if let Some(hit) = guard.get(&key) {
                return Arc::clone(hit);
            }
        }
        let built = Self::build(key.0, key.1);
        if let Ok(mut guard) = mutex.lock() {
            if guard.len() > 64 {
                guard.clear();
            }
            return Arc::clone(guard.entry(key).or_insert(built));
        }
        built
    }
}

enum AudioStreamBackend {
    Decoder(HiResDecoder),
    #[cfg(test)]
    Mock(tests::MockFrameStream),
}

impl AudioStreamBackend {
    #[inline]
    fn channels(&self) -> u16 {
        match self {
            Self::Decoder(d) => d.channels(),
            #[cfg(test)]
            Self::Mock(m) => m.channels(),
        }
    }

    #[inline]
    fn sample_rate(&self) -> u32 {
        match self {
            Self::Decoder(d) => d.sample_rate(),
            #[cfg(test)]
            Self::Mock(m) => m.sample_rate(),
        }
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        match self {
            Self::Decoder(d) => d.total_duration(),
            #[cfg(test)]
            Self::Mock(m) => m.total_duration(),
        }
    }

    #[inline]
    fn next_frame(&mut self, out: &mut Vec<f32>) -> bool {
        match self {
            Self::Decoder(d) => d.next_frame(out),
            #[cfg(test)]
            Self::Mock(m) => m.next_frame(out),
        }
    }

    #[inline]
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        match self {
            Self::Decoder(d) => d.try_seek(pos),
            #[cfg(test)]
            Self::Mock(m) => m.try_seek(pos),
        }
    }
}

/// Adapts channel count and applies studio-grade windowed-sinc resampling ONLY when
/// input rate != output rate (bit-exact passthrough when rates & channels match).
/// Always reports `current_frame_len() -> None` so rodio's `UniformSourceIterator`
/// stays in zero-touch passthrough mode for the entire track.
pub struct StudioAudioSource {
    decoder: AudioStreamBackend,
    in_channels: usize,
    in_rate: u32,
    out_channels: usize,
    out_rate: u32,
    passthrough: bool,

    // Scratch buffers
    raw_frame: Vec<f32>,
    adapted_scratch: Vec<f32>,
    out_frame: Vec<f32>,
    out_cursor: usize,

    // Ring buffer storing the most recent SINC_TAPS adapted input frames: [frame * out_channels + ch]
    ring: Vec<f32>,
    ring_head: usize,
    out_frame_idx: u64,
    in_frame_cursor: u64,
    in_origin: u64,
    out_origin: u64,
    resampler_primed: bool,
    real_frames_count: u64,
    total_real_frames: Option<u64>,
    sinc_table: Option<Arc<SincTable>>,
    eof_reached: bool,
}

impl StudioAudioSource {
    pub fn new(decoder: HiResDecoder, out_channels: u16, out_rate: u32) -> Self {
        Self::from_backend(AudioStreamBackend::Decoder(decoder), out_channels, out_rate)
    }

    fn from_backend(decoder: AudioStreamBackend, out_channels: u16, out_rate: u32) -> Self {
        let in_channels = (decoder.channels() as usize).max(1);
        let in_rate = decoder.sample_rate().max(8000);
        let out_ch = (out_channels as usize).max(1);
        let out_r = out_rate.max(8000);
        let passthrough = in_rate == out_r && in_channels == out_ch;

        let sinc_table = if in_rate == out_r {
            None
        } else {
            Some(SincTable::cached(in_rate, out_r))
        };

        let mut src = Self {
            decoder,
            in_channels,
            in_rate,
            out_channels: out_ch,
            out_rate: out_r,
            passthrough,
            raw_frame: Vec::with_capacity(in_channels.max(8)),
            adapted_scratch: vec![0.0; out_ch],
            out_frame: vec![0.0; out_ch],
            out_cursor: out_ch, // empty initially
            ring: vec![0.0; SINC_TAPS * out_ch],
            ring_head: 0,
            out_frame_idx: 0,
            in_frame_cursor: 0,
            in_origin: 0,
            out_origin: 0,
            resampler_primed: sinc_table.is_some(),
            real_frames_count: 0,
            total_real_frames: None,
            sinc_table,
            eof_reached: false,
        };

        if src.resampler_primed {
            src.prime_resampler();
        }
        src
    }

    pub(crate) fn adapt_channels_slice(
        in_channels: usize,
        out_channels: usize,
        raw: &[f32],
        dst: &mut [f32],
    ) {
        if raw.is_empty() || out_channels == 0 {
            dst.fill(0.0);
            return;
        }
        let effective_in = in_channels.min(raw.len()).max(1);
        let sample_at = |idx: usize| -> f32 {
            let v = raw.get(idx).copied().unwrap_or(0.0);
            if v.is_finite() { v } else { 0.0 }
        };

        if effective_in == out_channels {
            for (ch, slot) in dst.iter_mut().enumerate().take(out_channels) {
                *slot = sample_at(ch);
            }
            return;
        }

        // Any channel layout -> Mono downmix (preserves all channels instead of dropping R)
        if out_channels == 1 {
            let mono = match effective_in {
                1 => sample_at(0),
                2 => 0.5 * (sample_at(0) + sample_at(1)),
                3 => (sample_at(0) + sample_at(1) + 0.707_106_78 * sample_at(2)) * 0.45,
                4 => 0.35 * (sample_at(0) + sample_at(1) + 0.707_106_78 * (sample_at(2) + sample_at(3))),
                5 => {
                    (sample_at(0)
                        + sample_at(1)
                        + 1.414_213_56 * sample_at(2)
                        + 0.707_106_78 * (sample_at(3) + sample_at(4)))
                        * 0.32
                }
                6 => {
                    (sample_at(0)
                        + sample_at(1)
                        + 1.414_213_56 * sample_at(2)
                        + 0.707_106_78 * (sample_at(4) + sample_at(5)))
                        * 0.30
                }
                _ => {
                    let sum: f32 = (0..effective_in).map(sample_at).sum();
                    sum / effective_in as f32
                }
            };
            dst[0] = mono;
            return;
        }

        // Mono -> Multi-channel (L & R dual-mono, remaining surround/LFE silent)
        if effective_in == 1 && out_channels >= 2 {
            let s = sample_at(0);
            for (ch, slot) in dst.iter_mut().enumerate().take(out_channels) {
                *slot = if ch < 2 { s } else { 0.0 };
            }
            return;
        }

        // Stereo -> Multi-channel (>2ch): feed FL/FR only so LFE/Center are not overloaded
        if effective_in == 2 && out_channels > 2 {
            dst[0] = sample_at(0);
            dst[1] = sample_at(1);
            for slot in dst.iter_mut().take(out_channels).skip(2) {
                *slot = 0.0;
            }
            return;
        }

        // Multi-channel -> Stereo (ITU-R BS.775 compatible downmixes)
        if out_channels == 2 {
            let norm = 0.707_106_78f32;
            match effective_in {
                3 => {
                    // FL, FR, FC
                    let fl = sample_at(0);
                    let fr = sample_at(1);
                    let fc = sample_at(2);
                    dst[0] = (fl + norm * fc) * 0.75;
                    dst[1] = (fr + norm * fc) * 0.75;
                }
                4 => {
                    // Quad: FL, FR, BL, BR
                    let fl = sample_at(0);
                    let fr = sample_at(1);
                    let bl = sample_at(2);
                    let br = sample_at(3);
                    dst[0] = (fl + norm * bl) * 0.75;
                    dst[1] = (fr + norm * br) * 0.75;
                }
                5 => {
                    // 5.0: FL, FR, FC, BL, BR
                    let fl = sample_at(0);
                    let fr = sample_at(1);
                    let fc = sample_at(2);
                    let bl = sample_at(3);
                    let br = sample_at(4);
                    dst[0] = (fl + norm * fc + norm * bl) * 0.65;
                    dst[1] = (fr + norm * fc + norm * br) * 0.65;
                }
                6 | 7 => {
                    // 5.1 / 6.1: FL, FR, FC, LFE, BL, BR
                    let fl = sample_at(0);
                    let fr = sample_at(1);
                    let fc = sample_at(2);
                    let bl = sample_at(4);
                    let br = sample_at(5);
                    dst[0] = (fl + norm * fc + norm * bl) * 0.65;
                    dst[1] = (fr + norm * fc + norm * br) * 0.65;
                }
                8.. => {
                    // 7.1: FL, FR, FC, LFE, BL, BR, SL, SR
                    let fl = sample_at(0);
                    let fr = sample_at(1);
                    let fc = sample_at(2);
                    let bl = sample_at(4);
                    let br = sample_at(5);
                    let sl = sample_at(6);
                    let sr = sample_at(7);
                    dst[0] = (fl + norm * fc + norm * (bl + sl)) * 0.56;
                    dst[1] = (fr + norm * fc + norm * (br + sr)) * 0.56;
                }
                _ => {
                    dst[0] = sample_at(0);
                    dst[1] = sample_at(1);
                }
            }
            return;
        }

        // General N -> M mapping (copy matching channels, zero extra output channels)
        for (ch, slot) in dst.iter_mut().enumerate().take(out_channels) {
            *slot = if ch < effective_in {
                sample_at(ch)
            } else {
                0.0
            };
        }
    }

    fn push_adapted_scratch_to_ring(&mut self) {
        let base = self.ring_head * self.out_channels;
        self.ring[base..base + self.out_channels]
            .copy_from_slice(&self.adapted_scratch[..self.out_channels]);
        self.ring_head = (self.ring_head + 1) % SINC_TAPS;
    }

    fn pull_one_input_frame(&mut self) {
        if !self.eof_reached && self.decoder.next_frame(&mut self.raw_frame) {
            let actual_ch = self.raw_frame.len().max(1);
            let actual_rate = self.decoder.sample_rate().max(8000);
            if actual_rate != self.in_rate {
                self.update_input_rate(actual_rate);
            }
            self.in_channels = actual_ch;
            Self::adapt_channels_slice(
                actual_ch,
                self.out_channels,
                &self.raw_frame,
                &mut self.adapted_scratch[..self.out_channels],
            );
            self.push_adapted_scratch_to_ring();
            self.real_frames_count += 1;
            return;
        }

        if !self.eof_reached {
            self.eof_reached = true;
            self.total_real_frames = Some(self.real_frames_count);
        }
        self.adapted_scratch[..self.out_channels].fill(0.0);
        self.push_adapted_scratch_to_ring();
    }

    fn update_input_rate(&mut self, new_rate: u32) {
        let clean_rate = new_rate.max(8000);
        if clean_rate != self.in_rate {
            self.in_origin = self.in_frame_cursor;
            self.out_origin = self.out_frame_idx;
        }
        self.in_rate = clean_rate;
        self.passthrough = self.in_rate == self.out_rate && self.in_channels == self.out_channels;
        self.sinc_table = if self.in_rate == self.out_rate {
            None
        } else {
            Some(SincTable::cached(self.in_rate, self.out_rate))
        };
    }

    fn prime_resampler(&mut self) {
        self.ring.fill(0.0);
        self.ring_head = 0;
        self.out_frame_idx = 0;
        self.in_frame_cursor = 0;
        self.in_origin = 0;
        self.out_origin = 0;
        self.real_frames_count = 0;
        self.total_real_frames = None;
        self.eof_reached = false;
        self.out_cursor = self.out_channels;

        // Pre-load SINC_HALF + 1 frames into the upper half of the delay line
        // so output sample 0 corresponds cleanly to input sample 0.
        for _ in 0..=SINC_HALF {
            self.pull_one_input_frame();
        }
    }

    fn compute_next_output_frame(&mut self) -> bool {
        if !self.resampler_primed && self.sinc_table.is_none() {
            if self.decoder.next_frame(&mut self.raw_frame) {
                let actual_rate = self.decoder.sample_rate().max(8000);
                let actual_ch = self.raw_frame.len().max(1);
                if actual_rate != self.in_rate {
                    // Mid-stream rate change (e.g. chained OGG): switch into resampler cleanly
                    self.update_input_rate(actual_rate);
                    self.in_channels = actual_ch;
                    if self.sinc_table.is_some() {
                        self.resampler_primed = true;
                        self.ring.fill(0.0);
                        self.ring_head = 0;
                        self.out_frame_idx = 0;
                        self.in_frame_cursor = 0;
                        self.in_origin = 0;
                        self.out_origin = 0;
                        self.real_frames_count = 1;
                        self.total_real_frames = None;
                        self.eof_reached = false;
                        Self::adapt_channels_slice(
                            actual_ch,
                            self.out_channels,
                            &self.raw_frame,
                            &mut self.adapted_scratch[..self.out_channels],
                        );
                        self.push_adapted_scratch_to_ring();
                        for _ in 0..SINC_HALF {
                            self.pull_one_input_frame();
                        }
                        return self.compute_resampled_frame();
                    }
                }
                if self.passthrough && actual_ch == self.out_channels {
                    self.out_frame
                        .copy_from_slice(&self.raw_frame[..self.out_channels]);
                } else {
                    self.in_channels = actual_ch;
                    self.passthrough = false;
                    Self::adapt_channels_slice(
                        actual_ch,
                        self.out_channels,
                        &self.raw_frame,
                        &mut self.out_frame,
                    );
                }
                self.out_cursor = 0;
                return true;
            }
            return false;
        }

        self.compute_resampled_frame()
    }

    fn compute_resampled_frame(&mut self) -> bool {
        let delta_out = self.out_frame_idx.saturating_sub(self.out_origin);
        let num = u128::from(delta_out) * u128::from(self.in_rate);
        let denom = u128::from(self.out_rate);
        let target_in_idx = self.in_origin + (num / denom) as u64;
        let frac = (num % denom) as f64 / (denom as f64);

        while self.in_frame_cursor < target_in_idx {
            self.pull_one_input_frame();
            self.in_frame_cursor += 1;
        }

        if let Some(total) = self.total_real_frames {
            if target_in_idx >= total {
                return false;
            }
        }

        if let Some(table) = self.sinc_table.as_ref() {
            let phase_scaled = frac * (SINC_PHASES as f64);
            let p0 = (phase_scaled.floor() as usize).min(SINC_PHASES - 1);
            let alpha = (phase_scaled - p0 as f64) as f32;
            let one_minus_alpha = 1.0 - alpha;

            let c0 = &table.coeffs[p0 * SINC_TAPS..(p0 + 1) * SINC_TAPS];
            let c1 = &table.coeffs[(p0 + 1) * SINC_TAPS..(p0 + 2) * SINC_TAPS];

            self.out_frame.fill(0.0);
            for k in 0..SINC_TAPS {
                let ring_slot = (self.ring_head + k) % SINC_TAPS;
                let base = ring_slot * self.out_channels;
                let c = c0[k] * one_minus_alpha + c1[k] * alpha;
                for ch in 0..self.out_channels {
                    self.out_frame[ch] += self.ring[base + ch] * c;
                }
            }
        } else {
            // Rate switched dynamically to match out_rate while resampler delay line is active
            let center_slot = (self.ring_head + SINC_HALF - 1) % SINC_TAPS;
            let base = center_slot * self.out_channels;
            self.out_frame
                .copy_from_slice(&self.ring[base..base + self.out_channels]);
        }

        self.out_frame_idx += 1;
        self.out_cursor = 0;
        true
    }
}

impl Iterator for StudioAudioSource {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        if self.out_cursor >= self.out_channels && !self.compute_next_output_frame() {
            return None;
        }
        let s = self.out_frame[self.out_cursor];
        self.out_cursor += 1;
        Some(s)
    }
}

impl Source for StudioAudioSource {
    #[inline]
    fn current_frame_len(&self) -> Option<usize> {
        // Returning None prevents rodio's UniformSourceIterator from tearing down per packet
        None
    }

    #[inline]
    fn channels(&self) -> u16 {
        self.out_channels as u16
    }

    #[inline]
    fn sample_rate(&self) -> u32 {
        self.out_rate
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        self.decoder.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.decoder.try_seek(pos)?;
        self.in_channels = (self.decoder.channels() as usize).max(1);
        let new_rate = self.decoder.sample_rate().max(8000);
        self.update_input_rate(new_rate);
        self.resampler_primed = self.sinc_table.is_some();
        self.out_cursor = self.out_channels;
        if self.resampler_primed {
            self.prime_resampler();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_ID: AtomicU64 = AtomicU64::new(1);

    fn temp_audio_path(ext: &str) -> std::path::PathBuf {
        let id = TEST_ID.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("musicolet_test_{}_{}.{ext}", std::process::id(), id))
    }

    struct TempFileGuard(std::path::PathBuf);
    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn write_wav_pcm24(path: &Path, sample_rate: u32, channels: u16, samples_i32: &[i32]) {
        let byte_rate = sample_rate * u32::from(channels) * 3;
        let block_align = channels * 3;
        let data_len = (samples_i32.len() * 3) as u32;
        let riff_len = 36 + data_len;

        let mut f = File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_len.to_le_bytes()).unwrap();
        f.write_all(b"WAVEfmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
        f.write_all(&channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&byte_rate.to_le_bytes()).unwrap();
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&24u16.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_len.to_le_bytes()).unwrap();
        for &s in samples_i32 {
            let bytes = s.to_le_bytes();
            f.write_all(&bytes[..3]).unwrap();
        }
    }

    fn write_wav_f32(path: &Path, sample_rate: u32, channels: u16, samples: &[f32]) {
        let byte_rate = sample_rate * u32::from(channels) * 4;
        let block_align = channels * 4;
        let data_len = (samples.len() * 4) as u32;
        let riff_len = 36 + data_len;

        let mut f = File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_len.to_le_bytes()).unwrap();
        f.write_all(b"WAVEfmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&3u16.to_le_bytes()).unwrap(); // IEEE float
        f.write_all(&channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&byte_rate.to_le_bytes()).unwrap();
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&32u16.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_len.to_le_bytes()).unwrap();
        for &s in samples {
            f.write_all(&s.to_le_bytes()).unwrap();
        }
    }

    /// Minimal valid 16-bit PCM FLAC file using VERBATIM frames (zero external encoder needed).
    fn write_minimal_flac_16bit(path: &Path, sample_rate: u32, channels: u16, interleaved: &[i16]) {
        let total_frames = interleaved.len() / channels as usize;
        let mut out = Vec::new();
        out.extend_from_slice(b"fLaC");

        // Metadata block header: last=1, type=0 (STREAMINFO), length=34
        out.push(0x80);
        out.extend_from_slice(&[0x00, 0x00, 0x22]);

        let block_size: u16 = total_frames.max(16) as u16;
        out.extend_from_slice(&block_size.to_be_bytes()); // min block size
        out.extend_from_slice(&block_size.to_be_bytes()); // max block size
        out.extend_from_slice(&[0, 0, 0]); // min frame size
        out.extend_from_slice(&[0, 0, 0]); // max frame size

        // 20-bit sample_rate | 3-bit (channels-1) | 5-bit (bps-1) | 36-bit total_samples
        let bps_minus1: u64 = 15;
        let ch_minus1: u64 = u64::from(channels - 1);
        let packed: u64 = ((u64::from(sample_rate) & 0xFFFFF) << 44)
            | ((ch_minus1 & 0x7) << 41)
            | ((bps_minus1 & 0x1F) << 36)
            | ((total_frames as u64) & 0xF_FFFF_FFFF);
        out.extend_from_slice(&packed.to_be_bytes());
        out.extend_from_slice(&[0u8; 16]); // MD5

        // Build one VERBATIM FLAC audio frame covering all frames (in chunks <= 4096)
        fn crc8(data: &[u8]) -> u8 {
            let mut crc = 0u8;
            for &b in data {
                crc ^= b;
                for _ in 0..8 {
                    crc = if (crc & 0x80) != 0 {
                        (crc << 1) ^ 0x07
                    } else {
                        crc << 1
                    };
                }
            }
            crc
        }
        fn crc16(data: &[u8]) -> u16 {
            let mut crc = 0u16;
            for &b in data {
                crc ^= u16::from(b) << 8;
                for _ in 0..8 {
                    crc = if (crc & 0x8000) != 0 {
                        (crc << 1) ^ 0x8005
                    } else {
                        crc << 1
                    };
                }
            }
            crc
        }

        let chunk = total_frames;
        let frame_start = out.len();
        // Sync 0x3FFE + reserved 0 + blocking strategy 0 => 0xFF, 0xF8
        out.push(0xFF);
        out.push(0xF8);
        // block size = 0111 (16-bit at end of header), sample rate = 0000 (from STREAMINFO) => 0x70
        out.push(0x70);
        // channel assignment (ch-1) << 4 | sample size = 100 (16-bit) << 1 | reserved 0
        out.push((((channels - 1) as u8) << 4) | (0b100 << 1));
        // UTF-8 coded frame number = 0
        out.push(0x00);
        // 16-bit (block_size - 1)
        out.extend_from_slice(&((chunk as u16) - 1).to_be_bytes());
        let hdr_crc = crc8(&out[frame_start..]);
        out.push(hdr_crc);

        for c in 0..channels as usize {
            // Subframe header: zero=0, type=000001 (VERBATIM) << 1, wasted=0 => 0x02
            out.push(0x02);
            for f_idx in 0..chunk {
                let s = interleaved[f_idx * channels as usize + c];
                out.extend_from_slice(&s.to_be_bytes());
            }
        }
        let frame_crc = crc16(&out[frame_start..]);
        out.extend_from_slice(&frame_crc.to_be_bytes());

        std::fs::write(path, &out).unwrap();
    }

    pub(super) struct MockFrameStream {
        frames: Vec<Vec<f32>>,
        cursor: usize,
        channels: u16,
        rate: u32,
    }

    impl MockFrameStream {
        pub(super) fn channels(&self) -> u16 {
            self.frames
                .get(self.cursor)
                .map(|f| f.len() as u16)
                .unwrap_or(self.channels)
        }
        pub(super) fn sample_rate(&self) -> u32 {
            self.rate
        }
        pub(super) fn total_duration(&self) -> Option<Duration> {
            Some(Duration::from_secs_f64(
                self.frames.len() as f64 / f64::from(self.rate),
            ))
        }
        pub(super) fn next_frame(&mut self, out: &mut Vec<f32>) -> bool {
            if let Some(frame) = self.frames.get(self.cursor) {
                out.clear();
                out.extend_from_slice(frame);
                self.cursor += 1;
                true
            } else {
                out.clear();
                false
            }
        }
        pub(super) fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
            let idx = (pos.as_secs_f64() * f64::from(self.rate)).round().max(0.0) as usize;
            self.cursor = idx.min(self.frames.len());
            Ok(())
        }
    }

    #[test]
    fn sinc_table_preserves_unity_dc_gain() {
        let table = SincTable::build(44100, 48000);
        for p in 0..=SINC_PHASES {
            let sum: f32 = table.coeffs[p * SINC_TAPS..(p + 1) * SINC_TAPS]
                .iter()
                .sum();
            assert!((sum - 1.0).abs() < 1e-4, "phase {p} gain drift: {sum}");
        }
    }

    #[test]
    fn sinc_table_downsample_preserves_unity_dc_gain() {
        let table = SincTable::build(96000, 48000);
        for p in 0..=SINC_PHASES {
            let sum: f32 = table.coeffs[p * SINC_TAPS..(p + 1) * SINC_TAPS]
                .iter()
                .sum();
            assert!((sum - 1.0).abs() < 1e-4, "phase {p} gain drift: {sum}");
        }
    }

    #[test]
    fn decoder_preserves_24bit_and_f32_wav_precision_and_seeks_accurately() {
        let path24 = temp_audio_path("wav");
        let _g24 = TempFileGuard(path24.clone());

        // Two values differing ONLY in the lowest 8 bits of 24-bit PCM (would be identical in i16!)
        let a: i32 = 0x12_34_01;
        let b: i32 = 0x12_34_02;
        let mut samples24 = Vec::with_capacity(4800 * 2);
        for i in 0..4800 {
            samples24.push(if i % 2 == 0 { a } else { b });
            samples24.push(-(if i % 2 == 0 { a } else { b }));
        }
        write_wav_pcm24(&path24, 48000, 2, &samples24);

        let mut dec = HiResDecoder::open(&path24).unwrap();
        assert_eq!(dec.channels(), 2);
        assert_eq!(dec.sample_rate(), 48000);

        let mut f0 = Vec::new();
        let mut f1 = Vec::new();
        assert!(dec.next_frame(&mut f0));
        assert!(dec.next_frame(&mut f1));
        assert!(
            (f1[0] - f0[0]).abs() > 1e-8,
            "24-bit LSB resolution lost: f0={}, f1={}",
            f0[0],
            f1[0]
        );

        // Seek to exact sample index 2401 (0.050020833s) and verify exact sample parity
        dec.try_seek(Duration::from_secs_f64(2401.0 / 48000.0))
            .unwrap();
        let mut seeked_f = Vec::new();
        assert!(dec.next_frame(&mut seeked_f));
        assert!(
            (seeked_f[0] - f1[0]).abs() < 1e-7,
            "seeked sample mismatch: got {}, expected {}",
            seeked_f[0],
            f1[0]
        );

        // Seek beyond end should saturate cleanly without error
        dec.try_seek(Duration::from_secs(10)).unwrap();

        // 32-bit float WAV exact value check
        let path32 = temp_audio_path("wav");
        let _g32 = TempFileGuard(path32.clone());
        let f_samples: Vec<f32> = (0..1024).map(|i| (i as f32 / 1024.0) * 0.75 - 0.35).collect();
        write_wav_f32(&path32, 44100, 1, &f_samples);
        let mut dec32 = HiResDecoder::open(&path32).unwrap();
        let mut frame = Vec::new();
        for (idx, &expected) in f_samples.iter().enumerate() {
            assert!(dec32.next_frame(&mut frame), "early EOF at {idx}");
            assert!((frame[0] - expected).abs() < 1e-6);
        }
        assert!(!dec32.next_frame(&mut frame));
    }

    #[test]
    fn decoder_plays_and_seeks_flac_cleanly() {
        let path = temp_audio_path("flac");
        let _g = TempFileGuard(path.clone());

        let sr = 44100u32;
        let frames = 2048usize;
        let mut pcm = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let l = ((i as f64 * 0.05).sin() * 20000.0) as i16;
            let r = ((i as f64 * 0.03).cos() * 20000.0) as i16;
            pcm.push(l);
            pcm.push(r);
        }
        write_minimal_flac_16bit(&path, sr, 2, &pcm);

        let mut dec = HiResDecoder::open(&path).unwrap();
        assert_eq!(dec.channels(), 2);
        assert_eq!(dec.sample_rate(), sr);

        // Seek to frame 512 and verify exact sample match
        dec.try_seek(Duration::from_secs_f64(512.0 / f64::from(sr)))
            .unwrap();
        let mut frame = Vec::new();
        assert!(dec.next_frame(&mut frame));
        let expected_l = f32::from(pcm[512 * 2]) / 32768.0;
        let expected_r = f32::from(pcm[512 * 2 + 1]) / 32768.0;
        assert!((frame[0] - expected_l).abs() < 1e-4);
        assert!((frame[1] - expected_r).abs() < 1e-4);
    }

    #[test]
    fn decoder_rejects_empty_or_invalid_files_gracefully() {
        let path = temp_audio_path("wav");
        let _g = TempFileGuard(path.clone());
        std::fs::write(&path, b"").unwrap();
        assert!(HiResDecoder::open(&path).is_err());

        std::fs::write(&path, b"NOT_AN_AUDIO_FILE_12345").unwrap();
        assert!(HiResDecoder::open(&path).is_err());
    }

    #[test]
    fn resampler_preserves_sine_wave_and_exact_eof_length() {
        let in_rate = 44100u32;
        let out_rate = 48000u32;
        let freq = 1000.0f64;
        let n_in = 4410usize; // 0.1s
        let frames: Vec<Vec<f32>> = (0..n_in)
            .map(|i| {
                let s = (2.0 * PI * freq * i as f64 / f64::from(in_rate)).sin() as f32 * 0.8;
                vec![s, -s]
            })
            .collect();

        let mock = MockFrameStream {
            frames,
            cursor: 0,
            channels: 2,
            rate: in_rate,
        };
        let mut src = StudioAudioSource::from_backend(
            AudioStreamBackend::Mock(mock),
            2,
            out_rate,
        );
        let out: Vec<f32> = src.by_ref().collect();
        let out_frames = out.len() / 2;
        assert_eq!(out.len() % 2, 0);
        // Expected ~4800 frames for 0.1s at 48kHz
        assert!(
            (out_frames as isize - 4800).abs() <= 2,
            "unexpected resampled frame count: {out_frames}"
        );

        // Check steady-state interior against exact 1kHz sine at 48kHz
        let mut max_err = 0.0f32;
        for f in 200..(out_frames - 200) {
            let expected = (2.0 * PI * freq * f as f64 / f64::from(out_rate)).sin() as f32 * 0.8;
            let err_l = (out[f * 2] - expected).abs();
            let err_r = (out[f * 2 + 1] + expected).abs();
            max_err = max_err.max(err_l).max(err_r);
        }
        assert!(
            max_err < 0.002,
            "resampler sine distortion too high: max_err={max_err}"
        );
    }

    #[test]
    fn resampler_handles_empty_stream_and_seek_without_glitches() {
        let empty = MockFrameStream {
            frames: vec![],
            cursor: 0,
            channels: 2,
            rate: 44100,
        };
        let mut src_empty = StudioAudioSource::from_backend(
            AudioStreamBackend::Mock(empty),
            2,
            48000,
        );
        assert!(src_empty.next().is_none());

        // Seek resets resampler delay line cleanly
        let frames: Vec<Vec<f32>> = (0..4410)
            .map(|i| if i < 2205 { vec![0.5, 0.5] } else { vec![-0.5, -0.5] })
            .collect();
        let mock = MockFrameStream {
            frames,
            cursor: 0,
            channels: 2,
            rate: 44100,
        };
        let mut src = StudioAudioSource::from_backend(
            AudioStreamBackend::Mock(mock),
            2,
            48000,
        );
        // Consume some samples from +0.5 region
        for _ in 0..200 {
            assert!(src.next().is_some());
        }
        // Seek into middle of -0.5 region
        src.try_seek(Duration::from_secs_f64(0.075)).unwrap();
        let mut post_seek = Vec::new();
        for _ in 0..200 {
            post_seek.push(src.next().unwrap());
        }
        // Steady state after filter center should be -0.5 with zero +0.5 bleed
        for &s in &post_seek[80..] {
            assert!((s + 0.5).abs() < 0.01, "pre-seek bleed detected: {s}");
        }
    }

    #[test]
    fn channel_adaptation_and_dynamic_channel_changes_never_panic() {
        // Stereo -> Mono preserves both L and R
        let mut mono_out = [0.0f32; 1];
        StudioAudioSource::adapt_channels_slice(2, 1, &[0.0, 0.8], &mut mono_out);
        assert!((mono_out[0] - 0.4).abs() < 1e-6);

        // 5.1 -> Stereo preserves center & surrounds safely
        let mut stereo_out = [0.0f32; 2];
        StudioAudioSource::adapt_channels_slice(
            6,
            2,
            &[0.2, 0.4, 0.6, 0.9, 0.2, 0.2],
            &mut stereo_out,
        );
        assert!(stereo_out[0] > 0.4 && stereo_out[1] > 0.5);

        // Stereo -> 5.1 keeps LFE/Center silent
        let mut surround_out = [0.0f32; 6];
        StudioAudioSource::adapt_channels_slice(
            2,
            6,
            &[0.7, -0.7],
            &mut surround_out,
        );
        assert_eq!(surround_out[0], 0.7);
        assert_eq!(surround_out[1], -0.7);
        assert_eq!(&surround_out[2..], &[0.0, 0.0, 0.0, 0.0]);

        // Dynamic mid-stream channel change in passthrough mode does not panic
        let mock = MockFrameStream {
            frames: vec![vec![0.3, -0.3], vec![0.6], vec![0.1, 0.2, 0.3, 0.4, 0.5, 0.6]],
            cursor: 0,
            channels: 2,
            rate: 48000,
        };
        let mut src = StudioAudioSource::from_backend(
            AudioStreamBackend::Mock(mock),
            2,
            48000,
        );
        let collected: Vec<f32> = src.by_ref().collect();
        assert_eq!(collected.len(), 6);
        assert_eq!(collected[0], 0.3);
        assert_eq!(collected[1], -0.3);
        assert_eq!(collected[2], 0.6);
        assert_eq!(collected[3], 0.6);
    }

    #[test]
    fn global_sinc_cache_and_midstream_rate_change_stay_continuous() {
        let t1 = SincTable::cached(44100, 48000);
        let t2 = SincTable::cached(44100, 48000);
        assert!(Arc::ptr_eq(&t1, &t2));

        // 200 frames at 44100 Hz -> 200 frames at 48000 Hz -> 200 frames at 44100 Hz (to out_rate=48000)
        // Verify full continuity with no premature termination or sample drops across rate switch.
        let mut frames = Vec::with_capacity(600);
        for _ in 0..600 {
            frames.push(vec![0.4f32, -0.4f32]);
        }
        let mock = MockFrameStream {
            frames,
            cursor: 0,
            channels: 2,
            rate: 44100,
        };
        let mut src = StudioAudioSource::from_backend(
            AudioStreamBackend::Mock(mock),
            2,
            48000,
        );
        // Simulate mid-stream rate switch after consuming initial frames
        let mut out = Vec::new();
        for _ in 0..250 {
            out.push(src.next().unwrap());
        }
        if let AudioStreamBackend::Mock(ref mut m) = src.decoder {
            m.rate = 48000;
        }
        for _ in 0..400 {
            if let Some(s) = src.next() {
                out.push(s);
            }
        }
        if let AudioStreamBackend::Mock(ref mut m) = src.decoder {
            m.rate = 44100;
        }
        out.extend(src.by_ref());

        // Total duration ~600 frames (~13.1ms -> ~629 output stereo frames = ~1258 samples)
        assert!(
            out.len() > 1100 && out.len() < 1400,
            "unexpected resampled length across rate switch: {}",
            out.len()
        );
        assert!(out.iter().all(|s| s.is_finite()));
    }
}
