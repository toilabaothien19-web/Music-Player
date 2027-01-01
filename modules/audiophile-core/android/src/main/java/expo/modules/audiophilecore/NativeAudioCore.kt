package expo.modules.audiophilecore

import android.content.Context

/**
 * JNI wrapper around the Rust `libaudio_core.so` library.
 *
 * Gracefully handles missing native binary on non-arm64 ABIs, emulators, or
 * R8/runtime errors so the app never crashes or hangs on the splash screen.
 */
object NativeAudioCore {
  @Volatile
  var isLoaded: Boolean = false
    private set

  @Volatile
  var loadError: String? = null
    private set

  private var directBridge: DirectAudioTrackBridge? = null
  private val compatBridge = CompatAudioTrackBridge()

  var playbackStateListener: ((playing: Boolean, posMs: Long, durMs: Long, ended: Boolean, playSeq: Long) -> Unit)? = null
  var trackTransitionListener: ((nextUri: String, playSeq: Long) -> Unit)? = null
  var playbackErrorListener: ((code: String, message: String, playSeq: Long) -> Unit)? = null
  var playbackThreadListener: ((tid: Int, isUsbExclusive: Boolean) -> Unit)? = null
  var hardwareVolumeAvailabilityListener: ((available: Boolean) -> Unit)? = null
  var hardwareVolumeReadbackListener: ((actualDb: Float, locked: Boolean) -> Unit)? = null

  init {
    try {
      System.loadLibrary("audio_core")
      nativeInit()
      isLoaded = true
      loadError = null
    } catch (e: UnsatisfiedLinkError) {
      isLoaded = false
      loadError = e.message ?: "UnsatisfiedLinkError"
    } catch (t: Throwable) {
      isLoaded = false
      loadError = t.message ?: t.javaClass.simpleName
    }
  }

  fun ensureContext(context: Context) {
    try {
      if (directBridge == null) {
        directBridge = DirectAudioTrackBridge(context.applicationContext)
      }
    } catch (_: Throwable) {
      // Never block module initialization if AudioTrack bridge setup fails.
    }
  }

  // --- Rust -> Kotlin callbacks (called via JNI GetStaticMethodID) ---

