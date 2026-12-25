import {
  classifyCandidatePairPath,
  enhanceAudioOpusSdp,
  ensurePlayoutDelayExtInSdp,
  hasTurnServerInIceList,
  injectVideoBitrateFmtp,
  parseIceServerInput,
  shouldDropIceCandidate,
  sortPreferredVideoCodecs,
} from './modules/sdp-codec.mjs';
import {
  ENGINE_MODES,
  clampRefreshFps,
  isEncodeBottlenecked,
  normalizeEngineMode,
} from './engines/engine-contract.mjs';
import {
  CAS_LEVELS,
  computeCasCanvasBackingSize,
  createCasRenderPipeline,
  normalizeCasLevel,
} from './engines/cruise/cas-render-pipeline.mjs';
import {
  normalizeCodecCapabilities,
  probeClientHardwareVideoDecoders,
  resolveCruiseSmartCodec,
} from './engines/cruise/codec-capability-probe.mjs';
import {
  applyEngineModeToDocument,
  initEngineModeSwitcher,
  readMachTrafficGuardEnabled,
  readStoredEngineMode,
  writeStoredEngineMode,
} from './modules/mode-switcher-ui.mjs';
import {
  KEY_REMAP_MODES,
  normalizeKeyRemapMode,
  remapKeyCode,
  shouldSwapCmdCtrl,
} from './modules/key-remap.mjs';
import { createMachFrameReassembler } from './engines/mach/mach-packet.mjs';
import { formatMachPipelineBadge } from './engines/mach/mach-negotiator.mjs';
import { probeClientMachWebCodecsCaps } from './engines/mach/mach-capability-probe.mjs';
import { createMachWebCodecsDecoder } from './engines/mach/mach-webcodecs-decoder.mjs';
import {
  createTrafficMeter,
  formatTrafficBytes,
  formatTrafficRate,
  formatTrafficDuration,
} from './modules/traffic-meter.mjs';
import { createJitterBufferGuard } from './modules/jitter-buffer-guard.mjs';
import {
  VIEWER_DC_LABELS,
  VIEWER_LATENCY_MODES,
  VIEWER_PRESET_GROUPS,
  VIEWER_SCENE_PRESETS,
  buildSafeSnapshotDataUrl,
  buildViewerJoinPayload,
  buildViewerPolicyPayload,
  clampWheelDelta,
  computeNormalizedPoint,
  decodeRelayShareToken,
  isModifierKeyCode,
  mapMouseButton,
  normalizeCursorShape,
  normalizeRelSensitivity,
  filterPointerLockDelta,
  normalizeResolution,
  normalizeSignalingWsUrl,
  normalizeWheelDelta,
  isViewerPointerLockHotkey,
  parseViewerDisplaySwitchHotkey,
} from './modules/viewer-protocol.mjs';
import {
  createCursorStallDetector,
  createEscapeHoldExitController,
  createHiddenCursorHintController,
  resolveViewerCursorStyle,
  shouldCompositeRemoteCursor,
} from './modules/input-guard.mjs';
import {
  canRenegotiateInPlace,
  createAgentRpcTransport,
  normalizeAgentBridgeMode,
} from './modules/agent-rpc.mjs';
import {
  probeRelayHealth,
  fetchRelayIceServers,
  probeTurnRelayReachability,
  formatRelayProbeFeedback,
  probeRelayHosts,
} from './modules/signaling-client.mjs';
import { analyzeIceDiagnostics } from './modules/ice-diagnostics.mjs';
import { createAgentWssE2eeChannel } from './modules/agent-wss-e2ee.mjs';

const el = (id) => document.getElementById(id);

const vModeDirectBtn = el('vModeDirectBtn');
const vModeRelayBtn = el('vModeRelayBtn');
const vDirectFields = el('vDirectFields');
const vRelayFields = el('vRelayFields');
const vHostIpInput = el('vHostIpInput');
const vHostPortInput = el('vHostPortInput');
const vRelayUrlInput = el('vRelayUrlInput');
const vBtnTestRelayHealth = el('vBtnTestRelayHealth');
const vBtnImportShareToken = el('vBtnImportShareToken');
const vManualTokenRow = el('vManualTokenRow');
const vManualTokenInput = el('vManualTokenInput');
const vBtnApplyManualToken = el('vBtnApplyManualToken');
const vBtnCancelManualToken = el('vBtnCancelManualToken');
const vRelayProbeHint = el('vRelayProbeHint');
const vIceDiagBanner = el('vIceDiagBanner');
const vIceDiagTitle = el('vIceDiagTitle');
const vIceDiagAdvice = el('vIceDiagAdvice');
const vBtnSwitchAgentWss = el('vBtnSwitchAgentWss');
const viewerCasCanvas = el('viewerCasCanvas');
const vHudCruiseCasSelect = el('vHudCruiseCasSelect');
const vHudCruiseSmartHevcCheck = el('vHudCruiseSmartHevcCheck');
const vHudCruiseCodecStatus = el('vHudCruiseCodecStatus');

const STORAGE_CRUISE_CAS_KEY = 'airdesk_cruise_cas_level_v1';
const STORAGE_CRUISE_SMART_HEVC_KEY = 'airdesk_cruise_smart_hevc_v1';

let cruiseCasLevel = normalizeCasLevel(
  typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_CRUISE_CAS_KEY) : null,
  CAS_LEVELS.STANDARD
);
let cruiseSmartHevcEnabled =
  typeof localStorage === 'undefined' ? true : localStorage.getItem(STORAGE_CRUISE_SMART_HEVC_KEY) !== '0';
let localClientVideoDecoders = { hevcHw: false, av1Hw: false, h264Hw: true };
let remoteHostVideoEncoders = null;
let remoteHostPlatform = '';
let remoteHostMachNative = null;
let clientMachWebCodecsCaps = null;
let clientMachWebCodecsCapsPromise = null;
const STORAGE_MACH_LOCAL_CURSOR_KEY = 'airdesk.viewer.machLocalCursorMode';
let machVideoDc = null;
let machNativeActive = false;
let machFirstFrameRendered = false;
let showLocalCursorMode = (() => {
  try {
    const raw = localStorage.getItem(STORAGE_MACH_LOCAL_CURSOR_KEY);
    return raw === 'show' || raw === 'hide' ? raw : 'auto';
  } catch {
    return 'auto';
  }
})();
let lastSentCursorComposite = null;
let lastAutoShowLocalCursor = null;
let lastRemoteCursorShape = 'default';
let remoteSecureDesktopActive = false;
let machNativeMeta = {
  pipeline: 'mach_webrtc',
  chroma: '420',
  bitDepth: 8,
  fallbackReason: '',
};
let machFirstFrameTimer = null;
const viewerMachCanvas = document.getElementById('viewerMachCanvas');
let machWebCodecsDecoder = null;
const machFrameReassembler = createMachFrameReassembler({
  pliStormThreshold: 10,
  onFrame: (assembled) => {
    if (machWebCodecsDecoder) machWebCodecsDecoder.decodeFrame(assembled);
  },
  onRequestPli: ({ reason, lastFrameId }) => {
    sendReliable({ t: 'video:pli', reason: reason || 'mach_loss', lastFrameId });
  },
  onPliStorm: ({ reason }) => {
    deactivateMachNativePipeline('pli_storm_' + (reason || 'loss'), true);
  },
});

clientMachWebCodecsCapsPromise = probeClientMachWebCodecsCaps()
  .then((caps) => {
    clientMachWebCodecsCaps = caps;
    return caps;
  })
  .catch(() => null);

function updateMachPipelineBadgeUi() {
  const badgeEl = document.getElementById('vMachHudPipelineBadge');
  if (!badgeEl) return;
  const label = formatMachPipelineBadge(machNativeMeta);
  const zhFallback = machNativeMeta.fallbackReason
    ? formatFallbackReasonZh(machNativeMeta.fallbackReason)
    : '';
  badgeEl.textContent = zhFallback ? `${label} · ${zhFallback}` : label;
}

const cursorStallDetector = createCursorStallDetector({
  onStateChange: () => {
    syncViewerCursorStyle();
    renderCursorHintBar();
  },
});

const hiddenCursorHint = createHiddenCursorHintController({
  onStateChange: () => {
    renderCursorHintBar();
  },
});

function getCursorGuardContext() {
  return {
    rttMs: latestRttMs,
    controlEnabled: Boolean(controlEnabled),
    pointerLocked: Boolean(viewerVideo && document.pointerLockElement === viewerVideo),
    secureDesktop: Boolean(remoteSecureDesktopActive),
  };
}

function syncViewerCursorStyle() {
  if (!viewerVideo) return;
  const pointerLocked = Boolean(document.pointerLockElement === viewerVideo);
  const next = resolveViewerCursorStyle({
    connected: Boolean(pc),
    controlEnabled: Boolean(controlEnabled),
    pointerLocked,
    inputStalled: cursorStallDetector.getState().stalled,
    machNativeActive: Boolean(machNativeActive),
    machFirstFrameRendered: Boolean(machFirstFrameRendered),
    showLocalCursorMode,
    rttMs: latestRttMs,
    lastRemoteCursorShape,
    prevShowLocal: lastAutoShowLocalCursor,
    normalizeShape: normalizeCursorShape,
  });
  if (next !== null) {
    viewerVideo.style.cursor = next;
  }
  if (pc && machNativeActive && reliableDc && reliableDc.readyState === 'open') {
    const wantComposite = shouldCompositeRemoteCursor({
      machNativeActive: Boolean(machNativeActive),
      pointerLocked,
      rttMs: latestRttMs,
      showLocalCursorMode,
      lastRemoteCursorShape,
      prevShowLocal: lastAutoShowLocalCursor,
    });
    if (!pointerLocked && lastRemoteCursorShape !== 'none') {
      lastAutoShowLocalCursor = !wantComposite;
    }
    if (wantComposite !== lastSentCursorComposite) {
      lastSentCursorComposite = wantComposite;
      sendReliable({ t: 'policy', cursorComposite: wantComposite, cursorOnly: true });
    }
  }
}

function renderCursorHintBar() {
  if (!vHudCursorHintBar || !vHudCursorHintText) return;
  const stallState = cursorStallDetector.getState();
  const hiddenState = hiddenCursorHint.getState();
  if (!pc || !controlEnabled || (viewerVideo && document.pointerLockElement === viewerVideo)) {
    vHudCursorHintBar.style.display = 'none';
    vHudCursorHintBar.classList.remove('is-warn');
    return;
  }
  if (stallState.stalled) {
    vHudCursorHintText.textContent =
      '远程鼠标未响应：当前前台窗口可能启用了内核反作弊/输入保护（如 Vanguard/ACE），或游戏要求「锁定鼠标」相对输入';
    if (vHudCursorHintLockBtn) vHudCursorHintLockBtn.textContent = '尝试锁定鼠标';
    if (vHudCursorHintDismissBtn) vHudCursorHintDismissBtn.textContent = '忽略';
    vHudCursorHintBar.classList.add('is-warn');
    vHudCursorHintBar.style.display = 'flex';
    return;
  }
  if (hiddenState.visible) {
    vHudCursorHintText.textContent =
      '远端应用已隐藏系统光标（游戏/自绘光标模式），建议开启「锁定鼠标」使用相对移动（Ctrl+Alt+Shift+L）';
    if (vHudCursorHintLockBtn) vHudCursorHintLockBtn.textContent = '开启锁定鼠标';
    if (vHudCursorHintDismissBtn) vHudCursorHintDismissBtn.textContent = '暂不提示';
    vHudCursorHintBar.classList.remove('is-warn');
    vHudCursorHintBar.style.display = 'flex';
    return;
  }
  vHudCursorHintBar.style.display = 'none';
  vHudCursorHintBar.classList.remove('is-warn');
}

let exclusiveModeActive = false;

function requestViewerPointerLock() {
  if (!viewerVideo || typeof viewerVideo.requestPointerLock !== 'function') return;
  try {
    const maybePromise = viewerVideo.requestPointerLock({ unadjustedMovement: true });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {
        try {
          viewerVideo.requestPointerLock();
        } catch {}
      });
    }
  } catch {
    try {
      viewerVideo.requestPointerLock();
    } catch {}
  }
}

function forceRefreshVisibleLocalCursor() {
  if (!viewerVideo) return;
  viewerVideo.style.cursor = 'auto';
  requestAnimationFrame(() => {
    syncViewerCursorStyle();
  });
}

function enterExclusiveMode({ requestLock = true } = {}) {
  if (!viewerVideo || !pc || !controlEnabled) return;
  if (qualityPopoverOpen) setQualityPopoverOpen(false);
  if (keysPopoverOpen) setKeysPopoverOpen(false);
  if (audioPopoverOpen) setAudioPopoverOpen(false);
  if (morePopoverOpen) setMorePopoverOpen(false);
  if (powerConfirmOpen) closePowerConfirmModal(true);
  if (document.activeElement && document.activeElement !== viewerStage && typeof document.activeElement.blur === 'function') {
    try {
      document.activeElement.blur();
    } catch {}
  }
  if (viewerStage && typeof viewerStage.focus === 'function') {
    try {
      viewerStage.focus({ preventScroll: true });
    } catch {}
  }
  exclusiveModeActive = true;
  pendingClickToCompleteExclusive = false;
  syncHotkeyCaptureState();
  if (requestLock && document.pointerLockElement !== viewerVideo) {
    requestViewerPointerLock();
  }
  setTransferBanner(
    '已进入独占模式：所有系统键转发远端（短按 Esc 进菜单，长按 Esc 3.33 秒或按 Ctrl+Alt+Shift+L 退出）'
  );
  if (sysKeyBannerTimer) clearTimeout(sysKeyBannerTimer);
  sysKeyBannerTimer = setTimeout(() => {
    sysKeyBannerTimer = null;
    if (vHudTransferBar && vHudTransferBar.textContent.includes('独占模式')) {
      setTransferBanner('');
    }
  }, 3500);
  updateHudUi();
}

function exitExclusiveMode(reason = 'manual', { statusText = '' } = {}) {
  const wasExclusive = exclusiveModeActive;
  const wasLocked = Boolean(viewerVideo && document.pointerLockElement === viewerVideo);
  cancelEscapeHoldExit();
  exclusiveModeActive = false;
  if (reason !== 'pointerlock_error') {
    pendingClickToCompleteExclusive = false;
  }
  if (pc) releaseAllRemoteKeys(reason);
  unlockBrowserKeyboard();
  syncHotkeyCaptureState();
  if (wasLocked) {
    try {
      document.exitPointerLock();
    } catch {}
  }
  forceRefreshVisibleLocalCursor();
  if (reason !== 'stage_blur' && reason !== 'window_blur' && reason !== 'cleanup') {
    if (document.activeElement && document.activeElement !== viewerStage && typeof document.activeElement.blur === 'function') {
      try {
        document.activeElement.blur();
      } catch {}
    }
    if (viewerStage && typeof viewerStage.focus === 'function') {
      try {
        viewerStage.focus({ preventScroll: true });
      } catch {}
    }
  }
  hiddenCursorHint.evaluate(getCursorGuardContext());
  renderCursorHintBar();
  updateHudUi();
  if (statusText && (wasExclusive || wasLocked)) {
    setViewerStatus(statusText);
  }
}

function toggleExclusiveMode() {
  if (!viewerVideo || !pc || !controlEnabled) return;
  if (exclusiveModeActive || document.pointerLockElement === viewerVideo) {
    exitExclusiveMode('toggle_hotkey', { statusText: '已退出远控独占模式' });
    return;
  }
  enterExclusiveMode({ requestLock: true });
}

function toggleViewerPointerLock() {
  toggleExclusiveMode();
}

function deactivateMachNativePipeline(reason = '', notifyHost = false) {
  if (machFirstFrameTimer) {
    clearTimeout(machFirstFrameTimer);
    machFirstFrameTimer = null;
  }
  const wasActive = machNativeActive;
  machNativeActive = false;
  machFirstFrameRendered = false;
  lastSentCursorComposite = null;
  machFrameReassembler.reset();
  if (machWebCodecsDecoder) {
    machWebCodecsDecoder.close();
    machWebCodecsDecoder = null;
  }
  if (viewerMachCanvas) viewerMachCanvas.classList.remove('is-active');
  if (viewerVideo) viewerVideo.classList.remove('is-mach-backing');
  const clearFallbackReason = reason === 'rtc_cleanup' || reason === 'downgrade_data_only' || reason === '';
  machNativeMeta = {
    pipeline: 'mach_webrtc',
    chroma: '420',
    bitDepth: 8,
    fallbackReason: clearFallbackReason ? '' : reason || machNativeMeta.fallbackReason || '',
  };
  updateMachPipelineBadgeUi();
  if (wasActive && !clearFallbackReason && typeof setViewerStatus === 'function') {
    const zhReason = formatFallbackReasonZh(reason);
    if (zhReason) setViewerStatus(zhReason, false);
  }
  if (typeof syncViewerCursorStyle === 'function') syncViewerCursorStyle();
  if (wasActive && pc && reason !== 'downgrade_data_only') {
    // Drain any stale WebRTC jitterBufferMinimumDelay (e.g. 226ms) built up while
    // the WebRTC video track was muted during Mach Native streaming.
    jbGuard.reset();
    applyReceiverLatencyHint({ videoOnly: true, targetMsOverride: 0, resetNullFirst: true });
    setTimeout(() => {
      if (pc && !machNativeActive) {
        applyReceiverLatencyHint({ videoOnly: true, targetMsOverride: 0, resetNullFirst: true });
      }
    }, 1500);
  }
  if (notifyHost && wasActive) {
    sendReliable({
      t: 'mach:fallback',
      reason: reason || 'viewer_fallback',
      fromPipeline: 'mach_native',
      toPipeline: 'mach_webrtc',
    });
  }
}

function getActiveVideoDimensions() {
  if (machNativeActive && machWebCodecsDecoder) {
    const st = machWebCodecsDecoder.getStats();
    if (st.videoWidth > 0 && st.videoHeight > 0) {
      return { width: st.videoWidth, height: st.videoHeight };
    }
  }
  return {
    width: viewerVideo ? viewerVideo.videoWidth || 0 : 0,
    height: viewerVideo ? viewerVideo.videoHeight || 0 : 0,
  };
}

function hasActiveVideoFrame() {
  const dim = getActiveVideoDimensions();
  return dim.width > 0 && dim.height > 0;
}

const viewerTrafficMeter = createTrafficMeter();
let cachedTrafficStats = { lifetimeRxBytes: 0, lifetimeTxBytes: 0, sessions: [] };

function updateLiveTrafficUi() {
  const snap = viewerTrafficMeter.getSnapshot();
  const hudEl = document.getElementById('vHudTraffic');
  const rateEl = document.getElementById('vSideTrafficRate');
  const totalEl = document.getElementById('vSideTrafficTotal');
  if (hudEl) {
    hudEl.textContent = snap.active
      ? `↓ ${formatTrafficRate(snap.rxBytesPerSec)} · 本次 ${formatTrafficBytes(snap.totalBytes)}`
      : '↓ -- · 本次 0 B';
  }
  if (rateEl) {
    rateEl.textContent = snap.active
      ? `↓ ${formatTrafficRate(snap.rxBytesPerSec)} · ↑ ${formatTrafficRate(snap.txBytesPerSec)}`
      : '↓ 0 B/s · ↑ 0 B/s';
  }
  if (totalEl) {
    totalEl.textContent = snap.active
      ? `${formatTrafficBytes(snap.totalBytes)} (↓${formatTrafficBytes(snap.rxBytes)} / ↑${formatTrafficBytes(snap.txBytes)})`
      : '0 B';
  }
}

function renderTrafficStatsUi(stats) {
  if (stats && typeof stats === 'object') {
    cachedTrafficStats = {
      lifetimeRxBytes: Number(stats.lifetimeRxBytes) || 0,
      lifetimeTxBytes: Number(stats.lifetimeTxBytes) || 0,
      sessions: Array.isArray(stats.sessions) ? stats.sessions : [],
    };
  }
  const total = cachedTrafficStats.lifetimeRxBytes + cachedTrafficStats.lifetimeTxBytes;
  const sideVal = document.getElementById('sidebarTotalTrafficVal');
  if (sideVal) sideVal.textContent = formatTrafficBytes(total);
  const summaryEl = document.getElementById('trafficModalSummary');
  if (summaryEl) {
    summaryEl.textContent = `累计总计 ${formatTrafficBytes(total)}（下行 ${formatTrafficBytes(cachedTrafficStats.lifetimeRxBytes)} · 上行 ${formatTrafficBytes(cachedTrafficStats.lifetimeTxBytes)}）`;
  }
  const listEl = document.getElementById('trafficModalList');
  if (!listEl) return;
  listEl.textContent = '';
  if (!cachedTrafficStats.sessions.length) {
    const empty = document.createElement('div');
    empty.className = 'traffic-empty';
    empty.textContent = '暂无连接流量记录';
    listEl.appendChild(empty);
    return;
  }
  for (const s of cachedTrafficStats.sessions) {
    const row = document.createElement('div');
    row.className = 'traffic-session-row';
    const main = document.createElement('div');
    main.className = 'traffic-session-main';
    const host = document.createElement('div');
    host.className = 'traffic-session-host';
    host.textContent = s.hostLabel || '远程电脑';
    const meta = document.createElement('div');
    meta.className = 'traffic-session-meta';
    const dt = s.startedAtMs ? new Date(s.startedAtMs).toLocaleString() : '';
    const dur = formatTrafficDuration((s.endedAtMs || s.startedAtMs || 0) - (s.startedAtMs || 0));
    const modeLabel = s.engineMode === 'mach' ? '音爆' : '巡航';
    const routePart = s.route ? ` · ${s.route}` : '';
    meta.textContent = `${dt} · ${dur} · ${modeLabel}${routePart}`;
    main.appendChild(host);
    main.appendChild(meta);

    const bytesBox = document.createElement('div');
    bytesBox.className = 'traffic-session-bytes mono';
    const totEl = document.createElement('div');
    totEl.className = 'traffic-session-total';
    totEl.textContent = formatTrafficBytes((s.rxBytes || 0) + (s.txBytes || 0));
    const splitEl = document.createElement('div');
    splitEl.className = 'traffic-session-split';
    splitEl.textContent = `↓ ${formatTrafficBytes(s.rxBytes || 0)} · ↑ ${formatTrafficBytes(s.txBytes || 0)}`;
    bytesBox.appendChild(totEl);
    bytesBox.appendChild(splitEl);

    row.appendChild(main);
    row.appendChild(bytesBox);
    listEl.appendChild(row);
  }
}

function flushTrafficSessionToStore() {
  const entry = viewerTrafficMeter.finishSession();
  updateLiveTrafficUi();
  // Respect ephemeral assist zero-disk-trace contract: never persist temporary session metadata/history.
  if (activeSessionEphemeral) return;
  if (entry && window.airdeskAPI && typeof window.airdeskAPI.viewerRecordTrafficSession === 'function') {
    window.airdeskAPI
      .viewerRecordTrafficSession(entry)
      .then((next) => renderTrafficStatsUi(next))
      .catch(() => {});
  }
}
const STORAGE_KEY_REMAP_MODE = 'airdesk_viewer_key_remap_mode_v1';
const localClientPlatform =
  typeof navigator !== 'undefined' && /mac/i.test(String(navigator.platform || navigator.userAgent || ''))
    ? 'darwin'
    : 'win32';
let viewerKeyRemapMode = normalizeKeyRemapMode(
  typeof localStorage === 'undefined' ? KEY_REMAP_MODES.AUTO : localStorage.getItem(STORAGE_KEY_REMAP_MODE)
);
const vHudKeyRemapSelect = document.getElementById('vHudKeyRemapSelect');
if (vHudKeyRemapSelect) {
  vHudKeyRemapSelect.value = viewerKeyRemapMode;
  vHudKeyRemapSelect.addEventListener('change', () => {
    if (pc) releaseAllRemoteKeys('key_remap_changed');
    viewerKeyRemapMode = normalizeKeyRemapMode(vHudKeyRemapSelect.value);
    try {
      localStorage.setItem(STORAGE_KEY_REMAP_MODE, viewerKeyRemapMode);
    } catch {}
  });
}
function mapViewerKeyCode(rawCode) {
  const swapCmdCtrl = shouldSwapCmdCtrl({
    mode: viewerKeyRemapMode,
    clientPlatform: localClientPlatform,
    hostPlatform: remoteHostPlatform,
  });
  return remapKeyCode(rawCode, { swapCmdCtrl });
}
let cruiseRuntimeHevcBlocked = false;
let codecFallbackInFlight = false;
let cruiseCasPipeline = null;
let lastCruiseActiveCodecLabel = '';

function updateCruiseCodecStatusUi() {
  if (!vHudCruiseCodecStatus) return;
  const decision = resolveCruiseSmartCodec({
    smartHevcEnabled: cruiseSmartHevcEnabled,
    hostEncoders: remoteHostVideoEncoders,
    clientDecoders: localClientVideoDecoders,
    runtimeHevcBlocked: cruiseRuntimeHevcBlocked,
  });
  const hostHevc = Boolean(remoteHostVideoEncoders && remoteHostVideoEncoders.hevcHw);
  const clientHevc = Boolean(localClientVideoDecoders && localClientVideoDecoders.hevcHw);
  if (decision.reason === 'runtime_overload_fallback') {
    vHudCruiseCodecStatus.textContent = '已熔断回退 H.264（主机 HEVC 过载）';
  } else if (decision.codec === 'hevc') {
    vHudCruiseCodecStatus.textContent = `双端硬编/硬解就绪 · HEVC${lastCruiseActiveCodecLabel ? ` (${lastCruiseActiveCodecLabel})` : ''}`;
  } else if (!cruiseSmartHevcEnabled) {
    vHudCruiseCodecStatus.textContent = '已关闭 · 使用 H.264 通用硬编';
  } else if (!clientHevc) {
    vHudCruiseCodecStatus.textContent = '本机无 HEVC 硬解 · 自动 H.264';
  } else if (!remoteHostVideoEncoders) {
    vHudCruiseCodecStatus.textContent = '主机未上报能力 · 自动 H.264';
  } else if (!hostHevc) {
    vHudCruiseCodecStatus.textContent = '主机无 HEVC 硬编 · 自动 H.264';
  } else {
    vHudCruiseCodecStatus.textContent = '当前编码：H.264';
  }
}

function syncCruiseCasPipeline() {
  if (activeEngineMode === ENGINE_MODES.MACH) {
    if (cruiseCasPipeline) {
      cruiseCasPipeline.dispose();
    }
    return;
  }
  if (!viewerVideo || !viewerCasCanvas) return;
  if (!cruiseCasPipeline) {
    cruiseCasPipeline = createCasRenderPipeline({
      videoEl: viewerVideo,
      canvasEl: viewerCasCanvas,
      wrapEl: viewerVideoWrap,
      onFallback: (reason) => {
        if (reason === 'no_webgl2' || reason === 'shader_compile_failed') {
          cruiseCasLevel = CAS_LEVELS.OFF;
          if (vHudCruiseCasSelect) vHudCruiseCasSelect.value = CAS_LEVELS.OFF;
        }
        setViewerStatus('本地 GPU 锐化已自动回退至原生画面渲染');
      },
    });
  }
  cruiseCasPipeline.setLevel(cruiseCasLevel);
  cruiseCasPipeline.syncLayout(normalizeViewerScaleMode(viewerPrefs && viewerPrefs.scaleMode));
  const shouldRun = Boolean(pc && activeMediaMode !== 'data_only' && cruiseCasLevel !== CAS_LEVELS.OFF);
  cruiseCasPipeline.setEnabled(shouldRun);
}

async function renegotiateCruiseCodecFallback(reason = 'hevc_sw_or_overload') {
  if (activeEngineMode === ENGINE_MODES.MACH) return false;
  if (cruiseRuntimeHevcBlocked || codecFallbackInFlight) return false;
  cruiseRuntimeHevcBlocked = true;
  updateCruiseCodecStatusUi();
  if (!pc || !ws || ws.readyState !== WebSocket.OPEN || !canRenegotiateInPlace(pc)) {
    return false;
  }
  codecFallbackInFlight = true;
  try {
    const vt = pc.getTransceivers().find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
    if (
      vt &&
      typeof vt.setCodecPreferences === 'function' &&
      typeof RTCRtpReceiver !== 'undefined' &&
      typeof RTCRtpReceiver.getCapabilities === 'function'
    ) {
      const caps = RTCRtpReceiver.getCapabilities('video');
      if (caps && Array.isArray(caps.codecs) && caps.codecs.length > 0) {
        const sorted = sortPreferredVideoCodecs(caps.codecs, false);
        if (sorted.length > 0) vt.setCodecPreferences(sorted);
      }
    }
    const rawOffer = await pc.createOffer();
    const tunedSdp = prioritizeOfferSdp(rawOffer.sdp);
    await pc.setLocalDescription({ type: rawOffer.type, sdp: tunedSdp });
    sendWs({ type: 'rtc:offer', sdp: pc.localDescription.sdp, renegotiate: true });
    setViewerStatus('主机 HEVC 编码负载过高，已自动回退 H.264 硬编');
    return true;
  } catch {
    if (pc && pc.signalingState === 'have-local-offer') {
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
    }
    return false;
  } finally {
    codecFallbackInFlight = false;
  }
}

const clientDecoderProbePromise = probeClientHardwareVideoDecoders()
  .then((caps) => {
    localClientVideoDecoders = caps;
    updateCruiseCodecStatusUi();
    return caps;
  })
  .catch(() => localClientVideoDecoders);
const vBtnGrabSnapshot = el('vBtnGrabSnapshot');
const vAutoSnapshotWrap = el('vAutoSnapshotWrap');
const vAutoSnapshotCheck = el('vAutoSnapshotCheck');
const vBtnCloseIceDiag = el('vBtnCloseIceDiag');
const vFallbackSnapshotImg = el('vFallbackSnapshotImg');
const vHostIdInput = el('vHostIdInput');
const vAuthModeSelect = el('vAuthModeSelect');
const vPinRow = el('vPinRow');
const vPasswordRow = el('vPasswordRow');
const vPinInput = el('vPinInput');
const vPasswordInput = el('vPasswordInput');
const vBtnConnect = el('vBtnConnect');
const vBtnUpgradeAv = el('vBtnUpgradeAv');
const vBtnDowngradeData = el('vBtnDowngradeData');
const vHudDowngradeDataBtn = el('vHudDowngradeDataBtn');
const vHudDowngradeMoreBtn = el('vHudDowngradeMoreBtn');
const vDataOnlyOverlay = el('vDataOnlyOverlay');
const vStageUpgradeAvBtn = el('vStageUpgradeAvBtn');
const vStageDisconnectBtn = el('vStageDisconnectBtn');
const vBtnDisconnect = el('vBtnDisconnect');
const vBtnScanLan = el('vBtnScanLan');
const vDataOnlyCheck = el('vDataOnlyCheck');
const vPopoutModeCheck = el('vPopoutModeCheck');
const vStatusLine = el('vStatusLine');
const vDiscoveredHostsList = el('vDiscoveredHostsList');
const vSavedHostsList = el('vSavedHostsList');
const vMcpStatusBadge = el('vMcpStatusBadge');
const vBtnMcpToggle = el('vBtnMcpToggle');
const vBtnMcpRotate = el('vBtnMcpRotate');
const vBtnCopyMcpHttp = el('vBtnCopyMcpHttp');
const vBtnCopyMcpStdio = el('vBtnCopyMcpStdio');
const vMcpInfoLine = el('vMcpInfoLine');

const viewerStageCard = el('viewerStageCard');
const viewerStage = el('viewerStage');
const viewerVideoWrap = el('viewerVideoWrap');
const viewerVideo = el('viewerVideo');
const viewerAudio = el('viewerAudio');
const vHudModeBadge = el('vHudModeBadge');
const vHudHealthDot = el('vHudHealthDot');
const vHudStats = el('vHudStats');
const vLatNetVal = el('vLatNetVal');
const vLatEncVal = el('vLatEncVal');
const vLatJbVal = el('vLatJbVal');
const vLatDecVal = el('vLatDecVal');
const vLatTotalVal = el('vLatTotalVal');
const vHudDisplaySelect = el('vHudDisplaySelect');
const vHudPresetSelect = el('vHudPresetSelect');
const vHudScaleModeSelect = el('vHudScaleModeSelect');
const vHudScaleHint = el('vHudScaleHint');
const vHudQualityBtn = el('vHudQualityBtn');
const vHudQualityPopover = el('vHudQualityPopover');
const vHudQualityCloseBtn = el('vHudQualityCloseBtn');
const vHudResSelect = el('vHudResSelect');
const vHudFpsSelect = el('vHudFpsSelect');
const vHudBitrateSelect = el('vHudBitrateSelect');
const vHudLatencySelect = el('vHudLatencySelect');
const vHudRelSensSelect = el('vHudRelSensSelect');
const vHudHostModeSelect = el('vHudHostModeSelect');
const vHudHostModeRefreshBtn = el('vHudHostModeRefreshBtn');
const vHudHostModeApplyBtn = el('vHudHostModeApplyBtn');
const vHudHostModeRevertBtn = el('vHudHostModeRevertBtn');
const vHudHostModeNotice = el('vHudHostModeNotice');
const vHudKeysBtn = el('vHudKeysBtn');
const vHudKeysPopover = el('vHudKeysPopover');
const vHudKeysCloseBtn = el('vHudKeysCloseBtn');
const vHudCaptureSysKeysCheck = el('vHudCaptureSysKeysCheck');
const vHudAutoSyncClipCheck = el('vHudAutoSyncClipCheck');
const vHudPowerLockBtn = el('vHudPowerLockBtn');
const vHudPowerSleepBtn = el('vHudPowerSleepBtn');
const vHudPowerRestartBtn = el('vHudPowerRestartBtn');
const vHudPowerNote = el('vHudPowerNote');
const vHudPowerConfirmModal = el('vHudPowerConfirmModal');
const vHudPowerConfirmTitle = el('vHudPowerConfirmTitle');
const vHudPowerConfirmDesc = el('vHudPowerConfirmDesc');
const vHudPowerConfirmWolHint = el('vHudPowerConfirmWolHint');
const vHudPowerConfirmCancelBtn = el('vHudPowerConfirmCancelBtn');
const vHudPowerConfirmOkBtn = el('vHudPowerConfirmOkBtn');
const vHudDisplayConfirmBar = el('vHudDisplayConfirmBar');
const vHudDisplayConfirmText = el('vHudDisplayConfirmText');
const vHudDisplayKeepBtn = el('vHudDisplayKeepBtn');
const vHudDisplayRevertBtn = el('vHudDisplayRevertBtn');
const vHudClipPushBtn = el('vHudClipPushBtn');
const vHudClipPullBtn = el('vHudClipPullBtn');
const vHudTransferBar = el('vHudTransferBar');
const vHudPointerLockBtn = el('vHudPointerLockBtn');
const vHudPointerModeBadge = el('vHudPointerModeBadge');
const vMachShowLocalCursorCheck = el('vMachShowLocalCursorCheck');
const vHudCursorHintBar = el('vHudCursorHintBar');
const vHudCursorHintText = el('vHudCursorHintText');
const vHudCursorHintLockBtn = el('vHudCursorHintLockBtn');
const vHudCursorHintDismissBtn = el('vHudCursorHintDismissBtn');
const vHudAudioBtn = el('vHudAudioBtn');
const vHudAudioPopover = el('vHudAudioPopover');
const vHudAudioVolSlider = el('vHudAudioVolSlider');
const vHudAudioVolLabel = el('vHudAudioVolLabel');
const vHudAudioMuteBtn = el('vHudAudioMuteBtn');
const vBtnProbeSavedHosts = el('vBtnProbeSavedHosts');
const vHudPrivacyBtn = el('vHudPrivacyBtn');
const vHudPinBtn = el('vHudPinBtn');
const vHudMoreBtn = el('vHudMoreBtn');
const vHudMorePopover = el('vHudMorePopover');
const vHudCollapseBtn = el('vHudCollapseBtn');
const viewerHudBar = el('viewerHudBar');
const vHudPeekHandle = el('vHudPeekHandle');
const vHudPeekDot = el('vHudPeekDot');
const vHudPopoutBtn = el('vHudPopoutBtn');
const vHudFullscreenBtn = el('vHudFullscreenBtn');
const vHudDisconnectBtn = el('vHudDisconnectBtn');

// Dual-mode Mach UI elements
const vMachTrafficGuardBanner = el('vMachTrafficGuardBanner');
const vMachGuardEstimateText = el('vMachTrafficGuardDesc');
const vHudToast = el('vHudToast');
let vHudToastTimer = null;

