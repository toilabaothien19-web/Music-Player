package expo.modules.audiophilecore

import android.content.Context
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.view.KeyEvent
import androidx.media.VolumeProviderCompat
import kotlin.math.roundToInt

/**
 * Intercepts physical hardware volume buttons while audiophile playback is active
 * using `VolumeProviderCompat` attached to `AudiophilePlaybackService`'s active
 * `MediaSessionCompat` (with a fallback session only when the service is stopped),
 * mapping system volume (`0%` = mute `-96 dB`, `1..100%` = linear `-60..0 dB`)
 * in fine steps (`0.5`, `1.0`, `2.0 dB`) persisted per `VID:PID`.
 */
class HardwareVolumeController(
  private val context: Context,
  private val volumeStore: DacVolumeStore,
  private val usbManager: () -> UsbDacManager?,
  private val onVolumeChanged: (db: Float, isHardware: Boolean, source: String) -> Unit,
) {
  private enum class AttachedTarget { NONE, SERVICE, FALLBACK }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var fallbackSession: MediaSessionCompat? = null
  private var activeProvider: VolumeProviderCompat? = null
  // Mutated only on Main Looper inside syncAttachmentOnMain / onServiceStarted / release.
  private var attachedTarget: AttachedTarget = AttachedTarget.NONE
  private val deferredDeactivateRunnable = Runnable { syncAttachmentOnMain() }

  @Volatile
  private var lastForegroundKeyMs: Long = 0L

  @Volatile
  private var downConsumedKeyCode: Int = 0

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

  init {
    activeInstance = this
  }

  fun configure(enabled: Boolean, stepDb: Float) {
    this.enabled = enabled
    this.stepDb = stepDb.coerceIn(0.5f, 4.0f)
    if (!enabled) {
      cancelPendingDeactivate()
    }
    refreshState()
  }

  fun setVolumeControlMode(mode: String) {
    volumeControlModeVal = mode
    if (mode == "fixed_100") {
      cancelPendingDeactivate()
    }
    refreshState()
  }

  fun setOutputMode(mode: String) {
    outputModeVal = mode
    if (mode != "usb_exclusive" && mode != "auto") {
      usbPlaybackActive = false
      cancelPendingDeactivate()
      deactivate()
      return
    }
    refreshState()
  }

  fun onPlaybackThread(tid: Int, isUsbExclusive: Boolean) {
    val nextActive = isUsbExclusive && tid > 0
    if (usbPlaybackActive == nextActive) return
    usbPlaybackActive = nextActive
    if (nextActive) {
      cancelPendingDeactivate()
      refreshState()
    } else if (canKeepWarmForTransition()) {
      scheduleDeferredDeactivate()
    } else {
      cancelPendingDeactivate()
      deactivate()
    }
  }

  fun onDacConnectionChanged(connected: Boolean, initialDb: Float?) {
    if (!connected) {
      usbPlaybackActive = false
      cancelPendingDeactivate()
      deactivate()
      return
    }
    if (initialDb != null) {
      syncCurrentDb(initialDb)
    }
    refreshState()
  }

  fun onServiceStarted() {
    mainHandler.post {
      try {
        fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
        fallbackSession?.isActive = false
        if (attachedTarget == AttachedTarget.FALLBACK) {
          attachedTarget = AttachedTarget.NONE
        }
        syncAttachmentOnMain()
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun syncCurrentDb(db: Float) {
    val clamped = db.coerceIn(MUTE_DB, 0f)
    currentDb = clamped
    val pct = dbToVolumePercent(clamped)
    updateProviderVolume(pct)
  }

  private fun updateProviderVolume(pct: Int) {
    val targetPct = pct.coerceIn(0, 100)
    if (Looper.myLooper() == Looper.getMainLooper()) {
      try {
        val provider = activeProvider
        if (provider != null && provider.currentVolume != targetPct) {
          provider.currentVolume = targetPct
        }
      } catch (_: Throwable) {
        // ignore
      }
      return
    }
    mainHandler.post {
      try {
        val provider = activeProvider
        if (provider != null && provider.currentVolume != targetPct) {
          provider.currentVolume = targetPct
        }
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun onPlaybackChanged(playing: Boolean, immediate: Boolean = false) {
    if (isPlaying == playing && !immediate) return
    isPlaying = playing
    if (playing) {
      cancelPendingDeactivate()
      refreshState()
    } else if (immediate) {
      cancelPendingDeactivate()
      deactivate()
    } else if (canKeepWarmForTransition()) {
      scheduleDeferredDeactivate()
    } else {
      cancelPendingDeactivate()
      deactivate()
    }
  }

  private fun canKeepWarmForTransition(): Boolean {
    if (!enabled || volumeControlModeVal == "fixed_100") return false
    if (outputModeVal != "usb_exclusive" && outputModeVal != "auto") return false
    val mgr = usbManager()
    return mgr?.isConnected() == true && mgr.activeVidPid() != null
  }

  private fun cancelPendingDeactivate() {
    mainHandler.removeCallbacks(deferredDeactivateRunnable)
  }

  private fun scheduleDeferredDeactivate() {
    mainHandler.removeCallbacks(deferredDeactivateRunnable)
    mainHandler.postDelayed(deferredDeactivateRunnable, TRACK_TRANSITION_GRACE_MS)
  }

  private fun shouldUseHardware(): Boolean {
    val mgr = usbManager()
    val hasDac = mgr?.activeVidPid() != null
    val hasHw = mgr?.activeHasVolumeControl() == true
    return when (volumeControlModeVal) {
      "fixed_100", "digital" -> false
      "dac_hardware", "auto" -> hasDac && hasHw
      else -> hasDac && hasHw
    }
  }

  private fun shouldIntercept(): Boolean {
    if (!enabled || !isPlaying || volumeControlModeVal == "fixed_100") return false
    if (outputModeVal != "usb_exclusive" && outputModeVal != "auto") return false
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

  private fun applyVolumeDb(nextDb: Float, source: String = SOURCE_REMOTE_PROVIDER) {
    val raw = nextDb.coerceIn(MUTE_DB, 0f)
    val clamped = if (raw > -0.01f) 0f else raw
    currentDb = clamped
    val pct = dbToVolumePercent(clamped)
    updateProviderVolume(pct)
    val useHw = shouldUseHardware()
    onVolumeChanged(clamped, useHw, source)
  }

  private fun adjust(direction: Int, source: String = SOURCE_REMOTE_PROVIDER) {
    if (direction == 0) return
    val targetDb = when {
      direction > 0 && currentDb < -60f -> -60f
      direction < 0 && currentDb <= -60f + 0.01f -> MUTE_DB
      direction < 0 && currentDb > -60f && currentDb - stepDb < -60f -> -60f
      direction > 0 -> currentDb + stepDb
      else -> currentDb - stepDb
    }
    applyVolumeDb(targetDb, source)
  }

  private fun ensureProvider(): VolumeProviderCompat {
    val existing = activeProvider
    if (existing != null) {
      return existing
    }
    val provider = object : VolumeProviderCompat(
      VOLUME_CONTROL_ABSOLUTE,
      100,
      dbToVolumePercent(currentDb),
    ) {
      override fun onAdjustVolume(direction: Int) {
        adjust(direction, SOURCE_REMOTE_PROVIDER)
      }

      override fun onSetVolumeTo(volume: Int) {
        val targetPct = volume.coerceIn(0, 100)
        val raw = volumePercentToDb(targetPct).coerceIn(MUTE_DB, 0f)
        val clamped = if (raw > -0.01f) 0f else raw
        currentDb = clamped
        if (currentVolume != targetPct) {
          updateProviderVolume(targetPct)
        }
        onVolumeChanged(clamped, shouldUseHardware(), SOURCE_REMOTE_PROVIDER)
      }
    }
    activeProvider = provider
    return provider
  }

  private fun syncAttachmentOnMain() {
    try {
      if (!shouldIntercept()) {
        if (attachedTarget == AttachedTarget.NONE && fallbackSession?.isActive != true) {
          return
        }
        AudiophilePlaybackService.setVolumeProvider(null)
        fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
        fallbackSession?.isActive = false
        attachedTarget = AttachedTarget.NONE
        return
      }
      val provider = ensureProvider()
      if (AudiophilePlaybackService.isServiceRunning) {
        if (fallbackSession?.isActive == true || attachedTarget == AttachedTarget.FALLBACK) {
          fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
          fallbackSession?.isActive = false
        }
        if (attachedTarget == AttachedTarget.SERVICE &&
          AudiophilePlaybackService.activeVolumeProvider === provider
        ) {
          return
        }
        AudiophilePlaybackService.setVolumeProvider(provider)
        attachedTarget = AttachedTarget.SERVICE
        return
      }
      if (attachedTarget == AttachedTarget.FALLBACK && fallbackSession?.isActive == true) {
        return
      }
      AudiophilePlaybackService.setVolumeProvider(provider)
      val s = fallbackSession ?: MediaSessionCompat(
        context.applicationContext,
        "ResonusExtendedVolumeSession",
      ).also { fallbackSession = it }
      s.setPlaybackToRemote(provider)
      val state = PlaybackStateCompat.Builder()
        .setActions(PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE)
        .setState(PlaybackStateCompat.STATE_PLAYING, 0L, 1.0f)
        .build()
      s.setPlaybackState(state)
      s.isActive = true
      attachedTarget = AttachedTarget.FALLBACK
    } catch (_: Throwable) {
      // Ignore if MediaSession cannot be created on restricted devices.
    }
  }

  fun activate() {
    cancelPendingDeactivate()
    if (Looper.myLooper() == Looper.getMainLooper()) {
      syncAttachmentOnMain()
    } else {
      mainHandler.post { syncAttachmentOnMain() }
    }
  }

  fun deactivate() {
    cancelPendingDeactivate()
    if (Looper.myLooper() == Looper.getMainLooper()) {
      syncAttachmentOnMain()
    } else {
      mainHandler.post { syncAttachmentOnMain() }
    }
  }

  fun release() {
    if (activeInstance === this) {
      activeInstance = null
    }
    downConsumedKeyCode = 0
    cancelPendingDeactivate()
    mainHandler.post {
      cancelPendingDeactivate()
      try {
        AudiophilePlaybackService.setVolumeProvider(null)
        fallbackSession?.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
        fallbackSession?.isActive = false
        fallbackSession?.release()
      } catch (_: Throwable) {
        // ignore
      }
      attachedTarget = AttachedTarget.NONE
      fallbackSession = null
      activeProvider = null
    }
  }

  companion object {
    const val MUTE_DB = -96.0f
    const val SOURCE_FOREGROUND_KEY = "foreground_key"
    const val SOURCE_REMOTE_PROVIDER = "remote_provider"
    private const val MUTE_THRESHOLD_DB = -60.25f
    private const val TRACK_TRANSITION_GRACE_MS = 500L
    private const val FOREGROUND_REPEAT_MIN_MS = 70L

    @Volatile
    private var activeInstance: HardwareVolumeController? = null

    /**
     * Intercepts `KEYCODE_VOLUME_UP` / `KEYCODE_VOLUME_DOWN` in `MainActivity.dispatchKeyEvent`
     * while USB Exclusive playback is active so Samsung `SecVolumeDialog` never flashes over
     * the app's floating HUD. Returns `false` immediately for `fixed_100`, paused/stopped,
     * disconnected, or non-USB routes.
     */
    @JvmStatic
    fun handleForegroundKeyEvent(event: KeyEvent): Boolean {
      if (event.keyCode != KeyEvent.KEYCODE_VOLUME_UP &&
        event.keyCode != KeyEvent.KEYCODE_VOLUME_DOWN
      ) {
        return false
      }
      val ctrl = activeInstance ?: return false
      return when (event.action) {
        KeyEvent.ACTION_DOWN -> {
          if (!ctrl.shouldIntercept()) {
            if (event.repeatCount == 0 && ctrl.downConsumedKeyCode == event.keyCode) {
              ctrl.downConsumedKeyCode = 0
            }
            return false
          }
          ctrl.downConsumedKeyCode = event.keyCode
          val now = SystemClock.uptimeMillis()
          if (event.repeatCount > 0 && now - ctrl.lastForegroundKeyMs < FOREGROUND_REPEAT_MIN_MS) {
            return true
          }
          ctrl.lastForegroundKeyMs = now
          val dir = if (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP) 1 else -1
          ctrl.adjust(dir, SOURCE_FOREGROUND_KEY)
          true
        }
        KeyEvent.ACTION_UP -> {
          if (ctrl.downConsumedKeyCode == event.keyCode) {
            ctrl.downConsumedKeyCode = 0
            true
          } else {
            false
          }
        }
        else -> false
      }
    }

    fun dbToVolumePercent(db: Float): Int {
      if (db <= MUTE_THRESHOLD_DB) return 0
      val clamped = db.coerceIn(-60f, 0f)
      return (1 + (((clamped + 60f) / 60f) * 99f).roundToInt()).coerceIn(1, 100)
    }

    fun volumePercentToDb(pct: Int): Float {
      val clamped = pct.coerceIn(0, 100)
      if (clamped == 0) return MUTE_DB
      val ratio = (clamped - 1).toFloat() / 99f
      return (-60f + ratio * 60f).coerceIn(-60f, 0f)
    }
  }
}
