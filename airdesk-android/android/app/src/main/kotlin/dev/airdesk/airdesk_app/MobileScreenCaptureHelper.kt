package dev.airdesk.airdesk_app

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Base64
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import android.view.WindowManager
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * On-demand MediaProjection screenshot fallback for Android < 11 (API 24-29)
 * or when the user grants screen capture without enabling AccessibilityService.
 * Keeps a single VirtualDisplay + ImageReader alive while authorized so Android 14+
 * single-use MediaProjection tokens never re-prompt on subsequent captures.
 */
object MobileScreenCaptureHelper {
    private const val MAX_SHOT_WIDTH = 1080
    private const val MAX_SHOT_QUALITY = 85

    @Volatile
    private var projection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var appContext: Context? = null
    private var captureWidth: Int = 0
    private var captureHeight: Int = 0
    private var captureDensity: Int = 320
    private var captureRotation: Int = Surface.ROTATION_0
    private val sessionSeq = AtomicLong(0L)

    fun isReady(): Boolean = projection != null && imageReader != null

    private fun readDisplayMetrics(context: Context): Triple<Int, Int, Int> {
        val wm = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
        var fullW = context.resources.displayMetrics.widthPixels
        var fullH = context.resources.displayMetrics.heightPixels
        var density = context.resources.displayMetrics.densityDpi
        try {
            if (wm != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val b = wm.maximumWindowMetrics.bounds
                    if (b.width() > 0 && b.height() > 0) {
                        fullW = b.width()
                        fullH = b.height()
                    }
                    if (context.resources.configuration.densityDpi > 0) {
                        density = context.resources.configuration.densityDpi
                    }
                } else {
                    val dm = DisplayMetrics()
                    @Suppress("DEPRECATION")
                    wm.defaultDisplay?.getRealMetrics(dm)
                    if (dm.widthPixels > 0 && dm.heightPixels > 0) {
                        fullW = dm.widthPixels
                        fullH = dm.heightPixels
                    }
                    if (dm.densityDpi > 0) density = dm.densityDpi
                }
            }
        } catch (_: Exception) {}
        return Triple(max(240, fullW), max(240, fullH), max(120, density))
    }

    private fun readDisplayRotation(context: Context): Int {
        return try {
            val dm = context.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
            dm?.getDisplay(Display.DEFAULT_DISPLAY)?.rotation ?: Surface.ROTATION_0
        } catch (_: Exception) {
            Surface.ROTATION_0
        }
    }

    private fun ensureSurfaceMatchesCurrentDisplay() {
        val ctx = appContext ?: return
        val mp = projection ?: return
        val handler = captureHandler ?: return
        val (fullW, fullH, density) = readDisplayMetrics(ctx)
        val rotation = readDisplayRotation(ctx)
        val scale = if (fullW > MAX_SHOT_WIDTH) MAX_SHOT_WIDTH.toFloat() / fullW.toFloat() else 1f
        val nextW = max(240, (fullW * scale).roundToInt())
        val nextH = max(240, (fullH * scale).roundToInt())
        if (nextW == captureWidth &&
            nextH == captureHeight &&
            density == captureDensity &&
            rotation == captureRotation &&
            imageReader != null
        ) {
            return
        }
        // P1-14: Rebuild ImageReader + VirtualDisplay surface when tablet rotates or folds.
        try {
            virtualDisplay?.surface = null
        } catch (_: Exception) {}
        try {
            imageReader?.close()
        } catch (_: Exception) {}
        val nextReader = ImageReader.newInstance(nextW, nextH, PixelFormat.RGBA_8888, 2)
        val vd = virtualDisplay
        if (vd != null) {
            try {
                vd.resize(nextW, nextH, density)
                vd.surface = nextReader.surface
            } catch (_: Exception) {
                try { vd.release() } catch (_: Exception) {}
                virtualDisplay = mp.createVirtualDisplay(
                    "AirDeskMobileMcpShot",
                    nextW,
                    nextH,
                    density,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    nextReader.surface,
                    null,
                    handler
                )
            }
        } else {
            virtualDisplay = mp.createVirtualDisplay(
                "AirDeskMobileMcpShot",
                nextW,
                nextH,
                density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                nextReader.surface,
                null,
                handler
            )
        }
        imageReader = nextReader
        captureWidth = nextW
        captureHeight = nextH
        captureDensity = density
        captureRotation = rotation
    }

    @Synchronized
    fun startWithPermission(context: Context, resultCode: Int, data: Intent): Boolean {
        stop()
        val mySession = sessionSeq.incrementAndGet()
        return try {
            val appCtx = context.applicationContext
            val mgr = appCtx.getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
                ?: return false
            val mp = mgr.getMediaProjection(resultCode, data) ?: return false

            val (fullW, fullH, density) = readDisplayMetrics(appCtx)
            val scale = if (fullW > MAX_SHOT_WIDTH) MAX_SHOT_WIDTH.toFloat() / fullW.toFloat() else 1f
            captureWidth = max(240, (fullW * scale).roundToInt())
            captureHeight = max(240, (fullH * scale).roundToInt())
            captureDensity = density
            captureRotation = readDisplayRotation(appCtx)
            appContext = appCtx

            val thread = HandlerThread("AirDeskScreenCap").apply { start() }
            captureThread = thread
            captureHandler = Handler(thread.looper)

            mp.registerCallback(
                object : MediaProjection.Callback() {
                    override fun onStop() {
                        // P2-5: Ignore stale onStop from a superseded MediaProjection session.
                        if (sessionSeq.get() != mySession) return
                        stop()
                        MobileAgentEventBus.emit(
                            mapOf("event" to "capabilities_changed", "screenCapture" to false)
                        )
                    }
                },
                captureHandler
            )

            val reader = ImageReader.newInstance(captureWidth, captureHeight, PixelFormat.RGBA_8888, 2)
            val vd = mp.createVirtualDisplay(
                "AirDeskMobileMcpShot",
                captureWidth,
                captureHeight,
                density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                reader.surface,
                null,
                captureHandler
            )
            projection = mp
            imageReader = reader
            virtualDisplay = vd
            MobileAgentEventBus.emit(mapOf("event" to "capabilities_changed", "screenCapture" to true))
            true
        } catch (_: Exception) {
            stop()
            false
        }
    }

    @Synchronized
    fun captureSingleFrame(args: Map<String, Any?>): Map<String, Any?> {
        // Re-audit #1: Fail closed if AccessibilityService is unavailable so MediaProjection
        // can never silently bypass sensitive/password/authenticator window inspection.
        val a11y = AirDeskAccessibilityService.instance
            ?: return mapOf(
                "ok" to false,
                "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                "error" to "Screen capture requires AirDesk AccessibilityService enabled to verify sensitive windows"
            )
        a11y.checkSensitiveWindowBlock(forRead = true)?.let { msg ->
            return mapOf(
                "ok" to false,
                "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                "error" to msg
            )
        }
        ensureSurfaceMatchesCurrentDisplay()
        val reader = imageReader
        if (projection == null || reader == null) {
            return mapOf(
                "ok" to false,
                "code" to "ERR_TIER_DISABLED",
                "error" to "MediaProjection screen capture is not authorized"
            )
        }
        val maxWidth = ((args["maxWidth"] as? Number)?.toInt() ?: 720).coerceIn(240, MAX_SHOT_WIDTH)
        val quality = ((args["quality"] as? Number)?.toInt() ?: 70).coerceIn(30, MAX_SHOT_QUALITY)
        @Suppress("UNCHECKED_CAST")
        val cropMap = args["crop"] as? Map<String, Any?>

        var image = reader.acquireLatestImage()
        if (image == null) {
            try {
                Thread.sleep(120)
            } catch (_: InterruptedException) {}
            image = reader.acquireLatestImage()
        }
        if (image == null) {
            return mapOf(
                "ok" to false,
                "code" to "NO_FRAME_AVAILABLE",
                "error" to "No screen frame available yet; retry after screen updates"
            )
        }

        var fullBmp: Bitmap? = null
        var croppedBmp: Bitmap? = null
        var scaledBmp: Bitmap? = null
        try {
            val plane = image.planes[0]
            val buffer = plane.buffer
            val pixelStride = plane.pixelStride
            val rowStride = plane.rowStride
            val rowPadding = rowStride - pixelStride * image.width
            val paddedW = image.width + rowPadding / pixelStride
            val rawBmp = Bitmap.createBitmap(paddedW, image.height, Bitmap.Config.ARGB_8888)
            rawBmp.copyPixelsFromBuffer(buffer)
            fullBmp = if (paddedW != image.width) {
                Bitmap.createBitmap(rawBmp, 0, 0, image.width, image.height).also { rawBmp.recycle() }
            } else {
                rawBmp
            }

            if (isLikelySecureBlackFrame(fullBmp)) {
                return mapOf(
                    "ok" to false,
                    "code" to "ERR_SECURE_SURFACE",
                    "error" to "Screen appears protected by FLAG_SECURE (all-black frame detected)"
                )
            }
            // Re-audit #3: Re-verify foreground windows after frame acquisition to close TOCTOU gap.
            AirDeskAccessibilityService.instance?.checkSensitiveWindowBlock(forRead = true)?.let { postMsg ->
                return mapOf(
                    "ok" to false,
                    "code" to "ERR_SENSITIVE_WINDOW_BLOCKED",
                    "error" to postMsg
                )
            }

            var working = fullBmp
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
                croppedBmp = Bitmap.createBitmap(working, left, top, width, height)
                working = croppedBmp
            }

            if (working.width > maxWidth) {
                val scale = maxWidth.toFloat() / working.width.toFloat()
                val targetH = max(1, (working.height * scale).roundToInt())
                scaledBmp = Bitmap.createScaledBitmap(working, maxWidth, targetH, true)
                working = scaledBmp
            }

            val out = ByteArrayOutputStream()
            working.compress(Bitmap.CompressFormat.JPEG, quality, out)
            val bytes = out.toByteArray()
            val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            return mapOf(
                "ok" to true,
                "source" to "media_projection",
                "mimeType" to "image/jpeg",
                "width" to working.width,
                "height" to working.height,
                "fullWidth" to fullW,
                "fullHeight" to fullH,
                "rotation" to captureRotation,
                "displayId" to Display.DEFAULT_DISPLAY,
                "bytes" to bytes.size,
                "dataBase64" to b64
            )
        } catch (e: Exception) {
            return mapOf(
                "ok" to false,
                "code" to "SCREENSHOT_FAILED",
                "error" to (e.message ?: "Failed to capture MediaProjection frame")
            )
        } finally {
            try {
                image.close()
            } catch (_: Exception) {}
            scaledBmp?.recycle()
            croppedBmp?.recycle()
            fullBmp?.recycle()
        }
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

    @Synchronized
    fun stop() {
        sessionSeq.incrementAndGet()
        try {
            virtualDisplay?.release()
        } catch (_: Exception) {}
        virtualDisplay = null
        try {
            imageReader?.close()
        } catch (_: Exception) {}
        imageReader = null
        try {
            projection?.stop()
        } catch (_: Exception) {}
        projection = null
        try {
            captureThread?.quitSafely()
        } catch (_: Exception) {}
        captureThread = null
        captureHandler = null
    }
}
