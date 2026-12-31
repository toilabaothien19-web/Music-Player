package expo.modules.audiophilecore

import android.content.Context
import android.content.SharedPreferences

/**
 * Remembers safe Hardware Volume per USB DAC (`VID:PID`).
 *
 * When a new, unseen DAC is connected for the first time, it starts at a safe
 * attenuation level (default `-20.0 dB`) to protect sensitive IEMs and hearing.
 * Subsequent connections restore the user's last volume for that specific DAC.
 */
class DacVolumeStore(context: Context) {
  private val prefs: SharedPreferences =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  @Volatile
  var safeVolumeEnabled: Boolean = prefs.getBoolean(KEY_SAFE_ENABLED, true)
    private set

  @Volatile
  var safeInitialDb: Float = prefs.getFloat(KEY_SAFE_DB, DEFAULT_SAFE_DB)
    private set

  fun configureSafeVolume(enabled: Boolean, safeDb: Float) {
    safeVolumeEnabled = enabled
    safeInitialDb = safeDb.coerceIn(-96f, 0f)
    prefs.edit()
      .putBoolean(KEY_SAFE_ENABLED, safeVolumeEnabled)
      .putFloat(KEY_SAFE_DB, safeInitialDb)
      .apply()
  }

  /** Returns Pair(initialVolumeDb, isFirstConnection). */
  fun resolveInitialVolume(vidPid: String, probedHardwareDb: Float? = null): Pair<Float, Boolean> {
    val key = volumeKey(vidPid)
    return if (prefs.contains(key)) {
      prefs.getFloat(key, DEFAULT_SAFE_DB).coerceIn(-127f, 0f) to false
    } else {
      val initial = if (safeVolumeEnabled) {
        safeInitialDb
      } else {
        probedHardwareDb?.coerceIn(-127f, 0f) ?: DEFAULT_SAFE_DB
      }
      prefs.edit().putFloat(key, initial).apply()
      initial to true
    }
  }

  fun saveVolume(vidPid: String, db: Float) {
    prefs.edit().putFloat(volumeKey(vidPid), db.coerceIn(-127f, 0f)).apply()
  }

  private fun volumeKey(vidPid: String): String = "dac_vol_${vidPid.uppercase()}"

  companion object {
    private const val PREFS_NAME = "audiophile_dac_volumes"
    private const val KEY_SAFE_ENABLED = "safe_volume_enabled"
    private const val KEY_SAFE_DB = "safe_volume_db"
    const val DEFAULT_SAFE_DB = -20.0f
  }
}
