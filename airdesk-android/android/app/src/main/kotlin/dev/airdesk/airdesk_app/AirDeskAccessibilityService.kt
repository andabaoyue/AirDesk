package dev.airdesk.airdesk_app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Tier 2 Accessibility Service for AirDesk Reverse Mobile MCP:
 * - Compact semantic UI tree (<60KB) with strict password redaction
 * - Native zero-prompt on-demand screenshot on Android 11+ (API 30+)
 *   with automatic FLAG_SECURE detection (ERR_SECURE_SURFACE)
 * - Gesture tap/long-press/swipe, Unicode ACTION_SET_TEXT, global navigation keys
 * - Hard-coded anti-privilege-escalation & sensitive-window blocklist
 * - Heuristic detection of unexpected user interaction to auto-pause AI
 */
class AirDeskAccessibilityService : AccessibilityService() {
    companion object {
        @Volatile
        var instance: AirDeskAccessibilityService? = null
            private set

        private const val MAX_UI_TREE_BYTES = 58 * 1024
        private const val MAX_SHOT_WIDTH = 1080
        private const val MAX_SHOT_QUALITY = 85

        /**
         * Packages where automated AI tap/swipe/input/launch is strictly forbidden to prevent
         * self-escalation (granting permissions / accessibility / overlays) or credential
         * / authenticator / payment hijack.
         */
        internal val SENSITIVE_PACKAGES = setOf(
            "dev.airdesk.airdesk_app",
            "com.android.permissioncontroller",
            "com.google.android.permissioncontroller",
            "com.samsung.android.permissioncontroller",
            "com.android.packageinstaller",
            "com.google.android.packageinstaller",
            "com.miui.packageinstaller",
            "com.samsung.android.packageinstaller",
            "com.oplus.appdetail",
            "com.coloros.appdetail",
            "com.miui.securitycenter",
            "com.miui.securitycore",
            "com.lbe.security.miui",
            "com.coloros.safecenter",
            "com.oplus.safecenter",
            "com.oplus.securitypermission",
            "com.coloros.securitypermission",
            "com.huawei.systemmanager",
            "com.iqoo.secure",
            "com.vivo.permissionmanager",
            "com.android.systemui",
            "com.x8bit.bitwarden",
            "com.agilebits.onepassword",
            "com.onepassword.android",
            "com.lastpass.lpandroid",
            "com.dashlane",
            "keepass2android.keepass2android",
            "com.kunzisoft.keepass.free",
            "com.kunzisoft.keepass.libre",
            "proton.android.pass",
            "com.google.android.apps.authenticator2",
            "com.azure.authenticator",
            "com.microsoft.authenticator",
            "com.beemdevelopment.aegis",
            "com.authy.authy",
            "com.twofasapp",
            "com.yubico.yubioath",
            "com.bitwarden.authenticator",
            "com.duosecurity.duomobile",
            "com.okta.android.auth",
            "com.nordpass.android.app.password.manager",
            "com.enpass.android",
            "com.vivo.packageinstaller",
            "com.huawei.appmarket",
            "com.bbk.appstore",
            "com.heytap.market",
            "com.android.vending.billing"
        )

        /**
         * Sensitive packages whose UI tree and screenshots must never be read
         * (includes AirDesk itself so pairing PINs/tokens/approval UI cannot be scraped,
         * plus authenticators, password vaults, and system security dialogs).
         */
        internal val SENSITIVE_READ_PACKAGES = SENSITIVE_PACKAGES

        private val SENSITIVE_SETTINGS_KEYWORDS = listOf(
            "airdesk",
            "无障碍",
            "accessibility",
            "受限制的设置",
            "restricted settings",
            "悬浮窗",
            "display over other apps",
            "特殊应用权限",
            "special app access",
            "使用情况访问",
            "usage access",
            "修改系统设置",
            "modify system settings",
            "电池优化",
            "battery optimization",
            "开发者选项",
            "developer options",
            "usb 调试",
            "usb debugging",
            "安装未知",
            "install unknown",
            "unknown apps",
            "通知使用权",
            "notification access",
            "设备管理",
            "device admin",
            "应用锁",
            "app lock",
            "生物识别",
            "biometric",
            "指纹",
            "fingerprint",
            "锁屏密码",
            "screen lock",
            "凭证",
            "credentials",
            "证书",
            "certificate"
        )
    }

    private val cachedNodeBounds = ConcurrentHashMap<String, Rect>()
    @Volatile
    private var cachedWindowId: Int = -1
    @Volatile
    private var cachedPackageName: String = ""
    @Volatile
    private var cachedRotation: Int = Surface.ROTATION_0
    @Volatile
    private var cachedGeneration: Long = 0L
    private val uiTreeGeneration = AtomicLong(0L)
    private val activeAiGestureCount = AtomicInteger(0)
    @Volatile
    private var activeAiGestureStartedAtMs: Long = 0L
    @Volatile
    private var activeAiGestureKind: String = ""
    @Volatile
    private var activeAiTargetPackage: String = ""
    @Volatile
    private var lastAiGestureCompletedAtMs: Long = 0L

