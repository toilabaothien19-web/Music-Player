//! `audio_core`: Audiophile Rust playback engine combining UAPP-style direct `usbdevfs`
//! UAC1/UAC2 Bit-Perfect USB Audio and Salt Player-style multi-output + 64-bit DSP.

pub mod antipop;
pub mod cue;
pub mod decoder;
pub mod dsd;
pub mod dsp;
pub mod engine;
pub mod jni_bridge;
pub mod lan;
pub mod lyrics;
pub mod resampler;
pub mod sacd;
pub mod sink;
pub mod tags;
pub mod usb_ioctl;
pub mod usb_uac;

pub use engine::{AudioEngine, DiagnosticsSnapshot, SignalPathSnapshot};
pub use sink::{AudioSink, NegotiatedFormat, OutputMode, SinkTelemetry, StreamConfig};
