// AirDesk Unified Electron Renderer Host
// Consumes hardened window.airdeskAPI via sandboxed contextBridge (electron/preload.cjs).

import {
  isLanLikeConnection as checkLanLikeConnection,
  computeTieredVideoBitrates as calcTieredBitrates,
  resolveEffectiveChannel,
  resolvePolicyBitrateCapKbps,
  resolveEffectiveLanNoStun,
  resolveChannelIceServers,
  sortPreferredVideoCodecs,
  boostVideoSdpBitrate,
  enhanceAudioOpusSdp,
  sdpPrefersHevc,
  ensurePlayoutDelayExtInSdp,
  parseIceServerInput,
  hasTurnServerInIceList,
  shouldDropIceCandidate,
  isOverlayAddress,
  isWanCandidatePath,
} from './modules/sdp-codec.mjs';
import { clampScaleDownBy, createAbrController } from './modules/abr-controller.mjs';
import { createClipboardSyncController } from './modules/clipboard-sync.mjs';
import { createMediaCaptureManager } from './modules/media-capture.mjs';
import { negotiateMachPipeline } from './engines/mach/mach-negotiator.mjs';
import {
  createMachHostPipeline,
  createMachRttSourceTracker,
  resolveInitialScaleTier,
} from './engines/mach/mach-host-pipeline.mjs';
import { createFileTransferManager, formatFileBytes } from './modules/file-transfer.mjs';
import {
  createSignalingClient,
  probeRelayHealth,
  fetchRelayIceServers,
  probeTurnRelayReachability,
  formatRelayProbeFeedback,
  isNonTransientSignalingError,
} from './modules/signaling-client.mjs';
import { createAgentWssE2eeChannel } from './modules/agent-wss-e2ee.mjs';
import {
  encodeRelayShareToken,
  decodeRelayShareToken,
  normalizeSignalingWsUrl,
} from './modules/viewer-protocol.mjs';
import {
  AGENT_RPC_DC_LABEL,
  canRenegotiateInPlace,
  createAgentRpcTransport,
  hasVideoMediaInSdp,
  hasActiveVideoMediaInSdp,
  normalizeAgentBridgeMode,
} from './modules/agent-rpc.mjs';
import {
  ENGINE_MODES,
  clampRefreshFps,
  createStreamEngine,
  normalizeEngineMode,
} from './engines/engine-contract.mjs';
import {
  probeHostHardwareVideoEncoders,
  evaluateCruiseHevcOverload,
} from './engines/cruise/codec-capability-probe.mjs';
import { readStoredEngineMode } from './modules/mode-switcher-ui.mjs';

const signalingModeSelect = document.getElementById('signalingMode');
const serverInput = document.getElementById('serverUrl');
const displaySelect = document.getElementById('displaySelect');
const resolutionSelect = document.getElementById('resolutionSelect');
const framerateSelect = document.getElementById('framerateSelect');
const contentHintSelect = document.getElementById('contentHintSelect');
const codecSelect = document.getElementById('codecSelect');
const lanNoStunCheckbox = document.getElementById('lanNoStun');
const allowVirtualNetCheckbox = document.getElementById('allowVirtualNet');
const enableVkbCheckbox = document.getElementById('enableVkb');
const enableAudioCheckbox = document.getElementById('enableAudio');
const virtualAudioToggleWrap = document.getElementById('virtualAudioToggleWrap');
const muteHostVirtualAudioCheckbox = document.getElementById('muteHostVirtualAudio');
const virtualAudioToggleLabel = document.getElementById('virtualAudioToggleLabel');
const enableIdleFpsSaverCheckbox = document.getElementById('enableIdleFpsSaver');
const enableStaticFrameBoostCheckbox = document.getElementById('enableStaticFrameBoost');
const enableAutoClipboardCheckbox = document.getElementById('enableAutoClipboard');
const customStunInput = document.getElementById('customStunUrl');
const relayAccessKeyField = document.getElementById('relayAccessKeyField');
const relayAccessKeyInput = document.getElementById('relayAccessKey');
const btnTestRelayHealth = document.getElementById('btnTestRelayHealth');
const hostRelayShareRow = document.getElementById('hostRelayShareRow');
const btnCopyViewerShareToken = document.getElementById('btnCopyViewerShareToken');
const btnCopyHostShareToken = document.getElementById('btnCopyHostShareToken');
const btnImportHostShareToken = document.getElementById('btnImportHostShareToken');
const hostManualTokenRow = document.getElementById('hostManualTokenRow');
const hostManualTokenInput = document.getElementById('hostManualTokenInput');
const btnApplyHostManualToken = document.getElementById('btnApplyHostManualToken');
const btnCancelHostManualToken = document.getElementById('btnCancelHostManualToken');
const relayProbeHint = document.getElementById('relayProbeHint');
const enableAutoStartCheckbox = document.getElementById('enableAutoStart');
const enableAutoHostOnStartCheckbox = document.getElementById('enableAutoHostOnStart');
const trustTtlSelect = document.getElementById('trustTtlSelect');
const agentBridgeModeSelect = document.getElementById('agentBridgeModeSelect');
const agentPresetSelect = document.getElementById('agentPresetSelect');
const btnApplyAgentPreset = document.getElementById('btnApplyAgentPreset');
const agentAllowedRootsInput = document.getElementById('agentAllowedRootsInput');
const btnSaveAgentRoots = document.getElementById('btnSaveAgentRoots');
const agentCmdAllowlistInput = document.getElementById('agentCmdAllowlistInput');
const btnSaveAgentCmdAllowlist = document.getElementById('btnSaveAgentCmdAllowlist');
const agentAutoPauseOnOverrideCheck = document.getElementById('agentAutoPauseOnOverrideCheck');
const btnKillAgentJobs = document.getElementById('btnKillAgentJobs');
const agentStatusBadge = document.getElementById('agentStatusBadge');
const agentProgressBar = document.getElementById('agentProgressBar');
const agentProgressDot = document.getElementById('agentProgressDot');
const agentProgressText = document.getElementById('agentProgressText');
const btnAgentPauseToggle = document.getElementById('btnAgentPauseToggle');
const btnAgentProgressStop = document.getElementById('btnAgentProgressStop');
const agentAuditCountBadge = document.getElementById('agentAuditCountBadge');
const agentAuditList = document.getElementById('agentAuditList');
const btnKillAgentBridge = document.getElementById('btnKillAgentBridge');
const managedRelayBadge = document.getElementById('managedRelayBadge');
const managedRelayPortInput = document.getElementById('managedRelayPortInput');
const btnStartManagedRelay = document.getElementById('btnStartManagedRelay');
const btnStopManagedRelay = document.getElementById('btnStopManagedRelay');
const btnApplyManagedRelayUrl = document.getElementById('btnApplyManagedRelayUrl');
const tailscaleFunnelPortSelect = document.getElementById('tailscaleFunnelPortSelect');
const btnCheckTailscaleFunnel = document.getElementById('btnCheckTailscaleFunnel');
const btnEnableTailscaleFunnel = document.getElementById('btnEnableTailscaleFunnel');
const btnDisableTailscaleFunnel = document.getElementById('btnDisableTailscaleFunnel');
const managedRelayCfKeyIdInput = document.getElementById('managedRelayCfKeyIdInput');
const managedRelayCfApiTokenInput = document.getElementById('managedRelayCfApiTokenInput');
const btnSaveManagedRelayTurn = document.getElementById('btnSaveManagedRelayTurn');
const btnClearManagedRelayTurn = document.getElementById('btnClearManagedRelayTurn');
const managedRelayStatusText = document.getElementById('managedRelayStatusText');
const btnStart = document.getElementById('btnStart');
const btnStop = document.getElementById('btnStop');
const btnToggleCtrl = document.getElementById('btnToggleCtrl');
const btnTogglePrivacyCurtain = document.getElementById('btnTogglePrivacyCurtain');
const allowRemotePrivacyCurtainCheckbox = document.getElementById('allowRemotePrivacyCurtain');
const allowRemoteLockCheckbox = document.getElementById('allowRemoteLock');
const allowRemotePowerCheckbox = document.getElementById('allowRemotePower');
const livePillEl = document.getElementById('livePill');
const firewallBadgeEl = document.getElementById('firewallBadge');
const btnFixFirewall = document.getElementById('btnFixFirewall');
const btnUsbDirect = document.getElementById('btnUsbDirect');
const btnUsbTether = document.getElementById('btnUsbTether');
const usbDirectHintEl = document.getElementById('usbDirectHint');
const pairCodeEl = document.getElementById('pairCode');
const btnCopyCode = document.getElementById('btnCopyCode');
const hostIdTextEl = document.getElementById('hostIdText');
const btnCopyHostId = document.getElementById('btnCopyHostId');
const unattendedPwBadgeEl = document.getElementById('unattendedPwBadge');
const unattendedPwInput = document.getElementById('unattendedPwInput');
const btnToggleUnattendedPwVis = document.getElementById('btnToggleUnattendedPwVis');
const btnSetUnattendedPw = document.getElementById('btnSetUnattendedPw');
const btnClearUnattendedPw = document.getElementById('btnClearUnattendedPw');
const qrImg = document.getElementById('qrImg');
const qrPlaceholder = document.getElementById('qrPlaceholder');
const qrLinkText = document.getElementById('qrLinkText');
const tailscaleLinkRow = document.getElementById('tailscaleLinkRow');
const tailscaleLinkText = document.getElementById('tailscaleLinkText');
const btnCopyTailscale = document.getElementById('btnCopyTailscale');
const btnToggleQrMode = document.getElementById('btnToggleQrMode');
const dualLanRow = document.getElementById('dualLanRow');
const dualLanInfoText = document.getElementById('dualLanInfoText');
const btnCopyDualLanCode = document.getElementById('btnCopyDualLanCode');
const enableLocalLanAlongsideRelayCheckbox = document.getElementById('enableLocalLanAlongsideRelay');
const dualLanToggleWrap = document.getElementById('dualLanToggleWrap');
const statusEl = document.getElementById('status');
const rtcStatsEl = document.getElementById('rtcStats');
const netInfoEl = document.getElementById('netInfo');
const overrideNoticeEl = document.getElementById('overrideNotice');
const approvalCard = document.getElementById('approvalCard');
const approvalDesc = document.getElementById('approvalDesc');
const agentConfirmCard = document.getElementById('agentConfirmCard');
const agentConfirmCountdown = document.getElementById('agentConfirmCountdown');
const agentConfirmMeta = document.getElementById('agentConfirmMeta');
const agentConfirmRiskBanner = document.getElementById('agentConfirmRiskBanner');
const agentConfirmTarget = document.getElementById('agentConfirmTarget');
const agentConfirmDiff = document.getElementById('agentConfirmDiff');
const btnAgentConfirmAllow = document.getElementById('btnAgentConfirmAllow');
const btnAgentConfirmDeny = document.getElementById('btnAgentConfirmDeny');
const btnAgentConfirmKill = document.getElementById('btnAgentConfirmKill');
const trustedDevicesListEl = document.getElementById('trustedDevicesList');
const btnRefreshTrusted = document.getElementById('btnRefreshTrusted');
const btnRevokeAllTokens = document.getElementById('btnRevokeAllTokens');
const hotkeyListEl = document.getElementById('hotkeyList');
const btnSendFiles = document.getElementById('btnSendFiles');
const btnOpenDownloads = document.getElementById('btnOpenDownloads');
const fileSendInput = document.getElementById('fileSendInput');
const fileDropZone = document.getElementById('fileDropZone');
const fileTransferStatusEl = document.getElementById('fileTransferStatus');
const fileProgressWrapEl = document.getElementById('fileProgressWrap');
const fileProgressBarEl = document.getElementById('fileProgressBar');
const fileTransferLogEl = document.getElementById('fileTransferLog');
const serviceStatusBadgeEl = document.getElementById('serviceStatusBadge');
const serviceStatusNoteEl = document.getElementById('serviceStatusNote');
const btnInstallService = document.getElementById('btnInstallService');
const btnUninstallService = document.getElementById('btnUninstallService');
const btnRefreshService = document.getElementById('btnRefreshService');

const STORAGE_SERVER_KEY = 'airdesk_host_signaling_url';
const STORAGE_MODE_KEY = 'airdesk_host_signaling_mode';
const STORAGE_VKB_KEY = 'airdesk_host_vkb_enabled';
const STORAGE_AUDIO_KEY = 'airdesk_host_audio_enabled';
const STORAGE_VIRTUAL_AUDIO_KEY = 'airdesk_host_virtual_audio_mute';
const STORAGE_FPS_KEY = 'airdesk_host_framerate';
const STORAGE_RES_KEY = 'airdesk_host_resolution';
const STORAGE_HINT_KEY = 'airdesk_host_content_hint';
const STORAGE_CODEC_KEY = 'airdesk_host_codec_pref';
const STORAGE_IDLE_FPS_KEY = 'airdesk_host_idle_fps_saver';
const STORAGE_AUTO_CLIP_KEY = 'airdesk_host_auto_clipboard';
const STORAGE_VNET_KEY = 'airdesk_host_allow_vnet';
const STORAGE_ICE_KEY = 'airdesk_host_custom_ice';
const STORAGE_RELAY_KEY = 'airdesk_host_relay_key';

// Steady 30fps by default for integrated GPUs; users with discrete GPUs can switch to 60fps in UI.
function captureMaxFps() {
  return framerateSelect && framerateSelect.value === '60' ? 60 : 30;
}

function getEffectiveCaptureMaxFps() {
  if (
    typeof activeSessionEngine !== 'undefined' &&
    activeSessionEngine &&
    activeSessionEngine.mode === ENGINE_MODES.MACH
  ) {
    const hz = getActiveDisplayRefreshRateHz();
    const target = Number(activeSessionTargetFps) > 0 ? Number(activeSessionTargetFps) : hz;
    return clampRefreshFps(target, hz).effectiveFps;
  }
  return captureMaxFps();
}

function getEffectiveChannel() {
  return resolveEffectiveChannel({
    activeSignalingChannel,
    signalingMode: signalingModeSelect ? signalingModeSelect.value : 'local',
  });
}

function getEffectiveLanNoStun() {
  return resolveEffectiveLanNoStun({
    activeSignalingChannel,
    signalingMode: signalingModeSelect ? signalingModeSelect.value : 'local',
    lanNoStun: Boolean(lanNoStunCheckbox && lanNoStunCheckbox.checked),
    activePeerIsOverlay,
  });
}

function isLanLikeConnection() {
  return checkLanLikeConnection({
    isRelay: getEffectiveChannel() === 'relay',
    lanNoStun: getEffectiveLanNoStun(),
    activePeerIsOverlay,
  });
}

function computeTieredVideoBitrates() {
  if (typeof activeSessionEngine !== 'undefined' && activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH) {
    return activeSessionEngine.resolveBitrateEnvelope({
      requestedMaxKbps: activeTargetBitrateKbps >= 20000 ? activeTargetBitrateKbps : 60000,
      relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
      isOverlay: activePeerIsOverlay,
      isWanPath: Boolean(activePeerIsOverlay || activeSignalingChannel === 'relay'),
    });
  }
  const isRelay = getEffectiveChannel() === 'relay';
  const fps = captureMaxFps();
  const resolution = (resolutionSelect && resolutionSelect.value) || '1080p';
  if (typeof activeSessionEngine !== 'undefined' && activeSessionEngine && typeof activeSessionEngine.resolveBitrateEnvelope === 'function') {
    return activeSessionEngine.resolveBitrateEnvelope({
      isRelay,
      isOverlay: activePeerIsOverlay,
      lanNoStun: getEffectiveLanNoStun(),
      fps,
      resolution,
      activeSignalingChannel,
      signalingMode: signalingModeSelect ? signalingModeSelect.value : 'local',
      relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
    });
  }
  return calcTieredBitrates({
    isRelay,
    lanNoStun: getEffectiveLanNoStun(),
    activePeerIsOverlay,
    fps,
    resolution,
  });
}

const defaultBitrateKbps = () => computeTieredVideoBitrates().maxKbps;

let relayWs = null;
let localWs = null;
let activeSignalingChannel = null; // 'lan' | 'relay' | null
let activeSignalingWs = null;
let pendingApprovalChannel = null;
let activeSessionEphemeral = false;
let activeSessionMediaMode = 'av'; // 'av' | 'data_only'
let currentHostAgentBridgeMode = 'off';
let activeRemoteDeviceLabel = 'remote';
let activeSessionCapabilities = { fileTransfer: true, clipboardSync: true, agentBridge: 'off', agentWssFallback: false };
let agentDc = null;
let hostAgentWssE2ee = null;
let activeMobileAgentHello = null;
let hostMobileMcpInfo = null;
let relayFatalErrorMsg = '';
let lastAgentActiveExecs = 0;
let lastAgentRunningJobs = 0;
let lastAgentPendingApprovals = 0;
let lastAgentPausedState = false;

function renderAgentStatusBadge(st, { preserveCounts = false } = {}) {
  const mode = (st && st.mode) || currentHostAgentBridgeMode || 'off';
  const running = preserveCounts ? lastAgentRunningJobs : ((st && st.runningJobs) || 0);
  const active = preserveCounts ? lastAgentActiveExecs : ((st && st.activeExecs) || 0);
  const pendingApprovals = preserveCounts
    ? lastAgentPendingApprovals
    : ((st && st.pendingApprovals) || 0);
  const paused = preserveCounts ? lastAgentPausedState : Boolean(st && st.paused);
  if (!preserveCounts) {
    lastAgentActiveExecs = active;
    lastAgentRunningJobs = running;
    lastAgentPendingApprovals = pendingApprovals;
    lastAgentPausedState = paused;
  }
  if (agentStatusBadge) {
    const label = paused
      ? 'AI 已暂停（键鼠接管）'
      : running > 0 || active > 0
        ? `执行中 (${running} 后台 / ${active} 命令)`
        : mode === 'full'
          ? '完整执行已开'
          : mode === 'confirm'
            ? '交互审批已开'
            : mode === 'readonly'
              ? '只读模式已开'
              : '已关闭';
    agentStatusBadge.className =
      'pill ' + (paused ? 'warn' : running > 0 || active > 0 ? 'live' : mode !== 'off' ? 'waiting' : '');
    agentStatusBadge.innerHTML = `<span class="pill-dot"></span><span>${label}</span>`;
  }
  if (agentProgressBar) {
    const activeTools = Array.isArray(st && st.activeTools) ? st.activeTools : [];
    const jobSummaries = Array.isArray(st && st.runningJobSummaries) ? st.runningJobSummaries : [];
    const visible = paused || running > 0 || active > 0 || activeTools.length > 0;
    agentProgressBar.style.display = visible ? 'flex' : 'none';
    agentProgressBar.classList.toggle('is-paused', paused);
    if (agentProgressDot) {
      agentProgressDot.style.background = paused ? 'var(--warn)' : 'var(--emerald)';
    }
    if (agentProgressText) {
      if (paused) {
        agentProgressText.textContent =
          st && st.pauseReason === 'physical_mouse_override'
            ? '检测到本机实体鼠标操作，已自动暂停 AI 写入与新命令（点击右侧恢复）'
            : 'AI 执行已暂停（新写入与 Shell 命令已拦截，点击右侧恢复）';
      } else {
        const curTool = activeTools[0]
          ? `${activeTools[0].tool}${activeTools[0].target ? ': ' + activeTools[0].target : ''}`
          : jobSummaries[0]
            ? `后台任务: ${jobSummaries[0].command}`
            : '';
        agentProgressText.textContent = `AI 正在执行（${active} 实时 / ${running} 后台）${curTool ? ' · ' + curTool : ''}`;
      }
    }
    if (btnAgentPauseToggle) {
      btnAgentPauseToggle.textContent = paused ? '恢复 AI 执行' : '暂停 AI / 接管';
    }
  }
  syncCapabilityStrip({ agentState: { mode, running, active } });
}

function renderHostMobileMcpUi(info) {
  hostMobileMcpInfo = info || null;
  const badge = document.getElementById('hMobileMcpStatusBadge');
  const toggleBtn = document.getElementById('hBtnMobileMcpToggle');
  const rotateBtn = document.getElementById('hBtnMobileMcpRotate');
  const copyHttpBtn = document.getElementById('hBtnCopyMobileMcpHttp');
  const copyStdioBtn = document.getElementById('hBtnCopyMobileMcpStdio');
  const infoLine = document.getElementById('hMobileMcpInfoLine');
  const running = Boolean(info && info.running);
  const bridge = info && info.activeBridge ? info.activeBridge : null;

  if (toggleBtn) toggleBtn.textContent = running ? '停止手机 MCP' : '启动手机 MCP';
  if (rotateBtn) rotateBtn.disabled = !running;
  if (copyHttpBtn) copyHttpBtn.disabled = !running || !info.httpConfigJson;
  if (copyStdioBtn) copyStdioBtn.disabled = !running || !info.stdioConfigJson;

  if (badge) {
    badge.className = 'pill';
    let label = '未启动';
    if (running && bridge && bridge.mode !== 'off') {
      // P2-9: Use existing .live pill class (theme.css defines waiting/live/warn/err).
      badge.classList.add(bridge.paused ? 'warn' : 'live');
      const modeLabel =
        bridge.mode === 'full' ? '全权' : bridge.mode === 'confirm' ? '审批' : '只读';
      label = bridge.paused
        ? `已暂停 · ${bridge.hostLabel || 'Android'}`
        : `就绪 (${modeLabel}) · :${info.port}`;
    } else if (running) {
      badge.classList.add('warn');
      label = `待机 :${info.port}`;
    }
    // P2-9: Avoid innerHTML with remote hostLabel to prevent HTML/CSS injection.
    const dot = document.createElement('span');
    dot.className = 'pill-dot';
    const textSpan = document.createElement('span');
    textSpan.textContent = label;
    badge.replaceChildren(dot, textSpan);
  }

  if (infoLine) {
    if (!running) {
      infoLine.textContent =
        '启动后本机 Cursor / Claude / Antigravity 可在 127.0.0.1:47831 通过当前已连接的 Android 加密通道反向操控手机（与 47830 桌面 MCP 物理隔离；手机端默认关闭，需在 Android 设置页手动开启）。';
    } else if (bridge && bridge.mode !== 'off') {
      const tiers = bridge.tiers || {};
      const tierFlags = [
        tiers.appSandbox !== false ? 'Tier1沙盒' : '',
        tiers.accessibility ? 'Tier2无障碍' : '',
        tiers.screenCapture ? '截屏' : '',
      ]
        .filter(Boolean)
        .join(' / ');
      infoLine.textContent =
        `监听 ${info.url} · 已连接手机「${bridge.hostLabel || 'Android'}」` +
        `（模式: ${bridge.mode}${bridge.paused ? ' · 已暂停' : ''}${tierFlags ? ' · ' + tierFlags : ''}）` +
        ` · 活跃 AI 会话 ${info.activeSessions || 0}`;
    } else {
      infoLine.textContent =
        `监听 ${info.url}（Bearer Token 已启用）· 等待已连接 Android 设备在设置页开启「反向 AI 通道 (Mobile MCP)」。`;
    }
  }
}

function syncMobileAgentBridgeRegistration() {
  if (!window.airdeskAPI) return;
  const hello = activeMobileAgentHello;
  const mode = hello ? normalizeAgentBridgeMode(hello.bridgeMode || hello.mode, activeSessionEphemeral) : 'off';
  if (
    hello &&
    hello.direction === 'host_to_client' &&
    hello.executorPlatform === 'android' &&
    mode !== 'off' &&
    hostAgentRpc.isOpen()
  ) {
    if (typeof window.airdeskAPI.mobileMcpRegisterBridge === 'function') {
      window.airdeskAPI
        .mobileMcpRegisterBridge({
          hostLabel: hello.deviceLabel || activeRemoteDeviceLabel || 'Android',
          mode,
          mediaMode: activeSessionMediaMode,
          tiers: hello.tiers && typeof hello.tiers === 'object' ? hello.tiers : {},
          paused: Boolean(hello.paused),
        })
        .then((info) => renderHostMobileMcpUi(info))
        .catch(() => {});
    }
  } else if (typeof window.airdeskAPI.mobileMcpUnregisterBridge === 'function') {
    window.airdeskAPI
      .mobileMcpUnregisterBridge()
      .then((info) => renderHostMobileMcpUi(info))
      .catch(() => {});
  }
}

function clearMobileAgentBridge() {
  activeMobileAgentHello = null;
  if (window.airdeskAPI && typeof window.airdeskAPI.mobileMcpUnregisterBridge === 'function') {
    window.airdeskAPI
      .mobileMcpUnregisterBridge()
      .then((info) => renderHostMobileMcpUi(info))
      .catch(() => {});
  }
}

function handlePeerAgentHello(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.direction === 'host_to_client' && msg.executorPlatform === 'android') {
    activeMobileAgentHello = {
      direction: 'host_to_client',
      executorPlatform: 'android',
      bridgeMode: normalizeAgentBridgeMode(msg.bridgeMode || msg.mode, activeSessionEphemeral),
      tiers: msg.tiers && typeof msg.tiers === 'object' ? { ...msg.tiers } : {},
      paused: Boolean(msg.paused),
      deviceLabel: typeof msg.deviceLabel === 'string' && msg.deviceLabel ? msg.deviceLabel : activeRemoteDeviceLabel || 'Android',
      tools: Array.isArray(msg.tools) ? msg.tools.slice() : [],
    };
    syncMobileAgentBridgeRegistration();
  }
}

function handlePeerAgentEvent(msg) {
  if (!msg || typeof msg !== 'object') return;
  const evName = typeof msg.event === 'string' ? msg.event : '';
  const data = msg.data && typeof msg.data === 'object' ? msg.data : {};
  if (evName === 'capabilities_changed' || evName === 'state_changed') {
    if (activeMobileAgentHello || data.executorPlatform === 'android' || data.direction === 'host_to_client') {
      activeMobileAgentHello = {
        direction: 'host_to_client',
        executorPlatform: 'android',
        bridgeMode: normalizeAgentBridgeMode(
          data.bridgeMode !== undefined ? data.bridgeMode : activeMobileAgentHello && activeMobileAgentHello.bridgeMode,
          activeSessionEphemeral
        ),
        tiers: data.tiers && typeof data.tiers === 'object'
          ? { ...data.tiers }
          : (activeMobileAgentHello && activeMobileAgentHello.tiers) || {},
        paused: data.paused !== undefined ? Boolean(data.paused) : Boolean(activeMobileAgentHello && activeMobileAgentHello.paused),
        deviceLabel:
          (typeof data.deviceLabel === 'string' && data.deviceLabel) ||
          (activeMobileAgentHello && activeMobileAgentHello.deviceLabel) ||
          activeRemoteDeviceLabel ||
          'Android',
        tools: Array.isArray(data.tools)
          ? data.tools.slice()
          : (activeMobileAgentHello && activeMobileAgentHello.tools) || [],
      };
      syncMobileAgentBridgeRegistration();
    }
  }
}

const hostAgentRpc = createAgentRpcTransport({
  role: 'host',
  onHello: handlePeerAgentHello,
  onEvent: handlePeerAgentEvent,
  onStateChange: ({ state }) => {
    if (state === 'closed') {
      clearMobileAgentBridge();
    }
  },
  onRequest: async ({ reqId, tool, args, signal }) => {
    const mode = normalizeAgentBridgeMode(
      activeSessionCapabilities.agentBridge,
      activeSessionEphemeral
    );
    if (mode === 'off') {
      const err = new Error('当前会话未开启 AI 远程代理通道');
      err.code = 'AGENT_BRIDGE_DISABLED';
      throw err;
    }
    if (!window.airdeskAPI || typeof window.airdeskAPI.agentExecute !== 'function') {
      const err = new Error('Agent executor IPC unavailable');
      err.code = 'NOT_IMPLEMENTED';
      throw err;
    }
    const onAbort = () => {
      if (window.airdeskAPI && typeof window.airdeskAPI.agentCancel === 'function') {
        window.airdeskAPI.agentCancel(reqId).catch(() => {});
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        const err = new Error('Request cancelled');
        err.code = 'CANCELLED';
        throw err;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await window.airdeskAPI.agentExecute({
        reqId,
        tool,
        args,
        caller: activeRemoteDeviceLabel || 'remote',
      });
      if (!res || !res.ok) {
        const err = new Error((res && res.error && res.error.message) || 'Agent execution failed');
        err.code = (res && res.error && res.error.code) || 'EXECUTION_FAILED';
        throw err;
      }
      return res.result;
    } finally {
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {}
      }
    }
  },
});

function syncSessionCapabilitiesToMain() {
  if (window.airdeskAPI && typeof window.airdeskAPI.setSessionCapabilities === 'function') {
    return window.airdeskAPI
      .setSessionCapabilities({
        ephemeral: activeSessionEphemeral,
        capabilities: activeSessionCapabilities,
      })
      .catch(() => {});
  }
  return Promise.resolve();
}
const approvalEphemeralCheck = document.getElementById('approvalEphemeralCheck');
const approvalAllowFileCheck = document.getElementById('approvalAllowFileCheck');
const approvalAllowClipCheck = document.getElementById('approvalAllowClipCheck');
if (approvalEphemeralCheck) {
  approvalEphemeralCheck.addEventListener('change', () => {
    const ep = Boolean(approvalEphemeralCheck.checked);
    if (approvalAllowFileCheck) approvalAllowFileCheck.checked = !ep;
    if (approvalAllowClipCheck) approvalAllowClipCheck.checked = !ep;
  });
}
let relayPairCode = '';
let localPairCode = '';
let enableLocalLanAlongsideRelay = true;
let currentPrivacyCurtainState = {
  supported: false,
  allowRemote: false,
  active: false,
  openedBy: '',
  reason: '',
};
let activeLocalSignalingUrl = '';
let pc = null;
let videoSender = null;
let audioSender = null;
let reliableDc = null;
let unreliableDc = null;
let screenSources = [];
let displaysMeta = [];
let pendingIceCandidates = [];
let localSignalingInfo = null;
let isHosting = false;
// Guards against two concurrent startHost() calls both passing the isHosting
// check before either flips it - the wake-for-reconnect path can race with the
// autoHostOnStartup path.
let isStartingHost = false;
// Cold-start IPC race: main may send airdesk:wake-host-for-reconnect before
// init() has finished (init is async and registers its listeners near the end).
// The listener below is registered synchronously at load time so nothing is
// missed; a wake that arrives early is remembered and consumed by init().
let isInitDone = false;
let pendingWakeAfterInit = false;
let hasActivePeer = false;
let currentControlEnabled = false;
let audioRenegotiatePreserveCtrlUntil = 0;
let preservedControlEnabled = false;
let hasPendingApproval = false;
let activePeerIsOverlay = false;
let qrUseTailscale = false;
let currentPairCode = '';
let noticeTimer = null;
let statsTimer = null;
let prevOutboundSnap = null;
let lastClientDiag = null;
let lastClientDiagAt = 0;
// Throttle for mirroring the encoder observation into the host process.
let lastEncoderDiagAt = 0;
let remoteIceServers = [];
let activeSignalingUrl = '';
let isManualStop = false;
const WS_RECONNECT_DELAYS_MS = [2000, 5000, 10000, 30000];
let hostIdentity = null;
let cachedHostname = '';
let pendingApprovalClient = null;
let activeRelaySessionToken = '';
let lastRemoteInputAt = Date.now();
let isIdleThrottled = false;
let activeTargetBitrateKbps = 15000;
let cachedHostVideoEncoders = null;
let cachedHostPlatform = null;
let cachedHostMachNative = null;
let machVideoDc = null;
let activeMachNativeNegotiation = null;
let lastMachScalePolicy = 'auto';
let lastMachNativeStats = null;
const machRttTracker = createMachRttSourceTracker({ iceFreshTimeoutMs: 1500 });
const machHostPipeline = createMachHostPipeline({
  getDataChannel: () => machVideoDc,
  getSctpMaxMessageSize: () => (pc && pc.sctp ? pc.sctp.maxMessageSize : 16384),
  onRequestIdr: (reason) => {
    if (window.airdeskAPI && typeof window.airdeskAPI.machNativeRequestIdr === 'function') {
      window.airdeskAPI.machNativeRequestIdr(reason).catch(() => {});
    }
  },
  onReconfigureBitrate: (bitrateKbps) => {
    if (window.airdeskAPI && typeof window.airdeskAPI.machNativeReconfigure === 'function') {
      window.airdeskAPI.machNativeReconfigure({ bitrateKbps }).catch(() => {});
    }
  },
  onReconfigureResolution: ({ width, height }) => {
    if (
      width >= 64 &&
      height >= 64 &&
      window.airdeskAPI &&
      typeof window.airdeskAPI.machNativeReconfigure === 'function'
    ) {
      window.airdeskAPI.machNativeReconfigure({ targetWidth: width, targetHeight: height }).catch(() => {});
    }
  },
  onWanPathChanged: (isWan, scaleTarget = null) => {
    if (activeMachNativeNegotiation) {
      activeMachNativeNegotiation.isWanMachPath = Boolean(isWan);
      if (window.airdeskAPI && typeof window.airdeskAPI.machNativeReconfigure === 'function') {
        const patch = { wanMode: Boolean(isWan) };
        if (scaleTarget && scaleTarget.width >= 64 && scaleTarget.height >= 64) {
          patch.targetWidth = scaleTarget.width;
          patch.targetHeight = scaleTarget.height;
        }
        window.airdeskAPI.machNativeReconfigure(patch).catch(() => {});
      }
    }
  },
  onFallback: (reason) => {
    stopMachNativeSession(reason, true);
  },
});

let machNativeWebRtcPaused = false;
let machNativeProbePromise = null;
let machDisplaySwitchSeq = 0;
let lastMachCursorComposite = true;

async function restartMachNativeForDisplay(displayId) {
  if (!activeMachNativeNegotiation || activeMachNativeNegotiation.pipeline !== 'mach_native') return;
  if (!window.airdeskAPI || typeof window.airdeskAPI.machNativeStart !== 'function') return;
  const seq = ++machDisplaySwitchSeq;
  const neg = activeMachNativeNegotiation;
  const targetId = String(displayId || (displaySelect ? displaySelect.value : '') || '');
  const activeDisp =
    Array.isArray(screenSources)
      ? screenSources.find((s) => String(s.displayId || s.id) === targetId) || screenSources[0] || null
      : null;
  const dispScale =
    activeDisp && Number.isFinite(Number(activeDisp.scaleFactor)) && Number(activeDisp.scaleFactor) > 0
      ? Number(activeDisp.scaleFactor)
      : 1;
  const srcW = activeDisp && activeDisp.bounds ? Math.round((Number(activeDisp.bounds.width) || 0) * dispScale) : 0;
  const srcH = activeDisp && activeDisp.bounds ? Math.round((Number(activeDisp.bounds.height) || 0) * dispScale) : 0;
  const initScale = resolveInitialScaleTier({
    isWanPath: Boolean(neg.isWanMachPath),
    scalePolicy: lastMachScalePolicy,
    sourceWidth: srcW,
    sourceHeight: srcH,
  });
  const hostDisplayHz = getActiveDisplayRefreshRateHz();
  const probedMachMaxFps = Number(cachedHostMachNative && cachedHostMachNative.maxFps) || 120;
  const effectiveMachFps = neg.isWanMachPath
    ? Math.min(activeSessionTargetFps || 60, 60)
    : Math.max(30, Math.min(activeSessionTargetFps || hostDisplayHz, probedMachMaxFps, hostDisplayHz));
  const curMachStats = machHostPipeline.getStats();
  const effectiveFullBitrate = neg.isWanMachPath
    ? Math.min(neg.fullBitrateKbps || activeTargetBitrateKbps || 12000, 12000)
    : neg.fullBitrateKbps || activeTargetBitrateKbps || 40000;
  const minMachBitrateKbps = Math.max(
    500,
    Math.min(800, Number(cachedHostMachNative && cachedHostMachNative.minBitrateKbps) || 800)
  );
  const effectiveStartBitrate = Math.max(
    minMachBitrateKbps,
    Math.min(
      effectiveFullBitrate,
      curMachStats && curMachStats.currentBitrateKbps > 0
        ? curMachStats.currentBitrateKbps
        : neg.isWanMachPath
          ? 1800
          : neg.initialBitrateKbps || 12000
    )
  );
  try {
    const startRes = await window.airdeskAPI.machNativeStart({
      codec: neg.codec,
      chroma: neg.chroma,
      bitDepth: neg.bitDepth,
      captureApi: neg.captureApi,
      fps: effectiveMachFps,
      bitrateKbps: effectiveStartBitrate,
      cursorComposite: lastMachCursorComposite,
      wanMode: Boolean(neg.isWanMachPath),
      ...(initScale.width >= 64 && initScale.height >= 64
        ? { targetWidth: initScale.width, targetHeight: initScale.height }
        : {}),
      ...(activeDisp && activeDisp.bounds
        ? {
            displayId: String(activeDisp.displayId || activeDisp.id || ''),
            displayBounds: {
              x: Math.round((Number(activeDisp.bounds.x) || 0) * dispScale),
              y: Math.round((Number(activeDisp.bounds.y) || 0) * dispScale),
              width: srcW,
              height: srcH,
            },
          }
        : targetId
          ? { displayId: targetId }
          : {}),
    });
    if (seq !== machDisplaySwitchSeq || !activeMachNativeNegotiation) {
      if (startRes && startRes.ok && window.airdeskAPI && typeof window.airdeskAPI.machNativeStop === 'function') {
        window.airdeskAPI
          .machNativeStop({ reason: 'stale_display_switch', expectedGen: startRes.sessionGen })
          .catch(() => {});
      }
      return;
    }
    if (startRes && startRes.ok) {
      pauseWebRtcVideoForMachNative(true);
      machHostPipeline.configure({
        bitrateKbps: effectiveFullBitrate,
        initialBitrateKbps: effectiveStartBitrate,
        minKbps: minMachBitrateKbps,
        isWanPath: Boolean(neg.isWanMachPath),
        scalePolicy: lastMachScalePolicy,
        sourceWidth: srcW,
        sourceHeight: srcH,
        initialScaleTier: initScale.tier,
      });
      machHostPipeline.handlePli('display_switch');
    } else {
      stopMachNativeSession('display_switch_failed', true);
    }
  } catch {
    if (seq === machDisplaySwitchSeq && activeMachNativeNegotiation) {
      stopMachNativeSession('display_switch_error', true);
    }
  }
}

function setWebRtcVideoSenderActive(active) {
  if (!videoSender || typeof videoSender.getParameters !== 'function' || typeof videoSender.setParameters !== 'function') {
    return;
  }
  try {
    const params = videoSender.getParameters();
    if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) return;
    let changed = false;
    for (const enc of params.encodings) {
      if (enc && enc.active !== active) {
        enc.active = active;
        changed = true;
      }
    }
    if (changed) {
      videoSender.setParameters(params).catch(() => {});
    }
  } catch {}
}