    fun invalidateUiTreeCache() {
        cachedNodeBounds.clear()
        cachedWindowId = -1
        cachedPackageName = ""
        cachedGeneration = 0L
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        MobileAgentEventBus.emit(mapOf("event" to "capabilities_changed", "accessibility" to true))
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        if (instance === this) instance = null
        cachedNodeBounds.clear()
        MobileAgentEventBus.emit(mapOf("event" to "capabilities_changed", "accessibility" to false))
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        cachedNodeBounds.clear()
        super.onDestroy()
    }

    override fun onInterrupt() {}

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val type = event.eventType
        // P1-5: Invalidate cached node bounds whenever foreground window state or content changes.
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            invalidateUiTreeCache()
            return
        }
        if (type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            if (cachedWindowId >= 0 && event.windowId == cachedWindowId) {
                invalidateUiTreeCache()
            }
            return
        }
        if (type != AccessibilityEvent.TYPE_VIEW_CLICKED &&
            type != AccessibilityEvent.TYPE_VIEW_LONG_CLICKED &&
            type != AccessibilityEvent.TYPE_VIEW_SCROLLED
        ) {
            return
        }
        val pkg = event.packageName?.toString()?.trim().orEmpty()
        // Ignore clicks inside AirDesk itself (approval cards / status pill).
        if (pkg == "dev.airdesk.airdesk_app") {
            return
        }
        // Only ignore SystemUI clicks while a confirm prompt is actively shown (Allow/Deny notification);
        // user pulling down notification shade / quick settings outside prompts triggers auto-pause.
        if (pkg == "com.android.systemui" &&
            type == AccessibilityEvent.TYPE_VIEW_CLICKED &&
            MobileAgentPromptController.hasActivePrompt()
        ) {
            return
        }
        val now = System.currentTimeMillis()
        // Safety recovery: never let a lost OS gesture callback stick activeAiGestureCount > 0.
        if (activeAiGestureCount.get() > 0 && now - activeAiGestureStartedAtMs > 5000L) {
            activeAiGestureCount.set(0)
        }
        // P1-4: Only suppress events directly attributable to our own AI gesture targeting the same package.
        val sameTargetPkg = activeAiTargetPackage.isNotEmpty() && pkg == activeAiTargetPackage
        val inFlight = activeAiGestureCount.get() > 0
        if (sameTargetPkg && (inFlight || now - lastAiGestureCompletedAtMs <= 250L)) {
            if (type == AccessibilityEvent.TYPE_VIEW_CLICKED && activeAiGestureKind == "tap") return
            if (type == AccessibilityEvent.TYPE_VIEW_LONG_CLICKED && activeAiGestureKind == "long_press") return
            if (type == AccessibilityEvent.TYPE_VIEW_SCROLLED && activeAiGestureKind == "swipe") return
        }
        MobileAgentEventBus.emit(
            mapOf(
                "event" to "external_interaction",
                "packageName" to pkg,
                "interactionType" to when (type) {
                    AccessibilityEvent.TYPE_VIEW_LONG_CLICKED -> "long_click"
                    AccessibilityEvent.TYPE_VIEW_SCROLLED -> "scroll"
                    else -> "click"
                }
            )
        )
    }

    private fun getDisplayRotation(): Int {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                display?.rotation ?: Surface.ROTATION_0
            } else {
                val wm = getSystemService(Context.WINDOW_SERVICE) as? WindowManager
                @Suppress("DEPRECATION")
                wm?.defaultDisplay?.rotation ?: Surface.ROTATION_0
            }
        } catch (_: Exception) {
            Surface.ROTATION_0
        }
    }

    private fun getScreenDimensions(): Pair<Int, Int> {
        try {
            val wm = getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            if (wm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val bounds = wm.maximumWindowMetrics.bounds
                    if (bounds.width() > 0 && bounds.height() > 0) {
                        return bounds.width() to bounds.height()
                    }
                } else {
                    val dm = DisplayMetrics()
                    @Suppress("DEPRECATION")
                    wm.defaultDisplay?.getRealMetrics(dm)
                    if (dm.widthPixels > 0 && dm.heightPixels > 0) {
                        return dm.widthPixels to dm.heightPixels
                    }
                }
            }
        } catch (_: Exception) {}
        val resDm = resources.displayMetrics
        return max(1, resDm.widthPixels) to max(1, resDm.heightPixels)
    }

    private fun isSystemEdgeBarWindow(win: AccessibilityWindowInfo, bounds: Rect, screenW: Int, screenH: Int): Boolean {
        if (win.type != AccessibilityWindowInfo.TYPE_SYSTEM) return false
        val title = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            win.title?.toString()?.lowercase().orEmpty()
        } else ""
        if (title.contains("statusbar") || title.contains("status bar") ||
            title.contains("navigationbar") || title.contains("navigation bar") ||
            title.contains("taskbar")
        ) {
            return true
        }
        // Thin edge bar heuristic: top status bar or bottom/side nav bar strip only (never heads-up / shade).
        val isTopStrip = bounds.top <= 4 && bounds.height() in 1..160 && bounds.width() >= (screenW * 0.7).roundToInt()
        val isBottomStrip = bounds.bottom >= screenH - 4 && bounds.height() in 1..180 && bounds.width() >= (screenW * 0.5).roundToInt()
        val isSideStrip = bounds.width() in 1..160 && bounds.height() >= (screenH * 0.7).roundToInt()
        return isTopStrip || isBottomStrip || isSideStrip
    }

    private fun isAirDeskFloatingStatusPill(win: AccessibilityWindowInfo, pkg: String): Boolean {
        if (pkg != "dev.airdesk.airdesk_app") return false
        if (win.type == AccessibilityWindowInfo.TYPE_APPLICATION) return false
        val title = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            win.title?.toString().orEmpty()
        } else ""
        return title == MobileAgentPromptController.PILL_WINDOW_TITLE
    }

    internal fun checkSensitiveWindowBlock(
        forRead: Boolean = false,
        targetX: Float? = null,
        targetY: Float? = null
    ): String? {
        // P0-2 & P1-1: Never allow automated gestures OR reads/screenshots while an AirDesk confirm overlay is visible.
        if (MobileAgentPromptController.isOverlayConfirmVisible()) {
            return "Blocked operation while AirDesk approval overlay is active"
        }

        val blockedSet = if (forRead) SENSITIVE_READ_PACKAGES else SENSITIVE_PACKAGES
        val (screenW, screenH) = getScreenDimensions()
        val allWindows: List<AccessibilityWindowInfo> = try {
            windows ?: emptyList()
        } catch (_: Exception) {
            emptyList()
        }
        val activeRoot = rootInActiveWindow

        // Fail closed if no window metadata can be inspected.
        if (activeRoot == null && allWindows.isEmpty()) {
            return "Blocked operation: unable to verify foreground window security state"
        }

        fun checkNode(node: AccessibilityNodeInfo?, windowType: Int, isEdgeBar: Boolean): String? {
            if (node == null) {
                return if (isEdgeBar) null else "Blocked operation: window root unavailable for security verification"
            }
            val pkg = node.packageName?.toString()?.trim().orEmpty()
            if (pkg.isEmpty()) {
                return if (isEdgeBar) null else "Blocked operation: unable to identify window package"
            }
            if (pkg == "com.android.systemui" && isEdgeBar && targetX == null) {
                return null
            }
            if (blockedSet.contains(pkg)) {
                return if (forRead) {
                    "Blocked read/capture on sensitive/credential/system package: $pkg"
                } else {
                    "Blocked automated interaction on sensitive/system package: $pkg"
                }
            }
            if (pkg == "com.android.settings") {
                val flatText = collectHeaderText(node).lowercase()
                if (SENSITIVE_SETTINGS_KEYWORDS.any { flatText.contains(it) }) {
                    return if (forRead) {
                        "Blocked read/capture on sensitive Android Settings screen"
                    } else {
                        "Blocked automated interaction on sensitive Android Settings screen"
                    }
                }
            }
            return null
        }

        // 1. Check active root window first.
        if (activeRoot != null) {
            checkNode(activeRoot, AccessibilityWindowInfo.TYPE_APPLICATION, false)?.let { return it }
        }

        // 2. Inspect ALL visible interactive windows (split-screen, freeform, overlays).
        for (win in allWindows) {
            val winType = win.type
            val bounds = Rect()
            win.getBoundsInScreen(bounds)
            val edgeBar = isSystemEdgeBarWindow(win, bounds, screenW, screenH)
            if (winType == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                continue
            }
            val winRoot = try {
                win.root
            } catch (_: Exception) {
                null
            }
            if (winRoot == null) {
                // Fail closed if a non-bar application/system overlay window cannot be inspected.
                if (!edgeBar && (winType == AccessibilityWindowInfo.TYPE_APPLICATION || winType == AccessibilityWindowInfo.TYPE_SYSTEM)) {
                    return "Blocked operation: visible window root unavailable for security verification"
                }
                continue
            }
            val pkg = winRoot.packageName?.toString()?.trim().orEmpty()
            // Re-audit #2: Ignore ONLY AirDesk's own background floating status pill when
            // reading/capturing or when a gesture targets coordinates outside the pill itself.
            // AirDesk's main Activity and confirm card remain strictly blocked.
            if (isAirDeskFloatingStatusPill(win, pkg)) {
                if (forRead) continue
                if (targetX != null && targetY != null && !bounds.contains(targetX.roundToInt(), targetY.roundToInt())) {
                    continue
                }
                if (targetX == null && targetY == null) {
                    continue
                }
                return "Blocked automated interaction targeting AirDesk floating status pill"
            }

            if (targetX != null && targetY != null) {
                if (!bounds.contains(targetX.roundToInt(), targetY.roundToInt())) {
                    if (!forRead && pkg != "dev.airdesk.airdesk_app") {
                        continue
                    }
                }
            }
            checkNode(winRoot, winType, edgeBar)?.let { return it }
        }
        return null
    }

    private fun collectHeaderText(root: AccessibilityNodeInfo): String {
        val sb = StringBuilder()
        fun visit(node: AccessibilityNodeInfo?, depth: Int) {
            if (node == null || depth > 6 || sb.length > 1200) return
            node.text?.toString()?.let { if (it.isNotBlank()) sb.append(it).append(' ') }
            node.contentDescription?.toString()?.let { if (it.isNotBlank()) sb.append(it).append(' ') }
            for (i in 0 until node.childCount) {
                visit(node.getChild(i), depth + 1)
            }
        }
        visit(root, 0)
        return sb.toString()
    }

    fun captureUiTree(args: Map<String, Any?>): Map<String, Any?> {
        checkSensitiveWindowBlock(forRead = true)?.let { msg ->
            return mapOf(
                "ok" to false,
                "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                "error" to msg
            )
        }
        val root = rootInActiveWindow
            ?: return mapOf(
                "ok" to false,
                "code" to "NO_ACTIVE_WINDOW",
                "error" to "No active foreground Accessibility window available"
            )
        val maxNodes = ((args["maxNodes"] as? Number)?.toInt() ?: 120).coerceIn(10, 300)
        val includeNonInteractive = args["includeNonInteractive"] != false
        val (screenW, screenH) = getScreenDimensions()
        val rotation = getDisplayRotation()
        val pkg = root.packageName?.toString() ?: ""
        val windowId = root.windowId
        val generation = uiTreeGeneration.incrementAndGet()

        cachedNodeBounds.clear()
        cachedWindowId = windowId
        cachedPackageName = pkg
        cachedRotation = rotation
        cachedGeneration = generation
        val nodes = mutableListOf<Map<String, Any?>>()
        var approxBytes = 256
        var truncated = false
        var counter = 0

        fun walk(node: AccessibilityNodeInfo?, depth: Int) {
            if (node == null || truncated || depth > 24) return
            if (nodes.size >= maxNodes || approxBytes >= MAX_UI_TREE_BYTES) {
                truncated = true
                return
            }
            if (node.isVisibleToUser) {
                val rect = Rect()
                node.getBoundsInScreen(rect)
                val validBounds = rect.width() > 0 && rect.height() > 0
                val isPassword = node.isPassword
                val rawText = if (isPassword) "[REDACTED_PASSWORD]" else (node.text?.toString()?.trim() ?: "")
                val rawDesc = if (isPassword) "" else (node.contentDescription?.toString()?.trim() ?: "")
                val resId = node.viewIdResourceName?.substringAfterLast('/') ?: ""
                val interactive = node.isClickable || node.isLongClickable || node.isEditable || node.isScrollable || node.isCheckable

                if (validBounds && (interactive || (includeNonInteractive && (rawText.isNotEmpty() || rawDesc.isNotEmpty())))) {
                    counter += 1
                    val nodeId = "g${generation}:n$counter"
                    cachedNodeBounds[nodeId] = Rect(rect)
                    val entry = mutableMapOf<String, Any?>(
                        "nodeId" to nodeId,
                        "className" to (node.className?.toString()?.substringAfterLast('.') ?: ""),
                        "bounds" to mapOf(
                            "x" to ((rect.left.toDouble() / screenW) * 1000.0).roundToInt() / 1000.0,
                            "y" to ((rect.top.toDouble() / screenH) * 1000.0).roundToInt() / 1000.0,
                            "w" to ((rect.width().toDouble() / screenW) * 1000.0).roundToInt() / 1000.0,
                            "h" to ((rect.height().toDouble() / screenH) * 1000.0).roundToInt() / 1000.0
                        )
                    )
                    if (rawText.isNotEmpty()) entry["text"] = rawText.take(180)
                    if (rawDesc.isNotEmpty()) entry["contentDesc"] = rawDesc.take(180)
                    if (resId.isNotEmpty()) entry["resourceId"] = resId.take(80)
                    if (isPassword) entry["isPassword"] = true
                    if (node.isClickable) entry["clickable"] = true
                    if (node.isEditable) entry["editable"] = true
                    if (node.isScrollable) entry["scrollable"] = true
                    if (node.isFocused) entry["focused"] = true
                    if (node.isCheckable) entry["checked"] = node.isChecked

                    approxBytes += 140 + rawText.length.coerceAtMost(180) * 3 + rawDesc.length.coerceAtMost(180) * 3
                    if (approxBytes > MAX_UI_TREE_BYTES) {
                        truncated = true
                        return
                    }
                    nodes.add(entry)
                }
            }
            for (i in 0 until node.childCount) {
                if (truncated) break
                val child = node.getChild(i)
                if (child != null) {
                    walk(child, depth + 1)
                }
            }
        }

        walk(root, 0)
        return mapOf(
            "ok" to true,
            "packageName" to pkg,
            "windowId" to windowId,
            "treeGeneration" to generation,
            "rotation" to rotation,
            "displayId" to Display.DEFAULT_DISPLAY,
            "capturedAtMs" to System.currentTimeMillis(),
            "screenWidth" to screenW,
            "screenHeight" to screenH,
            "nodeCount" to nodes.size,
            "truncated" to truncated,
            "nodes" to nodes
        )
    }

    private fun isLikelySecureBlackFrame(bmp: Bitmap): Boolean {
        val w = bmp.width
        val h = bmp.height
        if (w <= 0 || h <= 0) return false
        val stepX = max(1, w / 8)
        val stepY = max(1, h / 8)
        var y = stepY / 2
        while (y < h) {
            var x = stepX / 2
            while (x < w) {
                val px = bmp.getPixel(x, y)
                if ((px and 0x00FFFFFF) != 0) return false
                x += stepX
            }
            y += stepY
        }
        return true
    }

    fun captureScreenshotApi30(
        args: Map<String, Any?>,
        callback: (Map<String, Any?>) -> Unit
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            callback(
                mapOf(
                    "ok" to false,
                    "code" to "API_UNSUPPORTED",
                    "error" to "AccessibilityService.takeScreenshot requires Android 11+ (API 30)"
                )
            )
            return
        }
        // P1-1: Enforce sensitive-window read block BEFORE capturing screenshot pixels.
        checkSensitiveWindowBlock(forRead = true)?.let { msg ->
            callback(
                mapOf(
                    "ok" to false,
                    "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                    "error" to msg
                )
            )
            return
        }
        val maxWidth = ((args["maxWidth"] as? Number)?.toInt() ?: 720).coerceIn(240, MAX_SHOT_WIDTH)
        val quality = ((args["quality"] as? Number)?.toInt() ?: 70).coerceIn(30, MAX_SHOT_QUALITY)
        @Suppress("UNCHECKED_CAST")
        val cropMap = args["crop"] as? Map<String, Any?>

        try {
            takeScreenshot(
                Display.DEFAULT_DISPLAY,
                mainExecutor,
                object : TakeScreenshotCallback {
                    override fun onSuccess(screenshot: ScreenshotResult) {
                        var hwBitmap: Bitmap? = null
                        var swBitmap: Bitmap? = null
                        var croppedBitmap: Bitmap? = null
                        var scaledBitmap: Bitmap? = null
                        try {
                            screenshot.hardwareBuffer.use { hb ->
                                hwBitmap = Bitmap.wrapHardwareBuffer(hb, screenshot.colorSpace)
                                    ?: throw IllegalStateException("Failed to wrap hardware screenshot buffer")
                                swBitmap = hwBitmap!!.copy(Bitmap.Config.ARGB_8888, false)
                            }
                            var working = swBitmap!!
                            // Re-audit #3: Re-verify sensitive windows AFTER capture to close TOCTOU window.
                            checkSensitiveWindowBlock(forRead = true)?.let { postMsg ->
                                callback(
                                    mapOf(
                                        "ok" to false,
                                        "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                                        "error" to postMsg
                                    )
                                )
                                return
                            }
                            // P1-1: On Android 11-13 (API 30-33), ERROR_TAKE_SCREENSHOT_SECURE_WINDOW
                            // does not exist; FLAG_SECURE windows render black. Detect and map to ERR_SECURE_SURFACE.
                            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
                                isLikelySecureBlackFrame(working)
                            ) {
                                callback(
                                    mapOf(
                                        "ok" to false,
                                        "code" to "ERR_SECURE_SURFACE",
                                        "error" to "Current screen appears protected by FLAG_SECURE (all-black frame on API 30-33)"
                                    )
                                )
                                return
                            }
                            val fullW = working.width
                            val fullH = working.height

                            if (cropMap != null) {
                                val cx = ((cropMap["x"] as? Number)?.toDouble() ?: 0.0).coerceIn(0.0, 1.0)
                                val cy = ((cropMap["y"] as? Number)?.toDouble() ?: 0.0).coerceIn(0.0, 1.0)
                                val cw = ((cropMap["width"] as? Number)?.toDouble() ?: 1.0).coerceIn(0.01, 1.0 - cx)
                                val ch = ((cropMap["height"] as? Number)?.toDouble() ?: 1.0).coerceIn(0.01, 1.0 - cy)
                                val left = (cx * fullW).roundToInt().coerceIn(0, fullW - 1)
                                val top = (cy * fullH).roundToInt().coerceIn(0, fullH - 1)
                                val width = (cw * fullW).roundToInt().coerceIn(1, fullW - left)
                                val height = (ch * fullH).roundToInt().coerceIn(1, fullH - top)
                                croppedBitmap = Bitmap.createBitmap(working, left, top, width, height)
                                working = croppedBitmap!!
                            }

                            if (working.width > maxWidth) {
                                val scale = maxWidth.toFloat() / working.width.toFloat()
                                val targetH = max(1, (working.height * scale).roundToInt())
                                scaledBitmap = Bitmap.createScaledBitmap(working, maxWidth, targetH, true)
                                working = scaledBitmap!!
                            }

                            val out = ByteArrayOutputStream()
                            working.compress(Bitmap.CompressFormat.JPEG, quality, out)
                            val bytes = out.toByteArray()
                            val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                            callback(
                                mapOf(
                                    "ok" to true,
                                    "source" to "accessibility_api30",
                                    "mimeType" to "image/jpeg",
                                    "width" to working.width,
                                    "height" to working.height,
                                    "fullWidth" to fullW,
                                    "fullHeight" to fullH,
                                    "rotation" to getDisplayRotation(),
                                    "displayId" to Display.DEFAULT_DISPLAY,
                                    "bytes" to bytes.size,
                                    "dataBase64" to b64
                                )
                            )
                        } catch (e: Exception) {
                            callback(
                                mapOf(
                                    "ok" to false,
                                    "code" to "SCREENSHOT_FAILED",
                                    "error" to (e.message ?: "Failed to encode screenshot")
                                )
                            )
                        } finally {
                            scaledBitmap?.recycle()
                            croppedBitmap?.recycle()
                            swBitmap?.recycle()
                            hwBitmap?.recycle()
                        }
                    }

                    override fun onFailure(errorCode: Int) {
                        val isSecure = errorCode == ERROR_TAKE_SCREENSHOT_SECURE_WINDOW
                        callback(
                            mapOf(
                                "ok" to false,
                                "code" to if (isSecure) "ERR_SECURE_SURFACE" else "SCREENSHOT_FAILED",
                                "error" to if (isSecure) {
                                    "Current screen is protected by FLAG_SECURE (banking/password/DRM)"
                                } else {
                                    "Accessibility screenshot failed (code=$errorCode)"
                                }
                            )
                        )
                    }
                }
            )
        } catch (e: Exception) {
            callback(
                mapOf(
                    "ok" to false,
                    "code" to "SCREENSHOT_FAILED",
                    "error" to (e.message ?: "takeScreenshot threw exception")
                )
            )
        }
    }

    private fun verifyCachedNodeContext(nodeId: String): String? {
        val root = rootInActiveWindow ?: return "No active window to validate cached nodeId"
        val curPkg = root.packageName?.toString().orEmpty()
        val curWinId = root.windowId
        val curRot = getDisplayRotation()
        if (cachedPackageName.isEmpty() || cachedWindowId < 0 || cachedGeneration <= 0L) {
            return "UI tree cache is empty; call mobile_ui_tree first"
        }
        val expectedPrefix = "g${cachedGeneration}:"
        if (!nodeId.startsWith(expectedPrefix)) {
            return "nodeId '$nodeId' does not match current UI tree generation ($cachedGeneration); call mobile_ui_tree again"
        }
        if (curPkg != cachedPackageName || curWinId != cachedWindowId || curRot != cachedRotation) {
            invalidateUiTreeCache()
            return "Cached nodeId is stale (window/package/rotation changed); call mobile_ui_tree again"
        }
        return null
    }

    private fun hasVisibleNodeAtRect(node: AccessibilityNodeInfo?, targetRect: Rect): Boolean {
        if (node == null) return false
        if (node.isVisibleToUser) {
            val r = Rect()
            node.getBoundsInScreen(r)
            if (r == targetRect) return true
        }
        for (i in 0 until node.childCount) {
            if (hasVisibleNodeAtRect(node.getChild(i), targetRect)) return true
        }
        return false
    }

    fun performTap(args: Map<String, Any?>, callback: (Map<String, Any?>) -> Unit) {
        val (screenW, screenH) = getScreenDimensions()
        val rawNodeId = args["nodeId"]
        if (args.containsKey("nodeId") && rawNodeId != null && rawNodeId !is String) {
            callback(mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "nodeId must be a string"))
            return
        }
        val nodeId = (rawNodeId as? String)?.trim().orEmpty()
        val px: Float
        val py: Float
        if (nodeId.isNotEmpty()) {
            verifyCachedNodeContext(nodeId)?.let { staleMsg ->
                callback(mapOf("ok" to false, "code" to "NODE_NOT_FOUND", "error" to staleMsg))
                return
            }
            val rect = cachedNodeBounds[nodeId]
            if (rect == null) {
                callback(
                    mapOf(
                        "ok" to false,
                        "code" to "NODE_NOT_FOUND",
                        "error" to "nodeId '$nodeId' not found; call mobile_ui_tree first"
                    )
                )
                return
            }
            val root = rootInActiveWindow
            if (root == null || !hasVisibleNodeAtRect(root, rect)) {
                invalidateUiTreeCache()
                callback(
                    mapOf(
                        "ok" to false,
                        "code" to "NODE_NOT_FOUND",
                        "error" to "nodeId '$nodeId' is no longer present at cached bounds; call mobile_ui_tree again"
                    )
                )
                return
            }
            px = rect.exactCenterX().coerceIn(1f, (screenW - 1).toFloat())
            py = rect.exactCenterY().coerceIn(1f, (screenH - 1).toFloat())
        } else {
            val nx = ((args["x"] as? Number)?.toDouble() ?: -1.0)
            val ny = ((args["y"] as? Number)?.toDouble() ?: -1.0)
            if (nx < 0.0 || nx > 1.0 || ny < 0.0 || ny > 1.0) {
                callback(mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Coordinates must be within 0..1"))
                return
            }
            px = (nx * screenW).toFloat().coerceIn(1f, (screenW - 1).toFloat())
            py = (ny * screenH).toFloat().coerceIn(1f, (screenH - 1).toFloat())
        }

        checkSensitiveWindowBlock(forRead = false, targetX = px, targetY = py)?.let { msg ->
            callback(mapOf("ok" to false, "code" to "ERR_SENSITIVE_WINDOW_BLOCKED", "error" to msg))
            return
        }

        val longPress = args["longPress"] == true
        val duration = ((args["durationMs"] as? Number)?.toLong() ?: if (longPress) 600L else 60L)
            .coerceIn(40L, 2000L)

        val path = Path().apply { moveTo(px, py) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
            .build()

        activeAiGestureKind = if (longPress) "long_press" else "tap"
        activeAiTargetPackage = rootInActiveWindow?.packageName?.toString()?.trim().orEmpty()
        activeAiGestureStartedAtMs = System.currentTimeMillis()
        activeAiGestureCount.incrementAndGet()
        val dispatched = try {
            dispatchGesture(
                gesture,
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        lastAiGestureCompletedAtMs = System.currentTimeMillis()
                        activeAiGestureCount.updateAndGet { max(0, it - 1) }
                        callback(
                            mapOf(
                                "ok" to true,
                                "x" to (px / screenW),
                                "y" to (py / screenH),
                                "longPress" to longPress
                            )
                        )
                    }

                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        lastAiGestureCompletedAtMs = System.currentTimeMillis()
                        activeAiGestureCount.updateAndGet { max(0, it - 1) }
                        callback(mapOf("ok" to false, "code" to "GESTURE_CANCELLED", "error" to "Tap gesture was cancelled"))
                    }
                },
                null
            )
        } catch (e: Exception) {
            activeAiGestureCount.updateAndGet { max(0, it - 1) }
            callback(mapOf("ok" to false, "code" to "GESTURE_FAILED", "error" to (e.message ?: "dispatchGesture threw")))
            return
        }
        if (!dispatched) {
            activeAiGestureCount.updateAndGet { max(0, it - 1) }
            callback(mapOf("ok" to false, "code" to "GESTURE_FAILED", "error" to "Failed to dispatch tap gesture"))
        }
    }

    fun performSwipe(args: Map<String, Any?>, callback: (Map<String, Any?>) -> Unit) {
        val (screenW, screenH) = getScreenDimensions()
        val sx = ((args["startX"] as? Number)?.toDouble() ?: -1.0)
        val sy = ((args["startY"] as? Number)?.toDouble() ?: -1.0)
        val ex = ((args["endX"] as? Number)?.toDouble() ?: -1.0)
        val ey = ((args["endY"] as? Number)?.toDouble() ?: -1.0)
        if (min(min(sx, sy), min(ex, ey)) < 0.0 || max(max(sx, sy), max(ex, ey)) > 1.0) {
            callback(mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Swipe coordinates must be within 0..1"))
            return
        }
        val startPxX = (sx * screenW).toFloat().coerceIn(1f, (screenW - 1).toFloat())
        val startPxY = (sy * screenH).toFloat().coerceIn(1f, (screenH - 1).toFloat())
        val endPxX = (ex * screenW).toFloat().coerceIn(1f, (screenW - 1).toFloat())
        val endPxY = (ey * screenH).toFloat().coerceIn(1f, (screenH - 1).toFloat())

        // Sample 5 points along the swipe trajectory so a swipe cannot traverse a sensitive floating/split window.
        for (step in 0..4) {
            val t = step / 4.0f
            val px = startPxX + (endPxX - startPxX) * t
            val py = startPxY + (endPxY - startPxY) * t
            checkSensitiveWindowBlock(forRead = false, targetX = px, targetY = py)?.let { msg ->
                callback(mapOf("ok" to false, "code" to "ERR_SENSITIVE_WINDOW_BLOCKED", "error" to msg))
                return
            }
        }

        val duration = ((args["durationMs"] as? Number)?.toLong() ?: 300L).coerceIn(80L, 2000L)
        val path = Path().apply {
            moveTo(startPxX, startPxY)
            lineTo(endPxX, endPxY)
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
            .build()

        activeAiGestureKind = "swipe"
        activeAiTargetPackage = rootInActiveWindow?.packageName?.toString()?.trim().orEmpty()
        activeAiGestureStartedAtMs = System.currentTimeMillis()
        activeAiGestureCount.incrementAndGet()
        val dispatched = try {
            dispatchGesture(
                gesture,
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        lastAiGestureCompletedAtMs = System.currentTimeMillis()
                        activeAiGestureCount.updateAndGet { max(0, it - 1) }
                        callback(mapOf("ok" to true, "durationMs" to duration))
                    }

                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        lastAiGestureCompletedAtMs = System.currentTimeMillis()
                        activeAiGestureCount.updateAndGet { max(0, it - 1) }
                        callback(mapOf("ok" to false, "code" to "GESTURE_CANCELLED", "error" to "Swipe gesture was cancelled"))
                    }
                },
                null
            )
        } catch (e: Exception) {
            activeAiGestureCount.updateAndGet { max(0, it - 1) }
            callback(mapOf("ok" to false, "code" to "GESTURE_FAILED", "error" to (e.message ?: "dispatchGesture threw")))
            return
        }
        if (!dispatched) {
            activeAiGestureCount.updateAndGet { max(0, it - 1) }
            callback(mapOf("ok" to false, "code" to "GESTURE_FAILED", "error" to "Failed to dispatch swipe gesture"))
        }
    }

    fun performInputText(args: Map<String, Any?>): Map<String, Any?> {
        checkSensitiveWindowBlock(forRead = false)?.let { msg ->
            return mapOf("ok" to false, "code" to "ERR_SENSITIVE_WINDOW_BLOCKED", "error" to msg)
        }
        val text = args["text"] as? String
            ?: return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Missing text")
        if (text.length > 16384) {
            return mapOf("ok" to false, "code" to "PAYLOAD_TOO_LARGE", "error" to "Input text exceeds 16384 char limit")
        }
        val clearFirst = args["clearFirst"] != false
        val root = rootInActiveWindow
            ?: return mapOf("ok" to false, "code" to "NO_ACTIVE_WINDOW", "error" to "No active window")

        val hasNodeIdKey = args.containsKey("nodeId") && args["nodeId"] != null
        if (hasNodeIdKey && args["nodeId"] !is String) {
            return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "nodeId must be a string")
        }
        val nodeId = (args["nodeId"] as? String)?.trim().orEmpty()
        var target: AccessibilityNodeInfo? = null
        if (hasNodeIdKey) {
            if (nodeId.isEmpty()) {
                return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "nodeId must not be blank when provided")
            }
            // P1-5: Fail closed when nodeId is specified — NEVER silently fall back to another field.
            verifyCachedNodeContext(nodeId)?.let { staleMsg ->
                return mapOf("ok" to false, "code" to "NODE_NOT_FOUND", "error" to staleMsg)
            }
            val targetRect = cachedNodeBounds[nodeId]
                ?: return mapOf(
                    "ok" to false,
                    "code" to "NODE_NOT_FOUND",
                    "error" to "nodeId '$nodeId' not found; call mobile_ui_tree first"
                )
            target = findEditableByRect(root, targetRect)
                ?: return mapOf(
                    "ok" to false,
                    "code" to "NODE_NOT_FOUND",
                    "error" to "Editable field for nodeId '$nodeId' no longer exists at cached bounds"
                )
        } else {
            target = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findFirstEditable(root)
        }
        if (target == null) {
            return mapOf(
                "ok" to false,
                "code" to "NO_EDITABLE_FIELD",
                "error" to "No focused or editable input field found; tap the input box first"
            )
        }
        if (target.isPassword) {
            return mapOf(
                "ok" to false,
                "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                "error" to "Automated text input into password fields is blocked for security"
            )
        }
        val finalText = if (clearFirst) {
            text
        } else {
            (target.text?.toString() ?: "") + text
        }
        val bundle = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, finalText)
        }
        activeAiGestureKind = "input"
        lastAiGestureCompletedAtMs = System.currentTimeMillis()
        val ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, bundle)
        return if (ok) {
            mapOf("ok" to true, "length" to finalText.length)
        } else {
            mapOf("ok" to false, "code" to "INPUT_FAILED", "error" to "Target field rejected ACTION_SET_TEXT")
        }
    }

    private fun findEditableByRect(node: AccessibilityNodeInfo?, targetRect: Rect): AccessibilityNodeInfo? {
        if (node == null) return null
        val r = Rect()
        node.getBoundsInScreen(r)
        if (node.isEditable && r == targetRect) return node
        for (i in 0 until node.childCount) {
            val found = findEditableByRect(node.getChild(i), targetRect)
            if (found != null) return found
        }
        return null
    }

    private fun findFirstEditable(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isEditable && node.isVisibleToUser) return node
        for (i in 0 until node.childCount) {
            val found = findFirstEditable(node.getChild(i))
            if (found != null) return found
        }
        return null
    }

    fun performNavKey(args: Map<String, Any?>): Map<String, Any?> {
        checkSensitiveWindowBlock(forRead = false)?.let { msg ->
            return mapOf("ok" to false, "code" to "ERR_SENSITIVE_WINDOW_BLOCKED", "error" to msg)
        }
        val key = (args["key"] as? String)?.trim().orEmpty()
        val action = when (key) {
            "BACK" -> GLOBAL_ACTION_BACK
            "HOME" -> GLOBAL_ACTION_HOME
            "RECENTS" -> GLOBAL_ACTION_RECENTS
            "NOTIFICATIONS" -> GLOBAL_ACTION_NOTIFICATIONS
            else -> return mapOf("ok" to false, "code" to "INVALID_ARGS", "error" to "Unsupported key: $key")
        }
        activeAiGestureKind = "key"
        lastAiGestureCompletedAtMs = System.currentTimeMillis()
        val ok = performGlobalAction(action)
        return if (ok) {
            mapOf("ok" to true, "key" to key)
        } else {
            mapOf("ok" to false, "code" to "KEY_FAILED", "error" to "performGlobalAction failed for $key")
        }
    }
}
