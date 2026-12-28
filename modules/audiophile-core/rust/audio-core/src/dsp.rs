//! 64-bit float (`f64`) audiophile DSP pipeline:
//! - True Bit-Perfect bypass (100% DSP bypassed, bit-for-bit untouched)
//! - Cascaded RBJ Biquad IIR Parametric EQ (Direct Form II Transposed, `f64`)
//! - AutoEQ / EqualizerAPO text preset parser
//! - ReplayGain + Preamp
//! - Channel Balance (L/R)
//! - DoP (DSD over PCM) 24-bit packer with alternating `0x05` / `0xFA` markers
//! - 440 Hz pure sine wave test tone generator

use std::f64::consts::PI;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterType {
    Peaking,
    LowShelf,
    HighShelf,
    LowPass,
    HighPass,
    BandPass,
    Notch,
    AllPass,
}

impl FilterType {
    pub fn from_apo_code(code: &str) -> Option<Self> {
        match code.to_ascii_uppercase().as_str() {
            "PK" | "PEAKING" => Some(FilterType::Peaking),
            "LSC" | "LS" | "LOWSHELF" => Some(FilterType::LowShelf),
            "HSC" | "HS" | "HIGHSHELF" => Some(FilterType::HighShelf),
            "LP" | "LPQ" | "LOWPASS" => Some(FilterType::LowPass),
            "HP" | "HPQ" | "HIGHPASS" => Some(FilterType::HighPass),
            "BP" | "BANDPASS" => Some(FilterType::BandPass),
            "NO" | "NOTCH" => Some(FilterType::Notch),
            "AP" | "ALLPASS" => Some(FilterType::AllPass),
            _ => None,
        }
    }