const FALLBACK_REASON_ZH = Object.freeze({
  first_frame_timeout: '音爆首帧超时，已自动切回 WebRTC 兼容通路',
  slow_decode_fallback: '本机硬解偏慢，已自动切回 WebRTC 兼容通路',
  no_common_hw_codec: '双端无共同硬件编码器，已自动回退 WebRTC',
  no_444_hw_codec: '硬件不支持 4:4:4 色度，已自动回退 4:2:0 / WebRTC',
  relay_cap_too_low: '当前中继带宽上限较低，已自动回退 WebRTC',
  runtime_encode_failed: '被控端硬件编码异常，已无痕切回 WebRTC',
  user_webrtc_compat: '已按设置为 WebRTC 兼容模式',
  user_webrtc_only: '已按设置为 WebRTC 兼容模式',
  host_native_unavailable: '被控端未启用音爆原生编码器，已使用 WebRTC',
  client_native_unavailable: '本机暂不支持 WebCodecs 硬解，已使用 WebRTC',
});

function formatFallbackReasonZh(reason) {
  const key = String(reason || '').trim();
  if (!key) return '';
  if (FALLBACK_REASON_ZH[key]) return FALLBACK_REASON_ZH[key];
  if (key.startsWith('pli_storm')) return '网络丢包波动触发高频关键帧请求，已切回 WebRTC 稳态通路';
  if (key.startsWith('runtime_encode_failed')) return FALLBACK_REASON_ZH.runtime_encode_failed;
  return key;
}
const vMachGuardContinueBtn = el('vMachGuardContinueBtn');
const vMachGuardCap20Btn = el('vMachGuardCap20Btn');
const vMachGuardCruiseBtn = el('vMachGuardCruiseBtn');
const vMachHudBitrate = el('vMachHudBitrate');
const vMachHudFps = el('vMachHudFps');
const vMachHudEncodeMs = el('vMachHudEncodeMs');
const vMachHudRtt = el('vMachHudRtt');
const vMachHudDrops = el('vMachHudDrops');
const vMachFpsSelect = el('vMachFpsSelect');
const vMachBitrateSelect = el('vMachBitrateSelect');
const vMachCodecSelect = el('vMachCodecSelect');
const vMachPipelineSelect = el('vMachPipelineSelect');
const vMachChromaSelect = el('vMachChromaSelect');
const vMachScalePolicySelect = el('vMachScalePolicySelect');
const vMachCasLevelSelect = el('vMachCasLevelSelect');
const vMachScaleModeBadge = el('vMachScaleModeBadge');
const vMachCapBadge = el('vMachCapBadge');

const STORAGE_MACH_PREFS_KEY = 'airdesk.machPrefs';
let activeEngineMode = readStoredEngineMode();
let hostDisplayRefreshHz = 60;
let activeRelayMaxBitrateKbps = null;
let machTrafficGuardDismissed = false;
let latestDrops = 0;
let lastApprovedIceServers = [];
let lastApprovedStartRtcOpts = null;
let pendingEngineSwitchTarget = null;
let engineModeSwitcherCtrl = null;

function loadMachPrefs() {
  const defaults = {
    fps: 60,
    maxBitrateKbps: 60000,
    codecPreference: 'auto',
    pipelinePreference: 'auto',
    chromaPreference: 'auto',
    scalePolicy: 'auto',
    casLevel: 'auto',
  };
  try {
    const raw = localStorage.getItem(STORAGE_MACH_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const fps = [60, 90, 120].includes(Number(parsed.fps)) ? Number(parsed.fps) : 60;
    const maxBitrateKbps = [20000, 40000, 60000, 80000, 100000].includes(Number(parsed.maxBitrateKbps))
      ? Number(parsed.maxBitrateKbps)
      : 60000;
    const codecPreference = ['auto', 'hevc', 'h264', 'av1'].includes(String(parsed.codecPreference))
      ? String(parsed.codecPreference)
      : 'auto';
    const pipelinePreference = ['auto', 'webrtc_only'].includes(String(parsed.pipelinePreference))
      ? String(parsed.pipelinePreference)
      : 'auto';
    const chromaPreference = ['auto', '444', '420'].includes(String(parsed.chromaPreference))
      ? String(parsed.chromaPreference)
      : 'auto';
    const scalePolicy = ['auto', 'native'].includes(String(parsed.scalePolicy))
      ? String(parsed.scalePolicy)
      : 'auto';
    const casLevel = ['auto', 'text', 'standard', 'off'].includes(String(parsed.casLevel))
      ? String(parsed.casLevel)
      : 'auto';
    return { fps, maxBitrateKbps, codecPreference, pipelinePreference, chromaPreference, scalePolicy, casLevel };
  } catch {
    return defaults;
  }
}

let machPrefs = loadMachPrefs();

function saveMachPrefs() {
  try {
    localStorage.setItem(STORAGE_MACH_PREFS_KEY, JSON.stringify(machPrefs));
  } catch {}
}

function detectSupportedVideoDecoders() {
  const out = [];
  try {
    if (typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function') {
      const caps = RTCRtpReceiver.getCapabilities('video');
      const codecs = (caps && Array.isArray(caps.codecs) ? caps.codecs : []).map((c) =>
        String(c.mimeType || '').toLowerCase()
      );
      if (codecs.some((m) => m.includes('h265') || m.includes('hevc'))) out.push('hevc');
      if (codecs.some((m) => m.includes('av1'))) out.push('av1');
      if (codecs.some((m) => m.includes('h264'))) out.push('h264');
    }
  } catch {}
  return out.length ? out : ['h264'];
}

function resolveViewerCodecPreference() {
  if (activeEngineMode === ENGINE_MODES.MACH) {
    const pref = machPrefs.codecPreference || 'auto';
    const supported = detectSupportedVideoDecoders();
    if (pref === 'auto') {
      if (supported.includes('hevc')) return 'hevc';
      if (supported.includes('av1')) return 'av1';
      return 'h264';
    }
    if (pref === 'hevc' || pref === 'av1') {
      if (!supported.includes(pref)) {
        updateMachCapBadge('codec_fallback', 'H.264');
        return 'h264';
      }
    }
    return pref;
  }
  const decision = resolveCruiseSmartCodec({
    smartHevcEnabled: cruiseSmartHevcEnabled,
    hostEncoders: remoteHostVideoEncoders,
    clientDecoders: localClientVideoDecoders,
    runtimeHevcBlocked: cruiseRuntimeHevcBlocked,
  });
  return decision.codec === 'hevc';
}

function resolveMachBitrateEnvelopeForViewer() {
  const requested = Math.max(10000, Math.min(120000, Number(machPrefs.maxBitrateKbps) || 60000));
  let maxKbps = requested;
  let capReason = null;
  if (Number.isFinite(activeRelayMaxBitrateKbps) && activeRelayMaxBitrateKbps > 0 && maxKbps > activeRelayMaxBitrateKbps) {
    maxKbps = activeRelayMaxBitrateKbps;
    capReason = 'relay_cap';
  }
  const startKbps = Math.min(maxKbps, Math.max(8000, Math.round(maxKbps * 0.35)));
  const minKbps = Math.min(Math.round(maxKbps * 0.6), Math.max(6000, Math.round(maxKbps * 0.16)));
  return { maxKbps, startKbps, minKbps, capReason };
}

function updateMachCapBadge(capReason = null, codecNote = '') {
  if (!vMachCapBadge) return;
  let text = '';
  if (capReason === 'relay_cap' && activeRelayMaxBitrateKbps) {
    text = `中继封顶 ${Math.round(activeRelayMaxBitrateKbps / 1000)}M`;
  } else if (capReason === 'display_hz_cap') {
    text = `受屏幕 ${hostDisplayRefreshHz}Hz 限制`;
  } else if (capReason === 'codec_fallback') {
    text = codecNote ? `编码回退 ${codecNote}` : '编码器回退 H.264';
  }
  if (text) {
    vMachCapBadge.textContent = text;
    vMachCapBadge.style.display = 'inline-flex';
  } else {
    vMachCapBadge.textContent = '';
    vMachCapBadge.style.display = 'none';
  }
}

function syncMachControlsUi() {
  const hz = Number.isFinite(hostDisplayRefreshHz) && hostDisplayRefreshHz > 0 ? Math.round(hostDisplayRefreshHz) : 60;
  if (vMachFpsSelect) {
    for (const opt of Array.from(vMachFpsSelect.options)) {
      const val = Number(opt.value);
      opt.disabled = Number.isFinite(val) && val > hz;
    }
    const clamped = clampRefreshFps(machPrefs.fps, hz);
    vMachFpsSelect.value = String(clamped.effectiveFps);
  }
  if (vMachBitrateSelect) {
    vMachBitrateSelect.value = String(machPrefs.maxBitrateKbps);
  }
  if (vMachCodecSelect) {
    vMachCodecSelect.value = machPrefs.codecPreference;
  }
  if (vMachPipelineSelect) {
    vMachPipelineSelect.value = machPrefs.pipelinePreference || 'auto';
  }
  if (vMachChromaSelect) {
    vMachChromaSelect.value = machPrefs.chromaPreference || 'auto';
  }
  if (vMachScalePolicySelect) {
    vMachScalePolicySelect.value = machPrefs.scalePolicy || 'auto';
  }
  if (vMachCasLevelSelect) {
    vMachCasLevelSelect.value = machPrefs.casLevel || 'auto';
  }
  if (vMachScaleModeBadge) {
    vMachScaleModeBadge.textContent =
      machPrefs.scalePolicy === 'native' ? '1:1 原生锁' : 'LAN 原画 / WAN 自适应';
  }
  const env = resolveMachBitrateEnvelopeForViewer();
  const fpsClamp = clampRefreshFps(machPrefs.fps, hz);
  updateMachCapBadge(env.capReason || (fpsClamp.capped ? 'display_hz_cap' : null));
}

function syncMachCasSharpness(encodedW, encodedH) {
  if (!machWebCodecsDecoder || typeof machWebCodecsDecoder.setCasSharpness !== 'function') return;
  const w = Number(encodedW) || 0;
  const h = Number(encodedH) || 0;
  if (w <= 0 || h <= 0) {
    machWebCodecsDecoder.setCasSharpness(0.0);
    return;
  }
  const level = machPrefs.casLevel || 'auto';
  if (level === 'off') {
    machWebCodecsDecoder.setCasSharpness(0.0);
    return;
  }
  if (level === 'standard') {
    machWebCodecsDecoder.setCasSharpness(0.45);
    return;
  }
  if (level === 'text') {
    machWebCodecsDecoder.setCasSharpness(0.8);
    return;
  }
  const activeId = vHudDisplaySelect ? String(vHudDisplaySelect.value || '') : '';
  const disp =
    (Array.isArray(remoteDisplays) && remoteDisplays.find((d) => String(d.id) === activeId)) ||
    (Array.isArray(remoteDisplays) && remoteDisplays.find((d) => d.isPrimary)) ||
    (Array.isArray(remoteDisplays) && remoteDisplays[0]) ||
    null;
  const scaleFactor =
    disp && Number.isFinite(Number(disp.scaleFactor)) && Number(disp.scaleFactor) > 0
      ? Number(disp.scaleFactor)
      : 1;
  // displays:list flattens width/height at top-level (disp.width); keep disp.bounds.width fallback too.
  const rawLogicalW =
    disp && disp.bounds && Number.isFinite(Number(disp.bounds.width))
      ? Number(disp.bounds.width)
      : disp && Number.isFinite(Number(disp.width))
        ? Number(disp.width)
        : 0;
  const hostPhysicalW = rawLogicalW > 0 ? Math.round(rawLogicalW * scaleFactor) : 0;
  const viewerPhysicalW = viewerMachCanvas && viewerMachCanvas.width > 0 ? viewerMachCanvas.width : 0;
  // Auto-enable 0.65 CAS whenever EITHER the host GPU-downscaled OR the viewer display resamples to a different physical width.
  const isHostScaled = hostPhysicalW > 0 && w < hostPhysicalW - 32;
  const isClientResampled = viewerPhysicalW > 0 && Math.abs(w - viewerPhysicalW) > 32;
  machWebCodecsDecoder.setCasSharpness(isHostScaled || isClientResampled ? 0.65 : 0.0);
}

function updateMachHudTelemetry(diag) {
  if (!diag || typeof diag !== 'object') return;
  const mbps =
    typeof diag.txMbps === 'number'
      ? diag.txMbps.toFixed(1)
      : typeof diag.txKbps === 'number'
        ? (diag.txKbps / 1000).toFixed(1)
        : null;
  if (vMachHudBitrate && mbps !== null) {
    vMachHudBitrate.textContent = `${mbps} Mbps`;
  }
  if (vMachHudFps && typeof diag.txFps === 'number') {
    vMachHudFps.textContent = `${Math.round(diag.txFps)} fps`;
  }
  if (vMachHudEncodeMs && typeof diag.encodeMs === 'number') {
    const targetFps = Number(diag.targetFps) > 0 ? Number(diag.targetFps) : machPrefs.fps;
    const bottlenecked = isEncodeBottlenecked(diag.encodeMs, targetFps);
    vMachHudEncodeMs.textContent = `编码 ${diag.encodeMs.toFixed(1)} ms`;
    vMachHudEncodeMs.classList.toggle('is-bottleneck', bottlenecked);
    vMachHudEncodeMs.title = bottlenecked
      ? '主机显卡编码耗时逼近帧间隔，建议适当降低帧率或码率'
      : '主机视频编码耗时';
  }
  if (vMachHudRtt && typeof diag.rttMs === 'number') {
    vMachHudRtt.textContent = `RTT ${Math.round(diag.rttMs)} ms`;
  }
  if (vMachHudDrops && typeof latestDrops === 'number') {
    vMachHudDrops.textContent = `掉帧 ${latestDrops}`;
  }
  if (diag.capReason) {
    updateMachCapBadge(diag.capReason, diag.codec || '');
  }
}

function hideMachTrafficGuard() {
  if (vMachTrafficGuardBanner) {
    vMachTrafficGuardBanner.style.display = 'none';
  }
}

function maybeShowMachTrafficGuard(pathLabel) {
  if (!vMachTrafficGuardBanner) return;
  if (
    activeEngineMode !== ENGINE_MODES.MACH ||
    machTrafficGuardDismissed ||
    !readMachTrafficGuardEnabled() ||
    pathLabel !== 'TURN 中继'
  ) {
    return;
  }
  const env = resolveMachBitrateEnvelopeForViewer();
  const estMbPerMin = Math.max(1, Math.round((env.maxKbps * 60) / 8 / 1024));
  if (vMachGuardEstimateText) {
    vMachGuardEstimateText.textContent = `当前经由 TURN 中继以 音爆 · Mach 运行（预计约 ${estMbPerMin} MB/分钟）`;
  }
  vMachTrafficGuardBanner.style.display = 'flex';
}

let pendingEngineSwitchTimer = null;
const ENGINE_SWITCH_TIMEOUT_MS = 10000;

function clearPendingEngineSwitch() {
  if (pendingEngineSwitchTimer) {
    clearTimeout(pendingEngineSwitchTimer);
    pendingEngineSwitchTimer = null;
  }
  pendingEngineSwitchTarget = null;
}

// B7-11: Non-blocking modal confirm dialog (never freezes WebCodecs frame pump or WS heartbeats like window.confirm).
let activeConfirmResolver = null;
function showViewerConfirm(message) {
  const modal = document.getElementById('vConfirmModal');
  const msgEl = document.getElementById('vConfirmModalMsg');
  const okBtn = document.getElementById('vConfirmModalOkBtn');
  const cancelBtn = document.getElementById('vConfirmModalCancelBtn');
  if (!modal || !msgEl || !okBtn || !cancelBtn) {
    return Promise.resolve(true);
  }
  if (activeConfirmResolver) {
    activeConfirmResolver(false);
    activeConfirmResolver = null;
  }
  const prevFocus = document.activeElement;
  msgEl.textContent = String(message || '');
  modal.style.display = 'flex';
  okBtn.focus();
  return new Promise((resolve) => {
    const finish = (val) => {
      modal.style.display = 'none';
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey, true);
      if (activeConfirmResolver === finish) activeConfirmResolver = null;
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus(); } catch {}
      }
      resolve(Boolean(val));
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    };
    activeConfirmResolver = finish;
    okBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    modal.onclick = (ev) => {
      if (ev.target === modal) finish(false);
    };
    document.addEventListener('keydown', onKey, true);
  });
}

async function requestSessionEngineSwitch(nextMode, force = false) {
  const normalized = normalizeEngineMode(nextMode);
  if (!ws || ws.readyState !== WebSocket.OPEN || !pc) {
    activeEngineMode = normalized;
    writeStoredEngineMode(normalized);
    applyEngineModeToDocument(normalized);
    syncMachControlsUi();
    hideMachTrafficGuard();
    return true;
  }
  // B2-11: Guard against duplicate same-mode switch requests and concurrent in-flight switches.
  if (!force && normalized === activeEngineMode) {
    return false;
  }
  if (pendingEngineSwitchTarget) {
    return false;
  }
  if (!force) {
    const label = normalized === ENGINE_MODES.MACH ? '音爆 · Mach' : '巡航 · Cruise';
    const ok = await showViewerConfirm(
      `切换至「${label}」将短暂重启媒体通道（约 1 秒），键鼠与认证会话保持不断开。是否继续？`
    );
    if (!ok) {
      if (engineModeSwitcherCtrl) engineModeSwitcherCtrl.setMode(activeEngineMode);
      return false;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN || !pc || pendingEngineSwitchTarget) return false;
  }
  pendingEngineSwitchTarget = normalized;
  if (pendingEngineSwitchTimer) clearTimeout(pendingEngineSwitchTimer);
  pendingEngineSwitchTimer = setTimeout(() => {
    pendingEngineSwitchTimer = null;
    if (pendingEngineSwitchTarget) {
      pendingEngineSwitchTarget = null;
      if (engineModeSwitcherCtrl) engineModeSwitcherCtrl.setMode(activeEngineMode);
      setViewerStatus('引擎模式切换超时，请重试', true);
    }
  }, ENGINE_SWITCH_TIMEOUT_MS);
  sendWs({
    type: 'session:engine_switch',
    engineMode: normalized,
    force: Boolean(force),
  });
  setViewerStatus(`正在切换引擎至 ${normalized === ENGINE_MODES.MACH ? '音爆 · Mach' : '巡航 · Cruise'}...`);
  return true;
}

const IS_POPOUT_WINDOW =
  typeof window !== 'undefined' &&
  typeof window.location !== 'undefined' &&
  new URLSearchParams(window.location.search).get('viewerPopout') === '1';

let connectMode = 'direct'; // 'direct' | 'relay'
let localDeviceLabel = 'AirDesk Desktop';
let savedHosts = [];
let viewerPrefs = {
  preset: 'office',
  preferHevc: false,
  resolution: '1080p',
  fps: 60,
  maxBitrateKbps: 8000,
  latencyMode: 'ultra_low',
  scaleMode: 'contain',
  relSensitivity: 1,
  captureSystemKeys: true,
};

let latestTxEncodeMs = null;
let latestTxHw = null;
let latestTxEncoderName = '';
let cruiseSwEncodeWarnSinceMs = 0;
let cruiseSwEncodeToastShown = false;
let ultraLowJbStickySinceMs = 0;
let lastUltraLowNudgeAtMs = 0;

let ws = null;
let wsGen = 0;
let pc = null;
let rtcGen = 0;
let reliableDc = null;
let unreliableDc = null;
let fileDc = null;
let videoReceiver = null;
let audioReceiver = null;
let remoteDisplays = [];
let remotePrivacyState = {
  supported: false,
  allowRemote: false,
  active: false,
  reason: '',
};
let pendingFileOffer = null;
let pendingFileAck = null;
let activeOutgoingViewerFileTx = null;
const viewerOutgoingFileQueue = [];
let fileSending = false;
let pendingClickToCompleteExclusive = false;
let activeIncomingClipboardImage = null; // { id, expectedSize, receivedBytes, chunks, timer }
let viewerIncomingClipChain = Promise.resolve();
const MAX_VIEWER_FILE_TRANSFER_BYTES = 500 * 1024 * 1024;
const MAX_VIEWER_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024;
const VIEWER_CLIPBOARD_IMAGE_CHUNK_BYTES = 16384;

function computeSafeViewerFileChunkSize(sctpMaxMessageSize) {
  const maxMsg = Number(sctpMaxMessageSize);
  if (!Number.isFinite(maxMsg) || maxMsg <= 0) return 16384;
  if (maxMsg < 16384) return Math.max(4096, Math.floor(maxMsg));
  return Math.min(65536, Math.floor(maxMsg / 16384) * 16384);
}

function rejectViewerFileTransferWaiters(reason) {
  if (activeOutgoingViewerFileTx) {
    activeOutgoingViewerFileTx.cancelled = true;
    activeOutgoingViewerFileTx.cancelReason = reason;
    if (typeof activeOutgoingViewerFileTx.notifyCredit === 'function') {
      const fn = activeOutgoingViewerFileTx.notifyCredit;
      activeOutgoingViewerFileTx.notifyCredit = null;
      fn();
    }
  }
  if (pendingFileOffer) {
    const p = pendingFileOffer;
    pendingFileOffer = null;
    p.reject(new Error(reason));
  }
  if (pendingFileAck) {
    const p = pendingFileAck;
    pendingFileAck = null;
    p.reject(new Error(reason));
  }
}
let latestDecodeMs = null;
let latestJbMs = null;
let latestJbTargetMs = null;
let activeVideoJbTargetMs = null;
const jbGuard = createJitterBufferGuard();
let clearPendingPointerFlush = () => {};
let invalidateCachedVideoRect = () => {};
let pingTimer = null;
let statsTimer = null;
let wsReconnectTimer = null;
let wsReconnectAttempt = 0;
let manualDisconnect = false;
let controlEnabled = false;
let audioMuted = false;
let remoteAudioTrack = null;
let qualityPopoverOpen = false;
let keysPopoverOpen = false;
let audioPopoverOpen = false;
let morePopoverOpen = false;
let powerConfirmOpen = false;
let pendingPowerAction = '';
let remotePowerState = null;
let activeSessionEphemeral = false;
let lastAutoSyncedClip = '';
const savedHostProbeStatus = new Map();
let probeHostsInFlight = false;
let wolPollTimer = null;
let hudPinned = false;
let hudHideTimer = null;
let hostDisplayModesInfo = null;
let hostDisplayModeState = null;
let displayConfirmCountdownTimer = null;
let keyboardLockActive = false;
let sysKeyBannerTimer = null;

let activeEndpoint = null; // { mode, ip, port, relayUrl, hostId, sessionToken, iceServers }
let pendingRemoteIce = [];
let lastRxBytes = 0;
let lastRxStatsAt = 0;
let prevInSnap = null;
let latestRttMs = null;
let latestFps = null;
let latestKbps = null;
let latestIcePathLabel = '';
let iceRestartAttempts = 0;
let iceRestartInFlight = false;
let agentDc = null;
let activeMediaMode = 'av'; // 'av' | 'data_only'
let activeAgentBridgeMode = 'off';
let mediaUpgradeInFlight = false;
let pendingMediaTransition = null;
let pendingMediaTransitionTimer = null;

function clearPendingMediaTransitionTimer() {
  if (pendingMediaTransitionTimer) {
    clearTimeout(pendingMediaTransitionTimer);
    pendingMediaTransitionTimer = null;
  }
}
let latestMcpInfo = null;

function isViewerAgentTransportOpen() {
  return Boolean(
    (agentDc && agentDc.readyState === 'open') ||
    (viewerAgentWssE2ee && viewerAgentWssE2ee.isOpen())
  );
}

function syncViewerMcpBridge() {
  if (!window.airdeskAPI) return;
  const open = Boolean(isViewerAgentTransportOpen() && activeEndpoint && !activeEndpoint.ephemeral);
  if (open && typeof window.airdeskAPI.viewerMcpRegisterBridge === 'function') {
    window.airdeskAPI
      .viewerMcpRegisterBridge({
        hostLabel: activeEndpoint.hostLabel || activeEndpoint.ip || activeEndpoint.hostId || 'Remote Host',
        mode: activeAgentBridgeMode,
        mediaMode: activeMediaMode,
      })
      .catch(() => {});
  } else if (typeof window.airdeskAPI.viewerMcpUnregisterBridge === 'function') {
    window.airdeskAPI.viewerMcpUnregisterBridge().catch(() => {});
  }
}

function renderMcpStatus(info) {
  if (!info || typeof info !== 'object') return;
  latestMcpInfo = info;
  const running = Boolean(info.running);
  const bridge = info.activeBridge || null;
  if (vMcpStatusBadge) {
    vMcpStatusBadge.className = running ? 'pill live' : 'pill';
    const bridgeLabel = bridge
      ? ` · 已桥接 ${bridge.hostLabel || '远端'} (${bridge.mode || 'off'})`
      : '';
    vMcpStatusBadge.replaceChildren();
    const dot = document.createElement('span');
    dot.className = 'pill-dot';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = running ? `运行中 :${info.port}${bridgeLabel}` : '未启动';
    vMcpStatusBadge.appendChild(dot);
    vMcpStatusBadge.appendChild(labelSpan);
  }
  if (vBtnMcpToggle) {
    vBtnMcpToggle.textContent = running ? '停止本地 MCP' : '启动本地 MCP';
    vBtnMcpToggle.className = running ? 'danger sm' : 'secondary sm';
  }
  if (vBtnMcpRotate) vBtnMcpRotate.disabled = !running;
  if (vBtnCopyMcpHttp) vBtnCopyMcpHttp.disabled = !running;
  if (vBtnCopyMcpStdio) vBtnCopyMcpStdio.disabled = !running;
  if (vMcpInfoLine) {
    if (!running) {
      vMcpInfoLine.textContent =
        '启动后本机 Cursor / Claude / Codex 等 AI 客户端可通过 MCP 直连当前已连接的远程台式机（默认开启 Bearer Token 与 DNS Rebinding 防护）。';
    } else {
      const modeLabel =
        bridge && bridge.mode === 'confirm'
          ? 'confirm（写/执行需远端弹窗确认）'
          : (bridge && bridge.mode) || 'off';
      const bridgeState = bridge
        ? `当前已桥接「${bridge.hostLabel || '远端主机'}」· 模式 ${modeLabel} · 通道 ${bridge.mediaMode === 'data_only' ? '纯数据' : '音视频+数据'}`
        : '尚未连接远程主机（连接已信任电脑且对方开启 AI 代理通道后自动桥接）';
      vMcpInfoLine.textContent = `监听 ${info.url} · 活跃会话 ${info.activeSessions || 0} · ${bridgeState}`;
    }
  }
}

const viewerAgentRpc = createAgentRpcTransport({
  role: 'viewer',
  onHello: (msg) => {
    activeAgentBridgeMode = normalizeAgentBridgeMode(msg && msg.mode, Boolean(activeEndpoint && activeEndpoint.ephemeral));
    syncViewerMcpBridge();
    updateHudUi();
  },
  onStateChange: ({ state }) => {
    if (state === 'open' || state === 'closed' || state === 'detached') {
      syncViewerMcpBridge();
    }
  },
});
const pressedCodes = new Set();
const pressedMouseButtons = new Set();
let capturedPointerId = null;

function setViewerStatus(text, isError = false) {
  if (vStatusLine) {
    vStatusLine.textContent = text;
    vStatusLine.classList.toggle('status-line-err', Boolean(isError));
  }
  if (IS_POPOUT_WINDOW && !pc && vHudModeBadge && text) {
    vHudModeBadge.textContent = String(text).slice(0, 42);
    vHudModeBadge.className = 'pill ' + (isError ? 'err' : 'waiting');
  }
  // B7-3: Surface status/error notices via non-intrusive stage HUD toast when connected, popout, or fullscreen.
  const stageVisible = Boolean(viewerStageCard && viewerStageCard.style.display !== 'none');
  if (vHudToast && text && (stageVisible || IS_POPOUT_WINDOW || Boolean(document.fullscreenElement))) {
    vHudToast.textContent = String(text);
    vHudToast.classList.toggle('err', Boolean(isError));
    vHudToast.classList.add('visible');
    if (vHudToastTimer) clearTimeout(vHudToastTimer);
    vHudToastTimer = setTimeout(() => {
      vHudToastTimer = null;
      if (vHudToast) vHudToast.classList.remove('visible');
    }, 3500);
  }
}

function updateModeUi() {
  if (vModeDirectBtn) vModeDirectBtn.classList.toggle('active', connectMode === 'direct');
  if (vModeRelayBtn) vModeRelayBtn.classList.toggle('active', connectMode === 'relay');
  if (vDirectFields) vDirectFields.style.display = connectMode === 'direct' ? 'grid' : 'none';
  if (vRelayFields) vRelayFields.style.display = connectMode === 'relay' ? 'grid' : 'none';
}

function updateAuthUi() {
  const mode = vAuthModeSelect ? vAuthModeSelect.value : 'auto';
  if (vPinRow) vPinRow.style.display = mode === 'pin' || mode === 'ephemeral' ? 'flex' : 'none';
  if (vPasswordRow) vPasswordRow.style.display = mode === 'password' ? 'flex' : 'none';
}

function updateHudUi() {
  const active = Boolean(ws || pc);
  if (vBtnConnect) vBtnConnect.disabled = active;
  if (vBtnDisconnect) vBtnDisconnect.disabled = !active;
  if (vBtnUpgradeAv) {
    vBtnUpgradeAv.style.display = pc && activeMediaMode === 'data_only' ? 'inline-flex' : 'none';
    vBtnUpgradeAv.disabled = mediaUpgradeInFlight;
  }
  const canDowngradeData = Boolean(pc && activeMediaMode === 'av');
  if (vBtnDowngradeData) {
    vBtnDowngradeData.style.display = canDowngradeData ? 'inline-flex' : 'none';
    vBtnDowngradeData.disabled = mediaUpgradeInFlight;
  }
  if (vHudDowngradeDataBtn) {
    vHudDowngradeDataBtn.style.display = canDowngradeData ? 'inline-flex' : 'none';
    vHudDowngradeDataBtn.disabled = mediaUpgradeInFlight;
  }
  if (vHudDowngradeMoreBtn) {
    vHudDowngradeMoreBtn.style.display = canDowngradeData ? '' : 'none';
    vHudDowngradeMoreBtn.disabled = mediaUpgradeInFlight;
  }
  if (vDataOnlyOverlay) {
    vDataOnlyOverlay.style.display =
      IS_POPOUT_WINDOW && pc && activeMediaMode === 'data_only' ? 'flex' : 'none';
  }
  if (vStageUpgradeAvBtn) {
    vStageUpgradeAvBtn.disabled = mediaUpgradeInFlight;
  }
  if (viewerStageCard) {
    viewerStageCard.style.display =
      (pc && activeMediaMode !== 'data_only') || IS_POPOUT_WINDOW ? 'flex' : 'none';
  }
  if (vHudModeBadge && (pc || !IS_POPOUT_WINDOW)) {
    vHudModeBadge.textContent = controlEnabled ? '操控中' : '只读观看';
    vHudModeBadge.className = 'pill ' + (controlEnabled ? 'live' : 'waiting');
  }
  if (vHudAudioBtn) {
    const volPct = Math.round(normalizeLocalAudioVolume(viewerPrefs && viewerPrefs.audioVolume) * 100);
    const effectiveMuted = audioMuted || volPct === 0;
    vHudAudioBtn.textContent = effectiveMuted ? '静音' : `声音 ${volPct}%`;
    vHudAudioBtn.classList.toggle('hud-audio-on', !effectiveMuted);
    vHudAudioBtn.classList.toggle('hud-audio-off', effectiveMuted);
    vHudAudioBtn.title = effectiveMuted
      ? '远端声音已静音（点击调节音量或取消静音）'
      : `远端监听音量 ${volPct}%（点击调节音量或静音）`;
  }
  if (vHudAudioMuteBtn) {
    const volPct = Math.round(normalizeLocalAudioVolume(viewerPrefs && viewerPrefs.audioVolume) * 100);
    const effectiveMuted = audioMuted || volPct === 0;
    vHudAudioMuteBtn.textContent = effectiveMuted ? '取消静音' : '静音远端声音';
  }
  if (vHudPrivacyBtn) {
    const st = remotePrivacyState || {};
    const isEphemeral = Boolean(activeEndpoint && activeEndpoint.ephemeral);
    const isDataOnly = activeMediaMode === 'data_only';
    if (!st.supported || isDataOnly) {
      vHudPrivacyBtn.style.display = 'none';
    } else {
      vHudPrivacyBtn.style.display = '';
      if (st.active) {
        vHudPrivacyBtn.disabled = false;
        vHudPrivacyBtn.className = 'danger sm hud-more-item';
        vHudPrivacyBtn.textContent = '关闭黑屏';
        vHudPrivacyBtn.title = '点击立即关闭被控端防窥黑屏';
      } else if (st.allowRemote && controlEnabled && !isEphemeral) {
        vHudPrivacyBtn.disabled = false;
        vHudPrivacyBtn.className = 'secondary sm hud-more-item';
        vHudPrivacyBtn.textContent = '电脑黑屏';
        vHudPrivacyBtn.title = '隐藏被控端物理显示器画面（动被控端鼠标秒撤）';
      } else {
        vHudPrivacyBtn.disabled = true;
        vHudPrivacyBtn.className = 'secondary sm hud-more-item';
        vHudPrivacyBtn.textContent = !st.allowRemote ? '电脑黑屏 (未授权)' : '电脑黑屏';
        vHudPrivacyBtn.title = !st.allowRemote
          ? '需在被控端勾选「允许远端开启防窥黑屏」后才可远程开启'
          : '仅非临时会话的音视频操控模式下可用';
      }
    }
  }
  if (vHudPointerLockBtn || vHudPointerModeBadge) {
    const locked = Boolean(viewerVideo && document.pointerLockElement === viewerVideo);
    const inExclusive = Boolean(exclusiveModeActive || locked);
    if (vHudPointerLockBtn) {
      vHudPointerLockBtn.textContent = inExclusive ? '退出独占 (长按 Esc)' : '独占模式';
      vHudPointerLockBtn.title = inExclusive
        ? '点击或按 Ctrl+Alt+Shift+L / 长按 Esc 3.33 秒退出独占模式'
        : '独占模式 (Ctrl+Alt+Shift+L / 长按 Esc 3.33 秒)';
      vHudPointerLockBtn.classList.toggle('hud-btn-active', inExclusive);
    }
    if (vHudPointerModeBadge) {
      vHudPointerModeBadge.textContent = inExclusive
        ? locked
          ? '独占锁鼠 (长按 Esc)'
          : '独占模式 (点击补锁)'
        : '普通协同';
      vHudPointerModeBadge.classList.toggle('is-locked', inExclusive);
      vHudPointerModeBadge.disabled = !pc || !controlEnabled;
    }
  }
  if (vHudStats) {
    const rttText = latestRttMs !== null ? `${latestRttMs}ms` : '--';
    const netMs = latestRttMs !== null ? Math.round((latestRttMs / 2) * 10) / 10 : null;
    const netText = netMs !== null ? `${netMs}ms` : '--';
    const encMs = latestTxEncodeMs !== null ? Math.round(latestTxEncodeMs * 10) / 10 : null;
    const encHwTag = latestTxHw === true ? '硬编' : latestTxHw === false ? '软编' : '';
    const encText = encMs !== null ? `${encMs}ms${encHwTag ? ` (${encHwTag})` : ''}` : '--';
    const fpsText = latestFps !== null ? `${latestFps}fps` : '--';
    const decText = latestDecodeMs !== null ? `${latestDecodeMs}ms` : '--';
    const jbText = latestJbMs !== null ? `${latestJbMs}ms` : '--';
    const jbTargetText = latestJbTargetMs !== null ? `${latestJbTargetMs}ms` : '--';
    const healTag = jbGuard.state.healCount > 0 ? ` · 自愈 ${jbGuard.state.healCount} 次` : '';
    const pathTag = latestIcePathLabel ? ` · 链路 ${latestIcePathLabel}` : '';
    const kbpsText = latestKbps !== null ? `${latestKbps}kbps` : '--';
    const parts = [netMs, encMs, latestJbMs, latestDecodeMs].filter((v) => typeof v === 'number' && Number.isFinite(v));
    const totalMs = parts.length > 0 ? Math.round(parts.reduce((a, b) => a + b, 0) * 10) / 10 : null;
    const totalText = totalMs !== null ? `${totalMs}ms` : '--';
    const encNameText = latestTxEncoderName || '--';
    vHudStats.textContent = `RTT ${rttText} · ${fpsText} · ${kbpsText}`;
    vHudStats.title = `网络 ${netText} + 编码 ${encText} + 缓冲 ${jbText}(标:${jbTargetText}) + 解码 ${decText} ≈ 估 ${totalText}${healTag}${pathTag} | 编码器: ${encNameText}`;
    if (vLatNetVal) vLatNetVal.textContent = netText;
    if (vLatEncVal) {
      vLatEncVal.textContent = encText;
      const encWarn = latestTxHw === false || (encMs !== null && encMs > 18);
      vLatEncVal.classList.toggle('is-warn', encWarn);
      vLatEncVal.title = latestTxEncoderName ? `编码器: ${latestTxEncoderName}` : '';
    }
    if (vLatJbVal) vLatJbVal.textContent = `${jbText} / 标 ${jbTargetText}`;
    if (vLatDecVal) vLatDecVal.textContent = decText;
    if (vLatTotalVal) vLatTotalVal.textContent = totalText;
  }
  if (vHudHealthDot || vHudPeekDot) {
    let tier = '';
    if (latestRttMs !== null || latestJbMs !== null) {
      const rtt = latestRttMs !== null ? latestRttMs : 0;
      const jb = latestJbMs !== null ? latestJbMs : 0;
      if (rtt > 120 || jb > 75) tier = 'poor';
      else if (rtt > 50 || jb > 35) tier = 'warn';
      else tier = 'good';
    }
    if (vHudHealthDot) {
      vHudHealthDot.className = tier ? `hud-health-dot ${tier}` : 'hud-health-dot';
    }
    if (vHudPeekDot) {
      vHudPeekDot.className = tier ? `peek-dot ${tier}` : 'peek-dot';
    }
  }
  if (vHudPinBtn) {
    vHudPinBtn.classList.toggle('hud-btn-active', hudPinned);
    vHudPinBtn.textContent = hudPinned ? '取消固定' : '固定顶栏';
  }
}

