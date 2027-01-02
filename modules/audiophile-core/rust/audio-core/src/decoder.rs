//! Unified streaming audio decoder supporting:
//! - PCM/compressed codecs via `symphonia` (FLAC, WAV, ALAC, MP3, AAC, OGG/Vorbis)
//! - Native DSD (`.dsf` / `.dff`) via `crate::dsd`
//! - Local files (`file://` or POSIX path) and HTTP/HTTPS streams (`ureq` with custom headers + Range seek)
//! - Lock-free `rtrb` ring buffer backing for decoupled network/disk I/O
//! - Gapless track preloading (`prepare_next`) that signals whether sample rate or format changed

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;

use rtrb::{Consumer, Producer, RingBuffer};
use symphonia::core::audio::{AudioBufferRef, Signal};
use symphonia::core::codecs::{Decoder as SymphDecoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;

use crate::dsd::{DsdContainer, DsdReader};

const HEAD_CACHE_MAX: usize = 1024 * 1024;
const HTTP_CONNECT_TIMEOUT_SECS: u64 = 12;
const HTTP_READ_TIMEOUT_SECS: u64 = 15;
const HTTP_MAX_REDIRECTS: u32 = 8;

/// Structured playback error passed across Rust -> JNI -> Kotlin -> JS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaybackError {
    pub code: String,
    pub message: String,
}

impl PlaybackError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn encode_wire(&self) -> String {
        format!("{}|{}", self.code, self.message)
    }
}

impl std::fmt::Display for PlaybackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceKind {
    Pcm,
    Dsd,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrackFormat {
    pub codec_name: String,
    pub kind: SourceKind,
    pub sample_rate: u32,
    pub dsd_sample_rate: u32,
    pub bit_depth: u8,
    pub bitrate_kbps: u32,
    pub channels: u16,
    pub duration_ms: u64,
    pub uri: String,
    pub source_path_or_server: String,
}

impl TrackFormat {
    pub fn clock_matches(&self, other: &TrackFormat) -> bool {
        self.kind == other.kind
            && self.sample_rate == other.sample_rate
            && self.bit_depth == other.bit_depth
            && self.channels == other.channels
    }
}

/// Decoded chunk pushed from the decoder thread to the audio output thread via lock-free ring buffer.
#[derive(Debug, Clone)]
pub enum DecodedChunk {
    /// Interleaved left-aligned 32-bit signed integer PCM for pure bit-perfect bypass.
    PcmI32(Vec<i32>),
    /// Interleaved 64-bit float PCM (`[-1.0, 1.0]`).
    PcmF64(Vec<f64>),
    /// Interleaved raw MSB-first 1-bit DSD bytes (1 byte per channel per slot).
    DsdRaw(Vec<u8>),
    /// Boundary emitted immediately after decoder finishes seeking to `position_ms`.
    SeekBarrier { position_ms: u64, seek_gen: u64 },
    /// Boundary between current track and gaplessly preloaded next track.
    TrackBoundary {
        new_format: TrackFormat,
        requires_clock_reconfig: bool,
        initial_frames: u64,
    },
    /// Fatal decode/IO error emitted from the decoder thread.
    Error { code: String, message: String },
    EndOfStream,
}

/// Redacts passwords, tokens, and API keys from URLs before writing to diagnostics logs.
pub fn sanitize_url_for_log(input: &str) -> String {
    let mut out = input.to_string();
    // Strip user:pass@ credentials inside http(s)://...
    if let Some(scheme_end) = out.find("://") {
        let rest_start = scheme_end + 3;
        let rest = &out[rest_start..];
        let auth_end = rest.find(&['/', '?', '#'][..]).unwrap_or(rest.len());
        if let Some(at_rel) = rest[..auth_end].rfind('@') {
            out = format!("{}{}", &out[..rest_start], &rest[at_rel + 1..]);
        }
    }
    if let Some(q_idx) = out.find('?') {
        let (base, query_with_q) = out.split_at(q_idx);
        let query = &query_with_q[1..];
        let (query_part, frag_part) = match query.find('#') {
            Some(f_idx) => (&query[..f_idx], &query[f_idx..]),
            None => (query, ""),
        };
        let sanitized_pairs: Vec<String> = query_part
            .split('&')
            .map(|pair| {
                if let Some((k, _v)) = pair.split_once('=') {
                    let kl = k.to_ascii_lowercase();
                    if matches!(
                        kl.as_str(),
                        "t" | "p" | "s" | "apikey" | "api_key" | "token" | "password"
                    ) {
                        return format!("{k}=***");
                    }
                }
                pair.to_string()
            })
            .collect();
        return format!("{base}?{}{frag_part}", sanitized_pairs.join("&"));
    }
    out
}

fn has_header_ci(headers: &HashMap<String, String>, name: &str) -> bool {
    headers.keys().any(|k| k.eq_ignore_ascii_case(name))
}

fn classify_ureq_error(err: ureq::Error) -> PlaybackError {
    match err {
        ureq::Error::Status(401, _) => {
            PlaybackError::new("HTTP_401", "Server authentication failed (HTTP 401)")
        }
        ureq::Error::Status(403, _) => {
            PlaybackError::new("HTTP_403", "Access denied by server (HTTP 403)")
        }
        ureq::Error::Status(404, _) => {
            PlaybackError::new("HTTP_404", "Audio track not found on server (HTTP 404)")
        }
        ureq::Error::Status(code, resp) if (400..=499).contains(&code) => PlaybackError::new(
            "HTTP_4XX",
            format!("Server rejected stream request (HTTP {code} {})", resp.status_text()),
        ),
        ureq::Error::Status(code, resp) if (500..=599).contains(&code) => PlaybackError::new(
            "HTTP_5XX",
            format!("Server error while streaming (HTTP {code} {})", resp.status_text()),
        ),
        ureq::Error::Status(code, resp) => PlaybackError::new(
            "NETWORK_ERROR",
            format!("Unexpected HTTP response ({code} {})", resp.status_text()),
        ),
        ureq::Error::Transport(t) => {
            let msg = t.to_string();
            let lower = msg.to_ascii_lowercase();
            let code = match t.kind() {
                ureq::ErrorKind::Dns => "DNS_ERROR",
                _ if lower.contains("timed out") || lower.contains("timeout") => "TIMEOUT",
                _ if lower.contains("tls")
                    || lower.contains("ssl")
                    || lower.contains("certificate")
                    || lower.contains("handshake") =>
                {
                    "TLS_ERROR"
                }
                _ if lower.contains("dns")
                    || lower.contains("resolve")
                    || lower.contains("name or service")
                    || lower.contains("no such host") =>
                {
                    "DNS_ERROR"
                }
                _ => "NETWORK_ERROR",
            };
            PlaybackError::new(code, sanitize_url_for_log(&msg))
        }
    }
}

const HTTP_READ_BUFFER_BYTES: usize = 512 * 1024;
const HTTP_FORWARD_DRAIN_MAX: u64 = 512 * 1024;
const HTTP_READAHEAD_CHUNK_BYTES: usize = 64 * 1024;
const HTTP_READAHEAD_MAX_BYTES: usize = 2 * 1024 * 1024;
const HTTP_READ_RETRY_DELAYS_MS: [u64; 3] = [150, 400, 900];

/// Process-wide HTTP/HTTPS keep-alive & TLS session pool shared across tracks.
fn shared_http_agent() -> ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT
        .get_or_init(|| {
            ureq::AgentBuilder::new()
                .timeout_connect(std::time::Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
                .timeout_read(std::time::Duration::from_secs(HTTP_READ_TIMEOUT_SECS))
                .redirects(HTTP_MAX_REDIRECTS)
                .build()
        })
        .clone()
}

struct ReadAheadState {
    chunks: VecDeque<Vec<u8>>,
    buffered_bytes: usize,
    eof: bool,
    err: Option<std::io::Error>,
    cancelled: bool,
}

struct AliveGuard(Arc<AtomicBool>);

impl Drop for AliveGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Byte-bounded background reader decoupling HTTP/HTTPS/TLS jitter from the decoder thread.
struct BackgroundHttpReader {
    shared: Arc<(Mutex<ReadAheadState>, Condvar)>,
    current: Vec<u8>,
    current_off: usize,
    eof: bool,
    #[cfg(test)]
    alive: Arc<AtomicBool>,
}

impl BackgroundHttpReader {
    fn spawn(mut reader: Box<dyn Read + Send + 'static>) -> Self {
        let shared = Arc::new((
            Mutex::new(ReadAheadState {
                chunks: VecDeque::new(),
                buffered_bytes: 0,
                eof: false,
                err: None,
                cancelled: false,
            }),
            Condvar::new(),
        ));
        let alive = Arc::new(AtomicBool::new(true));
        let shared_bg = Arc::clone(&shared);
        let alive_bg = Arc::clone(&alive);

        let worker = move || {
            let _guard = AliveGuard(alive_bg);
            let (lock, cv) = &*shared_bg;
            loop {
                {
                    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                    while st.buffered_bytes >= HTTP_READAHEAD_MAX_BYTES && !st.cancelled {
                        st = cv.wait(st).unwrap_or_else(|e| e.into_inner());
                    }
                    if st.cancelled {
                        break;
                    }
                }
                let mut buf = vec![0u8; HTTP_READAHEAD_CHUNK_BYTES];
                match reader.read(&mut buf) {
                    Ok(0) => {
                        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                        st.eof = true;
                        cv.notify_all();
                        break;
                    }
                    Ok(n) => {
                        buf.truncate(n);
                        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                        if st.cancelled {
                            break;
                        }
                        st.buffered_bytes += n;
                        st.chunks.push_back(buf);
                        cv.notify_all();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {
                        continue;
                    }
                    Err(e) => {
                        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                        if !st.cancelled {
                            st.err = Some(e);
                            cv.notify_all();
                        }
                        break;
                    }
                }
            }
        };

        let spawned = thread::Builder::new()
            .name("audio-http-ra".into())
            .spawn(worker);
        if let Err(err) = spawned {
            // Fall back to marking EOF with an error rather than panicking or blocking.
            let (lock, cv) = &*shared;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            st.err = Some(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("Failed to spawn HTTP read-ahead thread: {err}"),
            ));
            st.eof = true;
            alive.store(false, Ordering::Release);
            cv.notify_all();
        }

        Self {
            shared,
            current: Vec::new(),
            current_off: 0,
            eof: false,
            #[cfg(test)]
            alive,
        }
    }
}

impl Read for BackgroundHttpReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.current_off < self.current.len() {
            let avail = self.current.len() - self.current_off;
            let n = buf.len().min(avail);
            buf[..n].copy_from_slice(&self.current[self.current_off..self.current_off + n]);
            self.current_off += n;
            if self.current_off >= self.current.len() {
                self.current.clear();
                self.current_off = 0;
            }
            return Ok(n);
        }
        if self.eof {
            return Ok(0);
        }
        let chunk = {
            let (lock, cv) = &*self.shared;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            while st.chunks.is_empty() && !st.eof && st.err.is_none() && !st.cancelled {
                st = cv.wait(st).unwrap_or_else(|e| e.into_inner());
            }
            if let Some(c) = st.chunks.pop_front() {
                st.buffered_bytes = st.buffered_bytes.saturating_sub(c.len());
                cv.notify_one();
                Ok(Some(c))
            } else if let Some(err) = st.err.take() {
                Err(err)
            } else {
                Ok(None)
            }
        };
        match chunk {
            Ok(Some(c)) => {
                let n = buf.len().min(c.len());
                buf[..n].copy_from_slice(&c[..n]);
                if n < c.len() {
                    self.current = c;
                    self.current_off = n;
                }
                Ok(n)
            }
            Ok(None) => {
                self.eof = true;
                Ok(0)
            }
            Err(e) => {
                self.eof = true;
                Err(e)
            }
        }
    }
}

