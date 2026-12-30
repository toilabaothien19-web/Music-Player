package expo.modules.audiophilecore

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder

/**
 * Lightweight non-foreground watcher armed whenever the app enters the foreground.
 *
 * Android only delivers `onTaskRemoved()` to a started service. Keeping this
 * silent `START_NOT_STICKY` service armed ensures swiping Resonus Extended from
 * Recents always shuts down audio playback, notifications, WakeLocks, USB DAC
 * claims, and sibling services — even when playback is paused or driven by
 * `default-player` (`expo-audio`) rather than `AudiophilePlaybackService`.
 */
class TaskRemovedCleanupService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null) {
      isRunning = false
      stopSelf(startId)
      return START_NOT_STICKY
    }
    isRunning = true
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    if (!AudiophilePlaybackService.isTerminateOnTaskRemovedEnabled(this)) {
      super.onTaskRemoved(rootIntent)
      return
    }
    super.onTaskRemoved(rootIntent)
    AudiophilePlaybackService.performTaskRemovedCleanup(this)
    isRunning = false
    stopSelf()
  }

  override fun onDestroy() {
    isRunning = false
    super.onDestroy()
  }

  companion object {
    const val ACTION_TASK_REMOVED = "expo.modules.audiophilecore.ACTION_TASK_REMOVED"

    @Volatile
    var isRunning: Boolean = false
      private set

    fun arm(context: Context) {
      if (isRunning) return
      runCatching {
        context.applicationContext.startService(
          Intent(context.applicationContext, TaskRemovedCleanupService::class.java),
        )
      }
    }
  }
}
