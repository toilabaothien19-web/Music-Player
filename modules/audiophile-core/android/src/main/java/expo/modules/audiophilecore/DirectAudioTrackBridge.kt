package expo.modules.audiophilecore

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioMixerAttributes
import android.media.AudioRouting
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper

/**
 * Android 14+ (API 34+) Direct / Bit-Perfect AudioTrack bridge.
 *
 * Queries `AudioManager.getSupportedMixerAttributes()` across every USB output
 * device and selects `MIXER_BEHAVIOR_BIT_PERFECT` when available. Falls back
 * cleanly to Direct PCM (`AudioTrack.isDirectPlaybackSupported` on API 29+) or
 * standard AudioTrack while reporting the real routed device and logging full
 * diagnostics into the engine log.
 *
 * Return codes from `open(...)`:
 *  - `2`: Android 14+ Bit-Perfect mixer active
 *  - `1`: Direct PCM active
 *  - `0`: Standard AudioTrack fallback
 *  - `-1`: Failed
 */
class DirectAudioTrackBridge(private val context: Context) {
  private var track: AudioTrack? = null
  private var activeFormat: AudioFormat? = null
  private var activeAttrs: AudioAttributes? = null
  private var activeDevice: AudioDeviceInfo? = null
  private var usedPreferredMixer = false
  private var routingListener: AudioRouting.OnRoutingChangedListener? = null
  @Volatile private var actualBitDepthVal: Int = 16
  @Volatile private var actualDeviceNameVal: String = ""
  @Volatile private var actualSystemMixerBypassedVal: Boolean = false

  fun actualBitDepth(): Int = actualBitDepthVal

  fun actualDeviceName(): String = actualDeviceNameVal

  fun actualSystemMixerBypassed(): Boolean = actualSystemMixerBypassedVal

  private fun diagLog(msg: String) {
    NativeAudioCore.appendDiagnosticLog(msg)
  }

  private fun encodingBits(encoding: Int): Int {
    return when {
      encoding == AudioFormat.ENCODING_PCM_16BIT -> 16
      encoding == AudioFormat.ENCODING_PCM_FLOAT -> 32
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_24BIT_PACKED -> 24
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_32BIT -> 32
      else -> 0
    }
  }

  private fun encodingName(encoding: Int): String {
    return when {
      encoding == AudioFormat.ENCODING_PCM_16BIT -> "PCM_16BIT"
      encoding == AudioFormat.ENCODING_PCM_FLOAT -> "PCM_FLOAT"
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_24BIT_PACKED -> "PCM_24BIT_PACKED"
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_32BIT -> "PCM_32BIT"
      else -> "enc=$encoding"
    }
  }

