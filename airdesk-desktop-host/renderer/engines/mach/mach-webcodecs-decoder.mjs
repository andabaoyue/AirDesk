// AirDesk v0.28.0 — WebCodecs VideoDecoder + WebGL2 5-tap CAS / Canvas 2D renderer for Mach Phase 2
// Isolated inside engines/mach/ so EncodedVideoChunk { type: 'key' | 'delta' } never touches viewer.js.

import { resolveWebCodecsCodecString } from './mach-capability-probe.mjs';

const MACH_CAS_VERT_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = vec2(pos.x, 1.0 - pos.y);
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

const MACH_CAS_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
uniform vec2 uTexelSize;
uniform float uSharpness;
out vec4 fragColor;

void main() {
  vec4 center = texture(uTexture, vUv);
  if (uSharpness <= 0.001) {
    fragColor = center;
    return;
  }
  vec3 b = texture(uTexture, vUv + vec2(0.0, -uTexelSize.y)).rgb;
  vec3 d = texture(uTexture, vUv + vec2(-uTexelSize.x, 0.0)).rgb;
  vec3 e = center.rgb;
  vec3 f = texture(uTexture, vUv + vec2(uTexelSize.x, 0.0)).rgb;
  vec3 h = texture(uTexture, vUv + vec2(0.0, uTexelSize.y)).rgb;

  vec3 mn = min(e, min(min(b, d), min(f, h)));
  vec3 mx = max(e, max(max(b, d), max(f, h)));
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
  float peak = -1.0 / mix(8.0, 5.0, clamp(uSharpness, 0.0, 1.0));
  vec3 w = amp * peak;
  vec3 outRgb = clamp((e + (b + d + f + h) * w) / (1.0 + 4.0 * w), 0.0, 1.0);
  fragColor = vec4(outRgb, 1.0);
}
`;

export function createMachWebCodecsDecoder({
  canvas = null,
  VideoDecoderCtor = globalThis.VideoDecoder,
  EncodedVideoChunkCtor = globalThis.EncodedVideoChunk,
  nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setTimerFn = (fn, ms) => setTimeout(fn, ms),
  clearTimerFn = (id) => clearTimeout(id),
  onDimensions = null,
  onFirstFrame = null,
  onRequestPli = null,
  onSlowDecode = null,
  onError = null,
  maxQueueSize = 2,
  burstMaxQueueSize = 8,
  sustainedQueueSize = 3,
  sustainedQueueMs = 150,
  hardAbortQueueSize = 16,
  overflowPliCooldownMs = 1000,
  awaitingKeyWatchdogMs = 1200,
  slowDecodeThresholdMs = 12,
  slowDecodeWindowMs = 3000,
  preferWebGl2 = true,
  initialCasSharpness = 0.0,
} = {}) {
  const MAX_SUBMIT_MAP = 64;
  const effBurstMaxQueueSize = Math.max(maxQueueSize, Math.round(Number(burstMaxQueueSize) || 8));
  const effSustainedQueueSize = Math.max(1, Math.round(Number(sustainedQueueSize) || 3));
  const effSustainedQueueMs = Math.max(16, Math.round(Number(sustainedQueueMs) || 150));
  const effHardAbortQueueSize = Math.max(effBurstMaxQueueSize + 1, Math.round(Number(hardAbortQueueSize) || 16));
  const effOverflowPliCooldownMs = Math.max(200, Math.round(Number(overflowPliCooldownMs) || 1000));
  const effAwaitingKeyWatchdogMs = Math.max(200, Math.round(Number(awaitingKeyWatchdogMs) || 1200));

  let decoder = null;
  let ctx = null;
  let gl = null;
  let glProgram = null;
  let glVShader = null;
  let glFShader = null;
  let glTexture = null;
  let glUTexelSizeLoc = null;
  let glUSharpnessLoc = null;
  let glUTextureLoc = null;
  let glTried = false;
  let glReady = false;
  let glLost = false;
  let glContextLostHandler = null;
  let glContextRestoredHandler = null;
  let glClearLostTimer = null;
  let casSharpness = Math.max(0, Math.min(1, Number(initialCasSharpness) || 0));
  let targetBackingWidth = 0;
  let targetBackingHeight = 0;
  let activeConfigKey = '';
  let decodedFrames = 0;
  let droppedQueueFrames = 0;
  let coalescedFrames = 0;
  let videoWidth = 0;
  let videoHeight = 0;
  let slowStreakStartMs = 0;
  let lastDecodeMs = 0;
  let lastSubmitAt = 0;
  const submitTimes = new Map();
  let awaitingKey = true;
  let awaitingKeySinceMs = 0;
  let highQueueSinceMs = 0;
  let lastOverflowPliAt = 0;
  let lastPliSentAt = 0;
  let deferredPliTimer = null;
  let pendingFrame = null;
  let pendingFrameDecodeMs = 0;
  let pendingSinceMs = 0;
  let flushScheduled = false;
  let flushFallbackTimer = null;
  let flushChannel = null;

  function clearDeferredPliTimer() {
    if (deferredPliTimer !== null) {
      try {
        clearTimerFn(deferredPliTimer);
      } catch {}
      deferredPliTimer = null;
    }
  }

  function scheduleDeferredOverflowPli(delayMs) {
    if (deferredPliTimer !== null) return;
    const waitMs = Math.max(0, Math.round(Number(delayMs) || 0));
    deferredPliTimer = setTimerFn(() => {
      deferredPliTimer = null;
      if (!awaitingKey || !decoder || decoder.state !== 'configured') return;
      const t = nowMs();
      lastOverflowPliAt = t;
      lastPliSentAt = t;
      if (typeof onRequestPli === 'function') onRequestPli('decoder_queue_overflow');
    }, waitMs);
    if (deferredPliTimer && typeof deferredPliTimer.unref === 'function') {
      deferredPliTimer.unref();
    }
  }

  function clearPendingFrame() {
    flushScheduled = false;
    pendingSinceMs = 0;
    if (flushFallbackTimer !== null) {
      try {
        clearTimerFn(flushFallbackTimer);
      } catch {}
      flushFallbackTimer = null;
    }
    if (pendingFrame) {
      const stale = pendingFrame;
      pendingFrame = null;
      if (typeof stale.close === 'function') {
        try {
          stale.close();
        } catch {}
      }
    }
  }

  function closeFlushChannel() {
    if (flushChannel) {
      try {
        if (flushChannel.port1) {
          flushChannel.port1.onmessage = null;
          flushChannel.port1.close();
        }
        if (flushChannel.port2) flushChannel.port2.close();
      } catch {}
      flushChannel = null;
    }
  }

  function ensureFlushChannel() {
    if (flushChannel) return flushChannel;
    if (typeof MessageChannel === 'function') {
      try {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          flushPendingFrame();
        };
        if (typeof ch.port1.unref === 'function') ch.port1.unref();
        if (typeof ch.port2.unref === 'function') ch.port2.unref();
        flushChannel = ch;
        return flushChannel;
      } catch {
        flushChannel = null;
      }
    }
    return null;
  }

  function schedulePendingFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    const ch = ensureFlushChannel();
    if (ch && ch.port2) {
      try {
        ch.port2.postMessage(null);
        return;
      } catch {}
    }
    flushFallbackTimer = setTimerFn(() => {
      flushFallbackTimer = null;
      flushPendingFrame();
    }, 0);
    if (flushFallbackTimer && typeof flushFallbackTimer.unref === 'function') {
      flushFallbackTimer.unref();
    }
  }

  function updateHighQueueTracker(now) {
    const q = Number((decoder && decoder.decodeQueueSize) || 0);
    if (q > effSustainedQueueSize) {
      if (highQueueSinceMs === 0) highQueueSinceMs = now;
    } else {
      highQueueSinceMs = 0;
    }
    return q;
  }

  function computeFrameDecodeMs(frame, now) {
    const ts = frame && typeof frame.timestamp === 'number' ? frame.timestamp : null;
    if (ts !== null && submitTimes.has(ts)) {
      const submitAt = submitTimes.get(ts);
      submitTimes.delete(ts);
      for (const key of submitTimes.keys()) {
        if (key < ts) submitTimes.delete(key);
        else break;
      }
      return Math.max(0, now - submitAt);
    }
    return Math.max(0, now - lastSubmitAt);
  }

  function teardownGl() {
    glReady = false;
    if (gl) {
      try {
        if (glTexture) gl.deleteTexture(glTexture);
        if (glProgram) gl.deleteProgram(glProgram);
        if (glVShader) gl.deleteShader(glVShader);
        if (glFShader) gl.deleteShader(glFShader);
      } catch {}
    }
    glTexture = null;
    glProgram = null;
    glVShader = null;
    glFShader = null;
  }

  function compileGlPipeline(glCtx) {
    if (!glCtx || typeof glCtx.createShader !== 'function') return false;
    try {
      const vs = glCtx.createShader(glCtx.VERTEX_SHADER);
      glCtx.shaderSource(vs, MACH_CAS_VERT_SRC);
      glCtx.compileShader(vs);
      if (!glCtx.getShaderParameter(vs, glCtx.COMPILE_STATUS)) {
        glCtx.deleteShader(vs);
        return false;
      }
      const fs = glCtx.createShader(glCtx.FRAGMENT_SHADER);
      glCtx.shaderSource(fs, MACH_CAS_FRAG_SRC);
      glCtx.compileShader(fs);
      if (!glCtx.getShaderParameter(fs, glCtx.COMPILE_STATUS)) {
        glCtx.deleteShader(vs);
        glCtx.deleteShader(fs);
        return false;
      }
      const prog = glCtx.createProgram();
      glCtx.attachShader(prog, vs);
      glCtx.attachShader(prog, fs);
      glCtx.linkProgram(prog);
      if (!glCtx.getProgramParameter(prog, glCtx.LINK_STATUS)) {
        glCtx.deleteProgram(prog);
        glCtx.deleteShader(vs);
        glCtx.deleteShader(fs);
        return false;
      }
      const tex = glCtx.createTexture();
      glCtx.bindTexture(glCtx.TEXTURE_2D, tex);
      glCtx.texParameteri(glCtx.TEXTURE_2D, glCtx.TEXTURE_WRAP_S, glCtx.CLAMP_TO_EDGE);
      glCtx.texParameteri(glCtx.TEXTURE_2D, glCtx.TEXTURE_WRAP_T, glCtx.CLAMP_TO_EDGE);
      glCtx.texParameteri(glCtx.TEXTURE_2D, glCtx.TEXTURE_MIN_FILTER, glCtx.LINEAR);
      glCtx.texParameteri(glCtx.TEXTURE_2D, glCtx.TEXTURE_MAG_FILTER, glCtx.LINEAR);
      glVShader = vs;
      glFShader = fs;
      glProgram = prog;
      glTexture = tex;
      glUTexelSizeLoc = glCtx.getUniformLocation(prog, 'uTexelSize');
      glUSharpnessLoc = glCtx.getUniformLocation(prog, 'uSharpness');
      glUTextureLoc = glCtx.getUniformLocation(prog, 'uTexture');
      glReady = true;
      return true;
    } catch {
      teardownGl();
      return false;
    }
  }

  function ensureRenderer() {
    if (glReady && gl && !glLost) return 'webgl2';
    if (ctx) return '2d';
    if (!canvas || typeof canvas.getContext !== 'function') return 'none';
    if (preferWebGl2 && !glTried) {
      glTried = true;
      try {
        const candidate = canvas.getContext('webgl2', {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          desynchronized: true,
          powerPreference: 'high-performance',
        });
        const isRealWebGl2 = Boolean(
          candidate && typeof candidate.createShader === 'function' && typeof candidate.texImage2D === 'function'
        );
        if (isRealWebGl2) {
          if (compileGlPipeline(candidate)) {
            gl = candidate;
            if (typeof canvas.addEventListener === 'function') {
              let glLostTimer = null;
              const clearGlLostTimer = () => {
                if (glLostTimer) {
                  clearTimeout(glLostTimer);
                  glLostTimer = null;
                }
              };
              glContextLostHandler = (e) => {
                if (e && typeof e.preventDefault === 'function') e.preventDefault();
                glLost = true;
                clearPendingFrame();
                teardownGl();
                clearGlLostTimer();
                // B1-9: Fall back cleanly if WebGL2 context does not recover within 2s.
                glLostTimer = setTimeout(() => {
                  glLostTimer = null;
                  if (glLost && typeof onError === 'function') {
                    onError(new Error('webgl_context_lost_unrecovered'));
                  }
                }, 2000);
              };
              glContextRestoredHandler = () => {
                clearGlLostTimer();
                glLost = false;
                if (!gl || !compileGlPipeline(gl)) {
                  if (typeof onError === 'function') {
                    onError(new Error('webgl_context_lost_unrecovered'));
                  }
                }
              };
              glClearLostTimer = clearGlLostTimer;
              canvas.addEventListener('webglcontextlost', glContextLostHandler);
              canvas.addEventListener('webglcontextrestored', glContextRestoredHandler);
            }
            return 'webgl2';
          }
          // Per HTML Canvas spec, once getContext('webgl2') succeeds, getContext('2d') on the
          // same canvas permanently returns null. Surface an explicit error instead of black-screening.
          teardownGl();
          gl = null;
          if (typeof onError === 'function') {
            onError(new Error('webgl2_pipeline_failed'));
          }
          return 'none';
        }
      } catch {
        teardownGl();
        gl = null;
      }
    }
    if (!ctx) {
      try {
        ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      } catch {
        ctx = null;
      }
    }
    return ctx ? '2d' : 'none';
  }

  function syncCanvasBackingStore(srcW, srcH) {
    if (!canvas) return { drawW: srcW, drawH: srcH };
    const drawW = targetBackingWidth > 0 ? targetBackingWidth : srcW;
    const drawH = targetBackingHeight > 0 ? targetBackingHeight : srcH;
    if (drawW > 0 && drawH > 0 && (canvas.width !== drawW || canvas.height !== drawH)) {
      canvas.width = drawW;
      canvas.height = drawH;
    }
    return { drawW, drawH };
  }

  function drawFrameWebGl2(frame, srcW, srcH, drawW, drawH) {
    if (!gl || !glReady || glLost) return false;
    try {
      gl.viewport(0, 0, drawW, drawH);
      gl.useProgram(glProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, glTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      if (glUTextureLoc !== null) gl.uniform1i(glUTextureLoc, 0);
      // Sample 5-tap CAS neighborhood at source VideoFrame texel spacing while writing to physical backing pixels
      if (glUTexelSizeLoc !== null) gl.uniform2f(glUTexelSizeLoc, 1.0 / srcW, 1.0 / srcH);
      if (glUSharpnessLoc !== null) gl.uniform1f(glUSharpnessLoc, casSharpness);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return true;
    } catch {
      return false;
    }
  }

  function renderFrame(frame, elapsed) {
    try {
      lastDecodeMs = elapsed;
      const w = frame.displayWidth || frame.codedWidth || 0;
      const h = frame.displayHeight || frame.codedHeight || 0;
      if (w > 0 && h > 0 && (w !== videoWidth || h !== videoHeight)) {
        videoWidth = w;
        videoHeight = h;
        syncCanvasBackingStore(w, h);
        if (typeof onDimensions === 'function') onDimensions({ width: w, height: h });
      }
      if (w > 0 && h > 0) {
        const { drawW, drawH } = syncCanvasBackingStore(w, h);
        const mode = ensureRenderer();
        if (mode === 'webgl2') {
          drawFrameWebGl2(frame, w, h, drawW, drawH);
        } else if (mode === '2d' && ctx) {
          ctx.drawImage(frame, 0, 0, drawW, drawH);
        }
      }
      decodedFrames += 1;
      if (decodedFrames === 1 && typeof onFirstFrame === 'function') {
        onFirstFrame({ width: videoWidth, height: videoHeight });
      }

      const now = nowMs();
      if (elapsed > slowDecodeThresholdMs) {
        if (!slowStreakStartMs) slowStreakStartMs = now;
        else if (now - slowStreakStartMs >= slowDecodeWindowMs && typeof onSlowDecode === 'function') {
          slowStreakStartMs = 0;
          onSlowDecode({ decodeMs: elapsed });
        }
      } else {
        slowStreakStartMs = 0;
      }
    } finally {
      if (frame && typeof frame.close === 'function') {
        try {
          frame.close();
        } catch {}
      }
    }
  }

  function flushPendingFrame() {
    flushScheduled = false;
    if (flushFallbackTimer !== null) {
      try {
        clearTimerFn(flushFallbackTimer);
      } catch {}
      flushFallbackTimer = null;
    }
    const frame = pendingFrame;
    if (!frame) {
      pendingSinceMs = 0;
      return;
    }
    pendingFrame = null;
    pendingSinceMs = 0;
    renderFrame(frame, pendingFrameDecodeMs);
  }

  function handleOutputFrame(frame) {
    const now = nowMs();
    const q = updateHighQueueTracker(now);
    const elapsed = computeFrameDecodeMs(frame, now);

    // Burst mode: newer frames are already waiting in the decoder queue -> coalesce stale frame
    // via zero-rAF MessageChannel macrotask (with 8ms slow-decode starvation protection).
    if (q > 0) {
      if (pendingFrame) {
        const stale = pendingFrame;
        pendingFrame = null;
        if (typeof stale.close === 'function') {
          try {
            stale.close();
          } catch {}
        }
        coalescedFrames += 1;
      }
      pendingFrame = frame;
      pendingFrameDecodeMs = elapsed;
      if (pendingSinceMs === 0) pendingSinceMs = now;
      if (now - pendingSinceMs >= 8) {
        flushPendingFrame();
      } else {
        schedulePendingFlush();
      }
      return;
    }

    // Normal mode (q === 0) or final frame of a burst: close any superseded pendingFrame and draw immediately (0.0ms added delay).
    if (pendingFrame) {
      const stale = pendingFrame;
      pendingFrame = null;
      pendingSinceMs = 0;
      flushScheduled = false;
      if (flushFallbackTimer !== null) {
        try {
          clearTimerFn(flushFallbackTimer);
        } catch {}
        flushFallbackTimer = null;
      }
      if (typeof stale.close === 'function') {
        try {
          stale.close();
        } catch {}
      }
      coalescedFrames += 1;
    }
    renderFrame(frame, elapsed);
  }

  function setCasSharpness(val) {
    const n = Number(val);
    casSharpness = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    return casSharpness;
  }

  function setRenderBackingSize(width, height) {
    const bw = Math.max(0, Math.round(Number(width) || 0));
    const bh = Math.max(0, Math.round(Number(height) || 0));
    targetBackingWidth = bw;
    targetBackingHeight = bh;
    if (bw > 0 && bh > 0 && canvas && (canvas.width !== bw || canvas.height !== bh)) {
      canvas.width = bw;
      canvas.height = bh;
    }
    return { width: targetBackingWidth, height: targetBackingHeight };
  }

  function configure({ codec = 'hevc', chroma = '420', bitDepth = 8, width = 0, height = 0 } = {}) {
    if (!VideoDecoderCtor || !EncodedVideoChunkCtor) {
      if (typeof onError === 'function') onError(new Error('webcodecs_unavailable'));
      return false;
    }
    const codecStr = resolveWebCodecsCodecString({ codec, chroma, bitDepth });
    const nextKey = `${codecStr}|${width}x${height}`;
    if (decoder && decoder.state === 'configured' && activeConfigKey === nextKey) {
      return true;
    }
    if (!decoder || decoder.state === 'closed') {
      decoder = new VideoDecoderCtor({
        output: handleOutputFrame,
        error: (err) => {
          if (typeof onError === 'function') onError(err);
        },
      });
    } else if (decoder.state === 'configured') {
      clearPendingFrame();
      try {
        decoder.reset();
      } catch {}
    }
    clearPendingFrame();
    clearDeferredPliTimer();
    submitTimes.clear();
    highQueueSinceMs = 0;
    // Omitting `description` instructs WebCodecs to parse Annex-B bitstreams with inline VPS/SPS/PPS on keyframes.
    const cfg = {
      codec: codecStr,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
      ...(width > 0 && height > 0 ? { codedWidth: width, codedHeight: height } : {}),
    };
    decoder.configure(cfg);
    activeConfigKey = nextKey;
    awaitingKey = true;
    awaitingKeySinceMs = nowMs();
    return true;
  }

  function decodeFrame(assembled) {
    if (!decoder || decoder.state !== 'configured' || !assembled || !assembled.data) {
      return false;
    }
    const now = nowMs();
    const q = updateHighQueueTracker(now);

    if (awaitingKey) {
      if (!assembled.keyframe) {
        const lastRefAt = Math.max(awaitingKeySinceMs, lastPliSentAt);
        if (now - lastRefAt >= effAwaitingKeyWatchdogMs) {
          lastPliSentAt = now;
          if (typeof onRequestPli === 'function') onRequestPli('awaiting_key_watchdog');
        }
        return false;
      }
    }

    const isBurstOverload = q > effBurstMaxQueueSize;
    const isSustainedOverload = highQueueSinceMs > 0 && now - highQueueSinceMs >= effSustainedQueueMs;
    if (!assembled.keyframe && (isBurstOverload || isSustainedOverload)) {
      const canSendOverflowPli = lastOverflowPliAt === 0 || now - lastOverflowPliAt >= effOverflowPliCooldownMs;
      if (canSendOverflowPli) {
        droppedQueueFrames += 1;
        awaitingKey = true;
        awaitingKeySinceMs = now;
        highQueueSinceMs = 0;
        lastOverflowPliAt = now;
        lastPliSentAt = now;
        if (typeof onRequestPli === 'function') onRequestPli('decoder_queue_overflow');
        return false;
      }
      if (q > effHardAbortQueueSize) {
        droppedQueueFrames += 1;
        awaitingKey = true;
        awaitingKeySinceMs = now;
        highQueueSinceMs = 0;
        scheduleDeferredOverflowPli(effOverflowPliCooldownMs - (now - lastOverflowPliAt));
        return false;
      }
      // Cooldown window with burstMaxQueueSize < q <= hardAbortQueueSize:
      // keep reference chain intact and let hardware decoder drain without freezing.
    }

    try {
      const ts = assembled.ptsUs || 0;
      lastSubmitAt = now;
      submitTimes.set(ts, now);
      if (submitTimes.size > MAX_SUBMIT_MAP) {
        submitTimes.delete(submitTimes.keys().next().value);
      }
      const chunk = new EncodedVideoChunkCtor({
        type: assembled.keyframe ? 'key' : 'delta',
        timestamp: ts,
        data: assembled.data,
      });
      decoder.decode(chunk);
      if (assembled.keyframe) {
        awaitingKey = false;
        awaitingKeySinceMs = 0;
        clearDeferredPliTimer();
      }
      return true;
    } catch (err) {
      if (typeof onError === 'function') onError(err);
      return false;
    }
  }

  function close() {
    activeConfigKey = '';
    awaitingKey = true;
    awaitingKeySinceMs = 0;
    highQueueSinceMs = 0;
    lastOverflowPliAt = 0;
    lastPliSentAt = 0;
    slowStreakStartMs = 0;
    videoWidth = 0;
    videoHeight = 0;
    clearPendingFrame();
    clearDeferredPliTimer();
    closeFlushChannel();
    submitTimes.clear();
    if (canvas && typeof canvas.removeEventListener === 'function') {
      if (glContextLostHandler) canvas.removeEventListener('webglcontextlost', glContextLostHandler);
      if (glContextRestoredHandler) canvas.removeEventListener('webglcontextrestored', glContextRestoredHandler);
    }
    if (glClearLostTimer) {
      glClearLostTimer();
      glClearLostTimer = null;
    }
    glContextLostHandler = null;
    glContextRestoredHandler = null;
    teardownGl();
    gl = null;
    glTried = false;
    glLost = false;
    ctx = null;
    if (decoder) {
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {}
      decoder = null;
    }
  }

  function getStats() {
    return {
      decodedFrames,
      droppedQueueFrames,
      coalescedFrames,
      videoWidth,
      videoHeight,
      lastDecodeMs: Math.round(lastDecodeMs * 10) / 10,
      configured: Boolean(decoder && decoder.state === 'configured'),
      rendererMode: glReady && !glLost ? 'webgl2' : ctx ? '2d' : 'none',
      casSharpness,
    };
  }

  return {
    configure,
    decodeFrame,
    setCasSharpness,
    setRenderBackingSize,
    close,
    getStats,
  };
}
