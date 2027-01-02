//! Real-world Audio Core simulation & stress-test harness covering Scenarios 1, 2, 3, 4, and 7.
//!
//! Scenarios 5, 6, and 8 live in `test/audioCoreSimulation.test.ts` (Android state machines,
//! `DirectAudioTrackBridge` buffer alignment matrix, and multi-server failover stress test).

use std::collections::VecDeque;
use std::f64::consts::PI;
use std::ffi::c_void;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

use audio_core::dsd::DsdReader;
use audio_core::dsp::{
    Bs2bPreset, DopPacker, DspConfig, DspPipeline, FilterType, PeqFilterSpec, SignalStats,
};
use audio_core::engine::{
    can_use_pure_integer_pcm, compute_bit_perfect_blockers, write_all_pcm, AudioEngine,
};
use audio_core::sink::usb_exclusive::{
    compact_pending_vec, pack_planned_pcm_urb, plan_pcm_urb_packets, UsbExclusiveConfig,
    UsbExclusiveSink, UsbIoctlTransport,
};
use audio_core::sink::{AudioSink, NegotiatedFormat, StreamConfig};
use audio_core::usb_ioctl::{
    UsbDevFsCtrlTransfer, UsbDevFsIsoPacketDesc, UsbDevFsSetInterface, UsbDevFsUrb,
    UAC_FU_MUTE_CONTROL, USBDEVFS_CLAIMINTERFACE, USBDEVFS_CONTROL, USBDEVFS_DISCARDURB,
    USBDEVFS_IOCTL, USBDEVFS_REAPURBNDELAY, USBDEVFS_SETINTERFACE, USBDEVFS_SUBMITURB,
};
use audio_core::usb_uac::{
    decode_feedback_uac2_16_16, AC_CLOCK_SOURCE, AC_FEATURE_UNIT, AC_HEADER, AS_FORMAT_TYPE,
    AS_GENERAL, EP_SYNC_ASYNC, EP_TYPE_ISOCH, EP_USAGE_DATA, EP_USAGE_FEEDBACK, FeedbackTracker,
    USB_CLASS_AUDIO, USB_DESC_CONFIG, USB_DESC_CS_INTERFACE, USB_DESC_ENDPOINT,
    USB_DESC_INTERFACE, USB_SUBCLASS_AUDIOCONTROL, USB_SUBCLASS_AUDIOSTREAMING,
};