function pauseWebRtcVideoForMachNative(force = false) {
  if (machNativeWebRtcPaused && !force) return;
  machNativeWebRtcPaused = true;
  const stream = mediaCapture.getLocalStream();
  if (stream && typeof stream.getVideoTracks === 'function') {
    for (const track of stream.getVideoTracks()) {
      try {
        track.enabled = false;
      } catch {}
    }
  }
  setWebRtcVideoSenderActive(false);
}

async function resumeWebRtcVideoAfterMachFallback() {
  if (!machNativeWebRtcPaused) return;
  machNativeWebRtcPaused = false;
  if (!pc || pc.connectionState === 'closed' || activeSessionMediaMode === 'data_only') return;
  try {
    const stream = mediaCapture.getLocalStream();
    const curTrack =
      stream && typeof stream.getVideoTracks === 'function'
        ? stream.getVideoTracks()[0] || null
        : null;
    if (curTrack && curTrack.readyState === 'live') {
      curTrack.enabled = true;
      setWebRtcVideoSenderActive(true);
      lastAppliedVideoParams = null;
      await applyVideoParameters(
        activeTargetBitrateKbps || abr.state.currentTargetKbps || 15000,
        activeSessionTargetFps || captureMaxFps(),
        1.0
      ).catch(() => {});
      return;
    }
    await mediaCapture.ensureLocalCaptureReady();
    const nextStream = mediaCapture.getLocalStream();
    const nextTrack =
      nextStream && typeof nextStream.getVideoTracks === 'function'
        ? nextStream.getVideoTracks()[0] || null
        : null;
    if (nextTrack && videoSender && typeof videoSender.replaceTrack === 'function') {
      await videoSender.replaceTrack(nextTrack);
    }
    setWebRtcVideoSenderActive(true);
    lastAppliedVideoParams = null;
    await applyVideoParameters(
      activeTargetBitrateKbps || abr.state.currentTargetKbps || 15000,
      activeSessionTargetFps || captureMaxFps(),
      1.0
    ).catch(() => {});
  } catch (err) {
    console.warn('[AirDesk Mach Fallback] failed to restore WebRTC video track:', err && err.message ? err.message : err);
  }
}

function stopMachNativeSession(reason = 'stopped', notifyClient = false) {
  machHostPipeline.stop();
  const prevPipeline = activeMachNativeNegotiation ? activeMachNativeNegotiation.pipeline : 'mach_webrtc';
  activeMachNativeNegotiation = null;
  lastMachNativeStats = null;
  if (machVideoDc && reason === 'pc_cleanup') {
    try {
      machVideoDc.close();
    } catch {}
    machVideoDc = null;
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.machNativeStop === 'function') {
    window.airdeskAPI.machNativeStop(reason).catch(() => {});
  }
  if (reason === 'pc_cleanup' || reason === 'downgrade_data_only') {
    lastMachCursorComposite = true;
    lastMachScalePolicy = 'auto';
    machRttTracker.reset();
    machNativeWebRtcPaused = false;
    if (reason === 'pc_cleanup') {
      const stream = mediaCapture.getLocalStream();
      if (stream && typeof stream.getVideoTracks === 'function') {
        for (const track of stream.getVideoTracks()) {
          if (track && track.readyState === 'live') {
            try {
              track.enabled = true;
            } catch {}
          }
        }
      }
    }
  } else if (machNativeWebRtcPaused) {
    resumeWebRtcVideoAfterMachFallback().catch(() => {});
  }
  if (notifyClient && reliableDc && reliableDc.readyState === 'open') {
    try {
      reliableDc.send(
        JSON.stringify({
          t: 'mach:fallback',
          reason: String(reason || 'fallback'),
          fromPipeline: prevPipeline,
          toPipeline: 'mach_webrtc',
        })
      );
    } catch {}
  }
}
let cruiseHevcOverloadStreak = 0;
let cruiseHevcFallbackReason = null;
let staticBoostPollTimer = null;
let staticBoostPrevBytesSent = null;
let staticBoostPrevTs = 0;
let staticBoostPrevClientDropped = null;
const STORAGE_STATIC_BOOST_KEY = 'airdesk_cruise_static_boost_v1';

function getCruiseStaticBoost() {
  if (!activeSessionEngine || activeSessionEngine.mode !== ENGINE_MODES.CRUISE) return null;
  return activeSessionEngine.hooks && activeSessionEngine.hooks.staticFrameBoost
    ? activeSessionEngine.hooks.staticFrameBoost
    : null;
}

function getEffectiveCruiseScaleDownBy() {
  if (activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH) return 1.0;
  const sfb = getCruiseStaticBoost();
  if (sfb && typeof sfb.isActive === 'function' && sfb.isActive()) return 1.0;
  if (lastAppliedVideoParams && Number.isFinite(lastAppliedVideoParams.scaleDownBy)) {
    return lastAppliedVideoParams.scaleDownBy;
  }
  return abr.state.adaptiveScaleDownBy;
}

function stopStaticBoostMotionPoll() {
  if (staticBoostPollTimer) {
    clearInterval(staticBoostPollTimer);
    staticBoostPollTimer = null;
  }
  staticBoostPrevBytesSent = null;
  staticBoostPrevTs = 0;
}

function startStaticBoostMotionPoll() {
  stopStaticBoostMotionPoll();
  staticBoostPollTimer = setInterval(async () => {
    const sfb = getCruiseStaticBoost();
    if (!sfb || !sfb.isActive() || !pc || !hasActivePeer) {
      stopStaticBoostMotionPoll();
      return;
    }
    try {
      const report = await pc.getStats();
      let bytesSent = null;
      let ts = 0;
      report.forEach((s) => {
        if (s.type === 'outbound-rtp' && s.kind === 'video' && typeof s.bytesSent === 'number') {
          bytesSent = s.bytesSent;
          ts = s.timestamp || Date.now();
        }
      });
      if (bytesSent === null) return;
      if (staticBoostPrevBytesSent !== null && ts > staticBoostPrevTs) {
        const dtSec = (ts - staticBoostPrevTs) / 1000;
        const deltaBytes = Math.max(0, bytesSent - staticBoostPrevBytesSent);
        const fastKbps = dtSec > 0 ? Math.round((deltaBytes * 8) / dtSec / 1000) : 0;
        const wakeThreshold = Math.max(1200, Math.round(abr.state.currentTargetKbps * 0.45));
        if (fastKbps > wakeThreshold) {
          const wake = sfb.notifyInput(Date.now(), {
            currentTargetKbps: abr.state.currentTargetKbps,
            minFloorKbps: abr.state.minFloorKbps,
            hadCongestion: false,
          });
          stopStaticBoostMotionPoll();
          if (wake && wake.shouldWake) {
            isIdleThrottled = false;
            const wakeScale = wake.keepFullScale
              ? 1.0
              : wake.restoreScaleDownBy !== null
              ? wake.restoreScaleDownBy
              : abr.state.adaptiveScaleDownBy;
            abr.state.adaptiveScaleDownBy = wakeScale;
            applyVideoParameters(
              abr.state.currentTargetKbps,
              abr.state.adaptiveFpsCap || captureMaxFps(),
              wakeScale
            ).catch(() => {});
          }
        }
      }
      staticBoostPrevBytesSent = bytesSent;
      staticBoostPrevTs = ts;
    } catch {}
  }, 200);
}
let cruiseSwEncodeBadSinceMs = 0;
let cruiseSwEncodeGoodSinceMs = 0;
let cruiseSwEncodeWarnActive = false;
let lastAppliedVideoParams = null;
const hostClipboardSync = createClipboardSyncController();
let syncingClipboardPending = false;
let lastPliHandledAt = 0;
let disconnectGraceTimer = null;
let virtualAudioInfo = null;
let hostInSecureDesktop = false;
let hostElevatedConnected = false;
let secureDesktopRecoverTimer = null;

const abr = createAbrController();
let activeSessionEngine = createStreamEngine(ENGINE_MODES.CRUISE, { abr });
let activeRelayMaxBitrateKbps = null;
let activeSessionCapReason = null;
let activeSessionTargetFps = 60;
const hostRemoteMachBannerEl = document.getElementById('hostRemoteMachBanner');
const hostRemoteMachBannerTextEl = document.getElementById('hostRemoteMachBannerText');
const machOverviewHzBadgeEl = document.getElementById('machOverviewHzBadge');

function getActiveDisplayRefreshRateHz() {
  const curId = displaySelect ? displaySelect.value : '';
  const matched =
    (Array.isArray(displaysMeta) && displaysMeta.find((d) => String(d.id) === String(curId))) ||
    (Array.isArray(displaysMeta) && displaysMeta.find((d) => d.isPrimary)) ||
    (Array.isArray(displaysMeta) && displaysMeta[0]) ||
    null;
  const hz = matched && Number(matched.refreshRateHz);
  return Number.isFinite(hz) && hz > 0 ? Math.round(hz) : 60;
}

function renderHostRemoteMachBanner(txMbps = null) {
  if (!hostRemoteMachBannerEl) return;
  const localUiMode = readStoredEngineMode();
  const shouldShow =
    Boolean(hasActivePeer) &&
    activeSessionEngine &&
    activeSessionEngine.mode === ENGINE_MODES.MACH &&
    localUiMode !== ENGINE_MODES.MACH;
  hostRemoteMachBannerEl.style.display = shouldShow ? 'flex' : 'none';
  if (shouldShow && hostRemoteMachBannerTextEl) {
    const rateSuffix = txMbps !== null && txMbps !== undefined ? ` · ${txMbps} Mbps` : '';
    hostRemoteMachBannerTextEl.textContent = `当前由 ${activeRemoteDeviceLabel || '远端设备'} 以 音爆 · Mach 运行${rateSuffix}`;
  }
}

window.addEventListener('airdesk:engine-mode-changed', () => {
  renderHostRemoteMachBanner();
});

let activeCaptureModeSignature = '';
let engineSwitchInFlight = false;
let lastDisplaySwitchPromise = Promise.resolve();
let ctrlMsgChain = Promise.resolve();

function setActiveSessionEngine(mode) {
  const prevMode = activeSessionEngine ? activeSessionEngine.mode : ENGINE_MODES.CRUISE;
  const normalized = normalizeEngineMode(mode);
  if (activeSessionEngine && typeof activeSessionEngine.dispose === 'function') {
    activeSessionEngine.dispose();
  }
  activeSessionEngine = createStreamEngine(normalized, { abr });
  activeSessionCapReason = null;
  if (normalized === ENGINE_MODES.MACH && isIdleThrottled) {
    isIdleThrottled = false;
  } else if (normalized === ENGINE_MODES.CRUISE && enableStaticFrameBoostCheckbox) {
    const cruiseSfb = getCruiseStaticBoost();
    if (cruiseSfb && typeof cruiseSfb.setEnabled === 'function') {
      cruiseSfb.setEnabled(Boolean(enableStaticFrameBoostCheckbox.checked));
    }
  }
  if (prevMode !== normalized) {
    activeCaptureModeSignature = '';
    if (typeof mediaCapture !== 'undefined' && mediaCapture) {
      mediaCapture.clearWarmDisplayTracks();
      if (mediaCapture.getLocalStream() && displaySelect && displaySelect.value) {
        lastDisplaySwitchPromise = mediaCapture.switchActiveDisplay(displaySelect.value, true).catch(() => {});
      } else {
        lastDisplaySwitchPromise = Promise.resolve();
      }
    }
  }
  renderHostRemoteMachBanner();
  return activeSessionEngine;
}

function resetAdaptiveBitrate(baseMaxOverride = null) {
  const defaultMax = baseMaxOverride || computeTieredVideoBitrates().maxKbps || 15000;
  abr.reset({
    baseMaxOverride,
    defaultMaxKbps: defaultMax,
    isLanLike: isLanLikeConnection(),
  });
  if (activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH) {
    activeSessionEngine.reset({
      baseMaxOverride: baseMaxOverride || defaultMax,
      defaultMaxKbps: 60000,
    });
  }
}

function showNotice(text, durationMs = 4200) {
  overrideNoticeEl.textContent = text;
  overrideNoticeEl.style.display = 'block';
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    overrideNoticeEl.style.display = 'none';
  }, durationMs);
}

const fileTransfer = createFileTransferManager({
  statusEl: fileTransferStatusEl,
  progressWrapEl: fileProgressWrapEl,
  progressBarEl: fileProgressBarEl,
  logEl: fileTransferLogEl,
  showNotice,
  airdeskAPI: window.airdeskAPI,
  isFileTransferAllowed: () => Boolean(activeSessionCapabilities.fileTransfer),
  isClipboardSyncAllowed: () => Boolean(activeSessionCapabilities.clipboardSync),
});

const mediaCapture = createMediaCaptureManager({
  getScreenSources: () => screenSources,
  getSelectedDisplayId: () => displaySelect.value,
  setSelectedDisplayId: (id) => {
    displaySelect.value = id;
  },
  getSelectedResolution: () =>
    activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH
      ? 'native'
      : resolutionSelect.value,
  getCaptureMaxFps: getEffectiveCaptureMaxFps,
  getContentHintPref: () =>
    activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH
      ? 'detail'
      : (contentHintSelect && contentHintSelect.value) || 'auto',
  getAudioEnabled: () => Boolean(enableAudioCheckbox && enableAudioCheckbox.checked),
  setAudioEnabledState: (next) => {
    if (enableAudioCheckbox) enableAudioCheckbox.checked = next;
    localStorage.setItem(STORAGE_AUDIO_KEY, next ? '1' : '0');
  },
  getVirtualAudioInfo: () => virtualAudioInfo,
  getMuteHostVirtualAudio: () =>
    Boolean(muteHostVirtualAudioCheckbox && muteHostVirtualAudioCheckbox.checked),
  getIsHosting: () => isHosting,
  getHasActivePeer: () => hasActivePeer,
  getHasPc: () => Boolean(pc),
  getPcStats: () => pc.getStats(),
  getHostInSecureDesktop: () => hostInSecureDesktop,
  getVideoSender: () => videoSender,
  getAudioSender: () => audioSender,
  getReliableDc: () => reliableDc,
  getWs: () => activeSignalingWs || relayWs || localWs,
  onAudioRenegotiatePreserveCtrl: () => {
    preservedControlEnabled = currentControlEnabled;
    audioRenegotiatePreserveCtrlUntil = Date.now() + 8000;
  },
  applyVideoParameters,
  getAbrTargetKbps: () => abr.state.currentTargetKbps,
  getAbrFpsCap: () => abr.state.adaptiveFpsCap,
  getIsIdleThrottled: () => isIdleThrottled,
  pushDisplaysListToClient,
  pushUiConfigToClient,
  showNotice,
  setStatusText: (txt) => {
    if (statusEl) statusEl.textContent = txt;
  },
  airdeskAPI: window.airdeskAPI,
});

async function refreshTrustedDevicesUi() {
  if (!trustedDevicesListEl || !window.airdeskAPI.getTrustedDevices) return;
  try {
    const list = await window.airdeskAPI.getTrustedDevices();
    if (!Array.isArray(list) || list.length === 0) {
      trustedDevicesListEl.textContent = '暂无已信任免密设备（批准连接后将按所选有效期免扫码直连）';
      return;
    }
    trustedDevicesListEl.innerHTML = '';
    for (const dev of list) {
      const row = document.createElement('div');
      row.className = 'trusted-device-row';
      const infoSpan = document.createElement('span');
      const modeText = dev.mode === 'full_control' ? '允许操控' : '仅观看';
      const sourceText = dev.source === 'relay' ? '公网中继' : '局域网';
      const seenText = dev.lastSeenAt ? new Date(dev.lastSeenAt).toLocaleString() : '--';
      const expiryText =
        dev.expiresAt === null ? '长期有效' : new Date(dev.expiresAt).toLocaleDateString() + ' 到期';
      infoSpan.textContent =
        '[' +
        sourceText +
        '] ' +
        dev.deviceLabel +
        ' (' +
        dev.platformHint +
        ' · ' +
        dev.ipMasked +
        ') · 权限：' +
        modeText +
        ' · ' +
        expiryText +
        ' · 最近活跃：' +
        seenText;
      const revokeBtn = document.createElement('button');
      revokeBtn.className = 'secondary sm';
      revokeBtn.textContent = '移除';
      revokeBtn.onclick = async () => {
        await window.airdeskAPI.revokeTrustedDevice(dev.tokenId);
        await refreshTrustedDevicesUi();
        showNotice('已移除设备免密凭证：' + dev.deviceLabel);
      };
      row.appendChild(infoSpan);
      row.appendChild(revokeBtn);
      trustedDevicesListEl.appendChild(row);
    }
  } catch {
    // Non-fatal
  }
}

function setLivePill(mode, text) {
  if (!livePillEl) return;
  livePillEl.className = 'pill' + (mode ? ' ' + mode : '');
  const spans = livePillEl.querySelectorAll('span');
  if (spans.length >= 2) {
    spans[1].textContent = text;
  }
  syncCapabilityStrip({ streamState: { mode, text } });
}

function updateFirewallUi(fw) {
  if (!firewallBadgeEl) return;
  const spans = firewallBadgeEl.querySelectorAll('span');
  firewallBadgeEl.style.borderColor = '';
  firewallBadgeEl.style.color = '';
  if (!fw || fw.supported === false) {
    firewallBadgeEl.className = 'pill live';
    if (spans.length >= 2) spans[1].textContent = '非 Windows 免放行';
    if (btnFixFirewall) btnFixFirewall.style.display = 'none';
    return;
  }
  if (fw.allowed) {
    firewallBadgeEl.className = 'pill live';
    if (spans.length >= 2) spans[1].textContent = '防火墙 47820 已放行';
    if (btnFixFirewall) btnFixFirewall.style.display = 'none';
  } else {
    firewallBadgeEl.className = 'pill warn';
    if (spans.length >= 2) spans[1].textContent = '防火墙未检测到放行规则';
    if (btnFixFirewall) {
      btnFixFirewall.style.display = 'inline-block';
      const drawer = btnFixFirewall.closest && btnFixFirewall.closest('details');
      if (drawer) drawer.open = true;
    }
  }
}

async function runUsbDirectSetup(openTetherSettings = false) {
  if (!window.airdeskAPI.setupUsbDirect) return;
  try {
    const res = await window.airdeskAPI.setupUsbDirect({ openTetherSettings });
    if (res && res.localSignaling) {
      localSignalingInfo = res.localSignaling;
      if (signalingModeSelect.value === 'local') {
        if (res.usbHttpUrl) {
          serverInput.value = res.usbHttpUrl;
        } else if (localSignalingInfo.preferredHttpUrl) {
          serverInput.value = localSignalingInfo.preferredHttpUrl;
        }
        if (currentPairCode) {
          await renderPairQr(currentPairCode);
        }
      }
    }
    if (usbDirectHintEl) {
      const parts = [];
      if (res && res.usbHttpUrl) parts.push('USB 有线共享地址: ' + res.usbHttpUrl);
      if (res && res.reverseActive) parts.push('ADB 端口转发: 手机 127.0.0.1:47820 -> 电脑 :47820');
      if (parts.length > 0) {
        usbDirectHintEl.textContent = parts.join('  ·  ');
        usbDirectHintEl.style.display = 'block';
      } else {
        usbDirectHintEl.style.display = 'none';
      }
    }
    if (res && res.message) {
      showNotice(res.message, 5500);
    }
  } catch (err) {
    showNotice('USB 直连配置失败：' + (err && err.message ? err.message : String(err)));
  }
}

function updateElevatedServiceUi(st) {
  if (!serviceStatusBadgeEl) return;
  const spans = serviceStatusBadgeEl.querySelectorAll('span');
  if (!st || st.supported === false) {
    serviceStatusBadgeEl.className = 'pill';
    if (spans.length >= 2) spans[1].textContent = '仅支持 Windows';
    if (btnInstallService) btnInstallService.style.display = 'none';
    if (btnUninstallService) btnUninstallService.style.display = 'none';
    if (btnRefreshService) btnRefreshService.style.display = 'none';
    if (serviceStatusNoteEl) serviceStatusNoteEl.textContent = '非 Windows 平台无需安装后台提权服务。';
    return;
  }
  if (st.running && st.pipeConnected) {
    serviceStatusBadgeEl.className = 'pill live';
    if (spans.length >= 2) spans[1].textContent = 'SYSTEM 服务已连接';
    if (btnInstallService) {
      btnInstallService.textContent = '重新安装 / 更新服务';
      btnInstallService.style.display = 'inline-block';
    }
    if (btnUninstallService) btnUninstallService.style.display = 'inline-block';
    if (serviceStatusNoteEl) {
      serviceStatusNoteEl.textContent =
        '已接入 AirDeskElevatedInput (NT AUTHORITY\\SYSTEM)：支持操作管理员权限窗口，并在 UAC / 锁屏界面自动切换输入桌面（注：Electron desktopCapturer 在安全桌面下仍可能因系统隔离变黑，如需远程批准 UAC 建议在系统设置中调低「用户账户控制」桌面变暗级别）。';
    }
  } else if (st.installed) {
    serviceStatusBadgeEl.className = 'pill waiting';
    if (spans.length >= 2) spans[1].textContent = st.running ? '服务运行中（待连接）' : '已安装未运行';
    if (btnInstallService) {
      btnInstallService.textContent = '启动 / 修复后台服务 (UAC)';
      btnInstallService.style.display = 'inline-block';
    }
    if (btnUninstallService) btnUninstallService.style.display = 'inline-block';
    if (serviceStatusNoteEl) {
      serviceStatusNoteEl.textContent = '检测到已安装 AirDeskElevatedInput 服务，点击「启动 / 修复」或「刷新状态」接入 SYSTEM 输入通道。';
    }
  } else {
    serviceStatusBadgeEl.className = 'pill';
    if (spans.length >= 2) spans[1].textContent = '普通绿色模式';
    if (btnInstallService) {
      btnInstallService.textContent = '安装并启动后台提权服务 (UAC)';
      btnInstallService.style.display = 'inline-block';
    }
    if (btnUninstallService) btnUninstallService.style.display = 'none';
    if (serviceStatusNoteEl) {
      serviceStatusNoteEl.textContent =
        '当前以零门槛绿色模式运行，普通窗口操控完全正常；仅当需要远程操作管理员终端、UAC 提权框或锁屏界面时，才需点击下方按钮注册 SYSTEM 后台服务（注意：Windows 安全桌面下 Electron desktopCapturer 仍可能因系统隔离变黑，如需远程批准 UAC 建议在系统设置中调低 UAC 桌面变暗级别）。';
    }
  }
}

const mainTabButtons = document.querySelectorAll('.tabs .tab-btn[data-tab]');
mainTabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    if (!target) return;
    mainTabButtons.forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === 'tab-' + target);
    });
  });
});

function updateUnattendedPasswordUi(st) {
  if (unattendedPwBadgeEl) {
    const spans = unattendedPwBadgeEl.querySelectorAll('span');
    unattendedPwBadgeEl.style.borderColor = '';
    unattendedPwBadgeEl.style.color = '';
    if (st && st.locked) {
      unattendedPwBadgeEl.className = 'pill warn';
      if (spans.length >= 2) spans[1].textContent = '已锁定 (' + (st.remainingLockSec || 0) + 's)';
    } else if (st && st.enabled) {
      unattendedPwBadgeEl.className = 'pill live';
      if (spans.length >= 2) spans[1].textContent = '已启用';
    } else {
      unattendedPwBadgeEl.className = 'pill';
      if (spans.length >= 2) spans[1].textContent = '未启用';
    }
  }
  if (btnClearUnattendedPw) {
    btnClearUnattendedPw.style.display = st && st.enabled ? 'inline-block' : 'none';
  }
}

if (btnCopyHostId) {
  btnCopyHostId.onclick = async () => {
    const hid = (hostIdentity && hostIdentity.hostId) || '';
    if (!hid) {
      showNotice('主机 ID 尚未就绪');
      return;
    }
    try {
      await navigator.clipboard.writeText(hid);
      showNotice('已复制主机 ID：' + hid);
    } catch {
      showNotice('本机主机 ID：' + hid);
    }
  };
}

if (btnCopyCode) {
  btnCopyCode.onclick = async () => {
    const code = ((pairCodeEl && pairCodeEl.textContent) || '').trim();
    if (!/^\d{6}$/.test(code)) {
      showNotice('请先点击「启动串流与配对」生成 6 位配对码');
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
      showNotice('已复制配对码：' + code);
    } catch {
      showNotice('当前配对码：' + code);
    }
  };
}

function updateControlButtonUi() {
  btnToggleCtrl.disabled = !hasActivePeer;
  if (currentControlEnabled) {
    btnToggleCtrl.textContent = '允许操控';
    btnToggleCtrl.title = '当前：允许操控（按 Ctrl+Alt+L 切回仅观看）';
    btnToggleCtrl.className = 'emerald';
  } else {
    btnToggleCtrl.textContent = '仅观看';
    btnToggleCtrl.title = '当前：仅观看（只读）（按 Ctrl+Alt+L 切操控）';
    btnToggleCtrl.className = 'secondary';
  }
  renderPrivacyCurtainUi();
}

function syncSignalingInputState() {
  const isLocal = signalingModeSelect.value === 'local';
  localStorage.setItem(STORAGE_MODE_KEY, signalingModeSelect.value);
  if (relayAccessKeyField) {
    relayAccessKeyField.style.display = isLocal ? 'none' : 'block';
  }
  if (relayAccessKeyInput) {
    relayAccessKeyInput.style.display = isLocal ? 'none' : 'block';
  }
  if (btnTestRelayHealth) {
    btnTestRelayHealth.style.display = isLocal ? 'none' : 'inline-flex';
  }
  if (hostRelayShareRow) {
    hostRelayShareRow.style.display = isLocal ? 'none' : 'flex';
  }
  if (relayProbeHint && isLocal) {
    relayProbeHint.style.display = 'none';
    relayProbeHint.textContent = '';
  }
  if (dualLanToggleWrap) {
    dualLanToggleWrap.style.display = isLocal ? 'none' : 'inline-flex';
  }
  updateDualLanUi();
  if (isLocal && localSignalingInfo) {
    serverInput.value = localSignalingInfo.preferredHttpUrl;
    serverInput.readOnly = true;
    lanNoStunCheckbox.checked = true;
  } else {
    serverInput.readOnly = false;
    serverInput.value = localStorage.getItem(STORAGE_SERVER_KEY) || '';
    if (!isLocal && lanNoStunCheckbox) {
      lanNoStunCheckbox.checked = false;
    }
  }
}

async function renderPairQr(code) {
  currentPairCode = code || '';
  if (!code) {
    qrImg.style.display = 'none';
    qrPlaceholder.style.display = 'block';
    qrLinkText.textContent = '';
    if (tailscaleLinkRow) tailscaleLinkRow.style.display = 'none';
    if (tailscaleLinkText) tailscaleLinkText.textContent = '';
    return;
  }
  const baseUrl = serverInput.value.trim().replace(/\/$/, '');
  const joinUrl = baseUrl + '/?join=' + code;
  const tsBase =
    signalingModeSelect.value === 'local' &&
    localSignalingInfo &&
    localSignalingInfo.tailscaleHttpUrl
      ? localSignalingInfo.tailscaleHttpUrl.replace(/\/$/, '')
      : '';
  const tsJoinUrl = tsBase ? tsBase + '/?join=' + code : '';

  qrLinkText.textContent = '扫码直连地址：' + joinUrl;
  if (tailscaleLinkRow && tailscaleLinkText) {
    if (tsJoinUrl) {
      tailscaleLinkText.textContent = 'Tailscale 异地直连：' + tsJoinUrl;
      tailscaleLinkRow.style.display = 'flex';
    } else {
      tailscaleLinkRow.style.display = 'none';
      tailscaleLinkText.textContent = '';
    }
  }
  if (!tsJoinUrl) qrUseTailscale = false;
  if (btnToggleQrMode) {
    btnToggleQrMode.textContent = qrUseTailscale ? '切回局域网二维码' : '切换异地二维码';
  }
  const targetQrUrl = qrUseTailscale && tsJoinUrl ? tsJoinUrl : joinUrl;
  const res = await window.airdeskAPI.generateQrDataUrl(targetQrUrl);
  if (res && res.dataUrl) {
    qrImg.src = res.dataUrl;
    qrImg.style.display = 'block';
    qrPlaceholder.style.display = 'none';
  }
}

if (btnCopyTailscale) {
  btnCopyTailscale.onclick = async () => {
    const tsBase =
      localSignalingInfo && localSignalingInfo.tailscaleHttpUrl
        ? localSignalingInfo.tailscaleHttpUrl.replace(/\/$/, '')
        : '';
    if (!tsBase || !currentPairCode) return;
    const url = tsBase + '/?join=' + currentPairCode;
    try {
      await navigator.clipboard.writeText(url);
      showNotice('已复制 Tailscale 异地直连地址：' + url);
    } catch {
      showNotice('请手动复制：' + url);
    }
  };
}
if (btnToggleQrMode) {
  btnToggleQrMode.onclick = () => {
    qrUseTailscale = !qrUseTailscale;
    if (currentPairCode) {
      renderPairQr(currentPairCode).catch(() => {});
    }
  };
}
if (btnCopyDualLanCode) {
  btnCopyDualLanCode.onclick = async () => {
    if (!/^\d{6}$/.test(localPairCode)) {
      showNotice('当前尚未生成局域网本地配对码');
      return;
    }
    try {
      await navigator.clipboard.writeText(localPairCode);
      showNotice('已复制局域网本地配对码：' + localPairCode);
    } catch {
      showNotice('当前局域网本地配对码：' + localPairCode);
    }
  };
}

async function refreshDisplaysUi(updatedDisplays) {
  screenSources = await window.airdeskAPI.getScreenSources();
  if (Array.isArray(updatedDisplays)) {
    displaysMeta = updatedDisplays;
  }
  const prevValue = displaySelect.value;
  displaySelect.innerHTML = '';
  for (const src of screenSources) {
    const opt = document.createElement('option');
    opt.value = src.displayId || src.id;
    opt.textContent = src.name;
    displaySelect.appendChild(opt);
  }
  if (prevValue && screenSources.some((s) => (s.displayId || s.id) === prevValue)) {
    displaySelect.value = prevValue;
  }
  const machHzBadge = document.getElementById('machOverviewHzBadge');
  if (machHzBadge) {
    machHzBadge.textContent = getActiveDisplayRefreshRateHz() + ' Hz';
  }
  pushDisplaysListToClient();
}

function pushDisplaysListToClient() {
  if (!reliableDc || reliableDc.readyState !== 'open') return;
  reliableDc.send(
    JSON.stringify({
      t: 'displays:list',
      displays: displaysMeta.map((d) => ({
        id: d.id,
        label: d.label,
        width: d.bounds.width,
        height: d.bounds.height,
        scaleFactor: d.scaleFactor,
        isPrimary: d.isPrimary,
        refreshRateHz:
          Number.isFinite(Number(d.refreshRateHz)) && Number(d.refreshRateHz) > 0
            ? Math.round(Number(d.refreshRateHz))
            : 60,
      })),
      activeDisplayId: displaySelect.value,
    })
  );
}

function pushUiConfigToClient() {
  if (!reliableDc || reliableDc.readyState !== 'open') return;
  reliableDc.send(
    JSON.stringify({
      t: 'ui:config',
      virtualKeyboardEnabled: Boolean(enableVkbCheckbox && enableVkbCheckbox.checked),
      audioEnabled: Boolean(enableAudioCheckbox && enableAudioCheckbox.checked),
    })
  );
}

function renderPrivacyCurtainUi() {
  if (!btnTogglePrivacyCurtain) return;
  const st = currentPrivacyCurtainState || {};
  if (!st.supported) {
    btnTogglePrivacyCurtain.style.display = 'none';
    return;
  }
  btnTogglePrivacyCurtain.style.display = '';
  const hasSession = Boolean(pc && reliableDc && reliableDc.readyState === 'open');
  const canEnable =
    hasSession &&
    currentControlEnabled &&
    !activeSessionEphemeral &&
    activeSessionMediaMode === 'av';
  btnTogglePrivacyCurtain.disabled = !st.active && !canEnable;
  btnTogglePrivacyCurtain.textContent = st.active ? '隐私幕布：已开启（点击撤幕）' : '隐私幕布：关闭';
  btnTogglePrivacyCurtain.className = st.active ? 'danger' : 'secondary';
}

function pushPrivacyStateToClient(stateOverride = null) {
  if (!reliableDc || reliableDc.readyState !== 'open') return;
  const st = stateOverride || currentPrivacyCurtainState || {};
  try {
    reliableDc.send(
      JSON.stringify({
        t: 'privacy:state',
        supported: Boolean(st.supported),
        allowRemote: Boolean(st.allowRemote),
        active: Boolean(st.active),
        reason: typeof st.reason === 'string' ? st.reason : '',
      })
    );
  } catch {}
}

function pushDisplayModeStateToClient(state) {
  if (!reliableDc || reliableDc.readyState !== 'open' || !state) return;
  try {
    reliableDc.send(
      JSON.stringify({
        t: 'display:mode_state',
        status: state.status || 'idle',
        deviceName: state.deviceName || '',
        currentMode: state.currentMode || null,
        originalMode: state.originalMode || null,
        confirmDeadlineMs: Number(state.confirmDeadlineMs) || 0,
        confirmRemainingMs: Math.max(0, Number(state.confirmRemainingMs) || 0),
        hasModifiedMode: Boolean(state.hasModifiedMode),
        modifiedDevices: Array.isArray(state.modifiedDevices) ? state.modifiedDevices : [],
      })
    );
  } catch {}
}

function pushPowerStateToClient(state, extra = null) {
  if (!reliableDc || reliableDc.readyState !== 'open' || !state) return;
  try {
    reliableDc.send(
      JSON.stringify({
        t: 'sys:power_state',
        ...state,
        ...(extra && typeof extra === 'object' ? extra : {}),
      })
    );
  } catch {}
}

function sendSecureDesktopToClient() {
  if (!reliableDc || reliableDc.readyState !== 'open') return;
  try {
    reliableDc.send(
      JSON.stringify({
        t: 'host:secure_desktop',
        active: hostInSecureDesktop,
        elevatedConnected: hostElevatedConnected,
      })
    );
  } catch {}
}

async function applyVideoParameters(maxBitrateKbps, maxFramerate, scaleDownBy = abr.state.adaptiveScaleDownBy) {
  activeTargetBitrateKbps = Math.max(500, Number(maxBitrateKbps) || 15000);
  if (!videoSender) return;
  const isMach = Boolean(activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH);
  const effectiveFps = isMach
    ? clampRefreshFps(maxFramerate, getActiveDisplayRefreshRateHz()).effectiveFps
    : Math.min(maxFramerate, captureMaxFps());
  activeSessionTargetFps = effectiveFps;
  const sfbForScale = getCruiseStaticBoost();
  const sfbActiveNow = Boolean(sfbForScale && sfbForScale.isActive && sfbForScale.isActive());
  const swEncodeScaleFloor = !isMach && cruiseSwEncodeWarnActive && !sfbActiveNow ? 1.5 : 1.0;
  const effectiveScale = isMach
    ? 1.0
    : clampScaleDownBy(Math.max(Number(scaleDownBy) || 1.0, swEncodeScaleFloor));
  const currentTrack = videoSender.track || null;
  if (
    lastAppliedVideoParams &&
    lastAppliedVideoParams.sender === videoSender &&
    lastAppliedVideoParams.track === currentTrack &&
    lastAppliedVideoParams.bitrateKbps === activeTargetBitrateKbps &&
    lastAppliedVideoParams.fps === effectiveFps &&
    lastAppliedVideoParams.scaleDownBy === effectiveScale
  ) {
    return;
  }
  try {
    const params = videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = activeTargetBitrateKbps * 1000;
    params.encodings[0].maxFramerate = effectiveFps;
    params.encodings[0].scaleResolutionDownBy = effectiveScale;
    params.encodings[0].priority = 'high';
    params.encodings[0].networkPriority = 'high';
    params.encodings[0].scalabilityMode = 'L1T1';
    // Keep desktop text razor-sharp: let AirDesk's own ABR (scaleResolutionDownBy + adaptiveFpsCap)
    // manage downscaling & fps instead of letting Chromium's maintain-framerate silently collapse
    // static screens to 640x360 / 427x240 and deadlock GCC bandwidth estimation.
    params.degradationPreference = 'maintain-resolution';
    try {
      await videoSender.setParameters(params);
    } catch {
      delete params.encodings[0].scalabilityMode;
      await videoSender.setParameters(params);
    }
    lastAppliedVideoParams = {
      sender: videoSender,
      track: currentTrack,
      bitrateKbps: activeTargetBitrateKbps,
      fps: effectiveFps,
      scaleDownBy: effectiveScale,
    };
  } catch (err) {
    console.warn(
      '[AirDesk] videoSender.setParameters failed:',
      err && err.message ? err.message : err
    );
  }
}

