package dev.airdesk.airdesk_app

import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.EventChannel

/**
 * Thread-safe event bus forwarding Android native Mobile Agent events
 * (notification Allow/Deny decisions, floating E-Stop clicks, Accessibility
 * lifecycle, and heuristic external-touch detection) to Flutter's EventChannel.
 */
object MobileAgentEventBus {
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile
    private var sink: EventChannel.EventSink? = null

    fun attach(eventSink: EventChannel.EventSink?) {
        sink = eventSink
    }

    fun emit(payload: Map<String, Any?>) {
        mainHandler.post {
            try {
                sink?.success(payload)
            } catch (_: Exception) {}
        }
    }
}
