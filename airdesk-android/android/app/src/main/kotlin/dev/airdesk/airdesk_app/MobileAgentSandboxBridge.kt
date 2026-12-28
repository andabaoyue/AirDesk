package dev.airdesk.airdesk_app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.io.File
import java.nio.charset.StandardCharsets

/**
 * Tier 1 App-Sandbox bridge for Reverse Mobile MCP:
 * - Zero root / zero Accessibility requirement
 * - Strict canonical-path jail under Download/AirDesk (or app-scoped AirDesk folder)
 * - Safe URL scheme filtering (https/http only)
 * - Device status, clipboard, notifications, and launchable app inventory
 */
class MobileAgentSandboxBridge(private val context: Context) {
    companion object {
        private const val NOTIFY_CHANNEL_ID = "airdesk_mobile_agent_notify"
        private const val MAX_READ_BYTES = 65536
        private const val MAX_READ_SOURCE_FILE_BYTES = 4L * 1024 * 1024
        private const val MAX_WRITE_BYTES = 512 * 1024
        private const val MAX_LIST_ENTRIES = 500
    }

    fun resolveSandboxInfo(): Pair<File, String> {
        val candidates = mutableListOf<Pair<File, String>>()
        try {
            @Suppress("DEPRECATION")
            val publicDownloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            if (publicDownloads != null) {
                candidates.add(File(publicDownloads, "AirDesk") to "public_downloads")
            }
        } catch (_: Exception) {}
        context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.let {
            candidates.add(File(it, "AirDesk") to "app_external_files")
        }
        candidates.add(File(context.filesDir, "AirDesk") to "app_internal_files")

        for ((dir, scope) in candidates) {
            try {
                if ((dir.exists() && dir.isDirectory && dir.canWrite()) || dir.mkdirs()) {
                    if (dir.canWrite()) return dir to scope
                }
            } catch (_: Exception) {}
        }
        val fallback = File(context.filesDir, "AirDesk")
        fallback.mkdirs()
        return fallback to "app_internal_files"
    }

    fun resolveSandboxRoot(): File = resolveSandboxInfo().first

    private fun resolveJailedFile(relativePath: String?): File {
        val root = resolveSandboxRoot()
        val rootCanonical = root.canonicalFile
        val cleanRel = (relativePath ?: "")
            .replace('\\', '/')
            .trim()
            .trimStart('/')
        if (cleanRel.contains("..")) {
            throw SecurityException("Path traversal is forbidden")
        }
        val target = if (cleanRel.isEmpty()) rootCanonical else File(rootCanonical, cleanRel)
        val targetCanonical = target.canonicalFile
        val rootPath = rootCanonical.path
        val targetPath = targetCanonical.path
        if (targetPath != rootPath && !targetPath.startsWith(rootPath + File.separator)) {
            throw SecurityException("Resolved path escapes AirDesk sandbox")
        }
        return targetCanonical
    }

