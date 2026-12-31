//! Shared `AudioSink` trait implemented by all 4 multi-output backends:
//! 1. `UsbExclusiveSink` (UAPP-style direct `usbdevfs` UAC1/UAC2)
//! 2. `DirectBitPerfectSink` (Android 14+ `MIXER_BEHAVIOR_BIT_PERFECT` / Direct PCM)
//! 3. `OboeSink` (AAudio / OpenSL ES dynamic native FFI)
//! 4. `AudioTrackSink` (maximum compatibility AudioTrack fallback)

pub mod audio_track;
pub mod direct_bit_perfect;
pub mod oboe;
pub mod usb_exclusive;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputMode {
    Auto,
    UsbExclusive,
    AndroidDirect,
    Aaudio,
    OpenslEs,
    AudioTrack,
}

impl OutputMode {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "usb_exclusive" | "usb" => OutputMode::UsbExclusive,
            "android_direct" | "direct" => OutputMode::AndroidDirect,
            "aaudio" => OutputMode::Aaudio,
            "opensl_es" | "opensles" | "opensl" => OutputMode::OpenslEs,
            "audio_track" | "audiotrack" => OutputMode::AudioTrack,
            _ => OutputMode::Auto,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            OutputMode::Auto => "Auto",
            OutputMode::UsbExclusive => "USB Exclusive (UAPP)",
            OutputMode::AndroidDirect => "Android Direct / Bit-Perfect",
            OutputMode::Aaudio => "AAudio",
            OutputMode::OpenslEs => "OpenSL ES",
            OutputMode::AudioTrack => "AudioTrack",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamConfig {
    pub sample_rate: u32,
    pub bit_depth: u8,
    pub channels: u16,
    pub is_dsd: bool,
    pub bit_perfect: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NegotiatedFormat {
    pub sample_rate: u32,
    pub bit_depth: u8,
    pub channels: u16,
    pub is_raw_dsd: bool,
    pub is_dop: bool,
    pub is_bit_perfect: bool,
    pub system_mixer_bypassed: bool,
    pub backend_label: String,
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SinkTelemetry {
    pub feedback_hz: f64,
    pub feedback_stale: bool,
    pub feedback_outliers_rejected: u64,
    pub last_raw_feedback_hex: String,
    pub urb_errors: u64,
    pub underruns: u64,
    pub active_alt_setting: Option<u8>,
    pub active_endpoint: Option<u8>,
    pub audio_session_id: i32,
    pub iso_in_flight: u32,
    pub iso_total_urbs: u32,
    pub buffer_waterline_ms: u32,
    pub has_hardware_volume: bool,
    pub device_name: Option<String>,
    pub system_mixer_bypassed: Option<bool>,
}

impl Default for SinkTelemetry {
    fn default() -> Self {
        Self {
            feedback_hz: 0.0,
            feedback_stale: false,
            feedback_outliers_rejected: 0,
            last_raw_feedback_hex: String::new(),
            urb_errors: 0,
            underruns: 0,
            active_alt_setting: None,
            active_endpoint: None,
            audio_session_id: -1,
            iso_in_flight: 0,
            iso_total_urbs: 0,
            buffer_waterline_ms: 0,
            has_hardware_volume: false,
            device_name: None,
            system_mixer_bypassed: None,
        }
    }
}

/// Actual hardware volume reported by a UAC `GET_CUR` readback transfer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HardwareVolumeReadback {
    pub actual_db: f32,
    pub res_db: f32,
    pub min_db: f32,
    pub max_db: f32,
}

pub trait AudioSink: Send {
    fn name(&self) -> &str;

    /// Opens or reconfigures the sink hardware clock for `cfg`.
    fn open(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String>;

    /// Writes interleaved PCM `i32` frames (left-aligned or 24-bit in 32-bit container) or
    /// interleaved raw DSD bytes via `write_raw_dsd`.
    fn write_pcm_i32(&mut self, interleaved: &[i32], bit_depth: u8) -> Result<usize, String>;

    /// Writes raw interleaved MSB-first DSD bytes (supported by USB Raw DSD AltSettings).
    fn write_raw_dsd(&mut self, _interleaved_msb: &[u8]) -> Result<usize, String> {
        Err("Raw DSD output not supported by this sink".to_string())
    }

    /// Sets hardware volume in dB (`<= 0.0`) when supported by the backend.
    fn set_hardware_volume_db(&mut self, _db: f32) -> Result<(), String> {
        Ok(())
    }

    /// Reads back the DAC's actual hardware volume (`GET_CUR`). Returns `None` if unsupported or stalled.
    fn read_hardware_volume_readback(&mut self) -> Option<HardwareVolumeReadback> {
        None
    }

    /// Hot-updates the active volume control mode (`auto`, `dac_hardware`, `digital`, `fixed_100`).
    fn set_volume_control_mode(&mut self, _mode: &str) {}

    /// Atomically transitions between volume control modes, draining in-flight buffers
    /// and ordering attenuation before lifting the other stage to prevent 0 dB spikes.
    /// Returns `Ok(true)` when the sink now actively enforces hardware volume attenuation.
    fn transition_volume_mode(
        &mut self,
        _prev_mode: &str,
        next_mode: &str,
        _target_db: f32,
    ) -> Result<bool, String> {
        self.set_volume_control_mode(next_mode);
        Ok(false)
    }

    /// Marks hardware Feature Unit volume control as unavailable for this sink instance.
    fn mark_hardware_volume_unavailable(&mut self) {}

    /// Flushes any residual buffered samples at end-of-stream (e.g. zero-padding a final USB URB).
    fn flush(&mut self) {}

    /// Immediately pauses/flushes in-flight buffers (e.g. discards URBs on USB detach).
    fn pause(&mut self);

    /// Closes the stream and releases kernel/hardware resources cleanly without pop.
    fn close(&mut self);

    fn telemetry(&self) -> SinkTelemetry {
        SinkTelemetry::default()
    }
}
