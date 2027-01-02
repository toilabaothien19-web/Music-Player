//! Central thread-safe `AudioEngine` state machine coordinating:
//! - Unified decoder (`symphonia` + native `.dsf`/`.dff`) with `rtrb` lock-free ring buffer
//! - Gapless track preloading (`prepare_next`) — reconfigures DAC clock ONLY on rate/format change
//! - 64-bit float (`f64`) DSP pipeline (Bit-Perfect bypass, PEQ, ReplayGain, Channel Balance, DoP, Resampler)
//! - Multi-output sinks (`UsbExclusiveSink`, `DirectBitPerfectSink`, `OboeSink`, `AudioTrackSink`)
//! - 440 Hz pure sine wave test tone mode for hardware verification
//! - Signal Path & Diagnostics telemetry JSON

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::decoder::{
    create_chunk_ring, pcm_i32_to_f64, sanitize_url_for_log, spawn_decoder_thread, DecodedChunk,
    OpenTrack, PlaybackError, SourceKind, TrackFormat,
};
use crate::dsd::DsdToPcmDecoder;
use crate::dsp::{
    parse_autoeq_preset, sanitize_replay_gain_db, Bs2bPreset, DopPacker, DspConfig, DspPipeline,
    PeqFilterSpec, SignalStats, SineTestTone,
};
use crate::resampler::HighQualityResampler;
use crate::sink::audio_track::AudioTrackSink;
use crate::sink::direct_bit_perfect::DirectBitPerfectSink;
use crate::sink::oboe::{OboeBackendPreference, OboeSink};
use crate::sink::usb_exclusive::{UsbExclusiveConfig, UsbExclusiveSink};
use crate::sink::{
    AudioSink, HardwareVolumeReadback, NegotiatedFormat, OutputMode, SinkTelemetry, StreamConfig,
};

const MAX_RECENT_LOGS: usize = 80;
const STALL_TIMEOUT: Duration = Duration::from_secs(15);
const HW_VOL_MIN_INTERVAL: Duration = Duration::from_millis(28);
const HW_VOL_READBACK_QUIET_WINDOW: Duration = Duration::from_millis(180);

#[derive(Debug, Clone, Copy, PartialEq)]
enum HardwareVolumeReadbackOutcome {
    Matched { actual_db: f32 },
    Quantized { actual_db: f32 },
    Locked { actual_db: f32 },
}

fn classify_hw_volume_readback(
    target_db: f32,
    rb: HardwareVolumeReadback,
) -> HardwareVolumeReadbackOutcome {
    let step_tol = rb.res_db.max(0.5);
    let min_db = rb.min_db.min(rb.max_db);
    let max_db = rb.max_db;
    let clamped_target = target_db.clamp(min_db, max_db);
    if target_db <= -5.0
        && rb.actual_db >= -0.5
        && (rb.actual_db - clamped_target).abs() > (step_tol * 2.0).max(3.0)
    {
        HardwareVolumeReadbackOutcome::Locked {
            actual_db: rb.actual_db,
        }
    } else if (rb.actual_db - target_db).abs() <= 0.25 {
        HardwareVolumeReadbackOutcome::Matched {
            actual_db: rb.actual_db,
        }
    } else {
        HardwareVolumeReadbackOutcome::Quantized {
            actual_db: rb.actual_db,
        }
    }
}

/// Evaluates a hardware `GET_CUR` readback under lock against the live target.
/// Returns `(actual_db, locked, update_target, emit_event)`.
fn evaluate_hw_volume_readback_sync(
    requested_target_db: f32,
    current_target_db: f32,
    prev_locked: bool,
    rb: HardwareVolumeReadback,
) -> (f32, bool, bool, bool) {
    // Discard stale readback if the user changed target volume while GET_CUR was in flight.
    if (current_target_db - requested_target_db).abs() > 0.05 {
        return (rb.actual_db, prev_locked, false, false);
    }
    let min_db = rb.min_db.min(rb.max_db);
    let max_db = rb.max_db;
    let clamped_target = requested_target_db.clamp(min_db, max_db);
    match classify_hw_volume_readback(requested_target_db, rb) {
        HardwareVolumeReadbackOutcome::Matched { actual_db } => {
            (actual_db, false, false, prev_locked)
        }
        HardwareVolumeReadbackOutcome::Quantized { actual_db } => {
            // Preserve accumulated target within one DAC quantization step (wRES) so
            // repeated fine volume key presses advance instead of snapping back forever.
            let quant_tol = rb.res_db.max(1.0) + 0.25;
            let update_target = (actual_db - clamped_target).abs() > quant_tol;
            let emit_event = update_target || prev_locked;
            (actual_db, false, update_target, emit_event)
        }
        HardwareVolumeReadbackOutcome::Locked { actual_db } => (actual_db, true, true, true),
    }
}

/// Coalesces rapid `USBDEVFS_CONTROL` hardware volume updates while ensuring
/// the final resting value is always sent once `min_interval` elapses.
struct HardwareVolumeRateLimiter {
    min_interval: Duration,
    last_sent_db: f32,
    last_sent_at: Option<Instant>,
}

impl HardwareVolumeRateLimiter {
    fn new(initial_db: f32, min_interval: Duration) -> Self {
        Self {
            min_interval,
            last_sent_db: initial_db,
            last_sent_at: None,
        }
    }

    fn note_applied(&mut self, db: f32, now: Instant) {
        self.last_sent_db = db;
        self.last_sent_at = Some(now);
    }

    fn poll(&mut self, target_db: f32, now: Instant) -> Option<f32> {
        if (target_db - self.last_sent_db).abs() <= 0.05 {
            return None;
        }
        if let Some(prev) = self.last_sent_at {
            if now.duration_since(prev) < self.min_interval {
                return None;
            }
        }
        self.last_sent_db = target_db;
        self.last_sent_at = Some(now);
        Some(target_db)
    }
}

fn note_latest_play_seq(cell: &AtomicU64, seq: u64) {
    if seq > 0 {
        let _ = cell.fetch_max(seq, Ordering::SeqCst);
    }
}

fn superseded(cell: &AtomicU64, play_seq: u64) -> bool {
    play_seq > 0 && cell.load(Ordering::SeqCst) != play_seq
}

/// Natural EOF may report `ended`. A `stop_flag` (skip, stop, or a newer play)
/// must not, or the UI advances onto a track that is not the one sounding.
pub(crate) fn should_emit_track_ended(stop_requested: bool) -> bool {
    !stop_requested
}

fn superseded_error() -> PlaybackError {
    PlaybackError::new("SUPERSEDED", "stale play")
}

fn lock_or_recover<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Computes canonical reasons why the active playback path is not 100% Bit-Perfect.
/// Empty vector means true Bit-Perfect bypass is active (assuming a sink is open).
pub fn compute_bit_perfect_blockers(
    cfg: &DspConfig,
    vol_mode: &str,
    source_rate: u32,
    source_bits: u8,
    source_channels: u16,
    is_dsd: bool,
    neg: Option<&NegotiatedFormat>,
    system_mixer_bypassed: bool,
) -> Vec<String> {
    let mut blockers = Vec::new();
    let out_rate = neg.map(|n| n.sample_rate).unwrap_or(0);
    let out_bits = neg.map(|n| n.bit_depth).unwrap_or(0);
    let out_channels = neg.map(|n| n.channels).unwrap_or(0);

    if !cfg.bit_perfect {
        let peq_active = cfg.peq_enabled && cfg.peq_filters.iter().any(|f| f.enabled);
        let conv_active = cfg.convolver_enabled && !cfg.convolver_ir_path.trim().is_empty();
        let cf_active = cfg.crossfeed_enabled && cfg.crossfeed_preset != Bs2bPreset::Off;
        let (rg_db, rg_pre) = sanitize_replay_gain_db(cfg.replay_gain_db, cfg.replay_gain_preamp_db);
        let rg_total = rg_db + rg_pre;
        let rg_active = rg_total.abs() > 0.05;
        let speed_active = (cfg.playback_speed - 1.0).abs() >= 0.01;
        let dig_vol_active = cfg.digital_volume_db < -0.05;
        let headroom_active = cfg.digital_headroom_db < -0.05;
        let bal_active = cfg.channel_balance.abs() > 0.01;
        let skip_active = cfg.skip_silence_enabled;
        let crossfade_active = cfg.crossfade_sec >= 0.5;
        let dither_active = cfg.tpdf_dither_enabled && out_bits == 16;

        if peq_active {
            blockers.push("EQ/DSP".to_string());
        }
        if conv_active {
            blockers.push("FIR Convolver".to_string());
        }
        if cf_active {
            blockers.push("BS2B Crossfeed".to_string());
        }
        if rg_active {
            blockers.push("ReplayGain".to_string());
        }
        if speed_active {
            blockers.push("Playback speed".to_string());
        }
        if dig_vol_active {
            blockers.push("Digital volume".to_string());
        }
        if headroom_active {
            blockers.push("Digital headroom".to_string());
        }
        if bal_active {
            blockers.push("Channel balance".to_string());
        }
        if skip_active {
            blockers.push("Skip silence".to_string());
        }
        if crossfade_active {
            blockers.push("Crossfade".to_string());
        }
        if dither_active {
            blockers.push("TPDF dither".to_string());
        }
        if blockers.is_empty() {
            blockers.push("Bit-Perfect disabled".to_string());
        }
    } else if vol_mode == "digital" && cfg.digital_volume_db < -0.05 {
        blockers.push("Digital volume".to_string());
    }

    if source_rate > 0 && out_rate > 0 && source_rate != out_rate {
        blockers.push("Resampling".to_string());
    }

    let dsd_to_pcm_fallback =
        is_dsd && neg.is_some_and(|n| !n.is_raw_dsd && !n.is_dop);
    if dsd_to_pcm_fallback {
        blockers.push("DSD to PCM".to_string());
    }

    if source_channels > 0 && out_channels > 0 && source_channels != out_channels {
        blockers.push("Channel downmix".to_string());
    }

    // Padding 24-bit source into a 32-bit USB container is lossless (NOT a blocker);
    // narrowing bit depth (e.g. 24-bit -> 16-bit) truncates resolution.
    if !is_dsd && source_bits > 0 && out_bits > 0 && out_bits < source_bits {
        blockers.push("Bit depth truncation".to_string());
    }

    if neg.is_some() && !system_mixer_bypassed {
        blockers.push("System mixer".to_string());
    }

    blockers
}

/// True when decoded integer PCM can bypass the `f64` DSP pipeline entirely.
pub fn can_use_pure_integer_pcm(
    cfg: &DspConfig,
    vol_mode: &str,
    source_rate: u32,
    source_channels: u16,
    is_dsd: bool,
    neg: &NegotiatedFormat,
) -> bool {
    !is_dsd
        && cfg.bit_perfect
        && cfg.duck_gain_db >= -0.05
        && !(vol_mode == "digital" && cfg.digital_volume_db < -0.05)
        && source_rate > 0
        && source_rate == neg.sample_rate
        && source_channels > 0
        && source_channels == neg.channels
}

/// Converts playback position in milliseconds into frame/bit count for seek synchronization.
/// For Raw DSD, positions track 1-bit DSD clock frames (`dsd_rate`) instead of PCM rate.
#[inline]
pub fn frames_for_position_ms(
    pos_ms: u64,
    is_raw_dsd: bool,
    dsd_rate: u32,
    pcm_rate: u32,
) -> u64 {
    let rate = if is_raw_dsd {
        dsd_rate.max(1)
    } else {
        pcm_rate.max(1)
    };
    ((pos_ms as u128) * (rate as u128) / 1000) as u64
}

/// Remaps interleaved `i32` PCM frames from `src_ch` to `dst_ch`:
/// - `1 -> 2`: duplicates mono sample to L and R.
/// - `> 2 -> 2`: normalized ITU-R BS.775 stereo downmix preventing clipping.
pub fn remap_pcm_i32_channels(src: &[i32], src_ch: usize, dst_ch: usize) -> Vec<i32> {
    if src_ch == 0 || dst_ch == 0 || src_ch == dst_ch {
        return src.to_vec();
    }
    let frames = src.len() / src_ch;
    let mut out = Vec::with_capacity(frames * dst_ch);
    if src_ch == 1 && dst_ch == 2 {
        for &m in &src[..frames] {
            out.push(m);
            out.push(m);
        }
        return out;
    }
    if src_ch == 4 && dst_ch == 2 {
        const SQRT1_2: f64 = std::f64::consts::FRAC_1_SQRT_2;
        const NORM: f64 = 1.0 / (1.0 + SQRT1_2);
        for frame in src.chunks_exact(4) {
            let l = ((frame[0] as f64 + frame[2] as f64 * SQRT1_2) * NORM)
                .clamp(i32::MIN as f64, i32::MAX as f64)
                .round() as i32;
            let r = ((frame[1] as f64 + frame[3] as f64 * SQRT1_2) * NORM)
                .clamp(i32::MIN as f64, i32::MAX as f64)
                .round() as i32;
            out.push(l);
            out.push(r);
        }
        return out;
    }
    if src_ch > 2 && dst_ch == 2 {
        const SQRT1_2: f64 = std::f64::consts::FRAC_1_SQRT_2;
        // Skip LFE (index 3) in standard 5.1/7.1 layouts when present, or mix surround pairs.
        let start_idx = if src_ch >= 6 { 4 } else { 3 };
        // Normalize so full-scale correlated signals never clip: L + C*0.707 + extra_pairs*0.707
        let extra_per_side = src_ch.saturating_sub(start_idx).div_ceil(2) as f64;
        let norm = 1.0 / (1.0 + SQRT1_2 + extra_per_side * SQRT1_2);
        for frame in src.chunks_exact(src_ch) {
            let mut l = frame[0] as f64;
            let mut r = frame[1] as f64;
            if src_ch >= 3 {
                let c = frame[2] as f64 * SQRT1_2;
                l += c;
                r += c;
            }
            let mut idx = start_idx;
            while idx < src_ch {
                if idx + 1 < src_ch {
                    l += frame[idx] as f64 * SQRT1_2;
                    r += frame[idx + 1] as f64 * SQRT1_2;
                    idx += 2;
                } else {
                    let s = frame[idx] as f64 * SQRT1_2;
                    l += s;
                    r += s;
                    idx += 1;
                }
            }
            let li = (l * norm).clamp(i32::MIN as f64, i32::MAX as f64).round() as i32;
            let ri = (r * norm).clamp(i32::MIN as f64, i32::MAX as f64).round() as i32;
            out.push(li);
            out.push(ri);
        }
        return out;
    }
    for frame in src.chunks_exact(src_ch) {
        for c in 0..dst_ch {
            out.push(if c < src_ch { frame[c] } else { frame[src_ch - 1] });
        }
    }
    out
}

/// Remaps interleaved `f64` PCM frames from `src_ch` to `dst_ch`:
/// - `1 -> 2`: duplicates mono sample to L and R.
/// - `> 2 -> 2`: normalized ITU-R BS.775 stereo downmix preventing clipping.
pub fn remap_pcm_f64_channels(src: &[f64], src_ch: usize, dst_ch: usize) -> Vec<f64> {
    if src_ch == 0 || dst_ch == 0 || src_ch == dst_ch {
        return src.to_vec();
    }
    let frames = src.len() / src_ch;
    let mut out = Vec::with_capacity(frames * dst_ch);
    if src_ch == 1 && dst_ch == 2 {
        for &m in &src[..frames] {
            out.push(m);
            out.push(m);
        }
        return out;
    }
    if src_ch == 4 && dst_ch == 2 {
        const SQRT1_2: f64 = std::f64::consts::FRAC_1_SQRT_2;
        const NORM: f64 = 1.0 / (1.0 + SQRT1_2);
        for frame in src.chunks_exact(4) {
            out.push(((frame[0] + frame[2] * SQRT1_2) * NORM).clamp(-1.0, 1.0));
            out.push(((frame[1] + frame[3] * SQRT1_2) * NORM).clamp(-1.0, 1.0));
        }
        return out;
    }
    if src_ch > 2 && dst_ch == 2 {
        const SQRT1_2: f64 = std::f64::consts::FRAC_1_SQRT_2;
        let start_idx = if src_ch >= 6 { 4 } else { 3 };
        let extra_per_side = src_ch.saturating_sub(start_idx).div_ceil(2) as f64;
        let norm = 1.0 / (1.0 + SQRT1_2 + extra_per_side * SQRT1_2);
        for frame in src.chunks_exact(src_ch) {
            let mut l = frame[0];
            let mut r = frame[1];
            if src_ch >= 3 {
                let c = frame[2] * SQRT1_2;
                l += c;
                r += c;
            }
            let mut idx = start_idx;
            while idx < src_ch {
                if idx + 1 < src_ch {
                    l += frame[idx] * SQRT1_2;
                    r += frame[idx + 1] * SQRT1_2;
                    idx += 2;
                } else {
                    let s = frame[idx] * SQRT1_2;
                    l += s;
                    r += s;
                    idx += 1;
                }
            }
            out.push((l * norm).clamp(-1.0, 1.0));
            out.push((r * norm).clamp(-1.0, 1.0));
        }
        return out;
    }
    for frame in src.chunks_exact(src_ch) {
        for c in 0..dst_ch {
            out.push(if c < src_ch { frame[c] } else { frame[src_ch - 1] });
        }
    }
    out
}

pub fn resolve_volume_mapping_mode(
    vol_mode: &str,
    has_hw_vol: bool,
    is_usb_exclusive: bool,
) -> &'static str {
    match vol_mode {
        "fixed_100" => "fixed_100",
        "digital" => "digital",
        "dac_hardware" => {
            if is_usb_exclusive && has_hw_vol {
                "hardware_dac"
            } else {
                "digital"
            }
        }
        _ => {
            if is_usb_exclusive && has_hw_vol {
                "hardware_dac"
            } else {
                "digital"
            }
        }
    }
}

/// Only re-apply hardware volume after a rate-change/fallback `sink.open()` when
/// USB Exclusive is actively using the DAC's hardware attenuator (`hardware_dac`).
/// Never writes `SET_CUR(VOLUME)` in `fixed_100`, `digital`, or non-USB routes.
pub fn should_reapply_hw_vol_after_reopen(is_usb_exclusive: bool, resolved_vol_mode: &str) -> bool {
    is_usb_exclusive && resolved_vol_mode == "hardware_dac"
}

/// Applies runtime digital attenuation fallback when USB Exclusive has to fall back from
/// `auto` / `dac_hardware` to `digital` (e.g. `SET_CUR` failed mid-stream) while digital
/// gain is still at `0 dB` and the requested hardware volume is attenuated.
pub fn apply_usb_runtime_digital_volume_fallback(
    cfg: &mut DspConfig,
    hw_vol_db: f32,
    raw_vol_mode: &str,
    resolved_vol_mode: &str,
    is_usb_exclusive: bool,
    has_hw_vol: bool,
) -> bool {
    if is_usb_exclusive
        && !has_hw_vol
        && resolved_vol_mode == "digital"
        && (raw_vol_mode == "auto" || raw_vol_mode == "dac_hardware")
        && cfg.digital_volume_db >= -0.05
        && hw_vol_db < -0.05
    {
        cfg.digital_volume_db = (hw_vol_db as f64).clamp(-96.0, 0.0);
        true
    } else {
        false
    }
}

/// True when a DSD stream must be converted to PCM so digital volume attenuation
/// can be applied safely instead of sending un-attenuated 0 dBFS Raw DSD / DoP.
pub fn should_force_dsd_to_pcm_for_volume(
    is_dsd: bool,
    resolved_vol_mode: &str,
    digital_volume_db: f64,
) -> bool {
    is_dsd && resolved_vol_mode == "digital" && digital_volume_db < -0.05
}

/// Returns `true` when a DSD stream must be converted to PCM for safety or DSP:
/// - Non-Bit-Perfect DSP active (PEQ, Crossfeed, Convolver, Speed, Headroom, etc.)
/// - Multichannel DSD (> 2 ch) that would corrupt 2-channel USB DoP/Raw DSD alt settings
/// - Software digital volume attenuation in `digital` mode
/// - Active Audio Focus ducking gain below 0 dB
pub fn should_force_dsd_to_pcm(
    is_dsd: bool,
    bit_perfect: bool,
    channels: u16,
    resolved_vol_mode: &str,
    digital_volume_db: f64,
    duck_gain_db: f64,
) -> bool {
    is_dsd
        && (!bit_perfect
            || channels > 2
            || duck_gain_db < -0.05
            || should_force_dsd_to_pcm_for_volume(true, resolved_vol_mode, digital_volume_db))
}

const HTTP_MIN_RING_SLOTS: usize = 128;
const HTTP_LAN_INITIAL_PREBUFFER_MS: u64 = 100;
const HTTP_LAN_INITIAL_PREBUFFER_TIMEOUT: Duration = Duration::from_millis(600);
const HTTP_INITIAL_PREBUFFER_MS: u64 = 350;
const HTTP_INITIAL_PREBUFFER_TIMEOUT: Duration = Duration::from_millis(1200);
const HTTP_REBUFFER_TARGET_MS: u64 = 250;
const HTTP_REBUFFER_TIMEOUT: Duration = Duration::from_millis(1500);

/// Returns `true` when `uri` is an HTTP or HTTPS stream URL (case-insensitive).
pub fn is_http_stream_uri(uri: &str) -> bool {
    let trimmed = uri.trim_start();
    trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || trimmed
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
}

