//! Lightweight native DSD parser for `.dsf` (Sony DSF) and `.dff` (DSDIFF) files.
//!
//! Outputs MSB-first interleaved raw 1-bit DSD bytes (1 byte per channel per 8 DSD bits),
//! which can be sent straight to a Raw DSD USB Audio AltSetting or packed into DoP via
//! `dsp::DopPacker`.

use std::io::{Read, Seek, SeekFrom};

pub const DSF_BLOCK_BYTES_PER_CH: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DsdContainer {
    Dsf,
    Dff,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DsdInfo {
    pub container: DsdContainer,
    pub dsd_sample_rate: u32,
    pub dop_pcm_rate: u32,
    pub channels: u16,
    pub total_sample_bytes_per_ch: u64,
    pub duration_ms: u64,
    pub data_offset: u64,
    pub data_size: u64,
    pub block_size_per_ch: usize,
    pub lsb_first: bool,
}

#[inline]
pub fn reverse_bits(b: u8) -> u8 {
    b.reverse_bits()
}

fn read_u32_le(r: &mut impl Read) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u32::from_le_bytes(b))
}

fn read_u64_le(r: &mut impl Read) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u64::from_le_bytes(b))
}

fn read_u16_be(r: &mut impl Read) -> Result<u16, String> {
    let mut b = [0u8; 2];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u16::from_be_bytes(b))
}

fn read_u32_be(r: &mut impl Read) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u32::from_be_bytes(b))
}

fn read_u64_be(r: &mut impl Read) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u64::from_be_bytes(b))
}

pub fn probe_dsd<R: Read + Seek>(reader: &mut R) -> Result<DsdInfo, String> {
    reader.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut magic = [0u8; 4];
    reader.read_exact(&mut magic).map_err(|e| e.to_string())?;
    reader.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;

    match &magic {
        b"DSD " => parse_dsf_header(reader),
        b"FRM8" => parse_dff_header(reader),
        _ => Err("Not a DSD (.dsf/.dff) stream".to_string()),
    }
}

fn parse_dsf_header<R: Read + Seek>(r: &mut R) -> Result<DsdInfo, String> {
    let mut tag = [0u8; 4];
    r.read_exact(&mut tag).map_err(|e| e.to_string())?;
    if &tag != b"DSD " {
        return Err("Invalid DSF magic".to_string());
    }
    let dsd_chunk_size = read_u64_le(r)?;
    let _file_size = read_u64_le(r)?;
    let _meta_ptr = read_u64_le(r)?;
    if dsd_chunk_size < 28 {
        return Err("Invalid DSF DSD chunk size".to_string());
    }
    r.seek(SeekFrom::Start(dsd_chunk_size))
        .map_err(|e| e.to_string())?;

    // fmt chunk
    r.read_exact(&mut tag).map_err(|e| e.to_string())?;
    if &tag != b"fmt " {
        return Err("Missing DSF fmt chunk".to_string());
    }
    let fmt_size = read_u64_le(r)?;
    let _fmt_ver = read_u32_le(r)?;
    let fmt_id = read_u32_le(r)?;
    if fmt_id != 0 {
        return Err("Only raw uncompressed DSF (format_id=0) is supported".to_string());
    }
    let _channel_type = read_u32_le(r)?;
    let channel_num = read_u32_le(r)? as u16;
    let sample_rate = read_u32_le(r)?;
    let bits_per_sample = read_u32_le(r)?;
    let sample_count = read_u64_le(r)?; // per channel, in 1-bit samples
    let block_size = read_u32_le(r)? as usize;
    let _reserved = read_u32_le(r)?;

    if channel_num == 0 || sample_rate == 0 || block_size == 0 {
        return Err("Invalid DSF audio parameters".to_string());
    }

    r.seek(SeekFrom::Start(dsd_chunk_size + fmt_size))
        .map_err(|e| e.to_string())?;

    // data chunk
    r.read_exact(&mut tag).map_err(|e| e.to_string())?;
    if &tag != b"data" {
        return Err("Missing DSF data chunk".to_string());
    }
    let data_chunk_size = read_u64_le(r)?;
    let data_offset = r.stream_position().map_err(|e| e.to_string())?;
    let data_size = data_chunk_size.saturating_sub(12);
    let total_bytes_per_ch = sample_count / 8;
    let duration_ms = ((sample_count as u128) * 1000 / (sample_rate as u128)) as u64;

    Ok(DsdInfo {
        container: DsdContainer::Dsf,
        dsd_sample_rate: sample_rate,
        dop_pcm_rate: sample_rate / 16,
        channels: channel_num,
        total_sample_bytes_per_ch: total_bytes_per_ch,
        duration_ms,
        data_offset,
        data_size,
        block_size_per_ch: block_size,
        lsb_first: bits_per_sample == 1,
    })
}

