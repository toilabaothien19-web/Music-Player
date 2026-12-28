package expo.modules.audiophilecore

import android.content.Context

/**
 * JNI wrapper around the Rust `libaudio_core.so` library.
 *
 * Gracefully handles missing native binary on non-arm64 ABIs or emulators so the app
 * never crashes and falls back to Resonus's standard playback stack.
 */
object NativeAudioCore {
  @Volatile
  var isLoaded: Boolean = false
    private set

  private var directBridge: DirectAudioTrackBridge? = null
  private val compatBridge = CompatAudioTrackBridge()

  var playbackStateListener: ((playing: Boolean, posMs: Long, durMs: Long, ended: Boolean) -> Unit)? = null
  var trackTransitionListener: ((nextUri: String) -> Unit)? = null

  init {
    try {
      System.loadLibrary("audio_core")
      nativeInit()
      isLoaded = true
    } catch (_: UnsatisfiedLinkError) {
      isLoaded = false
    } catch (_: Throwable) {
      isLoaded = false
    }
  }

  fun ensureContext(context: Context) {
    if (directBridge == null) {
      directBridge = DirectAudioTrackBridge(context.applicationContext)
    }
  }

  // --- Rust -> Kotlin callbacks (called via JNI GetStaticMethodID) ---

  @JvmStatic
  fun onNativePlaybackState(playing: Boolean, posMs: Long, durMs: Long, ended: Boolean) {
    playbackStateListener?.invoke(playing, posMs, durMs, ended)
  }

  @JvmStatic
  fun onNativeTrackTransition(nextUri: String) {
    trackTransitionListener?.invoke(nextUri)
  }

  @JvmStatic
  fun directOpen(sampleRate: Int, channels: Int, bitDepth: Int, bitPerfect: Boolean): Int {
    return directBridge?.open(sampleRate, channels, bitDepth, bitPerfect) ?: -1
  }

  @JvmStatic
  fun directWrite(samples: IntArray): Int {
    return directBridge?.write(samples) ?: -1
  }

  @JvmStatic
  fun directPause() {
    directBridge?.pause()
  }

  @JvmStatic
  fun directClose() {
    directBridge?.close()
  }

  @JvmStatic
  fun compatOpen(sampleRate: Int, channels: Int, bitDepth: Int): Int {
    return compatBridge.open(sampleRate, channels, bitDepth)
  }

  @JvmStatic
  fun compatWrite(samples: IntArray): Int {
    return compatBridge.write(samples)
  }

  @JvmStatic
  fun compatPause() {
    compatBridge.pause()
  }

  @JvmStatic
  fun compatClose() {
    compatBridge.close()
  }

  // --- Kotlin -> Rust JNI exports ---

  external fun nativeInit()
  external fun nativeAttachUsbDac(fd: Int, rawDesc: ByteArray, deviceName: String): String
  external fun nativeDetachUsbDac()
  external fun nativeSetOutputMode(mode: String)
  external fun nativePlay(uri: String, headersJson: String): String
  external fun nativePrepareNext(uri: String, headersJson: String): String
  external fun nativePause()
  external fun nativeResume()
  external fun nativeSeekToMs(ms: Long)
  external fun nativeSetHardwareVolumeDb(db: Float)
  external fun nativeSetBitPerfect(enabled: Boolean)
  external fun nativeSetPeqFilters(enabled: Boolean, preampDb: Double, filtersJson: String)
  external fun nativeImportAutoEq(presetText: String): String
  external fun nativeSetReplayGain(trackGainDb: Double, preampDb: Double)
  external fun nativeSetChannelBalance(balance: Double)
  external fun nativeSetTargetSampleRate(sampleRate: Int)
  external fun nativePlayTestTone(enabled: Boolean)
  external fun nativeGetSignalPath(): String
  external fun nativeGetDiagnostics(): String
}