/// Returns `true` when `uri` is an HTTP/HTTPS URL targeting a local/LAN host.
pub fn is_lan_http_uri(uri: &str) -> bool {
    if !is_http_stream_uri(uri) {
        return false;
    }
    let trimmed = uri.trim_start();
    let Some((_, rest)) = trimmed.split_once("://") else {
        return false;
    };
    let authority_end = rest.find(&['/', '?', '#'][..]).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let raw_host = if let Some(after_open) = host_port.strip_prefix('[') {
        let Some((ipv6_host, _)) = after_open.split_once(']') else {
            return false;
        };
        ipv6_host.split('%').next().unwrap_or(ipv6_host)
    } else if let Some((h, _port)) = host_port.split_once(':') {
        h
    } else {
        host_port
    };
    let host = raw_host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    if host == "localhost" || host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        return ip.is_loopback() || ip.is_private();
    }
    if let Ok(ip) = host.parse::<std::net::Ipv6Addr>() {
        if let Some(v4) = ip.to_ipv4_mapped() {
            return v4.is_loopback() || v4.is_private();
        }
        let seg0 = ip.segments()[0];
        return ip.is_loopback() || (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80;
    }
    false
}

/// Selects the initial prebuffer duration and timeout for LAN vs WAN HTTP streams.
pub fn http_initial_prebuffer_policy(uri: &str) -> (u64, Duration) {
    if is_lan_http_uri(uri) {
        (HTTP_LAN_INITIAL_PREBUFFER_MS, HTTP_LAN_INITIAL_PREBUFFER_TIMEOUT)
    } else {
        (HTTP_INITIAL_PREBUFFER_MS, HTTP_INITIAL_PREBUFFER_TIMEOUT)
    }
}

/// Computes the lock-free chunk ring capacity, enforcing at least 128 slots for HTTP streams.
pub fn compute_chunk_ring_slots(bg_buffer_ms: u32, is_http_stream: bool) -> usize {
    let base = ((bg_buffer_ms as usize) / 20).clamp(32, 256);
    if is_http_stream {
        base.max(HTTP_MIN_RING_SLOTS).min(256)
    } else {
        base
    }
}