fn parse_dff_header<R: Read + Seek>(r: &mut R) -> Result<DsdInfo, String> {
    let mut tag = [0u8; 4];
    r.read_exact(&mut tag).map_err(|e| e.to_string())?;
    if &tag != b"FRM8" {
        return Err("Invalid DFF FRM8 magic".to_string());
    }
    let frm8_size = read_u64_be(r)?;
    r.read_exact(&mut tag).map_err(|e| e.to_string())?;
    if &tag != b"DSD " {
        return Err("FRM8 form type is not DSD ".to_string());
    }

    let end_pos = 12 + frm8_size;
    let mut sample_rate = 0u32;
    let mut channels = 0u16;
    let mut data_offset = 0u64;
    let mut data_size = 0u64;

    while r.stream_position().map_err(|e| e.to_string())? + 12 <= end_pos {
        let mut cid = [0u8; 4];
        r.read_exact(&mut cid).map_err(|e| e.to_string())?;
        let csize = read_u64_be(r)?;
        let cstart = r.stream_position().map_err(|e| e.to_string())?;

        match &cid {
            b"PROP" => {
                let mut prop_type = [0u8; 4];
                r.read_exact(&mut prop_type).map_err(|e| e.to_string())?;
                if &prop_type == b"SND " {
                    let prop_end = cstart + csize;
                    while r.stream_position().map_err(|e| e.to_string())? + 12 <= prop_end {
                        let mut sid = [0u8; 4];
                        r.read_exact(&mut sid).map_err(|e| e.to_string())?;
                        let ssize = read_u64_be(r)?;
                        let sstart = r.stream_position().map_err(|e| e.to_string())?;
                        match &sid {
                            b"FS  " if ssize >= 4 => {
                                sample_rate = read_u32_be(r)?;
                            }
                            b"CHNL" if ssize >= 2 => {
                                channels = read_u16_be(r)?;
                            }
                            _ => {}
                        }
                        let next_s = sstart + ssize + (ssize & 1);
                        r.seek(SeekFrom::Start(next_s)).map_err(|e| e.to_string())?;
                    }
                }
            }
            b"DSD " => {
                data_offset = cstart;
                data_size = csize;
            }
            _ => {}
        }

        let next_c = cstart + csize + (csize & 1);
        r.seek(SeekFrom::Start(next_c)).map_err(|e| e.to_string())?;
    }

    if sample_rate == 0 || channels == 0 || data_size == 0 {
        return Err("Incomplete DFF metadata or missing DSD data chunk".to_string());
    }

    let total_bytes_per_ch = data_size / (channels as u64);
    let total_bits_per_ch = total_bytes_per_ch * 8;
    let duration_ms = ((total_bits_per_ch as u128) * 1000 / (sample_rate as u128)) as u64;

    Ok(DsdInfo {
        container: DsdContainer::Dff,
        dsd_sample_rate: sample_rate,
        dop_pcm_rate: sample_rate / 16,
        channels,
        total_sample_bytes_per_ch: total_bytes_per_ch,
        duration_ms,
        data_offset,
        data_size,
        block_size_per_ch: 1,
        lsb_first: false, // DFF is always MSB-first
    })
}

/// Stateful reader yielding MSB-first interleaved DSD bytes (one byte per channel per slot).
pub struct DsdReader<R: Read + Seek> {
    reader: R,
    pub info: DsdInfo,
    byte_pos_per_ch: u64,
    // Internal scratch for DSF block de-interleaving
    dsf_block_buf: Vec<u8>,
    dsf_block_offset: usize,
    dsf_block_valid: usize,
}

impl<R: Read + Seek> DsdReader<R> {
    pub fn open(mut reader: R) -> Result<Self, String> {
        let info = probe_dsd(&mut reader)?;
        reader
            .seek(SeekFrom::Start(info.data_offset))
            .map_err(|e| e.to_string())?;
        Ok(Self {
            reader,
            info,
            byte_pos_per_ch: 0,
            dsf_block_buf: Vec::new(),
            dsf_block_offset: 0,
            dsf_block_valid: 0,
        })
    }

