//! 64-bit float (`f64`) audiophile DSP pipeline:
//! - True Bit-Perfect bypass (100% DSP bypassed, bit-for-bit untouched)
//! - Cascaded RBJ Biquad IIR Parametric EQ (Direct Form II Transposed, `f64`)
//! - AutoEQ / EqualizerAPO text preset parser
//! - ReplayGain + Preamp
//! - Channel Balance (L/R)
//! - DoP (DSD over PCM) 24-bit packer with alternating `0x05` / `0xFA` markers
//! - 440 Hz pure sine wave test tone generator

use std::collections::VecDeque;
use std::f64::consts::PI;

use crate::antipop::RelayDip;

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

/// 44.1 and 48 kHz are where RBJ peaking filters cramp toward Nyquist.
/// Standard RBJ LowShelf/HighShelf already hit exact gain at f0 and Nyquist
/// with 0.000 dB boost/cut reciprocity.
fn use_matched_biquad(sample_rate: f64, kind: FilterType) -> bool {
    let rate = sample_rate.round() as u32;
    matches!(rate, 44_100 | 48_000) && matches!(kind, FilterType::Peaking)
}

fn coeffs_stable(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64) -> bool {
    [b0, b1, b2, a1, a2].iter().all(|c| c.is_finite())
        && a2.abs() < 1.0
        && a1.abs() < 1.0 + a2
}

/// Vicanek (2016) matched second-order peaking EQ (preserves exact analog
/// gain at f0, exact bandwidth, exact analog Nyquist magnitude, and exact
/// boost/cut reciprocity by inverting the boost prototype for cuts).
/// `None` means fall back to the RBJ Audio EQ Cookbook.
fn vicanek_matched_peaking(
    fs: f64,
    f0: f64,
    q: f64,
    gain_db: f64,
) -> Option<(f64, f64, f64, f64, f64)> {
    if !fs.is_finite() || !f0.is_finite() || !q.is_finite() || !gain_db.is_finite() {
        return None;
    }
    if gain_db.abs() < 1e-6 {
        return None;
    }
    let w0 = 2.0 * PI * f0 / fs;
    if !(w0 > 0.0 && w0 < PI * 0.99) {
        return None;
    }
    let cut = gain_db < 0.0;
    let g = 10.0_f64.powf(gain_db.abs() / 20.0);
    if !g.is_finite() || g <= 1.0 {
        return None;
    }
    let q_eff = q.max(0.05);
    let sqrt_g = g.sqrt();
    let q_pole = q_eff * sqrt_g;
    let a = w0 / (2.0 * q_pole);
    if !a.is_finite() || a > 50.0 {
        return None;
    }
    let a2 = (-2.0 * a).exp();
    let inv_2qp = 1.0 / (2.0 * q_pole);
    let a1 = if inv_2qp <= 1.0 {
        -2.0 * (-a).exp() * (w0 * (1.0 - inv_2qp * inv_2qp).sqrt()).cos()
    } else {
        -2.0 * (-a).exp() * (w0 * (inv_2qp * inv_2qp - 1.0).sqrt()).cosh()
    };

    let phi1 = (0.5 * w0).sin().powi(2);
    let phi0 = 1.0 - phi1;
    let phi2 = 4.0 * phi0 * phi1;
    if phi2 <= 1e-18 {
        return None;
    }

    let cap_a0 = (1.0 + a1 + a2).powi(2);
    let cap_a1 = (1.0 - a1 + a2).powi(2);
    let cap_a2 = -4.0 * a2;

    let u = PI / w0;
    let u2 = (1.0 - u * u).powi(2);
    let num_nyq = u2 + (u * sqrt_g / q_eff).powi(2);
    let den_nyq = u2 + (u / (q_eff * sqrt_g)).powi(2);
    if !den_nyq.is_finite() || den_nyq <= 1e-18 {
        return None;
    }
    let g_nyq_sq = num_nyq / den_nyq;

    let cap_b0 = cap_a0;
    let cap_b1 = cap_a1 * g_nyq_sq;
    let a_w0 = cap_a0 * phi0 + cap_a1 * phi1 + cap_a2 * phi2;
    let cap_b2 = (g * g * a_w0 - cap_b0 * phi0 - cap_b1 * phi1) / phi2;

    if cap_b0 < 0.0 || cap_b1 < 0.0 {
        return None;
    }
    let sb0 = cap_b0.sqrt();
    let sb1 = cap_b1.sqrt();
    let w_sum = 0.5 * (sb0 + sb1);
    let mut b1 = 0.5 * (sb0 - sb1);
    let disc = w_sum * w_sum + cap_b2;
    if !disc.is_finite() || disc < 0.0 {
        return None;
    }
    let sd = disc.sqrt();
    let mut b0 = 0.5 * (w_sum + sd);
    let mut b2 = 0.5 * (w_sum - sd);
    let (mut na1, mut na2) = (a1, a2);

    if cut {
        if !b0.is_finite() || b0.abs() < 1e-18 {
            return None;
        }
        let inv = 1.0 / b0;
        let next_b0 = inv;
        let next_b1 = na1 * inv;
        let next_b2 = na2 * inv;
        let next_a1 = b1 * inv;
        let next_a2 = b2 * inv;
        b0 = next_b0;
        b1 = next_b1;
        b2 = next_b2;
        na1 = next_a1;
        na2 = next_a2;
    }

    if coeffs_stable(b0, b1, b2, na1, na2) {
        Some((b0, b1, b2, na1, na2))
    } else {
        None
    }
}

fn matched_biquad(
    kind: FilterType,
    fs: f64,
    f0: f64,
    q: f64,
    gain_db: f64,
) -> Option<(f64, f64, f64, f64, f64)> {
    match kind {
        FilterType::Peaking => vicanek_matched_peaking(fs, f0, q, gain_db),
        _ => None,
    }
}

