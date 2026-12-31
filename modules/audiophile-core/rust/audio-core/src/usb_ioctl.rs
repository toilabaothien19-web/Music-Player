//! Linux `usbdevfs` ioctl numbers and `#[repr(C)]` ABI structures for direct USB audio I/O
//! without `libusb`, plus UAC signed 8.8 fixed-point volume conversion helpers.
//!
//! Layout matches `<linux/usbdevice_fs.h>` on 64-bit Linux (`aarch64` / `x86_64`).

use std::ffi::c_void;
use std::mem::size_of;

// Linux ioctl encoding helpers (matches asm-generic/ioctl.h)
const IOC_NRBITS: u32 = 8;
const IOC_TYPEBITS: u32 = 8;
const IOC_SIZEBITS: u32 = 14;
const IOC_NRSHIFT: u32 = 0;
const IOC_TYPESHIFT: u32 = IOC_NRSHIFT + IOC_NRBITS;
const IOC_SIZESHIFT: u32 = IOC_TYPESHIFT + IOC_TYPEBITS;
const IOC_DIRSHIFT: u32 = IOC_SIZESHIFT + IOC_SIZEBITS;
const IOC_NONE: u32 = 0;
const IOC_WRITE: u32 = 1;
const IOC_READ: u32 = 2;

const fn ioc(dir: u32, ty: u8, nr: u8, size: usize) -> u64 {
    ((dir << IOC_DIRSHIFT)
        | ((ty as u32) << IOC_TYPESHIFT)
        | ((nr as u32) << IOC_NRSHIFT)
        | ((size as u32) << IOC_SIZESHIFT)) as u64
}

pub const USBDEVFS_MAGIC: u8 = b'U';

pub const USBDEVFS_URB_TYPE_ISO: u8 = 0;
pub const USBDEVFS_URB_TYPE_INTERRUPT: u8 = 1;
pub const USBDEVFS_URB_TYPE_CONTROL: u8 = 2;
pub const USBDEVFS_URB_TYPE_BULK: u8 = 3;

pub const USBDEVFS_URB_ISO_ASAP: u32 = 0x02;

// UAC class-specific control requests
pub const USB_REQ_TYPE_CLASS_IF_OUT: u8 = 0x21;
pub const USB_REQ_TYPE_CLASS_IF_IN: u8 = 0xA1;
pub const USB_REQ_TYPE_CLASS_EP_OUT: u8 = 0x22;
pub const USB_REQ_TYPE_CLASS_EP_IN: u8 = 0xA2;

pub const UAC1_SET_CUR: u8 = 0x01;
pub const UAC1_GET_CUR: u8 = 0x81;
pub const UAC1_GET_MIN: u8 = 0x82;
pub const UAC1_GET_MAX: u8 = 0x83;
pub const UAC1_GET_RES: u8 = 0x84;
pub const UAC2_CS_CUR: u8 = 0x01;
pub const UAC2_CS_RANGE: u8 = 0x02;

