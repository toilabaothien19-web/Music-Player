//! `UsbExclusiveSink`: UAPP-style direct Linux `usbdevfs` UAC1/UAC2 Isochronous audio engine.
//!
//! Zero `libusb` dependency: issues `ioctl` directly on the POSIX file descriptor handed over
//! by Android's `UsbDeviceConnection.getFileDescriptor()` after `claimInterface(iface, true)`
//! detaches kernel `snd-usb-audio`.
//!
//! Features:
//! - Parses `rawDescriptors` via `crate::usb_uac` for Clock Source, Feature Unit, AltSettings,
//!   Isochronous OUT EP, and Asynchronous Feedback IN EP.
//! - Maintains an overlapping Isochronous OUT ring (UAC2 ~96–128 ms, UAC1 8–12 × 8) plus feedback IN URBs.
//! - Hardware Volume (dB → UAC 8.8 signed fixed-point) and Mute via Feature Unit.
//! - Skip/stop mutes first and lets the ESS soft-mute settle before DISCARDURB.
//! - A clock or altsetting change mutes, waits for the PLL, and stays muted
//!   until the first real PCM write (one silence URB, then unmute).
//!   That path never sends a volume `SET_CUR` (`fixed_100` stays untouched).

use std::ffi::c_void;

use crate::sink::{
    AudioSink, HardwareVolumeReadback, NegotiatedFormat, SinkTelemetry, StreamConfig,
};
use crate::usb_ioctl::{
    db_to_uac_volume_i16, quantize_uac_volume_i16, uac_volume_i16_to_db, UsbDevFsCtrlTransfer,
    UsbDevFsIoctl, UsbDevFsIsoPacketDesc, UsbDevFsSetInterface, UsbDevFsUrb,
    UAC1_EP_SAMPLING_FREQ_CONTROL, UAC1_GET_CUR, UAC1_GET_MAX, UAC1_GET_MIN, UAC1_GET_RES,
    UAC1_SET_CUR, UAC2_CS_CUR, UAC2_CS_RANGE, UAC2_CS_SAM_FREQ_CONTROL,
    UAC2_CX_CLOCK_SELECTOR_CONTROL, UAC_FU_MUTE_CONTROL, UAC_FU_VOLUME_CONTROL,
    USBDEVFS_CLAIMINTERFACE, USBDEVFS_CONTROL, USBDEVFS_DISCARDURB, USBDEVFS_DISCONNECT,
    USBDEVFS_IOCTL, USBDEVFS_REAPURBNDELAY, USBDEVFS_SETINTERFACE, USBDEVFS_SUBMITURB,
    USBDEVFS_URB_ISO_ASAP, USBDEVFS_URB_TYPE_ISO, USB_REQ_TYPE_CLASS_EP_IN,
    USB_REQ_TYPE_CLASS_EP_OUT, USB_REQ_TYPE_CLASS_IF_IN, USB_REQ_TYPE_CLASS_IF_OUT,
};
use crate::usb_uac::{
    parse_uac2_clock_range_response, parse_usb_descriptors, AudioStreamingAltSetting,
    FeedbackTracker, UacVersion, UsbAudioDescriptor,
};

pub const NUM_OUT_URBS: usize = 8;
/// UAC1 full-speed default: 8 packets × 1 ms. UAC2 uses [`iso_ring`].
pub const PACKETS_PER_URB: usize = 8;
pub const FEEDBACK_URBS: usize = 2;

/// Pluggable low-level USB transport used by `UsbExclusiveSink`.
/// Production Android/Linux code always uses `RealFd(fd)`; integration tests
/// inject a deterministic mock to verify URB packing, EBUSY retry, soft-recovery,
/// feedback tracking, and hot-unplug teardown without physical hardware.
pub trait UsbIoctlTransport: Send {
    fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)>;
    fn poll_out(&mut self, timeout_ms: i32) -> Result<(), (Option<i32>, String)>;
}

enum UsbTransport {
    RealFd(i32),
    Mock(std::sync::Mutex<Box<dyn UsbIoctlTransport>>),
}

