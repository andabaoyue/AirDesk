// AirDesk v0.28.0 — WebCodecs VideoDecoder + zero-copy Canvas 2D renderer for Mach Phase 2
// Isolated inside engines/mach/ so EncodedVideoChunk { type: 'key' | 'delta' } never touches viewer.js.

import { resolveWebCodecsCodecString } from './mach-capability-probe.mjs';

export function createMachWebCodecsDecoder({
  canvas = null,
  VideoDecoderCtor = globalThis.VideoDecoder,
  EncodedVideoChunkCtor = globalThis.EncodedVideoChunk,
  nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  onDimensions = null,
  onFirstFrame = null,
  onRequestPli = null,
  onSlowDecode = null,
  onError = null,
  maxQueueSize = 1,
  slowDecodeThresholdMs = 12,
  slowDecodeWindowMs = 3000,
} = {}) {
  let decoder = null;
  let ctx = null;
  let activeConfigKey = '';
  let decodedFrames = 0;
  let droppedQueueFrames = 0;
  let videoWidth = 0;
  let videoHeight = 0;
  let slowStreakStartMs = 0;
  let lastDecodeMs = 0;
  let lastSubmitAt = 0;
  let awaitingKey = true;

  function ensureCtx() {
    if (!ctx && canvas && typeof canvas.getContext === 'function') {
      ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    }
    return ctx;
  }

  function handleOutputFrame(frame) {
    try {
      const elapsed = Math.max(0, nowMs() - lastSubmitAt);
      lastDecodeMs = elapsed;
      const w = frame.displayWidth || frame.codedWidth || 0;
      const h = frame.displayHeight || frame.codedHeight || 0;
      if (w > 0 && h > 0 && (w !== videoWidth || h !== videoHeight)) {
        videoWidth = w;
        videoHeight = h;
        if (canvas) {
          canvas.width = w;
          canvas.height = h;
        }
        if (typeof onDimensions === 'function') onDimensions({ width: w, height: h });
      }
      const c = ensureCtx();
      if (c && w > 0 && h > 0) {
        c.drawImage(frame, 0, 0, w, h);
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
      try {
        decoder.reset();
      } catch {}
    }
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
    return true;
  }

  function decodeFrame(assembled) {
    if (!decoder || decoder.state !== 'configured' || !assembled || !assembled.data) {
      return false;
    }
    if (awaitingKey && !assembled.keyframe) {
      return false;
    }
    if (!assembled.keyframe && Number(decoder.decodeQueueSize || 0) > maxQueueSize) {
      droppedQueueFrames += 1;
      awaitingKey = true;
      if (typeof onRequestPli === 'function') onRequestPli('decoder_queue_overflow');
      return false;
    }
    try {
      lastSubmitAt = nowMs();
      const chunk = new EncodedVideoChunkCtor({
        type: assembled.keyframe ? 'key' : 'delta',
        timestamp: assembled.ptsUs || 0,
        data: assembled.data,
      });
      decoder.decode(chunk);
      if (assembled.keyframe) awaitingKey = false;
      return true;
    } catch (err) {
      if (typeof onError === 'function') onError(err);
      return false;
    }
  }

  function close() {
    activeConfigKey = '';
    awaitingKey = true;
    slowStreakStartMs = 0;
    videoWidth = 0;
    videoHeight = 0;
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
      videoWidth,
      videoHeight,
      lastDecodeMs: Math.round(lastDecodeMs * 10) / 10,
      configured: Boolean(decoder && decoder.state === 'configured'),
    };
  }

  return {
    configure,
    decodeFrame,
    close,
    getStats,
  };
}