function startRtcStatsMonitor() {
  if (statsTimer) clearInterval(statsTimer);
  prevOutboundSnap = null;
  statsTimer = setInterval(async () => {
    if (!pc) return;
    try {
      const report = await pc.getStats();
      let fps = null;
      let rttMs = null;
      let activePair = null;
      let codecMime = null;
      let codecProfile = '';
      let txKbps = null;
      let txMbps = null;
      let frameW = null;
      let frameH = null;
      let encodeMs = null;
      let encoderImpl = '';
      let txHw = '';
      let limitReason = 'none';
      const localCands = new Map();
      const remoteCands = new Map();
      const codecById = new Map();
      let outboundStat = null;

      report.forEach((stat) => {
        if (stat.type === 'codec') codecById.set(stat.id, stat);
        else if (stat.type === 'local-candidate') localCands.set(stat.id, stat);
        else if (stat.type === 'remote-candidate') remoteCands.set(stat.id, stat);
        else if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
          outboundStat = stat;
          if (typeof stat.framesPerSecond === 'number') fps = Math.round(stat.framesPerSecond);
        } else if (
          stat.type === 'candidate-pair' &&
          (stat.nominated || stat.state === 'succeeded') &&
          stat.bytesSent > 0
        ) {
          activePair = stat;
        }
      });

      const localStream = mediaCapture.getLocalStream();
      if (outboundStat) {
        const codec = codecById.get(outboundStat.codecId);
        if (codec && codec.mimeType) {
          codecMime = String(codec.mimeType).replace(/^video\//i, '').toUpperCase();
        }
        if (codec && codec.sdpFmtpLine) {
          const pm = String(codec.sdpFmtpLine).match(/profile-level-id=([0-9a-f]{6})/i);
          if (pm) codecProfile = pm[1].toLowerCase();
        }
        if (typeof outboundStat.frameWidth === 'number') frameW = outboundStat.frameWidth;
        if (typeof outboundStat.frameHeight === 'number') frameH = outboundStat.frameHeight;
        if (outboundStat.encoderImplementation) {
          encoderImpl = String(outboundStat.encoderImplementation);
        }
        if (typeof outboundStat.powerEfficientEncoder === 'boolean') {
          txHw = outboundStat.powerEfficientEncoder ? '硬编' : '软编';
          if (
            contentHintSelect &&
            contentHintSelect.value === 'auto' &&
            !mediaCapture.getAutoHintFallbackApplied() &&
            typeof outboundStat.framesEncoded === 'number' &&
            outboundStat.framesEncoded >= 15 &&
            outboundStat.powerEfficientEncoder === false &&
            localStream
          ) {
            // Do NOT switch contentHint to 'motion' on Electron/Chromium:
            // controlled tests confirmed contentHint='motion' disables
            // MediaFoundation NVENC hardware encoding and forces OpenH264
            // software encoding. Log once for diagnostics only.
            mediaCapture.setAutoHintFallbackApplied(true);
            console.info(
              '[AirDesk] Encoder diagnostic (auto): encoder=' +
                (encoderImpl || 'unknown') +
                ' powerEfficient=false frames=' +
                outboundStat.framesEncoded +
                ' (keeping screenshare contentHint to preserve HW encode eligibility)'
            );
          }
        }
        if (outboundStat.qualityLimitationReason) {
          limitReason = String(outboundStat.qualityLimitationReason);
        }
        if (prevOutboundSnap) {
          const dt = (outboundStat.timestamp - prevOutboundSnap.ts) / 1000;
          if (
            typeof outboundStat.framesEncoded === 'number' &&
            typeof prevOutboundSnap.framesEncoded === 'number' &&
            typeof outboundStat.totalEncodeTime === 'number' &&
            typeof prevOutboundSnap.totalEncodeTime === 'number'
          ) {
            const dF = outboundStat.framesEncoded - prevOutboundSnap.framesEncoded;
            const dT = outboundStat.totalEncodeTime - prevOutboundSnap.totalEncodeTime;
            if (fps === null && dt > 0 && dF >= 0) {
              fps = Math.round(dF / dt);
            }
            if (dF > 0 && dT >= 0) {
              encodeMs = +(dT / dF * 1000).toFixed(1);
            }
          }
          if (
            dt > 0 &&
            typeof outboundStat.bytesSent === 'number' &&
            typeof prevOutboundSnap.bytesSent === 'number'
          ) {
            const dBytes = outboundStat.bytesSent - prevOutboundSnap.bytesSent;
            if (dBytes >= 0) {
              txKbps = Math.round((dBytes * 8) / dt / 1000);
              txMbps = +(txKbps / 1000).toFixed(1);
            }
          }
        }
        if (typeof outboundStat.framesEncoded === 'number' || typeof outboundStat.bytesSent === 'number') {
          prevOutboundSnap = {
            ts: outboundStat.timestamp,
            framesEncoded:
              typeof outboundStat.framesEncoded === 'number' ? outboundStat.framesEncoded : null,
            totalEncodeTime:
              typeof outboundStat.totalEncodeTime === 'number' ? outboundStat.totalEncodeTime : null,
            bytesSent: typeof outboundStat.bytesSent === 'number' ? outboundStat.bytesSent : null,
          };
        }
      }

      let iceLabel = '探测中';
      let color = 'var(--text-secondary)';
      let kpiTone = '';
      let iceRttSample = { fresh: false, rttMs: null, source: 'none' };
      if (activePair) {
        iceRttSample = machRttTracker.onIcePairStats({
          pairId: activePair.id || '',
          currentRoundTripTime: activePair.currentRoundTripTime,
          responsesReceived: activePair.responsesReceived,
          nowMs: Date.now(),
        });
        if (typeof activePair.currentRoundTripTime === 'number') {
          rttMs = Math.round(activePair.currentRoundTripTime * 1000);
        }
        const freshClientRttMs =
          lastClientDiag &&
          Date.now() - lastClientDiagAt < 5000 &&
          Number.isFinite(Number(lastClientDiag.rttMs)) &&
          Number(lastClientDiag.rttMs) > 0
            ? Math.round(Number(lastClientDiag.rttMs))
            : null;
        if (activeMachNativeNegotiation && !iceRttSample.fresh && freshClientRttMs !== null) {
          rttMs = freshClientRttMs;
        }
        const lc = localCands.get(activePair.localCandidateId);
        const rc = remoteCands.get(activePair.remoteCandidateId);
        const lType = (lc && lc.candidateType) || '';
        const rType = (rc && rc.candidateType) || '';
        const lIp = (lc && (lc.address || lc.ip)) || '';
        const rIp = (rc && (rc.address || rc.ip)) || '';
        const isHardTransportWan =
          lType === 'relay' ||
          rType === 'relay' ||
          isOverlayAddress(lIp) ||
          isOverlayAddress(rIp);
        const viaOverlay =
          activePeerIsOverlay ||
          isHardTransportWan ||
          isWanCandidatePath({ localIp: lIp, remoteIp: rIp, localType: lType, remoteType: rType, rttMs });
        if (viaOverlay && !activePeerIsOverlay) {
          if (isHardTransportWan) {
            activePeerIsOverlay = true;
            const reason = lType === 'relay' || rType === 'relay' ? 'relay' : 'ice_overlay';
            machHostPipeline.setWanPath(true, { reason, locked: true });
          } else if (iceRttSample.fresh || freshClientRttMs !== null) {
            machHostPipeline.setWanPath(true, { reason: 'ice_public_rtt', locked: false });
          }
        }
        if (lType === 'relay' || rType === 'relay') {
          iceLabel = 'TURN 中转 (relay · 注意流量)';
          color = 'var(--danger)';
          kpiTone = 'tone-danger';
        } else if (viaOverlay) {
          iceLabel = '异地组网直连 (Tailscale/ZeroTier)';
          color = 'var(--accent-text)';
          kpiTone = 'tone-accent';
        } else if (lType === 'host' && (rType === 'host' || rType === 'prflx')) {
          iceLabel = '局域网/热点 0 流量直连 (' + lType + ')';
          color = 'var(--ok)';
          kpiTone = 'tone-ok';
        } else if (lType || rType) {
          iceLabel = 'P2P 穿透 (' + (lType || rType) + ')';
          color = 'var(--accent-text)';
          kpiTone = 'tone-accent';
        }
      }

      const implStr = [encoderImpl, txHw].filter(Boolean).join('·');
      const msStr = encodeMs !== null ? encodeMs + 'ms' : '';
      const encInfo = [implStr, msStr].filter(Boolean).join(' ');
      const encDetail = encInfo ? ' [' + encInfo + ']' : '';
      const resText = frameW && frameH ? frameW + 'x' + frameH : '--';
      const fpsText = fps !== null ? fps + 'fps' : '--';
      const rttText = rttMs !== null ? rttMs + 'ms' : '--';

      const codecLabel = codecMime
        ? codecProfile
          ? codecMime + '(' + codecProfile + ')'
          : codecMime
        : '--';
      const bitrateText =
        txKbps !== null
          ? txKbps < 1000
            ? txKbps + 'kbps'
            : (txKbps / 1000).toFixed(1) + 'Mbps'
          : '--';
      const scaleTag =
        abr.state.adaptiveScaleDownBy > 1.0 ? ' · ' + abr.state.adaptiveScaleDownBy + 'x降采样' : '';
      const abrTag =
        abr.state.state === 'throttled' ? ' · ABR(' + abr.state.currentTargetKbps + 'k' + scaleTag + ')' : '';

      const line1 =
        '发送端(电脑)：' +
        iceLabel +
        ' · 编码：' +
        codecLabel +
        encDetail +
        ' · ' +
        resText +
        ' @ ' +
        fpsText +
        ' · 码率：' +
        bitrateText +
        abrTag +
        ' · 限制：' +
        limitReason +
        ' · RTT：' +
        rttText;

      let line2 = '接收端(手机)：等待手机端回传真机解码遥测...';
      if (lastClientDiag) {
        const rxFpsText = typeof lastClientDiag.rxFps === 'number' ? lastClientDiag.rxFps + 'fps' : '--';
        const rxHw = typeof lastClientDiag.hw === 'boolean' ? (lastClientDiag.hw ? '硬解' : '软解') : '';
        const decImplStr = [lastClientDiag.decoder || '', rxHw].filter(Boolean).join('·');
        const decMsStr = typeof lastClientDiag.decodeMs === 'number' ? lastClientDiag.decodeMs + 'ms' : '';
        const decInfo = [decImplStr, decMsStr].filter(Boolean).join(' ');
        const decDetail = decInfo ? ' [' + decInfo + ']' : '';
        const fmtMs = (v) => (typeof v === 'number' ? v + 'ms' : '--');
        const jbText =
          fmtMs(lastClientDiag.jbMs) +
          '/' +
          fmtMs(lastClientDiag.jbTargetMs) +
          '/' +
          fmtMs(lastClientDiag.jbMinMs);
        const jbSetText =
          typeof lastClientDiag.jbSettingMs === 'number' ? lastClientDiag.jbSettingMs + 'ms' : '--';
        const dropped = typeof lastClientDiag.dropped === 'number' ? lastClientDiag.dropped : '--';
        const freezes = typeof lastClientDiag.freezes === 'number' ? lastClientDiag.freezes : '--';
        line2 =
          '接收端(手机)：解码 ' +
          rxFpsText +
          decDetail +
          ' · 缓冲(实/标/底)：' +
          jbText +
          ' (档位:' +
          jbSetText +
          ') · 掉帧：' +
          dropped +
          ' · 卡顿：' +
          freezes;
      }

      if (!document.hidden && rtcStatsEl) {
        rtcStatsEl.style.color = color;
        rtcStatsEl.textContent = line1 + '\n' + line2;
        updateTelemetryKpis({
          fps: fpsText,
          encoder: [codecLabel !== '--' ? codecLabel : '', implStr].filter(Boolean).join(' ') || '--',
          rtt: rttText,
          bitrate: bitrateText,
          tone: kpiTone,
        });
      }

      const activeTrackForAbr =
        (videoSender && videoSender.track) || (localStream && localStream.getVideoTracks()[0]) || null;
      const trackSettings =
        activeTrackForAbr && typeof activeTrackForAbr.getSettings === 'function'
          ? activeTrackForAbr.getSettings()
          : null;
      const appliedScale = clampScaleDownBy(abr.state.adaptiveScaleDownBy);
      const sourceWidth =
        trackSettings && Number.isFinite(trackSettings.width) && trackSettings.width > 0
          ? trackSettings.width
          : frameW
            ? Math.round(frameW * appliedScale)
            : null;
      const sourceHeight =
        trackSettings && Number.isFinite(trackSettings.height) && trackSettings.height > 0
          ? trackSettings.height
          : frameH
            ? Math.round(frameH * appliedScale)
            : null;

      const isMachSession = Boolean(activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH);
      const cruiseSfb = isMachSession ? null : getCruiseStaticBoost();
      if (activeMachNativeNegotiation && iceRttSample.fresh && iceRttSample.rttMs > 0) {
        machHostPipeline.handleRttFeedback(iceRttSample.rttMs);
      }
      if (isMachSession) {
        renderHostRemoteMachBanner(txMbps);
      } else {
        if (cruiseSfb) {
          const rttLimitNow = isLanLikeConnection() ? 60 : 280;
          const freshCli = Boolean(lastClientDiag && Date.now() - lastClientDiagAt < 5000);
          const jbBloatedNow = Boolean(freshCli && lastClientDiag.jbBloated === true);
          let effectiveDroppedDelta = 0;
          if (freshCli && typeof lastClientDiag.dropped === 'number') {
            if (staticBoostPrevClientDropped !== null && lastClientDiag.dropped >= staticBoostPrevClientDropped) {
              effectiveDroppedDelta = lastClientDiag.dropped - staticBoostPrevClientDropped;
            }
            staticBoostPrevClientDropped = lastClientDiag.dropped;
          }
          const sfbDecision = cruiseSfb.evaluate({
            nowMs: Date.now(),
            lastRemoteInputAt,
            txKbps,
            txFps: fps,
            currentTargetKbps: abr.state.currentTargetKbps,
            baseMaxKbps: abr.state.baseMaxKbps,
            currentScaleDownBy: abr.state.adaptiveScaleDownBy,
            rttMs,
            rttLimit: rttLimitNow,
            clientJbBloated: jbBloatedNow,
            effectiveDropped: effectiveDroppedDelta,
            limitReason,
            hostInSecureDesktop,
            hasActivePeer,
          });
          if (sfbDecision.actionKind === 'enter_boost') {
            const activeVtBoost = localStream && localStream.getVideoTracks()[0];
            if (activeVtBoost && activeVtBoost.contentHint !== 'detail') {
              try {
                activeVtBoost.contentHint = 'detail';
              } catch {}
            }
            await applyVideoParameters(
              sfbDecision.targetKbps || abr.state.currentTargetKbps,
              sfbDecision.targetFps || 12,
              1.0
            );
            startStaticBoostMotionPoll();
          } else if (sfbDecision.actionKind === 'exit_boost') {
            stopStaticBoostMotionPoll();
            // B2-8: Always clear idle throttle and keep abr.state.adaptiveScaleDownBy in sync on SFB exit.
            isIdleThrottled = false;
            const restoreScale =
              sfbDecision.scaleDownBy !== undefined ? sfbDecision.scaleDownBy : abr.state.adaptiveScaleDownBy;
            abr.state.adaptiveScaleDownBy = restoreScale;
            await applyVideoParameters(
              abr.state.currentTargetKbps,
              abr.state.adaptiveFpsCap || captureMaxFps(),
              restoreScale
            );
          }
        }

        const isStaticBoostActive = Boolean(cruiseSfb && cruiseSfb.isActive());
        const abrAdjustment = abr.evaluate({
          hasActivePeer,
          hasPc: Boolean(pc),
          hasVideoSender: Boolean(videoSender),
          isIdleThrottled,
          hostInSecureDesktop,
          isLanLike: isLanLikeConnection(),
          captureMaxFps: captureMaxFps(),
          sourceWidth,
          sourceHeight,
          limitReason,
          encodeMs,
          rttMs,
          txFps: fps,
          txKbps,
          lastClientDiag,
          lastClientDiagAt,
          isStaticBoostActive,
        });
        if (abrAdjustment) {
          if (isStaticBoostActive && abrAdjustment.action === 'step_down' && cruiseSfb) {
            stopStaticBoostMotionPoll();
            cruiseSfb.reset();
            await applyVideoParameters(
              abrAdjustment.targetKbps,
              abrAdjustment.fps,
              abrAdjustment.scaleDownBy !== undefined ? abrAdjustment.scaleDownBy : abr.state.adaptiveScaleDownBy
            );
          } else if (isStaticBoostActive && abrAdjustment.action === 'ramp_up') {
            // Preserve 12fps static_boost and 1.0x scale while letting ABR raise the bitrate budget (capped by baseMaxKbps)
            await applyVideoParameters(
              Math.min(abr.state.baseMaxKbps, Math.max(abrAdjustment.targetKbps, 3500)),
              12,
              1.0
            );
          } else {
            await applyVideoParameters(
              abrAdjustment.targetKbps,
              abrAdjustment.fps,
              abrAdjustment.scaleDownBy !== undefined ? abrAdjustment.scaleDownBy : abr.state.adaptiveScaleDownBy
            );
          }
        }

        const hevcGuard = evaluateCruiseHevcOverload({
          activeCodec: codecMime || '',
          powerEfficient:
            outboundStat && typeof outboundStat.powerEfficientEncoder === 'boolean'
              ? outboundStat.powerEfficientEncoder
              : null,
          encodeMs,
          overloadStreak: cruiseHevcOverloadStreak,
          txKbps,
          targetKbps: abr.state.currentTargetKbps,
          txFps: fps,
          scaleDownBy: getEffectiveCruiseScaleDownBy(),
          frameWidth: frameW,
          sourceWidth,
        });
        cruiseHevcOverloadStreak = hevcGuard.nextStreak;
        if (hevcGuard.shouldFallbackH264 && !cruiseHevcFallbackReason) {
          cruiseHevcFallbackReason = hevcGuard.reason;
        }
      }

      const effectiveScaleDiag = getEffectiveCruiseScaleDownBy();
      const staticBoostActiveDiag = Boolean(cruiseSfb && cruiseSfb.isActive());

      const isMachNativeLive = Boolean(
        activeMachNativeNegotiation && activeMachNativeNegotiation.pipeline === 'mach_native'
      );
      const machStatsDiag = isMachNativeLive ? machHostPipeline.getStats() : null;
      const sidecarStatsDiag = isMachNativeLive ? lastMachNativeStats : null;
      const diagW = isMachNativeLive
        ? (sidecarStatsDiag && Number(sidecarStatsDiag.width)) ||
          (machStatsDiag && machStatsDiag.currentEncodedWidth) ||
          frameW
        : frameW;
      const diagH = isMachNativeLive
        ? (sidecarStatsDiag && Number(sidecarStatsDiag.height)) ||
          (machStatsDiag && machStatsDiag.currentEncodedHeight) ||
          frameH
        : frameH;
      const diagTxFps =
        isMachNativeLive && sidecarStatsDiag && Number.isFinite(Number(sidecarStatsDiag.fps))
          ? Number(sidecarStatsDiag.fps)
          : fps;
      const diagTxKbps = isMachNativeLive && machStatsDiag ? machStatsDiag.actualTxKbps : txKbps;
      const diagTxMbps =
        typeof diagTxKbps === 'number' && Number.isFinite(diagTxKbps)
          ? Math.round((diagTxKbps / 1000) * 100) / 100
          : txMbps;
      const diagMachEncodeMs =
        isMachNativeLive && sidecarStatsDiag && Number.isFinite(Number(sidecarStatsDiag.avgEncMs))
          ? Number(sidecarStatsDiag.avgEncMs)
          : null;

      if (!isMachSession && !isMachNativeLive && videoSender) {
        const nowSw = Date.now();
        const isSwOrSlowEnc =
          (outboundStat && outboundStat.powerEfficientEncoder === false) ||
          (typeof encodeMs === 'number' && Number.isFinite(encodeMs) && encodeMs > 18);
        if (isSwOrSlowEnc) {
          cruiseSwEncodeGoodSinceMs = 0;
          if (!cruiseSwEncodeBadSinceMs) cruiseSwEncodeBadSinceMs = nowSw;
          if (!cruiseSwEncodeWarnActive && nowSw - cruiseSwEncodeBadSinceMs >= 5000) {
            cruiseSwEncodeWarnActive = true;
            if (!staticBoostActiveDiag) {
              applyVideoParameters(
                abr.state.currentTargetKbps,
                abr.state.adaptiveFpsCap || getEffectiveCaptureMaxFps(),
                Math.max(abr.state.adaptiveScaleDownBy || 1.0, 1.5)
              ).catch(() => {});
            }
          }
        } else {
          cruiseSwEncodeBadSinceMs = 0;
          if (cruiseSwEncodeWarnActive) {
            if (!cruiseSwEncodeGoodSinceMs) cruiseSwEncodeGoodSinceMs = nowSw;
            if (nowSw - cruiseSwEncodeGoodSinceMs >= 6000) {
              cruiseSwEncodeWarnActive = false;
              cruiseSwEncodeGoodSinceMs = 0;
              applyVideoParameters(
                abr.state.currentTargetKbps,
                abr.state.adaptiveFpsCap || getEffectiveCaptureMaxFps(),
                abr.state.adaptiveScaleDownBy
              ).catch(() => {});
            }
          }
        }
      }

      if (reliableDc && reliableDc.readyState === 'open') {
        const activeVt = localStream && localStream.getVideoTracks()[0];
        reliableDc.send(
          JSON.stringify({
            t: 'diag:tx',
            txFps: diagTxFps,
            targetFps: activeSessionTargetFps,
            encodeMs: isMachNativeLive ? diagMachEncodeMs : encodeMs,
            encoder: isMachNativeLive ? 'AirDeskMachSidecar' : encoderImpl,
            hw: isMachNativeLive
              ? true
              : (outboundStat && typeof outboundStat.powerEfficientEncoder === 'boolean'
                ? outboundStat.powerEfficientEncoder
                : null),
            swEncodeWarn: Boolean(!isMachSession && !isMachNativeLive && cruiseSwEncodeWarnActive),
            codec: isMachNativeLive ? (activeMachNativeNegotiation.codec || codecMime) : codecMime,
            profile: isMachNativeLive ? null : codecProfile,
            txKbps: diagTxKbps,
            txMbps: diagTxMbps,
            targetKbps: isMachNativeLive && machStatsDiag
              ? machStatsDiag.currentBitrateKbps
              : isMachSession
                ? activeTargetBitrateKbps
                : abr.state.currentTargetKbps,
            effectiveBitrateKbps: isMachNativeLive && machStatsDiag
              ? machStatsDiag.currentBitrateKbps
              : activeTargetBitrateKbps,
            engineMode: activeSessionEngine ? activeSessionEngine.mode : ENGINE_MODES.CRUISE,
            capReason: activeSessionCapReason,
            abrState: isMachNativeLive
              ? (machStatsDiag && machStatsDiag.isWanPath ? 'mach_wan' : 'mach_lan')
              : isMachSession
                ? 'mach_locked'
                : abr.state.state,
            scaleDownBy: effectiveScaleDiag,
            staticBoostActive: staticBoostActiveDiag,
            codecFallbackReason: isMachSession ? null : cruiseHevcFallbackReason,
            w: diagW,
            h: diagH,
            sourceW: (sidecarStatsDiag && Number(sidecarStatsDiag.srcW)) || sourceWidth,
            sourceH: (sidecarStatsDiag && Number(sidecarStatsDiag.srcH)) || sourceHeight,
            limit: isMachNativeLive ? 'none' : limitReason,
            rttMs,
            contentHint: (activeVt && activeVt.contentHint) || '',
          })
        );
      }

      // Mirror the same observation into the host process so /api/health can
      // answer "which encoder is actually running, and is it hardware?".
      // Throttled: this only needs to be fresh enough to read by hand.
      if (
        (outboundStat || isMachNativeLive) &&
        window.airdeskAPI &&
        typeof window.airdeskAPI.reportEncoderDiag === 'function' &&
        Date.now() - lastEncoderDiagAt >= 2000
      ) {
        lastEncoderDiagAt = Date.now();
        const activeVtDiag = localStream && localStream.getVideoTracks()[0];
        const machStats = machStatsDiag;
        const sidecarStats = sidecarStatsDiag;
        window.airdeskAPI
          .reportEncoderDiag({
            encoder: isMachNativeLive ? 'AirDeskMachSidecar' : (encoderImpl || null),
            hw: isMachNativeLive
              ? true
              : (outboundStat && typeof outboundStat.powerEfficientEncoder === 'boolean'
                ? outboundStat.powerEfficientEncoder
                : null),
            codec: isMachNativeLive
              ? (activeMachNativeNegotiation.codec || codecMime || null)
              : (codecMime || null),
            profile: isMachNativeLive ? null : (codecProfile || null),
            txFps: isMachNativeLive && sidecarStats && Number.isFinite(Number(sidecarStats.fps))
              ? Number(sidecarStats.fps)
              : fps,
            encodeMs: isMachNativeLive ? diagMachEncodeMs : encodeMs,
            w: diagW,
            h: diagH,
            sourceW: (sidecarStats && Number(sidecarStats.srcW)) || sourceWidth,
            sourceH: (sidecarStats && Number(sidecarStats.srcH)) || sourceHeight,
            txKbps: isMachNativeLive && machStats ? machStats.actualTxKbps : txKbps,
            rttMs,
            abrKbps: isMachNativeLive && machStats ? machStats.currentBitrateKbps : abr.state.currentTargetKbps,
            abrState: isMachNativeLive
              ? (machStats && machStats.isWanPath ? 'mach_wan' : 'mach_lan')
              : abr.state.state,
            scaleDownBy: effectiveScaleDiag,
            limit: isMachNativeLive ? 'none' : limitReason,
            contentHint: (activeVtDiag && activeVtDiag.contentHint) || '',
            pipeline: isMachNativeLive
              ? 'mach_native'
              : (activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH ? 'mach_webrtc' : 'cruise_webrtc'),
            chroma: isMachNativeLive ? activeMachNativeNegotiation.chroma || null : null,
            bitDepth: isMachNativeLive ? activeMachNativeNegotiation.bitDepth || null : null,
            captureApi: isMachNativeLive ? activeMachNativeNegotiation.captureApi || null : null,
            isWanPath: isMachNativeLive && machStats ? Boolean(machStats.isWanPath) : Boolean(activePeerIsOverlay),
            droppedDeltaFrames: isMachNativeLive && machStats ? machStats.droppedDeltaFrames : null,
            congestionCeilingKbps: isMachNativeLive && machStats ? machStats.congestionCeilingKbps : null,
            machTimeline: isMachNativeLive ? machHostPipeline.getTimeline(120) : null,
            rx: lastClientDiag && Date.now() - lastClientDiagAt < 5000 ? lastClientDiag : null,
          })
          .catch(() => {});
      }

      const lanDirectNow = isLanLikeConnection();
      if (
        isIdleThrottled &&
        hasActivePeer &&
        videoSender &&
        (lanDirectNow ||
          (typeof txKbps === 'number' &&
            Number.isFinite(txKbps) &&
            txKbps > Math.max(1200, Math.round((abr.state.currentTargetKbps || 4000) * 0.45))))
      ) {
        isIdleThrottled = false;
        applyVideoParameters(
          abr.state.currentTargetKbps,
          abr.state.adaptiveFpsCap || captureMaxFps(),
          getEffectiveCruiseScaleDownBy()
        ).catch(() => {});
      } else if (
        !lanDirectNow &&
        (!activeSessionEngine || activeSessionEngine.allowIdleThrottle()) &&
        enableIdleFpsSaverCheckbox &&
        enableIdleFpsSaverCheckbox.checked &&
        hasActivePeer &&
        videoSender &&
        !isIdleThrottled &&
        Date.now() - lastRemoteInputAt > 12000
      ) {
        isIdleThrottled = true;
        applyVideoParameters(
          abr.state.currentTargetKbps,
          8,
          getEffectiveCruiseScaleDownBy()
        ).catch(() => {});
      }

      if (
        enableAutoClipboardCheckbox &&
        enableAutoClipboardCheckbox.checked &&
        activeSessionCapabilities.clipboardSync &&
        currentControlEnabled &&
        reliableDc &&
        reliableDc.readyState === 'open' &&
        !syncingClipboardPending
      ) {
        syncingClipboardPending = true;
        window.airdeskAPI
          .readClipboard()
          .then((clipRes) => {
            const txt = clipRes && typeof clipRes.text === 'string' ? clipRes.text : '';
            const evalRes = hostClipboardSync.evaluateHostPoll(txt);
            if (evalRes.shouldPush && reliableDc && reliableDc.readyState === 'open') {
              reliableDc.send(JSON.stringify({ t: 'clip:data', text: evalRes.text, auto: true }));
            }
          })
          .catch(() => {})
          .finally(() => {
            syncingClipboardPending = false;
          });
      }
    } catch {
      // Ignore transient stats error
    }
  }, 2000);
}

function restoreSavedContentHintSelect() {
  if (!contentHintSelect) return;
  const savedHint = localStorage.getItem(STORAGE_HINT_KEY);
  // Migrate stale persisted 'motion' (from older builds) back to 'auto' so
  // Electron/Chromium does not stay trapped in OpenH264 software encoding.
  if (savedHint === 'motion') {
    localStorage.setItem(STORAGE_HINT_KEY, 'auto');
    contentHintSelect.value = 'auto';
    return;
  }
  contentHintSelect.value =
    savedHint === 'detail' || savedHint === 'auto' ? savedHint : 'auto';
}

function cleanupPeerConnection(scheduleIdleRelease = true, { preserveSessionPolicy = false } = {}) {
  if (disconnectGraceTimer) {
    clearTimeout(disconnectGraceTimer);
    disconnectGraceTimer = null;
  }
  mediaCapture.clearWarmDisplayTracks();
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  prevOutboundSnap = null;
  lastClientDiag = null;
  lastClientDiagAt = 0;
  isIdleThrottled = false;
  resetAdaptiveBitrate();
  lastRemoteInputAt = Date.now();
  hostClipboardSync.reset();
  if (!preserveSessionPolicy) {
    activeSessionEphemeral = false;
    activeSessionMediaMode = 'av';
    activeSessionCapabilities = { fileTransfer: true, clipboardSync: true, agentBridge: 'off', agentWssFallback: false };
    syncSessionCapabilitiesToMain();
  }
  syncingClipboardPending = false;
  fileTransfer.cleanupOnDisconnect();
  clearMobileAgentBridge();
  hostAgentRpc.detachChannel('peer_cleanup');
  if (hostAgentWssE2ee) {
    try {
      hostAgentWssE2ee.close('peer_cleanup');
    } catch {}
    hostAgentWssE2ee = null;
  }
  if (agentDc) {
    try {
      agentDc.close();
    } catch {}
    agentDc = null;
  }
  rtcStatsEl.textContent = '';
  updateTelemetryKpis();
  pendingIceCandidates = [];
  hasActivePeer = false;
  if (reliableDc) {
    reliableDc.close();
    reliableDc = null;
  }
  if (unreliableDc) {
    unreliableDc.close();
    unreliableDc = null;
  }
  stopMachNativeSession('pc_cleanup', false);
  if (pc) {
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.ondatachannel = null;
    pc.close();
    pc = null;
  }
  videoSender = null;
  lastAppliedVideoParams = null;
  audioSender = null;
  restoreSavedContentHintSelect();
  stopStaticBoostMotionPoll();
  staticBoostPrevClientDropped = null;
  cruiseHevcOverloadStreak = 0;
  cruiseHevcFallbackReason = null;
  cruiseSwEncodeBadSinceMs = 0;
  cruiseSwEncodeGoodSinceMs = 0;
  cruiseSwEncodeWarnActive = false;
  const sfbReset = getCruiseStaticBoost();
  if (sfbReset && typeof sfbReset.reset === 'function') sfbReset.reset();
  mediaCapture.applyContentHintToActiveTrack();
  updateControlButtonUi();
  if (scheduleIdleRelease) {
    mediaCapture.scheduleIdleCaptureRelease(20000);
  } else {
    mediaCapture.cancelIdleCaptureRelease();
  }
}

function getChannelWs(channel) {
  return channel === 'relay' ? relayWs : channel === 'lan' ? localWs : null;
}

function setChannelWs(channel, sock) {
  if (channel === 'relay') relayWs = sock;
  else if (channel === 'lan') localWs = sock;
  if (activeSignalingChannel === channel) {
    activeSignalingWs = sock;
  }
}

