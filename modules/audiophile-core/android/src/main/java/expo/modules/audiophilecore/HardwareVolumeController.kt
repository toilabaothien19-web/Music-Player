package expo.modules.audiophilecore

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.media.VolumeProviderCompat

/**
 * Intercepts physical hardware volume buttons while audiophile playback is active
 * using `MediaSessionCompat` + `VolumeProviderCompat`, adjusting USB DAC Hardware Volume
 * in fine dB steps (`0.5`, `1.0`, `2.0 dB`) persisted per `VID:PID`, with seamless
 * fallback to Rust 64-bit digital volume when no hardware volume unit is present.
 */
class HardwareVolumeController(
  private val context: Context,
  private val volumeStore: DacVolumeStore,
  private val usbManager: () -> UsbDacManager?,
  private val onVolumeChanged: (db: Float, isHardware: Boolean) -> Unit,
) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var session: MediaSessionCompat? = null

  @Volatile
  var enabled: Boolean = true

  @Volatile
  var stepDb: Float = 1.0f

  @Volatile
  var currentDb: Float = -20.0f

  @Volatile
  private var isPlaying: Boolean = false

  fun configure(enabled: Boolean, stepDb: Float) {
    this.enabled = enabled
    this.stepDb = stepDb.coerceIn(0.5f, 4.0f)
    if (enabled && isPlaying) {
      activate()
    } else {
      deactivate()
    }
  }

  fun syncCurrentDb(db: Float) {
    currentDb = db.coerceIn(-96f, 0f)
  }

  fun onPlaybackChanged(playing: Boolean) {
    isPlaying = playing
    if (playing && enabled) {
      activate()
    } else {
      deactivate()
    }
  }

  private fun adjust(direction: Int) {
    if (direction == 0) return
    val step = if (direction > 0) stepDb else -stepDb
    val nextDb = (currentDb + step).coerceIn(-96f, 0f)
    currentDb = nextDb

    val mgr = usbManager()
    val vidPid = mgr?.activeVidPid()
    val useHw = vidPid != null && mgr.activeHasVolumeControl()

    if (useHw && vidPid != null) {
      volumeStore.saveVolume(vidPid, nextDb)
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetHardwareVolumeDb(nextDb)
      }
    } else if (NativeAudioCore.isLoaded) {
      NativeAudioCore.nativeSetDigitalVolumeDb(nextDb.toDouble())
    }
    onVolumeChanged(nextDb, useHw)
  }

  fun activate() {
    mainHandler.post {
      try {
        if (session == null) {
          val s = MediaSessionCompat(context.applicationContext, "ReresonusVolumeSession")
          val provider = object : VolumeProviderCompat(
            VOLUME_CONTROL_RELATIVE,
            200,
            100,
          ) {
            override fun onAdjustVolume(direction: Int) {
              adjust(direction)
            }
          }
          s.setPlaybackToRemote(provider)
          session = s
        }
        val state = PlaybackStateCompat.Builder()
          .setActions(PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE)
          .setState(PlaybackStateCompat.STATE_PLAYING, 0L, 1.0f)
          .build()
        session?.setPlaybackState(state)
        session?.isActive = true
      } catch (_: Throwable) {
        // Ignore if MediaSession cannot be created on restricted devices.
      }
    }
  }

  fun deactivate() {
    mainHandler.post {
      try {
        session?.isActive = false
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun release() {
    mainHandler.post {
      try {
        session?.isActive = false
        session?.release()
      } catch (_: Throwable) {
        // ignore
      }
      session = null
    }
  }
}