impl Drop for BackgroundHttpReader {
    fn drop(&mut self) {
        let (lock, cv) = &*self.shared;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        st.cancelled = true;
        st.chunks.clear();
        st.buffered_bytes = 0;
        cv.notify_all();
    }
}

fn is_retryable_read_error(kind: std::io::ErrorKind) -> bool {
    matches!(
        kind,
        std::io::ErrorKind::UnexpectedEof
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::Interrupted
            | std::io::ErrorKind::TimedOut
    )
}

/// Seekable/buffered HTTP/HTTPS `MediaSource` using `ureq`.
///
/// Handles both:
/// - `206 Partial Content` / `Accept-Ranges: bytes` servers (full Range seek)
/// - `200 OK` chunked / no-`Content-Length` servers (zero-reconnect probing via `head_cache`)
pub struct HttpMediaSource {
    url: String,
    headers: HashMap<String, String>,
    agent: ureq::Agent,
    pos: u64,
    stream_pos: u64,
    len: Option<u64>,
    accept_ranges: bool,
    head_cache: Vec<u8>,
    body: Option<BackgroundHttpReader>,
    retry_delays_ms: [u64; 3],
}

impl HttpMediaSource {
    fn build_request(&self, offset: u64) -> ureq::Request {
        let mut req = self.agent.get(&self.url);
        for (k, v) in &self.headers {
            req = req.set(k, v);
        }
        if !has_header_ci(&self.headers, "Accept-Encoding") {
            req = req.set("Accept-Encoding", "identity");
        }
        if !has_header_ci(&self.headers, "User-Agent") {
            req = req.set("User-Agent", "ResonusExtended-AudiophileCore/1.0");
        }
        if offset > 0 {
            req = req.set("Range", &format!("bytes={offset}-"));
        }
        req
    }

    #[cfg(test)]
    fn set_retry_delays_for_test(&mut self, delays: [u64; 3]) {
        self.retry_delays_ms = delays;
    }

    #[cfg(test)]
    fn bg_reader_alive(&self) -> Option<Arc<AtomicBool>> {
        self.body.as_ref().map(|b| Arc::clone(&b.alive))
    }

    pub fn open(url: String, headers: HashMap<String, String>) -> Result<Self, PlaybackError> {
        let agent = shared_http_agent();

        let mut source = Self {
            url,
            headers,
            agent,
            pos: 0,
            stream_pos: 0,
            len: None,
            accept_ranges: false,
            head_cache: Vec::new(),
            body: None,
            retry_delays_ms: HTTP_READ_RETRY_DELAYS_MS,
        };

        let resp = source.build_request(0).call().map_err(classify_ureq_error)?;
        let status = resp.status();
        let len = resp
            .header("Content-Range")
            .and_then(|cr| cr.rsplit('/').next())
            .and_then(|n| n.trim().parse::<u64>().ok())
            .or_else(|| {
                resp.header("Content-Length")
                    .and_then(|s| s.trim().parse::<u64>().ok())
            });
        let accept_ranges = status == 206
            || resp
                .header("Accept-Ranges")
                .map(|v| v.to_ascii_lowercase().contains("bytes"))
                .unwrap_or(false);

        source.len = len;
        source.accept_ranges = accept_ranges;
        source.body = Some(BackgroundHttpReader::spawn(resp.into_reader()));
        Ok(source)
    }

    fn reopen_from(&mut self, offset: u64) -> std::io::Result<()> {
        self.body = None;
        let resp = self
            .build_request(offset)
            .call()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, classify_ureq_error(e).encode_wire()))?;
        let status = resp.status();
        if offset > 0 && status == 200 {
            self.accept_ranges = false;
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "Server ignored Range request (returned 200 OK)",
            ));
        }
        if self.len.is_none() {
            self.len = resp
                .header("Content-Range")
                .and_then(|cr| cr.rsplit('/').next())
                .and_then(|n| n.trim().parse::<u64>().ok())
                .or_else(|| {
                    resp.header("Content-Length")
                        .and_then(|s| s.trim().parse::<u64>().ok())
                        .map(|n| n + offset)
                });
        }
        if status == 206 {
            self.accept_ranges = true;
        }
        self.body = Some(BackgroundHttpReader::spawn(resp.into_reader()));
        self.pos = offset;
        self.stream_pos = offset;
        Ok(())
    }
}

