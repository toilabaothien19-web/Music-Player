//! CUE Sheet (`.cue`) parser supporting UTF-8 (with optional BOM) and Shift-JIS / CP932
//! for Japanese releases. Produces virtual tracks with exact `INDEX 01` millisecond bounds
//! (`MM:SS:FF` at 75 CD frames/sec) for `.flac`, `.wav`, `.ape`, `.wv`, etc.

use std::path::Path;

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CueTrack {
    pub number: u32,
    pub title: String,
    pub performer: String,
    pub file_path: String,
    pub index00_ms: Option<u64>,
    pub start_ms: u64,
    pub end_ms: Option<u64>,
    pub uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CueSheet {
    pub album_title: String,
    pub album_performer: String,
    pub encoding: String,
    pub tracks: Vec<CueTrack>,
}

/// Decodes raw CUE bytes trying UTF-8 (stripping BOM) first, falling back to Shift-JIS / CP932.
pub fn decode_cue_text(bytes: &[u8]) -> (String, &'static str) {
    let stripped = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(s) = std::str::from_utf8(stripped) {
        return (s.to_string(), "UTF-8");
    }
    let (decoded, _, _) = encoding_rs::SHIFT_JIS.decode(bytes);
    (decoded.into_owned(), "Shift-JIS")
}

/// Parses CUE time `MM:SS:FF` (75 frames per second) into exact milliseconds.
pub fn parse_cue_time_ms(token: &str) -> Option<u64> {
    let mut parts = token.trim().split(':');
    let mm: u64 = parts.next()?.parse().ok()?;
    let ss: u64 = parts.next()?.parse().ok()?;
    let ff: u64 = parts.next()?.parse().ok()?;
    if ss >= 60 || ff >= 75 {
        return None;
    }
    Some((mm * 60 + ss) * 1000 + (ff * 1000 + 37) / 75)
}

fn unquote(s: &str) -> String {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            return rest[..end].to_string();
        }
        return rest.to_string();
    }
    trimmed.split_whitespace().next().unwrap_or("").to_string()
}

fn unquote_rest(s: &str) -> String {
    let trimmed = s.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.rfind('"') {
            return rest[..end].to_string();
        }
        return rest.to_string();
    }
    trimmed.to_string()
}

/// Builds a virtual track URI carrying exact CUE start/end offsets in milliseconds.
pub fn build_cue_track_uri(audio_path: &str, start_ms: u64, end_ms: Option<u64>) -> String {
    let base = if audio_path.starts_with("file://") {
        audio_path.to_string()
    } else {
        format!("file://{audio_path}")
    };
    match end_ms {
        Some(end) => format!("{base}?cueStartMs={start_ms}&cueEndMs={end}"),
        None => format!("{base}?cueStartMs={start_ms}"),
    }
}

/// Extracts `(clean_uri, cue_start_ms, cue_end_ms)` from a virtual CUE track URI.
pub fn parse_cue_uri_bounds(uri: &str) -> (String, Option<u64>, Option<u64>) {
    let Some((base, query)) = uri.split_once('?') else {
        return (uri.to_string(), None, None);
    };
    let mut start_ms: Option<u64> = None;
    let mut end_ms: Option<u64> = None;
    let mut kept = Vec::new();
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "cueStartMs" {
                start_ms = v.parse::<u64>().ok();
                continue;
            }
            if k == "cueEndMs" {
                end_ms = v.parse::<u64>().ok();
                continue;
            }
        }
        if !pair.is_empty() {
            kept.push(pair);
        }
    }
    let clean = if kept.is_empty() {
        base.to_string()
    } else {
        format!("{base}?{}", kept.join("&"))
    };
    (clean, start_ms, end_ms)
}

fn resolve_audio_path(cue_dir: &str, file_name: &str) -> String {
    if file_name.starts_with('/') || file_name.contains("://") {
        return file_name.to_string();
    }
    if cue_dir.is_empty() {
        return file_name.to_string();
    }
    let joined = Path::new(cue_dir).join(file_name);
    joined.to_string_lossy().into_owned()
}

