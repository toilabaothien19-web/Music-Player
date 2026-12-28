//! Unified streaming audio decoder supporting:
//! - PCM/compressed codecs via `symphonia` (FLAC, WAV, ALAC, MP3, AAC, OGG/Vorbis)
//! - Native DSD (`.dsf` / `.dff`) via `crate::dsd`
//! - Local files (`file://` or POSIX path) and HTTP/HTTPS streams (`ureq` with custom headers + Range seek)
//! - Lock-free `rtrb` ring buffer backing for decoupled network/disk I/O
//! - Gapless track preloading (`prepare_next`) that signals whether sample rate or format changed

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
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
    /// Interleaved 64-bit float PCM (`[-1.0, 1.0]`).
    PcmF64(Vec<f64>),
    /// Interleaved raw MSB-first 1-bit DSD bytes (1 byte per channel per slot).
    DsdRaw(Vec<u8>),
    /// Boundary between current track and gaplessly preloaded next track.
    TrackBoundary {
        new_format: TrackFormat,
        requires_clock_reconfig: bool,
    },
    EndOfStream,
}

/// Seekable HTTP/HTTPS `MediaSource` using `ureq` with Range headers for seeking and custom auth headers.
pub struct HttpMediaSource {
    url: String,
    headers: HashMap<String, String>,
    agent: ureq::Agent,
    pos: u64,
    len: Option<u64>,
    body: Option<Box<dyn Read + Send + Sync + 'static>>,
}

impl HttpMediaSource {
    pub fn open(url: String, headers: HashMap<String, String>) -> Result<Self, String> {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(std::time::Duration::from_secs(10))
            .timeout_read(std::time::Duration::from_secs(30))
            .build();

        let mut req = agent.get(&url);
        for (k, v) in &headers {
            req = req.set(k, v);
        }
        let resp = req.call().map_err(|e| format!("HTTP open failed: {e}"))?;
        let len = resp
            .header("Content-Length")
            .and_then(|s| s.parse::<u64>().ok());
        let body = resp.into_reader();

        Ok(Self {
            url,
            headers,
            agent,
            pos: 0,
            len,
            body: Some(body),
        })
    }

    fn reopen_from(&mut self, offset: u64) -> std::io::Result<()> {
        let mut req = self.agent.get(&self.url);
        for (k, v) in &self.headers {
            req = req.set(k, v);
        }
        if offset > 0 {
            req = req.set("Range", &format!("bytes={offset}-"));
        }
        let resp = req
            .call()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
        if self.len.is_none() {
            self.len = resp
                .header("Content-Range")
                .and_then(|cr| cr.rsplit('/').next())
                .and_then(|n| n.parse::<u64>().ok())
                .or_else(|| {
                    resp.header("Content-Length")
                        .and_then(|s| s.parse::<u64>().ok())
                        .map(|n| n + offset)
                });
        }
        self.body = Some(resp.into_reader());
        self.pos = offset;
        Ok(())
    }
}

impl Read for HttpMediaSource {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.body.is_none() {
            self.reopen_from(self.pos)?;
        }
        let n = self.body.as_mut().unwrap().read(buf)?;
        self.pos += n as u64;
        Ok(n)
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
        if target != self.pos {
            self.body = None;
            self.reopen_from(target)?;
        }
        Ok(self.pos)
    }
}