function resolveMatchingPresetId(prefs = {}) {
  const res = normalizeResolution(prefs.resolution, '1080p');
  const fps = Number(prefs.fps);
  const bitrate = Number(prefs.maxBitrateKbps);
  const lat = prefs.latencyMode || 'ultra_low';
  for (const preset of Object.values(VIEWER_SCENE_PRESETS)) {
    const presetLat = preset.latencyMode || 'balanced';
    if (
      preset.resolution === res &&
      preset.fps === fps &&
      preset.maxBitrateKbps === bitrate &&
      presetLat === lat
    ) {
      return preset.id;
    }
  }
  return 'custom';
}

function populatePresetSelect() {
  if (!vHudPresetSelect) return;
  vHudPresetSelect.innerHTML = '';
  const activePreset = resolveMatchingPresetId(viewerPrefs);
  const rendered = new Set();
  for (const group of VIEWER_PRESET_GROUPS) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.label;
    for (const id of group.presetIds) {
      const preset = VIEWER_SCENE_PRESETS[id];
      if (!preset) continue;
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.label;
      if (preset.id === activePreset) opt.selected = true;
      optgroup.appendChild(opt);
      rendered.add(preset.id);
    }
    if (optgroup.children.length > 0) {
      vHudPresetSelect.appendChild(optgroup);
    }
  }
  for (const preset of Object.values(VIEWER_SCENE_PRESETS)) {
    if (rendered.has(preset.id)) continue;
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.label;
    if (preset.id === activePreset) opt.selected = true;
    vHudPresetSelect.appendChild(opt);
  }
  const customOpt = document.createElement('option');
  customOpt.value = 'custom';
  customOpt.textContent = '自定义';
  if (activePreset === 'custom') customOpt.selected = true;
  vHudPresetSelect.appendChild(customOpt);
}

function normalizeLocalAudioVolume(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.max(0, Math.min(1, n)) * 100) / 100;
}

function applyLocalAudioVolume(vol) {
  const safe = normalizeLocalAudioVolume(vol);
  if (viewerAudio) {
    viewerAudio.volume = safe;
    viewerAudio.muted = audioMuted || safe === 0;
  }
  if (remoteAudioTrack) {
    remoteAudioTrack.enabled = !(audioMuted || safe === 0);
  }
  const pct = Math.round(safe * 100);
  if (vHudAudioVolSlider) vHudAudioVolSlider.value = String(pct);
  if (vHudAudioVolLabel) vHudAudioVolLabel.textContent = `${pct}%`;
  updateHudUi();
}

function setAudioPopoverOpen(open, { restoreStageFocus = false } = {}) {
  audioPopoverOpen = Boolean(open);
  if (audioPopoverOpen) {
    if (qualityPopoverOpen) setQualityPopoverOpen(false);
    if (keysPopoverOpen) setKeysPopoverOpen(false);
    if (morePopoverOpen) setMorePopoverOpen(false);
  }
  if (vHudAudioPopover) {
    vHudAudioPopover.classList.toggle('open', audioPopoverOpen);
  }
  if (vHudAudioBtn) {
    vHudAudioBtn.classList.toggle('hud-btn-active', audioPopoverOpen);
  }
  if (!audioPopoverOpen) {
    if (restoreStageFocus && pc && viewerStage) {
      viewerStage.focus();
    }
    if (isHudAutoHideActive()) {
      scheduleFloatingHudHide();
    }
  }
}

function setMorePopoverOpen(open, { restoreStageFocus = false } = {}) {
  morePopoverOpen = Boolean(open);
  if (morePopoverOpen) {
    if (qualityPopoverOpen) setQualityPopoverOpen(false);
    if (keysPopoverOpen) setKeysPopoverOpen(false);
    if (audioPopoverOpen) setAudioPopoverOpen(false);
  }
  if (vHudMorePopover) {
    vHudMorePopover.classList.toggle('open', morePopoverOpen);
  }
  if (vHudMoreBtn) {
    vHudMoreBtn.classList.toggle('hud-btn-active', morePopoverOpen);
  }
  if (!morePopoverOpen) {
    if (restoreStageFocus && pc && viewerStage) {
      viewerStage.focus();
    }
    if (isHudAutoHideActive()) {
      scheduleFloatingHudHide();
    }
  }
}

function renderRemotePowerUi() {
  const st = remotePowerState;
  const connected = Boolean(pc && reliableDc && reliableDc.readyState === 'open');
  const lockAllowed = Boolean(
    connected &&
      controlEnabled &&
      !activeSessionEphemeral &&
      st &&
      st.supported &&
      st.allowRemoteLock &&
      !st.ephemeralBlocked
  );
  const powerAllowed = Boolean(
    connected &&
      controlEnabled &&
      !activeSessionEphemeral &&
      st &&
      st.supported &&
      st.allowRemotePower &&
      !st.ephemeralBlocked
  );
  if (vHudPowerLockBtn) vHudPowerLockBtn.disabled = !lockAllowed;
  if (vHudPowerSleepBtn) vHudPowerSleepBtn.disabled = !powerAllowed;
  if (vHudPowerRestartBtn) vHudPowerRestartBtn.disabled = !powerAllowed;
  if (vHudPowerNote) {
    if (!connected) {
      vHudPowerNote.textContent = '连接后显示被控端电源策略';
    } else if (!st) {
      vHudPowerNote.textContent = '等待被控端回报电源策略…';
    } else if (!st.supported) {
      vHudPowerNote.textContent = '当前被控端系统不支持远程电源控制';
    } else if (activeSessionEphemeral || st.ephemeralBlocked) {
      vHudPowerNote.textContent = '临时协助会话已硬禁止远程电源控制';
    } else if (!controlEnabled) {
      vHudPowerNote.textContent = '当前为只读观看模式，远程电源已禁用';
    } else if (!st.allowRemotePower) {
      vHudPowerNote.textContent = st.allowRemoteLock
        ? '已允许锁屏；睡眠/重启需在被控端手动开启授权'
        : '被控端已关闭全部远程电源权限';
    } else {
      vHudPowerNote.textContent = '已授权锁屏 / 睡眠 / 重启（睡眠与重启将二次确认）';
    }
  }
}

function findActiveHostMac() {
  if (!activeEndpoint) return '';
  const match = savedHosts.find(
    (h) =>
      (activeEndpoint.hostId && h.hostId === activeEndpoint.hostId) ||
      (activeEndpoint.ip && h.lastLanIp === activeEndpoint.ip)
  );
  return (match && match.macAddress) || '';
}

function openPowerConfirmModal(action) {
  if (action !== 'sleep' && action !== 'restart') return;
  pendingPowerAction = action;
  powerConfirmOpen = true;
  setKeysPopoverOpen(false);
  const label = action === 'sleep' ? '睡眠' : '重启';
  if (vHudPowerConfirmTitle) {
    vHudPowerConfirmTitle.textContent = `确认使远端电脑${label}？`;
  }
  if (vHudPowerConfirmDesc) {
    vHudPowerConfirmDesc.textContent = `确定要使远端电脑进入${label}吗？请确认远端未保存的工作已妥善保存，执行后远程连接将自动断开。`;
  }
  const mac = findActiveHostMac();
  if (vHudPowerConfirmWolHint) {
    if (mac) {
      vHudPowerConfirmWolHint.className = 'viewer-power-confirm-wol';
      vHudPowerConfirmWolHint.textContent = `已记录该主机 MAC（${mac}），同局域网可通过「局域网唤醒 (WoL)」重新唤醒。`;
    } else {
      vHudPowerConfirmWolHint.className = 'viewer-power-confirm-wol is-warn';
      vHudPowerConfirmWolHint.textContent =
        action === 'sleep'
          ? '未记录该主机 MAC 地址，睡眠后将无法通过 WoL 远程唤醒！'
          : '未记录该主机 MAC 地址；重启后需等待被控端自动上线或手动开机。';
    }
  }
  if (vHudPowerConfirmOkBtn) {
    vHudPowerConfirmOkBtn.textContent = `确认${label}`;
  }
  if (vHudPowerConfirmModal) {
    vHudPowerConfirmModal.style.display = 'flex';
  }
}

function closePowerConfirmModal(restoreStageFocus = false) {
  powerConfirmOpen = false;
  pendingPowerAction = '';
  if (vHudPowerConfirmModal) {
    vHudPowerConfirmModal.style.display = 'none';
  }
  if (restoreStageFocus && pc && viewerStage) {
    viewerStage.focus();
  }
}

function setKeysPopoverOpen(open, { restoreStageFocus = false } = {}) {
  keysPopoverOpen = Boolean(open);
  if (keysPopoverOpen && qualityPopoverOpen) {
    setQualityPopoverOpen(false);
  }
  if (keysPopoverOpen && audioPopoverOpen) {
    setAudioPopoverOpen(false);
  }
  if (keysPopoverOpen && morePopoverOpen) {
    setMorePopoverOpen(false);
  }
  if (keysPopoverOpen) {
    renderRemotePowerUi();
  }
  if (vHudKeysPopover) {
    vHudKeysPopover.classList.toggle('open', keysPopoverOpen);
  }
  if (vHudKeysBtn) {
    vHudKeysBtn.classList.toggle('hud-btn-active', keysPopoverOpen);
  }
  if (!keysPopoverOpen) {
    if (restoreStageFocus && pc && viewerStage) {
      viewerStage.focus();
    }
    if (isHudAutoHideActive()) {
      scheduleFloatingHudHide();
    }
  }
}

function setQualityPopoverOpen(open, { restoreStageFocus = false } = {}) {
  qualityPopoverOpen = Boolean(open);
  if (qualityPopoverOpen && keysPopoverOpen) {
    setKeysPopoverOpen(false);
  }
  if (qualityPopoverOpen && audioPopoverOpen) {
    setAudioPopoverOpen(false);
  }
  if (qualityPopoverOpen && morePopoverOpen) {
    setMorePopoverOpen(false);
  }
  if (vHudQualityPopover) {
    vHudQualityPopover.classList.toggle('open', qualityPopoverOpen);
  }
  if (vHudQualityBtn) {
    vHudQualityBtn.classList.toggle('hud-btn-active', qualityPopoverOpen);
  }
  if (qualityPopoverOpen && pc && reliableDc && reliableDc.readyState === 'open' && !hostDisplayModesInfo) {
    requestHostDisplayModes();
  }
  if (!qualityPopoverOpen) {
    if (restoreStageFocus && pc && viewerStage) {
      viewerStage.focus();
    }
    if (isHudAutoHideActive()) {
      scheduleFloatingHudHide();
    }
  }
}

function isHudAutoHideActive() {
  return Boolean(
    IS_POPOUT_WINDOW || (viewerStage && document.fullscreenElement === viewerStage)
  );
}

function showFloatingHud() {
  if (hudHideTimer) {
    clearTimeout(hudHideTimer);
    hudHideTimer = null;
  }
  if (viewerHudBar) viewerHudBar.classList.remove('hud-hidden');
  if (vHudPeekHandle) vHudPeekHandle.classList.add('peek-hidden');
}

function hideFloatingHud() {
  if (hudHideTimer) {
    clearTimeout(hudHideTimer);
    hudHideTimer = null;
  }
  if (!isHudAutoHideActive() || hudPinned) {
    showFloatingHud();
    return;
  }
  if (qualityPopoverOpen) {
    setQualityPopoverOpen(false);
  }
  if (keysPopoverOpen) {
    setKeysPopoverOpen(false);
  }
  if (audioPopoverOpen) {
    setAudioPopoverOpen(false);
  }
  if (morePopoverOpen) {
    setMorePopoverOpen(false);
  }
  if (viewerHudBar) viewerHudBar.classList.add('hud-hidden');
  if (vHudPeekHandle) vHudPeekHandle.classList.remove('peek-hidden');
}

function clampPeekHandlePosition() {
  if (!vHudPeekHandle) return;
  const rawLeft = vHudPeekHandle.style.left;
  if (!rawLeft || !rawLeft.endsWith('px')) return;
  const currentX = Number.parseFloat(rawLeft);
  if (!Number.isFinite(currentX)) return;
  const stageWidth = viewerStage ? viewerStage.clientWidth : window.innerWidth;
  if (!Number.isFinite(stageWidth) || stageWidth <= 0) return;
  if (stageWidth <= 96) {
    vHudPeekHandle.style.left = '50%';
    return;
  }
  const minX = 48;
  const maxX = Math.max(minX, stageWidth - 48);
  const clamped = Math.max(minX, Math.min(maxX, currentX));
  vHudPeekHandle.style.left = `${Math.round(clamped)}px`;
}

function toggleFloatingHud() {
  if (viewerHudBar && viewerHudBar.classList.contains('hud-hidden')) {
    showFloatingHud();
  } else {
    hideFloatingHud();
  }
}

function scheduleFloatingHudHide() {
  if (hudHideTimer) {
    clearTimeout(hudHideTimer);
    hudHideTimer = null;
  }
  if (!isHudAutoHideActive() || hudPinned) {
    showFloatingHud();
    return;
  }
  hudHideTimer = setTimeout(() => {
    hudHideTimer = null;
    if (!pc || !isHudAutoHideActive() || hudPinned || qualityPopoverOpen || keysPopoverOpen || audioPopoverOpen || morePopoverOpen || powerConfirmOpen) return;
    const activeTag = document.activeElement && document.activeElement.tagName;
    if (activeTag === 'SELECT' || activeTag === 'INPUT') return;
    if (viewerHudBar && viewerHudBar.matches(':hover')) return;
    hideFloatingHud();
  }, 1800);
}

function sendReliable(obj) {
  if (reliableDc && reliableDc.readyState === 'open') {
    try {
      reliableDc.send(JSON.stringify(obj));
      return true;
    } catch {}
  }
  return false;
}

function sendUnreliable(obj) {
  if (unreliableDc && unreliableDc.readyState === 'open') {
    try {
      unreliableDc.send(JSON.stringify(obj));
      return true;
    } catch {}
  }
  return sendReliable(obj);
}

function normalizeViewerScaleMode(raw) {
  return raw === 'cover' || raw === 'native' ? raw : 'contain';
}

function applyViewerScaleMode() {
  const mode = normalizeViewerScaleMode(viewerPrefs.scaleMode);
  if (viewerVideoWrap) {
    viewerVideoWrap.dataset.scaleMode = mode;
  }
  const activeDim = getActiveVideoDimensions();
  if (viewerVideo) {
    if (mode === 'native' && activeDim.width > 0 && activeDim.height > 0) {
      const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
      viewerVideo.style.width = `${Math.max(1, Math.round(activeDim.width / dpr))}px`;
      viewerVideo.style.height = `${Math.max(1, Math.round(activeDim.height / dpr))}px`;
    } else {
      viewerVideo.style.width = '';
      viewerVideo.style.height = '';
    }
  }
  if (viewerMachCanvas) {
    const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
    if (mode === 'native' && activeDim.width > 0 && activeDim.height > 0) {
      viewerMachCanvas.style.left = '';
      viewerMachCanvas.style.top = '';
      viewerMachCanvas.style.width = `${Math.max(1, Math.round(activeDim.width / dpr))}px`;
      viewerMachCanvas.style.height = `${Math.max(1, Math.round(activeDim.height / dpr))}px`;
      viewerMachCanvas.style.objectFit = 'none';
      if (machWebCodecsDecoder && typeof machWebCodecsDecoder.setRenderBackingSize === 'function') {
        machWebCodecsDecoder.setRenderBackingSize(activeDim.width, activeDim.height);
      }
    } else if (viewerVideoWrap && activeDim.width > 0 && activeDim.height > 0) {
      const rect = viewerVideoWrap.getBoundingClientRect();
      const geo = computeCasCanvasBackingSize({
        cssWidth: rect.width,
        cssHeight: rect.height,
        videoWidth: activeDim.width,
        videoHeight: activeDim.height,
        scaleMode: mode,
        dpr,
      });
      if (geo.backingWidth > 0 && geo.backingHeight > 0) {
        viewerMachCanvas.style.left = `${Math.round(geo.cssLeft * 100) / 100}px`;
        viewerMachCanvas.style.top = `${Math.round(geo.cssTop * 100) / 100}px`;
        viewerMachCanvas.style.width = `${Math.round(geo.cssWidth * 100) / 100}px`;
        viewerMachCanvas.style.height = `${Math.round(geo.cssHeight * 100) / 100}px`;
        viewerMachCanvas.style.objectFit = 'fill';
        if (machWebCodecsDecoder && typeof machWebCodecsDecoder.setRenderBackingSize === 'function') {
          machWebCodecsDecoder.setRenderBackingSize(geo.backingWidth, geo.backingHeight);
        }
      } else {
        viewerMachCanvas.style.left = '';
        viewerMachCanvas.style.top = '';
        viewerMachCanvas.style.width = '';
        viewerMachCanvas.style.height = '';
        viewerMachCanvas.style.objectFit = mode === 'cover' ? 'cover' : 'contain';
      }
    } else {
      viewerMachCanvas.style.left = '';
      viewerMachCanvas.style.top = '';
      viewerMachCanvas.style.width = '';
      viewerMachCanvas.style.height = '';
      viewerMachCanvas.style.objectFit = mode === 'cover' ? 'cover' : 'contain';
    }
    if (activeDim.width > 0 && activeDim.height > 0) {
      syncMachCasSharpness(activeDim.width, activeDim.height);
    }
  }
  if (vHudScaleModeSelect) {
    vHudScaleModeSelect.value = mode;
  }
  if (vHudScaleHint) {
    vHudScaleHint.style.display = mode === 'cover' ? 'flex' : 'none';
  }
  invalidateCachedVideoRect();
  if (cruiseCasPipeline) {
    cruiseCasPipeline.syncLayout(mode);
  }
}

function syncTuningSelectsFromPrefs() {
  if (vHudPresetSelect) vHudPresetSelect.value = resolveMatchingPresetId(viewerPrefs);
  if (vHudResSelect) vHudResSelect.value = normalizeResolution(viewerPrefs.resolution, '1080p');
  if (vHudFpsSelect) vHudFpsSelect.value = String(viewerPrefs.fps || 60);
  if (vHudCaptureSysKeysCheck) {
    vHudCaptureSysKeysCheck.checked = viewerPrefs.captureSystemKeys !== false;
  }
  if (vHudAutoSyncClipCheck) {
    vHudAutoSyncClipCheck.checked = Boolean(viewerPrefs.autoSyncClipboard);
  }
  applyLocalAudioVolume(viewerPrefs.audioVolume);
  if (vHudBitrateSelect) vHudBitrateSelect.value = String(viewerPrefs.maxBitrateKbps || 16000);
  if (vHudLatencySelect) vHudLatencySelect.value = viewerPrefs.latencyMode || 'ultra_low';
  if (vHudRelSensSelect) vHudRelSensSelect.value = String(normalizeRelSensitivity(viewerPrefs.relSensitivity));
  applyViewerScaleMode();
}

function applyReceiverLatencyHint(opts = {}) {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const lat = VIEWER_LATENCY_MODES[viewerPrefs.latencyMode] || VIEWER_LATENCY_MODES.balanced;
  const hasOverride =
    typeof cfg.targetMsOverride === 'number' && Number.isFinite(cfg.targetMsOverride) && cfg.targetMsOverride >= 0;
  const baseMs = activeEngineMode === ENGINE_MODES.MACH ? 0 : Math.round(lat.playoutDelayHintSec * 1000);
  const targetMs = hasOverride ? Math.round(cfg.targetMsOverride) : baseMs;
  const hintSec = targetMs / 1000;
  const receivers = cfg.videoOnly ? [videoReceiver] : [videoReceiver, audioReceiver];
  if (videoReceiver) {
    activeVideoJbTargetMs = targetMs;
  }
  for (const receiver of receivers) {
    if (!receiver) continue;
    try {
      if ('playoutDelayHint' in receiver) {
        receiver.playoutDelayHint = hintSec;
      }
      if ('jitterBufferTarget' in receiver) {
        if (cfg.resetNullFirst) {
          receiver.jitterBufferTarget = null;
        }
        receiver.jitterBufferTarget = targetMs;
      }
    } catch {}
  }
  if (viewerVideo && viewerVideo.playbackRate !== 1.0) {
    try {
      viewerVideo.playbackRate = 1.0;
    } catch {}
  }
}

function sendCurrentPolicy() {
  jbGuard.reset();
  applyReceiverLatencyHint();
  if (activeEngineMode === ENGINE_MODES.MACH) {
    const fpsClamp = clampRefreshFps(machPrefs.fps, hostDisplayRefreshHz);
    const env = resolveMachBitrateEnvelopeForViewer();
    const payload = buildViewerPolicyPayload({
      engineMode: ENGINE_MODES.MACH,
      fps: fpsClamp.effectiveFps,
      maxBitrateKbps: env.maxKbps,
      startBitrateKbps: env.startKbps,
      minBitrateKbps: env.minKbps,
      lockNativeResolution: machPrefs.scalePolicy === 'native',
      codecPreference: machPrefs.codecPreference,
    });
    payload.machScalePolicy = machPrefs.scalePolicy || 'auto';
    sendReliable(payload);
    return;
  }
  const payload = buildViewerPolicyPayload({
    ...viewerPrefs,
    engineMode: ENGINE_MODES.CRUISE,
    cruiseSmartCodec: cruiseSmartHevcEnabled ? 'auto_hevc' : 'h264_only',
  });
  sendReliable({
    t: payload.t,
    preset: payload.preset,
    resolution: payload.resolution,
    fps: payload.fps,
    maxBitrateKbps: payload.maxBitrateKbps,
    contentHint: payload.contentHint,
    cruiseSmartCodec: payload.cruiseSmartCodec,
  });
}

function renderRemoteDisplays() {
  if (!vHudDisplaySelect) return;
  if (!remoteDisplays.length || remoteDisplays.length === 1) {
    vHudDisplaySelect.style.display = 'none';
    return;
  }
  const prevValue = vHudDisplaySelect.value;
  vHudDisplaySelect.innerHTML = '';
  remoteDisplays.forEach((d, idx) => {
    const opt = document.createElement('option');
    opt.value = String(d.id);
    const hk = idx < 9 ? ` [Ctrl+Alt+Shift+${idx + 1}]` : '';
    opt.textContent = `${d.label || '显示器'}${d.isPrimary ? ' (主)' : ''}${hk}`;
    vHudDisplaySelect.appendChild(opt);
  });
  if (prevValue && remoteDisplays.some((d) => String(d.id) === prevValue)) {
    vHudDisplaySelect.value = prevValue;
  }
  vHudDisplaySelect.style.display = 'inline-block';
}

function switchRemoteDisplayByIndex(targetIndex) {
  if (!pc || !Array.isArray(remoteDisplays) || remoteDisplays.length < 2) return false;
  let nextIdx = targetIndex;
  if (targetIndex < 0) {
    const curVal = vHudDisplaySelect ? vHudDisplaySelect.value : '';
    const curIdx = remoteDisplays.findIndex((d) => String(d.id) === curVal);
    nextIdx = curIdx >= 0 ? (curIdx + 1) % remoteDisplays.length : 0;
  }
  if (nextIdx < 0 || nextIdx >= remoteDisplays.length) return false;
  const target = remoteDisplays[nextIdx];
  if (!target) return false;
  if (vHudDisplaySelect) vHudDisplaySelect.value = String(target.id);
  sendReliable({ t: 'display:switch', displayId: String(target.id) });
  hostDisplayModesInfo = null;
  setViewerStatus(`已切换至 ${target.label || `显示器 ${nextIdx + 1}`}`);
  return true;
}

function sendRemoteKeyCombo(codes) {
  if (!pc || !controlEnabled || !Array.isArray(codes) || codes.length === 0) return;
  for (const code of codes) {
    sendReliable({ t: 'k:down', code });
  }
  setTimeout(() => {
    if (!pc) return;
    for (let i = codes.length - 1; i >= 0; i -= 1) {
      sendReliable({ t: 'k:up', code: codes[i] });
    }
  }, 25);
}

function clearDisplayConfirmBanner() {
  if (displayConfirmCountdownTimer) {
    clearInterval(displayConfirmCountdownTimer);
    displayConfirmCountdownTimer = null;
  }
  if (vHudDisplayConfirmBar) {
    vHudDisplayConfirmBar.style.display = 'none';
  }
}

function requestHostDisplayModes() {
  if (!pc || !reliableDc || reliableDc.readyState !== 'open') return;
  const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
  const vw = Math.round((window.screen && window.screen.width ? window.screen.width : window.innerWidth) * dpr);
  const vh = Math.round((window.screen && window.screen.height ? window.screen.height : window.innerHeight) * dpr);
  const displayId = vHudDisplaySelect && vHudDisplaySelect.value ? vHudDisplaySelect.value : '';
  sendReliable({
    t: 'display:modes_req',
    displayId,
    viewerWidth: vw,
    viewerHeight: vh,
  });
}

function renderHostDisplayModes(msg) {
  hostDisplayModesInfo = msg;
  if (!vHudHostModeSelect) return;
  vHudHostModeSelect.innerHTML = '';
  if (!msg || !msg.ok || !Array.isArray(msg.modes) || msg.modes.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    const errReason = msg && msg.error ? msg.error : 'unavailable';
    opt.textContent =
      errReason === 'unsupported_platform'
        ? '仅支持 Windows 被控端'
        : errReason === 'ephemeral_forbidden'
          ? '临时会话禁用分辨率切换'
          : '暂无可用原生分辨率';
    vHudHostModeSelect.appendChild(opt);
    if (vHudHostModeApplyBtn) vHudHostModeApplyBtn.disabled = true;
    if (vHudHostModeNotice) {
      vHudHostModeNotice.style.display = 'none';
      vHudHostModeNotice.textContent = '';
    }
    return;
  }

  const cur = msg.current || null;
  for (const m of msg.modes) {
    const opt = document.createElement('option');
    opt.value = `${m.width}x${m.height}@${m.refreshRate}`;
    const isCur = cur && cur.width === m.width && cur.height === m.height && cur.refreshRate === m.refreshRate;
    const tags = [];
    if (m.recommended) tags.push('推荐·贴合本机');
    else if (m.aspectMatch) tags.push('同比例');
    if (isCur) tags.push('当前');
    opt.textContent = `${m.width}×${m.height} @ ${m.refreshRate}Hz${tags.length ? ` (${tags.join(' / ')})` : ''}`;
    if (m.recommended) opt.selected = true;
    vHudHostModeSelect.appendChild(opt);
  }
  if (!vHudHostModeSelect.value && cur) {
    const curVal = `${cur.width}x${cur.height}@${cur.refreshRate}`;
    if (Array.from(vHudHostModeSelect.options).some((o) => o.value === curVal)) {
      vHudHostModeSelect.value = curVal;
    }
  }
  if (vHudHostModeApplyBtn) vHudHostModeApplyBtn.disabled = !controlEnabled;
  if (vHudHostModeNotice) {
    if (msg.fallbackNotice) {
      vHudHostModeNotice.textContent = msg.fallbackNotice;
      vHudHostModeNotice.style.display = 'block';
    } else {
      vHudHostModeNotice.style.display = 'none';
      vHudHostModeNotice.textContent = '';
    }
  }
  if (msg.state) {
    renderHostDisplayModeState(msg.state);
  }
}

function renderHostDisplayModeState(msg) {
  if (!msg) return;
  hostDisplayModeState = msg;
  if (vHudHostModeRevertBtn) {
    vHudHostModeRevertBtn.style.display = msg.hasModifiedMode ? 'inline-flex' : 'none';
  }
  if (msg.error && msg.ok === false) {
    setViewerStatus(`切换远端分辨率失败：${msg.error}`, true);
  }
  const hasRemaining = Number(msg.confirmRemainingMs) > 0;
  const hasDeadline = Number(msg.confirmDeadlineMs) > 0;
  if (msg.status === 'pending_confirm' && (hasRemaining || hasDeadline)) {
    clearDisplayConfirmBanner();
    const localDeadlinePerfMs = hasRemaining
      ? performance.now() + Number(msg.confirmRemainingMs)
      : 0;
    const updateCountdown = () => {
      const remainMs = hasRemaining
        ? localDeadlinePerfMs - performance.now()
        : Number(msg.confirmDeadlineMs) - Date.now();
      const remainSec = Math.max(0, Math.ceil(remainMs / 1000));
      const modeText =
        msg.currentMode && msg.currentMode.width
          ? `${msg.currentMode.width}×${msg.currentMode.height} @ ${msg.currentMode.refreshRate || 60}Hz`
          : '新分辨率';
      if (vHudDisplayConfirmText) {
        vHudDisplayConfirmText.textContent = `已临时切换远端显示器为 ${modeText}，${remainSec} 秒后自动还原`;
      }
      if (remainSec <= 0) {
        clearDisplayConfirmBanner();
      }
    };
    if (vHudDisplayConfirmBar) vHudDisplayConfirmBar.style.display = 'flex';
    updateCountdown();
    displayConfirmCountdownTimer = setInterval(updateCountdown, 500);
  } else {
    clearDisplayConfirmBanner();
    if (msg.status === 'reverted_timeout') {
      setViewerStatus('15 秒未确认，已自动还原被控端原始分辨率');
    } else if (msg.status === 'reverted_manual') {
      setViewerStatus('已还原被控端原始分辨率');
    } else if (msg.status === 'confirmed') {
      setViewerStatus('已保留远端分辨率（断连或退出时将自动还原）');
    }
  }
}

function setTransferBanner(text) {
  if (!vHudTransferBar) return;
  if (!text) {
    vHudTransferBar.style.display = 'none';
    vHudTransferBar.textContent = '';
  } else {
    vHudTransferBar.style.display = 'block';
    vHudTransferBar.textContent = text;
  }
}

function unlockBrowserKeyboard() {
  if (!keyboardLockActive) return;
  keyboardLockActive = false;
  if (sysKeyBannerTimer) {
    clearTimeout(sysKeyBannerTimer);
    sysKeyBannerTimer = null;
  }
  if (typeof navigator !== 'undefined' && navigator.keyboard && typeof navigator.keyboard.unlock === 'function') {
    try {
      navigator.keyboard.unlock();
    } catch {}
  }
}

function isPointerLockGameModeActive() {
  return Boolean(
    pc &&
      controlEnabled &&
      (exclusiveModeActive || (viewerVideo && document.pointerLockElement === viewerVideo))
  );
}

function isSystemHotkeyCaptureActive() {
  const inFullscreen = Boolean(viewerStage && document.fullscreenElement === viewerStage);
  if (isPointerLockGameModeActive()) return true;
  return Boolean(
    pc &&
      controlEnabled &&
      viewerPrefs.captureSystemKeys !== false &&
      inFullscreen
  );
}

const vHudEscHoldBar = el('vHudEscHoldBar');
const vHudEscHoldText = el('vHudEscHoldText');
const vHudEscHoldFill = el('vHudEscHoldFill');
let escHoldRafId = null;

function renderEscHoldProgressUi() {
  if (!vHudEscHoldBar) return;
  const st = escapeHoldController.sampleProgress();
  if (!st.visible) {
    vHudEscHoldBar.style.display = 'none';
    if (vHudEscHoldFill) vHudEscHoldFill.style.width = '0%';
    if (escHoldRafId !== null) {
      cancelAnimationFrame(escHoldRafId);
      escHoldRafId = null;
    }
    return;
  }
  vHudEscHoldBar.style.display = 'flex';
  const pct = Math.max(0, Math.min(100, Math.round(st.progress * 1000) / 10));
  const remSec = Math.max(0, st.remainingMs / 1000).toFixed(1);
  if (vHudEscHoldText) {
    const label = st.mode === 'enter' ? '长按 Esc 开启独占模式' : '长按 Esc 退出独占模式';
    vHudEscHoldText.textContent = `${label} · 剩余 ${remSec}s`;
  }
  if (vHudEscHoldFill) {
    vHudEscHoldFill.style.width = `${pct}%`;
  }
  if (st.holding) {
    escHoldRafId = requestAnimationFrame(renderEscHoldProgressUi);
  } else if (escHoldRafId !== null) {
    cancelAnimationFrame(escHoldRafId);
    escHoldRafId = null;
  }
}

let shortTapEscUpTimer = null;

function clearShortTapEscTimer() {
  if (shortTapEscUpTimer !== null) {
    clearTimeout(shortTapEscUpTimer);
    shortTapEscUpTimer = null;
  }
}

const escapeHoldController = createEscapeHoldExitController({
  holdDurationMs: 3333,
  showProgressDelayMs: 300,
  shortTapMaxMs: 500,
  onProgressStateChange: (st) => {
    if (escHoldRafId !== null) {
      cancelAnimationFrame(escHoldRafId);
      escHoldRafId = null;
    }
    if (st && st.visible) {
      renderEscHoldProgressUi();
    } else if (vHudEscHoldBar) {
      vHudEscHoldBar.style.display = 'none';
      if (vHudEscHoldFill) vHudEscHoldFill.style.width = '0%';
    }
  },
  onShortTapEscape: () => {
    if (!pc || !controlEnabled) return;
    const wireCode = mapViewerKeyCode('Escape');
    pressedCodes.add(wireCode);
    sendReliable({ t: 'k:down', code: wireCode });
    clearShortTapEscTimer();
    shortTapEscUpTimer = setTimeout(() => {
      shortTapEscUpTimer = null;
      pressedCodes.delete(wireCode);
      if (pc && controlEnabled) {
        sendReliable({ t: 'k:up', code: wireCode });
      }
    }, 45);
  },
  onHoldComplete: (mode) => {
    if (escHoldRafId !== null) {
      cancelAnimationFrame(escHoldRafId);
      escHoldRafId = null;
    }
    if (vHudEscHoldBar) vHudEscHoldBar.style.display = 'none';
    if (vHudEscHoldFill) vHudEscHoldFill.style.width = '0%';
    if (mode === 'enter') {
      enterExclusiveMode({ requestLock: true });
      setViewerStatus('已长按 Esc 3.33 秒开启远控独占模式');
    } else {
      exitExclusiveMode('esc_hold_exit', { statusText: '已长按 Esc 3.33 秒退出远控独占模式' });
    }
  },
});

function cancelEscapeHoldExit() {
  escapeHoldController.cancel();
  if (escHoldRafId !== null) {
    cancelAnimationFrame(escHoldRafId);
    escHoldRafId = null;
  }
  if (vHudEscHoldBar) vHudEscHoldBar.style.display = 'none';
  if (vHudEscHoldFill) vHudEscHoldFill.style.width = '0%';
}

function syncHotkeyCaptureState() {
  const inFullscreen = Boolean(viewerStage && document.fullscreenElement === viewerStage);
  const wantCapture = isSystemHotkeyCaptureActive();
  const wantGameMode = isPointerLockGameModeActive();
  if (window.airdeskAPI && window.airdeskAPI.viewerSetHotkeyCapture) {
    window.airdeskAPI
      .viewerSetHotkeyCapture({ active: wantCapture, pointerLockGameMode: wantGameMode })
      .catch(() => {});
  }
  if ((wantCapture && inFullscreen) || wantGameMode) {
    if (!keyboardLockActive && typeof navigator !== 'undefined' && navigator.keyboard && typeof navigator.keyboard.lock === 'function') {
      navigator.keyboard
        .lock(['AltLeft', 'AltRight', 'Tab', 'MetaLeft', 'MetaRight', 'Escape', 'F11'])
        .then(() => {
          keyboardLockActive = true;
          if (!wantGameMode) {
            setTransferBanner('已开启系统键透传（Alt+Tab / Win），按 Ctrl+Alt+Shift+F 强制退出');
            if (sysKeyBannerTimer) clearTimeout(sysKeyBannerTimer);
            sysKeyBannerTimer = setTimeout(() => {
              sysKeyBannerTimer = null;
              if (vHudTransferBar && vHudTransferBar.textContent.includes('系统键透传')) {
                setTransferBanner('');
              }
            }, 3000);
          }
        })
        .catch(() => {});
    }
  } else {
    unlockBrowserKeyboard();
  }
}