  @JvmStatic
  fun onNativePlaybackState(playing: Boolean, posMs: Long, durMs: Long, ended: Boolean, playSeq: Long) {
    try {
      playbackStateListener?.invoke(playing, posMs, durMs, ended, playSeq)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun onNativeTrackTransition(nextUri: String, playSeq: Long) {
    try {
      trackTransitionListener?.invoke(nextUri, playSeq)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun onNativePlaybackError(code: String, message: String, playSeq: Long) {
    try {
      playbackErrorListener?.invoke(code, message, playSeq)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun onNativePlaybackThread(tid: Int, isUsbExclusive: Boolean) {
    try {
      playbackThreadListener?.invoke(tid, isUsbExclusive)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun onNativeHardwareVolumeAvailability(available: Boolean) {
    try {
      hardwareVolumeAvailabilityListener?.invoke(available)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun onNativeHardwareVolumeReadback(actualDb: Float, locked: Boolean) {
    try {
      hardwareVolumeReadbackListener?.invoke(actualDb, locked)
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun directOpen(sampleRate: Int, channels: Int, bitDepth: Int, bitPerfect: Boolean): Int {
    return try {
      directBridge?.open(sampleRate, channels, bitDepth, bitPerfect) ?: -1
    } catch (_: Throwable) {
      -1
    }
  }

  @JvmStatic
  fun directWrite(samples: IntArray): Int {
    return try {
      directBridge?.write(samples) ?: -1
    } catch (_: Throwable) {
      -1
    }
  }

  @JvmStatic
  fun directPause() {
    try {
      directBridge?.pause()
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun directClose() {
    try {
      directBridge?.close()
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun compatOpen(sampleRate: Int, channels: Int, bitDepth: Int): Int {
    return try {
      compatBridge.open(sampleRate, channels, bitDepth)
    } catch (_: Throwable) {
      -1
    }
  }

  @JvmStatic
  fun compatWrite(samples: IntArray): Int {
    return try {
      compatBridge.write(samples)
    } catch (_: Throwable) {
      -1
    }
  }

  @JvmStatic
  fun compatPause() {
    try {
      compatBridge.pause()
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun compatClose() {
    try {
      compatBridge.close()
    } catch (_: Throwable) {
      // ignore
    }
  }

  @JvmStatic
  fun directSessionId(): Int {
    return try {
      directBridge?.audioSessionId() ?: -1
    } catch (_: Throwable) {
      -1
    }
  }

  @JvmStatic
  fun directBitDepth(): Int {
    return try {
      directBridge?.actualBitDepth() ?: 0
    } catch (_: Throwable) {
      0
    }
  }

  @JvmStatic
  fun directDeviceName(): String {
    return try {
      directBridge?.actualDeviceName() ?: ""
    } catch (_: Throwable) {
      ""
    }
  }

  @JvmStatic
  fun directMixerBypassed(): Boolean {
    return try {
      directBridge?.actualSystemMixerBypassed() ?: false
    } catch (_: Throwable) {
      false
    }
  }

  fun appendDiagnosticLog(line: String) {
    if (!isLoaded) return
    try {
      nativeAppendDiagnosticLog(line)
    } catch (_: Throwable) {
      // Never break audio routing if diagnostic logging fails.
    }
  }

  @JvmStatic
  fun compatSessionId(): Int {
    return try {
      compatBridge.audioSessionId()
    } catch (_: Throwable) {
      -1
    }
  }

  // --- Kotlin -> Rust JNI exports ---

  @JvmStatic external fun nativeInit()
  @JvmStatic external fun nativeAttachUsbDac(fd: Int, rawDesc: ByteArray, deviceName: String): String
  @JvmStatic external fun nativeDetachUsbDac()
  @JvmStatic external fun nativeSetOutputMode(mode: String)
  @JvmStatic external fun nativePlay(uri: String, headersJson: String, playSeq: Long): String
  @JvmStatic external fun nativeNotePlaySeq(playSeq: Long)
  @JvmStatic external fun nativeNoteNextSeq(nextSeq: Long)
  @JvmStatic external fun nativeClearNext()
  @JvmStatic external fun nativePrepareNext(uri: String, headersJson: String, playSeq: Long): String
  @JvmStatic external fun nativeStop()
  @JvmStatic external fun nativePause()
  @JvmStatic external fun nativeResume()
  @JvmStatic external fun nativeSeekToMs(ms: Long)
  @JvmStatic external fun nativeSetHardwareVolumeDb(db: Float)
  @JvmStatic external fun nativeSetBitPerfect(enabled: Boolean)
  @JvmStatic external fun nativeSetPeqFilters(enabled: Boolean, preampDb: Double, filtersJson: String)
  @JvmStatic external fun nativeImportAutoEq(presetText: String): String
  @JvmStatic external fun nativeSetReplayGain(trackGainDb: Double, preampDb: Double)
  @JvmStatic external fun nativeSetChannelBalance(balance: Double)
  @JvmStatic external fun nativeSetTargetSampleRate(sampleRate: Int)
  @JvmStatic external fun nativeSetDigitalVolumeDb(db: Double)
  @JvmStatic external fun nativeSetDuckGainDb(db: Double)
  @JvmStatic external fun nativeSetCrossfeed(enabled: Boolean, preset: String, cutoffHz: Double, feedDb: Double)
  @JvmStatic external fun nativeSetConvolver(enabled: Boolean, irPath: String, irName: String)
  @JvmStatic external fun nativeSetSkipSilence(enabled: Boolean, thresholdDb: Double, minMs: Int)
  @JvmStatic external fun nativeSetCrossfadeSec(sec: Double)
  @JvmStatic external fun nativeSetPlaybackSpeed(speed: Double)
  @JvmStatic external fun nativePlayTestTone(enabled: Boolean)
  @JvmStatic external fun nativeGetSignalPath(): String
  @JvmStatic external fun nativeGetDiagnostics(): String
  @JvmStatic external fun nativeSetDigitalHeadroomDb(db: Double)
  @JvmStatic external fun nativeSetTpdfDither(enabled: Boolean)
  @JvmStatic external fun nativeSetUsbExclusiveOptions(
    outputBitDepth: Int,
    fgBufferMs: Int,
    bgBufferMs: Int,
    bitDepthCompat: Boolean,
    channelCompat: Boolean,
    delayedUsbLink: Boolean,
    smoothVolumeHandoff: Boolean,
    volumeControlMode: String,
  )
  @JvmStatic external fun nativeSwitchVolumeControlMode(mode: String, targetDb: Double)
  @JvmStatic external fun nativeResetSignalStats()
  @JvmStatic external fun nativeParseCueFile(path: String): String
  @JvmStatic external fun nativeInspectSacdIso(path: String): String
  @JvmStatic external fun nativeLanList(
    protocol: String,
    hostOrUrl: String,
    port: Int,
    path: String,
    username: String,
    password: String,
  ): String
  @JvmStatic external fun nativeReadAudioTags(path: String): String
  @JvmStatic external fun nativeWriteAudioTags(path: String, payloadJson: String): String
  @JvmStatic external fun nativeSaveSiblingLrc(audioPath: String, lrcText: String): String
  @JvmStatic external fun nativeRebindKernelUsbDriver(fd: Int, interfaces: IntArray): Int
  @JvmStatic external fun nativeAppendDiagnosticLog(line: String)
}