/// Parses CUE sheet bytes relative to `cue_dir`.
pub fn parse_cue_bytes(bytes: &[u8], cue_dir: &str) -> Result<CueSheet, String> {
    let (text, encoding) = decode_cue_text(bytes);
    let mut album_title = String::new();
    let mut album_performer = String::new();
    let mut current_file = String::new();
    let mut tracks: Vec<CueTrack> = Vec::new();
    let mut current_track: Option<CueTrack> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let upper = line.to_ascii_uppercase();

        if upper.starts_with("FILE ") {
            if let Some(t) = current_track.take() {
                tracks.push(t);
            }
            let arg = line[5..].trim();
            let fname = unquote(arg);
            current_file = resolve_audio_path(cue_dir, &fname);
        } else if upper.starts_with("TRACK ") {
            if let Some(t) = current_track.take() {
                tracks.push(t);
            }
            let mut parts = line.split_whitespace();
            let _ = parts.next(); // TRACK
            let num = parts
                .next()
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or((tracks.len() + 1) as u32);
            let kind = parts.next().unwrap_or("AUDIO").to_ascii_uppercase();
            if kind == "AUDIO" {
                current_track = Some(CueTrack {
                    number: num,
                    title: format!("Track {num:02}"),
                    performer: album_performer.clone(),
                    file_path: current_file.clone(),
                    index00_ms: None,
                    start_ms: 0,
                    end_ms: None,
                    uri: String::new(),
                });
            }
        } else if upper.starts_with("TITLE ") {
            let val = unquote_rest(&line[6..]);
            if let Some(t) = current_track.as_mut() {
                t.title = val;
            } else if album_title.is_empty() {
                album_title = val;
            }
        } else if upper.starts_with("PERFORMER ") {
            let val = unquote_rest(&line[10..]);
            if let Some(t) = current_track.as_mut() {
                t.performer = val;
            } else if album_performer.is_empty() {
                album_performer = val;
            }
        } else if upper.starts_with("INDEX ") {
            if let Some(t) = current_track.as_mut() {
                let mut parts = line.split_whitespace();
                let _ = parts.next(); // INDEX
                let idx = parts.next().unwrap_or("");
                if let Some(time_tok) = parts.next() {
                    if let Some(ms) = parse_cue_time_ms(time_tok) {
                        if idx == "00" {
                            t.index00_ms = Some(ms);
                        } else if idx == "01" {
                            t.start_ms = ms;
                        }
                    }
                }
            }
        }
    }
    if let Some(t) = current_track.take() {
        tracks.push(t);
    }
    if tracks.is_empty() {
        return Err("No AUDIO tracks found in CUE sheet".to_string());
    }

    // Derive each track's end_ms from the following track sharing the same audio file.
    let len = tracks.len();
    for i in 0..len {
        let end_ms = if i + 1 < len && tracks[i + 1].file_path == tracks[i].file_path {
            Some(tracks[i + 1].index00_ms.unwrap_or(tracks[i + 1].start_ms))
        } else {
            None
        };
        tracks[i].end_ms = end_ms;
        tracks[i].uri = build_cue_track_uri(&tracks[i].file_path, tracks[i].start_ms, end_ms);
    }

    Ok(CueSheet {
        album_title,
        album_performer,
        encoding: encoding.to_string(),
        tracks,
    })
}

/// Reads and parses a `.cue` file from disk.
pub fn parse_cue_file(path: &str) -> Result<CueSheet, String> {
    let clean = path.strip_prefix("file://").unwrap_or(path);
    let bytes = std::fs::read(clean).map_err(|e| format!("Failed to read CUE file: {e}"))?;
    let cue_dir = Path::new(clean)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    parse_cue_bytes(&bytes, &cue_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_utf8_cue_with_exact_index_math() {
        let cue = r#"PERFORMER "Pink Floyd"
TITLE "The Dark Side of the Moon"
FILE "album.flac" WAVE
  TRACK 01 AUDIO
    TITLE "Speak to Me"
    INDEX 01 00:00:00
  TRACK 02 AUDIO
    TITLE "Breathe"
    INDEX 00 01:05:30
    INDEX 01 01:07:37
  TRACK 03 AUDIO
    TITLE "On the Run"
    INDEX 01 03:54:00
"#;
        let sheet = parse_cue_bytes(cue.as_bytes(), "/music/dsotm").expect("parse utf8 cue");
        assert_eq!(sheet.encoding, "UTF-8");
        assert_eq!(sheet.album_title, "The Dark Side of the Moon");
        assert_eq!(sheet.tracks.len(), 3);
        assert_eq!(sheet.tracks[0].start_ms, 0);
        // Track 1 ends at Track 2's INDEX 00 (01:05:30 = 65400 ms)
        assert_eq!(sheet.tracks[0].end_ms, Some(65_400));
        // Track 2 starts at 01:07:37 (~67493 ms)
        assert!((sheet.tracks[1].start_ms as i64 - 67_493).abs() <= 1);
        assert_eq!(sheet.tracks[2].end_ms, None);
        assert!(sheet.tracks[1].uri.contains("cueStartMs="));

        let (clean, s, e) = parse_cue_uri_bounds(&sheet.tracks[0].uri);
        assert_eq!(clean, "file:///music/dsotm/album.flac");
        assert_eq!(s, Some(0));
        assert_eq!(e, Some(65_400));
    }

    #[test]
    fn parses_shift_jis_japanese_cue() {
        // Shift-JIS bytes for: "桜" (0x8D 0xF7) and "夜" (0x96 0xE9)
        let mut bytes: Vec<u8> = Vec::new();
        bytes.extend_from_slice(b"PERFORMER \"");
        bytes.extend_from_slice(&[0x96, 0xE9]); // 夜
        bytes.extend_from_slice(b"\"\r\nTITLE \"");
        bytes.extend_from_slice(&[0x8D, 0xF7]); // 桜
        bytes.extend_from_slice(
            b"\"\r\nFILE \"disc.flac\" WAVE\r\n  TRACK 01 AUDIO\r\n    TITLE \"",
        );
        bytes.extend_from_slice(&[0x8D, 0xF7]); // 桜
        bytes.extend_from_slice(b"\"\r\n    INDEX 01 00:12:15\r\n");

        let sheet = parse_cue_bytes(&bytes, "/music/jp").expect("parse shift-jis cue");
        assert_eq!(sheet.encoding, "Shift-JIS");
        assert_eq!(sheet.tracks.len(), 1);
        assert_eq!(sheet.tracks[0].start_ms, 12_200);
        assert!(!sheet.album_title.is_empty());
        assert!(!sheet.tracks[0].title.is_empty());
    }
}