function releaseLocalPointerCapture() {
  if (capturedPointerId === null) return;
  const pid = capturedPointerId;
  capturedPointerId = null;
  if (viewerVideo && typeof viewerVideo.releasePointerCapture === 'function') {
    try {
      if (typeof viewerVideo.hasPointerCapture !== 'function' || viewerVideo.hasPointerCapture(pid)) {
        viewerVideo.releasePointerCapture(pid);
      }
    } catch {}
  }
}

function releasePressedMouseButtons(sendRemoteUp = true) {
  if (pressedMouseButtons.size > 0) {
    const buttons = Array.from(pressedMouseButtons);
    pressedMouseButtons.clear();
    if (sendRemoteUp && pc) {
      for (const button of buttons) {
        sendReliable({ t: 'm:btn', button, state: 'up' });
      }
    }
  }
  releaseLocalPointerCapture();
}

function releaseAllRemoteKeys(reason = 'viewer_blur') {
  clearShortTapEscTimer();
  if (pressedCodes.size > 0) {
    for (const code of Array.from(pressedCodes)) {
      sendReliable({ t: 'k:up', code });
    }
    pressedCodes.clear();
  }
  releasePressedMouseButtons(false);
  sendReliable({ t: 'k:release_all', reason });
}

function clearWolPollTimer() {
  if (wolPollTimer) {
    clearTimeout(wolPollTimer);
    wolPollTimer = null;
  }
}

async function probeSavedRelayHosts() {
  if (probeHostsInFlight) return;
  const groups = new Map();
  for (const h of savedHosts) {
    if (h && h.lastSignalingUrl && h.hostId) {
      const url = String(h.lastSignalingUrl).trim();
      if (!groups.has(url)) groups.set(url, []);
      groups.get(url).push(h.hostId);
    }
  }
  if (groups.size === 0) return;
  probeHostsInFlight = true;
  if (vBtnProbeSavedHosts) {
    vBtnProbeSavedHosts.disabled = true;
    vBtnProbeSavedHosts.textContent = '检测中…';
  }
  try {
    const tasks = Array.from(groups.entries()).map(async ([url, ids]) => {
      const res = await probeRelayHosts(url, ids, { timeoutMs: 3000 });
      if (res && res.ok && res.hosts) {
        const nowTs = Date.now();
        for (const id of ids) {
          const st = res.hosts[id];
          savedHostProbeStatus.set(id, {
            online: Boolean(st && st.online),
            busy: Boolean(st && st.busy),
            checkedAt: nowTs,
          });
        }
      }
    });
    await Promise.all(tasks);
    renderSavedHosts();
  } finally {
    probeHostsInFlight = false;
    if (vBtnProbeSavedHosts) {
      vBtnProbeSavedHosts.disabled = false;
      vBtnProbeSavedHosts.textContent = '刷新在线状态';
    }
  }
}

function startWolOnlinePolling(hostEntry) {
  clearWolPollTimer();
  if (!hostEntry) return;
  let attempts = 0;
  const maxAttempts = 10;
  const label = hostEntry.hostLabel || hostEntry.hostId || hostEntry.lastLanIp || '远程主机';

  const tick = async () => {
    attempts += 1;
    if (pc) {
      clearWolPollTimer();
      return;
    }
    let isUp = false;
    if (hostEntry.lastSignalingUrl && hostEntry.hostId) {
      await probeSavedRelayHosts();
      const st = savedHostProbeStatus.get(hostEntry.hostId);
      if (st && st.online) isUp = true;
    }
    if (!isUp && hostEntry.lastLanIp && window.airdeskAPI && typeof window.airdeskAPI.viewerDiscoverLan === 'function') {
      try {
        const discovered = await window.airdeskAPI.viewerDiscoverLan();
        if (
          Array.isArray(discovered) &&
          discovered.some(
            (d) =>
              d &&
              ((hostEntry.hostId && d.hostId === hostEntry.hostId) ||
                (hostEntry.lastLanIp && d.ip === hostEntry.lastLanIp))
          )
        ) {
          isUp = true;
        }
      } catch {}
    }
    if (isUp) {
      clearWolPollTimer();
      setViewerStatus(`${label} 已上线，点击「秒连」即可直连`);
      return;
    }
    if (attempts >= maxAttempts) {
      clearWolPollTimer();
      return;
    }
    wolPollTimer = setTimeout(tick, 3000);
  };
  wolPollTimer = setTimeout(tick, 3000);
}

function renderSavedHosts() {
  if (!vSavedHostsList) return;
  vSavedHostsList.innerHTML = '';
  if (!savedHosts.length) {
    vSavedHostsList.textContent = '暂无常用电脑；成功连接一次后会自动保存在这里。';
    return;
  }
  for (const h of savedHosts) {
    const row = document.createElement('div');
    row.className = 'hk-item saved-host-item';

    const info = document.createElement('div');
    info.className = 'saved-host-info';
    const title = document.createElement('strong');
    title.className = 'saved-host-title';
    title.textContent = h.hostLabel || h.hostId || h.lastLanIp;
    const probeSt = h.hostId ? savedHostProbeStatus.get(h.hostId) : null;
    if (probeSt) {
      const badge = document.createElement('span');
      badge.className =
        'saved-host-probe-badge ' +
        (probeSt.online ? (probeSt.busy ? 'is-busy' : 'is-online') : 'is-offline');
      badge.textContent = probeSt.online ? (probeSt.busy ? '在线·忙碌' : '中继在线') : '离线';
      title.appendChild(badge);
    }
    const sub = document.createElement('span');
    sub.className = 'mono saved-host-sub';
    sub.textContent = [
      h.lastLanIp ? `${h.lastLanIp}:${h.lastLanPort || 47820}` : '',
      h.hostId ? `ID:${h.hostId}` : '',
      h.lastSignalingUrl || '',
    ]
      .filter(Boolean)
      .join(' · ');
    info.appendChild(title);
    info.appendChild(sub);

    const btns = document.createElement('div');
    btns.className = 'saved-host-actions';

    const btnGo = document.createElement('button');
    btnGo.type = 'button';
    btnGo.className = 'sm';
    btnGo.textContent = '秒连';
    btnGo.onclick = () => {
      connectMode = h.lastMode === 'relay' && h.lastSignalingUrl ? 'relay' : 'direct';
      updateModeUi();
      if (vHostIpInput && h.lastLanIp) vHostIpInput.value = h.lastLanIp;
      if (vHostPortInput && h.lastLanPort) vHostPortInput.value = String(h.lastLanPort);
      if (vRelayUrlInput && h.lastSignalingUrl) vRelayUrlInput.value = h.lastSignalingUrl;
      if (vHostIdInput && h.hostId) vHostIdInput.value = h.hostId;
      if (vAuthModeSelect) vAuthModeSelect.value = 'auto';
      updateAuthUi();
      startViewerConnect().catch(() => {});
    };

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'danger sm';
    btnDel.textContent = '删除';
    btnDel.onclick = async () => {
      savedHosts = await window.airdeskAPI.viewerRemoveHost({
        hostId: h.hostId,
        lastLanIp: h.lastLanIp,
        lastLanPort: h.lastLanPort,
      });
      renderSavedHosts();
    };

    btns.appendChild(btnGo);
    if (h.macAddress && window.airdeskAPI && typeof window.airdeskAPI.viewerSendWol === 'function') {
      const btnWol = document.createElement('button');
      btnWol.type = 'button';
      btnWol.className = 'secondary sm';
      btnWol.textContent = '局域网唤醒 (WoL)';
      btnWol.title = `仅限同局域网发送 Wake-on-LAN 魔术包（MAC: ${h.macAddress}）`;
      btnWol.onclick = async () => {
        btnWol.disabled = true;
        const prevText = btnWol.textContent;
        btnWol.textContent = '发送中…';
        try {
          const res = await window.airdeskAPI.viewerSendWol({
            macAddress: h.macAddress,
            broadcastAddresses: h.wolBroadcast ? [h.wolBroadcast] : undefined,
          });
          if (res && res.ok) {
            setViewerStatus(`已向 ${h.hostLabel || h.macAddress} 发送局域网唤醒魔术包 (${h.macAddress})，正在轮询上线状态…`);
            startWolOnlinePolling(h);
          } else {
            setViewerStatus(`局域网唤醒发送失败：${(res && res.reason) || '未知错误'}`);
          }
        } catch (err) {
          setViewerStatus(`局域网唤醒异常：${(err && err.message) || err}`);
        } finally {
          btnWol.disabled = false;
          btnWol.textContent = prevText;
        }
      };
      btns.appendChild(btnWol);
    }
    btns.appendChild(btnDel);
    row.appendChild(info);
    row.appendChild(btns);
    vSavedHostsList.appendChild(row);
  }
}

const MAX_ICE_CANDIDATE_SAMPLES = 64;
let localIceCandidates = [];
let remoteIceCandidates = [];
let currentIceServers = [];
let iceDiagTimer = null;
let rtcStartedAtMs = 0;
let viewerAgentWssE2ee = null;
let agentWssFallbackTimer = null;
let activeAgentWssSupported = false;
let autoSnapshotTimer = null;
let snapshotRequestInFlight = false;
let snapshotPreviewActive = false;

function canUseFallbackSnapshot() {
  const hasVideo = hasActiveVideoFrame();
  return Boolean(
    !hasVideo &&
    !manualDisconnect &&
    activeEndpoint &&
    !activeEndpoint.ephemeral &&
    activeAgentBridgeMode !== 'off' &&
    viewerAgentWssE2ee &&
    viewerAgentWssE2ee.isOpen()
  );
}

function updateFallbackSnapshotUi() {
  const eligible = canUseFallbackSnapshot();
  if (vBtnGrabSnapshot) {
    vBtnGrabSnapshot.style.display = eligible ? 'inline-flex' : 'none';
    if (!eligible) vBtnGrabSnapshot.disabled = false;
  }
  if (vAutoSnapshotWrap) {
    vAutoSnapshotWrap.style.display = eligible ? 'inline-flex' : 'none';
  }
  if (!eligible && vAutoSnapshotCheck) {
    vAutoSnapshotCheck.checked = false;
  }
}

function stopFallbackSnapshotPreview({ clearImage = true } = {}) {
  if (autoSnapshotTimer) {
    clearTimeout(autoSnapshotTimer);
    autoSnapshotTimer = null;
  }
  if (vAutoSnapshotCheck) {
    vAutoSnapshotCheck.checked = false;
  }
  snapshotPreviewActive = false;
  if (clearImage && vFallbackSnapshotImg) {
    vFallbackSnapshotImg.style.display = 'none';
    vFallbackSnapshotImg.removeAttribute('src');
  }
  updateFallbackSnapshotUi();
}

async function grabFallbackSnapshot({ fromAuto = false } = {}) {
  if (fromAuto && typeof document !== 'undefined' && document.hidden) {
    return false;
  }
  if (!canUseFallbackSnapshot()) {
    stopFallbackSnapshotPreview({ clearImage: hasActiveVideoFrame() });
    return false;
  }
  if (snapshotRequestInFlight) return false;
  snapshotRequestInFlight = true;
  if (vBtnGrabSnapshot && !fromAuto) {
    vBtnGrabSnapshot.disabled = true;
    vBtnGrabSnapshot.textContent = '抓取中...';
  }
  try {
    const res = await viewerAgentRpc.sendRequest(
      'remote_screenshot',
      { maxWidth: 1280, quality: 72 },
      { timeoutMs: 20000 }
    );
    const dataUrl = buildSafeSnapshotDataUrl(res);
    if (!dataUrl) {
      if (!fromAuto) setViewerStatus('单帧截图返回格式异常（已拦截非安全图片数据）', true);
      return false;
    }
    if (!canUseFallbackSnapshot()) {
      return false;
    }
    if (viewerStageCard && viewerStageCard.style.display === 'none') {
      viewerStageCard.style.display = 'flex';
    }
    if (vFallbackSnapshotImg) {
      vFallbackSnapshotImg.src = dataUrl;
      vFallbackSnapshotImg.style.display = 'block';
    }
    snapshotPreviewActive = true;
    const dimLabel = res && res.width && res.height ? ` (${res.width}×${res.height})` : '';
    const ts = new Date().toLocaleTimeString();
    setViewerStatus(`E2EE WSS 单帧截屏预览已更新${dimLabel} · ${ts}`);
    return true;
  } catch (err) {
    if (!fromAuto) {
      setViewerStatus(`抓取远端单帧截图失败：${(err && err.message) || err}`, true);
    }
    return false;
  } finally {
    snapshotRequestInFlight = false;
    if (vBtnGrabSnapshot) {
      vBtnGrabSnapshot.disabled = false;
      vBtnGrabSnapshot.textContent = '抓取远端单帧截图';
    }
    const isHidden = typeof document !== 'undefined' && document.hidden;
    if (vAutoSnapshotCheck && vAutoSnapshotCheck.checked && canUseFallbackSnapshot() && !isHidden) {
      if (autoSnapshotTimer) clearTimeout(autoSnapshotTimer);
      autoSnapshotTimer = setTimeout(() => {
        autoSnapshotTimer = null;
        grabFallbackSnapshot({ fromAuto: true }).catch(() => {});
      }, 2000);
    }
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (autoSnapshotTimer) {
        clearTimeout(autoSnapshotTimer);
        autoSnapshotTimer = null;
      }
      return;
    }
    if (
      vAutoSnapshotCheck &&
      vAutoSnapshotCheck.checked &&
      canUseFallbackSnapshot() &&
      !snapshotRequestInFlight &&
      !autoSnapshotTimer
    ) {
      grabFallbackSnapshot({ fromAuto: true }).catch(() => {});
    }
  });
}

function clearIceDiagUi() {
  if (iceDiagTimer) {
    clearTimeout(iceDiagTimer);
    iceDiagTimer = null;
  }
  if (vIceDiagBanner) vIceDiagBanner.style.display = 'none';
  if (vIceDiagTitle) vIceDiagTitle.textContent = '';
  if (vIceDiagAdvice) vIceDiagAdvice.textContent = '';
  if (vBtnSwitchAgentWss) vBtnSwitchAgentWss.style.display = 'none';
  updateFallbackSnapshotUi();
}

function renderIceDiagUi(stateLabel) {
  const diag = analyzeIceDiagnostics({
    localCandidates: localIceCandidates,
    remoteCandidates: remoteIceCandidates,
    iceServers: currentIceServers,
    iceConnectionState: stateLabel || (pc ? pc.iceConnectionState : ''),
    elapsedMs: rtcStartedAtMs ? Date.now() - rtcStartedAtMs : 0,
  });
  if (vIceDiagBanner && vIceDiagTitle && vIceDiagAdvice) {
    vIceDiagTitle.textContent = diag.title;
    vIceDiagAdvice.textContent = diag.advice;
    vIceDiagBanner.style.display = 'block';
    const canOfferWss =
      activeAgentWssSupported &&
      activeAgentBridgeMode !== 'off' &&
      Boolean(activeEndpoint && !activeEndpoint.ephemeral) &&
      (!viewerAgentWssE2ee || !viewerAgentWssE2ee.isOpen());
    if (vBtnSwitchAgentWss) {
      vBtnSwitchAgentWss.style.display = canOfferWss ? 'inline-flex' : 'none';
    }
    updateFallbackSnapshotUi();
  }
  if (!viewerAgentWssE2ee || !viewerAgentWssE2ee.isOpen()) {
    setViewerStatus(diag.title, diag.severity === 'error');
  }
  return diag;
}

function destroyViewerAgentWssE2ee(reason = 'closed') {
  if (agentWssFallbackTimer) {
    clearTimeout(agentWssFallbackTimer);
    agentWssFallbackTimer = null;
  }
  if (viewerAgentWssE2ee) {
    try {
      viewerAgentWssE2ee.close(reason);
    } catch {}
    viewerAgentWssE2ee = null;
  }
  stopFallbackSnapshotPreview({ clearImage: true });
}

async function activateAgentWssFallback(triggerReason = 'auto') {
  if (!activeAgentWssSupported) return false;
  if (manualDisconnect || !activeEndpoint || activeEndpoint.ephemeral) return false;
  if (activeAgentBridgeMode === 'off') return false;
  if (agentDc && agentDc.readyState === 'open') return false;
  if (viewerAgentWssE2ee) return true;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;

  const e2ee = createAgentWssE2eeChannel({
    role: 'viewer',
    hostId: activeEndpoint.hostId || '',
    sessionToken: activeEndpoint.sessionToken || '',
    requireAuth: true,
    sendSignaling: (payload) => sendWs(payload),
    onError: (err) => console.warn('[AirDesk Agent E2EE Viewer]:', err && err.message ? err.message : err),
  });
  viewerAgentWssE2ee = e2ee;
  try {
    await e2ee.sendInit();
    return true;
  } catch (err) {
    console.warn('[AirDesk Agent E2EE Viewer init failed]:', triggerReason, err && err.message ? err.message : err);
    if (viewerAgentWssE2ee === e2ee) {
      destroyViewerAgentWssE2ee('init_failed');
    }
    return false;
  }
}

async function cleanupRtc() {
  cancelEscapeHoldExit();
  clearShortTapEscTimer();
  clearPendingEngineSwitch();
  exclusiveModeActive = false;
  pendingClickToCompleteExclusive = false;
  releaseAllRemoteKeys('cleanup');
  deactivateMachNativePipeline('rtc_cleanup', false);
  if (machVideoDc) {
    try {
      machVideoDc.close();
    } catch {}
    machVideoDc = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  if (reliableDc) {
    try {
      reliableDc.close();
    } catch {}
    reliableDc = null;
  }
  if (unreliableDc) {
    try {
      unreliableDc.close();
    } catch {}
    unreliableDc = null;
  }
  if (fileDc) {
    try {
      fileDc.close();
    } catch {}
    fileDc = null;
  }
  if (activeIncomingClipboardImage) {
    if (activeIncomingClipboardImage.timer) clearTimeout(activeIncomingClipboardImage.timer);
    activeIncomingClipboardImage = null;
  }
  viewerAgentRpc.detachChannel('viewer_cleanup');
  if (agentDc) {
    try {
      agentDc.close();
    } catch {}
    agentDc = null;
  }
  activeMediaMode = 'av';
  activeAgentBridgeMode = 'off';
  mediaUpgradeInFlight = false;
  pendingMediaTransition = null;
  clearPendingMediaTransitionTimer();
  syncViewerMcpBridge();
  videoReceiver = null;
  audioReceiver = null;
  clearPendingPointerFlush();
  remoteDisplays = [];
  renderRemoteDisplays();
  setTransferBanner('');
  latestDecodeMs = null;
  latestJbMs = null;
  latestTxEncodeMs = null;
  latestTxHw = null;
  latestTxEncoderName = '';
  cruiseSwEncodeWarnSinceMs = 0;
  cruiseSwEncodeToastShown = false;
  ultraLowJbStickySinceMs = 0;
  lastUltraLowNudgeAtMs = 0;
  if (pendingFileOffer) {
    pendingFileOffer.reject(new Error('会话已断开'));
    pendingFileOffer = null;
  }
  if (pendingFileAck) {
    pendingFileAck.reject(new Error('会话已断开'));
    pendingFileAck = null;
  }
  if (window.airdeskAPI && window.airdeskAPI.viewerSetHotkeyCapture) {
    window.airdeskAPI.viewerSetHotkeyCapture(false).catch(() => {});
  }
  unlockBrowserKeyboard();
  if (pc) {
    try {
      pc.close();
    } catch {}
    pc = null;
  }
  if (viewerVideo) {
    viewerVideo.srcObject = null;
    viewerVideo.style.cursor = 'default';
  }
  machFirstFrameRendered = false;
  lastSentCursorComposite = null;
  lastAutoShowLocalCursor = null;
  lastRemoteCursorShape = 'default';
  remoteSecureDesktopActive = false;
  cursorStallDetector.reset();
  hiddenCursorHint.reset();
  renderCursorHintBar();
  if (viewerAudio) {
    try {
      viewerAudio.pause();
    } catch {}
    viewerAudio.srcObject = null;
  }
  remoteAudioTrack = null;
  pendingRemoteIce = [];
  controlEnabled = false;
  codecFallbackInFlight = false;
  if (cruiseCasPipeline) {
    cruiseCasPipeline.dispose();
  }
  clearIceDiagUi();
  destroyViewerAgentWssE2ee('viewer_cleanup');
  localIceCandidates = [];
  remoteIceCandidates = [];
  currentIceServers = [];
  rtcStartedAtMs = 0;
  activeAgentWssSupported = false;
  remotePrivacyState = { supported: false, allowRemote: false, active: false, reason: '' };
  clearDisplayConfirmBanner();
  hostDisplayModesInfo = null;
  hostDisplayModeState = null;
  if (vHudHostModeRevertBtn) vHudHostModeRevertBtn.style.display = 'none';
  if (vHudHostModeApplyBtn) vHudHostModeApplyBtn.disabled = true;
  if (vHudHostModeNotice) {
    vHudHostModeNotice.style.display = 'none';
    vHudHostModeNotice.textContent = '';
  }
  latestRttMs = null;
  latestFps = null;
  latestKbps = null;
  latestIcePathLabel = '';
  latestDecodeMs = null;
  latestJbMs = null;
  latestJbTargetMs = null;
  activeVideoJbTargetMs = null;
  jbGuard.reset();
  lastRxBytes = 0;
  lastRxStatsAt = 0;
  prevInSnap = null;
  iceRestartAttempts = 0;
  iceRestartInFlight = false;
  if (document.pointerLockElement === viewerVideo) {
    try {
      document.exitPointerLock();
    } catch {}
  }
  if (document.fullscreenElement === viewerStage) {
    try {
      await document.exitFullscreen();
    } catch {}
  }
  releasePressedMouseButtons(false);
  setKeysPopoverOpen(false);
  setQualityPopoverOpen(false);
  showFloatingHud();
  setAudioPopoverOpen(false);
  setMorePopoverOpen(false);
  closePowerConfirmModal(false);
  remotePowerState = null;
  activeSessionEphemeral = false;
  lastAutoSyncedClip = '';
  renderRemotePowerUi();
  updateHudUi();
}

async function disconnectViewer(reasonText = '已断开远程连接') {
  manualDisconnect = true;
  flushTrafficSessionToStore();
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsReconnectAttempt = 0;
  wsGen += 1;
  rtcGen += 1;
  if (ws) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'session:close', reason: 'viewer_exit' }));
      }
      ws.close();
    } catch {}
    ws = null;
  }
  await cleanupRtc();
  activeEndpoint = null;
  setViewerStatus(reasonText);
  updateHudUi();
}

function sendWs(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

async function tryIceRestart(targetPc, myRtcGen) {
  if (manualDisconnect || rtcGen !== myRtcGen || pc !== targetPc || iceRestartInFlight) return;
  if (!ws || ws.readyState !== WebSocket.OPEN || iceRestartAttempts >= 2) return;
  iceRestartInFlight = true;
  iceRestartAttempts += 1;
  try {
    setViewerStatus(`检测到网络波动，正在尝试无缝重建通道 (${iceRestartAttempts}/2)...`);
    const offer = await targetPc.createOffer({ iceRestart: true });
    if (manualDisconnect || rtcGen !== myRtcGen || pc !== targetPc) return;
    await targetPc.setLocalDescription(offer);
    sendWs({ type: 'rtc:offer', sdp: offer.sdp, iceRestart: true });
  } catch {
    // Wait for WS reconnect fallback
  } finally {
    iceRestartInFlight = false;
  }
}

function prioritizeOfferSdp(sdp) {
  let out = sdp || '';
  if (viewerPrefs.preferHevc) {
    // Keep existing SDP structure and boost audio + playout-delay
  }
  if (activeEngineMode === ENGINE_MODES.MACH) {
    const env = resolveMachBitrateEnvelopeForViewer();
    out = injectVideoBitrateFmtp(out, {
      startKbps: env.startKbps,
      minKbps: env.minKbps,
      maxKbps: env.maxKbps,
    });
  }
  out = enhanceAudioOpusSdp(out);
  // ensurePlayoutDelayExtInSdp returns { sdp, extId }, not a string. Returning
  // the wrapper here feeds an object straight into setLocalDescription(), which
  // rejects it with "Failed to parse SessionDescription. [object Object]" and
  // kills the session right after client:approved. host.js has always taken
  // .sdp from this helper; the viewer must too.
  const ext = ensurePlayoutDelayExtInSdp(out);
  return (ext && typeof ext.sdp === 'string') ? ext.sdp : out;
}

function schedulePendingMediaTransitionTimeout(targetMode) {
  clearPendingMediaTransitionTimer();
  const targetPc = pc;
  pendingMediaTransitionTimer = setTimeout(async () => {
    pendingMediaTransitionTimer = null;
    if (pendingMediaTransition !== targetMode) return;
    pendingMediaTransition = null;
    mediaUpgradeInFlight = false;
    if (pc && pc === targetPc && pc.signalingState === 'have-local-offer') {
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
    }
    setViewerStatus(
      targetMode === 'av'
        ? '开启画面超时（远端可能处于锁屏/UAC，数据通道保持活跃）'
        : '关闭画面超时，请重试（数据通道保持活跃）',
      true
    );
    updateHudUi();
  }, 10000);
}

function buildPopoutSpecFromEndpoint(ep, { mediaMode = 'av' } = {}) {
  if (!ep || typeof ep !== 'object') return null;
  return {
    mode: ep.mode,
    ip: ep.ip,
    port: ep.port,
    relayUrl: ep.relayUrl,
    hostId: ep.hostId,
    authChoice: ep.authMode === 'password' ? 'password' : 'auto',
    pinCode: '',
    password: ep.password || '',
    label: ep.ip || ep.hostId || '',
    mediaMode: mediaMode === 'data_only' ? 'data_only' : 'av',
  };
}

function ensureMachVideoDataChannel(targetPeer, isStaleFn) {
  if (!targetPeer) return null;
  if (machVideoDc && machVideoDc.readyState !== 'closed') {
    return machVideoDc;
  }
  machVideoDc = targetPeer.createDataChannel(VIEWER_DC_LABELS.machVideo, {
    ordered: false,
    maxRetransmits: 0,
  });
  machVideoDc.binaryType = 'arraybuffer';
  machVideoDc.onmessage = (ev) => {
    if ((typeof isStaleFn === 'function' && isStaleFn()) || !machNativeActive) return;
    if (ev.data instanceof ArrayBuffer) {
      machFrameReassembler.pushPacket(new Uint8Array(ev.data));
    } else if (ArrayBuffer.isView(ev.data)) {
      machFrameReassembler.pushPacket(new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength));
    }
  };
  machVideoDc.onclose = () => {
    if (!(typeof isStaleFn === 'function' && isStaleFn()) && machNativeActive) {
      deactivateMachNativePipeline('mach_dc_closed', false);
    }
  };
  return machVideoDc;
}

async function sendMachHelloIfEligible(isStaleFn = null) {
  if (activeEngineMode !== ENGINE_MODES.MACH || activeMediaMode === 'data_only') return;
  if (!reliableDc || reliableDc.readyState !== 'open') return;
  if (!clientMachWebCodecsCaps && clientMachWebCodecsCapsPromise) {
    await Promise.race([
      clientMachWebCodecsCapsPromise,
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]).catch(() => {});
    if (typeof isStaleFn === 'function' && isStaleFn()) return;
  }
  if (activeEngineMode !== ENGINE_MODES.MACH || activeMediaMode === 'data_only') return;
  if (clientMachWebCodecsCaps && clientMachWebCodecsCaps.supported) {
    const pipeSel = document.getElementById('vMachPipelineSelect');
    const chromaSel = document.getElementById('vMachChromaSelect');
    sendReliable({
      t: 'mach:hello',
      clientCaps: clientMachWebCodecsCaps,
      pipelinePref: pipeSel ? pipeSel.value : 'auto',
      chromaPref: chromaSel ? chromaSel.value : 'auto',
      scalePolicy: machPrefs.scalePolicy || 'auto',
    });
  }
}

