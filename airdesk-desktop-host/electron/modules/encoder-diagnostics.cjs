const fs = require('fs');
const path = require('path');

// --- 编码器与串流遥测诊断快照 + 环形 JSONL 日志（只读，排障用）---
// 目的：把渲染进程每 2s 观测到的 outbound-rtp + 接收端 diag:rx 留一份快照（由 /api/health 暴露），
// 并异步环形落盘到 userData/stream-telemetry.jsonl，方便事后复盘延迟飙升/卡顿瞬间。
//
// 只记录事实，不做判定：是否回退软编、要不要切 contentHint，仍由渲染进程决定。
const EMPTY = {
  at: null, // 最后一次上报时间（ms epoch）
  session: null, // 上报时的会话标记，用于区分不同连接
  encoder: null, // outbound-rtp.encoderImplementation
  powerEfficientEncoder: null, // 是否节能编码器（Chromium 的硬编判据）
  codec: null, // 协商出的编码格式，如 H264
  profile: null, // profile-level-id，如 42e01f
  frameWidth: null,
  frameHeight: null,
  fps: null,
  encodeMs: null,
  txKbps: null,
  rttMs: null,
  abrKbps: null,
  abrState: null,
  qualityLimitationReason: null,
  contentHint: null,
  pipeline: null, // 'mach_native' | 'mach_webrtc' | 'cruise_webrtc'
  chroma: null, // '444' | '420'
  bitDepth: null, // 8 | 10
  captureApi: null, // 'dxgi' | 'wgc' | 'chromium'
  fallbackReason: null,
  isWanPath: null,
  droppedDeltaFrames: null,
  congestionCeilingKbps: null,
  rx: null, // 接收端回传的解码/缓冲遥测（rxFps/decodeMs/decoder/hw/jbMs/jbTargetMs/jbMinMs/dropped/freezes/rxKbps/rttMs）
};

let snapshot = Object.assign({}, EMPTY);
let machTimeline = [];
let telemetryLogPath = null;
let telemetryMaxBytes = 512 * 1024; // 默认上限 512KB（约 1.5 小时 2s 采样）
let writeCount = 0;

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function strOrNull(v, maxLen = 64) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t) return null;
  return t.length > maxLen ? t.slice(0, maxLen) : t;
}

function sanitizeRxDiag(rx) {
  if (!rx || typeof rx !== 'object') return null;
  return {
    rxFps: isNum(rx.rxFps) ? Math.round(rx.rxFps) : null,
    decodeMs: isNum(rx.decodeMs) ? rx.decodeMs : null,
    decoder: strOrNull(rx.decoder, 64),
    hw: typeof rx.hw === 'boolean' ? rx.hw : null,
    jbMs: isNum(rx.jbMs) ? Math.round(rx.jbMs) : null,
    jbTargetMs: isNum(rx.jbTargetMs) ? Math.round(rx.jbTargetMs) : null,
    jbMinMs: isNum(rx.jbMinMs) ? Math.round(rx.jbMinMs) : null,
    dropped: isNum(rx.dropped) ? Math.round(rx.dropped) : null,
    freezes: isNum(rx.freezes) ? Math.round(rx.freezes) : null,
    rxKbps: isNum(rx.rxKbps) ? Math.round(rx.rxKbps) : null,
    rttMs: isNum(rx.rttMs) ? Math.round(rx.rttMs) : null,
    rendererMode: strOrNull(rx.rendererMode, 16),
    casSharpness: isNum(rx.casSharpness) ? Math.round(rx.casSharpness * 100) / 100 : null,
    reasmDrops: isNum(rx.reasmDrops) ? Math.round(rx.reasmDrops) : null,
    reasmPlis: isNum(rx.reasmPlis) ? Math.round(rx.reasmPlis) : null,
    decQueueDrops: isNum(rx.decQueueDrops) ? Math.round(rx.decQueueDrops) : null,
    reorderGraceTriggers: isNum(rx.reorderGraceTriggers) ? Math.round(rx.reorderGraceTriggers) : null,
    reorderGraceMaxWaitMs: isNum(rx.reorderGraceMaxWaitMs) ? Math.round(rx.reorderGraceMaxWaitMs) : null,
    coalescedFrames: isNum(rx.coalescedFrames) ? Math.round(rx.coalescedFrames) : null,
    canvasW: isNum(rx.canvasW) ? Math.round(rx.canvasW) : null,
    canvasH: isNum(rx.canvasH) ? Math.round(rx.canvasH) : null,
  };
}

function configureTelemetryLog(filePath, { maxBytes = 512 * 1024 } = {}) {
  telemetryLogPath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
  telemetryMaxBytes = isNum(maxBytes) && maxBytes >= 4096 ? Math.round(maxBytes) : 512 * 1024;
  writeCount = 0;
  return telemetryLogPath;
}

let telemetryWriteChain = Promise.resolve();

async function trimTelemetryLogIfNeededAsync(targetPath, maxBytes) {
  if (!targetPath) return;
  try {
    const stat = await fs.promises.stat(targetPath);
    if (stat.size <= maxBytes) return;
    const rawBuf = await fs.promises.readFile(targetPath);
    const keepFrom = Math.max(0, rawBuf.length - Math.floor(maxBytes * 0.6));
    const nlIdx = rawBuf.indexOf(0x0a, keepFrom);
    const trimmed = nlIdx >= 0 ? rawBuf.subarray(nlIdx + 1) : rawBuf.subarray(keepFrom);
    await fs.promises.writeFile(targetPath, trimmed);
  } catch {
    // Non-fatal: logging must never disturb streaming
  }
}