impl MediaSource for HttpMediaSource {
    fn is_seekable(&self) -> bool {
        self.len.is_some()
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
    let (path_or_url, is_http) = normalize_uri(uri);
    if is_http {
        if let Some((scheme, rest)) = path_or_url.split_once("://") {
            let host = rest.split('/').next().unwrap_or(rest);
            let host_clean = host.split('?').next().unwrap_or(host);
            let host_no_creds = host_clean.rsplit('@').next().unwrap_or(host_clean);
            return format!("{scheme}://{host_no_creds}");
        }
        return path_or_url.split('?').next().unwrap_or(path_or_url).to_string();
    }
    path_or_url.to_string()
}

impl OpenTrack {
    pub fn open(uri: &str, headers: &HashMap<String, String>) -> Result<Self, String> {
        let (path_or_url, is_http) = normalize_uri(uri);
        let source_path_or_server = sanitize_source_label(uri);
        let byte_len: Option<u64>;
        let source: Box<dyn MediaSource> = if is_http {
            let http = HttpMediaSource::open(path_or_url.to_string(), headers.clone())?;
            byte_len = http.byte_len();
            Box::new(http)
        } else {
            let file =
                File::open(path_or_url).map_err(|e| format!("Failed to open file {path_or_url}: {e}"))?;
            byte_len = file.metadata().ok().map(|m| m.len());
            Box::new(file)
        };

        let ext = extension_hint(path_or_url);
        if matches!(ext.as_deref(), Some("dsf") | Some("dff")) {
            let dsd = DsdReader::open(source)?;
            let codec_name = match dsd.info.container {
                DsdContainer::Dsf => format!("DSF (DSD{})", dsd.info.dsd_sample_rate / 44_100),
                DsdContainer::Dff => format!("DFF (DSD{})", dsd.info.dsd_sample_rate / 44_100),
            };
            let bitrate_kbps =
                ((dsd.info.dsd_sample_rate as u64 * dsd.info.channels as u64) / 1000) as u32;
            let info = TrackFormat {
                codec_name,
                kind: SourceKind::Dsd,
                sample_rate: dsd.info.dop_pcm_rate,
                dsd_sample_rate: dsd.info.dsd_sample_rate,
                bit_depth: 1,
                bitrate_kbps,
                channels: dsd.info.channels,
                duration_ms: dsd.info.duration_ms,
                uri: uri.to_string(),
                source_path_or_server,
            };
            return Ok(Self {
                info,
                inner: InnerDecoder::Dsd(dsd),
            });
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
                &MetadataOptions::default(),
            )
            .map_err(|e| format!("Symphonia probe failed: {e}"))?;

        let format = probed.format;
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or_else(|| "No decodable audio track found".to_string())?;

        let track_id = track.id;
        let params = &track.codec_params;
        let sample_rate = params.sample_rate.unwrap_or(44_100);
        let channels = params.channels.map(|c| c.count()).unwrap_or(2);
        let bit_depth = params.bits_per_sample.unwrap_or(16) as u8;
        let duration_ms = match (params.n_frames, params.time_base) {
            (Some(frames), Some(tb)) => {
                let t = tb.calc_time(frames);
                (t.seconds * 1000) + ((t.frac * 1000.0) as u64)
            }
            (Some(frames), None) => (frames as u128 * 1000 / sample_rate as u128) as u64,
            _ => 0,
        };
        let bitrate_kbps = match (byte_len, duration_ms) {
            (Some(len), dur) if dur > 0 => ((len as u128 * 8) / dur as u128) as u32,
            _ => 0,
        };

        let codec_name = symphonia::default::get_codecs()
            .get_codec(params.codec)
            .map(|c| c.short_name.to_ascii_uppercase())
            .unwrap_or_else(|| "PCM".to_string());

        let decoder = symphonia::default::get_codecs()
            .make(params, &DecoderOptions::default())
            .map_err(|e| format!("Symphonia decoder init failed: {e}"))?;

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

        Ok(Self {
            info,
            inner: InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
            },
        })
    }