/// Converts a buffer duration target in milliseconds into decoded ring frames matching `buffered_ring_frames`.
pub fn ring_frames_for_ms(
    target_ms: u64,
    sample_rate: u32,
    is_dsd: bool,
    dsd_sample_rate: u32,
) -> u64 {
    let rate_hz = if is_dsd && dsd_sample_rate > 0 {
        (dsd_sample_rate / 8).max(1) as u64
    } else {
        sample_rate.max(1) as u64
    };
    (target_ms.saturating_mul(rate_hz)) / 1000
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BufferWaitOutcome {
    Skipped,
    Ready,
    DecoderFinished,
    Interrupted,
    TimedOut,
}

/// Waits briefly for HTTP ring frames to reach `target_frames`, exiting immediately for local files
/// or on stop / pause / seek generation change / decoder completion.
#[allow(clippy::too_many_arguments)]
pub fn wait_for_http_buffer(
    is_http_stream: bool,
    ring_frames: &AtomicU64,
    target_frames: u64,
    timeout: Duration,
    stop_flag: &AtomicBool,
    paused: &AtomicBool,
    seek_gen: &AtomicU64,
    seen_seek_gen: u64,
    decoder_finished: &AtomicBool,
) -> BufferWaitOutcome {
    if !is_http_stream || target_frames == 0 {
        return BufferWaitOutcome::Skipped;
    }
    let start = Instant::now();
    loop {
        if stop_flag.load(Ordering::Relaxed)
            || paused.load(Ordering::Relaxed)
            || seek_gen.load(Ordering::SeqCst) != seen_seek_gen
        {
            return BufferWaitOutcome::Interrupted;
        }
        if ring_frames.load(Ordering::Relaxed) >= target_frames {
            return BufferWaitOutcome::Ready;
        }
        if decoder_finished.load(Ordering::Acquire) {
            return BufferWaitOutcome::DecoderFinished;
        }
        if start.elapsed() >= timeout {
            return BufferWaitOutcome::TimedOut;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

/// Determines whether an empty ring during HTTP playback should enter rebuffer hysteresis.
/// Because `UsbExclusiveSink::telemetry().buffer_waterline_ms` only updates when URBs are reaped
/// inside `write_pcm`, `empty_elapsed >= usb_waterline_ms` detects drained USB rings while idle.
pub fn should_trigger_http_rebuffer(
    is_http_stream: bool,
    is_usb_exclusive: bool,
    usb_waterline_ms: u32,
    empty_elapsed: Duration,
    underrun_just_occurred: bool,
) -> bool {
    if !is_http_stream {
        return false;
    }
    !is_usb_exclusive
        || underrun_just_occurred
        || usb_waterline_ms == 0
        || empty_elapsed >= Duration::from_millis(usb_waterline_ms as u64)
}

fn subtract_chunk_frames(ring_frames: &AtomicU64, chunk: &DecodedChunk, channels: u16) {
    let ch = channels.max(1) as usize;
    let frames = match chunk {
        DecodedChunk::PcmI32(v) => (v.len() / ch) as u64,
        DecodedChunk::PcmF64(v) => (v.len() / ch) as u64,
        DecodedChunk::DsdRaw(v) => (v.len() / ch) as u64,
        _ => 0,
    };
    if frames == 0 {
        return;
    }
    let mut cur = ring_frames.load(Ordering::Relaxed);
    loop {
        let next = cur.saturating_sub(frames);
        match ring_frames.compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalPathSnapshot {
    pub source_format: String,
    pub source_codec: String,
    pub source_sample_rate: u32,
    pub source_bit_depth: u8,
    pub source_bitrate_kbps: u32,
    pub source_channels: u16,
    pub source_path_or_server: String,
    pub decoder: String,
    pub dsp_status: String,
    pub bit_perfect: bool,
    pub bit_perfect_active: bool,
    pub decoding_precision: String,
    pub bit_perfect_blockers: Vec<String>,
    pub volume_mapping_mode: String,
    pub system_mixer_bypassed: bool,
    pub format_negotiation_status: String,
    pub active_peq_bands: usize,
    pub active_dsp_list: Vec<String>,
    pub resampled: bool,
    pub output_mode: String,
    pub output_device_name: String,
    pub output_backend: String,
    pub output_sample_rate: u32,
    pub output_bit_depth: u8,
    pub output_channels: u16,
    pub is_dop: bool,
    pub is_raw_dsd: bool,
    pub feedback_hz: f64,
    pub feedback_rate_hz: f64,
    pub feedback_stale: bool,
    pub hardware_volume_db: f32,
    pub hardware_volume_readback_db: Option<f32>,
    pub hw_volume_locked: bool,
    pub digital_volume_db: f32,
    pub urb_errors: u64,
    pub underruns: u64,
    pub audio_session_id: i32,
    pub is_playing: bool,
    pub test_tone: bool,
    pub buffer_waterline_ms: u32,
    pub iso_in_flight: u32,
    pub iso_total_urbs: u32,
    pub sample_peak_db: f64,
    pub clipped_samples: u64,
    pub invalid_samples: u64,
    pub has_hardware_volume: bool,
    pub usb_vid_pid: String,
    pub uac_version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsSnapshot {
    pub usb_connected: bool,
    pub usb_device_name: String,
    pub uac_version: String,
    pub descriptor_tree: String,
    pub feedback_hz: f64,
    pub feedback_outliers_rejected: u64,
    pub raw_feedback_hex: String,
    pub urb_errors: u64,
    pub underruns: u64,
    pub active_alt_setting: Option<u8>,
    pub active_endpoint: Option<u8>,
    pub last_error: String,
    pub last_error_code: String,
    pub recent_logs: Vec<String>,
}

pub struct UsbConnectionInfo {
    pub fd: i32,
    pub raw_descriptors: Vec<u8>,
    pub device_name: String,
    pub descriptor_tree: String,
    pub uac_version: String,
    pub has_volume_control: bool,
}

#[derive(Debug, Clone)]
struct VolumeTransitionRequest {
    gen: u64,
    mode: String,
    target_db: f64,
}

struct EngineInner {
    output_mode: OutputMode,
    dsp_config: DspConfig,
    usb_exclusive_cfg: UsbExclusiveConfig,
    target_sample_rate: u32, // 0 = native/source
    hardware_volume_db: f32,
    hardware_volume_readback_db: Option<f32>,
    hw_volume_locked: bool,
    volume_transition_gen: u64,
    pending_volume_transition: Option<VolumeTransitionRequest>,
    usb_conn: Option<UsbConnectionInfo>,
    active_track: Option<TrackFormat>,
    negotiated: Option<NegotiatedFormat>,
    next_track: Arc<Mutex<Option<OpenTrack>>>,
    seek_request_ms: Arc<Mutex<Option<u64>>>,
    seek_gen: Arc<AtomicU64>,
    seek_target_ms: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
    playback_thread: Option<thread::JoinHandle<()>>,
    decoder_thread: Option<thread::JoinHandle<()>>,
    position_ms: Arc<AtomicU64>,
    is_playing: Arc<AtomicBool>,
    is_paused: Arc<AtomicBool>,
    test_tone_enabled: Arc<AtomicBool>,
    crossfade_ms: Arc<AtomicU64>,
    bit_perfect_flag: Arc<AtomicBool>,
    using_integer_pcm: Arc<AtomicBool>,
    active_sink_is_usb: bool,
    signal_stats: Arc<Mutex<SignalStats>>,
    buffer_waterline_ms: Arc<AtomicU64>,
    buffered_ring_frames: Arc<AtomicU64>,
    telemetry: SinkTelemetry,
    /// Monotonic id of the play request JS/Kotlin currently considers current.
    play_seq: Arc<AtomicU64>,
    /// Monotonic id of the gapless preload. Independent of `play_seq` so a
    /// shuffle can drop the queued track without ignoring position events.
    next_seq: Arc<AtomicU64>,
    last_error: String,
    last_error_code: String,
    recent_logs: VecDeque<String>,
}

fn elevate_thread_priority(nice: i32) {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe {
        let tid = libc::syscall(libc::SYS_gettid) as libc::id_t;
        if libc::setpriority(libc::PRIO_PROCESS, tid, nice) != 0 {
            let _ = libc::setpriority(libc::PRIO_PROCESS, 0, nice);
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        let _ = nice;
    }
}

fn current_thread_tid() -> i32 {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe {
        libc::syscall(libc::SYS_gettid) as i32
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        0
    }
}

fn notify_playback_thread(tid: i32, is_usb_exclusive: bool) {
    #[cfg(target_os = "android")]
    crate::jni_bridge::emit_playback_thread(tid, is_usb_exclusive);
    #[cfg(not(target_os = "android"))]
    let _ = (tid, is_usb_exclusive);
}

/// Submits every frame of `samples`. A sink may accept only part of a chunk
/// (AAudio's timeout, or a USB ring that is not yet blocking). Returning early
/// used to drop the rest and let the decoder run away from the DAC.
pub fn write_all_pcm(
    sink: &mut dyn AudioSink,
    samples: &[i32],
    channels: usize,
    bit_depth: u8,
    stop: &AtomicBool,
    pause: Option<&AtomicBool>,
) -> Result<usize, String> {
    let ch = channels.max(1);
    let mut offset = 0usize;
    let mut frames = 0usize;
    while offset + ch <= samples.len() {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        if pause.is_some_and(|p| p.load(Ordering::Relaxed)) {
            break;
        }
        match sink.write_pcm_i32(&samples[offset..], bit_depth) {
            Ok(0) => thread::sleep(Duration::from_millis(2)),
            Ok(n) => {
                let step = n.saturating_mul(ch).min(samples.len() - offset);
                if step == 0 {
                    break;
                }
                offset += step;
                frames += n;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(frames)
}

fn write_all_dsd(
    sink: &mut dyn AudioSink,
    bytes: &[u8],
    stop: &AtomicBool,
    pause: &AtomicBool,
) -> Result<usize, String> {
    let mut offset = 0usize;
    while offset < bytes.len() {
        if stop.load(Ordering::Relaxed) || pause.load(Ordering::Relaxed) {
            break;
        }
        match sink.write_raw_dsd(&bytes[offset..]) {
            Ok(0) => thread::sleep(Duration::from_millis(2)),
            Ok(n) => {
                let step = n.min(bytes.len() - offset);
                if step == 0 {
                    break;
                }
                offset += step;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(offset)
}

fn push_log(g: &mut EngineInner, line: impl Into<String>) {
    let clean = sanitize_url_for_log(&line.into());
    if g.recent_logs.len() >= MAX_RECENT_LOGS {
        g.recent_logs.pop_front();
    }
    g.recent_logs.push_back(clean);
}

pub struct AudioEngine {
    inner: Arc<Mutex<EngineInner>>,
}

impl Default for AudioEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioEngine {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(EngineInner {
                output_mode: OutputMode::Auto,
                dsp_config: DspConfig::default(),
                usb_exclusive_cfg: UsbExclusiveConfig::default(),
                target_sample_rate: 0,
                hardware_volume_db: -20.0,
                hardware_volume_readback_db: None,
                hw_volume_locked: false,
                volume_transition_gen: 0,
                pending_volume_transition: None,
                usb_conn: None,
                active_track: None,
                negotiated: None,
                next_track: Arc::new(Mutex::new(None)),
                seek_request_ms: Arc::new(Mutex::new(None)),
                seek_gen: Arc::new(AtomicU64::new(0)),
                seek_target_ms: Arc::new(AtomicU64::new(0)),
                stop_flag: Arc::new(AtomicBool::new(false)),
                playback_thread: None,
                decoder_thread: None,
                position_ms: Arc::new(AtomicU64::new(0)),
                is_playing: Arc::new(AtomicBool::new(false)),
                is_paused: Arc::new(AtomicBool::new(false)),
                test_tone_enabled: Arc::new(AtomicBool::new(false)),
                crossfade_ms: Arc::new(AtomicU64::new(0)),
                bit_perfect_flag: Arc::new(AtomicBool::new(true)),
                using_integer_pcm: Arc::new(AtomicBool::new(false)),
                active_sink_is_usb: false,
                signal_stats: Arc::new(Mutex::new(SignalStats::default())),
                buffer_waterline_ms: Arc::new(AtomicU64::new(0)),
                buffered_ring_frames: Arc::new(AtomicU64::new(0)),
                telemetry: SinkTelemetry::default(),
                play_seq: Arc::new(AtomicU64::new(0)),
                next_seq: Arc::new(AtomicU64::new(0)),
                last_error: String::new(),
                last_error_code: String::new(),
                recent_logs: VecDeque::with_capacity(MAX_RECENT_LOGS),
            })),
        }
    }

    pub fn set_output_mode(&self, mode: OutputMode) {
        if let Ok(mut g) = self.inner.lock() {
            g.output_mode = mode;
            if !matches!(mode, OutputMode::Auto | OutputMode::UsbExclusive) {
                g.dsp_config.digital_volume_db = 0.0;
                g.dsp_config.duck_gain_db = 0.0;
                g.hardware_volume_readback_db = None;
                g.hw_volume_locked = false;
            }
        }
    }

    pub fn set_bit_perfect(&self, enabled: bool) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.bit_perfect = enabled;
            g.bit_perfect_flag.store(enabled, Ordering::Relaxed);
        }
    }

    pub fn set_digital_volume_db(&self, db: f64) {
        if let Ok(mut g) = self.inner.lock() {
            let clamped = db.clamp(-96.0, 0.0);
            g.dsp_config.digital_volume_db = if clamped > -0.01 { 0.0 } else { clamped };
        }
    }

    pub fn set_duck_gain_db(&self, db: f64) {
        if let Ok(mut g) = self.inner.lock() {
            let clamped = if db.is_finite() {
                db.clamp(-96.0, 0.0)
            } else {
                0.0
            };
            g.dsp_config.duck_gain_db = if clamped > -0.01 { 0.0 } else { clamped };
        }
    }

    pub fn set_crossfeed(&self, enabled: bool, preset_code: &str, cutoff_hz: f64, feed_db: f64) {
        if let Ok(mut g) = self.inner.lock() {
            let preset = Bs2bPreset::from_code(preset_code);
            let (def_fc, def_fd) = preset.defaults();
            g.dsp_config.crossfeed_enabled = enabled && preset != Bs2bPreset::Off;
            g.dsp_config.crossfeed_preset = preset;
            g.dsp_config.crossfeed_cutoff_hz = if preset == Bs2bPreset::Custom {
                cutoff_hz.clamp(300.0, 2000.0)
            } else {
                def_fc
            };
            g.dsp_config.crossfeed_feed_db = if preset == Bs2bPreset::Custom {
                feed_db.clamp(1.0, 15.0)
            } else {
                def_fd
            };
        }
    }

    pub fn set_convolver(&self, enabled: bool, ir_path: &str, ir_name: &str) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.convolver_enabled = enabled && !ir_path.trim().is_empty();
            g.dsp_config.convolver_ir_path = ir_path.trim().to_string();
            g.dsp_config.convolver_ir_name = ir_name.trim().to_string();
        }
    }

    pub fn set_skip_silence(&self, enabled: bool, threshold_db: f64, min_ms: u32) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.skip_silence_enabled = enabled;
            g.dsp_config.skip_silence_threshold_db = threshold_db.clamp(-70.0, -20.0);
            g.dsp_config.skip_silence_min_ms = min_ms.clamp(100, 3000);
        }
    }

    pub fn set_crossfade_sec(&self, sec: f64) {
        if let Ok(mut g) = self.inner.lock() {
            let clamped = sec.clamp(0.0, 12.0);
            g.dsp_config.crossfade_sec = clamped;
            g.crossfade_ms
                .store((clamped * 1000.0).round() as u64, Ordering::Relaxed);
        }
    }

    pub fn set_playback_speed(&self, speed: f64) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.playback_speed = speed.clamp(0.5, 2.0);
        }
    }

    pub fn set_peq(&self, enabled: bool, preamp_db: f64, filters: Vec<PeqFilterSpec>) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.peq_enabled = enabled;
            g.dsp_config.peq_preamp_db = preamp_db;
            g.dsp_config.peq_filters = filters;
        }
    }

    pub fn import_autoeq_preset(&self, text: &str) -> Result<String, String> {
        let preset = parse_autoeq_preset(text)?;
        let bands: Vec<serde_json::Value> = preset
            .filters
            .iter()
            .map(|f| {
                serde_json::json!({
                    "enabled": f.enabled,
                    "type": f.filter_type.to_apo_code(),
                    "freq": f.freq_hz,
                    "gain": f.gain_db,
                    "q": f.q,
                })
            })
            .collect();
        self.set_peq(true, preset.preamp_db, preset.filters);
        serde_json::to_string(&serde_json::json!({
            "preampDb": preset.preamp_db,
            "filters": bands,
        }))
        .map_err(|e| e.to_string())
    }

    pub fn set_replay_gain(&self, track_gain_db: f64, preamp_db: f64) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.replay_gain_db = track_gain_db;
            g.dsp_config.replay_gain_preamp_db = preamp_db;
        }
    }

    pub fn set_channel_balance(&self, balance: f64) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.channel_balance = balance.clamp(-1.0, 1.0);
        }
    }

    pub fn set_target_sample_rate(&self, sample_rate: u32) {
        if let Ok(mut g) = self.inner.lock() {
            g.target_sample_rate = sample_rate;
        }
    }

    pub fn set_hardware_volume_db(&self, db: f32) {
        if let Ok(mut g) = self.inner.lock() {
            g.hardware_volume_db = db.clamp(-127.0, 0.0);
        }
    }

    pub fn set_digital_headroom_db(&self, db: f64) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.digital_headroom_db = db.clamp(-12.0, 0.0);
        }
    }

    pub fn set_tpdf_dither(&self, enabled: bool) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.tpdf_dither_enabled = enabled;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_usb_exclusive_options(
        &self,
        output_bit_depth: u8,
        fg_buffer_ms: u32,
        bg_buffer_ms: u32,
        bit_depth_compat: bool,
        channel_compat: bool,
        delayed_usb_link: bool,
        smooth_volume_handoff: bool,
        volume_control_mode: &str,
    ) {
        if let Ok(mut g) = self.inner.lock() {
            g.usb_exclusive_cfg = UsbExclusiveConfig {
                target_bit_depth: output_bit_depth,
                fg_buffer_ms: fg_buffer_ms.clamp(50, 500),
                bg_buffer_ms: bg_buffer_ms.clamp(500, 3000),
                bit_depth_compat,
                channel_compat,
                delayed_usb_link,
                smooth_volume_handoff,
                volume_control_mode: volume_control_mode.to_string(),
            };
        }
    }

    /// Atomically updates `volume_control_mode` and orders attenuation safely so switching
    /// between `dac_hardware`, `digital`, `auto`, and `fixed_100` never emits a 0 dB spike.
    /// In `fixed_100`, hardware `SET_CUR` is never sent so the DAC's physical level stays intact.
    pub fn switch_volume_control_mode(&self, mode: &str, target_db: f64) {
        if let Ok(mut g) = self.inner.lock() {
            let raw = target_db.clamp(-96.0, 0.0);
            let snapped = if raw > -0.01 { 0.0 } else { raw };
            let is_usb_exclusive = g.usb_conn.is_some()
                && matches!(g.output_mode, OutputMode::Auto | OutputMode::UsbExclusive);
            let has_hw_vol = g
                .usb_conn
                .as_ref()
                .map(|u| u.has_volume_control)
                .unwrap_or(false);
            let live_usb = is_usb_exclusive
                && g.is_playing.load(Ordering::Relaxed)
                && g.negotiated.is_some();

            g.usb_exclusive_cfg.volume_control_mode = mode.to_string();
            g.hardware_volume_readback_db = None;
            g.hw_volume_locked = false;

            if !is_usb_exclusive {
                g.dsp_config.digital_volume_db = 0.0;
                g.pending_volume_transition = None;
                return;
            }

            if !live_usb {
                match mode {
                    "fixed_100" => {
                        g.dsp_config.digital_volume_db = 0.0;
                    }
                    "digital" => {
                        g.dsp_config.digital_volume_db = snapped;
                        g.hardware_volume_db = 0.0;
                    }
                    _ => {
                        if has_hw_vol {
                            g.hardware_volume_db = snapped as f32;
                            g.dsp_config.digital_volume_db = 0.0;
                        } else {
                            g.dsp_config.digital_volume_db = snapped;
                            g.hardware_volume_db = 0.0;
                        }
                    }
                }
                g.pending_volume_transition = None;
            } else {
                g.volume_transition_gen = g.volume_transition_gen.wrapping_add(1);
                let gen = g.volume_transition_gen;
                match mode {
                    "fixed_100" => {
                        g.dsp_config.digital_volume_db = 0.0;
                    }
                    "digital" => {
                        // Engage digital attenuation immediately before the playback thread lifts HW to 0 dB.
                        g.dsp_config.digital_volume_db = snapped;
                    }
                    _ => {
                        if has_hw_vol {
                            // Keep existing digital_volume_db attenuated until playback thread confirms SET_CUR succeeded.
                            g.hardware_volume_db = snapped as f32;
                        } else {
                            g.dsp_config.digital_volume_db = snapped;
                        }
                    }
                }
                g.pending_volume_transition = Some(VolumeTransitionRequest {
                    gen,
                    mode: mode.to_string(),
                    target_db: snapped,
                });
            }
        }
    }

    pub fn reset_signal_stats(&self) {
        if let Ok(g) = self.inner.lock() {
            if let Ok(mut stats) = g.signal_stats.lock() {
                stats.reset();
            }
        }
    }

    pub fn attach_usb_dac(
        &self,
        fd: i32,
        raw_descriptors: Vec<u8>,
        device_name: String,
    ) -> Result<String, String> {
        let (parsed, initial_hw_vol_db) = UsbExclusiveSink::probe_usb_device(fd, &raw_descriptors)?;
        let tree = parsed.format_descriptor_tree();
        let uac_version = parsed.version.label().to_string();
        let has_volume_control = parsed.has_volume_control();
        if let Ok(mut g) = self.inner.lock() {
            g.usb_conn = Some(UsbConnectionInfo {
                fd,
                raw_descriptors,
                device_name,
                descriptor_tree: tree.clone(),
                uac_version: uac_version.clone(),
                has_volume_control,
            });
            g.hardware_volume_readback_db = initial_hw_vol_db;
            g.hw_volume_locked = false;
            g.last_error.clear();
        }
        serde_json::to_string(&serde_json::json!({
            "uacVersion": uac_version,
            "descriptorTree": tree,
            "hasVolumeControl": has_volume_control,
            "initialHardwareVolumeDb": initial_hw_vol_db,
            "clockSourceId": parsed.primary_clock_source_id(),
        }))
        .map_err(|e| e.to_string())
    }

    pub fn detach_usb_dac(&self) {
        self.stop_threads();
        if let Ok(mut g) = self.inner.lock() {
            g.usb_conn = None;
            g.negotiated = None;
            g.active_sink_is_usb = false;
            g.dsp_config.digital_volume_db = 0.0;
            g.dsp_config.duck_gain_db = 0.0;
            g.pending_volume_transition = None;
            g.hardware_volume_readback_db = None;
            g.hw_volume_locked = false;
            g.is_playing.store(false, Ordering::SeqCst);
            g.is_paused.store(true, Ordering::SeqCst);
            g.using_integer_pcm.store(false, Ordering::Relaxed);
            g.telemetry.active_alt_setting = None;
            g.telemetry.active_endpoint = None;
            g.telemetry.iso_in_flight = 0;
            g.telemetry.buffer_waterline_ms = 0;
            g.telemetry.has_hardware_volume = false;
            g.buffer_waterline_ms.store(0, Ordering::Relaxed);
            g.buffered_ring_frames.store(0, Ordering::Relaxed);
        }
    }

    fn stop_threads(&self) {
        let (pb, dec) = {
            let mut g = lock_or_recover(&self.inner);
            g.stop_flag.store(true, Ordering::SeqCst);
            g.is_playing.store(false, Ordering::SeqCst);
            if let Ok(mut slot) = g.next_track.lock() {
                *slot = None;
            }
            (g.playback_thread.take(), g.decoder_thread.take())
        };
        if let Some(h) = dec {
            let _ = h.join();
        }
        if let Some(h) = pb {
            let _ = h.join();
        }
    }

    fn build_sink(inner: &EngineInner) -> Box<dyn AudioSink> {
        let try_usb = match inner.output_mode {
            OutputMode::UsbExclusive => true,
            OutputMode::Auto => inner.usb_conn.is_some(),
            _ => false,
        };

        if try_usb {
            if let Some(usb) = &inner.usb_conn {
                if let Ok(mut sink) = UsbExclusiveSink::with_config(
                    usb.fd,
                    &usb.raw_descriptors,
                    usb.device_name.clone(),
                    inner.usb_exclusive_cfg.clone(),
                ) {
                    if !usb.has_volume_control {
                        sink.mark_hardware_volume_unavailable();
                    } else if inner.usb_exclusive_cfg.volume_control_mode != "fixed_100"
                        && !(inner.usb_exclusive_cfg.volume_control_mode == "digital"
                            && inner.hardware_volume_db >= -0.05)
                    {
                        let _ = sink.set_hardware_volume_db(inner.hardware_volume_db);
                    }
                    return Box::new(sink);
                }
            }
        }

        match inner.output_mode {
            OutputMode::AndroidDirect => Box::new(DirectBitPerfectSink::new()),
            OutputMode::Aaudio => Box::new(OboeSink::new(OboeBackendPreference::AaudioOnly)),
            OutputMode::OpenslEs => Box::new(OboeSink::new(OboeBackendPreference::OpenslEsOnly)),
            OutputMode::AudioTrack => Box::new(AudioTrackSink::new()),
            OutputMode::Auto | OutputMode::UsbExclusive => {
                Box::new(OboeSink::new(OboeBackendPreference::Auto))
            }
        }
    }

    pub fn note_play_seq(&self, play_seq: u64) {
        if let Ok(g) = self.inner.lock() {
            note_latest_play_seq(&g.play_seq, play_seq);
        }
    }

    pub fn note_next_seq(&self, next_seq: u64) {
        if let Ok(g) = self.inner.lock() {
            note_latest_play_seq(&g.next_seq, next_seq);
        }
    }

    pub fn clear_next(&self) {
        if let Ok(g) = self.inner.lock() {
            if let Ok(mut slot) = g.next_track.lock() {
                *slot = None;
            }
        }
    }

    pub fn append_log(&self, line: String) {
        if let Ok(mut g) = self.inner.lock() {
            push_log(&mut g, line);
        }
    }

    pub fn play(
        &self,
        uri: &str,
        headers: HashMap<String, String>,
        play_seq: u64,
    ) -> Result<(), PlaybackError> {
        let seq_cell = self
            .inner
            .lock()
            .map(|g| g.play_seq.clone())
            .unwrap_or_else(|_| Arc::new(AtomicU64::new(0)));
        if play_seq > 0 {
            note_latest_play_seq(&seq_cell, play_seq);
        }
        // Bail before stopping the current track when a newer request already won.
        if superseded(&seq_cell, play_seq) {
            return Err(superseded_error());
        }
        self.stop_threads();
        if superseded(&seq_cell, play_seq) {
            return Err(superseded_error());
        }
        if let Ok(mut g) = self.inner.lock() {
            g.last_error.clear();
            g.last_error_code.clear();
            push_log(&mut g, format!("Play requested seq={play_seq}: {uri}"));
        }

        let open_started = Instant::now();
        let track = match OpenTrack::open(uri, &headers) {
            Ok(t) => t,
            Err(err) => {
                if superseded(&seq_cell, play_seq) {
                    return Err(superseded_error());
                }
                if let Ok(mut g) = self.inner.lock() {
                    g.last_error_code = err.code.clone();
                    g.last_error = err.message.clone();
                    g.is_playing.store(false, Ordering::SeqCst);
                    push_log(&mut g, format!("[{}] {}", err.code, err.message));
                }
                #[cfg(target_os = "android")]
                crate::jni_bridge::emit_playback_error(&err.code, &err.message, play_seq);
                return Err(err);
            }
        };
        let open_ms = open_started.elapsed().as_millis();
        if superseded(&seq_cell, play_seq) {
            return Err(superseded_error());
        }
        let info = track.info.clone();
        if let Ok(mut g) = self.inner.lock() {
            push_log(
                &mut g,
                format!(
                    "Stream opened: {} {} Hz {}-bit {}ch (opened in {} ms)",
                    info.codec_name, info.sample_rate, info.bit_depth, info.channels, open_ms
                ),
            );
        }

        let initial_is_http = is_http_stream_uri(&info.uri);
        let ring_slots = self
            .inner
            .lock()
            .map(|g| compute_chunk_ring_slots(g.usb_exclusive_cfg.bg_buffer_ms, initial_is_http))
            .unwrap_or(if initial_is_http {
                HTTP_MIN_RING_SLOTS
            } else {
                64
            });
        let (producer, mut consumer) = create_chunk_ring(ring_slots);
        let stop_flag = Arc::new(AtomicBool::new(false));
        let is_playing = Arc::new(AtomicBool::new(true));
        let is_paused = Arc::new(AtomicBool::new(false));
        let position_ms = Arc::new(AtomicU64::new(0));
        let seek_req = Arc::new(Mutex::new(None));
        let seek_gen = Arc::new(AtomicU64::new(0));
        let seek_target_ms = Arc::new(AtomicU64::new(0));
        let next_slot = Arc::new(Mutex::new(None));
        let decoder_finished = Arc::new(AtomicBool::new(false));

        let (cf_ms, bp_flag, sig_stats_arc, waterline_arc, integer_pcm_arc, ring_frames_arc) = {
            let g = lock_or_recover(&self.inner);
            g.bit_perfect_flag
                .store(g.dsp_config.bit_perfect, Ordering::Relaxed);
            g.using_integer_pcm.store(false, Ordering::Relaxed);
            g.buffered_ring_frames.store(0, Ordering::Relaxed);
            g.crossfade_ms.store(
                (g.dsp_config.crossfade_sec.clamp(0.0, 12.0) * 1000.0).round() as u64,
                Ordering::Relaxed,
            );
            lock_or_recover(&g.signal_stats).reset();
            (
                g.crossfade_ms.clone(),
                g.bit_perfect_flag.clone(),
                g.signal_stats.clone(),
                g.buffer_waterline_ms.clone(),
                g.using_integer_pcm.clone(),
                g.buffered_ring_frames.clone(),
            )
        };

        let dec_handle = match spawn_decoder_thread(
            track,
            producer,
            stop_flag.clone(),
            seek_req.clone(),
            seek_gen.clone(),
            ring_frames_arc.clone(),
            next_slot.clone(),
            cf_ms,
            bp_flag,
            decoder_finished.clone(),
        ) {
            Ok(h) => h,
            Err(msg) => {
                let err = PlaybackError::new("THREAD_ERROR", msg);
                let mut g = lock_or_recover(&self.inner);
                g.last_error_code = err.code.clone();
                g.last_error = err.message.clone();
                g.is_playing.store(false, Ordering::SeqCst);
                push_log(&mut g, format!("[{}] {}", err.code, err.message));
                return Err(err);
            }
        };

        let engine_ref = self.inner.clone();
        let pb_stop = stop_flag.clone();
        let pb_playing = is_playing.clone();
        let pb_paused = is_paused.clone();
        let pb_pos = position_ms.clone();
        let pb_seek_gen = seek_gen.clone();
        let pb_seek_target_ms = seek_target_ms.clone();
        let pb_decoder_finished = decoder_finished.clone();

        let mut sink = {
            let mut g = lock_or_recover(&self.inner);
            g.test_tone_enabled.store(false, Ordering::SeqCst);
            g.active_track = Some(info.clone());
            g.stop_flag = stop_flag.clone();
            g.is_playing = is_playing.clone();
            g.is_paused = is_paused.clone();
            g.position_ms = position_ms;
            g.seek_request_ms = seek_req;
            g.seek_gen = seek_gen;
            g.seek_target_ms = seek_target_ms;
            g.next_track = next_slot;
            g.last_error.clear();
            g.last_error_code.clear();
            let built = Self::build_sink(&g);
            g.active_sink_is_usb = built.name().starts_with("USB Exclusive");
            built
        };

        let event_seq = play_seq;
        #[cfg(not(target_os = "android"))]
        let _keep_seq = event_seq;
        let pb_spawn = thread::Builder::new()
            .name("audiophile-output".to_string())
            .spawn(move || {
                elevate_thread_priority(-19);
                let is_usb_exclusive = sink.name().starts_with("USB Exclusive");
                let tid = current_thread_tid();
                let mut tid_reported = false;
                let mut current_fmt = info;
                let mut dsp = {
                    let g = lock_or_recover(&engine_ref);
                    DspPipeline::new(
                        g.dsp_config.clone(),
                        current_fmt.sample_rate,
                        current_fmt.channels as usize,
                    )
                };
                let mut dop_packer = DopPacker::new(current_fmt.channels as usize);

                let (target_rate, force_dsd_pcm) = {
                    let g = lock_or_recover(&engine_ref);
                    let init_has_hw = is_usb_exclusive
                        && g.usb_conn
                            .as_ref()
                            .map(|u| u.has_volume_control)
                            .unwrap_or(false);
                    let init_vol_mode = resolve_volume_mapping_mode(
                        &g.usb_exclusive_cfg.volume_control_mode,
                        init_has_hw,
                        is_usb_exclusive,
                    );
                    let force = should_force_dsd_to_pcm(
                        current_fmt.kind == SourceKind::Dsd,
                        g.dsp_config.bit_perfect,
                        current_fmt.channels,
                        init_vol_mode,
                        g.dsp_config.digital_volume_db,
                        g.dsp_config.duck_gain_db,
                    );
                    let is_native_dsd = current_fmt.kind == SourceKind::Dsd && !force;
                    let rate = if !is_native_dsd
                        && !g.dsp_config.bit_perfect
                        && g.target_sample_rate > 0
                    {
                        g.target_sample_rate
                    } else {
                        current_fmt.sample_rate
                    };
                    (rate, force)
                };

                let stream_cfg = StreamConfig {
                    sample_rate: target_rate,
                    bit_depth: if current_fmt.kind == SourceKind::Dsd {
                        24
                    } else {
                        current_fmt.bit_depth.max(16)
                    },
                    channels: current_fmt.channels,
                    is_dsd: current_fmt.kind == SourceKind::Dsd && !force_dsd_pcm,
                    bit_perfect: dsp.is_bit_perfect() && !force_dsd_pcm,
                };

                let mut negotiated = match sink.open(&stream_cfg) {
                    Ok(n) => n,
                    Err(e) => {
                        if let Ok(mut g) = engine_ref.lock() {
                            g.active_sink_is_usb = false;
                            g.last_error_code = "SINK_ERROR".to_string();
                            g.last_error = e.clone();
                            push_log(&mut g, format!("[SINK_ERROR] {e}"));
                        }
                        pb_playing.store(false, Ordering::SeqCst);
                        notify_playback_thread(0, false);
                        #[cfg(target_os = "android")]
                        {
                            crate::jni_bridge::emit_playback_error("SINK_ERROR", &e, event_seq);
                            crate::jni_bridge::emit_playback_state(
                                false,
                                0,
                                current_fmt.duration_ms,
                                false,
                                event_seq,
                            );
                        }
                        return;
                    }
                };

                if is_usb_exclusive {
                    notify_playback_thread(tid, true);
                    tid_reported = true;
                }

                let mut dsd_to_pcm: Option<DsdToPcmDecoder> = if current_fmt.kind
                    == SourceKind::Dsd
                    && !negotiated.is_raw_dsd
                    && !negotiated.is_dop
                {
                    Some(DsdToPcmDecoder::new(
                        current_fmt.dsd_sample_rate,
                        current_fmt.channels as usize,
                        negotiated.sample_rate,
                    ))
                } else {
                    None
                };

                let out_ch = negotiated.channels.max(1) as usize;
                let dsp_in_rate = dsd_to_pcm
                    .as_ref()
                    .map(|d| d.output_sample_rate())
                    .unwrap_or(current_fmt.sample_rate);
                dsp.set_format(dsp_in_rate, out_ch);

                let mut resampler = if dsp_in_rate != negotiated.sample_rate
                    && (current_fmt.kind != SourceKind::Dsd || dsd_to_pcm.is_some())
                {
                    HighQualityResampler::new(dsp_in_rate, negotiated.sample_rate, out_ch).ok()
                } else {
                    None
                };

                let initial_vol_transition_gen = if let Ok(mut g) = engine_ref.lock() {
                    g.active_sink_is_usb = is_usb_exclusive;
                    g.negotiated = Some(negotiated.clone());
                    g.telemetry = sink.telemetry();
                    push_log(
                        &mut g,
                        format!(
                            "Sink opened: {} {} Hz {}-bit",
                            negotiated.backend_label, negotiated.sample_rate, negotiated.bit_depth
                        ),
                    );
                    g.volume_transition_gen
                } else {
                    0
                };

                let mut frames_played: u64 = 0;
                let mut last_vol_db: f32 = -999.0;
                let mut hw_vol_limiter =
                    HardwareVolumeRateLimiter::new(last_vol_db, HW_VOL_MIN_INTERVAL);
                let mut pending_hw_readback: Option<(f32, Instant)> = None;
                let mut last_vol_mode = String::new();
                let mut seen_vol_transition_gen: u64 = initial_vol_transition_gen;
                let mut hw_vol_failure_reported = false;
                let mut sink_paused = false;
                let mut i32_buf: Vec<i32> = Vec::with_capacity(4096);
                let mut last_notify_ms: u64 = 0;
                let mut emitted_first_frame = false;
                let mut empty_wait_since: Option<Instant> = None;
                let mut seen_seek_gen: u64 = 0;
                let mut awaiting_seek_barrier = false;
                let mut is_http_stream = initial_is_http;
                let mut needs_http_prebuffer = is_http_stream;
                // `open` already zeroed the sink counter. Starting here (not at
                // whatever a previous track counted) stops the 350 ms HTTP
                // prebuffer from inheriting a fake underrun.
                let mut last_seen_underruns: u64 = 0;
                let mut underrun_pending = false;

                while !pb_stop.load(Ordering::Relaxed) {
                    let cur_seek_gen = pb_seek_gen.load(Ordering::SeqCst);
                    if cur_seek_gen != seen_seek_gen {
                        seen_seek_gen = cur_seek_gen;
                        let target_ms = pb_seek_target_ms.load(Ordering::SeqCst);
                        let mut hit_barrier = false;
                        while let Ok(chunk) = consumer.pop() {
                            subtract_chunk_frames(&ring_frames_arc, &chunk, current_fmt.channels);
                            if let DecodedChunk::SeekBarrier { seek_gen: b_gen, .. } = chunk {
                                if b_gen == seen_seek_gen {
                                    hit_barrier = true;
                                    break;
                                }
                            }
                        }
                        awaiting_seek_barrier = !hit_barrier;
                        if hit_barrier {
                            needs_http_prebuffer = is_http_stream;
                        }
                        underrun_pending = false;
                        sink.pause();
                        sink_paused = true;
                        dsp.reset();
                        dop_packer.reset();
                        if let Some(d2p) = dsd_to_pcm.as_mut() {
                            d2p.reset();
                        }
                        if let Some(rs) = resampler.as_mut() {
                            rs.reset();
                        }
                        frames_played = frames_for_position_ms(
                            target_ms,
                            negotiated.is_raw_dsd,
                            current_fmt.dsd_sample_rate,
                            negotiated.sample_rate,
                        );
                        pb_pos.store(target_ms, Ordering::SeqCst);
                        last_notify_ms = target_ms;
                        empty_wait_since = None;
                        #[cfg(target_os = "android")]
                        crate::jni_bridge::emit_playback_state(
                            !pb_paused.load(Ordering::Relaxed),
                            target_ms,
                            current_fmt.duration_ms,
                            false,
                            event_seq,
                        );
                    }

                    if pb_paused.load(Ordering::Relaxed) {
                        empty_wait_since = None;
                        if tid_reported {
                            notify_playback_thread(0, false);
                            tid_reported = false;
                        }
                        if !sink_paused {
                            sink.pause();
                            sink_paused = true;
                        }
                        thread::sleep(Duration::from_millis(15));
                        continue;
                    }
                    sink_paused = false;
                    if is_usb_exclusive && !tid_reported {
                        notify_playback_thread(tid, true);
                        tid_reported = true;
                    }

                    // Hot-sync DSP, volume mode, and hardware volume updates without holding the engine mutex.
                    let (mut cur_dsp_cfg, cur_hw_vol_db, raw_vol_mode, pending_transition, usb_has_hw_pre) = {
                        let g = lock_or_recover(&engine_ref);
                        let mut cfg = g.dsp_config.clone();
                        cfg.output_bit_depth = negotiated.bit_depth;
                        let pending = g
                            .pending_volume_transition
                            .as_ref()
                            .filter(|r| r.gen != seen_vol_transition_gen)
                            .cloned();
                        let usb_hw = g
                            .usb_conn
                            .as_ref()
                            .map(|u| u.has_volume_control)
                            .unwrap_or(false);
                        (
                            cfg,
                            g.hardware_volume_db,
                            g.usb_exclusive_cfg.volume_control_mode.clone(),
                            pending,
                            usb_hw,
                        )
                    };
                    dsp.update_config(cur_dsp_cfg.clone());
                    let mut vol_sync_failed = false;
                    let mut handled_transition = false;

                    if let Some(req) = pending_transition {
                        handled_transition = true;
                        seen_vol_transition_gen = req.gen;
                        // Before switching to digital (or fallback without HW vol), engage and snap
                        // digital attenuation immediately so draining/lifting HW never spikes 0 dB.
                        let target_is_digital = req.mode == "digital"
                            || ((req.mode == "auto" || req.mode == "dac_hardware")
                                && (!is_usb_exclusive || !usb_has_hw_pre));
                        if target_is_digital {
                            cur_dsp_cfg.digital_volume_db = req.target_db;
                            dsp.update_config(cur_dsp_cfg.clone());
                            dsp.snap_digital_gain();
                        }
                        match sink.transition_volume_mode(
                            &last_vol_mode,
                            &req.mode,
                            req.target_db as f32,
                        ) {
                            Ok(true) => {
                                if let Ok(mut g) = engine_ref.lock() {
                                    if g.volume_transition_gen == req.gen {
                                        g.dsp_config.digital_volume_db = 0.0;
                                        g.pending_volume_transition = None;
                                    }
                                }
                                cur_dsp_cfg.digital_volume_db = 0.0;
                                dsp.update_config(cur_dsp_cfg.clone());
                                dsp.snap_digital_gain();
                                if is_usb_exclusive
                                    && req.mode != "fixed_100"
                                    && req.mode != "digital"
                                {
                                    pending_hw_readback = Some((
                                        req.target_db as f32,
                                        Instant::now() + HW_VOL_READBACK_QUIET_WINDOW,
                                    ));
                                } else {
                                    pending_hw_readback = None;
                                }
                            }
                            Ok(false) => {
                                let final_dig = if req.mode == "fixed_100" {
                                    0.0
                                } else {
                                    req.target_db
                                };
                                if let Ok(mut g) = engine_ref.lock() {
                                    if g.volume_transition_gen == req.gen {
                                        g.dsp_config.digital_volume_db = final_dig;
                                        g.pending_volume_transition = None;
                                    }
                                }
                                cur_dsp_cfg.digital_volume_db = final_dig;
                                dsp.update_config(cur_dsp_cfg.clone());
                                dsp.snap_digital_gain();
                                pending_hw_readback = None;
                            }
                            Err(_) => {
                                vol_sync_failed = true;
                                pending_hw_readback = None;
                                if let Ok(mut g) = engine_ref.lock() {
                                    if g.volume_transition_gen == req.gen {
                                        g.dsp_config.digital_volume_db = req.target_db;
                                        g.pending_volume_transition = None;
                                    }
                                }
                                cur_dsp_cfg.digital_volume_db = req.target_db;
                                dsp.update_config(cur_dsp_cfg.clone());
                                dsp.snap_digital_gain();
                            }
                        }
                        last_vol_mode = req.mode;
                        last_vol_db = req.target_db as f32;
                        hw_vol_limiter.note_applied(last_vol_db, Instant::now());
                    }

                    if !handled_transition {
                        if raw_vol_mode == "fixed_100" {
                            if last_vol_mode != "fixed_100" {
                                sink.set_volume_control_mode("fixed_100");
                                last_vol_mode = "fixed_100".to_string();
                            }
                            pending_hw_readback = None;
                        } else if raw_vol_mode != last_vol_mode {
                            let prev_mode = std::mem::replace(&mut last_vol_mode, raw_vol_mode.clone());
                            let prev_db = last_vol_db;
                            last_vol_db = cur_hw_vol_db;
                            if raw_vol_mode == "digital" {
                                // Only trigger transition_volume_mode if coming from attenuated HW; avoids redundant SET_CUR when HW is already 0 dB.
                                if prev_mode != "digital"
                                    && prev_mode != "fixed_100"
                                    && !prev_mode.is_empty()
                                    && prev_db < -0.05
                                {
                                    if cur_dsp_cfg.digital_volume_db >= -0.05 {
                                        cur_dsp_cfg.digital_volume_db = prev_db as f64;
                                        dsp.update_config(cur_dsp_cfg.clone());
                                        dsp.snap_digital_gain();
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.dsp_config.digital_volume_db = prev_db as f64;
                                        }
                                    }
                                    let _ = sink.transition_volume_mode(&prev_mode, "digital", cur_hw_vol_db);
                                } else {
                                    sink.set_volume_control_mode("digital");
                                }
                                pending_hw_readback = None;
                            } else if prev_mode.is_empty() {
                                sink.set_volume_control_mode(&raw_vol_mode);
                                if usb_has_hw_pre {
                                    if sink.set_hardware_volume_db(cur_hw_vol_db).is_err() {
                                        vol_sync_failed = true;
                                        pending_hw_readback = None;
                                    } else if is_usb_exclusive {
                                        pending_hw_readback = Some((
                                            cur_hw_vol_db,
                                            Instant::now() + HW_VOL_READBACK_QUIET_WINDOW,
                                        ));
                                    }
                                }
                            } else {
                                match sink.transition_volume_mode(
                                    &prev_mode,
                                    &raw_vol_mode,
                                    cur_hw_vol_db,
                                ) {
                                    Ok(true) if is_usb_exclusive => {
                                        pending_hw_readback = Some((
                                            cur_hw_vol_db,
                                            Instant::now() + HW_VOL_READBACK_QUIET_WINDOW,
                                        ));
                                    }
                                    Ok(_) => {
                                        pending_hw_readback = None;
                                    }
                                    Err(_) => {
                                        vol_sync_failed = true;
                                        pending_hw_readback = None;
                                    }
                                }
                            }
                            hw_vol_limiter.note_applied(last_vol_db, Instant::now());
                        } else if raw_vol_mode != "digital" {
                            if let Some(target_db) = hw_vol_limiter.poll(cur_hw_vol_db, Instant::now()) {
                                last_vol_db = target_db;
                                if usb_has_hw_pre {
                                    if sink.set_hardware_volume_db(last_vol_db).is_err() {
                                        vol_sync_failed = true;
                                        pending_hw_readback = None;
                                    } else if is_usb_exclusive {
                                        pending_hw_readback = Some((
                                            last_vol_db,
                                            Instant::now() + HW_VOL_READBACK_QUIET_WINDOW,
                                        ));
                                    }
                                }
                            }
                        } else {
                            pending_hw_readback = None;
                        }
                    }

                    let ring_frames = ring_frames_arc.load(Ordering::Relaxed);
                    let est_ring_ms = (ring_frames * 1000) / (negotiated.sample_rate.max(1) as u64);
                    let sink_tel = sink.telemetry();
                    if sink_tel.underruns > last_seen_underruns {
                        underrun_pending = true;
                        last_seen_underruns = sink_tel.underruns;
                    }
                    let combined_waterline = if is_usb_exclusive {
                        sink_tel.buffer_waterline_ms as u64
                    } else {
                        est_ring_ms.min(500)
                    };
                    waterline_arc.store(combined_waterline, Ordering::Relaxed);
                    let has_hw_vol = if is_usb_exclusive {
                        sink_tel.has_hardware_volume
                    } else {
                        false
                    };
                    let resolved_vol_mode = resolve_volume_mapping_mode(
                        &raw_vol_mode,
                        has_hw_vol,
                        is_usb_exclusive,
                    );
                    if vol_sync_failed {
                        pending_hw_readback = None;
                        let applied_fallback = apply_usb_runtime_digital_volume_fallback(
                            &mut cur_dsp_cfg,
                            cur_hw_vol_db,
                            &raw_vol_mode,
                            resolved_vol_mode,
                            is_usb_exclusive,
                            has_hw_vol,
                        );
                        if applied_fallback {
                            dsp.update_config(cur_dsp_cfg.clone());
                            dsp.snap_digital_gain();
                        }
                        if let Ok(mut g) = engine_ref.lock() {
                            g.telemetry = sink_tel.clone();
                            if is_usb_exclusive && !sink_tel.has_hardware_volume {
                                if let Some(u) = g.usb_conn.as_mut() {
                                    u.has_volume_control = false;
                                }
                            }
                            if applied_fallback {
                                g.dsp_config.digital_volume_db = cur_dsp_cfg.digital_volume_db;
                            }
                        }
                        if is_usb_exclusive
                            && !sink_tel.has_hardware_volume
                            && !hw_vol_failure_reported
                        {
                            hw_vol_failure_reported = true;
                            #[cfg(target_os = "android")]
                            crate::jni_bridge::emit_hardware_volume_availability(false);
                        }
                    } else if resolved_vol_mode == "hardware_dac" && is_usb_exclusive {
                        if let Some((target_db, due_at)) = pending_hw_readback {
                            if Instant::now() >= due_at {
                                pending_hw_readback = None;
                                if let Some(rb) = sink.read_hardware_volume_readback() {
                                    let (actual_db, locked, update_target, emit_event) = {
                                        if let Ok(mut g) = engine_ref.lock() {
                                            let res = evaluate_hw_volume_readback_sync(
                                                target_db,
                                                g.hardware_volume_db,
                                                g.hw_volume_locked,
                                                rb,
                                            );
                                            if (g.hardware_volume_db - target_db).abs() <= 0.05 {
                                                g.hardware_volume_readback_db = Some(res.0);
                                                g.hw_volume_locked = res.1;
                                                if res.2 {
                                                    g.hardware_volume_db = res.0;
                                                }
                                            }
                                            res
                                        } else {
                                            (rb.actual_db, false, false, false)
                                        }
                                    };
                                    if update_target {
                                        last_vol_db = actual_db;
                                        hw_vol_limiter.note_applied(actual_db, Instant::now());
                                    }
                                    if emit_event {
                                        #[cfg(target_os = "android")]
                                        crate::jni_bridge::emit_hardware_volume_readback(
                                            actual_db, locked,
                                        );
                                        #[cfg(not(target_os = "android"))]
                                        let _ = locked;
                                    }
                                }
                            }
                        }
                    } else {
                        pending_hw_readback = None;
                    }

                    if needs_http_prebuffer && !awaiting_seek_barrier {
                        needs_http_prebuffer = false;
                        let (prebuf_ms, prebuf_timeout) =
                            http_initial_prebuffer_policy(&current_fmt.uri);
                        let target_frames = ring_frames_for_ms(
                            prebuf_ms,
                            current_fmt.sample_rate,
                            current_fmt.kind == SourceKind::Dsd,
                            current_fmt.dsd_sample_rate,
                        );
                        if wait_for_http_buffer(
                            is_http_stream,
                            &ring_frames_arc,
                            target_frames,
                            prebuf_timeout,
                            &pb_stop,
                            &pb_paused,
                            &pb_seek_gen,
                            seen_seek_gen,
                            &pb_decoder_finished,
                        ) == BufferWaitOutcome::Interrupted
                        {
                            continue;
                        }
                    }

                    let popped = consumer.pop().map(|chunk| {
                        subtract_chunk_frames(&ring_frames_arc, &chunk, current_fmt.channels);
                        chunk
                    });

                    match popped {
                        Ok(DecodedChunk::SeekBarrier {
                            position_ms,
                            seek_gen: b_gen,
                        }) => {
                            if b_gen != seen_seek_gen {
                                continue;
                            }
                            awaiting_seek_barrier = false;
                            needs_http_prebuffer = is_http_stream;
                            underrun_pending = false;
                            frames_played = frames_for_position_ms(
                                position_ms,
                                negotiated.is_raw_dsd,
                                current_fmt.dsd_sample_rate,
                                negotiated.sample_rate,
                            );
                            pb_pos.store(position_ms, Ordering::SeqCst);
                            last_notify_ms = position_ms;
                            empty_wait_since = None;
                            continue;
                        }
                        Ok(DecodedChunk::PcmI32(_))
                        | Ok(DecodedChunk::PcmF64(_))
                        | Ok(DecodedChunk::DsdRaw(_))
                            if awaiting_seek_barrier =>
                        {
                            empty_wait_since = None;
                            continue;
                        }
                        Ok(DecodedChunk::PcmI32(raw_i32)) => {
                            empty_wait_since = None;
                            let pure_bypass = can_use_pure_integer_pcm(
                                &cur_dsp_cfg,
                                resolved_vol_mode,
                                current_fmt.sample_rate,
                                current_fmt.channels,
                                false,
                                &negotiated,
                            ) && resampler.is_none()
                                && !dsp.has_pending_gain_or_seek_ramp();

                            let ch = negotiated.channels.max(1) as usize;
                            let write_res = if pure_bypass {
                                integer_pcm_arc.store(true, Ordering::Relaxed);
                                if let Ok(mut stats) = sig_stats_arc.lock() {
                                    stats.observe_i32(&raw_i32);
                                }
                                write_all_pcm(
                                    sink.as_mut(),
                                    &raw_i32,
                                    ch,
                                    negotiated.bit_depth,
                                    &pb_stop,
                                    Some(&pb_paused),
                                )
                                .map(|f| (f, 1.0f64))
                            } else {
                                integer_pcm_arc.store(false, Ordering::Relaxed);
                                let remapped_i32 = if current_fmt.channels != negotiated.channels {
                                    remap_pcm_i32_channels(
                                        &raw_i32,
                                        current_fmt.channels as usize,
                                        ch,
                                    )
                                } else {
                                    raw_i32
                                };
                                let mut samples = pcm_i32_to_f64(&remapped_i32);
                                let mut local_stats = SignalStats::default();
                                let defer_dither = resampler.is_some();
                                if cur_dsp_cfg.bit_perfect {
                                    if (resolved_vol_mode == "digital"
                                        && cur_dsp_cfg.digital_volume_db < -0.05)
                                        || cur_dsp_cfg.duck_gain_db < -0.05
                                        || dsp.has_pending_gain_or_seek_ramp()
                                    {
                                        dsp.apply_digital_volume_only(&mut samples);
                                    }
                                    if !defer_dither {
                                        local_stats.observe(&samples);
                                    }
                                } else {
                                    dsp.process_interleaved_f64_ex(
                                        &mut samples,
                                        if defer_dither {
                                            None
                                        } else {
                                            Some(&mut local_stats)
                                        },
                                        defer_dither,
                                    );
                                }
                                let active_speed = if cur_dsp_cfg.bit_perfect {
                                    1.0
                                } else {
                                    cur_dsp_cfg.playback_speed.clamp(0.5, 2.0)
                                };
                                let samples = dsp.apply_time_dsp(samples);
                                if samples.is_empty() {
                                    continue;
                                }
                                let processed = if let Some(rs) = resampler.as_mut() {
                                    let mut out = rs.process(&samples).unwrap_or(samples);
                                    dsp.apply_post_resampler_dither_and_limit(
                                        &mut out,
                                        Some(&mut local_stats),
                                    );
                                    out
                                } else {
                                    samples
                                };
                                if let Ok(mut stats) = sig_stats_arc.lock() {
                                    if local_stats.sample_peak_linear > stats.sample_peak_linear {
                                        stats.sample_peak_linear = local_stats.sample_peak_linear;
                                    }
                                    stats.clipped_samples =
                                        stats.clipped_samples.saturating_add(local_stats.clipped_samples);
                                    stats.invalid_samples =
                                        stats.invalid_samples.saturating_add(local_stats.invalid_samples);
                                }
                                i32_buf.clear();
                                i32_buf.reserve(processed.len());
                                for s in processed {
                                    let clamped = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
                                    i32_buf.push((clamped * 2_147_483_647.0).round() as i32);
                                }
                                write_all_pcm(
                                    sink.as_mut(),
                                    &i32_buf,
                                    ch,
                                    negotiated.bit_depth,
                                    &pb_stop,
                                    Some(&pb_paused),
                                )
                                .map(|f| (f, active_speed))
                            };

                            match write_res {
                                Ok((written_frames, active_speed)) => {
                                    let scaled = ((written_frames as f64) * active_speed).round() as u64;
                                    frames_played += scaled.max(written_frames as u64 / 2);
                                    let pos = frames_played * 1000
                                        / (negotiated.sample_rate.max(1) as u64);
                                    pb_pos.store(pos, Ordering::Relaxed);
                                    if !emitted_first_frame && written_frames > 0 {
                                        emitted_first_frame = true;
                                        if let Ok(mut g) = engine_ref.lock() {
                                            push_log(
                                                &mut g,
                                                if pure_bypass {
                                                    "Playback started (Integer PCM bypass)"
                                                } else {
                                                    "Playback started"
                                                },
                                            );
                                        }
                                        #[cfg(target_os = "android")]
                                        crate::jni_bridge::emit_playback_state(
                                            true,
                                            pos,
                                            current_fmt.duration_ms,
                                            false,
                                            event_seq,
                                        );
                                    }
                                }
                                Err(e) => {
                                    if let Ok(mut g) = engine_ref.lock() {
                                        g.last_error_code = "SINK_ERROR".to_string();
                                        g.last_error = e.clone();
                                        push_log(&mut g, format!("[SINK_ERROR] {e}"));
                                    }
                                    #[cfg(target_os = "android")]
                                    {
                                        crate::jni_bridge::emit_playback_error("SINK_ERROR", &e, event_seq);
                                        crate::jni_bridge::emit_playback_state(
                                            false,
                                            pb_pos.load(Ordering::Relaxed),
                                            current_fmt.duration_ms,
                                            false,
                                            event_seq,
                                        );
                                    }
                                    break;
                                }
                            }
                        }
                        Ok(DecodedChunk::PcmF64(raw_samples)) => {
                            empty_wait_since = None;
                            integer_pcm_arc.store(false, Ordering::Relaxed);
                            let ch = negotiated.channels.max(1) as usize;
                            let mut samples = if current_fmt.channels != negotiated.channels {
                                remap_pcm_f64_channels(
                                    &raw_samples,
                                    current_fmt.channels as usize,
                                    ch,
                                )
                            } else {
                                raw_samples
                            };
                            let mut local_stats = SignalStats::default();
                            let defer_dither = resampler.is_some();
                            if cur_dsp_cfg.bit_perfect {
                                if resolved_vol_mode == "digital"
                                    && cur_dsp_cfg.digital_volume_db < -0.05
                                {
                                    dsp.apply_digital_volume_only(&mut samples);
                                }
                                if !defer_dither {
                                    local_stats.observe(&samples);
                                }
                            } else {
                                dsp.process_interleaved_f64_ex(
                                    &mut samples,
                                    if defer_dither {
                                        None
                                    } else {
                                        Some(&mut local_stats)
                                    },
                                    defer_dither,
                                );
                            }
                            let active_speed = if cur_dsp_cfg.bit_perfect {
                                1.0
                            } else {
                                cur_dsp_cfg.playback_speed.clamp(0.5, 2.0)
                            };
                            let samples = dsp.apply_time_dsp(samples);
                            if samples.is_empty() {
                                continue;
                            }

                            let processed = if let Some(rs) = resampler.as_mut() {
                                let mut out = rs.process(&samples).unwrap_or(samples);
                                dsp.apply_post_resampler_dither_and_limit(
                                    &mut out,
                                    Some(&mut local_stats),
                                );
                                out
                            } else {
                                samples
                            };

                            if let Ok(mut stats) = sig_stats_arc.lock() {
                                if local_stats.sample_peak_linear > stats.sample_peak_linear {
                                    stats.sample_peak_linear = local_stats.sample_peak_linear;
                                }
                                stats.clipped_samples =
                                    stats.clipped_samples.saturating_add(local_stats.clipped_samples);
                                stats.invalid_samples =
                                    stats.invalid_samples.saturating_add(local_stats.invalid_samples);
                            }

                            i32_buf.clear();
                            i32_buf.reserve(processed.len());
                            for s in processed {
                                let clamped = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
                                i32_buf.push((clamped * 2_147_483_647.0).round() as i32);
                            }

                            match write_all_pcm(
                                sink.as_mut(),
                                &i32_buf,
                                ch,
                                negotiated.bit_depth,
                                &pb_stop,
                                Some(&pb_paused),
                            ) {
                                Ok(written_frames) => {
                                    let scaled = ((written_frames as f64) * active_speed).round() as u64;
                                    frames_played += scaled.max(written_frames as u64 / 2);
                                    let pos = frames_played * 1000
                                        / (negotiated.sample_rate.max(1) as u64);
                                    pb_pos.store(pos, Ordering::Relaxed);
                                    if !emitted_first_frame && written_frames > 0 {
                                        emitted_first_frame = true;
                                        if let Ok(mut g) = engine_ref.lock() {
                                            push_log(&mut g, "Playback started");
                                        }
                                        #[cfg(target_os = "android")]
                                        crate::jni_bridge::emit_playback_state(
                                            true,
                                            pos,
                                            current_fmt.duration_ms,
                                            false,
                                            event_seq,
                                        );
                                    }
                                }
                                Err(e) => {
                                    if let Ok(mut g) = engine_ref.lock() {
                                        g.last_error_code = "SINK_ERROR".to_string();
                                        g.last_error = e.clone();
                                        push_log(&mut g, format!("[SINK_ERROR] {e}"));
                                    }
                                    #[cfg(target_os = "android")]
                                    {
                                        crate::jni_bridge::emit_playback_error("SINK_ERROR", &e, event_seq);
                                        crate::jni_bridge::emit_playback_state(
                                            false,
                                            pb_pos.load(Ordering::Relaxed),
                                            current_fmt.duration_ms,
                                            false,
                                            event_seq,
                                        );
                                    }
                                    break;
                                }
                            }
                        }
                        Ok(DecodedChunk::DsdRaw(raw_dsd)) => {
                            empty_wait_since = None;
                            integer_pcm_arc.store(false, Ordering::Relaxed);
                            if (negotiated.is_raw_dsd || negotiated.is_dop)
                                && should_force_dsd_to_pcm(
                                    true,
                                    cur_dsp_cfg.bit_perfect,
                                    current_fmt.channels,
                                    resolved_vol_mode,
                                    cur_dsp_cfg.digital_volume_db,
                                    cur_dsp_cfg.duck_gain_db,
                                )
                            {
                                let pcm_cfg = StreamConfig {
                                    sample_rate: current_fmt.sample_rate,
                                    bit_depth: 24,
                                    channels: current_fmt.channels,
                                    is_dsd: false,
                                    bit_perfect: false,
                                };
                                match sink.open(&pcm_cfg) {
                                    Ok(n) => {
                                        negotiated = n;
                                        last_seen_underruns = 0;
                                        underrun_pending = false;
                                        if should_reapply_hw_vol_after_reopen(is_usb_exclusive, resolved_vol_mode) {
                                            let _ = sink.set_hardware_volume_db(cur_hw_vol_db);
                                        }
                                        dsd_to_pcm = Some(DsdToPcmDecoder::new(
                                            current_fmt.dsd_sample_rate,
                                            current_fmt.channels as usize,
                                            negotiated.sample_rate,
                                        ));
                                        let dsp_in_rate = dsd_to_pcm
                                            .as_ref()
                                            .map(|d| d.output_sample_rate())
                                            .unwrap_or(current_fmt.sample_rate);
                                        dsp.set_format(dsp_in_rate, negotiated.channels.max(1) as usize);
                                        resampler = if dsp_in_rate != negotiated.sample_rate {
                                            HighQualityResampler::new(
                                                dsp_in_rate,
                                                negotiated.sample_rate,
                                                negotiated.channels.max(1) as usize,
                                            )
                                            .ok()
                                        } else {
                                            None
                                        };
                                        frames_played = frames_for_position_ms(
                                            pb_pos.load(Ordering::Relaxed),
                                            false,
                                            current_fmt.dsd_sample_rate,
                                            negotiated.sample_rate,
                                        );
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.negotiated = Some(negotiated.clone());
                                            g.telemetry = sink.telemetry();
                                            push_log(
                                                &mut g,
                                                "DSD switched to DSD-to-PCM for safe DSP/volume attenuation",
                                            );
                                        }
                                    }
                                    Err(e) => {
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.last_error_code = "SINK_ERROR".to_string();
                                            g.last_error = e.clone();
                                            push_log(&mut g, format!("[SINK_ERROR] {e}"));
                                        }
                                        #[cfg(target_os = "android")]
                                        {
                                            crate::jni_bridge::emit_playback_error(
                                                "SINK_ERROR",
                                                &e,
                                                event_seq,
                                            );
                                            crate::jni_bridge::emit_playback_state(
                                                false,
                                                pb_pos.load(Ordering::Relaxed),
                                                current_fmt.duration_ms,
                                                false,
                                                event_seq,
                                            );
                                        }
                                        break;
                                    }
                                }
                            }
                            if negotiated.is_raw_dsd {
                                match write_all_dsd(sink.as_mut(), &raw_dsd, &pb_stop, &pb_paused) {
                                    Ok(bytes) => {
                                        let ch = negotiated.channels.max(1) as u64;
                                        let dsd_bits = (bytes as u64 / ch) * 8;
                                        frames_played += dsd_bits;
                                        let pos = frames_played * 1000
                                            / (current_fmt.dsd_sample_rate.max(1) as u64);
                                        pb_pos.store(pos, Ordering::Relaxed);
                                        if !emitted_first_frame && bytes > 0 {
                                            emitted_first_frame = true;
                                            if let Ok(mut g) = engine_ref.lock() {
                                                push_log(&mut g, "Playback started (Raw DSD)");
                                            }
                                            #[cfg(target_os = "android")]
                                            crate::jni_bridge::emit_playback_state(
                                                true,
                                                pos,
                                                current_fmt.duration_ms,
                                                false,
                                                event_seq,
                                            );
                                        }
                                    }
                                    Err(e) => {
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.last_error_code = "SINK_ERROR".to_string();
                                            g.last_error = e.clone();
                                            push_log(&mut g, format!("[SINK_ERROR] {e}"));
                                        }
                                        #[cfg(target_os = "android")]
                                        {
                                            crate::jni_bridge::emit_playback_error("SINK_ERROR", &e, event_seq);
                                            crate::jni_bridge::emit_playback_state(
                                                false,
                                                pb_pos.load(Ordering::Relaxed),
                                                current_fmt.duration_ms,
                                                false,
                                                event_seq,
                                            );
                                        }
                                        break;
                                    }
                                }
                            } else if negotiated.is_dop {
                                // Pack DSD into 24-bit DoP with alternating 0x05/0xFA markers
                                let dop_frames = dop_packer.pack_frames(&raw_dsd, &mut i32_buf, true);
                                let ch = negotiated.channels.max(1) as usize;
                                match write_all_pcm(
                                    sink.as_mut(),
                                    &i32_buf,
                                    ch,
                                    24,
                                    &pb_stop,
                                    Some(&pb_paused),
                                ) {
                                    Ok(written) => {
                                        frames_played += written as u64;
                                    }
                                    Err(e) => {
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.last_error_code = "SINK_ERROR".to_string();
                                            g.last_error = e.clone();
                                            push_log(&mut g, format!("[SINK_ERROR] {e}"));
                                        }
                                        #[cfg(target_os = "android")]
                                        {
                                            crate::jni_bridge::emit_playback_error("SINK_ERROR", &e, event_seq);
                                            crate::jni_bridge::emit_playback_state(
                                                false,
                                                pb_pos.load(Ordering::Relaxed),
                                                current_fmt.duration_ms,
                                                false,
                                                event_seq,
                                            );
                                        }
                                        break;
                                    }
                                }
                                let pos = frames_played * 1000
                                    / (negotiated.sample_rate.max(1) as u64);
                                pb_pos.store(pos, Ordering::Relaxed);
                                if !emitted_first_frame && dop_frames > 0 {
                                    emitted_first_frame = true;
                                    if let Ok(mut g) = engine_ref.lock() {
                                        push_log(&mut g, "Playback started (DoP)");
                                    }
                                    #[cfg(target_os = "android")]
                                    crate::jni_bridge::emit_playback_state(
                                        true,
                                        pos,
                                        current_fmt.duration_ms,
                                        false,
                                        event_seq,
                                    );
                                }
                            } else {
                                // DSD-to-PCM fallback: NEVER pack DoP markers on non-DoP sinks
                                // (UAC1 96 kHz, Bluetooth, built-in speaker).
                                let ch = negotiated.channels.max(1) as usize;
                                let d2p = dsd_to_pcm.get_or_insert_with(|| {
                                    let d = DsdToPcmDecoder::new(
                                        current_fmt.dsd_sample_rate,
                                        current_fmt.channels as usize,
                                        negotiated.sample_rate,
                                    );
                                    dsp.set_format(d.output_sample_rate(), ch);
                                    if d.output_sample_rate() != negotiated.sample_rate {
                                        resampler = HighQualityResampler::new(
                                            d.output_sample_rate(),
                                            negotiated.sample_rate,
                                            ch,
                                        )
                                        .ok();
                                    }
                                    d
                                });
                                let pcm_raw = d2p.decode_interleaved(&raw_dsd);
                                let mut samples = if current_fmt.channels != negotiated.channels {
                                    remap_pcm_f64_channels(
                                        &pcm_raw,
                                        current_fmt.channels as usize,
                                        ch,
                                    )
                                } else {
                                    pcm_raw
                                };
                                if samples.is_empty() {
                                    continue;
                                }
                                let mut local_stats = SignalStats::default();
                                let defer_dither = resampler.is_some();
                                if cur_dsp_cfg.bit_perfect {
                                    if resolved_vol_mode == "digital"
                                        && cur_dsp_cfg.digital_volume_db < -0.05
                                    {
                                        dsp.apply_digital_volume_only(&mut samples);
                                    }
                                    if !defer_dither {
                                        local_stats.observe(&samples);
                                    }
                                } else {
                                    dsp.process_interleaved_f64_ex(
                                        &mut samples,
                                        if defer_dither {
                                            None
                                        } else {
                                            Some(&mut local_stats)
                                        },
                                        defer_dither,
                                    );
                                }
                                let processed = if let Some(rs) = resampler.as_mut() {
                                    let mut out = rs.process(&samples).unwrap_or(samples);
                                    dsp.apply_post_resampler_dither_and_limit(
                                        &mut out,
                                        Some(&mut local_stats),
                                    );
                                    out
                                } else {
                                    samples
                                };
                                if let Ok(mut stats) = sig_stats_arc.lock() {
                                    if local_stats.sample_peak_linear > stats.sample_peak_linear {
                                        stats.sample_peak_linear = local_stats.sample_peak_linear;
                                    }
                                    stats.clipped_samples = stats
                                        .clipped_samples
                                        .saturating_add(local_stats.clipped_samples);
                                    stats.invalid_samples = stats
                                        .invalid_samples
                                        .saturating_add(local_stats.invalid_samples);
                                }
                                i32_buf.clear();
                                i32_buf.reserve(processed.len());
                                for s in processed {
                                    let clamped = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
                                    i32_buf.push((clamped * 2_147_483_647.0).round() as i32);
                                }
                                match write_all_pcm(
                                    sink.as_mut(),
                                    &i32_buf,
                                    ch,
                                    negotiated.bit_depth,
                                    &pb_stop,
                                    Some(&pb_paused),
                                ) {
                                    Ok(written_frames) => {
                                        frames_played += written_frames as u64;
                                        let pos = frames_played * 1000
                                            / (negotiated.sample_rate.max(1) as u64);
                                        pb_pos.store(pos, Ordering::Relaxed);
                                        if !emitted_first_frame && written_frames > 0 {
                                            emitted_first_frame = true;
                                            if let Ok(mut g) = engine_ref.lock() {
                                                push_log(
                                                    &mut g,
                                                    "Playback started (DSD-to-PCM fallback)",
                                                );
                                            }
                                            #[cfg(target_os = "android")]
                                            crate::jni_bridge::emit_playback_state(
                                                true,
                                                pos,
                                                current_fmt.duration_ms,
                                                false,
                                                event_seq,
                                            );
                                        }
                                    }
                                    Err(e) => {
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.last_error_code = "SINK_ERROR".to_string();
                                            g.last_error = e.clone();
                                            push_log(&mut g, format!("[SINK_ERROR] {e}"));
                                        }
                                        #[cfg(target_os = "android")]
                                        {
                                            crate::jni_bridge::emit_playback_error("SINK_ERROR", &e, event_seq);
                                            crate::jni_bridge::emit_playback_state(
                                                false,
                                                pb_pos.load(Ordering::Relaxed),
                                                current_fmt.duration_ms,
                                                false,
                                                event_seq,
                                            );
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                        Ok(DecodedChunk::TrackBoundary {
                            new_format,
                            requires_clock_reconfig,
                            initial_frames,
                        }) => {
                            empty_wait_since = None;
                            let force_dsd_pcm = should_force_dsd_to_pcm_for_volume(
                                new_format.kind == SourceKind::Dsd,
                                resolved_vol_mode,
                                cur_dsp_cfg.digital_volume_db,
                            );
                            // Only reconfigure DAC hardware clock when sample rate/format changes
                            // or when a DSD track must switch to PCM for digital volume safety.
                            if requires_clock_reconfig
                                || (force_dsd_pcm && (negotiated.is_raw_dsd || negotiated.is_dop))
                            {
                                sink.flush();
                                let new_cfg = StreamConfig {
                                    sample_rate: new_format.sample_rate,
                                    bit_depth: if new_format.kind == SourceKind::Dsd {
                                        24
                                    } else {
                                        new_format.bit_depth.max(16)
                                    },
                                    channels: new_format.channels,
                                    is_dsd: new_format.kind == SourceKind::Dsd && !force_dsd_pcm,
                                    bit_perfect: dsp.is_bit_perfect() && !force_dsd_pcm,
                                };
                                if let Ok(n) = sink.open(&new_cfg) {
                                    negotiated = n;
                                    last_seen_underruns = 0;
                                    if should_reapply_hw_vol_after_reopen(is_usb_exclusive, resolved_vol_mode) {
                                        let _ = sink.set_hardware_volume_db(cur_hw_vol_db);
                                    }
                                    needs_http_prebuffer = is_http_stream_uri(&new_format.uri);
                                }
                            }
                            current_fmt = new_format.clone();
                            is_http_stream = is_http_stream_uri(&current_fmt.uri);
                            underrun_pending = false;
                            let out_ch = negotiated.channels.max(1) as usize;
                            dsd_to_pcm = if current_fmt.kind == SourceKind::Dsd
                                && !negotiated.is_raw_dsd
                                && !negotiated.is_dop
                            {
                                Some(DsdToPcmDecoder::new(
                                    current_fmt.dsd_sample_rate,
                                    current_fmt.channels as usize,
                                    negotiated.sample_rate,
                                ))
                            } else {
                                None
                            };
                            let dsp_in_rate = dsd_to_pcm
                                .as_ref()
                                .map(|d| d.output_sample_rate())
                                .unwrap_or(current_fmt.sample_rate);
                            dsp.set_format(dsp_in_rate, out_ch);
                            dop_packer = DopPacker::new(current_fmt.channels as usize);
                            resampler = if dsp_in_rate != negotiated.sample_rate
                                && (current_fmt.kind != SourceKind::Dsd || dsd_to_pcm.is_some())
                            {
                                HighQualityResampler::new(
                                    dsp_in_rate,
                                    negotiated.sample_rate,
                                    out_ch,
                                )
                                .ok()
                            } else {
                                None
                            };
                            let scaled_initial = if negotiated.is_raw_dsd {
                                initial_frames
                            } else if current_fmt.sample_rate > 0
                                && current_fmt.sample_rate != negotiated.sample_rate
                            {
                                ((initial_frames as u128) * (negotiated.sample_rate as u128)
                                    / (current_fmt.sample_rate as u128))
                                    as u64
                            } else {
                                initial_frames
                            };
                            frames_played = scaled_initial;
                            let init_pos_ms = if negotiated.is_raw_dsd {
                                frames_played * 1000 / (current_fmt.dsd_sample_rate.max(1) as u64)
                            } else {
                                frames_played * 1000 / (negotiated.sample_rate.max(1) as u64)
                            };
                            pb_pos.store(init_pos_ms, Ordering::Relaxed);
                            last_notify_ms = init_pos_ms;
                            if let Ok(mut g) = engine_ref.lock() {
                                g.active_track = Some(current_fmt.clone());
                                g.negotiated = Some(negotiated.clone());
                                g.telemetry = sink.telemetry();
                            }
                            #[cfg(target_os = "android")]
                            crate::jni_bridge::emit_track_transition(&new_format.uri, event_seq);
                        }
                        Ok(DecodedChunk::Error { code, message }) => {
                            if let Ok(mut g) = engine_ref.lock() {
                                g.last_error_code = code.clone();
                                g.last_error = message.clone();
                                push_log(&mut g, format!("[{code}] {message}"));
                            }
                            pb_playing.store(false, Ordering::SeqCst);
                            #[cfg(target_os = "android")]
                            {
                                crate::jni_bridge::emit_playback_error(&code, &message, event_seq);
                                crate::jni_bridge::emit_playback_state(
                                    false,
                                    pb_pos.load(Ordering::Relaxed),
                                    current_fmt.duration_ms,
                                    false,
                                    event_seq,
                                );
                            }
                            break;
                        }
                        Ok(DecodedChunk::EndOfStream) => {
                            if let Some(rs) = resampler.as_mut() {
                                if let Ok(mut tail) = rs.flush() {
                                    if !tail.is_empty() {
                                        let mut local_stats = SignalStats::default();
                                        dsp.apply_post_resampler_dither_and_limit(
                                            &mut tail,
                                            Some(&mut local_stats),
                                        );
                                        if let Ok(mut stats) = sig_stats_arc.lock() {
                                            if local_stats.sample_peak_linear
                                                > stats.sample_peak_linear
                                            {
                                                stats.sample_peak_linear =
                                                    local_stats.sample_peak_linear;
                                            }
                                            stats.clipped_samples = stats
                                                .clipped_samples
                                                .saturating_add(local_stats.clipped_samples);
                                            stats.invalid_samples = stats
                                                .invalid_samples
                                                .saturating_add(local_stats.invalid_samples);
                                        }
                                        i32_buf.clear();
                                        i32_buf.reserve(tail.len());
                                        for s in tail {
                                            let clamped =
                                                if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
                                            i32_buf.push((clamped * 2_147_483_647.0).round() as i32);
                                        }
                                        let ch = negotiated.channels.max(1) as usize;
                                        let _ = write_all_pcm(
                                            sink.as_mut(),
                                            &i32_buf,
                                            ch,
                                            negotiated.bit_depth,
                                            &pb_stop,
                                            Some(&pb_paused),
                                        );
                                    }
                                }
                            }
                            sink.flush();
                            let stop_requested = pb_stop.load(Ordering::SeqCst);
                            pb_playing.store(false, Ordering::SeqCst);
                            if should_emit_track_ended(stop_requested) {
                                #[cfg(target_os = "android")]
                                crate::jni_bridge::emit_playback_state(
                                    false,
                                    pb_pos.load(Ordering::Relaxed),
                                    current_fmt.duration_ms,
                                    true,
                                    event_seq,
                                );
                            }
                            break;
                        }
                        Err(_) => {
                            let since = empty_wait_since.get_or_insert_with(Instant::now);
                            let elapsed = since.elapsed();
                            if elapsed >= STALL_TIMEOUT {
                                let msg = "Audio stream stalled for 15s (Timeout)".to_string();
                                if let Ok(mut g) = engine_ref.lock() {
                                    g.last_error_code = "TIMEOUT".to_string();
                                    g.last_error = msg.clone();
                                    push_log(&mut g, format!("[TIMEOUT] {msg}"));
                                }
                                pb_playing.store(false, Ordering::SeqCst);
                                #[cfg(target_os = "android")]
                                {
                                    crate::jni_bridge::emit_playback_error("TIMEOUT", &msg, event_seq);
                                    crate::jni_bridge::emit_playback_state(
                                        false,
                                        pb_pos.load(Ordering::Relaxed),
                                        current_fmt.duration_ms,
                                        false,
                                        event_seq,
                                    );
                                }
                                break;
                            }
                            if emitted_first_frame
                                && !awaiting_seek_barrier
                                && !pb_decoder_finished.load(Ordering::Acquire)
                                && should_trigger_http_rebuffer(
                                    is_http_stream,
                                    is_usb_exclusive,
                                    sink_tel.buffer_waterline_ms,
                                    elapsed,
                                    underrun_pending,
                                )
                            {
                                let target_frames = ring_frames_for_ms(
                                    HTTP_REBUFFER_TARGET_MS,
                                    current_fmt.sample_rate,
                                    current_fmt.kind == SourceKind::Dsd,
                                    current_fmt.dsd_sample_rate,
                                );
                                let _ = wait_for_http_buffer(
                                    true,
                                    &ring_frames_arc,
                                    target_frames,
                                    HTTP_REBUFFER_TIMEOUT,
                                    &pb_stop,
                                    &pb_paused,
                                    &pb_seek_gen,
                                    seen_seek_gen,
                                    &pb_decoder_finished,
                                );
                                // Underruns that landed during the wait are already
                                // handled. Do not treat them as a fresh stall or the
                                // rebuffer loops (1 → 7) for the rest of the track.
                                let after_wait = sink.telemetry();
                                last_seen_underruns = after_wait.underruns;
                                underrun_pending = false;
                                continue;
                            }
                            thread::sleep(Duration::from_millis(2));
                        }
                    }

                    let now_pos = pb_pos.load(Ordering::Relaxed);
                    if let Ok(mut g) = engine_ref.lock() {
                        g.telemetry = sink.telemetry();
                    }
                    if now_pos.saturating_sub(last_notify_ms) >= 250 {
                        last_notify_ms = now_pos;
                        #[cfg(target_os = "android")]
                        crate::jni_bridge::emit_playback_state(
                            true,
                            now_pos,
                            current_fmt.duration_ms,
                            false,
                            event_seq,
                        );
                    }
                }

                sink.close();
                if let Ok(mut g) = engine_ref.lock() {
                    if Arc::ptr_eq(&g.is_playing, &pb_playing) {
                        g.active_sink_is_usb = false;
                    }
                }
                if tid_reported {
                    notify_playback_thread(0, false);
                }
                pb_playing.store(false, Ordering::SeqCst);
            });

        let pb_handle = match pb_spawn {
            Ok(h) => h,
            Err(e) => {
                stop_flag.store(true, Ordering::SeqCst);
                is_playing.store(false, Ordering::SeqCst);
                let _ = dec_handle.join();
                let err = PlaybackError::new(
                    "THREAD_ERROR",
                    format!("Failed to spawn playback thread: {e}"),
                );
                let mut g = lock_or_recover(&self.inner);
                g.last_error_code = err.code.clone();
                g.last_error = err.message.clone();
                push_log(&mut g, format!("[{}] {}", err.code, err.message));
                return Err(err);
            }
        };

        if let Ok(mut g) = self.inner.lock() {
            g.decoder_thread = Some(dec_handle);
            g.playback_thread = Some(pb_handle);
        }
        Ok(())
    }

    pub fn prepare_next(
        &self,
        uri: &str,
        headers: HashMap<String, String>,
        play_seq: u64,
    ) -> Result<(), PlaybackError> {
        let seq_cell = self
            .inner
            .lock()
            .map(|g| g.next_seq.clone())
            .unwrap_or_else(|_| Arc::new(AtomicU64::new(0)));
        if play_seq > 0 {
            note_latest_play_seq(&seq_cell, play_seq);
        }
        if superseded(&seq_cell, play_seq) {
            return Err(superseded_error());
        }
        let track = OpenTrack::open(uri, &headers)?;
        let slot = lock_or_recover(&self.inner).next_track.clone();
        if let Ok(mut g) = slot.lock() {
            // Re-check under the slot lock so a skip cannot land between the
            // check and the install.
            if superseded(&seq_cell, play_seq) {
                return Err(superseded_error());
            }
            *g = Some(track);
        }
        Ok(())
    }

    pub fn stop(&self) {
        self.stop_threads();
        if let Ok(mut g) = self.inner.lock() {
            g.is_paused.store(false, Ordering::SeqCst);
            g.is_playing.store(false, Ordering::SeqCst);
            g.using_integer_pcm.store(false, Ordering::Relaxed);
            g.buffer_waterline_ms.store(0, Ordering::Relaxed);
            g.buffered_ring_frames.store(0, Ordering::Relaxed);
            g.dsp_config.duck_gain_db = 0.0;
            g.active_sink_is_usb = false;
            g.telemetry.iso_in_flight = 0;
            g.telemetry.buffer_waterline_ms = 0;
            g.active_track = None;
            g.negotiated = None;
            push_log(&mut g, "Playback stopped");
        }
    }

    pub fn pause(&self) {
        if let Ok(g) = self.inner.lock() {
            g.is_paused.store(true, Ordering::SeqCst);
            g.is_playing.store(false, Ordering::SeqCst);
        }
    }

    pub fn resume(&self) {
        if let Ok(g) = self.inner.lock() {
            g.is_paused.store(false, Ordering::SeqCst);
            g.is_playing.store(true, Ordering::SeqCst);
        }
    }

    pub fn seek_to_ms(&self, ms: u64) {
        #[cfg(target_os = "android")]
        let mut emit: Option<(bool, u64, u64, u64)> = None;
        if let Ok(g) = self.inner.lock() {
            g.position_ms.store(ms, Ordering::SeqCst);
            g.seek_target_ms.store(ms, Ordering::SeqCst);
            if let Ok(mut sr) = g.seek_request_ms.lock() {
                *sr = Some(ms);
            }
            g.seek_gen.fetch_add(1, Ordering::SeqCst);
            #[cfg(target_os = "android")]
            {
                let playing = g.is_playing.load(Ordering::Relaxed) && !g.is_paused.load(Ordering::Relaxed);
                let dur_ms = g.active_track.as_ref().map(|t| t.duration_ms).unwrap_or(0);
                let seq = g.play_seq.load(Ordering::Relaxed);
                emit = Some((playing, ms, dur_ms, seq));
            }
        }
        #[cfg(target_os = "android")]
        if let Some((playing, pos, dur, seq)) = emit {
            crate::jni_bridge::emit_playback_state(playing, pos, dur, false, seq);
        }
    }

    pub fn play_test_tone(&self, enabled: bool) -> Result<(), String> {
        self.stop_threads();
        if !enabled {
            if let Ok(g) = self.inner.lock() {
                g.test_tone_enabled.store(false, Ordering::SeqCst);
            }
            #[cfg(target_os = "android")]
            crate::jni_bridge::emit_playback_state(false, 0, 0, false, 0);
            return Ok(());
        }

        let engine_ref = self.inner.clone();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let is_playing = Arc::new(AtomicBool::new(true));
        let test_flag = Arc::new(AtomicBool::new(true));

        let mut sink = {
            let mut g = lock_or_recover(&self.inner);
            g.stop_flag = stop_flag.clone();
            g.is_playing = is_playing.clone();
            g.test_tone_enabled = test_flag.clone();
            Self::build_sink(&g)
        };

        let handle = thread::Builder::new()
            .name("audiophile-test-tone".to_string())
            .spawn(move || {
                elevate_thread_priority(-19);
                let is_usb_exclusive = sink.name().starts_with("USB Exclusive");
                let mut tid_reported = false;
                let mut emitted_playing = false;
                let cfg = StreamConfig {
                    sample_rate: 48_000,
                    bit_depth: 24,
                    channels: 2,
                    is_dsd: false,
                    bit_perfect: true,
                };
                if let Ok(n) = sink.open(&cfg) {
                    if is_usb_exclusive {
                        notify_playback_thread(current_thread_tid(), true);
                        tid_reported = true;
                    }
                    let mut hw_vol_limiter =
                        HardwareVolumeRateLimiter::new(-999.0, HW_VOL_MIN_INTERVAL);
                    if let Ok(mut g) = engine_ref.lock() {
                        g.active_sink_is_usb = is_usb_exclusive;
                        hw_vol_limiter.note_applied(g.hardware_volume_db, Instant::now());
                        g.negotiated = Some(n);
                        g.telemetry = sink.telemetry();
                    }
                    #[cfg(target_os = "android")]
                    crate::jni_bridge::emit_playback_state(true, 0, 0, false, 0);
                    emitted_playing = true;
                    let mut tone = SineTestTone::new(440.0, 48_000, -12.0);
                    let mut f64_buf = vec![0.0f64; 1024 * 2];
                    let mut i32_buf = vec![0i32; 1024 * 2];
                    while !stop_flag.load(Ordering::Relaxed) {
                        let (dig_db, hw_db, vol_mode, has_hw_vol) = {
                            let g = lock_or_recover(&engine_ref);
                            let has_hw = g
                                .usb_conn
                                .as_ref()
                                .map(|u| u.has_volume_control)
                                .unwrap_or(false);
                            (
                                g.dsp_config.digital_volume_db,
                                g.hardware_volume_db,
                                g.usb_exclusive_cfg.volume_control_mode.clone(),
                                has_hw,
                            )
                        };
                        let resolved_mode =
                            resolve_volume_mapping_mode(&vol_mode, has_hw_vol, is_usb_exclusive);
                        if resolved_mode == "hardware_dac" {
                            if let Some(target_db) = hw_vol_limiter.poll(hw_db, Instant::now()) {
                                let _ = sink.set_hardware_volume_db(target_db);
                            }
                        }
                        tone.fill_interleaved_f64(&mut f64_buf, 2);
                        let dig_gain = if resolved_mode == "digital" && dig_db < -0.05 {
                            if dig_db <= -95.0 {
                                0.0
                            } else {
                                10f64.powf(dig_db / 20.0)
                            }
                        } else {
                            1.0
                        };
                        for (dst, &src) in i32_buf.iter_mut().zip(f64_buf.iter()) {
                            *dst = ((src * dig_gain).clamp(-1.0, 1.0) * 2_147_483_647.0) as i32;
                        }
                        if write_all_pcm(sink.as_mut(), &i32_buf, 2, 24, &stop_flag, None).is_err() {
                            break;
                        }
                        if let Ok(mut g) = engine_ref.lock() {
                            g.telemetry = sink.telemetry();
                        }
                    }
                }
                sink.close();
                if let Ok(mut g) = engine_ref.lock() {
                    if Arc::ptr_eq(&g.is_playing, &is_playing) {
                        g.active_sink_is_usb = false;
                    }
                }
                if tid_reported {
                    notify_playback_thread(0, false);
                }
                if emitted_playing {
                    #[cfg(target_os = "android")]
                    crate::jni_bridge::emit_playback_state(false, 0, 0, false, 0);
                }
                is_playing.store(false, Ordering::SeqCst);
                test_flag.store(false, Ordering::SeqCst);
            })
            .map_err(|e| {
                let g = lock_or_recover(&self.inner);
                g.is_playing.store(false, Ordering::SeqCst);
                g.test_tone_enabled.store(false, Ordering::SeqCst);
                format!("Failed to spawn test tone thread: {e}")
            })?;

        if let Ok(mut g) = self.inner.lock() {
            g.playback_thread = Some(handle);
        }
        Ok(())
    }

    pub fn signal_path_json(&self) -> String {
        let g = lock_or_recover(&self.inner);
        let track = g.active_track.as_ref();
        let neg = g.negotiated.as_ref();
        let bp = g.dsp_config.bit_perfect;
        let active_peq = if bp || !g.dsp_config.peq_enabled {
            0
        } else {
            g.dsp_config.peq_filters.iter().filter(|f| f.enabled).count()
        };
        let source_rate = track.map(|t| t.sample_rate).unwrap_or(0);
        let source_bits = track.map(|t| t.bit_depth).unwrap_or(0);
        let is_dsd_track = track.is_some_and(|t| t.kind == SourceKind::Dsd);
        let out_rate = neg.map(|n| n.sample_rate).unwrap_or(0);
        let resampled = source_rate > 0 && out_rate > 0 && source_rate != out_rate;
        let is_dop = neg.map(|n| n.is_dop).unwrap_or(false);
        let is_raw_dsd = neg.map(|n| n.is_raw_dsd).unwrap_or(false);

        let is_usb_exclusive = if g.is_playing.load(Ordering::Relaxed) && neg.is_some() {
            g.active_sink_is_usb
        } else {
            g.usb_conn.is_some()
                && matches!(g.output_mode, OutputMode::Auto | OutputMode::UsbExclusive)
        };
        let system_mixer_bypassed = is_usb_exclusive
            || g.telemetry
                .system_mixer_bypassed
                .unwrap_or_else(|| neg.map(|n| n.system_mixer_bypassed).unwrap_or(false));
        let has_hw_vol = if is_usb_exclusive && g.negotiated.is_some() {
            g.telemetry.has_hardware_volume
        } else {
            g.usb_conn
                .as_ref()
                .map(|u| u.has_volume_control)
                .unwrap_or(g.telemetry.has_hardware_volume)
        };
        let volume_mapping_mode = resolve_volume_mapping_mode(
            &g.usb_exclusive_cfg.volume_control_mode,
            has_hw_vol,
            is_usb_exclusive,
        )
        .to_string();

        let mut effective_dsp_cfg = g.dsp_config.clone();
        if g.usb_conn.as_ref().is_some_and(|u| u.has_volume_control) {
            apply_usb_runtime_digital_volume_fallback(
                &mut effective_dsp_cfg,
                g.hardware_volume_db,
                &g.usb_exclusive_cfg.volume_control_mode,
                &volume_mapping_mode,
                is_usb_exclusive,
                has_hw_vol,
            );
        }

        let source_channels = track.map(|t| t.channels).unwrap_or(0);
        let mut active_dsp_list = Vec::new();
        if (!bp && effective_dsp_cfg.digital_volume_db < -0.05)
            || (bp
                && volume_mapping_mode == "digital"
                && effective_dsp_cfg.digital_volume_db < -0.05)
        {
            active_dsp_list.push(format!(
                "Digital Volume ({:.1} dB)",
                effective_dsp_cfg.digital_volume_db
            ));
        }
        if !bp {
            if effective_dsp_cfg.digital_headroom_db < -0.05 {
                active_dsp_list.push(format!(
                    "Digital Headroom ({:.1} dB)",
                    effective_dsp_cfg.digital_headroom_db
                ));
            }
            if effective_dsp_cfg.tpdf_dither_enabled
                && neg.map(|n| n.bit_depth).unwrap_or(24) == 16
            {
                active_dsp_list.push("TPDF Dither (16-bit)".to_string());
            }
            if active_peq > 0 {
                active_dsp_list.push(format!("Parametric EQ ({active_peq} bands)"));
            }
            let rg_total =
                effective_dsp_cfg.replay_gain_db + effective_dsp_cfg.replay_gain_preamp_db;
            if rg_total.abs() > 0.05 {
                active_dsp_list.push(format!("ReplayGain ({rg_total:+.1} dB)"));
            }
            if effective_dsp_cfg.crossfeed_enabled
                && effective_dsp_cfg.crossfeed_preset != Bs2bPreset::Off
            {
                active_dsp_list.push(format!(
                    "BS2B Crossfeed ({}, {:.0} Hz / {:.1} dB)",
                    effective_dsp_cfg.crossfeed_preset.label(),
                    effective_dsp_cfg.crossfeed_cutoff_hz,
                    effective_dsp_cfg.crossfeed_feed_db
                ));
            }
            if effective_dsp_cfg.convolver_enabled
                && !effective_dsp_cfg.convolver_ir_path.is_empty()
            {
                let ir_label = if effective_dsp_cfg.convolver_ir_name.is_empty() {
                    "IR"
                } else {
                    effective_dsp_cfg.convolver_ir_name.as_str()
                };
                active_dsp_list.push(format!("FIR Convolver ({ir_label})"));
            }
            if effective_dsp_cfg.skip_silence_enabled {
                active_dsp_list.push(format!(
                    "Skip Silence ({:.0} dB)",
                    effective_dsp_cfg.skip_silence_threshold_db
                ));
            }
            if effective_dsp_cfg.crossfade_sec >= 0.5 {
                active_dsp_list.push(format!(
                    "Crossfade ({:.1}s)",
                    effective_dsp_cfg.crossfade_sec
                ));
            }
            if (effective_dsp_cfg.playback_speed - 1.0).abs() >= 0.01 {
                active_dsp_list.push(format!(
                    "Playback Speed ({:.2}x)",
                    effective_dsp_cfg.playback_speed
                ));
            }
            if effective_dsp_cfg.channel_balance.abs() > 0.01 {
                let side = if effective_dsp_cfg.channel_balance < 0.0 {
                    "L"
                } else {
                    "R"
                };
                let pct = (effective_dsp_cfg.channel_balance.abs() * 100.0).round() as i32;
                active_dsp_list.push(format!("Channel Balance ({side} {pct}%)"));
            }
        }
        if resampled {
            active_dsp_list.push(format!(
                "Resampler ({:.1} → {:.1} kHz)",
                source_rate as f64 / 1000.0,
                out_rate as f64 / 1000.0
            ));
        }
        if is_dop {
            active_dsp_list.push("DoP Packer (0x05/0xFA)".to_string());
        }

        let bit_perfect_blockers = compute_bit_perfect_blockers(
            &effective_dsp_cfg,
            &volume_mapping_mode,
            source_rate,
            source_bits,
            source_channels,
            is_dsd_track,
            neg,
            system_mixer_bypassed,
        );
        let bit_perfect_active = neg.is_some() && bit_perfect_blockers.is_empty();
        let using_integer_pcm = g.using_integer_pcm.load(Ordering::Relaxed);
        let decoding_precision = if is_dsd_track {
            "1-bit DSD".to_string()
        } else if using_integer_pcm && bit_perfect_active {
            "Integer PCM".to_string()
        } else {
            "64-bit Float".to_string()
        };
        let format_negotiation_status = match neg {
            None => "waiting".to_string(),
            Some(n) if n.backend_label.contains("Fallback") => "fallback".to_string(),
            Some(_) => "established".to_string(),
        };

        let dsp_status = if bit_perfect_active {
            if using_integer_pcm {
                "Pure Integer PCM Bypass (100% DSP Off)".to_string()
            } else {
                "Bit-Perfect Bypass (100% DSP Off)".to_string()
            }
        } else if !active_dsp_list.is_empty() {
            format!("64-bit DSP ({})", active_dsp_list.join(", "))
        } else if bp {
            "Bit-Perfect Bypass (Requested)".to_string()
        } else {
            "64-bit DSP (Active)".to_string()
        };

        let output_mode = if let Some(usb) = &g.usb_conn {
            if matches!(g.output_mode, OutputMode::Auto | OutputMode::UsbExclusive) {
                if usb.uac_version.contains("UAC2") {
                    "USB EXCLUSIVE (UAC2)".to_string()
                } else if usb.uac_version.contains("UAC1") {
                    "USB EXCLUSIVE (UAC1)".to_string()
                } else {
                    "USB EXCLUSIVE".to_string()
                }
            } else if g.output_mode == OutputMode::AndroidDirect {
                if let Some(n) = neg {
                    if n.is_bit_perfect && system_mixer_bypassed {
                        "ANDROID 14+ BIT-PERFECT (USB HAL)".to_string()
                    } else if n.backend_label.contains("Fallback") {
                        "AUDIOTRACK (FALLBACK)".to_string()
                    } else {
                        "ANDROID DIRECT PCM".to_string()
                    }
                } else {
                    "ANDROID 14+ BIT-PERFECT (USB HAL)".to_string()
                }
            } else {
                g.output_mode.label().to_uppercase()
            }
        } else {
            match g.output_mode {
                OutputMode::AndroidDirect => {
                    if let Some(n) = neg {
                        if n.is_bit_perfect && system_mixer_bypassed {
                            "ANDROID 14+ BIT-PERFECT (USB HAL)".to_string()
                        } else if n.backend_label.contains("Fallback") {
                            "AUDIOTRACK (FALLBACK)".to_string()
                        } else {
                            "ANDROID DIRECT PCM".to_string()
                        }
                    } else {
                        "ANDROID 14+ BIT-PERFECT (USB HAL)".to_string()
                    }
                }
                OutputMode::Aaudio => "AAUDIO".to_string(),
                OutputMode::OpenslEs => "OPENSL ES".to_string(),
                OutputMode::AudioTrack => "AUDIOTRACK".to_string(),
                OutputMode::UsbExclusive => "USB EXCLUSIVE".to_string(),
                OutputMode::Auto => {
                    if let Some(n) = neg {
                        if n.backend_label.contains("OpenSL") {
                            "OPENSL ES".to_string()
                        } else if n.backend_label.contains("AAudio") {
                            "AAUDIO".to_string()
                        } else {
                            n.backend_label.to_uppercase()
                        }
                    } else {
                        "AUTO".to_string()
                    }
                }
            }
        };

        let output_device_name = if is_usb_exclusive {
            g.usb_conn
                .as_ref()
                .map(|usb| usb.device_name.clone())
                .unwrap_or_else(|| "—".to_string())
        } else {
            g.telemetry
                .device_name
                .clone()
                .or_else(|| neg.and_then(|n| n.device_name.clone()))
                .unwrap_or_else(|| "—".to_string())
        };

        let codec = track
            .map(|t| t.codec_name.clone())
            .unwrap_or_else(|| "Idle".to_string());

        let (sample_peak_db, clipped_samples, invalid_samples) = g
            .signal_stats
            .lock()
            .map(|s| (s.peak_dbfs(), s.clipped_samples, s.invalid_samples))
            .unwrap_or((-120.0, 0, 0));
        let waterline_ms = g.buffer_waterline_ms.load(Ordering::Relaxed) as u32;
        let uac_version = g
            .usb_conn
            .as_ref()
            .map(|u| u.uac_version.clone())
            .unwrap_or_default();
        let output_channels = neg
            .map(|n| n.channels)
            .unwrap_or_else(|| track.map(|t| t.channels).unwrap_or(0));

        let snap = SignalPathSnapshot {
            source_format: codec.clone(),
            source_codec: codec,
            source_sample_rate: source_rate,
            source_bit_depth: source_bits,
            source_bitrate_kbps: track.map(|t| t.bitrate_kbps).unwrap_or(0),
            source_channels: track.map(|t| t.channels).unwrap_or(0),
            source_path_or_server: track
                .map(|t| t.source_path_or_server.clone())
                .unwrap_or_default(),
            decoder: match track.map(|t| &t.kind) {
                Some(SourceKind::Dsd) => "Native DSD Reader".to_string(),
                Some(SourceKind::Pcm) => "Symphonia Lossless".to_string(),
                None => "—".to_string(),
            },
            dsp_status,
            bit_perfect: bp,
            bit_perfect_active,
            decoding_precision,
            bit_perfect_blockers,
            volume_mapping_mode,
            system_mixer_bypassed,
            format_negotiation_status,
            active_peq_bands: active_peq,
            active_dsp_list,
            resampled,
            output_mode,
            output_device_name,
            output_backend: neg
                .map(|n| n.backend_label.clone())
                .unwrap_or_else(|| "—".to_string()),
            output_sample_rate: out_rate,
            output_bit_depth: neg.map(|n| n.bit_depth).unwrap_or(0),
            output_channels,
            is_dop,
            is_raw_dsd,
            feedback_hz: g.telemetry.feedback_hz,
            feedback_rate_hz: g.telemetry.feedback_hz,
            feedback_stale: g.telemetry.feedback_stale,
            hardware_volume_db: g.hardware_volume_db,
            hardware_volume_readback_db: g.hardware_volume_readback_db,
            hw_volume_locked: g.hw_volume_locked,
            digital_volume_db: effective_dsp_cfg.digital_volume_db as f32,
            urb_errors: g.telemetry.urb_errors,
            underruns: g.telemetry.underruns,
            audio_session_id: g.telemetry.audio_session_id,
            is_playing: g.is_playing.load(Ordering::Relaxed),
            test_tone: g.test_tone_enabled.load(Ordering::Relaxed),
            buffer_waterline_ms: waterline_ms.max(g.telemetry.buffer_waterline_ms),
            iso_in_flight: g.telemetry.iso_in_flight,
            iso_total_urbs: g.telemetry.iso_total_urbs,
            sample_peak_db,
            clipped_samples,
            invalid_samples,
            has_hardware_volume: has_hw_vol,
            usb_vid_pid: String::new(),
            uac_version,
        };
        serde_json::to_string(&snap).unwrap_or_else(|_| "{}".to_string())
    }

    pub fn diagnostics_json(&self) -> String {
        let g = lock_or_recover(&self.inner);
        let snap = DiagnosticsSnapshot {
            usb_connected: g.usb_conn.is_some(),
            usb_device_name: g
                .usb_conn
                .as_ref()
                .map(|u| u.device_name.clone())
                .unwrap_or_default(),
            uac_version: g
                .usb_conn
                .as_ref()
                .map(|u| u.uac_version.clone())
                .unwrap_or_else(|| "—".to_string()),
            descriptor_tree: g
                .usb_conn
                .as_ref()
                .map(|u| u.descriptor_tree.clone())
                .unwrap_or_else(|| "No USB DAC connected.".to_string()),
            feedback_hz: g.telemetry.feedback_hz,
            feedback_outliers_rejected: g.telemetry.feedback_outliers_rejected,
            raw_feedback_hex: g.telemetry.last_raw_feedback_hex.clone(),
            urb_errors: g.telemetry.urb_errors,
            underruns: g.telemetry.underruns,
            active_alt_setting: g.telemetry.active_alt_setting,
            active_endpoint: g.telemetry.active_endpoint,
            last_error: g.last_error.clone(),
            last_error_code: g.last_error_code.clone(),
            recent_logs: g.recent_logs.iter().cloned().collect(),
        };
        serde_json::to_string(&snap).unwrap_or_else(|_| "{}".to_string())
    }
}