    pub fn seek_ms(&mut self, ms: u64) -> Result<(), String> {
        let clamped_ms = ms.min(self.info.duration_ms);
        let bit_pos = ((clamped_ms as u128) * (self.info.dsd_sample_rate as u128) / 1000) as u64;
        let byte_pos = ((bit_pos / 8) & !3).min(self.info.total_sample_bytes_per_ch);
        let ch = self.info.channels as u64;

        match self.info.container {
            DsdContainer::Dsf => {
                let blk = self.info.block_size_per_ch as u64;
                let block_idx = byte_pos / blk;
                let in_block = (byte_pos % blk) as usize;
                let seek_off = self.info.data_offset + block_idx * blk * ch;
                self.reader
                    .seek(SeekFrom::Start(seek_off))
                    .map_err(|e| e.to_string())?;
                self.byte_pos_per_ch = byte_pos;
                self.dsf_block_buf.clear();
                self.dsf_block_offset = 0;
                self.dsf_block_valid = 0;
                if in_block > 0 {
                    self.refill_dsf_block()?;
                    self.dsf_block_offset = in_block.min(self.dsf_block_valid);
                }
            }
            DsdContainer::Dff => {
                let seek_off = self.info.data_offset + byte_pos * ch;
                self.reader
                    .seek(SeekFrom::Start(seek_off))
                    .map_err(|e| e.to_string())?;
                self.byte_pos_per_ch = byte_pos;
            }
        }
        Ok(())
    }

    fn refill_dsf_block(&mut self) -> Result<bool, String> {
        let ch = self.info.channels as usize;
        let blk = self.info.block_size_per_ch;
        let needed = blk * ch;
        if self.dsf_block_buf.len() != needed {
            self.dsf_block_buf.resize(needed, 0);
        }
        let mut read_total = 0;
        while read_total < needed {
            let n = self
                .reader
                .read(&mut self.dsf_block_buf[read_total..])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            read_total += n;
        }
        if read_total == 0 {
            self.dsf_block_offset = 0;
            self.dsf_block_valid = 0;
            return Ok(false);
        }
        if read_total < needed {
            self.dsf_block_buf[read_total..].fill(0x69);
        }
        self.dsf_block_offset = 0;
        self.dsf_block_valid = read_total / ch;
        Ok(self.dsf_block_valid > 0)
    }

    /// Reads up to `max_frames` interleaved MSB-first DSD byte-frames (`channels` bytes per frame).
    /// Returns the number of frames written into `out`.
    pub fn read_interleaved_msb(&mut self, out: &mut [u8], max_frames: usize) -> Result<usize, String> {
        let ch = self.info.channels as usize;
        let remaining = self
            .info
            .total_sample_bytes_per_ch
            .saturating_sub(self.byte_pos_per_ch) as usize;
        let target = max_frames.min(remaining).min(out.len() / ch);
        if target == 0 {
            return Ok(0);
        }

        match self.info.container {
            DsdContainer::Dsf => {
                let blk = self.info.block_size_per_ch;
                let mut written = 0;
                while written < target {
                    if self.dsf_block_offset >= self.dsf_block_valid && !self.refill_dsf_block()? {
                        break;
                    }
                    let take = (self.dsf_block_valid - self.dsf_block_offset).min(target - written);
                    for i in 0..take {
                        let bi = self.dsf_block_offset + i;
                        let dst = (written + i) * ch;
                        for c in 0..ch {
                            let raw = self.dsf_block_buf[c * blk + bi];
                            out[dst + c] = if self.info.lsb_first {
                                reverse_bits(raw)
                            } else {
                                raw
                            };
                        }
                    }
                    self.dsf_block_offset += take;
                    written += take;
                }
                self.byte_pos_per_ch += written as u64;
                Ok(written)
            }
            DsdContainer::Dff => {
                let want_bytes = target * ch;
                let mut read_total = 0usize;
                while read_total < want_bytes {
                    let n = self
                        .reader
                        .read(&mut out[read_total..want_bytes])
                        .map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    read_total += n;
                    if read_total > 0 && read_total % ch == 0 {
                        break;
                    }
                }
                let frames = read_total / ch;
                self.byte_pos_per_ch += frames as u64;
                Ok(frames)
            }
        }
    }
}

