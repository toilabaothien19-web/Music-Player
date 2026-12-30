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
//! - Immediate `USBDEVFS_DISCARDURB` on pause/detach for pop-free safe teardown.

use std::ffi::c_void;

use crate::sink::{AudioSink, NegotiatedFormat, SinkTelemetry, StreamConfig};
use crate::usb_ioctl::{
    db_to_uac_volume_i16, UsbDevFsCtrlTransfer, UsbDevFsIoctl, UsbDevFsIsoPacketDesc,
    UsbDevFsSetInterface, UsbDevFsUrb, UAC1_EP_SAMPLING_FREQ_CONTROL, UAC1_SET_CUR, UAC2_CS_CUR,
    UAC2_CS_RANGE, UAC2_CS_SAM_FREQ_CONTROL, UAC_FU_MUTE_CONTROL, UAC_FU_VOLUME_CONTROL,
    USBDEVFS_CLAIMINTERFACE, USBDEVFS_CONTROL, USBDEVFS_DISCARDURB, USBDEVFS_DISCONNECT,
    USBDEVFS_IOCTL, USBDEVFS_REAPURBNDELAY, USBDEVFS_SETINTERFACE, USBDEVFS_SUBMITURB,
    USBDEVFS_URB_ISO_ASAP, USBDEVFS_URB_TYPE_ISO, USB_REQ_TYPE_CLASS_EP_OUT,
    USB_REQ_TYPE_CLASS_IF_IN, USB_REQ_TYPE_CLASS_IF_OUT,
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
    matches!(errno, Some(e) if e == libc::EBUSY || e == libc::EAGAIN)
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

fn negotiated_from(
    sink: &UsbExclusiveSink,
    cfg: &StreamConfig,
    alt: &AudioStreamingAltSetting,
) -> NegotiatedFormat {
    NegotiatedFormat {
        sample_rate: cfg.sample_rate,
        bit_depth: alt.effective_bits(),
        channels: alt.channels as u16,
        is_raw_dsd: cfg.is_dsd && alt.is_raw_dsd,
        is_dop: cfg.is_dsd && !alt.is_raw_dsd,
        is_bit_perfect: cfg.bit_perfect,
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
        };
        sink.query_uac2_clock_ranges();
        Ok(sink)
    }

    /// Queries the UAC2 Clock Source `RANGE` control (`0x02`) to discover the DAC's
    /// actual supported sample rates (some DACs omit them from static descriptors).
    /// Gracefully falls back to descriptor defaults if the DAC returns STALL.
    fn query_uac2_clock_ranges(&mut self) {
        if self.clock_range_queried || self.descriptor.version != UacVersion::Uac2 || self.detached
        {
            return;
        }
        self.clock_range_queried = true;
        let Some(cs_id) = self.descriptor.primary_clock_source_id() else {
            return;
        };
        self.ensure_interface_claimed(self.descriptor.ac_interface);
        let w_value = (UAC2_CS_SAM_FREQ_CONTROL as u16) << 8;
        let w_index = ((cs_id as u16) << 8) | (self.descriptor.ac_interface as u16);
        let mut buf = vec![0u8; 512];
        if let Ok(n) =
            self.control_transfer(USB_REQ_TYPE_CLASS_IF_IN, UAC2_CS_RANGE, w_value, w_index, &mut buf)
        {
            let valid = (n.max(0) as usize).min(buf.len());
            let (rates, _ranges) = parse_uac2_clock_range_response(&buf[..valid]);
            if !rates.is_empty() {
                self.descriptor.hardware_supported_rates = rates.clone();
                for alt in &mut self.descriptor.alt_settings {
                    if !alt.is_raw_dsd {
                        alt.discrete_rates = rates.clone();
                    }
                }
            }
        }
    }

    /// Parses raw USB descriptors and performs a one-shot UAC2 `UAC2_CS_RANGE`
    /// probe without constructing a full streaming sink (avoids `Drop` muting).
    pub fn probe_usb_descriptor(fd: i32, raw_descriptors: &[u8]) -> Result<UsbAudioDescriptor, String> {
        let descriptor = parse_usb_descriptors(raw_descriptors)?;
        if fd < 0 || descriptor.version != UacVersion::Uac2 || descriptor.primary_clock_source_id().is_none() {
            return Ok(descriptor);
        }
        let mut probe = Self {
            transport: UsbTransport::RealFd(fd),
            descriptor,
            config: UsbExclusiveConfig::default(),
            active_alt: None,
            active_rate: 0,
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
        };
        probe.query_uac2_clock_ranges();
        // Prevent Drop::close from sending mute/set_interface on a probe-only handle.
        probe.detached = true;
        let out = probe.descriptor.clone();
        Ok(out)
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
        let mut xfer = UsbDevFsCtrlTransfer {
            b_request_type: req_type,
            b_request: req,
            w_value: value,
            w_index: index,
            w_length: data.len() as u16,
            timeout: 1000,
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

    fn set_sample_rate(&self, alt: &AudioStreamingAltSetting, rate: u32) -> Result<(), String> {
        match self.descriptor.version {
            UacVersion::Uac2 => {
                let cs_id = self
                    .descriptor
                    .primary_clock_source_id()
                    .ok_or_else(|| "UAC2 device missing ClockSource descriptor".to_string())?;
                let mut payload = rate.to_le_bytes();
                let w_value = (UAC2_CS_SAM_FREQ_CONTROL as u16) << 8;
                let w_index = ((cs_id as u16) << 8) | (self.descriptor.ac_interface as u16);
                self.ensure_interface_claimed(self.descriptor.ac_interface);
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
                self.control_transfer(
                    USB_REQ_TYPE_CLASS_EP_OUT,
                    UAC1_SET_CUR,
                    w_value,
                    w_index,
                    &mut payload,
                )?;
            }
        }
        Ok(())
    }

    fn set_mute(&self, muted: bool) -> Result<(), String> {
        let Some(fu) = self.descriptor.primary_volume_feature_unit() else {
            return Ok(());
        };
        if !fu.has_mute {
            return Ok(());
        }
        let mut payload = [if muted { 1u8 } else { 0u8 }];
        let req = match self.descriptor.version {
            UacVersion::Uac2 => UAC2_CS_CUR,
            UacVersion::Uac1 => UAC1_SET_CUR,
        };
        let w_value = (UAC_FU_MUTE_CONTROL as u16) << 8;
        let w_index = ((fu.id as u16) << 8) | (self.descriptor.ac_interface as u16);
        self.ensure_interface_claimed(self.descriptor.ac_interface);
        let _ = self.control_transfer(USB_REQ_TYPE_CLASS_IF_OUT, req, w_value, w_index, &mut payload);
        Ok(())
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
            if urb.status != 0 || urb.error_count > 0 {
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
                                } else {
                                    match self.descriptor.version {
                                        UacVersion::Uac2 if eff_len >= 4 => {
                                            let b = [
                                                slot.data_buf[0],
                                                slot.data_buf[1],
                                                slot.data_buf[2],
                                                slot.data_buf[3],
                                            ];
                                            accepted = tracker.update_uac2_bytes(b, fb_ep.interval);
                                        }
                                        UacVersion::Uac1 if eff_len >= 3 => {
                                            let b = [
                                                slot.data_buf[0],
                                                slot.data_buf[1],
                                                slot.data_buf[2],
                                            ];
                                            accepted = tracker.update_uac1_bytes(b);
                                        }
                                        _ => {}
                                    }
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

    /// Submits an already-packed OUT URB slot, handling transient `EBUSY`/`EAGAIN`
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
            self.drain_urbs();
            if self.detached || self.usb_dead {
                self.urb_errors += 1;
                return Err("USB DAC detached".to_string());
            }
            let _ = self.set_interface(alt.interface_num, 0);
            if let Err(e) = self.set_interface(alt.interface_num, alt.alt_setting) {
                self.urb_errors += 1;
                return Err(format!("USB soft-recovery set_interface failed: {e}"));
            }
            if let Some((in_if, in_alt)) = alt.implicit_feedback_interface {
                self.implicit_fb_ready = self.set_interface(in_if, in_alt).is_ok();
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

    fn same_stream(&self, cfg: &StreamConfig, alt: &AudioStreamingAltSetting) -> bool {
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
            && self.active_rate == cfg.sample_rate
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
                if (self.config.bit_depth_compat || self.config.channel_compat) && !cfg.is_dsd {
                    self.descriptor
                        .alt_settings
                        .iter()
                        .find(|a| a.out_endpoint.is_some() && !a.is_raw_dsd)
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
        let reuse = self.same_stream(cfg, &alt);

        // Cancel, then reap, before any buffer is replaced. DISCARDURB is async.
        self.draining = true;
        self.discard_all_urbs();
        self.draining = false;
        self.clear_pending_buffers();
        if self.detached || self.usb_dead {
            return Err("USB DAC is detached".to_string());
        }

        // Same clock and alt as the track that just finished: keep the URBs.
        // set_interface / SET_CUR on every song is what races the kernel and
        // what makes the next open rebuild memory the previous URBs still own.
        if reuse {
            self.next_urb_idx = 0;
            self.stream_started = false;
            self.stream_started_instant = None;
            self.last_feedback_instant = None;
            self.active_rate = cfg.sample_rate;
            self.active_is_dsd = cfg.is_dsd;
            let _ = self.set_hardware_volume_db(self.volume_db);
            self.submit_feedback_urbs(&alt);
            return Ok(negotiated_from(self, cfg, &alt));
        }

        if self.config.smooth_volume_handoff {
            let _ = self.set_mute(true);
        }

        // UAC2 locks ClockSource while a streaming AltSetting is selected, so
        // SET_CUR during a rate change (48 kHz → 44.1 kHz) returns EBUSY.
        // Idle the stream, program the clock, then select the target alt.
        // UAC1 sends the rate to the OUT endpoint of the alt that is active,
        // so it still selects the alt first.
        if self.descriptor.version == UacVersion::Uac2 {
            let _ = self.set_interface(alt.interface_num, 0);
            self.set_sample_rate(&alt, cfg.sample_rate)?;
            self.set_interface(alt.interface_num, alt.alt_setting)?;
        } else {
            self.set_interface(alt.interface_num, alt.alt_setting)?;
            self.set_sample_rate(&alt, cfg.sample_rate)?;
        }
        self.implicit_fb_ready = match alt.implicit_feedback_interface {
            Some((in_if, in_alt)) => self.set_interface(in_if, in_alt).is_ok(),
            None => false,
        };
        if self.config.delayed_usb_link {
            std::thread::sleep(std::time::Duration::from_millis(120));
        }

        let packets_per_sec = match self.descriptor.version {
            UacVersion::Uac2 => {
                let shift = out_ep.interval.saturating_sub(1).min(6) as u32;
                8_000.0 / ((1u32 << shift) as f64)
            }
            UacVersion::Uac1 => 1_000.0,
        };
        self.feedback_tracker = Some(FeedbackTracker::new(cfg.sample_rate, packets_per_sec));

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

        self.active_rate = cfg.sample_rate;
        self.active_is_dsd = cfg.is_dsd;
        self.stream_started = false;
        self.stream_started_instant = None;
        self.last_feedback_instant = None;
        self.active_alt = Some(alt.clone());
        self.next_urb_idx = 0;

        let _ = self.set_hardware_volume_db(self.volume_db);
        if self.config.smooth_volume_handoff {
            let _ = self.set_mute(false);
        }
        self.muted = false;
        self.submit_feedback_urbs(&alt);

        Ok(negotiated_from(self, cfg, &alt))
    }

    fn write_pcm_i32(&mut self, interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
        if self.detached || self.usb_dead {
            return Err("USB DAC detached".to_string());
        }
        if self.out_urbs.is_empty() {
            return Err("USB sink not opened".to_string());
        }
        if self.muted {
            let _ = self.set_mute(false);
            self.muted = false;
        }
        self.reap_completed_urbs();
        self.note_entry_underrun();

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
        if self.muted {
            let _ = self.set_mute(false);
            self.muted = false;
        }
        self.reap_completed_urbs();
        self.note_entry_underrun();
        if interleaved_msb.is_empty() {
            return Ok(0);
        }
        self.pending_dsd.extend_from_slice(interleaved_msb);

        let out_ep = alt.out_endpoint.as_ref().unwrap();
        let ch = alt.channels.max(1) as usize;
        let n_pkts = self.packets_per_urb.max(1);
        let max_pkt = (out_ep.max_packet_size as usize).max(ch);
        let slot_cap = self.out_urbs[0].data_buf.len();
        let max_pkt_for_buf = (slot_cap / n_pkts).min(max_pkt);
        let pkt_bytes = (max_pkt_for_buf / ch) * ch;
        if pkt_bytes == 0 {
            return Err("USB URB has no packet capacity".to_string());
        }
        let urb_bytes = n_pkts * pkt_bytes;

        while self.pending_dsd.len().saturating_sub(self.pending_dsd_read_off) >= urb_bytes {
            let slot_idx = self.next_urb_idx % self.out_urbs.len();
            if let Err(e) = self.await_free_out_slot(slot_idx) {
                compact_pending_vec(&mut self.pending_dsd, &mut self.pending_dsd_read_off, 65_536);
                return Err(e);
            }
            let src_start = self.pending_dsd_read_off;
            self.out_urbs[slot_idx].data_buf[..urb_bytes]
                .copy_from_slice(&self.pending_dsd[src_start..src_start + urb_bytes]);

            let slot = &mut self.out_urbs[slot_idx];
            let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
            let descs = slot.descs_mut();
            for d in descs.iter_mut().take(n_pkts) {
                d.length = pkt_bytes as u32;
                d.actual_length = 0;
                d.status = 0;
            }
            let urb = slot.urb_mut();
            urb.urb_type = USBDEVFS_URB_TYPE_ISO;
            urb.endpoint = out_ep.address;
            urb.status = 0;
            urb.flags = USBDEVFS_URB_ISO_ASAP;
            urb.buffer = data_ptr;
            urb.buffer_length = urb_bytes as i32;
            urb.actual_length = 0;
            urb.start_frame = 0;
            urb.number_of_packets = n_pkts as i32;
            urb.error_count = 0;
            urb.signr = 0;
            urb.usercontext = slot_idx as *mut c_void;

            match self.submit_out_urb(slot_idx) {
                Ok(_) => {
                    self.pending_dsd_read_off += urb_bytes;
                    self.out_urbs[slot_idx].in_flight = true;
                    if !self.stream_started {
                        self.stream_started = true;
                        self.stream_started_instant = Some(std::time::Instant::now());
                    }
                    self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                }
                Err(e) => {
                    compact_pending_vec(&mut self.pending_dsd, &mut self.pending_dsd_read_off, 65_536);
                    return Err(e);
                }
            }
        }
        compact_pending_vec(&mut self.pending_dsd, &mut self.pending_dsd_read_off, 65_536);
        Ok(interleaved_msb.len())
    }

    fn set_hardware_volume_db(&mut self, db: f32) -> Result<(), String> {
        self.volume_db = match self.config.volume_control_mode.as_str() {
            "fixed_100" | "digital" => 0.0,
            _ => db.clamp(-127.0, 0.0),
        };
        if self.detached || self.active_alt.is_none() {
            return Ok(());
        }
        let Some(fu) = self.descriptor.primary_volume_feature_unit() else {
            return Ok(());
        };
        if !fu.has_volume {
            return Ok(());
        }
        let raw = db_to_uac_volume_i16(self.volume_db);
        let mut payload = raw.to_le_bytes();
        let req = match self.descriptor.version {
            UacVersion::Uac2 => UAC2_CS_CUR,
            UacVersion::Uac1 => UAC1_SET_CUR,
        };
        let w_index = ((fu.id as u16) << 8) | (self.descriptor.ac_interface as u16);
        // Set master channel (0), and fall back to L/R (1, 2) if master fails
        self.ensure_interface_claimed(self.descriptor.ac_interface);
        let master_val = (UAC_FU_VOLUME_CONTROL as u16) << 8;
        if self
            .control_transfer(USB_REQ_TYPE_CLASS_IF_OUT, req, master_val, w_index, &mut payload)
            .is_err()
        {
            for ch in 1..=fu.channels.max(2) {
                let ch_val = ((UAC_FU_VOLUME_CONTROL as u16) << 8) | (ch as u16);
                let _ = self.control_transfer(
                    USB_REQ_TYPE_CLASS_IF_OUT,
                    req,
                    ch_val,
                    w_index,
                    &mut payload,
                );
            }
        }
        Ok(())
    }

    fn pause(&mut self) {
        let _ = self.set_mute(true);
        self.muted = true;
        self.stream_started = false;
        self.clear_pending_buffers();
        self.discard_all_urbs();
    }

    fn close(&mut self) {
        let _ = self.set_mute(true);
        self.muted = true;
        self.clear_pending_buffers();
        self.discard_all_urbs();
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
        self.stream_started = false;
        self.stream_started_instant = None;
        self.last_feedback_instant = None;
    }

    fn telemetry(&self) -> SinkTelemetry {
        let iso_in_flight = self.out_urbs.iter().filter(|u| u.in_flight).count() as u32;
        let iso_total_urbs = self.out_urbs.len() as u32;
        let buffer_waterline_ms = if iso_total_urbs > 0 {
            ((iso_in_flight as f64 / iso_total_urbs as f64) * self.config.fg_buffer_ms as f64)
                .round() as u32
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
            has_hardware_volume: self.descriptor.has_volume_control(),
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
}