async function upgradeDataOnlyToAv() {
  if (!pc || activeMediaMode !== 'data_only' || mediaUpgradeInFlight) return false;
  if (!ws || ws.readyState !== WebSocket.OPEN || !canRenegotiateInPlace(pc)) return false;
  mediaUpgradeInFlight = true;
  updateHudUi();
  try {
    const targetPc = pc;
    if (activeEngineMode === ENGINE_MODES.MACH) {
      ensureMachVideoDataChannel(targetPc, () => manualDisconnect || pc !== targetPc);
    }
    const transceivers = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
    let videoTransceiver = transceivers.find(
      (t) =>
        (t.receiver && t.receiver.track && t.receiver.track.kind === 'video') ||
        (t.sender && t.sender.track && t.sender.track.kind === 'video')
    );
    if (videoTransceiver) {
      videoTransceiver.direction = 'recvonly';
    } else {
      videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    }
    try {
      if (
        typeof RTCRtpReceiver !== 'undefined' &&
        typeof RTCRtpReceiver.getCapabilities === 'function' &&
        typeof videoTransceiver.setCodecPreferences === 'function'
      ) {
        const caps = RTCRtpReceiver.getCapabilities('video');
        if (caps && Array.isArray(caps.codecs) && caps.codecs.length > 0) {
          const sorted = sortPreferredVideoCodecs(caps.codecs, resolveViewerCodecPreference());
          if (sorted.length > 0) videoTransceiver.setCodecPreferences(sorted);
        }
      }
    } catch {}
    const audioTransceiver = transceivers.find(
      (t) =>
        (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') ||
        (t.sender && t.sender.track && t.sender.track.kind === 'audio')
    );
    if (audioTransceiver) {
      audioTransceiver.direction = 'recvonly';
    } else {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }
    const rawOffer = await pc.createOffer();
    const tunedSdp = prioritizeOfferSdp(rawOffer.sdp);
    await pc.setLocalDescription({ type: rawOffer.type, sdp: tunedSdp });
    pendingMediaTransition = 'av';
    schedulePendingMediaTransitionTimeout('av');
    sendWs({ type: 'rtc:offer', sdp: pc.localDescription.sdp, renegotiate: true, mediaMode: 'av' });
    setViewerStatus('正在原地升轨至画面串流（AI 通道保持不中断）...');
    return true;
  } catch (err) {
    pendingMediaTransition = null;
    clearPendingMediaTransitionTimer();
    if (pc && pc.signalingState === 'have-local-offer') {
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
    }
    setViewerStatus('升轨画面失败（数据通道保持活跃）：' + (err && err.message ? err.message : err), true);
    return false;
  } finally {
    mediaUpgradeInFlight = false;
    updateHudUi();
  }
}

async function downgradeAvToDataOnly() {
  if (!pc || activeMediaMode !== 'av' || mediaUpgradeInFlight) return false;
  if (!ws || ws.readyState !== WebSocket.OPEN || !canRenegotiateInPlace(pc)) return false;
  mediaUpgradeInFlight = true;
  updateHudUi();
  try {
    if (machNativeActive) {
      deactivateMachNativePipeline('downgrade_data_only', false);
    }
    const transceivers = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
    for (const t of transceivers) {
      const kind =
        (t.receiver && t.receiver.track && t.receiver.track.kind) ||
        (t.sender && t.sender.track && t.sender.track.kind) ||
        '';
      if (kind === 'video' || kind === 'audio') {
        try {
          t.direction = 'inactive';
        } catch {}
      }
    }
    const rawOffer = await pc.createOffer();
    await pc.setLocalDescription({ type: rawOffer.type, sdp: rawOffer.sdp });
    pendingMediaTransition = 'data_only';
    schedulePendingMediaTransitionTimeout('data_only');
    sendWs({ type: 'rtc:offer', sdp: pc.localDescription.sdp, renegotiate: true, mediaMode: 'data_only' });
    setViewerStatus('正在关闭远程画面并退回「仅传数据 (AI)」省流模式...');
    return true;
  } catch (err) {
    pendingMediaTransition = null;
    clearPendingMediaTransitionTimer();
    if (pc && pc.signalingState === 'have-local-offer') {
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
    }
    setViewerStatus('关闭画面失败（连接保持活跃）：' + (err && err.message ? err.message : err), true);
    return false;
  } finally {
    mediaUpgradeInFlight = false;
    updateHudUi();
  }
}

async function startRtc(
  iceServers = [],
  { initialControlEnabled = false, mediaMode = 'av', agentBridge = 'off', agentWssFallback = false } = {}
) {
  const myRtcGen = ++rtcGen;
  await cleanupRtc();
  if (manualDisconnect || rtcGen !== myRtcGen) return;
  controlEnabled = Boolean(initialControlEnabled);
  activeSessionEphemeral = Boolean(activeEndpoint && activeEndpoint.ephemeral);
  activeMediaMode = mediaMode === 'data_only' ? 'data_only' : 'av';
  activeAgentBridgeMode = normalizeAgentBridgeMode(
    agentBridge,
    Boolean(activeEndpoint && activeEndpoint.ephemeral)
  );
  activeAgentWssSupported =
    Boolean(agentWssFallback) &&
    activeAgentBridgeMode !== 'off' &&
    Boolean(activeEndpoint && !activeEndpoint.ephemeral);
  currentIceServers = Array.isArray(iceServers) ? iceServers.slice() : [];
  rtcStartedAtMs = Date.now();

  const peer = new RTCPeerConnection({
    iceServers: Array.isArray(iceServers) ? iceServers : [],
    iceCandidatePoolSize: Array.isArray(iceServers) && iceServers.length > 0 ? 2 : 0,
  });
  pc = peer;
  const isStale = () => manualDisconnect || rtcGen !== myRtcGen || pc !== peer;
  const hostLabelForTraffic =
    (activeEndpoint && (activeEndpoint.hostLabel || activeEndpoint.ip || activeEndpoint.hostId)) || '远程电脑';
  const hostIdForTraffic = (activeEndpoint && activeEndpoint.hostId) || '';
  if (!viewerTrafficMeter.getSnapshot().active) {
    viewerTrafficMeter.startSession({
      hostLabel: hostLabelForTraffic,
      hostId: hostIdForTraffic,
      engineMode: activeEngineMode,
      route: latestIcePathLabel || (activeEndpoint && activeEndpoint.mode === 'relay' ? '中继' : '直连'),
    });
  } else {
    viewerTrafficMeter.commitSegment();
    viewerTrafficMeter.updateMeta({
      hostLabel: hostLabelForTraffic,
      hostId: hostIdForTraffic,
      engineMode: activeEngineMode,
    });
  }
  updateLiveTrafficUi();

  iceDiagTimer = setTimeout(() => {
    iceDiagTimer = null;
    if (isStale()) return;
    const noVideo = activeMediaMode !== 'data_only' && !hasActiveVideoFrame();
    if (peer.iceConnectionState === 'checking' && (noVideo || activeMediaMode === 'data_only')) {
      renderIceDiagUi('checking');
    }
  }, 8000);

  if (activeAgentWssSupported && activeAgentBridgeMode !== 'off' && activeEndpoint && !activeEndpoint.ephemeral) {
    agentWssFallbackTimer = setTimeout(() => {
      agentWssFallbackTimer = null;
      if (isStale()) return;
      if (!agentDc || agentDc.readyState !== 'open') {
        activateAgentWssFallback('dc_timeout').catch(() => {});
      }
    }, 4000);
  }

  peer.oniceconnectionstatechange = () => {
    if (isStale()) return;
    const st = peer.iceConnectionState;
    if (st === 'connected' || st === 'completed') {
      iceRestartAttempts = 0;
      iceRestartInFlight = false;
      clearIceDiagUi();
      if (agentWssFallbackTimer) {
        clearTimeout(agentWssFallbackTimer);
        agentWssFallbackTimer = null;
      }
      setViewerStatus(
        activeMediaMode === 'data_only'
          ? '已建立无画面纯数据加密通道（AI 省流模式 · 可随时点击「开启画面」）'
          : '已建立超低延迟画面通道'
      );
      updateHudUi();
    } else if (st === 'failed') {
      renderIceDiagUi('failed');
      if (activeAgentWssSupported && activeAgentBridgeMode !== 'off' && activeEndpoint && !activeEndpoint.ephemeral) {
        activateAgentWssFallback('ice_failed').catch(() => {});
      }
      tryIceRestart(peer, myRtcGen).catch(() => {});
    } else if (st === 'disconnected') {
      tryIceRestart(peer, myRtcGen).catch(() => {});
    }
  };

  peer.ontrack = (evt) => {
    if (isStale()) return;
    if (evt.track.kind === 'audio') {
      audioReceiver = evt.receiver || null;
      remoteAudioTrack = evt.track;
      const vol = normalizeLocalAudioVolume(viewerPrefs && viewerPrefs.audioVolume);
      evt.track.enabled = !(audioMuted || vol === 0);
      if (viewerAudio) {
        viewerAudio.volume = vol;
        viewerAudio.muted = audioMuted || vol === 0;
        viewerAudio.srcObject = (evt.streams && evt.streams[0]) || new MediaStream([evt.track]);
        viewerAudio.play().catch(() => {});
      }
      applyReceiverLatencyHint();
      return;
    }
    if (evt.track.kind === 'video' && viewerVideo) {
      videoReceiver = evt.receiver || null;
      applyReceiverLatencyHint();
      // Keep viewerVideo video-only and muted so audio plays exclusively through viewerAudio.
      viewerVideo.muted = true;
      viewerVideo.srcObject = new MediaStream([evt.track]);
      const clearFallbackOnLiveVideo = () => {
        if (viewerVideo && viewerVideo.videoWidth > 0) {
          stopFallbackSnapshotPreview({ clearImage: true });
        }
      };
      viewerVideo.addEventListener('loadeddata', clearFallbackOnLiveVideo, { once: true });
      viewerVideo.addEventListener('playing', clearFallbackOnLiveVideo, { once: true });
      viewerVideo.play().catch(() => {});
      syncCruiseCasPipeline();
      updateHudUi();
    }
  };

  const viewerEffChannel = activeEndpoint && activeEndpoint.mode === 'relay' ? 'relay' : 'lan';
  const viewerHasTurn = hasTurnServerInIceList(currentIceServers);
  peer.onicecandidate = (evt) => {
    if (isStale() || !evt.candidate) return;
    const candStr = evt.candidate.candidate || '';
    if (
      candStr &&
      shouldDropIceCandidate({
        candidateStr: candStr,
        effectiveChannel: viewerEffChannel,
        hasTurnServer: viewerHasTurn,
        allowVirtualNet: true,
        activePeerIsOverlay: viewerEffChannel !== 'relay',
      })
    ) {
      return;
    }
    if (candStr && localIceCandidates.length < MAX_ICE_CANDIDATE_SAMPLES) {
      localIceCandidates.push(candStr);
    }
    sendWs({
      type: 'rtc:ice',
      candidate: evt.candidate.toJSON ? evt.candidate.toJSON() : evt.candidate,
    });
  };

  if (activeMediaMode !== 'data_only') {
    await Promise.race([
      clientDecoderProbePromise,
      new Promise((resolve) => setTimeout(resolve, 250)),
    ]);
    if (isStale()) return;
    const videoTransceiver = peer.addTransceiver('video', { direction: 'recvonly' });
    try {
      if (
        typeof RTCRtpReceiver !== 'undefined' &&
        typeof RTCRtpReceiver.getCapabilities === 'function' &&
        typeof videoTransceiver.setCodecPreferences === 'function'
      ) {
        const caps = RTCRtpReceiver.getCapabilities('video');
        if (caps && Array.isArray(caps.codecs) && caps.codecs.length > 0) {
          const sorted = sortPreferredVideoCodecs(caps.codecs, resolveViewerCodecPreference());
          if (sorted.length > 0) videoTransceiver.setCodecPreferences(sorted);
        }
      }
    } catch {}
    peer.addTransceiver('audio', { direction: 'recvonly' });
  }

  reliableDc = peer.createDataChannel(VIEWER_DC_LABELS.reliable, { ordered: true });
  unreliableDc = peer.createDataChannel(VIEWER_DC_LABELS.unreliable, {
    ordered: false,
    maxRetransmits: 0,
  });
  if (activeEngineMode === ENGINE_MODES.MACH && activeMediaMode !== 'data_only') {
    ensureMachVideoDataChannel(peer, isStale);
  } else {
    machVideoDc = null;
  }
  if (activeMediaMode === 'data_only' || activeAgentBridgeMode !== 'off') {
    agentDc = peer.createDataChannel(VIEWER_DC_LABELS.agent, { ordered: true });
    const createdAgentDc = agentDc;
    if (typeof createdAgentDc.addEventListener === 'function') {
      createdAgentDc.addEventListener('open', () => {
        if (isStale() || agentDc !== createdAgentDc) return;
        if (viewerAgentWssE2ee && viewerAgentWssE2ee.isOpen()) {
          return;
        }
        if (agentWssFallbackTimer) {
          clearTimeout(agentWssFallbackTimer);
          agentWssFallbackTimer = null;
        }
      });
    }
    viewerAgentRpc.attachChannel(agentDc);
  }
  unreliableDc.onmessage = (evt) => {
    if (isStale() || typeof evt.data !== 'string') return;
    try {
      const msg = JSON.parse(evt.data);
      if (msg.t === 'cursor:pos') {
        cursorStallDetector.recordRemoteCursorPos(msg.x, msg.y);
      } else if (msg.t === 'cursor:shape') {
        lastRemoteCursorShape = normalizeCursorShape(msg.shape);
        hiddenCursorHint.setRemoteShape(lastRemoteCursorShape, getCursorGuardContext());
        syncViewerCursorStyle();
      }
    } catch {}
  };
  fileDc = peer.createDataChannel(VIEWER_DC_LABELS.file, { ordered: true });
  fileDc.binaryType = 'arraybuffer';
  try {
    fileDc.bufferedAmountLowThreshold = 256 * 1024;
  } catch {}
  fileDc.onclose = () => {
    if (isStale()) return;
    viewerOutgoingFileQueue.length = 0;
    rejectViewerFileTransferWaiters('文件通道已关闭');
  };
  fileDc.onerror = () => {
    if (isStale()) return;
    rejectViewerFileTransferWaiters('文件通道传输异常');
  };
  fileDc.onmessage = (evt) => {
    if (isStale()) return;
    if (typeof evt.data === 'string') {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (msg.t === 'file:accept' && pendingFileOffer && pendingFileOffer.id === msg.id) {
        const p = pendingFileOffer;
        pendingFileOffer = null;
        p.resolve(msg);
        return;
      }
      if (msg.t === 'file:reject' && pendingFileOffer && pendingFileOffer.id === msg.id) {
        const p = pendingFileOffer;
        pendingFileOffer = null;
        p.reject(new Error(msg.reason || '远端拒绝接收文件'));
        return;
      }
      if (msg.t === 'file:credit') {
        const ackBytes = Number(msg.ackBytes);
        if (activeOutgoingViewerFileTx && activeOutgoingViewerFileTx.id === msg.id && Number.isFinite(ackBytes) && ackBytes > 0) {
          if (ackBytes > activeOutgoingViewerFileTx.ackedBytes) {
            activeOutgoingViewerFileTx.ackedBytes = ackBytes;
          }
          if (typeof activeOutgoingViewerFileTx.notifyCredit === 'function') {
            const fn = activeOutgoingViewerFileTx.notifyCredit;
            activeOutgoingViewerFileTx.notifyCredit = null;
            fn();
          }
        }
        if (pendingFileAck && pendingFileAck.id === msg.id && typeof pendingFileAck.refresh === 'function') {
          pendingFileAck.refresh();
        }
        return;
      }
      if (msg.t === 'file:ack' && pendingFileAck && pendingFileAck.id === msg.id) {
        const p = pendingFileAck;
        pendingFileAck = null;
        if (msg.ok === false) p.reject(new Error(msg.message || '远端处理失败'));
        else p.resolve(msg);
        return;
      }
      if (msg.t === 'file:cancel' && activeOutgoingViewerFileTx && (!msg.id || activeOutgoingViewerFileTx.id === msg.id)) {
        rejectViewerFileTransferWaiters(msg.reason || '远端取消了文件传输');
      }
      viewerIncomingClipChain = viewerIncomingClipChain
        .then(async () => {
          if (isStale()) return;
          if (msg.t === 'file:offer' && msg.kind === 'clipboard_image') {
            if (activeIncomingClipboardImage) {
              if (fileDc && fileDc.readyState === 'open') {
                fileDc.send(JSON.stringify({ t: 'file:reject', id: msg.id, reason: 'channel_busy' }));
              }
              return;
            }
            const expectedSize = Number(msg.size);
            if (!Number.isFinite(expectedSize) || expectedSize <= 0 || expectedSize > MAX_VIEWER_CLIPBOARD_IMAGE_BYTES) {
              if (fileDc && fileDc.readyState === 'open') {
                fileDc.send(JSON.stringify({ t: 'file:reject', id: msg.id, reason: '剪贴板图片超过 8MB 上限' }));
              }
              return;
            }
            const timer = setTimeout(() => {
              if (activeIncomingClipboardImage && activeIncomingClipboardImage.id === msg.id) {
                activeIncomingClipboardImage = null;
                if (fileDc && fileDc.readyState === 'open') {
                  fileDc.send(JSON.stringify({ t: 'file:cancel', id: msg.id, reason: 'clipboard_image_timeout' }));
                }
              }
            }, 30000);
            activeIncomingClipboardImage = {
              id: msg.id,
              expectedSize,
              receivedBytes: 0,
              chunks: [],
              timer,
            };
            if (fileDc && fileDc.readyState === 'open') {
              fileDc.send(JSON.stringify({ t: 'file:accept', id: msg.id }));
            }
          } else if (msg.t === 'file:done' && activeIncomingClipboardImage && activeIncomingClipboardImage.id === msg.id) {
            const cur = activeIncomingClipboardImage;
            if (cur.timer) clearTimeout(cur.timer);
            activeIncomingClipboardImage = null;
            const merged = new Uint8Array(cur.receivedBytes);
            let off = 0;
            for (const part of cur.chunks) {
              merged.set(part, off);
              off += part.byteLength;
            }
            const res =
              window.airdeskAPI && typeof window.airdeskAPI.viewerWriteClipboardImage === 'function'
                ? await window.airdeskAPI.viewerWriteClipboardImage(merged)
                : { ok: false, reason: 'unavailable' };
            if (res && res.ok) {
              setViewerStatus(`已拉取远端图片剪贴板 (${Math.max(1, Math.round(cur.receivedBytes / 1024))} KB)`);
              if (fileDc && fileDc.readyState === 'open') {
                fileDc.send(JSON.stringify({ t: 'file:ack', id: cur.id, ok: true, kind: 'clipboard_image' }));
              }
            } else if (fileDc && fileDc.readyState === 'open') {
              fileDc.send(
                JSON.stringify({ t: 'file:ack', id: cur.id, ok: false, message: (res && res.reason) || 'write_failed' })
              );
            }
          } else if (msg.t === 'file:cancel' && activeIncomingClipboardImage && (!msg.id || activeIncomingClipboardImage.id === msg.id)) {
            if (activeIncomingClipboardImage.timer) clearTimeout(activeIncomingClipboardImage.timer);
            activeIncomingClipboardImage = null;
          }
        })
        .catch(() => {});
      return;
    }

    const rawChunk = evt.data;
    viewerIncomingClipChain = viewerIncomingClipChain
      .then(async () => {
        if (isStale() || !activeIncomingClipboardImage) return;
        let u8 = null;
        if (rawChunk instanceof ArrayBuffer) {
          u8 = new Uint8Array(rawChunk);
        } else if (rawChunk && typeof rawChunk.arrayBuffer === 'function') {
          u8 = new Uint8Array(await rawChunk.arrayBuffer());
        } else if (ArrayBuffer.isView(rawChunk)) {
          u8 = new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
        }
        if (!u8) return;
        const cur = activeIncomingClipboardImage;
        const limit = Math.min(MAX_VIEWER_CLIPBOARD_IMAGE_BYTES, cur.expectedSize);
        if (cur.receivedBytes + u8.byteLength > limit) {
          if (cur.timer) clearTimeout(cur.timer);
          activeIncomingClipboardImage = null;
          if (fileDc && fileDc.readyState === 'open') {
            fileDc.send(JSON.stringify({ t: 'file:cancel', id: cur.id, reason: 'clipboard_image_size_exceeded' }));
          }
          return;
        }
        cur.chunks.push(new Uint8Array(u8));
        cur.receivedBytes += u8.byteLength;
      })
      .catch(() => {});
  };

  reliableDc.onopen = async () => {
    if (isStale()) return;
    sendCurrentPolicy();
    await sendMachHelloIfEligible(isStale);
    updateHudUi();
  };
  reliableDc.onmessage = async (evt) => {
    if (isStale() || typeof evt.data !== 'string') return;
    try {
      const msg = JSON.parse(evt.data);
      if (msg.t === 'perm') {
        controlEnabled = Boolean(msg.controlEnabled);
        if (!controlEnabled) {
          cursorStallDetector.reset();
        }
        hiddenCursorHint.evaluate(getCursorGuardContext());
        syncViewerCursorStyle();
        renderCursorHintBar();
        if (vHudHostModeApplyBtn) {
          vHudHostModeApplyBtn.disabled = !controlEnabled || !vHudHostModeSelect || !vHudHostModeSelect.value;
        }
        syncHotkeyCaptureState();
        updateHudUi();
      } else if (msg.t === 'mach:config') {
        if (msg.accepted === true && msg.pipeline === 'mach_native' && viewerMachCanvas) {
          deactivateMachNativePipeline('', false);
          machNativeMeta = {
            pipeline: 'mach_native',
            chroma: msg.chroma === '444' ? '444' : '420',
            bitDepth: msg.bitDepth === 10 ? 10 : 8,
            fallbackReason: '',
          };
          machWebCodecsDecoder = createMachWebCodecsDecoder({
            canvas: viewerMachCanvas,
            onDimensions: ({ width, height }) => {
              applyViewerScaleMode();
              syncMachCasSharpness(width, height);
            },
            onFirstFrame: () => {
              if (machFirstFrameTimer) {
                clearTimeout(machFirstFrameTimer);
                machFirstFrameTimer = null;
              }
              machFirstFrameRendered = true;
              // B2-5: Swap canvas visibility atomically on first decoded frame so WebRTC stays visible with zero flash-black.
              if (viewerMachCanvas) viewerMachCanvas.classList.add('is-active');
              if (viewerVideo) viewerVideo.classList.add('is-mach-backing');
              syncViewerCursorStyle();
              stopFallbackSnapshotPreview({ clearImage: true });
              if (typeof clearIceDiagUi === 'function') clearIceDiagUi();
            },
            onRequestPli: (reason) => sendReliable({ t: 'video:pli', reason }),
            onSlowDecode: () => deactivateMachNativePipeline('slow_decode_fallback', true),
            onError: () => deactivateMachNativePipeline('decoder_error', true),
          });
          const okCfg = machWebCodecsDecoder.configure({
            codec: msg.codec || 'hevc',
            chroma: machNativeMeta.chroma,
            bitDepth: machNativeMeta.bitDepth,
            width: Number(msg.width) || 0,
            height: Number(msg.height) || 0,
          });
          if (okCfg) {
            machNativeActive = true;
            updateMachPipelineBadgeUi();
            // Request an immediate IDR after decoder is active, with a 300ms retry
            // in case an earlier mach_dc_open PLI hit the host's 200ms PLI throttle.
            sendReliable({ t: 'video:pli', reason: 'mach_config_ready' });
            setTimeout(() => {
              if (!isStale() && machNativeActive && (!machWebCodecsDecoder || machWebCodecsDecoder.getStats().decodedFrames === 0)) {
                sendReliable({ t: 'video:pli', reason: 'mach_config_retry' });
              }
            }, 300);
            machFirstFrameTimer = setTimeout(() => {
              if (machNativeActive && (!machWebCodecsDecoder || machWebCodecsDecoder.getStats().decodedFrames === 0)) {
                deactivateMachNativePipeline('first_frame_timeout', true);
              }
            }, 5000);
          } else {
            deactivateMachNativePipeline('decoder_configure_failed', true);
          }
        } else {
          deactivateMachNativePipeline(msg.fallbackReason || 'host_declined', false);
        }
      } else if (msg.t === 'host:secure_desktop') {
        remoteSecureDesktopActive = Boolean(msg.active);
        if (remoteSecureDesktopActive) {
          cursorStallDetector.reset();
        }
        hiddenCursorHint.evaluate(getCursorGuardContext());
        syncViewerCursorStyle();
        renderCursorHintBar();
      } else if (msg.t === 'mach:state') {
        remoteSecureDesktopActive = msg.pausedReason === 'secure_desktop';
        if (remoteSecureDesktopActive) {
          cursorStallDetector.reset();
          hiddenCursorHint.evaluate(getCursorGuardContext());
          renderCursorHintBar();
          setViewerStatus('远端进入安全桌面，等待恢复画面...');
        } else {
          hiddenCursorHint.evaluate(getCursorGuardContext());
          renderCursorHintBar();
        }
      } else if (msg.t === 'mach:fallback') {
        deactivateMachNativePipeline(msg.reason || 'host_fallback', false);
      } else if (msg.t === 'privacy:state') {
        remotePrivacyState = {
          supported: Boolean(msg.supported),
          allowRemote: Boolean(msg.allowRemote),
          active: Boolean(msg.active),
          reason: typeof msg.reason === 'string' ? msg.reason : '',
        };
        updateHudUi();
        if (remotePrivacyState.reason === 'remote_privacy_not_allowed') {
          setViewerStatus('被控端未开启「允许远端开启隐私幕布」权限', true);
        } else if (remotePrivacyState.reason === 'physical_mouse_override') {
          setViewerStatus('被控端检测到物理鼠标移动，隐私幕布已自动关闭');
        } else if (remotePrivacyState.reason === 'secure_desktop_entered') {
          setViewerStatus('被控端进入 UAC/锁屏安全桌面，隐私幕布已自动关闭');
        } else if (remotePrivacyState.reason === 'remote_policy_disabled') {
          setViewerStatus('被控端已关闭远端隐私幕布授权，当前幕布已自动撤幕');
        }
      } else if (msg.t === 'pong' && typeof msg.ts === 'number') {
        latestRttMs = Math.max(0, Date.now() - msg.ts);
        syncViewerCursorStyle();
        updateHudUi();
      } else if (msg.t === 'displays:list' && Array.isArray(msg.displays)) {
        remoteDisplays = msg.displays;
        const activeDisp =
          msg.displays.find((d) => String(d.id) === String(msg.activeDisplayId)) ||
          msg.displays.find((d) => d.isPrimary) ||
          msg.displays[0];
        if (activeDisp && Number.isFinite(Number(activeDisp.refreshRateHz)) && Number(activeDisp.refreshRateHz) > 0) {
          hostDisplayRefreshHz = Math.round(Number(activeDisp.refreshRateHz));
          syncMachControlsUi();
        }
        renderRemoteDisplays();
        if (machWebCodecsDecoder && typeof machWebCodecsDecoder.getStats === 'function') {
          const st = machWebCodecsDecoder.getStats();
          if (st.videoWidth > 0 && st.videoHeight > 0) {
            syncMachCasSharpness(st.videoWidth, st.videoHeight);
          }
        }
      } else if (msg.t === 'diag:tx') {
        updateMachHudTelemetry(msg);
        if (typeof msg.encodeMs === 'number' && Number.isFinite(msg.encodeMs)) {
          latestTxEncodeMs = msg.encodeMs;
        }
        if (typeof msg.hw === 'boolean') {
          latestTxHw = msg.hw;
        }
        if (typeof msg.encoder === 'string' && msg.encoder) {
          latestTxEncoderName = msg.encoder;
        }
        if (activeEngineMode !== ENGINE_MODES.MACH) {
          if (typeof msg.codec === 'string' && msg.codec) {
            lastCruiseActiveCodecLabel = msg.codec.replace(/^video\//i, '').toUpperCase();
            updateCruiseCodecStatusUi();
          }
          if (msg.codecFallbackReason === 'hevc_sw_or_overload') {
            renegotiateCruiseCodecFallback(msg.codecFallbackReason).catch(() => {});
          }
          const encDegraded =
            msg.swEncodeWarn === true ||
            msg.hw === false ||
            (typeof msg.encodeMs === 'number' && Number.isFinite(msg.encodeMs) && msg.encodeMs > 18);
          const nowDiag = Date.now();
          if (encDegraded) {
            if (!cruiseSwEncodeWarnSinceMs) cruiseSwEncodeWarnSinceMs = nowDiag;
            if (!cruiseSwEncodeToastShown && nowDiag - cruiseSwEncodeWarnSinceMs >= 5000) {
              cruiseSwEncodeToastShown = true;
              const encLabel = latestTxEncoderName || '软件编码';
              setViewerStatus(`检测到被控端编码耗时偏高/软编退化（${encLabel}），已开启保护降载`, true);
            }
          } else {
            cruiseSwEncodeWarnSinceMs = 0;
          }
        }
      } else if (msg.t === 'display:modes') {
        renderHostDisplayModes(msg);
      } else if (msg.t === 'display:mode_state') {
        renderHostDisplayModeState(msg);
      } else if (msg.t === 'sys:power_state') {
        remotePowerState = {
          supported: Boolean(msg.supported),
          allowRemoteLock: Boolean(msg.allowRemoteLock),
          allowRemotePower: Boolean(msg.allowRemotePower),
          ephemeralBlocked: Boolean(msg.ephemeralBlocked),
          controlEnabled: Boolean(msg.controlEnabled),
        };
        renderRemotePowerUi();
        if (msg.action) {
          if (msg.ok || msg.accepted) {
            const labelMap = { lock: '锁屏', sleep: '睡眠', restart: '重启' };
            setViewerStatus(`被控端已受理远程${labelMap[msg.action] || msg.action}指令`);
          } else if (msg.error) {
            setViewerStatus(`远程电源操作被拒绝：${msg.error}`, true);
          }
        }
      } else if (msg.t === 'cursor:pos') {
        cursorStallDetector.recordRemoteCursorPos(msg.x, msg.y);
      } else if (msg.t === 'cursor:shape') {
        lastRemoteCursorShape = normalizeCursorShape(msg.shape);
        hiddenCursorHint.setRemoteShape(lastRemoteCursorShape, getCursorGuardContext());
        syncViewerCursorStyle();
      } else if (msg.t === 'clip:data' && typeof msg.text === 'string') {
        lastAutoSyncedClip = msg.text;
        await window.airdeskAPI.viewerWriteClipboard(msg.text);
        setViewerStatus(`已拉取远端剪贴板 (${msg.text.length} 字符)`);
      }
    } catch {}
  };

  const rawOffer = await peer.createOffer();
  if (isStale()) return;
  const tunedSdp = prioritizeOfferSdp(rawOffer.sdp);
  await peer.setLocalDescription({ type: rawOffer.type, sdp: tunedSdp });
  if (isStale()) return;
  sendWs({ type: 'rtc:offer', sdp: peer.localDescription.sdp });

  pingTimer = setInterval(() => {
    if (!isStale()) sendReliable({ t: 'ping', ts: Date.now() });
  }, 1000);

  lastRxBytes = 0;
  lastRxStatsAt = Date.now();
  prevInSnap = null;
  let postConnectJbDrained = false;
  let lastMachDecodedFrames = 0;
  let lastMachStatsAt = 0;
  statsTimer = setInterval(async () => {
    if (isStale()) return;
    try {
      const report = await peer.getStats();
      let inStat = null;
      let selectedPairId = '';
      let activePair = null;
      const localCands = new Map();
      const remoteCands = new Map();
      const candidatePairs = new Map();
      report.forEach((stat) => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'video') inStat = stat;
        else if (stat.type === 'transport' && stat.selectedCandidatePairId) {
          selectedPairId = stat.selectedCandidatePairId;
        } else if (stat.type === 'local-candidate' && stat.id) {
          localCands.set(stat.id, stat);
        } else if (stat.type === 'remote-candidate' && stat.id) {
          remoteCands.set(stat.id, stat);
        } else if (stat.type === 'candidate-pair' && stat.id) {
          candidatePairs.set(stat.id, stat);
          if (stat.state === 'succeeded' && (stat.nominated || stat.selected)) {
            activePair = stat;
          }
        }
      });
      const chosenPair =
        (selectedPairId && candidatePairs.has(selectedPairId) && candidatePairs.get(selectedPairId)) ||
        activePair;
      if (chosenPair) {
        const pathLabel = classifyCandidatePairPath(
          localCands.get(chosenPair.localCandidateId),
          remoteCands.get(chosenPair.remoteCandidateId)
        );
        if (pathLabel) {
          latestIcePathLabel = pathLabel;
          viewerTrafficMeter.updateMeta({ route: pathLabel, engineMode: activeEngineMode });
          maybeShowMachTrafficGuard(pathLabel);
        }
        const pairRx = Number(chosenPair.bytesReceived || 0);
        const pairTx = Number(chosenPair.bytesSent || 0);
        if (pairRx > 0 || pairTx > 0) {
          viewerTrafficMeter.updateCounters(pairRx, pairTx, chosenPair.id || '');
          updateLiveTrafficUi();
        }
      }
      if (machNativeActive && machWebCodecsDecoder) {
        const nowMach = Date.now();
        const mStats = machWebCodecsDecoder.getStats();
        let mFps = latestFps || 0;
        if (lastMachStatsAt > 0 && nowMach > lastMachStatsAt) {
          const dFrames = Math.max(0, mStats.decodedFrames - lastMachDecodedFrames);
          mFps = Math.round((dFrames / ((nowMach - lastMachStatsAt) / 1000)) * 10) / 10;
        }
        lastMachDecodedFrames = mStats.decodedFrames;
        lastMachStatsAt = nowMach;
        const tSnap = viewerTrafficMeter.getSnapshot();
        latestFps = mFps;
        latestDecodeMs = mStats.lastDecodeMs;
        latestDrops = mStats.droppedQueueFrames;
        latestJbMs = 0;
        latestJbTargetMs = 0;
        latestKbps = Math.round((tSnap.rxBytesPerSec * 8) / 1000);
        if (vMachHudDrops) vMachHudDrops.textContent = `掉帧 ${latestDrops}`;
        updateHudUi();
        const rStats = machFrameReassembler.getStats();
        sendReliable({
          t: 'diag:rx',
          rxFps: mFps,
          decodeMs: mStats.lastDecodeMs,
          decoder: 'WebCodecs',
          hw: true,
          jbMs: 0,
          jbTargetMs: 0,
          jbMinMs: 0,
          jbSettingMs: 0,
          jbBloated: false,
          jbHealCount: 0,
          dropped: mStats.droppedQueueFrames,
          freezes: 0,
          w: mStats.videoWidth || 0,
          h: mStats.videoHeight || 0,
          rendererMode: mStats.rendererMode || null,
          casSharpness: typeof mStats.casSharpness === 'number' ? mStats.casSharpness : 0,
          reasmDrops: rStats.droppedFrames,
          reasmPlis: rStats.recentPliCount,
          decQueueDrops: mStats.droppedQueueFrames,
          reorderGraceTriggers: rStats.reorderGraceTriggers || 0,
          reorderGraceMaxWaitMs: rStats.reorderGraceMaxWaitMs || 0,
          coalescedFrames: mStats.coalescedFrames || 0,
          canvasW: viewerMachCanvas ? viewerMachCanvas.width : 0,
          canvasH: viewerMachCanvas ? viewerMachCanvas.height : 0,
          rttMs: latestRttMs,
          rxKbps: latestKbps,
        });
        return;
      }
      if (!inStat) return;

      let bytesNow = Number(inStat.bytesReceived || 0);
      let fpsNow = null;
      let decodeMs = null;
      let jbMs = null;
      let jbTargetMs = null;
      let jbMinMs = null;

      const framesDec = typeof inStat.framesDecoded === 'number' ? inStat.framesDecoded : 0;
      const totDec = typeof inStat.totalDecodeTime === 'number' ? inStat.totalDecodeTime : 0;
      const jbEmit = typeof inStat.jitterBufferEmittedCount === 'number' ? inStat.jitterBufferEmittedCount : 0;
      const jbDel = typeof inStat.jitterBufferDelay === 'number' ? inStat.jitterBufferDelay : 0;
      const jbTDel =
        typeof inStat.jitterBufferTargetDelay === 'number' ? inStat.jitterBufferTargetDelay : null;
      const jbMDel =
        typeof inStat.jitterBufferMinimumDelay === 'number' ? inStat.jitterBufferMinimumDelay : null;

      if (prevInSnap) {
        const dt = (inStat.timestamp - prevInSnap.ts) / 1000;
        const dF = framesDec - prevInSnap.framesDecoded;
        const dDecT = totDec - prevInSnap.totalDecodeTime;
        const dEmit = jbEmit - prevInSnap.jbEmit;
        if (dt > 0 && dF >= 0) {
          fpsNow = Math.round(dF / dt);
          if (dF > 0 && dDecT >= 0) decodeMs = Number(((dDecT / dF) * 1000).toFixed(2));
        }
        if (dEmit >= 1) {
          const dJb = jbDel - prevInSnap.jbDelay;
          if (dJb >= 0) jbMs = Math.round((dJb / dEmit) * 1000);
          if (jbTDel !== null && prevInSnap.jbTargetDelay !== null) {
            const dT = jbTDel - prevInSnap.jbTargetDelay;
            if (dT >= 0) jbTargetMs = Math.round((dT / dEmit) * 1000);
          }
          if (jbMDel !== null && prevInSnap.jbMinDelay !== null) {
            const dM = jbMDel - prevInSnap.jbMinDelay;
            if (dM >= 0) jbMinMs = Math.round((dM / dEmit) * 1000);
          }
        }
      }
      prevInSnap = {
        ts: inStat.timestamp,
        framesDecoded: framesDec,
        totalDecodeTime: totDec,
        jbEmit,
        jbDelay: jbDel,
        jbTargetDelay: jbTDel,
        jbMinDelay: jbMDel,
      };

      const now = Date.now();
      const dtSec = Math.max(0.5, (now - lastRxStatsAt) / 1000);
      if (lastRxBytes > 0 && bytesNow >= lastRxBytes) {
        latestKbps = Math.round(((bytesNow - lastRxBytes) * 8) / dtSec / 1000);
      }
      lastRxBytes = bytesNow;
      lastRxStatsAt = now;
      if (fpsNow !== null) latestFps = fpsNow;
      if (decodeMs !== null) latestDecodeMs = decodeMs;
      if (jbMs !== null) latestJbMs = jbMs;
      if (jbTargetMs !== null) latestJbTargetMs = jbTargetMs;
      if (typeof inStat.framesDropped === 'number') {
        latestDrops = inStat.framesDropped;
        if (vMachHudDrops) vMachHudDrops.textContent = `掉帧 ${latestDrops}`;
      }

      // One-shot post-connect drain: if an initial ICE RTT spike pinned Chromium's
      // jitterBufferMinimumDelay at 200-250ms, flush it as soon as RTT settles.
      if (
        !postConnectJbDrained &&
        rtcStartedAtMs > 0 &&
        now - rtcStartedAtMs >= 2500 &&
        now - rtcStartedAtMs <= 18000 &&
        latestRttMs !== null &&
        latestRttMs <= 120 &&
        ((jbTargetMs !== null && jbTargetMs > 40) || (jbMinMs !== null && jbMinMs > 40))
      ) {
        postConnectJbDrained = true;
        applyReceiverLatencyHint({
          videoOnly: true,
          resetNullFirst: true,
        });
      }

      const jbAction = jbGuard.evaluate({
        latencyMode: activeEngineMode === ENGINE_MODES.MACH ? 'mach' : viewerPrefs.latencyMode,
        jbMs,
        jbTargetMs,
        jbMinMs,
        rxFps: fpsNow !== null ? fpsNow : 0,
        nowMs: now,
      });
      if (jbAction) {
        ultraLowJbStickySinceMs = 0;
        applyReceiverLatencyHint({
          videoOnly: true,
          targetMsOverride: jbAction.applyTargetMs,
          resetNullFirst: Boolean(jbAction.resetNullFirst),
        });
        if (jbAction.requestTrackRebind && viewerVideo && viewerVideo.srcObject && viewerVideo.readyState >= 2) {
          try {
            const curStream = viewerVideo.srcObject;
            viewerVideo.srcObject = null;
            viewerVideo.srcObject = curStream;
            viewerVideo.play().catch(() => {});
          } catch {}
        }
      } else if (activeEngineMode !== ENGINE_MODES.MACH && viewerPrefs.latencyMode === 'ultra_low') {
        if (typeof jbMs === 'number' && Number.isFinite(jbMs) && jbMs > 60) {
          if (!ultraLowJbStickySinceMs) ultraLowJbStickySinceMs = now;
          if (now - ultraLowJbStickySinceMs >= 1800 && now - lastUltraLowNudgeAtMs >= 3800) {
            lastUltraLowNudgeAtMs = now;
            ultraLowJbStickySinceMs = now;
            applyReceiverLatencyHint({
              videoOnly: true,
              targetMsOverride: 0,
              resetNullFirst: true,
            });
          }
        } else {
          ultraLowJbStickySinceMs = 0;
        }
      } else {
        ultraLowJbStickySinceMs = 0;
      }

      updateHudUi();

      // The host only understands `diag:rx` (see renderer/host.js); sending any
      // other type falls through to injectInput() and is dropped as an invalid
      // payload, so the whole diagnostics channel would silently never arrive.
      sendReliable({
        t: 'diag:rx',
        rxFps: fpsNow !== null ? fpsNow : 0,
        decodeMs,
        decoder: inStat.decoderImplementation || null,
        hw: typeof inStat.powerEfficientDecoder === 'boolean' ? inStat.powerEfficientDecoder : null,
        jbMs,
        jbTargetMs,
        jbMinMs,
        jbSettingMs: activeVideoJbTargetMs,
        jbBloated: Boolean(jbGuard.state.jbBloated),
        jbHealCount: jbGuard.state.healCount,
        dropped: inStat.framesDropped || 0,
        freezes: inStat.freezeCount || 0,
        w: inStat.frameWidth || (viewerVideo ? viewerVideo.videoWidth : 0) || 0,
        h: inStat.frameHeight || (viewerVideo ? viewerVideo.videoHeight : 0) || 0,
        rttMs: latestRttMs,
        rxKbps: latestKbps,
      });
    } catch {}
  }, 2000);

  updateHudUi();
}

function scheduleSilentWsReconnect() {
  if (manualDisconnect || !pc || !activeEndpoint || !activeEndpoint.sessionToken) return;
  if (wsReconnectTimer) return;
  if (wsReconnectAttempt >= 4) {
    // B3-5: clean up zombie RTCPeerConnection/timers when all reconnect attempts are exhausted.
    flushTrafficSessionToStore();
    cleanupRtc().catch(() => {});
    setViewerStatus('信令重连已耗尽，连接已中断，请点击重连', true);
    updateHudUi();
    return;
  }
  const delays = [1000, 2000, 4000, 8000];
  const delayMs = delays[Math.min(wsReconnectAttempt, delays.length - 1)];
  wsReconnectAttempt += 1;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    if (!manualDisconnect && pc && activeEndpoint) {
      openSignalingSocket({ attachExisting: true }).catch(() => {});
    }
  }, delayMs);
}

let viewerWsPingTimer = null;
let viewerWsPongTimeoutTimer = null;
const VIEWER_WS_PING_INTERVAL_MS = 25000;
const VIEWER_WS_PONG_TIMEOUT_MS = 10000;

function clearViewerWsHeartbeat() {
  if (viewerWsPingTimer) {
    clearInterval(viewerWsPingTimer);
    viewerWsPingTimer = null;
  }
  if (viewerWsPongTimeoutTimer) {
    clearTimeout(viewerWsPongTimeoutTimer);
    viewerWsPongTimeoutTimer = null;
  }
}

function startViewerWsHeartbeat(sock, myWsGen) {
  clearViewerWsHeartbeat();
  viewerWsPingTimer = setInterval(() => {
    if (manualDisconnect || wsGen !== myWsGen || ws !== sock || sock.readyState !== WebSocket.OPEN) {
      clearViewerWsHeartbeat();
      return;
    }
    try {
      sock.send(JSON.stringify({ type: 'ws:ping', ts: Date.now() }));
    } catch {
      return;
    }
    if (!viewerWsPongTimeoutTimer) {
      viewerWsPongTimeoutTimer = setTimeout(() => {
        viewerWsPongTimeoutTimer = null;
        if (!manualDisconnect && wsGen === myWsGen && ws === sock && sock.readyState === WebSocket.OPEN) {
          try {
            sock.close(4008, 'pong timeout');
          } catch {}
        }
      }, VIEWER_WS_PONG_TIMEOUT_MS);
    }
  }, VIEWER_WS_PING_INTERVAL_MS);
}

