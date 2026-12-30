//! High-quality 64-bit float (`f64`) sinc resampler wrapper powered by `rubato`.
//!
//! Engaged only when:
//! - The target sink does not natively support the source sample rate, OR
//! - The user explicitly selects a fixed target sample rate (with Bit-Perfect disabled).

use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};

pub struct HighQualityResampler {
    in_rate: u32,
    out_rate: u32,
    channels: usize,
    chunk_size: usize,
    inner: SincFixedIn<f64>,
    in_planar: Vec<Vec<f64>>,
    pending_interleaved: Vec<f64>,
}

impl HighQualityResampler {
    pub fn new(in_rate: u32, out_rate: u32, channels: usize) -> Result<Self, String> {
        if in_rate == 0 || out_rate == 0 || channels == 0 {
            return Err("Invalid resampler parameters".to_string());
        }
        let chunk_size = 1024usize;
        let params = SincInterpolationParameters {
            sinc_len: 128,
            f_cutoff: 0.95,
            interpolation: SincInterpolationType::Linear,
            oversampling_factor: 128,
            window: WindowFunction::BlackmanHarris2,
        };
        let ratio = (out_rate as f64) / (in_rate as f64);
        let inner = SincFixedIn::<f64>::new(ratio, 2.0, params, chunk_size, channels)
            .map_err(|e| format!("Failed to init rubato resampler: {e}"))?;

        Ok(Self {
            in_rate,
            out_rate,
            channels,
            chunk_size,
            inner,
            in_planar: vec![Vec::with_capacity(chunk_size); channels],
            pending_interleaved: Vec::with_capacity(chunk_size * channels * 2),
        })
    }

    pub fn in_rate(&self) -> u32 {
        self.in_rate
    }

    pub fn out_rate(&self) -> u32 {
        self.out_rate
    }

    pub fn reset(&mut self) {
        self.pending_interleaved.clear();
        self.inner.reset();
    }

    /// Resamples interleaved `f64` input frames, returning interleaved `f64` output frames.
    pub fn process(&mut self, input_interleaved: &[f64]) -> Result<Vec<f64>, String> {
        self.pending_interleaved.extend_from_slice(input_interleaved);
        let frame_stride = self.channels;
        let chunk_samples = self.chunk_size * frame_stride;
        let mut out_interleaved = Vec::new();

        while self.pending_interleaved.len() >= chunk_samples {
            for ch in &mut self.in_planar {
                ch.clear();
            }
            for frame in self.pending_interleaved[..chunk_samples].chunks_exact(frame_stride) {
                for (c, &sample) in frame.iter().enumerate() {
                    self.in_planar[c].push(sample);
                }
            }
            self.pending_interleaved.drain(..chunk_samples);

            let resampled = self
                .inner
                .process(&self.in_planar, None)
                .map_err(|e| format!("Resampler error: {e}"))?;

            let out_frames = resampled[0].len();
            out_interleaved.reserve(out_frames * frame_stride);
            for f in 0..out_frames {
                for ch in &resampled {
                    out_interleaved.push(ch[f]);
                }
            }
        }

        Ok(out_interleaved)
    }

    /// Flushes any residual frames held in `pending_interleaved` at end-of-stream.
    pub fn flush(&mut self) -> Result<Vec<f64>, String> {
        if self.pending_interleaved.is_empty() {
            return Ok(Vec::new());
        }
        let frame_stride = self.channels;
        let rem_frames = self.pending_interleaved.len() / frame_stride;
        if rem_frames == 0 {
            self.pending_interleaved.clear();
            return Ok(Vec::new());
        }
        for ch in &mut self.in_planar {
            ch.clear();
        }
        for frame in self.pending_interleaved.chunks_exact(frame_stride) {
            for (c, &sample) in frame.iter().enumerate() {
                self.in_planar[c].push(sample);
            }
        }
        self.pending_interleaved.clear();

        let resampled = self
            .inner
            .process_partial(Some(&self.in_planar), None)
            .map_err(|e| format!("Resampler flush error: {e}"))?;

        let out_frames = resampled.first().map(|c| c.len()).unwrap_or(0);
        let mut out_interleaved = Vec::with_capacity(out_frames * frame_stride);
        for f in 0..out_frames {
            for ch in &resampled {
                out_interleaved.push(ch[f]);
            }
        }
        Ok(out_interleaved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flush_drains_residual_frames() {
        let mut r = HighQualityResampler::new(44_100, 96_000, 2).expect("init resampler");
        // Feed fewer than chunk_size (1024) frames so process() holds them pending.
        let input: Vec<f64> = (0..300)
            .flat_map(|i| {
                let s = (i as f64 * 0.05).sin() * 0.5;
                [s, s]
            })
            .collect();
        let mid = r.process(&input).expect("process");
        assert!(mid.is_empty(), "expected frames buffered before flush");
        let flushed = r.flush().expect("flush");
        assert!(!flushed.is_empty(), "expected residual frames emitted on flush");
        assert_eq!(flushed.len() % 2, 0);
        // Second flush after draining must return empty.
        let empty = r.flush().expect("second flush");
        assert!(empty.is_empty());
    }
}