function sendOnChannel(channel, obj) {
  const sock = getChannelWs(channel);
  if (sock && sock.readyState === WebSocket.OPEN) {
    sock.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function sendOnActiveSignaling(obj) {
  const sock = activeSignalingWs || getChannelWs(activeSignalingChannel);
  if (sock && sock.readyState === WebSocket.OPEN) {
    sock.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function sendOnAllOpenSignaling(obj) {
  let sent = false;
  const payload = JSON.stringify(obj);
  for (const sock of [relayWs, localWs]) {
    if (sock && sock.readyState === WebSocket.OPEN) {
      sock.send(payload);
      sent = true;
    }
  }
  return sent;
}

function updateDualLanUi() {
  if (!dualLanRow || !dualLanInfoText) return;
  const isDualRemote =
    isHosting &&
    signalingModeSelect &&
    signalingModeSelect.value === 'remote' &&
    enableLocalLanAlongsideRelay &&
    localSignalingInfo &&
    /^\d{6}$/.test(localPairCode);
  if (!isDualRemote) {
    dualLanRow.style.display = 'none';
    dualLanInfoText.textContent = '';
    return;
  }
  const lanUrl = localSignalingInfo.preferredHttpUrl || 'http://127.0.0.1:47820';
  dualLanInfoText.textContent = '局域网直连：' + lanUrl + ' · 本地码: ' + localPairCode;
  dualLanRow.style.display = 'flex';
}

function evictExistingSessionIfNeeded(nextChannel, reason) {
  if (activeSignalingChannel && activeSignalingChannel !== nextChannel) {
    sendOnChannel(activeSignalingChannel, { type: 'session:close', reason });
    if (activeSignalingChannel === 'relay') {
      activeRelaySessionToken = '';
    }
    hasActivePeer = false;
    currentControlEnabled = false;
    activePeerIsOverlay = false;
    cleanupPeerConnection(false);
  }
}

const relaySignalingClient = createSignalingClient({
  reconnectDelaysMs: WS_RECONNECT_DELAYS_MS,
  heartbeatIntervalMs: 25000,
  pongTimeoutMs: 10000,
  onOpen: (sock) => {
    if (!isHosting || isManualStop) {
      try {
        sock.close();
      } catch {}
      return;
    }
    setChannelWs('relay', sock);
    const hasLivePc = Boolean(pc && pc.connectionState !== 'closed');
    const createPayload = {
      type: 'host:create',
      protoVersion: 2,
      hostLabel: cachedHostname || 'AirDesk Desktop',
      audioEnabled: Boolean(enableAudioCheckbox && enableAudioCheckbox.checked),
      capabilities: buildHostSessionCapabilities(false),
      ...(cachedHostVideoEncoders ? { hostVideoEncoders: cachedHostVideoEncoders } : {}),
      ...(cachedHostPlatform ? { hostPlatform: cachedHostPlatform } : {}),
      ...(cachedHostMachNative ? { hostMachNative: cachedHostMachNative } : {}),
    };
    if (activeSignalingChannel === 'relay' && hasLivePc) {
      createPayload.resumeIfActive = true;
    }
    if (hostIdentity && hostIdentity.hostId && hostIdentity.hostSecret) {
      createPayload.hostId = hostIdentity.hostId;
      createPayload.hostSecret = hostIdentity.hostSecret;
    }
    const rk = relayAccessKeyInput ? relayAccessKeyInput.value.trim() : '';
    if (rk) createPayload.accessKey = rk;
    sock.send(JSON.stringify(createPayload));
  },
  onError: (_err, attempt, syncFailure) => {
    if (syncFailure) {
      if (signalingModeSelect.value === 'remote' && isHosting && !isManualStop) {
        relaySignalingClient.scheduleReconnect(activeSignalingUrl, { enableHeartbeat: true });
      }
      return;
    }
    if (attempt === 0) {
      showNotice('公网信令连接出现异常，请检查服务器地址或网络连通性');
    }
  },
  onReconnectScheduled: (delayMs, attempt) => {
    const hasLivePc = Boolean(pc && pc.connectionState !== 'closed');
    if (activeSignalingChannel === 'lan' && hasLivePc) {
      return;
    }
    if (!hasLivePc) {
      setLivePill('waiting', '重连中');
      statusEl.textContent =
        '公网信令连接断开，' +
        Math.round(delayMs / 1000) +
        ' 秒后自动重连 (第 ' +
        attempt +
        ' 次)...';
    } else if (activeSignalingChannel === 'relay') {
      statusEl.textContent =
        '公网信令通道闪断，画面保持中，正在后台重连信令 (第 ' + attempt + ' 次)...';
    }
  },
  onClose: (ev) => {
    setChannelWs('relay', null);
    if (isManualStop || !isHosting) return;
    if (ev && ev.code === 4003) {
      if (activeSignalingChannel === 'lan') {
        showNotice('中继密钥或主机身份校验失败（局域网直连会话保持中）');
        relaySignalingClient.stop();
        return;
      }
      stopHost('中继密钥或主机身份校验失败，已停止共享');
      return;
    }
    if (pendingApprovalChannel === 'relay') {
      hasPendingApproval = false;
      pendingApprovalClient = null;
      pendingApprovalChannel = null;
      approvalCard.style.display = 'none';
    }
    if (activeSignalingChannel === 'relay') {
      const hasLivePc = Boolean(pc && pc.connectionState !== 'closed');
      if (hasLivePc) {
        statusEl.textContent = '公网信令通道闪断，画面保持中，正在后台重连信令...';
        relaySignalingClient.scheduleReconnect(activeSignalingUrl, { enableHeartbeat: true });
        return;
      }
      hasActivePeer = false;
      currentControlEnabled = false;
      activePeerIsOverlay = false;
      activeRelaySessionToken = '';
      activeSignalingChannel = null;
      activeSignalingWs = null;
      cleanupPeerConnection(false);
      mediaCapture.releaseLocalCaptureMedia();
      window.airdeskAPI.setSessionActive(false).catch(() => {});
      updateControlButtonUi();
    }
    if (activeSignalingChannel !== 'lan') {
      relayPairCode = '';
      pairCodeEl.textContent = '------';
      renderPairQr('').catch(() => {});
    }
    if (relayFatalErrorMsg) {
      statusEl.textContent = relayFatalErrorMsg;
      return;
    }
    relaySignalingClient.scheduleReconnect(activeSignalingUrl, { enableHeartbeat: true });
  },
  onMessage: async (msg, sock) => {
    await handleSignalingMessage('relay', msg, sock);
  },
});

const localSignalingClient = createSignalingClient({
  reconnectDelaysMs: WS_RECONNECT_DELAYS_MS,
  heartbeatIntervalMs: 25000,
  pongTimeoutMs: 10000,
  onOpen: (sock) => {
    if (!isHosting || isManualStop) {
      try {
        sock.close();
      } catch {}
      return;
    }
    setChannelWs('lan', sock);
    const createPayload = {
      type: 'host:create',
      protoVersion: 2,
      hostLabel: cachedHostname || 'AirDesk Desktop',
      audioEnabled: Boolean(enableAudioCheckbox && enableAudioCheckbox.checked),
      capabilities: buildHostSessionCapabilities(false),
      ...(cachedHostVideoEncoders ? { hostVideoEncoders: cachedHostVideoEncoders } : {}),
      ...(cachedHostPlatform ? { hostPlatform: cachedHostPlatform } : {}),
      ...(cachedHostMachNative ? { hostMachNative: cachedHostMachNative } : {}),
    };
    if (hostIdentity && hostIdentity.hostId && hostIdentity.hostSecret) {
      createPayload.hostId = hostIdentity.hostId;
      createPayload.hostSecret = hostIdentity.hostSecret;
    }
    if (localSignalingInfo && localSignalingInfo.localHostToken) {
      createPayload.localHostToken = localSignalingInfo.localHostToken;
    }
    sock.send(JSON.stringify(createPayload));
  },
  onError: (err, attempt, syncFailure) => {
    if (syncFailure) {
      if (signalingModeSelect.value === 'remote') {
        if (isHosting && !isManualStop && enableLocalLanAlongsideRelay && activeLocalSignalingUrl) {
          localSignalingClient.scheduleReconnect(activeLocalSignalingUrl, { enableHeartbeat: false });
        }
      } else {
        stopHost('本地信令连接创建失败：' + (err && err.message ? err.message : err));
      }
      return;
    }
    if (attempt === 0 && signalingModeSelect.value === 'local') {
      showNotice('本地信令连接出现异常，请检查防火墙或端口占用');
    }
  },
  onClose: () => {
    setChannelWs('lan', null);
    localPairCode = '';
    updateDualLanUi();
    if (isManualStop || !isHosting) return;
    if (pendingApprovalChannel === 'lan') {
      hasPendingApproval = false;
      pendingApprovalClient = null;
      pendingApprovalChannel = null;
      approvalCard.style.display = 'none';
    }
    if (signalingModeSelect.value === 'remote') {
      if (activeSignalingChannel === 'lan') {
        hasActivePeer = false;
        currentControlEnabled = false;
        activePeerIsOverlay = false;
        activeSignalingChannel = null;
        activeSignalingWs = null;
        cleanupPeerConnection(true);
        window.airdeskAPI.setSessionActive(false).catch(() => {});
        updateControlButtonUi();
        if (relayPairCode) {
          setLivePill('waiting', '待连接');
        }
      }
      if (enableLocalLanAlongsideRelay && activeLocalSignalingUrl) {
        localSignalingClient.scheduleReconnect(activeLocalSignalingUrl, { enableHeartbeat: false });
      }
      return;
    }
    stopHost('信令连接已断开，已自动释放采集并切回只读');
  },
  onMessage: async (msg, sock) => {
    await handleSignalingMessage('lan', msg, sock);
  },
});

async function stopHost(reason) {
  isManualStop = true;
  mediaCapture.bumpSessionGen();
  isHosting = false;
  if (window.airdeskAPI.setHostingActive) {
    window.airdeskAPI.setHostingActive(false).catch(() => {});
  }
  hasPendingApproval = false;
  pendingApprovalClient = null;
  pendingApprovalChannel = null;
  hasActivePeer = false;
  activePeerIsOverlay = false;
  activeRelaySessionToken = '';
  activeSignalingChannel = null;
  activeSignalingWs = null;
  relayPairCode = '';
  localPairCode = '';
  currentControlEnabled = false;
  remoteIceServers = [];
  mediaCapture.cancelIdleCaptureRelease();
  if (secureDesktopRecoverTimer) {
    clearTimeout(secureDesktopRecoverTimer);
    secureDesktopRecoverTimer = null;
  }
  mediaCapture.clearRecoverTimer();
  await window.airdeskAPI.setSessionActive(false);
  cleanupPeerConnection(false);
  relayWs = null;
  localWs = null;
  relaySignalingClient.stop({
    closePayload: { type: 'session:close', reason: reason || '电脑端已停止共享' },
  });
  localSignalingClient.stop({
    closePayload: { type: 'session:close', reason: reason || '电脑端已停止共享' },
  });
  mediaCapture.releaseLocalCaptureMedia();
  approvalCard.style.display = 'none';
  pairCodeEl.textContent = '------';
  updateDualLanUi();
  await renderPairQr('');
  setLivePill('', '未启动');
  btnStart.disabled = false;
  btnStop.disabled = true;
  updateControlButtonUi();
  statusEl.textContent = reason || '已停止并释放屏幕采集';
}

function buildIceServers() {
  return resolveChannelIceServers({
    activeSignalingChannel,
    signalingMode: signalingModeSelect ? signalingModeSelect.value : 'local',
    lanNoStun: Boolean(lanNoStunCheckbox && lanNoStunCheckbox.checked),
    activePeerIsOverlay,
    remoteIceServers,
    customIceServers: parseIceServerInput(customStunInput ? customStunInput.value : ''),
  });
}

function connectLocalSignalingSocket() {
  if (!isHosting || isManualStop) return;
  const port = (localSignalingInfo && localSignalingInfo.port) || 47820;
  activeLocalSignalingUrl = 'ws://127.0.0.1:' + port + '/ws/signaling';
  localWs = null;
  localSignalingClient.connect(activeLocalSignalingUrl, { enableHeartbeat: false });
}

async function startHost() {
  if (isHosting || isStartingHost) return;
  isStartingHost = true;
  try {
    await startHostInner();
  } finally {
    isStartingHost = false;
  }
}

function buildHostSessionCapabilities(isEphemeral = false) {
  const agentBridge = normalizeAgentBridgeMode(currentHostAgentBridgeMode, isEphemeral);
  return {
    fileTransfer: !isEphemeral,
    clipboardSync: !isEphemeral,
    agentBridge,
    agentWssFallback: !isEphemeral && agentBridge !== 'off',
  };
}

async function startHostInner() {
  isManualStop = false;
  relayFatalErrorMsg = '';
  relaySignalingClient.resetReconnectAttempts();
  relaySignalingClient.clearReconnectTimer();
  localSignalingClient.resetReconnectAttempts();
  localSignalingClient.clearReconnectTimer();
  mediaCapture.bumpSessionGen();
  remoteIceServers = [];
  activeSignalingChannel = null;
  activeSignalingWs = null;
  pendingApprovalChannel = null;
  relayPairCode = '';
  localPairCode = '';
  localStorage.setItem(STORAGE_MODE_KEY, signalingModeSelect.value);
  if (signalingModeSelect.value === 'local') {
    localSignalingInfo = await window.airdeskAPI.startLocalSignaling(47820);
    serverInput.value = localSignalingInfo.preferredHttpUrl;
  }
  const rawServer = serverInput.value.trim();
  if (!rawServer) {
    showNotice('请先填写你的 AirDesk 信令服务器地址，或切换为「内置本地信令」');
    return;
  }
  if (signalingModeSelect.value === 'remote') {
    localStorage.setItem(STORAGE_SERVER_KEY, rawServer);
  }
  if (customStunInput) {
    localStorage.setItem(STORAGE_ICE_KEY, customStunInput.value.trim());
  }
  if (relayAccessKeyInput) {
    localStorage.setItem(STORAGE_RELAY_KEY, relayAccessKeyInput.value.trim());
  }

  const wsUrl = normalizeSignalingWsUrl({ mode: 'relay', relayUrl: rawServer });
  try {
    const parsedWs = new URL(wsUrl);
    if (parsedWs.protocol !== 'ws:' && parsedWs.protocol !== 'wss:') {
      throw new Error('不支持的协议 ' + parsedWs.protocol);
    }
  } catch (err) {
    mediaCapture.releaseLocalCaptureMedia();
    isHosting = false;
    btnStart.disabled = false;
    btnStop.disabled = true;
    updateControlButtonUi();
    showNotice('信令地址格式无效（需以 http://、https://、ws:// 或 wss:// 开头）：' + err.message);
    return;
  }

  isHosting = true;
  if (window.airdeskAPI.setHostingActive) {
    window.airdeskAPI.setHostingActive(true).catch(() => {});
  }
  setLivePill('waiting', '待连接');
  btnStart.disabled = true;
  btnStop.disabled = false;
  updateControlButtonUi();
  if (signalingModeSelect.value === 'local') {
    connectLocalSignalingSocket();
    statusEl.textContent = '正在连接内置本地信令...';
  } else {
    connectSignalingSocket(wsUrl);
    if (enableLocalLanAlongsideRelay) {
      try {
        localSignalingInfo = await window.airdeskAPI.startLocalSignaling(47820);
        if (isHosting && !isManualStop) {
          connectLocalSignalingSocket();
        }
      } catch (err) {
        console.warn('[AirDesk DualMode] Failed to start local LAN signaling alongside relay:', err);
      }
    }
  }
}

function connectSignalingSocket(wsUrl) {
  if (!isHosting || isManualStop) return;
  activeSignalingUrl = wsUrl;
  relayWs = null;
  const attempt = relaySignalingClient.getReconnectAttempt();
  statusEl.textContent =
    attempt > 0
      ? '正在尝试重新连接公网信令服务器 (第 ' + attempt + ' 次)...'
      : '正在连接信令服务器...';
  relaySignalingClient.connect(wsUrl, {
    enableHeartbeat: signalingModeSelect.value === 'remote',
  });
}

async function handleSignalingMessage(channel, msg, sock) {
  if (msg.type === 'ws:pong') {
    return;
  } else if (msg.type === 'error') {
    if (channel === 'lan' && signalingModeSelect.value === 'remote') {
      console.warn('[AirDesk DualMode LAN error]:', msg.message);
      return;
    }
    const errText = msg.message || '信令服务器返回错误';
    showNotice(errText);
    statusEl.textContent = errText;
    if (channel === 'relay' && isNonTransientSignalingError(msg)) {
      relayFatalErrorMsg = errText;
      relaySignalingClient.stop();
      setLivePill('idle', '鉴权失败');
    }
    return;
  } else if (msg.type === 'agent:e2ee_init') {
    const bridgeMode = normalizeAgentBridgeMode(
      activeSessionCapabilities.agentBridge,
      activeSessionEphemeral
    );
    if (activeSessionEphemeral || bridgeMode === 'off') {
      return;
    }
    if (hostAgentWssE2ee && hostAgentWssE2ee.isOpen()) {
      console.warn('[AirDesk Agent E2EE Host]: ignoring duplicate agent:e2ee_init on open channel');
      return;
    }
    try {
      if (hostAgentWssE2ee) {
        hostAgentWssE2ee.close('reinit');
        hostAgentWssE2ee = null;
      }
      const sessionToken =
        channel === 'lan'
          ? (typeof msg.localSessionToken === 'string' && msg.localSessionToken) || ''
          : activeRelaySessionToken || '';
      const e2ee = createAgentWssE2eeChannel({
        role: 'host',
        hostId: (hostIdentity && hostIdentity.hostId) || '',
        sessionToken,
        requireAuth: true,
        sendSignaling: (payload) => sendOnChannel(channel, payload),
        onError: (err) => console.warn('[AirDesk Agent E2EE Host]:', err && err.message ? err.message : err),
      });
      hostAgentWssE2ee = e2ee;
      await e2ee.sendInit();
      await e2ee.handleInit(msg);
      if (hostAgentWssE2ee !== e2ee) return;
      if (!agentDc || agentDc.readyState !== 'open') {
        hostAgentRpc.attachChannel(e2ee.channel);
        hostAgentRpc
          .sendHello({
            role: 'host',
            mode: bridgeMode,
            hostId: (hostIdentity && hostIdentity.hostId) || '',
            transport: 'wss-e2ee',
          })
          .catch(() => {});
      }
    } catch (err) {
      console.warn('[AirDesk Agent E2EE Host init failed]:', err && err.message ? err.message : err);
    }
    return;
  } else if (msg.type === 'agent:e2ee_frame') {
    if (activeSessionEphemeral || !hostAgentWssE2ee) {
      return;
    }
    try {
      await hostAgentWssE2ee.handleFrame(msg);
    } catch (err) {
      console.warn('[AirDesk Agent E2EE Host frame rejected]:', err && err.message ? err.message : err);
    }
    return;
  } else if (msg.type === 'host:created' || msg.type === 'host:code_rotated') {
    if (channel === 'relay') {
      relayFatalErrorMsg = '';
    }
    if (channel === 'lan') {
      localPairCode = msg.code || '';
      if (signalingModeSelect.value === 'remote') {
        updateDualLanUi();
        return;
      }
    } else {
      relayPairCode = msg.code || '';
      if (Array.isArray(msg.iceServers)) {
        remoteIceServers = msg.iceServers;
      }
      const parsedRelayCap = Number(msg.relayMaxBitrateKbps);
      activeRelayMaxBitrateKbps =
        Number.isFinite(parsedRelayCap) && parsedRelayCap > 0 ? Math.round(parsedRelayCap) : null;
    }
    const streamingNow = Boolean(pc && pc.connectionState === 'connected');
    if (streamingNow) {
      setLivePill('live', '串流中');
    } else {
      setLivePill('waiting', '待连接');
    }
    pairCodeEl.textContent = msg.code;
    await renderPairQr(msg.code);
    const hasTurn = remoteIceServers.some((s) => {
      const u = Array.isArray(s.urls) ? s.urls.join(',') : String(s.urls || '');
      return /^turns?:/i.test(u);
    });
    const hostIdNote =
      signalingModeSelect.value === 'remote' && hostIdentity && hostIdentity.hostId
        ? ' · 主机 ID: ' + hostIdentity.hostId
        : '';
    if (streamingNow && msg.resumedActiveClient) {
      statusEl.textContent = '公网信令已静默重连，WebRTC 串流保持中';
    } else {
      statusEl.textContent =
        signalingModeSelect.value === 'local'
          ? '内置本地信令已就绪：手机连接同一热点/Wi-Fi 扫码即可 0 流量直连'
          : (hasTurn
              ? '公网信令已就绪（已配 TURN 中继兜底' + hostIdNote + (enableLocalLanAlongsideRelay ? ' · 已同步开启局域网直连' : '') + '）：等待手机接入...'
              : '公网信令已就绪（STUN P2P 穿透' + hostIdNote + (enableLocalLanAlongsideRelay ? ' · 已同步开启局域网直连' : '') + '）：等待手机接入...');
    }
  } else if (msg.type === 'host:password_challenge_request') {
    const chalRes = await window.airdeskAPI.createPasswordChallenge({
      challengeId: msg.challengeId,
    });
    if (getChannelWs(channel) === sock && sock.readyState === WebSocket.OPEN) {
      sock.send(
        JSON.stringify({
          type: 'host:password_challenge_reply',
          challengeId: msg.challengeId,
          ok: Boolean(chalRes && chalRes.ok),
          nonce: (chalRes && chalRes.nonce) || '',
          salt: (chalRes && chalRes.salt) || '',
          kdf: (chalRes && chalRes.kdf) || 'scrypt',
          n: (chalRes && chalRes.n) || 16384,
          r: (chalRes && chalRes.r) || 8,
          p: (chalRes && chalRes.p) || 1,
          dkLen: (chalRes && chalRes.dkLen) || 32,
          code: (chalRes && chalRes.code) || '',
          message: (chalRes && chalRes.message) || '',
        })
      );
    }
  } else if (msg.type === 'host:password_verify') {
    const clientMeta = msg.client || {};
    const verifyRes = await window.airdeskAPI.verifyPasswordChallenge({
      challengeId: msg.challengeId,
      proof: msg.proof,
      deviceLabel: clientMeta.deviceLabel,
      platformHint: clientMeta.platformHint,
      ipMasked: clientMeta.ipMasked,
    });
    if (verifyRes && verifyRes.ok) {
      evictExistingSessionIfNeeded(channel, '已授权设备通过公网访问密码接管会话');
      activeRelaySessionToken = verifyRes.sessionToken;
      activeSignalingChannel = channel;
      activeSignalingWs = sock;
    }
    if (window.airdeskAPI.getUnattendedPasswordStatus) {
      updateUnattendedPasswordUi(await window.airdeskAPI.getUnattendedPasswordStatus());
    }
    if (getChannelWs(channel) === sock && sock.readyState === WebSocket.OPEN) {
      const pwPayload = {
        type: 'host:password_verified',
        challengeId: msg.challengeId,
        approved: Boolean(verifyRes && verifyRes.ok),
        sessionToken: (verifyRes && verifyRes.sessionToken) || '',
        mode: (verifyRes && verifyRes.mode) || 'full_control',
        capabilities: buildHostSessionCapabilities(false),
        ...(cachedHostVideoEncoders ? { hostVideoEncoders: cachedHostVideoEncoders } : {}),
      ...(cachedHostPlatform ? { hostPlatform: cachedHostPlatform } : {}),
      ...(cachedHostMachNative ? { hostMachNative: cachedHostMachNative } : {}),
        code: (verifyRes && verifyRes.code) || '',
        message: (verifyRes && verifyRes.message) || '',
      };
      if (pwPayload.approved && verifyRes && verifyRes.macAddress) {
        pwPayload.macAddress = verifyRes.macAddress;
      }
      sock.send(JSON.stringify(pwPayload));
    }
  } else if (msg.type === 'host:verify_token') {
    const clientMeta = msg.client || {};
    const verifyRes = await window.airdeskAPI.verifyRelayTrustedToken({
      sessionToken: msg.sessionToken,
      ipMasked: clientMeta.ipMasked,
      deviceLabel: clientMeta.deviceLabel,
      platformHint: clientMeta.platformHint,
    });
    const approved = Boolean(verifyRes && verifyRes.ok);
    const canReattach = Boolean(
      msg.attachExisting === true &&
        approved &&
        pc &&
        pc.signalingState !== 'closed' &&
        activeSignalingChannel === channel &&
        activeRelaySessionToken &&
        activeRelaySessionToken === msg.sessionToken
    );
    if (approved) {
      if (!canReattach) {
        evictExistingSessionIfNeeded(channel, '已信任设备通过另一通道接管会话');
      }
      activeRelaySessionToken = msg.sessionToken;
      activeSignalingChannel = channel;
      activeSignalingWs = sock;
    }
    if (getChannelWs(channel) === sock && sock.readyState === WebSocket.OPEN) {
      const tokenPayload = {
        type: 'host:token_verified',
        verifyId: msg.verifyId,
        approved,
        reattached: canReattach,
        mode: (verifyRes && verifyRes.mode) || 'view_only',
        capabilities: buildHostSessionCapabilities(false),
        ...(cachedHostVideoEncoders ? { hostVideoEncoders: cachedHostVideoEncoders } : {}),
      ...(cachedHostPlatform ? { hostPlatform: cachedHostPlatform } : {}),
      ...(cachedHostMachNative ? { hostMachNative: cachedHostMachNative } : {}),
        reason: (verifyRes && verifyRes.reason) || '',
      };
      if (approved && verifyRes && verifyRes.macAddress) {
        tokenPayload.macAddress = verifyRes.macAddress;
      }
      sock.send(JSON.stringify(tokenPayload));
    }
  } else if (msg.type === 'host:approval_request') {
    if (
      (hasActivePeer && activeSignalingChannel && activeSignalingChannel !== channel) ||
      (hasPendingApproval && pendingApprovalChannel && pendingApprovalChannel !== channel)
    ) {
      if (sock && sock.readyState === WebSocket.OPEN) {
        sock.send(
          JSON.stringify({
            type: 'host:approval_decision',
            approved: false,
            reason: '该电脑当前已有其他通道的活跃连接，请稍后再试',
          })
        );
      }
      return;
    }
    hasPendingApproval = true;
    pendingApprovalChannel = channel;
    pendingApprovalClient = msg.client || null;
    activePeerIsOverlay = Boolean(msg.client && msg.client.isOverlayPeer);
    const reqEphemeral = Boolean(msg.client && msg.client.sessionKind === 'ephemeral');
    if (approvalEphemeralCheck) approvalEphemeralCheck.checked = reqEphemeral;
    if (approvalAllowFileCheck) approvalAllowFileCheck.checked = !reqEphemeral;
    if (approvalAllowClipCheck) approvalAllowClipCheck.checked = !reqEphemeral;
    const channelBadge = channel === 'lan' ? '[局域网] ' : '[公网中继] ';
    const netBadge = activePeerIsOverlay ? ' [异地组网]' : '';
    const kindBadge = reqEphemeral ? ' [一次性临时协助 · 用完即焚]' : '';
    approvalDesc.textContent =
      channelBadge +
      msg.client.deviceLabel +
      ' (' +
      msg.client.platformHint +
      ' · ' +
      msg.client.ipMasked +
      ')' +
      netBadge +
      kindBadge +
      ' 请求连接';
    approvalCard.style.display = 'block';
  } else if (msg.type === 'rtc:offer') {
    if (activeSignalingChannel && activeSignalingChannel !== channel) {
      return;
    }
    if (!activeSignalingChannel) {
      activeSignalingChannel = channel;
      activeSignalingWs = sock;
    }
    if (msg.iceRestart === true && pc && pc.signalingState !== 'closed') {
      await handleIceRestartOffer(msg.sdp);
    } else if (msg.renegotiate === true && canRenegotiateInPlace(pc)) {
      await handleMediaUpgradeOffer(msg.sdp, { mediaMode: msg.mediaMode });
    } else {
      await handleOffer(msg.sdp);
    }
  } else if (msg.type === 'rtc:ice') {
    if (activeSignalingChannel && activeSignalingChannel !== channel) {
      return;
    }
    const incomingCandStr =
      msg.candidate && typeof msg.candidate.candidate === 'string' ? msg.candidate.candidate : '';
    if (
      incomingCandStr &&
      shouldDropIceCandidate({
        candidateStr: incomingCandStr,
        effectiveChannel: getEffectiveChannel(),
        hasTurnServer: hasTurnServerInIceList(buildIceServers()),
        allowVirtualNet: Boolean(allowVirtualNetCheckbox && allowVirtualNetCheckbox.checked),
        activePeerIsOverlay,
      })
    ) {
      return;
    }
    if (pc && pc.remoteDescription) {
      await pc.addIceCandidate(msg.candidate).catch(() => {});
    } else {
      pendingIceCandidates.push(msg.candidate);
    }
  } else if (msg.type === 'host:client_reattached') {
    if (activeSignalingChannel && activeSignalingChannel !== channel) {
      return;
    }
    activeSignalingChannel = channel;
    activeSignalingWs = sock;
    hasActivePeer = true;
    activePeerIsOverlay = Boolean(msg.isOverlayPeer);
    currentControlEnabled = msg.mode === 'full_control';
    if (msg.engineMode !== undefined) {
      setActiveSessionEngine(msg.engineMode);
    }
    await window.airdeskAPI.setSessionActive(true);
    await window.airdeskAPI.setControlPermission(currentControlEnabled);
    updateControlButtonUi();
    if (pc && pc.connectionState === 'connected') {
      setLivePill('live', '串流中');
    }
    statusEl.textContent = '手机端信令已静默重连，画面保持中';
  } else if (msg.type === 'host:client_reconnected') {
    evictExistingSessionIfNeeded(channel, '已信任设备通过另一通道接管会话');
    activeSessionEphemeral = false;
    activeRemoteDeviceLabel = String(msg.deviceLabel || 'trusted_device').slice(0, 64);
    activeSessionCapabilities = buildHostSessionCapabilities(false);
    await syncSessionCapabilitiesToMain();
    activeSignalingChannel = channel;
    activeSignalingWs = sock;
    hasActivePeer = true;
    activePeerIsOverlay = Boolean(msg.isOverlayPeer);
    currentControlEnabled = msg.mode === 'full_control';
    setActiveSessionEngine(msg.engineMode);
    await window.airdeskAPI.setSessionActive(true);
    await syncSessionCapabilitiesToMain();
    await window.airdeskAPI.setControlPermission(currentControlEnabled);
    updateControlButtonUi();
    statusEl.textContent =
      channel === 'lan'
        ? (activePeerIsOverlay
            ? '已信任设备通过异地组网切回前台，正在自动免审批重连...'
            : '已信任设备通过局域网直连切回，正在建立 0 流量满血通道...')
        : '已信任设备通过公网中继切回前台，正在自动免审批重连...';
    showNotice(
      channel === 'lan'
        ? (activePeerIsOverlay
            ? '已信任手机端通过 Tailscale 异地自动重连（免二次审批）'
            : '已信任手机端通过局域网免审批直连（35Mbps 满血模式）')
        : '已信任手机端通过公网中继自动重连（免二次审批）'
    );
  } else if (msg.type === 'session:engine_switch') {
    if (activeSignalingChannel && activeSignalingChannel !== channel) {
      return;
    }
    const targetMode = normalizeEngineMode(msg.engineMode);
    // Re-audit #7: Check AND lock engineSwitchInFlight BEFORE any await so two
    // concurrent session:engine_switch frames cannot both pass the gate.
    // Also set busyMcp: false so clients never pop a "force interrupt AI" dialog
    // just because another switch is already in progress.
    if (engineSwitchInFlight) {
      if (sock && sock.readyState === WebSocket.OPEN) {
        sock.send(
          JSON.stringify({
            type: 'session:engine_ready',
            ok: false,
            reason: 'switch_in_progress',
            busyMcp: false,
            engineMode: activeSessionEngine ? activeSessionEngine.mode : ENGINE_MODES.CRUISE,
            relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
            hostDisplayFrequency: getActiveDisplayRefreshRateHz(),
          })
        );
      }
      return;
    }
    engineSwitchInFlight = true;
    try {
      // P1-8: Check live executor status (runningJobs, activeExecs, pendingApprovals, activeTools) + mobile RPC.
      let liveDesktopBusy =
        lastAgentActiveExecs > 0 || lastAgentRunningJobs > 0 || lastAgentPendingApprovals > 0;
      if (window.airdeskAPI && typeof window.airdeskAPI.agentGetStatus === 'function') {
        try {
          const st = await window.airdeskAPI.agentGetStatus();
          if (st && typeof st === 'object') {
            liveDesktopBusy =
              (st.activeExecs || 0) > 0 ||
              (st.runningJobs || 0) > 0 ||
              (st.pendingApprovals || 0) > 0 ||
              (Array.isArray(st.activeTools) && st.activeTools.length > 0);
          }
        } catch {}
      }
      const hasPendingMobileRpc = hostAgentRpc.getStats().pendingOutgoing > 0;
      if ((liveDesktopBusy || hasPendingMobileRpc) && msg.force !== true) {
        if (sock && sock.readyState === WebSocket.OPEN) {
          sock.send(
            JSON.stringify({
              type: 'session:engine_ready',
              ok: false,
              busyMcp: true,
              engineMode: activeSessionEngine ? activeSessionEngine.mode : ENGINE_MODES.CRUISE,
              relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
              hostDisplayFrequency: getActiveDisplayRefreshRateHz(),
            })
          );
        }
        return;
      }
      if (msg.force === true && window.airdeskAPI && typeof window.airdeskAPI.agentKillAll === 'function') {
        await window.airdeskAPI.agentKillAll('engine_switch_forced').catch(() => {});
      }
      if (window.airdeskAPI && typeof window.airdeskAPI.injectInput === 'function') {
        window.airdeskAPI.injectInput({ t: 'k:release_all', reason: 'engine_switch' }).catch(() => {});
      }
      cleanupPeerConnection(false, { preserveSessionPolicy: true });
      setActiveSessionEngine(targetMode);
      // B2-2: await active display re-capture before signalling session:engine_ready so rtc:offer never races track stop().
      await Promise.race([
        lastDisplaySwitchPromise,
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    } finally {
      engineSwitchInFlight = false;
    }
    if (sock && sock.readyState === WebSocket.OPEN) {
      sock.send(
        JSON.stringify({
          type: 'session:engine_ready',
          ok: true,
          engineMode: activeSessionEngine.mode,
          relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
          hostDisplayFrequency: getActiveDisplayRefreshRateHz(),
          ...(cachedHostVideoEncoders ? { hostVideoEncoders: cachedHostVideoEncoders } : {}),
      ...(cachedHostPlatform ? { hostPlatform: cachedHostPlatform } : {}),
      ...(cachedHostMachNative ? { hostMachNative: cachedHostMachNative } : {}),
        })
      );
    }
    statusEl.textContent =
      targetMode === ENGINE_MODES.MACH
        ? '已切换至 音爆 · Mach 引擎，等待控制端重建媒体通道...'
        : '已切换至 巡航 · Cruise 引擎，等待控制端重建媒体通道...';
  } else if (msg.type === 'host:pending_cancelled') {
    if (!pendingApprovalChannel || pendingApprovalChannel === channel) {
      hasPendingApproval = false;
      pendingApprovalClient = null;
      pendingApprovalChannel = null;
      approvalCard.style.display = 'none';
      showNotice(msg.reason || '连接请求已取消');
    }
  } else if (msg.type === 'host:client_disconnected') {
    if (activeSignalingChannel && activeSignalingChannel !== channel) {
      return;
    }
    statusEl.textContent = '客户端已断开：' + msg.reason;
    currentControlEnabled = false;
    activePeerIsOverlay = false;
    activeRelaySessionToken = '';
    activeSignalingChannel = null;
    activeSignalingWs = null;
    hasActivePeer = false;
    setActiveSessionEngine(ENGINE_MODES.CRUISE);
    renderHostRemoteMachBanner(null);
    if (isHosting) setLivePill('waiting', '待连接');
    cleanupPeerConnection();
    await window.airdeskAPI.setSessionActive(false);
  }
}

async function handleIceRestartOffer(remoteSdp) {
  if (!pc || pc.signalingState === 'closed' || !activeSignalingWs || activeSignalingWs.readyState !== WebSocket.OPEN) {
    return handleOffer(remoteSdp);
  }
  const currentPc = pc;
  if (disconnectGraceTimer) {
    clearTimeout(disconnectGraceTimer);
    disconnectGraceTimer = null;
  }
  const tier = computeTieredVideoBitrates();
  activeSessionCapReason = tier.capReason || null;
  const boostedOfferSdp = boostVideoSdpBitrate(remoteSdp, tier.minKbps, tier.startKbps, tier.maxKbps);
  const offerExt = ensurePlayoutDelayExtInSdp(boostedOfferSdp);
  const tunedOfferSdp = enhanceAudioOpusSdp(offerExt.sdp);
  try {
    await currentPc.setRemoteDescription({ type: 'offer', sdp: tunedOfferSdp });
  } catch (err) {
    console.warn('[AirDesk] iceRestart boosted SDP rejected, falling back:', err.message);
    await currentPc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
  }
  if (pc !== currentPc) return;

  for (const cand of pendingIceCandidates) {
    await currentPc.addIceCandidate(cand).catch(() => {});
  }
  pendingIceCandidates = [];

  const answer = await currentPc.createAnswer();
  const ansExt = ensurePlayoutDelayExtInSdp(answer.sdp, offerExt.extId);
  const tunedAnswerSdp = enhanceAudioOpusSdp(ansExt.sdp);
  let sentAnswer = answer;
  try {
    const tweakedAnswer = { type: answer.type, sdp: tunedAnswerSdp };
    await currentPc.setLocalDescription(tweakedAnswer);
    sentAnswer = tweakedAnswer;
  } catch (err) {
    console.warn('[AirDesk] iceRestart answer SDP rejected, falling back:', err.message);
    await currentPc.setLocalDescription(answer);
  }
  if (pc !== currentPc) return;
  if (!sendOnActiveSignaling({ type: 'rtc:answer', sdp: sentAnswer.sdp, iceRestart: true })) {
    return;
  }
  statusEl.textContent = '收到手机端切网 iceRestart 请求，正在原地刷新通道...';
}

async function attachMediaTracksToPc(targetPc, remoteSdp, localStream) {
  const vTrack = localStream.getVideoTracks()[0];
  if (vTrack && 'contentHint' in vTrack) {
    vTrack.contentHint = mediaCapture.initialTrackContentHint();
  }
  lastAppliedVideoParams = null;
  // Decouple video and audio into separate MediaStreams (distinct SDP msid) so
  // Chromium RtpStreamsSynchronizer never lets audio NetEQ spikes drag video jbMinMs.
  const videoStream = new MediaStream([vTrack]);
  const existingVideoTransceiver = targetPc
    .getTransceivers()
    .find(
      (t) =>
        (t.receiver && t.receiver.track && t.receiver.track.kind === 'video') ||
        (t.sender && t.sender.track && t.sender.track.kind === 'video')
    );
  if (existingVideoTransceiver) {
    existingVideoTransceiver.direction = 'sendonly';
    videoSender = existingVideoTransceiver.sender;
    if (videoSender) {
      if (typeof videoSender.setStreams === 'function') {
        videoSender.setStreams(videoStream);
      }
      await videoSender.replaceTrack(vTrack);
    }
  } else {
    videoSender = targetPc.addTrack(vTrack, videoStream);
  }

  const audioTransceiver = targetPc
    .getTransceivers()
    .find(
      (t) =>
        (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') ||
        (t.sender && t.sender.track && t.sender.track.kind === 'audio')
    );
  const wantAudio = Boolean(enableAudioCheckbox && enableAudioCheckbox.checked);
  if (wantAudio) {
    await mediaCapture.maybeRouteVirtualAudioForStream();
    const curAudioTrack = mediaCapture.getLocalAudioTrack();
    if (!curAudioTrack || curAudioTrack.readyState !== 'live') {
      await mediaCapture.ensureDesktopAudioTrack();
    }
  }
  const aTrack = wantAudio ? mediaCapture.getLocalAudioTrack() || localStream.getAudioTracks()[0] || null : null;
  const audioStream = aTrack ? new MediaStream([aTrack]) : new MediaStream();
  if (audioTransceiver) {
    // Prevent Unified Plan from negotiating a=inactive when audio is initially muted
    audioTransceiver.direction = 'sendonly';
    audioSender = audioTransceiver.sender;
    if (audioSender) {
      if (typeof audioSender.setStreams === 'function') {
        audioSender.setStreams(audioStream);
      }
      await audioSender.replaceTrack(aTrack).catch(() => {});
    }
  } else {
    // Legacy / embedded Web PWA fallback when offer lacks an audio transceiver
    audioSender = aTrack ? targetPc.addTrack(aTrack, audioStream) : null;
  }

  const videoTransceiver = targetPc.getTransceivers().find((t) => t.sender === videoSender);
  if (videoTransceiver) {
    const preferHevc = Boolean(codecSelect && codecSelect.value === 'hevc') || sdpPrefersHevc(remoteSdp);
    const capabilitySources = [
      ['sender', typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
        ? () => RTCRtpSender.getCapabilities('video') : null],
      ['receiver', typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities
        ? () => RTCRtpReceiver.getCapabilities('video') : null],
    ];

    let applied = false;
    for (let idx = 0; idx < capabilitySources.length; idx++) {
      const [sourceName, getCaps] = capabilitySources[idx];
      if (!getCaps || applied) continue;
      let caps = null;
      try {
        caps = getCaps();
      } catch {
        continue;
      }
      if (!caps || !Array.isArray(caps.codecs) || !caps.codecs.length) continue;
      const preferred = sortPreferredVideoCodecs(caps.codecs, preferHevc);
      if (!preferred.length) continue;
      try {
        videoTransceiver.setCodecPreferences(preferred);
        applied = true;
      } catch (err) {
        const hasMoreSources = capabilitySources.slice(idx + 1).some(([, fn]) => Boolean(fn));
        console.warn(
          `[AirDesk] Codec preference rejected via ${sourceName} capabilities:`,
          err.name,
          err.message,
          hasMoreSources ? '(trying next source)' : '(no more sources)'
        );
      }
    }
    if (!applied) {
      console.warn('[AirDesk] Codec preference could not be applied from any capability source; keeping defaults');
    }
  }
}

async function handleMediaUpgradeOffer(remoteSdp, { mediaMode } = {}) {
  if (!canRenegotiateInPlace(pc) || !activeSignalingWs || activeSignalingWs.readyState !== WebSocket.OPEN) {
    return handleOffer(remoteSdp);
  }
  const currentPc = pc;
  const wantsVideo = mediaMode === 'data_only' ? false : hasActiveVideoMediaInSdp(remoteSdp);
  const hasLiveVideoSender = Boolean(
    videoSender && videoSender.track && videoSender.track.readyState === 'live'
  );
  mediaCapture.cancelIdleCaptureRelease();

  let localStream = null;
  if (wantsVideo && !hasLiveVideoSender) {
    // Acquire screen capture BEFORE touching signalingState so lock-screen / UAC
    // capture failures leave currentPc cleanly in 'stable' (never wedged in have-remote-offer).
    try {
      await mediaCapture.ensureLocalCaptureReady();
    } catch (err) {
      showNotice('原地升轨画面失败（数据通道保持活跃）：' + (err && err.message ? err.message : err));
      return;
    }
    localStream = mediaCapture.getLocalStream();
    if (pc !== currentPc || !isHosting || !localStream) {
      return;
    }
  }

  try {
    const rawTier = computeTieredVideoBitrates();
    // B2-9: Preserve active Viewer policy bitrate ceiling across in-place media upgrades.
    const tier =
      activeTargetBitrateKbps > 0 && activeTargetBitrateKbps < rawTier.maxKbps
        ? {
            ...rawTier,
            maxKbps: activeTargetBitrateKbps,
            startKbps: Math.min(rawTier.startKbps, activeTargetBitrateKbps),
          }
        : rawTier;
    if (wantsVideo) activeSessionCapReason = tier.capReason || null;
    const boostedOfferSdp = wantsVideo
      ? boostVideoSdpBitrate(remoteSdp, tier.minKbps, tier.startKbps, tier.maxKbps)
      : remoteSdp;
    const offerExt = wantsVideo ? ensurePlayoutDelayExtInSdp(boostedOfferSdp) : { sdp: boostedOfferSdp, extId: null };
    const tunedOfferSdp = wantsVideo ? enhanceAudioOpusSdp(offerExt.sdp) : offerExt.sdp;
    try {
      await currentPc.setRemoteDescription({ type: 'offer', sdp: tunedOfferSdp });
    } catch (err) {
      console.warn('[AirDesk] Renegotiate boosted SDP rejected, falling back:', err.message);
      await currentPc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
    }
    if (pc !== currentPc) return;

    const wasAlreadyStreamingVideo = Boolean(wantsVideo && hasLiveVideoSender);
    if (!wantsVideo) {
      stopMachNativeSession('downgrade_data_only', false);
      if (statsTimer) {
        clearInterval(statsTimer);
        statsTimer = null;
      }
      stopStaticBoostMotionPoll();
      const sfbReset = getCruiseStaticBoost();
      if (sfbReset && typeof sfbReset.reset === 'function') sfbReset.reset();
      for (const t of currentPc.getTransceivers()) {
        const kind =
          (t.sender && t.sender.track && t.sender.track.kind) ||
          (t.receiver && t.receiver.track && t.receiver.track.kind) ||
          '';
        if (kind === 'video' || kind === 'audio') {
          if (t.sender && typeof t.sender.replaceTrack === 'function') {
            await t.sender.replaceTrack(null).catch(() => {});
          }
          try {
            t.direction = 'inactive';
          } catch {}
        }
      }
      videoSender = null;
      audioSender = null;
      lastAppliedVideoParams = null;
      cruiseSwEncodeBadSinceMs = 0;
      cruiseSwEncodeGoodSinceMs = 0;
      cruiseSwEncodeWarnActive = false;
      mediaCapture.releaseLocalCaptureMedia();
    } else if (wantsVideo && !hasLiveVideoSender && localStream) {
      await attachMediaTracksToPc(currentPc, remoteSdp, localStream);
      if (pc !== currentPc) return;
    } else if (wasAlreadyStreamingVideo) {
      const vt = currentPc.getTransceivers().find((t) => t.sender === videoSender);
      if (vt && typeof vt.setCodecPreferences === 'function') {
        const preferHevcOffer = sdpPrefersHevc(remoteSdp);
        try {
          const caps =
            typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
              ? RTCRtpSender.getCapabilities('video')
              : null;
          if (caps && Array.isArray(caps.codecs) && caps.codecs.length) {
            const preferred = sortPreferredVideoCodecs(caps.codecs, preferHevcOffer);
            if (preferred.length) vt.setCodecPreferences(preferred);
          }
        } catch {}
      }
      if (!sdpPrefersHevc(remoteSdp)) {
        cruiseHevcOverloadStreak = 0;
        cruiseHevcFallbackReason = null;
      }
    }

    for (const cand of pendingIceCandidates) {
      await currentPc.addIceCandidate(cand).catch(() => {});
    }
    pendingIceCandidates = [];

    const answer = await currentPc.createAnswer();
    const ansExt = wantsVideo ? ensurePlayoutDelayExtInSdp(answer.sdp, offerExt.extId) : { sdp: answer.sdp };
    const tunedAnswerSdp = wantsVideo ? enhanceAudioOpusSdp(ansExt.sdp) : ansExt.sdp;
    let sentAnswer = answer;
    try {
      const tweakedAnswer = { type: answer.type, sdp: tunedAnswerSdp };
      await currentPc.setLocalDescription(tweakedAnswer);
      sentAnswer = tweakedAnswer;
    } catch (err) {
      console.warn('[AirDesk] Renegotiate answer SDP rejected, falling back:', err.message);
      await currentPc.setLocalDescription(answer);
    }
    if (pc !== currentPc) return;
    const nextMediaMode = wantsVideo ? 'av' : 'data_only';
    if (!sendOnActiveSignaling({ type: 'rtc:answer', sdp: sentAnswer.sdp, renegotiate: true, mediaMode: nextMediaMode })) {
      return;
    }

    if (wantsVideo) {
      activeSessionMediaMode = 'av';
      await window.airdeskAPI.setSessionActive({ active: true, mediaMode: 'av' });
      resetAdaptiveBitrate(tier.maxKbps);
      await applyVideoParameters(abr.state.currentTargetKbps, getEffectiveCaptureMaxFps());
      startRtcStatsMonitor();
      setLivePill('live', '串流中');
      statusEl.textContent = wasAlreadyStreamingVideo
        ? '已完成原地编码重协商，画面持续串流中'
        : '已从纯数据通道原地升轨至画面串流（AI 通道保持不中断）';
    } else {
      activeSessionMediaMode = 'data_only';
      await window.airdeskAPI.setSessionActive({ active: true, mediaMode: 'data_only' });
      setLivePill('live', '纯数据通道');
      statusEl.textContent = '已原地关闭画面，退回纯数据通道（AI 通道保持不中断，零视频流量）';
    }
  } catch (err) {
    if (pc === currentPc && currentPc.signalingState === 'have-remote-offer') {
      await currentPc.setLocalDescription({ type: 'rollback' }).catch(() => {});
    }
    showNotice(
      (wantsVideo ? '原地升轨画面失败' : '原地关闭画面失败') +
        '（数据通道保持活跃）：' +
        (err && err.message ? err.message : err)
    );
  }
}

async function handleOffer(remoteSdp) {
  mediaCapture.cancelIdleCaptureRelease();
  cleanupPeerConnection(false, { preserveSessionPolicy: true });

  const wantsVideo = hasActiveVideoMediaInSdp(remoteSdp);
  activeSessionMediaMode = wantsVideo ? 'av' : 'data_only';

  const resolvedIceServers = buildIceServers();
  const currentPc = new RTCPeerConnection({
    iceServers: resolvedIceServers,
    iceCandidatePoolSize: resolvedIceServers.length > 0 ? 2 : 0,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });
  pc = currentPc;

  const clearFailedOfferSession = (scheduleIdleRelease) => {
    cleanupPeerConnection(scheduleIdleRelease);
    currentControlEnabled = false;
    activePeerIsOverlay = false;
    if (isHosting) setLivePill('waiting', '待连接');
    updateControlButtonUi();
    window.airdeskAPI.setSessionActive(false).catch(() => {});
  };

  let localStream = null;
  if (wantsVideo) {
    try {
      await mediaCapture.ensureLocalCaptureReady();
    } catch (err) {
      if (pc === currentPc) {
        clearFailedOfferSession(false);
      }
      showNotice('启动屏幕采集失败：' + (err && err.message ? err.message : err));
      return;
    }
    localStream = mediaCapture.getLocalStream();
    if (pc !== currentPc || !isHosting || !localStream) {
      if (pc === currentPc) {
        clearFailedOfferSession(false);
      }
      if (!isHosting) {
        mediaCapture.releaseLocalCaptureMedia();
      }
      return;
    }
  } else if (pc !== currentPc || !isHosting) {
    if (pc === currentPc) {
      clearFailedOfferSession(false);
    }
    return;
  }

  const effectiveChannel = getEffectiveChannel();
  const hasTurnServer = hasTurnServerInIceList(resolvedIceServers);
  currentPc.onicecandidate = (e) => {
    if (pc !== currentPc || !e.candidate) return;
    if (
      shouldDropIceCandidate({
        candidateStr: e.candidate.candidate,
        effectiveChannel,
        hasTurnServer,
        allowVirtualNet: Boolean(allowVirtualNetCheckbox && allowVirtualNetCheckbox.checked),
        activePeerIsOverlay,
      })
    ) {
      return;
    }
    sendOnActiveSignaling({ type: 'rtc:ice', candidate: e.candidate });
  };

  const resetOnConnectionLost = async (stateLabel) => {
    if (pc !== currentPc) return;
    // B3-3: inform signaling server before tearing down so silent reattach cannot revive a dead session.
    try {
      sendOnActiveSignaling({ type: 'session:close', reason: 'webrtc_connection_lost' });
    } catch {}
    hasActivePeer = false;
    currentControlEnabled = false;
    activeSignalingChannel = null;
    activeSignalingWs = null;
    if (isHosting) setLivePill('waiting', '待连接');
    updateControlButtonUi();
    cleanupPeerConnection(true);
    await window.airdeskAPI.setSessionActive(false);
    statusEl.textContent = 'WebRTC 链路已断开（' + stateLabel + '），已自动切回只读并释放所有按键';
  };

  const getHostDisconnectGraceMs = () => (activeSignalingChannel === 'relay' ? 22000 : 18000);

  currentPc.onconnectionstatechange = async () => {
    if (pc !== currentPc) return;
    const state = currentPc.connectionState;
    if (state === 'connected') {
      if (disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
      hasActivePeer = true;
      setLivePill('live', activeSessionMediaMode === 'data_only' ? '纯数据通道' : '串流中');
      await window.airdeskAPI.setSessionActive({
        active: true,
        mediaMode: activeSessionMediaMode,
      });
      if (window.airdeskAPI && typeof window.airdeskAPI.displayModeTransportEvent === 'function') {
        window.airdeskAPI.displayModeTransportEvent('reconnected').catch(() => {});
      }
      updateControlButtonUi();
    } else if (state === 'disconnected') {
      if (window.airdeskAPI && typeof window.airdeskAPI.displayModeTransportEvent === 'function') {
        window.airdeskAPI.displayModeTransportEvent('disconnected').catch(() => {});
      }
      if (!disconnectGraceTimer) {
        statusEl.textContent = 'WebRTC 链路波动 (disconnected)，等待切网恢复 / iceRestart...';
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = null;
          if (pc === currentPc && currentPc.connectionState !== 'connected') {
            resetOnConnectionLost(currentPc.connectionState).catch(() => {});
          }
        }, getHostDisconnectGraceMs());
      }
    } else if (state === 'failed') {
      const wsReadyOrReconnecting =
        activeSignalingChannel === 'relay' ||
        Boolean(activeSignalingWs && activeSignalingWs.readyState === WebSocket.OPEN);
      if (wsReadyOrReconnecting) {
        if (!disconnectGraceTimer) {
          statusEl.textContent = 'WebRTC 链路中断 (failed)，等待手机端信令重连 / iceRestart...';
          disconnectGraceTimer = setTimeout(() => {
            disconnectGraceTimer = null;
            if (pc === currentPc && currentPc.connectionState !== 'connected') {
              resetOnConnectionLost(currentPc.connectionState).catch(() => {});
            }
          }, getHostDisconnectGraceMs());
        }
      } else {
        if (disconnectGraceTimer) {
          clearTimeout(disconnectGraceTimer);
          disconnectGraceTimer = null;
        }
        await resetOnConnectionLost(state);
      }
    } else if (state === 'closed') {
      if (disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
      await resetOnConnectionLost(state);
    }
  };

  pc.ondatachannel = (ev) => {
    const dc = ev.channel;
    if (dc.label === 'mach-video') {
      machVideoDc = dc;
      machVideoDc.binaryType = 'arraybuffer';
      const triggerOpenIdr = () => {
        if (
          machVideoDc === dc &&
          activeMachNativeNegotiation &&
          activeMachNativeNegotiation.pipeline === 'mach_native'
        ) {
          machHostPipeline.handlePli('mach_dc_open');
        }
      };
      machVideoDc.onopen = triggerOpenIdr;
      if (machVideoDc.readyState === 'open') {
        triggerOpenIdr();
      }
      machVideoDc.onclose = () => {
        if (machVideoDc === dc) {
          machVideoDc = null;
          stopMachNativeSession('mach_dc_closed', false);
        }
      };
      return;
    }
    if (dc.label === AGENT_RPC_DC_LABEL) {
      agentDc = dc;
      if (hostAgentWssE2ee && hostAgentWssE2ee.isOpen()) {
        // Keep the active E2EE WSS channel for this session so Host and Viewer
        // never diverge across two transports mid-flight.
        return;
      }
      hostAgentRpc.attachChannel(dc);
      const sendAgentHello = () => {
        const bridgeMode = normalizeAgentBridgeMode(
          activeSessionCapabilities.agentBridge,
          activeSessionEphemeral
        );
        hostAgentRpc
          .sendHello({
            mode: bridgeMode,
            mediaMode: activeSessionMediaMode,
            mobileAgentBridge: true,
          })
          .catch(() => {});
      };
      if (dc.readyState === 'open') {
        sendAgentHello();
      } else {
        const prevOnOpen = dc.onopen;
        dc.onopen = (openEv) => {
          if (typeof prevOnOpen === 'function') prevOnOpen(openEv);
          sendAgentHello();
        };
      }
      return;
    }
    if (dc.label === 'file-transfer') {
      if (!activeSessionCapabilities.fileTransfer && !activeSessionCapabilities.clipboardSync) {
        dc.onmessage = (evMsg) => {
          if (typeof evMsg.data !== 'string') return;
          try {
            const parsed = JSON.parse(evMsg.data);
            if (parsed && parsed.t === 'file:offer' && dc.readyState === 'open') {
              dc.send(
                JSON.stringify({
                  t: 'file:reject',
                  id: parsed.id,
                  reason: '当前会话已禁用文件传输与剪贴板同步（隐私保护）',
                })
              );
            }
          } catch {}
        };
        return;
      }
      fileTransfer.attachFileTransferChannel(dc);
      return;
    }
    if (dc.label === 'ctrl-reliable') {
      reliableDc = dc;
      const onReliableOpen = () => {
        pushDisplaysListToClient();
        pushUiConfigToClient();
        if (window.airdeskAPI && typeof window.airdeskAPI.getPrivacyCurtainState === 'function') {
          window.airdeskAPI
            .getPrivacyCurtainState()
            .then((st) => {
              if (st) {
                currentPrivacyCurtainState = st;
                renderPrivacyCurtainUi();
                pushPrivacyStateToClient(st);
              }
            })
            .catch(() => {});
        } else {
          pushPrivacyStateToClient();
        }
        if (dc.readyState === 'open') {
          dc.send(JSON.stringify({ t: 'perm', controlEnabled: currentControlEnabled }));
          if (hostInSecureDesktop) {
            sendSecureDesktopToClient();
          }
          if (window.airdeskAPI && typeof window.airdeskAPI.getRemotePowerState === 'function') {
            window.airdeskAPI
              .getRemotePowerState()
              .then((st) => {
                if (st) pushPowerStateToClient(st);
              })
              .catch(() => {});
          }
        }
      };
      if (dc.readyState === 'open') {
        onReliableOpen();
      } else {
        dc.onopen = onReliableOpen;
      }
    } else if (dc.label === 'input-unreliable') {
      unreliableDc = dc;
    }

    dc.onmessage = async (m) => {
      let data;
      try {
        data = JSON.parse(m.data);
      } catch {
        return;
      }

      if (
        data.t === 'm:rel' ||
        data.t === 'm:abs' ||
        data.t === 'm:whl' ||
        data.t === 'm:btn' ||
        data.t === 'k:down' ||
        data.t === 'k:up' ||
        data.t === 'text:unicode'
      ) {
        const nowInputMs = Date.now();
        lastRemoteInputAt = nowInputMs;
        const sfbWakeCtrl = getCruiseStaticBoost();
        const sfbWake = sfbWakeCtrl
          ? sfbWakeCtrl.notifyInput(nowInputMs, {
              currentTargetKbps: abr.state.currentTargetKbps,
              minFloorKbps: abr.state.minFloorKbps,
              hadCongestion: abr.state.state === 'throttled' && abr.state.congestedStreak > 0,
            })
          : null;
        if (sfbWake && sfbWake.shouldWake) {
          stopStaticBoostMotionPoll();
          isIdleThrottled = false;
          const wakeScale = sfbWake.keepFullScale
            ? 1.0
            : sfbWake.restoreScaleDownBy !== null
            ? sfbWake.restoreScaleDownBy
            : abr.state.adaptiveScaleDownBy;
          abr.state.adaptiveScaleDownBy = wakeScale;
          applyVideoParameters(
            abr.state.currentTargetKbps,
            abr.state.adaptiveFpsCap || captureMaxFps(),
            wakeScale
          ).catch(() => {});
        } else if (isIdleThrottled) {
          isIdleThrottled = false;
          applyVideoParameters(
            abr.state.currentTargetKbps,
            abr.state.adaptiveFpsCap || captureMaxFps(),
            getEffectiveCruiseScaleDownBy()
          ).catch(() => {});
        }
      }

      if (data.t === 'm:rel' || data.t === 'm:abs' || data.t === 'm:whl') {
        window.airdeskAPI.sendPointerFast(data);
        return;
      }

      if (data.t === 'ping') {
        await window.airdeskAPI.sendHeartbeat();
        if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'pong', ts: data.ts }));
      } else if (data.t === 'display:switch' && data.displayId) {
        await (ctrlMsgChain = ctrlMsgChain
          .then(async () => {
            await mediaCapture.switchActiveDisplay(data.displayId);
            await restartMachNativeForDisplay(data.displayId);
          })
          .catch(() => {}));
      } else if (data.t === 'policy') {
        await (ctrlMsgChain = ctrlMsgChain
          .then(async () => {
        if (data.machScalePolicy === 'auto' || data.machScalePolicy === 'native') {
          lastMachScalePolicy = data.machScalePolicy;
          machHostPipeline.setScalePolicy(lastMachScalePolicy);
        }
        if (typeof data.cursorComposite === 'boolean') {
          lastMachCursorComposite = data.cursorComposite;
          if (
            activeMachNativeNegotiation &&
            activeMachNativeNegotiation.pipeline === 'mach_native' &&
            window.airdeskAPI &&
            typeof window.airdeskAPI.machNativeReconfigure === 'function'
          ) {
            window.airdeskAPI
              .machNativeReconfigure({ cursorComposite: data.cursorComposite })
              .catch(() => {});
          }
          if (data.cursorOnly === true) return;
        }
        const isMachPolicy =
          data.engineMode === ENGINE_MODES.MACH ||
          Boolean(activeSessionEngine && activeSessionEngine.mode === ENGINE_MODES.MACH);
        if (isMachPolicy) {
          if (!activeSessionEngine || activeSessionEngine.mode !== ENGINE_MODES.MACH) {
            setActiveSessionEngine(ENGINE_MODES.MACH);
          }
          const reqMachFps = Number(data.fps) > 0 ? Number(data.fps) : 60;
          const fpsClamp = clampRefreshFps(reqMachFps, getActiveDisplayRefreshRateHz());
          activeSessionTargetFps = fpsClamp.effectiveFps;
          const desiredCaptureSig = 'mach:native:' + fpsClamp.effectiveFps;
          const liveStream = mediaCapture.getLocalStream();
          const liveVt = liveStream && liveStream.getVideoTracks ? liveStream.getVideoTracks()[0] : null;
          const liveSettings =
            liveVt && typeof liveVt.getSettings === 'function' ? liveVt.getSettings() : null;
          const liveFps = liveSettings && Number.isFinite(liveSettings.frameRate) ? liveSettings.frameRate : 0;
          const needsMachRecapture =
            Boolean(liveStream) &&
            (activeCaptureModeSignature !== desiredCaptureSig || (liveFps > 0 && liveFps < fpsClamp.effectiveFps - 2));
          if (needsMachRecapture) {
            mediaCapture.clearWarmDisplayTracks();
            await mediaCapture.switchActiveDisplay(displaySelect.value, true);
            activeCaptureModeSignature = desiredCaptureSig;
            if (machNativeWebRtcPaused) {
              const nextStream = mediaCapture.getLocalStream();
              if (nextStream && typeof nextStream.getVideoTracks === 'function') {
                for (const track of nextStream.getVideoTracks()) {
                  try {
                    track.enabled = false;
                  } catch {}
                }
              }
            }
          }
          const isWanMachPolicy = Boolean(activePeerIsOverlay || activeSignalingChannel === 'relay');
          const env = activeSessionEngine.resolveBitrateEnvelope({
            requestedMaxKbps: Number(data.maxBitrateKbps) || 60000,
            relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
            isOverlay: activePeerIsOverlay,
            isWanPath: isWanMachPolicy,
          });
          activeSessionCapReason = env.capReason || (fpsClamp.capped ? 'display_hz_cap' : null);
          resetAdaptiveBitrate(env.maxKbps);
          activeTargetBitrateKbps = env.maxKbps;
          lastAppliedVideoParams = null;
          if (!machNativeWebRtcPaused) {
            await applyVideoParameters(env.maxKbps, fpsClamp.effectiveFps, 1.0);
          } else if (
            activeMachNativeNegotiation &&
            activeMachNativeNegotiation.pipeline === 'mach_native'
          ) {
            // B2-4: Update machHostPipeline bitrate ceiling so ABR respects both lowering and raising policy caps.
            const nextFullKbps = isWanMachPolicy ? Math.min(env.maxKbps, 12000) : env.maxKbps;
            activeMachNativeNegotiation.fullBitrateKbps = nextFullKbps;
            machHostPipeline.updateBitrateCeiling(nextFullKbps);
          }
        } else {
          let needRecapture = false;
          const normalizedRes = data.resolution === '900p' ? '1080p' : data.resolution;
          const validRes =
            normalizedRes === '720p' ||
            normalizedRes === '1080p' ||
            normalizedRes === '1440p' ||
            normalizedRes === 'native';
          if (validRes && resolutionSelect.value !== normalizedRes) {
            resolutionSelect.value = normalizedRes;
            localStorage.setItem(STORAGE_RES_KEY, normalizedRes);
            needRecapture = true;
          }
          const reqFps = Number(data.fps);
          if (framerateSelect && reqFps > 0) {
            const nextFpsStr = reqFps >= 60 ? '60' : '30';
            if (framerateSelect.value !== nextFpsStr) {
              framerateSelect.value = nextFpsStr;
              localStorage.setItem(STORAGE_FPS_KEY, nextFpsStr);
              needRecapture = true;
            }
          }
          if (typeof data.staticFrameBoost === 'boolean') {
            const sfbPolicy = getCruiseStaticBoost();
            if (sfbPolicy && typeof sfbPolicy.setEnabled === 'function') {
              sfbPolicy.setEnabled(data.staticFrameBoost);
              if (!data.staticFrameBoost) stopStaticBoostMotionPoll();
            }
          }
          if (
            contentHintSelect &&
            (data.contentHint === 'auto' || data.contentHint === 'detail')
          ) {
            contentHintSelect.value = data.contentHint;
            // Deliberately NOT persisted to localStorage, and deliberately ignores
            // remote 'motion' hints (Chromium disables MF NVENC HW encode under
            // contentHint='motion'). Apply 'auto'/'detail' for this session only.
            mediaCapture.applyContentHintToActiveTrack();
          }
          if (needRecapture && mediaCapture.getLocalStream()) {
            mediaCapture.clearWarmDisplayTracks();
            await mediaCapture.switchActiveDisplay(displaySelect.value, true);
          }
          const targetFps = reqFps > 0 ? reqFps : data.preset === 'office_saver' ? 20 : captureMaxFps();
          let targetBitrate;
          if (activeSessionEngine && typeof activeSessionEngine.resolveBitrateEnvelope === 'function') {
            const env = activeSessionEngine.resolveBitrateEnvelope({
              isRelay: getEffectiveChannel() === 'relay',
              isOverlay: activePeerIsOverlay,
              lanNoStun: getEffectiveLanNoStun(),
              fps: targetFps,
              resolution: (resolutionSelect && resolutionSelect.value) || '1080p',
              requestedMaxKbps: Number(data.maxBitrateKbps) || 15000,
              activeSignalingChannel,
              signalingMode: signalingModeSelect ? signalingModeSelect.value : 'local',
              relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
            });
            targetBitrate = env.maxKbps;
            activeSessionCapReason = env.capReason || null;
          } else {
            const maxPolicyCap = resolvePolicyBitrateCapKbps({
              activeSignalingChannel,
              signalingMode: signalingModeSelect ? signalingModeSelect.value : 'local',
            });
            targetBitrate = Math.min(maxPolicyCap, Math.max(1000, Number(data.maxBitrateKbps) || 15000));
            activeSessionCapReason = null;
          }
          resetAdaptiveBitrate(targetBitrate);
          lastAppliedVideoParams = null;
          await applyVideoParameters(abr.state.currentTargetKbps, targetFps);
        }
          })
          .catch(() => {}));
      } else if (data.t === 'diag:rx') {
        lastClientDiag = data;
        lastClientDiagAt = Date.now();
        // Use fresh 1Hz app-layer ping/pong RTT whenever ICE STUN consent has not refreshed in >1.5s
        // (Chromium/libwebrtc backs off STUN pings to ~22s during active traffic, leaving currentRoundTripTime stale).
        if (activeMachNativeNegotiation) {
          const appRtt = machRttTracker.onAppRttSample({
            rttMs: data.rttMs,
            nowMs: lastClientDiagAt,
          });
          if (appRtt.accept && appRtt.rttMs > 0) {
            machHostPipeline.handleRttFeedback(appRtt.rttMs);
          }
        }
      } else if (data.t === 'clip:push') {
        if (!activeSessionCapabilities.clipboardSync) return;
        // B4-3: Update clipboard sync baseline before writing so host auto-poll never echoes it back.
        hostClipboardSync.recordInbound(data.text);
        await window.airdeskAPI.writeClipboard(data.text);
      } else if (data.t === 'clip:pull') {
        if (!activeSessionCapabilities.clipboardSync) return;
        const prefer = data.prefer === 'auto' || data.prefer === 'image' ? data.prefer : 'text';
        if (prefer !== 'text' && window.airdeskAPI && typeof window.airdeskAPI.readClipboardImage === 'function') {
          const imgRes = await window.airdeskAPI.readClipboardImage();
          if (imgRes && imgRes.ok && !imgRes.empty && imgRes.buffer) {
            const sent = await fileTransfer.sendClipboardImageToPeer(imgRes.buffer);
            if (sent && sent.ok) return;
            if (prefer === 'image') return;
          } else if (prefer === 'image') {
            return;
          }
        }
        const res = await window.airdeskAPI.readClipboard();
        const pulledText = String((res && res.text) || '');
        hostClipboardSync.recordPulled(pulledText);
        if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'clip:data', text: pulledText }));
      } else if (data.t === 'audio:set') {
        if (!currentControlEnabled) {
          if (dc.readyState === 'open') {
            dc.send(
              JSON.stringify({
                t: 'audio:error',
                message: '当前为只读模式，需先开启操控权限才可远程切换声音',
              })
            );
          }
          return;
        }
        await mediaCapture.setDesktopAudioEnabled(Boolean(data.enabled), true);
      } else if (data.t === 'privacy:set') {
        if (window.airdeskAPI && typeof window.airdeskAPI.setPrivacyCurtain === 'function') {
          const res = await window.airdeskAPI.setPrivacyCurtain({
            enabled: Boolean(data.enabled),
            source: 'remote',
          });
          if (res && res.state) {
            currentPrivacyCurtainState = res.state;
            renderPrivacyCurtainUi();
            pushPrivacyStateToClient({
              ...res.state,
              reason: res.ok ? res.state.reason || '' : res.reason || res.state.reason || '',
            });
          }
        }
      } else if (data.t === 'display:modes_req') {
        if (window.airdeskAPI && typeof window.airdeskAPI.displayModeRequest === 'function') {
          const reqDisplayId = String(data.displayId || (displaySelect && displaySelect.value) || '');
          const res = await window.airdeskAPI.displayModeRequest({
            displayId: reqDisplayId,
            deviceName: typeof data.deviceName === 'string' ? data.deviceName : '',
            viewerWidth: Number(data.viewerWidth) || 0,
            viewerHeight: Number(data.viewerHeight) || 0,
          });
          if (dc.readyState === 'open') {
            dc.send(
              JSON.stringify({
                t: 'display:modes',
                displayId: reqDisplayId,
                ...(res || { ok: false, error: 'unavailable' }),
              })
            );
          }
        }
      } else if (data.t === 'display:set_mode') {
        if (window.airdeskAPI && typeof window.airdeskAPI.displayModeSet === 'function') {
          const res = await window.airdeskAPI.displayModeSet({
            displayId: String(data.displayId || (displaySelect && displaySelect.value) || ''),
            deviceName: typeof data.deviceName === 'string' ? data.deviceName : '',
            width: Number(data.width),
            height: Number(data.height),
            refreshRate: Number(data.refreshRate) || 0,
          });
          if (dc.readyState === 'open') {
            dc.send(
              JSON.stringify({
                t: 'display:mode_state',
                ...((res && res.state) || {}),
                ok: Boolean(res && res.ok),
                error: (res && res.error) || '',
              })
            );
          }
        }
      } else if (data.t === 'display:confirm_mode') {
        if (window.airdeskAPI && typeof window.airdeskAPI.displayModeConfirm === 'function') {
          const res = await window.airdeskAPI.displayModeConfirm();
          if (dc.readyState === 'open') {
            dc.send(
              JSON.stringify({
                t: 'display:mode_state',
                ...((res && res.state) || {}),
                ok: Boolean(res && res.ok),
                error: (res && res.error) || '',
              })
            );
          }
        }
      } else if (data.t === 'display:revert_mode') {
        if (window.airdeskAPI && typeof window.airdeskAPI.displayModeRevert === 'function') {
          const targetDevice = typeof data.deviceName === 'string' ? data.deviceName : '';
          const res = await window.airdeskAPI.displayModeRevert({
            reason: 'reverted_manual',
            deviceName: targetDevice,
            requireControl: true,
          });
          if (dc.readyState === 'open') {
            dc.send(
              JSON.stringify({
                t: 'display:mode_state',
                ...((res && res.state) || {}),
                ok: Boolean(res && res.ok),
                error: (res && res.error) || '',
              })
            );
          }
        }
      } else if (data.t === 'sys:power') {
        if (window.airdeskAPI && typeof window.airdeskAPI.executeRemotePower === 'function') {
          const action = typeof data.action === 'string' ? data.action.trim() : '';
          const res = await window.airdeskAPI.executeRemotePower({
            action,
            caller: activeRemoteDeviceLabel || 'remote',
          });
          if (res && res.state) {
            pushPowerStateToClient(res.state, {
              ok: Boolean(res.ok),
              accepted: Boolean(res.accepted),
              action: res.action || action,
              errorCode: res.errorCode || '',
              error: res.error || '',
            });
          }
        }
      } else if (data.t === 'mach:hello') {
        await (ctrlMsgChain = ctrlMsgChain
          .then(async () => {
        if (!cachedHostMachNative && machNativeProbePromise) {
          await Promise.race([
            machNativeProbePromise,
            new Promise((resolve) => setTimeout(resolve, 1500)),
          ]).catch(() => {});
        }
        const decision = negotiateMachPipeline({
          hostCaps: cachedHostMachNative,
          clientCaps: data.clientCaps || data,
          machPrefs: {
            pipelinePref: data.pipelinePref,
            chromaPref: data.chromaPref,
          },
          hostPlatform: cachedHostPlatform || 'win32',
          routeIsRelay: activeSignalingChannel === 'relay',
          relayMaxBitrateKbps: activeRelayMaxBitrateKbps,
        });
        if (
          decision.accepted &&
          activeSessionEngine &&
          activeSessionEngine.mode === ENGINE_MODES.MACH &&
          window.airdeskAPI &&
          typeof window.airdeskAPI.machNativeStart === 'function'
        ) {
          const activeDisp =
            Array.isArray(screenSources) && displaySelect
              ? screenSources.find((s) => String(s.displayId || s.id) === String(displaySelect.value)) ||
                screenSources[0] ||
                null
              : null;
          const dispScale =
            activeDisp && Number.isFinite(Number(activeDisp.scaleFactor)) && Number(activeDisp.scaleFactor) > 0
              ? Number(activeDisp.scaleFactor)
              : 1;
          const srcW = activeDisp && activeDisp.bounds ? Math.round((Number(activeDisp.bounds.width) || 0) * dispScale) : 0;
          const srcH = activeDisp && activeDisp.bounds ? Math.round((Number(activeDisp.bounds.height) || 0) * dispScale) : 0;
          if (data.scalePolicy === 'auto' || data.scalePolicy === 'native') {
            lastMachScalePolicy = data.scalePolicy;
          }
          const isWanMachPath = Boolean(activePeerIsOverlay || activeSignalingChannel === 'relay');
          const initScale = resolveInitialScaleTier({
            isWanPath: isWanMachPath,
            scalePolicy: lastMachScalePolicy,
            sourceWidth: srcW,
            sourceHeight: srcH,
          });
          const hostDisplayHz = getActiveDisplayRefreshRateHz();
          const probedMachMaxFps = Number(cachedHostMachNative && cachedHostMachNative.maxFps) || 120;
          const effectiveMachFps = isWanMachPath
            ? Math.min(activeSessionTargetFps || 60, 60)
            : Math.max(30, Math.min(activeSessionTargetFps || hostDisplayHz, probedMachMaxFps, hostDisplayHz));
          const rawMachBitrateKbps = activeTargetBitrateKbps || 40000;
          const fullMachBitrateKbps = isWanMachPath
            ? Math.min(rawMachBitrateKbps, 12000)
            : rawMachBitrateKbps;
          // Soft-start WAN/Overlay/Relay at 1.8 Mbps so constrained uplinks/DERP avoid first-second bufferbloat,
          // while clean links ramp quickly via +18% steps and true LAN links start crisp at up to 12 Mbps.
          const initialMachBitrateKbps = isWanMachPath
            ? Math.min(fullMachBitrateKbps, 1800)
            : Math.min(fullMachBitrateKbps, 12000);
          const minMachBitrateKbps = Math.max(
            500,
            Math.min(800, Number(cachedHostMachNative && cachedHostMachNative.minBitrateKbps) || 800)
          );
          const startRes = await window.airdeskAPI.machNativeStart({
            codec: decision.codec,
            chroma: decision.chroma,
            bitDepth: decision.bitDepth,
            captureApi: decision.captureApi,
            fps: effectiveMachFps,
            bitrateKbps: initialMachBitrateKbps,
            cursorComposite: lastMachCursorComposite,
            wanMode: isWanMachPath,
            ...(initScale.width >= 64 && initScale.height >= 64
              ? { targetWidth: initScale.width, targetHeight: initScale.height }
              : {}),
            ...(activeDisp && activeDisp.bounds
              ? {
                  displayId: String(activeDisp.displayId || activeDisp.id || ''),
                  displayBounds: {
                    x: Math.round((Number(activeDisp.bounds.x) || 0) * dispScale),
                    y: Math.round((Number(activeDisp.bounds.y) || 0) * dispScale),
                    width: srcW,
                    height: srcH,
                  },
                }
              : {}),
          });
          if (pc !== currentPc || !reliableDc || reliableDc.readyState !== 'open') {
            if (startRes && startRes.ok && window.airdeskAPI && typeof window.airdeskAPI.machNativeStop === 'function') {
              window.airdeskAPI
                .machNativeStop({ reason: 'stale_offer_abort', expectedGen: startRes.sessionGen })
                .catch(() => {});
            }
            return;
          }
          if (startRes && startRes.ok) {
            activeMachNativeNegotiation = {
              ...decision,
              isWanMachPath,
              fullBitrateKbps: fullMachBitrateKbps,
              initialBitrateKbps: initialMachBitrateKbps,
              // Always let RTT/backpressure ABR ramp bitrate instead of a blind 500ms jump.
              rampedUp: true,
            };
            machHostPipeline.configure({
              bitrateKbps: fullMachBitrateKbps,
              initialBitrateKbps: initialMachBitrateKbps,
              minKbps: minMachBitrateKbps,
              isWanPath: isWanMachPath,
              scalePolicy: lastMachScalePolicy,
              sourceWidth: srcW,
              sourceHeight: srcH,
              initialScaleTier: initScale.tier,
            });
            reliableDc.send(
              JSON.stringify({
                t: 'mach:config',
                accepted: true,
                pipeline: decision.pipeline,
                codec: decision.codec,
                chroma: decision.chroma,
                bitDepth: decision.bitDepth,
                captureApi: decision.captureApi,
                fps: effectiveMachFps,
                bitrateKbps: activeTargetBitrateKbps || 40000,
                fallbackReason: '',
              })
            );
          } else {
            stopMachNativeSession((startRes && startRes.reason) || 'sidecar_start_failed', false);
            reliableDc.send(
              JSON.stringify({
                t: 'mach:config',
                accepted: false,
                pipeline: 'mach_webrtc',
                codec: 'h264',
                chroma: '420',
                bitDepth: 8,
                captureApi: '',
                fallbackReason: (startRes && startRes.reason) || 'sidecar_start_failed',
              })
            );
          }
        } else {
          stopMachNativeSession(decision.fallbackReason || 'not_eligible', false);
          reliableDc.send(
            JSON.stringify({
              t: 'mach:config',
              accepted: false,
              pipeline: 'mach_webrtc',
              codec: 'h264',
              chroma: '420',
              bitDepth: 8,
              captureApi: '',
              fallbackReason: decision.fallbackReason || 'not_eligible',
            })
          );
        }
          })
          .catch(() => {}));
      } else if (data.t === 'mach:fallback') {
        stopMachNativeSession(data.reason || 'client_fallback', false);
      } else if (data.t === 'video:pli') {
        lastPliHandledAt = Date.now();
        machHostPipeline.handlePli(data.reason || 'video_pli');
      } else {
        await window.airdeskAPI.injectInput(data);
      }
    };
  };

  try {
    const tier = computeTieredVideoBitrates();
    if (wantsVideo) activeSessionCapReason = tier.capReason || null;
    const boostedOfferSdp = wantsVideo
      ? boostVideoSdpBitrate(remoteSdp, tier.minKbps, tier.startKbps, tier.maxKbps)
      : remoteSdp;
    const offerExt = wantsVideo ? ensurePlayoutDelayExtInSdp(boostedOfferSdp) : { sdp: boostedOfferSdp, extId: null };
    const tunedOfferSdp = wantsVideo ? enhanceAudioOpusSdp(offerExt.sdp) : offerExt.sdp;
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: tunedOfferSdp });
    } catch (err) {
      console.warn('[AirDesk] Boosted remote SDP rejected, falling back to raw SDP:', err.message);
      await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
    }

    if (wantsVideo && localStream) {
      await attachMediaTracksToPc(pc, remoteSdp, localStream);
    }
    for (const cand of pendingIceCandidates) {
      await pc.addIceCandidate(cand).catch(() => {});
    }
    pendingIceCandidates = [];

    const answer = await pc.createAnswer();
    const ansExt = wantsVideo ? ensurePlayoutDelayExtInSdp(answer.sdp, offerExt.extId) : { sdp: answer.sdp };
    const tunedAnswerSdp = wantsVideo ? enhanceAudioOpusSdp(ansExt.sdp) : ansExt.sdp;
    let sentAnswer = answer;
    try {
      const tweakedAnswer = { type: answer.type, sdp: tunedAnswerSdp };
      await pc.setLocalDescription(tweakedAnswer);
      sentAnswer = tweakedAnswer;
    } catch (err) {
      console.warn('[AirDesk] Playout-delay answer SDP rejected, falling back:', err.message);
      await pc.setLocalDescription(answer);
    }
    if (pc !== currentPc) return;
    if (!sendOnActiveSignaling({ type: 'rtc:answer', sdp: sentAnswer.sdp })) {
      clearFailedOfferSession(true);
      return;
    }
    hasActivePeer = true;
    if (Date.now() < audioRenegotiatePreserveCtrlUntil) {
      currentControlEnabled = preservedControlEnabled;
      audioRenegotiatePreserveCtrlUntil = 0;
    }
    await window.airdeskAPI.setSessionActive({
      active: true,
      mediaMode: activeSessionMediaMode,
    });
    await window.airdeskAPI.setControlPermission(currentControlEnabled);
    updateControlButtonUi();
    if (wantsVideo) {
      resetAdaptiveBitrate(tier.maxKbps);
      await applyVideoParameters(abr.state.currentTargetKbps, getEffectiveCaptureMaxFps());
      startRtcStatsMonitor();
      setLivePill('live', '串流中');
      statusEl.textContent = activePeerIsOverlay
        ? 'WebRTC 异地组网串流已建立（支持全局快捷键切屏/切权与系统级操控）'
        : getEffectiveChannel() === 'lan'
          ? 'WebRTC 局域网 0 流量直连已建立（最高 35Mbps · 支持全局快捷键切屏/切权）'
          : 'WebRTC 公网串流已建立（支持全局快捷键切屏/切权与系统级操控）';
    } else {
      setLivePill('live', '纯数据通道');
      statusEl.textContent = 'WebRTC 无画面纯数据通道已建立（零 GPU 编码，按需可原地升轨画面）';
    }
  } catch (err) {
    if (pc === currentPc) {
      clearFailedOfferSession(true);
    }
    showNotice('建立 WebRTC 通道失败：' + (err && err.message ? err.message : err));
  }
}

