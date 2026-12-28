package expo.modules.audiophilecore

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

class AudiophileCoreModule : Module() {
  private var volumeStore: DacVolumeStore? = null
  private var usbManager: UsbDacManager? = null
  private var volumeController: HardwareVolumeController? = null
  private var ioExecutor = Executors.newSingleThreadExecutor()
  private var lastTitle: String = "Reresonus"
  private var lastArtist: String = "Audiophile Engine"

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
    )

    OnCreate {
      try {
        val ctx = appContext.reactContext ?: return@OnCreate
        NativeAudioCore.ensureContext(ctx)
        val store = DacVolumeStore(ctx)
        volumeStore = store

        volumeController = HardwareVolumeController(
          context = ctx,
          volumeStore = store,
          usbManager = { usbManager },
          onVolumeChanged = { db, isHardware ->
            safeSendEvent(
              "onHardwareVolumeChange",
              mapOf("volumeDb" to db.toDouble(), "isHardware" to isHardware),
            )
          },
        )

        usbManager = UsbDacManager(ctx, store) { attached, connected, dacInfo, reason ->
          if (connected && dacInfo != null) {
            val initDb = (dacInfo["initialVolumeDb"] as? Number)?.toFloat()
            if (initDb != null) volumeController?.syncCurrentDb(initDb)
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
        }.also { it.register() }

        NativeAudioCore.playbackStateListener = { playing, posMs, durMs, ended ->
          volumeController?.onPlaybackChanged(playing)
          safeSendEvent(
            "onPlaybackStateChange",
            mapOf(
              "isPlaying" to playing,
              "positionMs" to posMs.toDouble(),
              "durationMs" to durMs.toDouble(),
              "ended" to ended,
            ),
          )
        }

        NativeAudioCore.trackTransitionListener = { nextUri ->
          safeSendEvent(
            "onTrackTransition",
            mapOf("uri" to nextUri),
          )
        }

        NativeAudioCore.playbackErrorListener = { code, message ->
          volumeController?.onPlaybackChanged(false)
          safeSendEvent(
            "onPlaybackError",
            mapOf("code" to code, "message" to message),
          )
          safeSendEvent(
            "onError",
            mapOf("code" to code, "message" to message),
          )
        }
      } catch (_: Throwable) {
        // Never crash app startup or hang the splash screen if native setup fails.
      }
    }

    OnDestroy {
      try {
        volumeController?.release()
      } catch (_: Throwable) {
        // ignore
      }
      volumeController = null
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
      try {
        ioExecutor.shutdownNow()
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
      usbManager?.disconnect()
      promise.resolve(null)
    }

    Function("setOutputMode") { mode: String ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetOutputMode(mode)
      }
    }

    AsyncFunction("play") { uri: String, headers: Map<String, String>?, promise: Promise ->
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
      val headersJson = JSONObject(headers ?: emptyMap<String, String>()).toString()
      ioExecutor.execute {
        try {
          val err = NativeAudioCore.nativePlay(uri, headersJson)
          if (err.isEmpty()) {
            appContext.reactContext?.let {
              AudiophilePlaybackService.startOrUpdate(it, lastTitle, lastArtist, true)
            }
            promise.resolve(mapOf("ok" to true))
          } else {
            val (code, message) = parseWireError(err)
            safeSendEvent("onPlaybackError", mapOf("code" to code, "message" to message))
            safeSendEvent("onError", mapOf("code" to code, "message" to message))
            promise.resolve(mapOf("ok" to false, "code" to code, "error" to message))
          }
        } catch (t: Throwable) {
          val msg = t.message ?: t.javaClass.simpleName
          safeSendEvent("onPlaybackError", mapOf("code" to "NETWORK_ERROR", "message" to msg))
          promise.resolve(mapOf("ok" to false, "code" to "NETWORK_ERROR", "error" to msg))
        }
      }
    }

    AsyncFunction("prepareNext") { uri: String, headers: Map<String, String>?, promise: Promise ->
      if (!NativeAudioCore.isLoaded) {
        promise.resolve(mapOf("ok" to false, "code" to "SINK_ERROR", "error" to "Native library not loaded"))
        return@AsyncFunction
      }
      val headersJson = JSONObject(headers ?: emptyMap<String, String>()).toString()
      ioExecutor.execute {
        try {
          val err = NativeAudioCore.nativePrepareNext(uri, headersJson)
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

    Function("stop") {
      volumeController?.onPlaybackChanged(false)
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeStop()
        } catch (_: Throwable) {
          // ignore
        }
      }
      appContext.reactContext?.let {
        AudiophilePlaybackService.stop(it)
      }
    }

    Function("pause") {
      volumeController?.onPlaybackChanged(false)
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativePause()
      }
      appContext.reactContext?.let {
        AudiophilePlaybackService.startOrUpdate(it, lastTitle, lastArtist, false)
      }
    }

    Function("resume") {
      volumeController?.onPlaybackChanged(true)
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeResume()
      }
      appContext.reactContext?.let {
        AudiophilePlaybackService.startOrUpdate(it, lastTitle, lastArtist, true)
      }
    }

    Function("seekTo") { ms: Double ->
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSeekToMs(ms.toLong().coerceAtLeast(0L))
      }
    }

    Function("setHardwareVolume") { db: Double ->
      val clamped = db.toFloat().coerceIn(-127f, 0f)
      volumeController?.syncCurrentDb(clamped)
      usbManager?.activeVidPid()?.let { vidPid ->
        volumeStore?.saveVolume(vidPid, clamped)
      }
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetHardwareVolumeDb(clamped)
      }
    }

    Function("setDigitalVolume") { db: Double ->
      val clamped = db.coerceIn(-96.0, 0.0)
      volumeController?.syncCurrentDb(clamped.toFloat())
      if (NativeAudioCore.isLoaded) {
        NativeAudioCore.nativeSetDigitalVolumeDb(clamped)
      }
    }

    Function("setVolumeButtonControl") { enabled: Boolean, stepDb: Double ->
      volumeController?.configure(enabled, stepDb.toFloat())
    }

    Function("setBitPerfect") { enabled: Boolean ->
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

    Function("getSignalPath") {
      if (!NativeAudioCore.isLoaded) {
        return@Function defaultSignalPath()
      }
      parseJsonToMap(NativeAudioCore.nativeGetSignalPath(), defaultSignalPath())
    }

    Function("getDiagnostics") {
      if (!NativeAudioCore.isLoaded) {
        return@Function defaultDiagnostics()
      }
      parseJsonToMap(NativeAudioCore.nativeGetDiagnostics(), defaultDiagnostics())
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
        AudiophilePlaybackService.startOrUpdate(it, title, artist, isPlaying)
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
    "activePeqBands" to 0,
    "activeDspList" to emptyList<String>(),
    "resampled" to false,
    "outputMode" to "AUTO",
    "outputDeviceName" to "—",
    "outputBackend" to "—",
    "outputSampleRate" to 0,
    "outputBitDepth" to 0,
    "isDop" to false,
    "isRawDsd" to false,
    "feedbackHz" to 0.0,
    "feedbackRateHz" to 0.0,
    "hardwareVolumeDb" to -20.0,
    "urbErrors" to 0,
    "underruns" to 0,
    "audioSessionId" to -1,
    "isPlaying" to false,
    "testTone" to false,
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