    fun getDeviceInfo(isAppForeground: Boolean): Map<String, Any?> {
        val brand = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty().ifEmpty { "Android" }
        val deviceName = if (model.lowercase().startsWith(brand.lowercase())) model else "$brand $model".trim()

        var screenW = context.resources.displayMetrics.widthPixels
        var screenH = context.resources.displayMetrics.heightPixels
        var densityDpi = context.resources.displayMetrics.densityDpi
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            if (wm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    // Use maximumWindowMetrics so tablet split-screen/freeform windows still report
                    // full display dimensions matching AccessibilityService.getBoundsInScreen/takeScreenshot.
                    val bounds = wm.maximumWindowMetrics.bounds
                    if (bounds.width() > 0 && bounds.height() > 0) {
                        screenW = bounds.width()
                        screenH = bounds.height()
                    }
                } else {
                    val dm = DisplayMetrics()
                    @Suppress("DEPRECATION")
                    wm.defaultDisplay?.getRealMetrics(dm)
                    if (dm.widthPixels > 0 && dm.heightPixels > 0) {
                        screenW = dm.widthPixels
                        screenH = dm.heightPixels
                        densityDpi = dm.densityDpi
                    }
                }
            }
        } catch (_: Exception) {}

        var batteryPct = -1
        var charging = false
        try {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (intent != null) {
                val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                if (level >= 0 && scale > 0) {
                    batteryPct = (level * 100) / scale
                }
                val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
                charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL
            }
        } catch (_: Exception) {}

        var networkType = "unknown"
        try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val active = cm?.activeNetwork
            val caps = if (active != null) cm.getNetworkCapabilities(active) else null
            networkType = when {
                caps == null -> "offline"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
                else -> "other"
            }
        } catch (_: Exception) {}

        val (sandboxRoot, sandboxScope) = resolveSandboxInfo()
        return mapOf(
            "ok" to true,
            "platform" to "android",
            "deviceName" to deviceName,
            "manufacturer" to brand,
            "model" to model,
            "androidVersion" to (Build.VERSION.RELEASE ?: ""),
            "sdkInt" to Build.VERSION.SDK_INT,
            "screenWidth" to screenW,
            "screenHeight" to screenH,
            "densityDpi" to densityDpi,
            "batteryPercent" to batteryPct,
            "charging" to charging,
            "networkType" to networkType,
            "isAppForeground" to isAppForeground,
            "sandboxRoot" to sandboxRoot.absolutePath,
            "sandboxScope" to sandboxScope
        )
    }

    fun listDir(args: Map<String, Any?>): Map<String, Any?> {
        val rel = args["path"] as? String
        val maxEntries = ((args["maxEntries"] as? Number)?.toInt() ?: 200).coerceIn(1, MAX_LIST_ENTRIES)
        return try {
            val dir = resolveJailedFile(rel)
            if (!dir.exists() || !dir.isDirectory) {
                return mapOf("ok" to false, "code" to "NOT_FOUND", "error" to "Directory not found")
            }
            val (rootFile, sandboxScope) = resolveSandboxInfo()
            val rootCanonical = rootFile.canonicalFile
            val rootPrefix = rootCanonical.path + File.separator
            val files = dir.listFiles()?.sortedBy { it.name.lowercase() } ?: emptyList()
            val entries = mutableListOf<Map<String, Any?>>()
            var truncated = false
            for (f in files) {
                val childCanonical = f.canonicalFile
                if (childCanonical.path != rootCanonical.path &&
                    !childCanonical.path.startsWith(rootPrefix)
                ) {
                    // P2-7: Skip symlinks pointing outside the AirDesk sandbox jail.
                    continue
                }
                if (entries.size >= maxEntries) {
                    truncated = true
                    break
                }
                val relEntry = childCanonical.relativeTo(rootCanonical).path.replace('\\', '/')
                entries.add(
                    mapOf(
                        "name" to f.name,
                        "path" to relEntry,
                        "type" to if (f.isDirectory) "dir" else "file",
                        "size" to if (f.isFile) f.length() else 0L,
                        "modifiedMs" to f.lastModified()
                    )
                )
            }
            mapOf(
                "ok" to true,
                "root" to rootCanonical.absolutePath,
                "sandboxScope" to sandboxScope,
                "path" to dir.relativeTo(rootCanonical).path.replace('\\', '/'),
                "entries" to entries,
                "truncated" to truncated
            )
        } catch (e: SecurityException) {
            mapOf("ok" to false, "code" to "INVALID_PATH", "error" to (e.message ?: "Path forbidden"))
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "IO_ERROR", "error" to (e.message ?: "Failed to list directory"))
        }
    }

    fun readFile(args: Map<String, Any?>): Map<String, Any?> {
        val rel = args["path"] as? String
        if (rel.isNullOrBlank()) {
            return mapOf("ok" to false, "code" to "INVALID_PATH", "error" to "Missing path")
        }
        val startLine = ((args["startLine"] as? Number)?.toInt() ?: 1).coerceAtLeast(1)
        val endLine = (args["endLine"] as? Number)?.toInt()
        val maxBytes = ((args["maxBytes"] as? Number)?.toInt() ?: 32768).coerceIn(1024, MAX_READ_BYTES)
        return try {
            val file = resolveJailedFile(rel)
            if (!file.exists() || !file.isFile) {
                return mapOf("ok" to false, "code" to "NOT_FOUND", "error" to "File not found")
            }
            if (file.length() > MAX_READ_SOURCE_FILE_BYTES) {
                return mapOf(
                    "ok" to false,
                    "code" to "PAYLOAD_TOO_LARGE",
                    "error" to "Source file exceeds 4MB read safety limit (${file.length()} bytes)"
                )
            }
            val sb = StringBuilder()
            var bytesUsed = 0
            var scannedBytes = 0L
            var truncated = false
            var totalLines = 0
            var actualEndLine = startLine - 1
            file.bufferedReader(StandardCharsets.UTF_8).use { reader ->
                while (true) {
                    val line = reader.readLine() ?: break
                    scannedBytes += line.length.toLong() + 1L
                    if (scannedBytes > MAX_READ_SOURCE_FILE_BYTES) {
                        return mapOf(
                            "ok" to false,
                            "code" to "PAYLOAD_TOO_LARGE",
                            "error" to "Source file exceeded 4MB streaming read safety limit"
                        )
                    }
                    totalLines += 1
                    if (totalLines < startLine) continue
                    if (endLine != null && totalLines > endLine) break
                    val lineText = if (sb.isEmpty()) line else "\n$line"
                    val lineBytes = lineText.toByteArray(StandardCharsets.UTF_8).size
                    if (bytesUsed + lineBytes > maxBytes) {
                        truncated = true
                        break
                    }
                    sb.append(lineText)
                    bytesUsed += lineBytes
                    actualEndLine = totalLines
                }
            }
            mapOf(
                "ok" to true,
                "path" to rel,
                "startLine" to startLine,
                "endLine" to actualEndLine.coerceAtLeast(0),
                "totalLines" to totalLines,
                "bytes" to bytesUsed,
                "truncated" to truncated,
                "content" to sb.toString()
            )
        } catch (e: SecurityException) {
            mapOf("ok" to false, "code" to "INVALID_PATH", "error" to (e.message ?: "Path forbidden"))
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "IO_ERROR", "error" to (e.message ?: "Failed to read file"))
        }
    }

    fun writeFile(args: Map<String, Any?>): Map<String, Any?> {
        val rel = args["path"] as? String
        val content = args["content"] as? String
        if (rel.isNullOrBlank() || content == null) {
            return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Missing path or content")
        }
        val createDirs = args["createDirs"] != false
        val rawMode = args["mode"]
        val mode = if (rawMode == null) {
            "overwrite"
        } else {
            (rawMode as? String)?.trim().orEmpty()
        }
        if (mode != "overwrite" && mode != "create_only") {
            return mapOf(
                "ok" to false,
                "code" to "INVALID_ARGS",
                "error" to "Invalid mode '$mode'; expected 'overwrite' or 'create_only'"
            )
        }
        val rawBytes = content.toByteArray(StandardCharsets.UTF_8)
        if (rawBytes.size > MAX_WRITE_BYTES) {
            return mapOf(
                "ok" to false,
                "code" to "PAYLOAD_TOO_LARGE",
                "error" to "Content exceeds 512KB limit (${rawBytes.size} bytes)"
            )
        }
        return try {
            val file = resolveJailedFile(rel)
            if (mode == "create_only" && file.exists()) {
                return mapOf("ok" to false, "code" to "ALREADY_EXISTS", "error" to "File already exists")
            }
            val parent = file.parentFile
            if (parent != null && !parent.exists()) {
                if (!createDirs) {
                    return mapOf("ok" to false, "code" to "PARENT_NOT_FOUND", "error" to "Parent directory does not exist")
                }
                parent.mkdirs()
            }
            file.writeBytes(rawBytes)
            mapOf(
                "ok" to true,
                "path" to rel,
                "absolutePath" to file.absolutePath,
                "bytes" to rawBytes.size
            )
        } catch (e: SecurityException) {
            mapOf("ok" to false, "code" to "INVALID_PATH", "error" to (e.message ?: "Path forbidden"))
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "IO_ERROR", "error" to (e.message ?: "Failed to write file"))
        }
    }

    fun clipboardGet(isAppForeground: Boolean): Map<String, Any?> {
        return try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                ?: return mapOf("ok" to false, "code" to "UNAVAILABLE", "error" to "Clipboard service unavailable")
            val clip = cm.primaryClip
            if (clip == null || clip.itemCount == 0) {
                if (!isAppForeground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    return mapOf(
                        "ok" to false,
                        "code" to "ERR_CLIPBOARD_BACKGROUND_RESTRICTED",
                        "error" to "Android 10+ restricts background apps from reading the clipboard"
                    )
                }
                return mapOf("ok" to true, "text" to "", "empty" to true)
            }
            val text = clip.getItemAt(0)?.coerceToText(context)?.toString() ?: ""
            mapOf("ok" to true, "text" to text, "length" to text.length)
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "CLIPBOARD_ERROR", "error" to (e.message ?: "Failed to read clipboard"))
        }
    }

    fun clipboardSet(args: Map<String, Any?>): Map<String, Any?> {
        val text = args["text"] as? String
            ?: return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Missing text")
        if (text.length > 100_000) {
            return mapOf("ok" to false, "code" to "PAYLOAD_TOO_LARGE", "error" to "Clipboard text exceeds 100,000 chars")
        }
        return try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                ?: return mapOf("ok" to false, "code" to "UNAVAILABLE", "error" to "Clipboard service unavailable")
            cm.setPrimaryClip(ClipData.newPlainText("AirDesk Mobile MCP", text))
            mapOf("ok" to true, "length" to text.length)
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "CLIPBOARD_ERROR", "error" to (e.message ?: "Failed to write clipboard"))
        }
    }

    fun openUrl(args: Map<String, Any?>): Map<String, Any?> {
        val rawUrl = (args["url"] as? String)?.trim().orEmpty()
        val uri = try {
            Uri.parse(rawUrl)
        } catch (_: Exception) {
            null
        }
        val scheme = uri?.scheme?.lowercase().orEmpty()
        if (uri == null || (scheme != "https" && scheme != "http") || uri.host.isNullOrBlank()) {
            return mapOf(
                "ok" to false,
                "code" to "INVALID_ARGS",
                "error" to "Only valid https:// or http:// URLs are permitted"
            )
        }
        return try {
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val startCtx: Context = AirDeskAccessibilityService.instance ?: context
            startCtx.startActivity(intent)
            mapOf("ok" to true, "url" to rawUrl)
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "INTENT_FAILED", "error" to (e.message ?: "Failed to open URL"))
        }
    }

    fun postNotification(args: Map<String, Any?>): Map<String, Any?> {
        val title = (args["title"] as? String)?.trim().orEmpty()
        val body = (args["body"] as? String)?.trim().orEmpty()
        if (title.isEmpty() || body.isEmpty()) {
            return mapOf(
                "ok" to false,
                "code" to "INVALID_ARGS",
                "error" to "Missing non-empty title or body"
            )
        }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            return mapOf(
                "ok" to false,
                "code" to "NOTIFICATION_DISABLED",
                "error" to "Android notifications are disabled for AirDesk"
            )
        }
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                if (nm.getNotificationChannel(NOTIFY_CHANNEL_ID) == null) {
                    val ch = NotificationChannel(
                        NOTIFY_CHANNEL_ID,
                        "AirDesk AI 任务通知",
                        NotificationManager.IMPORTANCE_DEFAULT
                    )
                    nm.createNotificationChannel(ch)
                }
            }
            val notif = NotificationCompat.Builder(context, NOTIFY_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title.take(120))
                .setContentText(body.take(500))
                .setStyle(NotificationCompat.BigTextStyle().bigText(body.take(1000)))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build()
            val id = (System.currentTimeMillis() % 100000).toInt() + 48000
            NotificationManagerCompat.from(context).notify(id, notif)
            mapOf("ok" to true, "notificationId" to id)
        } catch (e: SecurityException) {
            mapOf("ok" to false, "code" to "NOTIFICATION_PERMISSION_DENIED", "error" to (e.message ?: "Notification permission denied"))
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "NOTIFY_FAILED", "error" to (e.message ?: "Failed to post notification"))
        }
    }

    fun listLaunchableApps(args: Map<String, Any?>): Map<String, Any?> {
        val includeSystem = args["includeSystem"] == true
        return try {
            val pm = context.packageManager
            val launcherIntent = Intent(Intent.ACTION_MAIN, null).apply {
                addCategory(Intent.CATEGORY_LAUNCHER)
            }
            val resolved = pm.queryIntentActivities(launcherIntent, 0)
            val seen = mutableSetOf<String>()
            val apps = mutableListOf<Map<String, Any?>>()
            for (ri in resolved) {
                val ai = ri.activityInfo?.applicationInfo ?: continue
                val pkg = ai.packageName ?: continue
                if (!seen.add(pkg)) continue
                val isSystem = (ai.flags and ApplicationInfo.FLAG_SYSTEM) != 0
                if (isSystem && !includeSystem) continue
                val label = ri.loadLabel(pm)?.toString()?.trim().orEmpty().ifEmpty { pkg }
                apps.add(
                    mapOf(
                        "packageName" to pkg,
                        "label" to label,
                        "isSystem" to isSystem
                    )
                )
            }
            apps.sortBy { (it["label"] as? String)?.lowercase() ?: "" }
            mapOf("ok" to true, "count" to apps.size, "apps" to apps.take(250))
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "LIST_APPS_FAILED", "error" to (e.message ?: "Failed to query apps"))
        }
    }

    fun launchApp(args: Map<String, Any?>): Map<String, Any?> {
        val pkg = (args["packageName"] as? String)?.trim().orEmpty()
        if (pkg.isEmpty()) {
            return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Missing packageName")
        }
        if (AirDeskAccessibilityService.SENSITIVE_PACKAGES.contains(pkg)) {
            return mapOf(
                "ok" to false,
                "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                "error" to "Launching sensitive system/security/password package is blocked: $pkg"
            )
        }
        return try {
            val launchIntent = context.packageManager.getLaunchIntentForPackage(pkg)
                ?: return mapOf("ok" to false, "code" to "APP_NOT_FOUND", "error" to "Launchable app not found: $pkg")
            launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val startCtx: Context = AirDeskAccessibilityService.instance ?: context
            startCtx.startActivity(launchIntent)
            mapOf("ok" to true, "packageName" to pkg)
        } catch (e: Exception) {
            mapOf("ok" to false, "code" to "LAUNCH_FAILED", "error" to (e.message ?: "Failed to launch app"))
        }
    }
}