/// Real-time 1-bit DSD (DSD64/128/256) to 64-bit float PCM low-pass FIR decimator.
///
/// Uses a precomputed 8-bit byte-wise lookup table for a linear-phase Blackman-Harris
/// windowed-sinc low-pass filter (~20 kHz passband) scaled to -6 dB SACD headroom
/// (`DC gain = 0.5`) so high-level DSD tracks never clip when converted to PCM.
pub struct DsdToPcmDecoder {
    channels: usize,
    decim_bytes: usize,
    output_rate: u32,
    num_byte_taps: usize,
    luts: Vec<[f64; 256]>,
    hist: Vec<Vec<u8>>,
    hist_pos: usize,
    byte_accum: usize,
}

impl DsdToPcmDecoder {
    pub fn new(dsd_sample_rate: u32, channels: usize, target_pcm_rate: u32) -> Self {
        let ch = channels.max(1);
        let dsd_byte_rate = (dsd_sample_rate.max(2_822_400) / 8).max(1);
        let desired_pcm = if target_pcm_rate > 0 && target_pcm_rate <= 48_000 {
            44_100u32
        } else {
            88_200u32
        };
        let decim_bytes = (dsd_byte_rate / desired_pcm).max(1) as usize;
        let output_rate = (dsd_byte_rate / decim_bytes as u32).max(1);

        // Keep FIR length proportional to byte decimation for crisp stopband rejection
        // across DSD64 (decim=4 or 8), DSD128 (8 or 16), and DSD256 (16 or 32).
        let num_byte_taps = (decim_bytes * 8).clamp(32, 256);
        let total_bit_taps = num_byte_taps * 8;
        let fc_norm = (20_000.0_f64 / (dsd_sample_rate.max(1) as f64)).min(0.45 / (decim_bytes as f64 * 8.0));
        let center = (total_bit_taps - 1) as f64 * 0.5;
        let mut coeffs = Vec::with_capacity(total_bit_taps);
        let mut sum = 0.0f64;

        for i in 0..total_bit_taps {
            let x = i as f64 - center;
            let sinc = if x.abs() < 1e-12 {
                2.0 * fc_norm
            } else {
                let arg = 2.0 * std::f64::consts::PI * fc_norm * x;
                arg.sin() / (std::f64::consts::PI * x)
            };
            let t = i as f64 / (total_bit_taps - 1).max(1) as f64;
            let p = 2.0 * std::f64::consts::PI * t;
            // Blackman-Harris 4-term window
            let w = 0.35875 - 0.48829 * p.cos() + 0.14128 * (2.0 * p).cos() - 0.01168 * (3.0 * p).cos();
            let c = sinc * w;
            coeffs.push(c);
            sum += c;
        }

        // Normalize to -6 dB SACD headroom (0.5 linear).
        let scale = if sum.abs() > 1e-12 { 0.5 / sum } else { 0.5 };
        for c in &mut coeffs {
            *c *= scale;
        }

        let mut luts = Vec::with_capacity(num_byte_taps);
        for bt in 0..num_byte_taps {
            let mut lut = [0.0f64; 256];
            let base = bt * 8;
            for (byte_val, slot) in lut.iter_mut().enumerate() {
                let mut acc = 0.0f64;
                for bit in 0..8usize {
                    // MSB-first DSD stream: bit 7 is oldest sample within the byte.
                    let sign = if ((byte_val >> (7 - bit)) & 1) != 0 {
                        1.0
                    } else {
                        -1.0
                    };
                    acc += sign * coeffs[base + bit];
                }
                *slot = acc;
            }
            luts.push(lut);
        }

        Self {
            channels: ch,
            decim_bytes,
            output_rate,
            num_byte_taps,
            luts,
            hist: vec![vec![0x69u8; num_byte_taps]; ch],
            hist_pos: 0,
            byte_accum: 0,
        }
    }

    pub fn output_sample_rate(&self) -> u32 {
        self.output_rate
    }

    pub fn reset(&mut self) {
        for ch_hist in &mut self.hist {
            ch_hist.fill(0x69);
        }
        self.hist_pos = 0;
        self.byte_accum = 0;
    }