/// Minimal valid UAC2 descriptor exposing:
/// - AC IF 0 with ClockSource ID=41 and FeatureUnit ID=10 (mute + volume)
/// - AS IF 1 Alt 1: 24-bit PCM (4-byte subslot, 2ch) + Async OUT EP 0x01 + Feedback IN EP 0x81
/// - AS IF 1 Alt 2: 32-bit PCM (4-byte subslot, 2ch) + Async OUT EP 0x01 + Feedback IN EP 0x81
/// - AS IF 1 Alt 3: Raw DSD (4-byte subslot, 2ch) + Async OUT EP 0x01 + Feedback IN EP 0x81
fn build_uac2_descriptor(fb_interval: u8, out_max_pkt: u16) -> Vec<u8> {
    let mps_lo = (out_max_pkt & 0xFF) as u8;
    let mps_hi = ((out_max_pkt >> 8) & 0xFF) as u8;
    vec![
        9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
        // IF 0: AudioControl UAC2
        9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
        9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x40, 0x00, 0x00,
        8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x03, 0x07, 0x00, 0x00,
        18, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 1,
        0x0F, 0x00, 0x00, 0x00,
        0x0F, 0x00, 0x00, 0x00,
        0x0F, 0x00, 0x00, 0x00,
        0x00,
        // IF 1 Alt 0: Idle
        9, USB_DESC_INTERFACE, 1, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
        // IF 1 Alt 1: 24-bit PCM (subslot=4, 2ch)
        9, USB_DESC_INTERFACE, 1, 1, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
        16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
        0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
        6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 24,
        7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
        mps_lo, mps_hi, 1,
        7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
        0x04, 0x00, fb_interval,
        // IF 1 Alt 2: 32-bit PCM (subslot=4, 2ch)
        9, USB_DESC_INTERFACE, 1, 2, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
        16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
        0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
        6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 32,
        7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
        mps_lo, mps_hi, 1,
        7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
        0x04, 0x00, fb_interval,
        // IF 1 Alt 3: Raw DSD (subslot=4, 2ch)
        9, USB_DESC_INTERFACE, 1, 3, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
        16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
        0x00, 0x00, 0x00, 0x80, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
        6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 32,
        7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
        mps_lo, mps_hi, 1,
        7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
        0x04, 0x00, fb_interval,
    ]
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum UsbOp {
    Mute(bool),
    SetInterface { iface: u8, alt: u8 },
    DiscardUrb { tag: usize },
    ReapUrb { tag: usize },
    SubmitOut { n_pkts: usize, pkt_lengths: Vec<u32> },
    SubmitFeedback,
}

struct MockUsbState {
    ops: Vec<UsbOp>,
    in_flight_out: VecDeque<usize>,
    in_flight_fb: VecDeque<usize>,
    completed_out_bytes: Vec<u8>,
    out_packet_lengths: Vec<u32>,
    out_urbs_submitted: usize,
    pending_submit_errnos: VecDeque<i32>,
    pending_feedback_reports: VecDeque<[u8; 4]>,
    reap_fatal_errno: Option<i32>,
    auto_complete_out_on_poll: bool,
    discard_triggers_reap: bool,
}

impl Default for MockUsbState {
    fn default() -> Self {
        Self {
            ops: Vec::new(),
            in_flight_out: VecDeque::new(),
            in_flight_fb: VecDeque::new(),
            completed_out_bytes: Vec::new(),
            out_packet_lengths: Vec::new(),
            out_urbs_submitted: 0,
            pending_submit_errnos: VecDeque::new(),
            pending_feedback_reports: VecDeque::new(),
            reap_fatal_errno: None,
            auto_complete_out_on_poll: true,
            discard_triggers_reap: true,
        }
    }
}

fn first_out_urb_bytes(ops: &[UsbOp]) -> usize {
    ops.iter()
        .find_map(|op| match op {
            UsbOp::SubmitOut { pkt_lengths, .. } => {
                Some(pkt_lengths.iter().map(|n| *n as usize).sum())
            }
            _ => None,
        })
        .unwrap_or(0)
}

struct MockUsbTransport {
    state: Arc<Mutex<MockUsbState>>,
}

impl MockUsbTransport {
    fn new(state: Arc<Mutex<MockUsbState>>) -> Self {
        Self { state }
    }
}

impl UsbIoctlTransport for MockUsbTransport {
    fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
        let mut st = self.state.lock().unwrap();
        match req {
            USBDEVFS_IOCTL | USBDEVFS_CLAIMINTERFACE => Ok(0),
            USBDEVFS_CONTROL => {
                let xfer = unsafe { &*(arg as *const UsbDevFsCtrlTransfer) };
                if (xfer.w_value >> 8) as u8 == UAC_FU_MUTE_CONTROL
                    && xfer.w_length >= 1
                    && !xfer.data.is_null()
                {
                    let val = unsafe { *(xfer.data as *const u8) };
                    st.ops.push(UsbOp::Mute(val != 0));
                }
                Ok(xfer.w_length as i32)
            }
            USBDEVFS_SETINTERFACE => {
                let si = unsafe { &*(arg as *const UsbDevFsSetInterface) };
                st.ops.push(UsbOp::SetInterface {
                    iface: si.interface as u8,
                    alt: si.altsetting as u8,
                });
                Ok(0)
            }
            USBDEVFS_SUBMITURB => {
                let urb = unsafe { &mut *(arg as *mut UsbDevFsUrb) };
                let tag = urb.usercontext as usize;
                if tag < 0xF000 {
                    if let Some(errno) = st.pending_submit_errnos.pop_front() {
                        return Err((
                            Some(errno),
                            format!("usbdevfs ioctl 0x{req:X} failed: mock errno {errno}"),
                        ));
                    }
                    let n_pkts = urb.number_of_packets.max(0) as usize;
                    let descs_ptr = unsafe {
                        (arg as *const u8).add(std::mem::size_of::<UsbDevFsUrb>())
                            as *const UsbDevFsIsoPacketDesc
                    };
                    let mut pkt_lengths = Vec::with_capacity(n_pkts);
                    for i in 0..n_pkts {
                        let d = unsafe { &*descs_ptr.add(i) };
                        pkt_lengths.push(d.length);
                        st.out_packet_lengths.push(d.length);
                    }
                    if urb.buffer_length > 0 && !urb.buffer.is_null() {
                        let slice = unsafe {
                            std::slice::from_raw_parts(
                                urb.buffer as *const u8,
                                urb.buffer_length as usize,
                            )
                        };
                        st.completed_out_bytes.extend_from_slice(slice);
                    }
                    st.out_urbs_submitted += 1;
                    st.ops.push(UsbOp::SubmitOut { n_pkts, pkt_lengths });
                    st.in_flight_out.push_back(arg as usize);
                } else {
                    st.ops.push(UsbOp::SubmitFeedback);
                    st.in_flight_fb.push_back(arg as usize);
                }
                Ok(0)
            }
            USBDEVFS_DISCARDURB => {
                let urb = unsafe { &*(arg as *const UsbDevFsUrb) };
                st.ops.push(UsbOp::DiscardUrb {
                    tag: urb.usercontext as usize,
                });
                Ok(0)
            }
            USBDEVFS_REAPURBNDELAY => {
                if let Some(errno) = st.reap_fatal_errno {
                    return Err((
                        Some(errno),
                        format!("usbdevfs ioctl 0x{req:X} failed: mock fatal errno {errno}"),
                    ));
                }
                // Deliver queued feedback report first if a feedback URB is in flight.
                if let Some(report) = st.pending_feedback_reports.pop_front() {
                    if let Some(fb_addr) = st.in_flight_fb.pop_front() {
                        let fb_ptr = fb_addr as *mut u8;
                        let urb = unsafe { &mut *(fb_ptr as *mut UsbDevFsUrb) };
                        urb.status = 0;
                        urb.error_count = 0;
                        urb.actual_length = 4;
                        if !urb.buffer.is_null() && urb.buffer_length >= 4 {
                            let buf = unsafe {
                                std::slice::from_raw_parts_mut(urb.buffer as *mut u8, 4)
                            };
                            buf.copy_from_slice(&report);
                        }
                        let desc = unsafe {
                            &mut *(fb_ptr.add(std::mem::size_of::<UsbDevFsUrb>())
                                as *mut UsbDevFsIsoPacketDesc)
                        };
                        desc.actual_length = 4;
                        desc.status = 0;
                        unsafe {
                            *(arg as *mut *mut c_void) = fb_ptr as *mut c_void;
                        }
                        st.ops.push(UsbOp::ReapUrb {
                            tag: urb.usercontext as usize,
                        });
                        return Ok(0);
                    }
                    st.pending_feedback_reports.push_front(report);
                }

                // When discarding or auto-completing, return in-flight OUT/FB URBs.
                if let Some(out_addr) = st.in_flight_out.pop_front() {
                    let out_ptr = out_addr as *mut u8;
                    let urb = unsafe { &mut *(out_ptr as *mut UsbDevFsUrb) };
                    urb.status = 0;
                    urb.error_count = 0;
                    unsafe {
                        *(arg as *mut *mut c_void) = out_ptr as *mut c_void;
                    }
                    st.ops.push(UsbOp::ReapUrb {
                        tag: urb.usercontext as usize,
                    });
                    return Ok(0);
                }
                if st.discard_triggers_reap {
                    let has_discard = st.ops.iter().any(|o| matches!(o, UsbOp::DiscardUrb { .. }));
                    if has_discard {
                        if let Some(fb_addr) = st.in_flight_fb.pop_front() {
                            let fb_ptr = fb_addr as *mut u8;
                            let urb = unsafe { &mut *(fb_ptr as *mut UsbDevFsUrb) };
                            urb.status = 0;
                            urb.actual_length = 0;
                            unsafe {
                                *(arg as *mut *mut c_void) = fb_ptr as *mut c_void;
                            }
                            st.ops.push(UsbOp::ReapUrb {
                                tag: urb.usercontext as usize,
                            });
                            return Ok(0);
                        }
                    }
                }
                Err((Some(libc::EAGAIN), "No URB ready".to_string()))
            }
            _ => Ok(0),
        }
    }

    fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
        let st = self.state.lock().unwrap();
        if let Some(errno) = st.reap_fatal_errno {
            return Err((Some(errno), format!("mock poll fatal errno {errno}")));
        }
        let _ = st.auto_complete_out_on_poll;
        Ok(())
    }
}