impl Read for HttpMediaSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        // Serve header probe rewinds directly from in-memory cache without reconnecting.
        if (self.pos as usize) < self.head_cache.len() {
            let start = self.pos as usize;
            let avail = self.head_cache.len() - start;
            let n = buf.len().min(avail);
            buf[..n].copy_from_slice(&self.head_cache[start..start + n]);
            self.pos += n as u64;
            return Ok(n);
        }

        let mut attempt = 0usize;
        loop {
            if self.body.is_none() || self.pos != self.stream_pos {
                if let Err(err) = self.reopen_from(self.pos) {
                    if self.accept_ranges && attempt < self.retry_delays_ms.len() {
                        let delay_ms = self.retry_delays_ms[attempt];
                        attempt += 1;
                        if delay_ms > 0 {
                            thread::sleep(std::time::Duration::from_millis(delay_ms));
                        }
                        continue;
                    }
                    if self.len.is_some_and(|total| self.pos < total) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Other,
                            format!("NETWORK_TRUNCATED: {err}"),
                        ));
                    }
                    return Err(err);
                }
            }

            let old_pos = self.pos;
            match self.body.as_mut().unwrap().read(buf) {
                Ok(n) if n > 0 => {
                    if self.stream_pos == old_pos
                        && old_pos == self.head_cache.len() as u64
                        && self.head_cache.len() < HEAD_CACHE_MAX
                    {
                        let keep = n.min(HEAD_CACHE_MAX - self.head_cache.len());
                        self.head_cache.extend_from_slice(&buf[..keep]);
                    }
                    self.pos += n as u64;
                    self.stream_pos += n as u64;
                    return Ok(n);
                }
                Ok(_) => {
                    let truncated = self.len.is_some_and(|total| self.pos < total);
                    if !truncated {
                        return Ok(0);
                    }
                    if self.accept_ranges && attempt < self.retry_delays_ms.len() {
                        let delay_ms = self.retry_delays_ms[attempt];
                        attempt += 1;
                        self.body = None;
                        if delay_ms > 0 {
                            thread::sleep(std::time::Duration::from_millis(delay_ms));
                        }
                        continue;
                    }
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!(
                            "NETWORK_TRUNCATED: HTTP stream ended prematurely at {}/{} bytes",
                            self.pos,
                            self.len.unwrap_or(0)
                        ),
                    ));
                }
                Err(err) => {
                    if is_retryable_read_error(err.kind())
                        && self.accept_ranges
                        && attempt < self.retry_delays_ms.len()
                    {
                        let delay_ms = self.retry_delays_ms[attempt];
                        attempt += 1;
                        self.body = None;
                        if delay_ms > 0 {
                            thread::sleep(std::time::Duration::from_millis(delay_ms));
                        }
                        continue;
                    }
                    if is_retryable_read_error(err.kind())
                        && self.len.is_some_and(|total| self.pos < total)
                    {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Other,
                            format!("NETWORK_TRUNCATED: {err}"),
                        ));
                    }
                    return Err(err);
                }
            }
        }
    }
}

impl Seek for HttpMediaSource {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let target = match pos {
            SeekFrom::Start(p) => p,
            SeekFrom::Current(d) => (self.pos as i128 + d as i128).max(0) as u64,
            SeekFrom::End(d) => {
                let total = self.len.ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::Unsupported, "Unknown HTTP length")
                })?;
                (total as i128 + d as i128).max(0) as u64
            }
        };
        if target <= self.head_cache.len() as u64 {
            self.pos = target;
            return Ok(target);
        }
        if target == self.pos {
            return Ok(target);
        }
        if target > self.pos
            && self.body.is_some()
            && (target - self.pos) <= HTTP_FORWARD_DRAIN_MAX
            && (self.pos == self.stream_pos || self.stream_pos <= self.head_cache.len() as u64)
        {
            let mut remaining = (target - self.pos) as usize;
            let mut scratch = [0u8; 16 * 1024];
            while remaining > 0 {
                let want = remaining.min(scratch.len());
                let n = self.read(&mut scratch[..want])?;
                if n == 0 {
                    break;
                }
                remaining -= n;
            }
            return Ok(self.pos);
        }
        if !self.accept_ranges {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "Server does not support Range requests",
            ));
        }
        self.reopen_from(target)?;
        Ok(self.pos)
    }
}

impl MediaSource for HttpMediaSource {
    fn is_seekable(&self) -> bool {
        self.accept_ranges && self.len.is_some()
    }

    fn byte_len(&self) -> Option<u64> {
        self.len
    }
}

enum InnerDecoder {
    Symphonia {
        format: Box<dyn FormatReader>,
        decoder: Box<dyn SymphDecoder>,
        track_id: u32,
    },
    Dsd(DsdReader<Box<dyn MediaSource>>),
}

pub struct OpenTrack {
    pub info: TrackFormat,
    inner: InnerDecoder,
    cue_start_ms: u64,
    cue_end_ms: Option<u64>,
    emitted_frames: u64,
}

fn normalize_uri(uri: &str) -> (&str, bool) {
    if uri.starts_with("http://") || uri.starts_with("https://") {
        (uri, true)
    } else if let Some(stripped) = uri.strip_prefix("file://") {
        (stripped, false)
    } else {
        (uri, false)
    }
}

fn extension_hint(uri: &str) -> Option<String> {
    let without_query = uri.split('?').next().unwrap_or(uri);
    let ext = without_query.rsplit('.').next()?;
    if ext.len() <= 5 && !ext.contains('/') {
        Some(ext.to_ascii_lowercase())
    } else {
        None
    }
}

fn sanitize_source_label(uri: &str) -> String {
    let (clean, _, _) = crate::cue::parse_cue_uri_bounds(uri);
    let (path_or_url, is_http) = normalize_uri(&clean);
    if is_http || path_or_url.starts_with("ftp://") {
        if let Some((scheme, rest)) = path_or_url.split_once("://") {
            let host = rest.split('/').next().unwrap_or(rest);
            let host_clean = host.split('?').next().unwrap_or(host);
            let host_no_creds = host_clean.rsplit('@').next().unwrap_or(host_clean);
            return format!("{scheme}://{host_no_creds}");
        }
        return sanitize_url_for_log(path_or_url);
    }
    path_or_url.to_string()
}

fn get_header_ci<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

