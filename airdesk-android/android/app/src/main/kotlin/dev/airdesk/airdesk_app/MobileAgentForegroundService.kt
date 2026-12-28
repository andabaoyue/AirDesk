package dev.airdesk.airdesk_app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.util.DisplayMetrics
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * BroadcastReceiver delivering inline Allow/Deny and Emergency Stop actions from
 * notifications straight into Flutter via [MobileAgentEventBus] without bringing
 * AirDesk to the foreground or stealing focus from the target app.
 */
class MobileAgentActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_ALLOW = "dev.airdesk.airdesk_app.MOBILE_AGENT_ALLOW"
        const val ACTION_DENY = "dev.airdesk.airdesk_app.MOBILE_AGENT_DENY"
        const val ACTION_ESTOP = "dev.airdesk.airdesk_app.MOBILE_AGENT_ESTOP"
        const val EXTRA_CONFIRM_ID = "confirm_id"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        when (action) {
            ACTION_ALLOW -> {
                val cid = intent.getStringExtra(EXTRA_CONFIRM_ID).orEmpty()
                if (cid.isNotEmpty()) {
                    MobileAgentPromptController.dismissPrompt(context, cid)
                    MobileAgentEventBus.emit(
                        mapOf(
                            "event" to "confirm_decision",
                            "confirmId" to cid,
                            "approved" to true
                        )
                    )
                }
            }
            ACTION_DENY -> {
                val cid = intent.getStringExtra(EXTRA_CONFIRM_ID).orEmpty()
                if (cid.isNotEmpty()) {
                    MobileAgentPromptController.dismissPrompt(context, cid)
                    MobileAgentEventBus.emit(
                        mapOf(
                            "event" to "confirm_decision",
                            "confirmId" to cid,
                            "approved" to false
                        )
                    )
                }
            }
            ACTION_ESTOP -> {
                MobileAgentPromptController.dismissAllPrompts(context)
                MobileAgentEventBus.emit(mapOf("event" to "emergency_stop"))
            }
        }
    }
}

/**
 * Manages:
 * 1) Background confirm prompts: high-priority Heads-up notification with inline Allow/Deny
 *    as zero-permission default, automatically upgrading to a bounded-width centered overlay
 *    card with a live 25s countdown bar and press feedback when SYSTEM_ALERT_WINDOW is granted.
 * 2) Draggable background-only floating E-Stop / Pause pill that reacts immediately to
 *    Activity onResume/onPause transitions via [setAppForeground].
 */
object MobileAgentPromptController {
    private const val TAG = "AirDeskMobileAgent"
    const val PILL_WINDOW_TITLE = "AirDeskMobilePill"
    const val CONFIRM_WINDOW_TITLE = "AirDeskMobileConfirm"
    private const val CONFIRM_CHANNEL_ID = "airdesk_mobile_agent_confirm"
    private const val CONFIRM_NOTIF_BASE_ID = 49100
    private val mainHandler = Handler(Looper.getMainLooper())
    private val activeConfirmNotifIds = mutableMapOf<String, Int>()
    private var notifSeq = 1

    // Desired floating pill state (reconciled immediately with appForeground)
    @Volatile
    private var appForeground: Boolean = true
    @Volatile
    private var pillRequestedVisible: Boolean = false
    @Volatile
    private var pillStatusText: String = "AI 运行中"
    @Volatile
    private var overlayPillPaused: Boolean = false

    private var overlayPillView: View? = null
    private var overlayPillLabel: TextView? = null
    private var overlayPillPauseBtn: TextView? = null
    private var overlayPillBg: GradientDrawable? = null
    private var overlayPillLayoutParams: WindowManager.LayoutParams? = null

    private var overlayConfirmView: View? = null
    private var overlayConfirmId: String? = null
    private var overlayConfirmTickRunnable: Runnable? = null

    fun isOverlayConfirmVisible(): Boolean = overlayConfirmView != null

    fun hasActivePrompt(): Boolean =
        overlayConfirmView != null || synchronized(activeConfirmNotifIds) { activeConfirmNotifIds.isNotEmpty() }

    private fun getOverlayScreenSize(wm: WindowManager, context: Context): Pair<Int, Int> {
        try {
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
        } catch (_: Exception) {}
        val dm = context.resources.displayMetrics
        return max(320, dm.widthPixels) to max(320, dm.heightPixels)
    }