impl UsbTransport {
    fn is_valid(&self) -> bool {
        match self {
            UsbTransport::RealFd(fd) => *fd >= 0,
            UsbTransport::Mock(_) => true,
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    fn is_mock(&self) -> bool {
        matches!(self, UsbTransport::Mock(_))
    }
}

/// How many OUT URBs and packets to keep in flight.
///
/// UAC2 `bInterval = 1` is 125 µs, so 8×8 is only ~8 ms and Samsung's
/// background cgroup underruns it the moment the app leaves the foreground.
/// 16 URBs × 48 or 64 packets is 96–128 ms. UAC1 stays at 8–12 × 8 (1 ms)
/// packets. `fg_buffer_ms` / `bg_buffer_ms` pick the point inside that window.
pub fn iso_ring(version: UacVersion, b_interval: u8, fg_ms: u32, bg_ms: u32) -> (usize, usize) {
    match version {
        UacVersion::Uac2 => {
            let shift = b_interval.saturating_sub(1).min(6);
            let us_per_packet = 125u32 << shift;
            let target_ms = bg_ms.max(fg_ms).clamp(96, 128);
            let packets = if b_interval <= 1 {
                if target_ms >= 112 { 64 } else { 48 }
            } else {
                ((4_000u32 / us_per_packet.max(1)) as usize).clamp(8, 64)
            };
            let urb_us = (packets as u32) * us_per_packet;
            let urbs = ((target_ms * 1000) / urb_us.max(1)).clamp(8, 16) as usize;
            (urbs, packets)
        }
        UacVersion::Uac1 => {
            let target_ms = bg_ms.max(fg_ms).clamp(64, 96);
            let urbs = (target_ms / 8).clamp(8, 12) as usize;
            (urbs, PACKETS_PER_URB)
        }
    }
}

pub fn is_fatal_usb_errno(errno: Option<i32>) -> bool {
    matches!(
        errno,
        Some(e) if e == libc::ENODEV || e == libc::ESHUTDOWN || e == libc::ENXIO || e == libc::EBADF
    )
}

pub fn is_retryable_submit_errno(errno: Option<i32>) -> bool {
    matches!(errno, Some(e) if e == libc::EBUSY || e == libc::EAGAIN || e == libc::EPIPE)
}

/// Compacts a pending sample/byte buffer once enough prefix elements have been consumed
/// or when all buffered elements are drained.
pub fn compact_pending_vec<T>(buf: &mut Vec<T>, read_off: &mut usize, min_drain_elems: usize) {
    if *read_off >= buf.len() {
        buf.clear();
        *read_off = 0;
    } else if *read_off > 0 && (*read_off >= min_drain_elems || *read_off * 2 >= buf.len()) {
        buf.drain(..*read_off);
        *read_off = 0;
    }
}

/// Plans exactly `n_pkts` full isochronous packets without mutating the live `FeedbackTracker`.
///
/// Returns `None` when `avail_frames` is smaller than the full URB demand so callers hold
/// residual frames in `pending_pcm` instead of emitting runt packets or partial URBs.
pub fn plan_pcm_urb_packets(
    tracker: Option<&FeedbackTracker>,
    n_pkts: usize,
    max_frames: usize,
    buf_cap_frames: usize,
    avail_frames: usize,
) -> Option<(Vec<usize>, usize, Option<FeedbackTracker>)> {
    if n_pkts == 0 || max_frames == 0 || buf_cap_frames == 0 {
        return None;
    }
    let mut probe = tracker.cloned();
    let mut pkt_frames = Vec::with_capacity(n_pkts);
    let mut total = 0usize;
    for _ in 0..n_pkts {
        let want = probe
            .as_mut()
            .map(|t| t.next_packet_frames())
            .unwrap_or(max_frames);
        let frames = want.clamp(1, max_frames);
        total = total.saturating_add(frames);
        if total > buf_cap_frames || total > avail_frames {
            return None;
        }
        pkt_frames.push(frames);
    }
    Some((pkt_frames, total, probe))
}

/// Packs a planned sequence of full packets sequentially from `pending[read_off..]`
/// into `out_buf`, returning `(pkt_byte_sizes, total_bytes)`.
pub fn pack_planned_pcm_urb(
    pending: &[i32],
    read_off: usize,
    pkt_frames: &[usize],
    ch: usize,
    subslot: u8,
    out_buf: &mut [u8],
) -> (Vec<usize>, usize) {
    let mut pkt_sizes = Vec::with_capacity(pkt_frames.len());
    let mut buf_off = 0usize;
    let mut sample_off = read_off;
    for &frames in pkt_frames {
        let bytes = UsbExclusiveSink::pack_pcm_bytes(
            &pending[sample_off..],
            frames,
            ch,
            subslot,
            &mut out_buf[buf_off..],
        );
        pkt_sizes.push(bytes);
        buf_off += bytes;
        sample_off += frames * ch;
    }
    (pkt_sizes, buf_off)
}

fn same_rate_family(a: u32, b: u32) -> bool {
    let is_44k = |r: u32| r > 0 && (r % 44_100 == 0 || r % 11_025 == 0);
    let is_48k = |r: u32| r > 0 && (r % 48_000 == 0 || r % 8_000 == 0);
    (is_44k(a) && is_44k(b)) || (is_48k(a) && is_48k(b))
}

/// Picks the best valid sample rate supported by `alt` for `requested_rate`.
///
/// Priority:
/// 1. Exact match if supported.
/// 2. Same clock family (44.1k or 48k) integer multiple/divisor closest to `requested_rate`
///    (ties favor the higher rate, e.g. `192 kHz -> 96 kHz`, `176.4 kHz -> 88.2 kHz`).
/// 3. Any same-family rate closest to `requested_rate`.
/// 4. Highest rate supported by `alt`.
pub fn negotiate_alt_sample_rate(alt: &AudioStreamingAltSetting, requested_rate: u32) -> u32 {
    if requested_rate == 0 || alt.supports_rate(requested_rate) {
        return requested_rate;
    }
    const STANDARD_RATES: &[u32] = &[
        44_100, 48_000, 88_200, 96_000, 176_400, 192_000, 352_800, 384_000, 705_600, 768_000,
    ];
    let mut candidates: Vec<u32> = alt.discrete_rates.iter().copied().filter(|&r| r > 0).collect();
    for range in &alt.rate_ranges {
        if range.min > 0 {
            candidates.push(range.min);
        }
        if range.max >= range.min && range.max > 0 {
            candidates.push(range.max);
        }
        for &std_r in STANDARD_RATES {
            if std_r >= range.min && std_r <= range.max {
                candidates.push(std_r);
            }
        }
    }
    candidates.sort_unstable();
    candidates.dedup();
    if candidates.is_empty() {
        return requested_rate;
    }

    let mut best_mult: Option<(u32, bool, u32)> = None;
    let mut best_fam: Option<(u32, bool, u32)> = None;
    let mut highest = 0u32;

    for r in candidates {
        if r > highest {
            highest = r;
        }
        if same_rate_family(r, requested_rate) {
            let diff = r.abs_diff(requested_rate);
            let is_lower = r < requested_rate; // ties favor higher rate (false < true)
            let key = (diff, is_lower, r);
            if best_fam.is_none_or(|b| key < b) {
                best_fam = Some(key);
            }
            if r % requested_rate == 0 || requested_rate % r == 0 {
                if best_mult.is_none_or(|b| key < b) {
                    best_mult = Some(key);
                }
            }
        }
    }

    best_mult
        .or(best_fam)
        .map(|(_, _, r)| r)
        .unwrap_or(highest)
}

/// Plans `n_pkts` DSD slot word counts using `FeedbackTracker` without mutating it.
pub fn plan_dsd_urb_packets(
    tracker: Option<&FeedbackTracker>,
    n_pkts: usize,
    max_words: usize,
    buf_cap_words: usize,
    avail_words: usize,
) -> Option<(Vec<usize>, usize, Option<FeedbackTracker>)> {
    if n_pkts == 0 || max_words == 0 || buf_cap_words == 0 {
        return None;
    }
    let mut probe = tracker.cloned();
    let mut pkt_words = Vec::with_capacity(n_pkts);
    let mut total = 0usize;
    for _ in 0..n_pkts {
        let want = probe
            .as_mut()
            .map(|t| t.next_packet_frames())
            .unwrap_or(max_words);
        let words = want.clamp(1, max_words);
        total = total.saturating_add(words);
        if total > buf_cap_words || total > avail_words {
            return None;
        }
        pkt_words.push(words);
    }
    Some((pkt_words, total, probe))
}

/// Packs interleaved 1-byte-per-channel DSD frames into Native DSD USB slot words.
///
/// When `subslot == 4` (e.g. XMOS / FIIO Native DSD 32-bit), 4 consecutive bytes per channel
/// are grouped as `[L0,L1,L2,L3, R0,R1,R2,R3]` per word instead of 1-byte interleaving.
/// Returns the number of output bytes written.
pub fn pack_dsd_native_slot(
    interleaved_1b: &[u8],
    ch: usize,
    subslot: usize,
    words: usize,
    out: &mut [u8],
) -> usize {
    let ch = ch.max(1);
    let subslot = subslot.max(1);
    let word_bytes = ch * subslot;
    let total_bytes = words.saturating_mul(word_bytes);
    if subslot == 1 {
        let n = total_bytes.min(interleaved_1b.len()).min(out.len());
        out[..n].copy_from_slice(&interleaved_1b[..n]);
        return n;
    }
    let mut out_off = 0usize;
    for w in 0..words {
        let src_word = w * word_bytes;
        if src_word + word_bytes > interleaved_1b.len() || out_off + word_bytes > out.len() {
            break;
        }
        for c in 0..ch {
            for b in 0..subslot {
                out[out_off] = interleaved_1b[src_word + b * ch + c];
                out_off += 1;
            }
        }
    }
    out_off
}

fn negotiated_from(
    sink: &UsbExclusiveSink,
    cfg: &StreamConfig,
    alt: &AudioStreamingAltSetting,
    negotiated_rate: u32,
) -> NegotiatedFormat {
    let is_raw_dsd = cfg.is_dsd && alt.is_raw_dsd && alt.channels as u16 == cfg.channels;
    let is_dop = cfg.is_dsd
        && !alt.is_raw_dsd
        && alt.channels as u16 == cfg.channels
        && negotiated_rate == cfg.sample_rate
        && alt.effective_bits() >= 24;
    NegotiatedFormat {
        sample_rate: negotiated_rate,
        bit_depth: alt.effective_bits(),
        channels: alt.channels as u16,
        is_raw_dsd,
        is_dop,
        is_bit_perfect: cfg.bit_perfect && negotiated_rate == cfg.sample_rate,
        system_mixer_bypassed: true,
        backend_label: format!("{} · {}", sink.device_name, sink.descriptor.version.label()),
        device_name: Some(sink.device_name.clone()),
    }
}

struct IsoUrbSlot {
    /// `UsbDevFsUrb` followed by `UsbDevFsIsoPacketDesc[N]`, in `u64` words so
    /// the header is 8-byte aligned. `Vec<u8>` is only 1-byte aligned; casting
    /// it to `UsbDevFsUrb` is undefined on aarch64 and the kernel then writes
    /// the completion into a misaligned address.
    header_words: Vec<u64>,
    data_buf: Vec<u8>,
    in_flight: bool,
}

impl IsoUrbSlot {
    fn new(num_packets: usize, max_pkt_bytes: usize) -> Self {
        let bytes = std::mem::size_of::<UsbDevFsUrb>()
            + num_packets * std::mem::size_of::<UsbDevFsIsoPacketDesc>();
        let words = (bytes + std::mem::size_of::<u64>() - 1) / std::mem::size_of::<u64>();
        Self {
            header_words: vec![0u64; words.max(1)],
            data_buf: vec![0u8; num_packets.saturating_mul(max_pkt_bytes).max(1)],
            in_flight: false,
        }
    }

    fn header_ptr(&mut self) -> *mut u8 {
        self.header_words.as_mut_ptr() as *mut u8
    }

    fn urb_mut(&mut self) -> &mut UsbDevFsUrb {
        unsafe { &mut *(self.header_ptr() as *mut UsbDevFsUrb) }
    }

    fn descs(&self) -> &[UsbDevFsIsoPacketDesc] {
        let bytes = self.header_words.len() * std::mem::size_of::<u64>();
        let base = unsafe {
            (self.header_words.as_ptr() as *const u8)
                .add(std::mem::size_of::<UsbDevFsUrb>()) as *const UsbDevFsIsoPacketDesc
        };
        let count = bytes.saturating_sub(std::mem::size_of::<UsbDevFsUrb>())
            / std::mem::size_of::<UsbDevFsIsoPacketDesc>();
        unsafe { std::slice::from_raw_parts(base, count) }
    }

    fn descs_mut(&mut self) -> &mut [UsbDevFsIsoPacketDesc] {
        let bytes = self.header_words.len() * std::mem::size_of::<u64>();
        let base = unsafe {
            self.header_ptr()
                .add(std::mem::size_of::<UsbDevFsUrb>()) as *mut UsbDevFsIsoPacketDesc
        };
        let count = bytes.saturating_sub(std::mem::size_of::<UsbDevFsUrb>())
            / std::mem::size_of::<UsbDevFsIsoPacketDesc>();
        unsafe { std::slice::from_raw_parts_mut(base, count) }
    }

    fn urb_arg(&mut self) -> *mut c_void {
        self.header_ptr() as *mut c_void
    }
}

#[derive(Debug, Clone)]
pub struct UsbExclusiveConfig {
    pub target_bit_depth: u8,
    pub fg_buffer_ms: u32,
    pub bg_buffer_ms: u32,
    pub bit_depth_compat: bool,
    pub channel_compat: bool,
    pub delayed_usb_link: bool,
    pub smooth_volume_handoff: bool,
    pub volume_control_mode: String,
}

impl Default for UsbExclusiveConfig {
    fn default() -> Self {
        Self {
            target_bit_depth: 0,
            fg_buffer_ms: 200,
            bg_buffer_ms: 1500,
            bit_depth_compat: true,
            channel_compat: true,
            delayed_usb_link: false,
            smooth_volume_handoff: true,
            volume_control_mode: "auto".to_string(),
        }
    }
}

pub struct UsbExclusiveSink {
    transport: UsbTransport,
    descriptor: UsbAudioDescriptor,
    config: UsbExclusiveConfig,
    active_alt: Option<AudioStreamingAltSetting>,
    active_rate: u32,
    feedback_tracker: Option<FeedbackTracker>,
    out_urbs: Vec<IsoUrbSlot>,
    fb_urbs: Vec<IsoUrbSlot>,
    next_urb_idx: usize,
    /// Packets in each OUT URB for the alt that is open. UAC2 is not the UAC1 constant.
    packets_per_urb: usize,
    urb_errors: u64,
    underruns: u64,
    volume_db: f32,
    device_name: String,
    detached: bool,
    /// True once a URB has been submitted. An empty ring after that is an underrun.
    /// A full ring is backpressure, not an underrun.
    stream_started: bool,
    active_is_dsd: bool,
    /// While discarding, completed feedback URBs must not be submitted again.
    draining: bool,
    usb_dead: bool,
    clock_range_queried: bool,
    implicit_fb_ready: bool,
    last_feedback_instant: Option<std::time::Instant>,
    stream_started_instant: Option<std::time::Instant>,
    last_raw_feedback_hex: String,
    muted: bool,
    /// Residual PCM/DSD buffers stitching across decoder chunk boundaries so
    /// every submitted ISO URB carries exactly `packets_per_urb` full packets
    /// with zero runt packets (eliminating boundary pops on UAC2 DACs).
    pending_pcm: Vec<i32>,
    pending_read_off: usize,
    pending_dsd: Vec<u8>,
    pending_dsd_read_off: usize,
    hw_vol_min_db: f32,
    hw_vol_max_db: f32,
    hw_vol_min_raw: i16,
    hw_vol_max_raw: i16,
    hw_vol_res_raw: u16,
    hw_volume_failed: bool,
    hw_vol_queried_fu_id: Option<u8>,
    hw_vol_initial_cur_db: Option<f32>,
    hw_vol_active_ch: Option<u8>,
    hw_vol_get_cur_unsupported: bool,
    active_clock_rate: u32,
    out_urb_duration_ms: f64,
}

unsafe impl Send for UsbExclusiveSink {}

impl UsbExclusiveSink {
    pub fn new(fd: i32, raw_descriptors: &[u8], device_name: String) -> Result<Self, String> {
        Self::with_config(fd, raw_descriptors, device_name, UsbExclusiveConfig::default())
    }

    pub fn with_config(
        fd: i32,
        raw_descriptors: &[u8],
        device_name: String,
        config: UsbExclusiveConfig,
    ) -> Result<Self, String> {
        if fd < 0 {
            return Err("Invalid USB file descriptor".to_string());
        }
        Self::with_transport(
            UsbTransport::RealFd(fd),
            raw_descriptors,
            device_name,
            config,
        )
    }

    /// Constructs a `UsbExclusiveSink` backed by a deterministic mock transport
    /// for integration testing and stress simulation without physical USB hardware.
    pub fn with_mock_transport(
        raw_descriptors: &[u8],
        device_name: String,
        config: UsbExclusiveConfig,
        mock: Box<dyn UsbIoctlTransport>,
    ) -> Result<Self, String> {
        Self::with_transport(
            UsbTransport::Mock(std::sync::Mutex::new(mock)),
            raw_descriptors,
            device_name,
            config,
        )
    }

    fn with_transport(
        transport: UsbTransport,
        raw_descriptors: &[u8],
        device_name: String,
        config: UsbExclusiveConfig,
    ) -> Result<Self, String> {
        let descriptor = parse_usb_descriptors(raw_descriptors)?;
        let mut sink = Self {
            transport,
            descriptor,
            config: UsbExclusiveConfig {
                fg_buffer_ms: config.fg_buffer_ms.clamp(50, 500),
                bg_buffer_ms: config.bg_buffer_ms.clamp(500, 3000),
                ..config
            },
            active_alt: None,
            active_rate: 0,
            active_clock_rate: 0,
            out_urb_duration_ms: 0.0,
            feedback_tracker: None,
            out_urbs: Vec::new(),
            fb_urbs: Vec::new(),
            next_urb_idx: 0,
            packets_per_urb: PACKETS_PER_URB,
            urb_errors: 0,
            underruns: 0,
            volume_db: -20.0,
            device_name,
            detached: false,
            stream_started: false,
            active_is_dsd: false,
            draining: false,
            usb_dead: false,
            clock_range_queried: false,
            implicit_fb_ready: false,
            last_feedback_instant: None,
            stream_started_instant: None,
            last_raw_feedback_hex: String::new(),
            muted: false,
            pending_pcm: Vec::new(),
            pending_read_off: 0,
            pending_dsd: Vec::new(),
            pending_dsd_read_off: 0,
            hw_vol_min_db: -127.0,
            hw_vol_max_db: 0.0,
            hw_vol_min_raw: -32_512,
            hw_vol_max_raw: 0,
            hw_vol_res_raw: 1,
            hw_volume_failed: false,
            hw_vol_queried_fu_id: None,
            hw_vol_initial_cur_db: None,
            hw_vol_active_ch: None,
            hw_vol_get_cur_unsupported: false,
        };
        sink.query_uac2_clock_ranges();
        sink.query_playback_volume_range();
        Ok(sink)
    }

    pub fn initial_hardware_volume_db(&self) -> Option<f32> {
        self.hw_vol_initial_cur_db
    }

    pub fn hardware_volume_bounds_db(&self) -> (f32, f32) {
        (self.hw_vol_min_db, self.hw_vol_max_db)
    }

    /// Queries the Playback Feature Unit's real hardware volume bounds (`GET_MIN`/`GET_MAX`/`GET_RES`
    /// on UAC1, full multi-subrange `UAC2_CS_RANGE` on UAC2) and probes current level (`GET_CUR`).
    fn query_playback_volume_range(&mut self) {
        if self.detached {
            return;
        }
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        let Some(fu) = self.descriptor.playback_volume_feature_unit(active_tl).cloned() else {
            return;
        };
        if self.hw_vol_queried_fu_id == Some(fu.id) {
            return;
        }
        self.hw_vol_queried_fu_id = Some(fu.id);

        let q_ch: u8 = if (fu.channel_volume_mask & 1) != 0 {
            1
        } else if fu.channel_volume_mask != 0 {
            (fu.channel_volume_mask.trailing_zeros() as u8) + 1
        } else {
            0
        };
        let w_value = ((UAC_FU_VOLUME_CONTROL as u16) << 8) | (q_ch as u16);
        let w_index = ((fu.id as u16) << 8) | (self.descriptor.ac_interface as u16);
        self.ensure_interface_claimed(self.descriptor.ac_interface);

        match self.descriptor.version {
            UacVersion::Uac1 => {
                let mut min_buf = [0u8; 2];
                let mut max_buf = [0u8; 2];
                let min_ok = self
                    .control_transfer(
                        USB_REQ_TYPE_CLASS_IF_IN,
                        UAC1_GET_MIN,
                        w_value,
                        w_index,
                        &mut min_buf,
                    )
                    .is_ok_and(|n| n >= 2);
                let max_ok = self
                    .control_transfer(
                        USB_REQ_TYPE_CLASS_IF_IN,
                        UAC1_GET_MAX,
                        w_value,
                        w_index,
                        &mut max_buf,
                    )
                    .is_ok_and(|n| n >= 2);
                if min_ok && max_ok {
                    let min_raw = i16::from_le_bytes(min_buf);
                    let max_raw = i16::from_le_bytes(max_buf);
                    if min_raw != i16::MIN && max_raw != i16::MIN && min_raw < max_raw {
                        self.hw_vol_min_raw = min_raw;
                        self.hw_vol_max_raw = max_raw;
                        self.hw_vol_min_db = uac_volume_i16_to_db(min_raw);
                        self.hw_vol_max_db = uac_volume_i16_to_db(max_raw);
                    }
                }
                let mut res_buf = [0u8; 2];
                if self
                    .control_transfer(
                        USB_REQ_TYPE_CLASS_IF_IN,
                        UAC1_GET_RES,
                        w_value,
                        w_index,
                        &mut res_buf,
                    )
                    .is_ok_and(|n| n >= 2)
                {
                    let res_raw = u16::from_le_bytes(res_buf);
                    if res_raw > 0 {
                        self.hw_vol_res_raw = res_raw;
                    }
                }
                let mut cur_buf = [0u8; 2];
                if self
                    .control_transfer(
                        USB_REQ_TYPE_CLASS_IF_IN,
                        UAC1_GET_CUR,
                        w_value,
                        w_index,
                        &mut cur_buf,
                    )
                    .is_ok_and(|n| n >= 2)
                {
                    let cur_raw = i16::from_le_bytes(cur_buf);
                    if cur_raw != i16::MIN {
                        self.hw_vol_initial_cur_db = Some(uac_volume_i16_to_db(cur_raw));
                    }
                }
            }
            UacVersion::Uac2 => {
                let mut range_buf = [0u8; 256];
                if let Ok(n) = self.control_transfer(
                    USB_REQ_TYPE_CLASS_IF_IN,
                    UAC2_CS_RANGE,
                    w_value,
                    w_index,
                    &mut range_buf,
                ) {
                    let valid = (n.max(0) as usize).min(range_buf.len());
                    if valid >= 8 {
                        let num_ranges = u16::from_le_bytes([range_buf[0], range_buf[1]]) as usize;
                        let mut overall_min: Option<i16> = None;
                        let mut overall_max: Option<i16> = None;
                        let mut min_res: Option<u16> = None;
                        for i in 0..num_ranges {
                            let off = 2 + i * 6;
                            if off + 6 > valid {
                                break;
                            }
                            let sub_min = i16::from_le_bytes([range_buf[off], range_buf[off + 1]]);
                            let sub_max =
                                i16::from_le_bytes([range_buf[off + 2], range_buf[off + 3]]);
                            let sub_res =
                                u16::from_le_bytes([range_buf[off + 4], range_buf[off + 5]]);
                            if sub_min == i16::MIN || sub_max == i16::MIN || sub_min > sub_max {
                                continue;
                            }
                            overall_min = Some(overall_min.map_or(sub_min, |m| m.min(sub_min)));
                            overall_max = Some(overall_max.map_or(sub_max, |m| m.max(sub_max)));
                            if sub_res > 0 {
                                min_res = Some(min_res.map_or(sub_res, |r| r.min(sub_res)));
                            }
                        }
                        if let (Some(min_raw), Some(max_raw)) = (overall_min, overall_max) {
                            if min_raw < max_raw {
                                self.hw_vol_min_raw = min_raw;
                                self.hw_vol_max_raw = max_raw;
                                self.hw_vol_min_db = uac_volume_i16_to_db(min_raw);
                                self.hw_vol_max_db = uac_volume_i16_to_db(max_raw);
                            }
                        }
                        if let Some(res_raw) = min_res {
                            self.hw_vol_res_raw = res_raw;
                        }
                    }
                }
                let mut cur_buf = [0u8; 2];
                if self
                    .control_transfer(
                        USB_REQ_TYPE_CLASS_IF_IN,
                        UAC2_CS_CUR,
                        w_value,
                        w_index,
                        &mut cur_buf,
                    )
                    .is_ok_and(|n| n >= 2)
                {
                    let cur_raw = i16::from_le_bytes(cur_buf);
                    if cur_raw != i16::MIN {
                        self.hw_vol_initial_cur_db = Some(uac_volume_i16_to_db(cur_raw));
                    }
                }
            }
        }
    }

    /// Queries every reachable UAC2 Clock Source `RANGE` control (`0x02`) to discover
    /// each crystal's actual supported sample rates without wiping rates from a second clock.
    /// Gracefully falls back to descriptor defaults if the DAC returns STALL.
    fn query_uac2_clock_ranges(&mut self) {
        if self.clock_range_queried || self.descriptor.version != UacVersion::Uac2 || self.detached
        {
            return;
        }
        self.clock_range_queried = true;

        let mut cs_ids: Vec<u8> = Vec::new();
        for alt in &self.descriptor.alt_settings {
            if !alt.is_raw_dsd {
                for id in self
                    .descriptor
                    .clock_source_ids_for_terminal(Some(alt.terminal_link))
                {
                    if !cs_ids.contains(&id) {
                        cs_ids.push(id);
                    }
                }
            }
        }
        for cs in &self.descriptor.clock_sources {
            if !cs_ids.contains(&cs.id) {
                cs_ids.push(cs.id);
            }
        }
        if cs_ids.is_empty() {
            return;
        }

        self.ensure_interface_claimed(self.descriptor.ac_interface);
        let w_value = (UAC2_CS_SAM_FREQ_CONTROL as u16) << 8;
        let mut per_clock: Vec<(u8, Vec<u32>)> = Vec::new();
        let mut all_rates: Vec<u32> = Vec::new();

        for cs_id in cs_ids {
            let w_index = ((cs_id as u16) << 8) | (self.descriptor.ac_interface as u16);
            let mut buf = vec![0u8; 512];
            if let Ok(n) = self.control_transfer(
                USB_REQ_TYPE_CLASS_IF_IN,
                UAC2_CS_RANGE,
                w_value,
                w_index,
                &mut buf,
            ) {
                let valid = (n.max(0) as usize).min(buf.len());
                let (rates, _ranges) = parse_uac2_clock_range_response(&buf[..valid]);
                if !rates.is_empty() {
                    for &r in &rates {
                        if !all_rates.contains(&r) {
                            all_rates.push(r);
                        }
                    }
                    per_clock.push((cs_id, rates));
                }
            }
        }

        if !all_rates.is_empty() {
            all_rates.sort_unstable();
            all_rates.dedup();
            self.descriptor.hardware_supported_rates = all_rates.clone();
            self.descriptor.clock_source_rates = per_clock.clone();

            for i in 0..self.descriptor.alt_settings.len() {
                if self.descriptor.alt_settings[i].is_raw_dsd {
                    continue;
                }
                let tl = self.descriptor.alt_settings[i].terminal_link;
                let reachable = self.descriptor.clock_source_ids_for_terminal(Some(tl));
                let mut alt_rates: Vec<u32> = Vec::new();
                for cs_id in reachable {
                    if let Some((_, rs)) = per_clock.iter().find(|(id, _)| *id == cs_id) {
                        for &r in rs {
                            if !alt_rates.contains(&r) {
                                alt_rates.push(r);
                            }
                        }
                    }
                }
                if alt_rates.is_empty() {
                    alt_rates = all_rates.clone();
                } else {
                    alt_rates.sort_unstable();
                    alt_rates.dedup();
                }
                if !alt_rates.is_empty() {
                    self.descriptor.alt_settings[i].discrete_rates = alt_rates;
                }
            }
        }
    }

    /// Parses raw USB descriptors and performs a one-shot probe for UAC2 clock ranges
    /// and initial hardware volume (`GET_CUR`) without constructing a full streaming sink.
    pub fn probe_usb_device(
        fd: i32,
        raw_descriptors: &[u8],
    ) -> Result<(UsbAudioDescriptor, Option<f32>), String> {
        let descriptor = parse_usb_descriptors(raw_descriptors)?;
        if fd < 0 {
            return Ok((descriptor, None));
        }
        let need_uac2_clock =
            descriptor.version == UacVersion::Uac2 && descriptor.primary_clock_source_id().is_some();
        let need_vol_probe = descriptor.has_volume_control();
        if !need_uac2_clock && !need_vol_probe {
            return Ok((descriptor, None));
        }
        let mut probe = Self {
            transport: UsbTransport::RealFd(fd),
            descriptor,
            config: UsbExclusiveConfig::default(),
            active_alt: None,
            active_rate: 0,
            active_clock_rate: 0,
            out_urb_duration_ms: 0.0,
            feedback_tracker: None,
            out_urbs: Vec::new(),
            fb_urbs: Vec::new(),
            next_urb_idx: 0,
            packets_per_urb: PACKETS_PER_URB,
            urb_errors: 0,
            underruns: 0,
            volume_db: -20.0,
            device_name: String::new(),
            detached: false,
            stream_started: false,
            active_is_dsd: false,
            draining: false,
            usb_dead: false,
            clock_range_queried: false,
            implicit_fb_ready: false,
            last_feedback_instant: None,
            stream_started_instant: None,
            last_raw_feedback_hex: String::new(),
            muted: false,
            pending_pcm: Vec::new(),
            pending_read_off: 0,
            pending_dsd: Vec::new(),
            pending_dsd_read_off: 0,
            hw_vol_min_db: -127.0,
            hw_vol_max_db: 0.0,
            hw_vol_min_raw: -32_512,
            hw_vol_max_raw: 0,
            hw_vol_res_raw: 1,
            hw_volume_failed: false,
            hw_vol_queried_fu_id: None,
            hw_vol_initial_cur_db: None,
            hw_vol_active_ch: None,
            hw_vol_get_cur_unsupported: false,
        };
        if need_uac2_clock {
            probe.query_uac2_clock_ranges();
        }
        if need_vol_probe {
            probe.query_playback_volume_range();
        }
        // Prevent Drop::close from sending mute/set_interface on a probe-only handle.
        probe.detached = true;
        Ok((probe.descriptor.clone(), probe.initial_hardware_volume_db()))
    }

    pub fn probe_usb_descriptor(fd: i32, raw_descriptors: &[u8]) -> Result<UsbAudioDescriptor, String> {
        Self::probe_usb_device(fd, raw_descriptors).map(|(d, _)| d)
    }

    pub fn descriptor(&self) -> &UsbAudioDescriptor {
        &self.descriptor
    }

    pub fn descriptor_tree(&self) -> String {
        self.descriptor.format_descriptor_tree()
    }

    fn clear_pending_buffers(&mut self) {
        self.pending_pcm.clear();
        self.pending_read_off = 0;
        self.pending_dsd.clear();
        self.pending_dsd_read_off = 0;
    }

    pub fn mark_detached(&mut self) {
        self.clear_pending_buffers();
        self.discard_all_urbs();
        self.detached = true;
    }

    fn ioctl_transport(
        &self,
        req: u64,
        arg: *mut c_void,
        allow_when_detached: bool,
    ) -> Result<i32, (Option<i32>, String)> {
        if (!allow_when_detached && self.detached) || !self.transport.is_valid() {
            return Err((None, "USB device detached".to_string()));
        }
        match &self.transport {
            UsbTransport::Mock(m) => {
                let mut guard = m.lock().unwrap_or_else(|e| e.into_inner());
                guard.ioctl(req, arg)
            }
            UsbTransport::RealFd(fd) => {
                #[cfg(any(target_os = "linux", target_os = "android"))]
                {
                    let rc = unsafe { libc::ioctl(*fd, req as _, arg) };
                    if rc < 0 {
                        let err = std::io::Error::last_os_error();
                        Err((err.raw_os_error(), format!("usbdevfs ioctl 0x{req:X} failed: {err}")))
                    } else {
                        Ok(rc)
                    }
                }
                #[cfg(not(any(target_os = "linux", target_os = "android")))]
                {
                    let _ = (fd, req, arg);
                    Err((None, "usbdevfs is only available on Linux/Android".to_string()))
                }
            }
        }
    }

    fn ioctl_raw_with_errno(&self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
        self.ioctl_transport(req, arg, false)
    }

    fn ioctl_raw(&self, req: u64, arg: *mut c_void) -> Result<i32, String> {
        self.ioctl_raw_with_errno(req, arg).map_err(|(_, msg)| msg)
    }

    fn ensure_interface_claimed(&self, interface: u8) {
        let mut disconnect = UsbDevFsIoctl {
            ifno: interface as i32,
            ioctl_code: USBDEVFS_DISCONNECT as i32,
            data: std::ptr::null_mut(),
        };
        // Ignore errors when no kernel driver is currently bound to this interface.
        let _ = self.ioctl_raw_with_errno(
            USBDEVFS_IOCTL,
            &mut disconnect as *mut _ as *mut c_void,
        );

        let mut ifno: u32 = interface as u32;
        // Ignore errors if this fd already holds the interface claim.
        let _ = self.ioctl_raw_with_errno(
            USBDEVFS_CLAIMINTERFACE,
            &mut ifno as *mut _ as *mut c_void,
        );
    }

    fn control_transfer(
        &self,
        req_type: u8,
        req: u8,
        value: u16,
        index: u16,
        data: &mut [u8],
    ) -> Result<i32, String> {
        self.control_transfer_timeout(req_type, req, value, index, data, 1000)
    }

    fn control_transfer_timeout(
        &self,
        req_type: u8,
        req: u8,
        value: u16,
        index: u16,
        data: &mut [u8],
        timeout_ms: u32,
    ) -> Result<i32, String> {
        let mut xfer = UsbDevFsCtrlTransfer {
            b_request_type: req_type,
            b_request: req,
            w_value: value,
            w_index: index,
            w_length: data.len() as u16,
            timeout: timeout_ms,
            data: data.as_mut_ptr() as *mut c_void,
        };
        self.ioctl_raw(USBDEVFS_CONTROL, &mut xfer as *mut _ as *mut c_void)
    }

    fn set_interface(&self, interface: u8, alt_setting: u8) -> Result<(), String> {
        const EBUSY_ERRNO: i32 = 16;
        self.ensure_interface_claimed(interface);
        let mut si = UsbDevFsSetInterface {
            interface: interface as u32,
            altsetting: alt_setting as u32,
        };
        let mut last_err = String::new();
        for attempt in 0..=3 {
            match self.ioctl_raw_with_errno(USBDEVFS_SETINTERFACE, &mut si as *mut _ as *mut c_void) {
                Ok(_) => return Ok(()),
                Err((errno, msg)) => {
                    last_err = msg;
                    if errno == Some(EBUSY_ERRNO) && attempt < 3 {
                        self.ensure_interface_claimed(interface);
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        continue;
                    }
                    return Err(last_err);
                }
            }
        }
        Err(last_err)
    }

    fn set_sample_rate(&self, alt: &AudioStreamingAltSetting, rate: u32) -> Result<u32, String> {
        let retry_sleep = match self.transport {
            UsbTransport::RealFd(_) => std::time::Duration::from_millis(25),
            UsbTransport::Mock(_) => std::time::Duration::from_millis(1),
        };
        match self.descriptor.version {
            UacVersion::Uac2 => {
                let candidates = self
                    .descriptor
                    .clock_source_ids_for_terminal(Some(alt.terminal_link));
                let cs_id = candidates
                    .iter()
                    .copied()
                    .find(|id| {
                        self.descriptor
                            .clock_source_rates
                            .iter()
                            .any(|(cid, rates)| cid == id && rates.contains(&rate))
                    })
                    .or_else(|| candidates.first().copied())
                    .or_else(|| self.descriptor.primary_clock_source_id())
                    .ok_or_else(|| "UAC2 device missing ClockSource descriptor".to_string())?;

                self.ensure_interface_claimed(self.descriptor.ac_interface);
                if let Some((sel_id, pin)) = self
                    .descriptor
                    .clock_selector_pin_for_source(Some(alt.terminal_link), cs_id)
                {
                    let mut sel_payload = [pin];
                    let sel_val = (UAC2_CX_CLOCK_SELECTOR_CONTROL as u16) << 8;
                    let sel_idx = ((sel_id as u16) << 8) | (self.descriptor.ac_interface as u16);
                    let _ = self.control_transfer(
                        USB_REQ_TYPE_CLASS_IF_OUT,
                        UAC2_CS_CUR,
                        sel_val,
                        sel_idx,
                        &mut sel_payload,
                    );
                }

                let mut payload = rate.to_le_bytes();
                let w_value = (UAC2_CS_SAM_FREQ_CONTROL as u16) << 8;
                let w_index = ((cs_id as u16) << 8) | (self.descriptor.ac_interface as u16);
                let mut busy_retries = 0u8;
                loop {
                    match self.control_transfer(
                        USB_REQ_TYPE_CLASS_IF_OUT,
                        UAC2_CS_CUR,
                        w_value,
                        w_index,
                        &mut payload,
                    ) {
                        Ok(_) => break,
                        Err(e)
                            if busy_retries < 3
                                && (e.contains("os error 16")
                                    || e.contains("Device or resource busy")) =>
                        {
                            busy_retries += 1;
                            self.ensure_interface_claimed(self.descriptor.ac_interface);
                            std::thread::sleep(std::time::Duration::from_millis(60));
                        }
                        Err(e) => return Err(e),
                    }
                }

                let mut read_buf = [0u8; 4];
                for attempt in 0..3u8 {
                    match self.control_transfer(
                        USB_REQ_TYPE_CLASS_IF_IN,
                        UAC2_CS_CUR,
                        w_value,
                        w_index,
                        &mut read_buf,
                    ) {
                        Ok(n) if n >= 4 => {
                            let actual = u32::from_le_bytes(read_buf);
                            if actual == rate {
                                return Ok(rate);
                            }
                            if attempt < 2 {
                                std::thread::sleep(retry_sleep);
                                continue;
                            }
                            if (8_000..=1_536_000).contains(&actual) {
                                log::warn!(
                                    "UAC2 DAC locked at {} Hz instead of requested {} Hz",
                                    actual,
                                    rate
                                );
                                return Ok(actual);
                            }
                            return Ok(rate);
                        }
                        _ => return Ok(rate),
                    }
                }
                Ok(rate)
            }
            UacVersion::Uac1 => {
                let out_ep = alt
                    .out_endpoint
                    .as_ref()
                    .ok_or_else(|| "Missing Isochronous OUT endpoint".to_string())?;
                let b = rate.to_le_bytes();
                let mut payload = [b[0], b[1], b[2]];
                let w_value = (UAC1_EP_SAMPLING_FREQ_CONTROL as u16) << 8;
                let w_index = out_ep.address as u16;
                if let Err(e) = self.control_transfer(
                    USB_REQ_TYPE_CLASS_EP_OUT,
                    UAC1_SET_CUR,
                    w_value,
                    w_index,
                    &mut payload,
                ) {
                    let is_single_fixed_rate =
                        alt.discrete_rates.len() == 1 && alt.discrete_rates[0] == rate;
                    let is_stall = e.contains("os error 32")
                        || e.contains("Broken pipe")
                        || e.to_ascii_uppercase().contains("STALL");
                    if !(is_single_fixed_rate && is_stall) {
                        return Err(e);
                    }
                }

                let mut read_buf = [0u8; 3];
                for attempt in 0..3u8 {
                    match self.control_transfer(
                        USB_REQ_TYPE_CLASS_EP_IN,
                        UAC1_GET_CUR,
                        w_value,
                        w_index,
                        &mut read_buf,
                    ) {
                        Ok(n) if n >= 3 => {
                            let actual = u32::from_le_bytes([read_buf[0], read_buf[1], read_buf[2], 0]);
                            if actual == rate {
                                return Ok(rate);
                            }
                            if attempt < 2 {
                                std::thread::sleep(retry_sleep);
                                continue;
                            }
                            if (8_000..=1_536_000).contains(&actual) {
                                log::warn!(
                                    "UAC1 DAC locked at {} Hz instead of requested {} Hz",
                                    actual,
                                    rate
                                );
                                return Ok(actual);
                            }
                            return Ok(rate);
                        }
                        _ => return Ok(rate),
                    }
                }
                Ok(rate)
            }
        }
    }

    fn try_set_mute(&self, muted: bool) -> bool {
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        let Some(fu) = self.descriptor.playback_mute_feature_unit(active_tl) else {
            return false;
        };
        if !fu.has_mute {
            return false;
        }
        let mut payload = [if muted { 1u8 } else { 0u8 }];
        let req = match self.descriptor.version {
            UacVersion::Uac2 => UAC2_CS_CUR,
            UacVersion::Uac1 => UAC1_SET_CUR,
        };
        let w_index = ((fu.id as u16) << 8) | (self.descriptor.ac_interface as u16);
        self.ensure_interface_claimed(self.descriptor.ac_interface);

        let mut sent_targeted = false;
        let mut any_ok = false;
        if fu.channel_mute_mask != 0 {
            for ch in 1..=fu.channels.max(1) {
                if ch <= 32 && (fu.channel_mute_mask & (1u32 << (ch - 1))) != 0 {
                    let w_value = ((UAC_FU_MUTE_CONTROL as u16) << 8) | (ch as u16);
                    if self
                        .control_transfer(
                            USB_REQ_TYPE_CLASS_IF_OUT,
                            req,
                            w_value,
                            w_index,
                            &mut payload,
                        )
                        .is_ok()
                    {
                        any_ok = true;
                    }
                    sent_targeted = true;
                }
            }
        }
        if fu.master_has_mute {
            let w_value = (UAC_FU_MUTE_CONTROL as u16) << 8;
            if self
                .control_transfer(
                    USB_REQ_TYPE_CLASS_IF_OUT,
                    req,
                    w_value,
                    w_index,
                    &mut payload,
                )
                .is_ok()
            {
                any_ok = true;
            }
            sent_targeted = true;
        }
        if !sent_targeted {
            let w_value = (UAC_FU_MUTE_CONTROL as u16) << 8;
            if self
                .control_transfer(
                    USB_REQ_TYPE_CLASS_IF_OUT,
                    req,
                    w_value,
                    w_index,
                    &mut payload,
                )
                .is_ok()
            {
                any_ok = true;
            }
        }
        any_ok
    }

    fn set_mute(&self, muted: bool) -> Result<(), String> {
        let _ = self.try_set_mute(muted);
        Ok(())
    }

    fn has_playback_mute_control(&self) -> bool {
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        self.descriptor
            .playback_mute_feature_unit(active_tl)
            .map(|fu| fu.has_mute)
            .unwrap_or(false)
    }

    /// Retries `SET_CUR(MUTE = 0)` up to 3 times on transient errors.
    /// Clears `self.muted` only once the unmute actually succeeds (or the device
    /// has no mute control / is detached), so a single `EBUSY` never sticks the DAC muted.
    fn unmute_with_retry(&mut self) -> bool {
        if self.detached || self.usb_dead || !self.has_playback_mute_control() {
            self.muted = false;
            return true;
        }
        let is_mock = matches!(self.transport, UsbTransport::Mock(_));
        for attempt in 0..3 {
            if self.try_set_mute(false) {
                self.muted = false;
                return true;
            }
            if !is_mock && attempt < 2 {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        false
    }

    fn submit_feedback_urbs(&mut self, alt: &AudioStreamingAltSetting) {
        let Some(fb_ep) = &alt.feedback_endpoint else {
            return;
        };
        if alt.implicit_feedback_interface.is_some() && !self.implicit_fb_ready {
            return;
        }
        for idx in 0..self.fb_urbs.len() {
            let slot = &mut self.fb_urbs[idx];
            if slot.in_flight {
                continue;
            }
            let pkt_len = (fb_ep.max_packet_size as usize)
                .max(4)
                .min(slot.data_buf.len());
            let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
            let descs = slot.descs_mut();
            for d in descs.iter_mut() {
                d.length = pkt_len as u32;
                d.actual_length = 0;
                d.status = 0;
            }
            let urb = slot.urb_mut();
            urb.urb_type = USBDEVFS_URB_TYPE_ISO;
            urb.endpoint = fb_ep.address;
            urb.status = 0;
            urb.flags = USBDEVFS_URB_ISO_ASAP;
            urb.buffer = data_ptr;
            urb.buffer_length = pkt_len as i32;
            urb.actual_length = 0;
            urb.start_frame = 0;
            urb.number_of_packets = 1;
            urb.error_count = 0;
            urb.signr = 0;
            urb.usercontext = (0xF000 + idx) as *mut c_void;
            let urb_ptr = slot.urb_arg();

            match self.ioctl_raw_with_errno(USBDEVFS_SUBMITURB, urb_ptr) {
                Ok(_) => {
                    self.fb_urbs[idx].in_flight = true;
                }
                Err((errno, _)) if is_retryable_submit_errno(errno) => {
                    // Feedback endpoint temporarily busy; next reap will retry cleanly.
                }
                Err((errno, _)) => {
                    self.urb_errors += 1;
                    if is_fatal_usb_errno(errno) {
                        self.usb_dead = true;
                        self.detached = true;
                        break;
                    }
                }
            }
        }
    }

    fn reap_completed_urbs(&mut self) {
        let _ = self.reap_urbs_inner(false);
    }

    fn reap_urbs_inner(&mut self, allow_when_detached: bool) -> bool {
        if (!allow_when_detached && self.detached) || !self.transport.is_valid() {
            return false;
        }
        let mut saw_fatal = false;
        loop {
            let mut reaped_ptr: *mut c_void = std::ptr::null_mut();
            match self.ioctl_transport(
                USBDEVFS_REAPURBNDELAY,
                &mut reaped_ptr as *mut _ as *mut c_void,
                allow_when_detached,
            ) {
                Ok(_) if !reaped_ptr.is_null() => {}
                Err((errno, _)) if is_fatal_usb_errno(errno) => {
                    self.usb_dead = true;
                    self.detached = true;
                    saw_fatal = true;
                    break;
                }
                _ => break,
            }
            let urb = unsafe { &*(reaped_ptr as *const UsbDevFsUrb) };
            let tag = urb.usercontext as usize;
            let cancelled_during_drain = self.draining
                && urb.error_count == 0
                && (urb.status == -libc::ENOENT || urb.status == -libc::ECONNRESET);
            if !cancelled_during_drain && (urb.status != 0 || urb.error_count > 0) {
                self.urb_errors += 1;
            }
            if tag >= 0xF000 {
                let fb_idx = tag - 0xF000;
                let mut accepted = false;
                if let Some(slot) = self.fb_urbs.get_mut(fb_idx) {
                    slot.in_flight = false;
                    let iso_len = slot
                        .descs()
                        .first()
                        .map(|d| d.actual_length as usize)
                        .unwrap_or(0);
                    let eff_len = if iso_len > 0 {
                        iso_len
                    } else {
                        urb.actual_length.max(0) as usize
                    };
                    if urb.status == 0 && eff_len > 0 {
                        let hex_n = eff_len.min(4).min(slot.data_buf.len());
                        self.last_raw_feedback_hex = slot.data_buf[..hex_n]
                            .iter()
                            .map(|b| format!("{b:02X}"))
                            .collect::<Vec<_>>()
                            .join(" ");
                        if let (Some(tracker), Some(alt)) =
                            (&mut self.feedback_tracker, &self.active_alt)
                        {
                            if let Some(fb_ep) = alt.feedback_endpoint.as_ref() {
                                if fb_ep.is_implicit_feedback {
                                    let bpf = if alt.implicit_feedback_bpf > 0 {
                                        alt.implicit_feedback_bpf as usize
                                    } else {
                                        (alt.channels.max(1) as usize)
                                            * (alt.subslot_size.max(2) as usize)
                                    };
                                    accepted = tracker.update_implicit_packet_bytes(
                                        eff_len,
                                        bpf,
                                        fb_ep.interval,
                                    );
                                } else if eff_len >= 4 {
                                    let b = [
                                        slot.data_buf[0],
                                        slot.data_buf[1],
                                        slot.data_buf[2],
                                        slot.data_buf[3],
                                    ];
                                    accepted = tracker.update_uac2_bytes(b, fb_ep.interval);
                                } else if eff_len == 3 {
                                    let b = [
                                        slot.data_buf[0],
                                        slot.data_buf[1],
                                        slot.data_buf[2],
                                    ];
                                    accepted = tracker.update_uac1_bytes(b);
                                }
                            }
                        }
                    }
                }
                if accepted {
                    self.last_feedback_instant = Some(std::time::Instant::now());
                }
            } else if let Some(slot) = self.out_urbs.get_mut(tag) {
                slot.in_flight = false;
            }
        }
        // A discard is waiting for every URB to come back. Resubmitting
        // feedback here would keep `in_flight` true forever.
        if !self.draining && !self.detached && !self.usb_dead {
            if let Some(alt) = self.active_alt.clone() {
                self.submit_feedback_urbs(&alt);
            }
        }
        saw_fatal
    }

    /// `USBDEVFS_DISCARDURB` only asks the kernel to cancel. The URB buffer
    /// stays live until `REAPURB` returns it. Freeing or replacing the slot
    /// before that is a use-after-free on the next completion (SIGSEGV after
    /// a few track changes).
    fn discard_all_urbs(&mut self) {
        if !self.transport.is_valid() {
            self.force_clear_in_flight();
            return;
        }
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let run_discard = true;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let run_discard = self.transport.is_mock();

        if run_discard {
            for idx in 0..self.out_urbs.len() {
                if self.out_urbs[idx].in_flight {
                    let ptr = self.out_urbs[idx].urb_arg();
                    let _ = self.ioctl_transport(USBDEVFS_DISCARDURB, ptr, true);
                }
            }
            for idx in 0..self.fb_urbs.len() {
                if self.fb_urbs[idx].in_flight {
                    let ptr = self.fb_urbs[idx].urb_arg();
                    let _ = self.ioctl_transport(USBDEVFS_DISCARDURB, ptr, true);
                }
            }
            let started = std::time::Instant::now();
            let was_draining = self.draining;
            self.draining = true;
            loop {
                if !self.any_urb_in_flight() {
                    break;
                }
                let fatal = self.reap_urbs_inner(true);
                if !self.any_urb_in_flight() {
                    break;
                }
                if fatal {
                    self.force_clear_in_flight();
                    break;
                }
                if self.detached || self.usb_dead {
                    if started.elapsed() >= std::time::Duration::from_millis(50) {
                        self.force_clear_in_flight();
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(2));
                    continue;
                }
                if self.poll_usb(20).is_err() {
                    if self.detached || self.usb_dead
                        || started.elapsed() >= std::time::Duration::from_millis(500)
                    {
                        self.force_clear_in_flight();
                        break;
                    }
                }
                if started.elapsed() >= std::time::Duration::from_millis(500) {
                    self.force_clear_in_flight();
                    break;
                }
            }
            self.draining = was_draining;
        } else {
            self.force_clear_in_flight();
        }
    }

    fn any_urb_in_flight(&self) -> bool {
        self.out_urbs.iter().any(|u| u.in_flight) || self.fb_urbs.iter().any(|u| u.in_flight)
    }

    fn force_clear_in_flight(&mut self) {
        for slot in self.out_urbs.iter_mut().chain(self.fb_urbs.iter_mut()) {
            slot.in_flight = false;
        }
    }

    fn drain_urbs(&mut self) {
        let prev = self.draining;
        self.draining = true;
        self.discard_all_urbs();
        self.draining = prev;
    }

    /// Waits for in-flight ISO OUT URBs to finish naturally on EOF or gapless clock switches.
    /// Exits early on non-blocking mock transports that do not reap URBs.
    fn wait_drain_out_urbs(&mut self, max_wait_ms: u64) {
        let start = std::time::Instant::now();
        let limit = std::time::Duration::from_millis(max_wait_ms);
        let mut stale_polls = 0u8;
        while !self.detached && !self.usb_dead && start.elapsed() < limit {
            let before = self.out_urbs.iter().filter(|u| u.in_flight).count();
            if before == 0 {
                break;
            }
            let t0 = std::time::Instant::now();
            let _ = self.poll_usb(10);
            self.reap_completed_urbs();
            let after = self.out_urbs.iter().filter(|u| u.in_flight).count();
            if after == 0 {
                break;
            }
            if after == before && t0.elapsed() < std::time::Duration::from_millis(2) {
                stale_polls = stale_polls.saturating_add(1);
                if stale_polls >= 3 {
                    break;
                }
            } else {
                stale_polls = 0;
            }
        }
    }

    /// Submits an already-packed OUT URB slot, handling transient `EBUSY`/`EAGAIN`/`EPIPE`
    /// caused by Samsung One UI background throttling or xHCI ISO ring contention.
    ///
    /// Retries up to 6 times after reaping/short-polling, then runs a single
    /// soft-recovery (`drain_urbs -> alt 0 -> active alt -> feedback URBs`) before
    /// counting an error or failing the stream.
    fn submit_out_urb(&mut self, slot_idx: usize) -> Result<(), String> {
        if self.detached || self.usb_dead {
            return Err("USB DAC detached".to_string());
        }
        if slot_idx >= self.out_urbs.len() {
            return Err("Invalid USB URB slot".to_string());
        }

        let urb_ptr = self.out_urbs[slot_idx].urb_arg();
        let mut last_err = match self.ioctl_raw_with_errno(USBDEVFS_SUBMITURB, urb_ptr) {
            Ok(_) => return Ok(()),
            Err((errno, msg)) if is_retryable_submit_errno(errno) => msg,
            Err((errno, msg)) => {
                self.urb_errors += 1;
                if is_fatal_usb_errno(errno)
                    || msg.contains("No such device")
                    || msg.contains("os error 19")
                    || msg.contains("Shutdown")
                {
                    self.usb_dead = true;
                    self.detached = true;
                }
                return Err(msg);
            }
        };

        // Transient EBUSY/EAGAIN: reap and retry without incrementing urb_errors.
        for _ in 0..6 {
            let before = self.out_urbs.iter().filter(|u| u.in_flight).count();
            self.reap_completed_urbs();
            if self.detached || self.usb_dead {
                return Err("USB DAC detached".to_string());
            }
            if let Err(e) = self.poll_usb(5) {
                if self.detached || self.usb_dead {
                    return Err(e);
                }
            }
            self.reap_completed_urbs();
            if self.detached || self.usb_dead {
                return Err("USB DAC detached".to_string());
            }
            let after = self.out_urbs.iter().filter(|u| u.in_flight).count();
            if after >= before {
                std::thread::sleep(std::time::Duration::from_millis(3));
            }
            let urb_ptr = self.out_urbs[slot_idx].urb_arg();
            match self.ioctl_raw_with_errno(USBDEVFS_SUBMITURB, urb_ptr) {
                Ok(_) => return Ok(()),
                Err((errno, msg)) if is_retryable_submit_errno(errno) => {
                    last_err = msg;
                    continue;
                }
                Err((errno, msg)) => {
                    self.urb_errors += 1;
                    if is_fatal_usb_errno(errno)
                        || msg.contains("No such device")
                        || msg.contains("os error 19")
                        || msg.contains("Shutdown")
                    {
                        self.usb_dead = true;
                        self.detached = true;
                    }
                    return Err(msg);
                }
            }
        }

        // One-shot soft recovery if the xHCI ISO endpoint stayed EBUSY across retries.
        if let Some(alt) = self.active_alt.clone() {
            let muted_for_recovery = self.config.smooth_volume_handoff && self.try_set_mute(true);
            self.drain_urbs();
            if self.detached || self.usb_dead {
                self.urb_errors += 1;
                return Err("USB DAC detached".to_string());
            }
            let _ = self.set_interface(alt.interface_num, 0);
            if self.descriptor.version == UacVersion::Uac2 && self.active_clock_rate > 0 {
                let _ = self.set_sample_rate(&alt, self.active_clock_rate);
            }
            if let Err(e) = self.set_interface(alt.interface_num, alt.alt_setting) {
                if muted_for_recovery {
                    let _ = self.try_set_mute(false);
                }
                self.urb_errors += 1;
                return Err(format!("USB soft-recovery set_interface failed: {e}"));
            }
            if self.descriptor.version == UacVersion::Uac1 && self.active_clock_rate > 0 {
                let _ = self.set_sample_rate(&alt, self.active_clock_rate);
            }
            if let Some((in_if, in_alt)) = alt.implicit_feedback_interface {
                self.implicit_fb_ready = self.set_interface(in_if, in_alt).is_ok();
            }
            if self.config.volume_control_mode != "fixed_100"
                && !self.hw_volume_failed
                && !(self.config.volume_control_mode == "digital" && self.volume_db >= -0.05)
            {
                let _ = self.set_hardware_volume_db(self.volume_db);
            }
            if muted_for_recovery {
                let _ = self.try_set_mute(false);
            }
            self.submit_feedback_urbs(&alt);
            let urb_ptr = {
                let slot = &mut self.out_urbs[slot_idx];
                let urb = slot.urb_mut();
                urb.status = 0;
                urb.actual_length = 0;
                urb.error_count = 0;
                urb.start_frame = 0;
                slot.urb_arg()
            };
            match self.ioctl_raw_with_errno(USBDEVFS_SUBMITURB, urb_ptr) {
                Ok(_) => Ok(()),
                Err((errno, msg)) => {
                    self.urb_errors += 1;
                    if is_fatal_usb_errno(errno)
                        || msg.contains("No such device")
                        || msg.contains("os error 19")
                        || msg.contains("Shutdown")
                    {
                        self.usb_dead = true;
                        self.detached = true;
                    }
                    Err(msg)
                }
            }
        } else {
            self.urb_errors += 1;
            Err(last_err)
        }
    }

    /// Block until `slot_idx` is free. A full ring is healthy backpressure:
    /// `poll(POLLOUT)` + reap, 25 ms at a time, so pause/detach still lands.
    /// Give up only when a full second passes with nothing reaped, or the
    /// device is gone.
    fn await_free_out_slot(&mut self, slot_idx: usize) -> Result<(), String> {
        let mut last_progress = std::time::Instant::now();
        loop {
            if self.detached || self.usb_dead {
                return Err("USB DAC detached".to_string());
            }
            if self.out_urbs.get(slot_idx).map(|s| !s.in_flight).unwrap_or(false) {
                return Ok(());
            }
            let before = self.out_urbs.iter().filter(|u| u.in_flight).count();
            self.poll_usb(25)?;
            self.reap_completed_urbs();
            if self.detached || self.usb_dead {
                return Err("USB DAC detached".to_string());
            }
            let after = self.out_urbs.iter().filter(|u| u.in_flight).count();
            if after < before {
                last_progress = std::time::Instant::now();
            }
            if self.out_urbs.get(slot_idx).map(|s| !s.in_flight).unwrap_or(false) {
                return Ok(());
            }
            if last_progress.elapsed() >= std::time::Duration::from_millis(1000) {
                return Err("USB URB stall: no completions in 1000ms".to_string());
            }
        }
    }

    fn poll_usb(&mut self, timeout_ms: i32) -> Result<(), String> {
        if self.detached || self.usb_dead || !self.transport.is_valid() {
            return Err("USB DAC detached".to_string());
        }
        match &self.transport {
            UsbTransport::Mock(m) => {
                let res = {
                    let mut guard = m.lock().unwrap_or_else(|e| e.into_inner());
                    guard.poll_out(timeout_ms)
                };
                match res {
                    Ok(()) => Ok(()),
                    Err((errno, msg)) => {
                        if is_fatal_usb_errno(errno) {
                            self.usb_dead = true;
                            self.detached = true;
                        }
                        Err(msg)
                    }
                }
            }
            UsbTransport::RealFd(fd) => {
                #[cfg(any(target_os = "linux", target_os = "android"))]
                {
                    let mut pfd = libc::pollfd {
                        fd: *fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
                    if rc < 0 {
                        let err = std::io::Error::last_os_error();
                        let errno = err.raw_os_error();
                        if errno == Some(libc::EINTR) {
                            return Ok(());
                        }
                        if is_fatal_usb_errno(errno) {
                            self.usb_dead = true;
                            self.detached = true;
                            return Err(format!("USB device gone: {err}"));
                        }
                        return Err(format!("usb poll failed: {err}"));
                    }
                    if pfd.revents & (libc::POLLHUP | libc::POLLNVAL) != 0 {
                        self.usb_dead = true;
                        self.detached = true;
                        return Err("USB device disconnected".to_string());
                    }
                    Ok(())
                }
                #[cfg(not(any(target_os = "linux", target_os = "android")))]
                {
                    let _ = (fd, timeout_ms);
                    Err("usbdevfs is only available on Linux/Android".to_string())
                }
            }
        }
    }

    fn note_entry_underrun(&mut self) {
        let queued = self.out_urbs.iter().filter(|u| u.in_flight).count();
        if self.stream_started && queued == 0 {
            self.underruns += 1;
        }
    }

    fn same_stream(
        &self,
        cfg: &StreamConfig,
        alt: &AudioStreamingAltSetting,
        negotiated_rate: u32,
    ) -> bool {
        if self.detached || self.usb_dead || self.out_urbs.is_empty() {
            return false;
        }
        let Some(cur) = &self.active_alt else {
            return false;
        };
        let (urbs, packets) = iso_ring(
            self.descriptor.version,
            alt.out_endpoint.as_ref().map(|e| e.interval).unwrap_or(1),
            self.config.fg_buffer_ms,
            self.config.bg_buffer_ms,
        );
        cur.interface_num == alt.interface_num
            && cur.alt_setting == alt.alt_setting
            && self.active_rate == negotiated_rate
            && self.active_is_dsd == cfg.is_dsd
            && self.out_urbs.len() == urbs
            && self.packets_per_urb == packets
    }

    fn pack_pcm_bytes(
        interleaved: &[i32],
        frames: usize,
        channels: usize,
        subslot_size: u8,
        out: &mut [u8],
    ) -> usize {
        let mut off = 0usize;
        let samples = frames * channels;
        for &s in &interleaved[..samples.min(interleaved.len())] {
            match subslot_size {
                4 => {
                    if off + 4 > out.len() {
                        break;
                    }
                    out[off..off + 4].copy_from_slice(&s.to_le_bytes());
                    off += 4;
                }
                3 => {
                    if off + 3 > out.len() {
                        break;
                    }
                    let b = s.to_le_bytes();
                    out[off] = b[1];
                    out[off + 1] = b[2];
                    out[off + 2] = b[3];
                    off += 3;
                }
                _ => {
                    if off + 2 > out.len() {
                        break;
                    }
                    let v16 = (s >> 16) as i16;
                    out[off..off + 2].copy_from_slice(&v16.to_le_bytes());
                    off += 2;
                }
            }
        }
        off
    }
}

impl UsbExclusiveSink {
    /// Mute, let an in-flight URB keep running long enough for the ESS soft-mute
    /// to reach zero, then drop pending PCM and cancel URBs.
    ///
    /// Does not select alt 0. `pause` must leave the streaming alt up so a
    /// same-clock resume (and gapless reuse) does not relock the PLL. `close`
    /// idles the interface after this returns.
    fn begin_muted_cut(&mut self) {
        let _ = self.set_mute(true);
        self.muted = true;
        let urbs_flying = self.out_urbs.iter().any(|u| u.in_flight);
        if !self.detached
            && !self.usb_dead
            && !matches!(self.transport, UsbTransport::Mock(_))
            && urbs_flying
        {
            std::thread::sleep(std::time::Duration::from_millis(crate::antipop::MUTE_SETTLE_MS));
        }
        self.stream_started = false;
        self.stream_started_instant = None;
        self.last_feedback_instant = None;
        self.clear_pending_buffers();
        self.discard_all_urbs();
    }

    /// One full OUT URB. `from_pending` copies the faded tail in front and
    /// fills the rest with zeros; otherwise the URB is silence.
    /// Returns false when the next slot is already in flight.
    fn submit_one_pcm_urb_unblocking(&mut self, from_pending: bool) -> bool {
        if self.detached || self.usb_dead || self.out_urbs.is_empty() {
            return false;
        }
        let Some(alt) = self.active_alt.clone() else {
            return false;
        };
        if alt.is_raw_dsd {
            return false;
        }
        let Some(out_ep) = alt.out_endpoint.clone() else {
            return false;
        };
        let ch = alt.channels.max(1) as usize;
        let subslot = alt.subslot_size.max(2);
        let n_pkts = self.packets_per_urb.max(1);
        let max_pkt = (out_ep.max_packet_size as usize).max(1);
        let bpf = (ch * subslot as usize).max(1);
        let max_frames = (max_pkt / bpf).max(1);
        let slot_idx = self.next_urb_idx % self.out_urbs.len();
        if self.out_urbs.get(slot_idx).map(|s| s.in_flight).unwrap_or(true) {
            return false;
        }
        let buf_cap_frames = self.out_urbs[slot_idx].data_buf.len() / bpf;
        let Some((pkt_frames, total_frames, next_tracker)) = plan_pcm_urb_packets(
            self.feedback_tracker.as_ref(),
            n_pkts,
            max_frames,
            buf_cap_frames,
            buf_cap_frames,
        ) else {
            return false;
        };
        if total_frames == 0 {
            return false;
        }
        let mut pcm = vec![0i32; total_frames * ch];
        if from_pending {
            let avail = self.pending_pcm.len().saturating_sub(self.pending_read_off) / ch;
            let copy_frames = avail.min(total_frames);
            if copy_frames > 0 {
                let src = self.pending_read_off;
                let n = copy_frames * ch;
                pcm[..n].copy_from_slice(&self.pending_pcm[src..src + n]);
                self.pending_read_off += n;
            }
        }
        let (pkt_sizes, buf_off) = pack_planned_pcm_urb(
            &pcm,
            0,
            &pkt_frames,
            ch,
            subslot,
            &mut self.out_urbs[slot_idx].data_buf,
        );
        if buf_off == 0 {
            return false;
        }
        {
            let slot = &mut self.out_urbs[slot_idx];
            let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
            {
                let descs = slot.descs_mut();
                for p in 0..n_pkts {
                    descs[p].length = pkt_sizes.get(p).copied().unwrap_or(0) as u32;
                    descs[p].actual_length = 0;
                    descs[p].status = 0;
                }
            }
            let urb = slot.urb_mut();
            urb.urb_type = USBDEVFS_URB_TYPE_ISO;
            urb.endpoint = out_ep.address;
            urb.status = 0;
            urb.flags = USBDEVFS_URB_ISO_ASAP;
            urb.buffer = data_ptr;
            urb.buffer_length = buf_off as i32;
            urb.actual_length = 0;
            urb.start_frame = 0;
            urb.number_of_packets = n_pkts as i32;
            urb.error_count = 0;
            urb.signr = 0;
            urb.usercontext = slot_idx as *mut c_void;
        }
        let urb_ptr = self.out_urbs[slot_idx].urb_arg();
        match self.ioctl_raw_with_errno(USBDEVFS_SUBMITURB, urb_ptr) {
            Ok(_) => {
                self.feedback_tracker = next_tracker;
                // A mock ioctl does not complete URBs. Leaving the slot in flight
                // makes Drop wait out the discard timeout on every test open.
                if !matches!(self.transport, UsbTransport::Mock(_)) {
                    self.out_urbs[slot_idx].in_flight = true;
                    // Silence is not music. `stream_started` is armed only by a
                    // real PCM/DSD URB, or the HTTP prebuffer drains this URB
                    // and the next write is charged a fake underrun.
                    self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                }
                true
            }
            Err(_) => false,
        }
    }
}

impl AudioSink for UsbExclusiveSink {
    fn name(&self) -> &str {
        "USB Exclusive (UAPP)"
    }

    fn open(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
        if self.detached {
            return Err("USB DAC is detached".to_string());
        }
        let wanted_bits = if !cfg.is_dsd && self.config.target_bit_depth > 0 {
            self.config.target_bit_depth
        } else {
            cfg.bit_depth
        };
        let alt = self
            .descriptor
            .select_alt_setting(cfg.sample_rate, wanted_bits, cfg.is_dsd)
            .or_else(|| {
                if self.config.bit_depth_compat && !cfg.is_dsd {
                    self.descriptor.select_alt_setting(cfg.sample_rate, 16, false)
                } else {
                    None
                }
            })
            .or_else(|| {
                if self.config.bit_depth_compat || self.config.channel_compat || cfg.is_dsd {
                    let mut pcm_alts: Vec<&AudioStreamingAltSetting> = self
                        .descriptor
                        .alt_settings
                        .iter()
                        .filter(|a| a.out_endpoint.is_some() && !a.is_raw_dsd)
                        .collect();
                    pcm_alts.sort_by_key(|a| {
                        let nr = negotiate_alt_sample_rate(a, cfg.sample_rate);
                        let fam_ok = if same_rate_family(nr, cfg.sample_rate) {
                            0u8
                        } else {
                            1u8
                        };
                        let diff = nr.abs_diff(cfg.sample_rate);
                        (
                            fam_ok,
                            diff,
                            std::cmp::Reverse(a.effective_bits()),
                            std::cmp::Reverse(a.subslot_size),
                        )
                    });
                    pcm_alts.into_iter().next()
                } else {
                    None
                }
            })
            .cloned()
            .ok_or_else(|| {
                format!(
                    "USB DAC does not expose an AltSetting for {} Hz / {}-bit",
                    cfg.sample_rate, wanted_bits
                )
            })?;

        let negotiated_rate = if cfg.is_dsd && alt.is_raw_dsd {
            cfg.sample_rate
        } else {
            negotiate_alt_sample_rate(&alt, cfg.sample_rate)
        };

        let out_ep = alt
            .out_endpoint
            .clone()
            .ok_or_else(|| "Selected AltSetting has no OUT endpoint".to_string())?;

        let (urbs, packets) = iso_ring(
            self.descriptor.version,
            out_ep.interval,
            self.config.fg_buffer_ms,
            self.config.bg_buffer_ms,
        );
        let reuse = self.same_stream(cfg, &alt, negotiated_rate);

        // Cancel, then reap, before any buffer is replaced. DISCARDURB is async.
        if !reuse
            || self.out_urbs.iter().any(|u| u.in_flight)
            || self.fb_urbs.iter().any(|u| u.in_flight)
        {
            self.draining = true;
            self.discard_all_urbs();
            self.draining = false;
        }
        self.clear_pending_buffers();
        if self.detached || self.usb_dead {
            return Err("USB DAC is detached".to_string());
        }

        let (tracker_rate, packets_per_sec) = {
            let pps = match self.descriptor.version {
                UacVersion::Uac2 => {
                    let shift = out_ep.interval.saturating_sub(1).min(6) as u32;
                    8_000.0 / ((1u32 << shift) as f64)
                }
                UacVersion::Uac1 => 1_000.0,
            };
            let tr = if cfg.is_dsd && alt.is_raw_dsd {
                ((negotiated_rate as u64 * 2) / (alt.subslot_size.max(1) as u64)).max(1) as u32
            } else {
                negotiated_rate
            };
            (tr, pps)
        };
        let out_urb_duration_ms = (packets as f64 / packets_per_sec.max(1.0)) * 1000.0;

        // Same clock and alt as the track that just finished: keep the URBs.
        // set_interface / SET_CUR on every song is what races the kernel and
        // what makes the next open rebuild memory the previous URBs still own.
        // Reset the FeedbackTracker so stale EMA / fractional remainders don't
        // leak across tracks, and leave hardware volume untouched so physical
        // DAC buttons/knobs are not overwritten on gapless transitions.
        if reuse {
            self.next_urb_idx = 0;
            self.stream_started = false;
            self.stream_started_instant = None;
            self.underruns = 0;
            self.last_feedback_instant = None;
            self.active_rate = negotiated_rate;
            self.active_clock_rate = tracker_rate;
            self.out_urb_duration_ms = out_urb_duration_ms;
            self.active_is_dsd = cfg.is_dsd;
            self.feedback_tracker = Some(FeedbackTracker::new(tracker_rate, packets_per_sec));
            self.submit_feedback_urbs(&alt);
            return Ok(negotiated_from(self, cfg, &alt, negotiated_rate));
        }

        // Mute whenever the Feature Unit can. Volume SET_CUR is not part of a
        // clock change: fixed_100 must never be written 0 dB, and the DAC knob
        // is left alone until the engine applies the level after open.
        let was_muted = self.muted;
        let muted_for_clock = self.try_set_mute(true);
        if muted_for_clock {
            self.muted = true;
        }

        // UAC2 locks ClockSource while a streaming AltSetting is selected, so
        // SET_CUR during a rate change (48 kHz → 44.1 kHz) returns EBUSY.
        // Idle the stream, program the clock, then select the target alt.
        // UAC1 sends the rate to the OUT endpoint of the alt that is active,
        // so it still selects the alt first.
        let requested_clock_rate = tracker_rate;
        let actual_clock_rate = if self.descriptor.version == UacVersion::Uac2 {
            let _ = self.set_interface(alt.interface_num, 0);
            let actual = match self.set_sample_rate(&alt, requested_clock_rate) {
                Ok(r) => r,
                Err(e) => {
                    if muted_for_clock && !was_muted {
                        let _ = self.try_set_mute(false);
                    }
                    self.muted = was_muted;
                    return Err(e);
                }
            };
            if let Err(e) = self.set_interface(alt.interface_num, alt.alt_setting) {
                if muted_for_clock && !was_muted {
                    let _ = self.try_set_mute(false);
                }
                self.muted = was_muted;
                return Err(e);
            }
            actual
        } else {
            if let Err(e) = self.set_interface(alt.interface_num, alt.alt_setting) {
                if muted_for_clock && !was_muted {
                    let _ = self.try_set_mute(false);
                }
                self.muted = was_muted;
                return Err(e);
            }
            match self.set_sample_rate(&alt, requested_clock_rate) {
                Ok(r) => r,
                Err(e) => {
                    if muted_for_clock && !was_muted {
                        let _ = self.try_set_mute(false);
                    }
                    self.muted = was_muted;
                    return Err(e);
                }
            }
        };
        let negotiated_rate = if cfg.is_dsd && alt.is_raw_dsd {
            ((actual_clock_rate as u64 * (alt.subslot_size.max(1) as u64)) / 2).max(1) as u32
        } else {
            actual_clock_rate
        };
        self.implicit_fb_ready = match alt.implicit_feedback_interface {
            Some((in_if, in_alt)) => self.set_interface(in_if, in_alt).is_ok(),
            None => false,
        };
        if self.config.delayed_usb_link {
            std::thread::sleep(std::time::Duration::from_millis(120));
        } else if !matches!(self.transport, UsbTransport::Mock(_)) {
            // ESS-class PLLs (QX13 / ES9027SPRO) need ~45 ms after the clock moves.
            // Mock transports skip the wait; the step order is what the tests lock.
            std::thread::sleep(std::time::Duration::from_millis(crate::antipop::PLL_SETTLE_MS));
        }

        self.feedback_tracker = Some(FeedbackTracker::new(actual_clock_rate, packets_per_sec));

        let mps = (out_ep.max_packet_size as usize).max(64);
        self.packets_per_urb = packets;
        self.out_urbs = (0..urbs)
            .map(|_| IsoUrbSlot::new(packets, mps))
            .collect();
        self.fb_urbs = if let Some(fb_ep) = alt.feedback_endpoint.as_ref() {
            if alt.implicit_feedback_interface.is_some() && !self.implicit_fb_ready {
                Vec::new()
            } else {
                let fb_mps = (fb_ep.max_packet_size as usize).max(8);
                (0..FEEDBACK_URBS)
                    .map(|_| IsoUrbSlot::new(1, fb_mps))
                    .collect()
            }
        } else {
            Vec::new()
        };

        self.active_rate = negotiated_rate;
        self.active_clock_rate = actual_clock_rate;
        self.out_urb_duration_ms = out_urb_duration_ms;
        self.active_is_dsd = cfg.is_dsd;
        self.stream_started = false;
        self.stream_started_instant = None;
        self.last_feedback_instant = None;
        self.active_alt = Some(alt.clone());
        self.next_urb_idx = 0;

        self.query_playback_volume_range();
        // Stay muted across the engine's HTTP prebuffer (350 ms). A silence
        // URB here would drain before any music exists, unmute the DAC into
        // an empty pipe, and the next write would be charged a fake underrun.
        // No volume SET_CUR on this path (`fixed_100` stays untouched).
        self.underruns = 0;
        if muted_for_clock {
            self.muted = true;
        }
        self.submit_feedback_urbs(&alt);

        Ok(negotiated_from(self, cfg, &alt, negotiated_rate))
    }

    fn write_pcm_i32(&mut self, interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
        if self.detached || self.usb_dead {
            return Err("USB DAC detached".to_string());
        }
        if self.out_urbs.is_empty() {
            return Err("USB sink not opened".to_string());
        }
        self.reap_completed_urbs();

        let alt = match &self.active_alt {
            Some(a) => a.clone(),
            None => return Err("USB sink not opened".to_string()),
        };
        let out_ep = alt.out_endpoint.as_ref().unwrap();
        let ch = alt.channels.max(1) as usize;
        let subslot = alt.subslot_size.max(2);
        let total_frames = interleaved.len() / ch;
        if total_frames == 0 {
            return Ok(0);
        }
        // First real PCM after a muted open or pause. Queue enough silence URBs
        // while MUTE is still on so the pipe stays active past SILENCE_INTO_MUTE_MS,
        // then unmute with retry, then queue the caller's samples untouched.
        if self.muted {
            let is_mock = matches!(self.transport, UsbTransport::Mock(_));
            if !alt.is_raw_dsd {
                let silence_urbs = if is_mock {
                    1
                } else {
                    (((crate::antipop::SILENCE_INTO_MUTE_MS as f64 + 8.0)
                        / self.out_urb_duration_ms.max(1.0))
                    .ceil() as usize)
                        .clamp(1, 4)
                };
                for _ in 0..silence_urbs {
                    if !self.submit_one_pcm_urb_unblocking(false) {
                        break;
                    }
                }
                if !is_mock {
                    std::thread::sleep(std::time::Duration::from_millis(
                        crate::antipop::SILENCE_INTO_MUTE_MS,
                    ));
                }
            }
            let _ = self.unmute_with_retry();
            if !is_mock {
                self.reap_completed_urbs();
            }
        }
        // Music has not been queued yet, so this must not see `stream_started`.
        self.note_entry_underrun();
        if !self.fb_urbs.is_empty() && !self.fb_urbs.iter().any(|u| u.in_flight) {
            self.submit_feedback_urbs(&alt);
        }
        // Buffer all incoming samples so leftover frames across chunk boundaries
        // stitch seamlessly into the next full ISO URB (never emitting runt packets).
        self.pending_pcm.extend_from_slice(&interleaved[..total_frames * ch]);

        let n_pkts = self.packets_per_urb.max(1);
        let max_pkt = (out_ep.max_packet_size as usize).max(1);
        let bpf = (ch * (subslot as usize)).max(1);
        let max_frames = (max_pkt / bpf).max(1);

        loop {
            let avail_frames = self.pending_pcm.len().saturating_sub(self.pending_read_off) / ch;
            let slot_idx = self.next_urb_idx % self.out_urbs.len();
            let buf_cap_frames = self.out_urbs[slot_idx].data_buf.len() / bpf;

            // Quick peek before blocking: keep residuals buffered until a full URB is ready.
            if plan_pcm_urb_packets(
                self.feedback_tracker.as_ref(),
                n_pkts,
                max_frames,
                buf_cap_frames,
                avail_frames,
            )
            .is_none()
            {
                break;
            }

            // Full ring: wait for the kernel. Do not drop the rest of the song.
            if let Err(e) = self.await_free_out_slot(slot_idx) {
                compact_pending_vec(&mut self.pending_pcm, &mut self.pending_read_off, 4096 * ch);
                return Err(e);
            }

            // Re-plan after reaping so any fresh feedback report is reflected cleanly.
            let Some((pkt_frames, total_urb_frames, next_tracker)) = plan_pcm_urb_packets(
                self.feedback_tracker.as_ref(),
                n_pkts,
                max_frames,
                buf_cap_frames,
                avail_frames,
            ) else {
                break;
            };

            let (pkt_sizes, buf_off) = pack_planned_pcm_urb(
                &self.pending_pcm,
                self.pending_read_off,
                &pkt_frames,
                ch,
                subslot,
                &mut self.out_urbs[slot_idx].data_buf,
            );

            let slot = &mut self.out_urbs[slot_idx];
            let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
            let descs = slot.descs_mut();
            for p in 0..n_pkts {
                descs[p].length = pkt_sizes[p] as u32;
                descs[p].actual_length = 0;
                descs[p].status = 0;
            }
            let urb = slot.urb_mut();
            urb.urb_type = USBDEVFS_URB_TYPE_ISO;
            urb.endpoint = out_ep.address;
            urb.status = 0;
            urb.flags = USBDEVFS_URB_ISO_ASAP;
            urb.buffer = data_ptr;
            urb.buffer_length = buf_off as i32;
            urb.actual_length = 0;
            urb.start_frame = 0;
            urb.number_of_packets = n_pkts as i32;
            urb.error_count = 0;
            urb.signr = 0;
            urb.usercontext = slot_idx as *mut c_void;

            match self.submit_out_urb(slot_idx) {
                Ok(_) => {
                    self.feedback_tracker = next_tracker;
                    self.pending_read_off += total_urb_frames * ch;
                    self.out_urbs[slot_idx].in_flight = true;
                    if !self.stream_started {
                        self.stream_started = true;
                        self.stream_started_instant = Some(std::time::Instant::now());
                    }
                    self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                }
                Err(e) => {
                    compact_pending_vec(&mut self.pending_pcm, &mut self.pending_read_off, 4096 * ch);
                    return Err(e);
                }
            }
        }

        compact_pending_vec(&mut self.pending_pcm, &mut self.pending_read_off, 4096 * ch);
        Ok(total_frames)
    }

    fn write_raw_dsd(&mut self, interleaved_msb: &[u8]) -> Result<usize, String> {
        if self.detached || self.usb_dead {
            return Err("USB DAC detached".to_string());
        }
        let alt = self
            .active_alt
            .clone()
            .ok_or_else(|| "USB sink not opened".to_string())?;
        if !alt.is_raw_dsd {
            return Err("Active AltSetting is not Raw DSD".to_string());
        }
        if self.out_urbs.is_empty() {
            return Err("USB sink not opened".to_string());
        }
        if interleaved_msb.is_empty() {
            return Ok(0);
        }
        // Raw DSD is not padded with a PCM silence URB. Unmute only once a
        // real DSD frame is in hand, so open()'s mute survives the prebuffer.
        if self.muted {
            let _ = self.unmute_with_retry();
        }
        self.reap_completed_urbs();
        self.note_entry_underrun();
        if !self.fb_urbs.is_empty() && !self.fb_urbs.iter().any(|u| u.in_flight) {
            self.submit_feedback_urbs(&alt);
        }
        self.pending_dsd.extend_from_slice(interleaved_msb);

        let out_ep = alt.out_endpoint.as_ref().unwrap();
        let ch = alt.channels.max(1) as usize;
        let subslot = alt.subslot_size.max(1) as usize;
        let word_bytes = ch * subslot;
        let n_pkts = self.packets_per_urb.max(1);
        let max_pkt = (out_ep.max_packet_size as usize).max(word_bytes);
        let max_words = (max_pkt / word_bytes).max(1);

        loop {
            let avail_words =
                self.pending_dsd.len().saturating_sub(self.pending_dsd_read_off) / word_bytes;
            let slot_idx = self.next_urb_idx % self.out_urbs.len();
            let buf_cap_words = self.out_urbs[slot_idx].data_buf.len() / word_bytes;

            if plan_dsd_urb_packets(
                self.feedback_tracker.as_ref(),
                n_pkts,
                max_words,
                buf_cap_words,
                avail_words,
            )
            .is_none()
            {
                break;
            }

            if let Err(e) = self.await_free_out_slot(slot_idx) {
                compact_pending_vec(&mut self.pending_dsd, &mut self.pending_dsd_read_off, 65_536);
                return Err(e);
            }

            let Some((pkt_words, total_urb_words, next_tracker)) = plan_dsd_urb_packets(
                self.feedback_tracker.as_ref(),
                n_pkts,
                max_words,
                buf_cap_words,
                avail_words,
            ) else {
                break;
            };

            let mut buf_off = 0usize;
            let mut src_off = self.pending_dsd_read_off;
            let mut pkt_sizes = Vec::with_capacity(n_pkts);
            for &words in &pkt_words {
                let bytes = pack_dsd_native_slot(
                    &self.pending_dsd[src_off..],
                    ch,
                    subslot,
                    words,
                    &mut self.out_urbs[slot_idx].data_buf[buf_off..],
                );
                pkt_sizes.push(bytes);
                buf_off += bytes;
                src_off += words * word_bytes;
            }

            let slot = &mut self.out_urbs[slot_idx];
            let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
            let descs = slot.descs_mut();
            for p in 0..n_pkts {
                descs[p].length = pkt_sizes[p] as u32;
                descs[p].actual_length = 0;
                descs[p].status = 0;
            }
            let urb = slot.urb_mut();
            urb.urb_type = USBDEVFS_URB_TYPE_ISO;
            urb.endpoint = out_ep.address;
            urb.status = 0;
            urb.flags = USBDEVFS_URB_ISO_ASAP;
            urb.buffer = data_ptr;
            urb.buffer_length = buf_off as i32;
            urb.actual_length = 0;
            urb.start_frame = 0;
            urb.number_of_packets = n_pkts as i32;
            urb.error_count = 0;
            urb.signr = 0;
            urb.usercontext = slot_idx as *mut c_void;

            match self.submit_out_urb(slot_idx) {
                Ok(_) => {
                    self.feedback_tracker = next_tracker;
                    self.pending_dsd_read_off += total_urb_words * word_bytes;
                    self.out_urbs[slot_idx].in_flight = true;
                    if !self.stream_started {
                        self.stream_started = true;
                        self.stream_started_instant = Some(std::time::Instant::now());
                    }
                    self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                }
                Err(e) => {
                    compact_pending_vec(
                        &mut self.pending_dsd,
                        &mut self.pending_dsd_read_off,
                        65_536,
                    );
                    return Err(e);
                }
            }
        }
        compact_pending_vec(&mut self.pending_dsd, &mut self.pending_dsd_read_off, 65_536);
        Ok(interleaved_msb.len())
    }

    fn set_volume_control_mode(&mut self, mode: &str) {
        self.config.volume_control_mode = mode.to_string();
    }

    fn mark_hardware_volume_unavailable(&mut self) {
        self.hw_volume_failed = true;
    }

    fn transition_volume_mode(
        &mut self,
        prev_mode: &str,
        next_mode: &str,
        target_db: f32,
    ) -> Result<bool, String> {
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        let has_fu = self
            .descriptor
            .playback_volume_feature_unit(active_tl)
            .is_some();

        match next_mode {
            "fixed_100" => {
                // Never issue SET_CUR = 0 dB in fixed_100; preserve the DAC's physical level.
                self.config.volume_control_mode = "fixed_100".to_string();
                Ok(false)
            }
            "digital" => {
                let prev_was_hw = prev_mode != "digital"
                    && prev_mode != "fixed_100"
                    && !self.hw_volume_failed
                    && has_fu
                    && self.volume_db < -0.05;
                if prev_was_hw && self.active_alt.is_some() && !self.detached {
                    // Caller has already engaged digital attenuation + snapped gain.
                    // Mute (best-effort) and drain in-flight 0 dBFS URBs before lifting HW to 0 dB.
                    let muted = self.try_set_mute(true);
                    self.clear_pending_buffers();
                    self.drain_urbs();
                    self.stream_started = false;
                    self.config.volume_control_mode = "digital".to_string();
                    let _ = self.set_hardware_volume_db(0.0);
                    if muted {
                        let _ = self.try_set_mute(false);
                    }
                } else {
                    // Coming from fixed_100 or already digital: do not force SET_CUR = 0 dB.
                    self.config.volume_control_mode = "digital".to_string();
                }
                Ok(false)
            }
            _ => {
                // "dac_hardware" | "auto"
                self.config.volume_control_mode = next_mode.to_string();
                if self.hw_volume_failed || !has_fu {
                    return Ok(false);
                }
                if self.active_alt.is_some() && !self.detached {
                    if prev_mode == "digital" {
                        let muted = self.try_set_mute(true);
                        if let Err(e) = self.set_hardware_volume_db(target_db) {
                            if muted {
                                let _ = self.try_set_mute(false);
                            }
                            return Err(e);
                        }
                        self.clear_pending_buffers();
                        self.drain_urbs();
                        self.stream_started = false;
                        if muted {
                            let _ = self.try_set_mute(false);
                        }
                        Ok(true)
                    } else {
                        self.set_hardware_volume_db(target_db)?;
                        Ok(true)
                    }
                } else {
                    let max_db = self.hw_vol_max_db.min(0.0);
                    let min_db = self.hw_vol_min_db.min(max_db);
                    self.volume_db = target_db.clamp(min_db, max_db);
                    Ok(true)
                }
            }
        }
    }

    fn flush(&mut self) {
        if self.detached || self.usb_dead || self.out_urbs.is_empty() {
            self.clear_pending_buffers();
            return;
        }
        let Some(alt) = self.active_alt.clone() else {
            self.clear_pending_buffers();
            return;
        };
        let Some(out_ep) = alt.out_endpoint.clone() else {
            self.clear_pending_buffers();
            return;
        };

        if self.active_is_dsd {
            let ch = alt.channels.max(1) as usize;
            let subslot = alt.subslot_size.max(1) as usize;
            let word_bytes = (ch * subslot).max(1);
            let avail_bytes = self.pending_dsd.len().saturating_sub(self.pending_dsd_read_off);
            if avail_bytes == 0 {
                self.clear_pending_buffers();
                return;
            }
            let n_pkts = self.packets_per_urb.max(1);
            let max_pkt = (out_ep.max_packet_size as usize).max(word_bytes);
            let max_words = (max_pkt / word_bytes).max(1);
            let slot_idx = self.next_urb_idx % self.out_urbs.len();
            let buf_cap_words = self.out_urbs[slot_idx].data_buf.len() / word_bytes;

            let mut probe = self.feedback_tracker.clone();
            let mut needed_words = 0usize;
            for _ in 0..n_pkts {
                let want = probe
                    .as_mut()
                    .map(|t| t.next_packet_frames())
                    .unwrap_or(max_words);
                needed_words = needed_words.saturating_add(want.clamp(1, max_words));
            }
            if needed_words == 0 || needed_words > buf_cap_words {
                self.clear_pending_buffers();
                return;
            }
            let target_len = self.pending_dsd_read_off + needed_words * word_bytes;
            if self.pending_dsd.len() < target_len {
                self.pending_dsd.resize(target_len, 0x69);
            }
            if self.await_free_out_slot(slot_idx).is_ok() {
                let final_avail_words =
                    self.pending_dsd.len().saturating_sub(self.pending_dsd_read_off) / word_bytes;
                if let Some((pkt_words, total_urb_words, next_tracker)) = plan_dsd_urb_packets(
                    self.feedback_tracker.as_ref(),
                    n_pkts,
                    max_words,
                    buf_cap_words,
                    final_avail_words,
                ) {
                    let mut buf_off = 0usize;
                    let mut src_off = self.pending_dsd_read_off;
                    let mut pkt_sizes = Vec::with_capacity(n_pkts);
                    for &words in &pkt_words {
                        let bytes = pack_dsd_native_slot(
                            &self.pending_dsd[src_off..],
                            ch,
                            subslot,
                            words,
                            &mut self.out_urbs[slot_idx].data_buf[buf_off..],
                        );
                        pkt_sizes.push(bytes);
                        buf_off += bytes;
                        src_off += words * word_bytes;
                    }
                    let slot = &mut self.out_urbs[slot_idx];
                    let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
                    let descs = slot.descs_mut();
                    for p in 0..n_pkts {
                        descs[p].length = pkt_sizes[p] as u32;
                        descs[p].actual_length = 0;
                        descs[p].status = 0;
                    }
                    let urb = slot.urb_mut();
                    urb.urb_type = USBDEVFS_URB_TYPE_ISO;
                    urb.endpoint = out_ep.address;
                    urb.status = 0;
                    urb.flags = USBDEVFS_URB_ISO_ASAP;
                    urb.buffer = data_ptr;
                    urb.buffer_length = buf_off as i32;
                    urb.actual_length = 0;
                    urb.start_frame = 0;
                    urb.number_of_packets = n_pkts as i32;
                    urb.error_count = 0;
                    urb.signr = 0;
                    urb.usercontext = slot_idx as *mut c_void;

                    if self.muted {
                        let _ = self.unmute_with_retry();
                    }
                    if self.submit_out_urb(slot_idx).is_ok() {
                        self.feedback_tracker = next_tracker;
                        self.pending_dsd_read_off += total_urb_words * word_bytes;
                        self.out_urbs[slot_idx].in_flight = true;
                        self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                    }
                }
            }
            self.clear_pending_buffers();
            self.wait_drain_out_urbs(260);
            return;
        }
        let ch = alt.channels.max(1) as usize;
        let avail_frames = self.pending_pcm.len().saturating_sub(self.pending_read_off) / ch;
        if avail_frames == 0 {
            self.clear_pending_buffers();
            self.wait_drain_out_urbs(260);
            return;
        }
        let subslot = alt.subslot_size.max(2);
        let n_pkts = self.packets_per_urb.max(1);
        let max_pkt = (out_ep.max_packet_size as usize).max(1);
        let bpf = (ch * (subslot as usize)).max(1);
        let max_frames = (max_pkt / bpf).max(1);
        let slot_idx = self.next_urb_idx % self.out_urbs.len();
        let buf_cap_frames = self.out_urbs[slot_idx].data_buf.len() / bpf;

        // Compute exact frames needed for 1 complete URB and zero-pad the remainder.
        let mut probe = self.feedback_tracker.clone();
        let mut needed_frames = 0usize;
        for _ in 0..n_pkts {
            let want = probe
                .as_mut()
                .map(|t| t.next_packet_frames())
                .unwrap_or(max_frames);
            needed_frames = needed_frames.saturating_add(want.clamp(1, max_frames));
        }
        if needed_frames == 0 || needed_frames > buf_cap_frames {
            self.clear_pending_buffers();
            self.wait_drain_out_urbs(260);
            return;
        }
        if avail_frames < needed_frames {
            let pad_samples = (needed_frames - avail_frames) * ch;
            self.pending_pcm.resize(self.pending_pcm.len() + pad_samples, 0);
        }

        if self.await_free_out_slot(slot_idx).is_ok() {
            let final_avail = self.pending_pcm.len().saturating_sub(self.pending_read_off) / ch;
            if let Some((pkt_frames, total_urb_frames, next_tracker)) = plan_pcm_urb_packets(
                self.feedback_tracker.as_ref(),
                n_pkts,
                max_frames,
                buf_cap_frames,
                final_avail,
            ) {
                let (pkt_sizes, buf_off) = pack_planned_pcm_urb(
                    &self.pending_pcm,
                    self.pending_read_off,
                    &pkt_frames,
                    ch,
                    subslot,
                    &mut self.out_urbs[slot_idx].data_buf,
                );
                let slot = &mut self.out_urbs[slot_idx];
                let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
                let descs = slot.descs_mut();
                for p in 0..n_pkts {
                    descs[p].length = pkt_sizes[p] as u32;
                    descs[p].actual_length = 0;
                    descs[p].status = 0;
                }
                let urb = slot.urb_mut();
                urb.urb_type = USBDEVFS_URB_TYPE_ISO;
                urb.endpoint = out_ep.address;
                urb.status = 0;
                urb.flags = USBDEVFS_URB_ISO_ASAP;
                urb.buffer = data_ptr;
                urb.buffer_length = buf_off as i32;
                urb.actual_length = 0;
                urb.start_frame = 0;
                urb.number_of_packets = n_pkts as i32;
                urb.error_count = 0;
                urb.signr = 0;
                urb.usercontext = slot_idx as *mut c_void;

                if self.muted {
                    let _ = self.unmute_with_retry();
                }
                if self.submit_out_urb(slot_idx).is_ok() {
                    self.feedback_tracker = next_tracker;
                    self.pending_read_off += total_urb_frames * ch;
                    self.out_urbs[slot_idx].in_flight = true;
                    self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                }
            }
        }
        self.clear_pending_buffers();
        self.wait_drain_out_urbs(260);
    }

    fn set_hardware_volume_db(&mut self, db: f32) -> Result<(), String> {
        if self.config.volume_control_mode == "fixed_100" {
            return Ok(());
        }
        let max_db = self.hw_vol_max_db.min(0.0);
        let min_db = self.hw_vol_min_db.min(max_db);
        self.volume_db = match self.config.volume_control_mode.as_str() {
            "digital" => 0.0_f32.clamp(min_db, max_db),
            _ => db.clamp(min_db, max_db),
        };
        if self.detached || self.active_alt.is_none() {
            return Ok(());
        }
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        let Some(fu) = self.descriptor.playback_volume_feature_unit(active_tl).cloned() else {
            return Ok(());
        };
        if !fu.has_volume {
            return Ok(());
        }
        let raw = quantize_uac_volume_i16(
            db_to_uac_volume_i16(self.volume_db),
            self.hw_vol_min_raw,
            self.hw_vol_max_raw.min(0),
            self.hw_vol_res_raw,
        );
        let mut payload = raw.to_le_bytes();
        let req = match self.descriptor.version {
            UacVersion::Uac2 => UAC2_CS_CUR,
            UacVersion::Uac1 => UAC1_SET_CUR,
        };
        let w_index = ((fu.id as u16) << 8) | (self.descriptor.ac_interface as u16);
        self.ensure_interface_claimed(self.descriptor.ac_interface);

        let mut ch_attempted = 0usize;
        let mut ch_ok = 0usize;
        let mut first_ok_ch: Option<u8> = None;
        let mut master_ok = false;
        let mut fallback_master_ok = false;
        let mut fallback_ch_attempted = 0usize;
        let mut fallback_ch_ok = 0usize;
        let mut first_fallback_ch: Option<u8> = None;
        let mut tried_explicit = false;
        let mut last_err = String::new();

        if fu.channel_volume_mask != 0 {
            for ch in 1..=fu.channels.max(1) {
                if ch <= 32 && (fu.channel_volume_mask & (1u32 << (ch - 1))) != 0 {
                    tried_explicit = true;
                    ch_attempted += 1;
                    let ch_val = ((UAC_FU_VOLUME_CONTROL as u16) << 8) | (ch as u16);
                    match self.control_transfer(
                        USB_REQ_TYPE_CLASS_IF_OUT,
                        req,
                        ch_val,
                        w_index,
                        &mut payload,
                    ) {
                        Ok(_) => {
                            ch_ok += 1;
                            if first_ok_ch.is_none() {
                                first_ok_ch = Some(ch);
                            }
                        }
                        Err(e) => last_err = e,
                    }
                }
            }
        }
        if fu.master_has_volume && (fu.channel_volume_mask == 0 || ch_ok == 0) {
            tried_explicit = true;
            let master_val = (UAC_FU_VOLUME_CONTROL as u16) << 8;
            match self.control_transfer(
                USB_REQ_TYPE_CLASS_IF_OUT,
                req,
                master_val,
                w_index,
                &mut payload,
            ) {
                Ok(_) => master_ok = true,
                Err(e) => last_err = e,
            }
        }
        if !tried_explicit {
            let master_val = (UAC_FU_VOLUME_CONTROL as u16) << 8;
            match self.control_transfer(
                USB_REQ_TYPE_CLASS_IF_OUT,
                req,
                master_val,
                w_index,
                &mut payload,
            ) {
                Ok(_) => fallback_master_ok = true,
                Err(e) => {
                    last_err = e;
                    for ch in 1..=fu.channels.max(2) {
                        fallback_ch_attempted += 1;
                        let ch_val = ((UAC_FU_VOLUME_CONTROL as u16) << 8) | (ch as u16);
                        match self.control_transfer(
                            USB_REQ_TYPE_CLASS_IF_OUT,
                            req,
                            ch_val,
                            w_index,
                            &mut payload,
                        ) {
                            Ok(_) => {
                                fallback_ch_ok += 1;
                                if first_fallback_ch.is_none() {
                                    first_fallback_ch = Some(ch);
                                }
                            }
                            Err(ce) => last_err = ce,
                        }
                    }
                }
            }
        }

        let partial_channel_failure = ch_attempted > 0 && ch_ok > 0 && ch_ok < ch_attempted;
        let succeeded = if tried_explicit {
            !partial_channel_failure
                && ((ch_attempted > 0 && ch_ok == ch_attempted) || master_ok)
        } else {
            fallback_master_ok
                || (fallback_ch_attempted > 0 && fallback_ch_ok == fallback_ch_attempted)
        };

        if succeeded {
            self.hw_volume_failed = false;
            self.hw_vol_active_ch = if ch_attempted > 0 && ch_ok == ch_attempted {
                first_ok_ch
            } else if master_ok || fallback_master_ok {
                Some(0)
            } else {
                first_fallback_ch
            };
            Ok(())
        } else {
            self.hw_volume_failed = true;
            Err(if last_err.is_empty() {
                if partial_channel_failure {
                    "Partial per-channel hardware volume SET_CUR failure".to_string()
                } else {
                    "Hardware volume SET_CUR failed".to_string()
                }
            } else {
                last_err
            })
        }
    }

    fn read_hardware_volume_readback(&mut self) -> Option<HardwareVolumeReadback> {
        if self.detached
            || self.usb_dead
            || self.hw_volume_failed
            || self.hw_vol_get_cur_unsupported
            || self.config.volume_control_mode == "fixed_100"
            || self.config.volume_control_mode == "digital"
        {
            return None;
        }
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        let fu = self
            .descriptor
            .playback_volume_feature_unit(active_tl)
            .cloned()?;
        if !fu.has_volume {
            return None;
        }
        let ch = self.hw_vol_active_ch.unwrap_or_else(|| {
            if (fu.channel_volume_mask & 1) != 0 {
                1
            } else if fu.channel_volume_mask != 0 {
                (fu.channel_volume_mask.trailing_zeros() as u8) + 1
            } else {
                0
            }
        });
        let w_value = ((UAC_FU_VOLUME_CONTROL as u16) << 8) | (ch as u16);
        let w_index = ((fu.id as u16) << 8) | (self.descriptor.ac_interface as u16);
        let req = match self.descriptor.version {
            UacVersion::Uac2 => UAC2_CS_CUR,
            UacVersion::Uac1 => UAC1_GET_CUR,
        };
        let mut cur_buf = [0u8; 2];
        match self.control_transfer_timeout(
            USB_REQ_TYPE_CLASS_IF_IN,
            req,
            w_value,
            w_index,
            &mut cur_buf,
            80,
        ) {
            Ok(n) if n >= 2 => {
                let cur_raw = i16::from_le_bytes(cur_buf);
                let actual_db = if cur_raw == i16::MIN {
                    if self.volume_db <= -90.0 {
                        (-96.0_f32).max(self.hw_vol_min_db)
                    } else {
                        return None;
                    }
                } else {
                    uac_volume_i16_to_db(cur_raw)
                };
                Some(HardwareVolumeReadback {
                    actual_db,
                    res_db: (self.hw_vol_res_raw.max(1) as f32) / 256.0,
                    min_db: self.hw_vol_min_db,
                    max_db: self.hw_vol_max_db.min(0.0),
                })
            }
            _ => {
                // Disable runtime GET_CUR for this sink session without failing hardware volume.
                self.hw_vol_get_cur_unsupported = true;
                None
            }
        }
    }

    fn pause(&mut self) {
        // Mute, then (on a real DAC with a URB in flight) wait MUTE_SETTLE_MS
        // before DISCARDURB. Do not drop the streaming alt: resume and
        // same-clock reuse must not relock the PLL. `close` idles alt 0.
        self.begin_muted_cut();
    }

    fn close(&mut self) {
        self.begin_muted_cut();
        if let Some(alt) = self.active_alt.take() {
            if !self.detached {
                if let Some((in_if, _)) = alt.implicit_feedback_interface {
                    if self.implicit_fb_ready {
                        let _ = self.set_interface(in_if, 0);
                    }
                }
                let _ = self.set_interface(alt.interface_num, 0);
            }
        }
        self.implicit_fb_ready = false;
    }

    fn telemetry(&self) -> SinkTelemetry {
        let iso_in_flight = self.out_urbs.iter().filter(|u| u.in_flight).count() as u32;
        let iso_total_urbs = self.out_urbs.len() as u32;
        let buffer_waterline_ms = if iso_total_urbs > 0 && self.out_urb_duration_ms > 0.0 {
            (iso_in_flight as f64 * self.out_urb_duration_ms).round() as u32
        } else {
            0
        };
        let feedback_stale = if self.stream_started && !self.fb_urbs.is_empty() {
            let stale_limit = std::time::Duration::from_secs(2);
            match self.last_feedback_instant {
                Some(ts) => ts.elapsed() > stale_limit,
                None => self
                    .stream_started_instant
                    .map(|start| start.elapsed() > stale_limit)
                    .unwrap_or(false),
            }
        } else {
            false
        };
        let active_tl = self.active_alt.as_ref().map(|a| a.terminal_link);
        SinkTelemetry {
            feedback_hz: self
                .feedback_tracker
                .as_ref()
                .map(|t| t.current_rate_hz())
                .unwrap_or(self.active_rate as f64),
            feedback_stale,
            feedback_outliers_rejected: self
                .feedback_tracker
                .as_ref()
                .map(|t| t.outliers_rejected())
                .unwrap_or(0),
            last_raw_feedback_hex: self.last_raw_feedback_hex.clone(),
            urb_errors: self.urb_errors,
            underruns: self.underruns,
            active_alt_setting: self.active_alt.as_ref().map(|a| a.alt_setting),
            active_endpoint: self
                .active_alt
                .as_ref()
                .and_then(|a| a.out_endpoint.as_ref().map(|e| e.address)),
            audio_session_id: -1,
            iso_in_flight,
            iso_total_urbs,
            buffer_waterline_ms,
            has_hardware_volume: !self.hw_volume_failed
                && self
                    .descriptor
                    .playback_volume_feature_unit(active_tl)
                    .is_some(),
            device_name: if self.device_name.is_empty() {
                None
            } else {
                Some(self.device_name.clone())
            },
            system_mixer_bypassed: Some(true),
        }
    }
}

impl Drop for UsbExclusiveSink {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uac2_background_ring_is_96_to_128ms() {
        let (urbs, packets) = iso_ring(UacVersion::Uac2, 1, 200, 1500);
        assert_eq!(packets, 64);
        assert_eq!(urbs, 16);
        let us = urbs as u32 * packets as u32 * 125;
        assert!((96_000..=128_000).contains(&us));
        let (urbs_lo, packets_lo) = iso_ring(UacVersion::Uac2, 1, 96, 96);
        assert_eq!(packets_lo, 48);
        assert_eq!(urbs_lo, 16);
    }

    #[test]
    fn uac1_ring_stays_8_to_12_urbs() {
        let (urbs, packets) = iso_ring(UacVersion::Uac1, 1, 200, 1500);
        assert_eq!(packets, 8);
        assert!((8..=12).contains(&urbs));
    }

    #[test]
    fn iso_urb_header_is_8_byte_aligned() {
        let mut slot = IsoUrbSlot::new(64, 192);
        assert_eq!(slot.urb_arg() as usize % 8, 0);
        assert!(slot.descs_mut().len() >= 64);
        assert_eq!(slot.data_buf.len(), 64 * 192);
    }

    #[test]
    fn packet_frames_never_exceed_max_packet() {
        let max_pkt = 192usize;
        let ch = 2usize;
        let subslot = 3usize;
        let max_frames = (max_pkt / (ch * subslot)).max(1);
        assert_eq!(max_frames, 32);
        assert!(max_frames * ch * subslot <= max_pkt);
    }

    #[test]
    fn no_runt_iso_packets_across_4096_frame_flac_blocks() {
        let ch = 2usize;
        let subslot = 4u8;
        let bpf = ch * subslot as usize;
        let max_frames = 24usize;
        let blocks = 20usize;
        let block_frames = 4096usize;

        let cases = [
            (96_000u32, 64usize, 12usize, 12usize),
            (48_000u32, 48usize, 6usize, 6usize),
            (44_100u32, 64usize, 5usize, 6usize),
        ];

        for (rate_hz, n_pkts, min_expected, max_expected) in cases {
            let mut tracker = Some(FeedbackTracker::new(rate_hz, 8_000.0));
            let mut pending: Vec<i32> = Vec::new();
            let mut read_off = 0usize;
            let mut out_buf = vec![0u8; n_pkts * max_frames * bpf];
            let mut emitted_samples: Vec<i32> = Vec::new();
            let mut expected_samples: Vec<i32> = Vec::with_capacity(blocks * block_frames * ch);
            let mut urbs_emitted = 0usize;

            for blk in 0..blocks {
                let mut chunk = Vec::with_capacity(block_frames * ch);
                for f in 0..block_frames {
                    let base = (blk * block_frames + f) as i32;
                    let l = base.wrapping_mul(17).wrapping_add(3);
                    let r = base.wrapping_mul(-13).wrapping_sub(7);
                    chunk.push(l);
                    chunk.push(r);
                }
                expected_samples.extend_from_slice(&chunk);
                pending.extend_from_slice(&chunk);

                loop {
                    let avail_frames = pending.len().saturating_sub(read_off) / ch;
                    let buf_cap_frames = out_buf.len() / bpf;
                    let Some((pkt_frames, total_urb_frames, next_tracker)) =
                        plan_pcm_urb_packets(
                            tracker.as_ref(),
                            n_pkts,
                            max_frames,
                            buf_cap_frames,
                            avail_frames,
                        )
                    else {
                        break;
                    };
                    assert_eq!(
                        pkt_frames.len(),
                        n_pkts,
                        "partial URB emitted at {rate_hz} Hz"
                    );
                    for &pf in &pkt_frames {
                        assert!(
                            (min_expected..=max_expected).contains(&pf),
                            "runt/oversized ISO packet ({pf} frames) at {rate_hz} Hz"
                        );
                    }
                    let (pkt_sizes, total_bytes) =
                        pack_planned_pcm_urb(&pending, read_off, &pkt_frames, ch, subslot, &mut out_buf);
                    assert_eq!(pkt_sizes.len(), n_pkts);
                    assert_eq!(total_bytes, total_urb_frames * bpf);

                    for bytes in out_buf[..total_bytes].chunks_exact(4) {
                        emitted_samples.push(i32::from_le_bytes([
                            bytes[0], bytes[1], bytes[2], bytes[3],
                        ]));
                    }
                    tracker = next_tracker;
                    read_off += total_urb_frames * ch;
                    urbs_emitted += 1;
                }
                compact_pending_vec(&mut pending, &mut read_off, 4096 * ch);
            }

            assert!(urbs_emitted > 0, "expected URBs to be emitted at {rate_hz} Hz");
            let mut reconstructed = emitted_samples;
            reconstructed.extend_from_slice(&pending[read_off..]);
            assert_eq!(
                reconstructed, expected_samples,
                "sample stream mismatch at {rate_hz} Hz"
            );
        }
    }

    #[test]
    fn dsd_pending_buffer_emits_only_full_urbs_without_runt_packets() {
        let ch = 2usize;
        let n_pkts = 48usize;
        let max_pkt = 192usize;
        let pkt_bytes = (max_pkt / ch) * ch;
        let urb_bytes = n_pkts * pkt_bytes;
        assert_eq!(urb_bytes, 9216);

        let mut pending: Vec<u8> = Vec::new();
        let mut read_off = 0usize;
        let mut emitted: Vec<u8> = Vec::new();
        let mut expected: Vec<u8> = Vec::new();
        let mut urbs = 0usize;

        for blk in 0..20usize {
            let chunk: Vec<u8> = (0..4096usize)
                .map(|i| ((blk * 31 + i * 7) & 0xFF) as u8)
                .collect();
            expected.extend_from_slice(&chunk);
            pending.extend_from_slice(&chunk);

            while pending.len().saturating_sub(read_off) >= urb_bytes {
                emitted.extend_from_slice(&pending[read_off..read_off + urb_bytes]);
                read_off += urb_bytes;
                urbs += 1;
            }
            compact_pending_vec(&mut pending, &mut read_off, 65_536);
        }

        assert_eq!(urbs, (20 * 4096) / urb_bytes);
        let mut reconstructed = emitted;
        reconstructed.extend_from_slice(&pending[read_off..]);
        assert_eq!(reconstructed, expected);
    }

    #[test]
    fn errno_classification_distinguishes_retryable_and_fatal() {
        assert!(is_retryable_submit_errno(Some(libc::EBUSY)));
        assert!(is_retryable_submit_errno(Some(libc::EAGAIN)));
        assert!(!is_retryable_submit_errno(Some(libc::ENODEV)));
        assert!(!is_retryable_submit_errno(Some(libc::ESHUTDOWN)));
        assert!(!is_retryable_submit_errno(Some(libc::ENXIO)));
        assert!(!is_retryable_submit_errno(None));

        assert!(is_fatal_usb_errno(Some(libc::ENODEV)));
        assert!(is_fatal_usb_errno(Some(libc::ESHUTDOWN)));
        assert!(is_fatal_usb_errno(Some(libc::ENXIO)));
        assert!(!is_fatal_usb_errno(Some(libc::EBUSY)));
        assert!(!is_fatal_usb_errno(Some(libc::EAGAIN)));
        assert!(!is_fatal_usb_errno(None));
    }

    fn build_uac1_per_ch_vol_descriptor() -> Vec<u8> {
        use crate::usb_uac::{
            AC_FEATURE_UNIT, AC_HEADER, AC_INPUT_TERMINAL, AC_OUTPUT_TERMINAL, AS_FORMAT_TYPE,
            AS_GENERAL, EP_SYNC_ADAPTIVE, EP_TYPE_ISOCH, USB_CLASS_AUDIO, USB_DESC_CONFIG,
            USB_DESC_CS_INTERFACE, USB_DESC_ENDPOINT, USB_DESC_INTERFACE,
            USB_SUBCLASS_AUDIOCONTROL, USB_SUBCLASS_AUDIOSTREAMING,
        };
        vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x01, 0x30, 0x00, 1, 1,
            // Playback IT=1 (USB Streaming) -> FU=6 (ch1/ch2 vol only, master mute) -> OT=4 (Headphones)
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 2, 0x03, 0x00, 0, 0,
            10, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 6, 1, 1, 0x01, 0x02, 0x02, 0,
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 6, 0,
            // IF 1 Alt 1: AS Playback linked to IT=1, single fixed rate 48 kHz, 2ch 24-bit (subslot 3)
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            7, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x01, 0x01, 0x00,
            11, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 2, 3, 24, 1, 0x80, 0xBB, 0x00,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ADAPTIVE, 0x40, 0x01, 1,
        ]
    }

    #[derive(Default)]
    struct TestCtrlState {
        set_cur_calls: Vec<(u8, i16)>,
        submitted_urbs: usize,
        submitted_bytes: Vec<Vec<u8>>,
        fail_set_cur_vol: bool,
        stall_rate_set_cur: bool,
    }

    struct TestCtrlTransport {
        state: std::sync::Arc<std::sync::Mutex<TestCtrlState>>,
    }

    impl UsbIoctlTransport for TestCtrlTransport {
        fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
            let mut st = self.state.lock().unwrap();
            match req {
                USBDEVFS_IOCTL | USBDEVFS_CLAIMINTERFACE | USBDEVFS_SETINTERFACE => Ok(0),
                USBDEVFS_CONTROL => {
                    let xfer = unsafe { &*(arg as *const UsbDevFsCtrlTransfer) };
                    let cs = (xfer.w_value >> 8) as u8;
                    let ch = (xfer.w_value & 0xFF) as u8;
                    let is_ep = (xfer.b_request_type & 0x1F) == 0x02;
                    if is_ep && st.stall_rate_set_cur {
                        return Err((Some(libc::EPIPE), "Broken pipe (STALL)".to_string()));
                    }
                    if cs == UAC_FU_VOLUME_CONTROL && !xfer.data.is_null() && xfer.w_length >= 2 {
                        match xfer.b_request {
                            UAC1_GET_MIN => {
                                // -45.0 dB in Q8.8
                                let raw = (-45i16 * 256).to_le_bytes();
                                unsafe {
                                    std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 2);
                                }
                            }
                            UAC1_GET_MAX => {
                                // -5.0 dB in Q8.8
                                let raw = (-5i16 * 256).to_le_bytes();
                                unsafe {
                                    std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 2);
                                }
                            }
                            UAC1_GET_CUR => {
                                // -18.0 dB in Q8.8
                                let raw = (-18i16 * 256).to_le_bytes();
                                unsafe {
                                    std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 2);
                                }
                            }
                            UAC1_SET_CUR => {
                                if st.fail_set_cur_vol {
                                    return Err((Some(libc::EPIPE), "STALL".to_string()));
                                }
                                let mut b = [0u8; 2];
                                unsafe {
                                    std::ptr::copy_nonoverlapping(xfer.data as *const u8, b.as_mut_ptr(), 2);
                                }
                                st.set_cur_calls.push((ch, i16::from_le_bytes(b)));
                            }
                            _ => {}
                        }
                    }
                    Ok(xfer.w_length as i32)
                }
                USBDEVFS_SUBMITURB => {
                    let urb = unsafe { &*(arg as *const UsbDevFsUrb) };
                    if urb.buffer_length > 0 && !urb.buffer.is_null() {
                        let slice = unsafe {
                            std::slice::from_raw_parts(
                                urb.buffer as *const u8,
                                urb.buffer_length as usize,
                            )
                        };
                        st.submitted_bytes.push(slice.to_vec());
                    }
                    st.submitted_urbs += 1;
                    Ok(0)
                }
                USBDEVFS_REAPURBNDELAY => Err((Some(libc::EAGAIN), "EAGAIN".to_string())),
                USBDEVFS_DISCARDURB => Ok(0),
                _ => Ok(0),
            }
        }

        fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
            Ok(())
        }
    }

    #[test]
    fn negotiate_alt_sample_rate_prefers_same_family_multiple_then_highest() {
        let mut alt = AudioStreamingAltSetting {
            interface_num: 1,
            alt_setting: 1,
            channels: 2,
            subslot_size: 4,
            bit_resolution: 24,
            format_type: 1,
            format_tag: 1,
            is_raw_dsd: false,
            terminal_link: 1,
            discrete_rates: vec![44_100, 48_000, 88_200, 96_000],
            rate_ranges: Vec::new(),
            out_endpoint: None,
            feedback_endpoint: None,
            implicit_feedback_interface: None,
            implicit_feedback_bpf: 0,
        };
        assert_eq!(negotiate_alt_sample_rate(&alt, 96_000), 96_000);
        assert_eq!(negotiate_alt_sample_rate(&alt, 192_000), 96_000);
        assert_eq!(negotiate_alt_sample_rate(&alt, 176_400), 88_200);
        // Only 44.1 / 48 supported -> 192 kHz prefers 48 kHz (same family).
        alt.discrete_rates = vec![44_100, 48_000];
        assert_eq!(negotiate_alt_sample_rate(&alt, 192_000), 48_000);
        // Unsupported family -> falls back to highest rate supported.
        alt.discrete_rates = vec![44_100, 88_200];
        assert_eq!(negotiate_alt_sample_rate(&alt, 96_000), 88_200);
    }

    #[test]
    fn uac1_mock_volume_bounds_per_channel_set_stall_ignore_and_failure() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(TestCtrlState {
            stall_rate_set_cur: true,
            ..Default::default()
        }));
        let transport = UsbTransport::Mock(std::sync::Mutex::new(Box::new(TestCtrlTransport {
            state: state.clone(),
        })));
        let mut sink = UsbExclusiveSink::with_transport(
            transport,
            &raw,
            "Mock UAC1".to_string(),
            UsbExclusiveConfig::default(),
        )
        .expect("sink init");

        // Single fixed-rate UAC1 dongle returning STALL/EPIPE on rate SET_CUR must still open cleanly.
        let neg = sink
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open ignores STALL on single-fixed-rate UAC1");
        assert_eq!(neg.sample_rate, 48_000);
        assert_eq!(sink.hardware_volume_bounds_db(), (-45.0, -5.0));
        assert_eq!(sink.initial_hardware_volume_db(), Some(-18.0));
        assert!(sink.telemetry().has_hardware_volume);

        // Request 0 dB -> clamped to hw_vol_max_db (-5 dB) and sent to ch 1 & ch 2 ONLY.
        {
            state.lock().unwrap().set_cur_calls.clear();
        }
        sink.set_hardware_volume_db(0.0).expect("set hw vol");
        let calls = state.lock().unwrap().set_cur_calls.clone();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, 1);
        assert_eq!(calls[1].0, 2);
        assert!((uac_volume_i16_to_db(calls[0].1) - (-5.0)).abs() < 0.1);

        // Request -90 dB -> clamped to hw_vol_min_db (-45 dB).
        {
            state.lock().unwrap().set_cur_calls.clear();
        }
        sink.set_hardware_volume_db(-90.0).expect("set hw vol min");
        let calls = state.lock().unwrap().set_cur_calls.clone();
        assert!((uac_volume_i16_to_db(calls[0].1) - (-45.0)).abs() < 0.1);

        // Hot-sync volume control mode updates sink config cleanly.
        sink.set_volume_control_mode("digital");
        assert_eq!(sink.config.volume_control_mode, "digital");

        // All SET_CUR failing marks hw_volume_failed and drops has_hardware_volume in telemetry.
        state.lock().unwrap().fail_set_cur_vol = true;
        assert!(sink.set_hardware_volume_db(-20.0).is_err());
        assert!(!sink.telemetry().has_hardware_volume);
    }

    #[test]
    fn pack_dsd_native_slot_and_plan_dsd_urb_packets_match_uac2_layout() {
        // 1 word of stereo 32-bit Native DSD: interleaved [L0,R0, L1,R1, L2,R2, L3,R3]
        // must pack to [L0,L1,L2,L3, R0,R1,R2,R3].
        let interleaved = [0x10u8, 0xA0, 0x11, 0xA1, 0x12, 0xA2, 0x13, 0xA3];
        let mut out = [0u8; 8];
        let written = pack_dsd_native_slot(&interleaved, 2, 4, 1, &mut out);
        assert_eq!(written, 8);
        assert_eq!(out, [0x10, 0x11, 0x12, 0x13, 0xA0, 0xA1, 0xA2, 0xA3]);

        // DSD64 slot rate for subslot=4: (176_400 * 2) / 4 = 88_200 words/s = 11.025 words/uframe.
        let tracker = FeedbackTracker::new(88_200, 8_000.0);
        assert!(plan_dsd_urb_packets(Some(&tracker), 8, 16, 128, 40).is_none());
        let (pkts, total, _) =
            plan_dsd_urb_packets(Some(&tracker), 8, 16, 128, 100).expect("full dsd urb");
        assert_eq!(pkts.len(), 8);
        assert!(pkts.iter().all(|&w| w == 11 || w == 12));
        assert_eq!(total, pkts.iter().sum::<usize>());
    }

    #[test]
    fn flush_zero_pads_residual_pending_pcm_into_full_urb() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(TestCtrlState::default()));
        let transport = UsbTransport::Mock(std::sync::Mutex::new(Box::new(TestCtrlTransport {
            state: state.clone(),
        })));
        let mut sink = UsbExclusiveSink::with_transport(
            transport,
            &raw,
            "Mock Flush".to_string(),
            UsbExclusiveConfig::default(),
        )
        .expect("sink init");
        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");

        // Open stays muted and must not submit. The first write queues one
        // silence URB; a short residual stays pending until flush.
        let opened = state.lock().unwrap().submitted_urbs;
        assert_eq!(opened, 0, "open must not submit a URB while the DAC stays muted");
        assert!(sink.muted);
        let short_chunk = vec![0x1234_5600i32; 10 * 2];
        let accepted = sink.write_pcm_i32(&short_chunk, 24).expect("write");
        assert_eq!(accepted, 10);
        assert_eq!(
            state.lock().unwrap().submitted_urbs,
            opened + 1,
            "first write queues the opening silence URB and holds the residual"
        );
        assert_eq!(sink.underruns, 0);
        assert!(!sink.muted);

        sink.flush();
        let st = state.lock().unwrap();
        assert_eq!(st.submitted_urbs, opened + 2);
        let urb_bytes = st.submitted_bytes.last().expect("flush urb");
        // Residual tail beyond the 10 real frames (10 * 2 * 3 = 60 bytes) is zero-padded.
        assert!(urb_bytes.len() > 60);
        assert!(urb_bytes[60..].iter().all(|&b| b == 0));
        assert!(urb_bytes[..60].iter().any(|&b| b != 0), "flush URB must carry the residual");
    }

    #[test]
    fn pause_resets_feedback_timestamps_ignores_cancel_and_resubmits_fb_urbs() {
        use crate::usb_uac::{
            AC_CLOCK_SOURCE, AC_HEADER, AS_FORMAT_TYPE, AS_GENERAL, EP_SYNC_ASYNC,
            EP_TYPE_ISOCH, EP_USAGE_DATA, EP_USAGE_FEEDBACK, USB_CLASS_AUDIO, USB_DESC_CONFIG,
            USB_DESC_CS_INTERFACE, USB_DESC_ENDPOINT, USB_DESC_INTERFACE,
            USB_SUBCLASS_AUDIOCONTROL, USB_SUBCLASS_AUDIOSTREAMING,
        };
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x40, 0x00, 0x00,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x03, 0x07, 0x00, 0x00,
            9, USB_DESC_INTERFACE, 1, 1, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
            0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 24,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
            0x90, 0x01, 1,
            7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
            0x04, 0x00, 4,
        ];

        #[derive(Default)]
        struct FbState {
            fb_submits: usize,
            in_flight_fb: std::collections::VecDeque<usize>,
            reap_cancelled: std::collections::VecDeque<usize>,
        }
        struct FbTransport {
            state: std::sync::Arc<std::sync::Mutex<FbState>>,
        }
        impl UsbIoctlTransport for FbTransport {
            fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
                let mut st = self.state.lock().unwrap();
                match req {
                    USBDEVFS_SUBMITURB => {
                        let urb = unsafe { &*(arg as *const UsbDevFsUrb) };
                        if urb.usercontext as usize >= 0xF000 {
                            st.fb_submits += 1;
                            st.in_flight_fb.push_back(arg as usize);
                        }
                        Ok(0)
                    }
                    USBDEVFS_DISCARDURB => {
                        let urb = unsafe { &*(arg as *const UsbDevFsUrb) };
                        if urb.usercontext as usize >= 0xF000 {
                            let addr = arg as usize;
                            st.in_flight_fb.retain(|&p| p != addr);
                            st.reap_cancelled.push_back(addr);
                        }
                        Ok(0)
                    }
                    USBDEVFS_REAPURBNDELAY => {
                        if let Some(addr) = st.reap_cancelled.pop_front() {
                            let urb = unsafe { &mut *(addr as *mut UsbDevFsUrb) };
                            urb.status = -libc::ENOENT;
                            urb.error_count = 0;
                            unsafe { *(arg as *mut *mut c_void) = addr as *mut c_void };
                            Ok(0)
                        } else {
                            Err((Some(libc::EAGAIN), "EAGAIN".to_string()))
                        }
                    }
                    _ => Ok(0),
                }
            }
            fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
                Ok(())
            }
        }

        let state = std::sync::Arc::new(std::sync::Mutex::new(FbState::default()));
        let transport = UsbTransport::Mock(std::sync::Mutex::new(Box::new(FbTransport {
            state: state.clone(),
        })));
        let mut sink = UsbExclusiveSink::with_transport(
            transport,
            &raw,
            "Mock UAC2 FB".to_string(),
            UsbExclusiveConfig::default(),
        )
        .expect("sink init");
        sink.open(&StreamConfig {
            sample_rate: 96_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        let initial_fb_submits = state.lock().unwrap().fb_submits;
        assert!(initial_fb_submits > 0);
        assert!(sink.fb_urbs.iter().any(|u| u.in_flight));

        sink.stream_started = true;
        sink.stream_started_instant = Some(
            std::time::Instant::now()
                .checked_sub(std::time::Duration::from_secs(5))
                .unwrap_or_else(std::time::Instant::now),
        );
        sink.last_feedback_instant = Some(std::time::Instant::now());

        // Pause discards all URBs, clears feedback timestamps, and must NOT count -ENOENT as URB error.
        sink.pause();
        assert!(!sink.fb_urbs.iter().any(|u| u.in_flight));
        assert!(sink.stream_started_instant.is_none());
        assert!(sink.last_feedback_instant.is_none());
        assert_eq!(sink.telemetry().urb_errors, 0);
        assert!(!sink.telemetry().feedback_stale);

        // Next write after pause/resume must resubmit feedback URBs immediately.
        let chunk = vec![0i32; 16 * 2];
        let _ = sink.write_pcm_i32(&chunk, 24).expect("write after pause");
        assert!(state.lock().unwrap().fb_submits > initial_fb_submits);
        assert!(sink.fb_urbs.iter().any(|u| u.in_flight));
        assert!(!sink.telemetry().feedback_stale);
    }

    fn uac2_dual_clock_test_descriptor() -> Vec<u8> {
        use crate::usb_uac::{
            AC_CLOCK_SELECTOR, AC_CLOCK_SOURCE, AC_FEATURE_UNIT, AC_HEADER, AC_INPUT_TERMINAL,
            AC_OUTPUT_TERMINAL, AS_FORMAT_TYPE, AS_GENERAL, EP_SYNC_ASYNC, EP_TYPE_ISOCH,
            EP_USAGE_FEEDBACK, USB_CLASS_AUDIO, USB_DESC_CONFIG, USB_DESC_CS_INTERFACE,
            USB_DESC_ENDPOINT, USB_DESC_INTERFACE, USB_SUBCLASS_AUDIOCONTROL,
            USB_SUBCLASS_AUDIOSTREAMING,
        };
        vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x40, 0x00, 0x00,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x01, 0x07, 0, 0,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 42, 0x01, 0x07, 0, 0,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SELECTOR, 40, 2, 41, 42, 0x03,
            17, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 40, 2, 0x03, 0, 0, 0, 0, 0, 0, 0,
            18, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 1,
            0x0F, 0, 0, 0, 0x0F, 0, 0, 0, 0x0F, 0, 0, 0, 0,
            12, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 3, 0x02, 0x03, 0, 10, 40, 0, 0, 0,
            9, USB_DESC_INTERFACE, 1, 1, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, 0x01, 0, 0, 0, 2, 0x03, 0, 0, 0, 0,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 24,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x02, 1,
            7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK, 0x04, 0x00, 1,
            // Alt 2: Native Raw DSD (2ch, 4-byte subslot)
            9, USB_DESC_INTERFACE, 1, 2, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, 0x00, 0, 0, 0x80, 2, 0x03, 0, 0, 0, 0,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 32,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x02, 1,
            7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK, 0x04, 0x00, 1,
        ]
    }

    fn encode_uac2_discrete_rates(rates: &[u32]) -> Vec<u8> {
        let mut v = Vec::with_capacity(2 + rates.len() * 12);
        v.extend_from_slice(&(rates.len() as u16).to_le_bytes());
        for &r in rates {
            v.extend_from_slice(&r.to_le_bytes()); // MIN
            v.extend_from_slice(&r.to_le_bytes()); // MAX
            v.extend_from_slice(&0u32.to_le_bytes()); // RES
        }
        v
    }

    #[test]
    fn uac2_multi_subrange_volume_and_wres_quantization() {
        #[derive(Default)]
        struct VolState {
            last_set_raw: Option<i16>,
        }
        struct VolTransport {
            state: std::sync::Arc<std::sync::Mutex<VolState>>,
        }
        impl UsbIoctlTransport for VolTransport {
            fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
                if req == USBDEVFS_CONTROL {
                    let ctrl = unsafe { &mut *(arg as *mut UsbDevFsCtrlTransfer) };
                    let entity = (ctrl.w_index >> 8) as u8;
                    let cs = (ctrl.w_value >> 8) as u8;
                    if entity == 10 && cs == UAC_FU_VOLUME_CONTROL && ctrl.b_request == UAC2_CS_RANGE {
                        // 2 subranges: [-120..-60 dB] step 2 dB, [-60..0 dB] step 2 dB (0x0200)
                        let mut payload = Vec::new();
                        payload.extend_from_slice(&2u16.to_le_bytes());
                        for (mn, mx, res) in [(-120i16 * 256, -60i16 * 256, 0x0200u16), (-60i16 * 256, 0i16, 0x0200u16)] {
                            payload.extend_from_slice(&mn.to_le_bytes());
                            payload.extend_from_slice(&mx.to_le_bytes());
                            payload.extend_from_slice(&res.to_le_bytes());
                        }
                        let copy = payload.len().min(ctrl.w_length as usize);
                        unsafe {
                            std::ptr::copy_nonoverlapping(payload.as_ptr(), ctrl.data as *mut u8, copy);
                        }
                        return Ok(copy as i32);
                    }
                    if entity == 10 && cs == UAC_FU_VOLUME_CONTROL && ctrl.b_request == UAC2_CS_CUR {
                        if ctrl.b_request_type == USB_REQ_TYPE_CLASS_IF_IN {
                            let cur = db_to_uac_volume_i16(-18.0).to_le_bytes();
                            unsafe {
                                std::ptr::copy_nonoverlapping(cur.as_ptr(), ctrl.data as *mut u8, 2);
                            }
                            return Ok(2);
                        } else if ctrl.w_length >= 2 {
                            let b = unsafe { std::slice::from_raw_parts(ctrl.data as *const u8, 2) };
                            self.state.lock().unwrap().last_set_raw =
                                Some(i16::from_le_bytes([b[0], b[1]]));
                            return Ok(2);
                        }
                    }
                }
                Ok(0)
            }
            fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
                Ok(())
            }
        }

        let state = std::sync::Arc::new(std::sync::Mutex::new(VolState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &uac2_dual_clock_test_descriptor(),
            "MultiSubrange DAC".to_string(),
            UsbExclusiveConfig::default(),
            Box::new(VolTransport { state: state.clone() }),
        )
        .expect("sink");

        // Must aggregate both subranges rather than clamping max to -60 dB from subrange #0.
        assert_eq!(sink.hardware_volume_bounds_db(), (-120.0, 0.0));
        assert_eq!(sink.hw_vol_res_raw, 0x0200);

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");

        sink.set_hardware_volume_db(-20.7).expect("set vol");
        assert_eq!(
            state.lock().unwrap().last_set_raw,
            Some(db_to_uac_volume_i16(-20.0))
        );
    }

    #[test]
    fn uac2_dual_clock_selector_readback_and_reuse_behavior() {
        #[derive(Default)]
        struct ClkState {
            events: Vec<(u8, u8, u32)>, // (entity, cs, value)
            vol_writes: usize,
            get_cur_override: Option<u32>,
            stall_get_cur: bool,
        }
        struct ClkTransport {
            state: std::sync::Arc<std::sync::Mutex<ClkState>>,
            current_rate: u32,
        }
        impl UsbIoctlTransport for ClkTransport {
            fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
                if req == USBDEVFS_CONTROL {
                    let ctrl = unsafe { &mut *(arg as *mut UsbDevFsCtrlTransfer) };
                    let entity = (ctrl.w_index >> 8) as u8;
                    let cs = (ctrl.w_value >> 8) as u8;
                    if cs == UAC2_CS_SAM_FREQ_CONTROL && ctrl.b_request == UAC2_CS_RANGE {
                        let rates = match entity {
                            41 => encode_uac2_discrete_rates(&[44_100, 88_200]),
                            42 => encode_uac2_discrete_rates(&[48_000, 96_000]),
                            _ => return Err((Some(libc::EPIPE), "STALL".to_string())),
                        };
                        let copy = rates.len().min(ctrl.w_length as usize);
                        unsafe {
                            std::ptr::copy_nonoverlapping(rates.as_ptr(), ctrl.data as *mut u8, copy);
                        }
                        return Ok(copy as i32);
                    }
                    if entity == 40
                        && cs == UAC2_CX_CLOCK_SELECTOR_CONTROL
                        && ctrl.b_request == UAC2_CS_CUR
                        && ctrl.b_request_type == USB_REQ_TYPE_CLASS_IF_OUT
                    {
                        let pin = unsafe { *(ctrl.data as *const u8) };
                        self.state.lock().unwrap().events.push((40, cs, pin as u32));
                        return Ok(1);
                    }
                    if (entity == 41 || entity == 42)
                        && cs == UAC2_CS_SAM_FREQ_CONTROL
                        && ctrl.b_request == UAC2_CS_CUR
                    {
                        if ctrl.b_request_type == USB_REQ_TYPE_CLASS_IF_OUT && ctrl.w_length >= 4 {
                            let b = unsafe { std::slice::from_raw_parts(ctrl.data as *const u8, 4) };
                            let r = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
                            self.current_rate = r;
                            self.state.lock().unwrap().events.push((entity, cs, r));
                            return Ok(4);
                        }
                        if ctrl.b_request_type == USB_REQ_TYPE_CLASS_IF_IN {
                            let st = self.state.lock().unwrap();
                            if st.stall_get_cur {
                                return Err((Some(libc::EPIPE), "STALL".to_string()));
                            }
                            let reply = st.get_cur_override.unwrap_or(self.current_rate).to_le_bytes();
                            unsafe {
                                std::ptr::copy_nonoverlapping(reply.as_ptr(), ctrl.data as *mut u8, 4);
                            }
                            return Ok(4);
                        }
                    }
                    if entity == 10
                        && cs == UAC_FU_VOLUME_CONTROL
                        && ctrl.b_request == UAC2_CS_CUR
                        && ctrl.b_request_type == USB_REQ_TYPE_CLASS_IF_OUT
                    {
                        self.state.lock().unwrap().vol_writes += 1;
                        return Ok(2);
                    }
                }
                Ok(0)
            }
            fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
                Ok(())
            }
        }

        let state = std::sync::Arc::new(std::sync::Mutex::new(ClkState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &uac2_dual_clock_test_descriptor(),
            "DualClock DAC".to_string(),
            UsbExclusiveConfig::default(),
            Box::new(ClkTransport { state: state.clone(), current_rate: 48_000 }),
        )
        .expect("sink");

        // Both crystals' rates must be preserved!
        let all = &sink.descriptor().hardware_supported_rates;
        assert_eq!(all, &vec![44_100, 48_000, 88_200, 96_000]);

        // Opening 44.1 kHz selects pin 1 (CS 41) before setting sample rate.
        let neg44 = sink
            .open(&StreamConfig {
                sample_rate: 44_100,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open 44.1");
        assert_eq!(neg44.sample_rate, 44_100);
        {
            let evs = state.lock().unwrap().events.clone();
            assert_eq!(evs[0], (40, UAC2_CX_CLOCK_SELECTOR_CONTROL, 1));
            assert_eq!(evs[1], (41, UAC2_CS_SAM_FREQ_CONTROL, 44_100));
        }

        // Reuse same stream: must reset FeedbackTracker and NOT overwrite hardware volume.
        if let Some(t) = sink.feedback_tracker.as_mut() {
            assert!(t.update_rate_hz(44_200.0));
            assert!((t.current_rate_hz() - 44_100.0).abs() > 1.0);
        }
        let vol_writes_before_reuse = state.lock().unwrap().vol_writes;
        sink.open(&StreamConfig {
            sample_rate: 44_100,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("reuse open 44.1");
        assert_eq!(
            state.lock().unwrap().vol_writes,
            vol_writes_before_reuse,
            "reuse must not overwrite DAC hardware volume"
        );
        assert!(
            sink.feedback_tracker
                .as_ref()
                .is_some_and(|t| (t.current_rate_hz() - 44_100.0).abs() < 0.01),
            "reuse must reset FeedbackTracker back to nominal 44100 Hz"
        );

        // Switching to 96 kHz selects pin 2 (CS 42); simulate DAC locking at 48 kHz via GET_CUR.
        state.lock().unwrap().events.clear();
        state.lock().unwrap().get_cur_override = Some(48_000);
        let neg_locked = sink
            .open(&StreamConfig {
                sample_rate: 96_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open 96 locked at 48");
        assert_eq!(neg_locked.sample_rate, 48_000);
        {
            let evs = state.lock().unwrap().events.clone();
            assert_eq!(evs[0], (40, UAC2_CX_CLOCK_SELECTOR_CONTROL, 2));
            assert_eq!(evs[1], (42, UAC2_CS_SAM_FREQ_CONTROL, 96_000));
        }

        // STALL on GET_CUR gracefully keeps the requested rate.
        {
            let mut st = state.lock().unwrap();
            st.get_cur_override = None;
            st.stall_get_cur = true;
        }
        let neg_stall = sink
            .open(&StreamConfig {
                sample_rate: 88_200,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open 88.2 with GET_CUR stall");
        assert_eq!(neg_stall.sample_rate, 88_200);
    }

    #[test]
    fn uac2_accepts_3_byte_q10_14_explicit_feedback_and_flushes_dsd_with_0x69() {
        #[derive(Default)]
        struct DsdFbState {
            fb_urb_addr: Option<usize>,
            fb_delivered: bool,
            submitted_out_bytes: Vec<Vec<u8>>,
        }
        struct DsdFbTransport {
            state: std::sync::Arc<std::sync::Mutex<DsdFbState>>,
        }
        impl UsbIoctlTransport for DsdFbTransport {
            fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
                let mut st = self.state.lock().unwrap();
                match req {
                    USBDEVFS_SUBMITURB => {
                        let urb = unsafe { &*(arg as *const UsbDevFsUrb) };
                        if urb.endpoint == 0x81 {
                            st.fb_urb_addr = Some(arg as usize);
                        } else if urb.endpoint == 0x01 && urb.buffer_length > 0 {
                            let bytes = unsafe {
                                std::slice::from_raw_parts(
                                    urb.buffer as *const u8,
                                    urb.buffer_length as usize,
                                )
                            };
                            st.submitted_out_bytes.push(bytes.to_vec());
                        }
                        Ok(0)
                    }
                    USBDEVFS_REAPURBNDELAY => {
                        if !st.fb_delivered {
                            if let Some(addr) = st.fb_urb_addr.take() {
                                st.fb_delivered = true;
                                let urb = unsafe { &mut *(addr as *mut UsbDevFsUrb) };
                                // 3-byte Q10.14 for 44.1 kHz (44.1 << 14 = 722_534 = 0x0B0666)
                                let q = (44.1_f64 * 16_384.0).round() as u32;
                                let b = q.to_le_bytes();
                                unsafe {
                                    std::ptr::copy_nonoverlapping(
                                        b.as_ptr(),
                                        urb.buffer as *mut u8,
                                        3,
                                    );
                                }
                                urb.status = 0;
                                urb.error_count = 0;
                                urb.actual_length = 3;
                                let desc_ptr = (addr + std::mem::size_of::<UsbDevFsUrb>())
                                    as *mut UsbDevFsIsoPacketDesc;
                                unsafe {
                                    (*desc_ptr).actual_length = 3;
                                    (*desc_ptr).status = 0;
                                    *(arg as *mut *mut c_void) = addr as *mut c_void;
                                }
                                return Ok(0);
                            }
                        }
                        Err((Some(libc::EAGAIN), "EAGAIN".to_string()))
                    }
                    _ => Ok(0),
                }
            }
            fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
                Ok(())
            }
        }

        let state = std::sync::Arc::new(std::sync::Mutex::new(DsdFbState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &uac2_dual_clock_test_descriptor(),
            "DSD+3B-FB DAC".to_string(),
            UsbExclusiveConfig::default(),
            Box::new(DsdFbTransport { state: state.clone() }),
        )
        .expect("sink");

        // Verify 3-byte Q10.14 explicit feedback is accepted on UAC2.
        sink.open(&StreamConfig {
            sample_rate: 44_100,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open pcm");
        sink.reap_completed_urbs();
        let fb_hz = sink.telemetry().feedback_hz;
        assert!(
            (fb_hz - 44_100.0).abs() < 10.0,
            "expected UAC2 3-byte Q10.14 feedback ~44100 Hz, got {fb_hz}"
        );

        // Now open Native Raw DSD alt-setting, write a small residual (< 1 URB), and call flush().
        sink.open(&StreamConfig {
            sample_rate: 176_400,
            bit_depth: 1,
            channels: 2,
            is_dsd: true,
            bit_perfect: true,
        })
        .expect("open dsd");
        state.lock().unwrap().submitted_out_bytes.clear();
        let tail = vec![0xA5u8; 16];
        let _ = sink.write_raw_dsd(&tail).expect("write residual dsd");
        assert!(
            state.lock().unwrap().submitted_out_bytes.is_empty(),
            "partial DSD chunk must stay buffered before flush"
        );
        sink.flush();
        let st = state.lock().unwrap();
        assert_eq!(st.submitted_out_bytes.len(), 1, "flush must emit final DSD URB");
        let sent = &st.submitted_out_bytes[0];
        assert!(sent.contains(&0xA5), "flushed DSD URB must contain residual data");
        assert!(sent.contains(&0x69), "flushed DSD URB must pad tail with DSD silence 0x69");
    }

    #[derive(Default)]
    struct SafetyAuditState {
        events: Vec<String>,
        stall_mute: bool,
        unmute_fail_remaining: usize,
        fail_set_iface: bool,
        stall_vol_ch: Option<u8>,
        stall_all_vol: bool,
        stall_get_cur: bool,
        cur_vol_raw: Option<i16>,
        ebusy_submit_remaining: usize,
        in_flight_urbs: std::collections::VecDeque<usize>,
    }

    struct SafetyAuditTransport {
        state: std::sync::Arc<std::sync::Mutex<SafetyAuditState>>,
    }

    impl UsbIoctlTransport for SafetyAuditTransport {
        fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
            let mut st = self.state.lock().unwrap();
            match req {
                USBDEVFS_IOCTL | USBDEVFS_CLAIMINTERFACE => Ok(0),
                USBDEVFS_SETINTERFACE => {
                    let si = unsafe { &*(arg as *const UsbDevFsSetInterface) };
                    if st.fail_set_iface {
                        st.events.push(format!("set_iface_err:{}:{}", si.interface, si.altsetting));
                        return Err((Some(libc::EPIPE), "EPIPE".to_string()));
                    }
                    st.events.push(format!("set_iface:{}:{}", si.interface, si.altsetting));
                    Ok(0)
                }
                USBDEVFS_CONTROL => {
                    let xfer = unsafe { &*(arg as *const UsbDevFsCtrlTransfer) };
                    let cs = (xfer.w_value >> 8) as u8;
                    let ch = (xfer.w_value & 0xFF) as u8;
                    if cs == UAC_FU_MUTE_CONTROL && xfer.b_request == UAC1_SET_CUR && !xfer.data.is_null() {
                        let v = unsafe { *(xfer.data as *const u8) };
                        if st.stall_mute {
                            st.events.push(format!("mute_stall:{v}"));
                            return Err((Some(libc::EPIPE), "STALL".to_string()));
                        }
                        if v == 0 && st.unmute_fail_remaining > 0 {
                            st.unmute_fail_remaining -= 1;
                            st.events.push("mute_ebusy:0".to_string());
                            return Err((Some(libc::EBUSY), "EBUSY".to_string()));
                        }
                        st.events.push(format!("mute:{v}"));
                        return Ok(1);
                    }
                    if cs == UAC_FU_VOLUME_CONTROL && !xfer.data.is_null() && xfer.w_length >= 2 {
                        match xfer.b_request {
                            UAC1_GET_MIN => {
                                let raw = (-60i16 * 256).to_le_bytes();
                                unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 2); }
                            }
                            UAC1_GET_MAX => {
                                let raw = (0i16).to_le_bytes();
                                unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 2); }
                            }
                            UAC1_GET_CUR => {
                                if st.stall_get_cur {
                                    st.events.push(format!("get_cur_stall:ch{ch}"));
                                    return Err((Some(libc::EPIPE), "STALL".to_string()));
                                }
                                let raw = st.cur_vol_raw.unwrap_or(-24i16 * 256).to_le_bytes();
                                st.events.push(format!("get_cur:ch{ch}"));
                                unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 2); }
                            }
                            UAC1_SET_CUR => {
                                if st.stall_all_vol || st.stall_vol_ch == Some(ch) {
                                    st.events.push(format!("vol_stall:ch{ch}"));
                                    return Err((Some(libc::EPIPE), "STALL".to_string()));
                                }
                                let mut b = [0u8; 2];
                                unsafe { std::ptr::copy_nonoverlapping(xfer.data as *const u8, b.as_mut_ptr(), 2); }
                                let db = uac_volume_i16_to_db(i16::from_le_bytes(b));
                                st.events.push(format!("vol:ch{ch}:{db:.1}"));
                            }
                            _ => {}
                        }
                    }
                    Ok(xfer.w_length as i32)
                }
                USBDEVFS_SUBMITURB => {
                    if st.ebusy_submit_remaining > 0 {
                        st.ebusy_submit_remaining -= 1;
                        return Err((Some(libc::EBUSY), "Device or resource busy".to_string()));
                    }
                    st.in_flight_urbs.push_back(arg as usize);
                    st.events.push("submit_urb".to_string());
                    Ok(0)
                }
                USBDEVFS_DISCARDURB => {
                    st.events.push("discard_urb".to_string());
                    Ok(0)
                }
                USBDEVFS_REAPURBNDELAY => {
                    if let Some(ptr) = st.in_flight_urbs.pop_front() {
                        let out_ptr = arg as *mut *mut c_void;
                        unsafe {
                            *out_ptr = ptr as *mut c_void;
                        }
                        Ok(0)
                    } else {
                        Err((Some(libc::EAGAIN), "EAGAIN".to_string()))
                    }
                }
                _ => Ok(0),
            }
        }

        fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
            Ok(())
        }
    }

    #[test]
    fn fixed_100_never_sends_set_cur_on_open_or_transition() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "FIIO QX13 Mock".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "fixed_100".to_string(),
                smooth_volume_handoff: false,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open fixed_100");
        assert!(sink.set_hardware_volume_db(0.0).is_ok());
        assert!(sink.set_hardware_volume_db(-20.0).is_ok());

        // Switching digital -> fixed_100 and fixed_100 -> digital must also never send SET_CUR volume.
        assert_eq!(sink.transition_volume_mode("digital", "fixed_100", 0.0).unwrap(), false);
        assert_eq!(sink.transition_volume_mode("fixed_100", "digital", -20.0).unwrap(), false);

        let vol_events: Vec<_> = state
            .lock()
            .unwrap()
            .events
            .iter()
            .filter(|e| e.starts_with("vol:"))
            .cloned()
            .collect();
        assert!(vol_events.is_empty(), "fixed_100 must never send SET_CUR volume, got {vol_events:?}");
    }

    #[test]
    fn atomic_transition_hw_to_digital_drains_urbs_and_mutes_before_lifting_hw() {
        let raw = build_uac1_per_ch_vol_descriptor();
        for stall_mute in [false, true] {
            let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState {
                stall_mute,
                ..Default::default()
            }));
            let mut sink = UsbExclusiveSink::with_mock_transport(
                &raw,
                "Mock DAC".to_string(),
                UsbExclusiveConfig {
                    volume_control_mode: "dac_hardware".to_string(),
                    smooth_volume_handoff: false,
                    ..UsbExclusiveConfig::default()
                },
                Box::new(SafetyAuditTransport { state: state.clone() }),
            )
            .expect("sink init");

            sink.open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open");
            sink.set_hardware_volume_db(-20.0).expect("set -20");
            // Simulate an in-flight URB carrying un-attenuated 0 dBFS PCM.
            let urb_ptr = sink.out_urbs[0].urb_arg() as usize;
            sink.out_urbs[0].in_flight = true;
            state.lock().unwrap().in_flight_urbs.push_back(urb_ptr);
            state.lock().unwrap().events.clear();

            let use_hw = sink
                .transition_volume_mode("dac_hardware", "digital", -20.0)
                .expect("transition hw->digital");
            assert!(!use_hw);

            let events = state.lock().unwrap().events.clone();
            let discard_idx = events.iter().position(|e| e == "discard_urb").expect("must drain URBs");
            let first_vol_idx = events.iter().position(|e| e.starts_with("vol:")).expect("must lift HW to 0 dB");
            assert!(
                discard_idx < first_vol_idx,
                "must drain in-flight URBs before lifting HW to 0 dB (stall_mute={stall_mute}): {events:?}"
            );
            if !stall_mute {
                let mute_idx = events.iter().position(|e| e == "mute:1").expect("must mute first");
                let unmute_idx = events.iter().rposition(|e| e == "mute:0").expect("must unmute after");
                assert!(mute_idx < discard_idx && first_vol_idx < unmute_idx, "bad order: {events:?}");
            }
            assert!(events.iter().any(|e| e == "vol:ch1:0.0"));
            assert!(events.iter().any(|e| e == "vol:ch2:0.0"));
        }
    }

    #[test]
    fn atomic_transition_digital_to_hw_fails_safely_on_stall() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "BrokenFU DAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "digital".to_string(),
                smooth_volume_handoff: false,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");

        state.lock().unwrap().stall_all_vol = true;
        assert!(sink.transition_volume_mode("digital", "dac_hardware", -20.0).is_err());
        assert!(!sink.telemetry().has_hardware_volume);
    }

    #[test]
    fn partial_channel_stall_marks_hw_volume_failed() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState {
            stall_vol_ch: Some(2),
            ..Default::default()
        }));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "HalfStall DAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "dac_hardware".to_string(),
                smooth_volume_handoff: false,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");

        assert!(sink.set_hardware_volume_db(-18.0).is_err());
        assert!(!sink.telemetry().has_hardware_volume);
    }

    #[test]
    fn soft_recovery_restores_hardware_volume_and_skips_in_fixed_100() {
        let raw = build_uac1_per_ch_vol_descriptor();

        // Hardware volume mode: soft-recovery must re-apply saved volume (-22 dB).
        let state_hw = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink_hw = UsbExclusiveSink::with_mock_transport(
            &raw,
            "Mock DAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "dac_hardware".to_string(),
                smooth_volume_handoff: true,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state_hw.clone() }),
        )
        .expect("sink init");
        sink_hw
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open");
        sink_hw.set_hardware_volume_db(-22.0).expect("set -22");
        {
            let mut st = state_hw.lock().unwrap();
            st.events.clear();
            st.ebusy_submit_remaining = 7; // Force 1 initial + 6 retries -> soft recovery
        }
        sink_hw.submit_out_urb(0).expect("soft recovery succeeds");
        let events_hw = state_hw.lock().unwrap().events.clone();
        assert!(events_hw.iter().any(|e| e == "set_iface:1:0"));
        assert!(events_hw.iter().any(|e| e == "set_iface:1:1"));
        assert!(
            events_hw.iter().any(|e| e == "vol:ch1:-22.0"),
            "soft recovery must restore -22 dB hardware volume: {events_hw:?}"
        );
        assert!(events_hw.iter().any(|e| e == "vol:ch2:-22.0"));

        // fixed_100 mode: soft-recovery must NOT send SET_CUR volume.
        let state_fx = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink_fx = UsbExclusiveSink::with_mock_transport(
            &raw,
            "QX13 Fixed".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "fixed_100".to_string(),
                smooth_volume_handoff: true,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state_fx.clone() }),
        )
        .expect("sink init");
        sink_fx
            .open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open");
        {
            let mut st = state_fx.lock().unwrap();
            st.events.clear();
            st.ebusy_submit_remaining = 7;
        }
        sink_fx.submit_out_urb(0).expect("soft recovery succeeds");
        let events_fx = state_fx.lock().unwrap().events.clone();
        assert!(
            !events_fx.iter().any(|e| e.starts_with("vol:")),
            "fixed_100 soft recovery must never send SET_CUR volume: {events_fx:?}"
        );
    }

    #[test]
    fn digital_mode_at_zero_db_skips_redundant_set_cur_on_open_and_recovery() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "DigitalZero".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "digital".to_string(),
                smooth_volume_handoff: true,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.volume_db = 0.0;
        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        let events_open = state.lock().unwrap().events.clone();
        assert!(
            !events_open.iter().any(|e| e.starts_with("vol:")),
            "digital mode at 0 dB must skip SET_CUR on open: {events_open:?}"
        );

        {
            let mut st = state.lock().unwrap();
            st.events.clear();
            st.ebusy_submit_remaining = 7;
        }
        sink.submit_out_urb(0).expect("soft recovery succeeds");
        let events_rec = state.lock().unwrap().events.clone();
        assert!(
            !events_rec.iter().any(|e| e.starts_with("vol:")),
            "digital mode at 0 dB must skip SET_CUR on soft recovery: {events_rec:?}"
        );
    }

    #[test]
    fn get_cur_readback_returns_actual_quantized_db_and_active_channel() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState {
            cur_vol_raw: Some(-18i16 * 256 - 128), // -18.5 dB
            ..SafetyAuditState::default()
        }));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "ReadbackDAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "dac_hardware".to_string(),
                smooth_volume_handoff: true,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        sink.set_hardware_volume_db(-18.2).expect("set volume");
        let rb = sink
            .read_hardware_volume_readback()
            .expect("readback must succeed");
        assert!(
            state.lock().unwrap().events.iter().any(|e| e == "get_cur:ch1"),
            "expected GET_CUR on active channel 1"
        );
        assert!((rb.actual_db - (-18.5)).abs() < 0.05);
        assert!(!sink.hw_volume_failed);
        assert!(!sink.hw_vol_get_cur_unsupported);
    }

    #[test]
    fn get_cur_readback_stall_disables_readback_without_marking_hw_volume_failed() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState {
            stall_get_cur: true,
            ..SafetyAuditState::default()
        }));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "NoGetCurDAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "dac_hardware".to_string(),
                smooth_volume_handoff: true,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        sink.set_hardware_volume_db(-20.0).expect("set volume");
        assert!(sink.read_hardware_volume_readback().is_none());
        assert!(sink.hw_vol_get_cur_unsupported);
        assert!(!sink.hw_volume_failed);
        assert!(sink.telemetry().has_hardware_volume);
        // Subsequent reads are skipped immediately without issuing another control transfer.
        let before = state.lock().unwrap().events.len();
        assert!(sink.read_hardware_volume_readback().is_none());
        assert_eq!(state.lock().unwrap().events.len(), before);
    }

    #[test]
    fn raw_dsd_32bit_sends_half_clock_rate_and_reports_dop_rate() {
        use crate::usb_uac::{
            AC_CLOCK_SOURCE, AC_HEADER, AC_INPUT_TERMINAL, AC_OUTPUT_TERMINAL, AS_FORMAT_TYPE,
            AS_GENERAL, EP_SYNC_ASYNC, EP_TYPE_ISOCH, UAC2_FORMAT_RAW_DATA, USB_CLASS_AUDIO,
            USB_DESC_CONFIG, USB_DESC_CS_INTERFACE, USB_DESC_ENDPOINT, USB_DESC_INTERFACE,
            USB_SUBCLASS_AUDIOCONTROL, USB_SUBCLASS_AUDIOSTREAMING,
        };
        #[derive(Default)]
        struct ClockLogState {
            set_rates: Vec<u32>,
        }
        struct ClockLogTransport {
            state: std::sync::Arc<std::sync::Mutex<ClockLogState>>,
        }
        impl UsbIoctlTransport for ClockLogTransport {
            fn ioctl(&mut self, req: u64, arg: *mut c_void) -> Result<i32, (Option<i32>, String)> {
                let mut st = self.state.lock().unwrap();
                match req {
                    USBDEVFS_CONTROL => {
                        let xfer = unsafe { &*(arg as *const UsbDevFsCtrlTransfer) };
                        let cs = (xfer.w_value >> 8) as u8;
                        if cs == UAC2_CS_SAM_FREQ_CONTROL
                            && xfer.b_request_type == USB_REQ_TYPE_CLASS_IF_OUT
                            && xfer.b_request == UAC2_CS_CUR
                            && xfer.w_length == 4
                            && !xfer.data.is_null()
                        {
                            let mut b = [0u8; 4];
                            unsafe {
                                std::ptr::copy_nonoverlapping(xfer.data as *const u8, b.as_mut_ptr(), 4);
                            }
                            st.set_rates.push(u32::from_le_bytes(b));
                        } else if cs == UAC2_CS_SAM_FREQ_CONTROL
                            && xfer.b_request_type == USB_REQ_TYPE_CLASS_IF_IN
                            && xfer.b_request == UAC2_CS_CUR
                            && xfer.w_length == 4
                            && !xfer.data.is_null()
                        {
                            let last = st.set_rates.last().copied().unwrap_or(88_200);
                            let raw = last.to_le_bytes();
                            unsafe {
                                std::ptr::copy_nonoverlapping(raw.as_ptr(), xfer.data as *mut u8, 4);
                            }
                        }
                        Ok(xfer.w_length as i32)
                    }
                    _ => Ok(0),
                }
            }
            fn poll_out(&mut self, _timeout_ms: i32) -> Result<(), (Option<i32>, String)> {
                Ok(())
            }
        }

        let f = UAC2_FORMAT_RAW_DATA.to_le_bytes();
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x20, 0x00, 0x00,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x01, 0x07, 0, 0,
            17, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 41, 2, 0x03, 0, 0, 0, 0, 0, 0, 0,
            12, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 1, 41, 0, 0, 0,
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, f[0], f[1], f[2], f[3], 2, 0x03, 0, 0, 0, 0,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 32,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x01, 1,
        ];
        let state = std::sync::Arc::new(std::sync::Mutex::new(ClockLogState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "RawDsd32DAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "fixed_100".to_string(),
                ..UsbExclusiveConfig::default()
            },
            Box::new(ClockLogTransport { state: state.clone() }),
        )
        .expect("sink init");

        // DSD64 arrives at DoP rate 176_400; with subslot=4 (32-bit), USB clock MUST be 88_200.
        let neg = sink
            .open(&StreamConfig {
                sample_rate: 176_400,
                bit_depth: 1,
                channels: 2,
                is_dsd: true,
                bit_perfect: true,
            })
            .expect("open raw dsd32");
        assert!(neg.is_raw_dsd);
        assert_eq!(neg.sample_rate, 176_400);
        assert_eq!(sink.active_clock_rate, 88_200);
        assert_eq!(state.lock().unwrap().set_rates.first().copied(), Some(88_200));

        // Multichannel DSD (> 2 ch) must NOT advertise is_raw_dsd or is_dop on a 2-ch alt setting.
        let mc_cfg = StreamConfig {
            sample_rate: 176_400,
            bit_depth: 1,
            channels: 6,
            is_dsd: true,
            bit_perfect: true,
        };
        let alt = sink.active_alt.clone().unwrap();
        let mc_neg = negotiated_from(&sink, &mc_cfg, &alt, 176_400);
        assert!(!mc_neg.is_raw_dsd);
        assert!(!mc_neg.is_dop);
    }

    #[test]
    fn set_hardware_volume_skips_master_when_per_channel_succeeds() {
        use crate::usb_uac::{
            AC_FEATURE_UNIT, AC_HEADER, AC_INPUT_TERMINAL, AC_OUTPUT_TERMINAL, AS_FORMAT_TYPE,
            AS_GENERAL, EP_SYNC_ADAPTIVE, EP_TYPE_ISOCH, USB_CLASS_AUDIO, USB_DESC_CONFIG,
            USB_DESC_CS_INTERFACE, USB_DESC_ENDPOINT, USB_DESC_INTERFACE,
            USB_SUBCLASS_AUDIOCONTROL, USB_SUBCLASS_AUDIOSTREAMING,
        };
        // UAC1 Feature Unit advertising BOTH Master (0x02) AND Ch1/Ch2 (0x02, 0x02) volume.
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x01, 0x40, 0x00, 1, 1,
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 2, 0x03, 0x00, 0, 0,
            10, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 1, 1, 0x03, 0x02, 0x02, 0,
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 10, 0,
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            7, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x01, 0x01, 0x00,
            11, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 2, 2, 16, 1, 0x80, 0xBB, 0x00,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ADAPTIVE, 0xC0, 0x00, 1,
        ];
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "DualVolDAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "dac_hardware".to_string(),
                smooth_volume_handoff: false,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 16,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        state.lock().unwrap().events.clear();
        sink.set_hardware_volume_db(-15.0).expect("set volume");
        let events = state.lock().unwrap().events.clone();
        assert!(events.iter().any(|e| e.starts_with("vol:ch1:")), "got {events:?}");
        assert!(events.iter().any(|e| e.starts_with("vol:ch2:")), "got {events:?}");
        assert!(
            !events.iter().any(|e| e.starts_with("vol:ch0:")),
            "must NOT send Master vol:ch0 when per-channel succeeded: {events:?}"
        );
    }

    #[test]
    fn waterline_uses_real_urb_duration_and_flush_drains_in_flight_urbs() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "WaterlineDAC".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "fixed_100".to_string(),
                fg_buffer_ms: 200,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink init");

        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 16,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        assert!(sink.out_urb_duration_ms > 0.0);
        // Submit 3 real URBs and verify waterline matches iso_in_flight * out_urb_duration_ms.
        for i in 0..3 {
            sink.out_urbs[i].urb_mut().usercontext = i as *mut c_void;
            sink.submit_out_urb(i).expect("submit urb");
            sink.out_urbs[i].in_flight = true;
        }
        let expected_ms = (3.0 * sink.out_urb_duration_ms).round() as u32;
        assert_eq!(sink.telemetry().iso_in_flight, 3);
        assert_eq!(sink.telemetry().buffer_waterline_ms, expected_ms);

        // flush() must invoke wait_drain_out_urbs and reap completed URBs from mock transport.
        sink.flush();
        assert_eq!(sink.telemetry().iso_in_flight, 0);
        assert_eq!(sink.telemetry().buffer_waterline_ms, 0);
    }

    #[test]
    fn alt_change_mutes_without_volume_and_opens_on_silence() {
        let raw = build_uac1_per_ch_vol_descriptor();
        for mode in ["fixed_100", "dac_hardware"] {
            let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
            let mut sink = UsbExclusiveSink::with_mock_transport(
                &raw,
                "AntiPop".to_string(),
                UsbExclusiveConfig {
                    volume_control_mode: mode.to_string(),
                    smooth_volume_handoff: false,
                    ..UsbExclusiveConfig::default()
                },
                Box::new(SafetyAuditTransport { state: state.clone() }),
            )
            .expect("sink");
            sink.open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("open");
            assert!(sink.muted, "{mode} must stay muted through open");
            assert_eq!(sink.underruns, 0, "{mode} open must not count an underrun");
            let events = state.lock().unwrap().events.clone();
            let mute_on = events.iter().position(|e| e == "mute:1").expect(&format!("{mode} mute on {events:?}"));
            let iface = events
                .iter()
                .position(|e| e.starts_with("set_iface:"))
                .expect("set_iface");
            assert!(mute_on < iface, "{mode} mute must precede altsetting: {events:?}");
            assert!(
                !events.iter().any(|e| e == "mute:0"),
                "{mode} open must not unmute: {events:?}"
            );
            assert!(
                !events.iter().any(|e| e == "submit_urb"),
                "{mode} open must not submit a URB: {events:?}"
            );
            assert!(
                !events.iter().any(|e| e.starts_with("vol:")),
                "{mode} clock change must not send SET_CUR volume: {events:?}"
            );

            state.lock().unwrap().events.clear();
            let pcm = vec![0x1234_5600i32; 4096 * 2];
            sink.write_pcm_i32(&pcm, 24).expect("first pcm");
            let played = state.lock().unwrap().events.clone();
            let silence = played
                .iter()
                .position(|e| e == "submit_urb")
                .expect(&format!("{mode} silence URB: {played:?}"));
            let mute_off = played
                .iter()
                .position(|e| e == "mute:0")
                .expect(&format!("{mode} unmute: {played:?}"));
            let music = played
                .iter()
                .rposition(|e| e == "submit_urb")
                .expect("music URB");
            assert!(
                silence < mute_off && mute_off < music,
                "{mode} order must be silence URB, then unmute, then music: {played:?}"
            );
            assert!(
                !played.iter().any(|e| e.starts_with("vol:")),
                "{mode} first write must not send SET_CUR volume: {played:?}"
            );
            assert_eq!(sink.underruns, 0, "{mode} silence URB must not count as an underrun");
            assert!(!sink.muted);
            assert!(sink.stream_started, "{mode} real PCM must arm stream_started");

            state.lock().unwrap().events.clear();
            sink.open(&StreamConfig {
                sample_rate: 48_000,
                bit_depth: 24,
                channels: 2,
                is_dsd: false,
                bit_perfect: true,
            })
            .expect("reuse");
            let again = state.lock().unwrap().events.clone();
            assert!(
                !again.iter().any(|e| e.starts_with("set_iface:")),
                "same stream must not bounce the altsetting: {again:?}"
            );
            assert!(
                !again.iter().any(|e| e.starts_with("vol:")),
                "reuse must not send SET_CUR volume: {again:?}"
            );
        }
    }

    #[test]
    fn unmute_with_retry_recovers_from_transient_ebusy_and_never_sticks_muted() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "RetryUnmute".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "fixed_100".to_string(),
                smooth_volume_handoff: false,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink");
        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("open");
        assert!(sink.muted);

        // 2 transient EBUSY failures succeed on 3rd attempt within a single write.
        state.lock().unwrap().events.clear();
        state.lock().unwrap().unmute_fail_remaining = 2;
        let pcm = vec![0x1000_0000i32; 4096 * 2];
        sink.write_pcm_i32(&pcm, 24).expect("write with transient ebusy");
        assert!(!sink.muted, "3rd unmute attempt must clear muted flag");
        let events = state.lock().unwrap().events.clone();
        assert_eq!(events.iter().filter(|e| *e == "mute_ebusy:0").count(), 2);
        assert!(events.iter().any(|e| e == "mute:0"));
        assert!(!events.iter().any(|e| e.starts_with("vol:")));

        // Pause -> 3 consecutive EBUSY failures leave self.muted = true so next write retries.
        sink.pause();
        assert!(sink.muted);
        state.lock().unwrap().events.clear();
        state.lock().unwrap().unmute_fail_remaining = 3;
        sink.write_pcm_i32(&pcm, 24).expect("write while all 3 unmute retries fail");
        assert!(sink.muted, "failed unmute must keep muted = true for retry");
        assert_eq!(
            state.lock().unwrap().events.iter().filter(|e| *e == "mute_ebusy:0").count(),
            3
        );

        // Next write succeeds immediately once EBUSY clears.
        state.lock().unwrap().events.clear();
        sink.write_pcm_i32(&pcm, 24).expect("write recovers mute");
        assert!(!sink.muted, "subsequent write must retry and clear muted");
        assert!(state.lock().unwrap().events.iter().any(|e| e == "mute:0"));
        assert!(!state.lock().unwrap().events.iter().any(|e| e.starts_with("vol:")));
    }

    #[test]
    fn open_error_after_pause_preserves_muted_and_does_not_unmute() {
        let raw = build_uac1_per_ch_vol_descriptor();
        let state = std::sync::Arc::new(std::sync::Mutex::new(SafetyAuditState::default()));
        let mut sink = UsbExclusiveSink::with_mock_transport(
            &raw,
            "OpenErrMute".to_string(),
            UsbExclusiveConfig {
                volume_control_mode: "fixed_100".to_string(),
                smooth_volume_handoff: false,
                ..UsbExclusiveConfig::default()
            },
            Box::new(SafetyAuditTransport { state: state.clone() }),
        )
        .expect("sink");
        sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        })
        .expect("initial open");
        sink.pause();
        assert!(sink.muted);

        state.lock().unwrap().events.clear();
        state.lock().unwrap().fail_set_iface = true;
        // Force a real altsetting change (not reuse) so set_interface fails.
        sink.active_rate = 0;
        let err = sink.open(&StreamConfig {
            sample_rate: 48_000,
            bit_depth: 24,
            channels: 2,
            is_dsd: false,
            bit_perfect: true,
        });
        assert!(err.is_err());
        assert!(sink.muted, "failed reopen while paused must keep muted = true");
        let events = state.lock().unwrap().events.clone();
        assert!(!events.iter().any(|e| e == "mute:0"), "must not unmute paused DAC on open error: {events:?}");
        assert!(!events.iter().any(|e| e.starts_with("vol:")), "fixed_100 must never send vol SET_CUR: {events:?}");
    }
}