    pub fn to_apo_code(&self) -> &'static str {
        match self {
            FilterType::Peaking => "PK",
            FilterType::LowShelf => "LSC",
            FilterType::HighShelf => "HSC",
            FilterType::LowPass => "LP",
            FilterType::HighPass => "HP",
            FilterType::BandPass => "BP",
            FilterType::Notch => "NO",
            FilterType::AllPass => "AP",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PeqFilterSpec {
    pub enabled: bool,
    pub filter_type: FilterType,
    pub freq_hz: f64,
    pub gain_db: f64,
    pub q: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PeqPreset {
    pub preamp_db: f64,
    pub filters: Vec<PeqFilterSpec>,
}

/// Parses EqualizerAPO / AutoEQ parametric EQ preset text.
///
/// Supported directives:
/// - `Preamp: -6.2 dB`
/// - `Filter 1: ON PK Fc 105 Hz Gain 3.1 dB Q 0.70`
/// - `Filter 2: ON LSC Fc 105 Hz Gain 2.5 dB Q 0.71`
/// - `Filter 3: OFF HSC Fc 10000 Hz Gain -1.5 dB Q 0.70`
/// - Comments starting with `#` and blank lines are ignored.
pub fn parse_autoeq_preset(text: &str) -> Result<PeqPreset, String> {
    let mut preamp_db = 0.0f64;
    let mut filters = Vec::new();

    for (line_idx, raw_line) in text.lines().enumerate() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }

        if let Some(rest) = strip_prefix_ci(line, "preamp:") {
            let token = rest
                .split_whitespace()
                .next()
                .ok_or_else(|| format!("Line {}: missing Preamp value", line_idx + 1))?;
            preamp_db = token
                .parse::<f64>()
                .map_err(|_| format!("Line {}: invalid Preamp value '{}'", line_idx + 1, token))?;
            continue;
        }

        if line.to_ascii_lowercase().starts_with("filter") {
            let after_colon = line
                .split_once(':')
                .map(|(_, rhs)| rhs.trim())
                .ok_or_else(|| format!("Line {}: missing ':' in filter directive", line_idx + 1))?;
            let tokens: Vec<&str> = after_colon.split_whitespace().collect();
            if tokens.len() < 4 {
                return Err(format!("Line {}: incomplete filter definition", line_idx + 1));
            }
            let enabled = match tokens[0].to_ascii_uppercase().as_str() {
                "ON" => true,
                "OFF" => false,
                other => {
                    return Err(format!(
                        "Line {}: expected ON or OFF, got '{}'",
                        line_idx + 1,
                        other
                    ))
                }
            };
            let filter_type = FilterType::from_apo_code(tokens[1]).ok_or_else(|| {
                format!(
                    "Line {}: unsupported filter type '{}'",
                    line_idx + 1,
                    tokens[1]
                )
            })?;

            let mut freq_hz: Option<f64> = None;
            let mut gain_db = 0.0f64;
            let mut q = 0.7071f64;

            let mut i = 2usize;
            while i < tokens.len() {
                match tokens[i].to_ascii_lowercase().as_str() {
                    "fc" => {
                        if let Some(v) = tokens.get(i + 1) {
                            freq_hz = Some(v.parse::<f64>().map_err(|_| {
                                format!("Line {}: invalid Fc '{}'", line_idx + 1, v)
                            })?);
                            i += 2;
                            continue;
                        }
                    }
                    "gain" => {
                        if let Some(v) = tokens.get(i + 1) {
                            gain_db = v.parse::<f64>().map_err(|_| {
                                format!("Line {}: invalid Gain '{}'", line_idx + 1, v)
                            })?;
                            i += 2;
                            continue;
                        }
                    }
                    "q" => {
                        if let Some(v) = tokens.get(i + 1) {
                            q = v.parse::<f64>().map_err(|_| {
                                format!("Line {}: invalid Q '{}'", line_idx + 1, v)
                            })?;
                            i += 2;
                            continue;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }

            let freq = freq_hz
                .ok_or_else(|| format!("Line {}: missing Fc frequency", line_idx + 1))?;
            if freq <= 0.0 || q <= 0.0 {
                return Err(format!(
                    "Line {}: Fc and Q must be positive",
                    line_idx + 1
                ));
            }

            filters.push(PeqFilterSpec {
                enabled,
                filter_type,
                freq_hz: freq,
                gain_db,
                q,
            });
        }
    }

    if filters.is_empty() && preamp_db == 0.0 {
        return Err("No valid Preamp or Filter lines found in preset".to_string());
    }

    Ok(PeqPreset { preamp_db, filters })
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

/// 64-bit float Direct Form II Transposed Biquad IIR filter (RBJ Audio EQ Cookbook).
#[derive(Debug, Clone)]
pub struct BiquadFilter {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: Vec<f64>,
    z2: Vec<f64>,
}

impl BiquadFilter {
    pub fn from_spec(spec: &PeqFilterSpec, sample_rate: f64, channels: usize) -> Self {
        let nyquist = sample_rate * 0.495;
        let fc = spec.freq_hz.clamp(1.0, nyquist.max(10.0));
        let q = spec.q.clamp(0.05, 50.0);
        let a = 10.0_f64.powf(spec.gain_db / 40.0);
        let w0 = 2.0 * PI * fc / sample_rate.max(1.0);
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / (2.0 * q);

        let (b0, b1, b2, a0, a1, a2) = match spec.filter_type {
            FilterType::Peaking => (
                1.0 + alpha * a,
                -2.0 * cos_w0,
                1.0 - alpha * a,
                1.0 + alpha / a,
                -2.0 * cos_w0,
                1.0 - alpha / a,
            ),
            FilterType::LowShelf => {
                let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0),
                    a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha),
                    (a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0),
                    (a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha,
                )
            }
            FilterType::HighShelf => {
                let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0),
                    a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha),
                    (a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos_w0),
                    (a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha,
                )
            }
            FilterType::LowPass => (
                (1.0 - cos_w0) * 0.5,
                1.0 - cos_w0,
                (1.0 - cos_w0) * 0.5,
                1.0 + alpha,
                -2.0 * cos_w0,
                1.0 - alpha,
            ),
            FilterType::HighPass => (
                (1.0 + cos_w0) * 0.5,
                -(1.0 + cos_w0),
                (1.0 + cos_w0) * 0.5,
                1.0 + alpha,
                -2.0 * cos_w0,
                1.0 - alpha,
            ),
            FilterType::BandPass => (
                alpha,
                0.0,
                -alpha,
                1.0 + alpha,
                -2.0 * cos_w0,
                1.0 - alpha,
            ),
            FilterType::Notch => (
                1.0,
                -2.0 * cos_w0,
                1.0,
                1.0 + alpha,
                -2.0 * cos_w0,
                1.0 - alpha,
            ),
            FilterType::AllPass => (
                1.0 - alpha,
                -2.0 * cos_w0,
                1.0 + alpha,
                1.0 + alpha,
                -2.0 * cos_w0,
                1.0 - alpha,
            ),
        };

        let inv_a0 = 1.0 / a0;
        Self {
            b0: b0 * inv_a0,
            b1: b1 * inv_a0,
            b2: b2 * inv_a0,
            a1: a1 * inv_a0,
            a2: a2 * inv_a0,
            z1: vec![0.0; channels.max(1)],
            z2: vec![0.0; channels.max(1)],
        }
    }

    #[inline]
    pub fn process_sample(&mut self, ch: usize, x: f64) -> f64 {
        let y = self.b0 * x + self.z1[ch];
        self.z1[ch] = self.b1 * x - self.a1 * y + self.z2[ch];
        self.z2[ch] = self.b2 * x - self.a2 * y;
        y
    }

    pub fn reset(&mut self) {
        self.z1.fill(0.0);
        self.z2.fill(0.0);
    }
}

#[inline]
pub fn db_to_linear(db: f64) -> f64 {
    10.0_f64.powf(db / 20.0)
}

#[derive(Debug, Clone)]
pub struct DspConfig {
    pub bit_perfect: bool,
    pub peq_enabled: bool,
    pub peq_preamp_db: f64,
    pub peq_filters: Vec<PeqFilterSpec>,
    pub replay_gain_db: f64,
    pub replay_gain_preamp_db: f64,
    /// -1.0 = full left, 0.0 = center, +1.0 = full right
    pub channel_balance: f64,
}

impl Default for DspConfig {
    fn default() -> Self {
        Self {
            bit_perfect: true,
            peq_enabled: false,
            peq_preamp_db: 0.0,
            peq_filters: Vec::new(),
            replay_gain_db: 0.0,
            replay_gain_preamp_db: 0.0,
            channel_balance: 0.0,
        }
    }
}

pub struct DspPipeline {
    config: DspConfig,
    sample_rate: f64,
    channels: usize,
    biquads: Vec<BiquadFilter>,
    preamp_linear: f64,
    rg_linear: f64,
    gain_left: f64,
    gain_right: f64,
}

impl DspPipeline {
    pub fn new(config: DspConfig, sample_rate: u32, channels: usize) -> Self {
        let mut p = Self {
            config,
            sample_rate: sample_rate.max(1) as f64,
            channels: channels.max(1),
            biquads: Vec::new(),
            preamp_linear: 1.0,
            rg_linear: 1.0,
            gain_left: 1.0,
            gain_right: 1.0,
        };
        p.rebuild();
        p
    }

