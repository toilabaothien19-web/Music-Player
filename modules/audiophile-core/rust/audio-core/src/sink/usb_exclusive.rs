//! `UsbExclusiveSink`: UAPP-style direct Linux `usbdevfs` UAC1/UAC2 Isochronous audio engine.
//!
//! Zero `libusb` dependency: issues `ioctl` directly on the POSIX file descriptor handed over
//! by Android's `UsbDeviceConnection.getFileDescriptor()` after `claimInterface(iface, true)`
//! detaches kernel `snd-usb-audio`.
//!
//! Features:
//! - Parses `rawDescriptors` via `crate::usb_uac` for Clock Source, Feature Unit, AltSettings,
//!   Isochronous OUT EP, and Asynchronous Feedback IN EP.
//! - Maintains 8 overlapping Isochronous OUT URBs + Feedback IN URB tracking (16.16 UAC2 / 10.14 UAC1).
//! - Hardware Volume (dB → UAC 8.8 signed fixed-point) and Mute via Feature Unit.
//! - Immediate `USBDEVFS_DISCARDURB` on pause/detach for pop-free safe teardown.

use std::ffi::c_void;

use crate::sink::{AudioSink, NegotiatedFormat, SinkTelemetry, StreamConfig};
use crate::usb_ioctl::{
    db_to_uac_volume_i16, UsbDevFsCtrlTransfer, UsbDevFsIsoPacketDesc, UsbDevFsSetInterface,
    UsbDevFsUrb, UAC1_EP_SAMPLING_FREQ_CONTROL, UAC1_SET_CUR, UAC2_CS_CUR,
    UAC2_CS_SAM_FREQ_CONTROL, UAC_FU_MUTE_CONTROL, UAC_FU_VOLUME_CONTROL, USBDEVFS_CONTROL,
    USBDEVFS_DISCARDURB, USBDEVFS_REAPURBNDELAY, USBDEVFS_SETINTERFACE, USBDEVFS_SUBMITURB,
    USBDEVFS_URB_ISO_ASAP, USBDEVFS_URB_TYPE_ISO, USB_REQ_TYPE_CLASS_EP_OUT,
    USB_REQ_TYPE_CLASS_IF_OUT,
};
use crate::usb_uac::{
    parse_usb_descriptors, AudioStreamingAltSetting, FeedbackTracker, UacVersion,
    UsbAudioDescriptor,
};

pub const NUM_OUT_URBS: usize = 8;
pub const PACKETS_PER_URB: usize = 8;
pub const FEEDBACK_URBS: usize = 2;

struct IsoUrbSlot {
    /// Backing memory storing `UsbDevFsUrb` followed immediately by `UsbDevFsIsoPacketDesc[N]`.
    header_and_descs: Vec<u8>,
    data_buf: Vec<u8>,
    in_flight: bool,
}

impl IsoUrbSlot {
    fn new(num_packets: usize, max_pkt_bytes: usize) -> Self {
        let total = std::mem::size_of::<UsbDevFsUrb>()
            + num_packets * std::mem::size_of::<UsbDevFsIsoPacketDesc>();
        Self {
            header_and_descs: vec![0u8; total],
            data_buf: vec![0u8; num_packets * max_pkt_bytes],
            in_flight: false,
        }
    }

    fn urb_mut(&mut self) -> &mut UsbDevFsUrb {
        unsafe { &mut *(self.header_and_descs.as_mut_ptr() as *mut UsbDevFsUrb) }
    }

    fn descs_mut(&mut self) -> &mut [UsbDevFsIsoPacketDesc] {
        let base = unsafe {
            self.header_and_descs
                .as_mut_ptr()
                .add(std::mem::size_of::<UsbDevFsUrb>())
                as *mut UsbDevFsIsoPacketDesc
        };
        let count = (self.header_and_descs.len() - std::mem::size_of::<UsbDevFsUrb>())
            / std::mem::size_of::<UsbDevFsIsoPacketDesc>();
        unsafe { std::slice::from_raw_parts_mut(base, count) }
    }
}

pub struct UsbExclusiveSink {
    fd: i32,
    descriptor: UsbAudioDescriptor,
    active_alt: Option<AudioStreamingAltSetting>,
    active_rate: u32,
    active_bits: u8,
    feedback_tracker: Option<FeedbackTracker>,
    out_urbs: Vec<IsoUrbSlot>,
    fb_urbs: Vec<IsoUrbSlot>,
    next_urb_idx: usize,
    urb_errors: u64,
    underruns: u64,
    volume_db: f32,
    device_name: String,
    detached: bool,
}

