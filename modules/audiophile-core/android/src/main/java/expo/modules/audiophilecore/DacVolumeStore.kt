package expo.modules.audiophilecore

import android.content.Context
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper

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
  private val saveHandler = Handler(Looper.getMainLooper())
  private val pendingLock = Any()
  private var pendingVidPid: String? = null
  private var pendingDb: Float = DEFAULT_SAFE_DB
  private val flushRunnable = Runnable { flushPendingSave() }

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
    flushPendingSave()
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

  fun getSavedVolume(vidPid: String): Float? {
    flushPendingSave()
    val key = volumeKey(vidPid)
    return if (prefs.contains(key)) {
      prefs.getFloat(key, DEFAULT_SAFE_DB).coerceIn(-127f, 0f)
    } else {
      null
    }
  }

  fun saveVolume(vidPid: String, db: Float) {
    synchronized(pendingLock) {
      if (pendingVidPid?.equals(vidPid, ignoreCase = true) == true) {
        pendingVidPid = null
        saveHandler.removeCallbacks(flushRunnable)
      }
    }
    prefs.edit().putFloat(volumeKey(vidPid), db.coerceIn(-127f, 0f)).apply()
  }

  /**
   * Coalesces rapid continuous slider/volume-key writes to SharedPreferences so
   * dragging never stalls the main or binder thread.
   */
  fun saveVolumeDebounced(vidPid: String, db: Float, delayMs: Long = SAVE_DEBOUNCE_MS) {
    val clamped = db.coerceIn(-127f, 0f)
    synchronized(pendingLock) {
      pendingVidPid = vidPid
      pendingDb = clamped
    }
    saveHandler.removeCallbacks(flushRunnable)
    saveHandler.postDelayed(flushRunnable, delayMs.coerceAtLeast(0L))
  }

  fun flushPendingSave() {
    saveHandler.removeCallbacks(flushRunnable)
    val vidPid: String?
    val db: Float
    synchronized(pendingLock) {
      vidPid = pendingVidPid
      db = pendingDb
      pendingVidPid = null
    }
    if (vidPid != null) {
      saveVolume(vidPid, db)
    }
  }

  fun getVolumeControlMode(vidPid: String): String? {
    val raw = prefs.getString(modeKey(vidPid), null) ?: return null
    return if (raw in VALID_MODES) raw else null
  }

  fun saveVolumeControlMode(vidPid: String, mode: String) {
    if (mode !in VALID_MODES) return
    prefs.edit().putString(modeKey(vidPid), mode).apply()
  }

  /**
   * Returns Pair(effectiveMode, hasSavedMode).
   * Unseen DACs always start in `"auto"` so `fixed_100` from a DAC with physical
   * buttons (e.g. FiiO QX13) never leaks onto a dongle without physical buttons.
   */
  fun resolveVolumeControlMode(vidPid: String): Pair<String, Boolean> {
    val saved = getVolumeControlMode(vidPid)
    return if (saved != null) {
      saved to true
    } else {
      "auto" to false
    }
  }

  /**
   * Returns a safe attenuation level when leaving `fixed_100`: prefers the DAC's
   * previously saved attenuated volume, otherwise falls back to `safeInitialDb`
   * (or `DEFAULT_SAFE_DB`) clamped strictly below 0 dB.
   */
  fun resolveReturnVolumeFromFixed100(vidPid: String?): Float {
    val saved = if (!vidPid.isNullOrBlank()) getSavedVolume(vidPid) else null
    if (saved != null && saved < -0.05f) {
      return saved.coerceIn(-127f, 0f)
    }
    val safeBase = if (safeVolumeEnabled) safeInitialDb else DEFAULT_SAFE_DB
    return safeBase.coerceIn(-127f, -0.5f)
  }

  private fun volumeKey(vidPid: String): String = "dac_vol_${vidPid.uppercase()}"

  private fun modeKey(vidPid: String): String = "dac_mode_${vidPid.uppercase()}"

  companion object {
    private const val PREFS_NAME = "audiophile_dac_volumes"
    private const val KEY_SAFE_ENABLED = "safe_volume_enabled"
    private const val KEY_SAFE_DB = "safe_volume_db"
    const val DEFAULT_SAFE_DB = -20.0f
    const val SAVE_DEBOUNCE_MS = 280L
    private val VALID_MODES = setOf("auto", "dac_hardware", "digital", "fixed_100")
  }
}
