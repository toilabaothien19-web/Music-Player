package expo.modules.audiophilecore

import android.content.Context
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.media.VolumeProviderCompat
import kotlin.math.roundToInt

/**
 * Intercepts physical hardware volume buttons while audiophile playback is active
 * using `VolumeProviderCompat` attached to `AudiophilePlaybackService`'s active
 * `MediaSessionCompat` (with a fallback session only when the service is stopped),
 * mapping system volume (`0..100`) to USB DAC Hardware Volume (`-60..0 dB`) in fine
 * steps (`0.5`, `1.0`, `2.0 dB`) persisted per `VID:PID`.
 */
class HardwareVolumeController(
  private val context: Context,
  private val volumeStore: DacVolumeStore,
  private val usbManager: () -> UsbDacManager?,
  private val onVolumeChanged: (db: Float, isHardware: Boolean) -> Unit,
) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var fallbackSession: MediaSessionCompat? = null
  private var activeProvider: VolumeProviderCompat? = null

  @Volatile
  var enabled: Boolean = true

  @Volatile
  var stepDb: Float = 1.0f

  @Volatile
  var currentDb: Float = DacVolumeStore.DEFAULT_SAFE_DB

  @Volatile
  private var volumeControlModeVal: String = "auto"

  @Volatile
  private var outputModeVal: String = "auto"

  @Volatile
  private var usbPlaybackActive: Boolean = false

  @Volatile
  private var isPlaying: Boolean = false

  fun configure(enabled: Boolean, stepDb: Float) {
    this.enabled = enabled
    this.stepDb = stepDb.coerceIn(0.5f, 4.0f)
    refreshState()
  }

  fun setVolumeControlMode(mode: String) {
    volumeControlModeVal = mode
    refreshState()
  }

  fun setOutputMode(mode: String) {
    outputModeVal = mode
    if (mode != "usb_exclusive") {
      usbPlaybackActive = false
      AudiophilePlaybackService.setVolumeProvider(null)
    }
    refreshState()
  }

  fun onPlaybackThread(tid: Int, isUsbExclusive: Boolean) {
    usbPlaybackActive = isUsbExclusive && tid > 0
    if (!usbPlaybackActive) {
      AudiophilePlaybackService.setVolumeProvider(null)
    }
    refreshState()
  }

  fun onDacConnectionChanged(connected: Boolean, initialDb: Float?) {
    if (!connected) {
      usbPlaybackActive = false
      AudiophilePlaybackService.setVolumeProvider(null)
    } else if (initialDb != null) {
      syncCurrentDb(initialDb)
    }
    refreshState()
  }

  fun syncCurrentDb(db: Float) {
    val clamped = db.coerceIn(-96f, 0f)
    currentDb = clamped
    val pct = dbToVolumePercent(clamped)
    mainHandler.post {
      try {
        activeProvider?.currentVolume = pct
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun onPlaybackChanged(playing: Boolean) {
    isPlaying = playing
    refreshState()
  }

  private fun shouldUseHardware(): Boolean {
    val mgr = usbManager()
    val hasDac = mgr?.activeVidPid() != null
    val hasHw = mgr?.activeHasVolumeControl() == true
    return when (volumeControlModeVal) {
      "fixed_100", "digital" -> false
      "dac_hardware" -> hasDac
      else -> hasDac && hasHw
    }
  }

  private fun shouldIntercept(): Boolean {
    if (!enabled || !isPlaying || volumeControlModeVal == "fixed_100") return false
    if (outputModeVal != "usb_exclusive") return false
    val mgr = usbManager()
    if (mgr?.isConnected() != true || mgr.activeVidPid() == null) return false
    return usbPlaybackActive
  }

  private fun refreshState() {
    if (shouldIntercept()) {
      activate()
    } else {
      deactivate()
    }
  }

  private fun applyVolumeDb(nextDb: Float) {
    val raw = nextDb.coerceIn(-96f, 0f)
    val clamped = if (raw > -0.01f) 0f else raw
    currentDb = clamped
    val pct = dbToVolumePercent(clamped)
    mainHandler.post {
      try {
        activeProvider?.currentVolume = pct
      } catch (_: Throwable) {
        // ignore
      }
    }

    val mgr = usbManager()
    val vidPid = mgr?.activeVidPid()
    val useHw = shouldUseHardware()

    if (useHw && vidPid != null) {
      volumeStore.saveVolume(vidPid, clamped)
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetHardwareVolumeDb(clamped)
      }
    } else if (NativeAudioCore.isLoaded) {
      NativeAudioCore.nativeSetDigitalVolumeDb(clamped.toDouble())
    }
    onVolumeChanged(clamped, useHw)
  }

  private fun adjust(direction: Int) {
    if (direction == 0) return
    val step = if (direction > 0) stepDb else -stepDb
    applyVolumeDb(currentDb + step)
  }

  private fun ensureProvider(): VolumeProviderCompat {
    val existing = activeProvider
    if (existing != null) {
      existing.currentVolume = dbToVolumePercent(currentDb)
      return existing
    }
    val provider = object : VolumeProviderCompat(
      VOLUME_CONTROL_ABSOLUTE,
      100,
      dbToVolumePercent(currentDb),
    ) {
      override fun onAdjustVolume(direction: Int) {
        adjust(direction)
      }

      override fun onSetVolumeTo(volume: Int) {
        applyVolumeDb(volumePercentToDb(volume))
      }
    }
    activeProvider = provider
    return provider
  }

  fun activate() {
    mainHandler.post {
      try {
        if (!shouldIntercept()) {
          AudiophilePlaybackService.setVolumeProvider(null)
          fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
          fallbackSession?.isActive = false
          return@post
        }
        val provider = ensureProvider()
        if (AudiophilePlaybackService.isServiceRunning) {
          AudiophilePlaybackService.setVolumeProvider(provider)
          fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
          fallbackSession?.isActive = false
          return@post
        }
        AudiophilePlaybackService.setVolumeProvider(provider)
        if (fallbackSession == null) {
          val s = MediaSessionCompat(context.applicationContext, "ResonusExtendedVolumeSession")
          s.setPlaybackToRemote(provider)
          fallbackSession = s
        } else {
          fallbackSession?.setPlaybackToRemote(provider)
        }
        val state = PlaybackStateCompat.Builder()
          .setActions(PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE)
          .setState(PlaybackStateCompat.STATE_PLAYING, 0L, 1.0f)
          .build()
        fallbackSession?.setPlaybackState(state)
        fallbackSession?.isActive = true
      } catch (_: Throwable) {
        // Ignore if MediaSession cannot be created on restricted devices.
      }
    }
  }

  fun deactivate() {
    mainHandler.post {
      try {
        AudiophilePlaybackService.setVolumeProvider(null)
        fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
        fallbackSession?.isActive = false
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun release() {
    mainHandler.post {
      try {
        AudiophilePlaybackService.setVolumeProvider(null)
        fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
        fallbackSession?.isActive = false
        fallbackSession?.release()
      } catch (_: Throwable) {
        // ignore
      }
      fallbackSession = null
      activeProvider = null
    }
  }

  companion object {
    fun dbToVolumePercent(db: Float): Int {
      val clamped = db.coerceIn(-60f, 0f)
      return (((clamped + 60f) / 60f) * 100f).roundToInt().coerceIn(0, 100)
    }

    fun volumePercentToDb(pct: Int): Float {
      val clamped = pct.coerceIn(0, 100)
      return ((clamped / 100f) * 60f - 60f).coerceIn(-60f, 0f)
    }
  }
}