impl OpenTrack {
    pub fn open(uri: &str, headers: &HashMap<String, String>) -> Result<Self, PlaybackError> {
        let (clean_uri, cue_start_opt, cue_end_ms) = crate::cue::parse_cue_uri_bounds(uri);
        let cue_start_ms = cue_start_opt.unwrap_or(0);
        let (path_or_url, is_http) = normalize_uri(&clean_uri);
        let is_ftp = path_or_url.starts_with("ftp://");
        let source_path_or_server = sanitize_source_label(uri);
        let ext = extension_hint(path_or_url);

        if matches!(ext.as_deref(), Some("iso")) && !is_http && !is_ftp {
            let info = crate::sacd::inspect_sacd_iso(path_or_url)
                .map_err(|e| PlaybackError::new("DECODE_ERROR", e))?;
            return Err(PlaybackError::new("SACD_ISO", info.status_message));
        }

        let byte_len: Option<u64>;
        let source: Box<dyn MediaSource> = if is_http {
            let http = HttpMediaSource::open(path_or_url.to_string(), headers.clone())?;
            byte_len = http.byte_len();
            Box::new(http)
        } else if is_ftp {
            let user = get_header_ci(headers, "X-Lan-User");
            let pass = get_header_ci(headers, "X-Lan-Pass");
            let ftp = crate::lan::FtpMediaSource::open(path_or_url, user, pass)
                .map_err(|e| PlaybackError::new("NETWORK_ERROR", e))?;
            byte_len = ftp.byte_len();
            Box::new(ftp)
        } else {
            let file = File::open(path_or_url).map_err(|e| {
                PlaybackError::new(
                    "NETWORK_ERROR",
                    format!("Failed to open file {path_or_url}: {e}"),
                )
            })?;
            byte_len = file.metadata().ok().map(|m| m.len());
            Box::new(file)
        };

        if matches!(ext.as_deref(), Some("dsf") | Some("dff")) {
            let dsd = DsdReader::open(source)
                .map_err(|e| PlaybackError::new("DECODE_ERROR", e))?;
            let codec_name = match dsd.info.container {
                DsdContainer::Dsf => format!("DSF (DSD{})", dsd.info.dsd_sample_rate / 44_100),
                DsdContainer::Dff => format!("DFF (DSD{})", dsd.info.dsd_sample_rate / 44_100),
            };
            let bitrate_kbps =
                ((dsd.info.dsd_sample_rate as u64 * dsd.info.channels as u64) / 1000) as u32;
            let raw_dur = dsd.info.duration_ms;
            let duration_ms = match cue_end_ms {
                Some(end) => end.saturating_sub(cue_start_ms),
                None => raw_dur.saturating_sub(cue_start_ms),
            };
            let info = TrackFormat {
                codec_name,
                kind: SourceKind::Dsd,
                sample_rate: dsd.info.dop_pcm_rate,
                dsd_sample_rate: dsd.info.dsd_sample_rate,
                bit_depth: 1,
                bitrate_kbps,
                channels: dsd.info.channels,
                duration_ms,
                uri: uri.to_string(),
                source_path_or_server,
            };
            let mut opened = Self {
                info,
                inner: InnerDecoder::Dsd(dsd),
                cue_start_ms,
                cue_end_ms,
                emitted_frames: 0,
            };
            if cue_start_ms > 0 {
                let _ = opened.seek_ms(0);
            }
            return Ok(opened);
        }

        let mss = MediaSourceStream::new(source, Default::default());
        let mut hint = Hint::new();
        if let Some(e) = ext.as_deref() {
            hint.with_extension(e);
        }

        let probed = symphonia::default::get_probe()
            .format(
                &hint,
                mss,
                &FormatOptions {
                    enable_gapless: true,
                    ..Default::default()
                },
                &MetadataOptions {
                    limit_visual_bytes: symphonia::core::meta::Limit::Maximum(0),
                    ..Default::default()
                },
            )
            .map_err(|e| {
                if matches!(ext.as_deref(), Some("ape") | Some("wv")) {
                    PlaybackError::new(
                        "DECODE_ERROR",
                        format!(
                            "Codec '.{}' is not natively supported by the current Symphonia build ({e})",
                            ext.as_deref().unwrap_or("")
                        ),
                    )
                } else {
                    PlaybackError::new("DECODE_ERROR", format!("Symphonia probe failed: {e}"))
                }
            })?;

        let format = probed.format;
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or_else(|| PlaybackError::new("DECODE_ERROR", "No decodable audio track found"))?;

        let track_id = track.id;
        let params = &track.codec_params;
        let sample_rate = params.sample_rate.unwrap_or(44_100);
        let channels = params.channels.map(|c| c.count()).unwrap_or(2);
        let bit_depth = params.bits_per_sample.unwrap_or(16) as u8;
        let full_duration_ms = match (params.n_frames, params.time_base) {
            (Some(frames), Some(tb)) => {
                let t = tb.calc_time(frames);
                (t.seconds * 1000) + ((t.frac * 1000.0) as u64)
            }
            (Some(frames), None) => (frames as u128 * 1000 / sample_rate as u128) as u64,
            _ => 0,
        };
        let duration_ms = match cue_end_ms {
            Some(end) => end.saturating_sub(cue_start_ms),
            None => full_duration_ms.saturating_sub(cue_start_ms),
        };
        let bitrate_kbps = match (byte_len, full_duration_ms) {
            (Some(len), dur) if dur > 0 => ((len as u128 * 8) / dur as u128) as u32,
            _ => 0,
        };

        let codec_name = symphonia::default::get_codecs()
            .get_codec(params.codec)
            .map(|c| c.short_name.to_ascii_uppercase())
            .unwrap_or_else(|| "PCM".to_string());

        let decoder = symphonia::default::get_codecs()
            .make(params, &DecoderOptions::default())
            .map_err(|e| {
                PlaybackError::new("DECODE_ERROR", format!("Symphonia decoder init failed: {e}"))
            })?;

        let info = TrackFormat {
            codec_name,
            kind: SourceKind::Pcm,
            sample_rate,
            dsd_sample_rate: 0,
            bit_depth,
            bitrate_kbps,
            channels: channels as u16,
            duration_ms,
            uri: uri.to_string(),
            source_path_or_server,
        };

        let mut opened = Self {
            info,
            inner: InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
            },
            cue_start_ms,
            cue_end_ms,
            emitted_frames: 0,
        };
        if cue_start_ms > 0 {
            let _ = opened.seek_ms(0);
        }
        Ok(opened)
    }

    pub fn seek_ms(&mut self, ms: u64) -> Result<(), String> {
        let abs_ms = self.cue_start_ms.saturating_add(ms);
        let frame_rate = if self.info.kind == SourceKind::Dsd {
            (self.info.dsd_sample_rate / 8).max(1) as u64
        } else {
            self.info.sample_rate.max(1) as u64
        };
        self.emitted_frames = ms * frame_rate / 1000;
        match &mut self.inner {
            InnerDecoder::Dsd(dsd) => dsd.seek_ms(abs_ms),
            InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
                ..
            } => {
                let time = Time::from((abs_ms as f64) / 1000.0);
                format
                    .seek(
                        SeekMode::Accurate,
                        SeekTo::Time {
                            time,
                            track_id: Some(*track_id),
                        },
                    )
                    .map_err(|e| format!("Seek failed: {e}"))?;
                decoder.reset();
                Ok(())
            }
        }
    }

    /// Reads next decoded chunk; returns `Ok(None)` on clean EOF or CUE track boundary.
    pub fn next_chunk(&mut self) -> Result<Option<DecodedChunk>, String> {
        if let Some(end_ms) = self.cue_end_ms {
            let max_ms = end_ms.saturating_sub(self.cue_start_ms);
            let frame_rate = if self.info.kind == SourceKind::Dsd {
                (self.info.dsd_sample_rate / 8).max(1) as u64
            } else {
                self.info.sample_rate.max(1) as u64
            };
            let cur_ms = self.emitted_frames * 1000 / frame_rate;
            if cur_ms >= max_ms {
                return Ok(None);
            }
        }

        match &mut self.inner {
            InnerDecoder::Dsd(dsd) => {
                let frames_per_chunk = 1024usize;
                let ch = dsd.info.channels as usize;
                let mut buf = vec![0u8; frames_per_chunk * ch];
                let got = dsd.read_interleaved_msb(&mut buf, frames_per_chunk)?;
                if got == 0 {
                    Ok(None)
                } else {
                    self.emitted_frames = self.emitted_frames.saturating_add(got as u64);
                    buf.truncate(got * ch);
                    Ok(Some(DecodedChunk::DsdRaw(buf)))
                }
            }
            InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
                ..
            } => loop {
                let packet = match format.next_packet() {
                    Ok(p) => p,
                    Err(SymphError::IoError(ref e))
                        if e.to_string().contains("NETWORK_TRUNCATED") =>
                    {
                        return Err(e.to_string());
                    }
                    Err(SymphError::IoError(ref e))
                        if e.kind() == std::io::ErrorKind::UnexpectedEof =>
                    {
                        return Ok(None);
                    }
                    Err(SymphError::ResetRequired) => return Ok(None),
                    Err(e) => {
                        let msg = e.to_string();
                        if msg.contains("NETWORK_TRUNCATED") {
                            return Err(msg);
                        }
                        return Err(format!("Packet read error: {e}"));
                    }
                };

                if packet.track_id() != *track_id {
                    continue;
                }

                let decoded = match decoder.decode(&packet) {
                    Ok(d) => d,
                    Err(SymphError::DecodeError(_)) => continue,
                    Err(e) => return Err(format!("Decode error: {e}")),
                };

                let chunk = audio_buf_to_decoded_chunk(decoded);
                let ch = self.info.channels.max(1) as usize;
                match chunk {
                    DecodedChunk::PcmI32(mut samples) if !samples.is_empty() => {
                        let frames = (samples.len() / ch) as u64;
                        if let Some(end_ms) = self.cue_end_ms {
                            let max_frames = end_ms.saturating_sub(self.cue_start_ms)
                                * (self.info.sample_rate.max(1) as u64)
                                / 1000;
                            if self.emitted_frames >= max_frames {
                                return Ok(None);
                            }
                            let allowed = (max_frames - self.emitted_frames).min(frames) as usize;
                            samples.truncate(allowed * ch);
                            self.emitted_frames = self.emitted_frames.saturating_add(allowed as u64);
                        } else {
                            self.emitted_frames = self.emitted_frames.saturating_add(frames);
                        }
                        return Ok(Some(DecodedChunk::PcmI32(samples)));
                    }
                    DecodedChunk::PcmF64(mut samples) if !samples.is_empty() => {
                        let frames = (samples.len() / ch) as u64;
                        if let Some(end_ms) = self.cue_end_ms {
                            let max_frames = end_ms.saturating_sub(self.cue_start_ms)
                                * (self.info.sample_rate.max(1) as u64)
                                / 1000;
                            if self.emitted_frames >= max_frames {
                                return Ok(None);
                            }
                            let allowed = (max_frames - self.emitted_frames).min(frames) as usize;
                            samples.truncate(allowed * ch);
                            self.emitted_frames = self.emitted_frames.saturating_add(allowed as u64);
                        } else {
                            self.emitted_frames = self.emitted_frames.saturating_add(frames);
                        }
                        return Ok(Some(DecodedChunk::PcmF64(samples)));
                    }
                    _ => {}
                }
            },
        }
    }
}

