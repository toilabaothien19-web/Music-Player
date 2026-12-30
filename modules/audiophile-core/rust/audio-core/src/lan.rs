//! Direct LAN media browsing and streaming for WebDAV (`PROPFIND` + HTTP Basic)
//! and FTP (pure-Rust RFC 959 `std::net::TcpStream` passive mode + `REST` seeking).

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use serde::Serialize;
use symphonia::core::io::MediaSource;

const FTP_TIMEOUT: Duration = Duration::from_secs(12);
const HEAD_CACHE_MAX: usize = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
}

const B64_CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_CHARS[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_CHARS[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_CHARS[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_CHARS[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn is_supported_media_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".flac", ".wav", ".wave", ".dsf", ".dff", ".alac", ".mp3", ".aac", ".m4a", ".ogg",
        ".opus", ".ape", ".wv", ".cue", ".iso",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// Lists directory contents from a WebDAV server using `PROPFIND` (`Depth: 1`).
pub fn webdav_list(
    base_url: &str,
    rel_path: &str,
    username: &str,
    password: &str,
) -> Result<Vec<LanEntry>, String> {
    let base = base_url.trim_end_matches('/');
    let rel = rel_path.trim_start_matches('/');
    let url = if rel.is_empty() {
        format!("{base}/")
    } else {
        format!("{base}/{rel}")
    };

    let mut req = ureq::request("PROPFIND", &url)
        .set("Depth", "1")
        .set("Content-Type", "application/xml; charset=utf-8")
        .timeout(FTP_TIMEOUT);
    if !username.is_empty() || !password.is_empty() {
        let token = base64_encode(format!("{username}:{password}").as_bytes());
        req = req.set("Authorization", &format!("Basic {token}"));
    }

    let body = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>"#;
    let resp = req
        .send_string(body)
        .map_err(|e| format!("WebDAV PROPFIND failed: {e}"))?;
    let xml = resp
        .into_string()
        .map_err(|e| format!("WebDAV response read error: {e}"))?;

    let entries = parse_webdav_xml(&xml, rel_path);
    Ok(entries)
}

fn extract_tag_value(block: &str, tag: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let needle = format!("<{tag}");
    let mut search_from = 0usize;
    while let Some(rel_idx) = lower[search_from..].find(&needle) {
        let abs = search_from + rel_idx;
        let after = &block[abs + needle.len()..];
        if let Some(gt) = after.find('>') {
            let open_tail = &after[..gt];
            // Ensure tag name boundary (space, >, or /)
            if open_tail.is_empty()
                || open_tail.starts_with(' ')
                || open_tail.starts_with('\t')
                || open_tail.starts_with('\n')
            {
                let rest = &after[gt + 1..];
                let end_tag = format!("</{tag}>");
                if let Some(end_idx) = rest.to_ascii_lowercase().find(&end_tag) {
                    return Some(rest[..end_idx].trim().to_string());
                }
            }
        }
        search_from = abs + needle.len();
    }
    None
}

fn strip_xml_ns(xml: &str) -> String {
    // Normalizes `<d:response>`, `<D:href>`, etc. to `<response>`, `<href>`.
    let mut out = String::with_capacity(xml.len());
    let bytes = xml.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            out.push('<');
            i += 1;
            if i < bytes.len() && bytes[i] == b'/' {
                out.push('/');
                i += 1;
            }
            let start = i;
            while i < bytes.len()
                && bytes[i] != b'>'
                && bytes[i] != b' '
                && bytes[i] != b'/'
                && bytes[i] != b'\n'
                && bytes[i] != b'\r'
            {
                i += 1;
            }
            let name = &xml[start..i];
            if let Some((_, local)) = name.split_once(':') {
                out.push_str(local);
            } else {
                out.push_str(name);
            }
        } else {
            let ch = xml[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_webdav_xml(raw_xml: &str, current_path: &str) -> Vec<LanEntry> {
    let xml = strip_xml_ns(raw_xml);
    let mut entries = Vec::new();
    let norm_current = current_path.trim_matches('/').to_string();
    let lower = xml.to_ascii_lowercase();
    let mut cursor = 0usize;

    while let Some(start_rel) = lower[cursor..].find("<response") {
        let start = cursor + start_rel;
        let Some(end_rel) = lower[start..].find("</response>") else {
            break;
        };
        let block = &xml[start..start + end_rel + 11];
        cursor = start + end_rel + 11;

        let href = extract_tag_value(block, "href").unwrap_or_default();
        if href.is_empty() {
            continue;
        }
        let decoded_href = percent_decode(&href);
        let trimmed = decoded_href.trim_end_matches('/');
        let name = extract_tag_value(block, "displayname")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                trimmed
                    .rsplit('/')
                    .next()
                    .unwrap_or(trimmed)
                    .to_string()
            });
        let block_lower = block.to_ascii_lowercase();
        let is_dir = block_lower.contains("<collection");
        let size_bytes = extract_tag_value(block, "getcontentlength")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);

        // Skip the directory entry itself.
        let clean_path = decoded_href.trim_matches('/');
        if clean_path == norm_current
            || (clean_path.ends_with(&norm_current)
                && !norm_current.is_empty()
                && decoded_href.ends_with('/'))
        {
            continue;
        }
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        if !is_dir && !is_supported_media_name(&name) {
            continue;
        }
        entries.push(LanEntry {
            name,
            path: decoded_href,
            is_dir,
            size_bytes,
        });
    }

    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
    });
    entries
}

// --- Pure-Rust FTP client (RFC 959 passive mode) ---

fn parse_ftp_url(url: &str) -> Result<(String, u16, String, Option<String>, Option<String>), String> {
    let rest = url
        .strip_prefix("ftp://")
        .ok_or_else(|| "Invalid ftp:// URL".to_string())?;
    let (auth_host, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (user_pass, host_port) = match auth_host.rsplit_once('@') {
        Some((up, hp)) => (Some(up), hp),
        None => (None, auth_host),
    };
    let (user, pass) = if let Some(up) = user_pass {
        if let Some((u, p)) = up.split_once(':') {
            (Some(percent_decode(u)), Some(percent_decode(p)))
        } else {
            (Some(percent_decode(up)), Some(String::new()))
        }
    } else {
        (None, None)
    };
    let (host, port) = if let Some((h, p)) = host_port.rsplit_once(':') {
        let port_num = p.parse::<u16>().unwrap_or(21);
        (h.to_string(), port_num)
    } else {
        (host_port.to_string(), 21)
    };
    Ok((host, port, percent_decode(path_part), user, pass))
}

fn ftp_read_response(reader: &mut BufReader<TcpStream>) -> Result<(u16, String), String> {
    let mut line = String::new();
    let n = reader
        .read_line(&mut line)
        .map_err(|e| format!("FTP read error: {e}"))?;
    if n == 0 {
        return Err("FTP connection closed by server".to_string());
    }
    let code = line.get(0..3).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
    let mut full = line.clone();
    if line.as_bytes().get(3) == Some(&b'-') {
        let end_prefix = format!("{code:03} ");
        loop {
            line.clear();
            let got = reader
                .read_line(&mut line)
                .map_err(|e| format!("FTP read error: {e}"))?;
            if got == 0 {
                break;
            }
            full.push_str(&line);
            if line.starts_with(&end_prefix) {
                break;
            }
        }
    }
    Ok((code, full.trim().to_string()))
}

fn ftp_cmd(
    reader: &mut BufReader<TcpStream>,
    writer: &mut TcpStream,
    cmd: &str,
) -> Result<(u16, String), String> {
    writer
        .write_all(format!("{cmd}\r\n").as_bytes())
        .map_err(|e| format!("FTP write error: {e}"))?;
    writer.flush().ok();
    ftp_read_response(reader)
}

fn ftp_connect_and_login(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
) -> Result<(BufReader<TcpStream>, TcpStream), String> {
    let addr = format!("{host}:{port}")
        .to_socket_addrs()
        .map_err(|e| format!("FTP DNS resolve failed: {e}"))?
        .next()
        .ok_or_else(|| "FTP host resolved to no addresses".to_string())?;
    let stream = TcpStream::connect_timeout(&addr, FTP_TIMEOUT)
        .map_err(|e| format!("FTP connect failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(FTP_TIMEOUT));
    let _ = stream.set_write_timeout(Some(FTP_TIMEOUT));
    let read_clone = stream
        .try_clone()
        .map_err(|e| format!("FTP socket clone failed: {e}"))?;
    let mut reader = BufReader::new(read_clone);
    let mut writer = stream;

    let (greet, msg) = ftp_read_response(&mut reader)?;
    if greet >= 400 {
        return Err(format!("FTP rejected connection: {msg}"));
    }
    let user = if username.is_empty() { "anonymous" } else { username };
    let pass = if username.is_empty() && password.is_empty() {
        "guest@resonus-extended"
    } else {
        password
    };
    let (u_code, u_msg) = ftp_cmd(&mut reader, &mut writer, &format!("USER {user}"))?;
    if u_code == 331 {
        let (p_code, p_msg) = ftp_cmd(&mut reader, &mut writer, &format!("PASS {pass}"))?;
        if p_code >= 400 {
            return Err(format!("FTP login failed: {p_msg}"));
        }
    } else if u_code >= 400 {
        return Err(format!("FTP USER rejected: {u_msg}"));
    }
    let _ = ftp_cmd(&mut reader, &mut writer, "TYPE I");
    Ok((reader, writer))
}

fn ftp_open_pasv(
    reader: &mut BufReader<TcpStream>,
    writer: &mut TcpStream,
) -> Result<TcpStream, String> {
    let (code, msg) = ftp_cmd(reader, writer, "PASV")?;
    if code != 227 {
        return Err(format!("FTP PASV failed: {msg}"));
    }
    let start = msg.find('(').ok_or_else(|| "Malformed PASV response".to_string())?;
    let end = msg.find(')').ok_or_else(|| "Malformed PASV response".to_string())?;
    let nums: Vec<u16> = msg[start + 1..end]
        .split(',')
        .filter_map(|p| p.trim().parse::<u16>().ok())
        .collect();
    if nums.len() != 6 {
        return Err("Malformed PASV address tuple".to_string());
    }
    let data_addr = format!(
        "{}.{}.{}.{}:{}",
        nums[0],
        nums[1],
        nums[2],
        nums[3],
        nums[4] * 256 + nums[5]
    );
    let sock = data_addr
        .to_socket_addrs()
        .map_err(|e| format!("FTP PASV resolve error: {e}"))?
        .next()
        .ok_or_else(|| "FTP PASV address invalid".to_string())?;
    let data = TcpStream::connect_timeout(&sock, FTP_TIMEOUT)
        .map_err(|e| format!("FTP data connect failed: {e}"))?;
    let _ = data.set_read_timeout(Some(FTP_TIMEOUT));
    Ok(data)
}

/// Lists files and folders on an FTP server.
pub fn ftp_list(
    host: &str,
    port: u16,
    path: &str,
    username: &str,
    password: &str,
) -> Result<Vec<LanEntry>, String> {
    let (mut reader, mut writer) = ftp_connect_and_login(host, port, username, password)?;
    let norm_path = if path.trim().is_empty() { "/" } else { path.trim() };
    let mut data = ftp_open_pasv(&mut reader, &mut writer)?;
    let (code, msg) = ftp_cmd(&mut reader, &mut writer, &format!("LIST {norm_path}"))?;
    if code >= 400 {
        return Err(format!("FTP LIST failed: {msg}"));
    }
    let mut listing = String::new();
    data.read_to_string(&mut listing)
        .map_err(|e| format!("FTP listing read error: {e}"))?;
    drop(data);
    let _ = ftp_cmd(&mut reader, &mut writer, "QUIT");

    let mut entries = Vec::new();
    for line in listing.lines() {
        let trimmed = line.trim();
        if trimmed.len() < 10 {
            continue;
        }
        let is_dir = trimmed.starts_with('d');
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 9 {
            continue;
        }
        let size_bytes = parts[4].parse::<u64>().unwrap_or(0);
        // Extract filename keeping internal spaces (after the 8th whitespace-separated column).
        let name = if let Some(idx) = nth_field_start(trimmed, 8) {
            trimmed[idx..].trim().to_string()
        } else {
            parts[parts.len() - 1].to_string()
        };
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        if !is_dir && !is_supported_media_name(&name) {
            continue;
        }
        let full_path = if norm_path.ends_with('/') {
            format!("{norm_path}{name}")
        } else {
            format!("{norm_path}/{name}")
        };
        entries.push(LanEntry {
            name,
            path: full_path,
            is_dir,
            size_bytes,
        });
    }

    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
    });
    Ok(entries)
}

fn nth_field_start(s: &str, target: usize) -> Option<usize> {
    let mut in_ws = true;
    let mut count = 0usize;
    for (idx, ch) in s.char_indices() {
        if ch.is_whitespace() {
            in_ws = true;
        } else if in_ws {
            if count == target {
                return Some(idx);
            }
            count += 1;
            in_ws = false;
        }
    }
    None
}

/// Seekable FTP `MediaSource` backed by a 256 KiB head cache and passive `REST`/`RETR`.
pub struct FtpMediaSource {
    host: String,
    port: u16,
    path: String,
    username: String,
    password: String,
    total_len: Option<u64>,
    pos: u64,
    head_cache: Vec<u8>,
    ctrl_reader: Option<BufReader<TcpStream>>,
    ctrl_writer: Option<TcpStream>,
    data_stream: Option<TcpStream>,
}

impl FtpMediaSource {
    pub fn open(
        url: &str,
        header_user: Option<&str>,
        header_pass: Option<&str>,
    ) -> Result<Self, String> {
        let (host, port, path, url_user, url_pass) = parse_ftp_url(url)?;
        let username = header_user
            .map(|s| s.to_string())
            .or(url_user)
            .unwrap_or_default();
        let password = header_pass
            .map(|s| s.to_string())
            .or(url_pass)
            .unwrap_or_default();

        let (mut reader, mut writer) = ftp_connect_and_login(&host, port, &username, &password)?;
        let total_len = match ftp_cmd(&mut reader, &mut writer, &format!("SIZE {path}")) {
            Ok((213, msg)) => msg
                .split_whitespace()
                .nth(1)
                .and_then(|v| v.parse::<u64>().ok()),
            _ => None,
        };
        let _ = ftp_cmd(&mut reader, &mut writer, "QUIT");

        let mut src = Self {
            host,
            port,
            path,
            username,
            password,
            total_len,
            pos: 0,
            head_cache: Vec::new(),
            ctrl_reader: None,
            ctrl_writer: None,
            data_stream: None,
        };
        src.reopen_from(0)?;
        Ok(src)
    }

    fn close_active(&mut self) {
        self.data_stream = None;
        if let (Some(mut r), Some(mut w)) = (self.ctrl_reader.take(), self.ctrl_writer.take()) {
            let _ = ftp_cmd(&mut r, &mut w, "QUIT");
        }
    }

    fn reopen_from(&mut self, offset: u64) -> Result<(), String> {
        self.close_active();
        let (mut reader, mut writer) =
            ftp_connect_and_login(&self.host, self.port, &self.username, &self.password)?;
        let data = ftp_open_pasv(&mut reader, &mut writer)?;
        if offset > 0 {
            let (rc, rm) = ftp_cmd(&mut reader, &mut writer, &format!("REST {offset}"))?;
            if rc >= 400 {
                return Err(format!("FTP REST {offset} failed: {rm}"));
            }
        }
        let (code, msg) = ftp_cmd(&mut reader, &mut writer, &format!("RETR {}", self.path))?;
        if code >= 400 {
            return Err(format!("FTP RETR failed: {msg}"));
        }
        self.ctrl_reader = Some(reader);
        self.ctrl_writer = Some(writer);
        self.data_stream = Some(data);
        self.pos = offset;
        Ok(())
    }
}

impl Drop for FtpMediaSource {
    fn drop(&mut self) {
        self.close_active();
    }
}

impl Read for FtpMediaSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if (self.pos as usize) < self.head_cache.len() {
            let start = self.pos as usize;
            let avail = (self.head_cache.len() - start).min(buf.len());
            buf[..avail].copy_from_slice(&self.head_cache[start..start + avail]);
            self.pos += avail as u64;
            return Ok(avail);
        }
        let Some(stream) = self.data_stream.as_mut() else {
            return Ok(0);
        };
        let n = stream.read(buf)?;
        if n > 0 {
            if self.pos as usize == self.head_cache.len() && self.head_cache.len() < HEAD_CACHE_MAX {
                let take = (HEAD_CACHE_MAX - self.head_cache.len()).min(n);
                self.head_cache.extend_from_slice(&buf[..take]);
            }
            self.pos += n as u64;
        }
        Ok(n)
    }
}

impl Seek for FtpMediaSource {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let target: i64 = match pos {
            SeekFrom::Start(v) => v as i64,
            SeekFrom::Current(delta) => (self.pos as i64).saturating_add(delta),
            SeekFrom::End(delta) => {
                let len = self
                    .total_len
                    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::Unsupported, "No FTP SIZE"))?;
                (len as i64).saturating_add(delta)
            }
        };
        if target < 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Negative FTP seek position",
            ));
        }
        let target_u64 = target as u64;
        if target_u64 == self.pos {
            return Ok(self.pos);
        }
        if (target_u64 as usize) < self.head_cache.len() {
            self.pos = target_u64;
            return Ok(self.pos);
        }
        self.reopen_from(target_u64)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        Ok(self.pos)
    }
}

impl MediaSource for FtpMediaSource {
    fn is_seekable(&self) -> bool {
        self.total_len.is_some()
    }

    fn byte_len(&self) -> Option<u64> {
        self.total_len
    }
}
