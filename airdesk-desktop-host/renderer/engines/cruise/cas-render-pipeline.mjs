/**
 * AirDesk Cruise Engine — Lightweight WebGL2 5-tap AMD FidelityFX CAS Pipeline.
 *
 * Strictly scoped to Cruise mode (Mach engine bypasses this pipeline entirely).
 * - Driven by `video.requestVideoFrameCallback` (near-zero GPU wakeups on static frames).
 * - Preserves #viewerVideo layout & pointer/wheel/pointerLock events via an overlay canvas
 *   with `pointer-events: none` and `#viewerVideo.is-cas-backing { opacity: 0.001 }`.
 * - Handles `webglcontextlost` gracefully by instantly falling back to native <video>.
 */

export const CAS_LEVELS = Object.freeze({
  OFF: 'off',
  STANDARD: 'standard',
  TEXT: 'text',
});

const SHARPNESS_MAP = Object.freeze({
  [CAS_LEVELS.OFF]: 0.0,
  [CAS_LEVELS.STANDARD]: 0.45,
  [CAS_LEVELS.TEXT]: 0.80,
});

export function normalizeCasLevel(raw, fallback = CAS_LEVELS.STANDARD) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === CAS_LEVELS.OFF || s === CAS_LEVELS.STANDARD || s === CAS_LEVELS.TEXT) {
    return s;
  }
  return fallback;
}

export function getCasSharpness(level) {
  const norm = normalizeCasLevel(level, CAS_LEVELS.OFF);
  return SHARPNESS_MAP[norm] ?? 0.0;
}

/**
 * Compute exact CSS overlay geometry and backing store pixel dimensions
 * matching the rendered video content box for contain / cover / native scale modes.
 */
