//! Android JNI bridge connecting `expo.modules.audiophilecore.NativeAudioCore` to `AudioEngine`
//! and forwarding Kotlin AudioTrack bridge calls (`DirectAudioTrackBridge` / `CompatAudioTrackBridge`).

#[cfg(target_os = "android")]
mod android {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    use jni::objects::{GlobalRef, JByteArray, JClass, JString, JValue};
    use jni::sys::{jboolean, jdouble, jfloat, jint, jlong, jstring, JNI_TRUE};
    use jni::{JNIEnv, JavaVM};

    use crate::dsp::{FilterType, PeqFilterSpec};
    use crate::engine::AudioEngine;
    use crate::sink::OutputMode;

    static ENGINE: OnceLock<AudioEngine> = OnceLock::new();
    static JVM: OnceLock<JavaVM> = OnceLock::new();
    static BRIDGE_CLASS: OnceLock<Mutex<Option<GlobalRef>>> = OnceLock::new();

    fn engine() -> &'static AudioEngine {
        ENGINE.get_or_init(AudioEngine::new)
    }

    fn get_string(env: &mut JNIEnv, s: JString) -> String {
        env.get_string(&s).map(|v| v.into()).unwrap_or_default()
    }

    fn parse_headers(json: &str) -> HashMap<String, String> {
        if json.trim().is_empty() {
            return HashMap::new();
        }
        serde_json::from_str(json).unwrap_or_default()
    }

    fn with_bridge<F, R>(default: R, f: F) -> R
    where
        F: FnOnce(&mut JNIEnv, &GlobalRef) -> jni::errors::Result<R>,
    {
        let Some(vm) = JVM.get() else {
            return default;
        };
        let Some(cell) = BRIDGE_CLASS.get() else {
            return default;
        };
        let Ok(guard) = cell.lock() else {
            return default;
        };
        let Some(cls_ref) = guard.as_ref() else {
            return default;
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return default;
        };
        f(&mut env, cls_ref).unwrap_or(default)
    }

    pub fn emit_playback_state(playing: bool, pos_ms: u64, dur_ms: u64, ended: bool, play_seq: u64) {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(
                cls_obj,
                "onNativePlaybackState",
                "(ZJJZJ)V",
                &[
                    JValue::Bool(if playing { 1 } else { 0 }),
                    JValue::Long(pos_ms as i64),
                    JValue::Long(dur_ms as i64),
                    JValue::Bool(if ended { 1 } else { 0 }),
                    JValue::Long(play_seq as i64),
                ],
            )?;
            Ok(())
        });
    }

    pub fn emit_track_transition(next_uri: &str, play_seq: u64) {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let j_uri = env.new_string(next_uri)?;
            env.call_static_method(
                cls_obj,
                "onNativeTrackTransition",
                "(Ljava/lang/String;J)V",
                &[JValue::Object(&j_uri), JValue::Long(play_seq as i64)],
            )?;
            Ok(())
        });
    }

    pub fn emit_playback_error(code: &str, message: &str, play_seq: u64) {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let j_code = env.new_string(code)?;
            let j_msg = env.new_string(message)?;
            env.call_static_method(
                cls_obj,
                "onNativePlaybackError",
                "(Ljava/lang/String;Ljava/lang/String;J)V",
                &[
                    JValue::Object(&j_code),
                    JValue::Object(&j_msg),
                    JValue::Long(play_seq as i64),
                ],
            )?;
            Ok(())
        });
    }

    pub fn emit_playback_thread(tid: i32, is_usb_exclusive: bool) {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(
                cls_obj,
                "onNativePlaybackThread",
                "(IZ)V",
                &[
                    JValue::Int(tid),
                    JValue::Bool(if is_usb_exclusive { 1 } else { 0 }),
                ],
            )?;
            Ok(())
        });
    }

    pub fn emit_hardware_volume_availability(available: bool) {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(
                cls_obj,
                "onNativeHardwareVolumeAvailability",
                "(Z)V",
                &[JValue::Bool(if available { 1 } else { 0 })],
            )?;
            Ok(())
        });
    }

    pub fn emit_hardware_volume_readback(actual_db: f32, locked: bool) {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(
                cls_obj,
                "onNativeHardwareVolumeReadback",
                "(FZ)V",
                &[
                    JValue::Float(actual_db),
                    JValue::Bool(if locked { 1 } else { 0 }),
                ],
            )?;
            Ok(())
        });
    }

    pub fn direct_audio_track_open(
        sample_rate: i32,
        channels: i32,
        bit_depth: i32,
        bit_perfect: bool,
    ) -> i32 {
        with_bridge(-1, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(
                cls_obj,
                "directOpen",
                "(IIIZ)I",
                &[
                    JValue::Int(sample_rate),
                    JValue::Int(channels),
                    JValue::Int(bit_depth),
                    JValue::Bool(if bit_perfect { 1 } else { 0 }),
                ],
            )?;
            Ok(res.i().unwrap_or(-1))
        })
    }

    pub fn direct_audio_track_write(samples: &[i32]) -> i32 {
        with_bridge(-1, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let arr = env.new_int_array(samples.len() as i32)?;
            env.set_int_array_region(&arr, 0, samples)?;
            let res = env.call_static_method(
                cls_obj,
                "directWrite",
                "([I)I",
                &[JValue::Object(&arr)],
            )?;
            Ok(res.i().unwrap_or(-1))
        })
    }

    pub fn direct_audio_track_pause() {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(cls_obj, "directPause", "()V", &[])?;
            Ok(())
        });
    }

    pub fn direct_audio_track_close() {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(cls_obj, "directClose", "()V", &[])?;
            Ok(())
        });
    }

    pub fn compat_audio_track_open(sample_rate: i32, channels: i32, bit_depth: i32) -> i32 {
        with_bridge(-1, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(
                cls_obj,
                "compatOpen",
                "(III)I",
                &[
                    JValue::Int(sample_rate),
                    JValue::Int(channels),
                    JValue::Int(bit_depth),
                ],
            )?;
            Ok(res.i().unwrap_or(-1))
        })
    }

    pub fn compat_audio_track_write(samples: &[i32]) -> i32 {
        with_bridge(-1, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let arr = env.new_int_array(samples.len() as i32)?;
            env.set_int_array_region(&arr, 0, samples)?;
            let res = env.call_static_method(
                cls_obj,
                "compatWrite",
                "([I)I",
                &[JValue::Object(&arr)],
            )?;
            Ok(res.i().unwrap_or(-1))
        })
    }

    pub fn compat_audio_track_pause() {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(cls_obj, "compatPause", "()V", &[])?;
            Ok(())
        });
    }

    pub fn compat_audio_track_close() {
        with_bridge((), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            env.call_static_method(cls_obj, "compatClose", "()V", &[])?;
            Ok(())
        });
    }

    pub fn direct_audio_track_session_id() -> i32 {
        with_bridge(-1, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(cls_obj, "directSessionId", "()I", &[])?;
            Ok(res.i().unwrap_or(-1))
        })
    }

    pub fn direct_audio_track_bit_depth() -> i32 {
        with_bridge(0, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(cls_obj, "directBitDepth", "()I", &[])?;
            Ok(res.i().unwrap_or(0))
        })
    }

    pub fn direct_audio_track_device_name() -> String {
        with_bridge(String::new(), |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(
                cls_obj,
                "directDeviceName",
                "()Ljava/lang/String;",
                &[],
            )?;
            let obj = res.l()?;
            if obj.is_null() {
                return Ok(String::new());
            }
            let jstr = jni::objects::JString::from(obj);
            Ok(env.get_string(&jstr).map(|s| s.into()).unwrap_or_default())
        })
    }

    pub fn direct_audio_track_mixer_bypassed() -> bool {
        with_bridge(false, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(cls_obj, "directMixerBypassed", "()Z", &[])?;
            Ok(res.z().unwrap_or(false))
        })
    }

    pub fn compat_audio_track_session_id() -> i32 {
        with_bridge(-1, |env, cls| {
            let local = env.new_local_ref(cls.as_obj())?;
            let cls_obj = JClass::from(local);
            let res = env.call_static_method(cls_obj, "compatSessionId", "()I", &[])?;
            Ok(res.i().unwrap_or(-1))
        })
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeInit(
        mut env: JNIEnv,
        class: JClass,
    ) {
        android_logger::init_once(
            android_logger::Config::default()
                .with_max_level(log::LevelFilter::Info)
                .with_tag("AudiophileCore"),
        );
        if let Ok(vm) = env.get_java_vm() {
            let _ = JVM.set(vm);
        }
        let target_cls = env
            .find_class("expo/modules/audiophilecore/NativeAudioCore")
            .unwrap_or(class);
        if let Ok(global) = env.new_global_ref(target_cls) {
            let cell = BRIDGE_CLASS.get_or_init(|| Mutex::new(None));
            if let Ok(mut g) = cell.lock() {
                *g = Some(global);
            }
        }
        let _ = engine();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeAttachUsbDac(
        mut env: JNIEnv,
        _class: JClass,
        fd: jint,
        raw_desc: JByteArray,
        device_name: JString,
    ) -> jstring {
        let bytes = env.convert_byte_array(&raw_desc).unwrap_or_default();
        let name = get_string(&mut env, device_name);
        let json = match engine().attach_usb_dac(fd, bytes, name) {
            Ok(ok) => ok,
            Err(e) => serde_json::json!({ "error": e }).to_string(),
        };
        env.new_string(json).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeDetachUsbDac(
        _env: JNIEnv,
        _class: JClass,
    ) {
        engine().detach_usb_dac();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetOutputMode(
        mut env: JNIEnv,
        _class: JClass,
        mode: JString,
    ) {
        let m = OutputMode::parse(&get_string(&mut env, mode));
        engine().set_output_mode(m);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativePlay(
        mut env: JNIEnv,
        _class: JClass,
        uri: JString,
        headers_json: JString,
        play_seq: jlong,
    ) -> jstring {
        let u = get_string(&mut env, uri);
        let h = parse_headers(&get_string(&mut env, headers_json));
        let seq = play_seq.max(0) as u64;
        let err = engine()
            .play(&u, h, seq)
            .err()
            .map(|e| e.encode_wire())
            .unwrap_or_default();
        env.new_string(err).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeNotePlaySeq(
        _env: JNIEnv,
        _class: JClass,
        play_seq: jlong,
    ) {
        engine().note_play_seq(play_seq.max(0) as u64);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeNoteNextSeq(
        _env: JNIEnv,
        _class: JClass,
        next_seq: jlong,
    ) {
        engine().note_next_seq(next_seq.max(0) as u64);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeClearNext(
        _env: JNIEnv,
        _class: JClass,
    ) {
        engine().clear_next();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativePrepareNext(
        mut env: JNIEnv,
        _class: JClass,
        uri: JString,
        headers_json: JString,
        play_seq: jlong,
    ) -> jstring {
        let u = get_string(&mut env, uri);
        let h = parse_headers(&get_string(&mut env, headers_json));
        let seq = play_seq.max(0) as u64;
        let err = engine()
            .prepare_next(&u, h, seq)
            .err()
            .map(|e| e.encode_wire())
            .unwrap_or_default();
        env.new_string(err).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeStop(
        _env: JNIEnv,
        _class: JClass,
    ) {
        engine().stop();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativePause(
        _env: JNIEnv,
        _class: JClass,
    ) {
        engine().pause();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeResume(
        _env: JNIEnv,
        _class: JClass,
    ) {
        engine().resume();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSeekToMs(
        _env: JNIEnv,
        _class: JClass,
        ms: jlong,
    ) {
        engine().seek_to_ms(ms.max(0) as u64);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetHardwareVolumeDb(
        _env: JNIEnv,
        _class: JClass,
        db: jfloat,
    ) {
        engine().set_hardware_volume_db(db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetBitPerfect(
        _env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
    ) {
        engine().set_bit_perfect(enabled == JNI_TRUE);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetPeqFilters(
        mut env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
        preamp_db: jdouble,
        filters_json: JString,
    ) {
        let json = get_string(&mut env, filters_json);
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap_or_default();
        let filters: Vec<PeqFilterSpec> = parsed
            .into_iter()
            .filter_map(|v| {
                let ty = FilterType::from_apo_code(v.get("type")?.as_str()?)?;
                Some(PeqFilterSpec {
                    enabled: v.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true),
                    filter_type: ty,
                    freq_hz: v.get("freq")?.as_f64()?,
                    gain_db: v.get("gain").and_then(|x| x.as_f64()).unwrap_or(0.0),
                    q: v.get("q").and_then(|x| x.as_f64()).unwrap_or(0.707),
                })
            })
            .collect();
        engine().set_peq(enabled == JNI_TRUE, preamp_db, filters);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeImportAutoEq(
        mut env: JNIEnv,
        _class: JClass,
        preset_text: JString,
    ) -> jstring {
        let text = get_string(&mut env, preset_text);
        let out = match engine().import_autoeq_preset(&text) {
            Ok(json) => json,
            Err(e) => serde_json::json!({ "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetReplayGain(
        _env: JNIEnv,
        _class: JClass,
        track_gain_db: jdouble,
        preamp_db: jdouble,
    ) {
        engine().set_replay_gain(track_gain_db, preamp_db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetChannelBalance(
        _env: JNIEnv,
        _class: JClass,
        balance: jdouble,
    ) {
        engine().set_channel_balance(balance);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetTargetSampleRate(
        _env: JNIEnv,
        _class: JClass,
        sample_rate: jint,
    ) {
        engine().set_target_sample_rate(sample_rate.max(0) as u32);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetDigitalVolumeDb(
        _env: JNIEnv,
        _class: JClass,
        db: jdouble,
    ) {
        engine().set_digital_volume_db(db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetDuckGainDb(
        _env: JNIEnv,
        _class: JClass,
        db: jdouble,
    ) {
        engine().set_duck_gain_db(db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetCrossfeed(
        mut env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
        preset: JString,
        cutoff_hz: jdouble,
        feed_db: jdouble,
    ) {
        let code = get_string(&mut env, preset);
        engine().set_crossfeed(enabled == JNI_TRUE, &code, cutoff_hz, feed_db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetConvolver(
        mut env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
        ir_path: JString,
        ir_name: JString,
    ) {
        let path = get_string(&mut env, ir_path);
        let name = get_string(&mut env, ir_name);
        engine().set_convolver(enabled == JNI_TRUE, &path, &name);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetSkipSilence(
        _env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
        threshold_db: jdouble,
        min_ms: jint,
    ) {
        engine().set_skip_silence(enabled == JNI_TRUE, threshold_db, min_ms.max(0) as u32);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetCrossfadeSec(
        _env: JNIEnv,
        _class: JClass,
        sec: jdouble,
    ) {
        engine().set_crossfade_sec(sec);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetPlaybackSpeed(
        _env: JNIEnv,
        _class: JClass,
        speed: jdouble,
    ) {
        engine().set_playback_speed(speed);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativePlayTestTone(
        _env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
    ) {
        let _ = engine().play_test_tone(enabled == JNI_TRUE);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeGetSignalPath(
        env: JNIEnv,
        _class: JClass,
    ) -> jstring {
        env.new_string(engine().signal_path_json()).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeGetDiagnostics(
        env: JNIEnv,
        _class: JClass,
    ) -> jstring {
        env.new_string(engine().diagnostics_json()).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeParseCueFile(
        mut env: JNIEnv,
        _class: JClass,
        path: JString,
    ) -> jstring {
        let p = get_string(&mut env, path);
        let out = match crate::cue::parse_cue_file(&p) {
            Ok(sheet) => serde_json::to_string(&sheet).unwrap_or_else(|e| {
                serde_json::json!({ "error": e.to_string() }).to_string()
            }),
            Err(e) => serde_json::json!({ "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeInspectSacdIso(
        mut env: JNIEnv,
        _class: JClass,
        path: JString,
    ) -> jstring {
        let p = get_string(&mut env, path);
        let out = match crate::sacd::inspect_sacd_iso(&p) {
            Ok(info) => serde_json::to_string(&info).unwrap_or_else(|e| {
                serde_json::json!({ "error": e.to_string() }).to_string()
            }),
            Err(e) => serde_json::json!({ "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeLanList(
        mut env: JNIEnv,
        _class: JClass,
        protocol: JString,
        host_or_url: JString,
        port: jint,
        path: JString,
        username: JString,
        password: JString,
    ) -> jstring {
        let proto = get_string(&mut env, protocol).to_ascii_lowercase();
        let target = get_string(&mut env, host_or_url);
        let p = get_string(&mut env, path);
        let user = get_string(&mut env, username);
        let pass = get_string(&mut env, password);
        let res = match proto.as_str() {
            "webdav" => crate::lan::webdav_list(&target, &p, &user, &pass),
            "ftp" => crate::lan::ftp_list(&target, port.max(1) as u16, &p, &user, &pass),
            other => Err(format!("Unsupported Rust LAN protocol: {other}")),
        };
        let out = match res {
            Ok(entries) => serde_json::json!({ "entries": entries }).to_string(),
            Err(e) => serde_json::json!({ "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeReadAudioTags(
        mut env: JNIEnv,
        _class: JClass,
        path: JString,
    ) -> jstring {
        let p = get_string(&mut env, path);
        let out = match crate::tags::read_audio_tags(&p) {
            Ok(json) => json,
            Err(e) => serde_json::json!({ "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeWriteAudioTags(
        mut env: JNIEnv,
        _class: JClass,
        path: JString,
        payload_json: JString,
    ) -> jstring {
        let p = get_string(&mut env, path);
        let json = get_string(&mut env, payload_json);
        let out = match crate::tags::write_audio_tags(&p, &json) {
            Ok(()) => serde_json::json!({ "ok": true }).to_string(),
            Err(e) => serde_json::json!({ "ok": false, "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSaveSiblingLrc(
        mut env: JNIEnv,
        _class: JClass,
        audio_path: JString,
        lrc_text: JString,
    ) -> jstring {
        let p = get_string(&mut env, audio_path);
        let text = get_string(&mut env, lrc_text);
        let out = match crate::tags::save_sibling_lrc(&p, &text) {
            Ok(saved_path) => serde_json::json!({ "ok": true, "path": saved_path }).to_string(),
            Err(e) => serde_json::json!({ "ok": false, "error": e }).to_string(),
        };
        env.new_string(out).unwrap().into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetDigitalHeadroomDb(
        _env: JNIEnv,
        _class: JClass,
        db: jdouble,
    ) {
        engine().set_digital_headroom_db(db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetTpdfDither(
        _env: JNIEnv,
        _class: JClass,
        enabled: jboolean,
    ) {
        engine().set_tpdf_dither(enabled == JNI_TRUE);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSetUsbExclusiveOptions(
        mut env: JNIEnv,
        _class: JClass,
        output_bit_depth: jint,
        fg_buffer_ms: jint,
        bg_buffer_ms: jint,
        bit_depth_compat: jboolean,
        channel_compat: jboolean,
        delayed_usb_link: jboolean,
        smooth_volume_handoff: jboolean,
        volume_control_mode: JString,
    ) {
        let mode = get_string(&mut env, volume_control_mode);
        engine().set_usb_exclusive_options(
            output_bit_depth.clamp(0, 32) as u8,
            fg_buffer_ms.clamp(50, 500) as u32,
            bg_buffer_ms.clamp(500, 3000) as u32,
            bit_depth_compat == JNI_TRUE,
            channel_compat == JNI_TRUE,
            delayed_usb_link == JNI_TRUE,
            smooth_volume_handoff == JNI_TRUE,
            &mode,
        );
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeSwitchVolumeControlMode(
        mut env: JNIEnv,
        _class: JClass,
        mode: JString,
        target_db: jdouble,
    ) {
        let m = get_string(&mut env, mode);
        engine().switch_volume_control_mode(&m, target_db);
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeResetSignalStats(
        _env: JNIEnv,
        _class: JClass,
    ) {
        engine().reset_signal_stats();
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeRebindKernelUsbDriver(
        env: JNIEnv,
        _class: JClass,
        fd: jint,
        interfaces: jni::objects::JIntArray,
    ) -> jint {
        if fd < 0 {
            return 0;
        }
        let Ok(len) = env.get_array_length(&interfaces) else {
            return 0;
        };
        if len <= 0 {
            return 0;
        }
        let mut if_ids = vec![0i32; len as usize];
        if env.get_int_array_region(&interfaces, 0, &mut if_ids).is_err() {
            return 0;
        }
        let mut rebound: jint = 0;
        for ifno in if_ids {
            let mut cmd = crate::usb_ioctl::UsbDevFsIoctl {
                ifno,
                ioctl_code: crate::usb_ioctl::USBDEVFS_CONNECT as i32,
                data: std::ptr::null_mut(),
            };
            let rc = unsafe {
                libc::ioctl(
                    fd,
                    crate::usb_ioctl::USBDEVFS_IOCTL as _,
                    &mut cmd as *mut crate::usb_ioctl::UsbDevFsIoctl,
                )
            };
            if rc >= 0 {
                rebound += 1;
            }
        }
        rebound
    }

    #[no_mangle]
    pub extern "system" fn Java_expo_modules_audiophilecore_NativeAudioCore_nativeAppendDiagnosticLog(
        mut env: JNIEnv,
        _class: JClass,
        line: JString,
    ) {
        let msg = get_string(&mut env, line);
        if !msg.is_empty() {
            engine().append_log(msg);
        }
    }
}

#[cfg(target_os = "android")]
pub use android::*;
