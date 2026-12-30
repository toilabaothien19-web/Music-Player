package expo.modules.audiophilecore

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack

/**
 * Maximum compatibility standard Android `AudioTrack` fallback for devices where
 * AAudio or OpenSL ES fails or introduces glitches.
 */
class CompatAudioTrackBridge {
  private var track: AudioTrack? = null
  private var encoding: Int = AudioFormat.ENCODING_PCM_16BIT

  private fun bytesPerSampleForEncoding(enc: Int): Int {
    return if (enc == AudioFormat.ENCODING_PCM_32BIT) 4 else 2
  }

  private fun alignedBufferSize(
    sampleRate: Int,
    channelMask: Int,
    channels: Int,
    enc: Int,
  ): Int {
    val minBuf = AudioTrack.getMinBufferSize(sampleRate, channelMask, enc)
    if (minBuf <= 0) return -1
    val frameSize = channels.coerceAtLeast(1) * bytesPerSampleForEncoding(enc)
    val raw = (minBuf * 4).coerceAtLeast(16_384)
    return ((raw + frameSize - 1) / frameSize) * frameSize
  }

  fun open(sampleRate: Int, channels: Int, bitDepth: Int): Int {
    close()
    return try {
      val channelMask = if (channels == 1) {
        AudioFormat.CHANNEL_OUT_MONO
      } else {
        AudioFormat.CHANNEL_OUT_STEREO
      }
      val preferredEncoding = if (bitDepth >= 32) {
        AudioFormat.ENCODING_PCM_32BIT
      } else {
        AudioFormat.ENCODING_PCM_16BIT
      }
      val candidates = if (preferredEncoding == AudioFormat.ENCODING_PCM_32BIT) {
        listOf(AudioFormat.ENCODING_PCM_32BIT, AudioFormat.ENCODING_PCM_16BIT)
      } else {
        listOf(AudioFormat.ENCODING_PCM_16BIT)
      }
      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
        .build()

      for (enc in candidates) {
        val bufferSize = alignedBufferSize(sampleRate, channelMask, channels, enc)
        if (bufferSize <= 0) continue
        var built: AudioTrack? = null
        try {
          built = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(
              AudioFormat.Builder()
                .setSampleRate(sampleRate)
                .setChannelMask(channelMask)
                .setEncoding(enc)
                .build(),
            )
            .setBufferSizeInBytes(bufferSize)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
          if (built.state != AudioTrack.STATE_INITIALIZED) {
            built.release()
            continue
          }
          built.play()
          encoding = enc
          track = built
          return 0
        } catch (_: Throwable) {
          try {
            built?.release()
          } catch (_: Throwable) {
            // ignore
          }
        }
      }
      -1
    } catch (_: Throwable) {
      -1
    }
  }

  fun write(interleavedI32: IntArray): Int {
    val t = track ?: return -1
    if (t.playState != AudioTrack.PLAYSTATE_PLAYING) {
      try {
        t.play()
      } catch (_: Throwable) {
        // ignore
      }
    }
    return if (encoding == AudioFormat.ENCODING_PCM_32BIT) {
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
    } else {
      val shorts = ShortArray(interleavedI32.size) { (interleavedI32[it] ushr 16).toShort() }
      t.write(shorts, 0, shorts.size)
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
  }
}