async function approveRequest(mode) {
  const targetChannel = pendingApprovalChannel || getEffectiveChannel();
  pendingApprovalChannel = null;
  hasPendingApproval = false;
  const clientMeta = pendingApprovalClient || {};
  pendingApprovalClient = null;
  approvalCard.style.display = 'none';
  hasActivePeer = true;
  activeSignalingChannel = targetChannel;
  activeSignalingWs = getChannelWs(targetChannel);
  currentControlEnabled = mode === 'full_control';
  const isEphemeral = Boolean(
    (approvalEphemeralCheck && approvalEphemeralCheck.checked) || clientMeta.sessionKind === 'ephemeral'
  );
  const reqMediaMode = clientMeta.mediaMode === 'data_only' ? 'data_only' : 'av';
  activeRemoteDeviceLabel = String(clientMeta.deviceLabel || 'remote').slice(0, 64);
  const approvedAgentBridge = normalizeAgentBridgeMode(currentHostAgentBridgeMode, isEphemeral);
  const capabilities = {
    fileTransfer: approvalAllowFileCheck ? Boolean(approvalAllowFileCheck.checked) : !isEphemeral,
    clipboardSync: approvalAllowClipCheck ? Boolean(approvalAllowClipCheck.checked) : !isEphemeral,
    agentBridge: approvedAgentBridge,
    agentWssFallback: !isEphemeral && approvedAgentBridge !== 'off',
  };
  activeSessionEphemeral = isEphemeral;
  activeSessionMediaMode = reqMediaMode;
  activeSessionCapabilities = capabilities;
  setActiveSessionEngine(clientMeta.engineMode);
  await syncSessionCapabilitiesToMain();
  await window.airdeskAPI.setSessionActive({ active: true, mediaMode: reqMediaMode });
  await window.airdeskAPI.setControlPermission(currentControlEnabled);
  updateControlButtonUi();
  const decisionPayload = {
    type: 'host:approval_decision',
    approved: true,
    mode,
    ephemeral: isEphemeral,
    capabilities,
    engineMode: activeSessionEngine ? activeSessionEngine.mode : ENGINE_MODES.CRUISE,
    hostDisplayFrequency: getActiveDisplayRefreshRateHz(),
    ...(cachedHostVideoEncoders ? { hostVideoEncoders: cachedHostVideoEncoders } : {}),
      ...(cachedHostPlatform ? { hostPlatform: cachedHostPlatform } : {}),
      ...(cachedHostMachNative ? { hostMachNative: cachedHostMachNative } : {}),
  };
  if (activeRelayMaxBitrateKbps) {
    decisionPayload.relayMaxBitrateKbps = activeRelayMaxBitrateKbps;
  }
  if (!isEphemeral && targetChannel === 'relay' && window.airdeskAPI.issueRelayTrustedToken) {
    const issued = await window.airdeskAPI.issueRelayTrustedToken({
      mode,
      deviceLabel: clientMeta.deviceLabel || '远程移动设备',
      platformHint: clientMeta.platformHint || 'Mobile',
      ipMasked: clientMeta.ipMasked || 'WAN',
    });
    if (issued && issued.sessionToken) {
      decisionPayload.sessionToken = issued.sessionToken;
      activeRelaySessionToken = issued.sessionToken;
    }
    if (issued && issued.macAddress) {
      decisionPayload.macAddress = issued.macAddress;
    }
  }
  sendOnChannel(targetChannel, decisionPayload);
}

