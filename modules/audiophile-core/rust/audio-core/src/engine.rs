//! Central thread-safe `AudioEngine` state machine coordinating:
//! - Unified decoder (`symphonia` + native `.dsf`/`.dff`) with `rtrb` lock-free ring buffer
//! - Gapless track preloading (`prepare_next`) — reconfigures DAC clock ONLY on rate/format change
//! - 64-bit float (`f64`) DSP pipeline (Bit-Perfect bypass, PEQ, ReplayGain, Channel Balance, DoP, Resampler)
//! - Multi-output sinks (`UsbExclusiveSink`, `DirectBitPerfectSink`, `OboeSink`, `AudioTrackSink`)
//! - 440 Hz pure sine wave test tone mode for hardware verification
//! - Signal Path & Diagnostics telemetry JSON

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::Serialize;

use crate::decoder::{
    create_chunk_ring, spawn_decoder_thread, DecodedChunk, OpenTrack, SourceKind, TrackFormat,
};
use crate::dsp::{parse_autoeq_preset, DopPacker, DspConfig, DspPipeline, PeqFilterSpec, SineTestTone};
use crate::resampler::HighQualityResampler;
use crate::sink::audio_track::AudioTrackSink;
use crate::sink::direct_bit_perfect::DirectBitPerfectSink;
use crate::sink::oboe::{OboeBackendPreference, OboeSink};
use crate::sink::usb_exclusive::UsbExclusiveSink;
use crate::sink::{AudioSink, NegotiatedFormat, OutputMode, SinkTelemetry, StreamConfig};
use crate::usb_uac::parse_usb_descriptors;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalPathSnapshot {
    pub source_format: String,
    pub source_sample_rate: u32,
    pub source_bit_depth: u8,
    pub source_channels: u16,
    pub decoder: String,
    pub dsp_status: String,
    pub bit_perfect: bool,
    pub active_peq_bands: usize,
    pub resampled: bool,
    pub output_mode: String,
    pub output_backend: String,
    pub output_sample_rate: u32,
    pub output_bit_depth: u8,
    pub is_dop: bool,
    pub is_raw_dsd: bool,
    pub feedback_hz: f64,
    pub urb_errors: u64,
    pub underruns: u64,
    pub is_playing: bool,
    pub test_tone: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsSnapshot {
    pub usb_connected: bool,
    pub usb_device_name: String,
    pub uac_version: String,
    pub descriptor_tree: String,
    pub feedback_hz: f64,
    pub urb_errors: u64,
    pub underruns: u64,
    pub active_alt_setting: Option<u8>,
    pub active_endpoint: Option<u8>,
    pub last_error: String,
}

pub struct UsbConnectionInfo {
    pub fd: i32,
    pub raw_descriptors: Vec<u8>,
    pub device_name: String,
    pub descriptor_tree: String,
    pub uac_version: String,
}

struct EngineInner {
    output_mode: OutputMode,
    dsp_config: DspConfig,
    target_sample_rate: u32, // 0 = native/source
    hardware_volume_db: f32,
    usb_conn: Option<UsbConnectionInfo>,
    active_track: Option<TrackFormat>,
    negotiated: Option<NegotiatedFormat>,
    next_track: Arc<Mutex<Option<OpenTrack>>>,
    seek_request_ms: Arc<Mutex<Option<u64>>>,
    stop_flag: Arc<AtomicBool>,
    playback_thread: Option<thread::JoinHandle<()>>,
    decoder_thread: Option<thread::JoinHandle<()>>,
    position_ms: Arc<AtomicU64>,
    duration_ms: u64,
    is_playing: Arc<AtomicBool>,
    is_paused: Arc<AtomicBool>,
    test_tone_enabled: Arc<AtomicBool>,
    telemetry: SinkTelemetry,
    last_error: String,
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
                target_sample_rate: 0,
                hardware_volume_db: -20.0,
                usb_conn: None,
                active_track: None,
                negotiated: None,
                next_track: Arc::new(Mutex::new(None)),
                seek_request_ms: Arc::new(Mutex::new(None)),
                stop_flag: Arc::new(AtomicBool::new(false)),
                playback_thread: None,
                decoder_thread: None,
                position_ms: Arc::new(AtomicU64::new(0)),
                duration_ms: 0,
                is_playing: Arc::new(AtomicBool::new(false)),
                is_paused: Arc::new(AtomicBool::new(false)),
                test_tone_enabled: Arc::new(AtomicBool::new(false)),
                telemetry: SinkTelemetry::default(),
                last_error: String::new(),
            })),
        }
    }

    pub fn set_output_mode(&self, mode: OutputMode) {
        if let Ok(mut g) = self.inner.lock() {
            g.output_mode = mode;
        }
    }

    pub fn set_bit_perfect(&self, enabled: bool) {
        if let Ok(mut g) = self.inner.lock() {
            g.dsp_config.bit_perfect = enabled;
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

    pub fn attach_usb_dac(
        &self,
        fd: i32,
        raw_descriptors: Vec<u8>,
        device_name: String,
    ) -> Result<String, String> {
        let parsed = parse_usb_descriptors(&raw_descriptors)?;
        let tree = parsed.format_descriptor_tree();
        let uac_version = parsed.version.label().to_string();
        if let Ok(mut g) = self.inner.lock() {
            g.usb_conn = Some(UsbConnectionInfo {
                fd,
                raw_descriptors,
                device_name,
                descriptor_tree: tree.clone(),
                uac_version: uac_version.clone(),
            });
            g.last_error.clear();
        }
        serde_json::to_string(&serde_json::json!({
            "uacVersion": uac_version,
            "descriptorTree": tree,
            "hasVolumeControl": parsed.primary_volume_feature_unit().map(|f| f.has_volume).unwrap_or(false),
            "clockSourceId": parsed.primary_clock_source_id(),
        }))
        .map_err(|e| e.to_string())
    }

    pub fn detach_usb_dac(&self) {
        self.stop_threads();
        if let Ok(mut g) = self.inner.lock() {
            g.usb_conn = None;
            g.is_playing.store(false, Ordering::SeqCst);
            g.is_paused.store(true, Ordering::SeqCst);
            g.telemetry.active_alt_setting = None;
            g.telemetry.active_endpoint = None;
        }
    }

    fn stop_threads(&self) {
        let (pb, dec) = {
            let mut g = self.inner.lock().unwrap();
            g.stop_flag.store(true, Ordering::SeqCst);
            g.is_playing.store(false, Ordering::SeqCst);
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
                if let Ok(mut sink) =
                    UsbExclusiveSink::new(usb.fd, &usb.raw_descriptors, usb.device_name.clone())
                {
                    let _ = sink.set_hardware_volume_db(inner.hardware_volume_db);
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

    pub fn play(&self, uri: &str, headers: HashMap<String, String>) -> Result<(), String> {
        self.stop_threads();

        let track = OpenTrack::open(uri, &headers)?;
        let info = track.info.clone();

        let (producer, mut consumer) = create_chunk_ring(64);
        let stop_flag = Arc::new(AtomicBool::new(false));
        let is_playing = Arc::new(AtomicBool::new(true));
        let is_paused = Arc::new(AtomicBool::new(false));
        let position_ms = Arc::new(AtomicU64::new(0));
        let seek_req = Arc::new(Mutex::new(None));
        let next_slot = Arc::new(Mutex::new(None));

        let dec_handle = spawn_decoder_thread(
            track,
            producer,
            stop_flag.clone(),
            seek_req.clone(),
            next_slot.clone(),
        );

        let engine_ref = self.inner.clone();
        let pb_stop = stop_flag.clone();
        let pb_playing = is_playing.clone();
        let pb_paused = is_paused.clone();
        let pb_pos = position_ms.clone();

        let mut sink = {
            let mut g = self.inner.lock().unwrap();
            g.test_tone_enabled.store(false, Ordering::SeqCst);
            g.active_track = Some(info.clone());
            g.duration_ms = info.duration_ms;
            g.stop_flag = stop_flag;
            g.is_playing = is_playing;
            g.is_paused = is_paused;
            g.position_ms = position_ms;
            g.seek_request_ms = seek_req;
            g.next_track = next_slot;
            g.last_error.clear();
            Self::build_sink(&g)
        };

        let pb_handle = thread::Builder::new()
            .name("audiophile-output".to_string())
            .spawn(move || {
                let mut current_fmt = info;
                let mut dsp = {
                    let g = engine_ref.lock().unwrap();
                    DspPipeline::new(
                        g.dsp_config.clone(),
                        current_fmt.sample_rate,
                        current_fmt.channels as usize,
                    )
                };
                let mut dop_packer = DopPacker::new(current_fmt.channels as usize);

                let target_rate = {
                    let g = engine_ref.lock().unwrap();
                    if !g.dsp_config.bit_perfect && g.target_sample_rate > 0 {
                        g.target_sample_rate
                    } else {
                        current_fmt.sample_rate
                    }
                };

                let stream_cfg = StreamConfig {
                    sample_rate: target_rate,
                    bit_depth: if current_fmt.kind == SourceKind::Dsd {
                        24
                    } else {
                        current_fmt.bit_depth.max(16)
                    },
                    channels: current_fmt.channels,
                    is_dsd: current_fmt.kind == SourceKind::Dsd,
                    bit_perfect: dsp.is_bit_perfect(),
                };

                let mut negotiated = match sink.open(&stream_cfg) {
                    Ok(n) => n,
                    Err(e) => {
                        if let Ok(mut g) = engine_ref.lock() {
                            g.last_error = e;
                        }
                        pb_playing.store(false, Ordering::SeqCst);
                        return;
                    }
                };

                let mut resampler = if !dsp.is_bit_perfect()
                    && negotiated.sample_rate != current_fmt.sample_rate
                {
                    HighQualityResampler::new(
                        current_fmt.sample_rate,
                        negotiated.sample_rate,
                        current_fmt.channels as usize,
                    )
                    .ok()
                } else {
                    None
                };

                if let Ok(mut g) = engine_ref.lock() {
                    g.negotiated = Some(negotiated.clone());
                }

                let mut frames_played: u64 = 0;
                let mut last_vol_db: f32 = -999.0;
                let mut i32_buf: Vec<i32> = Vec::with_capacity(4096);
                let mut last_notify_ms: u64 = 0;

                while !pb_stop.load(Ordering::Relaxed) {
                    if pb_paused.load(Ordering::Relaxed) {
                        sink.pause();
                        thread::sleep(std::time::Duration::from_millis(15));
                        continue;
                    }

                    // Hot-sync DSP and hardware volume updates
                    if let Ok(g) = engine_ref.lock() {
                        dsp.update_config(g.dsp_config.clone());
                        if (g.hardware_volume_db - last_vol_db).abs() > 0.05 {
                            last_vol_db = g.hardware_volume_db;
                            let _ = sink.set_hardware_volume_db(last_vol_db);
                        }
                    }

                    match consumer.pop() {
                        Ok(DecodedChunk::PcmF64(mut samples)) => {
                            dsp.process_interleaved_f64(&mut samples);

                            let processed = if let Some(rs) = resampler.as_mut() {
                                rs.process(&samples).unwrap_or(samples)
                            } else {
                                samples
                            };

                            i32_buf.clear();
                            i32_buf.reserve(processed.len());
                            for s in processed {
                                let clamped = s.clamp(-1.0, 1.0);
                                i32_buf.push((clamped * 2_147_483_647.0) as i32);
                            }

                            let ch = negotiated.channels.max(1) as usize;
                            match sink.write_pcm_i32(&i32_buf, negotiated.bit_depth) {
                                Ok(written_frames) => {
                                    frames_played += written_frames as u64;
                                    let pos = frames_played * 1000
                                        / (negotiated.sample_rate.max(1) as u64);
                                    pb_pos.store(pos, Ordering::Relaxed);
                                    let _ = ch;
                                }
                                Err(e) => {
                                    if let Ok(mut g) = engine_ref.lock() {
                                        g.last_error = e;
                                    }
                                    break;
                                }
                            }
                        }
                        Ok(DecodedChunk::DsdRaw(raw_dsd)) => {
                            if negotiated.is_raw_dsd {
                                match sink.write_raw_dsd(&raw_dsd) {
                                    Ok(bytes) => {
                                        let ch = negotiated.channels.max(1) as u64;
                                        let dsd_bits = (bytes as u64 / ch) * 8;
                                        frames_played += dsd_bits;
                                        let pos = frames_played * 1000
                                            / (current_fmt.dsd_sample_rate.max(1) as u64);
                                        pb_pos.store(pos, Ordering::Relaxed);
                                    }
                                    Err(e) => {
                                        if let Ok(mut g) = engine_ref.lock() {
                                            g.last_error = e;
                                        }
                                        break;
                                    }
                                }
                            } else {
                                // Pack DSD into 24-bit DoP with alternating 0x05/0xFA markers
                                let dop_frames = dop_packer.pack_frames(&raw_dsd, &mut i32_buf, true);
                                let _ = sink.write_pcm_i32(&i32_buf, 24);
                                frames_played += dop_frames as u64;
                                let pos = frames_played * 1000
                                    / (negotiated.sample_rate.max(1) as u64);
                                pb_pos.store(pos, Ordering::Relaxed);
                            }
                        }
                        Ok(DecodedChunk::TrackBoundary {
                            new_format,
                            requires_clock_reconfig,
                        }) => {
                            // Only reconfigure DAC hardware clock when sample rate/format changes!
                            if requires_clock_reconfig {
                                let new_cfg = StreamConfig {
                                    sample_rate: new_format.sample_rate,
                                    bit_depth: if new_format.kind == SourceKind::Dsd {
                                        24
                                    } else {
                                        new_format.bit_depth.max(16)
                                    },
                                    channels: new_format.channels,
                                    is_dsd: new_format.kind == SourceKind::Dsd,
                                    bit_perfect: dsp.is_bit_perfect(),
                                };
                                if let Ok(n) = sink.open(&new_cfg) {
                                    negotiated = n;
                                }
                            }
                            current_fmt = new_format.clone();
                            frames_played = 0;
                            pb_pos.store(0, Ordering::Relaxed);
                            dsp.set_format(current_fmt.sample_rate, current_fmt.channels as usize);
                            dop_packer = DopPacker::new(current_fmt.channels as usize);
                            if let Ok(mut g) = engine_ref.lock() {
                                g.active_track = Some(current_fmt.clone());
                                g.duration_ms = current_fmt.duration_ms;
                                g.negotiated = Some(negotiated.clone());
                            }
                            #[cfg(target_os = "android")]
                            crate::jni_bridge::emit_track_transition(&new_format.uri);
                        }
                        Ok(DecodedChunk::EndOfStream) => {
                            pb_playing.store(false, Ordering::SeqCst);
                            #[cfg(target_os = "android")]
                            crate::jni_bridge::emit_playback_state(
                                false,
                                pb_pos.load(Ordering::Relaxed),
                                current_fmt.duration_ms,
                                true,
                            );
                            break;
                        }
                        Err(_) => {
                            thread::sleep(std::time::Duration::from_millis(2));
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
                        );
                    }
                }

                sink.close();
                pb_playing.store(false, Ordering::SeqCst);
            })
            .expect("Failed to spawn playback thread");

        if let Ok(mut g) = self.inner.lock() {
            g.decoder_thread = Some(dec_handle);
            g.playback_thread = Some(pb_handle);
        }
        Ok(())
    }

    pub fn prepare_next(&self, uri: &str, headers: HashMap<String, String>) -> Result<(), String> {
        let track = OpenTrack::open(uri, &headers)?;
        let slot = self.inner.lock().unwrap().next_track.clone();
        if let Ok(mut g) = slot.lock() {
            *g = Some(track);
        }
        Ok(())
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
        if let Ok(g) = self.inner.lock() {
            g.position_ms.store(ms, Ordering::Relaxed);
            if let Ok(mut sr) = g.seek_request_ms.lock() {
                *sr = Some(ms);
            }
        }
    }

    pub fn play_test_tone(&self, enabled: bool) -> Result<(), String> {
        self.stop_threads();
        if !enabled {
            if let Ok(mut g) = self.inner.lock() {
                g.test_tone_enabled.store(false, Ordering::SeqCst);
            }
            return Ok(());
        }

        let engine_ref = self.inner.clone();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let is_playing = Arc::new(AtomicBool::new(true));
        let test_flag = Arc::new(AtomicBool::new(true));

        let mut sink = {
            let mut g = self.inner.lock().unwrap();
            g.stop_flag = stop_flag.clone();
            g.is_playing = is_playing.clone();
            g.test_tone_enabled = test_flag.clone();
            Self::build_sink(&g)
        };

        let handle = thread::Builder::new()
            .name("audiophile-test-tone".to_string())
            .spawn(move || {
                let cfg = StreamConfig {
                    sample_rate: 48_000,
                    bit_depth: 24,
                    channels: 2,
                    is_dsd: false,
                    bit_perfect: true,
                };
                if let Ok(n) = sink.open(&cfg) {
                    if let Ok(mut g) = engine_ref.lock() {
                        g.negotiated = Some(n);
                    }
                    let mut tone = SineTestTone::new(440.0, 48_000, -12.0);
                    let mut f64_buf = vec![0.0f64; 1024 * 2];
                    let mut i32_buf = vec![0i32; 1024 * 2];
                    while !stop_flag.load(Ordering::Relaxed) {
                        tone.fill_interleaved_f64(&mut f64_buf, 2);
                        for (dst, &src) in i32_buf.iter_mut().zip(f64_buf.iter()) {
                            *dst = (src * 2_147_483_647.0) as i32;
                        }
                        if sink.write_pcm_i32(&i32_buf, 24).is_err() {
                            break;
                        }
                        if let Ok(mut g) = engine_ref.lock() {
                            g.telemetry = sink.telemetry();
                        }
                    }
                }
                sink.close();
                is_playing.store(false, Ordering::SeqCst);
                test_flag.store(false, Ordering::SeqCst);
            })
            .expect("Failed to spawn test tone thread");

        if let Ok(mut g) = self.inner.lock() {
            g.playback_thread = Some(handle);
        }
        Ok(())
    }

    pub fn signal_path_json(&self) -> String {
        let g = self.inner.lock().unwrap();
        let track = g.active_track.as_ref();
        let neg = g.negotiated.as_ref();
        let bp = g.dsp_config.bit_perfect;
        let active_peq = if bp || !g.dsp_config.peq_enabled {
            0
        } else {
            g.dsp_config.peq_filters.iter().filter(|f| f.enabled).count()
        };
        let dsp_status = if bp {
            "Bit-Perfect Bypass (100% DSP Off)".to_string()
        } else if active_peq > 0 {
            format!("64-bit DSP ({active_peq} PEQ bands)")
        } else {
            "64-bit DSP (Balance / Gain)".to_string()
        };
        let source_rate = track.map(|t| t.sample_rate).unwrap_or(0);
        let out_rate = neg.map(|n| n.sample_rate).unwrap_or(0);

        let snap = SignalPathSnapshot {
            source_format: track
                .map(|t| t.codec_name.clone())
                .unwrap_or_else(|| "Idle".to_string()),
            source_sample_rate: source_rate,
            source_bit_depth: track.map(|t| t.bit_depth).unwrap_or(0),
            source_channels: track.map(|t| t.channels).unwrap_or(0),
            decoder: match track.map(|t| &t.kind) {
                Some(SourceKind::Dsd) => "Native DSD Reader".to_string(),
                Some(SourceKind::Pcm) => "Symphonia Lossless".to_string(),
                None => "—".to_string(),
            },
            dsp_status,
            bit_perfect: bp,
            active_peq_bands: active_peq,
            resampled: source_rate > 0 && out_rate > 0 && source_rate != out_rate,
            output_mode: g.output_mode.label().to_string(),
            output_backend: neg
                .map(|n| n.backend_label.clone())
                .unwrap_or_else(|| "—".to_string()),
            output_sample_rate: out_rate,
            output_bit_depth: neg.map(|n| n.bit_depth).unwrap_or(0),
            is_dop: neg.map(|n| n.is_dop).unwrap_or(false),
            is_raw_dsd: neg.map(|n| n.is_raw_dsd).unwrap_or(false),
            feedback_hz: g.telemetry.feedback_hz,
            urb_errors: g.telemetry.urb_errors,
            underruns: g.telemetry.underruns,
            is_playing: g.is_playing.load(Ordering::Relaxed),
            test_tone: g.test_tone_enabled.load(Ordering::Relaxed),
        };
        serde_json::to_string(&snap).unwrap_or_else(|_| "{}".to_string())
    }

    pub fn diagnostics_json(&self) -> String {
        let g = self.inner.lock().unwrap();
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
            urb_errors: g.telemetry.urb_errors,
            underruns: g.telemetry.underruns,
            active_alt_setting: g.telemetry.active_alt_setting,
            active_endpoint: g.telemetry.active_endpoint,
            last_error: g.last_error.clone(),
        };
        serde_json::to_string(&snap).unwrap_or_else(|_| "{}".to_string())
    }
}
