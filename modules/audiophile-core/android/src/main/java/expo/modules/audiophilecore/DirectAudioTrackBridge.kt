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

  private fun pickPreferredOutputDevice(audioManager: AudioManager): AudioDeviceInfo? {
    val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
    val preferredTypes = setOf(
      AudioDeviceInfo.TYPE_USB_DEVICE,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
    )
    return outputs.firstOrNull { it.type in preferredTypes } ?: outputs.firstOrNull()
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
        bitDepth >= 32 -> AudioFormat.ENCODING_PCM_32BIT
        bitDepth >= 24 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> AudioFormat.ENCODING_PCM_24BIT_PACKED
        else -> AudioFormat.ENCODING_PCM_16BIT
      }
      val format = AudioFormat.Builder()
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

      if (requestBitPerfect && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && audioManager != null) {
        try {
          val dev = pickPreferredOutputDevice(audioManager)
            ?: throw IllegalStateException("No output device")
          val supported = audioManager.getSupportedMixerAttributes(dev)
          val bpAttr = supported.firstOrNull {
            it.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT &&
              it.format.sampleRate == sampleRate
          } ?: supported.firstOrNull {
            it.mixerBehavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT
          }
          if (bpAttr != null && audioManager.setPreferredMixerAttributes(attrs, dev, bpAttr)) {
            usedPreferredMixer = true
            activeAttrs = attrs
            activeDevice = dev
            mode = 2
          }
        } catch (_: Throwable) {
          // Device or route does not expose bit-perfect mixer attributes; fall through.
        }
      }

      if (mode == 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        try {
          if (AudioTrack.isDirectPlaybackSupported(format, attrs)) {
            mode = 1
          }
        } catch (_: Throwable) {
          // Fall back to standard AudioTrack.
        }
      }

      val minBuf = AudioTrack.getMinBufferSize(sampleRate, channelMask, encoding).coerceAtLeast(16_384)
      val bufferSize = minBuf * 4

      val built = AudioTrack.Builder()
        .setAudioAttributes(attrs)
        .setAudioFormat(format)
        .setBufferSizeInBytes(bufferSize)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()

      built.play()
      track = built
      activeFormat = format
      mode
    } catch (_: Throwable) {
      -1
    }
  }

  fun write(interleavedI32: IntArray): Int {
    val t = track ?: return -1
    val fmt = activeFormat ?: return -1
    return when (fmt.encoding) {
      AudioFormat.ENCODING_PCM_32BIT -> {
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
      AudioFormat.ENCODING_PCM_24BIT_PACKED -> {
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
