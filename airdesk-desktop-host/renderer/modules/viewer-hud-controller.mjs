/**
 * AirDesk v0.32.0 (Batch 12C) — Viewer HUD Telemetry & 4-Stage Latency Controller.
 *
 * Extracted from viewer.js via Strangler Fig pattern:
 * - Pure 4-stage latency breakdown formatting (Net RTT/2 + Encode + JitterBuffer + Decode)
 * - Health tier classification (good / warn / poor)
 * - Safe DOM text/class updates with zero innerHTML usage
 */

export function classifyHudHealthTier({ rttMs = null, jbMs = null } = {}) {
  if (rttMs === null && jbMs === null) return '';
  const rtt = typeof rttMs === 'number' && Number.isFinite(rttMs) ? rttMs : 0;
  const jb = typeof jbMs === 'number' && Number.isFinite(jbMs) ? jbMs : 0;
  if (rtt > 120 || jb > 75) return 'poor';
  if (rtt > 50 || jb > 35) return 'warn';
  return 'good';
}

export function formatLatencyBreakdown({
  rttMs = null,
  encodeMs = null,
  txHw = null,
  encoderName = '',
  fps = null,
  decodeMs = null,
  jbMs = null,
  jbTargetMs = null,
  healCount = 0,
  pathLabel = '',
  kbps = null,
} = {}) {
  const rttText = rttMs !== null ? `${rttMs}ms` : '--';
  const netMs = rttMs !== null ? Math.round((rttMs / 2) * 10) / 10 : null;
  const netText = netMs !== null ? `${netMs}ms` : '--';
  const encMs = encodeMs !== null ? Math.round(encodeMs * 10) / 10 : null;
  const encHwTag = txHw === true ? '硬编' : txHw === false ? '软编' : '';
  const encText = encMs !== null ? `${encMs}ms${encHwTag ? ` (${encHwTag})` : ''}` : '--';
  const fpsText = fps !== null ? `${fps}fps` : '--';
  const decText = decodeMs !== null ? `${decodeMs}ms` : '--';
  const jbText = jbMs !== null ? `${jbMs}ms` : '--';
  const jbTargetText = jbTargetMs !== null ? `${jbTargetMs}ms` : '--';
  const healTag = healCount > 0 ? ` · 自愈 ${healCount} 次` : '';
  const pathTag = pathLabel ? ` · 链路 ${pathLabel}` : '';
  const kbpsText = kbps !== null ? `${kbps}kbps` : '--';
  const parts = [netMs, encMs, jbMs, decodeMs].filter((v) => typeof v === 'number' && Number.isFinite(v));
  const totalMs = parts.length > 0 ? Math.round(parts.reduce((a, b) => a + b, 0) * 10) / 10 : null;
  const totalText = totalMs !== null ? `${totalMs}ms` : '--';
  const encNameText = encoderName || '--';
  const encWarn = txHw === false || (encMs !== null && encMs > 18);

  return {
    netMs,
    encMs,
    totalMs,
    netText,
    encText,
    jbText,
    jbTargetText,
    decText,
    totalText,
    encWarn,
    encNameText,
    inlineText: `RTT ${rttText} · ${fpsText} · ${kbpsText}`,
    tooltipText: `网络 ${netText} + 编码 ${encText} + 缓冲 ${jbText}(标:${jbTargetText}) + 解码 ${decText} ≈ 估 ${totalText}${healTag}${pathTag} | 编码器: ${encNameText}`,
    healthTier: classifyHudHealthTier({ rttMs, jbMs }),
  };
}

export function renderViewerHudTelemetry(els, metrics) {
  const fmt = formatLatencyBreakdown(metrics);
  if (els.vHudStats) {
    els.vHudStats.textContent = fmt.inlineText;
    els.vHudStats.title = fmt.tooltipText;
  }
  if (els.vLatNetVal) els.vLatNetVal.textContent = fmt.netText;
  if (els.vLatEncVal) {
    els.vLatEncVal.textContent = fmt.encText;
    els.vLatEncVal.classList.toggle('is-warn', fmt.encWarn);
    els.vLatEncVal.title = fmt.encNameText !== '--' ? `编码器: ${fmt.encNameText}` : '';
  }
  if (els.vLatJbVal) els.vLatJbVal.textContent = `${fmt.jbText} / 标 ${fmt.jbTargetText}`;
  if (els.vLatDecVal) els.vLatDecVal.textContent = fmt.decText;
  if (els.vLatTotalVal) els.vLatTotalVal.textContent = fmt.totalText;
  if (els.vHudHealthDot) {
    els.vHudHealthDot.className = fmt.healthTier ? `hud-health-dot ${fmt.healthTier}` : 'hud-health-dot';
  }
  if (els.vHudPeekDot) {
    els.vHudPeekDot.className = fmt.healthTier ? `peek-dot ${fmt.healthTier}` : 'peek-dot';
  }
  return fmt;
}