async function openSignalingSocket({ attachExisting = false } = {}) {
  const ep = activeEndpoint;
  if (!ep) return;
  const wsUrl = normalizeSignalingWsUrl(ep);
  if (!wsUrl) {
    setViewerStatus('请填写有效的目标地址或中继地址', true);
    return;
  }

  const myWsGen = ++wsGen;
  clearViewerWsHeartbeat();
  if (ws) {
    try {
      ws.close();
    } catch {}
  }

  setViewerStatus(attachExisting ? '正在静默重连信令...' : `正在连接 ${wsUrl}...`);
  const sock = new WebSocket(wsUrl);
  ws = sock;
  updateHudUi();

  sock.onopen = () => {
    if (manualDisconnect || wsGen !== myWsGen || ws !== sock) return;
    wsReconnectAttempt = 0;
    startViewerWsHeartbeat(sock, myWsGen);
    const joinPayload = buildViewerJoinPayload({
      deviceLabel: localDeviceLabel,
      platformHint: 'Desktop Viewer',
      pinCode: ep.pinCode,
      sessionToken: ep.sessionKind === 'ephemeral' ? '' : ep.sessionToken,
      hostId: ep.hostId,
      authMode: ep.sessionKind === 'ephemeral' ? '' : ep.authMode,
      sessionKind: ep.sessionKind || '',
      mediaMode: ep.mediaMode || '',
      attachExisting,
      engineMode: activeEngineMode,
      clientCapabilities: {
        dualEngineMach: true,
        videoDecoders: detectSupportedVideoDecoders(),
      },
    });
    sock.send(JSON.stringify(joinPayload));
  };

  sock.onmessage = async (evt) => {
    if (manualDisconnect || wsGen !== myWsGen || ws !== sock) return;
    let msg;
    try {
      msg = JSON.parse(String(evt.data));
    } catch {
      return;
    }

    if (msg.type === 'ws:pong') {
      if (viewerWsPongTimeoutTimer) {
        clearTimeout(viewerWsPongTimeoutTimer);
        viewerWsPongTimeoutTimer = null;
      }
      return;
    }

    if (msg.type === 'client:waiting_approval') {
      setViewerStatus(`已发送连接请求，等待「${msg.hostLabel || '目标电脑'}」确认...`);
    } else if (msg.type === 'client:password_challenge') {
      if (!ep.password) {
        setViewerStatus('请输入无人值守访问密码', true);
        await disconnectViewer('需要访问密码');
        return;
      }
      setViewerStatus('正在本地 scrypt 计算密码凭证...');
      try {
        const res = await window.airdeskAPI.viewerComputePasswordProof({
          password: ep.password,
          saltHex: msg.salt,
          hostId: msg.hostId || ep.hostId || '',
          challengeId: msg.challengeId,
          nonce: msg.nonce,
          n: msg.n,
          r: msg.r,
          p: msg.p,
          dkLen: msg.dkLen,
        });
        if (!res || !res.ok) {
          throw new Error((res && res.error) || '密码计算失败');
        }
        if (manualDisconnect || wsGen !== myWsGen || ws !== sock) return;
        sock.send(
          JSON.stringify({
            type: 'client:password_response',
            challengeId: msg.challengeId,
            proof: res.proof,
            deviceLabel: localDeviceLabel,
            platformHint: 'Desktop Viewer',
          })
        );
      } catch (err) {
        setViewerStatus(`密码校验异常：${err.message}`, true);
        await disconnectViewer(`密码校验异常：${err.message}`);
      }
    } else if (msg.type === 'client:approved') {
      controlEnabled = msg.mode === 'full_control';
      const isEphemeral = msg.ephemeral === true || ep.sessionKind === 'ephemeral';
      ep.ephemeral = isEphemeral;
      activeSessionEphemeral = isEphemeral;
      clearWolPollTimer();
      renderRemotePowerUi();
      if (msg.hostId) ep.hostId = msg.hostId;
      if (msg.hostLabel) ep.hostLabel = msg.hostLabel;
      if (IS_POPOUT_WINDOW && msg.hostLabel) {
        document.title = `AirDesk 远程桌面 · ${msg.hostLabel}`;
      }
      if (!isEphemeral) {
        if (msg.sessionToken) {
          ep.sessionToken = msg.sessionToken;
          await window.airdeskAPI.viewerSaveToken({
            hostId: ep.hostId,
            ip: ep.mode === 'relay' ? '' : ep.ip,
            port: ep.port,
            signalingUrl: ep.mode === 'relay' ? ep.relayUrl : '',
            sessionToken: msg.sessionToken,
          });
        }
        savedHosts = await window.airdeskAPI.viewerUpsertHost({
          hostId: ep.hostId,
          hostLabel: msg.hostLabel || ep.hostId || ep.ip,
          lastLanIp: ep.mode === 'direct' ? ep.ip : '',
          lastLanPort: ep.mode === 'direct' ? ep.port : 47820,
          lastSignalingUrl: ep.mode === 'relay' ? ep.relayUrl : '',
          lastMode: ep.mode,
          lastUsedMs: Date.now(),
          macAddress: typeof msg.macAddress === 'string' ? msg.macAddress : '',
        });
        renderSavedHosts();

        // Learn the hostId so the next launch can look up the saved token instead of
        // asking the user to re-pick an auth method.
        if (ep.hostId && ep.hostId !== lastEndpoint.hostId) {
          lastEndpoint = Object.assign({}, lastEndpoint, { hostId: ep.hostId });
          if (vHostIdInput) vHostIdInput.value = ep.hostId;
          persistLastEndpointNow();
        }
      } else {
        // Ephemeral one-time support: zero disk trace (no token, no saved host, no silent reconnect).
        ep.sessionToken = '';
        setViewerStatus('已进入一次性临时协助（断开即失效，不保存凭据与记录）');
      }

      if (msg.reattached === true && pc) {
        if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
          setViewerStatus('信令已静默重连，正在恢复媒体链路 (ICE restart)...');
          tryIceRestart(pc, rtcGen).catch(() => {});
        } else {
          setViewerStatus('信令已静默重连，画面保持中');
        }
        updateHudUi();
        return;
      }

      const iceServers = Array.isArray(msg.iceServers)
        ? msg.iceServers
        : parseIceServerInput('');
      if (Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0) {
        hostDisplayRefreshHz = Math.round(Number(msg.hostDisplayFrequency));
      }
      const parsedCap = Number(msg.relayMaxBitrateKbps);
      activeRelayMaxBitrateKbps =
        Number.isFinite(parsedCap) && parsedCap > 0 ? Math.round(parsedCap) : null;
      remoteHostVideoEncoders = msg.hostVideoEncoders
        ? normalizeCodecCapabilities(msg.hostVideoEncoders)
        : null;
      remoteHostPlatform =
        msg.hostPlatform === 'win32' || msg.hostPlatform === 'darwin' || msg.hostPlatform === 'linux'
          ? msg.hostPlatform
          : '';
      remoteHostMachNative = msg.hostMachNative && typeof msg.hostMachNative === 'object' ? msg.hostMachNative : null;
      cruiseRuntimeHevcBlocked = false;
      lastCruiseActiveCodecLabel = '';
      updateCruiseCodecStatusUi();
      machTrafficGuardDismissed = false;
      hideMachTrafficGuard();
      syncMachControlsUi();
      const resolvedMediaMode =
        msg.mediaMode === 'data_only' || ep.mediaMode === 'data_only' ? 'data_only' : 'av';
      const resolvedAgentBridge = normalizeAgentBridgeMode(
        msg.capabilities && msg.capabilities.agentBridge,
        isEphemeral
      );
      const resolvedAgentWssFallback =
        !isEphemeral &&
        resolvedAgentBridge !== 'off' &&
        Boolean(msg.capabilities && msg.capabilities.agentWssFallback);
      lastApprovedIceServers = iceServers;
      lastApprovedStartRtcOpts = {
        initialControlEnabled: msg.mode === 'full_control',
        mediaMode: resolvedMediaMode,
        agentBridge: resolvedAgentBridge,
        agentWssFallback: resolvedAgentWssFallback,
      };
      try {
        await startRtc(iceServers, {
          initialControlEnabled: msg.mode === 'full_control',
          mediaMode: resolvedMediaMode,
          agentBridge: resolvedAgentBridge,
          agentWssFallback: resolvedAgentWssFallback,
        });
      } catch (err) {
        console.error('[AirDesk Viewer] startRtc failed:', err);
        setViewerStatus('建立媒体通道异常：' + (err && err.message ? err.message : String(err)), true);
      }
    } else if (msg.type === 'session:signaling_resumed') {
      if (pc && (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')) {
        setViewerStatus('对端信令已恢复，正在恢复媒体链路 (ICE restart)...');
        tryIceRestart(pc, rtcGen).catch(() => {});
      }
      updateHudUi();
    } else if (msg.type === 'session:engine_ready') {
      if (msg.ok === false && msg.busyMcp === true) {
        // Pause switch timeout while waiting for non-blocking user confirmation so reading >10s doesn't clear pendingEngineSwitchTarget.
        if (pendingEngineSwitchTimer) {
          clearTimeout(pendingEngineSwitchTimer);
          pendingEngineSwitchTimer = null;
        }
        const forceOk = await showViewerConfirm(
          '被控端当前有正在执行的 AI / MCP 任务。是否中断在途任务并强制切换引擎模式？'
        );
        if (forceOk && pendingEngineSwitchTarget) {
          pendingEngineSwitchTimer = setTimeout(() => {
            pendingEngineSwitchTimer = null;
            if (pendingEngineSwitchTarget) {
              pendingEngineSwitchTarget = null;
              if (engineModeSwitcherCtrl) engineModeSwitcherCtrl.setMode(activeEngineMode);
              setViewerStatus('引擎模式切换超时，请重试', true);
            }
          }, ENGINE_SWITCH_TIMEOUT_MS);
          sendWs({
            type: 'session:engine_switch',
            engineMode: pendingEngineSwitchTarget,
            force: true,
          });
        } else {
          clearPendingEngineSwitch();
          if (engineModeSwitcherCtrl) engineModeSwitcherCtrl.setMode(activeEngineMode);
          setViewerStatus('已取消引擎模式切换');
        }
        return;
      }
      if (msg.ok) {
        const nextMode = normalizeEngineMode(msg.engineMode || pendingEngineSwitchTarget);
        clearPendingEngineSwitch();
        activeEngineMode = nextMode;
        writeStoredEngineMode(nextMode);
        applyEngineModeToDocument(nextMode);
        if (engineModeSwitcherCtrl) engineModeSwitcherCtrl.setMode(nextMode);
        if (Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0) {
          hostDisplayRefreshHz = Math.round(Number(msg.hostDisplayFrequency));
        }
        const parsedCap = Number(msg.relayMaxBitrateKbps);
        activeRelayMaxBitrateKbps =
          Number.isFinite(parsedCap) && parsedCap > 0 ? Math.round(parsedCap) : null;
        if (msg.hostVideoEncoders) {
          remoteHostVideoEncoders = normalizeCodecCapabilities(msg.hostVideoEncoders);
        }
        if (msg.hostPlatform === 'win32' || msg.hostPlatform === 'darwin' || msg.hostPlatform === 'linux') {
          remoteHostPlatform = msg.hostPlatform;
        }
        if (msg.hostMachNative && typeof msg.hostMachNative === 'object') {
          remoteHostMachNative = msg.hostMachNative;
        }
        cruiseRuntimeHevcBlocked = false;
        lastCruiseActiveCodecLabel = '';
        updateCruiseCodecStatusUi();
        syncCruiseCasPipeline();
        machTrafficGuardDismissed = false;
        hideMachTrafficGuard();
        syncMachControlsUi();
        await cleanupRtc();
        if (lastApprovedStartRtcOpts) {
          try {
            await startRtc(lastApprovedIceServers, lastApprovedStartRtcOpts);
          } catch (err) {
            console.error('[AirDesk Viewer] startRtc failed on engine switch:', err);
            setViewerStatus('切换引擎重建通道异常：' + (err && err.message ? err.message : String(err)), true);
            return;
          }
        }
        setViewerStatus(
          nextMode === ENGINE_MODES.MACH
            ? '已切换至 音爆 · Mach 模式，媒体通道已重建'
            : '已切换至 巡航 · Cruise 模式，媒体通道已重建'
        );
      } else {
        clearPendingEngineSwitch();
        if (engineModeSwitcherCtrl) engineModeSwitcherCtrl.setMode(activeEngineMode);
        setViewerStatus(
          '引擎模式切换失败：' + (msg.reason || '被控端未就绪'),
          true
        );
      }
    } else if (msg.type === 'rtc:answer' && pc) {
      await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (msg.renegotiate === true || pendingMediaTransition) {
        const targetMode =
          msg.mediaMode === 'data_only' || msg.mediaMode === 'av'
            ? msg.mediaMode
            : pendingMediaTransition || 'av';
        pendingMediaTransition = null;
        clearPendingMediaTransitionTimer();
        activeMediaMode = targetMode;
        if (lastApprovedStartRtcOpts) {
          lastApprovedStartRtcOpts.mediaMode = targetMode;
        }
        if (activeEndpoint) {
          activeEndpoint.mediaMode = targetMode;
        }
        if (targetMode === 'data_only') {
          if (machNativeActive) {
            deactivateMachNativePipeline('downgrade_data_only', false);
          }
          if (viewerVideo) viewerVideo.srcObject = null;
          if (viewerAudio) viewerAudio.srcObject = null;
          videoReceiver = null;
          audioReceiver = null;
          latestTxEncodeMs = null;
          latestTxHw = null;
          latestTxEncoderName = '';
          latestFps = null;
          latestJbMs = null;
          latestJbTargetMs = null;
          latestDecodeMs = null;
          latestKbps = null;
          cruiseSwEncodeWarnSinceMs = 0;
          cruiseSwEncodeToastShown = false;
          ultraLowJbStickySinceMs = 0;
          syncCruiseCasPipeline();
          exitExclusiveMode('downgrade_data_only', { statusText: '' });
          if (document.fullscreenElement === viewerStage) {
            document.exitFullscreen().catch(() => {});
          }
          setViewerStatus('已关闭远程画面，退回「仅传数据 (AI)」省流模式（AI 通道保持活跃）');
        } else {
          // Rebind receivers & MediaStreams from transceivers in case Unified Plan
          // reused inactive -> recvonly transceivers without re-firing ontrack.
          const curTransceivers = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
          for (const t of curTransceivers) {
            const track = t && t.receiver && t.receiver.track;
            if (!track) continue;
            if (track.kind === 'video') {
              videoReceiver = t.receiver;
              if (viewerVideo && (!viewerVideo.srcObject || !viewerVideo.srcObject.getVideoTracks().includes(track))) {
                viewerVideo.srcObject = new MediaStream([track]);
                viewerVideo.play().catch(() => {});
              }
            } else if (track.kind === 'audio') {
              audioReceiver = t.receiver;
              if (viewerAudio && (!viewerAudio.srcObject || !viewerAudio.srcObject.getAudioTracks().includes(track))) {
                viewerAudio.srcObject = new MediaStream([track]);
                viewerAudio.play().catch(() => {});
              }
            }
          }
          applyReceiverLatencyHint();
          sendCurrentPolicy();
          syncCruiseCasPipeline();
          if (activeEngineMode === ENGINE_MODES.MACH) {
            const targetPc = pc;
            if (machVideoDc && machVideoDc.readyState === 'connecting' && typeof machVideoDc.addEventListener === 'function') {
              machVideoDc.addEventListener(
                'open',
                () => {
                  sendMachHelloIfEligible(() => manualDisconnect || pc !== targetPc).catch(() => {});
                },
                { once: true }
              );
            } else {
              sendMachHelloIfEligible(() => manualDisconnect || pc !== targetPc).catch(() => {});
            }
          }
          setViewerStatus('已原地开启远程画面（AI 通道保持不中断）');
        }
        syncViewerMcpBridge();
        updateHudUi();
      }
      for (const cand of pendingRemoteIce) {
        await pc.addIceCandidate(cand).catch(() => {});
      }
      pendingRemoteIce = [];
    } else if (msg.type === 'rtc:ice' && msg.candidate) {
      const incomingCandStr =
        msg.candidate && typeof msg.candidate.candidate === 'string' ? msg.candidate.candidate : '';
      const viewerEffChannel = ep && ep.mode === 'relay' ? 'relay' : 'lan';
      if (
        incomingCandStr &&
        shouldDropIceCandidate({
          candidateStr: incomingCandStr,
          effectiveChannel: viewerEffChannel,
          hasTurnServer: hasTurnServerInIceList(currentIceServers),
          allowVirtualNet: true,
          activePeerIsOverlay: viewerEffChannel !== 'relay',
        })
      ) {
        return;
      }
      if (incomingCandStr && remoteIceCandidates.length < MAX_ICE_CANDIDATE_SAMPLES) {
        remoteIceCandidates.push(incomingCandStr);
      }
      if (pc && pc.remoteDescription) {
        await pc.addIceCandidate(msg.candidate).catch(() => {});
      } else {
        pendingRemoteIce.push(msg.candidate);
      }
    } else if (msg.type === 'agent:e2ee_init') {
      if (activeAgentWssSupported && !ep.ephemeral && activeAgentBridgeMode !== 'off' && viewerAgentWssE2ee) {
        try {
          await viewerAgentWssE2ee.handleInit(msg);
          if (!agentDc || agentDc.readyState !== 'open') {
            viewerAgentRpc.attachChannel(viewerAgentWssE2ee.channel);
            viewerAgentRpc
              .sendHello({
                role: 'viewer',
                mode: activeAgentBridgeMode,
                transport: 'wss-e2ee',
              })
              .catch(() => {});
            setViewerStatus('AI 通道已通过 E2EE WSS 降级联通（画面待 TURN/直连，可抓取单帧截图预览）');
            if (vBtnSwitchAgentWss) vBtnSwitchAgentWss.style.display = 'none';
            if (vIceDiagBanner && !hasActiveVideoFrame()) {
              if (vIceDiagTitle && !vIceDiagTitle.textContent) {
                vIceDiagTitle.textContent = 'E2EE WSS 降级通道已就绪';
              }
              if (vIceDiagAdvice && !vIceDiagAdvice.textContent) {
                vIceDiagAdvice.textContent = '当前 WebRTC 视频流未连通，可点击下方按钮通过加密通道抓取远端单帧截图。';
              }
              vIceDiagBanner.style.display = 'block';
            }
            updateFallbackSnapshotUi();
            syncViewerMcpBridge();
          }
        } catch (err) {
          console.warn('[AirDesk Agent E2EE Viewer handshake failed]:', err && err.message ? err.message : err);
        }
      }
    } else if (msg.type === 'agent:e2ee_frame') {
      if (!ep.ephemeral && viewerAgentWssE2ee) {
        try {
          await viewerAgentWssE2ee.handleFrame(msg);
        } catch (err) {
          console.warn('[AirDesk Agent E2EE Viewer frame rejected]:', err && err.message ? err.message : err);
        }
      }
    } else if (msg.type === 'session:permission_updated') {
      controlEnabled = msg.controlEnabled === true;
      if (!controlEnabled) {
        closePowerConfirmModal(false);
      }
      if (!controlEnabled && /急停|emergency/i.test(String(msg.reason || ''))) {
        destroyViewerAgentWssE2ee('emergency_stop');
        viewerAgentRpc.detachChannel('emergency_stop');
        syncViewerMcpBridge();
      }
      setViewerStatus(controlEnabled ? '远端已开启操控权' : '已切换为只读观看');
      renderRemotePowerUi();
      updateHudUi();
    } else if (msg.type === 'session:closed' || msg.type === 'client:rejected') {
      if (msg.type === 'client:rejected' && ep.sessionToken) {
        await window.airdeskAPI.viewerRemoveToken({
          hostId: ep.hostId,
          ip: ep.ip,
          port: ep.port,
          signalingUrl: ep.mode === 'relay' ? ep.relayUrl : '',
        });
      }
      const closeReasonText =
        msg.reason === 'host_sleeping'
          ? '被控端已进入睡眠模式，连接已断开'
          : msg.reason === 'host_restarting'
            ? '被控端正在重启，连接已断开'
            : msg.reason || '远端已关闭会话';
      await disconnectViewer(closeReasonText);
    } else if (msg.type === 'error') {
      const code = String(msg.code || '');
      if (code === 'TOKEN_INVALID' && ep.sessionToken) {
        await window.airdeskAPI.viewerRemoveToken({
          hostId: ep.hostId,
          ip: ep.ip,
          port: ep.port,
          signalingUrl: ep.mode === 'relay' ? ep.relayUrl : '',
        });
        ep.sessionToken = '';
      }
      const errText = msg.message || msg.reason || '连接失败';
      await disconnectViewer(errText);
      setViewerStatus(errText, true);
    }
  };

  sock.onerror = () => {
    if (manualDisconnect || wsGen !== myWsGen || ws !== sock) return;
    if (pc && ep.sessionToken) {
      ws = null;
      scheduleSilentWsReconnect();
    } else {
      setViewerStatus('无法连接到目标电脑信令端口，请确认对方已启动 AirDesk', true);
    }
  };

  sock.onclose = () => {
    if (ws === sock) {
      clearViewerWsHeartbeat();
      clearPendingEngineSwitch();
    }
    if (manualDisconnect || wsGen !== myWsGen || ws !== sock) return;
    ws = null;
    if (pc && ep.sessionToken) {
      scheduleSilentWsReconnect();
    } else {
      flushTrafficSessionToStore();
      cleanupRtc().catch(() => {});
      updateHudUi();
    }
  };
}

// The connect form used to forget the target every restart, forcing a retype.
// Persist the typed endpoint (IP / port / relay URL / host id / auth mode) so the
// form reopens exactly as it was left.
let lastEndpoint = { mode: 'direct', ip: '', port: 47820, relayUrl: '', hostId: '', authMode: 'auto' };
let lastEndpointSaveTimer = null;
// Set once the user touches the form. Guards applyLastEndpointToForm() from
// overwriting a value typed while viewerGetState() was still in flight.
let connectFormTouched = false;

function readConnectForm() {
  const rawPort = vHostPortInput ? Number(String(vHostPortInput.value).trim()) : NaN;
  return {
    mode: connectMode === 'relay' ? 'relay' : 'direct',
    ip: vHostIpInput ? vHostIpInput.value.trim() : '',
    // An empty or half-typed port must not be persisted as garbage; keep 47820.
    port: Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 47820,
    relayUrl: vRelayUrlInput ? vRelayUrlInput.value.trim() : '',
    hostId: vHostIdInput ? vHostIdInput.value.trim() : '',
    authMode: vAuthModeSelect ? vAuthModeSelect.value : 'auto',
  };
}

function applyLastEndpointToForm() {
  // Never clobber something the user already typed.
  if (connectFormTouched) return;
  const ep = lastEndpoint || {};
  if (ep.mode === 'relay' && !connectMode) connectMode = 'relay';
  if (vHostIpInput && ep.ip) vHostIpInput.value = ep.ip;
  if (vHostPortInput && ep.port) vHostPortInput.value = String(ep.port);
  if (vRelayUrlInput && ep.relayUrl) vRelayUrlInput.value = ep.relayUrl;
  if (vHostIdInput && ep.hostId) vHostIdInput.value = ep.hostId;
  if (vAuthModeSelect && ep.authMode) vAuthModeSelect.value = ep.authMode;
}

// Debounced so a fast typist does not write the store on every keystroke.
function scheduleSaveLastEndpoint() {
  connectFormTouched = true;
  if (vAuthModeSelect && vAuthModeSelect.value === 'ephemeral') return;
  if (lastEndpointSaveTimer) clearTimeout(lastEndpointSaveTimer);
  lastEndpointSaveTimer = setTimeout(() => {
    lastEndpointSaveTimer = null;
    persistLastEndpointNow();
  }, 400);
}

async function persistLastEndpointNow() {
  if (lastEndpointSaveTimer) {
    clearTimeout(lastEndpointSaveTimer);
    lastEndpointSaveTimer = null;
  }
  if (!window.airdeskAPI || typeof window.airdeskAPI.viewerSaveLastEndpoint !== 'function') return;
  const snapshot = readConnectForm();
  // Ephemeral one-time support must leave zero disk trace on the helper's machine.
  if (snapshot.authMode === 'ephemeral') return;
  // An EMPTY ip must never erase a remembered one. Clicking 连接远程桌面 on a blank
  // form (easy to do by accident, and startViewerConnect persists unconditionally)
  // used to write ip:"" and wipe the saved target, so every later launch read empty.
  // Only an explicit clear-and-save path may blank it; a plain connect attempt may not.
  const wouldErase = snapshot.ip === '' && (lastEndpoint.ip || '') !== '';
  if (wouldErase) return;
  lastEndpoint = Object.assign({}, lastEndpoint, snapshot);
  try {
    await window.airdeskAPI.viewerSaveLastEndpoint(snapshot);
  } catch {}
}

function extractHostname(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) ? s : `https://${s}`;
    return new URL(normalized).hostname || '';
  } catch {
    return '';
  }
}

async function autoSwitchToPinIfNoToken({ mode, ip, port, relayUrl, hostId, focusPin = false } = {}) {
  if (!vAuthModeSelect || vAuthModeSelect.value !== 'auto') return false;
  if (!window.airdeskAPI || typeof window.airdeskAPI.viewerGetToken !== 'function') return false;
  const effectiveIp = mode === 'relay' ? '' : ip;
  let token = '';
  try {
    token =
      (await window.airdeskAPI.viewerGetToken({
        hostId,
        ip: effectiveIp,
        port,
        signalingUrl: mode === 'relay' ? relayUrl : '',
      })) || '';
  } catch {
    token = '';
  }
  if (token) return false;
  const existingPin = vPinInput ? vPinInput.value.trim() : '';
  const existingPwd = vPasswordInput ? vPasswordInput.value : '';
  if (existingPin || existingPwd) return false;
  vAuthModeSelect.value = 'pin';
  updateAuthUi();
  if (focusPin && vPinInput) {
    try {
      vPinInput.focus();
    } catch {}
  }
  return true;
}

function wireConnectFormPersistence() {
  const fields = [vHostIpInput, vHostPortInput, vRelayUrlInput, vHostIdInput];
  for (const f of fields) {
    if (!f) continue;
    f.addEventListener('input', scheduleSaveLastEndpoint);
    f.addEventListener('change', scheduleSaveLastEndpoint);
    f.addEventListener('blur', () => persistLastEndpointNow());
  }
  for (const targetField of [vRelayUrlInput, vHostIdInput]) {
    if (!targetField) continue;
    targetField.addEventListener('change', () => {
      const snap = readConnectForm();
      if (snap.authMode === 'auto' && (snap.relayUrl || snap.hostId)) {
        autoSwitchToPinIfNoToken({
          mode: connectMode,
          ip: snap.ip,
          port: snap.port,
          relayUrl: snap.relayUrl,
          hostId: snap.hostId,
          focusPin: false,
        }).catch(() => {});
      }
    });
  }
  if (vAuthModeSelect) {
    vAuthModeSelect.addEventListener('change', () => persistLastEndpointNow());
  }
  // Deliberately NOT adding a "clear persists" path: clearing the field and then
  // clicking 连接 looks identical to accidentally clicking 连接 on a blank form,
  // and the cost of guessing wrong is losing the target permanently. The stored
  // IP therefore only ever changes to a non-empty value.
  // Flush on teardown so a value typed right before closing is not lost.
  window.addEventListener('beforeunload', () => {
    if (lastEndpointSaveTimer) persistLastEndpointNow();
  });

  // Anything typed BEFORE this module executed had no listener to hear it.
  // Capture-phase listeners on the document see those events too late to be
  // recorded, so instead reconcile once at startup: if the live field already
  // holds a value the store does not know about, persist it now.
  reconcileFormAgainstStore();
}

function reconcileFormAgainstStore() {
  if (!window.airdeskAPI || typeof window.airdeskAPI.viewerSaveLastEndpoint !== 'function') return;
  const live = readConnectForm();
  if (live.authMode === 'ephemeral') return;
  const known = lastEndpoint || {};
  const drifted =
    live.ip !== (known.ip || '') ||
    live.port !== (known.port || 47820) ||
    live.relayUrl !== (known.relayUrl || '') ||
    live.hostId !== (known.hostId || '') ||
    live.authMode !== (known.authMode || 'auto');
  if (drifted && live.ip) {
    // A value typed before wiring exists; treat it as user intent and keep it.
    connectFormTouched = true;
    persistLastEndpointNow();
  }
}