/// Wrapper returning intentionally odd partial reads (1 byte, 3 bytes, ...)
/// to verify `DsdReader` never loses frame alignment on DFF streams.
struct FragmentedReader<R> {
    inner: R,
    step: usize,
}

impl<R: Read> Read for FragmentedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let cap = if self.step % 2 == 0 { 1 } else { 3 };
        self.step += 1;
        let want = buf.len().min(cap);
        self.inner.read(&mut buf[..want])
    }
}

impl<R: Seek> Seek for FragmentedReader<R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

fn build_minimal_dsf(l_byte: u8, r_byte: u8, block_size: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    let data_payload = (block_size * 2) as u64;
    let data_chunk_size = 12 + data_payload;
    let total = 28 + 52 + data_chunk_size;
    buf.extend_from_slice(b"DSD ");
    buf.extend_from_slice(&28u64.to_le_bytes());
    buf.extend_from_slice(&total.to_le_bytes());
    buf.extend_from_slice(&0u64.to_le_bytes());
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&52u64.to_le_bytes());
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes());
    buf.extend_from_slice(&2u32.to_le_bytes());
    buf.extend_from_slice(&2u32.to_le_bytes());
    buf.extend_from_slice(&2_822_400u32.to_le_bytes());
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&((block_size * 8) as u64).to_le_bytes());
    buf.extend_from_slice(&(block_size as u32).to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_chunk_size.to_le_bytes());
    buf.extend(std::iter::repeat(l_byte).take(block_size));
    buf.extend(std::iter::repeat(r_byte).take(block_size));
    buf
}

fn build_minimal_dff(interleaved: &[u8]) -> Vec<u8> {
    let mut prop_snd = Vec::new();
    prop_snd.extend_from_slice(b"SND ");
    prop_snd.extend_from_slice(b"FS  ");
    prop_snd.extend_from_slice(&4u64.to_be_bytes());
    prop_snd.extend_from_slice(&5_644_800u32.to_be_bytes()); // DSD128
    prop_snd.extend_from_slice(b"CHNL");
    prop_snd.extend_from_slice(&10u64.to_be_bytes());
    prop_snd.extend_from_slice(&2u16.to_be_bytes());
    prop_snd.extend_from_slice(b"SLFT");
    prop_snd.extend_from_slice(b"SRGT");

    let mut body = Vec::new();
    body.extend_from_slice(b"DSD ");
    body.extend_from_slice(b"PROP");
    body.extend_from_slice(&(prop_snd.len() as u64).to_be_bytes());
    body.extend_from_slice(&prop_snd);
    body.extend_from_slice(b"DSD ");
    body.extend_from_slice(&(interleaved.len() as u64).to_be_bytes());
    body.extend_from_slice(interleaved);

    let mut out = Vec::new();
    out.extend_from_slice(b"FRM8");
    out.extend_from_slice(&(body.len() as u64).to_be_bytes());
    out.extend_from_slice(&body);
    out
}

