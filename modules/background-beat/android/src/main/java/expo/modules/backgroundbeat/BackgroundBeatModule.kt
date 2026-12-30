package expo.modules.backgroundbeat

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * A beat every so often, for JS to live by while its own timers are stopped.
 *
 * React Native stops them in the background. While music plays the player's
 * status does the job, but with it paused nothing reaches JS, and a phone in a
 * paused Jam would never hear that it goes on. Events do get through.
 *
 * The wake lock keeps the processor from sleeping between beats. It is only
 * held in between `start` and `stop`, and lets go by itself after `maxMs`.
 */
class BackgroundBeatModule : Module() {
  private val handler = Handler(Looper.getMainLooper())
  private var lock: PowerManager.WakeLock? = null
  private var everyMs = 0L
  private var endsAt = 0L
  private var taskRemovedRegistered = false

  private val taskRemovedReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent?.action == ACTION_TASK_REMOVED) {
        handler.post { stop() }
      }
    }
  }

  private val beat = object : Runnable {
    override fun run() {
      if (System.currentTimeMillis() >= endsAt) {
        stop()
        return
      }
      sendEvent("beat")
      handler.postDelayed(this, everyMs)
    }
  }

  private fun start(every: Long, max: Long) {
    stop()
    everyMs = every.coerceAtLeast(500)
    endsAt = System.currentTimeMillis() + max
    runCatching {
      val pm = appContext.reactContext?.getSystemService(Context.POWER_SERVICE) as? PowerManager
      lock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "resonus:jam")?.apply {
        setReferenceCounted(false)
        acquire(max)
      }
    }
    handler.postDelayed(beat, everyMs)
  }

  private fun stop() {
    handler.removeCallbacksAndMessages(null)
    runCatching { lock?.takeIf { it.isHeld }?.release() }
    lock = null
  }

  override fun definition() = ModuleDefinition {
    Name("BackgroundBeat")

    Events("beat")

    OnCreate {
      if (taskRemovedRegistered) return@OnCreate
      val ctx = appContext.reactContext ?: return@OnCreate
      runCatching {
        val filter = IntentFilter(ACTION_TASK_REMOVED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          ctx.registerReceiver(taskRemovedReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
          ctx.registerReceiver(taskRemovedReceiver, filter)
        }
        taskRemovedRegistered = true
      }
    }

    Function("start") { everyMs: Double, maxMs: Double ->
      handler.post { start(everyMs.toLong(), maxMs.toLong()) }
      Unit
    }

    Function("stop") {
      handler.post { stop() }
      Unit
    }

    OnDestroy {
      if (taskRemovedRegistered) {
        runCatching { appContext.reactContext?.unregisterReceiver(taskRemovedReceiver) }
        taskRemovedRegistered = false
      }
      handler.post { stop() }
    }
  }

  companion object {
    private const val ACTION_TASK_REMOVED = "expo.modules.audiophilecore.ACTION_TASK_REMOVED"
  }
}
