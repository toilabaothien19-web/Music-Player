//! Pop-free transitions for USB Exclusive and hot DSP changes.
//!
//! None of this sends a volume `SET_CUR`. A clock or altsetting change may
//! mute, and only when the Feature Unit actually has a mute control.

/// Short enough that a skip does not feel late, long enough to hide a step.
pub const ANTI_POP_FADE_MS: f64 = 6.0;
/// ESS-class PLLs (QX13 / ES9027SPRO) need a moment after the clock moves.
/// 45 ms, not 25: the XMOS/ESS lock is not done at 25 ms and a too-short
/// settle is what still clicks on a sample-rate change.
pub const PLL_SETTLE_MS: u64 = 45;
/// How long an in-flight isochronous URB must keep running after MUTE=1 so
/// the ESS soft-mute can reach true zero before DISCARDURB cuts the pipe.
pub const MUTE_SETTLE_MS: u64 = 20;
/// Opening silence is submitted while the DAC is still muted. Give that URB
/// time to sit in the pipe before MUTE=0, or the first music sample pops.
pub const SILENCE_INTO_MUTE_MS: u64 = 15;
pub const RELAY_FADE_MS: f64 = 5.0;
pub const RELAY_SILENCE_MS: f64 = 2.0;

/// What a sample-rate or altsetting change is allowed to do, in order.
/// `SetVolume` is intentionally absent: `fixed_100` and this path never
/// write a volume `SET_CUR`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockChangeStep {
    /// `SET_CUR(MUTE = 1)`, only when the Feature Unit supports mute.
    MuteOn,
    ChangeAlt,
    /// Wait [`PLL_SETTLE_MS`] for the DAC clock to lock.
    SettlePll,
    /// One isochronous URB of zeros. Not submitted inside `open` — the first
    /// real PCM write does it, after the HTTP prebuffer, while mute is still on.
    SilenceUrb,
    /// `SET_CUR(MUTE = 0)`. Deferred to that same first PCM write.
    MuteOff,
}

pub fn clock_change_steps(mute_supported: bool) -> Vec<ClockChangeStep> {
    let mut steps = Vec::with_capacity(5);
    if mute_supported {
        steps.push(ClockChangeStep::MuteOn);
    }
    steps.push(ClockChangeStep::ChangeAlt);
    steps.push(ClockChangeStep::SettlePll);
    steps.push(ClockChangeStep::SilenceUrb);
    if mute_supported {
        steps.push(ClockChangeStep::MuteOff);
    }
    steps
}

pub fn fade_frames(sample_rate: u32, fade_ms: f64) -> usize {
    let rate = u32::max(sample_rate, 1) as f64;
    let ms = if fade_ms.is_finite() && fade_ms > 0.0 {
        fade_ms
    } else {
        ANTI_POP_FADE_MS
    };
    ((rate * ms / 1000.0).round() as usize).clamp(1, 48_000)
}

/// Raised-cosine fade of the last `fade_frames` down to zero. Earlier frames
/// are left untouched. `channels == 0` is treated as mono.
pub fn fade_interleaved_tail(samples: &mut [i32], channels: usize, fade_frames: usize) {
    let ch = channels.max(1);
    if samples.is_empty() || fade_frames == 0 {
        return;
    }
    let frames = samples.len() / ch;
    if frames == 0 {
        return;
    }
    let n = fade_frames.min(frames);
    let start = frames - n;
    for i in 0..n {
        // Last frame is exactly 0. `i / n` would stop one step short.
        let t = (i + 1) as f64 / n as f64;
        let g = 0.5 + 0.5 * (t * std::f64::consts::PI).cos();
        for c in 0..ch {
            let idx = (start + i) * ch + c;
            samples[idx] = ((samples[idx] as f64) * g).round() as i32;
        }
    }
}