fn all_dsp_enabled_but_bit_perfect() -> DspConfig {
    DspConfig {
        bit_perfect: true,
        peq_enabled: true,
        peq_preamp_db: -10.0,
        peq_filters: vec![PeqFilterSpec {
            enabled: true,
            filter_type: FilterType::Peaking,
            freq_hz: 1_000.0,
            gain_db: 6.0,
            q: 1.4,
        }],
        replay_gain_db: -4.5,
        replay_gain_preamp_db: 1.5,
        digital_volume_db: -6.0,
        duck_gain_db: 0.0,
        digital_headroom_db: -3.0,
        tpdf_dither_enabled: true,
        output_bit_depth: 16,
        channel_balance: -0.5,
        crossfeed_enabled: true,
        crossfeed_preset: Bs2bPreset::ChuMoy,
        crossfeed_cutoff_hz: 700.0,
        crossfeed_feed_db: 6.0,
        convolver_enabled: false,
        convolver_ir_path: String::new(),
        convolver_ir_name: String::new(),
        skip_silence_enabled: true,
        skip_silence_threshold_db: -45.0,
        skip_silence_min_ms: 300,
        crossfade_sec: 4.0,
        playback_speed: 1.5,
    }
}

#[test]
fn sim1_bit_perfect_bit_exact_pcm_and_dop() {
    let cfg = all_dsp_enabled_but_bit_perfect();

    for (rate, src_bits, neg_bits) in [
        (44_100u32, 16u8, 32u8),
        (96_000u32, 24u8, 32u8),
        (192_000u32, 32u8, 32u8),
    ] {
        let neg = NegotiatedFormat {
            sample_rate: rate,
            bit_depth: neg_bits,
            channels: 2,
            is_raw_dsd: false,
            is_dop: false,
            is_bit_perfect: true,
            system_mixer_bypassed: true,
            backend_label: "MockDAC · UAC2 (2.0)".to_string(),
            device_name: Some("MockDAC".to_string()),
        };
        assert!(
            can_use_pure_integer_pcm(&cfg, "auto", rate, 2, false, &neg),
            "pure integer PCM bypass must stay active at {rate}Hz/{src_bits}bit"
        );
        let blockers =
            compute_bit_perfect_blockers(&cfg, "auto", rate, src_bits, 2, false, Some(&neg), true);
        assert!(
            blockers.is_empty(),
            "expected zero blockers at {rate}Hz/{src_bits}bit, got {blockers:?}"
        );

        // Deterministic integer PCM with boundaries i32::MAX, i32::MIN, 0, impulse, full-scale ramp.
        let mut pcm: Vec<i32> = vec![
            0, 0,
            i32::MAX, i32::MIN,
            i32::MIN, i32::MAX,
            0x7FFF_FF00, -0x7FFF_FF00,
        ];
        for i in 0..4_096i32 {
            let l = ((i - 2048) * 524_287).wrapping_add(i);
            let r = -l;
            pcm.push(l);
            pcm.push(r);
        }

        // Verify f64 DSP identity bypass touches zero bits (exact bitwise comparison).
        let mut f64_samples: Vec<f64> = pcm.iter().map(|&s| s as f64 / 2_147_483_648.0).collect();
        let f64_bits_before: Vec<u64> = f64_samples.iter().map(|v| v.to_bits()).collect();
        let mut dsp = DspPipeline::new(cfg.clone(), rate, 2);
        let mut stats = SignalStats::default();
        dsp.process_interleaved_f64_with_stats(&mut f64_samples, Some(&mut stats));
        let f64_bits_after: Vec<u64> = f64_samples.iter().map(|v| v.to_bits()).collect();
        assert_eq!(f64_bits_before, f64_bits_after, "bit-perfect DSP altered bits!");
        assert_eq!(stats.clipped_samples, 0);
        assert_eq!(stats.invalid_samples, 0);

        // Verify UsbExclusiveSink emits bit-exact packed 32-bit little-endian PCM words.
        let state = Arc::new(Mutex::new(MockUsbState::default()));
        let mock = Box::new(MockUsbTransport::new(state.clone()));
        let desc = build_uac2_descriptor(1, 512);
        let mut sink =
            UsbExclusiveSink::with_mock_transport(&desc, "MockDAC".into(), UsbExclusiveConfig::default(), mock)
                .unwrap();
        let stream_cfg = StreamConfig {
            sample_rate: rate,
            bit_depth: neg_bits,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        };
        sink.open(&stream_cfg).unwrap();
        // Open stays muted and submits nothing. The first write queues one
        // silence URB (not part of the song) before the bit-exact PCM.
        assert_eq!(sink.telemetry().underruns, 0);
        let written = sink.write_pcm_i32(&pcm, neg_bits).unwrap();
        assert_eq!(written, pcm.len() / 2);
        assert_eq!(
            sink.telemetry().underruns,
            0,
            "opening silence must not count as an underrun"
        );

        let st = state.lock().unwrap();
        let silence_prefix = first_out_urb_bytes(&st.ops);
        let emitted: Vec<i32> = st
            .completed_out_bytes[silence_prefix..]
            .chunks_exact(4)
            .map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect();
        assert!(!emitted.is_empty());
        assert_eq!(
            &emitted[..],
            &pcm[..emitted.len()],
            "USB packed PCM diverged from input at {rate}Hz"
        );
        drop(st);
        sink.mark_detached();
    }

    // DSD64 (DSF) -> DoP 24-bit markers alternating 0x05 / 0xFA
    let dsf = build_minimal_dsf(0xB0, 0x05, 8);
    let mut dsf_reader = DsdReader::open(Cursor::new(dsf)).unwrap();
    let mut dsf_out = vec![0u8; 16];
    let dsf_frames = dsf_reader.read_interleaved_msb(&mut dsf_out, 8).unwrap();
    assert_eq!(dsf_frames, 8);
    let mut packer = DopPacker::new(2);
    let mut dop_words = Vec::new();
    let dop_frames = packer.pack_frames(&dsf_out, &mut dop_words, false);
    assert_eq!(dop_frames, 4);
    for f in 0..dop_frames {
        let marker = if f % 2 == 0 { 0x05u32 } else { 0xFAu32 };
        let l = dop_words[f * 2] as u32;
        let r = dop_words[f * 2 + 1] as u32;
        assert_eq!((l >> 16) & 0xFF, marker);
        assert_eq!((r >> 16) & 0xFF, marker);
        assert_eq!(l & 0xFFFF, 0x0D0D);
        assert_eq!(r & 0xFFFF, 0xA0A0);
    }

    // DSD128 (DFF) through intentionally fragmented 1-byte/3-byte reader (P0-4 regression)
    let raw_dff: Vec<u8> = (0..16u8).flat_map(|i| [0x10 + i, 0xA0 + i]).collect();
    let dff = build_minimal_dff(&raw_dff);
    let frag = FragmentedReader {
        inner: Cursor::new(dff),
        step: 0,
    };
    let mut dff_reader = DsdReader::open(frag).unwrap();
    let mut collected = Vec::new();
    let mut chunk = [0u8; 6];
    loop {
        let got = dff_reader.read_interleaved_msb(&mut chunk, 3).unwrap();
        if got == 0 {
            break;
        }
        collected.extend_from_slice(&chunk[..got * 2]);
    }
    assert_eq!(collected, raw_dff, "DFF partial read must never drop or swap L/R bytes");
}

