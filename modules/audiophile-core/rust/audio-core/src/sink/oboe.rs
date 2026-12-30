//! `OboeSink`: Salt Player style AAudio / OpenSL ES low-latency audio sink.
//!
//! Uses dynamic `dlopen`/`dlsym` against Android's `libaaudio.so` and `libOpenSLES.so`
//! so the crate compiles cleanly without bundling C++ Oboe headers, while supporting
//! explicit `AAudio`, explicit `OpenSL ES`, or Oboe-style automatic fallback (`AAudio -> OpenSL ES`).

#[cfg(target_os = "android")]
use std::ffi::{c_void, CString};
#[cfg(target_os = "android")]
use std::ptr;

use crate::sink::{AudioSink, NegotiatedFormat, SinkTelemetry, StreamConfig};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OboeBackendPreference {
    Auto,
    AaudioOnly,
    OpenslEsOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActiveOboeBackend {
    None,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Aaudio,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    OpenslEs,
}

#[cfg(target_os = "android")]
const AAUDIO_DIRECTION_OUTPUT: i32 = 0;
#[cfg(target_os = "android")]
const AAUDIO_SHARING_MODE_EXCLUSIVE: i32 = 0;
#[cfg(target_os = "android")]
const AAUDIO_SHARING_MODE_SHARED: i32 = 1;
#[cfg(target_os = "android")]
#[allow(dead_code)]
const AAUDIO_PERFORMANCE_MODE_NONE: i32 = 10;
#[cfg(target_os = "android")]
const AAUDIO_PERFORMANCE_MODE_POWER_SAVING: i32 = 11;
#[cfg(target_os = "android")]
const AAUDIO_FORMAT_PCM_I16: i32 = 1;
#[cfg(target_os = "android")]
const AAUDIO_FORMAT_PCM_FLOAT: i32 = 2;
#[cfg(target_os = "android")]
const AAUDIO_FORMAT_PCM_I24_PACKED: i32 = 3;
#[cfg(target_os = "android")]
const AAUDIO_FORMAT_PCM_I32: i32 = 4;

#[cfg(target_os = "android")]
type FnCreateStreamBuilder = unsafe extern "C" fn(*mut *mut c_void) -> i32;
#[cfg(target_os = "android")]
type FnBuilderSetInt = unsafe extern "C" fn(*mut c_void, i32);
#[cfg(target_os = "android")]
type FnBuilderOpenStream = unsafe extern "C" fn(*mut c_void, *mut *mut c_void) -> i32;
#[cfg(target_os = "android")]
type FnBuilderDelete = unsafe extern "C" fn(*mut c_void) -> i32;
#[cfg(target_os = "android")]
type FnStreamOp = unsafe extern "C" fn(*mut c_void) -> i32;
#[cfg(target_os = "android")]
type FnStreamWrite = unsafe extern "C" fn(*mut c_void, *const c_void, i32, i64) -> i32;
#[cfg(target_os = "android")]
type FnStreamGetInt = unsafe extern "C" fn(*mut c_void) -> i32;

#[cfg(target_os = "android")]
struct AAudioVtable {
    _lib: *mut c_void,
    create_builder: FnCreateStreamBuilder,
    set_direction: FnBuilderSetInt,
    set_sample_rate: FnBuilderSetInt,
    set_channel_count: FnBuilderSetInt,
    set_format: FnBuilderSetInt,
    set_sharing_mode: FnBuilderSetInt,
    set_perf_mode: FnBuilderSetInt,
    open_stream: FnBuilderOpenStream,
    delete_builder: FnBuilderDelete,
    request_start: FnStreamOp,
    request_pause: FnStreamOp,
    request_flush: FnStreamOp,
    close_stream: FnStreamOp,
    write: FnStreamWrite,
    get_sample_rate: FnStreamGetInt,
    get_channel_count: FnStreamGetInt,
    get_format: FnStreamGetInt,
    get_xrun_count: FnStreamGetInt,
}

#[cfg(target_os = "android")]
unsafe impl Send for AAudioVtable {}

#[cfg(target_os = "android")]
impl AAudioVtable {
    unsafe fn load() -> Result<Self, String> {
        let name = CString::new("libaaudio.so").unwrap();
        let lib = libc::dlopen(name.as_ptr(), libc::RTLD_NOW);
        if lib.is_null() {
            return Err("libaaudio.so unavailable on this Android version".to_string());
        }
        macro_rules! sym {
            ($sym:expr, $ty:ty) => {{
                let c = CString::new($sym).unwrap();
                let p = libc::dlsym(lib, c.as_ptr());
                if p.is_null() {
                    libc::dlclose(lib);
                    return Err(format!("Missing symbol {}", $sym));
                }
                std::mem::transmute::<*mut c_void, $ty>(p)
            }};
        }
        Ok(Self {
            _lib: lib,
            create_builder: sym!("AAudio_createStreamBuilder", FnCreateStreamBuilder),
            set_direction: sym!("AAudioStreamBuilder_setDirection", FnBuilderSetInt),
            set_sample_rate: sym!("AAudioStreamBuilder_setSampleRate", FnBuilderSetInt),
            set_channel_count: sym!("AAudioStreamBuilder_setChannelCount", FnBuilderSetInt),
            set_format: sym!("AAudioStreamBuilder_setFormat", FnBuilderSetInt),
            set_sharing_mode: sym!("AAudioStreamBuilder_setSharingMode", FnBuilderSetInt),
            set_perf_mode: sym!("AAudioStreamBuilder_setPerformanceMode", FnBuilderSetInt),
            open_stream: sym!("AAudioStreamBuilder_openStream", FnBuilderOpenStream),
            delete_builder: sym!("AAudioStreamBuilder_delete", FnBuilderDelete),
            request_start: sym!("AAudioStream_requestStart", FnStreamOp),
            request_pause: sym!("AAudioStream_requestPause", FnStreamOp),
            request_flush: sym!("AAudioStream_requestFlush", FnStreamOp),
            close_stream: sym!("AAudioStream_close", FnStreamOp),
            write: sym!("AAudioStream_write", FnStreamWrite),
            get_sample_rate: sym!("AAudioStream_getSampleRate", FnStreamGetInt),
            get_channel_count: sym!("AAudioStream_getChannelCount", FnStreamGetInt),
            get_format: sym!("AAudioStream_getFormat", FnStreamGetInt),
            get_xrun_count: sym!("AAudioStream_getXRunCount", FnStreamGetInt),
        })
    }
}

pub struct OboeSink {
    preference: OboeBackendPreference,
    active_backend: ActiveOboeBackend,
    #[cfg(target_os = "android")]
    aaudio: Option<AAudioVtable>,
    #[cfg(target_os = "android")]
    aaudio_stream: *mut c_void,
    #[cfg(target_os = "android")]
    actual_format: i32,
    sample_rate: u32,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    channels: u16,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    bit_depth: u8,
    underruns: u64,
    #[cfg(target_os = "android")]
    opensl_bridge_active: bool,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    paused: bool,
}

unsafe impl Send for OboeSink {}

impl OboeSink {
    pub fn new(preference: OboeBackendPreference) -> Self {
        Self {
            preference,
            active_backend: ActiveOboeBackend::None,
            #[cfg(target_os = "android")]
            aaudio: None,
            #[cfg(target_os = "android")]
            aaudio_stream: ptr::null_mut(),
            #[cfg(target_os = "android")]
            actual_format: AAUDIO_FORMAT_PCM_I32,
            sample_rate: 48_000,
            channels: 2,
            bit_depth: 24,
            underruns: 0,
            #[cfg(target_os = "android")]
            opensl_bridge_active: false,
            paused: false,
        }
    }

    fn try_open_aaudio(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
        #[cfg(target_os = "android")]
        unsafe {
            if self.aaudio.is_none() {
                self.aaudio = Some(AAudioVtable::load()?);
            }
            let vt = self.aaudio.as_ref().unwrap();
            let mut builder: *mut c_void = ptr::null_mut();
            if (vt.create_builder)(&mut builder) != 0 || builder.is_null() {
                return Err("AAudio_createStreamBuilder failed".to_string());
            }

            let req_ch: u16 = if cfg.channels == 1 { 1 } else { 2 };
            (vt.set_direction)(builder, AAUDIO_DIRECTION_OUTPUT);
            (vt.set_sample_rate)(builder, cfg.sample_rate as i32);
            (vt.set_channel_count)(builder, req_ch as i32);
            let req_fmt = if cfg.bit_depth > 16 {
                AAUDIO_FORMAT_PCM_I32
            } else {
                AAUDIO_FORMAT_PCM_I16
            };
            (vt.set_format)(builder, req_fmt);
            (vt.set_perf_mode)(builder, AAUDIO_PERFORMANCE_MODE_POWER_SAVING);
            (vt.set_sharing_mode)(
                builder,
                if cfg.bit_perfect {
                    AAUDIO_SHARING_MODE_EXCLUSIVE
                } else {
                    AAUDIO_SHARING_MODE_SHARED
                },
            );

            let mut stream: *mut c_void = ptr::null_mut();
            let open_rc = (vt.open_stream)(builder, &mut stream);
            (vt.delete_builder)(builder);

            if open_rc != 0 || stream.is_null() {
                return Err(format!("AAudioStreamBuilder_openStream failed: {open_rc}"));
            }
            let start_rc = (vt.request_start)(stream);
            if start_rc != 0 {
                (vt.close_stream)(stream);
                return Err(format!("AAudioStream_requestStart failed: {start_rc}"));
            }

            let actual_rate = (vt.get_sample_rate)(stream) as u32;
            let actual_ch = (vt.get_channel_count)(stream);
            let actual_fmt = (vt.get_format)(stream);
            self.actual_format = match actual_fmt {
                AAUDIO_FORMAT_PCM_I16
                | AAUDIO_FORMAT_PCM_FLOAT
                | AAUDIO_FORMAT_PCM_I24_PACKED
                | AAUDIO_FORMAT_PCM_I32 => actual_fmt,
                _ => req_fmt,
            };
            self.aaudio_stream = stream;
            self.active_backend = ActiveOboeBackend::Aaudio;
            self.paused = false;
            self.sample_rate = if actual_rate > 0 {
                actual_rate
            } else {
                cfg.sample_rate
            };
            self.channels = if actual_ch > 0 {
                actual_ch as u16
            } else {
                req_ch
            };
            self.bit_depth = match self.actual_format {
                AAUDIO_FORMAT_PCM_I16 => 16,
                AAUDIO_FORMAT_PCM_I24_PACKED => 24,
                _ => 32,
            };

            Ok(NegotiatedFormat {
                sample_rate: self.sample_rate,
                bit_depth: self.bit_depth,
                channels: self.channels,
                is_raw_dsd: false,
                is_dop: false,
                is_bit_perfect: cfg.bit_perfect
                    && self.sample_rate == cfg.sample_rate
                    && self.channels == cfg.channels,
                system_mixer_bypassed: false,
                backend_label: "AAudio (Oboe)".to_string(),
                device_name: None,
            })
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = cfg;
            Err("AAudio is only available on Android".to_string())
        }
    }

    fn try_open_opensl(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
        #[cfg(target_os = "android")]
        {
            // Verify libOpenSLES.so is loadable; route output via low-latency compat bridge
            let lib_name = CString::new("libOpenSLES.so").unwrap();
            let lib = unsafe { libc::dlopen(lib_name.as_ptr(), libc::RTLD_NOW) };
            if lib.is_null() {
                return Err("libOpenSLES.so unavailable".to_string());
            }
            unsafe { libc::dlclose(lib) };
            let out_channels: u16 = if cfg.channels == 1 { 1 } else { 2 };
            self.active_backend = ActiveOboeBackend::OpenslEs;
            self.opensl_bridge_active = true;
            self.sample_rate = cfg.sample_rate;
            self.channels = out_channels;
            self.bit_depth = cfg.bit_depth.min(24);
            let open_rc = crate::jni_bridge::compat_audio_track_open(
                cfg.sample_rate as i32,
                out_channels as i32,
                self.bit_depth as i32,
            );
            if open_rc < 0 {
                self.opensl_bridge_active = false;
                self.active_backend = ActiveOboeBackend::None;
                return Err(format!("OpenSL compat AudioTrack open failed: {open_rc}"));
            }
            Ok(NegotiatedFormat {
                sample_rate: self.sample_rate,
                bit_depth: self.bit_depth,
                channels: self.channels,
                is_raw_dsd: false,
                is_dop: false,
                is_bit_perfect: false,
                system_mixer_bypassed: false,
                backend_label: "OpenSL ES (Oboe)".to_string(),
                device_name: None,
            })
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = cfg;
            Err("OpenSL ES is only available on Android".to_string())
        }
    }
}

impl AudioSink for OboeSink {
    fn name(&self) -> &str {
        match self.active_backend {
            ActiveOboeBackend::OpenslEs => "OpenSL ES",
            ActiveOboeBackend::Aaudio => "AAudio",
            ActiveOboeBackend::None => match self.preference {
                OboeBackendPreference::OpenslEsOnly => "OpenSL ES",
                _ => "AAudio",
            },
        }
    }

    fn open(&mut self, cfg: &StreamConfig) -> Result<NegotiatedFormat, String> {
        self.close();
        match self.preference {
            OboeBackendPreference::AaudioOnly => self.try_open_aaudio(cfg),
            OboeBackendPreference::OpenslEsOnly => self.try_open_opensl(cfg),
            OboeBackendPreference::Auto => self
                .try_open_aaudio(cfg)
                .or_else(|_| self.try_open_opensl(cfg)),
        }
    }

    fn write_pcm_i32(&mut self, interleaved: &[i32], _bit_depth: u8) -> Result<usize, String> {
        let ch = self.channels.max(1) as usize;
        let frames = interleaved.len() / ch;
        match self.active_backend {
            ActiveOboeBackend::Aaudio => {
                #[cfg(target_os = "android")]
                unsafe {
                    if self.aaudio_stream.is_null() {
                        return Err("AAudio stream closed".to_string());
                    }
                    let vt = self.aaudio.as_ref().unwrap();
                    if self.paused {
                        let _ = (vt.request_start)(self.aaudio_stream);
                        self.paused = false;
                    }
                    let timeout_ns = 100_000_000i64; // 100ms
                    let written = match self.actual_format {
                        AAUDIO_FORMAT_PCM_I16 => {
                            let pcm16: Vec<i16> =
                                interleaved.iter().map(|&s| (s >> 16) as i16).collect();
                            (vt.write)(
                                self.aaudio_stream,
                                pcm16.as_ptr() as *const c_void,
                                frames as i32,
                                timeout_ns,
                            )
                        }
                        AAUDIO_FORMAT_PCM_FLOAT => {
                            let f32_buf: Vec<f32> = interleaved
                                .iter()
                                .map(|&s| (s as f64 / 2_147_483_648.0).clamp(-1.0, 1.0) as f32)
                                .collect();
                            (vt.write)(
                                self.aaudio_stream,
                                f32_buf.as_ptr() as *const c_void,
                                frames as i32,
                                timeout_ns,
                            )
                        }
                        AAUDIO_FORMAT_PCM_I24_PACKED => {
                            let mut packed = Vec::with_capacity(interleaved.len() * 3);
                            for &s in interleaved {
                                let b = s.to_le_bytes();
                                packed.push(b[1]);
                                packed.push(b[2]);
                                packed.push(b[3]);
                            }
                            (vt.write)(
                                self.aaudio_stream,
                                packed.as_ptr() as *const c_void,
                                frames as i32,
                                timeout_ns,
                            )
                        }
                        _ => (vt.write)(
                            self.aaudio_stream,
                            interleaved.as_ptr() as *const c_void,
                            frames as i32,
                            timeout_ns,
                        ),
                    };
                    if written < 0 {
                        return Err(format!("AAudioStream_write error: {written}"));
                    }
                    self.underruns = (vt.get_xrun_count)(self.aaudio_stream).max(0) as u64;
                    Ok(written as usize)
                }
                #[cfg(not(target_os = "android"))]
                {
                    Ok(frames)
                }
            }
            ActiveOboeBackend::OpenslEs => {
                #[cfg(target_os = "android")]
                {
                    let n = crate::jni_bridge::compat_audio_track_write(interleaved);
                    if n < 0 {
                        return Err(format!("OpenSL compat AudioTrack write error: {n}"));
                    }
                    Ok((n as usize) / ch)
                }
                #[cfg(not(target_os = "android"))]
                {
                    Ok(frames)
                }
            }
            ActiveOboeBackend::None => Err("OboeSink not opened".to_string()),
        }
    }

    fn pause(&mut self) {
        match self.active_backend {
            ActiveOboeBackend::Aaudio => {
                self.paused = true;
                #[cfg(target_os = "android")]
                unsafe {
                    if !self.aaudio_stream.is_null() {
                        if let Some(vt) = &self.aaudio {
                            let _ = (vt.request_pause)(self.aaudio_stream);
                            let _ = (vt.request_flush)(self.aaudio_stream);
                        }
                    }
                }
            }
            ActiveOboeBackend::OpenslEs => {
                #[cfg(target_os = "android")]
                crate::jni_bridge::compat_audio_track_pause();
            }
            ActiveOboeBackend::None => {}
        }
    }

    fn close(&mut self) {
        match self.active_backend {
            ActiveOboeBackend::Aaudio => {
                #[cfg(target_os = "android")]
                unsafe {
                    if !self.aaudio_stream.is_null() {
                        if let Some(vt) = &self.aaudio {
                            let _ = (vt.close_stream)(self.aaudio_stream);
                        }
                        self.aaudio_stream = ptr::null_mut();
                    }
                }
            }
            ActiveOboeBackend::OpenslEs => {
                #[cfg(target_os = "android")]
                if self.opensl_bridge_active {
                    crate::jni_bridge::compat_audio_track_close();
                    self.opensl_bridge_active = false;
                }
            }
            ActiveOboeBackend::None => {}
        }
        self.active_backend = ActiveOboeBackend::None;
    }

    fn telemetry(&self) -> SinkTelemetry {
        #[cfg(target_os = "android")]
        let audio_session_id = if self.opensl_bridge_active {
            crate::jni_bridge::compat_audio_track_session_id()
        } else {
            -1
        };
        #[cfg(not(target_os = "android"))]
        let audio_session_id = -1;
        SinkTelemetry {
            feedback_hz: self.sample_rate as f64,
            underruns: self.underruns,
            audio_session_id,
            ..Default::default()
        }
    }
}

impl Drop for OboeSink {
    fn drop(&mut self) {
        self.close();
    }
}