async function startViewerConnect(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const mode = connectMode;
  const form = readConnectForm();
  const ip = form.ip;
  const port = form.port;
  const relayUrl = form.relayUrl;
  const hostId = form.hostId;
  const authChoice = form.authMode;
  const pinCode = vPinInput ? vPinInput.value.trim() : '';
  const password = vPasswordInput ? vPasswordInput.value : '';

  const isEphemeralChoice = authChoice === 'ephemeral';
  // Remember the target as soon as the user commits to connecting (except ephemeral
  // one-time support, which must leave zero disk trace on the helper's machine).
  if (!isEphemeralChoice) {
    persistLastEndpointNow();
  }

  const effectiveIp = mode === 'relay' ? '' : ip;

  if (mode === 'direct' && !effectiveIp) {
    setViewerStatus('请填写目标电脑的局域网或 Tailscale IP', true);
    return;
  }
  if (mode === 'relay' && !relayUrl) {
    setViewerStatus('公网中继模式需要填写中继地址', true);
    return;
  }
  if (mode === 'relay' && !normalizeSignalingWsUrl({ mode: 'relay', relayUrl })) {
    setViewerStatus('公网中继地址格式无效，请输入有效的 http(s):// 或 ws(s):// 地址', true);
    return;
  }
  if (mode === 'relay' && !isEphemeralChoice && authChoice === 'password' && !hostId) {
    setViewerStatus('公网中继固定密码模式需要填写目标主机 ID', true);
    return;
  }

  let sessionToken = '';
  let authMode = '';
  const sessionKind = isEphemeralChoice ? 'ephemeral' : 'persistent';
  if (authChoice === 'password') {
    if (!password) {
      setViewerStatus('请输入无人值守访问密码', true);
      return;
    }
    authMode = 'password';
  } else if (authChoice === 'auto') {
    sessionToken =
      (await window.airdeskAPI.viewerGetToken({
        hostId,
        ip: effectiveIp,
        port,
        signalingUrl: mode === 'relay' ? relayUrl : '',
      })) || '';
    if (!sessionToken && !pinCode && !password) {
      if (vAuthModeSelect) {
        vAuthModeSelect.value = 'pin';
        updateAuthUi();
      }
      if (vPinInput) {
        try {
          vPinInput.focus();
        } catch {}
      }
      setViewerStatus('首次连接该电脑，请填入对方屏幕上的 6 位配对码（配对后自动 7 天免密）', true);
      return;
    }
    if (mode === 'relay' && !hostId && !pinCode) {
      setViewerStatus('公网中继免密模式需要填写目标主机 ID', true);
      return;
    }
  } else if ((authChoice === 'pin' || isEphemeralChoice) && pinCode.replace(/\D/g, '').length !== 6) {
    setViewerStatus('请输入 6 位配对码', true);
    return;
  }

  // Pre-save the target so it shows up in 常用远程电脑 even when this attempt
  // fails (wrong PIN, host offline). Skip for ephemeral one-time support.
  // Never pass unverified hostId before client:approved, otherwise a spoofed
  // LAN /api/discover response could overwrite a victim host's lastLanIp and
  // bypass endpoint-bound token checks on the next connect.
  if (!isEphemeralChoice && mode === 'direct' && ip) {
    try {
      savedHosts = await window.airdeskAPI.viewerUpsertHost({
        lastLanIp: ip,
        lastLanPort: port,
        lastMode: 'direct',
        lastUsedMs: Date.now(),
      });
      renderSavedHosts();
    } catch {}
  }

  const matchedHost =
    mode === 'relay'
      ? savedHosts.find(
          (h) => (hostId && h.hostId === hostId) || (relayUrl && h.lastSignalingUrl === relayUrl)
        )
      : savedHosts.find(
          (h) =>
            (hostId && h.hostId === hostId) ||
            (effectiveIp && (h.lastLanIp === effectiveIp || h.lastTailscaleIp === effectiveIp))
        );
  const displayLabel =
    mode === 'relay'
      ? (matchedHost && (matchedHost.hostLabel || matchedHost.hostname)) ||
        hostId ||
        extractHostname(relayUrl) ||
        '公网中继'
      : (matchedHost && (matchedHost.hostLabel || matchedHost.hostname)) || effectiveIp || hostId;

  const requestedMediaMode = Boolean(vDataOnlyCheck && vDataOnlyCheck.checked) ? 'data_only' : 'av';
  const wantPopout =
    !IS_POPOUT_WINDOW &&
    !opts.inlineOnly &&
    requestedMediaMode !== 'data_only' &&
    Boolean(vPopoutModeCheck && vPopoutModeCheck.checked) &&
    window.airdeskAPI &&
    typeof window.airdeskAPI.viewerOpenWindow === 'function';

  if (wantPopout) {
    await window.airdeskAPI.viewerOpenWindow({
      mode,
      ip: effectiveIp,
      port,
      relayUrl,
      hostId,
      authChoice,
      pinCode,
      password,
      label: displayLabel,
    });
    setViewerStatus(`已在独立远程窗口中连接 ${displayLabel}`);
    return;
  }

  // Flush any prior session (e.g. direct host switch A -> B or post involuntary drop)
  // before activeEndpoint is overwritten so bytes/reconnect timers from Host A never bleed into Host B.
  wsGen += 1;
  if (ws) {
    try {
      ws.close();
    } catch {}
    ws = null;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsReconnectAttempt = 0;
  flushTrafficSessionToStore();
  if (pc) {
    await cleanupRtc();
  }
  manualDisconnect = false;
  activeEndpoint = {
    mode,
    ip: effectiveIp,
    port,
    relayUrl,
    hostId,
    pinCode,
    password,
    authMode,
    sessionKind,
    mediaMode: requestedMediaMode,
    sessionToken,
  };
  if (IS_POPOUT_WINDOW) {
    document.title = `AirDesk 远程桌面 · ${displayLabel || '连接中'}`;
  }
  await openSignalingSocket({ attachExisting: false });
}

function wireStageInputHandlers() {
  if (!viewerVideo || !viewerStage) return;

  viewerVideo.disablePictureInPicture = true;
  viewerVideo.addEventListener('contextmenu', (e) => e.preventDefault());

  let cachedVideoRect = null;
  let cachedRectAt = 0;
  const getCachedVideoRect = (force = false) => {
    const now = performance.now();
    if (force || !cachedVideoRect || now - cachedRectAt > 250) {
      cachedVideoRect = viewerVideo.getBoundingClientRect();
      cachedRectAt = now;
    }
    return cachedVideoRect;
  };
  const invalidateVideoRect = () => {
    cachedVideoRect = null;
  };
  invalidateCachedVideoRect = invalidateVideoRect;
  if (typeof ResizeObserver !== 'undefined') {
    try {
      let resizeRafId = null;
      const onStageContainerResize = () => {
        invalidateVideoRect();
        if (resizeRafId !== null) return;
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = null;
          invalidateVideoRect();
          applyViewerScaleMode();
        });
      };
      const ro = new ResizeObserver(onStageContainerResize);
      if (viewerVideo) ro.observe(viewerVideo);
      if (viewerVideoWrap && viewerVideoWrap !== viewerVideo) ro.observe(viewerVideoWrap);
    } catch {}
  }
  window.addEventListener('resize', () => {
    applyViewerScaleMode();
  }, { passive: true });
  window.addEventListener('scroll', invalidateVideoRect, { passive: true });
  if (viewerVideoWrap) {
    viewerVideoWrap.addEventListener('scroll', invalidateVideoRect, { passive: true });
  }
  viewerVideo.addEventListener('loadedmetadata', () => {
    applyViewerScaleMode();
  });
  viewerVideo.addEventListener('resize', () => {
    applyViewerScaleMode();
  });

  // Leading-edge immediate send + 8ms throttle + trailing flush so pointer moves
  // never stall waiting for 60Hz VSync (saving ~8-16.7ms input latency) while still
  // capping high-polling mice (~125Hz) so Tailscale/WAN links and SendInput queues stay clean.
  const POINTER_THROTTLE_MS = 8;
  let pendingAbsClient = null;
  let pendingRelDx = 0;
  let pendingRelDy = 0;
  let relFracX = 0;
  let relFracY = 0;
  let pointerFlushTimer = null;
  let lastPointerSentAt = 0;
  let pointerLockEnteredAt = 0;

  clearPendingPointerFlush = () => {
    if (pointerFlushTimer) {
      clearTimeout(pointerFlushTimer);
      pointerFlushTimer = null;
    }
    pendingAbsClient = null;
    pendingRelDx = 0;
    pendingRelDy = 0;
    relFracX = 0;
    relFracY = 0;
    lastPointerSentAt = 0;
  };

  const flushPendingPointerMove = (reliable = false) => {
    if (pointerFlushTimer) {
      clearTimeout(pointerFlushTimer);
      pointerFlushTimer = null;
    }
    if (!controlEnabled || !pc) {
      pendingAbsClient = null;
      pendingRelDx = 0;
      pendingRelDy = 0;
      relFracX = 0;
      relFracY = 0;
      return;
    }
    let sent = false;
    if (pendingRelDx !== 0 || pendingRelDy !== 0) {
      const sens = normalizeRelSensitivity(viewerPrefs.relSensitivity);
      relFracX += pendingRelDx * sens;
      relFracY += pendingRelDy * sens;
      pendingRelDx = 0;
      pendingRelDy = 0;
      const dx = Math.trunc(relFracX);
      const dy = Math.trunc(relFracY);
      relFracX -= dx;
      relFracY -= dy;
      if (dx !== 0 || dy !== 0) {
        sendUnreliable({ t: 'm:rel', dx, dy });
        sent = true;
      }
    }
    if (pendingAbsClient) {
      const { clientX, clientY } = pendingAbsClient;
      pendingAbsClient = null;
      const activeDims = getActiveVideoDimensions();
      const pt = computeNormalizedPoint({
        clientX,
        clientY,
        rect: getCachedVideoRect(reliable),
        videoWidth: activeDims.width,
        videoHeight: activeDims.height,
        scaleMode: normalizeViewerScaleMode(viewerPrefs.scaleMode),
      });
      if (pt) {
        if (reliable) sendReliable({ t: 'm:abs', x: pt.x, y: pt.y });
        else sendUnreliable({ t: 'm:abs', x: pt.x, y: pt.y });
        const guardCtx = getCursorGuardContext();
        cursorStallDetector.recordAbsSent(pt.x, pt.y, guardCtx);
        hiddenCursorHint.recordUserPointerActivity(guardCtx);
        sent = true;
      }
    }
    if (sent) {
      lastPointerSentAt = performance.now();
    }
  };

  const schedulePointerFlush = () => {
    const now = performance.now();
    const elapsed = now - lastPointerSentAt;
    if (elapsed >= POINTER_THROTTLE_MS) {
      flushPendingPointerMove(false);
      return;
    }
    if (!pointerFlushTimer) {
      const remainingMs = Math.max(1, Math.ceil(POINTER_THROTTLE_MS - elapsed));
      pointerFlushTimer = setTimeout(() => {
        pointerFlushTimer = null;
        flushPendingPointerMove(false);
      }, remainingMs);
    }
  };

  viewerVideo.addEventListener('pointermove', (e) => {
    if (!controlEnabled || !pc) return;
    if (document.pointerLockElement === viewerVideo) {
      const sinceLockMs = pointerLockEnteredAt > 0 ? performance.now() - pointerLockEnteredAt : 9999;
      const filtered = filterPointerLockDelta({
        movementX: e.movementX,
        movementY: e.movementY,
        sinceLockMs,
      });
      if (!filtered.dropped) {
        pendingRelDx += filtered.dx;
        pendingRelDy += filtered.dy;
        schedulePointerFlush();
      }
      return;
    }
    pendingAbsClient = { clientX: e.clientX, clientY: e.clientY };
    schedulePointerFlush();
  });

  viewerVideo.addEventListener('pointerdown', (e) => {
    if (e.button === 3 || e.button === 4) {
      e.preventDefault();
    }
    if (!controlEnabled || !pc) return;
    viewerStage.focus();
    if (exclusiveModeActive && document.pointerLockElement !== viewerVideo) {
      requestViewerPointerLock();
    }
    const button = mapMouseButton(e.button);
    if (!button) return;
    hiddenCursorHint.recordUserPointerActivity(getCursorGuardContext());
    pressedMouseButtons.add(button);
    if (document.pointerLockElement !== viewerVideo) {
      if (typeof viewerVideo.setPointerCapture === 'function') {
        try {
          viewerVideo.setPointerCapture(e.pointerId);
          capturedPointerId = e.pointerId;
        } catch {}
      }
      pendingAbsClient = { clientX: e.clientX, clientY: e.clientY };
      flushPendingPointerMove(true);
    } else {
      flushPendingPointerMove(false);
    }
    sendReliable({ t: 'm:btn', button, state: 'down' });
  });

  viewerVideo.addEventListener('pointerup', (e) => {
    const button = mapMouseButton(e.button);
    if (!pc) {
      if (button) pressedMouseButtons.delete(button);
      if (pressedMouseButtons.size === 0) releaseLocalPointerCapture();
      return;
    }
    const wasPressed = Boolean(button && pressedMouseButtons.has(button));
    if (!button || (!controlEnabled && !wasPressed)) return;
    // Delete from pressedMouseButtons BEFORE releasePointerCapture so lostpointercapture
    // does not re-emit a duplicate m:btn up for this button.
    pressedMouseButtons.delete(button);
    if (pressedMouseButtons.size === 0) {
      releaseLocalPointerCapture();
    }
    if (document.pointerLockElement !== viewerVideo) {
      if (controlEnabled) {
        pendingAbsClient = { clientX: e.clientX, clientY: e.clientY };
        flushPendingPointerMove(true);
      }
    } else if (controlEnabled) {
      flushPendingPointerMove(false);
    }
    sendReliable({ t: 'm:btn', button, state: 'up' });
  });

  viewerVideo.addEventListener('auxclick', (e) => {
    if (e.button === 1 || e.button === 3 || e.button === 4) {
      e.preventDefault();
    }
  });

  viewerVideo.addEventListener('pointercancel', () => {
    releasePressedMouseButtons(true);
  });

  viewerVideo.addEventListener('lostpointercapture', () => {
    capturedPointerId = null;
    if (pressedMouseButtons.size > 0) {
      releasePressedMouseButtons(true);
    }
  });

  viewerVideo.addEventListener(
    'wheel',
    (e) => {
      if (!controlEnabled || !pc) return;
      e.preventDefault();
      const dx = normalizeWheelDelta(e.deltaX, e.deltaMode);
      const dy = normalizeWheelDelta(e.deltaY, e.deltaMode);
      if (dx !== 0 || dy !== 0) {
        sendUnreliable({ t: 'm:whl', dx, dy });
      }
    },
    { passive: false }
  );

  window.addEventListener('keydown', (e) => {
    if (!pc || !controlEnabled) return;
    if (isViewerPointerLockHotkey(e)) {
      e.preventDefault();
      e.stopPropagation();
      cancelEscapeHoldExit();
      releaseAllRemoteKeys('local_pointer_lock_hotkey');
      toggleViewerPointerLock();
    }
  });

  viewerStage.addEventListener('keydown', (e) => {
    const dispHotkey = parseViewerDisplaySwitchHotkey(e);
    if (dispHotkey) {
      e.preventDefault();
      e.stopPropagation();
      releaseAllRemoteKeys('local_display_switch_hotkey');
      switchRemoteDisplayByIndex(dispHotkey.targetIndex);
      return;
    }
    if (isViewerPointerLockHotkey(e)) {
      e.preventDefault();
      e.stopPropagation();
      cancelEscapeHoldExit();
      releaseAllRemoteKeys('local_pointer_lock_hotkey');
      toggleViewerPointerLock();
      return;
    }
    const inGameLock = isPointerLockGameModeActive();
    if (!inGameLock) {
      if (qualityPopoverOpen || (e.target && e.target.closest && e.target.closest('.viewer-hud'))) return;
      if (keysPopoverOpen || audioPopoverOpen || morePopoverOpen || powerConfirmOpen) return;
    }
    if (!controlEnabled || !pc || !e.code) return;
    if (
      e.code === 'Escape' &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      !e.metaKey
    ) {
      e.preventDefault();
      escapeHoldController.handleKeyDown({
        repeat: Boolean(e.repeat),
        mode: inGameLock ? 'exit' : 'enter',
      });
      return;
    }
    const captureActive = isSystemHotkeyCaptureActive();
    // In windowed / non-captured mode on non-macOS clients, never leak OS Meta/Win or Alt+Tab combos
    // to the remote host (keep macOS Cmd->Ctrl mapping working in windowed mode).
    if (!captureActive) {
      if (localClientPlatform !== 'darwin' && (e.code === 'MetaLeft' || e.code === 'MetaRight' || e.metaKey)) {
        return;
      }
      if (e.altKey && (e.code === 'Tab' || e.code === 'F4' || e.code === 'Space')) {
        releaseAllRemoteKeys('local_os_hotkey');
        return;
      }
    }
    e.preventDefault();
    const wireCode = mapViewerKeyCode(e.code);
    if (!pressedCodes.has(wireCode) || (e.repeat && !isModifierKeyCode(e.code))) {
      pressedCodes.add(wireCode);
      sendReliable({ t: 'k:down', code: wireCode });
    }
  });

  viewerStage.addEventListener('keyup', (e) => {
    const inGameLock = isPointerLockGameModeActive();
    if (!inGameLock) {
      if (qualityPopoverOpen || (e.target && e.target.closest && e.target.closest('.viewer-hud'))) return;
      if (keysPopoverOpen || audioPopoverOpen || morePopoverOpen || powerConfirmOpen) return;
    }
    if (!controlEnabled || !pc || !e.code) return;
    if (e.code === 'Escape' && (inGameLock || escapeHoldController.isHolding())) {
      escapeHoldController.handleKeyUp();
      if (!e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        e.preventDefault();
        return;
      }
    }
    if (!isSystemHotkeyCaptureActive() && localClientPlatform !== 'darwin' && (e.code === 'MetaLeft' || e.code === 'MetaRight')) {
      return;
    }
    e.preventDefault();
    const wireCode = mapViewerKeyCode(e.code);
    pressedCodes.delete(wireCode);
    sendReliable({ t: 'k:up', code: wireCode });
  });

  viewerStage.addEventListener('blur', () => {
    clearPendingPointerFlush();
    if (exclusiveModeActive) {
      exitExclusiveMode('stage_blur');
      return;
    }
    cancelEscapeHoldExit();
    unlockBrowserKeyboard();
    if (pc) releaseAllRemoteKeys('stage_blur');
  });
  window.addEventListener('blur', () => {
    clearPendingPointerFlush();
    if (exclusiveModeActive) {
      exitExclusiveMode('window_blur');
      return;
    }
    cancelEscapeHoldExit();
    unlockBrowserKeyboard();
    if (pc) releaseAllRemoteKeys('window_blur');
  });
  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement === viewerVideo) {
      pointerLockEnteredAt = performance.now();
      cursorStallDetector.reset();
      if (qualityPopoverOpen) setQualityPopoverOpen(false);
      if (keysPopoverOpen) setKeysPopoverOpen(false);
      if (audioPopoverOpen) setAudioPopoverOpen(false);
      if (morePopoverOpen) setMorePopoverOpen(false);
      if (powerConfirmOpen) closePowerConfirmModal(true);
      // Move focus off any HUD button back to viewerStage so Space/Enter never clicks the HUD lock button
      if (document.activeElement && document.activeElement !== viewerStage && typeof document.activeElement.blur === 'function') {
        try {
          document.activeElement.blur();
        } catch {}
      }
      if (viewerStage && typeof viewerStage.focus === 'function') {
        try {
          viewerStage.focus({ preventScroll: true });
        } catch {}
      }
    } else {
      pointerLockEnteredAt = 0;
      clearPendingPointerFlush();
      forceRefreshVisibleLocalCursor();
      if (!exclusiveModeActive) {
        cancelEscapeHoldExit();
      }
    }
    hiddenCursorHint.evaluate(getCursorGuardContext());
    syncHotkeyCaptureState();
    syncViewerCursorStyle();
    renderCursorHintBar();
    updateHudUi();
  });
  document.addEventListener('pointerlockerror', () => {
    if (exclusiveModeActive && document.pointerLockElement !== viewerVideo) {
      exitExclusiveMode('pointerlock_error', { statusText: '' });
      pendingClickToCompleteExclusive = true;
      setTransferBanner('点击远程画面以完成进入独占模式');
      return;
    }
    setViewerStatus('锁定鼠标失败：请先点击远程画面获取焦点后重试', true);
  });
  viewerStage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (pendingClickToCompleteExclusive && pc && controlEnabled) {
      pendingClickToCompleteExclusive = false;
      enterExclusiveMode({ requestLock: true });
    }
  });
  window.addEventListener('resize', clampPeekHandlePosition);
  document.addEventListener('fullscreenchange', () => {
    syncHotkeyCaptureState();
    updateHudUi();
    clampPeekHandlePosition();
    requestAnimationFrame(clampPeekHandlePosition);
    if (document.fullscreenElement === viewerStage) {
      showFloatingHud();
      scheduleFloatingHudHide();
    } else if (!IS_POPOUT_WINDOW) {
      showFloatingHud();
    }
  });

  // Drag-and-drop local files directly onto remote screen -> file-transfer DataChannel
  viewerStage.addEventListener('dragover', (e) => {
    if (!pc || !fileDc || fileDc.readyState !== 'open') return;
    e.preventDefault();
  });
  viewerStage.addEventListener('drop', (e) => {
    if (!pc || !fileDc || fileDc.readyState !== 'open') return;
    e.preventDefault();
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length > 0) {
      sendFilesToHost(files).catch((err) => setTransferBanner(`传文件失败：${err.message}`));
    }
  });
}

async function waitFileChannelDrain(dc) {
  if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= 1048576) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      dc.onbufferedamountlow = null;
      clearInterval(poll);
      resolve();
    };
    dc.onbufferedamountlow = () => {
      if (dc.bufferedAmount <= 262144) finish();
    };
    const poll = setInterval(() => {
      if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= 262144) finish();
    }, 30);
  });
}

async function waitForViewerFileCredit(tx, sentBytes, dc, timeoutMs = 15000) {
  if (!tx || tx.creditWindowBytes <= 0) return;
  while (sentBytes - tx.ackedBytes >= tx.creditWindowBytes) {
    if (tx.cancelled) {
      throw new Error(tx.cancelReason || '远端取消了文件传输');
    }
    if (!dc || dc.readyState !== 'open') {
      throw new Error('文件通道已断开');
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (tx.notifyCredit === wake) tx.notifyCredit = null;
        reject(new Error('等待远端写入信用超时'));
      }, timeoutMs);
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      tx.notifyCredit = wake;
    });
  }
}

async function sendClipboardImageToHost(rawBytes) {
  if (!fileDc || fileDc.readyState !== 'open') {
    throw new Error('文件/图片通道尚未就绪');
  }
  if (fileSending) {
    throw new Error('当前正在传输文件，请稍候再推送图片');
  }
  const u8 =
    rawBytes instanceof Uint8Array
      ? rawBytes
      : rawBytes instanceof ArrayBuffer
        ? new Uint8Array(rawBytes)
        : ArrayBuffer.isView(rawBytes)
          ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
          : null;
  if (!u8 || u8.byteLength === 0 || u8.byteLength > MAX_VIEWER_CLIPBOARD_IMAGE_BYTES) {
    throw new Error('剪贴板图片无效或超过 8MB 上限');
  }
  fileSending = true;
  const transferId = 'vclip_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  let accepted = false;
  try {
    const offerPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pendingFileOffer = null;
        reject(new Error('远端响应图片剪贴板超时'));
      }, 10000);
      pendingFileOffer = {
        id: transferId,
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      };
    });
    fileDc.send(
      JSON.stringify({
        t: 'file:offer',
        id: transferId,
        kind: 'clipboard_image',
        name: 'clipboard.png',
        size: u8.byteLength,
        mime: 'image/png',
      })
    );
    await offerPromise;
    accepted = true;

    let offset = 0;
    while (offset < u8.byteLength) {
      if (!fileDc || fileDc.readyState !== 'open') throw new Error('通道已断开');
      await waitFileChannelDrain(fileDc);
      const end = Math.min(u8.byteLength, offset + VIEWER_CLIPBOARD_IMAGE_CHUNK_BYTES);
      fileDc.send(u8.subarray(offset, end));
      offset = end;
    }

    const ackPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pendingFileAck = null;
        reject(new Error('等待远端写入图片剪贴板超时'));
      }, 15000);
      pendingFileAck = {
        id: transferId,
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      };
    });
    fileDc.send(JSON.stringify({ t: 'file:done', id: transferId, bytes: u8.byteLength }));
    await ackPromise;
    return u8.byteLength;
  } catch (err) {
    if (accepted && fileDc && fileDc.readyState === 'open') {
      try {
        fileDc.send(
          JSON.stringify({
            t: 'file:cancel',
            id: transferId,
            reason: (err && err.message) || 'sender_error',
          })
        );
      } catch {}
    }
    throw err;
  } finally {
    fileSending = false;
  }
}

async function sendFilesToHost(files) {
  if (!fileDc || fileDc.readyState !== 'open') return;
  for (const f of Array.from(files || [])) {
    if (!f) continue;
    if (f.size > MAX_VIEWER_FILE_TRANSFER_BYTES) {
      setTransferBanner(`文件过大（超过 500MB 上限）：${f.name}`);
      continue;
    }
    viewerOutgoingFileQueue.push(f);
  }
  if (fileSending || viewerOutgoingFileQueue.length === 0) return;
  fileSending = true;
  const CHUNK_SIZE = computeSafeViewerFileChunkSize(pc && pc.sctp && pc.sctp.maxMessageSize);
  try {
    while (viewerOutgoingFileQueue.length > 0) {
      const file = viewerOutgoingFileQueue.shift();
      if (!file) continue;
      if (!fileDc || fileDc.readyState !== 'open') {
        viewerOutgoingFileQueue.length = 0;
        break;
      }
      const transferId = 'vtx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const tx = {
        id: transferId,
        cancelled: false,
        cancelReason: '',
        creditWindowBytes: 0,
        ackedBytes: 0,
        notifyCredit: null,
      };
      activeOutgoingViewerFileTx = tx;
      let accepted = false;
      try {
        setTransferBanner(`正在发送文件到远端：${file.name} (0%)`);
        const offerPromise = new Promise((resolve, reject) => {
          const t = setTimeout(() => {
            if (pendingFileOffer && pendingFileOffer.id === transferId) {
              pendingFileOffer = null;
            }
            reject(new Error('远端响应文件传输超时'));
          }, 15000);
          pendingFileOffer = {
            id: transferId,
            resolve: (v) => { clearTimeout(t); resolve(v); },
            reject: (e) => { clearTimeout(t); reject(e); },
          };
        });
        fileDc.send(
          JSON.stringify({
            t: 'file:offer',
            id: transferId,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
            fingerprint: `${Number(file.size) || 0}|${Number(file.lastModified) || 0}|${String(file.name || '').trim()}`.slice(0, 128),
            resumeCapable: true,
          })
        );
        const acceptMsg = await offerPromise;
        accepted = true;
        if (acceptMsg && Number.isFinite(Number(acceptMsg.creditWindowBytes)) && Number(acceptMsg.creditWindowBytes) > 0) {
          tx.creditWindowBytes = Math.round(Number(acceptMsg.creditWindowBytes));
        }

        const rawResume = Number(acceptMsg && acceptMsg.resumeOffset);
        let offset = Number.isFinite(rawResume) && rawResume > 0 ? Math.min(file.size, Math.floor(rawResume)) : 0;
        tx.ackedBytes = offset;
        let lastUiAt = 0;
        while (offset < file.size) {
          if (tx.cancelled) throw new Error(tx.cancelReason || '远端取消了文件传输');
          if (!fileDc || fileDc.readyState !== 'open') throw new Error('文件通道已断开');
          await waitFileChannelDrain(fileDc);
          await waitForViewerFileCredit(tx, offset, fileDc);
          if (tx.cancelled) throw new Error(tx.cancelReason || '远端取消了文件传输');
          if (!fileDc || fileDc.readyState !== 'open') throw new Error('文件通道已断开');
          const end = Math.min(file.size, offset + CHUNK_SIZE);
          const buf = await file.slice(offset, end).arrayBuffer();
          if (tx.cancelled) throw new Error(tx.cancelReason || '远端取消了文件传输');
          if (!fileDc || fileDc.readyState !== 'open') throw new Error('文件通道已断开');
          fileDc.send(buf);
          offset = end;
          const nowTs = Date.now();
          if (nowTs - lastUiAt >= 80 || offset >= file.size) {
            lastUiAt = nowTs;
            const pct = file.size > 0 ? Math.round((offset / file.size) * 100) : 100;
            setTransferBanner(`正在发送文件到远端：${file.name} (${pct}%)`);
          }
        }

        if (tx.cancelled) throw new Error(tx.cancelReason || '远端取消了文件传输');
        if (!fileDc || fileDc.readyState !== 'open') throw new Error('文件通道已断开');

        const ackPromise = new Promise((resolve, reject) => {
          let t = null;
          const arm = () => {
            if (t) clearTimeout(t);
            t = setTimeout(() => {
              if (pendingFileAck && pendingFileAck.id === transferId) {
                pendingFileAck = null;
              }
              reject(new Error('等待远端保存确认超时'));
            }, 15000);
          };
          arm();
          pendingFileAck = {
            id: transferId,
            refresh: () => {
              if (pendingFileAck && pendingFileAck.id === transferId) arm();
            },
            resolve: (v) => { if (t) clearTimeout(t); resolve(v); },
            reject: (e) => { if (t) clearTimeout(t); reject(e); },
          };
        });
        fileDc.send(JSON.stringify({ t: 'file:done', id: transferId, bytes: file.size }));
        await ackPromise;
        setTransferBanner(`文件已发送到远端下载目录：${file.name}`);
        setTimeout(() => {
          if (!fileSending) setTransferBanner('');
        }, 4000);
      } catch (err) {
        if (accepted && !tx.cancelled && fileDc && fileDc.readyState === 'open') {
          try {
            fileDc.send(
              JSON.stringify({
                t: 'file:cancel',
                id: transferId,
                reason: (err && err.message) || 'sender_error',
              })
            );
          } catch {}
        }
        setTransferBanner(`发送失败：${file.name} (${(err && err.message) || '传输错误'})`);
        if (!fileDc || fileDc.readyState !== 'open') {
          viewerOutgoingFileQueue.length = 0;
          break;
        }
      } finally {
        if (activeOutgoingViewerFileTx === tx) {
          activeOutgoingViewerFileTx = null;
        }
      }
    }
  } finally {
    fileSending = false;
  }
}