    pub fn seek_ms(&mut self, ms: u64) -> Result<(), String> {
        match &mut self.inner {
            InnerDecoder::Dsd(dsd) => dsd.seek_ms(ms),
            InnerDecoder::Symphonia {
                format,
                decoder,
                track_id,
                ..
            } => {
                let time = Time::from((ms as f64) / 1000.0);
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

    /// Reads next decoded chunk; returns `Ok(None)` on clean EOF.
    pub fn next_chunk(&mut self) -> Result<Option<DecodedChunk>, String> {
        match &mut self.inner {
            InnerDecoder::Dsd(dsd) => {
                let frames_per_chunk = 1024usize;
                let ch = dsd.info.channels as usize;
                let mut buf = vec![0u8; frames_per_chunk * ch];
                let got = dsd.read_interleaved_msb(&mut buf, frames_per_chunk)?;
                if got == 0 {
                    Ok(None)
                } else {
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
                        if e.kind() == std::io::ErrorKind::UnexpectedEof =>
                    {
                        return Ok(None);
                    }
                    Err(SymphError::ResetRequired) => return Ok(None),
                    Err(e) => return Err(format!("Packet read error: {e}")),
                };

                if packet.track_id() != *track_id {
                    continue;
                }

                let decoded = match decoder.decode(&packet) {
                    Ok(d) => d,
                    Err(SymphError::DecodeError(_)) => continue,
                    Err(e) => return Err(format!("Decode error: {e}")),
                };

                let samples = audio_buf_to_interleaved_f64(decoded);
                if !samples.is_empty() {
                    return Ok(Some(DecodedChunk::PcmF64(samples)));
                }
            },
        }
    }
}

fn audio_buf_to_interleaved_f64(buf: AudioBufferRef<'_>) -> Vec<f64> {
    let spec = *buf.spec();
    let ch = spec.channels.count();
    let frames = buf.frames();
    let mut out = Vec::with_capacity(frames * ch);

    macro_rules! convert {
        ($b:expr, $conv:expr) => {{
            for f in 0..frames {
                for c in 0..ch {
                    out.push($conv($b.chan(c)[f]));
                }
            }
        }};
    }

    match buf {
        AudioBufferRef::F64(b) => convert!(b, |s: f64| s),
        AudioBufferRef::F32(b) => convert!(b, |s: f32| s as f64),
        AudioBufferRef::S32(b) => convert!(b, |s: i32| (s as f64) / 2_147_483_648.0),
        AudioBufferRef::S24(b) => convert!(b, |s: symphonia::core::sample::i24| {
            (s.inner() as f64) / 8_388_608.0
        }),
        AudioBufferRef::S16(b) => convert!(b, |s: i16| (s as f64) / 32_768.0),
        AudioBufferRef::S8(b) => convert!(b, |s: i8| (s as f64) / 128.0),
        AudioBufferRef::U32(b) => {
            convert!(b, |s: u32| ((s as f64) - 2_147_483_648.0) / 2_147_483_648.0)
        }
        AudioBufferRef::U24(b) => {
            convert!(b, |s: symphonia::core::sample::u24| {
                ((s.inner() as f64) - 8_388_608.0) / 8_388_608.0
            })
        }
        AudioBufferRef::U16(b) => convert!(b, |s: u16| ((s as f64) - 32_768.0) / 32_768.0),
        AudioBufferRef::U8(b) => convert!(b, |s: u8| ((s as f64) - 128.0) / 128.0),
    }

    out
}

/// Lock-free ring buffer channel pair for decoupling decoder thread from real-time sink thread.
pub fn create_chunk_ring(capacity: usize) -> (Producer<DecodedChunk>, Consumer<DecodedChunk>) {
    RingBuffer::new(capacity)
}

/// Spawns a background decoding loop supporting gapless handoff to `next_slot`.
pub fn spawn_decoder_thread(
    mut current: OpenTrack,
    mut producer: Producer<DecodedChunk>,
    stop_flag: Arc<AtomicBool>,
    seek_request_ms: Arc<std::sync::Mutex<Option<u64>>>,
    next_track: Arc<std::sync::Mutex<Option<OpenTrack>>>,
) -> thread::JoinHandle<()> {
    thread::Builder::new()
        .name("audiophile-decoder".to_string())
        .spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                if let Some(target_ms) = seek_request_ms.lock().ok().and_then(|mut g| g.take()) {
                    let _ = current.seek_ms(target_ms);
                }

                match current.next_chunk() {
                    Ok(Some(chunk)) => {
                        let mut pending = chunk;
                        loop {
                            if stop_flag.load(Ordering::Relaxed) {
                                return;
                            }
                            match producer.push(pending) {
                                Ok(()) => break,
                                Err(rtrb::PushError::Full(val)) => {
                                    pending = val;
                                    thread::sleep(std::time::Duration::from_millis(2));
                                }
                            }
                        }
                    }
                    Ok(None) => {
                        // Gapless transition: switch to preloaded next track if ready
                        let preloaded = next_track.lock().ok().and_then(|mut g| g.take());
                        if let Some(next) = preloaded {
                            let reconfig = !current.info.clock_matches(&next.info);
                            let boundary = DecodedChunk::TrackBoundary {
                                new_format: next.info.clone(),
                                requires_clock_reconfig: reconfig,
                            };
                            let mut b = boundary;
                            loop {
                                if stop_flag.load(Ordering::Relaxed) {
                                    return;
                                }
                                match producer.push(b) {
                                    Ok(()) => break,
                                    Err(rtrb::PushError::Full(val)) => {
                                        b = val;
                                        thread::sleep(std::time::Duration::from_millis(2));
                                    }
                                }
                            }
                            current = next;
                        } else {
                            let _ = producer.push(DecodedChunk::EndOfStream);
                            return;
                        }
                    }
                    Err(err) => {
                        log::error!("Decoder error: {err}");
                        let _ = producer.push(DecodedChunk::EndOfStream);
                        return;
                    }
                }
            }
        })
        .expect("Failed to spawn decoder thread")
}
