//! `AudioTrackSink`: Maximum compatibility standard Android `AudioTrack` fallback.

use crate::sink::{AudioSink, NegotiatedFormat, SinkTelemetry, StreamConfig};

pub struct AudioTrackSink {
    sample_rate: u32,
    channels: u16,
    bit_depth: u8,
    opened: bool,
}

impl AudioTrackSink {
    pub fn new() -> Self {
        Self {
            sample_rate: 48_000,
            channels: 2,
            bit_depth: 16,
            opened: false,
        }
    }
}

impl AudioSink for AudioTrackSink {
    fn name(&self) -> &str {
        "AudioTrack"
    }

    fn open(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
        let out_channels: u16 = if cfg.channels == 1 { 1 } else { 2 };
        #[cfg(target_os = "android")]
        {
            let rc = crate::jni_bridge::compat_audio_track_open(
                cfg.sample_rate as i32,
                out_channels as i32,
                cfg.bit_depth as i32,
            );
            if rc < 0 {
                return Err("CompatAudioTrackBridge failed to open AudioTrack".to_string());
            }
        }
        self.sample_rate = cfg.sample_rate;
        self.channels = out_channels;
        self.bit_depth = cfg.bit_depth;
        self.opened = true;
        Ok(NegotiatedFormat {
            sample_rate: cfg.sample_rate,
            bit_depth: cfg.bit_depth,
            channels: out_channels,
            is_raw_dsd: false,
            is_dop: false,
            is_bit_perfect: false,
            system_mixer_bypassed: false,
            backend_label: "AudioTrack (Compat)".to_string(),
            device_name: None,
        })
    }

    fn write_pcm_i32(&mut self, interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
        if !self.opened {
            return Err("AudioTrackSink not opened".to_string());
        }
        let ch = self.channels.max(1) as usize;
        #[cfg(target_os = "android")]
        {
            let n = crate::jni_bridge::compat_audio_track_write(interleaved);
            if n < 0 {
                return Err(format!("CompatAudioTrackBridge write error: {n}"));
            }
            Ok((n as usize) / ch)
        }
        #[cfg(not(target_os = "android"))]
        {
            Ok(interleaved.len() / ch)
        }
    }

    fn pause(&mut self) {
        #[cfg(target_os = "android")]
        crate::jni_bridge::compat_audio_track_pause();
    }

    fn close(&mut self) {
        if self.opened {
            #[cfg(target_os = "android")]
            crate::jni_bridge::compat_audio_track_close();
            self.opened = false;
        }
    }

    fn telemetry(&self) -> SinkTelemetry {
        #[cfg(target_os = "android")]
        let audio_session_id = crate::jni_bridge::compat_audio_track_session_id();
        #[cfg(not(target_os = "android"))]
        let audio_session_id = -1;
        SinkTelemetry {
            feedback_hz: self.sample_rate as f64,
            audio_session_id,
            ..Default::default()
        }
    }
}

impl Drop for AudioTrackSink {
    fn drop(&mut self) {
        self.close();
    }
}
