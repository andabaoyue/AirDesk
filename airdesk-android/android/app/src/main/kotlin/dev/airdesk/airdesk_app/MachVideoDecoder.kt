package dev.airdesk.airdesk_app

import android.media.MediaCodec
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import io.flutter.plugin.common.BasicMessageChannel
import io.flutter.plugin.common.BinaryCodec
import io.flutter.view.TextureRegistry
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.ArrayDeque
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * AirDesk v0.28.0 — Hardware MediaCodec + Flutter SurfaceProducer zero-copy decoder for Mach Phase 2.
 * Receives assembled [16B header + Annex-B NAL] frames over BinaryCodec BasicMessageChannel.
 *
 * Maintains paired [availableInputIndices] and [pendingFrames] queues serialized on [codecHandler]
 * so async MediaCodec input buffers are never leaked when frames arrive after onInputBufferAvailable,
 * and properly calls start() after flush() so async callbacks resume cleanly.
 */
class MachVideoDecoder(
    private val textureRegistry: TextureRegistry,
    private val onEvent: (Map<String, Any>) -> Unit
) {
    private var surfaceProducer: TextureRegistry.SurfaceProducer? = null
    private var codec: MediaCodec? = null
    private var handlerThread: HandlerThread? = null
    private var codecHandler: Handler? = null

    private val running = AtomicBoolean(false)
    private val awaitingKeyframe = AtomicBoolean(true)
    private val decodedFrames = AtomicInteger(0)
    private val droppedFrames = AtomicInteger(0)
    @Volatile private var lastPliRequestAtMs: Long = 0L
    private val pliCooldownMs: Long = 1000L
    private val keyframeWatchdogMs: Long = 1200L
    private val keyframeWatchdog = Runnable {
        if (running.get() && awaitingKeyframe.get()) {
            requestKeyframeWithCooldown("keyframe_watchdog", force = true)
        }
    }

    private val queueLock = Any()
    private val availableInputIndices = ArrayDeque<Int>()
    private val pendingFrames = ArrayDeque<EncodedFrame>()
    private val maxPendingFrames = 4

    @Volatile private var currentMime: String = MediaFormat.MIMETYPE_VIDEO_HEVC
    @Volatile private var currentWidth: Int = 1920
    @Volatile private var currentHeight: Int = 1080
    @Volatile private var decoderName: String = ""

    private data class EncodedFrame(
        val ptsUs: Long,
        val width: Int,
        val height: Int,
        val isKeyframe: Boolean,
        val data: ByteArray
    )

    fun attachBinaryChannel(messenger: io.flutter.plugin.common.BinaryMessenger) {
        BasicMessageChannel(
            messenger,
            "dev.airdesk.app/mach_video_frames",
            BinaryCodec.INSTANCE
        ).setMessageHandler { message, reply ->
            if (message != null && running.get()) {
                enqueueBinaryEnvelope(message)
            }
            reply.reply(null)
        }
    }

    fun start(codecName: String, width: Int, height: Int): Long {
        stop()
        currentMime = when (codecName.lowercase()) {
            "av1" -> "video/av01"
            "h264", "avc" -> MediaFormat.MIMETYPE_VIDEO_AVC
            else -> MediaFormat.MIMETYPE_VIDEO_HEVC
        }
        currentWidth = width.coerceIn(320, 7680)
        currentHeight = height.coerceIn(240, 4320)

        val producer = textureRegistry.createSurfaceProducer()
        producer.setSize(currentWidth, currentHeight)
        producer.setCallback(object : TextureRegistry.SurfaceProducer.Callback {
            override fun onSurfaceCleanup() {
                codecHandler?.post { releaseCodecOnly() } ?: releaseCodecOnly()
            }

            override fun onSurfaceAvailable() {
                if (running.get()) {
                    awaitingKeyframe.set(true)
                    codecHandler?.post {
                        configureCodecOnSurface(producer)
                        onEvent(mapOf("kind" to "mach_surface_recreated"))
                    }
                }
            }
        })
        surfaceProducer = producer

        val ht = HandlerThread("AirDeskMachDecoder", android.os.Process.THREAD_PRIORITY_DISPLAY)
        ht.start()
        handlerThread = ht
        val handler = Handler(ht.looper)
        codecHandler = handler

        running.set(true)
        awaitingKeyframe.set(true)
        decodedFrames.set(0)
        droppedFrames.set(0)
        synchronized(queueLock) {
            availableInputIndices.clear()
            pendingFrames.clear()
        }

        handler.post { configureCodecOnSurface(producer) }
        return producer.id()
    }

    private fun requestKeyframeWithCooldown(reason: String, force: Boolean = false) {
        if (!running.get()) return
        val now = android.os.SystemClock.elapsedRealtime()
        if (!force && now - lastPliRequestAtMs < pliCooldownMs) {
            return
        }
        lastPliRequestAtMs = now
        onEvent(mapOf("kind" to "mach_request_pli", "reason" to reason))
        codecHandler?.let { h ->
            h.removeCallbacks(keyframeWatchdog)
            h.postDelayed(keyframeWatchdog, keyframeWatchdogMs)
        }
    }

    private fun extractDisplaySize(format: MediaFormat): Pair<Int, Int> {
        var w = 0
        var h = 0
        if (format.containsKey("crop-left") && format.containsKey("crop-right")) {
            w = format.getInteger("crop-right") - format.getInteger("crop-left") + 1
        }
        if (w <= 0 && format.containsKey(MediaFormat.KEY_WIDTH)) {
            w = format.getInteger(MediaFormat.KEY_WIDTH)
        }
        if (format.containsKey("crop-top") && format.containsKey("crop-bottom")) {
            h = format.getInteger("crop-bottom") - format.getInteger("crop-top") + 1
        }
        if (h <= 0 && format.containsKey(MediaFormat.KEY_HEIGHT)) {
            h = format.getInteger(MediaFormat.KEY_HEIGHT)
        }
        return Pair(w, h)
    }

    private fun configureCodecOnSurface(producer: TextureRegistry.SurfaceProducer) {
        releaseCodecOnly()
        try {
            val surface = producer.surface
            val mc = MediaCodec.createDecoderByType(currentMime)
            decoderName = mc.name
            val fmt = MediaFormat.createVideoFormat(currentMime, currentWidth, currentHeight)
            fmt.setInteger(MediaFormat.KEY_PRIORITY, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                fmt.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            }
            // Best-effort vendor low-latency keys
            try { fmt.setInteger("vendor.qti-ext-dec-low-latency.enable", 1) } catch (_: Throwable) {}
            try { fmt.setInteger("vendor.rtc-ext-dec-low-latency.enable", 1) } catch (_: Throwable) {}
            try { fmt.setInteger("vendor.low-latency.enable", 1) } catch (_: Throwable) {}

            mc.setCallback(object : MediaCodec.Callback() {
                override fun onInputBufferAvailable(c: MediaCodec, index: Int) {
                    if (!running.get() || c !== codec) return
                    synchronized(queueLock) {
                        availableInputIndices.addLast(index)
                    }
                    drainInputBuffers()
                }

                override fun onOutputBufferAvailable(
                    c: MediaCodec,
                    index: Int,
                    info: MediaCodec.BufferInfo
                ) {
                    if (!running.get() || c !== codec) return
                    try {
                        c.releaseOutputBuffer(index, true)
                        decodedFrames.incrementAndGet()
                    } catch (_: Throwable) {}
                }

                override fun onError(c: MediaCodec, e: MediaCodec.CodecException) {
                    onEvent(mapOf("kind" to "mach_decoder_error", "message" to (e.message ?: "codec_error")))
                }

                override fun onOutputFormatChanged(c: MediaCodec, format: MediaFormat) {
                    if (!running.get() || c !== codec) return
                    val (w, h) = extractDisplaySize(format)
                    if (w > 0 && h > 0 && (w != currentWidth || h != currentHeight)) {
                        currentWidth = w
                        currentHeight = h
                        try { surfaceProducer?.setSize(w, h) } catch (_: Throwable) {}
                        onEvent(mapOf("kind" to "mach_format_changed", "width" to w, "height" to h))
                    }
                }
            }, codecHandler)

            mc.configure(fmt, surface, null, 0)
            mc.start()
            codec = mc
        } catch (t: Throwable) {
            onEvent(mapOf("kind" to "mach_decoder_error", "message" to (t.message ?: "configure_failed")))
        }
    }

    /**
     * Always invoked on [codecHandler] thread to pair available input indices with queued frames.
     */
    private fun drainInputBuffers() {
        val mc = codec ?: return
        if (!running.get()) return
        while (true) {
            val pair: Pair<Int, EncodedFrame>? = synchronized(queueLock) {
                if (availableInputIndices.isEmpty() || pendingFrames.isEmpty()) {
                    null
                } else {
                    Pair(availableInputIndices.removeFirst(), pendingFrames.removeFirst())
                }
            }
            if (pair == null) break
            val (index, frame) = pair
            try {
                val buf = mc.getInputBuffer(index) ?: continue
                buf.clear()
                if (frame.data.size > buf.remaining()) {
                    droppedFrames.incrementAndGet()
                    // Clear queued P-frames so subsequent frames referencing dropped data are never fed to MediaCodec.
                    synchronized(queueLock) {
                        pendingFrames.clear()
                    }
                    awaitingKeyframe.set(true)
                    requestKeyframeWithCooldown("input_too_large")
                    mc.queueInputBuffer(index, 0, 0, frame.ptsUs, 0)
                    continue
                }
                buf.put(frame.data)
                val flags = if (frame.isKeyframe) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                mc.queueInputBuffer(index, 0, frame.data.size, frame.ptsUs, flags)
            } catch (_: Throwable) {}
        }
    }

    private fun enqueueBinaryEnvelope(buf: ByteBuffer) {
        if (buf.remaining() <= 16) return
        val dup = buf.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        val ptsUs = dup.long
        val width = dup.short.toInt() and 0xffff
        val height = dup.short.toInt() and 0xffff
        val flags = dup.get().toInt() and 0xff
        // skip 3 reserved bytes
        dup.position(dup.position() + 3)
        val isKeyframe = (flags and 0x01) != 0
        if (awaitingKeyframe.get() && !isKeyframe) {
            return
        }
        val payload = ByteArray(dup.remaining())
        dup.get(payload)
        if (isKeyframe) {
            awaitingKeyframe.set(false)
            codecHandler?.removeCallbacks(keyframeWatchdog)
        }

        val frame = EncodedFrame(ptsUs, width, height, isKeyframe, payload)
        var shouldDrain = true
        synchronized(queueLock) {
            if (pendingFrames.size >= maxPendingFrames) {
                if (isKeyframe) {
                    // Fresh IDR resets the GOP cleanly without requesting another PLI.
                    droppedFrames.addAndGet(pendingFrames.size)
                    pendingFrames.clear()
                    pendingFrames.addLast(frame)
                } else {
                    // Drop the overflowing P-frame and purge queued P-frames to prevent corrupt reference feeding.
                    droppedFrames.addAndGet(pendingFrames.size + 1)
                    pendingFrames.clear()
                    awaitingKeyframe.set(true)
                    shouldDrain = false
                }
            } else {
                pendingFrames.addLast(frame)
            }
        }
        if (!shouldDrain) {
            requestKeyframeWithCooldown("queue_overflow")
            return
        }
        codecHandler?.post { drainInputBuffers() }
    }

    fun flush() {
        awaitingKeyframe.set(true)
        codecHandler?.post {
            synchronized(queueLock) {
                availableInputIndices.clear()
                pendingFrames.clear()
            }
            val mc = codec
            if (mc != null && running.get()) {
                try {
                    mc.flush()
                    // Async MediaCodec enters Flushed substate; start() is required to resume callbacks
                    mc.start()
                } catch (t: Throwable) {
                    onEvent(mapOf("kind" to "mach_decoder_error", "message" to (t.message ?: "flush_failed")))
                }
            }
        }
    }

    fun getStats(): Map<String, Any> = mapOf(
        "running" to running.get(),
        "decodedFrames" to decodedFrames.get(),
        "droppedFrames" to droppedFrames.get(),
        "width" to currentWidth,
        "height" to currentHeight,
        "decoderName" to decoderName
    )

    private fun releaseCodecOnly() {
        codecHandler?.removeCallbacks(keyframeWatchdog)
        synchronized(queueLock) {
            availableInputIndices.clear()
            pendingFrames.clear()
        }
        val c = codec
        codec = null
        if (c != null) {
            try { c.stop() } catch (_: Throwable) {}
            try { c.release() } catch (_: Throwable) {}
        }
    }

    fun stop() {
        running.set(false)
        codecHandler?.removeCallbacks(keyframeWatchdog)
        synchronized(queueLock) {
            availableInputIndices.clear()
            pendingFrames.clear()
        }
        // Detach old resources synchronously on the caller thread so an immediate start()
        // never has its newly created SurfaceProducer or MediaCodec clobbered by the old thread.
        val oldCodec = codec
        codec = null
        val oldProducer = surfaceProducer
        surfaceProducer = null
        val handler = codecHandler
        val ht = handlerThread
        codecHandler = null
        handlerThread = null

        val cleanupTask = Runnable {
            if (oldCodec != null) {
                try { oldCodec.stop() } catch (_: Throwable) {}
                try { oldCodec.release() } catch (_: Throwable) {}
            }
            try { oldProducer?.release() } catch (_: Throwable) {}
            try { ht?.quitSafely() } catch (_: Throwable) {}
        }
        if (handler != null && ht != null && ht.isAlive) {
            handler.post(cleanupTask)
        } else {
            cleanupTask.run()
        }
    }
}