#[cfg(test)]
mod play_seq_tests {
    use std::collections::HashMap;
    use std::sync::atomic::Ordering;

    use super::*;

    fn usb_neg(rate: u32, bits: u8, bp: bool) -> NegotiatedFormat {
        NegotiatedFormat {
            sample_rate: rate,
            bit_depth: bits,
            channels: 2,
            is_raw_dsd: false,
            is_dop: false,
            is_bit_perfect: bp,
            system_mixer_bypassed: true,
            backend_label: "FIIO QX13 · UAC2".to_string(),
            device_name: Some("FIIO QX13".to_string()),
        }
    }

    #[test]
    fn ended_is_suppressed_when_stop_was_requested() {
        assert!(!should_emit_track_ended(true));
        assert!(should_emit_track_ended(false));
    }

    #[test]
    fn older_play_seq_does_not_start() {
        let eng = AudioEngine::new();
        eng.note_play_seq(5);
        let err = eng
            .play("file:///no/such/track.flac", HashMap::new(), 4)
            .unwrap_err();
        assert_eq!(err.code, "SUPERSEDED");
        let cur = eng.inner.lock().unwrap().play_seq.load(Ordering::SeqCst);
        assert_eq!(cur, 5);
    }

    #[test]
    fn note_play_seq_keeps_the_max() {
        let eng = AudioEngine::new();
        eng.note_play_seq(2);
        eng.note_play_seq(9);
        eng.note_play_seq(3);
        let cur = eng.inner.lock().unwrap().play_seq.load(Ordering::SeqCst);
        assert_eq!(cur, 9);
    }