function appendTelemetryRecord(snap) {
  if (!telemetryLogPath) return;
  const targetPath = telemetryLogPath;
  const maxBytes = telemetryMaxBytes;
  const entry = {
    ts: new Date(snap.at).toISOString(),
    w: snap.frameWidth,
    h: snap.frameHeight,
    sourceW: snap.sourceW,
    sourceH: snap.sourceH,
    scaleDownBy: snap.scaleDownBy,
    txFps: snap.fps,
    encMs: snap.encodeMs,
    txKbps: snap.txKbps,
    rttMs: snap.rttMs,
    abrKbps: snap.abrKbps,
    abr: snap.abrState,
    limit: snap.qualityLimitationReason,
    pipeline: snap.pipeline,
    codec: snap.codec || null,
    encoder: snap.encoder || null,
    chroma: snap.chroma,
    bitDepth: snap.bitDepth,
    captureApi: snap.captureApi,
    fallbackReason: snap.fallbackReason,
    isWanPath: snap.isWanPath,
    droppedDeltaFrames: snap.droppedDeltaFrames,
    congestionCeilingKbps: snap.congestionCeilingKbps,
    rx: snap.rx,
  };
  const line = JSON.stringify(entry) + '\n';
  writeCount += 1;
  const shouldTrim = writeCount % 20 === 0 || maxBytes <= 16384;
  // B7-9: Serialize async telemetry writes so disk I/O never blocks the Electron main event loop.
  telemetryWriteChain = telemetryWriteChain
    .then(async () => {
      const dir = path.dirname(targetPath);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.appendFile(targetPath, line, 'utf8');
      if (shouldTrim) {
        await trimTelemetryLogIfNeededAsync(targetPath, maxBytes);
      }
    })
    .catch(() => {});
}

function flushTelemetryWrites() {
  return telemetryWriteChain;
}

/**
 * Record one encoder + stream telemetry observation from the renderer.
 * Returns the stored snapshot so the caller can confirm what landed.
 */
function updateEncoderDiagnostics(payload) {
  if (!payload || typeof payload !== 'object') return Object.assign({}, snapshot);
  snapshot = {
    at: Date.now(),
    session: strOrNull(payload.session, 80),
    encoder: strOrNull(payload.encoder),
    powerEfficientEncoder:
      typeof payload.hw === 'boolean'
        ? payload.hw
        : typeof payload.powerEfficientEncoder === 'boolean'
          ? payload.powerEfficientEncoder
          : null,
    codec: strOrNull(payload.codec),
    profile: strOrNull(payload.profile),
    frameWidth: isNum(payload.w) ? Math.round(payload.w) : null,
    frameHeight: isNum(payload.h) ? Math.round(payload.h) : null,
    sourceW: isNum(payload.sourceW) ? Math.round(payload.sourceW) : null,
    sourceH: isNum(payload.sourceH) ? Math.round(payload.sourceH) : null,
    scaleDownBy: isNum(payload.scaleDownBy) ? Math.round(payload.scaleDownBy * 100) / 100 : null,
    fps: isNum(payload.txFps) ? Math.round(payload.txFps) : null,
    encodeMs: isNum(payload.encodeMs) ? payload.encodeMs : null,
    txKbps: isNum(payload.txKbps) ? Math.round(payload.txKbps) : null,
    rttMs: isNum(payload.rttMs) ? Math.round(payload.rttMs) : null,
    abrKbps: isNum(payload.abrKbps) ? Math.round(payload.abrKbps) : null,
    abrState: strOrNull(payload.abrState, 32),
    qualityLimitationReason: strOrNull(payload.limit),
    contentHint: strOrNull(payload.contentHint),
    pipeline: strOrNull(payload.pipeline, 32),
    chroma: strOrNull(payload.chroma, 16),
    bitDepth: isNum(payload.bitDepth) ? Math.round(payload.bitDepth) : null,
    captureApi: strOrNull(payload.captureApi, 32),
    fallbackReason: strOrNull(payload.fallbackReason, 64),
    isWanPath: typeof payload.isWanPath === 'boolean' ? payload.isWanPath : null,
    droppedDeltaFrames: isNum(payload.droppedDeltaFrames) ? Math.round(payload.droppedDeltaFrames) : null,
    congestionCeilingKbps: isNum(payload.congestionCeilingKbps) ? Math.round(payload.congestionCeilingKbps) : null,
    rx: sanitizeRxDiag(payload.rx),
  };
  if (Array.isArray(payload.machTimeline)) {
    machTimeline = payload.machTimeline.slice(-120);
  } else if (payload.pipeline !== 'mach_native') {
    machTimeline = [];
  }
  appendTelemetryRecord(snapshot);
  return getEncoderDiagnostics();
}

function getEncoderDiagnostics() {
  return Object.assign({}, snapshot, { logPath: telemetryLogPath });
}

function getMachTimeline() {
  return machTimeline.slice();
}

function clearEncoderDiagnostics() {
  snapshot = Object.assign({}, EMPTY);
  machTimeline = [];
  return getEncoderDiagnostics();
}

module.exports = {
  configureTelemetryLog,
  updateEncoderDiagnostics,
  getEncoderDiagnostics,
  getMachTimeline,
  clearEncoderDiagnostics,
  flushTelemetryWrites,
};