pub fn silence_pcm(frames: usize, channels: usize) -> Vec<i32> {
    vec![0; frames.saturating_mul(channels.max(1))]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayStage {
    Idle,
    FadeOut,
    Silence,
    FadeIn,
}

#[derive(Debug, Clone, Copy)]
pub struct RelayDip {
    pub stage: RelayStage,
    pub pos: usize,
    pub fade_frames: usize,
    pub silence_frames: usize,
}

impl RelayDip {
    pub fn idle() -> Self {
        Self {
            stage: RelayStage::Idle,
            pos: 0,
            fade_frames: 1,
            silence_frames: 1,
        }
    }

    pub fn start(sample_rate: u32) -> Self {
        Self {
            stage: RelayStage::FadeOut,
            pos: 0,
            fade_frames: fade_frames(sample_rate, RELAY_FADE_MS),
            silence_frames: fade_frames(sample_rate, RELAY_SILENCE_MS),
        }
    }

    /// Starts directly at zero and fades back up after a filter rebuild/topology swap,
    /// avoiding a full-volume step discontinuity on sample 0 before the dip.
    pub fn start_after_reset(sample_rate: u32) -> Self {
        Self {
            stage: RelayStage::Silence,
            pos: 0,
            fade_frames: fade_frames(sample_rate, RELAY_FADE_MS),
            silence_frames: fade_frames(sample_rate, RELAY_SILENCE_MS),
        }
    }

    pub fn active(self) -> bool {
        self.stage != RelayStage::Idle
    }

    /// Gain for this frame, then advance. Cosine ramps, exact zero in the middle.
    pub fn next_gain(&mut self) -> f64 {
        match self.stage {
            RelayStage::Idle => 1.0,
            RelayStage::FadeOut => {
                let n = self.fade_frames.max(1);
                let t = self.pos as f64 / n as f64;
                let g = 0.5 + 0.5 * (t * std::f64::consts::PI).cos();
                self.pos += 1;
                if self.pos >= n {
                    self.stage = RelayStage::Silence;
                    self.pos = 0;
                }
                g.clamp(0.0, 1.0)
            }
            RelayStage::Silence => {
                self.pos += 1;
                if self.pos >= self.silence_frames.max(1) {
                    self.stage = RelayStage::FadeIn;
                    self.pos = 0;
                }
                0.0
            }
            RelayStage::FadeIn => {
                let n = self.fade_frames.max(1);
                let t = self.pos as f64 / n as f64;
                let g = 0.5 - 0.5 * (t * std::f64::consts::PI).cos();
                self.pos += 1;
                if self.pos >= n {
                    self.stage = RelayStage::Idle;
                    self.pos = 0;
                }
                g.clamp(0.0, 1.0)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_change_mutes_only_when_the_feature_unit_can_and_never_sets_volume() {
        let with_mute = clock_change_steps(true);
        assert_eq!(
            with_mute,
            vec![
                ClockChangeStep::MuteOn,
                ClockChangeStep::ChangeAlt,
                ClockChangeStep::SettlePll,
                ClockChangeStep::SilenceUrb,
                ClockChangeStep::MuteOff,
            ]
        );
        let without = clock_change_steps(false);
        assert!(!without.contains(&ClockChangeStep::MuteOn));
        assert!(!without.contains(&ClockChangeStep::MuteOff));
        assert!(without.contains(&ClockChangeStep::SilenceUrb));
        assert_eq!(PLL_SETTLE_MS, 45);
        assert_eq!(MUTE_SETTLE_MS, 20);
        assert_eq!(SILENCE_INTO_MUTE_MS, 15);
        // 5–8 ms, not a long ramp and not a single sample.
        let frames = fade_frames(48_000, ANTI_POP_FADE_MS);
        assert!((240..=384).contains(&frames), "frames={frames}");
    }

    #[test]
    fn fade_tail_ends_at_zero_and_keeps_the_start() {
        let mut samples = vec![10_000i32, -10_000, 20_000, -20_000, 30_000, -30_000];
        fade_interleaved_tail(&mut samples, 2, 2);
        assert_eq!(&samples[..2], &[10_000, -10_000]);
        assert_eq!(&samples[4..], &[0, 0]);
        assert!(samples[2].abs() < 20_000);
    }

    #[test]
    fn relay_dip_goes_out_then_silent_then_back_to_unity() {
        let mut dip = RelayDip::start(48_000);
        let mut gains = Vec::new();
        let mut saw_zero = false;
        for _ in 0..fade_frames(48_000, RELAY_FADE_MS) * 2 + fade_frames(48_000, RELAY_SILENCE_MS) + 2
        {
            gains.push(dip.next_gain());
            if gains.last() == Some(&0.0) {
                saw_zero = true;
            }
            if !dip.active() {
                break;
            }
        }
        assert!(saw_zero);
        assert!(!dip.active());
        assert!(gains.first().unwrap() > &0.9);
        assert!(gains.last().unwrap() > &0.9);
        // No step from full scale straight to zero on the first frame.
        assert!(gains[0] - gains[1] < 0.2);
    }
}