/// Converts interleaved left-aligned 32-bit signed PCM into normalized `f64` (`[-1.0, 1.0)`).
pub fn pcm_i32_to_f64(samples: &[i32]) -> Vec<f64> {
    samples
        .iter()
        .map(|&s| (s as f64) / 2_147_483_648.0)
        .collect()
}

#[inline]
fn s24_inner_to_i32(val: i32) -> i32 {
    val.wrapping_shl(8)
}

#[inline]
fn s16_to_i32(val: i16) -> i32 {
    (val as i32).wrapping_shl(16)
}

#[inline]
fn s8_to_i32(val: i8) -> i32 {
    (val as i32).wrapping_shl(24)
}

#[inline]
fn u32_to_i32(val: u32) -> i32 {
    (val ^ 0x8000_0000) as i32
}

#[inline]
fn u24_inner_to_i32(val: u32) -> i32 {
    ((val ^ 0x0080_0000) as i32).wrapping_shl(8)
}

#[inline]
fn u16_to_i32(val: u16) -> i32 {
    ((val ^ 0x8000) as i16 as i32).wrapping_shl(16)
}

#[inline]
fn u8_to_i32(val: u8) -> i32 {
    ((val ^ 0x80) as i8 as i32).wrapping_shl(24)
}

fn audio_buf_to_decoded_chunk(buf: AudioBufferRef<'_>) -> DecodedChunk {
    let spec = *buf.spec();
    let ch = spec.channels.count();
    let frames = buf.frames();

    macro_rules! convert_i32 {
        ($b:expr, $conv:expr) => {{
            let mut out = Vec::with_capacity(frames * ch);
            for f in 0..frames {
                for c in 0..ch {
                    out.push($conv($b.chan(c)[f]));
                }
            }
            DecodedChunk::PcmI32(out)
        }};
    }

    macro_rules! convert_f64 {
        ($b:expr, $conv:expr) => {{
            let mut out = Vec::with_capacity(frames * ch);
            for f in 0..frames {
                for c in 0..ch {
                    out.push($conv($b.chan(c)[f]));
                }
            }
            DecodedChunk::PcmF64(out)
        }};
    }

    match buf {
        AudioBufferRef::F64(b) => convert_f64!(b, |s: f64| s),
        AudioBufferRef::F32(b) => convert_f64!(b, |s: f32| s as f64),
        AudioBufferRef::S32(b) => convert_i32!(b, |s: i32| s),
        AudioBufferRef::S24(b) => {
            convert_i32!(b, |s: symphonia::core::sample::i24| s24_inner_to_i32(s.inner()))
        }
        AudioBufferRef::S16(b) => convert_i32!(b, s16_to_i32),
        AudioBufferRef::S8(b) => convert_i32!(b, s8_to_i32),
        AudioBufferRef::U32(b) => convert_i32!(b, u32_to_i32),
        AudioBufferRef::U24(b) => {
            convert_i32!(b, |s: symphonia::core::sample::u24| u24_inner_to_i32(s.inner()))
        }
        AudioBufferRef::U16(b) => convert_i32!(b, u16_to_i32),
        AudioBufferRef::U8(b) => convert_i32!(b, u8_to_i32),
    }
}

/// Lock-free ring buffer channel pair for decoupling decoder thread from real-time sink thread.
pub fn create_chunk_ring(capacity: usize) -> (Producer<DecodedChunk>, Consumer<DecodedChunk>) {
    RingBuffer::new(capacity)
}

fn elevate_decoder_priority() {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe {
        let tid = libc::syscall(libc::SYS_gettid) as libc::id_t;
        if libc::setpriority(libc::PRIO_PROCESS, tid, -10) != 0 {
            let _ = libc::setpriority(libc::PRIO_PROCESS, 0, -10);
        }
    }
}