async function initViewer() {
  if (!window.airdeskAPI || !window.airdeskAPI.viewerGetState) return;
  try {
    const state = await window.airdeskAPI.viewerGetState();
    savedHosts = Array.isArray(state.hosts) ? state.hosts : [];
    viewerPrefs = Object.assign(
      {
        preset: 'smooth',
        preferHevc: false,
        resolution: '1080p',
        fps: 60,
        maxBitrateKbps: 16000,
        latencyMode: 'ultra_low',
      },
      state.prefs || {}
    );
    if (state.localHostname) localDeviceLabel = state.localHostname;
    if (state.trafficStats) renderTrafficStatsUi(state.trafficStats);
    lastEndpoint = Object.assign(
      { mode: 'direct', ip: '', port: 47820, relayUrl: '', hostId: '', authMode: 'auto' },
      state.lastEndpoint || {}
    );
  } catch {}

  const btnTrafficStats = document.getElementById('btnTrafficStats');
  const trafficModal = document.getElementById('trafficStatsModal');
  const btnCloseTrafficModal = document.getElementById('btnCloseTrafficModal');
  const btnClearTrafficStats = document.getElementById('btnClearTrafficStats');
  let trafficModalPrevFocus = null;
  const closeTrafficModal = () => {
    if (!trafficModal || trafficModal.style.display === 'none') return;
    trafficModal.style.display = 'none';
    if (trafficModalPrevFocus && typeof trafficModalPrevFocus.focus === 'function') {
      try { trafficModalPrevFocus.focus(); } catch {}
    }
    trafficModalPrevFocus = null;
  };
  if (btnTrafficStats && trafficModal) {
    btnTrafficStats.onclick = async () => {
      trafficModalPrevFocus = document.activeElement;
      if (window.airdeskAPI && typeof window.airdeskAPI.viewerGetTrafficStats === 'function') {
        try {
          const latest = await window.airdeskAPI.viewerGetTrafficStats();
          renderTrafficStatsUi(latest);
        } catch {}
      }
      trafficModal.style.display = 'flex';
      if (btnCloseTrafficModal) btnCloseTrafficModal.focus();
    };
  }
  if (btnCloseTrafficModal && trafficModal) {
    btnCloseTrafficModal.onclick = closeTrafficModal;
  }
  if (trafficModal) {
    trafficModal.onclick = (ev) => {
      if (ev.target === trafficModal) closeTrafficModal();
    };
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && trafficModal.style.display !== 'none') {
        ev.preventDefault();
        closeTrafficModal();
      }
    });
  }
  if (btnClearTrafficStats) {
    btnClearTrafficStats.onclick = async () => {
      const ok = await showViewerConfirm('确定清空全部累计流量和历史连接记录吗？此操作不可撤销。');
      if (!ok) return;
      if (window.airdeskAPI && typeof window.airdeskAPI.viewerClearTrafficStats === 'function') {
        try {
          const cleared = await window.airdeskAPI.viewerClearTrafficStats();
          renderTrafficStatsUi(cleared);
        } catch {}
      }
    };
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onTrafficStatsUpdated === 'function') {
    window.airdeskAPI.onTrafficStatsUpdated((next) => renderTrafficStatsUi(next));
  }

  populatePresetSelect();
  syncTuningSelectsFromPrefs();
  renderSavedHosts();
  if (!IS_POPOUT_WINDOW) {
    probeSavedRelayHosts().catch(() => {});
  }
  applyLastEndpointToForm();
  window.addEventListener('beforeunload', () => {
    flushTrafficSessionToStore();
    clearWolPollTimer();
  });
  window.addEventListener('focus', async () => {
    const viewerTabEl = document.getElementById('tab-viewer');
    const viewerTabActive = IS_POPOUT_WINDOW || Boolean(viewerTabEl && viewerTabEl.classList.contains('active'));
    if (
      !viewerTabActive ||
      !viewerPrefs ||
      !viewerPrefs.autoSyncClipboard ||
      !pc ||
      !controlEnabled ||
      activeSessionEphemeral ||
      Boolean(activeEndpoint && activeEndpoint.ephemeral) ||
      !reliableDc ||
      reliableDc.readyState !== 'open'
    ) {
      return;
    }
    try {
      const res = await window.airdeskAPI.viewerReadClipboard();
      const text = res && typeof res.text === 'string' ? res.text : '';
      if (!text || text.length > 100000 || text === lastAutoSyncedClip) return;
      lastAutoSyncedClip = text;
      sendReliable({ t: 'clip:push', text });
      setViewerStatus(`已自动同步本机文字剪贴板到远端 (${text.length} 字符)`);
    } catch {}
  });

  if (window.airdeskAPI.onViewerCapturedKey) {
    window.airdeskAPI.onViewerCapturedKey((evt) => {
      if (!evt || !pc) return;
      if (evt.type === 'display_switch_hotkey') {
        switchRemoteDisplayByIndex(Number(evt.targetIndex));
        return;
      }
      if (evt.type === 'toggle_exclusive_hotkey') {
        toggleExclusiveMode();
        return;
      }
      if (evt.type === 'escape') {
        exitExclusiveMode('escape_hotkey');
        if (document.fullscreenElement === viewerStage) {
          document.exitFullscreen().catch(() => {});
        }
        setViewerStatus('已按 Ctrl+Alt+Shift+F 退出独占模式、锁鼠与全屏');
        return;
      }
      if (evt.type === 'game_escape_down') {
        if (isPointerLockGameModeActive()) {
          escapeHoldController.handleKeyDown({ repeat: Boolean(evt.isAutoRepeat), mode: 'exit' });
        } else if (isSystemHotkeyCaptureActive()) {
          if (qualityPopoverOpen || keysPopoverOpen || audioPopoverOpen || morePopoverOpen || powerConfirmOpen) {
            if (!evt.isAutoRepeat) {
              if (qualityPopoverOpen) setQualityPopoverOpen(false);
              if (keysPopoverOpen) setKeysPopoverOpen(false);
              if (audioPopoverOpen) setAudioPopoverOpen(false);
              if (morePopoverOpen) setMorePopoverOpen(false);
              if (powerConfirmOpen) closePowerConfirmModal(true);
            }
            return;
          }
          escapeHoldController.handleKeyDown({ repeat: Boolean(evt.isAutoRepeat), mode: 'enter' });
        }
        return;
      }
      if (evt.type === 'game_escape_up') {
        escapeHoldController.handleKeyUp();
        return;
      }
      if (!controlEnabled || !evt.code) return;
      const wireCode = mapViewerKeyCode(evt.code);
      if (evt.type === 'keyDown') {
        if (!pressedCodes.has(wireCode) || (evt.isAutoRepeat && !isModifierKeyCode(evt.code))) {
          pressedCodes.add(wireCode);
          sendReliable({ t: 'k:down', code: wireCode });
        }
      } else if (evt.type === 'keyUp') {
        pressedCodes.delete(wireCode);
        sendReliable({ t: 'k:up', code: wireCode });
      }
    });
  }
  updateModeUi();
  updateAuthUi();
  updateHudUi();
  wireStageInputHandlers();

  if (vModeDirectBtn) {
    vModeDirectBtn.onclick = () => {
      connectMode = 'direct';
      updateModeUi();
    };
  }
  if (vModeRelayBtn) {
    vModeRelayBtn.onclick = () => {
      connectMode = 'relay';
      updateModeUi();
    };
  }
  if (vAuthModeSelect) {
    vAuthModeSelect.onchange = updateAuthUi;
  }
  if (vBtnConnect) {
    vBtnConnect.onclick = () => startViewerConnect().catch((e) => setViewerStatus(e.message, true));
  }
  if (vBtnDisconnect) {
    vBtnDisconnect.onclick = () => disconnectViewer('已主动断开远程连接');
  }
  if (vBtnTestRelayHealth) {
    vBtnTestRelayHealth.onclick = async () => {
      const targetUrl = vRelayUrlInput ? vRelayUrlInput.value.trim() : '';
      if (!targetUrl) {
        if (vRelayProbeHint) {
          vRelayProbeHint.style.display = 'block';
          vRelayProbeHint.style.color = 'var(--danger)';
          vRelayProbeHint.textContent = '请先填写公网中继地址';
        }
        return;
      }
      vBtnTestRelayHealth.disabled = true;
      if (vRelayProbeHint) {
        vRelayProbeHint.style.display = 'block';
        vRelayProbeHint.style.color = 'var(--text-secondary)';
        vRelayProbeHint.textContent = '正在探测 /health ...';
      }
      try {
        const res = await probeRelayHealth(targetUrl, { timeoutMs: 5000 });
        const fb = formatRelayProbeFeedback(res);
        let text = fb.text;
        let hintColor = fb.ok ? 'var(--ok)' : 'var(--danger)';
        if (res.isAirDeskRelay && res.hasTurn) {
          if (res.requiresAccessKey) {
            text += ' · 中继已开启访问密钥，TURN 将在接入会话后由服务端自动下发';
            if (vRelayProbeHint) {
              vRelayProbeHint.style.color = hintColor;
              vRelayProbeHint.textContent = text;
            }
          } else {
            if (vRelayProbeHint) {
              vRelayProbeHint.style.color = hintColor;
              vRelayProbeHint.textContent = `${text} · 正在实测 TURN 中继可达性...`;
            }
            const iceRes = await fetchRelayIceServers(targetUrl, { timeoutMs: 5000 });
            if (!iceRes.ok) {
              text += ` · TURN 实测跳过：${iceRes.error}`;
              hintColor = 'var(--warn)';
            } else {
              const turnRes = await probeTurnRelayReachability({ iceServers: iceRes.iceServers, timeoutMs: 3000 });
              if (turnRes.relayFound) {
                text += ` · TURN 实测可达 (${turnRes.elapsedMs}ms)`;
              } else {
                text += ` · TURN 实测未通（${turnRes.error || '未获得 relay 候选'}）`;
                hintColor = 'var(--warn)';
              }
            }
            if (vRelayProbeHint) {
              vRelayProbeHint.style.color = hintColor;
              vRelayProbeHint.textContent = text;
            }
          }
        } else if (vRelayProbeHint) {
          vRelayProbeHint.style.color = hintColor;
          vRelayProbeHint.textContent = text;
        }
      } finally {
        vBtnTestRelayHealth.disabled = false;
      }
    };
  }
  if (vBtnSwitchAgentWss) {
    vBtnSwitchAgentWss.onclick = () => {
      activateAgentWssFallback('manual_button').catch(() => {});
    };
  }
  if (vBtnCloseIceDiag) {
    vBtnCloseIceDiag.onclick = () => {
      if (vIceDiagBanner) vIceDiagBanner.style.display = 'none';
    };
  }
  if (vBtnGrabSnapshot) {
    vBtnGrabSnapshot.onclick = () => {
      grabFallbackSnapshot({ fromAuto: false }).catch(() => {});
    };
  }
  if (vAutoSnapshotCheck) {
    vAutoSnapshotCheck.onchange = () => {
      if (vAutoSnapshotCheck.checked) {
        grabFallbackSnapshot({ fromAuto: true }).catch(() => {});
      } else if (autoSnapshotTimer) {
        clearTimeout(autoSnapshotTimer);
        autoSnapshotTimer = null;
      }
    };
  }
  function setViewerManualTokenRowVisible(visible) {
    if (!vManualTokenRow) return;
    vManualTokenRow.style.display = visible ? 'flex' : 'none';
    if (visible && vManualTokenInput) {
      vManualTokenInput.focus();
      vManualTokenInput.select();
    } else if (!visible && vManualTokenInput) {
      vManualTokenInput.value = '';
    }
  }
  function applyViewerShareTokenText(rawText) {
    const decoded = decodeRelayShareToken(rawText);
    if (!decoded.ok) {
      if (vRelayProbeHint) {
        vRelayProbeHint.style.display = 'block';
        vRelayProbeHint.style.color = 'var(--danger)';
        vRelayProbeHint.textContent = `导入失败：${decoded.error}`;
      }
      return { ok: false, error: decoded.error };
    }
    setViewerManualTokenRowVisible(false);
    if (vModeRelayBtn && typeof vModeRelayBtn.onclick === 'function') {
      vModeRelayBtn.onclick();
    }
    if (vRelayUrlInput) {
      vRelayUrlInput.value = decoded.url;
    }
    if (vHostIdInput && decoded.hostId) {
      vHostIdInput.value = decoded.hostId;
    }
    persistLastEndpointNow().catch(() => {});
    if (vBtnTestRelayHealth && typeof vBtnTestRelayHealth.onclick === 'function') {
      vBtnTestRelayHealth.onclick();
    }
    return { ok: true };
  }
  if (vBtnImportShareToken) {
    vBtnImportShareToken.onclick = async () => {
      let clipText = '';
      if (window.airdeskAPI && typeof window.airdeskAPI.viewerReadClipboard === 'function') {
        try {
          const r = await window.airdeskAPI.viewerReadClipboard();
          clipText = typeof r === 'string' ? r : (r && typeof r.text === 'string' ? r.text : '');
        } catch {}
      }
      if (!clipText && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        try {
          clipText = await navigator.clipboard.readText();
        } catch {}
      }
      const res = applyViewerShareTokenText(clipText);
      if (!res.ok) {
        setViewerManualTokenRowVisible(true);
        if (vRelayProbeHint) {
          vRelayProbeHint.style.display = 'block';
          vRelayProbeHint.style.color = 'var(--warn)';
          vRelayProbeHint.textContent = '未能从剪贴板读取有效口令，请在下方输入框按 Ctrl+V 手动粘贴后点击「导入」';
        }
      }
    };
  }
  if (vBtnApplyManualToken) {
    vBtnApplyManualToken.onclick = () => {
      const raw = vManualTokenInput ? vManualTokenInput.value.trim() : '';
      applyViewerShareTokenText(raw);
    };
  }
  if (vBtnCancelManualToken) {
    vBtnCancelManualToken.onclick = () => {
      setViewerManualTokenRowVisible(false);
    };
  }
  if (vManualTokenInput) {
    vManualTokenInput.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter' && vBtnApplyManualToken) {
        evt.preventDefault();
        vBtnApplyManualToken.click();
      }
    });
  }
  if (vBtnScanLan && window.airdeskAPI.viewerDiscoverLan) {
    vBtnScanLan.onclick = async () => {
      vBtnScanLan.disabled = true;
      vBtnScanLan.textContent = '扫描中...';
      setViewerStatus('正在扫描局域网内在线的 AirDesk 电脑 (UDP 47820)...');
      try {
        const list = await window.airdeskAPI.viewerDiscoverLan({ port: 47820, timeoutMs: 1200 });
        if (!vDiscoveredHostsList) return;
        vDiscoveredHostsList.innerHTML = '';
        if (!Array.isArray(list) || list.length === 0) {
          vDiscoveredHostsList.style.display = 'none';
          setViewerStatus('未扫描到局域网在线电脑；如跨网段请直接填写 Tailscale IP。');
          return;
        }
        vDiscoveredHostsList.style.display = 'grid';
        setViewerStatus(`发现 ${list.length} 台局域网在线电脑，点击即可填入连接`);
        for (const item of list) {
          const card = document.createElement('div');
          card.className = 'hk-item';
          const info = document.createElement('div');
          info.style.display = 'flex';
          info.style.flexDirection = 'column';
          const title = document.createElement('strong');
          title.className = 'saved-host-title';
          title.textContent = item.hostname || item.ip;
          const sub = document.createElement('span');
          sub.className = 'mono';
          sub.textContent = `${item.ip}:${item.port}${item.version ? ' · v' + item.version : ''}`;
          info.appendChild(title);
          info.appendChild(sub);

          const btnUse = document.createElement('button');
          btnUse.type = 'button';
          btnUse.className = 'sm';
          btnUse.textContent = '填入并连接';
          btnUse.onclick = () => {
            connectMode = 'direct';
            updateModeUi();
            if (vHostIpInput) vHostIpInput.value = item.ip;
            if (vHostPortInput) vHostPortInput.value = String(item.port || 47820);
            if (vHostIdInput && item.hostId) vHostIdInput.value = item.hostId;
            startViewerConnect().catch((e) => setViewerStatus(e.message, true));
          };
          card.appendChild(info);
          card.appendChild(btnUse);
          vDiscoveredHostsList.appendChild(card);
        }
      } catch (err) {
        setViewerStatus(`局域网扫描失败：${err.message}`, true);
      } finally {
        vBtnScanLan.disabled = false;
        vBtnScanLan.textContent = '扫描局域网';
      }
    };
  }
  if (vHudDisconnectBtn) {
    vHudDisconnectBtn.onclick = () => disconnectViewer('已主动断开远程连接');
  }
  if (vHudPresetSelect) {
    vHudPresetSelect.onchange = async () => {
      if (vHudPresetSelect.value === 'custom') {
        viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ preset: 'custom' });
        vHudPresetSelect.blur();
        return;
      }
      const p = VIEWER_SCENE_PRESETS[vHudPresetSelect.value] || VIEWER_SCENE_PRESETS.smooth;
      viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({
        preset: p.id,
        resolution: p.resolution,
        fps: p.fps,
        maxBitrateKbps: p.maxBitrateKbps,
        latencyMode: p.latencyMode || (p.id === 'office' ? 'wan_low' : 'ultra_low'),
      });
      syncTuningSelectsFromPrefs();
      sendCurrentPolicy();
      vHudPresetSelect.blur();
      if (pc && viewerStage) viewerStage.focus();
    };
  }
  const updateScaleModePref = async (nextMode) => {
    const normalized = normalizeViewerScaleMode(nextMode);
    viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ scaleMode: normalized });
    applyViewerScaleMode();
    if (pc && viewerStage) viewerStage.focus();
  };
  if (vHudScaleModeSelect) {
    vHudScaleModeSelect.onchange = () => {
      const next = vHudScaleModeSelect.value;
      vHudScaleModeSelect.blur();
      updateScaleModePref(next).catch(() => {});
    };
  }
  if (vHudScaleHint) {
    const revertToContain = () => {
      updateScaleModePref('contain').catch(() => {});
    };
    vHudScaleHint.onclick = revertToContain;
    vHudScaleHint.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        revertToContain();
      }
    };
  }
  const onCustomTuningChange = async (evt) => {
    const nextPatch = {
      resolution: vHudResSelect ? vHudResSelect.value : viewerPrefs.resolution,
      fps: vHudFpsSelect ? Number(vHudFpsSelect.value) : viewerPrefs.fps,
      maxBitrateKbps: vHudBitrateSelect ? Number(vHudBitrateSelect.value) : viewerPrefs.maxBitrateKbps,
      latencyMode: vHudLatencySelect ? vHudLatencySelect.value : viewerPrefs.latencyMode,
    };
    nextPatch.preset = resolveMatchingPresetId(nextPatch);
    viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs(nextPatch);
    syncTuningSelectsFromPrefs();
    sendCurrentPolicy();
    if (evt && evt.target && typeof evt.target.blur === 'function') {
      evt.target.blur();
    }
  };
  if (vHudResSelect) vHudResSelect.onchange = onCustomTuningChange;
  if (vHudFpsSelect) vHudFpsSelect.onchange = onCustomTuningChange;
  if (vHudBitrateSelect) vHudBitrateSelect.onchange = onCustomTuningChange;
  if (vHudLatencySelect) vHudLatencySelect.onchange = onCustomTuningChange;
  if (vHudCruiseCasSelect) {
    vHudCruiseCasSelect.value = cruiseCasLevel;
    vHudCruiseCasSelect.onchange = () => {
      cruiseCasLevel = normalizeCasLevel(vHudCruiseCasSelect.value, CAS_LEVELS.OFF);
      try {
        localStorage.setItem(STORAGE_CRUISE_CAS_KEY, cruiseCasLevel);
      } catch {}
      syncCruiseCasPipeline();
      vHudCruiseCasSelect.blur();
      if (pc && viewerStage) viewerStage.focus();
    };
  }
  if (vHudCruiseSmartHevcCheck) {
    vHudCruiseSmartHevcCheck.checked = cruiseSmartHevcEnabled;
    updateCruiseCodecStatusUi();
    vHudCruiseSmartHevcCheck.onchange = () => {
      cruiseSmartHevcEnabled = Boolean(vHudCruiseSmartHevcCheck.checked);
      try {
        localStorage.setItem(STORAGE_CRUISE_SMART_HEVC_KEY, cruiseSmartHevcEnabled ? '1' : '0');
      } catch {}
      updateCruiseCodecStatusUi();
      sendCurrentPolicy();
    };
  }
  if (vHudRelSensSelect) {
    vHudRelSensSelect.onchange = async () => {
      const nextSens = normalizeRelSensitivity(vHudRelSensSelect.value);
      viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ relSensitivity: nextSens });
      vHudRelSensSelect.value = String(normalizeRelSensitivity(viewerPrefs.relSensitivity));
      vHudRelSensSelect.blur();
      if (pc && viewerStage) viewerStage.focus();
    };
  }

  if (vHudQualityBtn && vHudQualityPopover) {
    vHudQualityBtn.onclick = (e) => {
      e.stopPropagation();
      setQualityPopoverOpen(!qualityPopoverOpen, { restoreStageFocus: qualityPopoverOpen });
    };
    if (vHudQualityCloseBtn) {
      vHudQualityCloseBtn.onclick = () => {
        setQualityPopoverOpen(false, { restoreStageFocus: true });
      };
    }
    vHudQualityPopover.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', (e) => {
      if (!qualityPopoverOpen) return;
      if (vHudQualityPopover.contains(e.target) || vHudQualityBtn.contains(e.target)) return;
      setQualityPopoverOpen(false, { restoreStageFocus: true });
    });
    document.addEventListener(
      'keydown',
      (e) => {
        if (isPointerLockGameModeActive()) return;
        if ((qualityPopoverOpen || keysPopoverOpen || audioPopoverOpen || morePopoverOpen || powerConfirmOpen) && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setQualityPopoverOpen(false, { restoreStageFocus: true });
          setKeysPopoverOpen(false, { restoreStageFocus: true });
          setAudioPopoverOpen(false, { restoreStageFocus: true });
          setMorePopoverOpen(false, { restoreStageFocus: true });
          closePowerConfirmModal(true);
        }
      },
      { capture: true }
    );
  }
  if (vHudMoreBtn && vHudMorePopover) {
    vHudMoreBtn.onclick = (e) => {
      e.stopPropagation();
      setMorePopoverOpen(!morePopoverOpen, { restoreStageFocus: morePopoverOpen });
    };
    vHudMorePopover.addEventListener('click', (e) => {
      e.stopPropagation();
      const clickedBtn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (clickedBtn && !clickedBtn.disabled) {
        setMorePopoverOpen(false, { restoreStageFocus: true });
      }
    });
    document.addEventListener('click', (e) => {
      if (!morePopoverOpen) return;
      if (vHudMorePopover.contains(e.target) || vHudMoreBtn.contains(e.target)) return;
      setMorePopoverOpen(false, { restoreStageFocus: true });
    });
  }
  if (vHudKeysBtn && vHudKeysPopover) {
    vHudKeysBtn.onclick = (e) => {
      e.stopPropagation();
      setKeysPopoverOpen(!keysPopoverOpen, { restoreStageFocus: keysPopoverOpen });
    };
    if (vHudKeysCloseBtn) {
      vHudKeysCloseBtn.onclick = () => {
        setKeysPopoverOpen(false, { restoreStageFocus: true });
      };
    }
    vHudKeysPopover.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', (e) => {
      if (!keysPopoverOpen) return;
      if (vHudKeysPopover.contains(e.target) || vHudKeysBtn.contains(e.target)) return;
      setKeysPopoverOpen(false, { restoreStageFocus: true });
    });
    vHudKeysPopover.querySelectorAll('button[data-key-combo], button[data-key-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!pc || !controlEnabled) {
          setViewerStatus('当前为只读模式，无法发送远端组合键', true);
          return;
        }
        const action = btn.getAttribute('data-key-action');
        if (action === 'sas') {
          sendReliable({ t: 'sys:sas' });
          setViewerStatus('已发送 Ctrl+Alt+Del (SAS) 至被控端（需已安装提权服务）');
        } else {
          const rawCombo = btn.getAttribute('data-key-combo') || '';
          const codes = rawCombo.split(',').map((s) => s.trim()).filter(Boolean);
          if (codes.length) {
            sendRemoteKeyCombo(codes);
            setViewerStatus(`已发送组合键：${btn.textContent.trim()}`);
          }
        }
        setKeysPopoverOpen(false, { restoreStageFocus: true });
      });
    });
  }
  if (vHudCaptureSysKeysCheck) {
    vHudCaptureSysKeysCheck.onchange = async () => {
      const enabled = Boolean(vHudCaptureSysKeysCheck.checked);
      viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ captureSystemKeys: enabled });
      syncHotkeyCaptureState();
      setViewerStatus(enabled ? '已开启全屏系统键透传（Alt+Tab / Win）' : '已关闭全屏系统键透传');
    };
  }
  if (vHudAutoSyncClipCheck) {
    vHudAutoSyncClipCheck.onchange = async () => {
      const enabled = Boolean(vHudAutoSyncClipCheck.checked);
      viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ autoSyncClipboard: enabled });
      setViewerStatus(
        enabled
          ? '已开启切回窗口自动推送文字剪贴板（仅非临时会话生效）'
          : '已关闭切回窗口自动推送文字剪贴板'
      );
    };
  }
  if (vHudKeysPopover) {
    vHudKeysPopover.querySelectorAll('button[data-power-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-power-action');
        if (!action || btn.disabled) return;
        if (action === 'lock') {
          sendReliable({ t: 'sys:power', action: 'lock' });
          setViewerStatus('已发送远程锁屏指令');
          setKeysPopoverOpen(false, { restoreStageFocus: true });
        } else if (action === 'sleep' || action === 'restart') {
          openPowerConfirmModal(action);
        }
      });
    });
  }
  if (vHudPowerConfirmCancelBtn) {
    vHudPowerConfirmCancelBtn.onclick = () => {
      closePowerConfirmModal(true);
    };
  }
  if (vHudPowerConfirmOkBtn) {
    vHudPowerConfirmOkBtn.onclick = () => {
      const act = pendingPowerAction;
      closePowerConfirmModal(false);
      if (act === 'sleep' || act === 'restart') {
        sendReliable({ t: 'sys:power', action: act });
        setViewerStatus(act === 'sleep' ? '已发送远程睡眠指令…' : '已发送远程重启指令…');
      }
    };
  }
  if (vBtnProbeSavedHosts) {
    vBtnProbeSavedHosts.onclick = () => {
      probeSavedRelayHosts().catch(() => {});
    };
  }
  if (vHudHostModeRefreshBtn) {
    vHudHostModeRefreshBtn.onclick = () => {
      requestHostDisplayModes();
    };
  }
  if (vHudHostModeApplyBtn) {
    vHudHostModeApplyBtn.onclick = () => {
      if (!pc || !controlEnabled || !vHudHostModeSelect || !vHudHostModeSelect.value) return;
      const m = /^(\d+)x(\d+)@(\d+)$/.exec(vHudHostModeSelect.value);
      if (!m) return;
      const displayId = vHudDisplaySelect && vHudDisplaySelect.value ? vHudDisplaySelect.value : '';
      sendReliable({
        t: 'display:set_mode',
        displayId,
        deviceName: (hostDisplayModesInfo && hostDisplayModesInfo.deviceName) || '',
        width: Number(m[1]),
        height: Number(m[2]),
        refreshRate: Number(m[3]),
      });
      setQualityPopoverOpen(false, { restoreStageFocus: true });
    };
  }
  if (vHudHostModeRevertBtn) {
    vHudHostModeRevertBtn.onclick = () => {
      if (!pc) return;
      sendReliable({ t: 'display:revert_mode' });
      setQualityPopoverOpen(false, { restoreStageFocus: true });
    };
  }
  if (vHudDisplayKeepBtn) {
    vHudDisplayKeepBtn.onclick = () => {
      if (!pc) return;
      sendReliable({ t: 'display:confirm_mode' });
      clearDisplayConfirmBanner();
      if (viewerStage) viewerStage.focus();
    };
  }
  if (vHudDisplayRevertBtn) {
    vHudDisplayRevertBtn.onclick = () => {
      if (!pc) return;
      sendReliable({ t: 'display:revert_mode' });
      clearDisplayConfirmBanner();
      if (viewerStage) viewerStage.focus();
    };
  }
  if (vHudPinBtn) {
    vHudPinBtn.onclick = () => {
      hudPinned = !hudPinned;
      updateHudUi();
      if (hudPinned) {
        showFloatingHud();
      } else {
        scheduleFloatingHudHide();
      }
      if (pc && viewerStage) viewerStage.focus();
    };
  }
  if (vHudCollapseBtn) {
    vHudCollapseBtn.onclick = () => {
      if (hudPinned) {
        hudPinned = false;
        updateHudUi();
      }
      hideFloatingHud();
      if (pc && viewerStage) viewerStage.focus();
    };
  }
  if (vHudPeekHandle) {
    let dragActive = false;
    let dragMoved = false;
    let dragStartX = 0;
    let handleStartLeft = 0;
    vHudPeekHandle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragActive = true;
      dragMoved = false;
      dragStartX = e.clientX;
      const stageRect = viewerStage ? viewerStage.getBoundingClientRect() : null;
      const handleRect = vHudPeekHandle.getBoundingClientRect();
      handleStartLeft = stageRect
        ? handleRect.left - stageRect.left + handleRect.width / 2
        : handleRect.left + handleRect.width / 2;
      vHudPeekHandle.setPointerCapture?.(e.pointerId);
    });
    vHudPeekHandle.addEventListener('pointermove', (e) => {
      if (!dragActive) return;
      const dx = e.clientX - dragStartX;
      if (!dragMoved && Math.abs(dx) > 4) {
        dragMoved = true;
        vHudPeekHandle.classList.add('dragging');
      }
      if (!dragMoved) return;
      const stageWidth = viewerStage ? viewerStage.clientWidth : window.innerWidth;
      const minX = 48;
      const maxX = Math.max(minX, stageWidth - 48);
      const nextX = Math.max(minX, Math.min(maxX, handleStartLeft + dx));
      vHudPeekHandle.style.left = `${Math.round(nextX)}px`;
    });
    const finishPeekDrag = (e, { allowToggle = true } = {}) => {
      if (!dragActive) return;
      dragActive = false;
      vHudPeekHandle.classList.remove('dragging');
      try {
        if (e && e.pointerId !== undefined) {
          vHudPeekHandle.releasePointerCapture?.(e.pointerId);
        }
      } catch {}
      if (allowToggle && !dragMoved) {
        toggleFloatingHud();
      }
    };
    vHudPeekHandle.addEventListener('pointerup', (e) => finishPeekDrag(e, { allowToggle: true }));
    vHudPeekHandle.addEventListener('pointercancel', (e) => finishPeekDrag(e, { allowToggle: false }));
    vHudPeekHandle.addEventListener('lostpointercapture', (e) => finishPeekDrag(e, { allowToggle: false }));
    vHudPeekHandle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleFloatingHud();
      }
    });
  }
  if (viewerHudBar) {
    viewerHudBar.addEventListener('mouseenter', showFloatingHud);
    viewerHudBar.addEventListener('mouseleave', scheduleFloatingHudHide);
  }
  if (viewerVideo) {
    viewerVideo.addEventListener('pointerdown', () => {
      if (
        isHudAutoHideActive() &&
        !hudPinned &&
        !qualityPopoverOpen &&
        !keysPopoverOpen &&
        !audioPopoverOpen &&
        !morePopoverOpen &&
        !powerConfirmOpen &&
        viewerHudBar &&
        !viewerHudBar.classList.contains('hud-hidden')
      ) {
        hideFloatingHud();
      }
    });
  }

  if (vHudDisplaySelect) {
    vHudDisplaySelect.onchange = () => {
      if (vHudDisplaySelect.value) {
        hostDisplayModesInfo = null;
        sendReliable({ t: 'display:switch', displayId: vHudDisplaySelect.value });
      }
    };
  }
  if (vHudClipPushBtn) {
    vHudClipPushBtn.onclick = async () => {
      if (!pc) return;
      if (window.airdeskAPI && typeof window.airdeskAPI.viewerReadClipboardImage === 'function') {
        const imgRes = await window.airdeskAPI.viewerReadClipboardImage();
        if (imgRes && imgRes.reason === 'image_too_large') {
          setViewerStatus('本机剪贴板图片超过 8MB 上限，请改用拖拽传文件', true);
          return;
        }
        if (imgRes && imgRes.ok && !imgRes.empty && imgRes.buffer) {
          try {
            const bytes = await sendClipboardImageToHost(imgRes.buffer);
            setViewerStatus(`已推送本机图片剪贴板到远端 (${Math.max(1, Math.round(bytes / 1024))} KB)`);
          } catch (err) {
            setViewerStatus(`推送图片剪贴板失败：${err && err.message ? err.message : err}`, true);
          }
          return;
        }
      }
      const res = await window.airdeskAPI.viewerReadClipboard();
      const text = (res && typeof res.text === 'string') ? res.text : '';
      if (!text) {
        setViewerStatus('本机剪贴板为空');
        return;
      }
      lastAutoSyncedClip = text;
      sendReliable({ t: 'clip:push', text });
      setViewerStatus(`已推送本机剪贴板到远端 (${text.length} 字符)`);
    };
  }
  if (vHudClipPullBtn) {
    vHudClipPullBtn.onclick = () => {
      if (!pc) return;
      sendReliable({ t: 'clip:pull', prefer: 'auto' });
    };
  }
  if (vHudAudioBtn) {
    vHudAudioBtn.onclick = (e) => {
      e.stopPropagation();
      if (vHudAudioPopover) {
        setAudioPopoverOpen(!audioPopoverOpen, { restoreStageFocus: audioPopoverOpen });
      } else {
        audioMuted = !audioMuted;
        if (remoteAudioTrack) remoteAudioTrack.enabled = !audioMuted;
        if (viewerAudio) viewerAudio.muted = audioMuted;
        updateHudUi();
      }
    };
  }
  if (vHudAudioPopover) {
    vHudAudioPopover.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', (e) => {
      if (!audioPopoverOpen) return;
      if (vHudAudioPopover.contains(e.target) || (vHudAudioBtn && vHudAudioBtn.contains(e.target))) {
        return;
      }
      setAudioPopoverOpen(false, { restoreStageFocus: true });
    });
  }
  if (vHudAudioVolSlider) {
    vHudAudioVolSlider.oninput = () => {
      const vol = normalizeLocalAudioVolume(Number(vHudAudioVolSlider.value) / 100);
      if (vol > 0 && audioMuted) {
        audioMuted = false;
      }
      viewerPrefs = { ...viewerPrefs, audioVolume: vol };
      applyLocalAudioVolume(vol);
    };
    vHudAudioVolSlider.onchange = async () => {
      const vol = normalizeLocalAudioVolume(Number(vHudAudioVolSlider.value) / 100);
      viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ audioVolume: vol });
      applyLocalAudioVolume(viewerPrefs.audioVolume);
    };
  }
  if (vHudAudioMuteBtn) {
    vHudAudioMuteBtn.onclick = async () => {
      const curVol = normalizeLocalAudioVolume(viewerPrefs && viewerPrefs.audioVolume);
      if (audioMuted || curVol === 0) {
        audioMuted = false;
        if (curVol === 0) {
          viewerPrefs = await window.airdeskAPI.viewerUpdatePrefs({ audioVolume: 1 });
        }
      } else {
        audioMuted = true;
      }
      applyLocalAudioVolume(viewerPrefs.audioVolume);
    };
  }
  if (vHudPrivacyBtn) {
    vHudPrivacyBtn.onclick = () => {
      if (!reliableDc || reliableDc.readyState !== 'open') return;
      const wantEnable = !(remotePrivacyState && remotePrivacyState.active);
      sendReliable({ t: 'privacy:set', enabled: wantEnable });
      vHudPrivacyBtn.blur();
      if (pc && viewerStage) viewerStage.focus();
    };
  }
  if (vHudPointerLockBtn) {
    vHudPointerLockBtn.onclick = () => {
      toggleViewerPointerLock();
    };
  }
  if (vHudPointerModeBadge) {
    vHudPointerModeBadge.onclick = () => {
      toggleViewerPointerLock();
    };
  }
  if (vHudCursorHintLockBtn) {
    vHudCursorHintLockBtn.onclick = () => {
      toggleViewerPointerLock();
    };
  }
  if (vHudCursorHintDismissBtn) {
    vHudCursorHintDismissBtn.onclick = () => {
      if (cursorStallDetector.getState().stalled) {
        cursorStallDetector.dismiss();
      } else {
        hiddenCursorHint.dismiss();
      }
      syncViewerCursorStyle();
      renderCursorHintBar();
    };
  }
  if (vMachShowLocalCursorCheck) {
    vMachShowLocalCursorCheck.checked = showLocalCursorMode === 'show';
    vMachShowLocalCursorCheck.onchange = () => {
      showLocalCursorMode = vMachShowLocalCursorCheck.checked ? 'show' : 'auto';
      try {
        localStorage.setItem(STORAGE_MACH_LOCAL_CURSOR_KEY, showLocalCursorMode);
      } catch {}
      syncViewerCursorStyle();
    };
  }
  if (vHudPopoutBtn && window.airdeskAPI && window.airdeskAPI.viewerOpenWindow) {
    vHudPopoutBtn.onclick = async () => {
      const ep = activeEndpoint;
      if (!ep) return;
      if (ep.ephemeral || ep.sessionKind === 'ephemeral') {
        setViewerStatus('一次性临时协助不支持热切独立窗口（请在连接前勾选「独立窗口打开」）', true);
        return;
      }
      const spec = buildPopoutSpecFromEndpoint(ep, { mediaMode: 'av' });
      if (!spec) return;
      disconnectViewer('已切换至独立远程窗口');
      await window.airdeskAPI.viewerOpenWindow(spec);
    };
  }
  if (vHudFullscreenBtn) {
    vHudFullscreenBtn.onclick = () => {
      if (!viewerStage) return;
      if (document.fullscreenElement === viewerStage) {
        document.exitFullscreen().catch(() => {});
      } else {
        viewerStage.requestFullscreen?.().catch(() => {});
      }
    };
  }

  const handleUpgradeAvAction = async () => {
    const ep = activeEndpoint;
    const wantPopout =
      !IS_POPOUT_WINDOW &&
      Boolean(vPopoutModeCheck && vPopoutModeCheck.checked) &&
      Boolean(window.airdeskAPI && window.airdeskAPI.viewerOpenWindow);
    if (wantPopout && ep) {
      if (ep.ephemeral || ep.sessionKind === 'ephemeral') {
        setViewerStatus('一次性临时协助不支持跨窗重连，已在主窗口原地开启画面');
      } else {
        const spec = buildPopoutSpecFromEndpoint(ep, { mediaMode: 'av' });
        if (spec) {
          disconnectViewer('已迁出至独立远程窗口开启画面');
          await window.airdeskAPI.viewerOpenWindow(spec);
          return;
        }
      }
    }
    await upgradeDataOnlyToAv();
  };

  const handleDowngradeDataAction = () => {
    if (typeof closeAllHudPopovers === 'function') closeAllHudPopovers();
    downgradeAvToDataOnly().catch(() => {});
  };

  if (vBtnUpgradeAv) {
    vBtnUpgradeAv.onclick = () => {
      handleUpgradeAvAction().catch(() => {});
    };
  }
  if (vBtnDowngradeData) {
    vBtnDowngradeData.onclick = handleDowngradeDataAction;
  }
  if (vHudDowngradeDataBtn) {
    vHudDowngradeDataBtn.onclick = handleDowngradeDataAction;
  }
  if (vHudDowngradeMoreBtn) {
    vHudDowngradeMoreBtn.onclick = handleDowngradeDataAction;
  }
  if (vStageUpgradeAvBtn) {
    vStageUpgradeAvBtn.onclick = () => {
      upgradeDataOnlyToAv().catch(() => {});
    };
  }
  if (vStageDisconnectBtn) {
    vStageDisconnectBtn.onclick = () => {
      disconnectViewer('已手动断开连接');
    };
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onViewerMcpRpcCall === 'function') {
    window.airdeskAPI.onViewerMcpRpcCall(async (req) => {
      const callId = req && typeof req.callId === 'string' ? req.callId : '';
      if (!callId) return;
      if (!isViewerAgentTransportOpen()) {
        await window.airdeskAPI.viewerMcpRpcReply({
          callId,
          ok: false,
          error: { code: 'BRIDGE_NOT_READY', message: 'Remote agent-rpc channel is not open' },
        });
        return;
      }
      if (activeAgentBridgeMode === 'off') {
        await window.airdeskAPI.viewerMcpRpcReply({
          callId,
          ok: false,
          error: { code: 'AGENT_DISABLED', message: 'Host has not enabled AI Agent Bridge for this session' },
        });
        return;
      }
      try {
        const mcpTimeoutMs = activeAgentBridgeMode === 'confirm' ? 165000 : 140000;
        const result = await viewerAgentRpc.sendRequest(
          req.tool,
          req.args && typeof req.args === 'object' ? req.args : {},
          { timeoutMs: mcpTimeoutMs }
        );
        await window.airdeskAPI.viewerMcpRpcReply({ callId, ok: true, result });
      } catch (err) {
        await window.airdeskAPI.viewerMcpRpcReply({
          callId,
          ok: false,
          error: {
            code: (err && err.code) || 'REMOTE_ERROR',
            message: (err && err.message) || String(err || 'Remote call failed'),
          },
        });
      }
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onViewerMcpStatus === 'function') {
    window.airdeskAPI.onViewerMcpStatus((info) => renderMcpStatus(info));
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.viewerMcpGetInfo === 'function') {
    window.airdeskAPI.viewerMcpGetInfo().then((info) => renderMcpStatus(info)).catch(() => {});
  }
  if (vBtnMcpToggle && window.airdeskAPI && typeof window.airdeskAPI.viewerMcpToggle === 'function') {
    vBtnMcpToggle.onclick = async () => {
      const nextEnable = !(latestMcpInfo && latestMcpInfo.running);
      try {
        const info = await window.airdeskAPI.viewerMcpToggle(nextEnable);
        renderMcpStatus(info);
        setViewerStatus(nextEnable ? `本地 MCP 服务已启动 (${info.url})` : '本地 MCP 服务已停止');
      } catch (err) {
        setViewerStatus('切换本地 MCP 服务失败：' + (err && err.message ? err.message : err), true);
      }
    };
  }
  if (vBtnMcpRotate && window.airdeskAPI && typeof window.airdeskAPI.viewerMcpRotateToken === 'function') {
    vBtnMcpRotate.onclick = async () => {
      try {
        const info = await window.airdeskAPI.viewerMcpRotateToken();
        renderMcpStatus(info);
        setViewerStatus('已轮换本地 MCP Bearer Token（旧客户端需更新配置）');
      } catch (err) {
        setViewerStatus('轮换 Token 失败：' + (err && err.message ? err.message : err), true);
      }
    };
  }
  if (vBtnCopyMcpHttp && window.airdeskAPI && typeof window.airdeskAPI.viewerWriteClipboard === 'function') {
    vBtnCopyMcpHttp.onclick = async () => {
      if (!latestMcpInfo || !latestMcpInfo.httpConfigJson) return;
      await window.airdeskAPI.viewerWriteClipboard(latestMcpInfo.httpConfigJson);
      setViewerStatus('已复制 Streamable HTTP MCP 配置 JSON（适用于 Cursor / Claude Code）');
    };
  }
  if (vBtnCopyMcpStdio && window.airdeskAPI && typeof window.airdeskAPI.viewerWriteClipboard === 'function') {
    vBtnCopyMcpStdio.onclick = async () => {
      if (!latestMcpInfo || !latestMcpInfo.stdioConfigJson) return;
      await window.airdeskAPI.viewerWriteClipboard(latestMcpInfo.stdioConfigJson);
      setViewerStatus('已复制 stdio MCP 配置 JSON（适用于 Claude Desktop / 通用 stdio 客户端）');
    };
  }

  // Dual-mode engine switcher & Mach controls wiring
  engineModeSwitcherCtrl = initEngineModeSwitcher({
    onRequestSwitch: (targetMode) => requestSessionEngineSwitch(targetMode, false),
  });
  syncMachControlsUi();
  if (vMachFpsSelect) {
    vMachFpsSelect.onchange = () => {
      const nextFps = Number(vMachFpsSelect.value);
      if ([60, 90, 120].includes(nextFps)) {
        machPrefs.fps = nextFps;
        saveMachPrefs();
        syncMachControlsUi();
        if (activeEngineMode === ENGINE_MODES.MACH && reliableDc && reliableDc.readyState === 'open') {
          sendCurrentPolicy();
        }
      }
    };
  }
  if (vMachBitrateSelect) {
    vMachBitrateSelect.onchange = () => {
      const nextKbps = Number(vMachBitrateSelect.value);
      if ([20000, 40000, 60000, 80000, 100000].includes(nextKbps)) {
        machPrefs.maxBitrateKbps = nextKbps;
        saveMachPrefs();
        syncMachControlsUi();
        if (activeEngineMode === ENGINE_MODES.MACH && reliableDc && reliableDc.readyState === 'open') {
          sendCurrentPolicy();
        }
      }
    };
  }
  if (vMachCodecSelect) {
    vMachCodecSelect.onchange = () => {
      const nextCodec = String(vMachCodecSelect.value || 'auto');
      if (['auto', 'hevc', 'h264', 'av1'].includes(nextCodec)) {
        machPrefs.codecPreference = nextCodec;
        saveMachPrefs();
        syncMachControlsUi();
        resolveViewerCodecPreference();
        if (activeEngineMode === ENGINE_MODES.MACH && ws && ws.readyState === WebSocket.OPEN && pc) {
          requestSessionEngineSwitch(ENGINE_MODES.MACH, true);
        }
      }
    };
  }
  if (vMachPipelineSelect) {
    vMachPipelineSelect.onchange = () => {
      const nextPipe = String(vMachPipelineSelect.value || 'auto');
      if (['auto', 'webrtc_only'].includes(nextPipe)) {
        machPrefs.pipelinePreference = nextPipe;
        saveMachPrefs();
        syncMachControlsUi();
        if (nextPipe === 'webrtc_only' && machNativeActive) {
          deactivateMachNativePipeline('user_webrtc_only', true);
        } else if (activeEngineMode === ENGINE_MODES.MACH && ws && ws.readyState === WebSocket.OPEN && pc) {
          requestSessionEngineSwitch(ENGINE_MODES.MACH, true);
        }
      }
    };
  }
  if (vMachChromaSelect) {
    vMachChromaSelect.onchange = () => {
      const nextChroma = String(vMachChromaSelect.value || 'auto');
      if (['auto', '444', '420'].includes(nextChroma)) {
        machPrefs.chromaPreference = nextChroma;
        saveMachPrefs();
        syncMachControlsUi();
        if (activeEngineMode === ENGINE_MODES.MACH && ws && ws.readyState === WebSocket.OPEN && pc) {
          requestSessionEngineSwitch(ENGINE_MODES.MACH, true);
        }
      }
    };
  }
  if (vMachScalePolicySelect) {
    vMachScalePolicySelect.onchange = () => {
      const nextPolicy = String(vMachScalePolicySelect.value || 'auto');
      if (['auto', 'native'].includes(nextPolicy)) {
        machPrefs.scalePolicy = nextPolicy;
        saveMachPrefs();
        syncMachControlsUi();
        if (activeEngineMode === ENGINE_MODES.MACH && reliableDc && reliableDc.readyState === 'open') {
          sendCurrentPolicy();
        }
      }
    };
  }
  if (vMachCasLevelSelect) {
    vMachCasLevelSelect.onchange = () => {
      const nextLevel = String(vMachCasLevelSelect.value || 'auto');
      if (['auto', 'text', 'standard', 'off'].includes(nextLevel)) {
        machPrefs.casLevel = nextLevel;
        saveMachPrefs();
        syncMachControlsUi();
        const dim = getActiveVideoDimensions();
        if (dim.width > 0 && dim.height > 0) {
          syncMachCasSharpness(dim.width, dim.height);
        }
      }
    };
  }
  if (vMachGuardContinueBtn) {
    vMachGuardContinueBtn.onclick = () => {
      machTrafficGuardDismissed = true;
      hideMachTrafficGuard();
    };
  }
  if (vMachGuardCap20Btn) {
    vMachGuardCap20Btn.onclick = () => {
      machTrafficGuardDismissed = true;
      machPrefs.maxBitrateKbps = 20000;
      saveMachPrefs();
      syncMachControlsUi();
      hideMachTrafficGuard();
      if (activeEngineMode === ENGINE_MODES.MACH && reliableDc && reliableDc.readyState === 'open') {
        sendCurrentPolicy();
      }
      setViewerStatus('已切换至 音爆 · Mach 限流档（20 Mbps）');
    };
  }
  if (vMachGuardCruiseBtn) {
    vMachGuardCruiseBtn.onclick = () => {
      machTrafficGuardDismissed = true;
      hideMachTrafficGuard();
      requestSessionEngineSwitch(ENGINE_MODES.CRUISE, true);
    };
  }

  if (IS_POPOUT_WINDOW) {
    document.body.classList.add('viewer-popout-mode');
    if (viewerStageCard) viewerStageCard.style.display = 'flex';
    popoutConnectRunner = (spec) => {
      if (!spec || typeof spec !== 'object') return;
      connectMode = spec.mode === 'relay' ? 'relay' : 'direct';
      updateModeUi();
      if (vHostIpInput && spec.ip) vHostIpInput.value = String(spec.ip);
      if (vHostPortInput && spec.port) vHostPortInput.value = String(spec.port);
      if (vRelayUrlInput && spec.relayUrl) vRelayUrlInput.value = String(spec.relayUrl);
      if (vHostIdInput && spec.hostId) vHostIdInput.value = String(spec.hostId);
      if (vAuthModeSelect && spec.authChoice) vAuthModeSelect.value = String(spec.authChoice);
      updateAuthUi();
      if (vPinInput && spec.pinCode) vPinInput.value = String(spec.pinCode);
      if (vPasswordInput && spec.password) vPasswordInput.value = String(spec.password);
      if (vDataOnlyCheck) {
        vDataOnlyCheck.checked = spec.mediaMode === 'data_only';
      }
      showFloatingHud();
      startViewerConnect({ inlineOnly: true })
        .then(() => scheduleFloatingHudHide())
        .catch((e) => setViewerStatus(e.message, true));
    };
    popoutReady = true;
    if (pendingPopoutSpec) {
      const queuedSpec = pendingPopoutSpec;
      pendingPopoutSpec = null;
      popoutConnectRunner(queuedSpec);
    }
    window.addEventListener('beforeunload', () => {
      disconnectViewer('已关闭独立远程窗口');
    });
  }
}

// Cold-start IPC race guard: main sends airdesk:viewer-popout-connect on
// did-finish-load, which can fire while initViewer() is awaiting viewerGetState().
// Register synchronously at module load so the initial spec is buffered and
// consumed as soon as initViewer() finishes wiring the popout window.
let popoutReady = false;
let pendingPopoutSpec = null;
let popoutConnectRunner = null;
if (IS_POPOUT_WINDOW && window.airdeskAPI && typeof window.airdeskAPI.onViewerPopoutConnect === 'function') {
  window.airdeskAPI.onViewerPopoutConnect((spec) => {
    if (!spec || typeof spec !== 'object') return;
    if (popoutReady && typeof popoutConnectRunner === 'function') {
      popoutConnectRunner(spec);
    } else {
      pendingPopoutSpec = spec;
    }
  });
}

// Wired synchronously at module load, NOT inside initViewer(): initViewer awaits
// viewerGetState() first, and anything typed during that window would be lost
// because no listener existed yet.
applyEngineModeToDocument(readStoredEngineMode());
wireConnectFormPersistence();

initViewer();
