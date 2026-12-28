//! `DirectBitPerfectSink`: Android 14+ `MIXER_BEHAVIOR_BIT_PERFECT` & Direct PCM sink.
//!
//! Delegates AudioTrack creation/routing to Kotlin `DirectAudioTrackBridge` via JNI so it can
//! query `AudioManager.getSupportedMixerAttributes()` and configure preferred bit-perfect mixer
//! attributes on API 34+, falling back cleanly to Direct PCM or standard AudioTrack.

use crate::sink::{AudioSink, NegotiatedFormat, SinkTelemetry, StreamConfig};

pub struct DirectBitPerfectSink {
    sample_rate: u32,
    channels: u16,
    bit_depth: u8,
    opened: bool,
}

impl DirectBitPerfectSink {
    pub fn new() -> Self {
        Self {
            sample_rate: 48_000,
            channels: 2,
            bit_depth: 24,
            opened: false,
        }
    }
}

impl AudioSink for DirectBitPerfectSink {
    fn name(&self) -> &str {
        "Android Direct / Bit-Perfect"
    }

    fn open(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
        #[cfg(target_os = "android")]
        {
            let bp = crate::jni_bridge::direct_audio_track_open(
                cfg.sample_rate as i32,
                cfg.channels as i32,
                cfg.bit_depth as i32,
                cfg.bit_perfect,
            );
            if bp < 0 {
                return Err("DirectAudioTrackBridge failed to open AudioTrack".to_string());
            }
            let is_bit_perfect_active = bp == 2;
            self.sample_rate = cfg.sample_rate;
            self.channels = cfg.channels;
            self.bit_depth = cfg.bit_depth;
            self.opened = true;
            let label = match bp {
                2 => "Android 14+ Bit-Perfect",
                1 => "Android Direct PCM",
                _ => "AudioTrack (Direct Fallback)",
            };
            Ok(NegotiatedFormat {
                sample_rate: self.sample_rate,
                bit_depth: self.bit_depth,
                channels: self.channels,
                is_raw_dsd: false,
                is_dop: false,
                is_bit_perfect: is_bit_perfect_active,
                backend_label: label.to_string(),
            })
        }
        #[cfg(not(target_os = "android"))]
        {
            self.sample_rate = cfg.sample_rate;
            self.channels = cfg.channels;
            self.bit_depth = cfg.bit_depth;
            self.opened = true;
            Ok(NegotiatedFormat {
                sample_rate: cfg.sample_rate,
                bit_depth: cfg.bit_depth,
                channels: cfg.channels,
                is_raw_dsd: false,
                is_dop: false,
                is_bit_perfect: false,
                backend_label: "Android Direct (Host Stub)".to_string(),
            })
        }
    }

    fn write_pcm_i32(&mut self, interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
        if !self.opened {
            return Err("DirectBitPerfectSink not opened".to_string());
        }
        let ch = self.channels.max(1) as usize;
        #[cfg(target_os = "android")]
        {
            let n = crate::jni_bridge::direct_audio_track_write(interleaved);
            Ok(if n >= 0 { (n as usize) / ch } else { 0 })
        }
        #[cfg(not(target_os = "android"))]
        {
            Ok(interleaved.len() / ch)
        }
    }

    fn pause(&mut self) {
        #[cfg(target_os = "android")]
        crate::jni_bridge::direct_audio_track_pause();
    }

    fn close(&mut self) {
        if self.opened {
            #[cfg(target_os = "android")]
            crate::jni_bridge::direct_audio_track_close();
            self.opened = false;
        }
    }

    fn telemetry(&self) -> SinkTelemetry {
        #[cfg(target_os = "android")]
        let audio_session_id = crate::jni_bridge::direct_audio_track_session_id();
        #[cfg(not(target_os = "android"))]
        let audio_session_id = -1;
        SinkTelemetry {
            feedback_hz: self.sample_rate as f64,
            audio_session_id,
            ..Default::default()
        }
    }
}

impl Drop for DirectBitPerfectSink {
    fn drop(&mut self) {
        self.close();
    }
}
