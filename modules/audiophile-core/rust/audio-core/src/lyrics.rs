//! Pure-Rust Enhanced LRC parser supporting:
//! - Standard `[mm:ss.xx]` / `[mm:ss.xxx]` line timestamps
//! - Enhanced LRC word-by-word `<mm:ss.xx>word` timings (Salt Player / karaoke style)
//! - Bilingual dual-line pairing when two consecutive lines share the exact same timestamp
//! - `[offset:+/-ms]` shifting

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedWord {
    pub start_ms: u64,
    pub end_ms: Option<u64>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLyricLine {
    pub start_ms: u64,
    pub text: String,
    pub translation: Option<String>,
    pub words: Vec<ParsedWord>,
}

fn parse_stamp_ms(s: &str) -> Option<u64> {
    let (mm_str, rest) = s.split_once(':')?;
    let mm: u64 = mm_str.parse().ok()?;
    let (ss_str, frac_str) = if let Some((a, b)) = rest.split_once('.') {
        (a, b)
    } else if let Some((a, b)) = rest.split_once(':') {
        (a, b)
    } else {
        (rest, "")
    };
    let ss: u64 = ss_str.parse().ok()?;
    if ss >= 60 {
        return None;
    }
    let frac_ms = match frac_str.len() {
        0 => 0,
        1 => frac_str.parse::<u64>().ok()? * 100,
        2 => frac_str.parse::<u64>().ok()? * 10,
        3 => frac_str.parse::<u64>().ok()?,
        _ => return None,
    };
    Some((mm * 60 + ss) * 1000 + frac_ms)
}

fn parse_word_stamps(raw: &str) -> (String, Vec<ParsedWord>) {
    let mut plain = String::new();
    let mut marks: Vec<(usize, u64)> = Vec::new();
    let mut i = 0usize;
    let bytes = raw.as_bytes();

    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let Some(close_rel) = raw[i + 1..].find('>') {
                let inner = &raw[i + 1..i + 1 + close_rel];
                if let Some(ms) = parse_stamp_ms(inner) {
                    marks.push((plain.len(), ms));
                    i += close_rel + 2;
                    continue;
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        plain.push(ch);
        i += ch.len_utf8();
    }

    if marks.is_empty() {
        return (raw.trim().to_string(), Vec::new());
    }

    let trimmed = plain.trim().to_string();
    let lead = plain.len() - plain.trim_start().len();
    let mut words: Vec<ParsedWord> = Vec::new();
    let mut valid_marks: Vec<(usize, u64)> = Vec::new();
    let mut trailing_end: Option<u64> = None;

    for (pos, ms) in marks {
        let adj = pos.saturating_sub(lead);
        if adj >= trimmed.len() {
            trailing_end = Some(ms);
        } else if let Some(last) = valid_marks.last_mut() {
            if last.0 == adj {
                last.1 = ms;
            } else {
                valid_marks.push((adj, ms));
            }
        } else {
            valid_marks.push((adj, ms));
        }
    }

    for (idx, &(start_byte, start_ms)) in valid_marks.iter().enumerate() {
        let slice_start = if idx == 0 { 0 } else { start_byte };
        let slice_end = if idx + 1 < valid_marks.len() {
            valid_marks[idx + 1].0
        } else {
            trimmed.len()
        };
        let text = trimmed[slice_start..slice_end].to_string();
        let end_ms = if idx + 1 < valid_marks.len() {
            Some(valid_marks[idx + 1].1)
        } else {
            trailing_end
        };
        words.push(ParsedWord {
            start_ms,
            end_ms,
            text,
        });
    }

    (trimmed, words)
}

/// Parses Enhanced LRC text with word timings and pairs bilingual lines sharing identical timestamps.
pub fn parse_enhanced_lrc(input: &str) -> Vec<ParsedLyricLine> {
    let mut offset_ms: i64 = 0;
    let mut raw_lines: Vec<(u64, String, Vec<ParsedWord>)> = Vec::new();

    for line in input.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("[offset:") {
            if let Some(val) = rest.strip_suffix(']') {
                if let Ok(parsed) = val.trim().parse::<i64>() {
                    offset_ms = parsed;
                }
            }
            continue;
        }

        let mut starts = Vec::new();
        let mut cursor = 0usize;
        while trimmed.as_bytes().get(cursor) == Some(&b'[') {
            if let Some(end_rel) = trimmed[cursor + 1..].find(']') {
                let inner = &trimmed[cursor + 1..cursor + 1 + end_rel];
                if let Some(ms) = parse_stamp_ms(inner) {
                    starts.push(ms);
                    cursor += end_rel + 2;
                    continue;
                }
            }
            break;
        }
        if starts.is_empty() {
            continue;
        }

        let (text, words) = parse_word_stamps(&trimmed[cursor..]);
        for start in starts {
            let shifted = (start as i64 - offset_ms).max(0) as u64;
            let shifted_words = if words.is_empty() {
                Vec::new()
            } else {
                words
                    .iter()
                    .map(|w| ParsedWord {
                        start_ms: (w.start_ms as i64 - offset_ms).max(0) as u64,
                        end_ms: w
                            .end_ms
                            .map(|e| (e as i64 - offset_ms).max(0) as u64),
                        text: w.text.clone(),
                    })
                    .collect()
            };
            raw_lines.push((shifted, text.clone(), shifted_words));
        }
    }

    // Stable sort keeps original order of identical-timestamp bilingual pairs!
    raw_lines.sort_by_key(|(ms, _, _)| *ms);

    let mut out: Vec<ParsedLyricLine> = Vec::with_capacity(raw_lines.len());
    for (start_ms, text, words) in raw_lines {
        if let Some(prev) = out.last_mut() {
            if prev.start_ms == start_ms
                && prev.translation.is_none()
                && !prev.text.is_empty()
                && !text.is_empty()
            {
                prev.translation = Some(text);
                continue;
            }
        }
        out.push(ParsedLyricLine {
            start_ms,
            text,
            translation: None,
            words,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_enhanced_lrc_words_and_bilingual_pairs() {
        let lrc = r#"
[offset:100]
[00:01.00]<00:01.00>Hello <00:01.50>world<00:02.20>
[00:01.00]Xin chào thế giới
[00:05.50]Second line
"#;
        let lines = parse_enhanced_lrc(lrc);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].start_ms, 900);
        assert_eq!(lines[0].text, "Hello world");
        assert_eq!(lines[0].translation.as_deref(), Some("Xin chào thế giới"));
        assert_eq!(lines[0].words.len(), 2);
        assert_eq!(lines[0].words[0].start_ms, 900);
        assert_eq!(lines[0].words[0].text, "Hello ");
        assert_eq!(lines[0].words[1].start_ms, 1400);
        assert_eq!(lines[0].words[1].end_ms, Some(2100));
        assert_eq!(lines[0].words[1].text, "world");
        assert_eq!(lines[1].start_ms, 5400);
        assert_eq!(lines[1].translation, None);
    }

    #[test]
    fn keeps_japanese_words_and_translations() {
        let lrc = "[00:10.00]<00:10.00>夜に<00:10.60>駆ける\n[00:10.00]Racing into the night\n";
        let lines = parse_enhanced_lrc(lrc);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "夜に駆ける");
        assert_eq!(lines[0].translation.as_deref(), Some("Racing into the night"));
        assert_eq!(lines[0].words.len(), 2);
        assert_eq!(lines[0].words[0].text, "夜に");
        assert_eq!(lines[0].words[1].text, "駆ける");
    }
}
