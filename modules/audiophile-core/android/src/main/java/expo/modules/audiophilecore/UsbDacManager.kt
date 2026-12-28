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
import android.os.Build
import org.json.JSONObject

/**
 * Manages USB Audio Class (`USB_CLASS_AUDIO`) DAC discovery, permission requests,
 * exclusive interface claiming (`force = true` detaching kernel `snd-usb-audio`),
 * safe per-DAC volume initialization, and instant attach/detach handling.
 */
class UsbDacManager(
  private val context: Context,
  private val volumeStore: DacVolumeStore,
  private val onDacEvent: (attached: Boolean, connected: Boolean, dacInfo: Map<String, Any?>?, reason: String?) -> Unit,
) {
  private val usbManager = context.getSystemService(Context.USB_SERVICE) as UsbManager
  private val permissionAction = "${context.packageName}.USB_AUDIOPHILE_PERMISSION"

  private var activeDevice: UsbDevice? = null
  private var activeConnection: UsbDeviceConnection? = null
  private val claimedInterfaces = mutableListOf<UsbInterface>()
  private var pendingPermissionCallback: ((Boolean, UsbDevice?) -> Unit)? = null
  private var receiverRegistered = false

  private val usbReceiver = object : BroadcastReceiver() {
    override fun onReceive(ctx: Context?, intent: Intent?) {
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
            onDacEvent(true, false, deviceToMap(device, false), "attached")
          }
        }
        UsbManager.ACTION_USB_DEVICE_DETACHED -> {
          if (device != null && activeDevice?.deviceId == device.deviceId) {
            // Immediately pause and discard URBs to avoid hanging kernel usbdevfs calls
            if (NativeAudioCore.isLoaded) {
              NativeAudioCore.nativePause()
              NativeAudioCore.nativeDetachUsbDac()
            }
            AudiophilePlaybackService.stop(context)
            releaseConnection()
            onDacEvent(false, false, deviceToMap(device, false), "detached")
          } else if (device != null && isUsbAudioDevice(device)) {
            onDacEvent(false, false, deviceToMap(device, false), "detached")
          }
        }
      }
    }
  }

  fun register() {
    if (receiverRegistered) return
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

  fun listAudioDacs(): List<Map<String, Any?>> {
    return usbManager.deviceList.values
      .filter { isUsbAudioDevice(it) }
      .map { dev -> deviceToMap(dev, activeDevice?.deviceId == dev.deviceId && activeConnection != null) }
  }

  fun connect(vidPid: String?, onComplete: (Map<String, Any?>?, String?) -> Unit) {
    val candidates = usbManager.deviceList.values.filter { isUsbAudioDevice(it) }
    val target = if (!vidPid.isNullOrBlank()) {
      candidates.firstOrNull { formatVidPid(it).equals(vidPid, ignoreCase = true) }
    } else {
      candidates.firstOrNull()
    }

    if (target == null) {
      onComplete(null, "No USB Audio DAC detected")
      return
    }

    if (usbManager.hasPermission(target)) {
      openExclusive(target, onComplete)
      return
    }

    pendingPermissionCallback = { granted, dev ->
      if (granted && dev != null) {
        openExclusive(dev, onComplete)
      } else {
        onComplete(null, "USB permission denied by user")
      }
    }

    val intent = Intent(permissionAction).setPackage(context.packageName)
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    } else {
      PendingIntent.FLAG_UPDATE_CURRENT
    }
    val pi = PendingIntent.getBroadcast(context, target.deviceId, intent, flags)
    usbManager.requestPermission(target, pi)
  }

  private fun openExclusive(device: UsbDevice, onComplete: (Map<String, Any?>?, String?) -> Unit) {
    disconnect()
    val conn = usbManager.openDevice(device)
    if (conn == null) {
      onComplete(null, "Failed to open USB device connection")
      return
    }

    // Claim all USB Audio interfaces with force=true to detach kernel snd-usb-audio driver
    var claimedAny = false
    for (i in 0 until device.interfaceCount) {
      val iface = device.getInterface(i)
      if (iface.interfaceClass == UsbConstants.USB_CLASS_AUDIO) {
        if (conn.claimInterface(iface, true)) {
          claimedInterfaces.add(iface)
          claimedAny = true
        }
      }
    }
    if (!claimedAny) {
      conn.close()
      onComplete(null, "Could not claim USB audio interface exclusively")
      return
    }

    val rawDesc = conn.rawDescriptors ?: ByteArray(0)
    val name = device.productName ?: device.manufacturerName ?: "USB Audio DAC"
    val vidPid = formatVidPid(device)

    // Safe volume protection: first connection starts at safe attenuation (e.g. -20 dB)
    val (initialDb, isFirst) = volumeStore.resolveInitialVolume(vidPid)

    var uacVersion: String? = null
    var hasVolCtrl = false
    if (NativeAudioCore.isLoaded) {
      val resJson = NativeAudioCore.nativeAttachUsbDac(conn.fileDescriptor, rawDesc, name)
      try {
        val obj = JSONObject(resJson)
        if (obj.has("error")) {
          releaseClaimed(conn)
          onComplete(null, obj.optString("error"))
          return
        }
        uacVersion = obj.optString("uacVersion")
        hasVolCtrl = obj.optBoolean("hasVolumeControl", false)
      } catch (_: Throwable) {
        // ignore parse failure
      }
      NativeAudioCore.nativeSetHardwareVolumeDb(initialDb)
    }

    activeDevice = device
    activeConnection = conn

    val info = deviceToMap(device, true).toMutableMap().apply {
      put("uacVersion", uacVersion ?: "UAC")
      put("hasVolumeControl", hasVolCtrl)
      put("initialVolumeDb", initialDb.toDouble())
      put("isFirstConnection", isFirst)
    }

    onDacEvent(true, true, info, "connected")
    onComplete(info, null)
  }

  fun disconnect() {
    val dev = activeDevice
    if (NativeAudioCore.isLoaded) {
      NativeAudioCore.nativeDetachUsbDac()
    }
    AudiophilePlaybackService.stop(context)
    releaseConnection()
    if (dev != null) {
      onDacEvent(true, false, deviceToMap(dev, false), "disconnected")
    }
  }

  private fun releaseClaimed(conn: UsbDeviceConnection) {
    for (iface in claimedInterfaces) {
      try {
        conn.releaseInterface(iface)
      } catch (_: Throwable) {
        // ignore
      }
    }
    claimedInterfaces.clear()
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

  private fun deviceToMap(device: UsbDevice, connected: Boolean): Map<String, Any?> = mapOf(
    "deviceId" to device.deviceId,
    "vendorId" to device.vendorId,
    "productId" to device.productId,
    "vidPid" to formatVidPid(device),
    "productName" to (device.productName ?: "USB Audio DAC"),
    "manufacturerName" to (device.manufacturerName ?: "Unknown"),
    "hasPermission" to usbManager.hasPermission(device),
    "connected" to connected,
  )
}