    #[test]
    fn stale_prepare_next_does_not_open() {
        let eng = AudioEngine::new();
        eng.note_next_seq(8);
        let err = eng
            .prepare_next("file:///no/such/next.flac", HashMap::new(), 7)
            .unwrap_err();
        assert_eq!(err.code, "SUPERSEDED");
    }

    #[test]
    fn clear_next_on_idle_engine_is_safe() {
        let eng = AudioEngine::new();
        eng.clear_next();
        eng.clear_next();
    }

    #[test]
    fn pure_integer_pcm_allows_24bit_padded_to_32bit_usb() {
        let cfg = DspConfig::default(); // bit_perfect = true
        let neg = usb_neg(96_000, 32, true);
        assert!(can_use_pure_integer_pcm(&cfg, "auto", 96_000, 2, false, &neg));
        assert!(!can_use_pure_integer_pcm(&cfg, "auto", 96_000, 1, false, &neg));
        let blockers =
            compute_bit_perfect_blockers(&cfg, "auto", 96_000, 24, 2, false, Some(&neg), true);
        assert!(blockers.is_empty(), "expected no blockers, got {blockers:?}");
    }

    #[test]
    fn bit_perfect_blockers_catch_dsp_speed_resampling_and_truncation() {
        let mut cfg = DspConfig::default();
        cfg.bit_perfect = false;
        cfg.peq_enabled = true;
        cfg.peq_filters.push(PeqFilterSpec {
            enabled: true,
            filter_type: crate::dsp::FilterType::Peaking,
            freq_hz: 1000.0,
            gain_db: 2.0,
            q: 1.0,
        });
        cfg.convolver_enabled = true;
        cfg.convolver_ir_path = "/tmp/ir.wav".to_string();
        cfg.crossfeed_enabled = true;
        cfg.crossfeed_preset = Bs2bPreset::Default;
        cfg.replay_gain_db = -4.5;
        cfg.playback_speed = 1.25;
        cfg.digital_volume_db = -3.0;
        let neg = usb_neg(48_000, 16, false);

        assert!(!can_use_pure_integer_pcm(&cfg, "auto", 44_100, 2, false, &neg));
        let blockers =
            compute_bit_perfect_blockers(&cfg, "auto", 44_100, 24, 2, false, Some(&neg), false);
        for expected in [
            "EQ/DSP",
            "FIR Convolver",
            "BS2B Crossfeed",
            "ReplayGain",
            "Playback speed",
            "Digital volume",
            "Resampling",
            "Bit depth truncation",
            "System mixer",
        ] {
            assert!(
                blockers.iter().any(|b| b == expected),
                "missing blocker '{expected}' in {blockers:?}"
            );
        }
    }