    private fun clampPillPosition(
        wm: WindowManager,
        appCtx: Context,
        view: View,
        lp: WindowManager.LayoutParams
    ) {
        val (screenW, screenH) = getOverlayScreenSize(wm, appCtx)
        val viewW = if (view.width > 0) view.width else dp(appCtx, 118f)
        val viewH = if (view.height > 0) view.height else dp(appCtx, 40f)
        val minY = dp(appCtx, 28f)
        val maxX = max(0, screenW - viewW - dp(appCtx, 8f))
        val maxY = max(minY, screenH - viewH - dp(appCtx, 24f))
        lp.x = lp.x.coerceIn(0, maxX)
        lp.y = lp.y.coerceIn(minY, maxY)
    }

    fun reclampOverlays(context: Context) {
        val appCtx = context.applicationContext
        mainHandler.post {
            val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return@post
            val pill = overlayPillView
            val pillLp = overlayPillLayoutParams
            if (pill != null && pillLp != null) {
                clampPillPosition(wm, appCtx, pill, pillLp)
                try {
                    wm.updateViewLayout(pill, pillLp)
                } catch (_: Exception) {}
            }
            val card = overlayConfirmView
            if (card != null) {
                val lp = card.layoutParams as? WindowManager.LayoutParams
                if (lp != null) {
                    val (screenW, _) = getOverlayScreenSize(wm, appCtx)
                    lp.width = min(max(dp(appCtx, 240f), screenW - dp(appCtx, 32f)), dp(appCtx, 400f))
                    try {
                        wm.updateViewLayout(card, lp)
                    } catch (_: Exception) {}
                }
            }
        }
    }