#[test]
fn sim2_usb_exclusive_iso_packing_and_uac2_feedback() {
    let rates = [44_100u32, 48_000, 88_200, 96_000, 192_000, 384_000];
    let ch = 2usize;
    let subslot = 4u8;
    let bpf = ch * subslot as usize;

    for &rate in &rates {
        let max_frames_per_pkt = ((rate as usize) / 8_000) + 4;
        let out_mps = (max_frames_per_pkt * bpf) as u16;
        let state = Arc::new(Mutex::new(MockUsbState::default()));
        // Inject feedback reports with realistic +50 ppm drift and bogus outliers.
        {
            let mut st = state.lock().unwrap();
            let q16_good = (((rate as f64 * 1.000_05) / 8_000.0) * 65_536.0).round() as u32;
            let q16_spike = (((rate as f64 * 1.50) / 8_000.0) * 65_536.0).round() as u32;
            st.pending_feedback_reports.push_back(q16_good.to_le_bytes());
            st.pending_feedback_reports.push_back(q16_spike.to_le_bytes());
            st.pending_feedback_reports.push_back(0u32.to_le_bytes());
            st.pending_feedback_reports.push_back(q16_good.to_le_bytes());
        }

        // Verify bInterval = 1, 2, 4 decode identically (USB 2.0 §5.12.4.2).
        let q16_nom = ((rate as f64 / 8_000.0) * 65_536.0).round() as u32;
        for b_int in [1u8, 2, 4] {
            let hz = decode_feedback_uac2_16_16(q16_nom.to_le_bytes(), b_int);
            assert!((hz - rate as f64).abs() < 0.5);
        }

        let desc = build_uac2_descriptor(4, out_mps);
        let mock = Box::new(MockUsbTransport::new(state.clone()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &desc,
            "MockQx13".into(),
            UsbExclusiveConfig {
                fg_buffer_ms: 200,
                bg_buffer_ms: 1500,
                ..Default::default()
            },
            mock,
        )
        .unwrap();
        sink.open(&StreamConfig {
            sample_rate: rate,
            bit_depth: 32,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .unwrap();

        let min_pkt_bytes = ((rate as usize) / 8_000).max(1) * bpf;
        let max_pkt_bytes = (((rate as usize) + 7_999) / 8_000 + 1) * bpf;
        let mut sent_samples = Vec::new();
        for blk_frames in [4096usize, 1337, 4096, 1337, 4096, 1337, 4096, 1337] {
            let mut chunk = Vec::with_capacity(blk_frames * ch);
            for f in 0..blk_frames {
                let idx = (sent_samples.len() / ch + f) as i32;
                chunk.push(idx * 2 + 1); // Left always odd
                chunk.push(idx * 2);     // Right always even
            }
            sent_samples.extend_from_slice(&chunk);
            assert_eq!(sink.write_pcm_i32(&chunk, 32).unwrap(), blk_frames);
        }

        let tel = sink.telemetry();
        assert!(tel.feedback_outliers_rejected >= 2, "outliers should be rejected at {rate}Hz");
        assert!((tel.feedback_hz - rate as f64).abs() < (rate as f64 * 0.005));

        let st = state.lock().unwrap();
        assert!(st.out_urbs_submitted > 0, "expected full URBs submitted at {rate}Hz");
        for &len in &st.out_packet_lengths {
            assert!(
                (len as usize) >= min_pkt_bytes && (len as usize) <= max_pkt_bytes,
                "runt/oversized packet {len}B at {rate}Hz (expected {min_pkt_bytes}..={max_pkt_bytes})"
            );
            assert_eq!(len as usize % bpf, 0, "unaligned packet size at {rate}Hz");
        }
        // The first OUT URB is the opening silence queued by the first write.
        let silence_prefix = first_out_urb_bytes(&st.ops);
        let emitted: Vec<i32> = st.completed_out_bytes[silence_prefix..]
            .chunks_exact(4)
            .map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect();
        assert_eq!(&emitted[..], &sent_samples[..emitted.len()]);
        drop(st);
        sink.mark_detached();
    }

    // Raw DSD exact frame conservation via planner/compact helpers.
    let mut tracker = Some(FeedbackTracker::new(44_100, 8_000.0));
    let mut pending = Vec::new();
    let mut read_off = 0usize;
    let mut emitted_frames = 0usize;
    let mut out_buf = vec![0u8; 64 * 24 * bpf];
    let mut total_in_frames = 0usize;
    for blk in [4096usize, 1337, 2048, 1337, 4096] {
        total_in_frames += blk;
        pending.extend(std::iter::repeat(0x1234_5678i32).take(blk * ch));
        while let Some((pkt_frames, tot, next)) = plan_pcm_urb_packets(
            tracker.as_ref(),
            64,
            24,
            out_buf.len() / bpf,
            pending.len().saturating_sub(read_off) / ch,
        ) {
            let (sizes, _) = pack_planned_pcm_urb(&pending, read_off, &pkt_frames, ch, subslot, &mut out_buf);
            assert_eq!(sizes.len(), 64);
            emitted_frames += tot;
            read_off += tot * ch;
            tracker = next;
        }
        compact_pending_vec(&mut pending, &mut read_off, 4096 * ch);
    }
    let carryover_frames = pending.len().saturating_sub(read_off) / ch;
    assert_eq!(total_in_frames, emitted_frames + carryover_frames);
}

#[test]
fn sim3_usb_ebusy_recovery_hot_unplug_and_sink_dead_object() {
    let desc = build_uac2_descriptor(1, 512);
    let chunk = vec![0x1122_3300i32; 4096 * 2];

    // 3A: Transient EBUSY/EAGAIN (4x) recovers via quick retry with urb_errors == 0.
    {
        let state = Arc::new(Mutex::new(MockUsbState::default()));
        {
            let mut st = state.lock().unwrap();
            st.pending_submit_errnos
                .extend([libc::EBUSY, libc::EAGAIN, libc::EBUSY, libc::EAGAIN]);
        }
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &desc,
            "MockDAC".into(),
            UsbExclusiveConfig::default(),
            Box::new(MockUsbTransport::new(state.clone())),
        )
        .unwrap();
        sink.open(&StreamConfig {
            sample_rate: 96_000,
            bit_depth: 32,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .unwrap();
        assert_eq!(sink.write_pcm_i32(&chunk, 32).unwrap(), 4096);
        assert_eq!(sink.telemetry().urb_errors, 0);
        sink.mark_detached();
    }

    // 3B: Sustained EBUSY (7x) triggers 1-shot soft recovery and succeeds with urb_errors == 0.
    {
        let state = Arc::new(Mutex::new(MockUsbState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &desc,
            "MockDAC".into(),
            UsbExclusiveConfig::default(),
            Box::new(MockUsbTransport::new(state.clone())),
        )
        .unwrap();
        sink.open(&StreamConfig {
            sample_rate: 96_000,
            bit_depth: 32,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .unwrap();
        // The first write's silence URB has no soft-recovery and consumes one
        // EBUSY. The music path still needs 7 failures (initial + 6 retries)
        // before the one-shot alt bounce.
        {
            let mut st = state.lock().unwrap();
            st.pending_submit_errnos.clear();
            for _ in 0..8 {
                st.pending_submit_errnos.push_back(libc::EBUSY);
            }
            st.ops.clear();
        }
        assert_eq!(sink.write_pcm_i32(&chunk, 32).unwrap(), 4096);
        assert_eq!(sink.telemetry().urb_errors, 0);
        let ops = state.lock().unwrap().ops.clone();
        assert!(ops.iter().any(|o| matches!(o, UsbOp::SetInterface { iface: 1, alt: 0 })));
        assert!(ops.iter().any(|o| matches!(o, UsbOp::SetInterface { iface: 1, alt: 2 })));
        sink.mark_detached();
    }

    // 3C: Sudden ENODEV mid-track + fast clean teardown (< 100ms, 0 leaked URBs — P0-1 regression).
    {
        let state = Arc::new(Mutex::new(MockUsbState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &desc,
            "MockDAC".into(),
            UsbExclusiveConfig::default(),
            Box::new(MockUsbTransport::new(state.clone())),
        )
        .unwrap();
        sink.open(&StreamConfig {
            sample_rate: 96_000,
            bit_depth: 32,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .unwrap();
        // Submit first URB successfully, then inject ENODEV.
        assert_eq!(sink.write_pcm_i32(&chunk, 32).unwrap(), 4096);
        {
            let mut st = state.lock().unwrap();
            st.pending_submit_errnos.push_back(libc::ENODEV);
            st.reap_fatal_errno = Some(libc::ENODEV);
        }
        let err = sink.write_pcm_i32(&chunk, 32);
        assert!(err.is_err(), "ENODEV must surface as Err");
        let t0 = Instant::now();
        sink.mark_detached();
        sink.close();
        assert!(
            t0.elapsed().as_millis() < 100,
            "detached teardown took {}ms (should exit immediately)",
            t0.elapsed().as_millis()
        );
        assert_eq!(sink.telemetry().iso_in_flight, 0);
    }

    // 3D: Normal close() sends Mute(true) -> DiscardUrb -> ReapUrb -> SetInterface(alt=0) in order.
    {
        let state = Arc::new(Mutex::new(MockUsbState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &desc,
            "MockDAC".into(),
            UsbExclusiveConfig::default(),
            Box::new(MockUsbTransport::new(state.clone())),
        )
        .unwrap();
        sink.open(&StreamConfig {
            sample_rate: 96_000,
            bit_depth: 32,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .unwrap();
        sink.write_pcm_i32(&chunk, 32).unwrap();
        state.lock().unwrap().ops.clear();
        sink.close();
        let ops = state.lock().unwrap().ops.clone();
        let mute_idx = ops.iter().position(|o| matches!(o, UsbOp::Mute(true)));
        let discard_idx = ops.iter().position(|o| matches!(o, UsbOp::DiscardUrb { .. }));
        let reap_idx = ops.iter().position(|o| matches!(o, UsbOp::ReapUrb { .. }));
        let idle_idx = ops
            .iter()
            .position(|o| matches!(o, UsbOp::SetInterface { iface: 1, alt: 0 }));
        assert!(mute_idx.is_some() && discard_idx.is_some() && reap_idx.is_some() && idle_idx.is_some());
        assert!(mute_idx < discard_idx);
        assert!(discard_idx < reap_idx);
        assert!(reap_idx < idle_idx);
        assert_eq!(sink.telemetry().iso_in_flight, 0);
    }

    // 3E: write_all_pcm immediately exits on negative sink error (P0-2 regression).
    struct DeadObjectSink;
    impl AudioSink for DeadObjectSink {
        fn name(&self) -> &str { "DeadObject" }
        fn open(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
            Ok(NegotiatedFormat {
                sample_rate: cfg.sample_rate,
                bit_depth: cfg.bit_depth,
                channels: cfg.channels,
                is_raw_dsd: false,
                is_dop: false,
                is_bit_perfect: false,
                system_mixer_bypassed: false,
                backend_label: "DeadObject".into(),
                device_name: None,
            })
        }
        fn write_pcm_i32(&mut self, _interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
            Err("DirectAudioTrackBridge write error: -6".to_string())
        }
        fn pause(&mut self) {}
        fn close(&mut self) {}
    }
    let mut dead = DeadObjectSink;
    let stop = AtomicBool::new(false);
    let res = write_all_pcm(&mut dead, &chunk, 2, 24, &stop, None);
    assert!(res.is_err());
    assert!(res.unwrap_err().contains("-6"));
}

#[test]
fn sim4_seek_skip_rate_switch_stress_negative_preamp_and_nan_safety() {
    let base_cfg = DspConfig {
        bit_perfect: false,
        peq_enabled: true,
        peq_preamp_db: -10.0,
        peq_filters: vec![PeqFilterSpec {
            enabled: true,
            filter_type: FilterType::Peaking,
            freq_hz: 1_000.0,
            gain_db: 6.0,
            q: 1.4,
        }],
        replay_gain_db: -4.0,
        replay_gain_preamp_db: 0.0,
        digital_volume_db: 0.0,
        digital_headroom_db: 0.0,
        channel_balance: 0.15,
        crossfeed_enabled: true,
        crossfeed_preset: Bs2bPreset::Default,
        crossfeed_cutoff_hz: 700.0,
        crossfeed_feed_db: 4.5,
        ..Default::default()
    };

    let rates = [44_100u32, 96_000, 48_000, 192_000];
    let mut dsp = DspPipeline::new(base_cfg.clone(), rates[0], 2);

    // Worst-case attenuation ceiling: -10 + 6 (max PEQ) - 4 (RG) = -8 dB (~0.398) + small IIR transient margin.
    let max_allowed_peak = 0.55f64;

    for cycle in 0..50usize {
        let sr = rates[cycle % rates.len()];
        if cycle % 2 == 0 {
            dsp.set_format(sr, 2);
        } else {
            dsp.reset();
        }
        let mut cfg = base_cfg.clone();
        // Inject NaN/Inf on every 10th cycle to verify P1-3 sanitization.
        if cycle % 10 == 5 {
            cfg.peq_preamp_db = f64::NAN;
            cfg.digital_volume_db = f64::NEG_INFINITY;
            cfg.channel_balance = f64::NAN;
            cfg.crossfeed_cutoff_hz = f64::INFINITY;
            cfg.crossfeed_feed_db = f64::NAN;
            cfg.peq_filters[0].freq_hz = f64::NAN;
            cfg.peq_filters[0].q = f64::INFINITY;
            cfg.peq_filters[0].gain_db = f64::NAN;
        }
        dsp.update_config(cfg);

        // 0 dBFS multi-tone (1 kHz + 4 kHz)
        let frames = 1024usize;
        let mut buf = Vec::with_capacity(frames * 2);
        for n in 0..frames {
            let t = n as f64 / sr as f64;
            let s = 0.7 * (2.0 * PI * 1_000.0 * t).sin() + 0.3 * (2.0 * PI * 4_000.0 * t).sin();
            buf.push(s);
            buf.push(s);
        }
        dsp.process_interleaved_f64(&mut buf);

        assert!(buf.iter().all(|v| v.is_finite()), "NaN/Inf leaked on cycle {cycle}");
        if cycle % 10 != 5 {
            assert!(
                buf[0].abs() < 1e-9 && buf[1].abs() < 1e-9,
                "first sample after reset/rate-switch must ramp from 0.0 on cycle {cycle}, got ({}, {})",
                buf[0],
                buf[1]
            );
            let peak = buf.iter().fold(0.0f64, |acc, v| acc.max(v.abs()));
            assert!(
                peak <= max_allowed_peak,
                "unexpected spike peak={peak:.4} on cycle {cycle} (sr={sr})"
            );
        }
    }

    // Concurrent multi-threaded AudioEngine stress: 0 deadlocks.
    let eng = Arc::new(AudioEngine::new());
    let mut handles = Vec::new();
    for tid in 0..4usize {
        let e = eng.clone();
        handles.push(thread::spawn(move || {
            for i in 0..200u64 {
                e.set_bit_perfect(i % 2 == 0);
                e.set_replay_gain(-4.0 + (tid as f64), 0.0);
                e.set_hardware_volume_db(-20.0 - (i % 10) as f32);
                e.seek_to_ms(i * 100);
                let sp = e.signal_path_json();
                let diag = e.diagnostics_json();
                assert!(sp.starts_with('{') && diag.starts_with('{'));
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }
}

#[test]
fn sim7_tpdf_16bit_dither_headroom_and_pre_quantization_clipping_monitor() {
    let sr = 48_000u32;

    // 7A: +3 dBFS sine with 0 dB headroom -> pre-limiter monitor MUST report clipping + ~+3.0 dBFS peak,
    // while output samples remain soft-limited (<= 1.0, 0 NaN/Inf).
    let amp_plus3 = 10.0_f64.powf(3.0 / 20.0);
    let mut buf_hot: Vec<f64> = (0..4_096)
        .flat_map(|n| {
            let v = (2.0 * PI * 1_000.0 * (n as f64) / (sr as f64)).sin() * amp_plus3;
            [v, v]
        })
        .collect();
    let cfg_hot = DspConfig {
        bit_perfect: false,
        digital_headroom_db: 0.0,
        tpdf_dither_enabled: true,
        output_bit_depth: 16,
        ..Default::default()
    };
    let mut dsp_hot = DspPipeline::new(cfg_hot, sr, 2);
    let mut stats_hot = SignalStats::default();
    dsp_hot.process_interleaved_f64_with_stats(&mut buf_hot, Some(&mut stats_hot));
    assert!(stats_hot.clipped_samples > 0, "expected pre-limiter clipping detection");
    let peak_hot_db = stats_hot.peak_dbfs();
    assert!(
        (2.9..=3.1).contains(&peak_hot_db),
        "expected ~+3.0 dBFS pre-limiter peak, got {peak_hot_db:.3} dBFS"
    );
    assert!(buf_hot.iter().all(|v| v.is_finite() && v.abs() <= 1.0));

    // 7B: Same +3 dBFS sine with -6 dB headroom -> 0 clipped samples, ~-3.0 dBFS peak.
    let mut buf_hr: Vec<f64> = (0..4_096)
        .flat_map(|n| {
            let v = (2.0 * PI * 1_000.0 * (n as f64) / (sr as f64)).sin() * amp_plus3;
            [v, v]
        })
        .collect();
    let cfg_hr = DspConfig {
        bit_perfect: false,
        digital_headroom_db: -6.0,
        tpdf_dither_enabled: true,
        output_bit_depth: 16,
        ..Default::default()
    };
    let mut dsp_hr = DspPipeline::new(cfg_hr, sr, 2);
    let mut stats_hr = SignalStats::default();
    dsp_hr.process_interleaved_f64_with_stats(&mut buf_hr, Some(&mut stats_hr));
    assert_eq!(stats_hr.clipped_samples, 0);
    let peak_hr_db = stats_hr.peak_dbfs();
    assert!(
        (-3.1..=-2.9).contains(&peak_hr_db),
        "expected ~-3.0 dBFS peak with -6 dB headroom, got {peak_hr_db:.3} dBFS"
    );

    // 7C: TPDF 16-bit dither statistics on silence (65,536 frames):
    // RMS ≈ 1/sqrt(6) ≈ 0.408 LSB, peak <= 1.0 LSB, DC offset ≈ 0.
    let frames = 65_536usize;
    let mut silence = vec![0.0f64; frames * 2];
    let mut dsp_dither = DspPipeline::new(
        DspConfig {
            bit_perfect: false,
            tpdf_dither_enabled: true,
            output_bit_depth: 16,
            ..Default::default()
        },
        sr,
        2,
    );
    dsp_dither.process_interleaved_f64(&mut silence);
    let lsb_16 = 1.0 / 32_768.0;
    let sum: f64 = silence.iter().map(|&v| v / lsb_16).sum();
    let mean_lsb = sum / (silence.len() as f64);
    let sq_sum: f64 = silence.iter().map(|&v| (v / lsb_16).powi(2)).sum();
    let rms_lsb = (sq_sum / (silence.len() as f64)).sqrt();
    let max_lsb = silence.iter().fold(0.0f64, |m, &v| m.max((v / lsb_16).abs()));
    assert!(mean_lsb.abs() < 0.02, "TPDF DC offset too high: {mean_lsb:.5} LSB");
    assert!((0.35..=0.47).contains(&rms_lsb), "TPDF RMS out of range: {rms_lsb:.4} LSB");
    assert!(max_lsb <= 1.0001, "TPDF peak exceeded 1 LSB: {max_lsb:.4} LSB");

    // 7D: 24-bit output must NOT inject 16-bit TPDF dither.
    let mut silence24 = vec![0.0f64; 1024 * 2];
    let mut dsp_24 = DspPipeline::new(
        DspConfig {
            bit_perfect: false,
            tpdf_dither_enabled: true,
            output_bit_depth: 24,
            ..Default::default()
        },
        sr,
        2,
    );
    dsp_24.process_interleaved_f64(&mut silence24);
    assert!(silence24.iter().all(|&v| v == 0.0));
}