    #[test]
    fn usb_exclusive_with_peq_does_not_report_system_mixer_blocker() {
        let mut cfg = DspConfig::default();
        cfg.bit_perfect = false;
        cfg.peq_enabled = true;
        cfg.peq_filters.push(PeqFilterSpec {
            enabled: true,
            filter_type: crate::dsp::FilterType::Peaking,
            freq_hz: 1000.0,
            gain_db: 2.0,
            q: 1.0,
        });
        let neg = usb_neg(96_000, 32, false);
        assert!(neg.system_mixer_bypassed);
        let blockers = compute_bit_perfect_blockers(
            &cfg,
            "auto",
            96_000,
            24,
            2,
            false,
            Some(&neg),
            neg.system_mixer_bypassed,
        );
        assert!(blockers.iter().any(|b| b == "EQ/DSP"));
        assert!(
            !blockers.iter().any(|b| b == "System mixer"),
            "USB Exclusive must never report System mixer blocker: {blockers:?}"
        );
    }

    #[test]
    fn digital_volume_under_bit_perfect_disables_pure_bypass() {
        let mut cfg = DspConfig::default();
        cfg.digital_volume_db = -6.0;
        let neg = usb_neg(96_000, 32, true);
        assert!(!can_use_pure_integer_pcm(&cfg, "digital", 96_000, 2, false, &neg));
        let blockers =
            compute_bit_perfect_blockers(&cfg, "digital", 96_000, 24, 2, false, Some(&neg), true);
        assert_eq!(blockers, vec!["Digital volume".to_string()]);
    }