unsafe impl Send for UsbExclusiveSink {}

impl UsbExclusiveSink {
    pub fn new(fd: i32, raw_descriptors: &[u8], device_name: String) -> Result<Self, String> {
        if fd < 0 {
            return Err("Invalid USB file descriptor".to_string());
        }
        let descriptor = parse_usb_descriptors(raw_descriptors)?;
        Ok(Self {
            fd,
            descriptor,
            active_alt: None,
            active_rate: 0,
            active_bits: 0,
            feedback_tracker: None,
            out_urbs: Vec::new(),
            fb_urbs: Vec::new(),
            next_urb_idx: 0,
            urb_errors: 0,
            underruns: 0,
            volume_db: -20.0,
            device_name,
            detached: false,
        })
    }

    pub fn descriptor(&self) -> &UsbAudioDescriptor {
        &self.descriptor
    }

    pub fn descriptor_tree(&self) -> String {
        self.descriptor.format_descriptor_tree()
    }

    pub fn mark_detached(&mut self) {
        self.detached = true;
        self.discard_all_urbs();
    }

    #[cfg(target_os = "linux")]
    fn ioctl_raw(&self, req: u64, arg: *mut c_void) -> Result<i32, String> {
        if self.detached || self.fd < 0 {
            return Err("USB device detached".to_string());
        }
        let rc = unsafe { libc::ioctl(self.fd, req as libc::c_int, arg) };
        if rc < 0 {
            let err = std::io::Error::last_os_error();
            Err(format!("usbdevfs ioctl 0x{req:X} failed: {err}"))
        } else {
            Ok(rc)
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn ioctl_raw(&self, _req: u64, _arg: *mut c_void) -> Result<i32, String> {
        Err("usbdevfs is only available on Linux/Android".to_string())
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
        let mut si = UsbDevFsSetInterface {
            interface: interface as u32,
            altsetting: alt_setting as u32,
        };
        self.ioctl_raw(USBDEVFS_SETINTERFACE, &mut si as *mut _ as *mut c_void)?;
        Ok(())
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
                self.control_transfer(
                    USB_REQ_TYPE_CLASS_IF_OUT,
                    UAC2_CS_CUR,
                    w_value,
                    w_index,
                    &mut payload,
                )?;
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
        let _ = self.control_transfer(USB_REQ_TYPE_CLASS_IF_OUT, req, w_value, w_index, &mut payload);
        Ok(())
    }

    fn submit_feedback_urbs(&mut self, alt: &AudioStreamingAltSetting) {
        let Some(fb_ep) = &alt.feedback_endpoint else {
            return;
        };
        for idx in 0..self.fb_urbs.len() {
            let slot = &mut self.fb_urbs[idx];
            if slot.in_flight {
                continue;
            }
            let pkt_len = (fb_ep.max_packet_size as usize).max(4);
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

            if self
                .ioctl_raw(
                    USBDEVFS_SUBMITURB,
                    slot.header_and_descs.as_mut_ptr() as *mut c_void,
                )
                .is_ok()
            {
                slot.in_flight = true;
            } else {
                self.urb_errors += 1;
            }
        }
    }

    fn reap_completed_urbs(&mut self) {
        if self.detached {
            return;
        }
        loop {
            let mut reaped_ptr: *mut c_void = std::ptr::null_mut();
            let res = self.ioctl_raw(
                USBDEVFS_REAPURBNDELAY,
                &mut reaped_ptr as *mut _ as *mut c_void,
            );
            if res.is_err() || reaped_ptr.is_null() {
                break;
            }
            let urb = unsafe { &*(reaped_ptr as *const UsbDevFsUrb) };
            let tag = urb.usercontext as usize;
            if urb.status != 0 || urb.error_count > 0 {
                self.urb_errors += 1;
            }
            if tag >= 0xF000 {
                let fb_idx = tag - 0xF000;
                if let Some(slot) = self.fb_urbs.get_mut(fb_idx) {
                    slot.in_flight = false;
                    if urb.status == 0 && urb.actual_length >= 3 {
                        if let (Some(tracker), Some(alt)) =
                            (&mut self.feedback_tracker, &self.active_alt)
                        {
                            match self.descriptor.version {
                                UacVersion::Uac2 if urb.actual_length >= 4 => {
                                    let b = [
                                        slot.data_buf[0],
                                        slot.data_buf[1],
                                        slot.data_buf[2],
                                        slot.data_buf[3],
                                    ];
                                    let interval = alt
                                        .feedback_endpoint
                                        .as_ref()
                                        .map(|e| e.interval)
                                        .unwrap_or(1);
                                    tracker.update_uac2_bytes(b, interval);
                                }
                                UacVersion::Uac1 => {
                                    let b = [
                                        slot.data_buf[0],
                                        slot.data_buf[1],
                                        slot.data_buf[2],
                                    ];
                                    tracker.update_uac1_bytes(b);
                                }
                                _ => {}
                            }
                        }
                    }
                }
            } else if let Some(slot) = self.out_urbs.get_mut(tag) {
                slot.in_flight = false;
            }
        }
        if let Some(alt) = self.active_alt.clone() {
            self.submit_feedback_urbs(&alt);
        }
    }

    fn discard_all_urbs(&mut self) {
        if self.fd < 0 {
            return;
        }
        for slot in self.out_urbs.iter_mut().chain(self.fb_urbs.iter_mut()) {
            if slot.in_flight {
                #[cfg(target_os = "linux")]
                unsafe {
                    libc::ioctl(
                        self.fd,
                        USBDEVFS_DISCARDURB as libc::c_int,
                        slot.header_and_descs.as_mut_ptr() as *mut c_void,
                    );
                }
                slot.in_flight = false;
            }
        }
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
        let alt = self
            .descriptor
            .select_alt_setting(cfg.sample_rate, cfg.bit_depth, cfg.is_dsd)
            .cloned()
            .ok_or_else(|| {
                format!(
                    "USB DAC does not expose an AltSetting for {} Hz / {}-bit",
                    cfg.sample_rate, cfg.bit_depth
                )
            })?;

        let out_ep = alt
            .out_endpoint
            .clone()
            .ok_or_else(|| "Selected AltSetting has no OUT endpoint".to_string())?;

        // Tear down active URBs before switching AltSetting to prevent clicks/pops
        self.discard_all_urbs();
        let _ = self.set_mute(true);

        self.set_interface(alt.interface_num, alt.alt_setting)?;
        self.set_sample_rate(&alt, cfg.sample_rate)?;

        let packets_per_sec = match self.descriptor.version {
            UacVersion::Uac2 => {
                let shift = out_ep.interval.saturating_sub(1).min(6) as u32;
                8_000.0 / ((1u32 << shift) as f64)
            }
            UacVersion::Uac1 => 1_000.0,
        };
        self.feedback_tracker = Some(FeedbackTracker::new(cfg.sample_rate, packets_per_sec));

        let mps = (out_ep.max_packet_size as usize).max(64);
        self.out_urbs = (0..NUM_OUT_URBS)
            .map(|_| IsoUrbSlot::new(PACKETS_PER_URB, mps))
            .collect();
        self.fb_urbs = if alt.feedback_endpoint.is_some() {
            (0..FEEDBACK_URBS)
                .map(|_| IsoUrbSlot::new(1, 8))
                .collect()
        } else {
            Vec::new()
        };

        self.active_rate = cfg.sample_rate;
        self.active_bits = alt.effective_bits();
        self.active_alt = Some(alt.clone());
        self.next_urb_idx = 0;

        let _ = self.set_hardware_volume_db(self.volume_db);
        let _ = self.set_mute(false);
        self.submit_feedback_urbs(&alt);

        Ok(NegotiatedFormat {
            sample_rate: cfg.sample_rate,
            bit_depth: alt.effective_bits(),
            channels: alt.channels as u16,
            is_raw_dsd: cfg.is_dsd && alt.is_raw_dsd,
            is_dop: cfg.is_dsd && !alt.is_raw_dsd,
            is_bit_perfect: cfg.bit_perfect,
            backend_label: format!("{} · {}", self.device_name, self.descriptor.version.label()),
        })
    }

    fn write_pcm_i32(&mut self, interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
        if self.detached {
            return Err("USB DAC detached".to_string());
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
        let mut frames_consumed = 0usize;

        while frames_consumed < total_frames {
            let slot_idx = self.next_urb_idx % self.out_urbs.len();
            if self.out_urbs[slot_idx].in_flight {
                self.reap_completed_urbs();
                if self.out_urbs[slot_idx].in_flight {
                    self.underruns += 1;
                    break;
                }
            }

            let mut buf_off = 0usize;
            let mut pkt_sizes = [0usize; PACKETS_PER_URB];
            let mut pkts_built = 0usize;

            for p in 0..PACKETS_PER_URB {
                let want_frames = self
                    .feedback_tracker
                    .as_mut()
                    .map(|t| t.next_packet_frames())
                    .unwrap_or(6);
                let take_frames = want_frames.min(total_frames - frames_consumed);
                if take_frames == 0 {
                    break;
                }
                let start = frames_consumed * ch;
                let bytes = Self::pack_pcm_bytes(
                    &interleaved[start..],
                    take_frames,
                    ch,
                    subslot,
                    &mut self.out_urbs[slot_idx].data_buf[buf_off..],
                );
                pkt_sizes[p] = bytes;
                buf_off += bytes;
                frames_consumed += take_frames;
                pkts_built += 1;
            }

            if pkts_built == 0 {
                break;
            }

            let slot = &mut self.out_urbs[slot_idx];
            let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
            let descs = slot.descs_mut();
            for p in 0..pkts_built {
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
            urb.number_of_packets = pkts_built as i32;
            urb.error_count = 0;
            urb.signr = 0;
            urb.usercontext = slot_idx as *mut c_void;

            match self.ioctl_raw(
                USBDEVFS_SUBMITURB,
                slot.header_and_descs.as_mut_ptr() as *mut c_void,
            ) {
                Ok(_) => {
                    slot.in_flight = true;
                    self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
                }
                Err(e) => {
                    self.urb_errors += 1;
                    return Err(e);
                }
            }
        }

        Ok(frames_consumed)
    }

    fn write_raw_dsd(&mut self, interleaved_msb: &[u8]) -> Result<usize, String> {
        if self.detached {
            return Err("USB DAC detached".to_string());
        }
        let alt = self
            .active_alt
            .clone()
            .ok_or_else(|| "USB sink not opened".to_string())?;
        if !alt.is_raw_dsd {
            return Err("Active AltSetting is not Raw DSD".to_string());
        }
        self.reap_completed_urbs();
        let out_ep = alt.out_endpoint.as_ref().unwrap();
        let slot_idx = self.next_urb_idx % self.out_urbs.len();
        let slot = &mut self.out_urbs[slot_idx];
        if slot.in_flight {
            return Ok(0);
        }
        let copy_len = interleaved_msb.len().min(slot.data_buf.len());
        slot.data_buf[..copy_len].copy_from_slice(&interleaved_msb[..copy_len]);
        let per_pkt = (copy_len / PACKETS_PER_URB).max(1);
        let data_ptr = slot.data_buf.as_mut_ptr() as *mut c_void;
        let descs = slot.descs_mut();
        let mut remaining = copy_len;
        let mut pkts = 0usize;
        for d in descs.iter_mut().take(PACKETS_PER_URB) {
            if remaining == 0 {
                break;
            }
            let sz = per_pkt.min(remaining);
            d.length = sz as u32;
            d.actual_length = 0;
            d.status = 0;
            remaining -= sz;
            pkts += 1;
        }
        let urb = slot.urb_mut();
        urb.urb_type = USBDEVFS_URB_TYPE_ISO;
        urb.endpoint = out_ep.address;
        urb.flags = USBDEVFS_URB_ISO_ASAP;
        urb.buffer = data_ptr;
        urb.buffer_length = copy_len as i32;
        urb.number_of_packets = pkts as i32;
        urb.usercontext = slot_idx as *mut c_void;

        self.ioctl_raw(
            USBDEVFS_SUBMITURB,
            slot.header_and_descs.as_mut_ptr() as *mut c_void,
        )?;
        slot.in_flight = true;
        self.next_urb_idx = self.next_urb_idx.wrapping_add(1);
        Ok(copy_len)
    }

    fn set_hardware_volume_db(&mut self, db: f32) -> Result<(), String> {
        self.volume_db = db.clamp(-127.0, 0.0);
        if self.detached {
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
        self.discard_all_urbs();
    }

    fn close(&mut self) {
        let _ = self.set_mute(true);
        self.discard_all_urbs();
        if let Some(alt) = self.active_alt.take() {
            if !self.detached {
                let _ = self.set_interface(alt.interface_num, 0);
            }
        }
    }

    fn telemetry(&self) -> SinkTelemetry {
        SinkTelemetry {
            feedback_hz: self
                .feedback_tracker
                .as_ref()
                .map(|t| t.current_rate_hz())
                .unwrap_or(self.active_rate as f64),
            urb_errors: self.urb_errors,
            underruns: self.underruns,
            active_alt_setting: self.active_alt.as_ref().map(|a| a.alt_setting),
            active_endpoint: self
                .active_alt
                .as_ref()
                .and_then(|a| a.out_endpoint.as_ref().map(|e| e.address)),
        }
    }
}

impl Drop for UsbExclusiveSink {
    fn drop(&mut self) {
        self.close();
    }
}