    private fun dp(context: Context, value: Float): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            context.resources.displayMetrics
        ).toInt()

    private fun makePressDrawable(
        normalColor: Int,
        pressedColor: Int,
        radiusPx: Float,
        strokeWidthPx: Int = 0,
        strokeColor: Int = Color.TRANSPARENT
    ): StateListDrawable {
        val pressed = GradientDrawable().apply {
            cornerRadius = radiusPx
            setColor(pressedColor)
            if (strokeWidthPx > 0) setStroke(strokeWidthPx, strokeColor)
        }
        val normal = GradientDrawable().apply {
            cornerRadius = radiusPx
            setColor(normalColor)
            if (strokeWidthPx > 0) setStroke(strokeWidthPx, strokeColor)
        }
        return StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_pressed), pressed)
            addState(intArrayOf(), normal)
        }
    }

    private fun ensureConfirmChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CONFIRM_CHANNEL_ID) == null) {
                val ch = NotificationChannel(
                    CONFIRM_CHANNEL_ID,
                    "AirDesk AI 操作审批",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "电脑端 AI 请求操控手机时的逐条确认弹窗"
                    enableVibration(true)
                }
                nm.createNotificationChannel(ch)
            }
        }
    }

    fun setAppForeground(context: Context, foreground: Boolean) {
        appForeground = foreground
        val appCtx = context.applicationContext
        mainHandler.post {
            reconcileFloatingPillLocked(appCtx)
        }
    }

    fun showConfirmPrompt(
        context: Context,
        confirmId: String,
        tool: String,
        summary: String,
        detail: String,
        timeoutMs: Int,
        suppressOverlayCard: Boolean = false
    ) {
        val appCtx = context.applicationContext
        ensureConfirmChannel(appCtx)

        // P2: Reuse notification ID for the same confirmId so reposts update in-place instead of leaking IDs.
        val nid = synchronized(activeConfirmNotifIds) {
            activeConfirmNotifIds.getOrPut(confirmId) {
                CONFIRM_NOTIF_BASE_ID + (notifSeq++ % 500)
            }
        }

        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

        val allowIntent = Intent(appCtx, MobileAgentActionReceiver::class.java).apply {
            action = MobileAgentActionReceiver.ACTION_ALLOW
            putExtra(MobileAgentActionReceiver.EXTRA_CONFIRM_ID, confirmId)
        }
        val denyIntent = Intent(appCtx, MobileAgentActionReceiver::class.java).apply {
            action = MobileAgentActionReceiver.ACTION_DENY
            putExtra(MobileAgentActionReceiver.EXTRA_CONFIRM_ID, confirmId)
        }
        val allowPi = PendingIntent.getBroadcast(appCtx, nid * 2, allowIntent, flags)
        val denyPi = PendingIntent.getBroadcast(appCtx, nid * 2 + 1, denyIntent, flags)

        try {
            if (NotificationManagerCompat.from(appCtx).areNotificationsEnabled()) {
                val notif = NotificationCompat.Builder(appCtx, CONFIRM_CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setContentTitle("电脑 AI 请求操作手机")
                    .setContentText(summary.take(140))
                    .setStyle(NotificationCompat.BigTextStyle().bigText("$summary\n$detail".take(600)))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_ALARM)
                    .setTimeoutAfter(timeoutMs.toLong().coerceAtLeast(5000L))
                    .setAutoCancel(true)
                    .addAction(0, "允许", allowPi)
                    .addAction(0, "拒绝", denyPi)
                    .build()
                NotificationManagerCompat.from(appCtx).notify(nid, notif)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to post confirm notification: ${e.message}")
        }

        if (!suppressOverlayCard &&
            (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(appCtx))
        ) {
            mainHandler.post {
                showOverlayConfirmCard(appCtx, confirmId, tool, summary, detail, timeoutMs)
            }
        }
    }

    fun dismissPrompt(context: Context, confirmId: String) {
        val appCtx = context.applicationContext
        val nid = synchronized(activeConfirmNotifIds) {
            activeConfirmNotifIds.remove(confirmId)
        }
        if (nid != null) {
            try {
                NotificationManagerCompat.from(appCtx).cancel(nid)
            } catch (_: Exception) {}
        }
        mainHandler.post {
            if (overlayConfirmId == confirmId) {
                removeOverlayConfirmCard(appCtx)
            }
        }
    }

    fun dismissAllPrompts(context: Context) {
        val appCtx = context.applicationContext
        val ids = synchronized(activeConfirmNotifIds) {
            val copy = activeConfirmNotifIds.values.toList()
            activeConfirmNotifIds.clear()
            copy
        }
        for (nid in ids) {
            try {
                NotificationManagerCompat.from(appCtx).cancel(nid)
            } catch (_: Exception) {}
        }
        mainHandler.post {
            removeOverlayConfirmCard(appCtx)
        }
    }

    fun updateFloatingPill(context: Context, visible: Boolean, statusText: String, paused: Boolean) {
        val appCtx = context.applicationContext
        pillRequestedVisible = visible
        pillStatusText = statusText
        overlayPillPaused = paused
        mainHandler.post {
            reconcileFloatingPillLocked(appCtx)
        }
    }

    private fun reconcileFloatingPillLocked(appCtx: Context) {
        val canOverlay = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(appCtx)
        // Only show native overlay pill while AirDesk is in the background; foreground uses Flutter AgentStatusPill.
        val shouldShow = pillRequestedVisible && !appForeground && canOverlay
        if (!shouldShow) {
            removeOverlayPill(appCtx)
            return
        }
        val paused = overlayPillPaused
        val strokeColor = Color.parseColor(if (paused) "#F59E0B" else "#DC2626")
        val labelText = "MCP"
        val actionText = if (paused) "开启" else "熔断"
        val actionBgNormal = Color.parseColor(if (paused) "#2563EB" else "#DC2626")
        val actionBgPressed = Color.parseColor(if (paused) "#1D4ED8" else "#B91C1C")

        val existing = overlayPillView
        if (existing != null && overlayPillLabel != null) {
            overlayPillLabel?.text = labelText
            overlayPillPauseBtn?.text = actionText
            overlayPillPauseBtn?.background = makePressDrawable(
                actionBgNormal,
                actionBgPressed,
                dp(appCtx, 12f).toFloat()
            )
            overlayPillBg?.setStroke(dp(appCtx, 1.2f), strokeColor)
            val lp = overlayPillLayoutParams
            val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            if (lp != null && wm != null) {
                clampPillPosition(wm, appCtx, existing, lp)
                try {
                    wm.updateViewLayout(existing, lp)
                } catch (_: Exception) {}
            }
            return
        }

        try {
            val wm = appCtx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
            val bg = GradientDrawable().apply {
                cornerRadius = dp(appCtx, 20f).toFloat()
                setColor(Color.parseColor("#EB16181D"))
                setStroke(dp(appCtx, 1.2f), strokeColor)
            }
            val container = LinearLayout(appCtx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(appCtx, 10f), dp(appCtx, 5f), dp(appCtx, 6f), dp(appCtx, 5f))
                background = bg
            }
            val label = TextView(appCtx).apply {
                text = labelText
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(appCtx, 2f), 0, dp(appCtx, 8f), 0)
            }
            val actionBtn = TextView(appCtx).apply {
                text = actionText
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(appCtx, 9f), dp(appCtx, 4f), dp(appCtx, 9f), dp(appCtx, 4f))
                background = makePressDrawable(
                    actionBgNormal,
                    actionBgPressed,
                    dp(appCtx, 12f).toFloat()
                )
                setOnClickListener { v ->
                    v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                    if (overlayPillPaused) {
                        MobileAgentEventBus.emit(mapOf("event" to "toggle_pause"))
                    } else {
                        MobileAgentEventBus.emit(mapOf("event" to "emergency_stop"))
                    }
                }
            }
            container.addView(label)
            container.addView(actionBtn)

            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                @Suppress("DEPRECATION")
                WindowManager.LayoutParams.TYPE_PHONE
            }
            val lp = WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT
            ).apply {
                title = PILL_WINDOW_TITLE
                gravity = Gravity.TOP or Gravity.LEFT
                x = dp(appCtx, 12f)
                y = dp(appCtx, 56f)
            }
            clampPillPosition(wm, appCtx, container, lp)

            // Allow dragging the pill anywhere by grabbing its MCP label area.
            var startX = 0
            var startY = 0
            var downRawX = 0f
            var downRawY = 0f
            val touchSlop = dp(appCtx, 6f)
            label.setOnTouchListener { _, ev ->
                when (ev.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        startX = lp.x
                        startY = lp.y
                        downRawX = ev.rawX
                        downRawY = ev.rawY
                        true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = (ev.rawX - downRawX).toInt()
                        val dy = (ev.rawY - downRawY).toInt()
                        if (abs(dx) > touchSlop || abs(dy) > touchSlop) {
                            lp.x = startX + dx
                            lp.y = startY + dy
                            clampPillPosition(wm, appCtx, container, lp)
                            try {
                                wm.updateViewLayout(container, lp)
                            } catch (_: Exception) {}
                        }
                        true
                    }
                    else -> false
                }
            }

            wm.addView(container, lp)
            overlayPillView = container
            overlayPillLabel = label
            overlayPillPauseBtn = actionBtn
            overlayPillBg = bg
            overlayPillLayoutParams = lp
        } catch (e: Exception) {
            Log.w(TAG, "Failed to add floating pill overlay: ${e.message}")
        }
    }

    private fun removeOverlayPill(context: Context) {
        val v = overlayPillView ?: return
        overlayPillView = null
        overlayPillLabel = null
        overlayPillPauseBtn = null
        overlayPillBg = null
        overlayPillLayoutParams = null
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            wm?.removeViewImmediate(v)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to remove floating pill overlay: ${e.message}")
        }
    }

    private fun showOverlayConfirmCard(
        context: Context,
        confirmId: String,
        tool: String,
        summary: String,
        detail: String,
        timeoutMs: Int
    ) {
        removeOverlayConfirmCard(context)
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
            val (screenWidthPx, _) = getOverlayScreenSize(wm, context)
            val cardWidthPx = min(max(dp(context, 240f), screenWidthPx - dp(context, 32f)), dp(context, 400f))
            val safeTimeoutMs = timeoutMs.coerceAtLeast(3000)
            val createdAtMs = System.currentTimeMillis()
            var decided = false

            val card = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(context, 16f), dp(context, 14f), dp(context, 16f), dp(context, 14f))
                background = GradientDrawable().apply {
                    cornerRadius = dp(context, 16f).toFloat()
                    setColor(Color.parseColor("#F714161B"))
                    setStroke(dp(context, 1.2f), Color.parseColor("#3B82F6"))
                }
            }

            val headerRow = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val titleView = TextView(context).apply {
                text = "电脑 AI 请求操作 ($tool)"
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setTypeface(null, Typeface.BOLD)
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val countdownView = TextView(context).apply {
                text = "${ceil(safeTimeoutMs / 1000.0).toInt()}s"
                setTextColor(Color.parseColor("#93C5FD"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setTypeface(null, Typeface.BOLD)
            }
            headerRow.addView(titleView)
            headerRow.addView(countdownView)

            val summaryView = TextView(context).apply {
                text = summary.take(140)
                setTextColor(Color.parseColor("#F3F4F6"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTypeface(null, Typeface.BOLD)
                setPadding(0, dp(context, 6f), 0, dp(context, 2f))
            }
            val detailView = TextView(context).apply {
                text = detail.take(240)
                setTextColor(Color.parseColor("#9CA3AF"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setPadding(0, 0, 0, dp(context, 10f))
            }

            // Progress bar track + fill
            val barTrack = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    dp(context, 3f)
                ).apply {
                    bottomMargin = dp(context, 12f)
                }
                background = GradientDrawable().apply {
                    cornerRadius = dp(context, 2f).toFloat()
                    setColor(Color.parseColor("#2A2E37"))
                }
            }
            val barFill = View(context).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f)
                background = GradientDrawable().apply {
                    cornerRadius = dp(context, 2f).toFloat()
                    setColor(Color.parseColor("#3B82F6"))
                }
            }
            val barRest = View(context).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 0f)
            }
            barTrack.addView(barFill)
            barTrack.addView(barRest)

            val btnRow = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.END
            }

            fun dispatchDecision(view: View, approved: Boolean) {
                if (decided) return
                decided = true
                view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                dismissPrompt(context, confirmId)
                MobileAgentEventBus.emit(
                    mapOf(
                        "event" to "confirm_decision",
                        "confirmId" to confirmId,
                        "approved" to approved
                    )
                )
            }

            val denyBtn = TextView(context).apply {
                text = "拒绝"
                gravity = Gravity.CENTER
                minWidth = dp(context, 84f)
                minHeight = dp(context, 44f)
                setTextColor(Color.parseColor("#FCA5A5"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(context, 16f), dp(context, 8f), dp(context, 16f), dp(context, 8f))
                background = makePressDrawable(
                    Color.parseColor("#1AEF4444"),
                    Color.parseColor("#44EF4444"),
                    dp(context, 10f).toFloat(),
                    dp(context, 1f),
                    Color.parseColor("#66FCA5A5")
                )
                setOnClickListener { v -> dispatchDecision(v, false) }
            }
            val allowBtn = TextView(context).apply {
                text = "允许本次"
                gravity = Gravity.CENTER
                minWidth = dp(context, 104f)
                minHeight = dp(context, 44f)
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(context, 18f), dp(context, 8f), dp(context, 18f), dp(context, 8f))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginStart = dp(context, 10f)
                }
                background = makePressDrawable(
                    Color.parseColor("#2563EB"),
                    Color.parseColor("#1D4ED8"),
                    dp(context, 10f).toFloat()
                )
                setOnClickListener { v -> dispatchDecision(v, true) }
            }

            btnRow.addView(denyBtn)
            btnRow.addView(allowBtn)
            card.addView(headerRow)
            card.addView(summaryView)
            if (detail.isNotBlank()) card.addView(detailView)
            card.addView(barTrack)
            card.addView(btnRow)

            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                @Suppress("DEPRECATION")
                WindowManager.LayoutParams.TYPE_PHONE
            }
            val lp = WindowManager.LayoutParams(
                cardWidthPx,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT
            ).apply {
                title = CONFIRM_WINDOW_TITLE
                gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                y = dp(context, 72f)
            }
            wm.addView(card, lp)
            overlayConfirmView = card
            overlayConfirmId = confirmId

            val tick = object : Runnable {
                override fun run() {
                    if (overlayConfirmId != confirmId || overlayConfirmView == null) return
                    val elapsed = System.currentTimeMillis() - createdAtMs
                    val remain = (safeTimeoutMs - elapsed).coerceAtLeast(0L)
                    countdownView.text = "${ceil(remain / 1000.0).toInt()}s"
                    val ratio = (remain.toFloat() / safeTimeoutMs.toFloat()).coerceIn(0f, 1f)
                    (barFill.layoutParams as? LinearLayout.LayoutParams)?.weight = ratio
                    (barRest.layoutParams as? LinearLayout.LayoutParams)?.weight = 1f - ratio
                    barTrack.requestLayout()
                    if (remain > 0L) {
                        mainHandler.postDelayed(this, 200L)
                    } else if (!decided) {
                        decided = true
                        dismissPrompt(context, confirmId)
                        MobileAgentEventBus.emit(
                            mapOf(
                                "event" to "confirm_decision",
                                "confirmId" to confirmId,
                                "approved" to false
                            )
                        )
                    }
                }
            }
            overlayConfirmTickRunnable = tick
            mainHandler.postDelayed(tick, 200L)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to show overlay confirm card: ${e.message}")
        }
    }

    private fun removeOverlayConfirmCard(context: Context) {
        overlayConfirmTickRunnable?.let {
            mainHandler.removeCallbacks(it)
        }
        overlayConfirmTickRunnable = null
        val v = overlayConfirmView ?: return
        overlayConfirmView = null
        overlayConfirmId = null
        try {
            val wm = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
            wm?.removeViewImmediate(v)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to remove overlay confirm card: ${e.message}")
        }
    }
}

