package expo.modules.audiophilecore

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.PerformanceHintManager

/**
 * Zero-root anti-freeze protection for Samsung One UI and aggressive Android OEM schedulers.
 *
 * Combines two lightweight mechanisms while USB Exclusive playback is active:
 * 1. Android 14+ (API 34+) ADPF (`PerformanceHintManager.createHintSession`) pinned to the
 *    real Linux TID of the Rust `playback_thread` with a 4 ms target work duration so the
 *    scheduler keeps CPU clocks responsive when the app moves to background or Recents.
 * 2. A zero-CPU silent keep-alive `AudioTrack` (`MODE_STATIC` looping pure zeros at 0.0 gain,
 *    `USAGE_MEDIA`, `ALLOW_CAPTURE_BY_NONE` on API 29+) so One UI sees an active media session
 *    even while `usbdevfs` bypasses AudioFlinger completely.
 *
 * Both resources are torn down immediately on pause, stop, detach, or service destruction.
 */
class OneUiKeepAliveManager(context: Context) {
  private val appContext: Context = context.applicationContext
  private val lock = Any()

  @Volatile
  private var keepAliveEnabledFlag: Boolean = true

  @Volatile
  var adpfSessionActive: Boolean = false
    private set

  @Volatile
  var silentTrackActive: Boolean = false
    private set

  private var currentTid: Int = 0
  private var currentIsUsb: Boolean = false
  private var currentPlaying: Boolean = false

  private var hintSession: Any? = null
  private var sessionTid: Int = 0
  private var silentTrack: AudioTrack? = null

  fun configureKeepAlive(enabled: Boolean) {
    synchronized(lock) {
      keepAliveEnabledFlag = enabled
      reconcileLocked()
    }
  }

  fun isKeepAliveEnabled(): Boolean = keepAliveEnabledFlag

  fun onPlaybackThread(tid: Int, isUsbExclusive: Boolean) {
    synchronized(lock) {
      currentTid = tid
      currentIsUsb = isUsbExclusive && tid > 0
      reconcileLocked()
    }
  }

  fun onPlaybackState(playing: Boolean) {
    synchronized(lock) {
      currentPlaying = playing
      reconcileLocked()
    }
  }

  fun onUsbDetached() {
    synchronized(lock) {
      currentTid = 0
      currentIsUsb = false
      currentPlaying = false
      teardownLocked()
    }
  }

  fun release() {
    synchronized(lock) {
      currentTid = 0
      currentIsUsb = false
      currentPlaying = false
      teardownLocked()
    }
  }

  private fun reconcileLocked() {
    val wantAdpf =
      keepAliveEnabledFlag &&
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
        currentIsUsb &&
        currentPlaying &&
        currentTid > 0

    if (wantAdpf) {
      if (hintSession == null || sessionTid != currentTid) {
        closeAdpfLocked()
        openAdpfLocked(currentTid)
      }
    } else {
      closeAdpfLocked()
    }

    val wantSilentTrack = keepAliveEnabledFlag && currentIsUsb && currentPlaying
    if (wantSilentTrack) {
      if (silentTrack == null) {
        startSilentTrackLocked()
      }
    } else {
      stopSilentTrackLocked()
    }
  }

  private fun openAdpfLocked(tid: Int) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
    try {
      val mgr = appContext.getSystemService(PerformanceHintManager::class.java)
      val session = mgr?.createHintSession(intArrayOf(tid), TARGET_WORK_DURATION_NS)
      hintSession = session
      sessionTid = if (session != null) tid else 0
      adpfSessionActive = session != null
    } catch (_: Throwable) {
      hintSession = null
      sessionTid = 0
      adpfSessionActive = false
    }
  }

  private fun closeAdpfLocked() {
    val existing = hintSession ?: run {
      sessionTid = 0
      adpfSessionActive = false
      return
    }
    hintSession = null
    sessionTid = 0
    adpfSessionActive = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      try {
        (existing as? PerformanceHintManager.Session)?.close()
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  private fun startSilentTrackLocked() {
    var track: AudioTrack? = null
    try {
      val attrBuilder = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        attrBuilder.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_NONE)
      }
      val attrs = attrBuilder.build()

      val format = AudioFormat.Builder()
        .setSampleRate(SILENT_SAMPLE_RATE)
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
        .build()

      val bufferBytes = SILENT_FRAMES * 2 // 16-bit mono
      track = AudioTrack.Builder()
        .setAudioAttributes(attrs)
        .setAudioFormat(format)
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setBufferSizeInBytes(bufferBytes)
        .build()

      val zeros = ByteArray(bufferBytes)
      val written = track.write(zeros, 0, zeros.size)
      if (written <= 0 || track.state != AudioTrack.STATE_INITIALIZED) {
        try {
          track.release()
        } catch (_: Throwable) {
          // ignore
        }
        silentTrack = null
        silentTrackActive = false
        return
      }

      track.setLoopPoints(0, SILENT_FRAMES, -1)
      track.setVolume(0.0f)
      track.play()
      silentTrack = track
      silentTrackActive = true
    } catch (_: Throwable) {
      try {
        track?.release()
      } catch (_: Throwable) {
        // ignore
      }
      silentTrack = null
      silentTrackActive = false
    }
  }

  private fun stopSilentTrackLocked() {
    val track = silentTrack ?: run {
      silentTrackActive = false
      return
    }
    silentTrack = null
    silentTrackActive = false
    try {
      track.setVolume(0.0f)
    } catch (_: Throwable) {
      // ignore
    }
    try {
      track.pause()
    } catch (_: Throwable) {
      // ignore
    }
    try {
      track.stop()
    } catch (_: Throwable) {
      // ignore
    }
    try {
      track.flush()
    } catch (_: Throwable) {
      // ignore
    }
    try {
      track.release()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun teardownLocked() {
    closeAdpfLocked()
    stopSilentTrackLocked()
  }

  companion object {
    private const val TARGET_WORK_DURATION_NS = 4_000_000L
    private const val SILENT_SAMPLE_RATE = 48_000
    private const val SILENT_FRAMES = 48_000 // 1 second static zero loop
  }
}
