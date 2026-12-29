package expo.modules.audiophilecore

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioMixerAttributes
import android.media.AudioTrack
import android.os.Build

/**
 * Android 14+ (API 34+) Direct / Bit-Perfect AudioTrack bridge.
 *
 * Queries `AudioManager.getSupportedMixerAttributes()` and selects
 * `MIXER_BEHAVIOR_BIT_PERFECT` when available. Falls back cleanly to Direct PCM
 * (`AudioTrack.isDirectPlaybackSupported` on API 29+) or standard AudioTrack.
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
  @Volatile private var actualBitDepthVal: Int = 16
  @Volatile private var actualDeviceNameVal: String = ""

  fun actualBitDepth(): Int = actualBitDepthVal

  fun actualDeviceName(): String = actualDeviceNameVal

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

  private fun pickPreferredOutputDevice(audioManager: AudioManager): AudioDeviceInfo? {
    val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
    return outputs.firstOrNull {
      it.type == AudioDeviceInfo.TYPE_USB_DEVICE || it.type == AudioDeviceInfo.TYPE_USB_HEADSET
    } ?: outputs.firstOrNull {
      it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET
    } ?: outputs.firstOrNull()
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
      val preferredDevice = audioManager?.let { pickPreferredOutputDevice(it) }

      if (requestBitPerfect && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && audioManager != null && preferredDevice != null) {
        try {
          val isUsbDevice =
            preferredDevice.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
              preferredDevice.type == AudioDeviceInfo.TYPE_USB_HEADSET
          if (isUsbDevice) {
            val supported = audioManager.getSupportedMixerAttributes(preferredDevice)
            val candidates = supported.filter { attr ->
              val f = attr.format
              val bits = encodingBits(f.encoding)
              val chMatch = f.channelCount == channels || f.channelMask == channelMask
              attr.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT &&
                f.sampleRate == sampleRate &&
                chMatch &&
                bits >= bitDepth
            }
            val bpAttr = candidates.firstOrNull { encodingBits(it.format.encoding) == bitDepth }
              ?: candidates
                .filter { isIntegerEncoding(it.format.encoding) }
                .minByOrNull { encodingBits(it.format.encoding) }
              ?: candidates.firstOrNull()

            if (bpAttr != null && audioManager.setPreferredMixerAttributes(attrs, preferredDevice, bpAttr)) {
              val active = audioManager.getPreferredMixerAttributes(attrs, preferredDevice)
              if (active?.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT) {
                usedPreferredMixer = true
                activeAttrs = attrs
                activeDevice = preferredDevice
                chosenFormat = bpAttr.format
                mode = 2
              } else {
                audioManager.clearPreferredMixerAttributes(attrs, preferredDevice)
              }
            }
          }
        } catch (_: Throwable) {
          // Device or ROM does not expose valid bit-perfect USB HAL mixer attributes; fall through.
        }
      }

      if (mode == 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        try {
          if (AudioTrack.isDirectPlaybackSupported(chosenFormat, attrs)) {
            mode = 1
          }
        } catch (_: Throwable) {
          // Fall back to standard AudioTrack.
        }
      }

      val minBuf = AudioTrack.getMinBufferSize(
        chosenFormat.sampleRate,
        chosenFormat.channelMask,
        chosenFormat.encoding,
      ).coerceAtLeast(16_384)
      val bufferSize = minBuf * 4

      val built = AudioTrack.Builder()
        .setAudioAttributes(attrs)
        .setAudioFormat(chosenFormat)
        .setBufferSizeInBytes(bufferSize)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()

      if (preferredDevice != null && (mode == 2 ||
          preferredDevice.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
          preferredDevice.type == AudioDeviceInfo.TYPE_USB_HEADSET)
      ) {
        try {
          built.setPreferredDevice(preferredDevice)
        } catch (_: Throwable) {
          // ignore
        }
      }

      built.play()
      track = built
      activeFormat = chosenFormat
      actualBitDepthVal = encodingBits(chosenFormat.encoding).takeIf { it > 0 } ?: bitDepth
      actualDeviceNameVal = preferredDevice?.productName?.toString()?.takeIf { it.isNotBlank() } ?: ""
      mode
    } catch (_: Throwable) {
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
        t.write(bytes, 0, bytes.size) / 4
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
        t.write(bytes, 0, bytes.size) / 3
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
    try {
      track?.stop()
    } catch (_: Throwable) {
      // ignore
    }
    try {
      track?.release()
    } catch (_: Throwable) {
      // ignore
    }
    track = null
    activeFormat = null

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
