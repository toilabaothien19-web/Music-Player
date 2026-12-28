//! Local audio file tag editor powered by `lofty` (safe read/write for FLAC, MP3,
//! M4A/ALAC, OGG, Opus, WAV) plus sibling `.lrc` lyrics file saver.

use std::io::Cursor;
use std::path::Path;

use lofty::config::WriteOptions;
use lofty::file::TaggedFileExt;
use lofty::picture::{Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, Tag, TagExt};
use serde::{Deserialize, Serialize};

use crate::lan::base64_encode;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTagsPayload {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub year: Option<u32>,
    pub genre: String,
    #[serde(default)]
    pub has_cover: bool,
    #[serde(default)]
    pub cover_base64: String,
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let raw = input
        .split_once(",")
        .map(|(_, rest)| rest)
        .unwrap_or(input);
    let clean: Vec<u8> = raw
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks(4) {
        if chunk.len() < 2 {
            break;
        }
        let v0 = b64_val(chunk[0]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let v1 = b64_val(chunk[1]).ok_or_else(|| "Invalid base64 character".to_string())?;
        out.push((v0 << 2) | (v1 >> 4));
        if chunk.len() > 2 && chunk[2] != b'=' {
            let v2 = b64_val(chunk[2]).ok_or_else(|| "Invalid base64 character".to_string())?;
            out.push((v1 << 4) | (v2 >> 2));
            if chunk.len() > 3 && chunk[3] != b'=' {
                let v3 = b64_val(chunk[3]).ok_or_else(|| "Invalid base64 character".to_string())?;
                out.push((v2 << 6) | v3);
            }
        }
    }
    Ok(out)
}

/// Reads Title, Artist, Album, Year, Genre, and front cover art from a local audio file.
pub fn read_audio_tags(path: &str) -> Result<String, String> {
    let clean = path.strip_prefix("file://").unwrap_or(path);
    let tagged = Probe::open(clean)
        .map_err(|e| format!("Failed to open audio file: {e}"))?
        .read()
        .map_err(|e| format!("Failed to read audio tags: {e}"))?;

    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
    let (title, artist, album, year, genre, has_cover, cover_base64) = if let Some(t) = tag {
        let pic = t
            .pictures()
            .iter()
            .find(|p| p.pic_type() == PictureType::CoverFront)
            .or_else(|| t.pictures().first());
        let (hc, cb64) = match pic {
            Some(p) => (true, base64_encode(p.data())),
            None => (false, String::new()),
        };
        (
            t.title().map(|s| s.into_owned()).unwrap_or_default(),
            t.artist().map(|s| s.into_owned()).unwrap_or_default(),
            t.album().map(|s| s.into_owned()).unwrap_or_default(),
            t.year(),
            t.genre().map(|s| s.into_owned()).unwrap_or_default(),
            hc,
            cb64,
        )
    } else {
        (String::new(), String::new(), String::new(), None, String::new(), false, String::new())
    };

    let payload = AudioTagsPayload {
        title,
        artist,
        album,
        year,
        genre,
        has_cover,
        cover_base64,
    };
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

/// Safely updates metadata tags and optional front cover art in a local audio file.
pub fn write_audio_tags(path: &str, json: &str) -> Result<(), String> {
    let clean = path.strip_prefix("file://").unwrap_or(path);
    let payload: AudioTagsPayload =
        serde_json::from_str(json).map_err(|e| format!("Invalid tag payload: {e}"))?;

    let mut tagged = Probe::open(clean)
        .map_err(|e| format!("Failed to open audio file: {e}"))?
        .read()
        .map_err(|e| format!("Failed to read audio tags: {e}"))?;

    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag_mut().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "Unable to create primary tag container".to_string())?;

    if !payload.title.trim().is_empty() {
        tag.set_title(payload.title.trim().to_string());
    } else {
        tag.remove_title();
    }
    if !payload.artist.trim().is_empty() {
        tag.set_artist(payload.artist.trim().to_string());
    } else {
        tag.remove_artist();
    }
    if !payload.album.trim().is_empty() {
        tag.set_album(payload.album.trim().to_string());
    } else {
        tag.remove_album();
    }
    if let Some(y) = payload.year {
        if y > 0 {
            tag.set_year(y);
        } else {
            tag.remove_year();
        }
    } else {
        tag.remove_year();
    }
    if !payload.genre.trim().is_empty() {
        tag.set_genre(payload.genre.trim().to_string());
    } else {
        tag.remove_genre();
    }

    if !payload.cover_base64.trim().is_empty() {
        let bytes = base64_decode(&payload.cover_base64)?;
        if !bytes.is_empty() {
            let mut cursor = Cursor::new(bytes);
            let mut pic = Picture::from_reader(&mut cursor)
                .map_err(|e| format!("Invalid cover image: {e}"))?;
            pic.set_pic_type(PictureType::CoverFront);
            tag.remove_picture_type(PictureType::CoverFront);
            tag.push_picture(pic);
        }
    }

    tag.save_to_path(clean, WriteOptions::default())
        .map_err(|e| format!("Failed to save tags: {e}"))?;
    Ok(())
}

/// Saves UTF-8 `.lrc` lyrics beside a local audio file (replacing its extension with `.lrc`).
pub fn save_sibling_lrc(audio_path: &str, lrc_text: &str) -> Result<String, String> {
    let clean = audio_path.strip_prefix("file://").unwrap_or(audio_path);
    let src = Path::new(clean);
    let lrc_path = src.with_extension("lrc");
    std::fs::write(&lrc_path, lrc_text.as_bytes())
        .map_err(|e| format!("Failed to write .lrc file: {e}"))?;
    Ok(lrc_path.to_string_lossy().into_owned())
}