function rejectRequest() {
  const targetChannel = pendingApprovalChannel || getEffectiveChannel();
  pendingApprovalChannel = null;
  hasPendingApproval = false;
  pendingApprovalClient = null;
  approvalCard.style.display = 'none';
  sendOnChannel(targetChannel, { type: 'host:approval_decision', approved: false });
}

async function init() {
  probeHostHardwareVideoEncoders()
    .then((caps) => {
      cachedHostVideoEncoders = caps;
      const hasHwEnc = Boolean(caps && (caps.h264Hw || caps.hevcHw || caps.av1Hw));
      if (framerateSelect && localStorage.getItem(STORAGE_FPS_KEY) === null && hasHwEnc && framerateSelect.value !== '60') {
        framerateSelect.value = '60';
        mediaCapture.clearWarmDisplayTracks();
        if (mediaCapture.getLocalStream() && displaySelect) {
          mediaCapture
            .switchActiveDisplay(displaySelect.value, true)
            .then(() => {
              resetAdaptiveBitrate(defaultBitrateKbps());
              return applyVideoParameters(abr.state.currentTargetKbps, captureMaxFps());
            })
            .catch(() => {});
        }
      }
      for (const ch of ['lan', 'relay']) {
        const sock = getChannelWs(ch);
        if (sock && sock.readyState === WebSocket.OPEN) {
          try {
            sock.send(JSON.stringify({ type: 'host:update_config', hostVideoEncoders: caps }));
          } catch {}
        }
      }
    })
    .catch(() => {});
  if (enableStaticFrameBoostCheckbox) {
    const savedBoost = localStorage.getItem(STORAGE_STATIC_BOOST_KEY);
    enableStaticFrameBoostCheckbox.checked = savedBoost !== '0';
    const initSfb = getCruiseStaticBoost();
    if (initSfb && typeof initSfb.setEnabled === 'function') {
      initSfb.setEnabled(enableStaticFrameBoostCheckbox.checked);
    }
    enableStaticFrameBoostCheckbox.addEventListener('change', () => {
      const enabled = Boolean(enableStaticFrameBoostCheckbox.checked);
      localStorage.setItem(STORAGE_STATIC_BOOST_KEY, enabled ? '1' : '0');
      const curSfb = getCruiseStaticBoost();
      if (curSfb && typeof curSfb.setEnabled === 'function') {
        curSfb.setEnabled(enabled);
        if (!enabled) stopStaticBoostMotionPoll();
      }
    });
  }
  const info = await window.airdeskAPI.getSystemInfo();
  if (info && typeof info.appVersion === 'string' && info.appVersion.trim()) {
    const verLabel = 'v' + info.appVersion.trim();
    const badgeEl = document.getElementById('appVersionBadge');
    if (badgeEl) badgeEl.textContent = verLabel;
    document.title = 'AirDesk Desktop ' + verLabel;
  }
  cachedHostname = typeof info.hostname === 'string' ? info.hostname.trim() : '';
  cachedHostPlatform =
    info && (info.platform === 'win32' || info.platform === 'darwin' || info.platform === 'linux')
      ? info.platform
      : null;
  if (cachedHostPlatform && document.body) {
    document.body.dataset.platform = cachedHostPlatform;
  }
  // B5-9: Disable and annotate Windows-only host controls on macOS (darwin).
  if (cachedHostPlatform === 'darwin') {
    for (const id of ['allowRemotePrivacyCurtain', 'allowRemoteLock', 'allowRemotePower']) {
      const cb = document.getElementById(id);
      if (cb) {
        cb.disabled = true;
        cb.title = '仅 Windows 支持';
        const row = cb.closest('label') || cb.parentElement;
        if (row && !row.title) row.title = '仅 Windows 支持';
      }
    }
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.machNativeProbe === 'function') {
    machNativeProbePromise = window.airdeskAPI
      .machNativeProbe()
      .then((caps) => {
        cachedHostMachNative = caps || null;
        if (cachedHostMachNative && typeof sendOnAllOpenSignaling === 'function') {
          sendOnAllOpenSignaling({
            type: 'host:update_config',
            hostMachNative: cachedHostMachNative,
          });
        }
        return cachedHostMachNative;
      })
      .catch(() => null);
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onMachVideoFrame === 'function') {
    window.airdeskAPI.onMachVideoFrame((buf) => {
      const res = machHostPipeline.handleSidecarFrame(buf);
      if (res && res.sent) {
        if (!machNativeWebRtcPaused) {
          pauseWebRtcVideoForMachNative();
        }
        if (
          activeMachNativeNegotiation &&
          !activeMachNativeNegotiation.rampedUp &&
          activeMachNativeNegotiation.fullBitrateKbps > activeMachNativeNegotiation.initialBitrateKbps &&
          typeof window.airdeskAPI.machNativeReconfigure === 'function'
        ) {
          const negRef = activeMachNativeNegotiation;
          negRef.rampedUp = true;
          setTimeout(() => {
            if (activeMachNativeNegotiation === negRef) {
              window.airdeskAPI
                .machNativeReconfigure({ bitrateKbps: negRef.fullBitrateKbps })
                .catch(() => {});
            }
          }, 500);
        }
      }
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onMachNativeEvent === 'function') {
    window.airdeskAPI.onMachNativeEvent((evt) => {
      if (!evt || typeof evt !== 'object') return;
      if (evt.event === 'stats') {
        lastMachNativeStats = evt;
      } else if (evt.event === 'error') {
        stopMachNativeSession(evt.reason || 'sidecar_error', true);
      } else if (evt.event === 'paused_secure_desktop' && reliableDc && reliableDc.readyState === 'open') {
        try {
          reliableDc.send(JSON.stringify({ t: 'mach:state', active: false, pausedReason: 'secure_desktop' }));
        } catch {}
      } else if (evt.event === 'resumed_secure_desktop' && reliableDc && reliableDc.readyState === 'open') {
        try {
          reliableDc.send(JSON.stringify({ t: 'mach:state', active: true, pausedReason: '' }));
        } catch {}
      }
    });
  }
  const macPermCard = document.getElementById('macPermissionCard');
  const macPermScreenBadge = document.getElementById('macPermScreenBadge');
  const macPermAccessBadge = document.getElementById('macPermAccessBadge');
  const renderMacPermissionsCard = (perm) => {
    if (!macPermCard) return;
    if (!perm || !perm.supported) {
      macPermCard.style.display = 'none';
      return;
    }
    const screenOk = perm.screen === 'granted';
    const accessOk = Boolean(perm.accessibility);
    if (macPermScreenBadge) {
      macPermScreenBadge.textContent = screenOk ? '屏幕录制：已授权' : '屏幕录制：未授权';
      macPermScreenBadge.classList.toggle('live', screenOk);
    }
    if (macPermAccessBadge) {
      macPermAccessBadge.textContent = accessOk ? '辅助功能：已授权' : '辅助功能：未授权';
      macPermAccessBadge.classList.toggle('live', accessOk);
    }
    macPermCard.style.display = screenOk && accessOk ? 'none' : '';
  };
  if (info && info.macPermissions) {
    renderMacPermissionsCard(info.macPermissions);
  }
  const btnMacPermRefresh = document.getElementById('btnMacPermRefresh');
  if (btnMacPermRefresh && window.airdeskAPI && typeof window.airdeskAPI.getMacPermissions === 'function') {
    btnMacPermRefresh.addEventListener('click', async () => {
      try {
        const latest = await window.airdeskAPI.getMacPermissions();
        renderMacPermissionsCard(latest);
        if (latest && latest.screen === 'granted' && latest.accessibility) {
          showNotice('macOS 屏幕录制与辅助功能权限已全部就绪');
        }
      } catch {}
    });
  }
  const btnOpenMacScreenPerm = document.getElementById('btnOpenMacScreenPerm');
  if (btnOpenMacScreenPerm && window.airdeskAPI && typeof window.airdeskAPI.openMacPrivacySettings === 'function') {
    btnOpenMacScreenPerm.addEventListener('click', () => {
      window.airdeskAPI.openMacPrivacySettings('screen').catch(() => {});
    });
  }
  const btnOpenMacAccessPerm = document.getElementById('btnOpenMacAccessPerm');
  if (btnOpenMacAccessPerm && window.airdeskAPI && typeof window.airdeskAPI.openMacPrivacySettings === 'function') {
    btnOpenMacAccessPerm.addEventListener('click', () => {
      window.airdeskAPI.openMacPrivacySettings('accessibility').catch(() => {});
    });
  }
  const btnRestartMacHelper = document.getElementById('btnRestartMacHelper');
  if (btnRestartMacHelper && window.airdeskAPI && typeof window.airdeskAPI.restartInputHelper === 'function') {
    btnRestartMacHelper.addEventListener('click', async () => {
      try {
        const res = await window.airdeskAPI.restartInputHelper();
        if (res && res.macPermissions) renderMacPermissionsCard(res.macPermissions);
        showNotice('已重启 macOS 原生输入服务');
      } catch {}
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onMacPermissionStatus === 'function') {
    window.airdeskAPI.onMacPermissionStatus(() => {
      if (typeof window.airdeskAPI.getMacPermissions === 'function') {
        window.airdeskAPI.getMacPermissions().then(renderMacPermissionsCard).catch(() => {});
      }
    });
  }
  hostIdentity = info.hostIdentity || null;
  if (hostIdTextEl) {
    hostIdTextEl.textContent = (hostIdentity && hostIdentity.hostId) || '------------';
  }
  if (hostIdentity && hostIdentity.ephemeralSecretFallback) {
    showNotice('系统密钥链暂不可用，当前以临时主机密钥运行，公网中继认领可能失败，请检查系统凭据保护后重启 AirDesk');
  }
  updateUnattendedPasswordUi(info.unattendedPasswordStatus || null);
  const hostSettings = info.hostSettings || {};
  enableLocalLanAlongsideRelay = hostSettings.enableLocalLanAlongsideRelay !== false;
  if (enableLocalLanAlongsideRelayCheckbox) {
    enableLocalLanAlongsideRelayCheckbox.checked = enableLocalLanAlongsideRelay;
  }
  if (allowRemotePrivacyCurtainCheckbox) {
    allowRemotePrivacyCurtainCheckbox.checked = Boolean(hostSettings.allowRemotePrivacyCurtain);
  }
  if (allowRemoteLockCheckbox) {
    allowRemoteLockCheckbox.checked = hostSettings.allowRemoteLock !== false;
  }
  if (allowRemotePowerCheckbox) {
    allowRemotePowerCheckbox.checked = Boolean(hostSettings.allowRemotePower);
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.getPrivacyCurtainState === 'function') {
    window.airdeskAPI
      .getPrivacyCurtainState()
      .then((st) => {
        if (st) {
          currentPrivacyCurtainState = st;
          renderPrivacyCurtainUi();
        }
      })
      .catch(() => {});
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onPrivacyCurtainChanged === 'function') {
    window.airdeskAPI.onPrivacyCurtainChanged((st) => {
      if (!st) return;
      currentPrivacyCurtainState = st;
      renderPrivacyCurtainUi();
      pushPrivacyStateToClient(st);
      if (!st.active && st.reason && st.reason !== 'host_manual' && st.reason !== 'remote_manual') {
        if (st.reason === 'physical_mouse_override') {
          showNotice('检测到本机物理鼠标移动：隐私幕布已自动关闭');
        } else if (st.reason === 'secure_desktop_entered') {
          showNotice('进入 UAC/锁屏安全桌面：隐私幕布已自动关闭');
        } else if (st.reason === 'remote_policy_disabled') {
          showNotice('已关闭远端隐私幕布权限：当前隐私幕布已自动撤幕');
        }
      }
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onDisplayModeState === 'function') {
    window.airdeskAPI.onDisplayModeState((st) => {
      pushDisplayModeStateToClient(st);
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onPowerPolicyChanged === 'function') {
    window.airdeskAPI.onPowerPolicyChanged((st) => {
      pushPowerStateToClient(st);
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onPowerBeforeDisconnect === 'function') {
    window.airdeskAPI.onPowerBeforeDisconnect((payload) => {
      const action = payload && typeof payload.action === 'string' ? payload.action : '';
      if (action !== 'sleep' && action !== 'restart') return;
      if (payload && payload.state) {
        pushPowerStateToClient(payload.state, { ok: true, accepted: true, action });
      }
      if (activeSignalingChannel) {
        sendOnChannel(activeSignalingChannel, {
          type: 'session:close',
          reason: action === 'sleep' ? 'host_sleeping' : 'host_restarting',
        });
      }
    });
  }
  displaysMeta = info.displays || [];
  localSignalingInfo = info.localSignaling || null;
  currentControlEnabled = Boolean(info.controlEnabled);
  await refreshDisplaysUi(displaysMeta);

  const savedMode = localStorage.getItem(STORAGE_MODE_KEY);
  if (info.defaultSignalingUrl) {
    localStorage.setItem(STORAGE_SERVER_KEY, info.defaultSignalingUrl);
    signalingModeSelect.value = 'remote';
  } else if (savedMode === 'remote' || savedMode === 'local') {
    signalingModeSelect.value = savedMode;
  } else {
    signalingModeSelect.value = localSignalingInfo && localSignalingInfo.running ? 'local' : 'remote';
  }
  syncSignalingInputState();
  updateControlButtonUi();
  updateFirewallUi(info.firewall);
  if (btnFixFirewall) {
    btnFixFirewall.onclick = async () => {
      btnFixFirewall.disabled = true;
      try {
        const res = await window.airdeskAPI.ensureFirewallRule();
        updateFirewallUi(res && res.firewall ? res.firewall : await window.airdeskAPI.checkFirewall());
        if (res && res.ok) {
          showNotice('Windows 防火墙已放行 TCP/UDP 47820 端口');
        } else {
          showNotice((res && res.error) || '未能写入防火墙规则，请确认允许管理员 UAC 授权');
        }
      } finally {
        btnFixFirewall.disabled = false;
      }
    };
  }
  if (btnUsbDirect) btnUsbDirect.onclick = () => runUsbDirectSetup(false);
  if (btnUsbTether) btnUsbTether.onclick = () => runUsbDirectSetup(true);

  if (btnSendFiles && fileSendInput) {
    btnSendFiles.onclick = () => fileSendInput.click();
    fileSendInput.onchange = () => {
      if (fileSendInput.files && fileSendInput.files.length > 0) {
        fileTransfer.enqueueFilesForMobile(fileSendInput.files);
      }
      fileSendInput.value = '';
    };
  }
  if (btnOpenDownloads) {
    btnOpenDownloads.onclick = () => {
      if (window.airdeskAPI.openDownloadsFolder) {
        window.airdeskAPI.openDownloadsFolder().catch(() => {});
      }
    };
  }
  if (window.airdeskAPI.onLanFileReceived) {
    window.airdeskAPI.onLanFileReceived((data) => {
      if (!data || !data.finalName) return;
      fileTransfer.updateFileTransferUi(
        '局域网快传接收完成：' + data.finalName + ' (' + formatFileBytes(data.size) + ')',
        1
      );
      fileTransfer.appendFileTransferLog('局域网快传收到：' + (data.savedPath || data.finalName));
      showNotice('已通过局域网快传收到文件：' + data.finalName);
    });
  }
  if (fileDropZone) {
    fileDropZone.onclick = () => {
      if (fileSendInput) fileSendInput.click();
    };
    fileDropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      fileDropZone.classList.add('is-dragover');
    });
    fileDropZone.addEventListener('dragleave', () => {
      fileDropZone.classList.remove('is-dragover');
    });
    fileDropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      fileDropZone.classList.remove('is-dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        fileTransfer.enqueueFilesForMobile(e.dataTransfer.files);
      }
    });
  }

  enableVkbCheckbox.checked = localStorage.getItem(STORAGE_VKB_KEY) === '1';
  enableAudioCheckbox.checked = localStorage.getItem(STORAGE_AUDIO_KEY) === '1';
  enableVkbCheckbox.onchange = () => {
    localStorage.setItem(STORAGE_VKB_KEY, enableVkbCheckbox.checked ? '1' : '0');
    pushUiConfigToClient();
    showNotice(enableVkbCheckbox.checked ? '已开启移动端虚拟键盘入口（手机端可一键弹出/收起）' : '已关闭移动端虚拟键盘入口（手机端按钮已完全隐藏）');
  };
  enableAudioCheckbox.onchange = () => {
    mediaCapture.setDesktopAudioEnabled(Boolean(enableAudioCheckbox.checked), false);
  };

  virtualAudioInfo =
    info.virtualAudio ||
    (window.airdeskAPI.getVirtualAudioInfo ? await window.airdeskAPI.getVirtualAudioInfo() : null);
  if (virtualAudioToggleWrap && muteHostVirtualAudioCheckbox) {
    if (virtualAudioInfo && virtualAudioInfo.available) {
      virtualAudioToggleWrap.style.display = 'inline-flex';
      if (virtualAudioToggleLabel) {
        virtualAudioToggleLabel.textContent =
          '串流音频时切换至虚拟声卡静音本机 (' + virtualAudioInfo.deviceName + ')';
      }
      muteHostVirtualAudioCheckbox.checked = localStorage.getItem(STORAGE_VIRTUAL_AUDIO_KEY) === '1';
      muteHostVirtualAudioCheckbox.onchange = async () => {
        const checked = Boolean(muteHostVirtualAudioCheckbox.checked);
        localStorage.setItem(STORAGE_VIRTUAL_AUDIO_KEY, checked ? '1' : '0');
        if (hasActivePeer && enableAudioCheckbox && enableAudioCheckbox.checked && window.airdeskAPI.setVirtualAudioRoute) {
          const res = await window.airdeskAPI.setVirtualAudioRoute({
            enable: checked,
            deviceId: virtualAudioInfo.deviceId || '',
          });
          await new Promise((r) => setTimeout(r, 150));
          mediaCapture.stopAudioCaptureOnly();
          const at = await mediaCapture.ensureDesktopAudioTrack();
          if (audioSender && at) {
            await audioSender.replaceTrack(at).catch(() => {});
          }
          if (checked) {
            showNotice(
              res && res.ok
                ? '已切换本机默认输出至虚拟声卡 (' + (res.deviceName || virtualAudioInfo.deviceName) + ')，本机已静音'
                : '切换虚拟声卡失败：' + ((res && res.reason) || '未知错误')
            );
          } else {
            showNotice('已恢复原默认音频输出设备');
          }
        } else {
          showNotice(
            checked
              ? '已启用：串流声音期间自动切至虚拟声卡静音本机'
              : '已关闭虚拟声卡自动静音本机'
          );
        }
      };
    } else {
      virtualAudioToggleWrap.style.display = 'none';
      muteHostVirtualAudioCheckbox.checked = false;
    }
  }

  hostInSecureDesktop = Boolean(info.secureDesktopActive);
  hostElevatedConnected = Boolean(info.elevatedService && info.elevatedService.pipeConnected);
  if (window.airdeskAPI.onSecureDesktop) {
    window.airdeskAPI.onSecureDesktop((data) => {
      const wasActive = hostInSecureDesktop;
      hostInSecureDesktop = Boolean(data && data.active);
      hostElevatedConnected = Boolean(data && data.elevatedConnected);
      sendSecureDesktopToClient();
      if (hostInSecureDesktop) {
        if (secureDesktopRecoverTimer) {
          clearTimeout(secureDesktopRecoverTimer);
          secureDesktopRecoverTimer = null;
        }
        showNotice('检测到 Windows UAC / 安全桌面，已通知控制端并释放远程按键', 5000);
      } else if (wasActive) {
        if (secureDesktopRecoverTimer) clearTimeout(secureDesktopRecoverTimer);
        secureDesktopRecoverTimer = setTimeout(() => {
          secureDesktopRecoverTimer = null;
          mediaCapture.recoverVideoCaptureIfNeeded('secure_desktop_exit').catch(() => {});
        }, 300);
      }
    });
  }

  const ips = info.interfaces.map((i) => i.tag + ': ' + i.address).join('  ·  ');
  const svcConnected = Boolean(info.elevatedService && info.elevatedService.pipeConnected);
  netInfoEl.textContent =
    '本机网卡（已关闭 mDNS）: ' +
    (ips || '未检测到外部网卡') +
    '  ·  本地信令: ' +
    (localSignalingInfo && localSignalingInfo.running
      ? localSignalingInfo.preferredHttpUrl + ' (运行中)'
      : '未启动') +
    '  ·  原生 Helper: ' +
    (info.helperReady ? (svcConnected ? 'SYSTEM 提权服务' : '普通绿色模式') : '未就绪');

  updateElevatedServiceUi(info.elevatedService);
  if (btnInstallService) {
    btnInstallService.onclick = async () => {
      btnInstallService.disabled = true;
      if (btnUninstallService) btnUninstallService.disabled = true;
      try {
        showNotice('请在弹出的 Windows UAC 确认框中允许安装后台输入服务...', 5000);
        const res = await window.airdeskAPI.installElevatedService();
        updateElevatedServiceUi(res && res.status ? res.status : await window.airdeskAPI.getElevatedServiceStatus());
        if (res && res.ok) {
          showNotice('Windows 后台提权服务已安装并接入成功！');
        } else {
          showNotice((res && res.error) || '后台提权服务安装未完成');
        }
      } finally {
        btnInstallService.disabled = false;
        if (btnUninstallService) btnUninstallService.disabled = false;
      }
    };
  }
  if (btnUninstallService) {
    btnUninstallService.onclick = async () => {
      btnUninstallService.disabled = true;
      if (btnInstallService) btnInstallService.disabled = true;
      try {
        const res = await window.airdeskAPI.uninstallElevatedService();
        updateElevatedServiceUi(res && res.status ? res.status : await window.airdeskAPI.getElevatedServiceStatus());
        if (res && res.ok) {
          showNotice('已卸载后台提权服务并恢复普通绿色模式');
        } else {
          showNotice((res && res.error) || '后台服务卸载失败');
        }
      } finally {
        btnUninstallService.disabled = false;
        if (btnInstallService) btnInstallService.disabled = false;
      }
    };
  }
  if (btnRefreshService) {
    btnRefreshService.onclick = async () => {
      const st = await window.airdeskAPI.getElevatedServiceStatus();
      updateElevatedServiceUi(st);
      showNotice(st && st.pipeConnected ? '后台提权服务已连接' : '后台服务状态已刷新');
    };
  }

  hotkeyListEl.innerHTML = '';
  for (const hk of info.shortcuts || []) {
    const item = document.createElement('div');
    item.className = 'hk-item';
    item.innerHTML =
      '<span class="hk-key">' +
      hk.label +
      '</span><span class="' +
      (hk.active ? 'hk-desc' : 'hk-desc-conflict') +
      '">' +
      hk.desc +
      (hk.active ? '' : '（被占用）') +
      '</span>';
    hotkeyListEl.appendChild(item);
  }

  window.airdeskAPI.onEmergencyStop(() => {
    currentControlEnabled = false;
    activeSessionCapabilities.agentBridge = 'off';
    activeSessionCapabilities.agentWssFallback = false;
    syncSessionCapabilitiesToMain().catch(() => {});
    clearMobileAgentBridge();
    hostAgentRpc.detachChannel('emergency_stop');
    if (hostAgentWssE2ee) {
      try {
        hostAgentWssE2ee.close('emergency_stop');
      } catch {}
      hostAgentWssE2ee = null;
    }
    if (agentDc) {
      try {
        agentDc.close();
      } catch {}
      agentDc = null;
    }
    updateControlButtonUi();
    statusEl.textContent = '已触发物理急停 (Ctrl+Alt+Esc)，远程操控权限已切断并释放所有按键';
    showNotice('已触发物理急停：所有远程按键已安全释放');
    if (reliableDc && reliableDc.readyState === 'open') {
      reliableDc.send(
        JSON.stringify({
          t: 'perm',
          controlEnabled: false,
          reason: '电脑端已触发物理急停 (Ctrl+Alt+Esc)',
        })
      );
    }
    sendOnAllOpenSignaling({ type: 'host:emergency_stop' });
  });

  window.airdeskAPI.onHotkeyAction(async (evt) => {
    if (!evt || !evt.action) return;
    if (evt.action === 'toggle-stream') {
      if (isHosting) await stopHost('已通过全局快捷键 (Ctrl+Alt+S) 停止共享');
      else await startHost();
    } else if (evt.action === 'cycle-display') {
      if (screenSources.length <= 1) {
        showNotice('当前仅检测到 1 台显示器');
        return;
      }
      const idx = screenSources.findIndex((s) => (s.displayId || s.id) === displaySelect.value);
      const next = screenSources[(idx + 1) % screenSources.length];
      if (next) {
        const nextId = next.displayId || next.id;
        displaySelect.value = nextId;
        if (mediaCapture.getLocalStream()) {
          await mediaCapture.switchActiveDisplay(nextId);
          await restartMachNativeForDisplay(nextId);
        }
        showNotice('快捷键切屏：已切换至 ' + next.name);
      }
    } else if (evt.action === 'toggle-control') {
      currentControlEnabled = Boolean(evt.controlEnabled);
      updateControlButtonUi();
      const label = currentControlEnabled ? '允许远程操控' : '仅观看（只读）';
      showNotice('快捷键切权 (Ctrl+Alt+L)：当前已切换为「' + label + '」');
      if (activeSignalingChannel === 'relay' && activeRelaySessionToken && window.airdeskAPI.updateRelayTokenMode) {
        window.airdeskAPI
          .updateRelayTokenMode({
            sessionToken: activeRelaySessionToken,
            mode: currentControlEnabled ? 'full_control' : 'view_only',
          })
          .catch(() => {});
      }
      sendOnActiveSignaling({
        type: 'host:update_config',
        activeMode: currentControlEnabled ? 'full_control' : 'view_only',
      });
      if (reliableDc && reliableDc.readyState === 'open') {
        reliableDc.send(
          JSON.stringify({
            t: 'perm',
            controlEnabled: currentControlEnabled,
            reason: '电脑端快捷键已切换至：' + label,
          })
        );
      }
    } else if (evt.action === 'toggle-control-blocked') {
      currentControlEnabled = false;
      updateControlButtonUi();
      showNotice(evt.reason || '当前无活跃手机连接，暂不可切换操控权限');
    } else if (evt.action === 'approve-full' && hasPendingApproval) {
      await approveRequest('full_control');
      showNotice('已通过快捷键 (Ctrl+Alt+Y) 批准连接并开启操控');
    } else if (evt.action === 'reject-request' && hasPendingApproval) {
      rejectRequest();
      showNotice('已通过快捷键 (Ctrl+Alt+N) 拒绝连接请求');
    }
  });

  window.airdeskAPI.onPhysicalOverride(() => {
    showNotice('检测到本机物理鼠标移动：已自动让权 3 秒并释放远程鼠标按键');
  });

  window.airdeskAPI.onInputsReleased((data) => {
    showNotice('防卡键/安全事件触发：' + (data && data.reason ? data.reason : '已释放全部输入'));
  });

  window.airdeskAPI.onDisplaysChanged((nextDisplays) => {
    mediaCapture.clearWarmDisplayTracks();
    refreshDisplaysUi(nextDisplays).catch(() => {});
    showNotice('检测到显示器热插拔，已刷新屏幕列表');
  });

  signalingModeSelect.onchange = syncSignalingInputState;

  displaySelect.onchange = () => {
    if (mediaCapture.getLocalStream()) {
      mediaCapture
        .switchActiveDisplay(displaySelect.value)
        .then(() => restartMachNativeForDisplay(displaySelect.value))
        .catch((err) => {
          showNotice('切换显示器失败：' + err.message);
        });
    }
  };

  const savedRes = localStorage.getItem(STORAGE_RES_KEY);
  if (savedRes === '720p' || savedRes === '1080p' || savedRes === '1440p' || savedRes === 'native') {
    resolutionSelect.value = savedRes;
  } else {
    // Legacy '900p' or unknown values silently migrate to '1080p'.
    resolutionSelect.value = '1080p';
    if (savedRes === '900p') localStorage.setItem(STORAGE_RES_KEY, '1080p');
  }
  resolutionSelect.onchange = () => {
    localStorage.setItem(STORAGE_RES_KEY, resolutionSelect.value);
    mediaCapture.clearWarmDisplayTracks();
    if (mediaCapture.getLocalStream()) {
      mediaCapture
        .switchActiveDisplay(displaySelect.value, true)
        .then(() => {
          resetAdaptiveBitrate(defaultBitrateKbps());
          return applyVideoParameters(abr.state.currentTargetKbps, captureMaxFps());
        })
        .catch((err) => {
          showNotice('切换分辨率失败：' + err.message);
        });
    }
  };

  if (contentHintSelect) {
    restoreSavedContentHintSelect();
    contentHintSelect.onchange = () => {
      localStorage.setItem(STORAGE_HINT_KEY, contentHintSelect.value);
      mediaCapture.applyContentHintToActiveTrack();
      showNotice(
        '已切换编码策略：' +
          (contentHintSelect.value === 'auto'
            ? '自动硬编探测（优先 detail 硬编，避免误触软编）'
            : contentHintSelect.value)
      );
    };
  }
  if (codecSelect) {
    const savedCodec = localStorage.getItem(STORAGE_CODEC_KEY);
    codecSelect.value = savedCodec === 'hevc' ? 'hevc' : 'h264';
    codecSelect.onchange = () => {
      localStorage.setItem(STORAGE_CODEC_KEY, codecSelect.value);
      showNotice(
        codecSelect.value === 'hevc'
          ? '已设为优先 H.265/HEVC（下次建立连接时生效，不支持时自动回退 H.264）'
          : '已设为 H.264 低延迟通用编码（下次建立连接时生效）'
      );
    };
  }
  if (enableIdleFpsSaverCheckbox) {
    enableIdleFpsSaverCheckbox.checked = localStorage.getItem(STORAGE_IDLE_FPS_KEY) === '1';
    enableIdleFpsSaverCheckbox.onchange = () => {
      localStorage.setItem(STORAGE_IDLE_FPS_KEY, enableIdleFpsSaverCheckbox.checked ? '1' : '0');
      if (!enableIdleFpsSaverCheckbox.checked && isIdleThrottled) {
        isIdleThrottled = false;
        applyVideoParameters(
          abr.state.currentTargetKbps,
          abr.state.adaptiveFpsCap || captureMaxFps()
        ).catch(() => {});
      }
      showNotice(
        enableIdleFpsSaverCheckbox.checked
          ? '已开启空闲 12s 自动降帧节能 (8fps)'
          : '已关闭空闲降帧节能，保持恒定目标帧率'
      );
    };
  }
  if (enableAutoClipboardCheckbox) {
    enableAutoClipboardCheckbox.checked = localStorage.getItem(STORAGE_AUTO_CLIP_KEY) === '1';
    enableAutoClipboardCheckbox.onchange = () => {
      localStorage.setItem(STORAGE_AUTO_CLIP_KEY, enableAutoClipboardCheckbox.checked ? '1' : '0');
      showNotice(
        enableAutoClipboardCheckbox.checked
          ? '已开启电脑剪贴板自动同步至手机（仅在允许操控且文本变化时推送）'
          : '已关闭剪贴板自动同步'
      );
    };
  }
  if (allowVirtualNetCheckbox) {
    allowVirtualNetCheckbox.checked = localStorage.getItem(STORAGE_VNET_KEY) === '1';
    allowVirtualNetCheckbox.onchange = () => {
      localStorage.setItem(STORAGE_VNET_KEY, allowVirtualNetCheckbox.checked ? '1' : '0');
      showNotice(
        allowVirtualNetCheckbox.checked
          ? '已允许 Tailscale / ZeroTier 100.64.0.0/10 异地组网直连'
          : '已恢复仅局域网直连（自动拦截 Tailscale 与 Clash TUN 虚拟网段）'
      );
    };
  }
  if (customStunInput) {
    customStunInput.value = localStorage.getItem(STORAGE_ICE_KEY) || '';
    customStunInput.onchange = () => {
      localStorage.setItem(STORAGE_ICE_KEY, customStunInput.value.trim());
    };
  }
  if (relayAccessKeyInput) {
    relayAccessKeyInput.value = localStorage.getItem(STORAGE_RELAY_KEY) || '';
    relayAccessKeyInput.onchange = () => {
      localStorage.setItem(STORAGE_RELAY_KEY, relayAccessKeyInput.value.trim());
      relayAccessKeyInput.style.borderColor = '';
    };
  }
  if (btnTestRelayHealth) {
    btnTestRelayHealth.onclick = async () => {
      const targetUrl = serverInput ? serverInput.value.trim() : '';
      if (!targetUrl) {
        if (relayProbeHint) {
          relayProbeHint.style.display = 'block';
          relayProbeHint.style.color = 'var(--danger)';
          relayProbeHint.textContent = '请先填写公网中继地址';
        }
        return;
      }
      btnTestRelayHealth.disabled = true;
      if (relayProbeHint) {
        relayProbeHint.style.display = 'block';
        relayProbeHint.style.color = 'var(--text-secondary)';
        relayProbeHint.textContent = '正在探测 /health ...';
      }
      try {
        const res = await probeRelayHealth(targetUrl, { timeoutMs: 5000 });
        const fb = formatRelayProbeFeedback(res);
        const currentKey = relayAccessKeyInput ? relayAccessKeyInput.value.trim() : '';
        let text = fb.text;
        let hintColor = fb.ok ? 'var(--ok)' : 'var(--danger)';
        if (res.isAirDeskRelay && res.requiresAccessKey && !currentKey) {
          text += ' · 请在下方填写中继访问密钥 (RELAY_ACCESS_KEY)';
          if (relayAccessKeyInput) {
            relayAccessKeyInput.style.borderColor = 'var(--warn)';
            try {
              relayAccessKeyInput.focus();
            } catch {}
          }
          if (relayProbeHint) {
            relayProbeHint.style.color = 'var(--warn)';
            relayProbeHint.textContent = text;
          }
          return;
        }
        if (relayProbeHint) {
          relayProbeHint.style.color = hintColor;
          relayProbeHint.textContent = res.isAirDeskRelay && res.hasTurn ? `${text} · 正在实测 TURN 中继可达性...` : text;
        }
        if (res.isAirDeskRelay && res.hasTurn) {
          const iceRes = await fetchRelayIceServers(targetUrl, { accessKey: currentKey, timeoutMs: 5000 });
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
          if (relayProbeHint) {
            relayProbeHint.style.color = hintColor;
            relayProbeHint.textContent = text;
          }
        }
      } finally {
        btnTestRelayHealth.disabled = false;
      }
    };
  }
  async function writeTextToClipboardSafe(text) {
    if (window.airdeskAPI && typeof window.airdeskAPI.viewerWriteClipboard === 'function') {
      try {
        const res = await window.airdeskAPI.viewerWriteClipboard(String(text || ''));
        if (res && res.ok) return true;
      } catch {}
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    return false;
  }
  async function readTextFromClipboardSafe() {
    if (window.airdeskAPI && typeof window.airdeskAPI.viewerReadClipboard === 'function') {
      try {
        const res = await window.airdeskAPI.viewerReadClipboard();
        if (typeof res === 'string') return res;
        if (res && typeof res.text === 'string') return res.text;
      } catch {}
    }
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      try {
        return await navigator.clipboard.readText();
      } catch {}
    }
    return '';
  }
  function isLoopbackRelayUrl(rawUrl) {
    try {
      const s = String(rawUrl || '').trim();
      if (!s) return false;
      const normalized = /^https?:|^wss?:/i.test(s) ? s : `http://${s}`;
      const u = new URL(normalized);
      const h = (u.hostname || '').toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch {
      return false;
    }
  }
  async function resolvePreferredPublicRelayUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (trimmed && !isLoopbackRelayUrl(trimmed)) return trimmed;
    if (
      latestTailscaleFunnelStatus &&
      latestTailscaleFunnelStatus.activePublicUrl &&
      !isLoopbackRelayUrl(latestTailscaleFunnelStatus.activePublicUrl)
    ) {
      return latestTailscaleFunnelStatus.activePublicUrl;
    }
    if (window.airdeskAPI && typeof window.airdeskAPI.tailscaleFunnelGetStatus === 'function') {
      try {
        const managedPort =
          latestManagedRelayStatus && latestManagedRelayStatus.running
            ? latestManagedRelayStatus.port
            : getSelectedManagedRelayPort();
        const res = await window.airdeskAPI.tailscaleFunnelGetStatus({ managedPort });
        if (res && typeof res === 'object') {
          latestTailscaleFunnelStatus = res;
          if (typeof renderManagedRelayUi === 'function') renderManagedRelayUi();
          if (res.activePublicUrl && !isLoopbackRelayUrl(res.activePublicUrl)) {
            return res.activePublicUrl;
          }
        }
      } catch {}
    }
    return trimmed || (latestManagedRelayStatus && latestManagedRelayStatus.localHttpUrl) || '';
  }
  function setHostManualTokenRowVisible(visible) {
    if (!hostManualTokenRow) return;
    hostManualTokenRow.style.display = visible ? 'flex' : 'none';
    if (visible && hostManualTokenInput) {
      hostManualTokenInput.focus();
      hostManualTokenInput.select();
    } else if (!visible && hostManualTokenInput) {
      hostManualTokenInput.value = '';
    }
  }
  function applyHostShareTokenText(rawText) {
    const decoded = decodeRelayShareToken(rawText);
    if (!decoded.ok) {
      if (relayProbeHint) {
        relayProbeHint.style.display = 'block';
        relayProbeHint.style.color = 'var(--danger)';
        relayProbeHint.textContent = `导入失败：${decoded.error}`;
      }
      return { ok: false, error: decoded.error };
    }
    setHostManualTokenRowVisible(false);
    if (signalingModeSelect) {
      signalingModeSelect.value = 'remote';
      if (typeof signalingModeSelect.onchange === 'function') signalingModeSelect.onchange();
      else syncSignalingInputState();
    }
    if (serverInput) {
      serverInput.value = decoded.url;
      if (typeof serverInput.onchange === 'function') serverInput.onchange();
      else localStorage.setItem(STORAGE_SERVER_KEY, decoded.url);
    }
    if (relayAccessKeyInput && decoded.role === 'host') {
      const nextKey = decoded.accessKey || '';
      relayAccessKeyInput.value = nextKey;
      if (typeof relayAccessKeyInput.onchange === 'function') relayAccessKeyInput.onchange();
      else localStorage.setItem(STORAGE_RELAY_KEY, nextKey);
    }
    showNotice(
      decoded.role === 'host' && decoded.accessKey
        ? '已导入公网中继地址与访问密钥，正在自动探测连通性...'
        : '已导入公网中继地址，正在自动探测连通性...'
    );
    if (btnTestRelayHealth && typeof btnTestRelayHealth.onclick === 'function') {
      btnTestRelayHealth.onclick();
    }
    return { ok: true };
  }
  if (btnCopyViewerShareToken) {
    btnCopyViewerShareToken.onclick = async () => {
      const rawUrl = serverInput ? serverInput.value.trim() : '';
      const targetUrl = await resolvePreferredPublicRelayUrl(rawUrl);
      if (targetUrl && targetUrl !== rawUrl && serverInput && !isLoopbackRelayUrl(targetUrl)) {
        serverInput.value = targetUrl;
        if (typeof serverInput.onchange === 'function') serverInput.onchange();
        else localStorage.setItem(STORAGE_SERVER_KEY, targetUrl);
      }
      try {
        const token = encodeRelayShareToken({
          url: targetUrl,
          hostId: hostIdentity && hostIdentity.hostId ? hostIdentity.hostId : '',
          label: cachedHostname || 'AirDesk Desktop',
          role: 'viewer',
        });
        const copied = await writeTextToClipboardSafe(token);
        if (!copied) {
          showNotice('写入剪贴板失败，请重试或手动复制中继地址');
        } else if (isLoopbackRelayUrl(targetUrl)) {
          showNotice('已复制控制端分享口令，但当前地址为本机 127.0.0.1（其他电脑无法访问），请先开启 Tailscale Funnel 公网端口或填入公网地址');
        } else {
          showNotice('已复制控制端分享口令（不含访问密钥，附带本机 Host ID，可安全发给控制端）');
        }
      } catch (err) {
        showNotice(err && err.message ? err.message : '生成分享口令失败，请先填写有效的公网中继地址');
      }
    };
  }
  if (btnCopyHostShareToken) {
    btnCopyHostShareToken.onclick = async () => {
      const rawUrl = serverInput ? serverInput.value.trim() : '';
      const targetUrl = await resolvePreferredPublicRelayUrl(rawUrl);
      if (targetUrl && targetUrl !== rawUrl && serverInput && !isLoopbackRelayUrl(targetUrl)) {
        serverInput.value = targetUrl;
        if (typeof serverInput.onchange === 'function') serverInput.onchange();
        else localStorage.setItem(STORAGE_SERVER_KEY, targetUrl);
      }
      const currentKey = relayAccessKeyInput ? relayAccessKeyInput.value.trim() : '';
      try {
        const token = encodeRelayShareToken({
          url: targetUrl,
          accessKey: currentKey,
          label: cachedHostname || 'AirDesk Desktop',
          role: 'host',
        });
        const copied = await writeTextToClipboardSafe(token);
        if (!copied) {
          showNotice('写入剪贴板失败，请重试或手动复制中继地址');
        } else if (isLoopbackRelayUrl(targetUrl)) {
          showNotice('已复制被控端分享口令，但当前地址为本机 127.0.0.1（其他电脑无法访问），请先开启 Tailscale Funnel 公网端口或填入公网地址');
        } else {
          showNotice('已复制被控端分享口令（注意：包含中继访问密钥，仅限发给信任的被控端电脑）');
        }
      } catch (err) {
        showNotice(err && err.message ? err.message : '生成分享口令失败，请先填写有效的公网中继地址');
      }
    };
  }
  if (btnImportHostShareToken) {
    btnImportHostShareToken.onclick = async () => {
      const clipText = await readTextFromClipboardSafe();
      const res = applyHostShareTokenText(clipText);
      if (!res.ok) {
        setHostManualTokenRowVisible(true);
        showNotice('未能从剪贴板读取有效口令，请在下方输入框按 Ctrl+V 手动粘贴后点击「导入」');
      }
    };
  }
  if (btnApplyHostManualToken) {
    btnApplyHostManualToken.onclick = () => {
      const raw = hostManualTokenInput ? hostManualTokenInput.value.trim() : '';
      const res = applyHostShareTokenText(raw);
      if (!res.ok) {
        showNotice(`口令无效：${res.error}`);
      }
    };
  }
  if (btnCancelHostManualToken) {
    btnCancelHostManualToken.onclick = () => {
      setHostManualTokenRowVisible(false);
    };
  }
  if (hostManualTokenInput) {
    hostManualTokenInput.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter' && btnApplyHostManualToken) {
        evt.preventDefault();
        btnApplyHostManualToken.click();
      }
    });
  }
  if (btnRefreshTrusted) {
    btnRefreshTrusted.onclick = () => refreshTrustedDevicesUi();
  }
  if (btnRevokeAllTokens) {
    btnRevokeAllTokens.onclick = async () => {
      await window.airdeskAPI.revokeTrustedDevice('*');
      sendOnAllOpenSignaling({ type: 'host:update_config', revokeAllTokens: true });
      await refreshTrustedDevicesUi();
      showNotice('已清空所有已信任设备的 7 天免密凭证');
    };
  }
  if (window.airdeskAPI.onTrustedDevicesUpdated) {
    window.airdeskAPI.onTrustedDevicesUpdated(() => {
      refreshTrustedDevicesUi().catch(() => {});
    });
  }
  if (window.airdeskAPI.onTrustedTokenRevoked) {
    window.airdeskAPI.onTrustedTokenRevoked((data) => {
      if (!activeRelaySessionToken || !data) return;
      const matched =
        data.all === true ||
        (typeof data.tokenPrefix === 'string' && activeRelaySessionToken.startsWith(data.tokenPrefix));
      if (!matched) return;
      activeRelaySessionToken = '';
      if (activeSignalingChannel === 'relay' && hasActivePeer) {
        sendOnChannel('relay', { type: 'session:close', reason: '电脑端已移除当前设备信任凭证' });
        hasActivePeer = false;
        currentControlEnabled = false;
        activePeerIsOverlay = false;
        activeSignalingChannel = null;
        activeSignalingWs = null;
        if (isHosting) setLivePill('waiting', '待连接');
        updateControlButtonUi();
        cleanupPeerConnection(true);
        window.airdeskAPI.setSessionActive(false).catch(() => {});
      }
    });
  }
  if (allowRemotePrivacyCurtainCheckbox) {
    allowRemotePrivacyCurtainCheckbox.onchange = async () => {
      const want = Boolean(allowRemotePrivacyCurtainCheckbox.checked);
      const res = await window.airdeskAPI.updateHostSettings({ allowRemotePrivacyCurtain: want });
      const actual = Boolean(res && res.settings && res.settings.allowRemotePrivacyCurtain);
      allowRemotePrivacyCurtainCheckbox.checked = actual;
      showNotice(
        actual
          ? '已允许远端授权设备开启隐私幕布（动本机鼠标或按 Ctrl+Alt+Esc 随时秒撤）'
          : '已关闭远端隐私幕布权限（默认安全模式）'
      );
    };
  }
  if (allowRemoteLockCheckbox) {
    allowRemoteLockCheckbox.onchange = async () => {
      const want = Boolean(allowRemoteLockCheckbox.checked);
      const res = await window.airdeskAPI.updateHostSettings({ allowRemoteLock: want });
      const actual = Boolean(res && res.settings && res.settings.allowRemoteLock);
      allowRemoteLockCheckbox.checked = actual;
      showNotice(actual ? '已允许受信任设备远程锁屏' : '已关闭受信任设备远程锁屏权限');
    };
  }
  if (allowRemotePowerCheckbox) {
    allowRemotePowerCheckbox.onchange = async () => {
      const want = Boolean(allowRemotePowerCheckbox.checked);
      const res = await window.airdeskAPI.updateHostSettings({ allowRemotePower: want });
      const actual = Boolean(res && res.settings && res.settings.allowRemotePower);
      allowRemotePowerCheckbox.checked = actual;
      showNotice(
        actual
          ? '已开启受信任设备远程睡眠 / 重启权限（临时协助模式仍始终禁止）'
          : '已关闭远程睡眠 / 重启权限（默认安全模式）'
      );
    };
  }
  if (btnTogglePrivacyCurtain) {
    btnTogglePrivacyCurtain.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.setPrivacyCurtain !== 'function') return;
      const want = !(currentPrivacyCurtainState && currentPrivacyCurtainState.active);
      const res = await window.airdeskAPI.setPrivacyCurtain({ enabled: want, source: 'host' });
      if (res && res.state) {
        currentPrivacyCurtainState = res.state;
        renderPrivacyCurtainUi();
        pushPrivacyStateToClient(res.state);
      }
      if (!res || !res.ok) {
        showNotice('隐私幕布开启受限：' + ((res && res.reason) || '需处于已授权音视频操控会话'));
      }
    };
  }
  if (enableLocalLanAlongsideRelayCheckbox) {
    enableLocalLanAlongsideRelayCheckbox.onchange = async () => {
      const want = Boolean(enableLocalLanAlongsideRelayCheckbox.checked);
      enableLocalLanAlongsideRelay = want;
      await window.airdeskAPI.updateHostSettings({ enableLocalLanAlongsideRelay: want });
      if (isHosting && signalingModeSelect.value === 'remote') {
        if (want) {
          try {
            localSignalingInfo = await window.airdeskAPI.startLocalSignaling(47820);
            connectLocalSignalingSocket();
            showNotice('已开启双模局域网直连通道');
          } catch (err) {
            showNotice('开启局域网直连失败：' + (err && err.message ? err.message : err));
          }
        } else {
          localSignalingClient.stop({
            closePayload: { type: 'session:close', reason: '电脑端已关闭双模局域网通道' },
          });
          localWs = null;
          localPairCode = '';
          updateDualLanUi();
          if (activeSignalingChannel === 'lan') {
            hasActivePeer = false;
            currentControlEnabled = false;
            activePeerIsOverlay = false;
            activeSignalingChannel = null;
            activeSignalingWs = null;
            if (isHosting) setLivePill('waiting', '待连接');
            updateControlButtonUi();
            cleanupPeerConnection(true);
            window.airdeskAPI.setSessionActive(false).catch(() => {});
          }
          showNotice('已关闭公网模式下的局域网直连通道');
        }
      } else {
        showNotice(
          want
            ? '已开启：公网模式下同步启用局域网直连（双模常驻）'
            : '已关闭公网模式下的局域网直连'
        );
      }
    };
  }
  if (trustTtlSelect) {
    trustTtlSelect.value =
      hostSettings.trustTtlOption === '30d' || hostSettings.trustTtlOption === 'never'
        ? hostSettings.trustTtlOption
        : '7d';
    trustTtlSelect.onchange = async () => {
      const res = await window.airdeskAPI.updateHostSettings({ trustTtlOption: trustTtlSelect.value });
      if (res && res.settings) {
        trustTtlSelect.value = res.settings.trustTtlOption;
      }
      const label =
        trustTtlSelect.value === 'never'
          ? '长期有效（直到手动撤销）'
          : trustTtlSelect.value === '30d'
            ? '30 天'
            : '7 天';
      showNotice('已将免密设备有效期设为：' + label + '（新批准或重连时生效）');
    };
  }
  currentHostAgentBridgeMode = normalizeAgentBridgeMode(hostSettings.agentBridgeMode, false);
  renderAgentStatusBadge({ mode: currentHostAgentBridgeMode }, { preserveCounts: true });
  if (agentBridgeModeSelect) {
    agentBridgeModeSelect.value = currentHostAgentBridgeMode;
    agentBridgeModeSelect.onchange = async () => {
      const nextMode = normalizeAgentBridgeMode(agentBridgeModeSelect.value, false);
      const res = await window.airdeskAPI.updateHostSettings({ agentBridgeMode: nextMode });
      currentHostAgentBridgeMode = normalizeAgentBridgeMode(
        res && res.settings ? res.settings.agentBridgeMode : nextMode,
        false
      );
      agentBridgeModeSelect.value = currentHostAgentBridgeMode;
      activeSessionCapabilities.agentBridge = normalizeAgentBridgeMode(
        currentHostAgentBridgeMode,
        activeSessionEphemeral
      );
      activeSessionCapabilities.agentWssFallback =
        !activeSessionEphemeral && activeSessionCapabilities.agentBridge !== 'off';
      // Keep the bidirectional `agent-rpc` DataChannel attached even when Host inbound
      // `agentBridge === 'off'`: inbound desktop tool requests are strictly rejected in
      // `hostAgentRpc.onRequest`, while preserving the channel so a connected Android phone
      // can enable Reverse Mobile MCP at any point during the session without reconnecting.
      if (activeSessionCapabilities.agentBridge === 'off' && hostAgentWssE2ee && !activeMobileAgentHello) {
        try {
          hostAgentWssE2ee.close('agent_disabled');
        } catch {}
        hostAgentWssE2ee = null;
      }
      sendOnAllOpenSignaling({
        type: 'host:update_config',
        capabilities: buildHostSessionCapabilities(false),
      });
      await syncSessionCapabilitiesToMain();
      let needsReconnectForAgent = false;
      if (hostAgentRpc.isOpen()) {
        hostAgentRpc
          .sendHello({
            mode: activeSessionCapabilities.agentBridge,
            mediaMode: activeSessionMediaMode,
            mobileAgentBridge: true,
          })
          .catch(() => {});
      } else if (
        activeSessionCapabilities.agentBridge !== 'off' &&
        !activeSessionEphemeral &&
        pc &&
        pc.connectionState !== 'closed'
      ) {
        needsReconnectForAgent = true;
      }
      renderAgentStatusBadge({ mode: currentHostAgentBridgeMode }, { preserveCounts: true });
      showNotice(
        needsReconnectForAgent
          ? `已将 AI 远程代理通道设为：${currentHostAgentBridgeMode}（当前已连接会话需断开重连后生效）`
          : '已将 AI 远程代理通道设为：' + currentHostAgentBridgeMode
      );
    };
  }
  if (agentAllowedRootsInput) {
    agentAllowedRootsInput.value = Array.isArray(hostSettings.agentAllowedRoots)
      ? hostSettings.agentAllowedRoots.join(', ')
      : '';
  }
  if (agentCmdAllowlistInput) {
    agentCmdAllowlistInput.value = Array.isArray(hostSettings.agentCommandAllowlist)
      ? hostSettings.agentCommandAllowlist.join(', ')
      : '';
  }
  if (agentAutoPauseOnOverrideCheck) {
    agentAutoPauseOnOverrideCheck.checked = hostSettings.agentAutoPauseOnOverride !== false;
    agentAutoPauseOnOverrideCheck.onchange = async () => {
      await window.airdeskAPI.updateHostSettings({
        agentAutoPauseOnOverride: Boolean(agentAutoPauseOnOverrideCheck.checked),
      });
    };
  }
  if (btnApplyAgentPreset && agentPresetSelect) {
    btnApplyAgentPreset.onclick = async () => {
      const presetId = agentPresetSelect.value;
      const presetMap = {
        readonly_inspect: { mode: 'readonly', cmdList: [] },
        project_confirm: { mode: 'confirm', cmdList: [] },
        project_build: {
          mode: 'full',
          cmdList: ['npm', 'npx', 'node', 'pnpm', 'yarn', 'git', 'flutter', 'dart', 'dotnet', 'cmake', 'pytest', 'python', 'cargo', 'go'],
        },
        full_dev: { mode: 'full', cmdList: [] },
      };
      const picked = presetMap[presetId] || presetMap.project_confirm;
      const roots = agentAllowedRootsInput
        ? agentAllowedRootsInput.value.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      const res = await window.airdeskAPI.updateHostSettings({
        agentBridgeMode: picked.mode,
        agentAllowedRoots: roots,
        agentCommandAllowlist: picked.cmdList,
      });
      if (res && res.settings) {
        if (agentBridgeModeSelect) {
          agentBridgeModeSelect.value = res.settings.agentBridgeMode;
          if (typeof agentBridgeModeSelect.onchange === 'function') {
            await agentBridgeModeSelect.onchange();
          }
        }
        if (agentCmdAllowlistInput && Array.isArray(res.settings.agentCommandAllowlist)) {
          agentCmdAllowlistInput.value = res.settings.agentCommandAllowlist.join(', ');
        }
      }
      showNotice('已应用 AI 工作区安全模板：' + presetId);
    };
  }
  if (btnSaveAgentCmdAllowlist && agentCmdAllowlistInput) {
    btnSaveAgentCmdAllowlist.onclick = async () => {
      const cmdList = agentCmdAllowlistInput.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await window.airdeskAPI.updateHostSettings({ agentCommandAllowlist: cmdList });
      if (res && res.settings && Array.isArray(res.settings.agentCommandAllowlist)) {
        agentCmdAllowlistInput.value = res.settings.agentCommandAllowlist.join(', ');
      }
      showNotice(
        cmdList.length === 0
          ? '已清空命令白名单（恢复为按通道模式控制）'
          : '已保存 AI 命令前缀白名单（' + cmdList.length + ' 项，已禁用 Shell 串联符绕过）'
      );
    };
  }
  if (btnAgentPauseToggle) {
    btnAgentPauseToggle.onclick = async () => {
      if (window.airdeskAPI && typeof window.airdeskAPI.agentSetPaused === 'function') {
        const nextPaused = !lastAgentPausedState;
        await window.airdeskAPI.agentSetPaused(nextPaused, nextPaused ? 'manual_ui_pause' : 'manual_ui_resume');
        showNotice(nextPaused ? '已暂停 AI 写入与新命令执行' : '已恢复 AI 执行通道');
      }
    };
  }
  if (btnAgentProgressStop) {
    btnAgentProgressStop.onclick = async () => {
      if (btnKillAgentJobs && typeof btnKillAgentJobs.onclick === 'function') {
        await btnKillAgentJobs.onclick();
      }
    };
  }
  if (btnSaveAgentRoots && agentAllowedRootsInput) {
    btnSaveAgentRoots.onclick = async () => {
      const roots = agentAllowedRootsInput.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await window.airdeskAPI.updateHostSettings({ agentAllowedRoots: roots });
      if (res && res.settings && Array.isArray(res.settings.agentAllowedRoots)) {
        agentAllowedRootsInput.value = res.settings.agentAllowedRoots.join(', ');
      }
      showNotice(
        roots.length === 0
          ? '已保存：留空默认严格仅放行当前用户主目录'
          : '已保存 AI 允许目录白名单（' + roots.length + ' 项）'
      );
    };
  }
  if (btnKillAgentJobs) {
    btnKillAgentJobs.onclick = async () => {
      if (window.airdeskAPI && typeof window.airdeskAPI.agentKillAll === 'function') {
        const res = await window.airdeskAPI.agentKillAll('manual_ui_stop');
        showNotice('已急停全部 AI 后台任务（终止进程数：' + ((res && res.killed) || 0) + '）');
      }
    };
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onAgentStatus === 'function') {
    window.airdeskAPI.onAgentStatus((st) => renderAgentStatusBadge(st));
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onMobileMcpStatus === 'function') {
    window.airdeskAPI.onMobileMcpStatus((info) => renderHostMobileMcpUi(info));
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onMobileMcpRpcCall === 'function') {
    window.airdeskAPI.onMobileMcpRpcCall(async ({ callId, tool, args }) => {
      if (!callId) return;
      if (!hostAgentRpc.isOpen() || !activeMobileAgentHello || activeMobileAgentHello.bridgeMode === 'off') {
        window.airdeskAPI
          .mobileMcpRpcReply({
            callId,
            ok: false,
            error: {
              code: 'MOBILE_BRIDGE_OFFLINE',
              message: 'Android Mobile MCP 通道未连接或手机端未开启权限',
            },
          })
          .catch(() => {});
        return;
      }
      const timeoutMs = activeMobileAgentHello.bridgeMode === 'confirm' ? 65000 : 45000;
      try {
        const result = await hostAgentRpc.sendRequest(tool, args || {}, { timeoutMs });
        window.airdeskAPI
          .mobileMcpRpcReply({ callId, ok: true, result })
          .catch(() => {});
      } catch (err) {
        window.airdeskAPI
          .mobileMcpRpcReply({
            callId,
            ok: false,
            error: {
              code: (err && err.code) || 'MOBILE_EXEC_FAILED',
              message: (err && err.message) || String(err || 'Android execution failed'),
            },
          })
          .catch(() => {});
      }
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.mobileMcpGetInfo === 'function') {
    window.airdeskAPI
      .mobileMcpGetInfo()
      .then((info) => renderHostMobileMcpUi(info))
      .catch(() => {});
  }
  const hBtnMobileMcpToggle = document.getElementById('hBtnMobileMcpToggle');
  const hBtnMobileMcpRotate = document.getElementById('hBtnMobileMcpRotate');
  const hBtnCopyMobileMcpHttp = document.getElementById('hBtnCopyMobileMcpHttp');
  const hBtnCopyMobileMcpStdio = document.getElementById('hBtnCopyMobileMcpStdio');
  if (hBtnMobileMcpToggle) {
    hBtnMobileMcpToggle.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.mobileMcpToggle !== 'function') return;
      hBtnMobileMcpToggle.disabled = true;
      try {
        const nextEnable = !(hostMobileMcpInfo && hostMobileMcpInfo.running);
        const info = await window.airdeskAPI.mobileMcpToggle(nextEnable);
        renderHostMobileMcpUi(info);
        if (nextEnable) syncMobileAgentBridgeRegistration();
        showNotice(nextEnable ? `已启动反向手机 MCP 服务 (${info.url})` : '已停止反向手机 MCP 服务');
      } catch (err) {
        showNotice('切换反向手机 MCP 服务失败：' + (err && err.message ? err.message : err), 4500);
      } finally {
        hBtnMobileMcpToggle.disabled = false;
      }
    };
  }
  if (hBtnMobileMcpRotate) {
    hBtnMobileMcpRotate.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.mobileMcpRotateToken !== 'function') return;
      const info = await window.airdeskAPI.mobileMcpRotateToken();
      renderHostMobileMcpUi(info);
      showNotice('已轮换反向手机 MCP Bearer Token，请重新复制配置');
    };
  }
  if (hBtnCopyMobileMcpHttp) {
    hBtnCopyMobileMcpHttp.onclick = async () => {
      const txt = hostMobileMcpInfo && hostMobileMcpInfo.httpConfigJson;
      if (!txt) return;
      // P1-17: Use host-local copyHostText IPC (works even without an active remote control session).
      const res =
        window.airdeskAPI && typeof window.airdeskAPI.copyHostText === 'function'
          ? await window.airdeskAPI.copyHostText(txt)
          : { ok: false };
      if (res && res.ok === true) {
        showNotice('已复制反向手机 MCP HTTP 配置（airdesk-mobile）');
      } else {
        showNotice('复制反向手机 MCP HTTP 配置失败', 4000);
      }
    };
  }
  if (hBtnCopyMobileMcpStdio) {
    hBtnCopyMobileMcpStdio.onclick = async () => {
      const txt = hostMobileMcpInfo && hostMobileMcpInfo.stdioConfigJson;
      if (!txt) return;
      const res =
        window.airdeskAPI && typeof window.airdeskAPI.copyHostText === 'function'
          ? await window.airdeskAPI.copyHostText(txt)
          : { ok: false };
      if (res && res.ok === true) {
        showNotice('已复制反向手机 MCP stdio 配置（airdesk-mobile）');
      } else {
        showNotice('复制反向手机 MCP stdio 配置失败', 4000);
      }
    };
  }
  const AGENT_AUDIT_MAX_ITEMS = 20;
  let agentAuditEntries = [];
  function formatAuditTime(ts) {
    try {
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '--:--:--';
      return d.toLocaleTimeString([], { hour12: false });
    } catch {
      return '--:--:--';
    }
  }
  function renderAgentAuditList() {
    if (agentAuditCountBadge) {
      agentAuditCountBadge.textContent = String(agentAuditEntries.length);
    }
    if (!agentAuditList) return;
    agentAuditList.textContent = '';
    if (agentAuditEntries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'audit-empty';
      empty.textContent = '暂无 AI 操作记录';
      agentAuditList.appendChild(empty);
      return;
    }
    const ordered = [...agentAuditEntries].reverse();
    for (const item of ordered) {
      const row = document.createElement('div');
      row.className = 'audit-log-row';

      const timeSpan = document.createElement('span');
      timeSpan.className = 'audit-time';
      timeSpan.textContent = formatAuditTime(item && item.ts);
      row.appendChild(timeSpan);

      const statusSpan = document.createElement('span');
      statusSpan.className = item && item.ok ? 'audit-ok' : 'audit-err';
      statusSpan.textContent = item && item.ok ? 'OK' : (item && item.errorCode ? `ERR:${item.errorCode}` : 'ERR');
      row.appendChild(statusSpan);

      const toolSpan = document.createElement('span');
      toolSpan.className = 'audit-tool';
      toolSpan.textContent = String((item && item.tool) || 'unknown');
      row.appendChild(toolSpan);

      const durSpan = document.createElement('span');
      durSpan.className = 'audit-dur';
      durSpan.textContent = `${Number((item && item.durationMs) || 0)}ms`;
      row.appendChild(durSpan);

      const rawTarget = String((item && item.target) || '');
      if (rawTarget) {
        const targetSpan = document.createElement('span');
        targetSpan.className = 'audit-target';
        targetSpan.textContent = rawTarget.length > 140 ? rawTarget.slice(0, 140) + '...' : rawTarget;
        row.appendChild(targetSpan);
      }
      if (item && !item.ok && item.error) {
        const errSpan = document.createElement('span');
        errSpan.className = 'audit-err-msg';
        const errText = String(item.error);
        errSpan.textContent = errText.length > 120 ? errText.slice(0, 120) + '...' : errText;
        row.appendChild(errSpan);
      }
      agentAuditList.appendChild(row);
    }
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.agentAuditGetRecent === 'function') {
    window.airdeskAPI
      .agentAuditGetRecent(AGENT_AUDIT_MAX_ITEMS)
      .then((list) => {
        if (Array.isArray(list)) {
          agentAuditEntries = list.slice(-AGENT_AUDIT_MAX_ITEMS);
          renderAgentAuditList();
        }
      })
      .catch(() => {});
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onAgentAuditEntry === 'function') {
    window.airdeskAPI.onAgentAuditEntry((entry) => {
      if (!entry || typeof entry !== 'object') return;
      agentAuditEntries.push(entry);
      if (agentAuditEntries.length > AGENT_AUDIT_MAX_ITEMS) {
        agentAuditEntries = agentAuditEntries.slice(-AGENT_AUDIT_MAX_ITEMS);
      }
      renderAgentAuditList();
    });
  }
  if (btnKillAgentBridge) {
    btnKillAgentBridge.onclick = async () => {
      if (agentBridgeModeSelect) {
        agentBridgeModeSelect.value = 'off';
        if (typeof agentBridgeModeSelect.onchange === 'function') {
          await agentBridgeModeSelect.onchange();
        }
      }
      let killed = 0;
      if (window.airdeskAPI && typeof window.airdeskAPI.agentKillAll === 'function') {
        try {
          const res = await window.airdeskAPI.agentKillAll('manual_kill_switch');
          killed = (res && res.killed) || 0;
        } catch {}
      }
      showNotice(`已立即切断 AI 代理通道并终止全部进行中任务（终止数：${killed}）`);
    };
  }
  let activeConfirmId = '';
  let activeConfirmTimer = null;
  function hideAgentConfirmCard(matchId = '') {
    if (matchId && activeConfirmId && matchId !== activeConfirmId) return;
    activeConfirmId = '';
    if (activeConfirmTimer) {
      clearInterval(activeConfirmTimer);
      activeConfirmTimer = null;
    }
    if (agentConfirmCard) agentConfirmCard.style.display = 'none';
  }
  function submitAgentConfirmDecision(approved, reason = '') {
    const id = activeConfirmId;
    hideAgentConfirmCard();
    if (!id || !window.airdeskAPI || typeof window.airdeskAPI.agentConfirmDecision !== 'function') {
      return;
    }
    window.airdeskAPI.agentConfirmDecision({ confirmId: id, approved, reason }).catch(() => {});
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onAgentConfirmRequest === 'function') {
    window.airdeskAPI.onAgentConfirmRequest((req) => {
      if (!req || !req.confirmId || !agentConfirmCard) return;
      hideAgentConfirmCard();
      activeConfirmId = req.confirmId;
      const deadlineMs = Date.now() + Math.max(1000, Number(req.timeoutMs) || 25000);
      if (agentConfirmMeta) {
        const detailText = req.detail ? ` ｜ ${req.detail}` : '';
        agentConfirmMeta.textContent = `工具：${req.tool || 'unknown'} ｜ 来源：${req.caller || 'remote'}${detailText}`;
      }
      if (agentConfirmRiskBanner) {
        const flags = req.risk && Array.isArray(req.risk.flags) ? req.risk.flags : [];
        if (flags.length > 0) {
          agentConfirmRiskBanner.className =
            'confirm-risk-banner' + (req.risk.level === 'high' ? '' : ' is-warn');
          agentConfirmRiskBanner.textContent =
            (req.risk.level === 'high' ? '高风险提示：' : '注意：') +
            flags.map((f) => f.label).join(' · ');
          agentConfirmRiskBanner.style.display = 'block';
        } else {
          agentConfirmRiskBanner.style.display = 'none';
          agentConfirmRiskBanner.textContent = '';
        }
      }
      if (agentConfirmTarget) {
        const suffix = req.targetTruncated ? '\n... [命令超过 16KB 已截断展示]' : '';
        agentConfirmTarget.textContent = String(req.target || '(无目标摘要)') + suffix;
      }
      if (agentConfirmDiff) {
        agentConfirmDiff.textContent = '';
        const diffLines = req.diffPreview && Array.isArray(req.diffPreview.lines) ? req.diffPreview.lines : [];
        if (diffLines.length > 0) {
          for (const dl of diffLines) {
            const lineEl = document.createElement('div');
            lineEl.className =
              'confirm-diff-line ' + (dl.kind === 'add' ? 'is-add' : dl.kind === 'del' ? 'is-del' : 'is-meta');
            lineEl.textContent = String(dl.text || '');
            agentConfirmDiff.appendChild(lineEl);
          }
          if (req.diffPreview.truncated) {
            const moreEl = document.createElement('div');
            moreEl.className = 'confirm-diff-line is-meta';
            moreEl.textContent = `... 变更较多已折叠预览（共 -${req.diffPreview.removedLines} / +${req.diffPreview.addedLines} 行）`;
            agentConfirmDiff.appendChild(moreEl);
          }
          agentConfirmDiff.style.display = 'block';
        } else {
          agentConfirmDiff.style.display = 'none';
        }
      }
      const updateCountdown = () => {
        const leftSec = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
        if (agentConfirmCountdown) agentConfirmCountdown.textContent = `${leftSec}s`;
        if (leftSec <= 0) {
          hideAgentConfirmCard(req.confirmId);
        }
      };
      updateCountdown();
      activeConfirmTimer = setInterval(updateCountdown, 500);
      agentConfirmCard.style.display = 'block';
    });
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.onAgentConfirmDismiss === 'function') {
    window.airdeskAPI.onAgentConfirmDismiss((info) => {
      hideAgentConfirmCard(info && info.confirmId ? info.confirmId : '');
    });
  }
  if (btnAgentConfirmAllow) {
    btnAgentConfirmAllow.onclick = () => submitAgentConfirmDecision(true);
  }
  if (btnAgentConfirmDeny) {
    btnAgentConfirmDeny.onclick = () => submitAgentConfirmDecision(false, 'Host user clicked deny');
  }
  if (btnAgentConfirmKill) {
    btnAgentConfirmKill.onclick = async () => {
      submitAgentConfirmDecision(false, 'Host user cut AI channel');
      if (btnKillAgentBridge && typeof btnKillAgentBridge.onclick === 'function') {
        await btnKillAgentBridge.onclick();
      }
    };
  }
  let latestManagedRelayStatus = null;
  let latestTailscaleFunnelStatus = null;
  function getSelectedManagedRelayPort() {
    const raw = managedRelayPortInput ? Number(managedRelayPortInput.value) : 47821;
    return Number.isInteger(raw) && raw > 0 ? raw : 47821;
  }
  function renderManagedRelayUi() {
    const st = latestManagedRelayStatus;
    const ts = latestTailscaleFunnelStatus;
    const running = Boolean(st && st.running);
    if (managedRelayBadge) {
      const span = managedRelayBadge.querySelector('span:last-child');
      if (span) span.textContent = running ? `运行中 :${st.port}` : '未启动';
      managedRelayBadge.className = running ? 'pill live' : 'pill';
    }
    if (btnStartManagedRelay) btnStartManagedRelay.style.display = running ? 'none' : '';
    if (btnStopManagedRelay) btnStopManagedRelay.style.display = running ? '' : 'none';
    if (btnApplyManagedRelayUrl) btnApplyManagedRelayUrl.style.display = running ? '' : 'none';
    if (managedRelayPortInput) managedRelayPortInput.disabled = running;
    const hasCfTurn = Boolean(st && st.hasCloudflareTurn);
    const hasSavedCfTurn = Boolean(
      st && (st.hasSavedCloudflareTurn !== undefined ? st.hasSavedCloudflareTurn : st.hasCloudflareTurn)
    );
    const turnPendingRestart = Boolean(st && st.turnPendingRestart);
    if (managedRelayCfApiTokenInput) {
      managedRelayCfApiTokenInput.placeholder = hasSavedCfTurn
        ? 'Cloudflare TURN API Token（已加密保存，留空保留原 Token）'
        : 'Cloudflare TURN API Token（已加密存储）';
    }
    if (!managedRelayStatusText) return;
    const parts = [];
    if (running) {
      parts.push(`本机中继已运行：${st.localWsUrl}（已自动启用访问密钥保护）`);
    } else {
      parts.push('本机中继尚未启动。');
    }
    const restartHint = turnPendingRestart ? ' · 配置已变更，重启中继后生效' : '';
    if (hasCfTurn) {
      parts.push(`TURN: Cloudflare 已启用 (${(st && st.cloudflareTurnKeyPreview) || '已配置'})${restartHint}`);
    } else {
      parts.push(`TURN: 未配置（对称 NAT 建议配置）${restartHint}`);
    }
    if (ts) {
      if (!ts.ok) {
        parts.push(`Tailscale 检测：${ts.error || ts.code || '不可用'}`);
      } else {
        const occ = ts.occupiedPorts && ts.occupiedPorts.length ? ts.occupiedPorts.join(', ') : '无';
        const p443 = ts.port443Occupied ? '（443 已占用，已硬性避开）' : '';
        parts.push(`Tailscale 已占端口：${occ}${p443}；推荐隔离端口：${ts.recommendedPort || '无可用端口'}`);
        if (ts.activePublicWssUrl) {
          parts.push(`Funnel 公网地址：${ts.activePublicWssUrl}`);
        }
      }
    }
    managedRelayStatusText.textContent = parts.join(' ｜ ');
    syncCapabilityStrip({
      relayState: {
        running,
        port: (st && st.port) || 47821,
        hasCfTurn,
        turnPendingRestart,
      },
    });
  }
  if (btnSaveManagedRelayTurn) {
    btnSaveManagedRelayTurn.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.managedRelaySaveTurn !== 'function') return;
      const keyId = managedRelayCfKeyIdInput ? managedRelayCfKeyIdInput.value.trim() : '';
      const apiToken = managedRelayCfApiTokenInput ? managedRelayCfApiTokenInput.value.trim() : '';
      try {
        const res = await window.airdeskAPI.managedRelaySaveTurn({
          cloudflareTurnKeyId: keyId || undefined,
          cloudflareTurnApiToken: apiToken || undefined,
        });
        if (!res || res.ok === false) {
          showNotice(`保存 TURN 配置失败：${(res && res.error) || '请填写完整 Key ID 与 API Token'}`);
          return;
        }
        if (managedRelayCfApiTokenInput) managedRelayCfApiTokenInput.value = '';
        latestManagedRelayStatus = res;
        renderManagedRelayUi();
        showNotice(
          res.needsRestart
            ? '已加密保存 Cloudflare TURN 配置，请停止并重启本机中继使其立即生效'
            : '已加密保存 Cloudflare TURN 配置，启动本机中继时将自动生效'
        );
      } catch (err) {
        showNotice(`保存 TURN 配置失败：${(err && err.message) || err}`);
      }
    };
  }
  if (btnClearManagedRelayTurn) {
    btnClearManagedRelayTurn.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.managedRelayClearTurn !== 'function') return;
      try {
        const res = await window.airdeskAPI.managedRelayClearTurn();
        if (managedRelayCfKeyIdInput) managedRelayCfKeyIdInput.value = '';
        if (managedRelayCfApiTokenInput) managedRelayCfApiTokenInput.value = '';
        latestManagedRelayStatus = res;
        renderManagedRelayUi();
        showNotice(
          res && res.needsRestart
            ? '已清除 Cloudflare TURN 凭据，重启本机中继后生效'
            : '已清除 Cloudflare TURN 凭据'
        );
      } catch (err) {
        showNotice(`清除 TURN 配置失败：${(err && err.message) || err}`);
      }
    };
  }
  async function refreshManagedRelayStatus() {
    if (!window.airdeskAPI || typeof window.airdeskAPI.managedRelayGetStatus !== 'function') return;
    try {
      latestManagedRelayStatus = await window.airdeskAPI.managedRelayGetStatus();
      renderManagedRelayUi();
    } catch {}
  }
  refreshManagedRelayStatus();
  if (btnStartManagedRelay) {
    btnStartManagedRelay.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.managedRelayStart !== 'function') return;
      const port = getSelectedManagedRelayPort();
      const existingKey = relayAccessKeyInput ? relayAccessKeyInput.value.trim() : '';
      try {
        const res = await window.airdeskAPI.managedRelayStart({ port, accessKey: existingKey });
        if (!res || res.ok === false) {
          showNotice(`启动本机中继失败：${(res && res.error) || '未知错误'}`);
          return;
        }
        latestManagedRelayStatus = res;
        renderManagedRelayUi();
        showNotice(`本机中继已在 127.0.0.1:${res.port} 启动`);
      } catch (err) {
        showNotice(`启动本机中继失败：${(err && err.message) || err}`);
      }
    };
  }
  if (btnStopManagedRelay) {
    btnStopManagedRelay.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.managedRelayStop !== 'function') return;
      try {
        latestManagedRelayStatus = await window.airdeskAPI.managedRelayStop();
        renderManagedRelayUi();
        showNotice('已停止本机托管中继');
      } catch (err) {
        showNotice(`停止本机中继失败：${(err && err.message) || err}`);
      }
    };
  }
  if (btnApplyManagedRelayUrl) {
    btnApplyManagedRelayUrl.onclick = async () => {
      const st = latestManagedRelayStatus;
      const resolvedUrl = await resolvePreferredPublicRelayUrl('');
      const ts = latestTailscaleFunnelStatus;
      const targetUrl = resolvedUrl || (ts && ts.activePublicUrl) || (st && st.localHttpUrl) || '';
      if (!targetUrl) return;
      if (signalingModeSelect) {
        signalingModeSelect.value = 'remote';
        if (typeof signalingModeSelect.onchange === 'function') signalingModeSelect.onchange();
        else syncSignalingInputState();
      }
      if (serverInput) {
        serverInput.value = targetUrl;
        if (typeof serverInput.onchange === 'function') serverInput.onchange();
        else localStorage.setItem(STORAGE_SERVER_KEY, targetUrl);
      }
      if (relayAccessKeyInput && st && st.accessKey) {
        relayAccessKeyInput.value = st.accessKey;
        if (typeof relayAccessKeyInput.onchange === 'function') relayAccessKeyInput.onchange();
        else localStorage.setItem(STORAGE_RELAY_KEY, st.accessKey);
      }
      if (isLoopbackRelayUrl(targetUrl)) {
        showNotice(`已填入本机地址：${targetUrl}（仅限本机测试；跨设备连接请先开启 Tailscale Funnel 公网端口）`);
      } else {
        showNotice(`已填入公网中继地址：${targetUrl}`);
      }
    };
  }
  if (btnCheckTailscaleFunnel) {
    btnCheckTailscaleFunnel.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.tailscaleFunnelGetStatus !== 'function') return;
      const managedPort = (latestManagedRelayStatus && latestManagedRelayStatus.running)
        ? latestManagedRelayStatus.port
        : getSelectedManagedRelayPort();
      try {
        const res = await window.airdeskAPI.tailscaleFunnelGetStatus({ managedPort });
        latestTailscaleFunnelStatus = res;
        if (res && res.recommendedPort && tailscaleFunnelPortSelect) {
          tailscaleFunnelPortSelect.value = String(res.recommendedPort);
        }
        renderManagedRelayUi();
      } catch (err) {
        showNotice(`检测 Tailscale 端口失败：${(err && err.message) || err}`);
      }
    };
  }
  if (btnEnableTailscaleFunnel) {
    btnEnableTailscaleFunnel.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.tailscaleFunnelEnable !== 'function') return;
      const managedPort = (latestManagedRelayStatus && latestManagedRelayStatus.running)
        ? latestManagedRelayStatus.port
        : getSelectedManagedRelayPort();
      const funnelPort = tailscaleFunnelPortSelect ? Number(tailscaleFunnelPortSelect.value) : 8443;
      try {
        const res = await window.airdeskAPI.tailscaleFunnelEnable({ funnelPort, managedPort });
        if (!res || !res.ok) {
          if (res && res.status) latestTailscaleFunnelStatus = res.status;
          renderManagedRelayUi();
          showNotice(`开启 Funnel 失败：${(res && res.error) || '未知错误'}`);
          return;
        }
        latestTailscaleFunnelStatus = res.status || latestTailscaleFunnelStatus;
        renderManagedRelayUi();
        showNotice(`已开启 Tailscale Funnel 独立端口 ${res.funnelPort}${res.wssUrl ? '：' + res.wssUrl : ''}`);
      } catch (err) {
        showNotice(`开启 Funnel 失败：${(err && err.message) || err}`);
      }
    };
  }
  if (btnDisableTailscaleFunnel) {
    btnDisableTailscaleFunnel.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.tailscaleFunnelDisable !== 'function') return;
      const managedPort = (latestManagedRelayStatus && latestManagedRelayStatus.running)
        ? latestManagedRelayStatus.port
        : getSelectedManagedRelayPort();
      const funnelPort = tailscaleFunnelPortSelect ? Number(tailscaleFunnelPortSelect.value) : 8443;
      try {
        const res = await window.airdeskAPI.tailscaleFunnelDisable({ funnelPort, managedPort });
        if (!res || !res.ok) {
          if (res && res.status) latestTailscaleFunnelStatus = res.status;
          renderManagedRelayUi();
          showNotice(`安全关闭 Funnel 被拒或失败：${(res && res.error) || '未知错误'}`);
          return;
        }
        latestTailscaleFunnelStatus = res.status || latestTailscaleFunnelStatus;
        renderManagedRelayUi();
        showNotice(`已通过所有权二次校验并安全关闭 Funnel 端口 ${res.funnelPort}`);
      } catch (err) {
        showNotice(`关闭 Funnel 失败：${(err && err.message) || err}`);
      }
    };
  }
  if (enableAutoStartCheckbox) {
    enableAutoStartCheckbox.checked = Boolean(hostSettings.autoStartOnBoot);
    enableAutoStartCheckbox.onchange = async () => {
      const want = Boolean(enableAutoStartCheckbox.checked);
      const res = await window.airdeskAPI.updateHostSettings({ autoStartOnBoot: want });
      if (res && res.loginItemResult && res.loginItemResult.supported === false) {
        enableAutoStartCheckbox.checked = false;
        await window.airdeskAPI.updateHostSettings({ autoStartOnBoot: false });
        showNotice('当前系统平台暂不支持开机自启设置');
        return;
      }
      showNotice(want ? '已开启：开机自动启动 AirDesk Host' : '已关闭开机自动启动');
    };
  }
  if (enableAutoHostOnStartCheckbox) {
    enableAutoHostOnStartCheckbox.checked = Boolean(hostSettings.autoHostOnStartup);
    enableAutoHostOnStartCheckbox.onchange = async () => {
      const want = Boolean(enableAutoHostOnStartCheckbox.checked);
      await window.airdeskAPI.updateHostSettings({ autoHostOnStartup: want });
      showNotice(
        want
          ? '已开启：下次启动时自动恢复上次共享模式并最小化到托盘'
          : '已关闭启动后自动开启共享'
      );
    };
  }
  if (btnToggleUnattendedPwVis && unattendedPwInput) {
    btnToggleUnattendedPwVis.onclick = () => {
      const showing = unattendedPwInput.type === 'text';
      unattendedPwInput.type = showing ? 'password' : 'text';
      btnToggleUnattendedPwVis.textContent = showing ? '显示' : '隐藏';
    };
  }
  if (btnSetUnattendedPw && unattendedPwInput) {
    btnSetUnattendedPw.onclick = async () => {
      const pw = unattendedPwInput.value || '';
      const res = await window.airdeskAPI.setUnattendedPassword(pw);
      if (!res || !res.ok) {
        showNotice((res && res.message) || '设置密码失败（至少 6 位）');
        return;
      }
      unattendedPwInput.value = '';
      unattendedPwInput.type = 'password';
      if (btnToggleUnattendedPwVis) btnToggleUnattendedPwVis.textContent = '显示';
      updateUnattendedPasswordUi(res.status);
      showNotice('已启用/更新无人值守固定访问密码（仅本机 scrypt 加密存储）');
    };
  }
  if (btnClearUnattendedPw) {
    btnClearUnattendedPw.onclick = async () => {
      const res = await window.airdeskAPI.clearUnattendedPassword();
      if (unattendedPwInput) {
        unattendedPwInput.value = '';
        unattendedPwInput.type = 'password';
      }
      if (btnToggleUnattendedPwVis) btnToggleUnattendedPwVis.textContent = '显示';
      updateUnattendedPasswordUi(res && res.status ? res.status : { enabled: false });
      showNotice('已清除无人值守固定访问密码');
    };
  }
  await refreshTrustedDevicesUi();

  if (window.airdeskAPI.onCursorPos) {
    let lastHostCursorX = null;
    let lastHostCursorY = null;
    window.airdeskAPI.onCursorPos((pos) => {
      if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
      const moved =
        lastHostCursorX !== null &&
        lastHostCursorY !== null &&
        (Math.abs(pos.x - lastHostCursorX) > 0.002 || Math.abs(pos.y - lastHostCursorY) > 0.002);
      lastHostCursorX = pos.x;
      lastHostCursorY = pos.y;
      if (moved && hasActivePeer && videoSender) {
        const nowCursorMs = Date.now();
        lastRemoteInputAt = nowCursorMs;
        const sfbWakeCtrl = getCruiseStaticBoost();
        const sfbWake = sfbWakeCtrl
          ? sfbWakeCtrl.notifyInput(nowCursorMs, {
              currentTargetKbps: abr.state.currentTargetKbps,
              minFloorKbps: abr.state.minFloorKbps,
              hadCongestion: abr.state.state === 'throttled' && abr.state.congestedStreak > 0,
            })
          : null;
        if (sfbWake && sfbWake.shouldWake) {
          stopStaticBoostMotionPoll();
          isIdleThrottled = false;
          const wakeScale = sfbWake.keepFullScale
            ? 1.0
            : sfbWake.restoreScaleDownBy !== null
            ? sfbWake.restoreScaleDownBy
            : abr.state.adaptiveScaleDownBy;
          abr.state.adaptiveScaleDownBy = wakeScale;
          applyVideoParameters(
            abr.state.currentTargetKbps,
            abr.state.adaptiveFpsCap || captureMaxFps(),
            wakeScale
          ).catch(() => {});
        } else if (isIdleThrottled) {
          isIdleThrottled = false;
          applyVideoParameters(
            abr.state.currentTargetKbps,
            abr.state.adaptiveFpsCap || captureMaxFps(),
            getEffectiveCruiseScaleDownBy()
          ).catch(() => {});
        }
      }
      const dc = unreliableDc && unreliableDc.readyState === 'open' ? unreliableDc : reliableDc;
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(JSON.stringify({ t: 'cursor:pos', x: pos.x, y: pos.y }));
        } catch {}
      }
    });
  }
  if (window.airdeskAPI.onCursorShape) {
    window.airdeskAPI.onCursorShape((evt) => {
      if (!evt || typeof evt.shape !== 'string') return;
      const dc = unreliableDc && unreliableDc.readyState === 'open' ? unreliableDc : reliableDc;
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(JSON.stringify({ t: 'cursor:shape', shape: evt.shape }));
        } catch {}
      }
    });
  }

  if (framerateSelect) {
    const savedFps = localStorage.getItem(STORAGE_FPS_KEY);
    if (savedFps === '60' || savedFps === '30') {
      framerateSelect.value = savedFps;
    } else {
      const hasHwEnc = Boolean(
        cachedHostVideoEncoders &&
          (cachedHostVideoEncoders.h264Hw || cachedHostVideoEncoders.hevcHw || cachedHostVideoEncoders.av1Hw)
      );
      framerateSelect.value = hasHwEnc ? '60' : '30';
    }
    framerateSelect.onchange = () => {
      localStorage.setItem(STORAGE_FPS_KEY, framerateSelect.value);
      mediaCapture.clearWarmDisplayTracks();
      const fps = captureMaxFps();
      if (mediaCapture.getLocalStream()) {
        mediaCapture
          .switchActiveDisplay(displaySelect.value, true)
          .then(() => {
            resetAdaptiveBitrate(defaultBitrateKbps());
            return applyVideoParameters(abr.state.currentTargetKbps, fps);
          })
          .catch((err) => showNotice('切换帧率失败：' + err.message));
      }
      showNotice('已切换采集帧率：' + fps + ' fps' + (fps === 60 ? '（核显可能掉帧）' : '（稳帧推荐）'));
    };
  }

  // A trusted device tried to reconnect while no room existed (typically right
  // after a host restart). Start hosting so it can attach without a pairing
  // code. The listener itself is registered at load time (see the bottom of
  // this file) to avoid missing a cold-start wake; here we only consume any
  // wake that arrived before init() completed.
  if (hostSettings.autoHostOnStartup || pendingWakeAfterInit) {
    pendingWakeAfterInit = false;
    setTimeout(() => {
      startHost().catch(() => {});
    }, 0);
  }

  isInitDone = true;
}