    #[test]
    fn volume_mapping_mode_resolution() {
        assert_eq!(resolve_volume_mapping_mode("fixed_100", true, true), "fixed_100");
        assert_eq!(resolve_volume_mapping_mode("digital", true, true), "digital");
        assert_eq!(resolve_volume_mapping_mode("dac_hardware", false, true), "digital");
        assert_eq!(resolve_volume_mapping_mode("dac_hardware", true, true), "hardware_dac");
        assert_eq!(resolve_volume_mapping_mode("dac_hardware", true, false), "digital");
        assert_eq!(resolve_volume_mapping_mode("auto", true, true), "hardware_dac");
        assert_eq!(resolve_volume_mapping_mode("auto", false, true), "digital");
    }

    #[test]
    fn signal_path_exports_digital_volume_db_and_syncs_auto_without_hw_vol() {
        let eng = AudioEngine::new();
        eng.set_bit_perfect(true);
        eng.set_hardware_volume_db(-20.0);
        eng.set_digital_volume_db(-12.0);
        {
            let mut g = eng.inner.lock().unwrap();
            g.output_mode = OutputMode::UsbExclusive;
            g.usb_exclusive_cfg.volume_control_mode = "auto".to_string();
            g.usb_conn = Some(UsbConnectionInfo {
                fd: -1,
                raw_descriptors: Vec::new(),
                device_name: "KT USB Audio".to_string(),
                descriptor_tree: String::new(),
                uac_version: "UAC2".to_string(),
                has_volume_control: false,
            });
            g.negotiated = Some(usb_neg(96_000, 32, true));
            g.active_track = Some(TrackFormat {
                codec_name: "FLAC".to_string(),
                kind: SourceKind::Pcm,
                sample_rate: 96_000,
                dsd_sample_rate: 0,
                bit_depth: 24,
                bitrate_kbps: 2800,
                channels: 2,
                duration_ms: 180_000,
                uri: "file:///test.flac".to_string(),
                source_path_or_server: "Local".to_string(),
            });
        }

        let json_attenuated: serde_json::Value =
            serde_json::from_str(&eng.signal_path_json()).expect("valid json");
        assert_eq!(json_attenuated["volumeMappingMode"], "digital");
        assert_eq!(json_attenuated["hardwareVolumeDb"], -20.0);
        assert_eq!(json_attenuated["digitalVolumeDb"], -12.0);
        let blockers = json_attenuated["bitPerfectBlockers"]
            .as_array()
            .expect("blockers array");
        assert!(blockers.iter().any(|b| b == "Digital volume"));
        assert_eq!(json_attenuated["bitPerfectActive"], false);

        // Near-zero value snaps to exact 0.0 dB and re-enables pure integer PCM bypass.
        eng.set_digital_volume_db(-0.001);
        let json_full: serde_json::Value =
            serde_json::from_str(&eng.signal_path_json()).expect("valid json");
        assert_eq!(json_full["digitalVolumeDb"], 0.0);
        assert!(json_full["bitPerfectBlockers"].as_array().unwrap().is_empty());
        assert_eq!(json_full["bitPerfectActive"], true);

        let cfg = eng.inner.lock().unwrap().dsp_config.clone();
        let neg = usb_neg(96_000, 32, true);
        let eff_mode = resolve_volume_mapping_mode("auto", false, true);
        assert_eq!(eff_mode, "digital");
        assert!(can_use_pure_integer_pcm(&cfg, eff_mode, 96_000, 2, false, &neg));
    }