/**
 * Foreground Service keeping the AirDesk WebRTC + Mobile MCP channel alive while
 * the user switches to other apps for Tier 2 automation, with a persistent status
 * notification and one-tap Emergency Stop button.
 */
class MobileAgentForegroundService : Service() {
    companion object {
        private const val TAG = "AirDeskMobileAgentFgs"
        private const val CHANNEL_ID = "airdesk_mobile_agent_fgs"
        private const val NOTIF_ID = 49001
        const val EXTRA_STATUS_TEXT = "status_text"
        const val EXTRA_WITH_MEDIA_PROJECTION = "with_media_projection"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var hasMediaProjectionType: Boolean = false
            private set

        private val serviceGen = AtomicLong(0L)
        private val mpReadyLock = Any()
        private val mpReadyCallbacks = mutableListOf<(Boolean) -> Unit>()
        private val mainHandler = Handler(Looper.getMainLooper())

        fun startAndAwaitMediaProjectionReady(
            context: Context,
            statusText: String,
            timeoutMs: Long = 2000L,
            callback: (Boolean) -> Unit
        ) {
            if (isRunning && hasMediaProjectionType) {
                mainHandler.post { callback(true) }
                return
            }
            var completed = false
            lateinit var wrapped: (Boolean) -> Unit
            val timeoutRunnable = Runnable {
                val shouldNotify = synchronized(mpReadyLock) {
                    if (completed) false else {
                        completed = true
                        mpReadyCallbacks.remove(wrapped)
                        true
                    }
                }
                if (shouldNotify) callback(hasMediaProjectionType)
            }
            wrapped = { ready ->
                val shouldNotify = synchronized(mpReadyLock) {
                    if (completed) false else {
                        completed = true
                        true
                    }
                }
                if (shouldNotify) {
                    mainHandler.removeCallbacks(timeoutRunnable)
                    mainHandler.post { callback(ready) }
                }
            }
            synchronized(mpReadyLock) {
                if (isRunning && hasMediaProjectionType) {
                    completed = true
                    mainHandler.post { callback(true) }
                    return
                }
                mpReadyCallbacks.add(wrapped)
            }
            mainHandler.postDelayed(timeoutRunnable, timeoutMs)
            start(context, statusText, withMediaProjection = true)
        }

        private fun notifyMediaProjectionReady(ready: Boolean) {
            val cbs = synchronized(mpReadyLock) {
                val copy = mpReadyCallbacks.toList()
                mpReadyCallbacks.clear()
                copy
            }
            for (cb in cbs) {
                cb(ready)
            }
        }

        fun start(context: Context, statusText: String, withMediaProjection: Boolean = false) {
            val appCtx = context.applicationContext
            // If service is already running and does not need a type upgrade for MediaProjection,
            // update the notification in-place instead of calling startForegroundService() from background.
            if (isRunning && (!withMediaProjection || hasMediaProjectionType)) {
                try {
                    val nm = NotificationManagerCompat.from(appCtx)
                    if (nm.areNotificationsEnabled()) {
                        nm.notify(NOTIF_ID, buildStaticNotification(appCtx, statusText))
                    }
                    return
                } catch (_: Exception) {}
            }
            val intent = Intent(appCtx, MobileAgentForegroundService::class.java).apply {
                putExtra(EXTRA_STATUS_TEXT, statusText)
                putExtra(EXTRA_WITH_MEDIA_PROJECTION, withMediaProjection)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appCtx.startForegroundService(intent)
                } else {
                    appCtx.startService(intent)
                }
            } catch (e: Exception) {
                Log.w(TAG, "startForegroundService skipped/failed: ${e.message}")
                if (withMediaProjection) notifyMediaProjectionReady(false)
            }
        }