export function computeCasCanvasBackingSize({
  cssWidth,
  cssHeight,
  videoWidth,
  videoHeight,
  scaleMode = 'contain',
  dpr = 1,
}) {
  const wrapW = Math.max(0, Number(cssWidth) || 0);
  const wrapH = Math.max(0, Number(cssHeight) || 0);
  const vidW = Math.max(0, Number(videoWidth) || 0);
  const vidH = Math.max(0, Number(videoHeight) || 0);
  const rawDpr = Math.max(1.0, Number(dpr) || 1.0);
  const safeDpr = Math.min(2.0, rawDpr);

  if (wrapW <= 0 || wrapH <= 0) {
    return {
      cssLeft: 0,
      cssTop: 0,
      cssWidth: 0,
      cssHeight: 0,
      backingWidth: 0,
      backingHeight: 0,
    };
  }

  let renderW = wrapW;
  let renderH = wrapH;
  let cssLeft = 0;
  let cssTop = 0;
  let backingWidth = Math.max(1, Math.round(renderW * safeDpr));
  let backingHeight = Math.max(1, Math.round(renderH * safeDpr));

  if (vidW > 0 && vidH > 0) {
    const mode = scaleMode === 'cover' || scaleMode === 'native' ? scaleMode : 'contain';
    if (mode === 'native') {
      // Match viewer.js applyViewerScaleMode() & #viewerVideo flex-start (0, 0) 1:1 native layout
      renderW = Math.max(1, Math.round(vidW / rawDpr));
      renderH = Math.max(1, Math.round(vidH / rawDpr));
      cssLeft = 0;
      cssTop = 0;
      backingWidth = Math.max(1, Math.round(vidW));
      backingHeight = Math.max(1, Math.round(vidH));
    } else if (mode === 'cover') {
      const scale = Math.max(wrapW / vidW, wrapH / vidH);
      renderW = vidW * scale;
      renderH = vidH * scale;
      cssLeft = (wrapW - renderW) / 2;
      cssTop = (wrapH - renderH) / 2;
      backingWidth = Math.max(1, Math.round(renderW * safeDpr));
      backingHeight = Math.max(1, Math.round(renderH * safeDpr));
    } else {
      // contain
      const scale = Math.min(wrapW / vidW, wrapH / vidH);
      renderW = vidW * scale;
      renderH = vidH * scale;
      cssLeft = (wrapW - renderW) / 2;
      cssTop = (wrapH - renderH) / 2;
      backingWidth = Math.max(1, Math.round(renderW * safeDpr));
      backingHeight = Math.max(1, Math.round(renderH * safeDpr));
    }
  }

  return {
    cssLeft,
    cssTop,
    cssWidth: renderW,
    cssHeight: renderH,
    backingWidth,
    backingHeight,
  };
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  // Fullscreen single-triangle trick (vertices at (-1,-1), (3,-1), (-1,3))
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = vec2(pos.x, 1.0 - pos.y);
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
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

export function createCasRenderPipeline({
  videoEl,
  canvasEl,
  wrapEl,
  onFallback,
} = {}) {
  let enabled = false;
  let level = CAS_LEVELS.OFF;
  let scaleMode = 'contain';
  let gl = null;
  let program = null;
  let vShader = null;
  let fShader = null;
  let texture = null;
  let uTexelSizeLoc = null;
  let uSharpnessLoc = null;
  let uTextureLoc = null;
  let rvfcId = null;
  let rafId = null;
  let resizeObserver = null;
  let fallbackReason = null;
  let lastRenderMs = 0;
  let renderedFrames = 0;
  let lastVideoW = 0;
  let lastVideoH = 0;
  let contextLostBound = null;
  let disposed = false;

  function triggerFallback(reason) {
    fallbackReason = reason;
    stopLoop();
    teardownGl(false);
    if (canvasEl) {
      canvasEl.classList.remove('is-active');
    }
    if (videoEl) {
      videoEl.classList.remove('is-cas-backing');
    }
    enabled = false;
    if (typeof onFallback === 'function') {
      try {
        onFallback(reason);
      } catch {}
    }
  }

  function compileShader(ctx, shaderType, src) {
    const sh = ctx.createShader(shaderType);
    if (!sh) return null;
    ctx.shaderSource(sh, src);
    ctx.compileShader(sh);
    if (!ctx.getShaderParameter(sh, ctx.COMPILE_STATUS)) {
      ctx.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function initGl() {
    if (gl) return true;
    if (!canvasEl || typeof canvasEl.getContext !== 'function') {
      triggerFallback('no_webgl2');
      return false;
    }
    let ctx = null;
    try {
      ctx = canvasEl.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        desynchronized: true,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false,
      });
    } catch {
      ctx = null;
    }
    if (!ctx) {
      triggerFallback('no_webgl2');
      return false;
    }
    const vs = compileShader(ctx, ctx.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const fs = compileShader(ctx, ctx.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    if (!vs || !fs) {
      if (vs) ctx.deleteShader(vs);
      if (fs) ctx.deleteShader(fs);
      triggerFallback('shader_compile_failed');
      return false;
    }
    const prog = ctx.createProgram();
    ctx.attachShader(prog, vs);
    ctx.attachShader(prog, fs);
    ctx.linkProgram(prog);
    if (!ctx.getProgramParameter(prog, ctx.LINK_STATUS)) {
      ctx.deleteProgram(prog);
      ctx.deleteShader(vs);
      ctx.deleteShader(fs);
      triggerFallback('shader_compile_failed');
      return false;
    }
    const tex = ctx.createTexture();
    ctx.bindTexture(ctx.TEXTURE_2D, tex);
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.LINEAR);
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.LINEAR);

    gl = ctx;
    vShader = vs;
    fShader = fs;
    program = prog;
    texture = tex;
    uTextureLoc = ctx.getUniformLocation(prog, 'uTexture');
    uTexelSizeLoc = ctx.getUniformLocation(prog, 'uTexelSize');
    uSharpnessLoc = ctx.getUniformLocation(prog, 'uSharpness');

    if (!contextLostBound && canvasEl) {
      contextLostBound = (ev) => {
        try {
          ev.preventDefault();
        } catch {}
        triggerFallback('context_lost');
      };
      canvasEl.addEventListener('webglcontextlost', contextLostBound, false);
    }
    return true;
  }

  function teardownGl(loseContext = false) {
    if (canvasEl && contextLostBound) {
      canvasEl.removeEventListener('webglcontextlost', contextLostBound, false);
      contextLostBound = null;
    }
    if (gl) {
      try {
        if (texture) gl.deleteTexture(texture);
        if (program) gl.deleteProgram(program);
        if (vShader) gl.deleteShader(vShader);
        if (fShader) gl.deleteShader(fShader);
        if (loseContext) {
          const ext = gl.getExtension('WEBGL_lose_context');
          if (ext && typeof ext.loseContext === 'function') ext.loseContext();
        }
      } catch {}
    }
    if (canvasEl && !loseContext) {
      // Shrink backing store to 1x1 to release framebuffer VRAM while keeping WebGL2 context reusable
      canvasEl.width = 1;
      canvasEl.height = 1;
    }
    gl = null;
    program = null;
    vShader = null;
    fShader = null;
    texture = null;
    uTextureLoc = null;
    uTexelSizeLoc = null;
    uSharpnessLoc = null;
    lastVideoW = 0;
    lastVideoH = 0;
  }

  function syncLayout(nextScaleMode) {
    if (nextScaleMode) scaleMode = nextScaleMode;
    if (!canvasEl || !videoEl) return;
    const hostEl = wrapEl || videoEl.parentElement;
    if (!hostEl) return;
    const rect = hostEl.getBoundingClientRect();
    const layout = computeCasCanvasBackingSize({
      cssWidth: rect.width,
      cssHeight: rect.height,
      videoWidth: videoEl.videoWidth || 0,
      videoHeight: videoEl.videoHeight || 0,
      scaleMode,
      dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
    });
    if (layout.backingWidth > 0 && layout.backingHeight > 0) {
      canvasEl.style.left = `${layout.cssLeft}px`;
      canvasEl.style.top = `${layout.cssTop}px`;
      canvasEl.style.width = `${layout.cssWidth}px`;
      canvasEl.style.height = `${layout.cssHeight}px`;
      if (canvasEl.width !== layout.backingWidth || canvasEl.height !== layout.backingHeight) {
        canvasEl.width = layout.backingWidth;
        canvasEl.height = layout.backingHeight;
      }
    }
  }

  function renderFrame() {
    if (!enabled || !gl || !videoEl || !canvasEl) return;
    if (videoEl.readyState < 2 || videoEl.videoWidth <= 0 || videoEl.videoHeight <= 0) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      if (videoEl.videoWidth !== lastVideoW || videoEl.videoHeight !== lastVideoH) {
        lastVideoW = videoEl.videoWidth;
        lastVideoH = videoEl.videoHeight;
        syncLayout();
      }
      gl.viewport(0, 0, canvasEl.width, canvasEl.height);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoEl);
      gl.uniform1i(uTextureLoc, 0);
      gl.uniform2f(uTexelSizeLoc, 1.0 / videoEl.videoWidth, 1.0 / videoEl.videoHeight);
      gl.uniform1f(uSharpnessLoc, getCasSharpness(level));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      renderedFrames += 1;
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      lastRenderMs = Number((t1 - t0).toFixed(3));
    } catch {
      triggerFallback('context_lost');
    }
  }

  function scheduleNextFrame() {
    if (!enabled || disposed || !videoEl) return;
    if (typeof videoEl.requestVideoFrameCallback === 'function') {
      rvfcId = videoEl.requestVideoFrameCallback(() => {
        rvfcId = null;
        if (!enabled || disposed) return;
        renderFrame();
        scheduleNextFrame();
      });
    } else if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!enabled || disposed) return;
        renderFrame();
        scheduleNextFrame();
      });
    }
  }

  function stopLoop() {
    if (rvfcId !== null && videoEl && typeof videoEl.cancelVideoFrameCallback === 'function') {
      try {
        videoEl.cancelVideoFrameCallback(rvfcId);
      } catch {}
    }
    rvfcId = null;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(rafId);
      } catch {}
    }
    rafId = null;
  }

  function ensureResizeObserver() {
    if (resizeObserver || typeof ResizeObserver === 'undefined') return;
    const target = wrapEl || (videoEl && videoEl.parentElement);
    if (!target) return;
    resizeObserver = new ResizeObserver(() => {
      if (enabled) {
        syncLayout();
        renderFrame();
      }
    });
    resizeObserver.observe(target);
  }

  function disconnectResizeObserver() {
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {}
      resizeObserver = null;
    }
  }

  function setEnabled(nextEnabled) {
    disposed = false;
    const wantActive = Boolean(nextEnabled) && level !== CAS_LEVELS.OFF;
    if (!wantActive) {
      enabled = false;
      stopLoop();
      disconnectResizeObserver();
      if (canvasEl) canvasEl.classList.remove('is-active');
      if (videoEl) videoEl.classList.remove('is-cas-backing');
      return false;
    }
    if (!initGl()) return false;
    enabled = true;
    fallbackReason = null;
    ensureResizeObserver();
    syncLayout();
    if (canvasEl) canvasEl.classList.add('is-active');
    if (videoEl) videoEl.classList.add('is-cas-backing');
    renderFrame();
    stopLoop();
    scheduleNextFrame();
    return true;
  }

  function setLevel(nextLevel) {
    level = normalizeCasLevel(nextLevel, CAS_LEVELS.OFF);
    if (level === CAS_LEVELS.OFF) {
      setEnabled(false);
    } else if (enabled) {
      renderFrame();
    }
  }

  function getMetrics() {
    return {
      active: Boolean(enabled && gl),
      level,
      lastRenderMs,
      renderedFrames,
      fallbackReason,
    };
  }

  function dispose({ releaseContextPermanently = false } = {}) {
    disposed = true;
    enabled = false;
    stopLoop();
    disconnectResizeObserver();
    teardownGl(Boolean(releaseContextPermanently));
    if (canvasEl) canvasEl.classList.remove('is-active');
    if (videoEl) videoEl.classList.remove('is-cas-backing');
  }

  return {
    setEnabled,
    setLevel,
    syncLayout,
    getMetrics,
    dispose,
  };
}