  private fun mixerBehaviorName(behavior: Int): String {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      when (behavior) {
        AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT -> "BIT_PERFECT"
        AudioMixerAttributes.MIXER_BEHAVIOR_DEFAULT -> "DEFAULT"
        else -> "behavior=$behavior"
      }
    } else {
      "behavior=$behavior"
    }
  }

  private fun isIntegerEncoding(encoding: Int): Boolean {
    return when {
      encoding == AudioFormat.ENCODING_PCM_16BIT -> true
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_24BIT_PACKED -> true
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_32BIT -> true
      else -> false
    }
  }

  private fun isUsbAudioDeviceInfo(dev: AudioDeviceInfo?): Boolean {
    if (dev == null) return false
    return dev.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
      dev.type == AudioDeviceInfo.TYPE_USB_HEADSET
  }

  private fun bytesPerSampleForEncoding(encoding: Int): Int {
    return when {
      encoding == AudioFormat.ENCODING_PCM_16BIT -> 2
      encoding == AudioFormat.ENCODING_PCM_FLOAT -> 4
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_24BIT_PACKED -> 3
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        encoding == AudioFormat.ENCODING_PCM_32BIT -> 4
      else -> 2
    }
  }

  private fun alignedBufferSize(
    sampleRate: Int,
    channelMask: Int,
    channels: Int,
    encoding: Int,
  ): Int {
    val minBuf = AudioTrack.getMinBufferSize(sampleRate, channelMask, encoding)
    if (minBuf <= 0) return -1
    val bytesPerSample = bytesPerSampleForEncoding(encoding)
    val frameSize = channels.coerceAtLeast(1) * bytesPerSample
    val raw = (minBuf * 4).coerceAtLeast(16_384)
    return ((raw + frameSize - 1) / frameSize) * frameSize
  }

  private fun tryBuildAudioTrack(
    attrs: AudioAttributes,
    format: AudioFormat,
    channels: Int,
  ): Pair<AudioTrack?, String?> {
    val chCount = format.channelCount.takeIf { it > 0 } ?: channels.coerceAtLeast(1)
    val bufferSize = alignedBufferSize(format.sampleRate, format.channelMask, chCount, format.encoding)
    if (bufferSize <= 0) {
      return null to "getMinBufferSize returned <= 0 (${format.sampleRate}Hz, ${encodingName(format.encoding)}, ch=$chCount)"
    }
    return try {
      val built = AudioTrack.Builder()
        .setAudioAttributes(attrs)
        .setAudioFormat(format)
        .setBufferSizeInBytes(bufferSize)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()
      if (built.state != AudioTrack.STATE_INITIALIZED) {
        try {
          built.release()
        } catch (_: Throwable) {
          // ignore
        }
        null to "AudioTrack uninitialized (${format.sampleRate}Hz, ${encodingName(format.encoding)}, buf=$bufferSize)"
      } else {
        built to null
      }
    } catch (t: Throwable) {
      null to "${t.javaClass.simpleName}: ${t.message} (${format.sampleRate}Hz, ${encodingName(format.encoding)}, buf=$bufferSize)"
    }
  }

  private fun pickPreferredOutputDevice(outputs: Array<AudioDeviceInfo>): AudioDeviceInfo? {
    return outputs.firstOrNull { isUsbAudioDeviceInfo(it) }
  }

  private fun deviceTypeName(type: Int): String {
    return when {
      type == AudioDeviceInfo.TYPE_USB_DEVICE -> "TYPE_USB_DEVICE"
      type == AudioDeviceInfo.TYPE_USB_HEADSET -> "TYPE_USB_HEADSET"
      type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "TYPE_BUILTIN_SPEAKER"
      type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "TYPE_BUILTIN_EARPIECE"
      type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "TYPE_WIRED_HEADPHONES"
      type == AudioDeviceInfo.TYPE_WIRED_HEADSET -> "TYPE_WIRED_HEADSET"
      type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "TYPE_BLUETOOTH_A2DP"
      type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "TYPE_BLUETOOTH_SCO"
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        type == AudioDeviceInfo.TYPE_BLE_HEADSET -> "TYPE_BLE_HEADSET"
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        type == AudioDeviceInfo.TYPE_BLE_SPEAKER -> "TYPE_BLE_SPEAKER"
      else -> "type=$type"
    }
  }

  private fun formatAudioDeviceLabel(dev: AudioDeviceInfo?): String {
    if (dev == null) return ""
    val prod = dev.productName?.toString()?.trim().orEmpty()
    return when (dev.type) {
      AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Phone speaker"
      AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Phone earpiece"
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET -> {
        if (prod.isNotEmpty() && !prod.equals(Build.MODEL, ignoreCase = true)) {
          prod
        } else {
          "Wired headphones"
        }
      }
      AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> {
        if (prod.isNotEmpty()) prod else "USB Audio DAC"
      }
      else -> if (prod.isNotEmpty()) prod else deviceTypeName(dev.type)
    }
  }

  private fun describeDevice(dev: AudioDeviceInfo?): String {
    if (dev == null) return "null"
    val addr = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) dev.address else ""
    return "{id=${dev.id}, type=${deviceTypeName(dev.type)}, name='${dev.productName}', addr='$addr'}"
  }

  fun open(sampleRate: Int, channels: Int, bitDepth: Int, requestBitPerfect: Boolean): Int {
    close()
    return try {
      val channelMask = if (channels == 1) {
        AudioFormat.CHANNEL_OUT_MONO
      } else {
        AudioFormat.CHANNEL_OUT_STEREO
      }
      val encoding = when {
        bitDepth >= 32 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> AudioFormat.ENCODING_PCM_32BIT
        bitDepth >= 24 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> AudioFormat.ENCODING_PCM_24BIT_PACKED
        else -> AudioFormat.ENCODING_PCM_16BIT
      }
      var chosenFormat = AudioFormat.Builder()
        .setSampleRate(sampleRate)
        .setChannelMask(channelMask)
        .setEncoding(encoding)
        .build()

      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
        .build()

      var mode = 0
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      val allOutputs = audioManager?.getDevices(AudioManager.GET_DEVICES_OUTPUTS) ?: emptyArray()
      val usbDevices = allOutputs.filter { isUsbAudioDeviceInfo(it) }
      var preferredDevice: AudioDeviceInfo? = pickPreferredOutputDevice(allOutputs)

      diagLog(
        "[USB-HAL] open(rate=$sampleRate, ch=$channels, bits=$bitDepth, reqBP=$requestBitPerfect, sdk=${Build.VERSION.SDK_INT}) " +
          "outputs=[${allOutputs.joinToString(", ") { describeDevice(it) }}]",
      )

      if (requestBitPerfect && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && audioManager != null) {
        if (usbDevices.isEmpty()) {
          diagLog("[USB-HAL] No TYPE_USB_DEVICE/TYPE_USB_HEADSET in AudioManager; skipping MIXER_BEHAVIOR_BIT_PERFECT")
        } else {
          for (usbDev in usbDevices) {
            try {
              val supported = audioManager.getSupportedMixerAttributes(usbDev)
              if (supported.isEmpty()) {
                diagLog("[USB-HAL] getSupportedMixerAttributes(${describeDevice(usbDev)}) => []")
                continue
              }
              val dumped = supported.joinToString("; ") { attr ->
                val f = attr.format
                "(${mixerBehaviorName(attr.mixerBehavior)}, ${f.sampleRate}Hz, ${encodingName(f.encoding)}, ch=${f.channelCount}, mask=0x${f.channelMask.toString(16)})"
              }
              diagLog("[USB-HAL] getSupportedMixerAttributes(${describeDevice(usbDev)}) => [$dumped]")

              val candidates = supported.filter { attr ->
                val f = attr.format
                val bits = encodingBits(f.encoding)
                val chMatch = f.channelCount == channels || f.channelMask == channelMask
                attr.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT &&
                  f.sampleRate == sampleRate &&
                  chMatch &&
                  bits >= bitDepth
              }
              val bpAttr = candidates
                .firstOrNull { isIntegerEncoding(it.format.encoding) && encodingBits(it.format.encoding) == bitDepth }
                ?: candidates
                  .filter { isIntegerEncoding(it.format.encoding) }
                  .minByOrNull { encodingBits(it.format.encoding) }
                ?: candidates.firstOrNull()

              if (bpAttr == null) {
                diagLog("[USB-HAL] No matching BIT_PERFECT attribute for ${sampleRate}Hz/${bitDepth}bit/ch=$channels on ${usbDev.productName}")
                continue
              }

              val f = bpAttr.format
              val setOk = try {
                audioManager.setPreferredMixerAttributes(attrs, usbDev, bpAttr)
              } catch (t: Throwable) {
                diagLog("[USB-HAL] setPreferredMixerAttributes threw ${t.javaClass.simpleName}: ${t.message}")
                false
              }
              val active = try {
                audioManager.getPreferredMixerAttributes(attrs, usbDev)
              } catch (t: Throwable) {
                diagLog("[USB-HAL] getPreferredMixerAttributes threw ${t.javaClass.simpleName}: ${t.message}")
                null
              }
              diagLog(
                "[USB-HAL] setPreferredMixerAttributes(${f.sampleRate}Hz, ${encodingName(f.encoding)}, ch=${f.channelCount}) " +
                  "=> setOk=$setOk, active=${active?.let { "${mixerBehaviorName(it.mixerBehavior)}/${it.format.sampleRate}Hz/${encodingName(it.format.encoding)}" } ?: "null"}",
              )

              if (setOk && active?.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT) {
                usedPreferredMixer = true
                activeAttrs = attrs
                activeDevice = usbDev
                preferredDevice = usbDev
                chosenFormat = bpAttr.format
                mode = 2
                break
              } else if (setOk) {
                try {
                  audioManager.clearPreferredMixerAttributes(attrs, usbDev)
                } catch (t: Throwable) {
                  diagLog("[USB-HAL] clearPreferredMixerAttributes threw ${t.javaClass.simpleName}: ${t.message}")
                }
              }
            } catch (t: Throwable) {
              diagLog("[USB-HAL] Mixer query failed on ${describeDevice(usbDev)}: ${t.javaClass.simpleName}: ${t.message}")
            }
          }
        }
      }

      if (mode == 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        try {
          val directOk = AudioTrack.isDirectPlaybackSupported(chosenFormat, attrs)
          diagLog("[USB-HAL] isDirectPlaybackSupported(${chosenFormat.sampleRate}Hz, ${encodingName(chosenFormat.encoding)}) => $directOk")
          if (directOk) {
            mode = 1
          } else if (
            bitDepth == 24 &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            chosenFormat.encoding == AudioFormat.ENCODING_PCM_24BIT_PACKED
          ) {
            val fmt32 = AudioFormat.Builder()
              .setSampleRate(sampleRate)
              .setChannelMask(channelMask)
              .setEncoding(AudioFormat.ENCODING_PCM_32BIT)
              .build()
            val direct32 = AudioTrack.isDirectPlaybackSupported(fmt32, attrs)
            diagLog("[USB-HAL] isDirectPlaybackSupported(${fmt32.sampleRate}Hz, PCM_32BIT) => $direct32")
            if (direct32) {
              chosenFormat = fmt32
              mode = 1
            }
          }
        } catch (t: Throwable) {
          diagLog("[USB-HAL] isDirectPlaybackSupported threw ${t.javaClass.simpleName}: ${t.message}")
        }
      }

      val originalEncoding = chosenFormat.encoding
      var (builtTrack, buildErr) = tryBuildAudioTrack(attrs, chosenFormat, channels)
      if (builtTrack == null) {
        diagLog(
          "[USB-HAL] AudioTrack build failed for ${encodingName(originalEncoding)} (mode=$mode): $buildErr",
        )
        if (usedPreferredMixer && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          try {
            val dev = activeDevice
            val a = activeAttrs
            if (audioManager != null && a != null && dev != null) {
              audioManager.clearPreferredMixerAttributes(a, dev)
            }
          } catch (_: Throwable) {
            // ignore
          }
          usedPreferredMixer = false
          activeAttrs = null
          activeDevice = null
        }
        mode = 0

        val fallbackEncodings = listOf(
          AudioFormat.ENCODING_PCM_FLOAT,
          AudioFormat.ENCODING_PCM_16BIT,
        ).filter { it != originalEncoding }

        for (fallbackEnc in fallbackEncodings) {
          val candidateFmt = AudioFormat.Builder()
            .setSampleRate(sampleRate)
            .setChannelMask(channelMask)
            .setEncoding(fallbackEnc)
            .build()
          val (candidateTrack, candidateErr) = tryBuildAudioTrack(attrs, candidateFmt, channels)
          if (candidateTrack != null) {
            diagLog(
              "[USB-HAL] Fallback encoding succeeded: ${encodingName(originalEncoding)} -> ${encodingName(fallbackEnc)} (${sampleRate}Hz, ch=$channels)",
            )
            chosenFormat = candidateFmt
            builtTrack = candidateTrack
            break
          } else {
            diagLog(
              "[USB-HAL] Fallback encoding ${encodingName(fallbackEnc)} failed: $candidateErr",
            )
          }
        }
      }

      val built = builtTrack ?: run {
        diagLog("[USB-HAL] All AudioTrack encoding candidates failed for ${sampleRate}Hz/ch=$channels")
        actualDeviceNameVal = ""
        actualSystemMixerBypassedVal = false
        return -1
      }

      if (preferredDevice != null && (mode == 2 || isUsbAudioDeviceInfo(preferredDevice))) {
        try {
          val prefOk = built.setPreferredDevice(preferredDevice)
          diagLog("[USB-HAL] setPreferredDevice(before play, ${describeDevice(preferredDevice)}) => $prefOk")
        } catch (t: Throwable) {
          diagLog("[USB-HAL] setPreferredDevice(before play) threw ${t.javaClass.simpleName}: ${t.message}")
        }
      }

      val listener = AudioRouting.OnRoutingChangedListener { router ->
        val r = router?.routedDevice
        actualDeviceNameVal = formatAudioDeviceLabel(r)
        if (r != null && !isUsbAudioDeviceInfo(r)) {
          actualSystemMixerBypassedVal = false
        }
        diagLog("[USB-HAL] routingChanged -> ${describeDevice(r)}")
      }
      routingListener = listener
      var routed: AudioDeviceInfo? = null
      try {
        try {
          built.addOnRoutingChangedListener(listener, Handler(Looper.getMainLooper()))
        } catch (t: Throwable) {
          diagLog("[USB-HAL] addOnRoutingChangedListener threw ${t.javaClass.simpleName}: ${t.message}")
        }

        built.play()

        routed = built.routedDevice
        if (
          preferredDevice != null &&
          isUsbAudioDeviceInfo(preferredDevice) &&
          routed != null &&
          !isUsbAudioDeviceInfo(routed)
        ) {
          try {
            val retryPref = built.setPreferredDevice(preferredDevice)
            diagLog("[USB-HAL] setPreferredDevice(after play, ${describeDevice(preferredDevice)}) => $retryPref")
            routed = built.routedDevice
          } catch (t: Throwable) {
            diagLog("[USB-HAL] setPreferredDevice(after play) threw ${t.javaClass.simpleName}: ${t.message}")
          }
        }
      } catch (t: Throwable) {
        try {
          built.removeOnRoutingChangedListener(listener)
        } catch (_: Throwable) {
          // ignore
        }
        routingListener = null
        try {
          built.release()
        } catch (_: Throwable) {
          // ignore
        }
        if (usedPreferredMixer && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          try {
            val dev = activeDevice
            val a = activeAttrs
            if (audioManager != null && a != null && dev != null) {
              audioManager.clearPreferredMixerAttributes(a, dev)
            }
          } catch (_: Throwable) {
            // ignore
          }
          usedPreferredMixer = false
          activeAttrs = null
          activeDevice = null
        }
        throw t
      }

      diagLog(
        "[USB-HAL] after play(): mode=$mode, fmt=${chosenFormat.sampleRate}Hz/${encodingName(chosenFormat.encoding)}, " +
          "routed=${describeDevice(routed)}, preferred=${describeDevice(preferredDevice)}",
      )

      if (mode == 2 && routed != null && !isUsbAudioDeviceInfo(routed)) {
        diagLog("[USB-HAL] Downgrading BIT_PERFECT to fallback because routedDevice is non-USB (${deviceTypeName(routed.type)})")
        if (usedPreferredMixer && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          try {
            val dev = activeDevice
            val a = activeAttrs
            if (audioManager != null && a != null && dev != null) {
              audioManager.clearPreferredMixerAttributes(a, dev)
            }
          } catch (_: Throwable) {
            // ignore
          }
          usedPreferredMixer = false
          activeAttrs = null
          activeDevice = null
        }
        mode = 0
        actualSystemMixerBypassedVal = false
      } else {
        actualSystemMixerBypassedVal = (mode == 2)
      }

      track = built
      activeFormat = chosenFormat
      actualBitDepthVal = encodingBits(chosenFormat.encoding).takeIf { it > 0 } ?: bitDepth
      actualDeviceNameVal = when {
        routed != null -> formatAudioDeviceLabel(routed)
        mode == 2 && preferredDevice != null -> formatAudioDeviceLabel(preferredDevice)
        else -> ""
      }
      mode
    } catch (t: Throwable) {
      diagLog("[USB-HAL] open failed: ${t.javaClass.simpleName}: ${t.message}")
      actualDeviceNameVal = ""
      actualSystemMixerBypassedVal = false
      -1
    }
  }

  fun write(interleavedI32: IntArray): Int {
    val t = track ?: return -1
    val fmt = activeFormat ?: return -1
    if (t.playState != AudioTrack.PLAYSTATE_PLAYING) {
      try {
        t.play()
      } catch (_: Throwable) {
        // ignore
      }
    }
    return when {
      fmt.encoding == AudioFormat.ENCODING_PCM_FLOAT -> {
        val floats = FloatArray(interleavedI32.size) { interleavedI32[it] / 2_147_483_648f }
        t.write(floats, 0, floats.size, AudioTrack.WRITE_BLOCKING)
      }
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        fmt.encoding == AudioFormat.ENCODING_PCM_32BIT -> {
        val bytes = ByteArray(interleavedI32.size * 4)
        var off = 0
        for (s in interleavedI32) {
          bytes[off++] = (s and 0xFF).toByte()
          bytes[off++] = ((s ushr 8) and 0xFF).toByte()
          bytes[off++] = ((s ushr 16) and 0xFF).toByte()
          bytes[off++] = ((s ushr 24) and 0xFF).toByte()
        }
        val written = t.write(bytes, 0, bytes.size)
        if (written < 0) written else written / 4
      }
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        fmt.encoding == AudioFormat.ENCODING_PCM_24BIT_PACKED -> {
        val bytes = ByteArray(interleavedI32.size * 3)
        var off = 0
        for (s in interleavedI32) {
          bytes[off++] = ((s ushr 8) and 0xFF).toByte()
          bytes[off++] = ((s ushr 16) and 0xFF).toByte()
          bytes[off++] = ((s ushr 24) and 0xFF).toByte()
        }
        val written = t.write(bytes, 0, bytes.size)
        if (written < 0) written else written / 3
      }
      else -> {
        val shorts = ShortArray(interleavedI32.size) { (interleavedI32[it] ushr 16).toShort() }
        t.write(shorts, 0, shorts.size)
      }
    }
  }

  fun audioSessionId(): Int {
    return try {
      track?.audioSessionId ?: -1
    } catch (_: Throwable) {
      -1
    }
  }

  fun pause() {
    try {
      track?.pause()
      track?.flush()
    } catch (_: Throwable) {
      // ignore
    }
  }

  fun close() {
    val t = track
    val l = routingListener
    if (t != null && l != null) {
      try {
        t.removeOnRoutingChangedListener(l)
      } catch (_: Throwable) {
        // ignore
      }
    }
    routingListener = null
    try {
      t?.stop()
    } catch (_: Throwable) {
      // ignore
    }
    try {
      t?.release()
    } catch (_: Throwable) {
      // ignore
    }
    track = null
    activeFormat = null
    actualDeviceNameVal = ""
    actualSystemMixerBypassedVal = false

    if (usedPreferredMixer && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      try {
        val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val attrs = activeAttrs
        val dev = activeDevice
        if (audioManager != null && attrs != null && dev != null) {
          audioManager.clearPreferredMixerAttributes(attrs, dev)
        }
      } catch (_: Throwable) {
        // ignore
      }
      usedPreferredMixer = false
      activeAttrs = null
      activeDevice = null
    }
  }
}