/// Magnitude in dB of `H(e^jw) = (b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2)`.
pub fn biquad_magnitude_db(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64, omega: f64) -> f64 {
    let c1 = omega.cos();
    let s1 = omega.sin();
    let c2 = (2.0 * omega).cos();
    let s2 = (2.0 * omega).sin();
    let nr = b0 + b1 * c1 + b2 * c2;
    let ni = -(b1 * s1 + b2 * s2);
    let dr = 1.0 + a1 * c1 + a2 * c2;
    let di = -(a1 * s1 + a2 * s2);
    let mag = ((nr * nr + ni * ni) / (dr * dr + di * di)).sqrt();
    if mag > 0.0 && mag.is_finite() {
        20.0 * mag.log10()
    } else {
        -120.0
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

#[inline]
fn finite_or(v: f64, fallback: f64) -> f64 {
    if v.is_finite() { v } else { fallback }
}

impl BiquadFilter {
    fn compute_coeffs(spec: &PeqFilterSpec, sample_rate: f64) -> (f64, f64, f64, f64, f64) {
        let sr = finite_or(sample_rate, 48_000.0).max(1.0);
        let nyquist = sr * 0.495;
        let fc = finite_or(spec.freq_hz, 1_000.0).clamp(1.0, nyquist.max(10.0));
        let q = finite_or(spec.q, 0.7071).clamp(0.05, 50.0);
        let gain_db = finite_or(spec.gain_db, 0.0).clamp(-30.0, 30.0);
        let a = 10.0_f64.powf(gain_db / 40.0);
        if use_matched_biquad(sr, spec.filter_type) {
            if let Some(coeffs) = matched_biquad(spec.filter_type, sr, fc, q, gain_db) {
                return coeffs;
            }
        }
        let w0 = 2.0 * PI * fc / sr;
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

        if !a0.is_finite() || a0.abs() < 1e-12 {
            return (1.0, 0.0, 0.0, 0.0, 0.0);
        }
        let inv_a0 = 1.0 / a0;
        let (nb0, nb1, nb2, na1, na2) =
            (b0 * inv_a0, b1 * inv_a0, b2 * inv_a0, a1 * inv_a0, a2 * inv_a0);
        if !coeffs_stable(nb0, nb1, nb2, na1, na2) {
            return (1.0, 0.0, 0.0, 0.0, 0.0);
        }
        (nb0, nb1, nb2, na1, na2)
    }

    pub fn from_spec(spec: &PeqFilterSpec, sample_rate: f64, channels: usize) -> Self {
        let ch_count = channels.max(1);
        let (b0, b1, b2, a1, a2) = Self::compute_coeffs(spec, sample_rate);
        Self {
            b0,
            b1,
            b2,
            a1,
            a2,
            z1: vec![0.0; ch_count],
            z2: vec![0.0; ch_count],
        }
    }

    /// Updates biquad coefficients in place without clearing filter delay lines,
    /// avoiding audible clicks during live PEQ slider drags.
    pub fn update_coefficients_from_spec(&mut self, spec: &PeqFilterSpec, sample_rate: f64) {
        let (b0, b1, b2, a1, a2) = Self::compute_coeffs(spec, sample_rate);
        self.b0 = b0;
        self.b1 = b1;
        self.b2 = b2;
        self.a1 = a1;
        self.a2 = a2;
        if self.z1.iter().any(|s| !s.is_finite()) || self.z2.iter().any(|s| !s.is_finite()) {
            self.reset();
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

/// Inter-sample ceiling. Only engaged while a DSP stage can actually raise level.
pub const SAFE_HEADROOM_CEILING_DB: f64 = -0.1;
pub const SAFE_HEADROOM_WINDOW: usize = 512;

pub fn safe_headroom_enabled(
    bit_perfect: bool,
    raw_dsd: bool,
    peq_on: bool,
    replay_gain_active: bool,
    other_dsp: bool,
) -> bool {
    !bit_perfect && !raw_dsd && (peq_on || replay_gain_active || other_dsp)
}

/// Look-ahead peak guard. While the buffer stays under the ceiling and the
/// gain is already unity, samples are not multiplied or rounded.
#[derive(Debug, Clone)]
pub struct SafeHeadroom {
    ceiling: f64,
    gain: f64,
    sample_rate: f64,
}

impl Default for SafeHeadroom {
    fn default() -> Self {
        Self::new()
    }
}

impl SafeHeadroom {
    pub fn new() -> Self {
        Self {
            ceiling: db_to_linear(SAFE_HEADROOM_CEILING_DB),
            gain: 1.0,
            sample_rate: 48_000.0,
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: f64) {
        self.sample_rate = finite_or(sample_rate, 48_000.0).max(1.0);
    }

    pub fn reset(&mut self) {
        self.gain = 1.0;
    }

    pub fn gain(&self) -> f64 {
        self.gain
    }

    /// `true` when `samples` was left bit-for-bit alone.
    pub fn process(&mut self, samples: &mut [f64], channels: usize) -> bool {
        let ch = channels.max(1);
        let frames = samples.len() / ch;
        if frames == 0 {
            return true;
        }
        let ceiling = self.ceiling;
        let mut any_over = false;
        let mut any_non_finite = false;
        for &v in &samples[..frames * ch] {
            if !v.is_finite() {
                any_non_finite = true;
                any_over = true;
                break;
            }
            if v.abs() > ceiling {
                any_over = true;
                break;
            }
        }
        if self.gain == 1.0 && !any_over {
            return true;
        }

        let mut frame_peaks = Vec::with_capacity(frames);
        for i in 0..frames {
            let mut peak = 0.0_f64;
            for c in 0..ch {
                let v = samples[i * ch + c];
                if !v.is_finite() {
                    any_non_finite = true;
                } else {
                    let a = v.abs();
                    if a > peak {
                        peak = a;
                    }
                }
            }
            frame_peaks.push(peak);
        }

        let mut win_max = vec![0.0_f64; frames];
        let mut dq: VecDeque<(usize, f64)> = VecDeque::new();
        for i in (0..frames).rev() {
            let p = frame_peaks[i];
            while let Some(&(_, back_p)) = dq.back() {
                if back_p <= p {
                    dq.pop_back();
                } else {
                    break;
                }
            }
            dq.push_back((i, p));
            while let Some(&(front_idx, _)) = dq.front() {
                if front_idx >= i + SAFE_HEADROOM_WINDOW {
                    dq.pop_front();
                } else {
                    break;
                }
            }
            win_max[i] = dq.front().map(|&(_, v)| v).unwrap_or(p);
        }

        let sr = self.sample_rate.max(1.0);
        let attack_coeff = 1.0 - (-1.0 / (0.002 * sr).max(1.0)).exp();
        let release_coeff = 1.0 - (-1.0 / (0.050 * sr).max(1.0)).exp();

        for i in 0..frames {
            let peak = win_max[i];
            let target = if peak <= ceiling || peak <= f64::EPSILON {
                1.0
            } else {
                ceiling / peak
            };
            let coeff = if target < self.gain {
                attack_coeff
            } else {
                release_coeff
            };
            self.gain += (target - self.gain) * coeff;
            if !self.gain.is_finite() || self.gain < 0.0 {
                self.gain = 0.0;
            }
            let frame_peak = frame_peaks[i];
            let mut applied = self.gain;
            if frame_peak > f64::EPSILON && frame_peak * applied > ceiling {
                applied = applied.min(ceiling / frame_peak);
                self.gain = self.gain.min(applied);
            }
            if (applied - 1.0).abs() > 1e-15 || any_non_finite {
                for c in 0..ch {
                    let idx = i * ch + c;
                    let v = samples[idx];
                    samples[idx] = if v.is_finite() { v * applied } else { 0.0 };
                }
            }
        }
        if (self.gain - 1.0).abs() < 1e-12 {
            self.gain = 1.0;
        }
        false
    }
}

pub const REPLAY_GAIN_MIN_DB: f64 = -18.0;
pub const REPLAY_GAIN_MAX_DB: f64 = 12.0;
pub const REPLAY_GAIN_PREAMP_LIMIT_DB: f64 = 12.0;

/// Sanitizes ReplayGain track/album gain and preamp dB values:
/// non-finite values (`NaN`/`Inf`) become `0.0`, and finite values are clamped
/// to safe bounds (`[-18, +12] dB` for gain, `[-12, +12] dB` for preamp).
#[inline]
pub fn sanitize_replay_gain_db(track_db: f64, preamp_db: f64) -> (f64, f64) {
    let g = if track_db.is_finite() {
        track_db.clamp(REPLAY_GAIN_MIN_DB, REPLAY_GAIN_MAX_DB)
    } else {
        0.0
    };
    let p = if preamp_db.is_finite() {
        preamp_db.clamp(-REPLAY_GAIN_PREAMP_LIMIT_DB, REPLAY_GAIN_PREAMP_LIMIT_DB)
    } else {
        0.0
    };
    (g, p)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bs2bPreset {
    Off,
    Default,
    ChuMoy,
    JanMeier,
    Custom,
}

impl Bs2bPreset {
    pub fn from_code(code: &str) -> Self {
        match code.to_ascii_lowercase().as_str() {
            "default" => Bs2bPreset::Default,
            "chu_moy" | "chumoy" => Bs2bPreset::ChuMoy,
            "jan_meier" | "janmeier" => Bs2bPreset::JanMeier,
            "custom" => Bs2bPreset::Custom,
            _ => Bs2bPreset::Off,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Bs2bPreset::Off => "Off",
            Bs2bPreset::Default => "Default",
            Bs2bPreset::ChuMoy => "Chu Moy",
            Bs2bPreset::JanMeier => "Jan Meier",
            Bs2bPreset::Custom => "Custom",
        }
    }

    pub fn defaults(&self) -> (f64, f64) {
        match self {
            Bs2bPreset::ChuMoy => (700.0, 6.0),
            Bs2bPreset::JanMeier => (650.0, 9.5),
            Bs2bPreset::Default | Bs2bPreset::Off | Bs2bPreset::Custom => (700.0, 4.5),
        }
    }
}

/// 64-bit float Bauer Stereophonic-to-Binaural (BS2B) crossfeed network.
///
/// Splits L/R into low- and high-frequency bands with a 1-pole filter at `cutoff_hz`,
/// then blends opposite-channel lows attenuated by `feed_db` while keeping highs untouched
/// so imaging stays natural on headphones and mono DC gain remains strictly 1.0.
#[derive(Debug, Clone)]
pub struct Bs2bCrossfeed {
    enabled: bool,
    alpha: f64,
    feed_mix: f64,
    lo_l: f64,
    lo_r: f64,
}

impl Bs2bCrossfeed {
    pub fn new(enabled: bool, cutoff_hz: f64, feed_db: f64, sample_rate: f64) -> Self {
        let fc = finite_or(cutoff_hz, 700.0).clamp(300.0, 2000.0);
        let fd = finite_or(feed_db, 4.5).clamp(1.0, 15.0);
        let sr = finite_or(sample_rate, 48_000.0).max(1000.0);
        let alpha = (-2.0 * PI * fc / sr).exp();
        let feed_lin = db_to_linear(-fd);
        let feed_mix = feed_lin / (1.0 + feed_lin);
        Self {
            enabled,
            alpha,
            feed_mix,
            lo_l: 0.0,
            lo_r: 0.0,
        }
    }

    pub fn configure(&mut self, enabled: bool, cutoff_hz: f64, feed_db: f64, sample_rate: f64) {
        let fc = finite_or(cutoff_hz, 700.0).clamp(300.0, 2000.0);
        let fd = finite_or(feed_db, 4.5).clamp(1.0, 15.0);
        let sr = finite_or(sample_rate, 48_000.0).max(1000.0);
        self.enabled = enabled;
        self.alpha = (-2.0 * PI * fc / sr).exp();
        let feed_lin = db_to_linear(-fd);
        self.feed_mix = feed_lin / (1.0 + feed_lin);
    }

    pub fn reset(&mut self) {
        self.lo_l = 0.0;
        self.lo_r = 0.0;
    }

    #[inline]
    pub fn process_stereo(&mut self, l: f64, r: f64) -> (f64, f64) {
        if !self.enabled {
            return (l, r);
        }
        let a = self.alpha;
        let one_minus_a = 1.0 - a;
        self.lo_l = one_minus_a * l + a * self.lo_l;
        self.lo_r = one_minus_a * r + a * self.lo_r;
        let hi_l = l - self.lo_l;
        let hi_r = r - self.lo_r;
        let g = self.feed_mix;
        let out_l = (1.0 - g) * self.lo_l + g * self.lo_r + hi_l;
        let out_r = (1.0 - g) * self.lo_r + g * self.lo_l + hi_r;
        (out_l, out_r)
    }
}

/// Pure-Rust iterative radix-2 Cooley-Tukey FFT (zero external C dependencies).
pub fn fft_in_place(buf: &mut [(f64, f64)], inverse: bool) {
    let n = buf.len();
    if n <= 1 || !n.is_power_of_two() {
        return;
    }
    // Bit-reversal permutation
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            buf.swap(i, j);
        }
    }
    let sign = if inverse { 1.0 } else { -1.0 };
    let mut len = 2usize;
    while len <= n {
        let ang = sign * 2.0 * PI / (len as f64);
        let wlen = (ang.cos(), ang.sin());
        let half = len / 2;
        for i in (0..n).step_by(len) {
            let mut w = (1.0, 0.0);
            for k in 0..half {
                let u = buf[i + k];
                let t = buf[i + k + half];
                let v = (w.0 * t.0 - w.1 * t.1, w.0 * t.1 + w.1 * t.0);
                buf[i + k] = (u.0 + v.0, u.1 + v.1);
                buf[i + k + half] = (u.0 - v.0, u.1 - v.1);
                let nw = (w.0 * wlen.0 - w.1 * wlen.1, w.0 * wlen.1 + w.1 * wlen.0);
                w = nw;
            }
        }
        len <<= 1;
    }
    if inverse {
        let inv_n = 1.0 / (n as f64);
        for x in buf.iter_mut() {
            x.0 *= inv_n;
            x.1 *= inv_n;
        }
    }
}

const MAX_IR_SAMPLES: usize = 65_536;
const CONV_BLOCK: usize = 512;
const CONV_FFT: usize = CONV_BLOCK * 2;

#[derive(Debug, Clone)]
pub struct ImpulseResponse {
    pub sample_rate: u32,
    pub left: Vec<f64>,
    pub right: Vec<f64>,
}

/// Parses a RIFF/WAVE impulse response file (mono or stereo; PCM 16/24/32-bit or IEEE float32).
pub fn load_wav_ir(bytes: &[u8]) -> Result<ImpulseResponse, String> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("Invalid WAV header".to_string());
    }
    let mut pos = 12usize;
    let mut format_code: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        pos += 8;
        if pos + size > bytes.len() {
            break;
        }
        let chunk = &bytes[pos..pos + size];
        if id == b"fmt " && chunk.len() >= 16 {
            let tag = u16::from_le_bytes([chunk[0], chunk[1]]);
            channels = u16::from_le_bytes([chunk[2], chunk[3]]);
            sample_rate = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            bits_per_sample = u16::from_le_bytes([chunk[14], chunk[15]]);
            format_code = if tag == 0xFFFE && chunk.len() >= 26 {
                u16::from_le_bytes([chunk[24], chunk[25]])
            } else {
                tag
            };
        } else if id == b"data" {
            data_slice = Some(chunk);
        }
        pos += size + (size & 1);
    }

    let data = data_slice.ok_or_else(|| "WAV file missing data chunk".to_string())?;
    if channels == 0 || sample_rate == 0 {
        return Err("WAV file missing valid fmt chunk".to_string());
    }
    let bytes_per_sample = (bits_per_sample / 8) as usize;
    if bytes_per_sample == 0 {
        return Err("Unsupported WAV bit depth".to_string());
    }
    let frame_bytes = bytes_per_sample * (channels as usize);
    let total_frames = (data.len() / frame_bytes).min(MAX_IR_SAMPLES);
    if total_frames == 0 {
        return Err("WAV impulse response is empty".to_string());
    }

    let read_sample = |slice: &[u8]| -> Result<f64, String> {
        match (format_code, bits_per_sample) {
            (1, 16) => Ok(i16::from_le_bytes([slice[0], slice[1]]) as f64 / 32_768.0),
            (1, 24) => {
                let raw = ((slice[0] as i32) | ((slice[1] as i32) << 8) | ((slice[2] as i32) << 16))
                    << 8;
                Ok((raw >> 8) as f64 / 8_388_608.0)
            }
            (1, 32) => {
                Ok(i32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
                    / 2_147_483_648.0)
            }
            (3, 32) => {
                let v = f32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64;
                if v.is_finite() { Ok(v) } else { Ok(0.0) }
            }
            _ => Err(format!(
                "Unsupported WAV format (code={format_code}, bits={bits_per_sample})"
            )),
        }
    };

    let mut left = Vec::with_capacity(total_frames);
    let mut right = Vec::with_capacity(total_frames);
    let mut peak = 0.0f64;

    for f in 0..total_frames {
        let base = f * frame_bytes;
        let l = read_sample(&data[base..base + bytes_per_sample])?;
        let r = if channels >= 2 {
            read_sample(&data[base + bytes_per_sample..base + 2 * bytes_per_sample])?
        } else {
            l
        };
        peak = peak.max(l.abs()).max(r.abs());
        left.push(l);
        right.push(r);
    }

    if peak > 1.0 {
        let inv = 1.0 / peak;
        for s in left.iter_mut() {
            *s *= inv;
        }
        for s in right.iter_mut() {
            *s *= inv;
        }
    }

    Ok(ImpulseResponse {
        sample_rate,
        left,
        right,
    })
}

/// Uniform partitioned overlap-add FFT FIR convolver (`f64`, stereo).
#[derive(Debug, Clone)]
pub struct FirConvolver {
    ir_fft_l: Vec<Vec<(f64, f64)>>,
    ir_fft_r: Vec<Vec<(f64, f64)>>,
    fdl_l: Vec<Vec<(f64, f64)>>,
    fdl_r: Vec<Vec<(f64, f64)>>,
    fdl_idx: usize,
    in_l: Vec<f64>,
    in_r: Vec<f64>,
    in_pos: usize,
    out_l: Vec<f64>,
    out_r: Vec<f64>,
    overlap_l: Vec<f64>,
    overlap_r: Vec<f64>,
    scratch: Vec<(f64, f64)>,
    accum: Vec<(f64, f64)>,
}

/// Resamples a stereo `ImpulseResponse` to `target_sample_rate`, scaling gain by
/// `ir.sample_rate / target_sample_rate` so convolution DC / passband energy stays invariant.
pub fn resample_ir(ir: &ImpulseResponse, target_sample_rate: u32) -> ImpulseResponse {
    if target_sample_rate == 0
        || ir.sample_rate == 0
        || ir.sample_rate == target_sample_rate
        || ir.left.is_empty()
    {
        return ir.clone();
    }
    let len = ir.left.len().max(ir.right.len());
    let mut interleaved = Vec::with_capacity(len * 2);
    for i in 0..len {
        interleaved.push(*ir.left.get(i).unwrap_or(&0.0));
        interleaved.push(*ir.right.get(i).unwrap_or(&0.0));
    }
    let Ok(mut rs) =
        crate::resampler::HighQualityResampler::new(ir.sample_rate, target_sample_rate, 2)
    else {
        return ir.clone();
    };
    let mut out = rs.process(&interleaved).unwrap_or_default();
    if let Ok(tail) = rs.flush() {
        out.extend_from_slice(&tail);
    }
    if out.is_empty() {
        return ir.clone();
    }
    let gain_scale = (ir.sample_rate as f64) / (target_sample_rate as f64);
    let out_frames = (out.len() / 2).min(MAX_IR_SAMPLES);
    let mut left = Vec::with_capacity(out_frames);
    let mut right = Vec::with_capacity(out_frames);
    for i in 0..out_frames {
        left.push(out[i * 2] * gain_scale);
        right.push(out[i * 2 + 1] * gain_scale);
    }
    ImpulseResponse {
        sample_rate: target_sample_rate,
        left,
        right,
    }
}

impl FirConvolver {
    pub fn from_ir(ir: &ImpulseResponse) -> Self {
        let max_len = ir.left.len().max(ir.right.len()).max(1);
        let num_parts = (max_len + CONV_BLOCK - 1) / CONV_BLOCK;
        let mut ir_fft_l = Vec::with_capacity(num_parts);
        let mut ir_fft_r = Vec::with_capacity(num_parts);

        for p in 0..num_parts {
            let start = p * CONV_BLOCK;
            let mut bl = vec![(0.0, 0.0); CONV_FFT];
            let mut br = vec![(0.0, 0.0); CONV_FFT];
            for i in 0..CONV_BLOCK {
                if let Some(&v) = ir.left.get(start + i) {
                    bl[i].0 = v;
                }
                if let Some(&v) = ir.right.get(start + i) {
                    br[i].0 = v;
                }
            }
            fft_in_place(&mut bl, false);
            fft_in_place(&mut br, false);
            ir_fft_l.push(bl);
            ir_fft_r.push(br);
        }

        let fdl_l = (0..num_parts).map(|_| vec![(0.0, 0.0); CONV_FFT]).collect();
        let fdl_r = (0..num_parts).map(|_| vec![(0.0, 0.0); CONV_FFT]).collect();

        Self {
            ir_fft_l,
            ir_fft_r,
            fdl_l,
            fdl_r,
            fdl_idx: 0,
            in_l: vec![0.0; CONV_BLOCK],
            in_r: vec![0.0; CONV_BLOCK],
            in_pos: 0,
            out_l: vec![0.0; CONV_BLOCK],
            out_r: vec![0.0; CONV_BLOCK],
            overlap_l: vec![0.0; CONV_BLOCK],
            overlap_r: vec![0.0; CONV_BLOCK],
            scratch: vec![(0.0, 0.0); CONV_FFT],
            accum: vec![(0.0, 0.0); CONV_FFT],
        }
    }

    pub fn from_ir_for_sample_rate(ir: &ImpulseResponse, target_sample_rate: u32) -> Self {
        let matched = resample_ir(ir, target_sample_rate);
        Self::from_ir(&matched)
    }

    pub fn load_path(path: &str) -> Result<Self, String> {
        let bytes = std::fs::read(path).map_err(|e| format!("Failed to read IR file: {e}"))?;
        let ir = load_wav_ir(&bytes)?;
        Ok(Self::from_ir(&ir))
    }

    pub fn load_path_for_sample_rate(
        path: &str,
        target_sample_rate: u32,
    ) -> Result<Self, String> {
        let bytes = std::fs::read(path).map_err(|e| format!("Failed to read IR file: {e}"))?;
        let ir = load_wav_ir(&bytes)?;
        Ok(Self::from_ir_for_sample_rate(&ir, target_sample_rate))
    }

    pub fn reset(&mut self) {
        for slot in &mut self.fdl_l {
            slot.fill((0.0, 0.0));
        }
        for slot in &mut self.fdl_r {
            slot.fill((0.0, 0.0));
        }
        self.fdl_idx = 0;
        self.in_l.fill(0.0);
        self.in_r.fill(0.0);
        self.in_pos = 0;
        self.out_l.fill(0.0);
        self.out_r.fill(0.0);
        self.overlap_l.fill(0.0);
        self.overlap_r.fill(0.0);
    }

    fn process_block(&mut self) {
        let parts = self.ir_fft_l.len();
        if parts == 0 {
            return;
        }
        // Left channel
        for i in 0..CONV_BLOCK {
            self.scratch[i] = (self.in_l[i], 0.0);
            self.scratch[CONV_BLOCK + i] = (0.0, 0.0);
        }
        fft_in_place(&mut self.scratch, false);
        self.fdl_l[self.fdl_idx].copy_from_slice(&self.scratch);
        self.accum.fill((0.0, 0.0));
        for p in 0..parts {
            let slot = (self.fdl_idx + parts - p) % parts;
            let x = &self.fdl_l[slot];
            let h = &self.ir_fft_l[p];
            for k in 0..CONV_FFT {
                self.accum[k].0 += x[k].0 * h[k].0 - x[k].1 * h[k].1;
                self.accum[k].1 += x[k].0 * h[k].1 + x[k].1 * h[k].0;
            }
        }
        fft_in_place(&mut self.accum, true);
        for i in 0..CONV_BLOCK {
            self.out_l[i] = self.accum[i].0 + self.overlap_l[i];
            self.overlap_l[i] = self.accum[CONV_BLOCK + i].0;
        }

        // Right channel
        for i in 0..CONV_BLOCK {
            self.scratch[i] = (self.in_r[i], 0.0);
            self.scratch[CONV_BLOCK + i] = (0.0, 0.0);
        }
        fft_in_place(&mut self.scratch, false);
        self.fdl_r[self.fdl_idx].copy_from_slice(&self.scratch);
        self.accum.fill((0.0, 0.0));
        for p in 0..parts {
            let slot = (self.fdl_idx + parts - p) % parts;
            let x = &self.fdl_r[slot];
            let h = &self.ir_fft_r[p];
            for k in 0..CONV_FFT {
                self.accum[k].0 += x[k].0 * h[k].0 - x[k].1 * h[k].1;
                self.accum[k].1 += x[k].0 * h[k].1 + x[k].1 * h[k].0;
            }
        }
        fft_in_place(&mut self.accum, true);
        for i in 0..CONV_BLOCK {
            self.out_r[i] = self.accum[i].0 + self.overlap_r[i];
            self.overlap_r[i] = self.accum[CONV_BLOCK + i].0;
        }

        self.fdl_idx = (self.fdl_idx + 1) % parts;
    }

    #[inline]
    pub fn process_stereo(&mut self, l: f64, r: f64) -> (f64, f64) {
        let out = (self.out_l[self.in_pos], self.out_r[self.in_pos]);
        self.in_l[self.in_pos] = l;
        self.in_r[self.in_pos] = r;
        self.in_pos += 1;
        if self.in_pos == CONV_BLOCK {
            self.process_block();
            self.in_pos = 0;
        }
        out
    }
}

/// RMS-based Skip Silence processor with 20 ms windows and click-free fades.
#[derive(Debug, Clone)]
pub struct SkipSilenceProcessor {
    enabled: bool,
    threshold_lin: f64,
    min_frames: usize,
    sample_rate: u32,
    channels: usize,
    window_frames: usize,
    buf: Vec<f64>,
    silent_frames: usize,
    skipping: bool,
    fade_in_remaining: usize,
    fade_len: usize,
}

impl SkipSilenceProcessor {
    pub fn new(enabled: bool, threshold_db: f64, min_ms: u32, sample_rate: u32, channels: usize) -> Self {
        let sr = sample_rate.max(1);
        let ch = channels.max(1);
        let threshold_lin = db_to_linear(finite_or(threshold_db, -45.0).clamp(-70.0, -20.0));
        let min_frames = ((sr as u64) * (min_ms.clamp(100, 3000) as u64) / 1000) as usize;
        let window_frames = ((sr as usize) * 20 / 1000).max(16);
        let fade_len = ((sr as usize) * 5 / 1000).max(8);
        Self {
            enabled,
            threshold_lin,
            min_frames,
            sample_rate: sr,
            channels: ch,
            window_frames,
            buf: Vec::new(),
            silent_frames: 0,
            skipping: false,
            fade_in_remaining: 0,
            fade_len,
        }
    }

    pub fn configure(&mut self, enabled: bool, threshold_db: f64, min_ms: u32, sample_rate: u32, channels: usize) {
        let sr = sample_rate.max(1);
        let ch = channels.max(1);
        self.enabled = enabled;
        self.threshold_lin = db_to_linear(finite_or(threshold_db, -45.0).clamp(-70.0, -20.0));
        self.min_frames = ((sr as u64) * (min_ms.clamp(100, 3000) as u64) / 1000) as usize;
        if self.sample_rate != sr || self.channels != ch {
            self.sample_rate = sr;
            self.channels = ch;
            self.window_frames = ((sr as usize) * 20 / 1000).max(16);
            self.fade_len = ((sr as usize) * 5 / 1000).max(8);
            self.reset();
        }
    }

    pub fn reset(&mut self) {
        self.buf.clear();
        self.silent_frames = 0;
        self.skipping = false;
        self.fade_in_remaining = 0;
    }

    pub fn process_chunk(&mut self, samples: Vec<f64>) -> Vec<f64> {
        if !self.enabled {
            return samples;
        }
        let ch = self.channels;
        self.buf.extend_from_slice(&samples);
        let win_samples = self.window_frames * ch;
        let mut out = Vec::with_capacity(self.buf.len());
        let mut offset = 0usize;

        while offset + win_samples <= self.buf.len() {
            let win = &self.buf[offset..offset + win_samples];
            let sum_sq: f64 = win.iter().map(|&s| s * s).sum();
            let rms = (sum_sq / (win.len() as f64)).sqrt();
            let is_silent = rms < self.threshold_lin;

            if is_silent {
                self.silent_frames = self.silent_frames.saturating_add(self.window_frames);
                if self.silent_frames >= self.min_frames {
                    if !self.skipping {
                        // Gentle fade-out on the window entering skip mode.
                        let frames = self.window_frames;
                        let flen = self.fade_len.min(frames);
                        for f in 0..frames {
                            let gain = if f < frames - flen {
                                1.0
                            } else {
                                (frames - 1 - f) as f64 / (flen.max(1) as f64)
                            };
                            for c in 0..ch {
                                out.push(win[f * ch + c] * gain);
                            }
                        }
                        self.skipping = true;
                    }
                    // Drop silent window while skipping.
                } else {
                    out.extend_from_slice(win);
                }
            } else {
                if self.skipping {
                    self.fade_in_remaining = self.fade_len;
                    self.skipping = false;
                }
                self.silent_frames = 0;
                if self.fade_in_remaining > 0 {
                    for f in 0..self.window_frames {
                        let gain = if self.fade_in_remaining > 0 {
                            let done = self.fade_len - self.fade_in_remaining;
                            self.fade_in_remaining -= 1;
                            done as f64 / (self.fade_len.max(1) as f64)
                        } else {
                            1.0
                        };
                        for c in 0..ch {
                            out.push(win[f * ch + c] * gain);
                        }
                    }
                } else {
                    out.extend_from_slice(win);
                }
            }
            offset += win_samples;
        }

        if offset > 0 {
            self.buf.drain(0..offset);
        }
        out
    }
}

/// Click-free `f64` cubic Hermite playback speed scaler (`0.5x..=2.0x`).
#[derive(Debug, Clone)]
pub struct PlaybackSpeedProcessor {
    speed: f64,
    channels: usize,
    hist: Vec<[f64; 4]>,
    phase: f64,
}

impl PlaybackSpeedProcessor {
    pub fn new(speed: f64, channels: usize) -> Self {
        let ch = channels.max(1);
        Self {
            speed: finite_or(speed, 1.0).clamp(0.5, 2.0),
            channels: ch,
            hist: vec![[0.0; 4]; ch],
            phase: 0.0,
        }
    }

    pub fn configure(&mut self, speed: f64, channels: usize) {
        self.speed = finite_or(speed, 1.0).clamp(0.5, 2.0);
        let ch = channels.max(1);
        if self.channels != ch {
            self.channels = ch;
            self.reset();
        }
    }

    pub fn reset(&mut self) {
        self.hist = vec![[0.0; 4]; self.channels.max(1)];
        self.phase = 0.0;
    }

    pub fn is_unity(&self) -> bool {
        (self.speed - 1.0).abs() < 0.005
    }

    #[inline]
    fn hermite(y0: f64, y1: f64, y2: f64, y3: f64, t: f64) -> f64 {
        let c0 = y1;
        let c1 = 0.5 * (y2 - y0);
        let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
        let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        ((c3 * t + c2) * t + c1) * t + c0
    }

    pub fn process_chunk(&mut self, samples: Vec<f64>) -> Vec<f64> {
        if self.is_unity() || samples.is_empty() {
            return samples;
        }
        let ch = self.channels.max(1);
        let in_frames = samples.len() / ch;
        let est = ((in_frames as f64) / self.speed).ceil() as usize + 4;
        let mut out = Vec::with_capacity(est * ch);

        for frame in samples.chunks_exact(ch) {
            for c in 0..ch {
                let h = &mut self.hist[c];
                h[0] = h[1];
                h[1] = h[2];
                h[2] = h[3];
                h[3] = frame[c];
            }
            while self.phase < 1.0 {
                let t = self.phase;
                for c in 0..ch {
                    let h = &self.hist[c];
                    out.push(Self::hermite(h[0], h[1], h[2], h[3], t).clamp(-1.0, 1.0));
                }
                self.phase += self.speed;
            }
            self.phase -= 1.0;
        }
        out
    }
}

/// Fast deterministic xorshift64 PRNG for triangular PDF (TPDF) 16-bit dithering.
#[derive(Debug, Clone)]
pub struct TpdfDither {
    state: u64,
}

impl Default for TpdfDither {
    fn default() -> Self {
        Self::new(0x9E37_79B9_7F4A_7C15)
    }
}

impl TpdfDither {
    pub fn new(seed: u64) -> Self {
        Self {
            state: if seed == 0 { 0xA5A5_5A5A_1234_5678 } else { seed },
        }
    }

    #[inline]
    fn next_uniform(&mut self) -> f64 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        // Convert top 53 bits to [-0.5, +0.5]
        let u = ((x >> 11) as f64) * (1.0 / ((1u64 << 53) as f64));
        u - 0.5
    }

    #[inline]
    pub fn next_tpdf_lsb(&mut self) -> f64 {
        // Sum of two uniform [-0.5, 0.5] yields triangular PDF in [-1.0, 1.0]
        self.next_uniform() + self.next_uniform()
    }
}

/// Real-time read-only signal monitor tracking Sample Peak Hold, clipping, and NaN/Inf samples.
#[derive(Debug, Clone, Default)]
pub struct SignalStats {
    pub sample_peak_linear: f64,
    pub clipped_samples: u64,
    pub invalid_samples: u64,
}

impl SignalStats {
    pub fn observe(&mut self, samples: &[f64]) {
        for &s in samples {
            if !s.is_finite() {
                self.invalid_samples = self.invalid_samples.saturating_add(1);
                continue;
            }
            let a = s.abs();
            if a > self.sample_peak_linear {
                self.sample_peak_linear = a;
            }
            if a > 1.0 {
                self.clipped_samples = self.clipped_samples.saturating_add(1);
            }
        }
    }

    /// Scans left-aligned 32-bit integer PCM peak in integer math without converting the stream to `f64`.
    pub fn observe_i32(&mut self, samples: &[i32]) {
        let mut max_abs: u32 = 0;
        for &s in samples {
            let a = s.unsigned_abs();
            if a > max_abs {
                max_abs = a;
            }
        }
        if max_abs > 0 {
            let peak = (max_abs as f64) / 2_147_483_648.0;
            if peak > self.sample_peak_linear {
                self.sample_peak_linear = peak;
            }
        }
    }

    pub fn peak_dbfs(&self) -> f64 {
        if self.sample_peak_linear <= 1e-6 {
            -120.0
        } else {
            20.0 * self.sample_peak_linear.log10()
        }
    }

    pub fn reset(&mut self) {
        self.sample_peak_linear = 0.0;
        self.clipped_samples = 0;
        self.invalid_samples = 0;
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DspConfig {
    pub bit_perfect: bool,
    pub peq_enabled: bool,
    pub peq_preamp_db: f64,
    pub peq_filters: Vec<PeqFilterSpec>,
    pub replay_gain_db: f64,
    pub replay_gain_preamp_db: f64,
    pub digital_volume_db: f64,
    pub duck_gain_db: f64,
    pub digital_headroom_db: f64,
    pub tpdf_dither_enabled: bool,
    pub output_bit_depth: u8,
    /// -1.0 = full left, 0.0 = center, +1.0 = full right
    pub channel_balance: f64,
    pub crossfeed_enabled: bool,
    pub crossfeed_preset: Bs2bPreset,
    pub crossfeed_cutoff_hz: f64,
    pub crossfeed_feed_db: f64,
    pub convolver_enabled: bool,
    pub convolver_ir_path: String,
    pub convolver_ir_name: String,
    pub skip_silence_enabled: bool,
    pub skip_silence_threshold_db: f64,
    pub skip_silence_min_ms: u32,
    pub crossfade_sec: f64,
    pub playback_speed: f64,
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
            digital_volume_db: 0.0,
            duck_gain_db: 0.0,
            digital_headroom_db: 0.0,
            tpdf_dither_enabled: false,
            output_bit_depth: 24,
            channel_balance: 0.0,
            crossfeed_enabled: false,
            crossfeed_preset: Bs2bPreset::Off,
            crossfeed_cutoff_hz: 700.0,
            crossfeed_feed_db: 4.5,
            convolver_enabled: false,
            convolver_ir_path: String::new(),
            convolver_ir_name: String::new(),
            skip_silence_enabled: false,
            skip_silence_threshold_db: -45.0,
            skip_silence_min_ms: 300,
            crossfade_sec: 0.0,
            playback_speed: 1.0,
        }
    }
}

pub struct DspPipeline {
    config: DspConfig,
    sample_rate: f64,
    channels: usize,
    biquads: Vec<BiquadFilter>,
    biquad_types: Vec<FilterType>,
    preamp_linear: f64,
    rg_linear: f64,
    digital_vol_linear: f64,
    headroom_linear: f64,
    dither: TpdfDither,
    gain_left: f64,
    gain_right: f64,
    crossfeed: Bs2bCrossfeed,
    convolver: Option<FirConvolver>,
    loaded_ir_path: String,
    loaded_ir_target_sr: u32,
    skip_silence: SkipSilenceProcessor,
    speed_proc: PlaybackSpeedProcessor,
    smoothed_digital_gain: f64,
    duck_gain_linear: f64,
    smoothed_duck_gain: f64,
    reset_fade_pos: usize,
    reset_fade_total: usize,
    relay: RelayDip,
    safe_headroom: SafeHeadroom,
}

const RESET_FADE_MS: f64 = 9.0;
const DIGITAL_GAIN_SMOOTH_MS: f64 = 6.0;

impl DspPipeline {
    pub fn new(config: DspConfig, sample_rate: u32, channels: usize) -> Self {
        let sr = sample_rate.max(1);
        let ch = channels.max(1);
        let dig_vol_db = finite_or(config.digital_volume_db, 0.0).clamp(-96.0, 0.0);
        let init_dig_gain = if dig_vol_db <= -95.5 {
            0.0
        } else if dig_vol_db < -0.05 {
            db_to_linear(dig_vol_db)
        } else {
            1.0
        };
        let duck_db = finite_or(config.duck_gain_db, 0.0).clamp(-96.0, 0.0);
        let init_duck_gain = if duck_db <= -95.5 {
            0.0
        } else if duck_db < -0.05 {
            db_to_linear(duck_db)
        } else {
            1.0
        };
        let mut safe_headroom = SafeHeadroom::new();
        safe_headroom.set_sample_rate(sr as f64);
        let mut p = Self {
            crossfeed: Bs2bCrossfeed::new(
                config.crossfeed_enabled,
                config.crossfeed_cutoff_hz,
                config.crossfeed_feed_db,
                sr as f64,
            ),
            convolver: None,
            loaded_ir_path: String::new(),
            loaded_ir_target_sr: 0,
            skip_silence: SkipSilenceProcessor::new(
                config.skip_silence_enabled,
                config.skip_silence_threshold_db,
                config.skip_silence_min_ms,
                sr,
                ch,
            ),
            speed_proc: PlaybackSpeedProcessor::new(config.playback_speed, ch),
            config,
            sample_rate: sr as f64,
            channels: ch,
            biquads: Vec::new(),
            biquad_types: Vec::new(),
            preamp_linear: 1.0,
            rg_linear: 1.0,
            digital_vol_linear: init_dig_gain,
            smoothed_digital_gain: init_dig_gain,
            duck_gain_linear: init_duck_gain,
            smoothed_duck_gain: init_duck_gain,
            headroom_linear: 1.0,
            dither: TpdfDither::default(),
            gain_left: 1.0,
            gain_right: 1.0,
            reset_fade_pos: 0,
            reset_fade_total: 0,
            relay: RelayDip::idle(),
            safe_headroom,
        };
        p.rebuild(true);
        p
    }

    pub fn update_config(&mut self, config: DspConfig) {
        if self.config == config {
            return;
        }
        let filters_changed = self.config.peq_enabled != config.peq_enabled
            || self.config.peq_filters != config.peq_filters;
        let same_peq_topology = self.config.peq_enabled
            && config.peq_enabled
            && {
                let next_types: Vec<FilterType> = config
                    .peq_filters
                    .iter()
                    .filter(|s| s.enabled)
                    .map(|s| s.filter_type)
                    .collect();
                next_types.len() == self.biquads.len() && next_types == self.biquad_types
            };
        let topology_changed = self.config.bit_perfect != config.bit_perfect
            || self.config.peq_enabled != config.peq_enabled
            || self.config.crossfeed_enabled != config.crossfeed_enabled
            || self.config.convolver_enabled != config.convolver_enabled
            || (filters_changed && !same_peq_topology);
        let was_processing = !self.config.bit_perfect;
        self.config = config;
        if filters_changed && same_peq_topology {
            let mut idx = 0usize;
            for spec in &self.config.peq_filters {
                if spec.enabled {
                    if let Some(bq) = self.biquads.get_mut(idx) {
                        bq.update_coefficients_from_spec(spec, self.sample_rate);
                    }
                    idx += 1;
                }
            }
            self.rebuild(false);
        } else {
            self.rebuild(filters_changed);
        }
        if topology_changed && (was_processing || !self.config.bit_perfect) {
            self.relay = RelayDip::start_after_reset(self.sample_rate.round().max(1.0) as u32);
        }
    }

    /// Snaps the smoothed digital gain immediately to the configured target level
    /// so atomic volume-mode handoffs and runtime fallbacks never spike during a ramp.
    pub fn snap_digital_gain(&mut self) {
        self.smoothed_digital_gain = self.digital_vol_linear;
    }

    /// Snaps the smoothed Audio Focus ducking gain immediately to its target level.
    pub fn snap_duck_gain(&mut self) {
        self.smoothed_duck_gain = self.duck_gain_linear;
    }

    /// Returns true when a gain ramp back to unity or a 9 ms seek fade is still running.
    pub fn has_pending_gain_or_seek_ramp(&self) -> bool {
        (self.smoothed_digital_gain - 1.0).abs() >= 1e-6
            || (self.smoothed_duck_gain - 1.0).abs() >= 1e-6
            || self.reset_fade_pos < self.reset_fade_total
            || self.relay.active()
    }

    pub fn set_format(&mut self, sample_rate: u32, channels: usize) {
        let sr = sample_rate.max(1) as f64;
        let ch = channels.max(1);
        if (self.sample_rate - sr).abs() > 0.5 || self.channels != ch {
            self.sample_rate = sr;
            self.channels = ch;
            self.safe_headroom.set_sample_rate(sr);
            self.crossfeed.reset();
            self.rebuild(true);
            if !self.config.bit_perfect {
                self.arm_reset_fade();
            }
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

    fn arm_reset_fade(&mut self) {
        self.reset_fade_pos = 0;
        self.reset_fade_total =
            ((self.sample_rate * (RESET_FADE_MS / 1000.0)).round() as usize).max(1);
    }

    #[inline]
    fn digital_gain_alpha(&self) -> f64 {
        let tau = (DIGITAL_GAIN_SMOOTH_MS / 1000.0) * self.sample_rate.max(1.0);
        1.0 - (-1.0 / tau.max(1.0)).exp()
    }

    #[inline]
    fn step_smoothed_digital_gain(&mut self, alpha: f64) -> f64 {
        let target = self.digital_vol_linear;
        let diff = target - self.smoothed_digital_gain;
        if diff.abs() < 1e-6 {
            self.smoothed_digital_gain = target;
        } else {
            self.smoothed_digital_gain += diff * alpha;
        }
        self.smoothed_digital_gain
    }

    #[inline]
    fn step_smoothed_duck_gain(&mut self, alpha: f64) -> f64 {
        let target = self.duck_gain_linear;
        let diff = target - self.smoothed_duck_gain;
        if diff.abs() < 1e-6 {
            self.smoothed_duck_gain = target;
        } else {
            self.smoothed_duck_gain += diff * alpha;
        }
        self.smoothed_duck_gain
    }

    fn rebuild(&mut self, rebuild_biquads: bool) {
        if rebuild_biquads {
            self.biquads.clear();
            self.biquad_types.clear();
            if self.config.peq_enabled {
                for spec in &self.config.peq_filters {
                    if spec.enabled {
                        self.biquads
                            .push(BiquadFilter::from_spec(spec, self.sample_rate, self.channels));
                        self.biquad_types.push(spec.filter_type);
                    }
                }
            }
        }
        let peq_preamp_db = finite_or(self.config.peq_preamp_db, 0.0).clamp(-30.0, 12.0);
        self.preamp_linear = if self.config.peq_enabled {
            db_to_linear(peq_preamp_db)
        } else {
            1.0
        };
        self.rg_linear = {
            let (rg_db, rg_preamp) = sanitize_replay_gain_db(
                self.config.replay_gain_db,
                self.config.replay_gain_preamp_db,
            );
            db_to_linear(rg_db + rg_preamp)
        };
        let dig_vol_db = finite_or(self.config.digital_volume_db, 0.0).clamp(-96.0, 0.0);
        self.digital_vol_linear = if dig_vol_db <= -95.5 {
            0.0
        } else if dig_vol_db < -0.05 {
            db_to_linear(dig_vol_db)
        } else {
            1.0
        };
        let duck_db = finite_or(self.config.duck_gain_db, 0.0).clamp(-96.0, 0.0);
        self.duck_gain_linear = if duck_db <= -95.5 {
            0.0
        } else if duck_db < -0.05 {
            db_to_linear(duck_db)
        } else {
            1.0
        };
        let headroom_db = finite_or(self.config.digital_headroom_db, 0.0).clamp(-12.0, 0.0);
        self.headroom_linear = if headroom_db < -0.01 {
            db_to_linear(headroom_db)
        } else {
            1.0
        };
        let bal = finite_or(self.config.channel_balance, 0.0).clamp(-1.0, 1.0);
        self.gain_left = if bal > 0.0 { 1.0 - bal } else { 1.0 };
        self.gain_right = if bal < 0.0 { 1.0 + bal } else { 1.0 };

        let cf_on = self.config.crossfeed_enabled && self.config.crossfeed_preset != Bs2bPreset::Off;
        self.crossfeed.configure(
            cf_on,
            self.config.crossfeed_cutoff_hz,
            self.config.crossfeed_feed_db,
            self.sample_rate,
        );

        let target_sr = self.sample_rate.round().max(1.0) as u32;
        if self.config.convolver_enabled && !self.config.convolver_ir_path.is_empty() {
            if self.loaded_ir_path != self.config.convolver_ir_path
                || self.loaded_ir_target_sr != target_sr
            {
                match FirConvolver::load_path_for_sample_rate(
                    &self.config.convolver_ir_path,
                    target_sr,
                ) {
                    Ok(c) => {
                        self.convolver = Some(c);
                        self.loaded_ir_path = self.config.convolver_ir_path.clone();
                        self.loaded_ir_target_sr = target_sr;
                    }
                    Err(_) => {
                        self.convolver = None;
                        self.loaded_ir_path.clear();
                        self.loaded_ir_target_sr = 0;
                    }
                }
            }
        } else {
            self.convolver = None;
            self.loaded_ir_path.clear();
            self.loaded_ir_target_sr = 0;
        }

        self.skip_silence.configure(
            self.config.skip_silence_enabled,
            self.config.skip_silence_threshold_db,
            self.config.skip_silence_min_ms,
            target_sr,
            self.channels,
        );
        self.speed_proc
            .configure(self.config.playback_speed, self.channels);
    }

    pub fn reset(&mut self) {
        for bq in &mut self.biquads {
            bq.reset();
        }
        self.crossfeed.reset();
        if let Some(conv) = &mut self.convolver {
            conv.reset();
        }
        self.skip_silence.reset();
        self.speed_proc.reset();
        self.relay = RelayDip::idle();
        self.safe_headroom.reset();
        if !self.config.bit_perfect
            || self.config.digital_volume_db < -0.05
            || self.config.duck_gain_db < -0.05
        {
            self.arm_reset_fade();
        }
    }

    /// Processes interleaved `f64` samples in place.
    /// When `bit_perfect == true`, returns immediately without touching a single bit.
    pub fn process_interleaved_f64(&mut self, samples: &mut [f64]) {
        self.process_interleaved_f64_ex(samples, None, false);
    }

    /// Processes interleaved `f64` samples in place, optionally observing true
    /// pre-limiter peak/clipping/invalid sample telemetry right before `soft_limit_f64`.
    /// When `bit_perfect == true`, returns immediately without touching a single bit.
    pub fn process_interleaved_f64_with_stats(
        &mut self,
        samples: &mut [f64],
        stats: Option<&mut SignalStats>,
    ) {
        self.process_interleaved_f64_ex(samples, stats, false);
    }

    /// Extended DSP pass allowing callers running a downstream `HighQualityResampler`
    /// to defer soft-limiting and 16-bit TPDF dither until right before `f64 -> i32`
    /// quantization via [`Self::apply_post_resampler_dither_and_limit`].
    pub fn process_interleaved_f64_ex(
        &mut self,
        samples: &mut [f64],
        mut stats: Option<&mut SignalStats>,
        defer_tpdf_dither: bool,
    ) {
        if self.config.bit_perfect {
            if self.relay.active() {
                let ch = self.channels.max(1);
                for frame in samples.chunks_exact_mut(ch) {
                    let g = self.relay.next_gain();
                    if (g - 1.0).abs() > 1e-15 {
                        for s in frame.iter_mut() {
                            *s *= g;
                        }
                    }
                }
            }
            return;
        }
        let ch_count = self.channels;
        let base_gain = self.preamp_linear * self.rg_linear * self.headroom_linear;
        let dig_alpha = self.digital_gain_alpha();
        let apply_tpdf_16 = !defer_tpdf_dither
            && self.config.tpdf_dither_enabled
            && self.config.output_bit_depth == 16;
        const LSB_16: f64 = 1.0 / 32_768.0;

        // Stage 1: gain, PEQ, crossfeed, convolver, and L/R balance.
        for frame in samples.chunks_exact_mut(ch_count) {
            let ramp = if self.reset_fade_pos < self.reset_fade_total {
                let r = self.reset_fade_pos as f64 / self.reset_fade_total as f64;
                self.reset_fade_pos += 1;
                r
            } else {
                1.0
            };
            let dig_gain = self.step_smoothed_digital_gain(dig_alpha);
            let duck_gain = self.step_smoothed_duck_gain(dig_alpha);
            let frame_gain = base_gain * dig_gain * duck_gain * ramp * self.relay.next_gain();
            for (ch, s) in frame.iter_mut().enumerate() {
                let mut v = *s * frame_gain;
                if self.config.peq_enabled {
                    for bq in &mut self.biquads {
                        v = bq.process_sample(ch, v);
                    }
                }
                *s = v;
            }
            if ch_count >= 2 {
                let (mut l, mut r) = self.crossfeed.process_stereo(frame[0], frame[1]);
                if let Some(conv) = &mut self.convolver {
                    let (cl, cr) = conv.process_stereo(l, r);
                    l = cl;
                    r = cr;
                }
                frame[0] = l * self.gain_left;
                frame[1] = r * self.gain_right;
            }
        }

        // Stage 2: look-ahead peak guard before telemetry, soft-limiter, and dither.
        let use_safe_headroom = safe_headroom_enabled(
            false,
            false,
            self.config.peq_enabled,
            (self.rg_linear - 1.0).abs() > 1e-6 || (self.preamp_linear - 1.0).abs() > 1e-6,
            self.config.crossfeed_enabled
                || self.convolver.is_some()
                || (self.digital_vol_linear - 1.0).abs() > 1e-4
                || (self.duck_gain_linear - 1.0).abs() > 1e-4,
        );
        if use_safe_headroom {
            self.safe_headroom.process(samples, ch_count);
        }

        // Stage 3: observe stats, soft-limit only if SafeHeadroom is inactive, then apply 16-bit TPDF dither.
        if !defer_tpdf_dither {
            if let Some(st) = stats.as_deref_mut() {
                st.observe(samples);
            }
            if !use_safe_headroom {
                for s in samples.iter_mut() {
                    *s = soft_limit_f64(*s);
                }
            }
            if apply_tpdf_16 {
                for s in samples.iter_mut() {
                    *s = (*s + self.dither.next_tpdf_lsb() * LSB_16).clamp(-1.0, 1.0);
                }
            }
        }
    }

    /// Post-resampler safety limiter + optional 16-bit TPDF dither applied immediately
    /// before final `f64 -> i32` quantization.
    pub fn apply_post_resampler_dither_and_limit(
        &mut self,
        samples: &mut [f64],
        mut stats: Option<&mut SignalStats>,
    ) {
        if self.config.bit_perfect {
            if let Some(st) = stats.as_deref_mut() {
                st.observe(samples);
            }
            return;
        }
        let apply_tpdf_16 =
            self.config.tpdf_dither_enabled && self.config.output_bit_depth == 16;
        const LSB_16: f64 = 1.0 / 32_768.0;
        if let Some(st) = stats.as_deref_mut() {
            st.observe(samples);
        }
        for s in samples.iter_mut() {
            let mut v = soft_limit_f64(*s);
            if apply_tpdf_16 {
                v = (v + self.dither.next_tpdf_lsb() * LSB_16).clamp(-1.0, 1.0);
            }
            *s = v;
        }
    }

    /// Applies time-domain DSP (Skip Silence and Playback Speed).
    /// When `bit_perfect == true`, returns the original buffer untouched.
    pub fn apply_time_dsp(&mut self, samples: Vec<f64>) -> Vec<f64> {
        if self.config.bit_perfect {
            return samples;
        }
        let after_silence = self.skip_silence.process_chunk(samples);
        self.speed_proc.process_chunk(after_silence)
    }

    /// Applies only smoothed digital volume attenuation, independent Audio Focus
    /// ducking, and the 9 ms seek fade ramp (used when `bit_perfect == true` with
    /// software digital volume or ducking below 0 dB).
    pub fn apply_digital_volume_only(&mut self, samples: &mut [f64]) {
        if self.config.digital_volume_db >= -0.05
            && self.config.duck_gain_db >= -0.05
            && !self.has_pending_gain_or_seek_ramp()
        {
            self.smoothed_digital_gain = 1.0;
            self.smoothed_duck_gain = 1.0;
            return;
        }
        let ch_count = self.channels.max(1);
        let alpha = self.digital_gain_alpha();
        for frame in samples.chunks_exact_mut(ch_count) {
            let ramp = if self.reset_fade_pos < self.reset_fade_total {
                let r = self.reset_fade_pos as f64 / self.reset_fade_total as f64;
                self.reset_fade_pos += 1;
                r
            } else {
                1.0
            };
            let dig_gain = self.step_smoothed_digital_gain(alpha);
            let duck_gain = self.step_smoothed_duck_gain(alpha);
            let gain = dig_gain * duck_gain * ramp * self.relay.next_gain();
            for s in frame.iter_mut() {
                *s = (*s * gain).clamp(-1.0, 1.0);
            }
        }
    }

    /// Byte-level Bit-Perfect check: returns `true` if raw bytes must pass completely unmodified.
    pub fn should_bypass_raw(&self) -> bool {
        self.config.bit_perfect
    }
}

/// Smooth soft-limiter applied only when DSP/EQ is active (`!bit_perfect`):
/// strictly linear below 0.95 full-scale, asymptotically approaches `< 1.0` above 0.95
/// to prevent harsh hard-clipping pops on positive Parametric EQ boosts.
#[inline]
pub fn soft_limit_f64(x: f64) -> f64 {
    if !x.is_finite() {
        return 0.0;
    }
    const KNEE: f64 = 0.95;
    const HEADROOM: f64 = 0.0499;
    let ax = x.abs();
    if ax <= KNEE {
        x
    } else {
        let limited = KNEE + HEADROOM * ((ax - KNEE) / HEADROOM).tanh();
        x.signum() * limited.min(0.999999)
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

    fn build_pcm16_wav(sample_rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let riff_len = 36 + data_len;
        let byte_rate = sample_rate * channels as u32 * 2;
        let block_align = channels * 2;
        let mut out = Vec::with_capacity(44 + data_len as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_len.to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for &s in samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }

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
            digital_volume_db: -10.0,
            channel_balance: 0.75,
            crossfeed_enabled: true,
            crossfeed_preset: Bs2bPreset::ChuMoy,
            skip_silence_enabled: true,
            playback_speed: 1.5,
            ..DspConfig::default()
        };
        let mut dsp = DspPipeline::new(cfg, 48_000, 2);
        let original = vec![0.123456789, -0.987654321, 0.5, -0.25, 0.0, 0.75];
        let mut buf = original.clone();
        dsp.process_interleaved_f64(&mut buf);
        for (a, b) in original.iter().zip(buf.iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        let time_out = dsp.apply_time_dsp(original.clone());
        assert_eq!(time_out.len(), original.len());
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
            channel_balance: 0.5,
            ..DspConfig::default()
        };
        let mut dsp = DspPipeline::new(cfg, 48_000, 2);
        let mut buf = vec![0.5, 0.5, -0.5, -0.5, 0.25, 0.25];
        dsp.process_interleaved_f64(&mut buf);
        assert_eq!(dsp.active_filter_count(), 1);
        assert!(buf[1].abs() > buf[0].abs());
    }

    #[test]
    fn bs2b_crossfeed_blends_channels_and_bypasses_in_bit_perfect() {
        let mut cf = Bs2bCrossfeed::new(true, 700.0, 4.5, 48_000.0);
        let mut last = (0.0, 0.0);
        for _ in 0..4000 {
            last = cf.process_stereo(1.0, 0.0);
        }
        assert!(last.1 > 0.25, "expected right bleed from left DC, got {}", last.1);
        assert!((last.0 + last.1 - 1.0).abs() < 1e-4, "expected unity sum, got {}", last.0 + last.1);

        let cfg = DspConfig {
            bit_perfect: true,
            crossfeed_enabled: true,
            crossfeed_preset: Bs2bPreset::JanMeier,
            ..DspConfig::default()
        };
        let mut dsp = DspPipeline::new(cfg, 48_000, 2);
        let mut buf = vec![1.0, 0.0, 1.0, 0.0];
        dsp.process_interleaved_f64(&mut buf);
        assert_eq!(buf[1], 0.0);
    }

    #[test]
    fn convolver_loads_wav_ir_and_convolves_impulse() {
        // Dirac delta at sample 0 with gain 0.5
        let mut ir_samples = vec![0i16; 64];
        ir_samples[0] = 16_384; // ~0.5
        let wav = build_pcm16_wav(48_000, 1, &ir_samples);
        let ir = load_wav_ir(&wav).expect("load wav ir");
        assert_eq!(ir.sample_rate, 48_000);
        assert_eq!(ir.left.len(), 64);
        assert!((ir.left[0] - 0.5).abs() < 1e-3);

        let mut conv = FirConvolver::from_ir(&ir);
        let mut out_l = Vec::new();
        for i in 0..(CONV_BLOCK * 3) {
            let x = if i == 10 { 0.8 } else { 0.0 };
            let (yl, _) = conv.process_stereo(x, x);
            out_l.push(yl);
        }
        // Output appears delayed by one block due to block overlap-add
        let expected_idx = CONV_BLOCK + 10;
        assert!(
            (out_l[expected_idx] - 0.4).abs() < 1e-2,
            "expected ~0.4 at {expected_idx}, got {}",
            out_l[expected_idx]
        );
    }

    #[test]
    fn skip_silence_drops_long_silence_and_keeps_audio() {
        let mut proc = SkipSilenceProcessor::new(true, -40.0, 200, 48_000, 2);
        // 0.8s of silence followed by 0.1s of tone
        let mut input = vec![0.0f64; 38_400 * 2];
        for i in 0..4_800 {
            let s = (2.0 * PI * 440.0 * (i as f64) / 48_000.0).sin() * 0.5;
            input.push(s);
            input.push(s);
        }
        let out = proc.process_chunk(input.clone());
        // Expect 200ms allowed silence (19200 samples) + 100ms tone (9600 samples) = 28800 samples.
        assert!(out.len() < input.len() / 2, "expected silence trimmed: {} vs {}", out.len(), input.len());
        let peak = out.iter().fold(0.0f64, |m, v| m.max(v.abs()));
        assert!(peak > 0.3, "expected tone preserved, peak={peak}");
    }

    #[test]
    fn playback_speed_scales_length_and_bypasses_in_bit_perfect() {
        let mut sp = PlaybackSpeedProcessor::new(2.0, 2);
        let input: Vec<f64> = (0..1000).flat_map(|i| {
            let v = (i as f64 * 0.05).sin() * 0.5;
            [v, v]
        }).collect();
        let out = sp.process_chunk(input.clone());
        let out_frames = out.len() / 2;
        assert!((490..=510).contains(&out_frames), "expected ~500 frames at 2x, got {out_frames}");

        let cfg = DspConfig {
            bit_perfect: true,
            playback_speed: 2.0,
            ..DspConfig::default()
        };
        let mut dsp = DspPipeline::new(cfg, 48_000, 2);
        let bp_out = dsp.apply_time_dsp(input.clone());
        assert_eq!(bp_out.len(), input.len());
    }

    #[test]
    fn dop_packer_alternates_0x05_and_0xfa_markers() {
        let mut packer = DopPacker::new(2);
        let dsd = [
            0x11, 0x22, 0x33, 0x44,
            0x55, 0x66, 0x77, 0x88,
            0x99, 0xAA, 0xBB, 0xCC,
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
        let crossings = (1..48_000)
            .filter(|&i| buf[(i - 1) * 2] <= 0.0 && buf[i * 2] > 0.0)
            .count();
        assert!((439..=441).contains(&crossings), "crossings={crossings}");
    }

    #[test]
    fn digital_headroom_attenuates_and_bypasses_in_bit_perfect() {
        let mut dsp_on = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                digital_headroom_db: -6.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut samples = vec![0.8f64, -0.8f64, 0.5f64, -0.5f64];
        dsp_on.process_interleaved_f64(&mut samples);
        let expected = 0.8 * db_to_linear(-6.0);
        assert!((samples[0] - expected).abs() < 1e-6);
        assert!((samples[1] + expected).abs() < 1e-6);

        let mut dsp_bp = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                digital_headroom_db: -6.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let orig = vec![0.8f64, -0.8f64, 0.5f64, -0.5f64];
        let mut bp_samples = orig.clone();
        dsp_bp.process_interleaved_f64(&mut bp_samples);
        assert_eq!(bp_samples, orig);
    }

    #[test]
    fn tpdf_dither_adds_sub_lsb_noise_on_16bit_and_bypasses_in_bit_perfect() {
        let mut dsp = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                tpdf_dither_enabled: true,
                output_bit_depth: 16,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut buf = vec![0.0f64; 256];
        dsp.process_interleaved_f64(&mut buf);
        let max_abs = buf.iter().fold(0.0f64, |m, v| m.max(v.abs()));
        assert!(max_abs > 0.0, "expected non-zero TPDF dither");
        assert!(max_abs <= (1.0 / 32_768.0) + 1e-12, "dither exceeded 1 LSB: {max_abs}");

        let mut dsp_bp = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                tpdf_dither_enabled: true,
                output_bit_depth: 16,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut bp_buf = vec![0.0f64; 256];
        dsp_bp.process_interleaved_f64(&mut bp_buf);
        assert!(bp_buf.iter().all(|&v| v == 0.0));
    }

    #[test]
    fn signal_stats_tracks_peak_clipping_and_invalid_samples_and_resets() {
        let mut stats = SignalStats::default();
        stats.observe(&[0.5, -0.75, 1.25, f64::NAN, f64::INFINITY, -1.1]);
        assert!((stats.sample_peak_linear - 1.25).abs() < 1e-9);
        assert!(stats.peak_dbfs() > 1.8 && stats.peak_dbfs() < 2.1);
        assert_eq!(stats.clipped_samples, 2);
        assert_eq!(stats.invalid_samples, 2);
        stats.reset();
        assert_eq!(stats.clipped_samples, 0);
        assert_eq!(stats.invalid_samples, 0);
        assert_eq!(stats.peak_dbfs(), -120.0);
    }

    #[test]
    fn soft_limiter_prevents_hard_clip_and_bypasses_in_bit_perfect() {
        assert!((soft_limit_f64(0.5) - 0.5).abs() < 1e-12);
        assert!((soft_limit_f64(-0.95) + 0.95).abs() < 1e-12);
        let limited_pos = soft_limit_f64(2.5);
        let limited_neg = soft_limit_f64(-2.5);
        assert!(limited_pos > 0.95 && limited_pos < 1.0, "limited_pos={limited_pos}");
        assert!(limited_neg < -0.95 && limited_neg > -1.0, "limited_neg={limited_neg}");
        assert_eq!(soft_limit_f64(f64::NAN), 0.0);

        let mut dsp_eq = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                peq_enabled: true,
                peq_preamp_db: 12.0,
                peq_filters: vec![PeqFilterSpec {
                    enabled: true,
                    filter_type: FilterType::Peaking,
                    freq_hz: 1000.0,
                    gain_db: 12.0,
                    q: 1.0,
                }],
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut buf = vec![0.8f64; 128];
        dsp_eq.process_interleaved_f64(&mut buf);
        let peak = buf.iter().fold(0.0f64, |m, v| m.max(v.abs()));
        assert!(peak < 1.0, "PEQ output hard-clipped: {peak}");

        let orig = vec![1.2f64, -1.2f64, 0.8f64, -0.8f64];
        let mut dsp_bp = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                peq_enabled: true,
                peq_preamp_db: 12.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut bp_buf = orig.clone();
        dsp_bp.process_interleaved_f64(&mut bp_buf);
        assert_eq!(bp_buf, orig);
    }

    #[test]
    fn replay_gain_sanitizes_nan_inf_and_clamps_extreme_tags() {
        assert_eq!(sanitize_replay_gain_db(f64::NAN, f64::NAN), (0.0, 0.0));
        assert_eq!(sanitize_replay_gain_db(f64::INFINITY, f64::NEG_INFINITY), (0.0, 0.0));
        assert_eq!(sanitize_replay_gain_db(30.0, 20.0), (REPLAY_GAIN_MAX_DB, REPLAY_GAIN_PREAMP_LIMIT_DB));
        assert_eq!(sanitize_replay_gain_db(-40.0, -25.0), (REPLAY_GAIN_MIN_DB, -REPLAY_GAIN_PREAMP_LIMIT_DB));

        let mut dsp_nan = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                replay_gain_db: f64::NAN,
                replay_gain_preamp_db: f64::INFINITY,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut buf_nan = vec![0.25f64, -0.25f64, 0.5f64, -0.5f64];
        let expected_nan = buf_nan.clone();
        dsp_nan.process_interleaved_f64(&mut buf_nan);
        for (a, b) in buf_nan.iter().zip(expected_nan.iter()) {
            assert!((a - b).abs() < 1e-12, "NaN RG corrupted sample: {a} vs {b}");
        }

        let mut dsp_extreme = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                replay_gain_db: 30.0,
                replay_gain_preamp_db: 12.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut buf_ext = vec![0.8f64, -0.8f64, 0.5f64, -0.5f64];
        dsp_extreme.process_interleaved_f64(&mut buf_ext);
        assert!(buf_ext.iter().all(|v| v.is_finite() && v.abs() < 1.0));
        assert!((dsp_extreme.rg_linear - db_to_linear(24.0)).abs() < 1e-6);
    }

    #[test]
    fn replay_gain_bypasses_100_percent_in_bit_perfect() {
        let orig = vec![0.123456789, -0.654321987, 0.8, -0.4];
        let mut dsp_bp = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                replay_gain_db: -9.0,
                replay_gain_preamp_db: 4.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut buf = orig.clone();
        dsp_bp.process_interleaved_f64(&mut buf);
        for (a, b) in orig.iter().zip(buf.iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
    }

    #[test]
    fn seek_reset_preserves_negative_preamp_and_ramps_smoothly() {
        let cfg = DspConfig {
            bit_perfect: false,
            peq_enabled: true,
            peq_preamp_db: -10.0,
            peq_filters: vec![PeqFilterSpec {
                enabled: true,
                filter_type: FilterType::Peaking,
                freq_hz: 1000.0,
                gain_db: 6.0,
                q: 1.0,
            }],
            ..DspConfig::default()
        };
        let mut dsp = DspPipeline::new(cfg.clone(), 48_000, 2);
        let expected_preamp = db_to_linear(-10.0);

        // Build a 1000 Hz stereo sine wave at 0.8 amplitude (2048 frames ≈ 42.6 ms).
        let frames = 2048usize;
        let make_sine = || {
            let mut buf = Vec::with_capacity(frames * 2);
            for i in 0..frames {
                let s = 0.8 * (2.0 * PI * 1000.0 * (i as f64) / 48_000.0).sin();
                buf.push(s);
                buf.push(s);
            }
            buf
        };

        let mut first_buf = make_sine();
        dsp.process_interleaved_f64(&mut first_buf);

        // Simulate seek: reset DSP state, then hot-sync identical config (must not drop preamp).
        dsp.reset();
        dsp.update_config(cfg);
        assert!((dsp.preamp_linear - expected_preamp).abs() < 1e-12);

        let mut post_seek = make_sine();
        dsp.process_interleaved_f64(&mut post_seek);

        // First frame after reset starts strictly at 0.0 (no step-response click/spike).
        assert_eq!(post_seek[0], 0.0);
        assert_eq!(post_seek[1], 0.0);

        // Peak across entire post-seek buffer stays bounded under preamp + peaking boost (< 0.70, never ~1.0).
        let peak = post_seek.iter().copied().map(f64::abs).fold(0.0f64, f64::max);
        assert!(peak < 0.70, "Post-seek peak exceeded safe preamp bound: {peak}");

        // Steady-state after the ~9 ms fade-in reaches expected attenuated level (~0.8 * -4 dB ≈ 0.505).
        let early_peak = post_seek[..100].iter().copied().map(f64::abs).fold(0.0f64, f64::max);
        let tail_peak = post_seek[2000..].iter().copied().map(f64::abs).fold(0.0f64, f64::max);
        assert!(
            early_peak < tail_peak * 0.35,
            "Expected smooth ramp from 0: early_peak={early_peak}, tail_peak={tail_peak}"
        );
        assert!(
            tail_peak > 0.35 && tail_peak < 0.60,
            "Unexpected steady-state attenuated peak: {tail_peak}"
        );
    }

    #[test]
    fn apply_digital_volume_only_ramps_smoothly_without_step_click() {
        let mut dsp = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                digital_volume_db: 0.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        // Step target down sharply from 0 dB to -20 dB (linear ~0.1) on full-scale DC.
        dsp.update_config(DspConfig {
            bit_perfect: true,
            digital_volume_db: -20.0,
            ..DspConfig::default()
        });
        let mut buf = vec![1.0f64; 4096 * 2];
        dsp.apply_digital_volume_only(&mut buf);

        let mut max_jump = 0.0f64;
        for f in 1..4096 {
            max_jump = max_jump.max((buf[f * 2] - buf[(f - 1) * 2]).abs());
        }
        // Without smoothing, first frame jumps ~0.9; with ~6ms ramp, step is < 0.02.
        assert!(max_jump < 0.02, "digital volume step too abrupt: max_jump={max_jump}");
        assert!(
            (buf[buf.len() - 2] - db_to_linear(-20.0)).abs() < 0.01,
            "expected tail near -20 dB, got {}",
            buf[buf.len() - 2]
        );
    }

    #[test]
    fn fir_convolver_resamples_ir_preserving_dc_gain() {
        let mut taps = vec![0.0f64; 64];
        taps[0] = 0.25;
        taps[1] = 0.25;
        taps[2] = 0.25;
        taps[3] = 0.25;
        let ir = ImpulseResponse {
            sample_rate: 44_100,
            left: taps.clone(),
            right: taps,
        };
        let resampled = resample_ir(&ir, 96_000);
        assert_eq!(resampled.sample_rate, 96_000);
        let orig_dc: f64 = ir.left.iter().sum();
        let new_dc: f64 = resampled.left.iter().sum();
        assert!(
            (new_dc - orig_dc).abs() < 0.08,
            "IR DC gain drifted after resampling: orig={orig_dc}, new={new_dc}"
        );
        let _conv = FirConvolver::from_ir_for_sample_rate(&ir, 96_000);
    }

    #[test]
    fn duck_gain_independent_and_ramp_tracking() {
        let mut dsp = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                digital_volume_db: -6.0,
                duck_gain_db: 0.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        dsp.update_config(DspConfig {
            bit_perfect: true,
            digital_volume_db: -6.0,
            duck_gain_db: -12.0,
            ..DspConfig::default()
        });
        assert!(dsp.has_pending_gain_or_seek_ramp());
        let mut buf = vec![1.0f64; 4096 * 2];
        dsp.apply_digital_volume_only(&mut buf);
        let expected = db_to_linear(-6.0) * db_to_linear(-12.0);
        assert!(
            (buf[buf.len() - 2] - expected).abs() < 0.005,
            "expected -18 dB combined linear {expected}, got {}",
            buf[buf.len() - 2]
        );

        // Lifting duck gain back to 0 dB must keep pending ramp true until converged.
        dsp.update_config(DspConfig {
            bit_perfect: true,
            digital_volume_db: -6.0,
            duck_gain_db: 0.0,
            ..DspConfig::default()
        });
        assert!(dsp.has_pending_gain_or_seek_ramp());
        dsp.snap_duck_gain();
        dsp.update_config(DspConfig {
            bit_perfect: true,
            digital_volume_db: 0.0,
            duck_gain_db: 0.0,
            ..DspConfig::default()
        });
        let mut tail = vec![1.0f64; 4096 * 2];
        dsp.apply_digital_volume_only(&mut tail);
        assert!(!dsp.has_pending_gain_or_seek_ramp());
    }

    #[test]
    fn reset_arms_fade_for_digital_volume_or_ducking() {
        let mut dsp_dig = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                digital_volume_db: -10.0,
                duck_gain_db: 0.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        dsp_dig.reset();
        assert!(dsp_dig.has_pending_gain_or_seek_ramp());
        let mut buf = vec![1.0f64; 16 * 2];
        dsp_dig.apply_digital_volume_only(&mut buf);
        assert!(buf[0].abs() < 0.001, "seek reset fade should start at 0, got {}", buf[0]);

        let mut dsp_duck = DspPipeline::new(
            DspConfig {
                bit_perfect: true,
                digital_volume_db: 0.0,
                duck_gain_db: -12.0,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        dsp_duck.reset();
        assert!(dsp_duck.has_pending_gain_or_seek_ramp());
        let mut buf2 = vec![1.0f64; 16 * 2];
        dsp_duck.apply_digital_volume_only(&mut buf2);
        assert!(buf2[0].abs() < 0.001, "duck reset fade should start at 0, got {}", buf2[0]);
    }

    #[test]
    fn safe_headroom_is_bit_exact_under_the_ceiling_and_holds_peaks() {
        assert!(!safe_headroom_enabled(true, false, true, true, true));
        assert!(!safe_headroom_enabled(false, true, true, true, true));
        assert!(safe_headroom_enabled(false, false, true, false, false));
        assert!(!safe_headroom_enabled(false, false, false, false, false));

        let mut guard = SafeHeadroom::new();
        let mut quiet = vec![0.25_f64, -0.5, 0.1, -0.2];
        let before = quiet.clone();
        assert!(guard.process(&mut quiet, 2));
        assert_eq!(quiet, before);
        assert_eq!(guard.gain(), 1.0);

        let mut hot = vec![0.0_f64; 512 * 2];
        for s in hot.iter_mut().skip(400 * 2) {
            *s = 2.0;
        }
        assert!(!guard.process(&mut hot, 2));
        let peak = hot.iter().fold(0.0_f64, |m, s| m.max(s.abs()));
        let ceiling = db_to_linear(SAFE_HEADROOM_CEILING_DB);
        assert!(peak <= ceiling + 1e-6, "peak {peak} ceiling {ceiling}");
        assert!(hot.iter().take(32).all(|s| s.abs() < 0.2));

        // Regression test: peak at frame 1000 after 600 silent frames must still be clamped <= ceiling.
        let mut late_guard = SafeHeadroom::new();
        late_guard.set_sample_rate(48_000.0);
        let mut late = vec![0.0_f64; 2048 * 2];
        late[1000 * 2] = 2.0;
        late[1000 * 2 + 1] = -2.0;
        assert!(!late_guard.process(&mut late, 2));
        let late_peak = late.iter().fold(0.0_f64, |m, s| m.max(s.abs()));
        assert!(
            late_peak <= ceiling + 1e-6,
            "late peak {late_peak} exceeded ceiling {ceiling}"
        );

        // Inside DspPipeline, a signal between -0.5 dB and -0.1 dB (e.g. 0.97) with SafeHeadroom
        // active must stay bit-exact without soft_limit_f64 knee distortion.
        let mut dsp = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                peq_enabled: true,
                peq_filters: vec![PeqFilterSpec {
                    enabled: true,
                    filter_type: FilterType::Peaking,
                    freq_hz: 1_000.0,
                    q: 1.0,
                    gain_db: 0.0,
                }],
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        let mut clean = vec![0.97_f64; 32 * 2];
        dsp.process_interleaved_f64(&mut clean);
        assert!(
            (clean[31 * 2] - 0.97).abs() < 1e-6,
            "expected SafeHeadroom path to stay linear at 0.97, got {}",
            clean[31 * 2]
        );
    }

    #[test]
    fn matched_biquad_holds_the_highs_at_44k_and_48k_and_stays_stable() {
        for &rate in &[44_100.0_f64, 48_000.0] {
            for &fc in &[1_000.0, 10_000.0, 16_000.0] {
                for &gain in &[6.0, -6.0, 12.0, -12.0, 0.1] {
                    for kind in [FilterType::Peaking, FilterType::LowShelf, FilterType::HighShelf] {
                        match matched_biquad(kind, rate, fc, 0.707, gain) {
                            Some((b0, b1, b2, a1, a2)) => {
                                assert!(
                                    coeffs_stable(b0, b1, b2, a1, a2),
                                    "{kind:?} {rate} {fc} {gain}"
                                );
                            }
                            None => {
                                let bq = BiquadFilter::from_spec(
                                    &PeqFilterSpec {
                                        enabled: true,
                                        filter_type: kind,
                                        freq_hz: fc,
                                        gain_db: gain,
                                        q: 0.707,
                                    },
                                    rate,
                                    1,
                                );
                                assert!(
                                    coeffs_stable(bq.b0, bq.b1, bq.b2, bq.a1, bq.a2),
                                    "RBJ fallback must stay stable"
                                );
                            }
                        }
                    }
                }
            }
            // Vicanek matched peaking at 16 kHz, Q=0.707, +6 dB: no low-end blowup, exact peak, de-cramped Nyquist.
            let (b0, b1, b2, a1, a2) = vicanek_matched_peaking(rate, 16_000.0, 0.707, 6.0).unwrap();
            let low_db = biquad_magnitude_db(b0, b1, b2, a1, a2, 2.0 * PI * 1_000.0 / rate);
            let peak_db = biquad_magnitude_db(b0, b1, b2, a1, a2, 2.0 * PI * 16_000.0 / rate);
            let nyq_db = biquad_magnitude_db(b0, b1, b2, a1, a2, PI);
            assert!(low_db.abs() < 0.5, "1 kHz blowup {low_db} dB at {rate}");
            assert!((peak_db - 6.0).abs() < 0.01, "16 kHz peak {peak_db} dB at {rate}");
            assert!(nyq_db > 4.0, "Nyquist de-cramping lost: {nyq_db} dB at {rate}");

            // Exact boost/cut reciprocity across spectrum.
            let (cb0, cb1, cb2, ca1, ca2) =
                vicanek_matched_peaking(rate, 16_000.0, 0.707, -6.0).unwrap();
            for &f in &[100.0, 1_000.0, 8_000.0, 16_000.0, 20_000.0] {
                let w = 2.0 * PI * f / rate;
                let sum = biquad_magnitude_db(b0, b1, b2, a1, a2, w)
                    + biquad_magnitude_db(cb0, cb1, cb2, ca1, ca2, w);
                assert!(sum.abs() < 0.01, "peaking reciprocity error {sum} dB at {f} Hz / {rate}");
            }

            // Shelves stay on exact RBJ: ±6 dB at f0 for ±12 dB shelf, exact Nyquist, 0 dB reciprocity, no Q=2 spike.
            for &gain in &[12.0_f64, -12.0] {
                let pos = BiquadFilter::from_spec(
                    &PeqFilterSpec {
                        enabled: true,
                        filter_type: FilterType::HighShelf,
                        freq_hz: 8_000.0,
                        gain_db: gain,
                        q: 0.707,
                    },
                    rate,
                    1,
                );
                let neg = BiquadFilter::from_spec(
                    &PeqFilterSpec {
                        enabled: true,
                        filter_type: FilterType::HighShelf,
                        freq_hz: 8_000.0,
                        gain_db: -gain,
                        q: 0.707,
                    },
                    rate,
                    1,
                );
                let w0 = 2.0 * PI * 8_000.0 / rate;
                let at_f0 = biquad_magnitude_db(pos.b0, pos.b1, pos.b2, pos.a1, pos.a2, w0);
                let at_nyq = biquad_magnitude_db(pos.b0, pos.b1, pos.b2, pos.a1, pos.a2, PI);
                let recip = at_f0 + biquad_magnitude_db(neg.b0, neg.b1, neg.b2, neg.a1, neg.a2, w0);
                assert!((at_f0 - gain * 0.5).abs() < 0.1, "shelf @f0 {at_f0} vs {} at {rate}", gain * 0.5);
                assert!((at_nyq - gain).abs() < 0.1, "shelf @Nyq {at_nyq} vs {gain} at {rate}");
                assert!(recip.abs() < 0.01, "shelf reciprocity {recip} at {rate}");
            }
            let q2 = BiquadFilter::from_spec(
                &PeqFilterSpec {
                    enabled: true,
                    filter_type: FilterType::HighShelf,
                    freq_hz: 8_000.0,
                    gain_db: 12.0,
                    q: 2.0,
                },
                rate,
                1,
            );
            let q2_f0 = biquad_magnitude_db(q2.b0, q2.b1, q2.b2, q2.a1, q2.a2, 2.0 * PI * 8_000.0 / rate);
            assert!(
                (q2_f0 - 6.0).abs() < 0.2,
                "HighShelf Q=2 spiked at f0: {q2_f0} dB at {rate}"
            );
        }
        assert!(vicanek_matched_peaking(44_100.0, 1_000.0, 0.7, f64::NAN).is_none());
        assert!(matched_biquad(FilterType::Peaking, 44_100.0, 1_000.0, 0.7, 0.0).is_none());
        assert!(!use_matched_biquad(44_100.0, FilterType::LowShelf));
        assert!(!use_matched_biquad(44_100.0, FilterType::HighShelf));
        let edge = BiquadFilter::from_spec(
            &PeqFilterSpec {
                enabled: true,
                filter_type: FilterType::HighShelf,
                freq_hz: 20_000.0,
                gain_db: 30.0,
                q: 0.05,
            },
            44_100.0,
            2,
        );
        assert!(edge.b0.is_finite() && edge.a1.is_finite() && edge.a2.is_finite());
    }

    #[test]
    fn hot_dsp_toggle_arms_a_relay_dip_instead_of_a_step() {
        let mut dsp = DspPipeline::new(
            DspConfig {
                bit_perfect: false,
                peq_enabled: false,
                ..DspConfig::default()
            },
            48_000,
            2,
        );
        assert!(!dsp.has_pending_gain_or_seek_ramp());
        dsp.update_config(DspConfig {
            bit_perfect: false,
            peq_enabled: true,
            peq_filters: vec![PeqFilterSpec {
                enabled: true,
                filter_type: FilterType::Peaking,
                freq_hz: 1000.0,
                q: 1.0,
                gain_db: 3.0,
            }],
            ..DspConfig::default()
        });
        assert!(dsp.relay.active());
        assert!(dsp.has_pending_gain_or_seek_ramp());
        // Topology change starts cleanly at zero (Silence -> FadeIn), no sample-0 step.
        let mut buf = vec![0.5_f64; 8];
        dsp.process_interleaved_f64(&mut buf);
        assert_eq!(buf[0], 0.0, "relay after reset must start at 0.0, got {}", buf[0]);

        // Settle through the dip and populate biquad state.
        let mut settle = vec![0.25_f64; 1024 * 2];
        dsp.process_interleaved_f64(&mut settle);
        assert!(!dsp.relay.active());
        let z1_before = dsp.biquads[0].z1.clone();
        assert!(z1_before.iter().any(|&v| v.abs() > 1e-6));

        // Dragging a PEQ slider (same band count & filter type) updates coefficients in place
        // without clearing z1/z2 or arming RelayDip.
        dsp.update_config(DspConfig {
            bit_perfect: false,
            peq_enabled: true,
            peq_filters: vec![PeqFilterSpec {
                enabled: true,
                filter_type: FilterType::Peaking,
                freq_hz: 1200.0,
                q: 1.2,
                gain_db: 4.0,
            }],
            ..DspConfig::default()
        });
        assert!(!dsp.relay.active(), "PEQ slider drag must not trigger RelayDip");
        assert_eq!(dsp.biquads[0].z1, z1_before, "PEQ slider drag must preserve z1 state");
    }
}
