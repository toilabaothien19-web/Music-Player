package expo.modules.audiophilecore

import android.app.Activity
import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

class AudiophileCoreModule : Module() {
  private var volumeStore: DacVolumeStore? = null
  private var usbManager: UsbDacManager? = null
  private var volumeController: HardwareVolumeController? = null
  private var keepAliveManager: OneUiKeepAliveManager? = null
  private var lifecycleCallbacks: Application.ActivityLifecycleCallbacks? = null
  private var ioExecutor = Executors.newSingleThreadExecutor()
  /** Serializes play / prepareNext / stop so an older play cannot run after a newer one. */
  private val playbackExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "audiophile-playback").apply { isDaemon = true }
  }
  /** Dedicated single-thread executor for non-blocking JNI volume writes (never shares ioExecutor). */
  private val volumeExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "audiophile-volume").apply { isDaemon = true }
  }
  private val volumeEpoch = AtomicLong(0)
  private val volumeDispatchLock = Any()
  private data class PendingVolumeDispatch(val epoch: Long, val isHardware: Boolean, val db: Double)
  private val pendingVolumeDispatch = AtomicReference<PendingVolumeDispatch?>(null)
  private val latestPlaySeq = AtomicLong(0)
  private val onPlaybackThread = ThreadLocal<Boolean>()
  private var lastTitle: String = "Resonus Extended"
  private var lastArtist: String = "Audiophile Engine"
  @Volatile
  private var lastArtworkUrl: String? = null
  @Volatile
  private var currentOutputMode: String = "auto"
  @Volatile
  private var currentBitPerfect: Boolean = true
  @Volatile
  private var currentVolumeControlMode: String = "auto"
  @Volatile
  private var currentDigitalVolumeDb: Double = 0.0
  @Volatile
  private var currentHardwareVolumeDb: Float = -20f
  @Volatile
  private var audioFocusDucked: Boolean = false
  @Volatile
  private var duckedViaHardware: Boolean = false

  private fun invalidateVolumeDispatchEpochLocked() {
    volumeEpoch.incrementAndGet()
    pendingVolumeDispatch.set(null)
  }

  private fun invalidateVolumeDispatchEpoch() {
    synchronized(volumeDispatchLock) {
      invalidateVolumeDispatchEpochLocked()
    }
  }

  private fun dispatchVolumeToNativeAsync(isHardware: Boolean, db: Double) {
    synchronized(volumeDispatchLock) {
      val epoch = volumeEpoch.get()
      pendingVolumeDispatch.set(PendingVolumeDispatch(epoch, isHardware, db))
    }
    try {
      volumeExecutor.execute {
        synchronized(volumeDispatchLock) {
          val task = pendingVolumeDispatch.getAndSet(null) ?: return@synchronized
          if (volumeEpoch.get() != task.epoch || !NativeAudioCore.isLoaded) return@synchronized
          try {
            if (task.isHardware) {
              if (currentVolumeControlMode == "fixed_100") return@synchronized
              val applied = if (audioFocusDucked && duckedViaHardware) {
                (task.db.toFloat() - 12f).coerceIn(-127f, 0f)
              } else {
                task.db.toFloat().coerceIn(-127f, 0f)
              }
              NativeAudioCore.nativeSetHardwareVolumeDb(applied)
            } else {
              val applied = task.db.coerceIn(-96.0, 0.0)
              NativeAudioCore.nativeSetDigitalVolumeDb(applied)
            }
          } catch (_: Throwable) {
            // ignore if native core already torn down
          }
        }
      }
    } catch (_: Throwable) {
      // ignore if executor already shut down
    }
  }

  private fun isHardwareVolumeChannelActive(): Boolean =
    (currentVolumeControlMode == "dac_hardware" || currentVolumeControlMode == "auto") &&
      usbManager?.activeHasVolumeControl() == true

  private fun shouldDuckViaDigital(): Boolean =
    !currentBitPerfect ||
      (usbManager?.isConnected() == true &&
        (currentVolumeControlMode == "digital" ||
          (!isHardwareVolumeChannelActive() &&
            currentVolumeControlMode != "fixed_100" &&
            currentDigitalVolumeDb < -0.05)))

  private fun resetDigitalVolumeForNonUsbRoute() {
    synchronized(volumeDispatchLock) {
      invalidateVolumeDispatchEpochLocked()
      currentDigitalVolumeDb = 0.0
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeSetDigitalVolumeDb(0.0)
          NativeAudioCore.nativeSetDuckGainDb(0.0)
        } catch (_: Throwable) {
          // ignore if native core already torn down
        }
      }
    }
  }

  private fun clearAudioFocusDucking() {
    synchronized(volumeDispatchLock) {
      if (!audioFocusDucked) return
      invalidateVolumeDispatchEpochLocked()
      val wasHw = duckedViaHardware
      audioFocusDucked = false
      duckedViaHardware = false
      AudiophilePlaybackService.clearDuckFlag()
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeSetDuckGainDb(0.0)
          val restoredDig = if (currentDigitalVolumeDb > -0.01) 0.0 else currentDigitalVolumeDb
          currentDigitalVolumeDb = restoredDig
          NativeAudioCore.nativeSetDigitalVolumeDb(restoredDig)
          if (wasHw &&
            usbManager?.isConnected() == true &&
            currentVolumeControlMode != "fixed_100" &&
            usbManager?.activeHasVolumeControl() == true
          ) {
            NativeAudioCore.nativeSetHardwareVolumeDb(currentHardwareVolumeDb)
          }
        } catch (_: Throwable) {
          // ignore if native core already torn down
        }
      }
    }
  }

  private fun noteSeq(playSeq: Double?) {
    val seq = playSeq?.toLong() ?: return
    if (seq <= 0L) return
    latestPlaySeq.updateAndGet { cur -> if (seq > cur) seq else cur }
    if (NativeAudioCore.isLoaded) {
      try {
        NativeAudioCore.nativeNotePlaySeq(seq)
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  private fun runPlaybackBlocking(block: () -> Unit) {
    if (onPlaybackThread.get() == true) {
      block()
      return
    }
    val latch = CountDownLatch(1)
    playbackExecutor.execute {
      try {
        onPlaybackThread.set(true)
        block()
      } finally {
        latch.countDown()
      }
    }
    try {
      latch.await(30, TimeUnit.SECONDS)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
  }

  private fun safeSendEvent(name: String, body: Map<String, Any?>) {
    try {
      sendEvent(name, body)
    } catch (_: Throwable) {
      // Ignore if JS runtime is shutting down or not yet ready.
    }
  }

  private fun parseWireError(raw: String): Pair<String, String> {
    val idx = raw.indexOf('|')
    return if (idx > 0) {
      raw.substring(0, idx) to raw.substring(idx + 1)
    } else {
      "PLAYBACK_ERROR" to raw
    }
  }

  override fun definition() = ModuleDefinition {
    Name("AudiophileCore")

    Events(
      "onPlaybackStateChange",
      "onTrackTransition",
      "onPlaybackError",
      "onDacStateChange",
      "onHardwareVolumeChange",
      "onError",
      "onTransportCommand",
    )

    OnCreate {
      try {
        val ctx = appContext.reactContext ?: return@OnCreate
        NativeAudioCore.ensureContext(ctx)
        val store = DacVolumeStore(ctx)
        volumeStore = store
        val keepAlive = OneUiKeepAliveManager(ctx)
        keepAliveManager = keepAlive

        volumeController = HardwareVolumeController(
          context = ctx,
          volumeStore = store,
          usbManager = { usbManager },
          onVolumeChanged = { db, isHardware, source ->
            val snapped = if (db > -0.01f) 0f else db
            if (isHardware) {
              val clamped = snapped.coerceIn(-127f, 0f)
              currentHardwareVolumeDb = clamped
              usbManager?.activeVidPid()?.let { vidPid ->
                if (isHardwareVolumeChannelActive()) {
                  store.saveVolumeDebounced(vidPid, clamped)
                }
              }
              dispatchVolumeToNativeAsync(true, clamped.toDouble())
            } else {
              val clamped = snapped.toDouble().coerceIn(-96.0, 0.0)
              currentDigitalVolumeDb = clamped
              if (!isHardwareVolumeChannelActive() && currentVolumeControlMode != "fixed_100") {
                usbManager?.activeVidPid()?.let { vidPid ->
                  store.saveVolumeDebounced(vidPid, clamped.toFloat())
                }
              }
              dispatchVolumeToNativeAsync(false, clamped)
            }
            safeSendEvent(
              "onHardwareVolumeChange",
              mapOf(
                "volumeDb" to snapped.toDouble(),
                "isHardware" to isHardware,
                "source" to source,
              ),
            )
          },
        )

        usbManager = UsbDacManager(
          context = ctx,
          volumeStore = store,
          onApplyInitialVolume = { initialDb, hasVolCtrl, effectiveMode, _ ->
            synchronized(volumeDispatchLock) {
              invalidateVolumeDispatchEpochLocked()
              currentVolumeControlMode = effectiveMode
              volumeController?.setVolumeControlMode(effectiveMode)
              usbManager?.configureVolumeControlMode(effectiveMode)
              when {
                effectiveMode == "fixed_100" -> {
                  // Leave hardware volume untouched in fixed 100% mode; only ensure digital gain is 0 dB.
                  currentDigitalVolumeDb = 0.0
                  if (NativeAudioCore.isLoaded) {
                    NativeAudioCore.nativeSetDuckGainDb(0.0)
                    NativeAudioCore.nativeSwitchVolumeControlMode("fixed_100", 0.0)
                  }
                }
                effectiveMode == "digital" ||
                  ((effectiveMode == "auto" || effectiveMode == "dac_hardware") && !hasVolCtrl) -> {
                  val rawDig = initialDb.toDouble().coerceIn(-96.0, 0.0)
                  val clampedDig = if (rawDig > -0.01) 0.0 else rawDig
                  currentDigitalVolumeDb = clampedDig
                  currentHardwareVolumeDb = 0f
                  if (NativeAudioCore.isLoaded) {
                    NativeAudioCore.nativeSwitchVolumeControlMode(effectiveMode, clampedDig)
                    if (audioFocusDucked && !duckedViaHardware) {
                      NativeAudioCore.nativeSetDuckGainDb(-12.0)
                    } else if (audioFocusDucked) {
                      duckedViaHardware = false
                      NativeAudioCore.nativeSetDuckGainDb(-12.0)
                    }
                  }
                  volumeController?.syncCurrentDb(clampedDig.toFloat())
                }
                else -> {
                  val clampedHw = initialDb.coerceIn(-127f, 0f)
                  currentHardwareVolumeDb = clampedHw
                  currentDigitalVolumeDb = 0.0
                  if (NativeAudioCore.isLoaded) {
                    val appliedHw = if (audioFocusDucked && duckedViaHardware) {
                      (clampedHw - 12f).coerceIn(-127f, 0f)
                    } else {
                      clampedHw
                    }
                    if (audioFocusDucked && duckedViaHardware) {
                      NativeAudioCore.nativeSetDuckGainDb(0.0)
                    }
                    NativeAudioCore.nativeSwitchVolumeControlMode(effectiveMode, appliedHw.toDouble())
                  }
                  volumeController?.syncCurrentDb(clampedHw)
                }
              }
            }
          },
          onDacEvent = { attached, connected, dacInfo, reason ->
            if (connected && dacInfo != null) {
              val initDb = (dacInfo["initialVolumeDb"] as? Number)?.toFloat()
              val effectiveMode = (dacInfo["effectiveVolumeControlMode"] as? String) ?: currentVolumeControlMode
              volumeController?.onDacConnectionChanged(
                true,
                if (effectiveMode == "fixed_100") null else initDb,
              )
            } else if ((reason == "detached" || reason == "disconnected") && usbManager?.isConnected() != true) {
              invalidateVolumeDispatchEpoch()
              volumeStore?.flushPendingSave()
              clearAudioFocusDucking()
              resetDigitalVolumeForNonUsbRoute()
              AudiophilePlaybackService.setVolumeProvider(null)
              volumeController?.onDacConnectionChanged(false, null)
              keepAliveManager?.onUsbDetached()
            }
            safeSendEvent(
              "onDacStateChange",
              mapOf(
                "attached" to attached,
                "connected" to connected,
                "dac" to dacInfo,
                "reason" to reason,
              ),
            )
          },
        ).also { it.register() }

        // Lock screen / notification / headset. Not an AppState hook: leaving
        // the app must not pause or reopen the USB stream.
        AudiophilePlaybackService.onTransport = { action, value ->
          safeSendEvent(
            "onTransportCommand",
            mapOf("action" to action, "value" to (value?.toDouble() ?: 0.0)),
          )
        }
        AudiophilePlaybackService.onServiceStarted = {
          volumeController?.onServiceStarted()
        }
        AudiophilePlaybackService.onPlaybackPaused = {
          volumeController?.onPlaybackChanged(false, immediate = true)
        }
        AudiophilePlaybackService.onServiceStopped = {
          volumeStore?.flushPendingSave()
          clearAudioFocusDucking()
          volumeController?.onPlaybackThread(0, false)
          volumeController?.onPlaybackChanged(false, immediate = true)
          keepAliveManager?.release()
        }
        AudiophilePlaybackService.onDuckStateChanged = { ducked ->
          if (ducked) {
            synchronized(volumeDispatchLock) {
              when {
                shouldDuckViaDigital() -> {
                  invalidateVolumeDispatchEpochLocked()
                  audioFocusDucked = true
                  duckedViaHardware = false
                  if (NativeAudioCore.isLoaded) {
                    NativeAudioCore.nativeSetDuckGainDb(-12.0)
                  }
                  true
                }
                currentVolumeControlMode != "fixed_100" &&
                  usbManager?.isConnected() == true &&
                  usbManager?.activeHasVolumeControl() == true -> {
                  invalidateVolumeDispatchEpochLocked()
                  audioFocusDucked = true
                  duckedViaHardware = true
                  if (NativeAudioCore.isLoaded) {
                    val duckDb = (currentHardwareVolumeDb - 12f).coerceIn(-127f, 0f)
                    NativeAudioCore.nativeSetHardwareVolumeDb(duckDb)
                  }
                  true
                }
                else -> false
              }
            }
          } else {
            clearAudioFocusDucking()
            true
          }
        }
        AudiophilePlaybackService.onTaskRemovedCleanup = {
          val nextSeq = latestPlaySeq.incrementAndGet()
          if (NativeAudioCore.isLoaded) {
            try {
              NativeAudioCore.nativeNotePlaySeq(nextSeq)
            } catch (_: Throwable) {
              // ignore
            }
          }
          lastArtworkUrl = null
          clearAudioFocusDucking()
          AudiophilePlaybackService.setVolumeProvider(null)
          try {
            volumeController?.onPlaybackThread(0, false)
          } catch (_: Throwable) {
            // ignore
          }
          try {
            volumeController?.onPlaybackChanged(false, immediate = true)
          } catch (_: Throwable) {
            // ignore
          }
          try {
            volumeController?.deactivate()
          } catch (_: Throwable) {
            // ignore
          }
          try {
            keepAliveManager?.release()
          } catch (_: Throwable) {
            // ignore
          }
          try {
            usbManager?.disconnect(skipServiceStop = true)
          } catch (_: Throwable) {
            // ignore
          }
          try {
            SmbLanClient.shutdown()
          } catch (_: Throwable) {
            // ignore
          }
        }
        TaskRemovedCleanupService.arm(ctx)
        val app = ctx.applicationContext as? Application
        if (app != null && lifecycleCallbacks == null) {
          val cb = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
              TaskRemovedCleanupService.arm(activity.applicationContext)
            }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityStarted(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
          }
          app.registerActivityLifecycleCallbacks(cb)
          lifecycleCallbacks = cb
        }

        NativeAudioCore.playbackThreadListener = { tid, isUsbExclusive ->
          keepAliveManager?.onPlaybackThread(tid, isUsbExclusive)
          volumeController?.onPlaybackThread(tid, isUsbExclusive)
          if (!isUsbExclusive || tid <= 0) {
            AudiophilePlaybackService.setVolumeProvider(null)
          }
        }

        NativeAudioCore.hardwareVolumeAvailabilityListener = { available ->
          usbManager?.setActiveHasVolumeControl(available)
          if (!available &&
            (currentVolumeControlMode == "auto" || currentVolumeControlMode == "dac_hardware")
          ) {
            synchronized(volumeDispatchLock) {
              invalidateVolumeDispatchEpochLocked()
              if (currentDigitalVolumeDb >= -0.05 && currentHardwareVolumeDb < -0.05) {
                val fallbackDig = currentHardwareVolumeDb.toDouble().coerceIn(-96.0, 0.0)
                currentDigitalVolumeDb = if (fallbackDig > -0.01) 0.0 else fallbackDig
                volumeController?.syncCurrentDb(currentDigitalVolumeDb.toFloat())
              }
              if (audioFocusDucked && duckedViaHardware) {
                duckedViaHardware = false
                if (NativeAudioCore.isLoaded) {
                  NativeAudioCore.nativeSetDuckGainDb(-12.0)
                }
              }
              if (NativeAudioCore.isLoaded) {
                val appliedDig = currentDigitalVolumeDb
                NativeAudioCore.nativeSetDigitalVolumeDb(appliedDig)
              }
            }
            safeSendEvent(
              "onHardwareVolumeChange",
              mapOf("volumeDb" to currentDigitalVolumeDb, "isHardware" to false),
            )
          }
        }

        NativeAudioCore.playbackStateListener = { playing, posMs, durMs, ended, playSeq ->
          volumeController?.onPlaybackChanged(playing)
          keepAliveManager?.onPlaybackState(playing)
          AudiophilePlaybackService.noteProgress(playing, posMs, durMs)
          safeSendEvent(
            "onPlaybackStateChange",
            mapOf(
              "isPlaying" to playing,
              "positionMs" to posMs.toDouble(),
              "durationMs" to durMs.toDouble(),
              "ended" to ended,
              "playSeq" to playSeq.toDouble(),
            ),
          )
        }

        NativeAudioCore.trackTransitionListener = { nextUri, playSeq ->
          safeSendEvent(
            "onTrackTransition",
            mapOf(
              "uri" to nextUri,
              "playSeq" to playSeq.toDouble(),
            ),
          )
        }

        NativeAudioCore.playbackErrorListener = { code, message, playSeq ->
          volumeController?.onPlaybackThread(0, false)
          volumeController?.onPlaybackChanged(false)
          AudiophilePlaybackService.setVolumeProvider(null)
          keepAliveManager?.onPlaybackState(false)
          safeSendEvent(
            "onPlaybackError",
            mapOf("code" to code, "message" to message, "playSeq" to playSeq.toDouble()),
          )
          safeSendEvent(
            "onError",
            mapOf("code" to code, "message" to message, "playSeq" to playSeq.toDouble()),
          )
        }
        NativeAudioCore.hardwareVolumeReadbackListener = { actualDb, locked ->
          if (!audioFocusDucked) {
            if (isHardwareVolumeChannelActive() && currentVolumeControlMode != "fixed_100") {
              val raw = actualDb.coerceIn(-127f, 0f)
              val snapped = if (raw > -0.01f) 0f else raw
              currentHardwareVolumeDb = snapped
              volumeController?.syncCurrentDb(snapped)
              safeSendEvent(
                "onHardwareVolumeChange",
                mapOf(
                  "volumeDb" to snapped.toDouble(),
                  "isHardware" to true,
                  "source" to "readback",
                  "hwVolumeLocked" to locked,
                  "readbackDb" to snapped.toDouble(),
                ),
              )
            }
          }
        }
      } catch (_: Throwable) {
        // Never crash app startup or hang the splash screen if native setup fails.
      }
    }

    OnDestroy {
      try {
        val app = appContext.reactContext?.applicationContext as? Application
        lifecycleCallbacks?.let { app?.unregisterActivityLifecycleCallbacks(it) }
      } catch (_: Throwable) {
        // ignore
      }
      lifecycleCallbacks = null
      AudiophilePlaybackService.onTaskRemovedCleanup = null
      AudiophilePlaybackService.onDuckStateChanged = null
      try {
        keepAliveManager?.release()
      } catch (_: Throwable) {
        // ignore
      }
      keepAliveManager = null
      try {
        volumeController?.release()
      } catch (_: Throwable) {
        // ignore
      }
      volumeController = null
      try {
        SmbLanClient.shutdown()
      } catch (_: Throwable) {
        // ignore
      }
      try {
        usbManager?.disconnect()
        usbManager?.unregister()
      } catch (_: Throwable) {
        // ignore
      }
      usbManager = null
      NativeAudioCore.playbackStateListener = null
      NativeAudioCore.trackTransitionListener = null
      NativeAudioCore.playbackErrorListener = null
      NativeAudioCore.playbackThreadListener = null
      NativeAudioCore.hardwareVolumeAvailabilityListener = null
      NativeAudioCore.hardwareVolumeReadbackListener = null
      AudiophilePlaybackService.onTransport = null
      AudiophilePlaybackService.onServiceStarted = null
      AudiophilePlaybackService.onPlaybackPaused = null
      AudiophilePlaybackService.onServiceStopped = null
      volumeStore?.flushPendingSave()
      try {
        ioExecutor.shutdownNow()
      } catch (_: Throwable) {
        // ignore
      }
      try {
        playbackExecutor.shutdownNow()
      } catch (_: Throwable) {
        // ignore
      }
      try {
        volumeExecutor.shutdownNow()
      } catch (_: Throwable) {
        // ignore
      }
    }

    Function("isNativeAvailable") {
      try {
        NativeAudioCore.isLoaded
      } catch (_: Throwable) {
        false
      }
    }

    Function("detectDac") {
      try {
        usbManager?.listAudioDacs() ?: emptyList<Map<String, Any?>>()
      } catch (_: Throwable) {
        emptyList<Map<String, Any?>>()
      }
    }

    AsyncFunction("connectDac") { vidPid: String?, promise: Promise ->
      val mgr = usbManager
      if (mgr == null) {
        promise.resolve(null)
        return@AsyncFunction
      }
      mgr.connect(vidPid) { info, err ->
        if (err != null) {
          safeSendEvent("onError", mapOf("message" to err))
          promise.resolve(null)
        } else {
          promise.resolve(info)
        }
      }
    }

    AsyncFunction("disconnectDac") { promise: Promise ->
      volumeStore?.flushPendingSave()
      clearAudioFocusDucking()
      resetDigitalVolumeForNonUsbRoute()
      AudiophilePlaybackService.setVolumeProvider(null)
      volumeController?.onDacConnectionChanged(false, null)
      usbManager?.disconnect()
      promise.resolve(null)
    }

    Function("setOutputMode") { mode: String ->
      val wasExclusive = currentOutputMode == "usb_exclusive" || (usbManager?.isConnected() == true)
      if (currentOutputMode != mode) {
        clearAudioFocusDucking()
      }
      currentOutputMode = mode
      usbManager?.setOutputMode(mode)
      volumeController?.setOutputMode(mode)
      if (mode != "usb_exclusive") {
        resetDigitalVolumeForNonUsbRoute()
        AudiophilePlaybackService.setVolumeProvider(null)
      }
      if (mode != "usb_exclusive" && usbManager?.isConnected() == true) {
        try {
          usbManager?.disconnect(expectHalRebind = (mode == "android_direct" && wasExclusive))
        } catch (_: Throwable) {
          // ignore
        }
      }
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetOutputMode(mode)
      }
    }

    AsyncFunction("play") { uri: String, headers: Map<String, String>?, playSeq: Double?, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(
          mapOf(
            "ok" to false,
            "code" to "SINK_ERROR",
            "error" to "Native library libaudio_core.so not loaded",
          ),
        )
        return@AsyncFunction
      }
      val seq = playSeq?.toLong() ?: 0L
      noteSeq(playSeq)
      val headersJson = JSONObject(headers ?: emptyMap<String, String>()).toString()
      playbackExecutor.execute {
        onPlaybackThread.set(true)
        try {
          if (seq > 0L && seq != latestPlaySeq.get()) {
            promise.resolve(mapOf("ok" to false, "code" to "SUPERSEDED", "error" to "stale play"))
            return@execute
          }
          clearAudioFocusDucking()
          val err = NativeAudioCore.nativePlay(uri, headersJson, seq)
          if (seq > 0L && seq != latestPlaySeq.get()) {
            promise.resolve(mapOf("ok" to false, "code" to "SUPERSEDED", "error" to "stale play"))
            return@execute
          }
          if (err.isEmpty()) {
            appContext.reactContext?.let {
              AudiophilePlaybackService.startOrUpdate(
                it,
                lastTitle,
                lastArtist,
                true,
                artworkUrl = lastArtworkUrl,
              )
            }
            promise.resolve(mapOf("ok" to true))
          } else {
            val (code, message) = parseWireError(err)
            if (code != "SUPERSEDED") {
              safeSendEvent(
                "onPlaybackError",
                mapOf("code" to code, "message" to message, "playSeq" to seq.toDouble()),
              )
              safeSendEvent(
                "onError",
                mapOf("code" to code, "message" to message, "playSeq" to seq.toDouble()),
              )
            }
            promise.resolve(mapOf("ok" to false, "code" to code, "error" to message))
          }
        } catch (t: Throwable) {
          val msg = t.message ?: t.javaClass.simpleName
          safeSendEvent(
            "onPlaybackError",
            mapOf("code" to "NETWORK_ERROR", "message" to msg, "playSeq" to seq.toDouble()),
          )
          promise.resolve(mapOf("ok" to false, "code" to "NETWORK_ERROR", "error" to msg))
        }
      }
    }

    AsyncFunction("prepareNext") { uri: String, headers: Map<String, String>?, playSeq: Double?, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("ok" to false, "code" to "SINK_ERROR", "error" to "Native library not loaded"))
        return@AsyncFunction
      }
      val seq = playSeq?.toLong() ?: 0L
      val headersJson = JSONObject(headers ?: emptyMap<String, String>()).toString()
      playbackExecutor.execute {
        onPlaybackThread.set(true)
        try {
          val err = NativeAudioCore.nativePrepareNext(uri, headersJson, seq)
          if (err.isEmpty()) {
            promise.resolve(mapOf("ok" to true))
          } else {
            val (code, message) = parseWireError(err)
            promise.resolve(mapOf("ok" to false, "code" to code, "error" to message))
          }
        } catch (t: Throwable) {
          promise.resolve(
            mapOf("ok" to false, "code" to "NETWORK_ERROR", "error" to (t.message ?: t.javaClass.simpleName)),
          )
        }
      }
    }

    Function("notePlaySeq") { playSeq: Double ->
      noteSeq(playSeq)
    }

    Function("noteNextSeq") { nextSeq: Double ->
      val seq = nextSeq.toLong()
      if (seq > 0L && NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeNoteNextSeq(seq)
        } catch (_: Throwable) {
          // ignore
        }
      }
    }

    Function("clearNextTrack") {
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeClearNext()
        } catch (_: Throwable) {
          // ignore
        }
      }
    }

    Function("stop") {
      lastArtworkUrl = null
      clearAudioFocusDucking()
      volumeController?.onPlaybackThread(0, false)
      volumeController?.onPlaybackChanged(false)
      AudiophilePlaybackService.setVolumeProvider(null)
      runPlaybackBlocking {
        if (NativeAudioCore.isLoaded) {
          try {
            NativeAudioCore.nativeStop()
          } catch (_: Throwable) {
            // ignore
          }
        }
      }
      appContext.reactContext?.let {
        AudiophilePlaybackService.stop(it)
      }
    }

    Function("pause") {
      clearAudioFocusDucking()
      volumeController?.onPlaybackChanged(false, immediate = true)
      AudiophilePlaybackService.setVolumeProvider(null)
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativePause()
      }
      val ctx = appContext.reactContext
      // Stop already released the session. Starting the service again would
      // put it back in front of the default player's MediaSession.
      if (ctx != null && AudiophilePlaybackService.isServiceRunning) {
        AudiophilePlaybackService.startOrUpdate(
          ctx,
          lastTitle,
          lastArtist,
          false,
          artworkUrl = lastArtworkUrl,
        )
      }
    }

    Function("resume") {
      volumeController?.onPlaybackChanged(true)
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeResume()
      }
      appContext.reactContext?.let {
        AudiophilePlaybackService.startOrUpdate(
          it,
          lastTitle,
          lastArtist,
          true,
          artworkUrl = lastArtworkUrl,
        )
      }
    }

    Function("seekTo") { ms: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSeekToMs(ms.toLong().coerceAtLeast(0L))
      }
    }

    Function("setHardwareVolume") { db: Double ->
      synchronized(volumeDispatchLock) {
        invalidateVolumeDispatchEpochLocked()
        if (currentVolumeControlMode == "fixed_100") {
          // Never send SET_CUR in fixed_100 mode so the DAC's physical level stays untouched.
          return@Function
        }
        val clamped = db.toFloat().coerceIn(-127f, 0f)
        currentHardwareVolumeDb = clamped
        if (isHardwareVolumeChannelActive()) {
          volumeController?.syncCurrentDb(clamped)
          usbManager?.activeVidPid()?.let { vidPid ->
            volumeStore?.saveVolumeDebounced(vidPid, clamped)
          }
        }
        if (NativeAudioCore.isLoaded) {
          val applied = if (audioFocusDucked && duckedViaHardware) {
            (clamped - 12f).coerceIn(-127f, 0f)
          } else {
            clamped
          }
          NativeAudioCore.nativeSetHardwareVolumeDb(applied)
        }
      }
    }

    Function("setDigitalVolume") { db: Double ->
      synchronized(volumeDispatchLock) {
        invalidateVolumeDispatchEpochLocked()
        val rawClamped = db.coerceIn(-96.0, 0.0)
        val clamped = if (rawClamped > -0.01) 0.0 else rawClamped
        currentDigitalVolumeDb = clamped
        if (!isHardwareVolumeChannelActive() && currentVolumeControlMode != "fixed_100") {
          volumeController?.syncCurrentDb(clamped.toFloat())
          usbManager?.activeVidPid()?.let { vidPid ->
            volumeStore?.saveVolumeDebounced(vidPid, clamped.toFloat())
          }
        }
        if (NativeAudioCore.isLoaded) {
          NativeAudioCore.nativeSetDigitalVolumeDb(clamped)
        }
      }
    }

    Function("setVolumeButtonControl") { enabled: Boolean, stepDb: Double ->
      volumeController?.configure(enabled, stepDb.toFloat())
    }

    Function("setBitPerfect") { enabled: Boolean ->
      currentBitPerfect = enabled
      if (enabled && audioFocusDucked && !duckedViaHardware && !shouldDuckViaDigital()) {
        clearAudioFocusDucking()
      }
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetBitPerfect(enabled)
      }
    }

    Function("setPeqFilters") { enabled: Boolean, preampDb: Double, filters: List<Map<String, Any?>> ->
      if (NativeAudioCore.isLoaded) {
        val arr = JSONArray()
        for (f in filters) {
          arr.put(JSONObject(f))
        }
        NativeAudioCore.nativeSetPeqFilters(enabled, preampDb, arr.toString())
      }
    }

    AsyncFunction("importAutoEqPreset") { presetText: String, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("preampDb" to 0.0, "filters" to emptyList<Any>(), "error" to "Native unavailable"))
        return@AsyncFunction
      }
      try {
        val raw = NativeAudioCore.nativeImportAutoEq(presetText)
        val obj = JSONObject(raw)
        if (obj.has("error")) {
          promise.resolve(mapOf("preampDb" to 0.0, "filters" to emptyList<Any>(), "error" to obj.optString("error")))
        } else {
          val filtersJson = obj.optJSONArray("filters") ?: JSONArray()
          val list = mutableListOf<Map<String, Any>>()
          for (i in 0 until filtersJson.length()) {
            val item = filtersJson.getJSONObject(i)
            list.add(
              mapOf(
                "enabled" to item.optBoolean("enabled", true),
                "type" to item.optString("type", "PK"),
                "freq" to item.optDouble("freq", 1000.0),
                "gain" to item.optDouble("gain", 0.0),
                "q" to item.optDouble("q", 0.707),
              ),
            )
          }
          promise.resolve(mapOf("preampDb" to obj.optDouble("preampDb", 0.0), "filters" to list))
        }
      } catch (t: Throwable) {
        promise.resolve(mapOf("preampDb" to 0.0, "filters" to emptyList<Any>(), "error" to (t.message ?: "Parse error")))
      }
    }

    Function("setReplayGain") { trackGainDb: Double, preampDb: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetReplayGain(trackGainDb, preampDb)
      }
    }

    Function("setChannelBalance") { balance: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetChannelBalance(balance.coerceIn(-1.0, 1.0))
      }
    }

    Function("setTargetSampleRate") { sampleRate: Int ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetTargetSampleRate(sampleRate.coerceAtLeast(0))
      }
    }

    Function("setCrossfeed") { enabled: Boolean, preset: String, cutoffHz: Double, feedDb: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetCrossfeed(enabled, preset, cutoffHz, feedDb)
      }
    }

    Function("setConvolver") { enabled: Boolean, irPath: String, irName: String ->
      if (NativeAudioCore.isLoaded) {
        val cleanPath = irPath.removePrefix("file://")
        NativeAudioCore.nativeSetConvolver(enabled, cleanPath, irName)
      }
    }

    Function("setSkipSilence") { enabled: Boolean, thresholdDb: Double, minMs: Int ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetSkipSilence(enabled, thresholdDb, minMs)
      }
    }

    Function("setCrossfadeSec") { sec: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetCrossfadeSec(sec.coerceIn(0.0, 12.0))
      }
    }

    Function("setPlaybackSpeed") { speed: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetPlaybackSpeed(speed.coerceIn(0.5, 2.0))
      }
    }

    Function("setSafeVolumeOnNewDac") { enabled: Boolean, safeDb: Double ->
      volumeStore?.configureSafeVolume(enabled, safeDb.toFloat())
    }

    Function("playTestTone") { enabled: Boolean ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativePlayTestTone(enabled)
      }
    }

    Function("setDigitalHeadroomDb") { db: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetDigitalHeadroomDb(db)
      }
    }

    Function("setTpdfDither") { enabled: Boolean ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetTpdfDither(enabled)
      }
    }

    Function("getSavedDacVolume") { vidPid: String? ->
      val id = vidPid?.takeIf { it.isNotBlank() } ?: usbManager?.activeVidPid()
      if (id.isNullOrBlank()) null else volumeStore?.getSavedVolume(id)?.toDouble()
    }

    Function("switchVolumeControlMode") { mode: String, targetDb: Double ->
      synchronized(volumeDispatchLock) {
        invalidateVolumeDispatchEpochLocked()
        val normalizedMode = when (mode) {
          "dac_hardware", "digital", "fixed_100" -> mode
          else -> "auto"
        }
        val rawClamped = targetDb.coerceIn(-96.0, 0.0)
        val snapped = if (rawClamped > -0.01) 0.0 else rawClamped

        usbManager?.activeVidPid()?.let { vidPid ->
          volumeStore?.saveVolumeControlMode(vidPid, normalizedMode)
        }

        currentVolumeControlMode = normalizedMode
        if (normalizedMode == "fixed_100") {
          clearAudioFocusDucking()
        }

        volumeController?.setVolumeControlMode(normalizedMode)
        usbManager?.configureVolumeControlMode(normalizedMode)

        if (usbManager?.isConnected() != true ||
          (currentOutputMode != "usb_exclusive" && currentOutputMode != "auto")
        ) {
          currentDigitalVolumeDb = 0.0
          if (NativeAudioCore.isLoaded) {
            NativeAudioCore.nativeSwitchVolumeControlMode(normalizedMode, 0.0)
          }
          return@Function mapOf(
            "mode" to normalizedMode,
            "appliedDb" to 0.0,
            "isHardware" to false,
          )
        }

        if (normalizedMode == "fixed_100") {
          currentDigitalVolumeDb = 0.0
          if (NativeAudioCore.isLoaded) {
            NativeAudioCore.nativeSwitchVolumeControlMode("fixed_100", 0.0)
          }
          return@Function mapOf(
            "mode" to "fixed_100",
            "appliedDb" to 0.0,
            "isHardware" to false,
          )
        }

        val useHw = isHardwareVolumeChannelActive()
        if (useHw) {
          val clampedHw = snapped.toFloat().coerceIn(-127f, 0f)
          currentHardwareVolumeDb = clampedHw
          currentDigitalVolumeDb = 0.0
          if (audioFocusDucked) {
            duckedViaHardware = true
            if (NativeAudioCore.isLoaded) {
              NativeAudioCore.nativeSetDuckGainDb(0.0)
            }
          }
          val applied = if (audioFocusDucked && duckedViaHardware) {
            (clampedHw - 12f).coerceIn(-127f, 0f).toDouble()
          } else {
            clampedHw.toDouble()
          }
          if (NativeAudioCore.isLoaded) {
            NativeAudioCore.nativeSwitchVolumeControlMode(normalizedMode, applied)
          }
          volumeController?.syncCurrentDb(clampedHw)
          usbManager?.activeVidPid()?.let { vidPid ->
            volumeStore?.saveVolume(vidPid, clampedHw)
          }
          mapOf(
            "mode" to normalizedMode,
            "appliedDb" to clampedHw.toDouble(),
            "isHardware" to true,
          )
        } else {
          currentDigitalVolumeDb = snapped
          currentHardwareVolumeDb = 0f
          if (audioFocusDucked) {
            duckedViaHardware = false
            if (NativeAudioCore.isLoaded) {
              NativeAudioCore.nativeSetDuckGainDb(-12.0)
            }
          }
          if (NativeAudioCore.isLoaded) {
            NativeAudioCore.nativeSwitchVolumeControlMode(normalizedMode, snapped)
          }
          volumeController?.syncCurrentDb(snapped.toFloat())
          usbManager?.activeVidPid()?.let { vidPid ->
            volumeStore?.saveVolume(vidPid, snapped.toFloat())
          }
          mapOf(
            "mode" to normalizedMode,
            "appliedDb" to snapped,
            "isHardware" to false,
          )
        }
      }
    }

    Function("setUsbExclusiveOptions") {
      outputBitDepth: Int,
      fgBufferMs: Int,
      bgBufferMs: Int,
      bitDepthCompat: Boolean,
      channelCompat: Boolean,
      delayedUsbLink: Boolean,
      smoothVolumeHandoff: Boolean,
      volumeControlMode: String ->
      val prevMode = currentVolumeControlMode
      currentVolumeControlMode = volumeControlMode
      if (prevMode != volumeControlMode && volumeControlMode == "fixed_100") {
        clearAudioFocusDucking()
      }
      volumeController?.setVolumeControlMode(volumeControlMode)
      usbManager?.configureVolumeControlMode(volumeControlMode)
      if (volumeControlMode != "fixed_100") {
        volumeController?.syncCurrentDb(
          if (isHardwareVolumeChannelActive()) currentHardwareVolumeDb else currentDigitalVolumeDb.toFloat(),
        )
      }
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetUsbExclusiveOptions(
          outputBitDepth,
          fgBufferMs,
          bgBufferMs,
          bitDepthCompat,
          channelCompat,
          delayedUsbLink,
          smoothVolumeHandoff,
          volumeControlMode,
        )
      }
    }

    Function("setOneUiKeepAliveEnabled") { enabled: Boolean ->
      keepAliveManager?.configureKeepAlive(enabled)
    }

    Function("setAudioFocusOptions") { enabled: Boolean, mode: String ->
      val normalized = AudiophilePlaybackService.normalizeFocusMode(mode)
      appContext.reactContext?.let {
        AudiophilePlaybackService.saveAudioFocusOptions(it, enabled, normalized)
      }
      AudiophilePlaybackService.onAudioFocusSettingChanged(enabled)
    }

    Function("setNotificationOptions") { showCloseButton: Boolean, terminateOnTaskRemoved: Boolean ->
      appContext.reactContext?.let {
        AudiophilePlaybackService.saveNotificationOptions(it, showCloseButton, terminateOnTaskRemoved)
      }
      AudiophilePlaybackService.refreshNotification()
    }

    Function("resetSignalStats") {
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeResetSignalStats()
      }
    }

    Function("getBatteryDiagnostics") {
      val ctx = appContext.reactContext
      val unrestricted = try {
        if (ctx != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
          pm?.isIgnoringBatteryOptimizations(ctx.packageName) == true
        } else {
          true
        }
      } catch (_: Throwable) {
        false
      }
      mapOf(
        "batteryUnrestricted" to unrestricted,
        "foregroundServiceActive" to AudiophilePlaybackService.isServiceRunning,
        "wakeLockActive" to AudiophilePlaybackService.isWakeLockHeld,
        "androidSdkInt" to Build.VERSION.SDK_INT,
        "adpfSessionActive" to (keepAliveManager?.adpfSessionActive == true),
        "silentKeepAliveActive" to (keepAliveManager?.silentTrackActive == true),
      )
    }

    Function("openBatteryOptimizationSettings") {
      val ctx = appContext.reactContext ?: return@Function false
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${ctx.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          ctx.startActivity(intent)
          return@Function true
        }
      } catch (_: Throwable) {
        // fall through to general list
      }
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          ctx.startActivity(fallback)
          return@Function true
        }
      } catch (_: Throwable) {
        // ignore
      }
      false
    }

    Function("getSignalPath") {
      val base = if (!NativeAudioCore.isLoaded) {
        defaultSignalPath().toMutableMap()
      } else {
        parseJsonToMap(NativeAudioCore.nativeGetSignalPath(), defaultSignalPath()).toMutableMap()
      }
      val vidPid = usbManager?.activeVidPid().orEmpty()
      if (vidPid.isNotEmpty()) {
        base["usbVidPid"] = vidPid
      }
      val usbEstablished =
        base["formatNegotiationStatus"] == "established" &&
          (base["outputMode"] as? String).orEmpty().startsWith("USB EXCLUSIVE")
      if (!usbEstablished && usbManager?.activeHasVolumeControl() == true) {
        base["hasHardwareVolume"] = true
      }
      base
    }

    Function("getDiagnostics") {
      if (!NativeAudioCore.isLoaded) {
        return@Function defaultDiagnostics()
      }
      parseJsonToMap(NativeAudioCore.nativeGetDiagnostics(), defaultDiagnostics())
    }

    AsyncFunction("parseCueFile") { path: String, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("error" to "Native library not loaded"))
        return@AsyncFunction
      }
      ioExecutor.execute {
        try {
          val raw = NativeAudioCore.nativeParseCueFile(path)
          promise.resolve(parseJsonToMap(raw, mapOf("error" to "Failed to parse CUE response")))
        } catch (t: Throwable) {
          promise.resolve(mapOf("error" to (t.message ?: "CUE parse error")))
        }
      }
    }

    AsyncFunction("inspectSacdIso") { path: String, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(
          mapOf(
            "isValid" to false,
            "albumTitle" to "",
            "areaLabel" to "Unknown",
            "trackCount" to 0,
            "isDstCompressed" to false,
            "sampleRateHz" to 0,
            "statusMessage" to "Native library not loaded",
            "error" to "Native library not loaded",
          ),
        )
        return@AsyncFunction
      }
      ioExecutor.execute {
        try {
          val raw = NativeAudioCore.nativeInspectSacdIso(path)
          promise.resolve(parseJsonToMap(raw, mapOf("isValid" to false, "statusMessage" to "SACD read failed")))
        } catch (t: Throwable) {
          promise.resolve(
            mapOf("isValid" to false, "statusMessage" to (t.message ?: "SACD error"), "error" to (t.message ?: "SACD error")),
          )
        }
      }
    }

    AsyncFunction("lanList") { params: Map<String, Any?>, promise: Promise ->
      ioExecutor.execute {
        try {
          val proto = (params["protocol"] as? String ?: "").lowercase()
          val hostOrUrl = params["hostOrUrl"] as? String ?: ""
          val port = (params["port"] as? Number)?.toInt() ?: 0
          val share = params["share"] as? String ?: ""
          val path = params["path"] as? String ?: "/"
          val username = params["username"] as? String ?: ""
          val password = params["password"] as? String ?: ""
          val domain = params["domain"] as? String ?: ""

          if (proto == "smb") {
            val entries = SmbLanClient.list(hostOrUrl, port, share, path, username, password, domain)
            promise.resolve(mapOf("entries" to entries))
          } else {
            if (!NativeAudioCore.isLoaded) {
              promise.resolve(mapOf("entries" to emptyList<Any>(), "error" to "Native library not loaded"))
              return@execute
            }
            val raw = NativeAudioCore.nativeLanList(proto, hostOrUrl, port, path, username, password)
            promise.resolve(parseJsonToMap(raw, mapOf("entries" to emptyList<Any>(), "error" to "LAN list failed")))
          }
        } catch (t: Throwable) {
          promise.resolve(mapOf("entries" to emptyList<Any>(), "error" to (t.message ?: "LAN error")))
        }
      }
    }

    AsyncFunction("smbPrepareStream") { params: Map<String, Any?>, promise: Promise ->
      ioExecutor.execute {
        try {
          val host = params["host"] as? String ?: ""
          val port = (params["port"] as? Number)?.toInt() ?: 445
          val share = params["share"] as? String ?: ""
          val filePath = params["filePath"] as? String ?: ""
          val username = params["username"] as? String ?: ""
          val password = params["password"] as? String ?: ""
          val domain = params["domain"] as? String ?: ""
          promise.resolve(SmbLanClient.prepareStream(host, port, share, filePath, username, password, domain))
        } catch (t: Throwable) {
          promise.resolve(mapOf("error" to (t.message ?: "SMB stream failed")))
        }
      }
    }

    AsyncFunction("readAudioTags") { path: String, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("error" to "Native library not loaded"))
        return@AsyncFunction
      }
      ioExecutor.execute {
        try {
          val raw = NativeAudioCore.nativeReadAudioTags(path)
          promise.resolve(parseJsonToMap(raw, mapOf("error" to "Tag read failed")))
        } catch (t: Throwable) {
          promise.resolve(mapOf("error" to (t.message ?: "Tag read error")))
        }
      }
    }

    AsyncFunction("writeAudioTags") { path: String, tags: Map<String, Any?>, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("ok" to false, "error" to "Native library not loaded"))
        return@AsyncFunction
      }
      ioExecutor.execute {
        try {
          val payloadJson = JSONObject(tags).toString()
          val raw = NativeAudioCore.nativeWriteAudioTags(path, payloadJson)
          promise.resolve(parseJsonToMap(raw, mapOf("ok" to false, "error" to "Tag write failed")))
        } catch (t: Throwable) {
          promise.resolve(mapOf("ok" to false, "error" to (t.message ?: "Tag write error")))
        }
      }
    }

    AsyncFunction("saveLocalLrc") { audioPath: String, lrcText: String, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("ok" to false, "error" to "Native library not loaded"))
        return@AsyncFunction
      }
      ioExecutor.execute {
        try {
          val raw = NativeAudioCore.nativeSaveSiblingLrc(audioPath, lrcText)
          promise.resolve(parseJsonToMap(raw, mapOf("ok" to false, "error" to "LRC save failed")))
        } catch (t: Throwable) {
          promise.resolve(mapOf("ok" to false, "error" to (t.message ?: "LRC save error")))
        }
      }
    }

    Function("copyToClipboard") { text: String ->
      val ctx = appContext.reactContext ?: return@Function
      val cb = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      cb?.setPrimaryClip(ClipData.newPlainText("UAC Diagnostics", text))
    }

    Function("updateNotificationMetadata") { title: String, artist: String, isPlaying: Boolean ->
      lastTitle = title
      lastArtist = artist
      appContext.reactContext?.let {
        AudiophilePlaybackService.startOrUpdate(
          it,
          title,
          artist,
          isPlaying,
          artworkUrl = lastArtworkUrl,
        )
      }
    }

    Function("updateMediaMetadata") { meta: Map<String, Any?> ->
      val title = meta["title"] as? String ?: lastTitle
      val artist = meta["artist"] as? String ?: lastArtist
      val album = meta["album"] as? String ?: ""
      val playing = meta["isPlaying"] as? Boolean ?: true
      val duration = (meta["durationMs"] as? Number)?.toLong() ?: -1L
      val position = (meta["positionMs"] as? Number)?.toLong() ?: -1L
      val hasArtworkKey = meta.containsKey("artworkUrl")
      val rawArtwork = (meta["artworkUrl"] as? String)?.trim()
      val artworkForService = if (hasArtworkKey) {
        lastArtworkUrl = rawArtwork?.takeIf { it.isNotEmpty() }
        rawArtwork ?: ""
      } else {
        lastArtworkUrl
      }
      lastTitle = title
      lastArtist = artist
      appContext.reactContext?.let {
        AudiophilePlaybackService.startOrUpdate(
          it, title, artist, playing, album, duration, position, artworkForService,
        )
      }
    }
  }

  private fun parseJsonToMap(json: String, fallback: Map<String, Any?>): Map<String, Any?> {
    return try {
      val obj = JSONObject(json)
      val out = mutableMapOf<String, Any?>()
      val keys = obj.keys()
      while (keys.hasNext()) {
        val k = keys.next()
        out[k] = when {
          obj.isNull(k) -> null
          else -> {
            val v = obj.get(k)
            if (v is JSONArray) {
              val list = mutableListOf<Any?>()
              for (i in 0 until v.length()) {
                list.add(if (v.isNull(i)) null else v.get(i))
              }
              list
            } else {
              v
            }
          }
        }
      }
      out
    } catch (_: Throwable) {
      fallback
    }
  }

  private fun defaultSignalPath(): Map<String, Any?> = mapOf(
    "sourceFormat" to "Idle",
    "sourceCodec" to "Idle",
    "sourceSampleRate" to 0,
    "sourceBitDepth" to 0,
    "sourceBitrateKbps" to 0,
    "sourceChannels" to 0,
    "sourcePathOrServer" to "",
    "decoder" to "—",
    "dspStatus" to "Bit-Perfect Bypass (100% DSP Off)",
    "bitPerfect" to true,
    "bitPerfectActive" to false,
    "decodingPrecision" to "Integer PCM",
    "bitPerfectBlockers" to emptyList<String>(),
    "volumeMappingMode" to "digital",
    "systemMixerBypassed" to false,
    "formatNegotiationStatus" to "waiting",
    "activePeqBands" to 0,
    "activeDspList" to emptyList<String>(),
    "resampled" to false,
    "outputMode" to "AUTO",
    "outputDeviceName" to "—",
    "outputBackend" to "—",
    "outputSampleRate" to 0,
    "outputBitDepth" to 0,
    "outputChannels" to 0,
    "isDop" to false,
    "isRawDsd" to false,
    "feedbackHz" to 0.0,
    "feedbackRateHz" to 0.0,
    "feedbackStale" to false,
    "hardwareVolumeDb" to -20.0,
    "digitalVolumeDb" to 0.0,
    "urbErrors" to 0,
    "underruns" to 0,
    "audioSessionId" to -1,
    "isPlaying" to false,
    "testTone" to false,
    "bufferWaterlineMs" to 0,
    "isoInFlight" to 0,
    "isoTotalUrbs" to 0,
    "samplePeakDb" to -120.0,
    "clippedSamples" to 0,
    "invalidSamples" to 0,
    "hasHardwareVolume" to false,
    "usbVidPid" to "",
    "uacVersion" to "",
  )

  private fun defaultDiagnostics(): Map<String, Any?> = mapOf(
    "usbConnected" to false,
    "usbDeviceName" to "",
    "uacVersion" to "—",
    "descriptorTree" to "Native library libaudio_core.so not loaded (build arm64-v8a first).",
    "feedbackHz" to 0.0,
    "urbErrors" to 0,
    "underruns" to 0,
    "activeAltSetting" to null,
    "activeEndpoint" to null,
    "lastError" to "",
    "lastErrorCode" to "",
    "recentLogs" to emptyList<String>(),
  )
}