pub const UAC2_CS_SAM_FREQ_CONTROL: u8 = 0x01;
pub const UAC2_CS_CLOCK_VALID_CONTROL: u8 = 0x02;
pub const UAC2_CX_CLOCK_SELECTOR_CONTROL: u8 = 0x01;
pub const UAC1_EP_SAMPLING_FREQ_CONTROL: u8 = 0x01;
pub const UAC_FU_MUTE_CONTROL: u8 = 0x01;
pub const UAC_FU_VOLUME_CONTROL: u8 = 0x02;

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct UsbDevFsCtrlTransfer {
    pub b_request_type: u8,
    pub b_request: u8,
    pub w_value: u16,
    pub w_index: u16,
    pub w_length: u16,
    pub timeout: u32,
    pub data: *mut c_void,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct UsbDevFsSetInterface {
    pub interface: u32,
    pub altsetting: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct UsbDevFsIsoPacketDesc {
    pub length: u32,
    pub actual_length: u32,
    pub status: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct UsbDevFsIoctl {
    pub ifno: i32,
    pub ioctl_code: i32,
    pub data: *mut c_void,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct UsbDevFsUrb {
    pub urb_type: u8,
    pub endpoint: u8,
    pub status: i32,
    pub flags: u32,
    pub buffer: *mut c_void,
    pub buffer_length: i32,
    pub actual_length: i32,
    pub start_frame: i32,
    pub number_of_packets: i32, // union { number_of_packets; stream_id }
    pub error_count: i32,
    pub signr: u32,
    pub usercontext: *mut c_void,
    // Trailing flexible array `iso_frame_desc[N]` follows immediately in memory.
}

pub const USBDEVFS_CONTROL: u64 = ioc(
    IOC_READ | IOC_WRITE,
    USBDEVFS_MAGIC,
    0,
    size_of::<UsbDevFsCtrlTransfer>(),
);
pub const USBDEVFS_SETINTERFACE: u64 = ioc(
    IOC_READ,
    USBDEVFS_MAGIC,
    4,
    size_of::<UsbDevFsSetInterface>(),
);
pub const USBDEVFS_SUBMITURB: u64 = ioc(IOC_READ, USBDEVFS_MAGIC, 10, size_of::<UsbDevFsUrb>());
pub const USBDEVFS_DISCARDURB: u64 = ioc(IOC_NONE, USBDEVFS_MAGIC, 11, 0);
pub const USBDEVFS_REAPURB: u64 = ioc(IOC_WRITE, USBDEVFS_MAGIC, 12, size_of::<*mut c_void>());
pub const USBDEVFS_REAPURBNDELAY: u64 =
    ioc(IOC_WRITE, USBDEVFS_MAGIC, 13, size_of::<*mut c_void>());
pub const USBDEVFS_CLAIMINTERFACE: u64 =
    ioc(IOC_READ, USBDEVFS_MAGIC, 15, size_of::<u32>());
pub const USBDEVFS_IOCTL: u64 = ioc(
    IOC_READ | IOC_WRITE,
    USBDEVFS_MAGIC,
    18,
    size_of::<UsbDevFsIoctl>(),
);
pub const USBDEVFS_DISCONNECT: u64 = ioc(IOC_NONE, USBDEVFS_MAGIC, 22, 0);
pub const USBDEVFS_CONNECT: u64 = ioc(IOC_NONE, USBDEVFS_MAGIC, 23, 0);

/// Converts dB attenuation (e.g. `-20.0`) into UAC signed 8.8 fixed-point (`1/256 dB`).
pub fn db_to_uac_volume_i16(db: f32) -> i16 {
    let clamped = db.clamp(-127.0, 0.0);
    (clamped * 256.0).round() as i16
}

/// Converts UAC signed 8.8 fixed-point (`1/256 dB`) back into dB.
pub fn uac_volume_i16_to_db(raw: i16) -> f32 {
    (raw as f32) / 256.0
}

/// Clamps and rounds a signed Q8.8 UAC volume value to the hardware step resolution (`wRES`).
pub fn quantize_uac_volume_i16(raw: i16, min_raw: i16, max_raw: i16, res_raw: u16) -> i16 {
    if min_raw > max_raw {
        return raw;
    }
    let clamped = raw.clamp(min_raw, max_raw);
    if res_raw <= 1 {
        return clamped;
    }
    let step = res_raw as i32;
    let off = (clamped as i32) - (min_raw as i32);
    let steps = (off + step / 2) / step;
    (min_raw as i32 + steps * step).clamp(min_raw as i32, max_raw as i32) as i16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usbdevfs_abi_matches_linux_64bit() {
        assert_eq!(size_of::<UsbDevFsCtrlTransfer>(), 24);
        assert_eq!(size_of::<UsbDevFsSetInterface>(), 8);
        assert_eq!(size_of::<UsbDevFsIsoPacketDesc>(), 12);
        assert_eq!(size_of::<UsbDevFsIoctl>(), 16);
        assert_eq!(size_of::<UsbDevFsUrb>(), 56);

        assert_eq!(USBDEVFS_CONTROL, 0xC018_5500);
        assert_eq!(USBDEVFS_SETINTERFACE, 0x8008_5504);
        assert_eq!(USBDEVFS_SUBMITURB, 0x8038_550A);
        assert_eq!(USBDEVFS_DISCARDURB, 0x0000_550B);
        assert_eq!(USBDEVFS_REAPURB, 0x4008_550C);
        assert_eq!(USBDEVFS_REAPURBNDELAY, 0x4008_550D);
        assert_eq!(USBDEVFS_CLAIMINTERFACE, 0x8004_550F);
        assert_eq!(USBDEVFS_IOCTL, 0xC010_5512);
        assert_eq!(USBDEVFS_DISCONNECT, 0x0000_5516);
        assert_eq!(USBDEVFS_CONNECT, 0x0000_5517);
    }

    #[test]
    fn uac_volume_roundtrip() {
        for &db in &[0.0f32, -0.5, -6.0, -20.0, -45.25, -96.0] {
            let raw = db_to_uac_volume_i16(db);
            let back = uac_volume_i16_to_db(raw);
            assert!((back - db).abs() < 0.01, "db {db} -> raw {raw} -> {back}");
        }
        assert_eq!(db_to_uac_volume_i16(10.0), 0);
        assert_eq!(db_to_uac_volume_i16(-150.0), -127 * 256);
    }

    #[test]
    fn quantize_uac_volume_respects_resolution_and_bounds() {
        // 2.0 dB step (0x0200 = 512) over [-60 dB, 0 dB]
        let min_raw = db_to_uac_volume_i16(-60.0);
        let max_raw = 0;
        let res_raw = 0x0200u16;
        assert_eq!(
            quantize_uac_volume_i16(db_to_uac_volume_i16(-20.7), min_raw, max_raw, res_raw),
            db_to_uac_volume_i16(-20.0)
        );
        assert_eq!(
            quantize_uac_volume_i16(db_to_uac_volume_i16(-21.2), min_raw, max_raw, res_raw),
            db_to_uac_volume_i16(-22.0)
        );
        assert_eq!(
            quantize_uac_volume_i16(db_to_uac_volume_i16(6.0), min_raw, max_raw, res_raw),
            0
        );
        assert_eq!(
            quantize_uac_volume_i16(db_to_uac_volume_i16(-90.0), min_raw, max_raw, res_raw),
            min_raw
        );
        // Passthrough when res_raw <= 1
        assert_eq!(
            quantize_uac_volume_i16(-1234, min_raw, max_raw, 1),
            -1234
        );
        assert_eq!(
            quantize_uac_volume_i16(-1234, min_raw, max_raw, 0),
            -1234
        );
    }
}