    pub fn update_config(&mut self, config: DspConfig) {
        self.config = config;
        self.rebuild();
    }

    pub fn set_format(&mut self, sample_rate: u32, channels: usize) {
        let sr = sample_rate.max(1) as f64;
        let ch = channels.max(1);
        if (self.sample_rate - sr).abs() > 0.5 || self.channels != ch {
            self.sample_rate = sr;
            self.channels = ch;
            self.rebuild();
        }
    }

    pub fn is_bit_perfect(&self) -> bool {
        self.config.bit_perfect
    }

    pub fn active_filter_count(&self) -> usize {
        if self.config.bit_perfect || !self.config.peq_enabled {
            0
        } else {
            self.biquads.len()
        }
    }

    fn rebuild(&mut self) {
        self.biquads.clear();
        if self.config.peq_enabled {
            for spec in &self.config.peq_filters {
                if spec.enabled {
                    self.biquads
                        .push(BiquadFilter::from_spec(spec, self.sample_rate, self.channels));
                }
            }
            self.preamp_linear = db_to_linear(self.config.peq_preamp_db);
        } else {
            self.preamp_linear = 1.0;
        }
        self.rg_linear = db_to_linear(self.config.replay_gain_db + self.config.replay_gain_preamp_db);
        let bal = self.config.channel_balance.clamp(-1.0, 1.0);
        self.gain_left = if bal > 0.0 { 1.0 - bal } else { 1.0 };
        self.gain_right = if bal < 0.0 { 1.0 + bal } else { 1.0 };
    }

    pub fn reset(&mut self) {
        for bq in &mut self.biquads {
            bq.reset();
        }
    }

    /// Processes interleaved `f64` samples in place.
    /// When `bit_perfect == true`, returns immediately without touching a single bit.
    pub fn process_interleaved_f64(&mut self, samples: &mut [f64]) {
        if self.config.bit_perfect {
            return;
        }
        let ch_count = self.channels;
        let combined_gain = self.preamp_linear * self.rg_linear;

        for frame in samples.chunks_exact_mut(ch_count) {
            for (ch, s) in frame.iter_mut().enumerate() {
                let mut v = *s * combined_gain;
                if self.config.peq_enabled {
                    for bq in &mut self.biquads {
                        v = bq.process_sample(ch, v);
                    }
                }
                if ch_count >= 2 {
                    if ch == 0 {
                        v *= self.gain_left;
                    } else if ch == 1 {
                        v *= self.gain_right;
                    }
                }
                // Soft clip prevention clamp to [-1.0, 1.0]
                *s = v.clamp(-1.0, 1.0);
            }
        }
    }