document.getElementById('btnAllowFull').onclick = () => approveRequest('full_control');
document.getElementById('btnAllowView').onclick = () => approveRequest('view_only');
document.getElementById('btnReject').onclick = rejectRequest;
btnStart.onclick = startHost;
btnStop.onclick = () => stopHost('已手动停止共享');
btnToggleCtrl.onclick = async () => {
  const next = !currentControlEnabled;
  const res = await window.airdeskAPI.setControlPermission(next);
  currentControlEnabled = Boolean(res.controlEnabled);
  updateControlButtonUi();
  if (activeSignalingChannel === 'relay' && activeRelaySessionToken && window.airdeskAPI.updateRelayTokenMode) {
    window.airdeskAPI
      .updateRelayTokenMode({
        sessionToken: activeRelaySessionToken,
        mode: currentControlEnabled ? 'full_control' : 'view_only',
      })
      .catch(() => {});
  }
  sendOnActiveSignaling({
    type: 'host:update_config',
    activeMode: currentControlEnabled ? 'full_control' : 'view_only',
  });
  if (reliableDc && reliableDc.readyState === 'open') {
    reliableDc.send(
      JSON.stringify({
        t: 'perm',
        controlEnabled: currentControlEnabled,
        reason: currentControlEnabled ? '电脑端已开启远程操控权限' : '电脑端已切换至仅观看（只读）模式',
      })
    );
  }
};