    #[test]
    fn signal_path_respects_runtime_hw_volume_failure() {
        let eng = AudioEngine::new();
        eng.set_bit_perfect(true);
        eng.set_hardware_volume_db(-20.0);
        eng.set_digital_volume_db(0.0);
        {
            let mut g = eng.inner.lock().unwrap();
            g.output_mode = OutputMode::UsbExclusive;
            g.usb_exclusive_cfg.volume_control_mode = "dac_hardware".to_string();
            g.usb_conn = Some(UsbConnectionInfo {
                fd: -1,
                raw_descriptors: Vec::new(),
                device_name: "BrokenFU DAC".to_string(),
                descriptor_tree: String::new(),
                uac_version: "UAC2".to_string(),
                has_volume_control: true,
            });
            g.negotiated = Some(usb_neg(96_000, 32, true));
            g.telemetry.has_hardware_volume = false;
        }
        let json: serde_json::Value =
            serde_json::from_str(&eng.signal_path_json()).expect("valid json");
        assert_eq!(json["volumeMappingMode"], "digital");
        assert_eq!(json["digitalVolumeDb"], -20.0);
        assert!(json["bitPerfectBlockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b == "Digital volume"));

        let mut cfg = DspConfig {
            bit_perfect: true,
            digital_volume_db: 0.0,
            ..DspConfig::default()
        };
        assert!(apply_usb_runtime_digital_volume_fallback(
            &mut cfg,
            -20.0,
            "dac_hardware",
            "digital",
            true,
            false,
        ));
        assert_eq!(cfg.digital_volume_db, -20.0);
        // Non-USB routes must never inherit default hardware_volume_db.
        let mut non_usb_cfg = DspConfig {
            bit_perfect: true,
            digital_volume_db: 0.0,
            ..DspConfig::default()
        };
        assert!(!apply_usb_runtime_digital_volume_fallback(
            &mut non_usb_cfg,
            -20.0,
            "auto",
            "digital",
            false,
            false,
        ));
        assert_eq!(non_usb_cfg.digital_volume_db, 0.0);
    }

    #[test]
    fn android_pcm_sinks_clamp_multichannel_to_stereo_and_preserve_mono() {
        let mut direct = DirectBitPerfectSink::new();
        let neg_direct_51 = direct
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 6,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("direct open 5.1");
        assert_eq!(neg_direct_51.channels, 2);

        let neg_direct_mono = direct
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 16,
                channels: 1,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("direct open mono");
        assert_eq!(neg_direct_mono.channels, 1);

        let mut compat = AudioTrackSink::new();
        let neg_compat_51 = compat
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 16,
                channels: 6,
                is_dsd: false,
                bit_perfect: false,
            })
            .expect("compat open 5.1");
        assert_eq!(neg_compat_51.channels, 2);

        let neg_compat_mono = compat
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 16,
                channels: 1,
                is_dsd: false,
                bit_perfect: false,
            })
            .expect("compat open mono");
        assert_eq!(neg_compat_mono.channels, 1);
    }

    #[test]
    fn remaps_mono_and_surround_to_stereo_without_clipping() {
        let mono_i32 = [100_000i32, -200_000, 300_000];
        let st_i32 = remap_pcm_i32_channels(&mono_i32, 1, 2);
        assert_eq!(st_i32, vec![100_000, 100_000, -200_000, -200_000, 300_000, 300_000]);

        let mono_f64 = [0.5f64, -0.25];
        assert_eq!(
            remap_pcm_f64_channels(&mono_f64, 1, 2),
            vec![0.5, 0.5, -0.25, -0.25]
        );

        // Full-scale 5.1 frame [L, R, C, LFE, SL, SR] must downmix strictly inside [-1.0, 1.0].
        let surr_f64 = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0];
        let down = remap_pcm_f64_channels(&surr_f64, 6, 2);
        assert_eq!(down.len(), 2);
        assert!(down[0] > 0.9 && down[0] <= 1.0, "down[0]={}", down[0]);
        assert!(down[1] > 0.9 && down[1] <= 1.0, "down[1]={}", down[1]);
    }

    #[test]
    fn seek_frame_math_uses_dsd_rate_for_raw_dsd() {
        // 1000 ms of DSD64 (2.8224 MHz) = 2_822_400 1-bit DSD frames, NOT 176_400 DoP frames.
        assert_eq!(frames_for_position_ms(1_000, true, 2_822_400, 176_400), 2_822_400);
        assert_eq!(frames_for_position_ms(1_000, false, 2_822_400, 176_400), 176_400);
    }

    #[test]
    fn channel_downmix_blocker_flags_mismatch_and_allows_exact_match() {
        let cfg = DspConfig::default(); // bit_perfect = true
        let neg = usb_neg(96_000, 32, true); // 2 channels

        let stereo = compute_bit_perfect_blockers(&cfg, "auto", 96_000, 24, 2, false, Some(&neg), true);
        assert!(stereo.is_empty(), "2->2 must stay bit-perfect: {stereo:?}");

        let surround = compute_bit_perfect_blockers(&cfg, "auto", 96_000, 24, 6, false, Some(&neg), true);
        assert!(
            surround.iter().any(|b| b == "Channel downmix"),
            "6->2 must report Channel downmix blocker: {surround:?}"
        );

        let mono = compute_bit_perfect_blockers(&cfg, "auto", 96_000, 24, 1, false, Some(&neg), true);
        assert!(
            mono.iter().any(|b| b == "Channel downmix"),
            "1->2 must report Channel downmix blocker: {mono:?}"
        );
    }

    #[test]
    fn signal_path_reports_digital_volume_dsp_status_when_bit_perfect_on() {
        let eng = AudioEngine::new();
        eng.set_bit_perfect(true);
        eng.set_digital_volume_db(-24.0);
        eng.set_output_mode(OutputMode::UsbExclusive);
        if let Ok(mut g) = eng.inner.lock() {
            g.usb_exclusive_cfg.volume_control_mode = "digital".to_string();
            g.usb_conn = Some(UsbConnectionInfo {
                fd: -1,
                raw_descriptors: Vec::new(),
                device_name: "MockDAC".to_string(),
                descriptor_tree: String::new(),
                uac_version: "UAC2 (2.0)".to_string(),
                has_volume_control: true,
            });
            g.active_track = Some(TrackFormat {
                uri: "file:///test.flac".to_string(),
                kind: SourceKind::Pcm,
                codec_name: "FLAC".to_string(),
                sample_rate: 96_000,
                bit_depth: 24,
                channels: 2,
                bitrate_kbps: 2800,
                duration_ms: 180_000,
                dsd_sample_rate: 0,
                source_path_or_server: "file:///test.flac".to_string(),
            });
            g.negotiated = Some(usb_neg(96_000, 32, true));
        }
        let sp: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        let dsp_status = sp["dspStatus"].as_str().unwrap_or("");
        assert!(
            dsp_status.contains("Digital Volume (-24.0 dB)"),
            "expected Digital Volume in dspStatus, got: {dsp_status}"
        );
        assert!(
            !dsp_status.contains("Requested"),
            "must not claim Bit-Perfect Bypass (Requested) while attenuating digitally: {dsp_status}"
        );
        assert_eq!(sp["bitPerfectActive"], false);
    }

    #[test]
    fn should_force_dsd_to_pcm_for_volume_protects_dsd_under_digital_attenuation() {
        assert!(should_force_dsd_to_pcm_for_volume(true, "digital", -20.0));
        assert!(should_force_dsd_to_pcm_for_volume(true, "digital", -0.5));
        assert!(!should_force_dsd_to_pcm_for_volume(true, "digital", 0.0));
        assert!(!should_force_dsd_to_pcm_for_volume(true, "hardware_dac", -20.0));
        assert!(!should_force_dsd_to_pcm_for_volume(true, "fixed_100", 0.0));
        assert!(!should_force_dsd_to_pcm_for_volume(false, "digital", -20.0));
    }

    #[test]
    fn switch_volume_control_mode_atomic_and_fixed_100_preserves_hw() {
        let eng = AudioEngine::new();
        eng.set_output_mode(OutputMode::UsbExclusive);
        {
            let mut g = eng.inner.lock().unwrap();
            g.usb_conn = Some(UsbConnectionInfo {
                fd: -1,
                raw_descriptors: Vec::new(),
                device_name: "QX13".to_string(),
                descriptor_tree: String::new(),
                uac_version: "UAC2".to_string(),
                has_volume_control: true,
            });
            g.hardware_volume_db = -25.0;
            g.dsp_config.digital_volume_db = 0.0;
            g.negotiated = Some(usb_neg(96_000, 32, true));
            g.is_playing.store(true, Ordering::SeqCst);
        }

        // Live USB switch hw -> digital immediately engages digital attenuation before playback lifts HW.
        eng.switch_volume_control_mode("digital", -25.0);
        {
            let g = eng.inner.lock().unwrap();
            assert_eq!(g.usb_exclusive_cfg.volume_control_mode, "digital");
            assert_eq!(g.dsp_config.digital_volume_db, -25.0);
            assert!(g.pending_volume_transition.is_some());
        }

        // Live USB switch digital -> dac_hardware keeps digital attenuation until playback confirms SET_CUR.
        eng.switch_volume_control_mode("dac_hardware", -25.0);
        {
            let g = eng.inner.lock().unwrap();
            assert_eq!(g.usb_exclusive_cfg.volume_control_mode, "dac_hardware");
            assert_eq!(g.hardware_volume_db, -25.0);
            assert_eq!(g.dsp_config.digital_volume_db, -25.0);
        }

        // Idle USB switch into fixed_100 clears digital attenuation without overwriting hardware_volume_db.
        eng.inner.lock().unwrap().is_playing.store(false, Ordering::SeqCst);
        eng.switch_volume_control_mode("fixed_100", 0.0);
        {
            let g = eng.inner.lock().unwrap();
            assert_eq!(g.usb_exclusive_cfg.volume_control_mode, "fixed_100");
            assert_eq!(g.dsp_config.digital_volume_db, 0.0);
            assert_eq!(g.hardware_volume_db, -25.0);
        }

        // snap_digital_gain eliminates the 6 ms full-scale ramp spike on instant fallback.
        let mut dsp = DspPipeline::new(DspConfig::default(), 48_000, 2);
        let mut cfg = DspConfig::default();
        cfg.digital_volume_db = -20.0;
        dsp.update_config(cfg);
        dsp.snap_digital_gain();
        let mut buf = vec![1.0f64; 4];
        dsp.apply_digital_volume_only(&mut buf);
        assert!(buf[0] < 0.11, "expected immediate -20 dB attenuation (~0.1), got {}", buf[0]);

        // Switching USB volume mode while on a non-USB route (AndroidDirect) keeps digital_volume_db at 0.0 dB.
        eng.set_output_mode(OutputMode::AndroidDirect);
        eng.switch_volume_control_mode("digital", -20.0);
        {
            let g = eng.inner.lock().unwrap();
            assert_eq!(g.usb_exclusive_cfg.volume_control_mode, "digital");
            assert_eq!(g.dsp_config.digital_volume_db, 0.0);
            assert!(g.pending_volume_transition.is_none());
        }
    }

    #[test]
    fn runtime_stall_persists_digital_volume_to_engine_and_signal_path() {
        let eng = AudioEngine::new();
        eng.set_bit_perfect(true);
        eng.set_output_mode(OutputMode::UsbExclusive);
        {
            let mut g = eng.inner.lock().unwrap();
            g.usb_exclusive_cfg.volume_control_mode = "dac_hardware".to_string();
            g.hardware_volume_db = -20.0;
            g.dsp_config.digital_volume_db = 0.0;
            g.usb_conn = Some(UsbConnectionInfo {
                fd: -1,
                raw_descriptors: Vec::new(),
                device_name: "StallDAC".to_string(),
                descriptor_tree: String::new(),
                uac_version: "UAC2".to_string(),
                has_volume_control: true,
            });
            g.negotiated = Some(usb_neg(96_000, 32, true));
            g.telemetry.has_hardware_volume = false;

            // Mirror playback-loop STALL fallback: flip u.has_volume_control = false AND persist digital_volume_db.
            let mut cfg = g.dsp_config.clone();
            let applied = apply_usb_runtime_digital_volume_fallback(
                &mut cfg,
                g.hardware_volume_db,
                &g.usb_exclusive_cfg.volume_control_mode,
                "digital",
                true,
                false,
            );
            assert!(applied);
            g.dsp_config.digital_volume_db = cfg.digital_volume_db;
            if let Some(u) = g.usb_conn.as_mut() {
                u.has_volume_control = false;
            }
        }

        let sp: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp["volumeMappingMode"], "digital");
        assert_eq!(sp["digitalVolumeDb"], -20.0);
        assert_eq!(sp["bitPerfectActive"], false);
        assert!(sp["bitPerfectBlockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b == "Digital volume"));

        // Raising digital volume to 0 dB later must stay at 0 dB (not snap back to stale hw -20 dB).
        eng.set_digital_volume_db(0.0);
        let sp2: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp2["digitalVolumeDb"], 0.0);
        assert_eq!(sp2["bitPerfectActive"], true);
    }

    #[test]
    fn hw_volume_rate_limiter_coalesces_rapid_drags_and_flushes_final_value() {
        let mut limiter = HardwareVolumeRateLimiter::new(-20.0, Duration::from_millis(28));
        let t0 = Instant::now();
        // Tiny change <= 0.05 dB is ignored.
        assert_eq!(limiter.poll(-20.03, t0), None);
        // First meaningful update goes through immediately.
        assert_eq!(limiter.poll(-22.0, t0), Some(-22.0));
        // Rapid drags within 28 ms coalesce (suppressed).
        assert_eq!(limiter.poll(-24.0, t0 + Duration::from_millis(10)), None);
        assert_eq!(limiter.poll(-26.0, t0 + Duration::from_millis(20)), None);
        // Once min_interval elapses, the latest resting value is emitted.
        assert_eq!(limiter.poll(-26.0, t0 + Duration::from_millis(28)), Some(-26.0));
        // Repeated identical resting value does not re-emit.
        assert_eq!(limiter.poll(-26.0, t0 + Duration::from_millis(60)), None);
    }

    #[test]
    fn play_test_tone_toggle_off_clears_state() {
        let eng = AudioEngine::new();
        {
            let g = eng.inner.lock().unwrap();
            g.test_tone_enabled.store(true, Ordering::SeqCst);
            g.is_playing.store(true, Ordering::SeqCst);
        }
        eng.play_test_tone(false).expect("toggle off succeeds");
        let g = eng.inner.lock().unwrap();
        assert!(!g.test_tone_enabled.load(Ordering::SeqCst));
        assert!(!g.is_playing.load(Ordering::SeqCst));
    }

    #[test]
    fn classify_hw_volume_readback_distinguishes_matched_quantized_and_locked() {
        let matched = classify_hw_volume_readback(
            -20.0,
            HardwareVolumeReadback {
                actual_db: -20.0,
                min_db: -60.0,
                max_db: 0.0,
                res_db: 0.5,
            },
        );
        assert_eq!(
            matched,
            HardwareVolumeReadbackOutcome::Matched { actual_db: -20.0 }
        );

        let quantized = classify_hw_volume_readback(
            -20.2,
            HardwareVolumeReadback {
                actual_db: -21.0,
                min_db: -60.0,
                max_db: 0.0,
                res_db: 1.0,
            },
        );
        assert_eq!(
            quantized,
            HardwareVolumeReadbackOutcome::Quantized { actual_db: -21.0 }
        );

        let locked = classify_hw_volume_readback(
            -20.0,
            HardwareVolumeReadback {
                actual_db: 0.0,
                min_db: -60.0,
                max_db: 0.0,
                res_db: 0.5,
            },
        );
        assert_eq!(
            locked,
            HardwareVolumeReadbackOutcome::Locked { actual_db: 0.0 }
        );
    }

    #[test]
    fn signal_path_exports_readback_db_and_hw_volume_locked() {
        let eng = AudioEngine::new();
        {
            let mut g = eng.inner.lock().unwrap();
            g.hardware_volume_readback_db = Some(-18.5);
            g.hw_volume_locked = false;
        }
        let sp: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp["hardwareVolumeReadbackDb"], -18.5);
        assert_eq!(sp["hwVolumeLocked"], false);

        {
            let mut g = eng.inner.lock().unwrap();
            g.hardware_volume_readback_db = Some(0.0);
            g.hw_volume_locked = true;
        }
        let sp2: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp2["hardwareVolumeReadbackDb"], 0.0);
        assert_eq!(sp2["hwVolumeLocked"], true);

        eng.set_output_mode(OutputMode::AndroidDirect);
        let sp3: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert!(sp3["hardwareVolumeReadbackDb"].is_null());
        assert_eq!(sp3["hwVolumeLocked"], false);
    }

    #[test]
    fn should_force_dsd_to_pcm_covers_multichannel_dsp_duck_and_digital_vol() {
        assert!(!should_force_dsd_to_pcm(true, true, 2, "hardware_dac", 0.0, 0.0));
        assert!(should_force_dsd_to_pcm(true, false, 2, "hardware_dac", 0.0, 0.0));
        assert!(should_force_dsd_to_pcm(true, true, 6, "hardware_dac", 0.0, 0.0));
        assert!(should_force_dsd_to_pcm(true, true, 2, "hardware_dac", 0.0, -12.0));
        assert!(should_force_dsd_to_pcm(true, true, 2, "digital", -6.0, 0.0));
        assert!(!should_force_dsd_to_pcm(false, false, 6, "digital", -12.0, -12.0));
    }

    #[test]
    fn bit_perfect_blockers_include_dsd_to_pcm_and_channel_downmix() {
        let cfg = DspConfig::default();
        let pcm_neg = NegotiatedFormat {
            sample_rate: 176_400,
            bit_depth: 24,
            channels: 2,
            is_dop: false,
            is_raw_dsd: false,
            is_bit_perfect: false,
            system_mixer_bypassed: true,
            backend_label: "USB Exclusive".to_string(),
            device_name: Some("TestDAC".to_string()),
        };
        let blockers = compute_bit_perfect_blockers(
            &cfg,
            "hardware_dac",
            176_400,
            1,
            6,
            true,
            Some(&pcm_neg),
            true,
        );
        assert!(blockers.iter().any(|b| b == "DSD to PCM"), "got {blockers:?}");
        assert!(
            blockers.iter().any(|b| b == "Channel downmix"),
            "got {blockers:?}"
        );
    }

    #[test]
    fn evaluate_hw_volume_readback_sync_handles_coarse_step_toctou_and_unlock() {
        let coarse_rb = HardwareVolumeReadback {
            actual_db: -21.0,
            min_db: -60.0,
            max_db: 0.0,
            res_db: 3.0,
        };
        // Within one wRES step -> keep target so repeated fine presses accumulate.
        assert_eq!(
            evaluate_hw_volume_readback_sync(-20.0, -20.0, false, coarse_rb),
            (-21.0, false, false, false)
        );
        // Stale TOCTOU target -> discard without updating or emitting.
        assert_eq!(
            evaluate_hw_volume_readback_sync(-20.0, -18.0, false, coarse_rb),
            (-21.0, false, false, false)
        );
        // Locked DAC stuck at 0 dB -> snap target back, mark locked, emit.
        let locked_rb = HardwareVolumeReadback {
            actual_db: 0.0,
            min_db: -60.0,
            max_db: 0.0,
            res_db: 0.5,
        };
        assert_eq!(
            evaluate_hw_volume_readback_sync(-20.0, -20.0, false, locked_rb),
            (0.0, true, true, true)
        );
        // Matched after previous lock -> clear lock and emit unlock event.
        let matched_rb = HardwareVolumeReadback {
            actual_db: -20.0,
            min_db: -60.0,
            max_db: 0.0,
            res_db: 0.5,
        };
        assert_eq!(
            evaluate_hw_volume_readback_sync(-20.0, -20.0, true, matched_rb),
            (-20.0, false, false, true)
        );
    }

    #[test]
    fn quadraphonic_downmix_preserves_lr_separation() {
        // Pure FL + RL frame should land strongly on L and stay silent on R.
        let src_f64 = vec![1.0, 0.0, 0.5, 0.0];
        let out_f64 = remap_pcm_f64_channels(&src_f64, 4, 2);
        assert_eq!(out_f64.len(), 2);
        assert!(out_f64[0] > 0.7, "expected strong L signal, got {}", out_f64[0]);
        assert!(out_f64[1].abs() < 1e-6, "expected silent R, got {}", out_f64[1]);

        let half = i32::MAX / 2;
        let src_i32 = vec![0, half, 0, half / 2];
        let out_i32 = remap_pcm_i32_channels(&src_i32, 4, 2);
        assert_eq!(out_i32.len(), 2);
        assert_eq!(out_i32[0], 0, "expected silent L, got {}", out_i32[0]);
        assert!(out_i32[1] > half / 2, "expected strong R signal, got {}", out_i32[1]);
    }

    #[test]
    fn detach_and_non_usb_mode_reset_digital_volume_to_zero() {
        let eng = AudioEngine::new();
        eng.set_digital_volume_db(-18.0);
        assert!((eng.inner.lock().unwrap().dsp_config.digital_volume_db - (-18.0)).abs() < 0.01);
        eng.set_output_mode(OutputMode::AndroidDirect);
        assert_eq!(eng.inner.lock().unwrap().dsp_config.digital_volume_db, 0.0);

        eng.set_digital_volume_db(-12.0);
        eng.set_duck_gain_db(-12.0);
        eng.detach_usb_dac();
        let g = eng.inner.lock().unwrap();
        assert_eq!(g.dsp_config.digital_volume_db, 0.0);
        assert_eq!(g.dsp_config.duck_gain_db, 0.0);
        assert!(!g.active_sink_is_usb);
    }

    #[test]
    fn http_ring_slots_enforce_minimum_128_and_cap_256() {
        assert!(is_http_stream_uri("http://192.168.1.10:8096/Audio/1/stream"));
        assert!(is_http_stream_uri("HTTPS://example.com/track.flac"));
        assert!(is_http_stream_uri("  http://lan/stream.flac"));
        assert!(!is_http_stream_uri("file:///storage/emulated/0/a.flac"));
        assert!(!is_http_stream_uri("/data/cache/song.flac"));

        // Local files keep original (bg_buffer_ms / 20).clamp(32, 256).
        assert_eq!(compute_chunk_ring_slots(500, false), 32);
        assert_eq!(compute_chunk_ring_slots(1000, false), 50);
        assert_eq!(compute_chunk_ring_slots(8000, false), 256);

        // HTTP streams enforce at least 128 slots and stay capped at 256.
        assert_eq!(compute_chunk_ring_slots(500, true), 128);
        assert_eq!(compute_chunk_ring_slots(1500, true), 128);
        assert_eq!(compute_chunk_ring_slots(3000, true), 150);
        assert_eq!(compute_chunk_ring_slots(8000, true), 256);
    }

    #[test]
    fn wait_for_http_buffer_skips_local_and_exits_immediately_on_interrupts() {
        let ring = Arc::new(AtomicU64::new(0));
        let stop = AtomicBool::new(false);
        let paused = AtomicBool::new(false);
        let seek_gen = AtomicU64::new(0);
        let finished = AtomicBool::new(false);
        let target = ring_frames_for_ms(350, 96_000, false, 0);
        assert_eq!(target, 33_600);
        assert_eq!(ring_frames_for_ms(250, 88_200, true, 2_822_400), 88_200);

        // Local file skips immediately.
        let t0 = Instant::now();
        assert_eq!(
            wait_for_http_buffer(
                false,
                &ring,
                target,
                Duration::from_millis(1200),
                &stop,
                &paused,
                &seek_gen,
                0,
                &finished,
            ),
            BufferWaitOutcome::Skipped
        );
        assert!(t0.elapsed() < Duration::from_millis(50));

        // Short track / EndOfStream exits immediately without waiting for timeout.
        finished.store(true, Ordering::Release);
        let t1 = Instant::now();
        assert_eq!(
            wait_for_http_buffer(
                true,
                &ring,
                target,
                Duration::from_millis(1200),
                &stop,
                &paused,
                &seek_gen,
                0,
                &finished,
            ),
            BufferWaitOutcome::DecoderFinished
        );
        assert!(t1.elapsed() < Duration::from_millis(50));
        finished.store(false, Ordering::Release);

        // stop_flag exits immediately.
        stop.store(true, Ordering::SeqCst);
        let t2 = Instant::now();
        assert_eq!(
            wait_for_http_buffer(
                true,
                &ring,
                target,
                Duration::from_millis(1200),
                &stop,
                &paused,
                &seek_gen,
                0,
                &finished,
            ),
            BufferWaitOutcome::Interrupted
        );
        assert!(t2.elapsed() < Duration::from_millis(50));
        stop.store(false, Ordering::SeqCst);

        // pause exits immediately.
        paused.store(true, Ordering::SeqCst);
        let t3 = Instant::now();
        assert_eq!(
            wait_for_http_buffer(
                true,
                &ring,
                target,
                Duration::from_millis(1200),
                &stop,
                &paused,
                &seek_gen,
                0,
                &finished,
            ),
            BufferWaitOutcome::Interrupted
        );
        assert!(t3.elapsed() < Duration::from_millis(50));
        paused.store(false, Ordering::SeqCst);

        // seek_gen mismatch exits immediately.
        seek_gen.store(2, Ordering::SeqCst);
        let t4 = Instant::now();
        assert_eq!(
            wait_for_http_buffer(
                true,
                &ring,
                target,
                Duration::from_millis(1200),
                &stop,
                &paused,
                &seek_gen,
                1,
                &finished,
            ),
            BufferWaitOutcome::Interrupted
        );
        assert!(t4.elapsed() < Duration::from_millis(50));

        // Ready as soon as ring reaches target.
        let ring_bg = ring.clone();
        let feeder = thread::spawn(move || {
            thread::sleep(Duration::from_millis(15));
            ring_bg.store(33_600, Ordering::Relaxed);
        });
        assert_eq!(
            wait_for_http_buffer(
                true,
                &ring,
                target,
                Duration::from_millis(500),
                &stop,
                &paused,
                &seek_gen,
                2,
                &finished,
            ),
            BufferWaitOutcome::Ready
        );
        let _ = feeder.join();
    }

    #[test]
    fn http_rebuffer_hysteresis_respects_source_and_usb_waterline() {
        assert!(!should_trigger_http_rebuffer(
            false,
            true,
            0,
            Duration::from_secs(1),
            true
        ));
        assert!(!should_trigger_http_rebuffer(
            true,
            true,
            64,
            Duration::from_millis(20),
            false
        ));
        assert!(should_trigger_http_rebuffer(
            true,
            true,
            64,
            Duration::from_millis(64),
            false
        ));
        assert!(should_trigger_http_rebuffer(
            true,
            true,
            64,
            Duration::from_millis(5),
            true
        ));
        assert!(should_trigger_http_rebuffer(
            true,
            false,
            64,
            Duration::from_millis(2),
            false
        ));
    }

    #[test]
    fn signal_path_reports_hardware_dac_while_playing_usb_exclusive() {
        let eng = AudioEngine::new();
        eng.set_output_mode(OutputMode::UsbExclusive);
        eng.set_hardware_volume_db(-5.0);
        {
            let mut g = eng.inner.lock().unwrap();
            g.is_playing.store(true, Ordering::SeqCst);
            g.active_sink_is_usb = true;
            g.usb_exclusive_cfg.volume_control_mode = "auto".to_string();
            g.usb_conn = Some(UsbConnectionInfo {
                fd: -1,
                raw_descriptors: Vec::new(),
                device_name: "FIIO QX13".to_string(),
                descriptor_tree: String::new(),
                uac_version: "UAC2".to_string(),
                has_volume_control: true,
            });
            g.negotiated = Some(usb_neg(96_000, 32, true));
            g.telemetry.has_hardware_volume = true;
        }

        let sp_auto: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp_auto["volumeMappingMode"], "hardware_dac");
        assert_eq!(sp_auto["hardwareVolumeDb"], -5.0);

        {
            let mut g = eng.inner.lock().unwrap();
            g.usb_exclusive_cfg.volume_control_mode = "dac_hardware".to_string();
        }
        let sp_hw: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp_hw["volumeMappingMode"], "hardware_dac");

        {
            let mut g = eng.inner.lock().unwrap();
            g.usb_exclusive_cfg.volume_control_mode = "digital".to_string();
        }
        let sp_dig: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp_dig["volumeMappingMode"], "digital");

        {
            let mut g = eng.inner.lock().unwrap();
            g.usb_exclusive_cfg.volume_control_mode = "fixed_100".to_string();
        }
        let sp_fixed: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp_fixed["volumeMappingMode"], "fixed_100");

        // When active sink is not USB Exclusive, signal_path_json reports digital even with USB attached.
        {
            let mut g = eng.inner.lock().unwrap();
            g.usb_exclusive_cfg.volume_control_mode = "auto".to_string();
            g.active_sink_is_usb = false;
        }
        let sp_non_usb: serde_json::Value = serde_json::from_str(&eng.signal_path_json()).unwrap();
        assert_eq!(sp_non_usb["volumeMappingMode"], "digital");
    }

    #[test]
    fn reopen_hw_vol_policy_reapplies_only_in_hardware_dac_mode() {
        assert!(should_reapply_hw_vol_after_reopen(true, "hardware_dac"));
        assert!(!should_reapply_hw_vol_after_reopen(true, "fixed_100"));
        assert!(!should_reapply_hw_vol_after_reopen(true, "digital"));
        assert!(!should_reapply_hw_vol_after_reopen(false, "hardware_dac"));
    }

    #[test]
    fn lan_http_uri_detection_and_prebuffer_policy() {
        for lan_uri in [
            "http://localhost:8096/Audio/1/stream",
            "http://127.0.0.1:8096/Audio/1/stream",
            "http://10.0.0.5:8096/track.flac",
            "http://172.16.0.1:8096/track.flac",
            "http://172.31.255.10:8096/track.flac",
            "http://192.168.1.106:8096/Audio/1/stream?static=true",
            "http://user:pass@192.168.1.106:8096/Audio/1/stream",
            "http://nas.local:8096/Audio/1/stream",
            "http://[::1]:8096/Audio/1/stream",
            "http://[fc00::1]:8096/Audio/1/stream",
            "http://[fd12:3456::1]:8096/Audio/1/stream",
            "http://[fe80::1%eth0]:8096/Audio/1/stream",
            "https://[::ffff:192.168.1.106]:8443/stream",
        ] {
            assert!(is_lan_http_uri(lan_uri), "expected LAN URI: {lan_uri}");
            assert_eq!(
                http_initial_prebuffer_policy(lan_uri),
                (100, Duration::from_millis(600)),
                "unexpected LAN policy for {lan_uri}"
            );
        }

        for wan_or_local_file in [
            "https://jellyfin.toilafadex.stream/Audio/1/stream?static=true",
            "http://172.15.0.1:8096/track.flac",
            "http://172.32.0.1:8096/track.flac",
            "https://192.168.1.106.evil.com/track.flac",
            "https://localhost.example.com/track.flac",
            "file:///storage/emulated/0/Music/a.flac",
            "/data/cache/song.flac",
        ] {
            assert!(
                !is_lan_http_uri(wan_or_local_file),
                "expected non-LAN URI: {wan_or_local_file}"
            );
            assert_eq!(
                http_initial_prebuffer_policy(wan_or_local_file),
                (350, Duration::from_millis(1200)),
                "unexpected WAN policy for {wan_or_local_file}"
            );
        }
    }
}