    /// Converts interleaved MSB-first DSD byte frames into interleaved `f64` PCM frames.
    pub fn decode_interleaved(&mut self, dsd_msb: &[u8]) -> Vec<f64> {
        let ch = self.channels;
        let in_frames = dsd_msb.len() / ch;
        let est_out = (in_frames / self.decim_bytes) + 1;
        let mut out = Vec::with_capacity(est_out * ch);
        let nt = self.num_byte_taps;

        for f in 0..in_frames {
            let base = f * ch;
            for c in 0..ch {
                self.hist[c][self.hist_pos] = dsd_msb[base + c];
            }
            self.hist_pos = (self.hist_pos + 1) % nt;
            self.byte_accum += 1;

            if self.byte_accum >= self.decim_bytes {
                self.byte_accum = 0;
                for c in 0..ch {
                    let ch_hist = &self.hist[c];
                    let mut sum = 0.0f64;
                    let mut idx = self.hist_pos;
                    for lut in &self.luts {
                        let b = ch_hist[idx];
                        sum += lut[b as usize];
                        idx += 1;
                        if idx == nt {
                            idx = 0;
                        }
                    }
                    out.push(sum.clamp(-1.0, 1.0));
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn build_minimal_dsf(l_byte: u8, r_byte: u8, block_size: usize) -> Vec<u8> {
        let mut buf = Vec::new();
        let data_payload = (block_size * 2) as u64;
        let data_chunk_size = 12 + data_payload;
        let total = 28 + 52 + data_chunk_size;

        // DSD chunk (28 bytes)
        buf.extend_from_slice(b"DSD ");
        buf.extend_from_slice(&28u64.to_le_bytes());
        buf.extend_from_slice(&total.to_le_bytes());
        buf.extend_from_slice(&0u64.to_le_bytes());

        // fmt chunk (52 bytes)
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&52u64.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes()); // version
        buf.extend_from_slice(&0u32.to_le_bytes()); // format id (DSD raw)
        buf.extend_from_slice(&2u32.to_le_bytes()); // stereo
        buf.extend_from_slice(&2u32.to_le_bytes()); // channels
        buf.extend_from_slice(&2_822_400u32.to_le_bytes()); // DSD64
        buf.extend_from_slice(&1u32.to_le_bytes()); // LSB first
        buf.extend_from_slice(&((block_size * 8) as u64).to_le_bytes()); // sample count per ch
        buf.extend_from_slice(&(block_size as u32).to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());

        // data chunk
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_chunk_size.to_le_bytes());
        buf.extend(std::iter::repeat(l_byte).take(block_size));
        buf.extend(std::iter::repeat(r_byte).take(block_size));
        buf
    }

    fn build_minimal_dff(interleaved: &[u8]) -> Vec<u8> {
        let mut prop_snd = Vec::new();
        prop_snd.extend_from_slice(b"SND ");
        // FS chunk
        prop_snd.extend_from_slice(b"FS  ");
        prop_snd.extend_from_slice(&4u64.to_be_bytes());
        prop_snd.extend_from_slice(&5_644_800u32.to_be_bytes()); // DSD128
        // CHNL chunk
        prop_snd.extend_from_slice(b"CHNL");
        prop_snd.extend_from_slice(&10u64.to_be_bytes());
        prop_snd.extend_from_slice(&2u16.to_be_bytes());
        prop_snd.extend_from_slice(b"SLFT");
        prop_snd.extend_from_slice(b"SRGT");

        let mut body = Vec::new();
        body.extend_from_slice(b"DSD ");
        body.extend_from_slice(b"PROP");
        body.extend_from_slice(&(prop_snd.len() as u64).to_be_bytes());
        body.extend_from_slice(&prop_snd);
        body.extend_from_slice(b"DSD ");
        body.extend_from_slice(&(interleaved.len() as u64).to_be_bytes());
        body.extend_from_slice(interleaved);

        let mut out = Vec::new();
        out.extend_from_slice(b"FRM8");
        out.extend_from_slice(&(body.len() as u64).to_be_bytes());
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn parses_and_deinterleaves_dsf_with_bit_reversal() {
        let dsf = build_minimal_dsf(0xB0, 0x05, 8);
        let mut reader = DsdReader::open(Cursor::new(dsf)).expect("open dsf");
        assert_eq!(reader.info.container, DsdContainer::Dsf);
        assert_eq!(reader.info.dsd_sample_rate, 2_822_400);
        assert_eq!(reader.info.dop_pcm_rate, 176_400);
        assert_eq!(reader.info.channels, 2);

        let mut out = [0u8; 8];
        let frames = reader.read_interleaved_msb(&mut out, 4).expect("read");
        assert_eq!(frames, 4);
        // 0xB0 reversed = 0x0D; 0x05 reversed = 0xA0
        assert_eq!(out, [0x0D, 0xA0, 0x0D, 0xA0, 0x0D, 0xA0, 0x0D, 0xA0]);
    }

    #[test]
    fn parses_and_reads_dff_msb_first() {
        let data = [0x69, 0x96, 0xAA, 0x55];
        let dff = build_minimal_dff(&data);
        let mut reader = DsdReader::open(Cursor::new(dff)).expect("open dff");
        assert_eq!(reader.info.container, DsdContainer::Dff);
        assert_eq!(reader.info.dsd_sample_rate, 5_644_800);
        assert_eq!(reader.info.dop_pcm_rate, 352_800);
        assert_eq!(reader.info.channels, 2);

        let mut out = [0u8; 4];
        let frames = reader.read_interleaved_msb(&mut out, 2).expect("read");
        assert_eq!(frames, 2);
        assert_eq!(out, data);
    }

    #[test]
    fn dsf_partial_tail_pads_with_dsd_silence_0x69() {
        // Build DSF with block_size=8, but truncate the underlying stream so the read returns
        // only 6 bytes (< 16 bytes needed for 2ch * 8). Remaining 10 bytes must be 0x69.
        let mut dsf = build_minimal_dsf(0xB0, 0x05, 8);
        let truncated_len = 28 + 52 + 12 + 6;
        dsf.truncate(truncated_len);
        let mut reader = DsdReader::open(Cursor::new(dsf)).expect("open partial dsf");
        let mut out = [0u8; 8];
        let frames = reader.read_interleaved_msb(&mut out, 3).expect("read");
        assert_eq!(frames, 3);
        assert_eq!(reader.dsf_block_buf.len(), 16);
        assert_eq!(reader.dsf_block_buf[6..], [0x69u8; 10]);
    }

    #[test]
    fn dsd_to_pcm_decoder_silence_and_tone_have_sacd_headroom() {
        for (rate, label) in [(2_822_400u32, "DSD64"), (5_644_800u32, "DSD128"), (11_289_600u32, "DSD256")] {
            let mut dec = DsdToPcmDecoder::new(rate, 2, 88_200);
            let silence = vec![0x69u8; 2048 * 2];
            let pcm_sil = dec.decode_interleaved(&silence);
            assert!(!pcm_sil.is_empty(), "{label} produced no PCM");
            let tail_max = pcm_sil[pcm_sil.len() / 2..]
                .iter()
                .copied()
                .map(f64::abs)
                .fold(0.0f64, f64::max);
            assert!(tail_max < 0.05, "{label} silence tail too loud: {tail_max}");

            // All-ones (+1 DC) must settle near +0.5 (-6 dB SACD headroom), never +1.0.
            dec.reset();
            let full_pos = vec![0xFFu8; 4096 * 2];
            let pcm_dc = dec.decode_interleaved(&full_pos);
            let last_l = pcm_dc[pcm_dc.len() - 2];
            assert!(
                (last_l - 0.5).abs() < 0.02,
                "{label} DC gain expected ~0.5 (-6 dB), got {last_l}"
            );
        }
    }

    #[test]
    fn seek_ms_aligns_byte_position_to_4_bytes() {
        let dsf = build_minimal_dsf(0xAA, 0x55, 64);
        let mut reader = DsdReader::open(Cursor::new(dsf)).expect("open dsf");
        // Choose seek positions that produce non-multiple-of-4 raw byte offsets
        for ms in [1u64, 3, 5, 7, 11, 13] {
            let mut r = DsdReader::open(Cursor::new(build_minimal_dsf(0xAA, 0x55, 4096))).unwrap();
            r.info.dsd_sample_rate = 2_822_400;
            r.info.duration_ms = 200;
            r.seek_ms(ms).expect("seek");
            assert_eq!(
                r.byte_pos_per_ch % 4,
                0,
                "ms={ms} produced unaligned byte_pos_per_ch={}",
                r.byte_pos_per_ch
            );
        }
        // Also verify seeking to 0 works cleanly on the small DSF fixture
        reader.seek_ms(0).expect("seek 0");
        assert_eq!(reader.byte_pos_per_ch, 0);
    }
}
