package dev.airdesk.airdesk_app

import android.Manifest
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.projection.MediaProjectionManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Log
import android.util.Rational
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import org.webrtc.NetworkChangeDetector
import org.webrtc.NetworkChangeDetectorFactory
import org.webrtc.NetworkMonitor
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    companion object {
        private const val METHOD_CHANNEL = "dev.airdesk.app/native"
        private const val EVENT_CHANNEL = "dev.airdesk.app/input_events"
        private const val INTENT_EVENT_CHANNEL = "dev.airdesk.app/app_intents"
        private const val MOBILE_AGENT_EVENT_CHANNEL = "dev.airdesk.app/mobile_agent_events"
        private const val REQ_PICK_FILE = 47821
        private const val REQ_SCAN_QR = 47822
        private const val REQ_PICK_CLIP_IMAGE = 47823
        private const val REQ_MEDIA_PROJECTION = 47824
        private const val REQ_POST_NOTIFICATIONS = 47825
        private const val MAX_FILE_TRANSFER_BYTES = 500L * 1024 * 1024
        private const val MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024
        private const val CLIP_CACHE_DIR_NAME = "airdesk_clip"
        private const val CLIP_CACHE_FILE_NAME = "airdesk_clip_latest.png"
        private const val WAKE_LOCK_TIMEOUT_MS = 4 * 60 * 60 * 1000L
        private const val WAKE_LOCK_REFRESH_INTERVAL_MS = 60 * 60 * 1000L
    }

    private var eventSink: EventChannel.EventSink? = null
    private var intentEventSink: EventChannel.EventSink? = null
    private var pendingAppIntentPayload: Map<String, Any?>? = null
    private var captureExternalInput = false
    private var pointerCaptureEnabled = false
    private var capturedMouseButtons = 0
    private var pendingFilePickResult: MethodChannel.Result? = null
    private var pendingQrScanResult: MethodChannel.Result? = null
    private var pendingClipImagePickResult: MethodChannel.Result? = null
    private var pendingMediaProjectionResult: MethodChannel.Result? = null
    private var pendingNotifPermResult: MethodChannel.Result? = null
    private val mobileAgentSandbox by lazy { MobileAgentSandboxBridge(applicationContext) }
    private val fileIoExecutor = Executors.newSingleThreadExecutor()
    @Volatile
    private var allowAllOverlayTun = false
    @Volatile
    private var lanOnlyNetFilter = false
    @Volatile
    private var dropTailscaleTunForTurn = false
    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var lowLatencyLocksActive = false
    private var inStreamFullscreen = false
    private var activeStreamOrientation = "landscape"
    private var isActivityResumed = false
    private var windowHasFocus = true
    @Volatile
    private var inAppApprovalHostActive = false
    private val wakeLockHandler = Handler(Looper.getMainLooper())
    private val wakeLockRefreshRunnable = object : Runnable {
        override fun run() {
            if (!lowLatencyLocksActive) return
            try {
                wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS)
            } catch (_: Exception) {}
            wakeLockHandler.removeCallbacks(this)
            wakeLockHandler.postDelayed(this, WAKE_LOCK_REFRESH_INTERVAL_MS)
        }
    }

    private fun isClashFakeIpv4(host: String): Boolean {
        return host.startsWith("198.18.") ||
            host.startsWith("198.19.") ||
            host == "172.19.0.1" ||
            host == "172.19.0.2"
    }

    private fun isTailscaleIpv4(host: String): Boolean {
        if (!host.startsWith("100.")) return false
        val parts = host.split('.')
        if (parts.size < 2) return false
        val second = parts[1].toIntOrNull() ?: return false
        return second in 64..127
    }

    private fun isTailscaleIpv6(host: String): Boolean {
        return host.lowercase().startsWith("fd7a:115c:a1e0:")
    }

    private fun enumerateOsNetworkInterfaces(): MutableList<NetworkChangeDetector.NetworkInformation> {
        val list = mutableListOf<NetworkChangeDetector.NetworkInformation>()
        var handleCounter = 1001L
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return list
            for (iface in interfaces.toList()) {
                val name = iface.name ?: continue
                if (!iface.isUp || iface.isLoopback) continue
                val lower = name.lowercase()
                if (lower == "lo" ||
                    lower.startsWith("ppp") ||
                    lower.startsWith("dummy") ||
                    lower.startsWith("ifb") ||
                    lower.startsWith("sit") ||
                    lower.startsWith("ip6tnl") ||
                    lower.startsWith("gre") ||
                    lower.startsWith("erspan") ||
                    lower.startsWith("ip_vti")
                ) {
                    continue
                }
                if (lanOnlyNetFilter &&
                    (lower.startsWith("rmnet") ||
                        lower.startsWith("ccmni") ||
                        lower.startsWith("pdp") ||
                        lower.startsWith("clat"))
                ) {
                    continue
                }

                val isTun = lower.startsWith("tun")
                val isOverlayIface = isTun ||
                    lower.startsWith("wg") ||
                    lower.startsWith("zt") ||
                    lower.startsWith("tailscale")

                val validIps = mutableListOf<InetAddress>()
                for (addr in iface.inetAddresses.toList()) {
                    if (addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) continue
                    if (lanOnlyNetFilter && !isOverlayIface && addr !is Inet4Address) continue
                    val host = addr.hostAddress?.substringBefore('%') ?: ""
                    if (addr is Inet4Address && isClashFakeIpv4(host)) {
                        continue
                    }
                    if (isTun) {
                        val isTs = isTailscaleIpv4(host) || isTailscaleIpv6(host)
                        if (isTs && dropTailscaleTunForTurn) continue
                        val accept = isTs || allowAllOverlayTun
                        if (!accept) continue
                    } else if (dropTailscaleTunForTurn && (isTailscaleIpv4(host) || isTailscaleIpv6(host))) {
                        continue
                    }
                    validIps.add(addr)
                }
                if (validIps.isEmpty()) continue

                val connType = when {
                    isOverlayIface || lower.startsWith("eth") || lower.startsWith("rndis") || lower.startsWith("usb") ->
                        NetworkChangeDetector.ConnectionType.CONNECTION_ETHERNET
                    lower.startsWith("rmnet") || lower.startsWith("ccmni") ->
                        NetworkChangeDetector.ConnectionType.CONNECTION_5G
                    else ->
                        NetworkChangeDetector.ConnectionType.CONNECTION_WIFI
                }
                val ipArr = validIps.map { NetworkChangeDetector.IPAddress(it.address) }.toTypedArray()
                val handle = handleCounter++
                list.add(
                    NetworkChangeDetector.NetworkInformation(
                        name,
                        connType,
                        NetworkChangeDetector.ConnectionType.CONNECTION_NONE,
                        handle,
                        ipArr,
                        NetworkChangeDetector.NetworkSlice.NO_SLICE
                    )
                )
                Log.i("AirDeskNet", "iface=$name type=$connType handle=$handle ips=${validIps.map { it.hostAddress }}")
            }
        } catch (e: Exception) {
            Log.w("AirDeskNet", "enumerateOsNetworkInterfaces failed: ${e.message}")
        }
        return list
    }

    private fun isSoftwareDecoder(info: MediaCodecInfo): Boolean {
        val nameLower = info.name.lowercase()
        if (nameLower.startsWith("c2.android.") || nameLower.startsWith("omx.google.")) {
            return true
        }
        if (nameLower.contains(".sw.") || nameLower.contains("ffmpeg") || nameLower.contains("avcodec")) {
            return true
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (info.isSoftwareOnly) return true
        }
        return false
    }

    private var machVideoDecoder: MachVideoDecoder? = null

    private fun queryVideoDecoderCapabilities(): Map<String, Any> {
        var hevcHw = false
        var av1Hw = false
        var h264Hw = false
        var hevcMain10Hw = false
        var av1Main10Hw = false
        var lowLatencyHw = false
        val hevc444Hw = false
        var maxFps = 60
        var maxBitrateKbps = 60000
        try {
            val codecList = MediaCodecList(MediaCodecList.REGULAR_CODECS)
            for (info in codecList.codecInfos) {
                if (info.isEncoder) continue
                if (isSoftwareDecoder(info)) continue
                for (mime in info.supportedTypes) {
                    val m = mime.lowercase()
                    val isTarget =
                        m == "video/hevc" || m == "video/av01" || m == "video/avc"
                    if (!isTarget) continue
                    if (m == "video/hevc") hevcHw = true
                    if (m == "video/av01") av1Hw = true
                    if (m == "video/avc") h264Hw = true
                    try {
                        val codecCaps = info.getCapabilitiesForType(mime)
                        if (codecCaps != null) {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                                codecCaps.isFeatureSupported(MediaCodecInfo.CodecCapabilities.FEATURE_LowLatency)
                            ) {
                                lowLatencyHw = true
                            }
                            for (pl in codecCaps.profileLevels) {
                                if (m == "video/hevc" &&
                                    pl.profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10
                                ) {
                                    hevcMain10Hw = true
                                }
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                                    m == "video/av01" &&
                                    pl.profile == MediaCodecInfo.CodecProfileLevel.AV1ProfileMain10
                                ) {
                                    av1Main10Hw = true
                                }
                            }
                            val caps = codecCaps.videoCapabilities
                            if (caps != null) {
                                val upperFps = caps.supportedFrameRates.upper
                                if (upperFps > maxFps) maxFps = upperFps.coerceAtMost(120)
                                val upperBps = caps.bitrateRange.upper
                                val kbps = (upperBps / 1000).coerceIn(20000, 120000)
                                if (kbps > maxBitrateKbps) maxBitrateKbps = kbps
                            }
                        }
                    } catch (_: Exception) {
                    }
                }
            }
        } catch (e: Exception) {
            Log.w("AirDesk", "queryVideoDecoderCapabilities failed: ${e.message}")
        }
        return mapOf(
            "hevcHw" to hevcHw,
            "av1Hw" to av1Hw,
            "h264Hw" to h264Hw,
            "hevcMain10Hw" to hevcMain10Hw,
            "av1Main10Hw" to av1Main10Hw,
            "lowLatencyHw" to lowLatencyHw,
            "hevc444Hw" to hevc444Hw,
            "maxFps" to maxFps,
            "maxBitrateKbps" to maxBitrateKbps
        )
    }

    private fun queryIsOnCellularNetwork(): Boolean {
        return try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return false
            val activeNet = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(activeNet) ?: return false
            val hasCell = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
            val hasWifiOrEth =
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            hasCell && !hasWifiOrEth
        } catch (_: Exception) {
            false
        }
    }

    private fun queryOverlayNetworkInfo(): Map<String, Any?> {
        var tailscaleIp: String? = null
        val overlayIps = mutableListOf<String>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            if (interfaces != null) {
                for (iface in interfaces.toList()) {
                    if (!iface.isUp || iface.isLoopback) continue
                    val lower = (iface.name ?: "").lowercase()
                    val isKnownOverlayIface = lower.startsWith("zt") ||
                        lower.startsWith("wg") ||
                        lower.startsWith("tailscale")
                    for (addr in iface.inetAddresses.toList()) {
                        if (addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isMulticastAddress) continue
                        val host = addr.hostAddress?.substringBefore('%') ?: continue
                        if (addr is Inet4Address && isClashFakeIpv4(host)) continue
                        if (isTailscaleIpv4(host)) {
                            if (tailscaleIp == null) tailscaleIp = host
                            if (!overlayIps.contains(host)) overlayIps.add(host)
                        } else if (isTailscaleIpv6(host) || isKnownOverlayIface) {
                            if (!overlayIps.contains(host)) overlayIps.add(host)
                        }
                    }
                }
            }
        } catch (e: Exception) {
            Log.w("AirDeskNet", "queryOverlayNetworkInfo failed: ${e.message}")
        }
        return mapOf(
            "hasTailscale" to (tailscaleIp != null),
            "tailscaleIp" to tailscaleIp,
            "overlayIps" to overlayIps
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_MUSIC
        handleIncomingIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        isActivityResumed = true
        MobileAgentPromptController.setAppForeground(this, true)
    }

    override fun onPause() {
        isActivityResumed = false
        MobileAgentPromptController.setAppForeground(this, false)
        super.onPause()
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean) {
        super.onMultiWindowModeChanged(isInMultiWindowMode)
        if (!isInMultiWindowMode && inStreamFullscreen && isActivityResumed && !isFinishing && !isDestroyed) {
            enterFullscreenMode(activeStreamOrientation)
        }
        applyPointerCaptureState()
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        AirDeskAccessibilityService.instance?.invalidateUiTreeCache()
        MobileAgentPromptController.reclampOverlays(this)
        applyPointerCaptureState()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        // Android's ConnectivityManager.getAllNetworks() omits SoftAP/hotspot interfaces (wlan2/ap0)
        // and VPNs interfere with NetworkMonitor binding. Enumerate real OS interfaces directly so
        // libwebrtc sees wlan2 / ap0 / wlan0 without ConnectivityManager filtering.
        NetworkMonitor.getInstance().setNetworkChangeDetectorFactory(
            object : NetworkChangeDetectorFactory {
                override fun create(
                    observer: NetworkChangeDetector.Observer,
                    context: Context
                ): NetworkChangeDetector {
                    return object : NetworkChangeDetector {
                        override fun getCurrentConnectionType(): NetworkChangeDetector.ConnectionType =
                            NetworkChangeDetector.ConnectionType.CONNECTION_WIFI

                        override fun supportNetworkCallback(): Boolean = false

                        override fun getActiveNetworkList(): MutableList<NetworkChangeDetector.NetworkInformation> =
                            enumerateOsNetworkInterfaces()

                        override fun destroy() {}
                    }
                }
            }
        )
        super.configureFlutterEngine(flutterEngine)
        fileIoExecutor.execute {
            try {
                cacheDir.listFiles()?.forEach { f ->
                    if (f.isFile && f.name.startsWith("airdesk_upload_")) {
                        f.delete()
                    }
                }
                clearClipboardImageCacheSync()
            } catch (_: Exception) {}
        }

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, INTENT_EVENT_CHANNEL)
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    intentEventSink = events
                    val pending = pendingAppIntentPayload
                    if (pending != null && events != null) {
                        pendingAppIntentPayload = null
                        events.success(pending)
                    }
                }

                override fun onCancel(arguments: Any?) {
                    intentEventSink = null
                }
            })

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, EVENT_CHANNEL)
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    eventSink = events
                }

                override fun onCancel(arguments: Any?) {
                    eventSink = null
                }
            })

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, MOBILE_AGENT_EVENT_CHANNEL)
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    MobileAgentEventBus.attach(events)
                }

                override fun onCancel(arguments: Any?) {
                    MobileAgentEventBus.attach(null)
                }
            })

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, METHOD_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "getDeviceModel" -> {
                        val brand = Build.MANUFACTURER?.trim() ?: ""
                        val model = Build.MODEL?.trim() ?: "Android"
                        val label = if (model.lowercase().startsWith(brand.lowercase())) {
                            model
                        } else {
                            "$brand $model".trim()
                        }
                        result.success(label)
                    }
                    "enterStreamFullscreen" -> {
                        val orientation = call.argument<String>("orientation") ?: "landscape"
                        runOnUiThread { enterFullscreenMode(orientation) }
                        result.success(true)
                    }
                    "setStreamOrientation" -> {
                        val orientation = call.argument<String>("orientation") ?: "landscape"
                        runOnUiThread { applyStreamOrientation(orientation) }
                        result.success(true)
                    }
                    "exitStreamFullscreen" -> {
                        runOnUiThread { exitFullscreenMode() }
                        result.success(true)
                    }
                    "setLowLatencyLocks" -> {
                        val enabled = call.argument<Boolean>("enabled") ?: false
                        setLowLatencyLocks(enabled)
                        result.success(true)
                    }
                    "ensureMediaAudioMode" -> {
                        runOnUiThread { ensureMediaAudioMode() }
                        result.success(true)
                    }
                    "setCaptureExternalInput" -> {
                        captureExternalInput = call.argument<Boolean>("enabled") ?: false
                        runOnUiThread { applyPointerCaptureState() }
                        result.success(true)
                    }
                    "setPointerCapture" -> {
                        pointerCaptureEnabled = call.argument<Boolean>("enabled") ?: false
                        runOnUiThread { applyPointerCaptureState() }
                        result.success(true)
                    }
                    "enterPipMode" -> {
                        val w = (call.argument<Int>("width") ?: 16).coerceAtLeast(1)
                        val h = (call.argument<Int>("height") ?: 9).coerceAtLeast(1)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            try {
                                val params = PictureInPictureParams.Builder()
                                    .setAspectRatio(Rational(w, h))
                                    .build()
                                val ok = enterPictureInPictureMode(params)
                                result.success(ok)
                            } catch (_: Exception) {
                                result.success(false)
                            }
                        } else {
                            result.success(false)
                        }
                    }
                    "isIgnoringBatteryOptimizations" -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                            result.success(pm.isIgnoringBatteryOptimizations(packageName))
                        } else {
                            result.success(true)
                        }
                    }
                    "requestIgnoreBatteryOptimizations" -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            try {
                                val intent = Intent(
                                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    Uri.parse("package:$packageName")
                                )
                                startActivity(intent)
                            } catch (_: Exception) {
                            }
                        }
                        result.success(true)
                    }
                    "setAllowOverlayTun" -> {
                        allowAllOverlayTun = call.argument<Boolean>("enabled") ?: false
                        result.success(true)
                    }
                    "setLanOnlyNetFilter" -> {
                        lanOnlyNetFilter = call.argument<Boolean>("enabled") ?: false
                        result.success(true)
                    }
                    "setNetworkFilterMode" -> {
                        dropTailscaleTunForTurn = call.argument<Boolean>("dropTailscaleTunForTurn") ?: false
                        result.success(true)
                    }
                    "sendWakeOnLan" -> {
                        val mac = call.argument<String>("macAddress") ?: ""
                        val port = call.argument<Int>("port") ?: 9
                        sendWakeOnLanAsync(mac, port, result)
                    }
                    "writeClipboardImagePng" -> {
                        val bytes = call.argument<ByteArray>("bytes")
                        if (bytes == null || bytes.isEmpty()) {
                            result.success(mapOf("ok" to false, "error" to "Empty PNG bytes"))
                        } else {
                            writeClipboardImagePngAsync(bytes, result)
                        }
                    }
                    "readClipboardImagePng" -> {
                        readClipboardImagePngAsync(result)
                    }
                    "clearClipboardImageCache" -> {
                        fileIoExecutor.execute { clearClipboardImageCacheSync() }
                        result.success(true)
                    }
                    "pickImageForClipboard" -> {
                        if (pendingClipImagePickResult != null) {
                            result.error("BUSY", "Image picker already open", null)
                            return@setMethodCallHandler
                        }
                        pendingClipImagePickResult = result
                        try {
                            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                                addCategory(Intent.CATEGORY_OPENABLE)
                                type = "image/*"
                            }
                            @Suppress("DEPRECATION")
                            startActivityForResult(intent, REQ_PICK_CLIP_IMAGE)
                        } catch (e: Exception) {
                            pendingClipImagePickResult = null
                            result.error("PICK_FAILED", e.message, null)
                        }
                    }
                    "consumePendingAppIntent" -> {
                        val pending = pendingAppIntentPayload
                        pendingAppIntentPayload = null
                        result.success(pending)
                    }
                    "getOverlayNetworkInfo" -> {
                        result.success(queryOverlayNetworkInfo())
                    }
                    "getVideoDecoderCapabilities" -> {
                        result.success(queryVideoDecoderCapabilities())
                    }
                    "machDecoderStart" -> {
                        val codec = call.argument<String>("codec") ?: "hevc"
                        val width = call.argument<Int>("width") ?: 1920
                        val height = call.argument<Int>("height") ?: 1080
                        if (machVideoDecoder == null) {
                            machVideoDecoder = MachVideoDecoder(flutterEngine.renderer) { evt ->
                                runOnUiThread { dispatchAppIntent(evt) }
                            }.also { it.attachBinaryChannel(flutterEngine.dartExecutor.binaryMessenger) }
                        }
                        val texId = machVideoDecoder!!.start(codec, width, height)
                        result.success(texId)
                    }
                    "machDecoderStop" -> {
                        machVideoDecoder?.stop()
                        result.success(true)
                    }
                    "machDecoderFlush" -> {
                        machVideoDecoder?.flush()
                        result.success(true)
                    }
                    "machDecoderGetStats" -> {
                        result.success(machVideoDecoder?.getStats() ?: mapOf("running" to false))
                    }
                    "isOnCellularNetwork" -> {
                        result.success(queryIsOnCellularNetwork())
                    }
                    "pickFileForTransfer" -> {
                        if (pendingFilePickResult != null) {
                            result.error("BUSY", "File picker already open", null)
                            return@setMethodCallHandler
                        }
                        pendingFilePickResult = result
                        try {
                            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                                addCategory(Intent.CATEGORY_OPENABLE)
                                type = "*/*"
                            }
                            @Suppress("DEPRECATION")
                            startActivityForResult(intent, REQ_PICK_FILE)
                        } catch (e: Exception) {
                            pendingFilePickResult = null
                            result.error("PICK_FAILED", e.message, null)
                        }
                    }
                    "saveFileToDownloads" -> {
                        val tempPath = call.argument<String>("tempPath") ?: ""
                        val fileName = call.argument<String>("fileName") ?: "airdesk-file.bin"
                        val mimeType = call.argument<String>("mimeType") ?: "application/octet-stream"
                        saveTempFileToDownloadsAsync(tempPath, fileName, mimeType, result)
                    }
                    "scanQrCode" -> {
                        if (pendingQrScanResult != null) {
                            result.error("BUSY", "QR scanner already open", null)
                            return@setMethodCallHandler
                        }
                        pendingQrScanResult = result
                        try {
                            val intent = Intent(this@MainActivity, QrScanActivity::class.java)
                            @Suppress("DEPRECATION")
                            startActivityForResult(intent, REQ_SCAN_QR)
                        } catch (e: Exception) {
                            pendingQrScanResult = null
                            result.error("SCAN_FAILED", e.message, null)
                        }
                    }
                    "mobileAgentGetCapabilities" -> {
                        val a11yActive = AirDeskAccessibilityService.instance != null
                        val screenCapReady = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && a11yActive) ||
                            MobileScreenCaptureHelper.isReady()
                        val overlayOk = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(this@MainActivity)
                        val notifOk = NotificationManagerCompat.from(this@MainActivity).areNotificationsEnabled()
                        val (sandboxDir, sandboxScope) = mobileAgentSandbox.resolveSandboxInfo()
                        result.success(
                            mapOf(
                                "appSandbox" to true,
                                "sandboxRoot" to sandboxDir.absolutePath,
                                "sandboxScope" to sandboxScope,
                                "accessibility" to a11yActive,
                                "screenCapture" to screenCapReady,
                                "overlayPermission" to overlayOk,
                                "notificationsEnabled" to notifOk,
                                "sdkInt" to Build.VERSION.SDK_INT,
                                "shizuku" to false
                            )
                        )
                    }
                    "mobileAgentExecuteTool" -> {
                        val tool = call.argument<String>("tool") ?: ""
                        @Suppress("UNCHECKED_CAST")
                        val args = call.argument<Map<String, Any?>>("args") ?: emptyMap()
                        executeMobileAgentTool(tool, args, result)
                    }
                    "mobileAgentOpenAccessibilitySettings" -> {
                        try {
                            val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            startActivity(intent)
                        } catch (_: Exception) {}
                        result.success(true)
                    }
                    "mobileAgentOpenOverlaySettings" -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            try {
                                val intent = Intent(
                                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                    Uri.parse("package:$packageName")
                                ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                                startActivity(intent)
                            } catch (_: Exception) {}
                        }
                        result.success(true)
                    }
                    "mobileAgentRequestNotificationPermission" -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            val granted = ContextCompat.checkSelfPermission(
                                this@MainActivity,
                                Manifest.permission.POST_NOTIFICATIONS
                            ) == PackageManager.PERMISSION_GRANTED
                            if (granted) {
                                result.success(true)
                            } else if (pendingNotifPermResult != null) {
                                result.success(false)
                            } else {
                                pendingNotifPermResult = result
                                ActivityCompat.requestPermissions(
                                    this@MainActivity,
                                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                                    REQ_POST_NOTIFICATIONS
                                )
                            }
                        } else {
                            result.success(NotificationManagerCompat.from(this@MainActivity).areNotificationsEnabled())
                        }
                    }
                    "mobileAgentOpenNotificationSettings" -> {
                        try {
                            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                                    putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                }
                            } else {
                                Intent(
                                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                    Uri.parse("package:$packageName")
                                ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                            }
                            startActivity(intent)
                        } catch (_: Exception) {}
                        result.success(true)
                    }
                    "mobileAgentOpenAppDetailsSettings" -> {
                        try {
                            val intent = Intent(
                                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.parse("package:$packageName")
                            ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                            startActivity(intent)
                        } catch (_: Exception) {}
                        result.success(true)
                    }
                    "mobileAgentSetInAppApprovalHostActive" -> {
                        inAppApprovalHostActive = call.argument<Boolean>("active") == true
                        result.success(true)
                    }
                    "mobileAgentRequestMediaProjection" -> {
                        if (MobileScreenCaptureHelper.isReady()) {
                            result.success(true)
                            return@setMethodCallHandler
                        }
                        if (pendingMediaProjectionResult != null) {
                            result.success(false)
                            return@setMethodCallHandler
                        }
                        val mgr = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
                        if (mgr == null) {
                            result.success(false)
                            return@setMethodCallHandler
                        }
                        pendingMediaProjectionResult = result
                        try {
                            @Suppress("DEPRECATION")
                            startActivityForResult(mgr.createScreenCaptureIntent(), REQ_MEDIA_PROJECTION)
                        } catch (_: Exception) {
                            pendingMediaProjectionResult = null
                            result.success(false)
                        }
                    }
                    "mobileAgentSetForegroundService" -> {
                        val active = call.argument<Boolean>("active") == true
                        val statusText = call.argument<String>("statusText") ?: "AirDesk 反向 AI 通道运行中"
                        if (active) {
                            MobileAgentForegroundService.start(
                                this@MainActivity,
                                statusText,
                                withMediaProjection = MobileScreenCaptureHelper.isReady()
                            )
                        } else {
                            MobileAgentForegroundService.stop(this@MainActivity)
                        }
                        result.success(true)
                    }
                    "mobileAgentShowConfirmPrompt" -> {
                        val confirmId = call.argument<String>("confirmId") ?: ""
                        val tool = call.argument<String>("tool") ?: ""
                        val summary = call.argument<String>("summary") ?: ""
                        val detail = call.argument<String>("detail") ?: ""
                        val timeoutMs = call.argument<Int>("timeoutMs") ?: 25000
                        // P1-13: Always post heads-up notification; only suppress the native
                        // overlay card when the stage is actively resumed, focused, and uncovered.
                        val useInAppOnly = isActivityResumed && windowHasFocus && inAppApprovalHostActive
                        if (confirmId.isNotEmpty()) {
                            MobileAgentPromptController.showConfirmPrompt(
                                this@MainActivity,
                                confirmId,
                                tool,
                                summary,
                                detail,
                                timeoutMs,
                                suppressOverlayCard = useInAppOnly
                            )
                        }
                        result.success(true)
                    }
                    "mobileAgentDismissConfirmPrompt" -> {
                        val confirmId = call.argument<String>("confirmId") ?: ""
                        if (confirmId.isNotEmpty()) {
                            MobileAgentPromptController.dismissPrompt(this@MainActivity, confirmId)
                        }
                        result.success(true)
                    }
                    "mobileAgentSetFloatingPill" -> {
                        val visible = call.argument<Boolean>("visible") == true
                        val statusText = call.argument<String>("statusText") ?: "AI 运行中"
                        val paused = call.argument<Boolean>("paused") == true
                        MobileAgentPromptController.updateFloatingPill(
                            this@MainActivity, visible, statusText, paused
                        )
                        result.success(true)
                    }
                    else -> result.notImplemented()
                }
            }
    }

    private fun applyStreamOrientation(mode: String) {
        activeStreamOrientation = mode
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInMultiWindowMode) {
            return
        }
        requestedOrientation = when (mode.lowercase()) {
            "portrait" -> ActivityInfo.SCREEN_ORIENTATION_USER_PORTRAIT
            "auto" -> ActivityInfo.SCREEN_ORIENTATION_USER
            else -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
    }

    private fun enterFullscreenMode(orientation: String = "landscape") {
        inStreamFullscreen = true
        activeStreamOrientation = orientation
        val inMultiWindow = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInMultiWindowMode
        if (!inMultiWindow) {
            applyStreamOrientation(orientation)
            WindowCompat.setDecorFitsSystemWindows(window, false)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val lp = window.attributes
                lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                window.attributes = lp
            }
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun exitFullscreenMode() {
        inStreamFullscreen = false
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.show(WindowInsetsCompat.Type.systemBars())
    }

    private fun ensureMediaAudioMode() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (am != null) {
                am.mode = AudioManager.MODE_NORMAL
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = false
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    try {
                        am.clearCommunicationDevice()
                    } catch (_: Exception) {}
                }
            }
        } catch (e: Exception) {
            Log.w("AirDeskAudio", "ensureMediaAudioMode failed: ${e.message}")
        }
        volumeControlStream = AudioManager.STREAM_MUSIC
    }

    private fun setLowLatencyLocks(enabled: Boolean) {
        if (enabled) {
            lowLatencyLocksActive = true
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                if (wm != null) {
                    val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                    } else {
                        @Suppress("DEPRECATION")
                        WifiManager.WIFI_MODE_FULL_HIGH_PERF
                    }
                    wifiLock = wm.createWifiLock(mode, "AirDesk:LowLatencyWifi").apply {
                        setReferenceCounted(false)
                        if (!isHeld) acquire()
                    }
                }
            } else if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }

            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AirDesk:StreamWake").apply {
                        setReferenceCounted(false)
                        if (!isHeld) acquire(WAKE_LOCK_TIMEOUT_MS)
                    }
                }
            } else if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS)
            }
            wakeLockHandler.removeCallbacks(wakeLockRefreshRunnable)
            wakeLockHandler.postDelayed(wakeLockRefreshRunnable, WAKE_LOCK_REFRESH_INTERVAL_MS)
        } else {
            lowLatencyLocksActive = false
            wakeLockHandler.removeCallbacks(wakeLockRefreshRunnable)
            try {
                if (wifiLock?.isHeld == true) wifiLock?.release()
            } catch (_: Exception) {}
            try {
                if (wakeLock?.isHeld == true) wakeLock?.release()
            } catch (_: Exception) {}
        }
    }

    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_PICK_CLIP_IMAGE) {
            val cb = pendingClipImagePickResult
            pendingClipImagePickResult = null
            if (cb == null) return
            val uri = data?.data
            if (resultCode != Activity.RESULT_OK || uri == null) {
                cb.success(null)
                return
            }
            fileIoExecutor.execute {
                val pngBytes = decodeUriToPngBytes(uri)
                runOnUiThread {
                    if (pngBytes != null) {
                        cb.success(pngBytes)
                    } else {
                        cb.error("IMAGE_DECODE_FAILED", "无法读取图片或图片超过 8MB 上限", null)
                    }
                }
            }
            return
        }
        if (requestCode == REQ_SCAN_QR) {
            val cb = pendingQrScanResult
            pendingQrScanResult = null
            if (cb == null) return
            if (resultCode == Activity.RESULT_OK) {
                cb.success(data?.getStringExtra(QrScanActivity.EXTRA_QR_TEXT))
            } else {
                cb.success(null)
            }
            return
        }
        if (requestCode == REQ_PICK_FILE) {
            val cb = pendingFilePickResult
            pendingFilePickResult = null
            if (cb == null) return
            val uri = data?.data
            if (resultCode != Activity.RESULT_OK || uri == null) {
                cb.success(null)
                return
            }
            fileIoExecutor.execute {
                var outFile: File? = null
                try {
                    var displayName = "airdesk-file.bin"
                    var declaredSize = -1L
                    contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (nameIdx >= 0) {
                                val rawName = cursor.getString(nameIdx)
                                if (!rawName.isNullOrBlank()) displayName = rawName
                            }
                            val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                            if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                                declaredSize = cursor.getLong(sizeIdx)
                            }
                        }
                    }
                    if (declaredSize > MAX_FILE_TRANSFER_BYTES) {
                        throw IllegalArgumentException("文件超过 500MB 上限")
                    }
                    val safeName = sanitizeLocalFileName(displayName)
                    val targetFile = File(cacheDir, "airdesk_upload_${System.currentTimeMillis()}_$safeName")
                    outFile = targetFile
                    var copiedBytes = 0L
                    contentResolver.openInputStream(uri)?.use { input ->
                        FileOutputStream(targetFile).use { output ->
                            val buf = ByteArray(16384)
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                copiedBytes += n
                                if (copiedBytes > MAX_FILE_TRANSFER_BYTES) {
                                    throw IllegalArgumentException("文件超过 500MB 上限")
                                }
                                output.write(buf, 0, n)
                            }
                            output.flush()
                        }
                    } ?: throw IllegalStateException("Cannot open selected file")
                    val finalSize = if (copiedBytes > 0) copiedBytes else declaredSize.coerceAtLeast(0L)
                    val mime = contentResolver.getType(uri) ?: "application/octet-stream"
                    runOnUiThread {
                        cb.success(
                            mapOf(
                                "path" to targetFile.absolutePath,
                                "name" to safeName,
                                "size" to finalSize,
                                "mime" to mime
                            )
                        )
                    }
                } catch (e: Exception) {
                    try {
                        outFile?.let { if (it.exists()) it.delete() }
                    } catch (_: Exception) {}
                    runOnUiThread {
                        cb.error("COPY_FAILED", e.message ?: "Failed to read file", null)
                    }
                }
            }
            return
        }
        if (requestCode == REQ_MEDIA_PROJECTION) {
            val cb = pendingMediaProjectionResult
            pendingMediaProjectionResult = null
            if (cb == null) return
            if (resultCode == Activity.RESULT_OK && data != null) {
                // P1-14: Wait for FGS startForeground(..., MEDIA_PROJECTION) completion callback
                // instead of a racy 120ms fixed delay.
                MobileAgentForegroundService.startAndAwaitMediaProjectionReady(
                    this@MainActivity,
                    "AirDesk 反向 AI 截屏就绪"
                ) { fgsReady ->
                    val ok = if (fgsReady) {
                        MobileScreenCaptureHelper.startWithPermission(applicationContext, resultCode, data)
                    } else {
                        false
                    }
                    cb.success(ok)
                }
            } else {
                cb.success(false)
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        if (requestCode == REQ_POST_NOTIFICATIONS) {
            val cb = pendingNotifPermResult
            pendingNotifPermResult = null
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            cb?.success(granted)
            return
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    private fun executeMobileAgentTool(
        tool: String,
        args: Map<String, Any?>,
        result: MethodChannel.Result
    ) {
        when (tool) {
            "mobile_info" -> fileIoExecutor.execute {
                val res = mobileAgentSandbox.getDeviceInfo(isActivityResumed)
                runOnUiThread { result.success(res) }
            }
            "mobile_list_dir" -> fileIoExecutor.execute {
                val res = mobileAgentSandbox.listDir(args)
                runOnUiThread { result.success(res) }
            }
            "mobile_read_file" -> fileIoExecutor.execute {
                val res = mobileAgentSandbox.readFile(args)
                runOnUiThread { result.success(res) }
            }
            "mobile_write_file" -> fileIoExecutor.execute {
                val res = mobileAgentSandbox.writeFile(args)
                runOnUiThread { result.success(res) }
            }
            "mobile_clipboard_get" -> runOnUiThread {
                result.success(mobileAgentSandbox.clipboardGet(isActivityResumed))
            }
            "mobile_clipboard_set" -> runOnUiThread {
                result.success(mobileAgentSandbox.clipboardSet(args))
            }
            "mobile_open_url" -> runOnUiThread {
                result.success(mobileAgentSandbox.openUrl(args))
            }
            "mobile_notify" -> runOnUiThread {
                result.success(mobileAgentSandbox.postNotification(args))
            }
            "mobile_list_apps" -> fileIoExecutor.execute {
                val res = mobileAgentSandbox.listLaunchableApps(args)
                runOnUiThread { result.success(res) }
            }
            "mobile_launch_app" -> runOnUiThread {
                result.success(mobileAgentSandbox.launchApp(args))
            }
            "mobile_ui_tree" -> {
                val svc = AirDeskAccessibilityService.instance
                if (svc == null) {
                    result.success(mapOf("ok" to false, "code" to "ERR_TIER_DISABLED", "error" to "AccessibilityService is not enabled"))
                } else {
                    result.success(svc.captureUiTree(args))
                }
            }
            "mobile_screenshot" -> {
                val svc = AirDeskAccessibilityService.instance
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && svc != null) {
                    svc.captureScreenshotApi30(args) { res ->
                        runOnUiThread { result.success(res) }
                    }
                } else if (MobileScreenCaptureHelper.isReady()) {
                    fileIoExecutor.execute {
                        val res = MobileScreenCaptureHelper.captureSingleFrame(args)
                        runOnUiThread { result.success(res) }
                    }
                } else {
                    result.success(mapOf("ok" to false, "code" to "ERR_TIER_DISABLED", "error" to "Screenshot requires AccessibilityService (Android 11+) or MediaProjection permission"))
                }
            }
            "mobile_tap" -> {
                val svc = AirDeskAccessibilityService.instance
                if (svc == null) {
                    result.success(mapOf("ok" to false, "code" to "ERR_TIER_DISABLED", "error" to "AccessibilityService is not enabled"))
                } else {
                    svc.performTap(args) { res -> runOnUiThread { result.success(res) } }
                }
            }
            "mobile_swipe" -> {
                val svc = AirDeskAccessibilityService.instance
                if (svc == null) {
                    result.success(mapOf("ok" to false, "code" to "ERR_TIER_DISABLED", "error" to "AccessibilityService is not enabled"))
                } else {
                    svc.performSwipe(args) { res -> runOnUiThread { result.success(res) } }
                }
            }
            "mobile_input_text" -> {
                val svc = AirDeskAccessibilityService.instance
                if (svc == null) {
                    result.success(mapOf("ok" to false, "code" to "ERR_TIER_DISABLED", "error" to "AccessibilityService is not enabled"))
                } else {
                    result.success(svc.performInputText(args))
                }
            }
            "mobile_key" -> {
                val svc = AirDeskAccessibilityService.instance
                if (svc == null) {
                    result.success(mapOf("ok" to false, "code" to "ERR_TIER_DISABLED", "error" to "AccessibilityService is not enabled"))
                } else {
                    result.success(svc.performNavKey(args))
                }
            }
            else -> result.success(mapOf("ok" to false, "code" to "UNKNOWN_TOOL", "error" to "Unsupported tool: $tool"))
        }
    }

    private fun sanitizeLocalFileName(name: String): String {
        val cleaned = name
            .replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1f]"), "_")
            .trimStart('.')
            .trim()
        val limited = if (cleaned.length > 160) cleaned.substring(0, 160) else cleaned
        return limited.ifEmpty { "airdesk-file.bin" }
    }

    private fun saveTempFileToDownloadsAsync(
        tempPath: String,
        rawName: String,
        mimeType: String,
        result: MethodChannel.Result
    ) {
        fileIoExecutor.execute {
            val src = File(tempPath)
            if (!src.exists()) {
                runOnUiThread {
                    result.success(mapOf("ok" to false, "error" to "Temp file missing"))
                }
                return@execute
            }
            val safeName = sanitizeLocalFileName(rawName)
            val effectiveMime = mimeType.ifBlank { "application/octet-stream" }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, effectiveMime)
                        put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/AirDesk")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("MediaStore insert returned null")
                    try {
                        contentResolver.openOutputStream(uri)?.use { out ->
                            FileInputStream(src).use { inp ->
                                val buf = ByteArray(16384)
                                while (true) {
                                    val n = inp.read(buf)
                                    if (n <= 0) break
                                    out.write(buf, 0, n)
                                }
                                out.flush()
                            }
                        } ?: throw IllegalStateException("Failed to open MediaStore output stream")
                        val doneValues = ContentValues().apply {
                            put(MediaStore.Downloads.IS_PENDING, 0)
                        }
                        contentResolver.update(uri, doneValues, null, null)
                        var actualName = safeName
                        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                            ?.use { c ->
                                if (c.moveToFirst()) {
                                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                                    if (idx >= 0) {
                                        val qn = c.getString(idx)
                                        if (!qn.isNullOrBlank()) actualName = qn
                                    }
                                }
                            }
                        src.delete()
                        runOnUiThread {
                            result.success(
                                mapOf(
                                    "ok" to true,
                                    "savedName" to actualName,
                                    "displayPath" to "Download/AirDesk/$actualName"
                                )
                            )
                        }
                    } catch (inner: Exception) {
                        try {
                            contentResolver.delete(uri, null, null)
                        } catch (_: Exception) {}
                        throw inner
                    }
                } else {
                    @Suppress("DEPRECATION")
                    val downloadsDir = File(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                        "AirDesk"
                    )
                    if (!downloadsDir.exists()) downloadsDir.mkdirs()
                    var dest = File(downloadsDir, safeName)
                    var idx = 1
                    val dot = safeName.lastIndexOf('.')
                    val stem = if (dot > 0) safeName.substring(0, dot) else safeName
                    val ext = if (dot > 0) safeName.substring(dot) else ""
                    while (dest.exists()) {
                        dest = File(downloadsDir, "$stem ($idx)$ext")
                        idx++
                    }
                    FileInputStream(src).use { inp ->
                        FileOutputStream(dest).use { out ->
                            val buf = ByteArray(16384)
                            while (true) {
                                val n = inp.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                            }
                            out.flush()
                        }
                    }
                    src.delete()
                    runOnUiThread {
                        result.success(
                            mapOf(
                                "ok" to true,
                                "savedName" to dest.name,
                                "displayPath" to dest.absolutePath
                            )
                        )
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    result.success(mapOf("ok" to false, "error" to (e.message ?: "Save failed")))
                }
            }
        }
    }

    private fun clearClipboardImageCacheSync() {
        try {
            val clipDir = File(cacheDir, CLIP_CACHE_DIR_NAME)
            if (clipDir.exists()) {
                clipDir.listFiles()?.forEach { f ->
                    try {
                        if (f.isFile) f.delete()
                    } catch (_: Exception) {}
                }
            }
        } catch (_: Exception) {}
    }

    private fun isPngBytes(bytes: ByteArray): Boolean {
        if (bytes.size < 8) return false
        return bytes[0] == 0x89.toByte() &&
            bytes[1] == 0x50.toByte() &&
            bytes[2] == 0x4E.toByte() &&
            bytes[3] == 0x47.toByte() &&
            bytes[4] == 0x0D.toByte() &&
            bytes[5] == 0x0A.toByte() &&
            bytes[6] == 0x1A.toByte() &&
            bytes[7] == 0x0A.toByte()
    }

    private fun decodeUriToPngBytes(uri: Uri): ByteArray? {
        return try {
            val rawBytes = contentResolver.openInputStream(uri)?.use { input ->
                val baos = ByteArrayOutputStream()
                val buf = ByteArray(16384)
                var total = 0
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > MAX_CLIPBOARD_IMAGE_BYTES * 2) return null
                    baos.write(buf, 0, n)
                }
                baos.toByteArray()
            } ?: return null
            if (isPngBytes(rawBytes) && rawBytes.size <= MAX_CLIPBOARD_IMAGE_BYTES) {
                return rawBytes
            }
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, boundsOpts)
            val maxDim = maxOf(boundsOpts.outWidth, boundsOpts.outHeight)
            var sampleSize = 1
            if (maxDim > 2560) {
                var half = maxDim / 2
                while (half / sampleSize >= 2560) {
                    sampleSize *= 2
                }
            }
            val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
            val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts)
                ?: return null
            var working: Bitmap = decoded
            try {
                val curMax = maxOf(decoded.width, decoded.height)
                if (curMax > 2560) {
                    val scale = 2560.0 / curMax.toDouble()
                    val dstW = maxOf(1, (decoded.width * scale).toInt())
                    val dstH = maxOf(1, (decoded.height * scale).toInt())
                    working = Bitmap.createScaledBitmap(decoded, dstW, dstH, true)
                }
                val out = ByteArrayOutputStream()
                working.compress(Bitmap.CompressFormat.PNG, 100, out)
                val png = out.toByteArray()
                if (png.isNotEmpty() && png.size <= MAX_CLIPBOARD_IMAGE_BYTES && isPngBytes(png)) {
                    png
                } else {
                    null
                }
            } finally {
                if (working !== decoded && !working.isRecycled) {
                    working.recycle()
                }
                if (!decoded.isRecycled) {
                    decoded.recycle()
                }
            }
        } catch (e: Exception) {
            Log.w("AirDeskClip", "decodeUriToPngBytes failed: ${e.message}")
            null
        }
    }

    private fun writeClipboardImagePngAsync(bytes: ByteArray, result: MethodChannel.Result) {
        if (bytes.size > MAX_CLIPBOARD_IMAGE_BYTES || !isPngBytes(bytes)) {
            result.success(mapOf("ok" to false, "error" to "Invalid or oversized PNG"))
            return
        }
        fileIoExecutor.execute {
            try {
                val clipDir = File(cacheDir, CLIP_CACHE_DIR_NAME)
                if (!clipDir.exists()) clipDir.mkdirs()
                val outFile = File(clipDir, CLIP_CACHE_FILE_NAME)
                FileOutputStream(outFile, false).use { fos ->
                    fos.write(bytes)
                    fos.flush()
                }
                val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", outFile)
                runOnUiThread {
                    try {
                        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        if (cm == null) {
                            result.success(mapOf("ok" to false, "error" to "ClipboardManager unavailable"))
                            return@runOnUiThread
                        }
                        val clip = ClipData.newUri(contentResolver, "AirDesk Image", uri)
                        cm.setPrimaryClip(clip)
                        result.success(mapOf("ok" to true))
                    } catch (e: Exception) {
                        result.success(mapOf("ok" to false, "error" to (e.message ?: "Clipboard write failed")))
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    result.success(mapOf("ok" to false, "error" to (e.message ?: "Cache write failed")))
                }
            }
        }
    }

    private fun readClipboardImagePngAsync(result: MethodChannel.Result) {
        runOnUiThread {
            try {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                val clip = cm?.primaryClip
                if (clip == null || clip.itemCount == 0) {
                    result.success(null)
                    return@runOnUiThread
                }
                val uri = clip.getItemAt(0)?.uri
                if (uri == null) {
                    result.success(null)
                    return@runOnUiThread
                }
                val mime = contentResolver.getType(uri) ?: ""
                if (!mime.startsWith("image/")) {
                    result.success(null)
                    return@runOnUiThread
                }
                fileIoExecutor.execute {
                    val png = decodeUriToPngBytes(uri)
                    runOnUiThread { result.success(png) }
                }
            } catch (_: Exception) {
                result.success(null)
            }
        }
    }

    private fun findActiveWifiNetwork(): Network? {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val active = cm.activeNetwork
            if (active != null) {
                val caps = cm.getNetworkCapabilities(active)
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    return active
                }
            }
        }
        @Suppress("DEPRECATION")
        for (net in cm.allNetworks) {
            val caps = cm.getNetworkCapabilities(net) ?: continue
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                return net
            }
        }
        return null
    }

    private fun sendWakeOnLanAsync(rawMac: String, port: Int, result: MethodChannel.Result) {
        val clean = rawMac.trim().replace("-", ":").uppercase()
        if (!Regex("^([0-9A-F]{2}:){5}[0-9A-F]{2}$").matches(clean) ||
            clean == "00:00:00:00:00:00" ||
            clean == "FF:FF:FF:FF:FF:FF"
        ) {
            result.success(mapOf("ok" to false, "reason" to "invalid_mac", "error" to "无效的 MAC 地址"))
            return
        }
        val wifiNet = findActiveWifiNetwork()
        if (wifiNet == null) {
            result.success(mapOf("ok" to false, "reason" to "wifi_required", "error" to "请先连接局域网 Wi-Fi 再执行远程唤醒"))
            return
        }
        val macBytes = clean.split(":").map { it.toInt(16).toByte() }.toByteArray()
        val magic = ByteArray(102)
        for (i in 0 until 6) magic[i] = 0xFF.toByte()
        for (i in 0 until 16) {
            System.arraycopy(macBytes, 0, magic, 6 + i * 6, 6)
        }
        val targetPort = port.coerceIn(1, 65535)
        fileIoExecutor.execute {
            try {
                val targets = linkedSetOf<String>()
                try {
                    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                    val linkProps = cm?.getLinkProperties(wifiNet)
                    if (linkProps != null) {
                        for (la in linkProps.linkAddresses) {
                            val addr = la.address
                            val prefix = la.prefixLength
                            if (addr is Inet4Address && !addr.isLoopbackAddress && prefix in 1..31) {
                                val rawIp = addr.address
                                val ipInt = ((rawIp[0].toInt() and 0xFF) shl 24) or
                                    ((rawIp[1].toInt() and 0xFF) shl 16) or
                                    ((rawIp[2].toInt() and 0xFF) shl 8) or
                                    (rawIp[3].toInt() and 0xFF)
                                val mask = (-1 shl (32 - prefix))
                                val bcastInt = ipInt or mask.inv()
                                val bcastBytes = byteArrayOf(
                                    ((bcastInt ushr 24) and 0xFF).toByte(),
                                    ((bcastInt ushr 16) and 0xFF).toByte(),
                                    ((bcastInt ushr 8) and 0xFF).toByte(),
                                    (bcastInt and 0xFF).toByte()
                                )
                                val bcastHost = InetAddress.getByAddress(bcastBytes).hostAddress
                                if (!bcastHost.isNullOrBlank()) targets.add(bcastHost)
                            }
                        }
                    }
                } catch (_: Exception) {}
                try {
                    val ifaces = NetworkInterface.getNetworkInterfaces()
                    if (ifaces != null) {
                        for (iface in ifaces.toList()) {
                            if (!iface.isUp || iface.isLoopback) continue
                            val lower = (iface.name ?: "").lowercase()
                            if (!lower.startsWith("wlan") && !lower.startsWith("ap") && !lower.startsWith("eth")) continue
                            for (ia in iface.interfaceAddresses) {
                                val bcast = ia.broadcast
                                if (bcast is Inet4Address && !bcast.isLoopbackAddress) {
                                    val host = bcast.hostAddress
                                    if (!host.isNullOrBlank()) targets.add(host)
                                }
                            }
                        }
                    }
                } catch (_: Exception) {}
                targets.add("255.255.255.255")

                var sentCount = 0
                DatagramSocket().use { socket ->
                    socket.broadcast = true
                    wifiNet.bindSocket(socket)
                    for (round in 0 until 3) {
                        for (addrStr in targets) {
                            try {
                                val dest = InetAddress.getByName(addrStr)
                                socket.send(DatagramPacket(magic, magic.size, dest, targetPort))
                                sentCount += 1
                            } catch (e: Exception) {
                                Log.w("AirDeskWol", "send to $addrStr failed: ${e.message}")
                            }
                        }
                        if (round < 2) {
                            try {
                                Thread.sleep(80)
                            } catch (_: InterruptedException) {}
                        }
                    }
                }
                if (sentCount == 0) {
                    runOnUiThread {
                        result.success(
                            mapOf(
                                "ok" to false,
                                "reason" to "send_failed",
                                "error" to "未能通过当前 Wi-Fi 发送任何唤醒包"
                            )
                        )
                    }
                } else {
                    runOnUiThread {
                        result.success(
                            mapOf(
                                "ok" to true,
                                "macAddress" to clean,
                                "sentCount" to sentCount,
                                "targets" to targets.toList()
                            )
                        )
                    }
                }
            } catch (e: Exception) {
                runOnUiThread {
                    result.success(mapOf("ok" to false, "reason" to "send_failed", "error" to (e.message ?: "发送唤醒包失败")))
                }
            }
        }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        val action = intent.action ?: return
        if (action == Intent.ACTION_VIEW) {
            val dataStr = intent.dataString?.trim() ?: return
            if (dataStr.startsWith("airdesk-relay://")) {
                dispatchAppIntent(mapOf("kind" to "relay_token", "token" to dataStr))
            }
            return
        }
        if (action == Intent.ACTION_SEND && (intent.type?.startsWith("image/") == true)) {
            @Suppress("DEPRECATION")
            val uri: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            if (uri != null) {
                fileIoExecutor.execute {
                    val png = decodeUriToPngBytes(uri)
                    if (png != null) {
                        runOnUiThread {
                            dispatchAppIntent(mapOf("kind" to "shared_image_png", "bytes" to png))
                        }
                    }
                }
            }
        }
    }

    private fun dispatchAppIntent(payload: Map<String, Any?>) {
        val sink = intentEventSink
        if (sink != null) {
            sink.success(payload)
        } else {
            pendingAppIntentPayload = payload
        }
    }

    override fun onDestroy() {
        machVideoDecoder?.stop()
        machVideoDecoder = null
        clearClipboardImageCacheSync()
        fileIoExecutor.shutdownNow()
        setLowLatencyLocks(false)
        super.onDestroy()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (captureExternalInput && eventSink != null) {
            val isExternal = (event.source and InputDevice.SOURCE_KEYBOARD) == InputDevice.SOURCE_KEYBOARD &&
                event.deviceId > 0 &&
                event.device?.isVirtual == false
            // Intercept hardware Back/Escape/Tab/Win/Function keys and physical mouse secondary button
            if (event.keyCode == KeyEvent.KEYCODE_BACK &&
                (event.source and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE
            ) {
                val state = if (event.action == KeyEvent.ACTION_DOWN) "down" else "up"
                eventSink?.success(mapOf("t" to "m:btn", "button" to "right", "state" to state))
                return true
            }
            if (isExternal) {
                // P1-11: Tablet hardware-mouse escape hatch: Alt+Esc (or Meta+Esc)
                // releases Pointer Capture locally and notifies Flutter so _syncPointerCaptureWithUi
                // does not immediately re-lock before the user clicks MCP pill / drawer.
                if (event.action == KeyEvent.ACTION_DOWN &&
                    (event.keyCode == KeyEvent.KEYCODE_ESCAPE || event.keyCode == KeyEvent.KEYCODE_BACK) &&
                    (event.isAltPressed || event.isMetaPressed) &&
                    pointerCaptureEnabled
                ) {
                    pointerCaptureEnabled = false
                    applyPointerCaptureState()
                    eventSink?.success(mapOf("t" to "pointer_capture_released"))
                    return true
                }
                // Many tablet magnetic/Bluetooth keyboards map physical Esc to KEYCODE_BACK
                val code = if (event.keyCode == KeyEvent.KEYCODE_BACK) {
                    "Escape"
                } else {
                    mapKeyCodeToWebCode(event.keyCode)
                }
                if (code != null && (event.action == KeyEvent.ACTION_DOWN || event.action == KeyEvent.ACTION_UP)) {
                    if (event.repeatCount == 0 || event.action == KeyEvent.ACTION_DOWN) {
                        eventSink?.success(
                            mapOf(
                                "t" to if (event.action == KeyEvent.ACTION_DOWN) "k:down" else "k:up",
                                "code" to code
                            )
                        )
                    }
                    return true
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun releaseCapturedMouseButtons() {
        val prev = capturedMouseButtons
        if (prev == 0) return
        capturedMouseButtons = 0
        if ((prev and MotionEvent.BUTTON_PRIMARY) != 0) {
            eventSink?.success(mapOf("t" to "m:btn", "button" to "left", "state" to "up"))
        }
        if ((prev and MotionEvent.BUTTON_SECONDARY) != 0) {
            eventSink?.success(mapOf("t" to "m:btn", "button" to "right", "state" to "up"))
        }
        if ((prev and MotionEvent.BUTTON_BACK) != 0) {
            eventSink?.success(mapOf("t" to "m:btn", "button" to "x1", "state" to "up"))
        }
        if ((prev and MotionEvent.BUTTON_TERTIARY) != 0) {
            eventSink?.success(mapOf("t" to "m:btn", "button" to "middle", "state" to "up"))
        }
        if ((prev and MotionEvent.BUTTON_FORWARD) != 0) {
            eventSink?.success(mapOf("t" to "m:btn", "button" to "x2", "state" to "up"))
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        windowHasFocus = hasFocus
        if (!hasFocus) {
            releaseCapturedMouseButtons()
            if (captureExternalInput) {
                eventSink?.success(mapOf("t" to "k:release_all", "reason" to "window_focus_lost"))
            }
        }
        // P1-12: Release Pointer Capture on focus loss (e.g. split-screen sibling focus)
        // and re-acquire cleanly when AirDesk regains window focus.
        applyPointerCaptureState()
    }

    private fun applyPointerCaptureState() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val decor = window?.decorView ?: return
        if (captureExternalInput && pointerCaptureEnabled && windowHasFocus) {
            decor.isFocusable = true
            decor.isFocusableInTouchMode = true
            decor.setOnCapturedPointerListener { _, event ->
                handleCapturedPointerEvent(event)
            }
            decor.requestFocus()
            if (!decor.hasPointerCapture()) {
                decor.requestPointerCapture()
            }
        } else {
            releaseCapturedMouseButtons()
            decor.setOnCapturedPointerListener(null)
            if (decor.hasPointerCapture()) {
                decor.releasePointerCapture()
            }
        }
    }

    private fun handleCapturedPointerEvent(event: MotionEvent): Boolean {
        if (!captureExternalInput || eventSink == null) return false

        val buttons = event.buttonState
        // Re-audit #9: Mouse-only escape hatch (left + right + middle chord) releases Pointer Capture
        // without requiring a hardware keyboard so tablet mouse-only users can always reach MCP/drawer.
        val releaseChord = MotionEvent.BUTTON_PRIMARY or MotionEvent.BUTTON_SECONDARY or MotionEvent.BUTTON_TERTIARY
        if ((buttons and releaseChord) == releaseChord && pointerCaptureEnabled) {
            pointerCaptureEnabled = false
            applyPointerCaptureState()
            eventSink?.success(mapOf("t" to "pointer_capture_released"))
            return true
        }
        if (buttons != capturedMouseButtons) {
            val prev = capturedMouseButtons
            capturedMouseButtons = buttons

            val primaryNow = (buttons and MotionEvent.BUTTON_PRIMARY) != 0
            val primaryPrev = (prev and MotionEvent.BUTTON_PRIMARY) != 0
            if (primaryNow != primaryPrev) {
                eventSink?.success(
                    mapOf("t" to "m:btn", "button" to "left", "state" to if (primaryNow) "down" else "up")
                )
            }

            val secondaryNow = (buttons and MotionEvent.BUTTON_SECONDARY) != 0
            val secondaryPrev = (prev and MotionEvent.BUTTON_SECONDARY) != 0
            if (secondaryNow != secondaryPrev) {
                eventSink?.success(
                    mapOf("t" to "m:btn", "button" to "right", "state" to if (secondaryNow) "down" else "up")
                )
            }

            val backNow = (buttons and MotionEvent.BUTTON_BACK) != 0
            val backPrev = (prev and MotionEvent.BUTTON_BACK) != 0
            if (backNow != backPrev) {
                eventSink?.success(
                    mapOf("t" to "m:btn", "button" to "x1", "state" to if (backNow) "down" else "up")
                )
            }

            val middleNow = (buttons and MotionEvent.BUTTON_TERTIARY) != 0
            val middlePrev = (prev and MotionEvent.BUTTON_TERTIARY) != 0
            if (middleNow != middlePrev) {
                eventSink?.success(
                    mapOf("t" to "m:btn", "button" to "middle", "state" to if (middleNow) "down" else "up")
                )
            }

            val forwardNow = (buttons and MotionEvent.BUTTON_FORWARD) != 0
            val forwardPrev = (prev and MotionEvent.BUTTON_FORWARD) != 0
            if (forwardNow != forwardPrev) {
                eventSink?.success(
                    mapOf("t" to "m:btn", "button" to "x2", "state" to if (forwardNow) "down" else "up")
                )
            }
        }

        when (event.actionMasked) {
            MotionEvent.ACTION_MOVE -> {
                var dx = event.getAxisValue(MotionEvent.AXIS_X)
                var dy = event.getAxisValue(MotionEvent.AXIS_Y)
                if (dx == 0f && dy == 0f) {
                    dx = event.getAxisValue(MotionEvent.AXIS_RELATIVE_X)
                    dy = event.getAxisValue(MotionEvent.AXIS_RELATIVE_Y)
                }
                if (dx != 0f || dy != 0f) {
                    eventSink?.success(mapOf("t" to "m:rel", "dx" to dx.toDouble(), "dy" to dy.toDouble()))
                }
            }
            MotionEvent.ACTION_SCROLL -> {
                val vScroll = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
                val hScroll = event.getAxisValue(MotionEvent.AXIS_HSCROLL)
                if (vScroll != 0f || hScroll != 0f) {
                    eventSink?.success(
                        mapOf(
                            "t" to "m:whl",
                            "dx" to hScroll.toDouble(),
                            "dy" to (-vScroll).toDouble()
                        )
                    )
                }
            }
        }
        return true
    }

    override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean {
        if (captureExternalInput && eventSink != null) {
            val isMouse = (event.source and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE ||
                (event.source and InputDevice.SOURCE_MOUSE_RELATIVE) == InputDevice.SOURCE_MOUSE_RELATIVE
            if (isMouse && pointerCaptureEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val decor = window?.decorView
                if (decor != null && !decor.hasPointerCapture()) {
                    applyPointerCaptureState()
                }
            }
            if (isMouse && event.action == MotionEvent.ACTION_SCROLL) {
                val vScroll = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
                val hScroll = event.getAxisValue(MotionEvent.AXIS_HSCROLL)
                if (vScroll != 0f || hScroll != 0f) {
                    eventSink?.success(
                        mapOf(
                            "t" to "m:whl",
                            "dx" to hScroll.toDouble(),
                            "dy" to (-vScroll).toDouble()
                        )
                    )
                    return true
                }
            }
        }
        return super.dispatchGenericMotionEvent(event)
    }

    private fun mapKeyCodeToWebCode(keyCode: Int): String? {
        return when (keyCode) {
            KeyEvent.KEYCODE_ESCAPE -> "Escape"
            KeyEvent.KEYCODE_TAB -> "Tab"
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
            KeyEvent.KEYCODE_DEL -> "Backspace"
            KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
            KeyEvent.KEYCODE_SPACE -> "Space"
            KeyEvent.KEYCODE_CAPS_LOCK -> "CapsLock"
            KeyEvent.KEYCODE_INSERT -> "Insert"
            KeyEvent.KEYCODE_SYSRQ -> "PrintScreen"
            KeyEvent.KEYCODE_NUMPAD_ADD -> "NumpadAdd"
            KeyEvent.KEYCODE_NUMPAD_SUBTRACT -> "NumpadSubtract"
            KeyEvent.KEYCODE_NUMPAD_MULTIPLY -> "NumpadMultiply"
            KeyEvent.KEYCODE_NUMPAD_DIVIDE -> "NumpadDivide"
            KeyEvent.KEYCODE_NUMPAD_DOT -> "NumpadDecimal"
            in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> {
                val d = keyCode - KeyEvent.KEYCODE_NUMPAD_0
                "Numpad$d"
            }
            KeyEvent.KEYCODE_CTRL_LEFT -> "ControlLeft"
            KeyEvent.KEYCODE_CTRL_RIGHT -> "ControlRight"
            KeyEvent.KEYCODE_ALT_LEFT -> "AltLeft"
            KeyEvent.KEYCODE_ALT_RIGHT -> "AltRight"
            KeyEvent.KEYCODE_SHIFT_LEFT -> "ShiftLeft"
            KeyEvent.KEYCODE_SHIFT_RIGHT -> "ShiftRight"
            KeyEvent.KEYCODE_META_LEFT -> "MetaLeft"
            KeyEvent.KEYCODE_META_RIGHT -> "MetaRight"
            KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
            KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
            KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
            KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
            KeyEvent.KEYCODE_HOME -> "Home"
            KeyEvent.KEYCODE_MOVE_END -> "End"
            KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
            KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
            KeyEvent.KEYCODE_MINUS -> "Minus"
            KeyEvent.KEYCODE_EQUALS -> "Equal"
            KeyEvent.KEYCODE_LEFT_BRACKET -> "BracketLeft"
            KeyEvent.KEYCODE_RIGHT_BRACKET -> "BracketRight"
            KeyEvent.KEYCODE_BACKSLASH -> "Backslash"
            KeyEvent.KEYCODE_SEMICOLON -> "Semicolon"
            KeyEvent.KEYCODE_APOSTROPHE -> "Quote"
            KeyEvent.KEYCODE_COMMA -> "Comma"
            KeyEvent.KEYCODE_PERIOD -> "Period"
            KeyEvent.KEYCODE_SLASH -> "Slash"
            KeyEvent.KEYCODE_GRAVE -> "Backquote"
            in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> {
                val ch = ('A'.code + (keyCode - KeyEvent.KEYCODE_A)).toChar()
                "Key$ch"
            }
            in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> {
                val d = keyCode - KeyEvent.KEYCODE_0
                "Digit$d"
            }
            in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12 -> {
                val f = 1 + (keyCode - KeyEvent.KEYCODE_F1)
                "F$f"
            }
            else -> null
        }
    }
}