const IS_VIEWER_POPOUT =
  typeof window !== 'undefined' &&
  typeof window.location !== 'undefined' &&
  new URLSearchParams(window.location.search).get('viewerPopout') === '1';

if (!IS_VIEWER_POPOUT) {
  // Registered synchronously, before init() runs, so a cold-start wake from the
  // main process cannot be missed while init() is still awaiting.
  if (window.airdeskAPI && typeof window.airdeskAPI.onWakeHostForReconnect === 'function') {
    window.airdeskAPI.onWakeHostForReconnect(() => {
      if (!isInitDone) {
        pendingWakeAfterInit = true;
        return;
      }
      if (isHosting || isStartingHost) return;
      startHost().catch(() => {});
    });
  }

  const btnExportDiagBundle = document.getElementById('btnExportDiagBundle');
  const diagBundleStatus = document.getElementById('diagBundleStatus');
  if (btnExportDiagBundle) {
    btnExportDiagBundle.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.exportDiagBundle !== 'function') return;
      btnExportDiagBundle.disabled = true;
      if (diagBundleStatus) diagBundleStatus.textContent = '正在采集并脱敏诊断信息...';
      try {
        const res = await window.airdeskAPI.exportDiagBundle();
        if (res && res.canceled) {
          if (diagBundleStatus) diagBundleStatus.textContent = '已取消导出';
        } else if (res && res.ok) {
          const kb = Math.max(1, Math.round((Number(res.bytes) || 0) / 1024));
          const msg = `已导出脱敏诊断包 (${kb} KB)：${res.filePath || ''}`;
          if (diagBundleStatus) diagBundleStatus.textContent = msg;
          showNotice('脱敏诊断包已保存');
        } else {
          const errMsg = `导出失败：${(res && res.error) || '未知错误'}`;
          if (diagBundleStatus) diagBundleStatus.textContent = errMsg;
          showNotice(errMsg);
        }
      } catch (err) {
        const errMsg = `导出失败：${(err && err.message) || err}`;
        if (diagBundleStatus) diagBundleStatus.textContent = errMsg;
        showNotice(errMsg);
      } finally {
        btnExportDiagBundle.disabled = false;
      }
    };
  }

  const btnQuickDiag = document.getElementById('btnQuickDiag');
  if (btnQuickDiag && btnExportDiagBundle) {
    btnQuickDiag.onclick = () => {
      btnExportDiagBundle.click();
    };
  }

  const btnCheckUpdate = document.getElementById('btnCheckUpdate');
  const btnOpenReleaseDownload = document.getElementById('btnOpenReleaseDownload');
  const updateStatusText = document.getElementById('updateStatusText');
  let latestReleaseDownloadUrl = '';
  if (btnCheckUpdate) {
    btnCheckUpdate.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.checkUpdate !== 'function') return;
      btnCheckUpdate.disabled = true;
      if (updateStatusText) updateStatusText.textContent = '正在检查 GitHub Releases 最新版本...';
      try {
        const res = await window.airdeskAPI.checkUpdate();
        if (res && res.ok) {
          if (res.hasUpdate) {
            latestReleaseDownloadUrl = res.downloadUrl || res.releaseUrl || '';
            if (updateStatusText) {
              updateStatusText.textContent = `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）`;
            }
            if (btnOpenReleaseDownload) btnOpenReleaseDownload.style.display = latestReleaseDownloadUrl ? 'inline-flex' : 'none';
          } else {
            latestReleaseDownloadUrl = '';
            if (updateStatusText) {
              updateStatusText.textContent = `当前已是最新版本（v${res.currentVersion}）`;
            }
            if (btnOpenReleaseDownload) btnOpenReleaseDownload.style.display = 'none';
          }
        } else {
          if (updateStatusText) updateStatusText.textContent = `检查更新失败：${(res && res.error) || '网络不可达'}`;
        }
      } catch (err) {
        if (updateStatusText) updateStatusText.textContent = `检查更新异常：${err.message}`;
      } finally {
        btnCheckUpdate.disabled = false;
      }
    };
  }
  if (btnOpenReleaseDownload) {
    btnOpenReleaseDownload.onclick = () => {
      if (latestReleaseDownloadUrl && window.airdeskAPI && typeof window.airdeskAPI.openReleaseUrl === 'function') {
        window.airdeskAPI.openReleaseUrl(latestReleaseDownloadUrl).catch(() => {});
      }
    };
  }

  const backupPassphraseInput = document.getElementById('backupPassphraseInput');
  const btnExportConfigBackup = document.getElementById('btnExportConfigBackup');
  const btnImportConfigBackup = document.getElementById('btnImportConfigBackup');
  const backupStatusText = document.getElementById('backupStatusText');
  if (btnExportConfigBackup) {
    btnExportConfigBackup.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.exportConfigBackup !== 'function') return;
      const pass = backupPassphraseInput ? backupPassphraseInput.value : '';
      if (!pass || pass.length < 8) {
        if (backupStatusText) backupStatusText.textContent = '请先输入至少 8 位加密口令';
        return;
      }
      btnExportConfigBackup.disabled = true;
      try {
        const res = await window.airdeskAPI.exportConfigBackup(pass);
        if (res && res.canceled) {
          if (backupStatusText) backupStatusText.textContent = '已取消导出';
        } else if (res && res.ok) {
          if (backupStatusText) backupStatusText.textContent = `已加密导出（${res.hostsCount || 0} 台主机）：${res.filePath || ''}`;
          showNotice('加密配置备份已导出');
        } else {
          if (backupStatusText) backupStatusText.textContent = `导出失败：${(res && res.error) || '未知错误'}`;
        }
      } finally {
        btnExportConfigBackup.disabled = false;
      }
    };
  }
  if (btnImportConfigBackup) {
    btnImportConfigBackup.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.importConfigBackup !== 'function') return;
      const pass = backupPassphraseInput ? backupPassphraseInput.value : '';
      if (!pass || pass.length < 8) {
        if (backupStatusText) backupStatusText.textContent = '请先输入至少 8 位解密口令';
        return;
      }
      btnImportConfigBackup.disabled = true;
      try {
        const res = await window.airdeskAPI.importConfigBackup(pass);
        if (res && res.canceled) {
          if (backupStatusText) backupStatusText.textContent = '已取消导入';
        } else if (res && res.ok) {
          if (backupStatusText) backupStatusText.textContent = `已解密导入 ${res.importedHosts || 0} 台主机与配置（建议重开界面生效）`;
          showNotice('加密配置已导入');
        } else {
          if (backupStatusText) backupStatusText.textContent = `导入失败：${(res && res.error) || '口令错误或文件损坏'}`;
        }
      } finally {
        btnImportConfigBackup.disabled = false;
      }
    };
  }

  initThemeToggle();
  initCapabilityStripNav();
  initProxyTunHelper();
  syncCapabilityStrip();
  init();
}

function applyUiTheme(themeName) {
  const next = themeName === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  const labelEl = document.getElementById('themeToggleLabel');
  if (labelEl) {
    labelEl.textContent = next === 'light' ? '切换深色主题' : '切换浅色主题';
  }
  try {
    localStorage.setItem('airdesk_ui_theme', next);
  } catch {
    // Non-fatal in restricted storage environments
  }
  if (window.airdeskAPI && typeof window.airdeskAPI.setTitlebarTheme === 'function') {
    window.airdeskAPI.setTitlebarTheme(next).catch(() => {});
  }
}

function initThemeToggle() {
  let saved = 'dark';
  try {
    saved = localStorage.getItem('airdesk_ui_theme') === 'light' ? 'light' : 'dark';
  } catch {
    saved = 'dark';
  }
  applyUiTheme(saved);
  const btn = document.getElementById('btnToggleTheme');
  if (btn) {
    btn.onclick = () => {
      const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      applyUiTheme(current === 'light' ? 'dark' : 'light');
    };
  }
}

function updateCapPill(el, stateClass, valueText) {
  if (!el) return;
  el.className = 'cap-pill' + (stateClass ? ' ' + stateClass : '');
  const valEl = el.querySelector('.cap-pill-v');
  if (valEl) valEl.textContent = valueText;
}

function syncCapabilityStrip(patch) {
  const opts = patch && typeof patch === 'object' ? patch : {};
  if (opts.streamState) {
    const mode = opts.streamState.mode || '';
    const text = opts.streamState.text || '未启动';
    updateCapPill(document.getElementById('capPillStream'), mode, text);
  }
  if (opts.relayState) {
    const r = opts.relayState;
    if (r.running) {
      const turnTag = r.turnPendingRestart
        ? 'TURN 待重启'
        : r.hasCfTurn
          ? 'TURN 已启用'
          : '无 TURN';
      updateCapPill(
        document.getElementById('capPillRelay'),
        r.turnPendingRestart ? 'warn' : 'live',
        `:${r.port} · ${turnTag}`
      );
    } else {
      updateCapPill(document.getElementById('capPillRelay'), '', '未启动');
    }
  }
  if (opts.agentState) {
    const a = opts.agentState;
    const mode = a.mode || 'off';
    const busy = (a.running || 0) > 0 || (a.active || 0) > 0;
    const label = busy
      ? `执行中 (${a.running || 0}/${a.active || 0})`
      : mode === 'full'
        ? '完整执行'
        : mode === 'confirm'
          ? '交互审批'
          : mode === 'readonly'
            ? '只读'
            : '关闭';
    const cls = busy ? 'live' : mode === 'full' || mode === 'confirm' ? 'warn' : mode === 'readonly' ? 'waiting' : '';
    updateCapPill(document.getElementById('capPillAgent'), cls, label);
  }
}

function navigateToTarget(navTarget) {
  const cfg = navTarget && typeof navTarget === 'object' ? navTarget : {};
  if (cfg.targetTab) {
    const tabBtn = document.querySelector(`.tabs .tab-btn[data-tab="${cfg.targetTab}"]`);
    if (tabBtn) tabBtn.click();
  }
  if (cfg.openDetailsId) {
    const detailsEl = document.getElementById(cfg.openDetailsId);
    if (detailsEl && detailsEl.tagName === 'DETAILS') {
      detailsEl.open = true;
    }
  }
  if (cfg.targetId) {
    const targetEl = document.getElementById(cfg.targetId);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetEl.classList.remove('jump-highlight');
      void targetEl.offsetWidth;
      targetEl.classList.add('jump-highlight');
    }
  }
}

function initCapabilityStripNav() {
  const pillStream = document.getElementById('capPillStream');
  const pillRelay = document.getElementById('capPillRelay');
  const pillAgent = document.getElementById('capPillAgent');
  const pillProxy = document.getElementById('capPillProxy');
  if (pillStream) {
    pillStream.onclick = () => navigateToTarget({ targetTab: 'overview' });
  }
  if (pillRelay) {
    pillRelay.onclick = () =>
      navigateToTarget({
        targetTab: 'devices',
        openDetailsId: 'managedRelayDetails',
        targetId: 'managedRelayDetails',
      });
  }
  if (pillAgent) {
    pillAgent.onclick = () =>
      navigateToTarget({
        targetTab: 'devices',
        targetId: 'agentBridgeCard',
      });
  }
  if (pillProxy) {
    pillProxy.onclick = () =>
      navigateToTarget({
        targetTab: 'settings',
        openDetailsId: 'proxyTunDetails',
        targetId: 'proxyTunDetails',
      });
  }
}

let proxyTunInspectSeq = 0;
let proxyTunLastState = null;
let proxyTunPreviewDigest = '';

function setProxyRouteChip(elId, label, routeItem) {
  const el = document.getElementById(elId);
  if (!el) return;
  const item = routeItem && typeof routeItem === 'object' ? routeItem : null;
  if (!item || !item.applicable || item.status === 'na') {
    el.className = 'proxy-route-chip is-na';
    el.textContent = `${label} · 不适用`;
    return;
  }
  if (item.status === 'hijacked') {
    el.className = 'proxy-route-chip is-hijacked';
    el.textContent = `${label} ✗ (${item.interface || 'TUN'})`;
    return;
  }
  if (item.status === 'bypassed') {
    el.className = 'proxy-route-chip is-ok';
    el.textContent = `${label} ✓ (${item.interface || '直连'})`;
    return;
  }
  el.className = 'proxy-route-chip is-na';
  el.textContent = `${label} · 未知`;
}

function renderProxyTunState(state) {
  proxyTunLastState = state && typeof state === 'object' ? state : null;
  const badge = document.getElementById('proxyTunBadge');
  const pillProxy = document.getElementById('capPillProxy');
  const summaryEl = document.getElementById('proxyTunSummary');
  const btnPreview = document.getElementById('btnPreviewClashApply');
  const btnRollback = document.getElementById('btnRollbackClashApply');

  const severity = (proxyTunLastState && proxyTunLastState.severity) || 'none';
  const isWarn = typeof severity === 'string' && severity.startsWith('warn_');

  if (badge) {
    const labelEl = badge.querySelector('span:last-child');
    if (severity === 'none') {
      badge.className = 'pill';
      if (labelEl) labelEl.textContent = '未检测到 TUN';
    } else if (severity === 'ok') {
      badge.className = 'pill live';
      if (labelEl) labelEl.textContent = '已正常绕行';
    } else if (isWarn) {
      badge.className = 'pill warn';
      if (labelEl) labelEl.textContent = '检测到路由冲突';
    } else {
      badge.className = 'pill';
      if (labelEl) labelEl.textContent = '已检测到 TUN';
    }
  }

  if (pillProxy) {
    pillProxy.style.display = isWarn ? '' : 'none';
  }

  const routes = (proxyTunLastState && proxyTunLastState.routes) || {};
  setProxyRouteChip('proxyRouteLan', '局域网', routes.lan);
  setProxyRouteChip('proxyRouteTailscale', 'Tailscale', routes.tailscale);
  setProxyRouteChip('proxyRouteCnIpv6', '国内 IPv6', routes.cnIpv6);
  setProxyRouteChip('proxyRouteStunIpv6', 'IPv6 STUN', routes.stunIpv6);

  if (summaryEl) {
    summaryEl.textContent =
      (proxyTunLastState && proxyTunLastState.summary) || '未获取到代理 TUN 体检结果。';
  }

  const clients = Array.isArray(proxyTunLastState && proxyTunLastState.detectedClients)
    ? proxyTunLastState.detectedClients
    : [];
  const clashClient = clients.find((c) => c && c.id === 'clash-verge-rev');

  if (btnPreview) {
    btnPreview.style.display = clashClient && clashClient.writable ? '' : 'none';
  }
  if (btnRollback) {
    btnRollback.style.display = clashClient && clashClient.hasBackup ? '' : 'none';
    btnRollback.disabled = !(clashClient && clashClient.hasBackup);
  }
}

async function runProxyTunInspect(opts) {
  if (!window.airdeskAPI || typeof window.airdeskAPI.proxyTunInspect !== 'function') return null;
  const seq = ++proxyTunInspectSeq;
  const btnInspect = document.getElementById('btnProxyTunInspect');
  if (btnInspect) btnInspect.disabled = true;
  try {
    const reqOpts = opts && typeof opts === 'object' ? { forceRouteProbe: Boolean(opts.forceRouteProbe) } : {};
    const res = await window.airdeskAPI.proxyTunInspect(reqOpts);
    if (seq !== proxyTunInspectSeq) return null;
    renderProxyTunState(res);
    return res;
  } catch (err) {
    if (seq !== proxyTunInspectSeq) return null;
    const summaryEl = document.getElementById('proxyTunSummary');
    if (summaryEl) {
      summaryEl.textContent = `代理 TUN 体检失败：${(err && err.message) || err}`;
    }
    return null;
  } finally {
    if (seq === proxyTunInspectSeq && btnInspect) {
      btnInspect.disabled = false;
    }
  }
}

function hideProxyTunPreview() {
  proxyTunPreviewDigest = '';
  const box = document.getElementById('proxyTunPreviewBox');
  const listEl = document.getElementById('proxyTunPreviewList');
  if (box) box.style.display = 'none';
  if (listEl) listEl.textContent = '';
}

function formatProxyTunPreviewText(previewRes) {
  const files = Array.isArray(previewRes && previewRes.files) ? previewRes.files : [];
  const lines = [];
  for (const f of files) {
    if (!f || !f.changed) continue;
    lines.push(`[文件] ${f.fileName}${f.existedBefore ? '' : '（将新建）'}`);
    const added = f.added || {};
    if (Array.isArray(added.routeExcludeAddress) && added.routeExcludeAddress.length > 0) {
      lines.push(`  + tun.route-exclude-address: ${added.routeExcludeAddress.join(', ')}`);
    }
    if (Array.isArray(added.prependRules) && added.prependRules.length > 0) {
      for (const r of added.prependRules) {
        lines.push(`  + prepend-rules: ${r}`);
      }
    }
    if (Array.isArray(added.fakeIpFilter) && added.fakeIpFilter.length > 0) {
      lines.push(`  + dns.fake-ip-filter: ${added.fakeIpFilter.join(', ')}`);
    }
    if (f.dnsIpv6Change) {
      lines.push(
        `  ~ dns.ipv6: ${f.dnsIpv6Change.from === null ? '(未设置)' : String(f.dnsIpv6Change.from)} -> false`
      );
    }
  }
  return lines.join('\n');
}

function initProxyTunHelper() {
  const deepCheck = document.getElementById('proxyTunDeepIpv6Check');
  const btnInspect = document.getElementById('btnProxyTunInspect');
  const btnCopyClash = document.getElementById('btnCopyClashBypass');
  const btnCopySingbox = document.getElementById('btnCopySingboxBypass');
  const btnPreview = document.getElementById('btnPreviewClashApply');
  const btnConfirm = document.getElementById('btnConfirmClashApply');
  const btnCancel = document.getElementById('btnCancelClashApply');
  const btnRollback = document.getElementById('btnRollbackClashApply');
  const hintEl = document.getElementById('proxyTunActionHint');

  const getDeepIpv6 = () => Boolean(deepCheck && deepCheck.checked);

  if (deepCheck) {
    try {
      deepCheck.checked = localStorage.getItem('airdesk_proxy_tun_deep_ipv6') === '1';
    } catch {}
    deepCheck.onchange = () => {
      try {
        localStorage.setItem('airdesk_proxy_tun_deep_ipv6', deepCheck.checked ? '1' : '0');
      } catch {}
      hideProxyTunPreview();
    };
  }

  if (btnInspect) {
    btnInspect.onclick = () => {
      hideProxyTunPreview();
      runProxyTunInspect({ forceRouteProbe: true });
    };
  }

  const copyTemplate = async (formatKey, btnEl, successLabel) => {
    let state = proxyTunLastState;
    if (!state || !state.templates) {
      state = await runProxyTunInspect({ forceRouteProbe: false });
    }
    const tierKey = getDeepIpv6() ? 'deepIpv6' : 'basic';
    const tierTemplates = state && state.templates && state.templates[tierKey];
    const text = tierTemplates && tierTemplates[formatKey];
    if (!text) {
      if (hintEl) hintEl.textContent = '未能获取绕行模板，请先点击「重新检测」。';
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      if (!btnEl.dataset.origLabel) {
        btnEl.dataset.origLabel = btnEl.textContent;
      }
      if (btnEl._copyResetTimer) {
        clearTimeout(btnEl._copyResetTimer);
      }
      btnEl.textContent = successLabel;
      btnEl._copyResetTimer = setTimeout(() => {
        btnEl.textContent = btnEl.dataset.origLabel || btnEl.textContent;
        btnEl._copyResetTimer = null;
      }, 1600);
      if (hintEl) {
        hintEl.textContent = `已复制${getDeepIpv6() ? '深度 IPv6 P2P 穿透' : '基础绕行'}规则到剪贴板。`;
      }
    } catch (err) {
      if (hintEl) hintEl.textContent = `复制失败：${(err && err.message) || err}`;
    }
  };

  if (btnCopyClash) {
    btnCopyClash.onclick = () => copyTemplate('clashYaml', btnCopyClash, '已复制 YAML ✓');
  }
  if (btnCopySingbox) {
    btnCopySingbox.onclick = () => copyTemplate('singboxJson', btnCopySingbox, '已复制 JSON ✓');
  }

  if (btnPreview) {
    btnPreview.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.proxyTunPreview !== 'function') return;
      btnPreview.disabled = true;
      hideProxyTunPreview();
      try {
        const res = await window.airdeskAPI.proxyTunPreview({ deepIpv6: getDeepIpv6() });
        if (!res || !res.ok) {
          if (hintEl) hintEl.textContent = `预览失败：${(res && res.error) || '未知错误'}`;
          return;
        }
        if (res.alreadyConfigured) {
          if (hintEl) hintEl.textContent = '当前 Clash Verge 已包含全部目标绕行规则，无需重复写入。';
          return;
        }
        proxyTunPreviewDigest = res.previewDigest || '';
        const box = document.getElementById('proxyTunPreviewBox');
        const listEl = document.getElementById('proxyTunPreviewList');
        if (listEl) listEl.textContent = formatProxyTunPreviewText(res);
        if (box) box.style.display = '';
        if (hintEl) hintEl.textContent = '';
      } catch (err) {
        if (hintEl) hintEl.textContent = `预览失败：${(err && err.message) || err}`;
      } finally {
        btnPreview.disabled = false;
      }
    };
  }

  if (btnCancel) {
    btnCancel.onclick = () => hideProxyTunPreview();
  }

  if (btnConfirm) {
    btnConfirm.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.proxyTunApply !== 'function') return;
      const digest = proxyTunPreviewDigest;
      if (!digest) {
        if (hintEl) hintEl.textContent = '预览已失效，请重新点击「预览并一键写入 Clash Verge」。';
        hideProxyTunPreview();
        return;
      }
      btnConfirm.disabled = true;
      try {
        const res = await window.airdeskAPI.proxyTunApply({
          deepIpv6: getDeepIpv6(),
          expectedPreviewDigest: digest,
        });
        hideProxyTunPreview();
        if (!res || !res.ok) {
          if (hintEl) hintEl.textContent = `写入失败：${(res && res.error) || '未知错误'}`;
          return;
        }
        const names = Array.isArray(res.changedFiles) ? res.changedFiles.join('、') : '';
        if (hintEl) {
          hintEl.textContent = names
            ? `已安全备份并写入 ${names}。请在 Clash Verge 中重开 TUN 或重载配置，再点上方「重新检测」验证。`
            : '当前配置无需变更。';
        }
        await runProxyTunInspect({ forceRouteProbe: false });
      } catch (err) {
        if (hintEl) hintEl.textContent = `写入失败：${(err && err.message) || err}`;
      } finally {
        btnConfirm.disabled = false;
      }
    };
  }

  if (btnRollback) {
    btnRollback.onclick = async () => {
      if (!window.airdeskAPI || typeof window.airdeskAPI.proxyTunRollback !== 'function') return;
      btnRollback.disabled = true;
      hideProxyTunPreview();
      try {
        const res = await window.airdeskAPI.proxyTunRollback();
        if (!res || !res.ok) {
          if (hintEl) hintEl.textContent = `还原失败：${(res && res.error) || '未知错误'}`;
          return;
        }
        const names = Array.isArray(res.restoredFiles) ? res.restoredFiles.join('、') : '';
        if (hintEl) {
          hintEl.textContent = `已字节级还原 ${names}。请在 Clash Verge 中重开 TUN 或重载配置以恢复原状。`;
        }
        await runProxyTunInspect({ forceRouteProbe: false });
      } catch (err) {
        if (hintEl) hintEl.textContent = `还原失败：${(err && err.message) || err}`;
      } finally {
        const clients = Array.isArray(proxyTunLastState && proxyTunLastState.detectedClients)
          ? proxyTunLastState.detectedClients
          : [];
        const clashClient = clients.find((c) => c && c.id === 'clash-verge-rev');
        const stillHasBackup = Boolean(clashClient && clashClient.hasBackup);
        btnRollback.disabled = !stillHasBackup;
      }
    };
  }

  setTimeout(() => {
    runProxyTunInspect({ forceRouteProbe: false }).catch(() => {});
  }, 600);
}

function updateTelemetryKpis(metrics) {
  const data = metrics && typeof metrics === 'object' ? metrics : {};
  const tone = data.tone || '';
  const hasLiveData = Boolean(
    (data.fps && data.fps !== '--') ||
      (data.rtt && data.rtt !== '--') ||
      (data.bitrate && data.bitrate !== '--')
  );
  const telemetryCard = document.getElementById('telemetryCard');
  if (telemetryCard) {
    telemetryCard.classList.toggle('telemetry-idle', !hasLiveData);
  }
  const pairs = [
    ['kpiFps', data.fps || '--'],
    ['kpiEncoder', data.encoder || '--'],
    ['kpiRtt', data.rtt || '--'],
    ['kpiBitrate', data.bitrate || '--'],
  ];
  for (const [elId, val] of pairs) {
    const el = document.getElementById(elId);
    if (!el) continue;
    el.textContent = val;
    el.className = 'kpi-value' + (tone ? ' ' + tone : '');
  }
}
