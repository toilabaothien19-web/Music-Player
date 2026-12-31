package expo.modules.audiophilecore

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.json.JSONObject

/**
 * Manages USB Audio Class (`USB_CLASS_AUDIO`) DAC discovery, permission requests,
 * exclusive interface claiming (`force = true` detaching kernel `snd-usb-audio`),
 * safe per-DAC volume initialization, and instant attach/detach handling.
 */
class UsbDacManager(
  private val context: Context,
  private val volumeStore: DacVolumeStore,
  private val onApplyInitialVolume: (initialDb: Float, hasVolCtrl: Boolean, effectiveMode: String, hasSavedMode: Boolean) -> Unit = { _, _, _, _ -> },
  private val onDacEvent: (attached: Boolean, connected: Boolean, dacInfo: Map<String, Any?>?, reason: String?) -> Unit,
) {
  private val usbManager: UsbManager? =
    try {
      context.getSystemService(Context.USB_SERVICE) as? UsbManager
    } catch (_: Throwable) {
      null
    }
  private val permissionAction = "${context.packageName}.USB_AUDIOPHILE_PERMISSION"

  private var activeDevice: UsbDevice? = null
  private var activeConnection: UsbDeviceConnection? = null
  private var activeHasVolCtrl: Boolean = false
  private var activeUacVersion: String? = null
  @Volatile
  private var volumeControlMode: String = "auto"
  @Volatile
  private var currentOutputMode: String = "auto"
  private val claimedInterfaces = mutableListOf<UsbInterface>()
  private var pendingPermissionCallback: ((Boolean, UsbDevice?) -> Unit)? = null
  private var receiverRegistered = false

  fun configureVolumeControlMode(mode: String) {
    volumeControlMode = mode
  }

  fun setOutputMode(mode: String) {
    currentOutputMode = mode
  }

  fun isExclusiveModeAllowed(): Boolean = currentOutputMode == "usb_exclusive"

  private val usbReceiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
      try {
        val action = intent?.action ?: return
        val device: UsbDevice? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(UsbManager.EXTRA_DEVICE)
        }

        when (action) {
          permissionAction -> {
            val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
            val cb = pendingPermissionCallback
            pendingPermissionCallback = null
            cb?.invoke(granted, device)
          }
          UsbManager.ACTION_USB_DEVICE_ATTACHED -> {
            if (device != null && isUsbAudioDevice(device)) {
              if (isExclusiveModeAllowed()) {
                onDacEvent(true, false, deviceToMap(device, false), "attached")
              } else {
                NativeAudioCore.appendDiagnosticLog(
                  "[USB] Attached ${formatVidPid(device)} (${device.productName}); auto-claim blocked (mode=$currentOutputMode)",
                )
                onDacEvent(true, false, deviceToMap(device, false), "attached_passive")
              }
            } else if (device != null) {
              NativeAudioCore.appendDiagnosticLog(
                "[USB] Attached non-audio USB device ${formatVidPid(device)} (${device.productName ?: "unknown"}) (no USB Audio interface)",
              )
            }
          }
          UsbManager.ACTION_USB_DEVICE_DETACHED -> {
            if (device != null && activeDevice?.deviceId == device.deviceId) {
              // Immediately pause and discard URBs to avoid hanging kernel usbdevfs calls
              if (NativeAudioCore.isLoaded) {
                try {
                  NativeAudioCore.nativePause()
                  NativeAudioCore.nativeDetachUsbDac()
                } catch (_: Throwable) {
                  // ignore
                }
              }
              AudiophilePlaybackService.setVolumeProvider(null)
              AudiophilePlaybackService.stop(context)
              releaseConnection()
              onDacEvent(false, false, deviceToMap(device, false), "detached")
            } else if (device != null && isUsbAudioDevice(device)) {
              onDacEvent(false, false, deviceToMap(device, false), "detached")
            }
          }
        }
      } catch (_: Throwable) {
        // Never crash the app from a USB broadcast callback.
      }
    }
  }

  fun register() {
    if (receiverRegistered || usbManager == null) return
    try {
      val filter = IntentFilter().apply {
        addAction(permissionAction)
        addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED)
        addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        // System USB broadcasts require RECEIVER_EXPORTED on Android 13+.
        context.registerReceiver(usbReceiver, filter, Context.RECEIVER_EXPORTED)
      } else {
        context.registerReceiver(usbReceiver, filter)
      }
      receiverRegistered = true
    } catch (_: Throwable) {
      receiverRegistered = false
    }
  }

  fun unregister() {
    if (!receiverRegistered) return
    try {
      context.unregisterReceiver(usbReceiver)
    } catch (_: Throwable) {
      // ignore
    }
    receiverRegistered = false
  }

  fun activeVidPid(): String? = activeDevice?.let { formatVidPid(it) }

  fun activeHasVolumeControl(): Boolean = activeDevice != null && activeHasVolCtrl

  fun setActiveHasVolumeControl(available: Boolean) {
    activeHasVolCtrl = available
  }

  fun listAudioDacs(): List<Map<String, Any?>> {
    val mgr = usbManager ?: return emptyList()
    return try {
      mgr.deviceList.values
        .filter { isUsbAudioDevice(it) }
        .map { dev -> deviceToMap(dev, activeDevice?.deviceId == dev.deviceId && activeConnection != null) }
    } catch (_: Throwable) {
      emptyList()
    }
  }

  fun connect(vidPid: String?, onComplete: (Map<String, Any?>?, String?) -> Unit) {
    if (!isExclusiveModeAllowed()) {
      NativeAudioCore.appendDiagnosticLog(
        "[USB] connect($vidPid) blocked because outputMode=$currentOutputMode",
      )
      onComplete(null, "USB Exclusive connect blocked outside usb_exclusive mode")
      return
    }
    val mgr = usbManager
    if (mgr == null) {
      onComplete(null, "USB Host service is unavailable on this device")
      return
    }
    val candidates = try {
      mgr.deviceList.values.filter { isUsbAudioDevice(it) }
    } catch (t: Throwable) {
      onComplete(null, t.message ?: "Failed to query USB devices")
      return
    }
    val target = if (!vidPid.isNullOrBlank()) {
      candidates.firstOrNull { formatVidPid(it).equals(vidPid, ignoreCase = true) }
    } else {
      candidates.firstOrNull()
    }

    if (target == null) {
      onComplete(null, "No USB Audio DAC detected")
      return
    }

    if (mgr.hasPermission(target)) {
      openExclusive(mgr, target, onComplete)
      return
    }

    pendingPermissionCallback = { granted, dev ->
      if (granted && dev != null) {
        openExclusive(mgr, dev, onComplete)
      } else {
        onComplete(null, "USB permission denied by user")
      }
    }

    try {
      val intent = Intent(permissionAction).setPackage(context.packageName)
      val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      } else {
        PendingIntent.FLAG_UPDATE_CURRENT
      }
      val pi = PendingIntent.getBroadcast(context, target.deviceId, intent, flags)
      mgr.requestPermission(target, pi)
    } catch (t: Throwable) {
      pendingPermissionCallback = null
      onComplete(null, t.message ?: "Failed to request USB permission")
    }
  }

  private fun openExclusive(
    mgr: UsbManager,
    device: UsbDevice,
    onComplete: (Map<String, Any?>?, String?) -> Unit,
  ) {
    disconnect()
    val conn = try {
      mgr.openDevice(device)
    } catch (_: Throwable) {
      null
    }
    if (conn == null) {
      onComplete(null, "Failed to open USB device connection")
      return
    }

    // Claim each unique USB Audio interface with force=true to detach kernel snd-usb-audio driver.
    // Deduplicate by iface.id since Android lists one UsbInterface entry per alt-setting.
    val seenInterfaceIds = HashSet<Int>()
    var claimedAny = false
    var hasStreaming = false
    var claimedStreaming = false
    for (i in 0 until device.interfaceCount) {
      val iface = device.getInterface(i)
      if (iface.interfaceClass == UsbConstants.USB_CLASS_AUDIO && seenInterfaceIds.add(iface.id)) {
        val isStreaming = iface.interfaceSubclass == 2
        if (isStreaming) {
          hasStreaming = true
        }
        var claimed = conn.claimInterface(iface, true)
        var attempt = 0
        while (!claimed && attempt < 3) {
          attempt++
          try {
            Thread.sleep(80)
          } catch (_: InterruptedException) {
            // ignore
          }
          claimed = conn.claimInterface(iface, true)
        }
        if (claimed) {
          claimedInterfaces.add(iface)
          claimedAny = true
          if (isStreaming) {
            claimedStreaming = true
          }
        }
      }
    }
    if (hasStreaming && !claimedStreaming) {
      releaseClaimed(conn)
      onComplete(null, "Could not claim USB AudioStreaming interface exclusively (in use by system audio)")
      return
    }
    if (!claimedAny) {
      releaseClaimed(conn)
      onComplete(null, "Could not claim USB audio interface exclusively")
      return
    }

    val rawDesc = conn.rawDescriptors ?: ByteArray(0)
    val name = device.productName ?: device.manufacturerName ?: "USB Audio DAC"
    val vidPid = formatVidPid(device)

    var uacVersion: String? = null
    var hasVolCtrl = false
    var probedHwDb: Float? = null
    if (NativeAudioCore.isLoaded) {
      try {
        val resJson = NativeAudioCore.nativeAttachUsbDac(conn.fileDescriptor, rawDesc, name)
        val obj = JSONObject(resJson)
        if (obj.has("error")) {
          releaseClaimed(conn)
          onComplete(null, obj.optString("error"))
          return
        }
        uacVersion = obj.optString("uacVersion")
        hasVolCtrl = obj.optBoolean("hasVolumeControl", false)
        if (obj.has("initialHardwareVolumeDb") && !obj.isNull("initialHardwareVolumeDb")) {
          val rawInit = obj.optDouble("initialHardwareVolumeDb", Double.NaN)
          if (!rawInit.isNaN()) {
            probedHwDb = rawInit.toFloat()
          }
        }
      } catch (t: Throwable) {
        releaseClaimed(conn)
        onComplete(null, t.message ?: "Native USB attach failed")
        return
      }
    }

    // Safe volume protection: first connection starts at safe attenuation (e.g. -20 dB)
    // unless safe volume is disabled, in which case reuse the DAC's probed GET_CUR level.
    // Unseen DACs always start in "auto" mode (never inheriting fixed_100 from another DAC).
    val (effectiveMode, hasSavedMode) = volumeStore.resolveVolumeControlMode(vidPid)
    val (initialDb, isFirst) = volumeStore.resolveInitialVolume(vidPid, probedHwDb)

    activeDevice = device
    activeConnection = conn
    activeHasVolCtrl = hasVolCtrl
    activeUacVersion = uacVersion ?: "UAC"

    onApplyInitialVolume(initialDb, hasVolCtrl, effectiveMode, hasSavedMode)

    val info = deviceToMap(device, true).toMutableMap().apply {
      put("uacVersion", uacVersion ?: "UAC")
      put("hasVolumeControl", hasVolCtrl)
      put("initialVolumeDb", initialDb.toDouble())
      put("isFirstConnection", isFirst)
      put("effectiveVolumeControlMode", effectiveMode)
      put("hasSavedVolumeMode", hasSavedMode)
    }

    onDacEvent(true, true, info, "connected")
    onComplete(info, null)
  }

  fun isConnected(): Boolean = activeConnection != null

  fun disconnect(expectHalRebind: Boolean = false) {
    AudiophilePlaybackService.setVolumeProvider(null)
    val dev = activeDevice
    val hadConn = activeConnection != null || dev != null
    NativeAudioCore.appendDiagnosticLog(
      "[USB] disconnect(expectHalRebind=$expectHalRebind, hadConn=$hadConn, dev=${dev?.productName ?: "none"})",
    )
    if (hadConn) {
      if (NativeAudioCore.isLoaded) {
        try {
          NativeAudioCore.nativeStop()
        } catch (_: Throwable) {
          // ignore
        }
        try {
          NativeAudioCore.nativeDetachUsbDac()
        } catch (_: Throwable) {
          // ignore
        }
      }
      AudiophilePlaybackService.stop(context)
      releaseConnection()
      if (dev != null) {
        onDacEvent(true, false, deviceToMap(dev, false), "disconnected")
        if (expectHalRebind) {
          checkUsbAudioHalAvailableAfterRelease(dev, 1250L)
        }
      }
    }
  }

  private fun checkUsbAudioHalAvailableAfterRelease(device: UsbDevice, delayMs: Long) {
    try {
      Handler(Looper.getMainLooper()).postDelayed({
        try {
          if (activeConnection != null) return@postDelayed
          val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@postDelayed
          val outputs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
          val hasUsbAudio = outputs.any {
            it.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
              it.type == AudioDeviceInfo.TYPE_USB_HEADSET
          }
          if (!hasUsbAudio) {
            NativeAudioCore.appendDiagnosticLog(
              "[USB-HAL] No TYPE_USB_DEVICE in AudioManager ${delayMs}ms after releasing usbdevfs; replug DAC once",
            )
            onDacEvent(true, false, deviceToMap(device, false), "replug_needed")
          } else {
            NativeAudioCore.appendDiagnosticLog(
              "[USB-HAL] USB audio device visible in AudioManager ${delayMs}ms after releasing usbdevfs",
            )
          }
        } catch (_: Throwable) {
          // ignore
        }
      }, delayMs)
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun releaseClaimed(conn: UsbDeviceConnection) {
    val ifIds = claimedInterfaces.map { it.id }.distinct().toIntArray()
    for (iface in claimedInterfaces) {
      try {
        conn.releaseInterface(iface)
      } catch (_: Throwable) {
        // ignore
      }
    }
    claimedInterfaces.clear()
    if (ifIds.isNotEmpty() && NativeAudioCore.isLoaded) {
      try {
        val rebound = NativeAudioCore.nativeRebindKernelUsbDriver(conn.fileDescriptor, ifIds)
        NativeAudioCore.appendDiagnosticLog(
          "[USB] Released ${ifIds.size} iface(s) [${ifIds.joinToString(",")}], USBDEVFS_CONNECT rebound=$rebound",
        )
      } catch (t: Throwable) {
        NativeAudioCore.appendDiagnosticLog(
          "[USB] nativeRebindKernelUsbDriver failed: ${t.javaClass.simpleName}: ${t.message}",
        )
      }
    }
    try {
      conn.close()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun releaseConnection() {
    val conn = activeConnection
    activeConnection = null
    activeDevice = null
    activeHasVolCtrl = false
    activeUacVersion = null
    if (conn != null) {
      releaseClaimed(conn)
    }
  }

  private fun isUsbAudioDevice(device: UsbDevice): Boolean {
    if (device.deviceClass == UsbConstants.USB_CLASS_AUDIO) return true
    for (i in 0 until device.interfaceCount) {
      if (device.getInterface(i).interfaceClass == UsbConstants.USB_CLASS_AUDIO) {
        return true
      }
    }
    return false
  }

  private fun formatVidPid(device: UsbDevice): String =
    String.format("%04X:%04X", device.vendorId, device.productId)

  private fun deviceToMap(device: UsbDevice, connected: Boolean): Map<String, Any?> {
    val map = mutableMapOf<String, Any?>(
      "deviceId" to device.deviceId,
      "vendorId" to device.vendorId,
      "productId" to device.productId,
      "vidPid" to formatVidPid(device),
      "productName" to (device.productName ?: "USB Audio DAC"),
      "manufacturerName" to (device.manufacturerName ?: "Unknown"),
      "hasPermission" to (usbManager?.hasPermission(device) == true),
      "connected" to connected,
    )
    if (connected && activeDevice?.deviceId == device.deviceId) {
      map["hasVolumeControl"] = activeHasVolCtrl
      map["uacVersion"] = activeUacVersion ?: "UAC"
    }
    return map
  }
}