    /// Byte-level Bit-Perfect check: returns `true` if raw bytes must pass completely unmodified.
    pub fn should_bypass_raw(&self) -> bool {
        self.config.bit_perfect
    }
}

/// DoP (DSD over PCM) packer: encapsulates 16 bits of DSD per channel inside 24-bit PCM samples
/// using alternating `0x05` / `0xFA` markers in the MSB byte (DSD v1.1 standard).
#[derive(Debug, Clone)]
pub struct DopPacker {
    channels: usize,
    marker_toggle: bool,
}

impl DopPacker {
    pub fn new(channels: usize) -> Self {
        Self {
            channels: channels.max(1),
            marker_toggle: false,
        }
    }

    pub fn reset(&mut self) {
        self.marker_toggle = false;
    }

    /// Packs interleaved MSB-first DSD bytes (`2 * channels` bytes per DoP frame) into
    /// signed 32-bit PCM words carrying the 24-bit DoP sample in bits [23:0] (or shifted left 8
    /// if `left_align_32` is true for 32-bit USB slots).
    pub fn pack_frames(
        &mut self,
        dsd_interleaved: &[u8],
        out_i32: &mut Vec<i32>,
        left_align_32: bool,
    ) -> usize {
        let ch = self.channels;
        let bytes_per_dop_frame = ch * 2;
        let dop_frames = dsd_interleaved.len() / bytes_per_dop_frame;
        out_i32.clear();
        out_i32.reserve(dop_frames * ch);

        for f in 0..dop_frames {
            let marker: u32 = if self.marker_toggle { 0xFA } else { 0x05 };
            self.marker_toggle = !self.marker_toggle;
            let base = f * bytes_per_dop_frame;
            for c in 0..ch {
                let dsd_msb = dsd_interleaved[base + c] as u32;
                let dsd_lsb = dsd_interleaved[base + ch + c] as u32;
                let dop24 = (marker << 16) | (dsd_msb << 8) | dsd_lsb;
                let sample = if left_align_32 {
                    (dop24 << 8) as i32
                } else {
                    // Sign-extend 24-bit value if needed (note: 0x05/0xFA MSB are positive/negative)
                    let shifted = (dop24 << 8) as i32;
                    shifted >> 8
                };
                out_i32.push(sample);
            }
        }
        dop_frames
    }
}

/// 440 Hz pure sine wave test tone generator (in `f64`, safe -12 dBFS level).
#[derive(Debug, Clone)]
pub struct SineTestTone {
    freq_hz: f64,
    sample_rate: f64,
    amplitude: f64,
    phase: f64,
}

impl SineTestTone {
    pub fn new(freq_hz: f64, sample_rate: u32, dbfs: f64) -> Self {
        Self {
            freq_hz,
            sample_rate: sample_rate.max(1) as f64,
            amplitude: db_to_linear(dbfs).clamp(0.0, 0.9),
            phase: 0.0,
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: u32) {
        self.sample_rate = sample_rate.max(1) as f64;
    }

    pub fn fill_interleaved_f64(&mut self, out: &mut [f64], channels: usize) {
        let ch = channels.max(1);
        let inc = 2.0 * PI * self.freq_hz / self.sample_rate;
        for frame in out.chunks_exact_mut(ch) {
            let v = (self.phase).sin() * self.amplitude;
            self.phase = (self.phase + inc) % (2.0 * PI);
            for s in frame.iter_mut() {
                *s = v;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_autoeq_equalizerapo_preset() {
        let text = r#"
            # AutoEQ preset for IEM
            Preamp: -6.2 dB
            Filter 1: ON LSC Fc 105 Hz Gain 3.8 dB Q 0.70
            Filter 2: ON PK Fc 250 Hz Gain -1.5 dB Q 1.20
            Filter 3: OFF PK Fc 1000 Hz Gain 5.0 dB Q 2.00
            Filter 4: ON HSC Fc 10000 Hz Gain -2.1 dB Q 0.71
            Filter 5: ON LP Fc 18000 Hz Gain 0.0 dB Q 0.707
        "#;
        let preset = parse_autoeq_preset(text).expect("parse autoeq");
        assert!((preset.preamp_db - (-6.2)).abs() < 1e-9);
        assert_eq!(preset.filters.len(), 5);
        assert_eq!(preset.filters[0].filter_type, FilterType::LowShelf);
        assert!(preset.filters[0].enabled);
        assert!(!preset.filters[2].enabled);
        assert_eq!(preset.filters[3].filter_type, FilterType::HighShelf);
        assert_eq!(preset.filters[4].filter_type, FilterType::LowPass);
    }

    #[test]
    fn rejects_empty_or_malformed_preset() {
        assert!(parse_autoeq_preset("# only comment\n\n").is_err());
        assert!(parse_autoeq_preset("Filter 1: ON XYZ Fc 100 Hz Gain 1 dB Q 1").is_err());
    }

    #[test]
    fn bit_perfect_is_exact_identity() {
        let cfg = DspConfig {
            bit_perfect: true,
            peq_enabled: true,
            peq_preamp_db: -12.0,
            peq_filters: vec![PeqFilterSpec {
                enabled: true,
                filter_type: FilterType::Peaking,
                freq_hz: 1000.0,
                gain_db: 9.0,
                q: 1.0,
            }],
            replay_gain_db: -6.0,
            replay_gain_preamp_db: -3.0,
            channel_balance: 0.75,
        };
        let mut dsp = DspPipeline::new(cfg, 48_000, 2);
        let original = vec![0.123456789, -0.987654321, 0.5, -0.25, 0.0, 0.75];
        let mut buf = original.clone();
        dsp.process_interleaved_f64(&mut buf);
        for (a, b) in original.iter().zip(buf.iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        assert_eq!(dsp.active_filter_count(), 0);
    }

    #[test]
    fn peq_and_balance_and_replaygain_apply_when_not_bit_perfect() {
        let cfg = DspConfig {
            bit_perfect: false,
            peq_enabled: true,
            peq_preamp_db: -6.0,
            peq_filters: vec![PeqFilterSpec {
                enabled: true,
                filter_type: FilterType::Peaking,
                freq_hz: 1000.0,
                gain_db: 6.0,
                q: 1.0,
            }],
            replay_gain_db: 0.0,
            replay_gain_preamp_db: 0.0,
            channel_balance: 0.5, // Left attenuated to 0.5x, Right 1.0x
        };
        let mut dsp = DspPipeline::new(cfg, 48_000, 2);
        let mut buf = vec![0.5, 0.5, -0.5, -0.5, 0.25, 0.25];
        dsp.process_interleaved_f64(&mut buf);
        assert_eq!(dsp.active_filter_count(), 1);
        // Right channel amplitude should exceed left channel due to balance=+0.5
        assert!(buf[1].abs() > buf[0].abs());
    }

    #[test]
    fn dop_packer_alternates_0x05_and_0xfa_markers() {
        let mut packer = DopPacker::new(2);
        // 3 DoP stereo frames = 3 * 4 bytes
        let dsd = [
            0x11, 0x22, 0x33, 0x44, // frame 0: L=(11,33) R=(22,44)
            0x55, 0x66, 0x77, 0x88, // frame 1
            0x99, 0xAA, 0xBB, 0xCC, // frame 2
        ];
        let mut out = Vec::new();
        let n = packer.pack_frames(&dsd, &mut out, false);
        assert_eq!(n, 3);
        assert_eq!(out[0] as u32 & 0x00FF_FFFF, 0x0005_1133);
        assert_eq!(out[1] as u32 & 0x00FF_FFFF, 0x0005_2244);
        assert_eq!(out[2] as u32 & 0x00FF_FFFF, 0x00FA_5577);
        assert_eq!(out[3] as u32 & 0x00FF_FFFF, 0x00FA_6688);
        assert_eq!(out[4] as u32 & 0x00FF_FFFF, 0x0005_99BB);
        assert_eq!(out[5] as u32 & 0x00FF_FFFF, 0x0005_AACC);
    }

    #[test]
    fn sine_test_tone_generates_440hz_safe_level() {
        let mut tone = SineTestTone::new(440.0, 48_000, -12.0);
        let mut buf = vec![0.0; 48_000 * 2];
        tone.fill_interleaved_f64(&mut buf, 2);
        let peak = buf.iter().fold(0.0f64, |m, v| m.max(v.abs()));
        let expected_amp = db_to_linear(-12.0);
        assert!((peak - expected_amp).abs() < 0.01);
        // Count positive-going zero crossings on left channel over 1 second == 440
        let crossings = (1..48_000)
            .filter(|&i| buf[(i - 1) * 2] <= 0.0 && buf[i * 2] > 0.0)
            .count();
        assert!((439..=441).contains(&crossings), "crossings={crossings}");
    }
}