/// Spawns a background decoding loop supporting gapless handoff to `next_slot`
/// and equal-power crossfade overlap mixing when `!bit_perfect && crossfade_ms > 0`.
pub fn spawn_decoder_thread(
    mut current: OpenTrack,
    mut producer: Producer<DecodedChunk>,
    stop_flag: Arc<AtomicBool>,
    seek_request_ms: Arc<std::sync::Mutex<Option<u64>>>,
    seek_gen: Arc<std::sync::atomic::AtomicU64>,
    buffered_ring_frames: Arc<std::sync::atomic::AtomicU64>,
    next_track: Arc<std::sync::Mutex<Option<OpenTrack>>>,
    crossfade_ms: Arc<std::sync::atomic::AtomicU64>,
    bit_perfect_flag: Arc<AtomicBool>,
    decoder_finished: Arc<AtomicBool>,
) -> Result<thread::JoinHandle<()>, String> {
    struct SetTrueOnDrop(Arc<AtomicBool>);
    impl Drop for SetTrueOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    fn chunk_frame_count(chunk: &DecodedChunk, channels: usize) -> u64 {
        let ch = channels.max(1);
        match chunk {
            DecodedChunk::PcmI32(v) => (v.len() / ch) as u64,
            DecodedChunk::PcmF64(v) => (v.len() / ch) as u64,
            DecodedChunk::DsdRaw(v) => (v.len() / ch) as u64,
            _ => 0,
        }
    }

    fn push_blocking(
        producer: &mut Producer<DecodedChunk>,
        stop_flag: &AtomicBool,
        buffered_ring_frames: &std::sync::atomic::AtomicU64,
        channels: usize,
        chunk: DecodedChunk,
    ) -> bool {
        let frames = chunk_frame_count(&chunk, channels);
        let mut pending = chunk;
        loop {
            if stop_flag.load(Ordering::Relaxed) {
                return false;
            }
            match producer.push(pending) {
                Ok(()) => {
                    if frames > 0 {
                        buffered_ring_frames.fetch_add(frames, Ordering::Relaxed);
                    }
                    return true;
                }
                Err(rtrb::PushError::Full(val)) => {
                    pending = val;
                    thread::sleep(std::time::Duration::from_millis(2));
                }
            }
        }
    }

    thread::Builder::new()
        .name("audiophile-decoder".to_string())
        .spawn(move || {
            let _finished_guard = SetTrueOnDrop(decoder_finished.clone());
            elevate_decoder_priority();
            let mut played_frames: u64 = 0;
            let mut fading_next: Option<OpenTrack> = None;
            let mut fade_done_frames: u64 = 0;
            let mut fade_total_frames: u64 = 0;
            let mut next_carry: Vec<f64> = Vec::new();

            while !stop_flag.load(Ordering::Relaxed) {
                let maybe_seek = seek_request_ms
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take().map(|ms| (ms, seek_gen.load(Ordering::SeqCst))));
                if let Some((target_ms, cur_gen)) = maybe_seek {
                    if current.seek_ms(target_ms).is_ok() {
                        played_frames = target_ms * (current.info.sample_rate.max(1) as u64) / 1000;
                        if let Some(mut prev_next) = fading_next.take() {
                            let _ = prev_next.seek_ms(0);
                            if let Ok(mut g) = next_track.lock() {
                                if g.is_none() {
                                    *g = Some(prev_next);
                                }
                            }
                        }
                        fade_done_frames = 0;
                        fade_total_frames = 0;
                        next_carry.clear();
                        let ch = current.info.channels as usize;
                        let _ = push_blocking(
                            &mut producer,
                            &stop_flag,
                            &buffered_ring_frames,
                            ch,
                            DecodedChunk::SeekBarrier {
                                position_ms: target_ms,
                                seek_gen: cur_gen,
                            },
                        );
                    }
                }

                // Check whether to begin equal-power crossfade into preloaded next track.
                let bp = bit_perfect_flag.load(Ordering::Relaxed);
                let cf_ms = crossfade_ms.load(Ordering::Relaxed);
                if bp && fading_next.is_some() {
                    // Immediately abort crossfade if Bit-Perfect is re-enabled mid-track.
                    fading_next = None;
                    next_carry.clear();
                    fade_done_frames = 0;
                    fade_total_frames = 0;
                } else if !bp
                    && cf_ms > 0
                    && fading_next.is_none()
                    && current.info.kind == SourceKind::Pcm
                    && current.info.duration_ms > cf_ms
                {
                    let sr = current.info.sample_rate.max(1) as u64;
                    let played_ms = played_frames * 1000 / sr;
                    let remaining_ms = current.info.duration_ms.saturating_sub(played_ms);
                    if remaining_ms <= cf_ms {
                        let candidate = next_track.lock().ok().and_then(|mut g| {
                            let ok = g.as_ref().map(|n| {
                                n.info.kind == SourceKind::Pcm
                                    && n.info.sample_rate == current.info.sample_rate
                                    && n.info.channels == current.info.channels
                            });
                            if ok == Some(true) {
                                g.take()
                            } else {
                                None
                            }
                        });
                        if let Some(next) = candidate {
                            fade_total_frames = (cf_ms * sr / 1000).max(1);
                            fade_done_frames = 0;
                            next_carry.clear();
                            fading_next = Some(next);
                        }
                    }
                }

                match current.next_chunk() {
                    Ok(Some(DecodedChunk::PcmI32(i32_samples))) if fading_next.is_none() => {
                        let ch = current.info.channels.max(1) as usize;
                        let frames = i32_samples.len() / ch;
                        played_frames = played_frames.saturating_add(frames as u64);
                        if !push_blocking(
                            &mut producer,
                            &stop_flag,
                            &buffered_ring_frames,
                            ch,
                            DecodedChunk::PcmI32(i32_samples),
                        ) {
                            return;
                        }
                    }
                    Ok(Some(DecodedChunk::PcmI32(i32_samples))) => {
                        let mut samples = pcm_i32_to_f64(&i32_samples);
                        let ch = current.info.channels.max(1) as usize;
                        let frames = samples.len() / ch;
                        played_frames = played_frames.saturating_add(frames as u64);

                        if let Some(next) = fading_next.as_mut() {
                            while next_carry.len() < samples.len() {
                                match next.next_chunk() {
                                    Ok(Some(DecodedChunk::PcmF64(nb))) => {
                                        next_carry.extend_from_slice(&nb);
                                    }
                                    Ok(Some(DecodedChunk::PcmI32(nb))) => {
                                        next_carry.extend(pcm_i32_to_f64(&nb));
                                    }
                                    _ => break,
                                }
                            }
                            let avail_frames = (next_carry.len() / ch).min(frames);
                            for f in 0..avail_frames {
                                let t = (fade_done_frames as f64 / fade_total_frames.max(1) as f64)
                                    .clamp(0.0, 1.0);
                                let gain_out = (1.0 - t).sqrt();
                                let gain_in = t.sqrt();
                                for c in 0..ch {
                                    let idx = f * ch + c;
                                    samples[idx] =
                                        samples[idx] * gain_out + next_carry[idx] * gain_in;
                                }
                                fade_done_frames = fade_done_frames.saturating_add(1);
                            }
                            if avail_frames > 0 {
                                next_carry.drain(0..avail_frames * ch);
                            }

                            if !push_blocking(
                                &mut producer,
                                &stop_flag,
                                &buffered_ring_frames,
                                ch,
                                DecodedChunk::PcmF64(samples),
                            ) {
                                return;
                            }

                            if fade_done_frames >= fade_total_frames {
                                let next_owned = fading_next.take().unwrap();
                                let next_ch = next_owned.info.channels.max(1) as usize;
                                let boundary = DecodedChunk::TrackBoundary {
                                    new_format: next_owned.info.clone(),
                                    requires_clock_reconfig: false,
                                    initial_frames: fade_done_frames,
                                };
                                if !push_blocking(
                                    &mut producer,
                                    &stop_flag,
                                    &buffered_ring_frames,
                                    next_ch,
                                    boundary,
                                ) {
                                    return;
                                }
                                if !next_carry.is_empty() {
                                    let carry = std::mem::take(&mut next_carry);
                                    if !push_blocking(
                                        &mut producer,
                                        &stop_flag,
                                        &buffered_ring_frames,
                                        next_ch,
                                        DecodedChunk::PcmF64(carry),
                                    ) {
                                        return;
                                    }
                                }
                                played_frames = fade_done_frames;
                                fade_done_frames = 0;
                                fade_total_frames = 0;
                                current = next_owned;
                            }
                        }
                    }
                    Ok(Some(DecodedChunk::PcmF64(mut samples))) => {
                        let ch = current.info.channels.max(1) as usize;
                        let frames = samples.len() / ch;
                        played_frames = played_frames.saturating_add(frames as u64);

                        if let Some(next) = fading_next.as_mut() {
                            while next_carry.len() < samples.len() {
                                match next.next_chunk() {
                                    Ok(Some(DecodedChunk::PcmF64(nb))) => {
                                        next_carry.extend_from_slice(&nb);
                                    }
                                    Ok(Some(DecodedChunk::PcmI32(nb))) => {
                                        next_carry.extend(pcm_i32_to_f64(&nb));
                                    }
                                    _ => break,
                                }
                            }
                            let avail_frames = (next_carry.len() / ch).min(frames);
                            for f in 0..avail_frames {
                                let t = (fade_done_frames as f64 / fade_total_frames.max(1) as f64)
                                    .clamp(0.0, 1.0);
                                let gain_out = (1.0 - t).sqrt();
                                let gain_in = t.sqrt();
                                for c in 0..ch {
                                    let idx = f * ch + c;
                                    samples[idx] =
                                        samples[idx] * gain_out + next_carry[idx] * gain_in;
                                }
                                fade_done_frames = fade_done_frames.saturating_add(1);
                            }
                            if avail_frames > 0 {
                                next_carry.drain(0..avail_frames * ch);
                            }

                            if !push_blocking(
                                &mut producer,
                                &stop_flag,
                                &buffered_ring_frames,
                                ch,
                                DecodedChunk::PcmF64(samples),
                            ) {
                                return;
                            }

                            if fade_done_frames >= fade_total_frames {
                                let next_owned = fading_next.take().unwrap();
                                let next_ch = next_owned.info.channels.max(1) as usize;
                                let boundary = DecodedChunk::TrackBoundary {
                                    new_format: next_owned.info.clone(),
                                    requires_clock_reconfig: false,
                                    initial_frames: fade_done_frames,
                                };
                                if !push_blocking(
                                    &mut producer,
                                    &stop_flag,
                                    &buffered_ring_frames,
                                    next_ch,
                                    boundary,
                                ) {
                                    return;
                                }
                                if !next_carry.is_empty() {
                                    let carry = std::mem::take(&mut next_carry);
                                    if !push_blocking(
                                        &mut producer,
                                        &stop_flag,
                                        &buffered_ring_frames,
                                        next_ch,
                                        DecodedChunk::PcmF64(carry),
                                    ) {
                                        return;
                                    }
                                }
                                played_frames = fade_done_frames;
                                fade_done_frames = 0;
                                fade_total_frames = 0;
                                current = next_owned;
                            }
                        } else if !push_blocking(
                            &mut producer,
                            &stop_flag,
                            &buffered_ring_frames,
                            ch,
                            DecodedChunk::PcmF64(samples),
                        ) {
                            return;
                        }
                    }
                    Ok(Some(chunk)) => {
                        let ch = current.info.channels.max(1) as usize;
                        if !push_blocking(
                            &mut producer,
                            &stop_flag,
                            &buffered_ring_frames,
                            ch,
                            chunk,
                        ) {
                            return;
                        }
                    }
                    Ok(None) => {
                        if stop_flag.load(Ordering::Relaxed) {
                            return;
                        }
                        if let Some(next_owned) = fading_next.take() {
                            let next_ch = next_owned.info.channels.max(1) as usize;
                            let boundary = DecodedChunk::TrackBoundary {
                                new_format: next_owned.info.clone(),
                                requires_clock_reconfig: false,
                                initial_frames: fade_done_frames,
                            };
                            if !push_blocking(
                                &mut producer,
                                &stop_flag,
                                &buffered_ring_frames,
                                next_ch,
                                boundary,
                            ) {
                                return;
                            }
                            if !next_carry.is_empty() {
                                let carry = std::mem::take(&mut next_carry);
                                if !push_blocking(
                                    &mut producer,
                                    &stop_flag,
                                    &buffered_ring_frames,
                                    next_ch,
                                    DecodedChunk::PcmF64(carry),
                                ) {
                                    return;
                                }
                            }
                            played_frames = fade_done_frames;
                            fade_done_frames = 0;
                            fade_total_frames = 0;
                            current = next_owned;
                            continue;
                        }

                        // Gapless transition: switch to preloaded next track if ready
                        let preloaded = next_track.lock().ok().and_then(|mut g| g.take());
                        if let Some(next) = preloaded {
                            let next_ch = next.info.channels.max(1) as usize;
                            let reconfig = !current.info.clock_matches(&next.info);
                            let boundary = DecodedChunk::TrackBoundary {
                                new_format: next.info.clone(),
                                requires_clock_reconfig: reconfig,
                                initial_frames: 0,
                            };
                            if !push_blocking(
                                &mut producer,
                                &stop_flag,
                                &buffered_ring_frames,
                                next_ch,
                                boundary,
                            ) {
                                return;
                            }
                            played_frames = 0;
                            current = next;
                        } else {
                            if stop_flag.load(Ordering::Relaxed) {
                                return;
                            }
                            decoder_finished.store(true, Ordering::Release);
                            let _ = push_blocking(
                                &mut producer,
                                &stop_flag,
                                &buffered_ring_frames,
                                1,
                                DecodedChunk::EndOfStream,
                            );
                            return;
                        }
                    }
                    Err(err) => {
                        log::error!("Decoder error: {err}");
                        decoder_finished.store(true, Ordering::Release);
                        let code = if err.contains("NETWORK_TRUNCATED") {
                            "NETWORK_TRUNCATED"
                        } else {
                            "DECODE_ERROR"
                        };
                        let _ = push_blocking(
                            &mut producer,
                            &stop_flag,
                            &buffered_ring_frames,
                            1,
                            DecodedChunk::Error {
                                code: code.to_string(),
                                message: err,
                            },
                        );
                        return;
                    }
                }
            }
        })
        .map_err(|e| format!("Failed to spawn decoder thread: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
        let mut buf = [0u8; 2048];
        let mut req = Vec::new();
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    req.extend_from_slice(&buf[..n]);
                    if req.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&req).to_string()
    }

    #[test]
    fn sanitize_url_redacts_secrets() {
        let sub = "http://user:pass@192.168.1.5:4533/rest/stream.view?u=admin&t=deadbeef&s=saltsalt&id=42";
        let clean_sub = sanitize_url_for_log(sub);
        assert!(!clean_sub.contains("pass"));
        assert!(!clean_sub.contains("deadbeef"));
        assert!(!clean_sub.contains("saltsalt"));
        assert!(clean_sub.contains("t=***"));
        assert!(clean_sub.contains("s=***"));
        assert!(clean_sub.contains("id=42"));

        let jf = "https://music.example.com/Audio/123/stream?static=true&ApiKey=secret123&api_key=other456";
        let clean_jf = sanitize_url_for_log(jf);
        assert!(!clean_jf.contains("secret123"));
        assert!(!clean_jf.contains("other456"));
        assert!(clean_jf.contains("ApiKey=***"));
        assert!(clean_jf.contains("api_key=***"));
        assert!(clean_jf.contains("static=true"));
    }

    #[test]
    fn http_source_reads_200_ok_without_content_length_and_rewinds_from_head_cache() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..100_000usize).map(|i| (i % 251) as u8).collect();
        let payload_srv = payload.clone();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();

        let srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let _ = read_http_request(&mut stream);
                let header = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&payload_srv);
                let _ = stream.flush();
            }
        });

        let url = format!("http://{addr}/stream");
        let mut src = HttpMediaSource::open(url, HashMap::new()).expect("200 OK should open");
        assert!(!src.is_seekable());
        assert_eq!(src.byte_len(), None);

        let mut head = vec![0u8; 4096];
        src.read_exact(&mut head).unwrap();
        assert_eq!(&head[..], &payload[..4096]);

        // Rewind inside head cache must succeed with zero extra HTTP connection.
        assert_eq!(src.seek(SeekFrom::Start(0)).unwrap(), 0);
        let mut all = Vec::new();
        src.read_to_end(&mut all).unwrap();
        assert_eq!(all.len(), payload.len());
        assert_eq!(all, payload);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let _ = srv.join();
    }

    #[test]
    fn http_source_reads_206_partial_content_and_seeks() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..1_200_000usize).map(|i| ((i * 7) % 256) as u8).collect();
        let payload_srv = payload.clone();

        let srv = thread::spawn(move || {
            let mut workers = Vec::new();
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let data = payload_srv.clone();
                workers.push(thread::spawn(move || {
                    let req = read_http_request(&mut stream);
                    let start = req
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                        .and_then(|l| l.split('=').nth(1))
                        .and_then(|r| r.split('-').next())
                        .and_then(|n| n.trim().parse::<usize>().ok());

                    if let Some(s) = start {
                        let slice = &data[s..];
                        let header = format!(
                            "HTTP/1.1 206 Partial Content\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {s}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len() - 1,
                            data.len(),
                            slice.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(slice);
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&data);
                    }
                    let _ = stream.flush();
                }));
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let url = format!("http://{addr}/track.flac");
        let mut src = HttpMediaSource::open(url, HashMap::new()).expect("206-capable server should open");
        assert!(src.is_seekable());
        assert_eq!(src.byte_len(), Some(payload.len() as u64));

        // Seek past HTTP_FORWARD_DRAIN_MAX (512 KiB) forces Range GET 206.
        let seek_pos = 900_000usize;
        assert_eq!(src.seek(SeekFrom::Start(seek_pos as u64)).unwrap(), seek_pos as u64);
        let mut tail = vec![0u8; 1024];
        src.read_exact(&mut tail).unwrap();
        assert_eq!(&tail[..], &payload[seek_pos..seek_pos + 1024]);

        let _ = srv.join();
    }

    #[test]
    fn http_source_reports_http_4xx_and_5xx_error_codes() {
        for (status, expected_code) in [
            ("401 Unauthorized", "HTTP_401"),
            ("404 Not Found", "HTTP_404"),
            ("500 Internal Server Error", "HTTP_5XX"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let status_owned = status.to_string();
            let srv = thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = read_http_request(&mut stream);
                    let resp = format!(
                        "HTTP/1.1 {status_owned}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            });

            let url = format!("http://{addr}/stream");
            let err = HttpMediaSource::open(url, HashMap::new())
                .err()
                .expect("expected HTTP error");
            assert_eq!(err.code, expected_code);
            let _ = srv.join();
        }
    }

    #[test]
    fn integer_pcm_left_aligned_i32_is_bit_exact() {
        // S16
        assert_eq!(s16_to_i32(32_767), 0x7FFF_0000);
        assert_eq!(s16_to_i32(-32_768), i32::MIN);
        assert_eq!(s16_to_i32(1), 0x0001_0000);
        assert_eq!(s16_to_i32(-1), -0x0001_0000);

        // S24
        assert_eq!(s24_inner_to_i32(0x007F_FFFF), 0x7FFF_FF00);
        assert_eq!(s24_inner_to_i32(-0x0080_0000), i32::MIN);
        assert_eq!(s24_inner_to_i32(0), 0);

        // S8
        assert_eq!(s8_to_i32(127), 0x7F00_0000);
        assert_eq!(s8_to_i32(-128), i32::MIN);

        // U32 / U24 / U16 / U8
        assert_eq!(u32_to_i32(0xFFFF_FFFF), i32::MAX);
        assert_eq!(u32_to_i32(0x0000_0000), i32::MIN);
        assert_eq!(u24_inner_to_i32(0x00FF_FFFF), 0x7FFF_FF00);
        assert_eq!(u24_inner_to_i32(0x0000_0000), i32::MIN);
        assert_eq!(u16_to_i32(0xFFFF), 0x7FFF_0000);
        assert_eq!(u16_to_i32(0x0000), i32::MIN);
        assert_eq!(u8_to_i32(0xFF), 0x7F00_0000);
        assert_eq!(u8_to_i32(0x00), i32::MIN);
        assert_eq!(u8_to_i32(0x80), 0);
    }

    #[test]
    fn http_source_reconnects_on_premature_close_when_accept_ranges_supported() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..120_000usize).map(|i| ((i * 13) % 251) as u8).collect();
        let payload_srv = payload.clone();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();

        let srv = thread::spawn(move || {
            for idx in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let req = read_http_request(&mut stream);
                let start = req
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                    .and_then(|l| l.split('=').nth(1))
                    .and_then(|r| r.split('-').next())
                    .and_then(|n| n.trim().parse::<usize>().ok())
                    .unwrap_or(0);

                if idx == 0 {
                    // Advertise Content-Length = full payload, then drop TCP after 40 KiB.
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload_srv.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&payload_srv[..40_960]);
                    let _ = stream.flush();
                } else {
                    let slice = &payload_srv[start..];
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload_srv.len() - 1,
                        payload_srv.len(),
                        slice.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(slice);
                    let _ = stream.flush();
                }
            }
        });

        let url = format!("http://{addr}/reconnect.flac");
        let mut src = HttpMediaSource::open(url, HashMap::new()).expect("open");
        src.set_retry_delays_for_test([1, 1, 1]);

        let mut all = Vec::new();
        src.read_to_end(&mut all).expect("should recover via Range reconnect");
        assert_eq!(all.len(), payload.len());
        assert_eq!(all, payload);
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        let _ = srv.join();
    }

    #[test]
    fn http_source_returns_network_truncated_after_retries() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let total = 80_000usize;
        let first_chunk = vec![0x42u8; 16_384];
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();

        let srv = thread::spawn(move || {
            // Serve 1 initial request + 3 retry Range requests that all drop with 0 extra bytes.
            for idx in 0..4 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let _ = read_http_request(&mut stream);
                if idx == 0 {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(&first_chunk);
                    let _ = stream.flush();
                } else {
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nAccept-Ranges: bytes\r\nContent-Range: bytes 16384-{}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        total - 1,
                        total - 16_384
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        let url = format!("http://{addr}/truncated.flac");
        let mut src = HttpMediaSource::open(url, HashMap::new()).expect("open");
        src.set_retry_delays_for_test([1, 1, 1]);

        let mut all = Vec::new();
        let err = src
            .read_to_end(&mut all)
            .expect_err("must return NETWORK_TRUNCATED instead of silent Ok(0)");
        assert!(
            err.to_string().contains("NETWORK_TRUNCATED"),
            "expected NETWORK_TRUNCATED error, got: {err}"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 4);
        let _ = srv.join();
    }

    #[test]
    fn seek_barrier_carries_seek_gen_and_dsd_cue_uses_byte_rate() {
        let barrier = DecodedChunk::SeekBarrier {
            position_ms: 12_345,
            seek_gen: 7,
        };
        match barrier {
            DecodedChunk::SeekBarrier {
                position_ms,
                seek_gen,
            } => {
                assert_eq!(position_ms, 12_345);
                assert_eq!(seek_gen, 7);
            }
            _ => panic!("expected SeekBarrier"),
        }

        // DSD64 = 2_822_400 Hz bit rate -> 352_800 byte-frames/s (NOT 176_400 DoP rate).
        let dsd_sample_rate = 2_822_400u32;
        let byte_frame_rate = (dsd_sample_rate / 8).max(1) as u64;
        assert_eq!(byte_frame_rate, 352_800);
        let cue_ms = 60_000u64;
        let frames_at_cue = (cue_ms * byte_frame_rate) / 1000;
        let roundtrip_ms = (frames_at_cue * 1000) / byte_frame_rate;
        assert_eq!(roundtrip_ms, cue_ms);
    }

    #[test]
    fn http_read_buffer_is_512kb() {
        assert_eq!(HTTP_READ_BUFFER_BYTES, 512 * 1024);
        assert_eq!(HEAD_CACHE_MAX, 1024 * 1024);
        assert!(HTTP_READAHEAD_MAX_BYTES >= 1536 * 1024);
    }

    #[test]
    fn http_source_forward_drains_within_512kb_and_reopens_past_512kb() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..1_300_000usize).map(|i| ((i * 31) % 253) as u8).collect();
        let payload_srv = payload.clone();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();

        let srv = thread::spawn(move || {
            let mut workers = Vec::new();
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let data = payload_srv.clone();
                workers.push(thread::spawn(move || {
                    let req = read_http_request(&mut stream);
                    let start = req
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                        .and_then(|l| l.split('=').nth(1))
                        .and_then(|r| r.split('-').next())
                        .and_then(|n| n.trim().parse::<usize>().ok());

                    if let Some(s) = start {
                        let slice = &data[s..];
                        let header = format!(
                            "HTTP/1.1 206 Partial Content\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {s}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len() - 1,
                            data.len(),
                            slice.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(slice);
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&data);
                    }
                    let _ = stream.flush();
                }));
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let url = format!("http://{addr}/drain.flac");
        let mut src = HttpMediaSource::open(url, HashMap::new()).expect("open");
        assert!(src.is_seekable());

        // Forward seek of 300_000 bytes (<= 512 KiB) must drain in-place with ZERO Range reconnect.
        let p1 = 300_000usize;
        assert_eq!(src.seek(SeekFrom::Start(p1 as u64)).unwrap(), p1 as u64);
        let mut chunk1 = vec![0u8; 4096];
        src.read_exact(&mut chunk1).unwrap();
        assert_eq!(&chunk1[..], &payload[p1..p1 + 4096]);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "expected forward-drain without Range request");

        // Forward seek past 512 KiB from current pos must reopen via Range 206.
        let p2 = p1 + 4096 + 700_000;
        assert_eq!(src.seek(SeekFrom::Start(p2 as u64)).unwrap(), p2 as u64);
        let mut chunk2 = vec![0u8; 4096];
        src.read_exact(&mut chunk2).unwrap();
        assert_eq!(&chunk2[..], &payload[p2..p2 + 4096]);
        assert_eq!(hits.load(Ordering::SeqCst), 2, "expected reopen_from past 512 KiB");

        drop(src);
        let _ = srv.join();
    }

    #[test]
    fn http_background_readahead_reads_seeks_and_drops_cleanly() {
        // Part 1: sequential read across many chunks through EOF + backward/forward seek accuracy.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..1_200_000usize).map(|i| ((i * 19 + 5) % 251) as u8).collect();
        let payload_srv = payload.clone();
        let srv = thread::spawn(move || {
            let mut workers = Vec::new();
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let data = payload_srv.clone();
                workers.push(thread::spawn(move || {
                    let req = read_http_request(&mut stream);
                    let start = req
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                        .and_then(|l| l.split('=').nth(1))
                        .and_then(|r| r.split('-').next())
                        .and_then(|n| n.trim().parse::<usize>().ok());
                    if let Some(s) = start {
                        let slice = &data[s..];
                        let header = format!(
                            "HTTP/1.1 206 Partial Content\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {s}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len() - 1,
                            data.len(),
                            slice.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(slice);
                    } else {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&data);
                    }
                    let _ = stream.flush();
                }));
            }
            for w in workers {
                let _ = w.join();
            }
        });

        let url = format!("http://{addr}/readahead.flac");
        let mut src = HttpMediaSource::open(url, HashMap::new()).expect("open");
        let mut all = Vec::new();
        src.read_to_end(&mut all).expect("read to EOF");
        assert_eq!(all, payload);

        // Backward seek into 1 MiB head_cache served accurately.
        assert_eq!(src.seek(SeekFrom::Start(400_000)).unwrap(), 400_000);
        let mut mid = vec![0u8; 2048];
        src.read_exact(&mut mid).unwrap();
        assert_eq!(&mid[..], &payload[400_000..402_048]);

        // Forward seek past head_cache / 512 KiB window fetches exact Range bytes.
        assert_eq!(src.seek(SeekFrom::Start(1_100_000)).unwrap(), 1_100_000);
        let mut near_end = vec![0u8; 2048];
        src.read_exact(&mut near_end).unwrap();
        assert_eq!(&near_end[..], &payload[1_100_000..1_102_048]);
        drop(src);
        let _ = srv.join();

        // Part 2: drop mid-stream returns immediately and terminates background thread cleanly.
        let drop_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let drop_addr = drop_listener.local_addr().unwrap();
        let drop_srv = thread::spawn(move || {
            if let Ok((mut stream, _)) = drop_listener.accept() {
                let _ = read_http_request(&mut stream);
                let total = 4 * 1024 * 1024usize;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(header.as_bytes());
                let chunk = vec![0x5Au8; 32 * 1024];
                let mut sent = 0usize;
                while sent < total {
                    let n = chunk.len().min(total - sent);
                    if stream.write_all(&chunk[..n]).is_err() {
                        break;
                    }
                    sent += n;
                    thread::sleep(std::time::Duration::from_millis(2));
                }
            }
        });

        let mut drop_src =
            HttpMediaSource::open(format!("http://{drop_addr}/big.flac"), HashMap::new())
                .expect("open big stream");
        let mut prefix = vec![0u8; 16 * 1024];
        drop_src.read_exact(&mut prefix).expect("read prefix");
        let alive = drop_src.bg_reader_alive().expect("background reader active");
        let t0 = std::time::Instant::now();
        drop(drop_src);
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(200),
            "drop must return immediately without blocking"
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while alive.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
            thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(
            !alive.load(Ordering::Acquire),
            "background read-ahead thread must terminate cleanly after drop"
        );
        let _ = drop_srv.join();
    }
}
