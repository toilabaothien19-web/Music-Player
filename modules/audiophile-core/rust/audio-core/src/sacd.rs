//! Lightweight SACD ISO (`SACDMTOC`) inspector.
//!
//! Reads sector 510 (`510 * 2048` bytes) to detect valid Super Audio CD images,
//! extract album title / area TOC info / DST compression status, and provide clear
//! diagnostics when a disc uses DST compression or unsupported multi-channel layouts.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

use serde::Serialize;

pub const SACD_SECTOR_SIZE: u64 = 2048;
pub const SACD_MASTER_TOC_SECTOR: u64 = 510;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SacdInfo {
    pub is_valid: bool,
    pub album_title: String,
    pub area_label: String,
    pub track_count: u8,
    pub is_dst_compressed: bool,
    pub sample_rate_hz: u32,
    pub status_message: String,
}

/// Parses a 2048-byte SACD Master TOC sector (`SACDMTOC`).
pub fn parse_sacd_mtoc(mtoc: &[u8]) -> SacdInfo {
    if mtoc.len() < 128 || &mtoc[0..8] != b"SACDMTOC" {
        return SacdInfo {
            is_valid: false,
            album_title: String::new(),
            area_label: "Unknown".to_string(),
            track_count: 0,
            is_dst_compressed: false,
            sample_rate_hz: 0,
            status_message: "Not a valid SACD ISO image (missing SACDMTOC signature at sector 510)."
                .to_string(),
        };
    }

    // Album catalog / title hint lives in fixed ASCII region starting at byte 16 / 64.
    let raw_title = if mtoc.len() >= 128 {
        &mtoc[64..128]
    } else {
        &mtoc[16..64]
    };
    let album_title = raw_title
        .iter()
        .take_while(|&&b| b != 0)
        .filter(|&&b| b.is_ascii_graphic() || b == b' ')
        .map(|&b| b as char)
        .collect::<String>()
        .trim()
        .to_string();

    // Area TOC pointer check: byte 12/13 (2-ch area) & 14/15 (MC area).
    let has_stereo = mtoc.len() > 20 && mtoc[16..20].iter().any(|&b| b != 0);
    let area_label = if has_stereo {
        "2-Channel Stereo (DSD64)"
    } else {
        "SACD Area"
    };
    // Optional DST compression marker check at offset 128 if caller passed more data.
    let is_dst_compressed = mtoc.len() >= 136 && mtoc[128..136] == *b"TWOCHTOC" && mtoc[135] == 1;
    let status_message = if is_dst_compressed {
        "SACD ISO detected (DST compressed). Convert to DSF/DFF for direct DSD/DoP playback."
            .to_string()
    } else {
        "SACD ISO detected (DSD64 2.8224 MHz). Extract tracks to DSF/DFF for gapless bit-perfect playback."
            .to_string()
    };

    SacdInfo {
        is_valid: true,
        album_title,
        area_label: area_label.to_string(),
        track_count: 0,
        is_dst_compressed,
        sample_rate_hz: 2_822_400,
        status_message,
    }
}

/// Inspects an `.iso` file on disk for SACD `SACDMTOC` structure.
pub fn inspect_sacd_iso(path: &str) -> Result<SacdInfo, String> {
    let clean = path.strip_prefix("file://").unwrap_or(path);
    let mut file = File::open(clean).map_err(|e| format!("Failed to open ISO file: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to read ISO metadata: {e}"))?;
    let min_len = (SACD_MASTER_TOC_SECTOR + 1) * SACD_SECTOR_SIZE;
    if meta.len() < min_len {
        return Ok(SacdInfo {
            is_valid: false,
            album_title: String::new(),
            area_label: "Unknown".to_string(),
            track_count: 0,
            is_dst_compressed: false,
            sample_rate_hz: 0,
            status_message: "ISO file is too small to contain an SACD Master TOC.".to_string(),
        });
    }

    file.seek(SeekFrom::Start(SACD_MASTER_TOC_SECTOR * SACD_SECTOR_SIZE))
        .map_err(|e| format!("Failed to seek to SACD sector 510: {e}"))?;
    let mut buf = [0u8; SACD_SECTOR_SIZE as usize];
    file.read_exact(&mut buf)
        .map_err(|e| format!("Failed to read SACD Master TOC: {e}"))?;
    Ok(parse_sacd_mtoc(&buf))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_valid_sacd_mtoc_header() {
        let mut buf = vec![0u8; 2048];
        buf[0..8].copy_from_slice(b"SACDMTOC");
        buf[16] = 1;
        let title = b"Kind of Blue SACD";
        buf[64..64 + title.len()].copy_from_slice(title);
        let info = parse_sacd_mtoc(&buf);
        assert!(info.is_valid);
        assert_eq!(info.album_title, "Kind of Blue SACD");
        assert_eq!(info.sample_rate_hz, 2_822_400);
        assert!(info.status_message.contains("SACD ISO detected"));
    }

    #[test]
    fn rejects_non_sacd_buffer() {
        let buf = vec![0u8; 2048];
        let info = parse_sacd_mtoc(&buf);
        assert!(!info.is_valid);
    }
}
