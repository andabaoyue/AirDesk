// --- 编码器诊断快照（只读，排障用）---
// 目的：手机端看得到「编码器是谁、硬编还是软编」，但这条信息原本只通过
// `diag:tx` 发给手机，桌面上要判断「为什么码率上不去」时无从下手。
// 这里把渲染进程观测到的 outbound-rtp 字段留一份快照，由 /api/health 只读暴露。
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
  qualityLimitationReason: null,
  contentHint: null,
};

let snapshot = Object.assign({}, EMPTY);

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function strOrNull(v, maxLen = 64) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t) return null;
  return t.length > maxLen ? t.slice(0, maxLen) : t;
}

/**
 * Record one encoder observation from the renderer.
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
    fps: isNum(payload.txFps) ? Math.round(payload.txFps) : null,
    encodeMs: isNum(payload.encodeMs) ? payload.encodeMs : null,
    txKbps: isNum(payload.txKbps) ? Math.round(payload.txKbps) : null,
    qualityLimitationReason: strOrNull(payload.limit),
    contentHint: strOrNull(payload.contentHint),
  };
  return Object.assign({}, snapshot);
}

function getEncoderDiagnostics() {
  return Object.assign({}, snapshot);
}

function clearEncoderDiagnostics() {
  snapshot = Object.assign({}, EMPTY);
  return Object.assign({}, snapshot);
}

module.exports = {
  updateEncoderDiagnostics,
  getEncoderDiagnostics,
  clearEncoderDiagnostics,
};
