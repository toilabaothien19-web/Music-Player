package expo.modules.audiophilecore

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.VolumeProviderCompat
import androidx.media.app.NotificationCompat.MediaStyle
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * ForegroundService (`mediaPlayback`) holding a `PARTIAL_WAKE_LOCK` and a Wi-Fi
 * lock while USB DAC or native audiophile playback is active, plus the
 * MediaSession Android's media controls and lock screen actually read.
 * Released on stop so it does not fight the default player's session.
 */
class AudiophilePlaybackService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var session: MediaSessionCompat? = null
  private var audioFocusRequest: AudioFocusRequest? = null
  private var hasAudioFocus: Boolean = false
  private var resumeOnFocusGain: Boolean = false
  private var isDucked: Boolean = false
  private var noisyReceiverRegistered: Boolean = false
  private val artExecutor = Executors.newSingleThreadExecutor()
  private val mainHandler = Handler(Looper.getMainLooper())
  private var artBitmap: Bitmap? = null
  private var artUrl: String? = null

  private var title: String = "Resonus Extended"
  private var artist: String = "Bit-Perfect USB Audio"
  private var album: String = ""
  private var playing: Boolean = true
  private var durationMs: Long = 0L
  private var positionMs: Long = 0L
  private var appliedVolumeProvider: VolumeProviderCompat? = null
  private var isRemotePlayback: Boolean = false
  private var lastPublishedState: Int = PlaybackStateCompat.STATE_NONE
  private var lastPublishedPositionMs: Long = 0L
  private var lastPublishedRealtimeMs: Long = 0L

  private val becomingNoisyReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (intent?.action != AudioManager.ACTION_AUDIO_BECOMING_NOISY) return
      if (!playing) return
      resumeOnFocusGain = false
      clearDuckingIfNeeded()
      activeVolumeProvider = null
      updateVolumeProvider(null)
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativePause()
        } catch (_: Throwable) {
          // ignore
        }
      }
      playing = false
      notifyPlaybackPaused()
      applyPlaybackState()
      renotify()
      releaseLocks()
      unregisterBecomingNoisyReceiver()
      emitTransport("pause", null)
    }
  }

  private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    if (Looper.myLooper() == Looper.getMainLooper()) {
      handleAudioFocusChange(focusChange)
    } else {
      mainHandler.post { handleAudioFocusChange(focusChange) }
    }
  }

  private fun registerBecomingNoisyReceiver() {
    if (noisyReceiverRegistered) return
    try {
      val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        registerReceiver(becomingNoisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        registerReceiver(becomingNoisyReceiver, filter)
      }
      noisyReceiverRegistered = true
    } catch (_: Throwable) {
      noisyReceiverRegistered = false
    }
  }

  private fun unregisterBecomingNoisyReceiver() {
    if (!noisyReceiverRegistered) return
    try {
      unregisterReceiver(becomingNoisyReceiver)
    } catch (_: Throwable) {
      // ignore if already unregistered
    } finally {
      noisyReceiverRegistered = false
    }
  }

  override fun onCreate() {
    super.onCreate()
    isServiceRunning = true
    instance = this
    createNotificationChannel()
    val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
    wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)?.apply {
      setReferenceCounted(false)
    }
    val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
    wifiLock = wifi?.createWifiLock(wifiLockMode(), WIFI_LOCK_TAG)?.apply { setReferenceCounted(false) }
    val s = MediaSessionCompat(this, "ResonusExtendedAudiophile")
    s.setFlags(
      MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS or
        MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS,
    )
    s.setCallback(SessionCallback())
    val provider = activeVolumeProvider
    if (provider != null) {
      s.setPlaybackToRemote(provider)
      appliedVolumeProvider = provider
      isRemotePlayback = true
    } else {
      s.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
      appliedVolumeProvider = null
      isRemotePlayback = false
    }
    s.isActive = true
    session = s
    notifyServiceStarted()
  }

  @Suppress("DEPRECATION")
  private fun wifiLockMode(): Int {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      WifiManager.WIFI_MODE_FULL_LOW_LATENCY
    } else {
      WifiManager.WIFI_MODE_FULL_HIGH_PERF
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null) {
      unregisterBecomingNoisyReceiver()
      abandonAudioFocus()
      activeVolumeProvider = null
      mainHandler.removeCallbacksAndMessages(null)
      releaseLocks()
      releaseSession()
      notifyServiceStopped()
      isServiceRunning = false
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      return START_NOT_STICKY
    }
    when (intent.action) {
      ACTION_STOP -> {
        unregisterBecomingNoisyReceiver()
        clearDuckingIfNeeded()
        abandonAudioFocus()
        activeVolumeProvider = null
        mainHandler.removeCallbacksAndMessages(null)
        releaseLocks()
        releaseSession()
        notifyServiceStopped()
        isServiceRunning = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_CLOSE -> {
        unregisterBecomingNoisyReceiver()
        clearDuckingIfNeeded()
        abandonAudioFocus()
        performTaskRemovedCleanup(this)
        return START_NOT_STICKY
      }
      ACTION_PLAY -> {
        resumeOnFocusGain = false
        clearDuckingIfNeeded()
        requestAudioFocus()
        emitTransport("play", null)
        playing = true
        applyPlaybackState()
        renotify()
        acquireLocks()
        registerBecomingNoisyReceiver()
      }
      ACTION_PAUSE -> {
        resumeOnFocusGain = false
        clearDuckingIfNeeded()
        activeVolumeProvider = null
        updateVolumeProvider(null)
        if (NativeAudioCore.isLoaded) {
          try {
            NativeAudioCore.nativePause()
          } catch (_: Throwable) {
            // ignore
          }
        }
        emitTransport("pause", null)
        playing = false
        notifyPlaybackPaused()
        applyPlaybackState()
        renotify()
        releaseLocks()
        unregisterBecomingNoisyReceiver()
      }
      ACTION_NEXT -> emitTransport("next", null)
      ACTION_PREV -> emitTransport("previous", null)
      ACTION_SEEK -> {
        val ms = intent.getLongExtra(EXTRA_POSITION, 0L)
        positionMs = ms
        applyPlaybackState()
        emitTransport("seek", ms)
      }
      ACTION_START, ACTION_UPDATE -> {
        val prevTitle = title
        val wasPlaying = playing
        val wasRunning = isServiceRunning
        isServiceRunning = true
        applyIntent(intent)
        if ((playing && (!wasRunning || !wasPlaying)) || title != prevTitle) {
          resumeOnFocusGain = false
          clearDuckingIfNeeded()
        }
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
          )
        } else {
          startForeground(NOTIFICATION_ID, notification)
        }
        applyMetadata()
        applyPlaybackState()
        if (playing) {
          requestAudioFocus()
          acquireLocks()
          registerBecomingNoisyReceiver()
        } else {
          releaseLocks()
          unregisterBecomingNoisyReceiver()
        }
      }
    }
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    if (!isTerminateOnTaskRemovedEnabled(this)) {
      super.onTaskRemoved(rootIntent)
      return
    }
    super.onTaskRemoved(rootIntent)
    performTaskRemovedCleanup(this)
    stopSelf()
  }

  override fun onDestroy() {
    isServiceRunning = false
    if (instance === this) {
      instance = null
      activeVolumeProvider = null
    }
    mainHandler.removeCallbacksAndMessages(null)
    unregisterBecomingNoisyReceiver()
    abandonAudioFocus()
    releaseLocks()
    releaseSession()
    notifyServiceStopped()
    artExecutor.shutdownNow()
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun applyIntent(intent: Intent) {
    title = intent.getStringExtra(EXTRA_TITLE) ?: title
    artist = intent.getStringExtra(EXTRA_ARTIST) ?: artist
    if (intent.hasExtra(EXTRA_ALBUM)) album = intent.getStringExtra(EXTRA_ALBUM) ?: ""
    playing = intent.getBooleanExtra(EXTRA_PLAYING, playing)
    if (intent.hasExtra(EXTRA_DURATION)) {
      durationMs = intent.getLongExtra(EXTRA_DURATION, durationMs).coerceAtLeast(0L)
    }
    if (intent.hasExtra(EXTRA_POSITION)) {
      positionMs = intent.getLongExtra(EXTRA_POSITION, positionMs).coerceAtLeast(0L)
    }
    if (intent.hasExtra(EXTRA_ARTWORK)) {
      val nextArt = intent.getStringExtra(EXTRA_ARTWORK)?.takeIf { it.isNotBlank() }
      if (nextArt != artUrl) {
        artUrl = nextArt
        artBitmap = null
        if (nextArt != null) loadArtwork(nextArt)
      }
    }
  }

  fun noteProgress(isPlaying: Boolean, posMs: Long, durMs: Long) {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      mainHandler.post { noteProgress(isPlaying, posMs, durMs) }
      return
    }
    if (!isServiceRunning || instance !== this) return
    val clampedPos = posMs.coerceAtLeast(0L)
    val buttonChanged = isPlaying != playing
    val durationChanged = durMs > 0L && durMs != durationMs
    playing = isPlaying
    positionMs = clampedPos
    if (durationChanged) {
      durationMs = durMs
      applyMetadata()
    }
    val targetState = when {
      !isServiceRunning -> PlaybackStateCompat.STATE_STOPPED
      playing -> PlaybackStateCompat.STATE_PLAYING
      else -> PlaybackStateCompat.STATE_PAUSED
    }
    val nowMs = SystemClock.elapsedRealtime()
    val expectedPosMs = if (lastPublishedState == PlaybackStateCompat.STATE_PLAYING) {
      lastPublishedPositionMs + (nowMs - lastPublishedRealtimeMs).coerceAtLeast(0L)
    } else {
      lastPublishedPositionMs
    }
    val driftMs = kotlin.math.abs(clampedPos - expectedPosMs)
    if (buttonChanged || lastPublishedState != targetState || driftMs > POSITION_DRIFT_RESYNC_MS) {
      applyPlaybackState()
    }
    if (buttonChanged) renotify()
    if (playing) {
      acquireLocks()
      registerBecomingNoisyReceiver()
    } else {
      releaseLocks()
      unregisterBecomingNoisyReceiver()
    }
  }

  fun updateVolumeProvider(provider: VolumeProviderCompat?) {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      mainHandler.post { updateVolumeProvider(activeVolumeProvider) }
      return
    }
    val s = session ?: return
    val effective = activeVolumeProvider
    try {
      if (effective != null) {
        if (isRemotePlayback && appliedVolumeProvider === effective) return
        s.setPlaybackToRemote(effective)
        appliedVolumeProvider = effective
        isRemotePlayback = true
      } else {
        if (!isRemotePlayback && appliedVolumeProvider == null) return
        s.setPlaybackToLocal(AudioManager.STREAM_MUSIC)
        appliedVolumeProvider = null
        isRemotePlayback = false
      }
    } catch (_: Throwable) {
      // ignore if session already released
    }
  }

  private fun emitTransport(action: String, value: Long?) {
    try {
      onTransport?.invoke(action, value)
    } catch (_: Throwable) {
      // JS runtime may already be gone.
    }
  }

  private fun acquireLocks() {
    try {
      if (wakeLock?.isHeld == false) {
        wakeLock?.acquire(6 * 60 * 60 * 1000L)
      }
      isWakeLockHeld = wakeLock?.isHeld == true
    } catch (_: Throwable) {
      isWakeLockHeld = false
    }
    try {
      if (wifiLock?.isHeld == false) wifiLock?.acquire()
    } catch (_: Throwable) {
      // Wi-Fi lock is best-effort; USB playback must still run without it.
    }
  }

  private fun releaseLocks() {
    try {
      if (wakeLock?.isHeld == true) wakeLock?.release()
      isWakeLockHeld = false
    } catch (_: Throwable) {
      isWakeLockHeld = false
    }
    try {
      if (wifiLock?.isHeld == true) wifiLock?.release()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun releaseSession() {
    session?.run {
      try {
        setPlaybackToLocal(AudioManager.STREAM_MUSIC)
      } catch (_: Throwable) {
        // ignore
      }
      isActive = false
      release()
    }
    session = null
    appliedVolumeProvider = null
    isRemotePlayback = false
    lastPublishedState = PlaybackStateCompat.STATE_NONE
    lastPublishedPositionMs = 0L
    lastPublishedRealtimeMs = 0L
  }

  private fun applyMetadata() {
    val meta = MediaMetadataCompat.Builder()
      .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
      .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist)
      .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, album)
      .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs.coerceAtLeast(0L))
    artBitmap?.let {
      meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it)
      meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, it)
    }
    session?.setMetadata(meta.build())
  }

  private fun applyPlaybackState() {
    val state = when {
      !isServiceRunning -> PlaybackStateCompat.STATE_STOPPED
      playing -> PlaybackStateCompat.STATE_PLAYING
      else -> PlaybackStateCompat.STATE_PAUSED
    }
    val speed = if (playing) 1f else 0f
    val nowMs = SystemClock.elapsedRealtime()
    val ps = PlaybackStateCompat.Builder()
      .setActions(
        PlaybackStateCompat.ACTION_PLAY or
          PlaybackStateCompat.ACTION_PAUSE or
          PlaybackStateCompat.ACTION_PLAY_PAUSE or
          PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
          PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
          PlaybackStateCompat.ACTION_SEEK_TO or
          PlaybackStateCompat.ACTION_STOP,
      )
      .setState(state, positionMs, speed, nowMs)
      .build()
    session?.setPlaybackState(ps)
    lastPublishedState = state
    lastPublishedPositionMs = positionMs
    lastPublishedRealtimeMs = nowMs
  }

  private fun loadArtwork(url: String) {
    artExecutor.execute {
      val bmp = fetchBitmap(url) ?: return@execute
      mainHandler.post {
        if (url != artUrl) return@post
        artBitmap = bmp
        applyMetadata()
        renotify()
      }
    }
  }

  private fun fetchBitmap(url: String): Bitmap? {
    return try {
      val bytes = readArtworkBytes(url) ?: return null
      decodeScaledBitmap(bytes, MAX_ARTWORK_DIM_PX)
    } catch (_: Throwable) {
      null
    }
  }

  private fun readArtworkBytes(url: String): ByteArray? {
    val trimmed = url.trim()
    if (trimmed.isEmpty()) return null
    val lower = trimmed.lowercase()
    return when {
      lower.startsWith("http://") || lower.startsWith("https://") -> fetchHttpBytes(trimmed)
      lower.startsWith("content://") -> {
        contentResolver.openInputStream(Uri.parse(trimmed))?.use {
          readBoundedBytes(it, MAX_ARTWORK_BYTES)
        }
      }
      lower.startsWith("file://") -> {
        val path = Uri.parse(trimmed).path ?: trimmed.removePrefix("file://")
        val file = File(path)
        if (!file.exists() || !file.isFile) return null
        FileInputStream(file).use { readBoundedBytes(it, MAX_ARTWORK_BYTES) }
      }
      trimmed.startsWith("/") -> {
        val file = File(trimmed)
        if (!file.exists() || !file.isFile) return null
        FileInputStream(file).use { readBoundedBytes(it, MAX_ARTWORK_BYTES) }
      }
      else -> null
    }
  }

  private fun fetchHttpBytes(initialUrl: String): ByteArray? {
    var currentUrl = initialUrl
    for (hop in 0..3) {
      val conn = (URL(currentUrl).openConnection() as? HttpURLConnection) ?: return null
      try {
        conn.connectTimeout = 5000
        conn.readTimeout = 5000
        conn.instanceFollowRedirects = true
        val code = conn.responseCode
        if (code in 301..308 && code != 304) {
          val location = conn.getHeaderField("Location")?.takeIf { it.isNotBlank() } ?: return null
          currentUrl = URL(URL(currentUrl), location).toString()
          continue
        }
        if (code !in 200..299) return null
        return conn.inputStream.use { readBoundedBytes(it, MAX_ARTWORK_BYTES) }
      } finally {
        try {
          conn.disconnect()
        } catch (_: Throwable) {
          // ignore
        }
      }
    }
    return null
  }

  private fun readBoundedBytes(input: InputStream, maxBytes: Int): ByteArray? {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(8192)
    var total = 0
    while (true) {
      val read = input.read(buf)
      if (read <= 0) break
      total += read
      if (total > maxBytes) return null
      out.write(buf, 0, read)
    }
    return if (total > 0) out.toByteArray() else null
  }

  private fun decodeScaledBitmap(bytes: ByteArray, maxDim: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

    var sample = 1
    while (
      (bounds.outWidth / (sample * 2)) >= maxDim ||
      (bounds.outHeight / (sample * 2)) >= maxDim
    ) {
      sample *= 2
    }
    val decodeOpts = BitmapFactory.Options().apply {
      inSampleSize = sample
      inPreferredConfig = Bitmap.Config.ARGB_8888
    }
    val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts) ?: return null
    if (bmp.width <= maxDim && bmp.height <= maxDim) return bmp

    val scale = maxDim.toFloat() / maxOf(bmp.width, bmp.height).toFloat()
    val targetW = (bmp.width * scale).toInt().coerceAtLeast(1)
    val targetH = (bmp.height * scale).toInt().coerceAtLeast(1)
    val scaled = Bitmap.createScaledBitmap(bmp, targetW, targetH, true)
    if (scaled !== bmp) bmp.recycle()
    return scaled
  }

  private fun renotify() {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    nm.notify(NOTIFICATION_ID, buildNotification())
  }

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      val ch = NotificationChannel(
        CHANNEL_ID,
        "Resonus Extended Audiophile Engine",
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = "Keeps USB DAC playback active in the background"
        setShowBadge(false)
        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      }
      mgr.createNotificationChannel(ch)
    }
  }

  private fun contentIntent(): PendingIntent? {
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    launch.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or pendingImmutable()
    return PendingIntent.getActivity(this, 0, launch, flags)
  }

  private fun actionIntent(action: String): PendingIntent {
    val intent = Intent(this, AudiophilePlaybackService::class.java).apply { this.action = action }
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or pendingImmutable()
    return PendingIntent.getService(this, action.hashCode(), intent, flags)
  }

  private fun pendingImmutable(): Int {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
  }

  private fun clearDuckingIfNeeded() {
    if (!isDucked) return
    isDucked = false
    try {
      onDuckStateChanged?.invoke(false)
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun handleAudioFocusChange(focusChange: Int) {
    if (!isServiceRunning || instance !== this) return
    when (focusChange) {
      AudioManager.AUDIOFOCUS_LOSS -> {
        hasAudioFocus = false
        resumeOnFocusGain = false
        clearDuckingIfNeeded()
        pauseForAudioFocus()
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
        resumeOnFocusGain = playing
        clearDuckingIfNeeded()
        pauseForAudioFocus()
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        if (!playing) return
        when (getTransientFocusLossMode(this)) {
          FOCUS_MODE_IGNORE -> Unit
          FOCUS_MODE_PAUSE -> {
            resumeOnFocusGain = true
            pauseForAudioFocus()
          }
          else -> {
            val ducked = try {
              onDuckStateChanged?.invoke(true) == true
            } catch (_: Throwable) {
              false
            }
            if (ducked) {
              isDucked = true
            } else {
              // Bit-Perfect fixed_100 cannot attenuate digitally without breaking bit-perfect.
              resumeOnFocusGain = true
              pauseForAudioFocus()
            }
          }
        }
      }
      AudioManager.AUDIOFOCUS_GAIN -> {
        hasAudioFocus = true
        clearDuckingIfNeeded()
        if (resumeOnFocusGain) {
          resumeOnFocusGain = false
          emitTransport("play", null)
        }
      }
    }
  }

  private fun pauseForAudioFocus() {
    if (!playing) return
    clearDuckingIfNeeded()
    activeVolumeProvider = null
    updateVolumeProvider(null)
    if (NativeAudioCore.isLoaded) {
      try {
        NativeAudioCore.nativePause()
      } catch (_: Throwable) {
        // ignore
      }
    }
    playing = false
    notifyPlaybackPaused()
    applyPlaybackState()
    renotify()
    releaseLocks()
    unregisterBecomingNoisyReceiver()
    emitTransport("pause", null)
  }

  private fun requestAudioFocus(): Boolean {
    if (!isAudioFocusEnabled(this)) return true
    if (hasAudioFocus) return true
    val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
    return try {
      val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
          .build()
        val req = audioFocusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
          .setAudioAttributes(attrs)
          .setAcceptsDelayedFocusGain(false)
          .setWillPauseWhenDucked(false)
          .setOnAudioFocusChangeListener(focusChangeListener, mainHandler)
          .build()
          .also { audioFocusRequest = it }
        am.requestAudioFocus(req)
      } else {
        @Suppress("DEPRECATION")
        am.requestAudioFocus(
          focusChangeListener,
          AudioManager.STREAM_MUSIC,
          AudioManager.AUDIOFOCUS_GAIN,
        )
      }
      hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      hasAudioFocus
    } catch (_: Throwable) {
      false
    }
  }

  private fun abandonAudioFocus() {
    clearDuckingIfNeeded()
    resumeOnFocusGain = false
    val hadFocus = hasAudioFocus || audioFocusRequest != null
    hasAudioFocus = false
    if (!hadFocus) return
    val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
      } else {
        @Suppress("DEPRECATION")
        am.abandonAudioFocus(focusChangeListener)
      }
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun refreshNotificationNow() {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      mainHandler.post { refreshNotificationNow() }
      return
    }
    if (!isServiceRunning) return
    renotify()
  }

  private fun buildNotification(): Notification {
    val statusText = if (playing) artist else "$artist · Paused"
    val playPause = if (playing) {
      action(android.R.drawable.ic_media_pause, "Pause", ACTION_PAUSE)
    } else {
      action(android.R.drawable.ic_media_play, "Play", ACTION_PLAY)
    }
    val style = MediaStyle()
      .setShowActionsInCompactView(0, 1, 2)
    session?.sessionToken?.let { style.setMediaSession(it) }
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(statusText)
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setOngoing(playing)
      .setOnlyAlertOnce(true)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setContentIntent(contentIntent())
      .addAction(action(android.R.drawable.ic_media_previous, "Previous", ACTION_PREV))
      .addAction(playPause)
      .addAction(action(android.R.drawable.ic_media_next, "Next", ACTION_NEXT))
      .setStyle(style)
    if (isNotificationCloseButtonEnabled(this)) {
      builder.addAction(action(android.R.drawable.ic_menu_close_clear_cancel, "Close", ACTION_CLOSE))
    }
    artBitmap?.let { builder.setLargeIcon(it) }
    return builder.build()
  }

  private fun action(icon: Int, label: String, action: String): NotificationCompat.Action {
    return NotificationCompat.Action(icon, label, actionIntent(action))
  }

  private inner class SessionCallback : MediaSessionCompat.Callback() {
    override fun onPlay() {
      resumeOnFocusGain = false
      clearDuckingIfNeeded()
      requestAudioFocus()
      emitTransport("play", null)
    }

    override fun onPause() {
      resumeOnFocusGain = false
      clearDuckingIfNeeded()
      activeVolumeProvider = null
      updateVolumeProvider(null)
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativePause()
        } catch (_: Throwable) {
          // ignore
        }
      }
      playing = false
      notifyPlaybackPaused()
      applyPlaybackState()
      renotify()
      releaseLocks()
      unregisterBecomingNoisyReceiver()
      emitTransport("pause", null)
    }

    override fun onSkipToNext() {
      emitTransport("next", null)
    }

    override fun onSkipToPrevious() {
      emitTransport("previous", null)
    }

    override fun onSeekTo(pos: Long) {
      positionMs = pos.coerceAtLeast(0L)
      applyPlaybackState()
      emitTransport("seek", positionMs)
    }

    override fun onStop() {
      unregisterBecomingNoisyReceiver()
      clearDuckingIfNeeded()
      abandonAudioFocus()
      activeVolumeProvider = null
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeStop()
        } catch (_: Throwable) {
          // ignore
        }
      }
      emitTransport("stop", null)
      releaseLocks()
      releaseSession()
      notifyServiceStopped()
      isServiceRunning = false
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  companion object {
    private const val PREFS_NAME = "resonus_audiophile_service_prefs"
    private const val KEY_AUDIO_FOCUS_ENABLED = "audio_focus_enabled"
    private const val KEY_TRANSIENT_FOCUS_LOSS_MODE = "transient_focus_loss_mode"
    private const val KEY_SHOW_NOTIFICATION_CLOSE_BUTTON = "show_notification_close_button"
    private const val KEY_TERMINATE_ON_TASK_REMOVED = "terminate_on_task_removed"

    const val FOCUS_MODE_DUCK = "duck"
    const val FOCUS_MODE_PAUSE = "pause"
    const val FOCUS_MODE_IGNORE = "ignore"
    private const val POSITION_DRIFT_RESYNC_MS = 2500L

    @Volatile
    var isServiceRunning: Boolean = false

    @Volatile
    var isWakeLockHeld: Boolean = false

    @Volatile
    var instance: AudiophilePlaybackService? = null

    @Volatile
    var onTransport: ((action: String, value: Long?) -> Unit)? = null

    @Volatile
    var onServiceStarted: (() -> Unit)? = null

    @Volatile
    var onPlaybackPaused: (() -> Unit)? = null

    @Volatile
    var onServiceStopped: (() -> Unit)? = null

    @Volatile
    var onTaskRemovedCleanup: (() -> Unit)? = null

    @Volatile
    var onDuckStateChanged: ((ducked: Boolean) -> Boolean)? = null

    @Volatile
    var activeVolumeProvider: VolumeProviderCompat? = null
      private set

    private fun prefs(context: Context) =
      context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun normalizeFocusMode(mode: String?): String = when (mode) {
      FOCUS_MODE_PAUSE -> FOCUS_MODE_PAUSE
      FOCUS_MODE_IGNORE -> FOCUS_MODE_IGNORE
      else -> FOCUS_MODE_DUCK
    }

    fun isAudioFocusEnabled(context: Context): Boolean =
      prefs(context).getBoolean(KEY_AUDIO_FOCUS_ENABLED, true)

    fun getTransientFocusLossMode(context: Context): String =
      normalizeFocusMode(prefs(context).getString(KEY_TRANSIENT_FOCUS_LOSS_MODE, FOCUS_MODE_DUCK))

    fun isNotificationCloseButtonEnabled(context: Context): Boolean =
      prefs(context).getBoolean(KEY_SHOW_NOTIFICATION_CLOSE_BUTTON, true)

    fun isTerminateOnTaskRemovedEnabled(context: Context): Boolean =
      prefs(context).getBoolean(KEY_TERMINATE_ON_TASK_REMOVED, true)

    fun saveAudioFocusOptions(context: Context, enabled: Boolean, mode: String) {
      prefs(context).edit()
        .putBoolean(KEY_AUDIO_FOCUS_ENABLED, enabled)
        .putString(KEY_TRANSIENT_FOCUS_LOSS_MODE, normalizeFocusMode(mode))
        .apply()
    }

    fun saveNotificationOptions(context: Context, showClose: Boolean, terminateOnTaskRemoved: Boolean) {
      prefs(context).edit()
        .putBoolean(KEY_SHOW_NOTIFICATION_CLOSE_BUTTON, showClose)
        .putBoolean(KEY_TERMINATE_ON_TASK_REMOVED, terminateOnTaskRemoved)
        .apply()
    }

    fun refreshNotification() {
      instance?.refreshNotificationNow()
    }

    fun clearDuckFlag() {
      instance?.isDucked = false
    }

    fun onAudioFocusSettingChanged(enabled: Boolean) {
      val svc = instance ?: return
      if (!enabled) {
        svc.mainHandler.post { svc.abandonAudioFocus() }
      } else if (svc.playing) {
        svc.mainHandler.post { svc.requestAudioFocus() }
      }
    }

    fun notifyServiceStarted() {
      try {
        onServiceStarted?.invoke()
      } catch (_: Throwable) {
        // ignore
      }
    }

    fun notifyPlaybackPaused() {
      try {
        onPlaybackPaused?.invoke()
      } catch (_: Throwable) {
        // ignore
      }
    }

    fun notifyServiceStopped() {
      try {
        onServiceStopped?.invoke()
      } catch (_: Throwable) {
        // ignore
      }
    }

    fun setVolumeProvider(provider: VolumeProviderCompat?) {
      activeVolumeProvider = provider
      instance?.updateVolumeProvider(provider)
    }

    /**
     * Full clean shutdown invoked when the user swipes the app from Recents.
     * Safe to call multiple times from either `AudiophilePlaybackService` or
     * `TaskRemovedCleanupService`.
     */
    fun performTaskRemovedCleanup(context: Context) {
      val appCtx = context.applicationContext
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeStop()
        } catch (_: Throwable) {
          // ignore
        }
      }
      try {
        onTaskRemovedCleanup?.invoke()
      } catch (_: Throwable) {
        // ignore
      }
      try {
        onTransport?.invoke("task_removed", null)
      } catch (_: Throwable) {
        // ignore if JS runtime is suspended/gone
      }
      try {
        val intent = Intent(TaskRemovedCleanupService.ACTION_TASK_REMOVED).apply {
          setPackage(appCtx.packageName)
        }
        appCtx.sendBroadcast(intent)
      } catch (_: Throwable) {
        // ignore
      }

      activeVolumeProvider = null
      val svc = instance
      if (svc != null) {
        try {
          svc.unregisterBecomingNoisyReceiver()
          svc.abandonAudioFocus()
          svc.mainHandler.removeCallbacksAndMessages(null)
          svc.releaseLocks()
          svc.releaseSession()
          notifyServiceStopped()
          isServiceRunning = false
          svc.stopForeground(STOP_FOREGROUND_REMOVE)
          svc.stopSelf()
        } catch (_: Throwable) {
          // ignore
        }
      } else {
        notifyServiceStopped()
        isServiceRunning = false
        isWakeLockHeld = false
      }

      // Best-effort stop of sibling playback services (UPnP Cast & expo-audio Media3).
      for (serviceClass in arrayOf(
        "expo.modules.castmedia.CastMediaService",
        "expo.modules.audio.service.AudioControlsService",
      )) {
        try {
          appCtx.stopService(Intent().setClassName(appCtx.packageName, serviceClass))
        } catch (_: Throwable) {
          // ignore if service is absent or already stopped
        }
      }

      try {
        val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancelAll()
      } catch (_: Throwable) {
        // ignore
      }
    }

    private const val CHANNEL_ID = "audiophile_engine_playback"
    private const val NOTIFICATION_ID = 4401
    private const val MAX_ARTWORK_DIM_PX = 512
    private const val MAX_ARTWORK_BYTES = 16 * 1024 * 1024
    private const val WAKE_LOCK_TAG = "ResonusExtended:AudiophileUsbPlayback"
    private const val WIFI_LOCK_TAG = "ResonusExtended:AudiophileWifi"

    const val ACTION_START = "expo.modules.audiophilecore.ACTION_START"
    const val ACTION_UPDATE = "expo.modules.audiophilecore.ACTION_UPDATE"
    const val ACTION_STOP = "expo.modules.audiophilecore.ACTION_STOP"
    const val ACTION_CLOSE = "expo.modules.audiophilecore.ACTION_CLOSE"
    const val ACTION_PLAY = "expo.modules.audiophilecore.ACTION_PLAY"
    const val ACTION_PAUSE = "expo.modules.audiophilecore.ACTION_PAUSE"
    const val ACTION_NEXT = "expo.modules.audiophilecore.ACTION_NEXT"
    const val ACTION_PREV = "expo.modules.audiophilecore.ACTION_PREV"
    const val ACTION_SEEK = "expo.modules.audiophilecore.ACTION_SEEK"
    const val EXTRA_TITLE = "title"
    const val EXTRA_ARTIST = "artist"
    const val EXTRA_ALBUM = "album"
    const val EXTRA_PLAYING = "playing"
    const val EXTRA_DURATION = "durationMs"
    const val EXTRA_POSITION = "positionMs"
    const val EXTRA_ARTWORK = "artworkUrl"

    fun startOrUpdate(
      context: Context,
      title: String,
      artist: String,
      playing: Boolean,
      album: String? = null,
      durationMs: Long = -1L,
      positionMs: Long = -1L,
      artworkUrl: String? = null,
    ) {
      val intent = Intent(context, AudiophilePlaybackService::class.java).apply {
        action = ACTION_UPDATE
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_ARTIST, artist)
        if (album != null) putExtra(EXTRA_ALBUM, album)
        putExtra(EXTRA_PLAYING, playing)
        if (durationMs >= 0) putExtra(EXTRA_DURATION, durationMs)
        if (positionMs >= 0) putExtra(EXTRA_POSITION, positionMs)
        if (artworkUrl != null) putExtra(EXTRA_ARTWORK, artworkUrl)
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

    fun noteProgress(playing: Boolean, positionMs: Long, durationMs: Long) {
      instance?.noteProgress(playing, positionMs, durationMs)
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