        fun stop(context: Context) {
            isRunning = false
            hasMediaProjectionType = false
            notifyMediaProjectionReady(false)
            try {
                context.applicationContext.stopService(
                    Intent(context.applicationContext, MobileAgentForegroundService::class.java)
                )
            } catch (_: Exception) {}
        }

        private fun buildStaticNotification(context: Context, statusText: String): Notification {
            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
            val openAppIntent = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            val openPi = PendingIntent.getActivity(context, 1, openAppIntent, piFlags)

            val estopIntent = Intent(context, MobileAgentActionReceiver::class.java).apply {
                action = MobileAgentActionReceiver.ACTION_ESTOP
            }
            val estopPi = PendingIntent.getBroadcast(context, 2, estopIntent, piFlags)

            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_manage)
                .setContentTitle("AirDesk 反向 AI 通道")
                .setContentText(statusText)
                .setOngoing(true)
                .setContentIntent(openPi)
                .addAction(0, "一键熔断", estopPi)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build()
        }
    }

    private var myServiceGen: Long = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        myServiceGen = serviceGen.incrementAndGet()
        val statusText = intent?.getStringExtra(EXTRA_STATUS_TEXT)
            ?.takeIf { it.isNotBlank() }
            ?: "AirDesk 反向 AI 通道运行中"
        val withProjection = intent?.getBooleanExtra(EXTRA_WITH_MEDIA_PROJECTION, false) == true

        ensureChannel()
        val notification = buildStaticNotification(this, statusText)

        val wasRunning = isRunning
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                var fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                if (withProjection) {
                    fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                }
                startForeground(NOTIF_ID, notification, fgsType)
                hasMediaProjectionType = withProjection
            } else {
                startForeground(NOTIF_ID, notification)
                hasMediaProjectionType = withProjection
            }
            isRunning = true
            if (withProjection) notifyMediaProjectionReady(true)
        } catch (e: Exception) {
            Log.w(TAG, "startForeground failed (withProjection=$withProjection): ${e.message}")
            // P2-5: If upgrading an already-running FGS to MEDIA_PROJECTION fails,
            // fall back to CONNECTED_DEVICE instead of killing the running channel service.
            if (withProjection && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                hasMediaProjectionType = false
                notifyMediaProjectionReady(false)
                if (wasRunning) {
                    try {
                        startForeground(
                            NOTIF_ID,
                            notification,
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                        )
                        isRunning = true
                        return START_NOT_STICKY
                    } catch (_: Exception) {}
                }
            }
            isRunning = false
            hasMediaProjectionType = false
            notifyMediaProjectionReady(false)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                stopSelf()
                return START_NOT_STICKY
            }
            try {
                startForeground(NOTIF_ID, notification)
                isRunning = true
            } catch (_: Exception) {
                stopSelf()
                return START_NOT_STICKY
            }
        }
        return START_NOT_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        MobileAgentPromptController.reclampOverlays(this)
    }

    override fun onDestroy() {
        // P2: Only tear down global state if no newer FGS instance superseded this one.
        if (myServiceGen == serviceGen.get()) {
            isRunning = false
            hasMediaProjectionType = false
            notifyMediaProjectionReady(false)
            MobileScreenCaptureHelper.stop()
            MobileAgentPromptController.dismissAllPrompts(this)
            MobileAgentPromptController.updateFloatingPill(this, false, "", false)
        }
        super.onDestroy()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                val ch = NotificationChannel(
                    CHANNEL_ID,
                    "AirDesk 反向 AI 通道",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "保持电脑端 AI 与手机的加密 MCP 通道在后台稳定运行"
                }
                nm.createNotificationChannel(ch)
            }
        }
    }
}
