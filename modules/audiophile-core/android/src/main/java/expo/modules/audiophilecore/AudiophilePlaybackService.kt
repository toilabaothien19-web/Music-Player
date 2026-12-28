package expo.modules.audiophilecore

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat

/**
 * ForegroundService (`mediaPlayback`) holding a `PARTIAL_WAKE_LOCK` while USB DAC or
 * native audiophile playback is active so Android Doze cannot starve USB Isochronous URBs.
 */
class AudiophilePlaybackService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onCreate() {
    super.onCreate()
    isServiceRunning = true
    createNotificationChannel()
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
    wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)?.apply {
      setReferenceCounted(false)
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        releaseWakeLock()
        isServiceRunning = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_START, ACTION_UPDATE -> {
        isServiceRunning = true
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "Reresonus"
        val artist = intent.getStringExtra(EXTRA_ARTIST) ?: "Bit-Perfect USB Audio"
        val playing = intent.getBooleanExtra(EXTRA_PLAYING, true)
        val notification = buildNotification(title, artist, playing)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
          )
        } else {
          startForeground(NOTIFICATION_ID, notification)
        }
        if (playing) acquireWakeLock() else releaseWakeLock()
      }
    }
    return START_STICKY
  }

  override fun onDestroy() {
    releaseWakeLock()
    isServiceRunning = false
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun acquireWakeLock() {
    try {
      if (wakeLock?.isHeld == false) {
        wakeLock?.acquire(6 * 60 * 60 * 1000L) // 6h safety ceiling
      }
      isWakeLockHeld = wakeLock?.isHeld == true
    } catch (_: Throwable) {
      isWakeLockHeld = false
    }
  }

  private fun releaseWakeLock() {
    try {
      if (wakeLock?.isHeld == true) {
        wakeLock?.release()
      }
      isWakeLockHeld = false
    } catch (_: Throwable) {
      isWakeLockHeld = false
    }
  }

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      val ch = NotificationChannel(
        CHANNEL_ID,
        "Reresonus Audiophile Engine",
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = "Keeps USB DAC playback active in the background"
        setShowBadge(false)
      }
      mgr.createNotificationChannel(ch)
    }
  }

  private fun buildNotification(title: String, artist: String, playing: Boolean): Notification {
    val statusText = if (playing) artist else "$artist · Paused"
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(statusText)
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setOngoing(playing)
      .setOnlyAlertOnce(true)
      .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .build()
  }

  companion object {
    @Volatile
    var isServiceRunning: Boolean = false

    @Volatile
    var isWakeLockHeld: Boolean = false

    private const val CHANNEL_ID = "audiophile_engine_playback"
    private const val NOTIFICATION_ID = 4401
    private const val WAKE_LOCK_TAG = "Reresonus:AudiophileUsbPlayback"

    const val ACTION_START = "expo.modules.audiophilecore.ACTION_START"
    const val ACTION_UPDATE = "expo.modules.audiophilecore.ACTION_UPDATE"
    const val ACTION_STOP = "expo.modules.audiophilecore.ACTION_STOP"
    const val EXTRA_TITLE = "title"
    const val EXTRA_ARTIST = "artist"
    const val EXTRA_PLAYING = "playing"

    fun startOrUpdate(context: Context, title: String, artist: String, playing: Boolean) {
      val intent = Intent(context, AudiophilePlaybackService::class.java).apply {
        action = ACTION_UPDATE
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_ARTIST, artist)
        putExtra(EXTRA_PLAYING, playing)
      }
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && playing) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      } catch (_: Throwable) {
        // Ignore background start restriction if app is not foregrounded
      }
    }

    fun stop(context: Context) {
      val intent = Intent(context, AudiophilePlaybackService::class.java).apply {
        action = ACTION_STOP
      }
      try {
        context.startService(intent)
      } catch (_: Throwable) {
        // ignore
      }
    }
  }
}
