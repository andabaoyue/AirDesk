const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  desktopCapturer,
  globalShortcut,
  powerSaveBlocker,
  clipboard,
  screen,
  shell,
  safeStorage,
  dialog,
  systemPreferences,
  nativeTheme,
  session,
  MessageChannelMain,
} = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const QRCode = require('qrcode');
const APP_VERSION = require('../package.json').version;

const { buildEmbeddedMobileClientHtml } = require('./modules/web-client-template.cjs');
const { createVirtualAudioManager } = require('./modules/virtual-audio.cjs');
const { createNativeHelperManager } = require('./modules/native-helper.cjs');
const { createViewerKbdHookManager } = require('./modules/viewer-kbd-hook.cjs');
const { createMachNativeManager } = require('./modules/mach-native-manager.cjs');
const { createInputRouter, getInputDiagnostics } = require('./modules/input-router.cjs');
const { createLanServerManager } = require('./modules/lan-server.cjs');
const encoderDiagnostics = require('./modules/encoder-diagnostics.cjs');
const { createMainLoopWatchdog, getMainLoopDiagnostics } = require('./modules/main-loop-watchdog.cjs');
const { createProcessPriorityManager } = require('./modules/process-priority.cjs');
const { createTrustStore } = require('./modules/trust-store.cjs');
const { createViewerStore } = require('./modules/viewer-store.cjs');
const { discoverLanHosts } = require('./modules/lan-discovery.cjs');
const { sendWakeOnLan, isAllowedWolBroadcast, pickPrimaryPhysicalMac } = require('./modules/wol.cjs');
const { createSecretCodec } = require('./modules/secret-codec.cjs');
const { createAgentAuditLogger } = require('./modules/agent-audit.cjs');
const { createAgentExecutor, normalizeScreenshotCrop } = require('./modules/agent-executor.cjs');
const { checkGithubReleaseUpdate, isAllowedGithubReleaseUrl } = require('./modules/release-updater.cjs');
const { exportEncryptedBackup, importEncryptedBackup } = require('./modules/config-backup.cjs');
const {
  createMcpServer,
  DEFAULT_MOBILE_MCP_PORT,
  MOBILE_MCP_TOOLS,
} = require('./modules/mcp-server.cjs');
const {
  readClipboardImagePng,
  writeClipboardImagePng,
} = require('./modules/clipboard-image.cjs');
const { createPrivacyCurtainManager } = require('./modules/privacy-curtain.cjs');
const { createDisplayModeManager } = require('./modules/display-mode-manager.cjs');
const { createRemotePowerManager } = require('./modules/remote-power.cjs');
const { createManagedRelay } = require('./modules/managed-relay.cjs');
const { createTailscaleFunnel } = require('./modules/tailscale-funnel.cjs');
const { createProxyTunHelper } = require('./modules/proxy-tun-helper.cjs');
const {
  buildDiagnosticBundle,
  formatDiagBundleFilename,
} = require('./modules/diag-bundle.cjs');
const {
  createIpcSenderValidator,
  createSessionCapabilityState,
} = require('./modules/session-guard.cjs');

// Prevent uncaught EPIPE if parent terminal/pipe closes before Electron exits
if (process.stdout && typeof process.stdout.on === 'function') {
  process.stdout.on('error', () => {});
}
if (process.stderr && typeof process.stderr.on === 'function') {
  process.stderr.on('error', () => {});
}

// Enforce single instance BEFORE initializing background managers or registering
// lifecycle cleanup hooks (before-quit / will-quit) so a secondary launch never
// binds port 47820 (EADDRINUSE) or touches the primary instance's resources on quit.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  return;
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// B7-6: Fixed-capacity rotating log helper (2MB x 2 backups, mode 0o600)
function appendRotatingLog(logPath, line, { maxBytes = 2 * 1024 * 1024, maxBackups = 2 } = {}) {
  if (!logPath) return;
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size >= maxBytes) {
      for (let i = maxBackups; i >= 1; i -= 1) {
        const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
        const dst = `${logPath}.${i}`;
        if (fs.existsSync(src)) {
          try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch {}
          fs.renameSync(src, dst);
        }
      }
    }
    fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

// Process-level exception safety net so transient async errors do not silently kill the tray host
function recordMainProcessError(kind, err) {
  try {
    const detail = err && err.stack ? err.stack : String(err);
    console.error(`[AirDesk Main ${kind}]`, detail);
    if (app && typeof app.getPath === 'function') {
      const logPath = path.join(app.getPath('userData'), 'main-process-errors.log');
      appendRotatingLog(logPath, `${new Date().toISOString()} [${kind}] ${detail}\n`);
    }
  } catch {}
}
process.on('uncaughtException', (err) => {
  recordMainProcessError('uncaughtException', err);
  try {
    authoritativeControlEnabled = false;
    if (typeof privacyCurtain !== 'undefined' && privacyCurtain && typeof privacyCurtain.disable === 'function') {
      privacyCurtain.disable('uncaught_exception');
    }
    if (typeof sessionCapabilities !== 'undefined' && sessionCapabilities && typeof sessionCapabilities.reset === 'function') {
      sessionCapabilities.reset();
    }
  } catch {}
});
process.on('unhandledRejection', (reason) => {
  recordMainProcessError('unhandledRejection', reason);
});

// Force Chromium WebRTC to expose real private LAN / Hotspot IPs instead of .local mDNS
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
// Unlock Windows/macOS hardware HEVC encoding/decoding & WebRTC H.265 send/receive on Electron 33 (Chromium 130)
app.commandLine.appendSwitch(
  'enable-features',
  'PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport,WebRtcAllowH265Send,WebRtcAllowH265Receive'
);
// Unlock AMD MediaFoundation hardware H.264 encoder when blocklisted by Chromium
app.commandLine.appendSwitch('ignore-gpu-blocklist');
// Prevent Chromium WebRTC CPU overuse detector from throttling high-fps Mach streams
app.commandLine.appendSwitch('webrtc-max-cpu-consumption-percentage', '100');
// Force zero playout delay + aggressive queue drain so sudden window openings never stall.
// Keep Chromium's default smooth video pacer (no 10x burst) so WAN/Tailscale MTU-1280 links avoid NACK spikes.
app.commandLine.appendSwitch(
  'force-fieldtrials',
  'WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/' +
    'WebRTC-Pacer-DrainQueue/Enabled/' +
    'WebRTC-Pacer-KeyframeFlushing/Enabled/' +
    'WebRTC-Video-H26xPacketBuffer/Enabled/'
);
// Bypass system HTTP/SOCKS proxy for local LAN (IPv4/IPv6), loopback, and Tailscale signaling/health endpoints
app.commandLine.appendSwitch(
  'proxy-bypass-rules',
  '<local>;localhost;127.0.0.1;[::1];10.0.0.0/8;172.16.0.0/12;192.168.0.0/16;100.64.0.0/10;fc00::/7;fe80::/10;fd7a:115c:a1e0::/48;*.local'
);

// Crisp embedded 16x16 AirDesk icon for Windows Taskbar Tray & macOS Menu Bar
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABXklEQVR42pVTx07DQBDN3Ym9ttcllTQTk5BAQIAooglRRBWiHFDEAfEj/C4nDiBxemgmxGFApKz0NHqzO+/NtlTq14ieXjEKqf8GTXrNG3itO446voKePYVbO4BT3oYqrcHKL8IM479C/eJb+O0HBJ0eR+I6voAbHcGp7sIurUPluzDDJjJeTYqQm9+6R9B5RNh95kic8m50DKe6B3tmA6qwBCvbYoG0U0DiruNLbt3v9PD2/jkWfYF8vwsWaJzBm7ueqHgAIUBt6sa5WECc8psvH7DLW1DFFSlgZ4cCTnUfbv0wmXSjE+ZUPAAdIO1/sMZQwVCAHJzKjnAgTnkuLizDyrXFvGHpoYAqrvI1TXMGQsDKLXCL5DRpsRAwg5gfiJWdT0BcHJpbRNoOk+JEgEZGV/huTb8O0484EheuKhDFBPGU6WWxyzdGtS7cf4oYyoOhfI5j9z7qV07znb8ALP8YM7c4I94AAAAASUVORK5CYII=';

const APP_ROOT_DIR = path.join(__dirname, '..');
const EXPECTED_RENDERER_URL = pathToFileURL(
  path.join(APP_ROOT_DIR, 'renderer', 'index.html')
).href;
const EXPECTED_VIEWER_POPOUT_URL = `${EXPECTED_RENDERER_URL}?viewerPopout=1`;

let mainWindow = null;
let viewerPopoutWindow = null;
let tray = null;
let isQuitting = false;
let powerBlockerId = null;
let registeredShortcuts = [];
let priorityReboostTimer = null;
const processPriorityManager = createProcessPriorityManager({
  platform: process.platform,
  osModule: os,
  appModule: app,
  selfPid: process.pid,
});

// Authoritative security & anti-stuck-key state owned strictly by Main Process
let authoritativeControlEnabled = false;
let hasActiveSession = false;
let activeSessionMediaMode = 'av';
let isHostingActive = false;
let heartbeatWatchdogTimer = null;
let physicalMouseSilencedUntil = 0;
let lastHeartbeatAt = 0;
let activeDisplayId = '';
const activePressedKeys = new Set();
const activePressedMouseButtons = new Set();

const MAX_FILE_TRANSFER_BYTES = 500 * 1024 * 1024;
const STAGED_PART_MAX_ENTRIES = 4;
const STAGED_PART_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const STAGED_PART_TTL_MS = 15 * 60 * 1000;
const activeFileReceives = new Map();
const stagedFileParts = new Map(); // fingerprint -> { tempPath, finalPath, finalName, expectedSize, receivedBytes, updatedAt }

function removeFileQuietly(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function pruneStagedFileParts(now = Date.now()) {
  for (const [fp, entry] of Array.from(stagedFileParts.entries())) {
    if (!entry || now - entry.updatedAt > STAGED_PART_TTL_MS || !entry.tempPath || !fs.existsSync(entry.tempPath)) {
      stagedFileParts.delete(fp);
      if (entry && entry.tempPath) removeFileQuietly(entry.tempPath);
    }
  }
  const entries = Array.from(stagedFileParts.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  let totalBytes = entries.reduce((sum, [, e]) => sum + (Number(e.receivedBytes) || 0), 0);
  while (
    entries.length > STAGED_PART_MAX_ENTRIES ||
    (totalBytes > STAGED_PART_MAX_TOTAL_BYTES && entries.length > 0)
  ) {
    const [oldestFp, oldest] = entries.shift();
    stagedFileParts.delete(oldestFp);
    totalBytes -= Number(oldest.receivedBytes) || 0;
    removeFileQuietly(oldest.tempPath);
  }
}

function stagePartialFile(rec) {
  if (!rec || !rec.fingerprint || !rec.tempPath || rec.receivedBytes <= 0 || rec.receivedBytes >= rec.expectedSize) {
    if (rec && rec.tempPath) removeFileQuietly(rec.tempPath);
    return false;
  }
  const existing = stagedFileParts.get(rec.fingerprint);
  if (existing && existing.tempPath && existing.tempPath !== rec.tempPath) {
    removeFileQuietly(existing.tempPath);
  }
  stagedFileParts.set(rec.fingerprint, {
    tempPath: rec.tempPath,
    finalPath: rec.finalPath,
    finalName: rec.finalName,
    expectedSize: rec.expectedSize,
    receivedBytes: rec.receivedBytes,
    updatedAt: Date.now(),
  });
  pruneStagedFileParts();
  return stagedFileParts.has(rec.fingerprint);
}

function getAirDeskDownloadsDir() {
  const dir = path.join(app.getPath('downloads'), 'AirDesk');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || '').trim());
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 160)
    .trim();
  return cleaned || 'airdesk-file.bin';
}

function allocateUniqueFilePath(dir, safeName) {
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  let candidateName = safeName;
  let candidatePath = path.join(dir, candidateName);
  let idx = 1;
  while (fs.existsSync(candidatePath) || fs.existsSync(candidatePath + '.part')) {
    candidateName = stem + ' (' + idx + ')' + ext;
    candidatePath = path.join(dir, candidateName);
    idx++;
  }
  return { finalName: candidateName, finalPath: candidatePath };
}

function abortAllActiveFileReceives() {
  for (const [id, rec] of Array.from(activeFileReceives.entries())) {
    activeFileReceives.delete(id);
    if (rec.fh) {
      rec.fh.close().catch(() => {}).finally(() => {
        try {
          if (rec.tempPath && fs.existsSync(rec.tempPath)) fs.unlinkSync(rec.tempPath);
        } catch {}
      });
    } else {
      try {
        if (rec.tempPath && fs.existsSync(rec.tempPath)) fs.unlinkSync(rec.tempPath);
      } catch {}
    }
  }
}

/**
 * Defense-in-depth IPC origin & role verification:
 * - 'host' (default): strictly mainWindow at EXPECTED_RENDERER_URL.
 * - 'viewer': mainWindow or viewerPopoutWindow at EXPECTED_VIEWER_POPOUT_URL.
 */
const validateIpcSender = createIpcSenderValidator({
  getMainWindow: () => mainWindow,
  getViewerPopoutWindow: () => viewerPopoutWindow,
  expectedMainUrl: EXPECTED_RENDERER_URL,
  expectedViewerPopoutUrl: EXPECTED_VIEWER_POPOUT_URL,
});

const sessionCapabilities = createSessionCapabilityState();
const secretCodec = createSecretCodec({ safeStorage });

const helperManager = createNativeHelperManager({
  app,
  appRootDir: APP_ROOT_DIR,
  getMainWindow: () => mainWindow,
  getIsQuitting: () => isQuitting,
  getAuthoritativeControl: () => authoritativeControlEnabled,
  getHasActiveSession: () => hasActiveSession,
  onPhysicalOverride: (silencedUntil) => {
    physicalMouseSilencedUntil = silencedUntil;
    if (typeof privacyCurtain !== 'undefined' && privacyCurtain) {
      privacyCurtain.disable('physical_mouse_override');
    }
    if (typeof agentExecutor !== 'undefined' && agentExecutor && typeof agentExecutor.getStatus === 'function') {
      try {
        const hs = trustStore.getHostSettings();
        const st = agentExecutor.getStatus();
        if (hs && hs.agentAutoPauseOnOverride !== false && !st.paused && (st.activeExecs > 0 || st.runningJobs > 0)) {
          agentExecutor.setPaused(true, 'physical_mouse_override');
        }
      } catch {}
    }
  },
  onSecureDesktop: (active) => {
    if (active && typeof privacyCurtain !== 'undefined' && privacyCurtain) {
      privacyCurtain.disable('secure_desktop_entered');
    }
    if (!active && typeof machNativeManager !== 'undefined' && machNativeManager && machNativeManager.isActive()) {
      machNativeManager.requestIdr('secure_desktop_exit');
    }
  },
  onDisplayModeEvent: (evt) => {
    if (typeof displayModeManager !== 'undefined' && displayModeManager) {
      displayModeManager.handleHelperEvent(evt);
    }
  },
  onSendInputError: (evt) => {
    if (typeof inputRouter !== 'undefined' && inputRouter && typeof inputRouter.recordSendInputError === 'function') {
      inputRouter.recordSendInputError(evt);
    }
  },
  activePressedKeys,
  activePressedMouseButtons,
});

const privacyCurtain = createPrivacyCurtainManager({
  BrowserWindow,
  screen,
  platform: process.platform,
  osRelease: os.release(),
  getSessionGate: () => ({
    hasActiveSession,
    authoritativeControlEnabled,
    ephemeral: Boolean(sessionCapabilities.get().ephemeral),
    mediaMode: activeSessionMediaMode,
  }),
  getAllowRemote: () => Boolean(trustStore.getHostSettings().allowRemotePrivacyCurtain),
  onStateChanged: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:privacy-curtain-changed', state);
    }
  },
});

const displayModeManager = createDisplayModeManager({
  platform: process.platform,
  getSessionState: () => ({
    hasActiveSession,
    authoritativeControlEnabled,
    ephemeral: Boolean(sessionCapabilities.get().ephemeral),
    mediaMode: activeSessionMediaMode,
  }),
  sendToUserHelper: (payload) => helperManager.sendToUserHelperOnly(payload),
  onStateChange: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:display-mode-state', state);
    }
  },
  onDisplayChanged: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('airdesk:displays-changed', inputRouter.getAllDisplayDescriptors());
      } catch {}
    }
  },
});

const virtualAudioManager = createVirtualAudioManager({
  resolveWinHelperExePath: () => helperManager.resolveWinHelperExePath(),
});

const inputRouter = createInputRouter({
  screen,
  getMainWindow: () => mainWindow,
  getActiveDisplayId: () => activeDisplayId,
  getAuthoritativeControl: () => authoritativeControlEnabled,
  getHasActiveSession: () => hasActiveSession,
  getPhysicalMouseSilencedUntil: () => physicalMouseSilencedUntil,
  updateLastHeartbeat: (ts) => {
    lastHeartbeatAt = ts;
  },
  sendToHelper: (payload) => helperManager.sendToHelper(payload),
  releaseAllInputs: (reason) => helperManager.releaseAllInputs(reason),
  activePressedKeys,
  activePressedMouseButtons,
});

const mainLoopWatchdog = createMainLoopWatchdog({ userDataDir: app.getPath('userData') });
encoderDiagnostics.configureTelemetryLog(path.join(app.getPath('userData'), 'stream-telemetry.jsonl'));

const trustStore = createTrustStore({
  userDataDir: app.getPath('userData'),
  secretCodec,
  onTrustedDevicesChanged: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:trusted-devices-updated');
    }
  },
});

const AGENT_MODE_RANK = Object.freeze({ off: 0, readonly: 1, confirm: 2, full: 3 });
const activeAgentAbortControllers = new Map(); // reqId -> AbortController
const pendingAgentConfirmApprovals = new Map(); // confirmId -> { resolve }

function getEffectiveAgentPolicy() {
  const settings = trustStore.getHostSettings();
  const sess = sessionCapabilities.get();
  if (!hasActiveSession || sess.ephemeral) {
    return {
      mode: 'off',
      allowedRoots: settings.agentAllowedRoots,
      allowedCommandPrefixes: settings.agentCommandAllowlist || [],
    };
  }
  const hostMode = settings.agentBridgeMode || 'off';
  const sessMode = (sess.capabilities && sess.capabilities.agentBridge) || 'off';
  const minRank = Math.min(AGENT_MODE_RANK[hostMode] || 0, AGENT_MODE_RANK[sessMode] || 0);
  const mode = minRank === 3 ? 'full' : minRank === 2 ? 'confirm' : minRank === 1 ? 'readonly' : 'off';
  return {
    mode,
    allowedRoots: settings.agentAllowedRoots,
    allowedCommandPrefixes: settings.agentCommandAllowlist || [],
  };
}

const agentAuditLogger = createAgentAuditLogger({
  userDataDir: app.getPath('userData'),
});
const remotePowerManager = createRemotePowerManager({
  platform: process.platform,
  getSessionGate: () => ({
    hasActiveSession,
    authoritativeControlEnabled,
    ephemeral: Boolean(sessionCapabilities.get().ephemeral),
    caller: 'remote',
  }),
  getPowerPolicy: () => {
    const s = trustStore.getHostSettings();
    return {
      allowRemoteLock: s.allowRemoteLock,
      allowRemotePower: s.allowRemotePower,
    };
  },
  auditLogger: agentAuditLogger,
  resolveWinHelperExePath: () => helperManager.resolveWinHelperExePath(),
  onBeforeDisconnectPower: (action) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:power-before-disconnect', {
        action,
        state: remotePowerManager.getPolicyState(),
      });
    }
  },
});
agentAuditLogger.subscribe((record) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('airdesk:agent-audit-entry', record);
  }
});
const managedRelay = createManagedRelay({
  userDataDir: app.getPath('userData'),
  secretCodec,
});
const tailscaleFunnel = createTailscaleFunnel();

const MCP_STDIO_SCRIPT_PATH = path
  .join(__dirname, '..', 'bin', 'airdesk-mcp-stdio.mjs')
  .replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const pendingViewerMcpCalls = new Map(); // callId -> { resolve, reject, timer, ownerId }
const watchedViewerMcpSenders = new Set(); // webContents.id

function rejectPendingViewerMcpCalls(ownerId = null, reason = 'Remote session disconnected') {
  for (const [callId, entry] of pendingViewerMcpCalls.entries()) {
    if (ownerId && entry.ownerId !== ownerId) continue;
    clearTimeout(entry.timer);
    pendingViewerMcpCalls.delete(callId);
    const err = new Error(reason);
    err.code = 'BRIDGE_DISCONNECTED';
    entry.reject(err);
  }
}

function broadcastViewerMcpStatus(info) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('airdesk:viewer-mcp-status', info);
  }
  if (viewerPopoutWindow && !viewerPopoutWindow.isDestroyed()) {
    viewerPopoutWindow.webContents.send('airdesk:viewer-mcp-status', info);
  }
}

const mcpServer = createMcpServer({
  version: APP_VERSION,
  stdioScriptPath: MCP_STDIO_SCRIPT_PATH,
  onStateChanged: (info) => {
    broadcastViewerMcpStatus(info);
  },
});

const pendingMobileMcpCalls = new Map(); // callId -> { resolve, reject, timer, ownerId }
const watchedMobileMcpSenders = new Set(); // webContents.id

function rejectPendingMobileMcpCalls(ownerId = null, reason = 'Android session disconnected') {
  for (const [callId, entry] of pendingMobileMcpCalls.entries()) {
    if (ownerId && entry.ownerId !== ownerId) continue;
    clearTimeout(entry.timer);
    pendingMobileMcpCalls.delete(callId);
    const err = new Error(reason);
    err.code = 'BRIDGE_DISCONNECTED';
    entry.reject(err);
  }
}

function broadcastMobileMcpStatus(info) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('airdesk:mobile-mcp-status', info);
  }
}

const mobileMcpServer = createMcpServer({
  version: APP_VERSION,
  preferredPort: DEFAULT_MOBILE_MCP_PORT,
  portStep: 2,
  serverName: 'airdesk-mobile',
  tools: MOBILE_MCP_TOOLS,
  imageTools: ['mobile_screenshot'],
  disconnectedCode: 'MOBILE_BRIDGE_OFFLINE',
  disconnectedMessage:
    'No Android device with Mobile MCP enabled is connected to this AirDesk Host. Connect your Android phone and enable Mobile MCP in Android settings.',
  stdioScriptPath: MCP_STDIO_SCRIPT_PATH,
  onStateChanged: (info) => {
    broadcastMobileMcpStatus(info);
  },
});

const agentExecutor = createAgentExecutor({
  getPolicy: getEffectiveAgentPolicy,
  userDataDir: app.getPath('userData'),
  auditLogger: agentAuditLogger,
  requestToolApproval: ({ confirmId, reqId, tool, target, targetTruncated, detail, risk, diffPreview, caller, timeoutMs, signal }) =>
    new Promise((resolve) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        resolve({ approved: false, code: 'CONFIRM_DENIED', reason: 'Host window unavailable' });
        return;
      }
      let settled = false;
      const finish = (decision) => {
        if (settled) return;
        settled = true;
        pendingAgentConfirmApprovals.delete(confirmId);
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {}
        }
        resolve(decision);
      };
      const onAbort = () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('airdesk:agent-confirm-dismiss', { confirmId });
        }
        finish({ approved: false, code: 'CONFIRM_CANCELLED', reason: 'Approval cancelled or timed out' });
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      pendingAgentConfirmApprovals.set(confirmId, { resolve: finish });
      try {
        if (!mainWindow.isVisible()) mainWindow.show();
        if (mainWindow.isMinimized()) mainWindow.restore();
        if (typeof mainWindow.flashFrame === 'function') mainWindow.flashFrame(true);
      } catch {}
      mainWindow.webContents.send('airdesk:agent-confirm-request', {
        confirmId,
        reqId,
        tool,
        target,
        targetTruncated: Boolean(targetTruncated),
        detail,
        risk: risk || null,
        diffPreview: diffPreview || null,
        caller,
        timeoutMs,
      });
    }),
  captureScreenshot: async ({ displayId = '', maxWidth = 1280, quality = 75, crop = null } = {}) => {
    try {
      const targetHeight = Math.round((maxWidth * 9) / 16);
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: maxWidth, height: targetHeight },
      });
      if (!sources || sources.length === 0) {
        const err = new Error('No screen source available (lock screen or headless)');
        err.code = 'SCREENSHOT_FAILED';
        throw err;
      }
      const picked =
        (displayId && sources.find((s) => s.id === displayId || String(s.display_id) === String(displayId))) ||
        sources[0];
      const fullSize = picked.thumbnail.getSize();
      const cropRect = crop ? normalizeScreenshotCrop(crop, fullSize.width, fullSize.height) : null;
      const outImg = cropRect && typeof picked.thumbnail.crop === 'function' ? picked.thumbnail.crop(cropRect) : picked.thumbnail;
      const jpegBuf = outImg.toJPEG(quality);
      const size = outImg.getSize();
      return {
        mimeType: 'image/jpeg',
        width: size.width,
        height: size.height,
        fullWidth: fullSize.width,
        fullHeight: fullSize.height,
        cropped: Boolean(cropRect),
        cropRect: cropRect || null,
        displayId: picked.id,
        bytes: jpegBuf.length,
        dataBase64: jpegBuf.toString('base64'),
      };
    } catch (err) {
      if (err && err.code) throw err;
      const wrapped = new Error('Failed to capture screenshot: ' + (err && err.message ? err.message : err));
      wrapped.code = 'SCREENSHOT_FAILED';
      throw wrapped;
    }
  },
  onStatusChanged: (st) => {
    if (tray && !tray.isDestroyed()) {
      const suffix =
        st.runningJobs > 0 || st.activeExecs > 0
          ? ` [AI 执行中: ${st.runningJobs} 后台 / ${st.activeExecs} 命令]`
          : st.mode !== 'off'
            ? ` [AI 通道: ${st.mode}]`
            : '';
      try {
        tray.setToolTip(`AirDesk 电脑端 v${APP_VERSION}${suffix}`);
      } catch {}
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:agent-status', st);
    }
  },
});

const viewerStore = createViewerStore({
  userDataDir: app.getPath('userData'),
  secretCodec,
});
const proxyTunHelper = createProxyTunHelper({
  userDataDir: app.getPath('userData'),
  appDataDir: app.getPath('appData'),
});
let viewerHotkeyCaptureActive = false;
let viewerPointerLockGameMode = false;
let activeCaptureWebContentsId = null;
let activeCaptureHwndStr = '0';

function getWindowHwndString(win) {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return '0';
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || !Buffer.isBuffer(buf)) return '0';
    if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
    if (buf.length >= 4) return String(buf.readUInt32LE(0));
  } catch {}
  return '0';
}

function getActiveCaptureWebContents() {
  if (activeCaptureWebContentsId === null) return null;
  const candidates = [viewerPopoutWindow, mainWindow];
  for (const w of candidates) {
    if (w && !w.isDestroyed() && w.webContents && w.webContents.id === activeCaptureWebContentsId) {
      return w.webContents;
    }
  }
  return null;
}

const viewerKbdHookManager = createViewerKbdHookManager({
  app,
  appRootDir: APP_ROOT_DIR,
  onHookEvent: (evt) => {
    if (!evt || typeof evt !== 'object') return;
    const wc = getActiveCaptureWebContents();
    if (evt.event === 'hotkey_emergency_exit') {
      setViewerHotkeyCaptureActive(false);
      if (wc && !wc.isDestroyed()) {
        wc.send('airdesk:viewer-captured-key', { type: 'escape', code: 'KeyF' });
      }
      return;
    }
    if (!wc || wc.isDestroyed()) return;
    if (evt.event === 'hotkey_toggle_exclusive') {
      wc.send('airdesk:viewer-captured-key', { type: 'toggle_exclusive_hotkey', code: 'KeyL' });
      return;
    }
    if (evt.event === 'game_escape_down') {
      wc.send('airdesk:viewer-captured-key', {
        type: 'game_escape_down',
        code: 'Escape',
        isAutoRepeat: Boolean(evt.repeat),
      });
      return;
    }
    if (evt.event === 'game_escape_up') {
      wc.send('airdesk:viewer-captured-key', {
        type: 'game_escape_up',
        code: 'Escape',
        isAutoRepeat: false,
      });
      return;
    }
    if (evt.event === 'key' && typeof evt.code === 'string' && evt.code) {
      wc.send('airdesk:viewer-captured-key', {
        type: evt.type === 'keyUp' ? 'keyUp' : 'keyDown',
        code: evt.code,
        isAutoRepeat: Boolean(evt.repeat),
      });
    }
  },
  log: (msg) => {
    try {
      console.warn(msg);
    } catch {}
  },
});

const lanServerManager = createLanServerManager({
  appVersion: APP_VERSION,
  trustStore,
  getMainWindow: () => mainWindow,
  getHasActiveSession: () => hasActiveSession,
  getAuthoritativeControl: () => authoritativeControlEnabled,
  isFileTransferAllowed: () => sessionCapabilities.isFileTransferAllowed(),
  getAirDeskDownloadsDir,
  sanitizeFileName,
  allocateUniqueFilePath,
  maxFileTransferBytes: MAX_FILE_TRANSFER_BYTES,
  buildEmbeddedMobileClientHtml,
  getMachNativeDiagnostics: () =>
    machNativeManager
      ? Object.assign({}, machNativeManager.getDiagnostics(), {
          timeline: encoderDiagnostics.getMachTimeline(),
        })
      : null,
  onWakeHostForReconnect: () => wakeHostForReconnect(),
});

function dispatchHotkeyAction(action, extra) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('airdesk:hotkey-action', Object.assign({ action }, extra || {}));
  }
}

// A client presented a still-valid trusted token but the host has no room yet
// (typically right after a restart). Ask the renderer to start hosting so the
// waiting client can attach without re-entering a pairing code.
// Set once if the window is not ready yet, consumed by the single
// did-finish-load listener installed in createWindow().
let pendingWakeHostOnLoad = false;

function wakeHostForReconnect() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingWakeHostOnLoad = true;
    return;
  }
  try {
    // Do not bind a listener here: createWindow() already installs one that
    // consumes pendingWakeHostOnLoad, and binding per call would stack handlers
    // when several clients reconnect during startup.
    if (mainWindow.webContents.isLoading()) {
      pendingWakeHostOnLoad = true;
      return;
    }
    mainWindow.webContents.send('airdesk:wake-host-for-reconnect');
  } catch {}
}

function triggerEmergencyStop(reason) {
  authoritativeControlEnabled = false;
  if (typeof machNativeManager !== 'undefined' && machNativeManager) {
    machNativeManager.stopSession(reason || 'emergency_stop_hotkey');
  }
  privacyCurtain.disable(reason || 'emergency_stop_hotkey');
  displayModeManager.onEmergencyStop().catch(() => {});
  sessionCapabilities.reset();
  agentExecutor.killAll(reason || 'emergency_stop_hotkey');
  for (const ctrl of activeAgentAbortControllers.values()) {
    try {
      ctrl.abort();
    } catch {}
  }
  activeAgentAbortControllers.clear();
  virtualAudioManager.restoreVirtualAudioOutput().catch(() => {});
  abortAllActiveFileReceives();
  lanServerManager.revokeAllTrustedTokens();
  helperManager.releaseAllInputs(reason || 'emergency_stop_hotkey');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('airdesk:emergency-stop');
  }
}

function toggleAuthoritativeControlFromHotkey() {
  if (!hasActiveSession) {
    authoritativeControlEnabled = false;
    dispatchHotkeyAction('toggle-control-blocked', {
      reason: '当前尚未建立手机连接，Ctrl+Alt+L 切权仅在活跃会话期间生效',
    });
    return;
  }
  authoritativeControlEnabled = !authoritativeControlEnabled;
  if (!authoritativeControlEnabled) {
    privacyCurtain.disable('hotkey_switched_to_view_only');
    abortAllActiveFileReceives();
    helperManager.releaseAllInputs('hotkey_switched_to_view_only');
  }
  lanServerManager.updateActiveTrustedTokenMode(
    authoritativeControlEnabled ? 'full_control' : 'view_only'
  );
  dispatchHotkeyAction('toggle-control', { controlEnabled: authoritativeControlEnabled });
}

function syncHostGlobalShortcuts() {
  try {
    globalShortcut.unregisterAll();
    if (!isQuitting && !viewerHotkeyCaptureActive && !viewerPointerLockGameMode) {
      registerGlobalShortcuts();
    }
  } catch {}
}

function setViewerHotkeyCaptureActive(next, senderMeta = null) {
  let wantCapture = false;
  let wantGameMode = false;
  if (next && typeof next === 'object') {
    wantCapture = Boolean(next.active);
    wantGameMode = Boolean(next.pointerLockGameMode);
  } else {
    wantCapture = Boolean(next);
    wantGameMode = false;
  }
  // B4-7: Multi-window hotkey capture isolation — a non-owning window must never turn off another window's capture.
  if (
    !wantCapture &&
    !wantGameMode &&
    senderMeta &&
    typeof senderMeta.webContentsId === 'number' &&
    activeCaptureWebContentsId !== null &&
    senderMeta.webContentsId !== activeCaptureWebContentsId
  ) {
    return;
  }
  const nextWcId =
    wantCapture || wantGameMode
      ? senderMeta && typeof senderMeta.webContentsId === 'number'
        ? senderMeta.webContentsId
        : activeCaptureWebContentsId
      : null;
  const nextHwndStr =
    wantCapture || wantGameMode
      ? senderMeta && typeof senderMeta.hwndStr === 'string' && senderMeta.hwndStr
        ? senderMeta.hwndStr
        : activeCaptureHwndStr
      : '0';
  const changed =
    viewerHotkeyCaptureActive !== wantCapture ||
    viewerPointerLockGameMode !== wantGameMode ||
    activeCaptureWebContentsId !== nextWcId ||
    activeCaptureHwndStr !== nextHwndStr;
  if (!changed) return;
  viewerHotkeyCaptureActive = wantCapture;
  viewerPointerLockGameMode = wantGameMode;
  activeCaptureWebContentsId = nextWcId;
  activeCaptureHwndStr = nextHwndStr;
  syncHostGlobalShortcuts();
  viewerKbdHookManager.setExclusiveState({
    enabled: viewerPointerLockGameMode,
    hwndStr: activeCaptureHwndStr,
  });
}

function registerGlobalShortcuts() {
  const definitions = [
    {
      accelerator: 'CommandOrControl+Alt+S',
      label: 'Ctrl+Alt+S',
      desc: '一键启动 / 停止屏幕串流与配对',
      handler: () => dispatchHotkeyAction('toggle-stream'),
    },
    {
      accelerator: 'CommandOrControl+Alt+M',
      label: 'Ctrl+Alt+M',
      desc: '多显示器循环切换当前共享屏幕',
      handler: () => dispatchHotkeyAction('cycle-display'),
    },
    {
      accelerator: 'CommandOrControl+Alt+L',
      label: 'Ctrl+Alt+L',
      desc: '一键切换「允许操控 / 仅观看（只读）」',
      handler: () => toggleAuthoritativeControlFromHotkey(),
    },
    {
      accelerator: 'CommandOrControl+Alt+Y',
      label: 'Ctrl+Alt+Y',
      desc: '收到连接请求时快速批准（允许操控）',
      handler: () => dispatchHotkeyAction('approve-full'),
    },
    {
      accelerator: 'CommandOrControl+Alt+N',
      label: 'Ctrl+Alt+N',
      desc: '收到连接请求时快速拒绝',
      handler: () => dispatchHotkeyAction('reject-request'),
    },
    {
      accelerator: 'CommandOrControl+Alt+Escape',
      label: 'Ctrl+Alt+Esc',
      desc: '物理急停（立刻断权 + 释放所有按键）',
      handler: () => triggerEmergencyStop('emergency_stop_hotkey'),
    },
  ];

  registeredShortcuts = definitions.map((def) => {
    const isSessionOnly = def.accelerator !== 'CommandOrControl+Alt+S';
    if (isSessionOnly && !hasActiveSession) {
      return { label: def.label, desc: def.desc, active: false };
    }
    let ok = false;
    try {
      ok = globalShortcut.register(def.accelerator, def.handler);
    } catch {
      ok = false;
    }
    return { label: def.label, desc: def.desc, active: ok };
  });
}

function createTray() {
  if (tray) return;
  try {
    const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
    tray = new Tray(icon);
    tray.setToolTip('AirDesk Desktop Host (托盘常驻 · 全局快捷键已就绪)');
    const menu = Menu.buildFromTemplate([
      {
        label: '显示 AirDesk 控制台',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
          } else {
            createWindow(false);
          }
        },
      },
      { type: 'separator' },
      {
        label: '启动 / 停止串流 (Ctrl+Alt+S)',
        click: () => dispatchHotkeyAction('toggle-stream'),
      },
      {
        label: '切换共享显示器 (Ctrl+Alt+M)',
        click: () => dispatchHotkeyAction('cycle-display'),
      },
      {
        label: '切换操控 / 只读模式 (Ctrl+Alt+L)',
        click: () => toggleAuthoritativeControlFromHotkey(),
      },
      {
        label: '物理急停并释放按键 (Ctrl+Alt+Esc)',
        click: () => triggerEmergencyStop('tray_emergency_stop'),
      },
      { type: 'separator' },
      {
        label: '退出 AirDesk Host',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      } else {
        createWindow(false);
      }
    });
  } catch {
    // Tray icon optional on headless systems
  }
}

function applyLoginItemSetting(enabled) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return { ok: false, supported: false };
  }
  try {
    const opts = app.isPackaged
      ? { openAtLogin: Boolean(enabled), args: ['--autostart'] }
      : {
          openAtLogin: Boolean(enabled),
          path: process.execPath,
          args: [path.resolve(APP_ROOT_DIR), '--autostart'],
        };
    app.setLoginItemSettings(opts);
    return { ok: true, supported: true };
  } catch (err) {
    return { ok: false, supported: false, error: err && err.message ? err.message : String(err) };
  }
}

function attachViewerHotkeyCapture(win) {
  if (!win || win.isDestroyed()) return;
  win.on('app-command', (e, cmd) => {
    if (cmd === 'browser-backward' || cmd === 'browser-forward') {
      e.preventDefault();
    }
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' && input.type !== 'keyUp') return;
    const code = String(input.code || '');
    if (!code) return;
    // Local multi-monitor quick switch family: Ctrl+Alt+Shift+0..9 (fullscreen & windowed)
    if (input.control && input.alt && input.shift && !input.meta) {
      const dm = /^(?:Digit|Numpad)([0-9])$/.exec(code);
      if (dm) {
        if (input.type === 'keyDown' && !win.isDestroyed()) {
          const d = Number(dm[1]);
          win.webContents.send('airdesk:viewer-captured-key', {
            type: 'display_switch_hotkey',
            targetIndex: d === 0 ? -1 : d - 1,
            digit: d,
            code,
          });
        }
        event.preventDefault();
        return;
      }
    }
    if (!viewerHotkeyCaptureActive && !viewerPointerLockGameMode) return;
    // Safety escape hatch: Ctrl+Alt+Shift+F always exits capture & fullscreen
    if (input.control && input.alt && input.shift && code === 'KeyF') {
      if (input.type === 'keyDown') {
        setViewerHotkeyCaptureActive(false);
        if (!win.isDestroyed()) {
          win.webContents.send('airdesk:viewer-captured-key', {
            type: 'escape',
            code,
          });
        }
      }
      event.preventDefault();
      return;
    }
    // Always pass Ctrl+Alt+Shift+L through to renderer keydown so requestPointerLock keeps a valid user gesture
    if (input.control && input.alt && input.shift && !input.meta && code === 'KeyL') {
      return;
    }
    // Pointer Lock Game Mode: intercept unmodified Escape BEFORE Chromium ExclusiveAccessManager
    // so short-tap Esc opens the remote game menu and 3.333s long-press exits Pointer Lock cleanly.
    // On keyUp, always emit game_escape_up even if a modifier was pressed mid-hold (prevents ghost exit).
    if ((viewerPointerLockGameMode || viewerHotkeyCaptureActive) && code === 'Escape') {
      const unmodified = !input.control && !input.alt && !input.shift && !input.meta;
      if (input.type === 'keyDown' && unmodified) {
        event.preventDefault();
        if (!win.isDestroyed()) {
          win.webContents.send('airdesk:viewer-captured-key', {
            type: 'game_escape_down',
            code: 'Escape',
            isAutoRepeat: Boolean(input.isAutoRepeat),
          });
        }
        return;
      }
      if (input.type === 'keyUp') {
        if (!win.isDestroyed()) {
          win.webContents.send('airdesk:viewer-captured-key', {
            type: 'game_escape_up',
            code: 'Escape',
            isAutoRepeat: false,
          });
        }
        if (unmodified) {
          event.preventDefault();
          return;
        }
      }
    }
    const shouldIntercept =
      input.meta ||
      code === 'MetaLeft' ||
      code === 'MetaRight' ||
      code === 'F11' ||
      (viewerPointerLockGameMode &&
        (code === 'F5' || code === 'F12' || code === 'AltLeft' || code === 'AltRight')) ||
      (input.alt &&
        (viewerPointerLockGameMode ||
          code === 'Tab' ||
          code === 'F4' ||
          code === 'Escape' ||
          code === 'Space' ||
          code === 'Enter')) ||
      (input.control &&
        (code === 'KeyW' ||
          code === 'KeyR' ||
          code === 'KeyT' ||
          code === 'Tab' ||
          code === 'Equal' ||
          code === 'Minus' ||
          code === 'Digit0' ||
          (input.shift && (code === 'KeyI' || code === 'Escape'))));
    if (!shouldIntercept) return;
    event.preventDefault();
    if (!win.isDestroyed()) {
      win.webContents.send('airdesk:viewer-captured-key', {
        type: input.type,
        code,
        isAutoRepeat: Boolean(input.isAutoRepeat),
      });
    }
  });

  const winWcId = win.webContents.id;
  win.on('blur', () => {
    if (winWcId === activeCaptureWebContentsId) {
      setViewerHotkeyCaptureActive(false);
    }
  });
  win.on('leave-full-screen', () => {
    if (!viewerPointerLockGameMode && winWcId === activeCaptureWebContentsId) {
      setViewerHotkeyCaptureActive(false);
    }
  });
}

function openOrFocusViewerPopoutWindow(connectSpec) {
  const safeSpec = connectSpec && typeof connectSpec === 'object' ? connectSpec : {};
  const label = safeSpec.label || safeSpec.ip || safeSpec.hostId || '';
  const winTitle = label ? `AirDesk 远程桌面 · ${label}` : 'AirDesk 远程桌面';

  if (viewerPopoutWindow && !viewerPopoutWindow.isDestroyed()) {
    viewerPopoutWindow.setTitle(winTitle);
    if (viewerPopoutWindow.isMinimized()) viewerPopoutWindow.restore();
    viewerPopoutWindow.show();
    viewerPopoutWindow.focus();
    viewerPopoutWindow.webContents.send('airdesk:viewer-popout-connect', safeSpec);
    return { ok: true, reused: true };
  }

  viewerPopoutWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    show: true,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    title: winTitle,
    webPreferences: {
      preload: path.join(__dirname, 'preload-viewer.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (process.platform !== 'darwin') {
    viewerPopoutWindow.setMenu(null);
  }
  viewerPopoutWindow.setMenuBarVisibility(false);

  viewerPopoutWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== EXPECTED_VIEWER_POPOUT_URL) e.preventDefault();
  });
  viewerPopoutWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  attachViewerHotkeyCapture(viewerPopoutWindow);

  const targetWin = viewerPopoutWindow;
  const popoutWebContentsId = targetWin.webContents.id;
  targetWin.webContents.once('did-finish-load', () => {
    if (!targetWin.isDestroyed()) {
      targetWin.webContents.send('airdesk:viewer-popout-connect', safeSpec);
    }
  });
  targetWin.on('closed', () => {
    if (popoutWebContentsId === activeCaptureWebContentsId) {
      setViewerHotkeyCaptureActive(false);
    }
    if (viewerPopoutWindow === targetWin) {
      viewerPopoutWindow = null;
    }
  });

  targetWin.loadFile(path.join(APP_ROOT_DIR, 'renderer', 'index.html'), {
    query: { viewerPopout: '1' },
  });
  return { ok: true, reused: false };
}

function createWindow(startHidden = false) {
  // P1-16: Idempotent guard prevents macOS activate race from creating duplicate mainWindows.
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!startHidden) {
      mainWindow.show();
      mainWindow.focus();
    }
    return mainWindow;
  }
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 920,
    minHeight: 640,
    show: !startHidden,
    backgroundColor: '#0D0E10',
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: '#0D0E10',
            symbolColor: '#9A9DA6',
            height: 34,
          },
        }
      : process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 14, y: 12 },
        }
      : {}),
    autoHideMenuBar: true,
    title: 'AirDesk Desktop Host',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
    },
  });
  mainWindow = win;
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    win.setMenu(null);
  }
  win.setMenuBarVisibility(false);

  win.webContents.on('will-navigate', (e, url) => {
    if (url !== EXPECTED_RENDERER_URL) e.preventDefault();
  });

  attachViewerHotkeyCapture(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Minimize to tray instead of killing active streams when closing window
  win.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  win.loadFile(path.join(APP_ROOT_DIR, 'renderer', 'index.html'));

  // A wake request can arrive before the window exists (the signaling server
  // starts first). Consume it once the page is actually ready to receive IPC.
  win.webContents.once('did-finish-load', () => {
    if (!pendingWakeHostOnLoad) return;
    pendingWakeHostOnLoad = false;
    if (!win.isDestroyed()) {
      win.webContents.send('airdesk:wake-host-for-reconnect');
    }
  });
  return win;
}

function syncBackgroundThrottling() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const keepAwake = Boolean(hasActiveSession || isHostingActive);
    mainWindow.webContents.setBackgroundThrottling(!keepAwake);
  }
}

function startHeartbeatWatchdog() {
  if (heartbeatWatchdogTimer) return;
  heartbeatWatchdogTimer = setInterval(() => {
    if (
      authoritativeControlEnabled &&
      lastHeartbeatAt > 0 &&
      Date.now() - lastHeartbeatAt > 3000 &&
      (activePressedKeys.size > 0 || activePressedMouseButtons.size > 0)
    ) {
      helperManager.releaseAllInputs('heartbeat_timeout');
    }
  }, 1000);
}

function stopHeartbeatWatchdog() {
  if (heartbeatWatchdogTimer) {
    clearInterval(heartbeatWatchdogTimer);
    heartbeatWatchdogTimer = null;
  }
}

function startPowerSaveBlockerIfNeeded() {
  if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
    powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
  }
}

function stopPowerSaveBlockerIfActive() {
  if (powerBlockerId !== null) {
    try {
      if (powerSaveBlocker.isStarted(powerBlockerId)) {
        powerSaveBlocker.stop(powerBlockerId);
      }
    } catch {}
    powerBlockerId = null;
  }
}

function clearPriorityReboostTimer() {
  if (priorityReboostTimer !== null) {
    clearTimeout(priorityReboostTimer);
    priorityReboostTimer = null;
  }
}

function syncStreamingProcessPriority(active) {
  if (!active) clearPriorityReboostTimer();
  processPriorityManager.sync(Boolean(active));
}

app.whenReady().then(async () => {
  activeDisplayId = String(screen.getPrimaryDisplay().id);
  if (
    process.platform === 'darwin' &&
    session &&
    session.defaultSession &&
    typeof session.defaultSession.setDisplayMediaRequestHandler === 'function'
  ) {
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1, height: 1 },
        });
        const target =
          sources.find((s) => String(s.display_id || '') === String(activeDisplayId || '')) ||
          sources[0] ||
          null;
        if (!target) {
          callback({});
          return;
        }
        // Experimental macOS 14.2+ system audio loopback; renderer strictly checks readyState === 'live'.
        callback({ video: target, audio: 'loopback' });
      } catch {
        callback({});
      }
    });
  }
  mainLoopWatchdog.start();
  const svcStatus = await helperManager.getElevatedServiceStatusAsync();
  const pipeOk = svcStatus.running ? await helperManager.connectElevatedPipe(1200) : false;
  if (!pipeOk) {
    helperManager.spawnNativeHelper();
  }

  // Start built-in local LAN/Hotspot signaling server automatically (non-fatal if port busy)
  try {
    await lanServerManager.startLocalSignalingServer(lanServerManager.getLocalSignalingPort());
  } catch (err) {
    console.warn('[AirDesk Local Signaling] Failed to auto-start:', err.message);
  }

  const hostSettings = trustStore.getHostSettings();
  let macOpenedAtLogin = false;
  if (process.platform === 'darwin') {
    try {
      macOpenedAtLogin = Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
    } catch {}
  }
  const isAutoStartLaunch =
    process.argv.includes('--autostart') || process.argv.includes('--hidden') || macOpenedAtLogin;
  const startMinimizedToTray = isAutoStartLaunch && Boolean(hostSettings.autoHostOnStartup);
  createWindow(startMinimizedToTray);
  createTray();
  if (startMinimizedToTray && !tray && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
  }
  registerGlobalShortcuts();

  // P1-16: Register activate AFTER initial window creation so Dock click during
  // startup awaits cannot race and spawn a duplicate untrusted BrowserWindow.
  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow(false);
    }
  });

  // Monitor display hot-plug events and push updated list to renderer
  const notifyDisplaysChanged = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:displays-changed', inputRouter.getAllDisplayDescriptors());
    }
  };
  screen.on('display-added', notifyDisplaysChanged);
  screen.on('display-removed', notifyDisplaysChanged);
  screen.on('display-metrics-changed', notifyDisplaysChanged);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !tray) {
    isQuitting = true;
    app.quit();
  }
});

app.on('child-process-gone', (_event, details) => {
  // Electron's child-process-gone details does not carry a PID; prune exited entries via getAppMetrics().
  processPriorityManager.pruneExitedChildren();
  if (hasActiveSession && details && (details.type === 'GPU' || details.type === 'Tab')) {
    clearPriorityReboostTimer();
    priorityReboostTimer = setTimeout(() => {
      priorityReboostTimer = null;
      if (hasActiveSession && !isQuitting) {
        syncStreamingProcessPriority(true);
      }
    }, 1000);
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  viewerKbdHookManager.stop();
});

app.on('will-quit', () => {
  if (typeof machNativeManager !== 'undefined' && machNativeManager) {
    machNativeManager.stopSession('app_quit');
  }
  privacyCurtain.disable('app_quit');
  displayModeManager.onAppQuit();
  stopHeartbeatWatchdog();
  inputRouter.clearCursorSyncTimer();
  agentExecutor.killAll('app_quit');
  for (const ctrl of activeAgentAbortControllers.values()) {
    try {
      ctrl.abort();
    } catch {}
  }
  activeAgentAbortControllers.clear();
  rejectPendingViewerMcpCalls(null, 'AirDesk is quitting');
  mcpServer.stop().catch(() => {});
  rejectPendingMobileMcpCalls(null, 'AirDesk is quitting');
  mobileMcpServer.stop().catch(() => {});
  helperManager.sendToHelper({ t: 'sys:session_state', active: false });
  helperManager.sendToHelper({ t: 'sys:fast_win_anim', enabled: false });
  virtualAudioManager.restoreVirtualAudioOutput().catch(() => {});
  abortAllActiveFileReceives();
  helperManager.releaseAllInputs('app_quit');
  lanServerManager.stopLocalSignalingServer();
  managedRelay.stop().catch(() => {});
  globalShortcut.unregisterAll();
  stopPowerSaveBlockerIfActive();
  syncStreamingProcessPriority(false);
  helperManager.shutdown();
  mainLoopWatchdog.stop();
});

// --- High-Frequency One-Way Pointer Channel (Zero Promise Allocation Churn at 60-120Hz) ---
ipcMain.on('airdesk:pointer-fast', (event, msg) => {
  mainLoopWatchdog.traceSync('airdesk:pointer-fast', () => {
    try {
      validateIpcSender(event);
      if (msg && (msg.t === 'm:rel' || msg.t === 'm:abs' || msg.t === 'm:whl')) {
        inputRouter.handleValidatedInput(msg);
      }
    } catch {
      // Drop unauthorized frame events silently
    }
  });
});

let lastMacAccessibilityTrusted = null;
function getMacPermissionsSnapshot() {
  if (process.platform !== 'darwin' || !systemPreferences) {
    return { supported: false, screen: 'granted', accessibility: true };
  }
  let screenStatus = 'unknown';
  let accessibility = false;
  try {
    if (typeof systemPreferences.getMediaAccessStatus === 'function') {
      screenStatus = String(systemPreferences.getMediaAccessStatus('screen') || 'unknown');
    }
  } catch {}
  try {
    if (typeof systemPreferences.isTrustedAccessibilityClient === 'function') {
      accessibility = Boolean(systemPreferences.isTrustedAccessibilityClient(false));
    }
  } catch {}
  return { supported: true, screen: screenStatus, accessibility };
}

// --- Reliable Request/Response Control Channels ---
ipcMain.handle('airdesk:get-system-info', async (event) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceAsync('airdesk:get-system-info', async () => {
    const [elevatedService, virtualAudio, firewall] = await Promise.all([
      helperManager.getElevatedServiceStatusAsync(),
      virtualAudioManager.queryVirtualAudioInfo(),
      lanServerManager.checkFirewallRule(lanServerManager.getLocalSignalingPort()),
    ]);
    const macPermissions = getMacPermissionsSnapshot();
    lastMacAccessibilityTrusted = macPermissions.accessibility;
    return {
      appVersion: APP_VERSION,
      hostname: os.hostname(),
      platform: process.platform,
      interfaces: lanServerManager.getLocalNetworkInterfaces(),
      displays: inputRouter.getAllDisplayDescriptors(),
      helperReady: helperManager.isHelperReady(),
      elevatedService,
      secureDesktopActive: helperManager.getLastSecureDesktopActive(),
      virtualAudio,
      defaultSignalingUrl: process.env.AIRDESK_SIGNALING_URL || '',
      localSignaling: lanServerManager.getLocalSignalingInfo(),
      firewall,
      shortcuts: registeredShortcuts,
      controlEnabled: authoritativeControlEnabled,
      hostIdentity: trustStore.getOrCreateHostIdentity(),
      hostSettings: trustStore.getHostSettings(),
      unattendedPasswordStatus: trustStore.getUnattendedPasswordStatus(),
      macPermissions,
    };
  });
});

ipcMain.handle('airdesk:get-mac-permissions', (event) => {
  validateIpcSender(event, 'host');
  const snapshot = getMacPermissionsSnapshot();
  if (snapshot.supported && snapshot.accessibility) {
    if (lastMacAccessibilityTrusted === false) {
      // Accessibility transitioned false -> true: restart mac-input-helper so CGEventTap activates
      helperManager.restartHelper();
    } else {
      helperManager.sendToHelper({ t: 'sys:check_permission' });
    }
  }
  lastMacAccessibilityTrusted = snapshot.accessibility;
  return snapshot;
});

ipcMain.handle('airdesk:open-mac-privacy-settings', async (event, pane) => {
  validateIpcSender(event, 'host');
  if (process.platform !== 'darwin') return { ok: false, unsupported: true };
  const targetUrl =
    pane === 'accessibility'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
      : 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
  try {
    await shell.openExternal(targetUrl);
    return { ok: true, pane: pane === 'accessibility' ? 'accessibility' : 'screen' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('airdesk:restart-input-helper', (event) => {
  validateIpcSender(event, 'host');
  const res = helperManager.restartHelper();
  const snapshot = getMacPermissionsSnapshot();
  lastMacAccessibilityTrusted = snapshot.accessibility;
  return { ...res, macPermissions: snapshot };
});

const machNativeManager = createMachNativeManager({
  app,
  getMainWindow: () => mainWindow,
  MessageChannelMain,
});

ipcMain.handle('airdesk:mach-native-probe', (event, opts) => {
  validateIpcSender(event, 'host');
  return machNativeManager.probeCapabilities(opts && typeof opts === 'object' ? opts : {});
});

ipcMain.handle('airdesk:mach-native-start', (event, opts) => {
  validateIpcSender(event, 'host');
  const nextOpts = opts && typeof opts === 'object' ? Object.assign({}, opts) : {};
  if (nextOpts.displayId && typeof resolvePhysicalDisplayBounds === 'function') {
    const physBounds = resolvePhysicalDisplayBounds(String(nextOpts.displayId));
    if (physBounds && physBounds.width > 0 && physBounds.height > 0) {
      nextOpts.displayBounds = physBounds;
    }
  }
  return machNativeManager.startSession(nextOpts);
});

ipcMain.handle('airdesk:mach-native-stop', (event, payload) => {
  validateIpcSender(event, 'host');
  if (payload && typeof payload === 'object') {
    const reason = typeof payload.reason === 'string' ? payload.reason : 'stopped';
    const rawExpectedGen = payload.expectedGen;
    const expectedGen =
      rawExpectedGen !== undefined &&
      rawExpectedGen !== null &&
      rawExpectedGen !== '' &&
      Number.isSafeInteger(Number(rawExpectedGen))
        ? Number(rawExpectedGen)
        : null;
    return machNativeManager.stopSession(reason, expectedGen !== null ? { expectedGen } : {});
  }
  return machNativeManager.stopSession(typeof payload === 'string' ? payload : 'stopped');
});

ipcMain.handle('airdesk:mach-native-reconfigure', (event, opts) => {
  validateIpcSender(event, 'host');
  return machNativeManager.reconfigure(opts && typeof opts === 'object' ? opts : {});
});

ipcMain.handle('airdesk:mach-native-idr', (event, reason) => {
  validateIpcSender(event, 'host');
  return machNativeManager.requestIdr(typeof reason === 'string' ? reason : 'pli');
});

ipcMain.handle('airdesk:get-elevated-service-status', async (event) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceAsync('airdesk:get-elevated-service-status', async () => {
    const st = await helperManager.getElevatedServiceStatusAsync();
    if (st.running && !st.pipeConnected) {
      await helperManager.connectElevatedPipe(1000);
      return helperManager.getElevatedServiceStatusAsync();
    }
    return st;
  });
});

ipcMain.handle('airdesk:get-virtual-audio-info', async (event) => {
  validateIpcSender(event);
  return virtualAudioManager.queryVirtualAudioInfo();
});

ipcMain.handle('airdesk:set-virtual-audio-route', async (event, opts) => {
  validateIpcSender(event);
  const enable = Boolean(opts && typeof opts === 'object' && opts.enable);
  const deviceId = opts && typeof opts === 'object' && typeof opts.deviceId === 'string' ? opts.deviceId : '';
  return mainLoopWatchdog.traceAsync('airdesk:set-virtual-audio-route', () =>
    virtualAudioManager.setVirtualAudioRoute(enable, deviceId)
  );
});

ipcMain.handle('airdesk:install-elevated-service', async (event) => {
  validateIpcSender(event);
  return helperManager.installElevatedService();
});

ipcMain.handle('airdesk:uninstall-elevated-service', (event) => {
  validateIpcSender(event);
  return helperManager.uninstallElevatedService();
});

ipcMain.handle('airdesk:check-firewall', async (event) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceAsync('airdesk:check-firewall', () =>
    lanServerManager.checkFirewallRule(lanServerManager.getLocalSignalingPort())
  );
});

ipcMain.handle('airdesk:ensure-firewall-rule', async (event) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceAsync('airdesk:ensure-firewall-rule', () =>
    lanServerManager.ensureFirewallRule(lanServerManager.getLocalSignalingPort())
  );
});

ipcMain.handle('airdesk:usb-direct-setup', async (event, opts) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceAsync('airdesk:usb-direct-setup', () =>
    lanServerManager.setupUsbDirectConnection(
      lanServerManager.getLocalSignalingPort(),
      Boolean(opts && typeof opts === 'object' && opts.openTetherSettings)
    )
  );
});

ipcMain.handle('airdesk:start-local-signaling', async (event, port) => {
  validateIpcSender(event);
  const targetPort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 47820;
  return lanServerManager.startLocalSignalingServer(targetPort);
});

ipcMain.handle('airdesk:stop-local-signaling', (event) => {
  validateIpcSender(event);
  return lanServerManager.stopLocalSignalingServer();
});

ipcMain.handle('airdesk:get-trusted-devices', (event) => {
  validateIpcSender(event);
  return lanServerManager.listTrustedDevices();
});

ipcMain.handle('airdesk:revoke-trusted-device', (event, tokenIdOrAll) => {
  validateIpcSender(event);
  if (tokenIdOrAll === '*') {
    lanServerManager.revokeAllTrustedTokens();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:trusted-token-revoked', { all: true });
    }
  } else if (typeof tokenIdOrAll === 'string' && tokenIdOrAll.length >= 6) {
    lanServerManager.revokeTrustedToken(tokenIdOrAll);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:trusted-token-revoked', { tokenPrefix: tokenIdOrAll });
    }
  }
  return lanServerManager.listTrustedDevices();
});

ipcMain.handle('airdesk:get-host-settings', (event) => {
  validateIpcSender(event);
  return trustStore.getHostSettings();
});

ipcMain.handle('airdesk:update-host-settings', (event, patch) => {
  validateIpcSender(event);
  const safePatch = patch && typeof patch === 'object' ? patch : {};
  const next = trustStore.updateHostSettings(safePatch);
  if (next.agentBridgeMode !== 'full' && next.agentBridgeMode !== 'confirm') {
    agentExecutor.killAll('policy_downgraded');
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'allowRemotePrivacyCurtain')) {
    privacyCurtain.notifyPolicyChanged();
  }
  if (
    Object.prototype.hasOwnProperty.call(safePatch, 'allowRemoteLock') ||
    Object.prototype.hasOwnProperty.call(safePatch, 'allowRemotePower')
  ) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('airdesk:power-policy-changed', remotePowerManager.getPolicyState());
    }
  }
  let loginItemResult = null;
  if (Object.prototype.hasOwnProperty.call(safePatch, 'autoStartOnBoot')) {
    loginItemResult = applyLoginItemSetting(next.autoStartOnBoot);
  }
  return { settings: next, loginItemResult };
});

ipcMain.handle('airdesk:issue-relay-trusted-token', (event, opts) => {
  validateIpcSender(event);
  const safe = opts && typeof opts === 'object' ? opts : {};
  const issued = trustStore.issueToken({
    mode: safe.mode === 'full_control' ? 'full_control' : 'view_only',
    deviceLabel: typeof safe.deviceLabel === 'string' ? safe.deviceLabel : '远程移动设备',
    platformHint: typeof safe.platformHint === 'string' ? safe.platformHint : 'Mobile',
    ipMasked: typeof safe.ipMasked === 'string' ? safe.ipMasked : 'WAN',
    source: 'relay',
  });
  return {
    sessionToken: issued.sessionToken,
    expiresAt: issued.record.expiresAt,
    macAddress: pickPrimaryPhysicalMac(),
  };
});

ipcMain.handle('airdesk:verify-relay-trusted-token', (event, opts) => {
  validateIpcSender(event);
  const safe = opts && typeof opts === 'object' ? opts : {};
  const res = trustStore.verifyAndTouchToken(typeof safe.sessionToken === 'string' ? safe.sessionToken : '', {
    ipMasked: typeof safe.ipMasked === 'string' ? safe.ipMasked : undefined,
    deviceLabel: typeof safe.deviceLabel === 'string' ? safe.deviceLabel : undefined,
    platformHint: typeof safe.platformHint === 'string' ? safe.platformHint : undefined,
  });
  if (res && res.ok) {
    return { ...res, macAddress: pickPrimaryPhysicalMac() };
  }
  return res;
});

ipcMain.handle('airdesk:update-relay-token-mode', (event, opts) => {
  validateIpcSender(event);
  const safe = opts && typeof opts === 'object' ? opts : {};
  return trustStore.updateTokenMode(
    typeof safe.sessionToken === 'string' ? safe.sessionToken : '',
    safe.mode
  );
});

ipcMain.handle('airdesk:get-unattended-password-status', (event) => {
  validateIpcSender(event);
  return trustStore.getUnattendedPasswordStatus();
});

ipcMain.handle('airdesk:set-unattended-password', (event, password) => {
  validateIpcSender(event);
  return trustStore.setUnattendedPassword(typeof password === 'string' ? password : '');
});

ipcMain.handle('airdesk:clear-unattended-password', (event) => {
  validateIpcSender(event);
  return trustStore.clearUnattendedPassword();
});

ipcMain.handle('airdesk:create-password-challenge', (event, opts) => {
  validateIpcSender(event);
  const safe = opts && typeof opts === 'object' ? opts : {};
  return trustStore.createPasswordChallenge({
    challengeId: typeof safe.challengeId === 'string' ? safe.challengeId : '',
    clientIp: typeof safe.ipMasked === 'string' ? safe.ipMasked : (typeof safe.clientIp === 'string' ? safe.clientIp : ''),
  });
});

ipcMain.handle('airdesk:verify-password-challenge', (event, opts) => {
  validateIpcSender(event);
  const safe = opts && typeof opts === 'object' ? opts : {};
  const res = trustStore.verifyPasswordChallenge({
    challengeId: typeof safe.challengeId === 'string' ? safe.challengeId : '',
    proof: typeof safe.proof === 'string' ? safe.proof : '',
    deviceLabel: typeof safe.deviceLabel === 'string' ? safe.deviceLabel : '远程移动设备',
    platformHint: typeof safe.platformHint === 'string' ? safe.platformHint : 'Mobile',
    ipMasked: typeof safe.ipMasked === 'string' ? safe.ipMasked : 'WAN',
  });
  if (res && res.ok) {
    return { ...res, macAddress: pickPrimaryPhysicalMac() };
  }
  return res;
});

ipcMain.handle('airdesk:generate-qr', async (event, text) => {
  validateIpcSender(event);
  if (typeof text !== 'string' || text.length === 0 || text.length > 512) {
    return { dataUrl: '' };
  }
  const dataUrl = await QRCode.toDataURL(text, {
    width: 196,
    margin: 2,
    color: { dark: '#0B0F14', light: '#FFFFFF' },
  });
  return { dataUrl };
});

ipcMain.handle('airdesk:get-screen-sources', async (event) => {
  validateIpcSender(event);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 0, height: 0 },
  });
  const allDisplays = screen.getAllDisplays();
  return sources.map((s, idx) => {
    const matched =
      allDisplays.find((d) => String(d.id) === String(s.display_id)) ||
      allDisplays[idx] ||
      screen.getPrimaryDisplay();
    return {
      id: s.id,
      name: s.name,
      displayId: matched ? String(matched.id) : String(s.display_id || s.id),
      bounds: matched && matched.bounds ? matched.bounds : null,
      scaleFactor: matched && Number.isFinite(matched.scaleFactor) ? matched.scaleFactor : 1,
      refreshRateHz:
        matched && Number.isFinite(matched.displayFrequency) && matched.displayFrequency > 0
          ? Math.round(matched.displayFrequency)
          : 60,
    };
  });
});

ipcMain.handle('airdesk:set-active-display', (event, displayId) => {
  validateIpcSender(event);
  if (typeof displayId !== 'string' || displayId.length > 64) {
    throw new Error('Invalid displayId');
  }
  activeDisplayId = displayId;
  return { ok: true, displayId: activeDisplayId };
});

ipcMain.handle('airdesk:set-hosting-active', (event, active) => {
  validateIpcSender(event);
  isHostingActive = Boolean(active);
  syncBackgroundThrottling();
  return { isHostingActive };
});

ipcMain.handle('airdesk:set-session-active', (event, activeOrOpts) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceSync('airdesk:set-session-active', () => {
    const isObj = Boolean(activeOrOpts && typeof activeOrOpts === 'object');
    hasActiveSession = isObj ? Boolean(activeOrOpts.active) : Boolean(activeOrOpts);
    const mediaMode =
      hasActiveSession && isObj && activeOrOpts.mediaMode === 'data_only' ? 'data_only' : 'av';
    activeSessionMediaMode = hasActiveSession ? mediaMode : 'av';
    mainLoopWatchdog.setSessionActive(hasActiveSession);
    syncBackgroundThrottling();
    syncHostGlobalShortcuts();
    helperManager.sendToHelper({ t: 'sys:session_state', active: hasActiveSession });
    if (!hasActiveSession) {
      if (typeof machNativeManager !== 'undefined' && machNativeManager) {
        machNativeManager.stopSession('session_inactive');
      }
      privacyCurtain.disable('session_inactive');
      displayModeManager.onSessionClose().catch(() => {});
      stopHeartbeatWatchdog();
      stopPowerSaveBlockerIfActive();
      syncStreamingProcessPriority(false);
      inputRouter.clearCursorSyncTimer();
      authoritativeControlEnabled = false;
      sessionCapabilities.reset();
      agentExecutor.killAll('session_inactive');
      for (const ctrl of activeAgentAbortControllers.values()) {
        try {
          ctrl.abort();
        } catch {}
      }
      activeAgentAbortControllers.clear();
      virtualAudioManager.restoreVirtualAudioOutput().catch(() => {});
      abortAllActiveFileReceives();
      helperManager.releaseAllInputs('session_inactive');
      helperManager.sendToHelper({ t: 'sys:fast_win_anim', enabled: false });
    } else {
      if (activeSessionMediaMode !== 'av') {
        if (typeof machNativeManager !== 'undefined' && machNativeManager) {
          machNativeManager.stopSession('session_data_only');
        }
        privacyCurtain.disable('data_only_mode');
      }
      startHeartbeatWatchdog();
      startPowerSaveBlockerIfNeeded();
      const wantsVideoBoost = mediaMode !== 'data_only';
      syncStreamingProcessPriority(wantsVideoBoost);
      helperManager.sendToHelper({ t: 'sys:fast_win_anim', enabled: wantsVideoBoost });
    }
    return { hasActiveSession, mediaMode, controlEnabled: authoritativeControlEnabled };
  });
});

ipcMain.handle('airdesk:set-session-capabilities', (event, opts) => {
  validateIpcSender(event);
  const next = sessionCapabilities.update(opts);
  if (next.ephemeral) {
    privacyCurtain.disable('ephemeral_session');
    displayModeManager.onSessionClose().catch(() => {});
  }
  if (!next.capabilities.fileTransfer) {
    abortAllActiveFileReceives();
  }
  if (next.capabilities.agentBridge !== 'full' && next.capabilities.agentBridge !== 'confirm') {
    agentExecutor.killAll('session_capability_downgraded');
  }
  return next;
});

ipcMain.handle('airdesk:agent-execute', async (event, payload) => {
  validateIpcSender(event, 'host');
  const p = payload && typeof payload === 'object' ? payload : {};
  const reqId = typeof p.reqId === 'string' && p.reqId ? p.reqId.slice(0, 64) : `ipc_${Date.now()}`;
  const controller = new AbortController();
  activeAgentAbortControllers.set(reqId, controller);
  try {
    const result = await agentExecutor.execute({
      reqId,
      tool: typeof p.tool === 'string' ? p.tool : '',
      args: p.args && typeof p.args === 'object' ? p.args : {},
      caller: typeof p.caller === 'string' ? p.caller : 'remote',
      signal: controller.signal,
    });
    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: (err && err.code) || 'EXECUTION_FAILED',
        message: (err && err.message) || String(err || 'Execution failed'),
      },
    };
  } finally {
    activeAgentAbortControllers.delete(reqId);
  }
});

ipcMain.handle('airdesk:agent-cancel', (event, reqId) => {
  validateIpcSender(event, 'host');
  const id = typeof reqId === 'string' ? reqId : '';
  const ctrl = activeAgentAbortControllers.get(id);
  if (ctrl) {
    try {
      ctrl.abort();
    } catch {}
    return { ok: true, cancelled: true };
  }
  return { ok: true, cancelled: false };
});

ipcMain.handle('airdesk:agent-kill-all', (event, reason) => {
  validateIpcSender(event, 'host');
  for (const ctrl of activeAgentAbortControllers.values()) {
    try {
      ctrl.abort();
    } catch {}
  }
  activeAgentAbortControllers.clear();
  return agentExecutor.killAll(typeof reason === 'string' ? reason : 'manual_stop');
});

ipcMain.handle('airdesk:agent-get-status', (event) => {
  validateIpcSender(event, 'host');
  return agentExecutor.getStatus();
});

ipcMain.handle('airdesk:agent-set-paused', (event, payload) => {
  validateIpcSender(event, 'host');
  const p = payload && typeof payload === 'object' ? payload : {};
  return agentExecutor.setPaused(Boolean(p.paused), typeof p.reason === 'string' ? p.reason : 'manual_ui');
});

ipcMain.handle('airdesk:agent-audit-recent', (event, limit) => {
  validateIpcSender(event, 'host');
  const cap = Math.max(1, Math.min(50, Number(limit) || 20));
  const mem = agentAuditLogger.getRecentInMemory(cap);
  return mem.length > 0 ? mem : agentAuditLogger.readRecent(cap);
});

ipcMain.handle('airdesk:agent-confirm-decision', (event, payload) => {
  validateIpcSender(event, 'host');
  const p = payload && typeof payload === 'object' ? payload : {};
  const confirmId = typeof p.confirmId === 'string' ? p.confirmId : '';
  const pending = pendingAgentConfirmApprovals.get(confirmId);
  if (!pending) {
    return { ok: false, ignored: true };
  }
  pending.resolve({
    approved: p.approved === true,
    code: p.approved === true ? 'APPROVED' : 'CONFIRM_DENIED',
    reason: typeof p.reason === 'string' ? p.reason : '',
  });
  return { ok: true };
});

ipcMain.handle('airdesk:managed-relay-status', (event) => {
  validateIpcSender(event, 'host');
  return managedRelay.getStatus();
});

ipcMain.handle('airdesk:managed-relay-start', async (event, opts) => {
  validateIpcSender(event, 'host');
  try {
    const raw = opts && typeof opts === 'object' ? opts : {};
    const safeOpts = {};
    if (raw.port !== undefined) safeOpts.port = raw.port;
    if (typeof raw.accessKey === 'string') safeOpts.accessKey = raw.accessKey;
    if (typeof raw.cloudflareTurnKeyId === 'string') safeOpts.cloudflareTurnKeyId = raw.cloudflareTurnKeyId;
    if (typeof raw.cloudflareTurnApiToken === 'string') safeOpts.cloudflareTurnApiToken = raw.cloudflareTurnApiToken;
    if (raw.cloudflareTurnTtlSec !== undefined) safeOpts.cloudflareTurnTtlSec = raw.cloudflareTurnTtlSec;
    if (raw.relayMaxBitrateKbps !== undefined) safeOpts.relayMaxBitrateKbps = raw.relayMaxBitrateKbps;
    const status = await managedRelay.start(safeOpts);
    return { ok: true, ...status };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err), ...managedRelay.getStatus() };
  }
});

ipcMain.handle('airdesk:managed-relay-stop', async (event) => {
  validateIpcSender(event, 'host');
  return managedRelay.stop();
});

ipcMain.handle('airdesk:managed-relay-save-turn', (event, cfg) => {
  validateIpcSender(event, 'host');
  try {
    return managedRelay.saveTurnConfig(cfg && typeof cfg === 'object' ? cfg : {});
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err), ...managedRelay.getStatus() };
  }
});

ipcMain.handle('airdesk:managed-relay-clear-turn', (event) => {
  validateIpcSender(event, 'host');
  try {
    return managedRelay.clearTurnConfig();
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err), ...managedRelay.getStatus() };
  }
});

ipcMain.handle('airdesk:tailscale-funnel-status', async (event, opts) => {
  validateIpcSender(event, 'host');
  return tailscaleFunnel.inspectStatus(opts && typeof opts === 'object' ? opts : {});
});

ipcMain.handle('airdesk:tailscale-funnel-enable', async (event, opts) => {
  validateIpcSender(event, 'host');
  try {
    return await tailscaleFunnel.enableFunnel(opts && typeof opts === 'object' ? opts : {});
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('airdesk:tailscale-funnel-disable', async (event, opts) => {
  validateIpcSender(event, 'host');
  try {
    return await tailscaleFunnel.disableFunnel(opts && typeof opts === 'object' ? opts : {});
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('airdesk:proxy-tun-inspect', async (event, opts) => {
  validateIpcSender(event, 'host');
  const safe = opts && typeof opts === 'object' ? opts : {};
  return mainLoopWatchdog.traceAsync('airdesk:proxy-tun-inspect', () =>
    proxyTunHelper.inspect({
      forceRouteProbe: Boolean(safe.forceRouteProbe),
      includeTemplates: safe.includeTemplates !== false,
    })
  );
});

ipcMain.handle('airdesk:proxy-tun-preview', (event, opts) => {
  validateIpcSender(event, 'host');
  const safe = opts && typeof opts === 'object' ? opts : {};
  try {
    return proxyTunHelper.previewClashVergeApply({
      deepIpv6: Boolean(safe.deepIpv6),
    });
  } catch (err) {
    return { ok: false, code: 'PREVIEW_FAILED', error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('airdesk:proxy-tun-apply', (event, opts) => {
  validateIpcSender(event, 'host');
  const safe = opts && typeof opts === 'object' ? opts : {};
  try {
    return proxyTunHelper.applyClashVerge({
      deepIpv6: Boolean(safe.deepIpv6),
      expectedPreviewDigest:
        typeof safe.expectedPreviewDigest === 'string' ? safe.expectedPreviewDigest.slice(0, 128) : '',
    });
  } catch (err) {
    return { ok: false, code: 'APPLY_FAILED', error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('airdesk:proxy-tun-rollback', (event) => {
  validateIpcSender(event, 'host');
  try {
    return proxyTunHelper.rollbackLatestClashVerge();
  } catch (err) {
    return { ok: false, code: 'ROLLBACK_FAILED', error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('airdesk:check-update', async (event) => {
  validateIpcSender(event, 'host');
  return checkGithubReleaseUpdate({
    currentVersion: APP_VERSION,
    platform: process.platform,
  });
});

ipcMain.handle('airdesk:open-release-url', async (event, rawUrl) => {
  validateIpcSender(event, 'host');
  if (!isAllowedGithubReleaseUrl(rawUrl)) {
    return { ok: false, error: '非法发布页链接' };
  }
  await shell.openExternal(rawUrl);
  return { ok: true };
});

ipcMain.handle('airdesk:config-export-backup', async (event, payload) => {
  validateIpcSender(event, 'host');
  const p = payload && typeof payload === 'object' ? payload : {};
  const passphrase = typeof p.passphrase === 'string' ? p.passphrase : '';
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow || null;
  let envelope;
  try {
    envelope = exportEncryptedBackup({
      passphrase,
      hosts: viewerStore.listHosts(),
      prefs: viewerStore.getPrefs(),
      lastEndpoint: viewerStore.getLastEndpoint(),
      hostSettings: trustStore.getHostSettings(),
      appVersion: APP_VERSION,
    });
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'EXPORT_FAILED', error: (err && err.message) || String(err) };
  }
  const defaultDir = (() => {
    try {
      return app.getPath('desktop');
    } catch {
      return os.homedir();
    }
  })();
  const stamp = new Date().toISOString().slice(0, 10);
  const saveRes = await dialog.showSaveDialog(win, {
    title: '导出 AirDesk 加密配置备份',
    defaultPath: path.join(defaultDir, `airdesk-config-backup-${stamp}.airdesk-backup.json`),
    filters: [{ name: 'AirDesk 加密备份 (*.json)', extensions: ['json'] }],
  });
  if (saveRes.canceled || !saveRes.filePath) {
    return { ok: false, canceled: true };
  }
  const content = JSON.stringify(envelope, null, 2);
  fs.writeFileSync(saveRes.filePath, content, { encoding: 'utf8', mode: 0o600 });
  return { ok: true, filePath: saveRes.filePath, bytes: Buffer.byteLength(content, 'utf8'), hostsCount: viewerStore.listHosts().length };
});

ipcMain.handle('airdesk:config-import-backup', async (event, payload) => {
  validateIpcSender(event, 'host');
  const p = payload && typeof payload === 'object' ? payload : {};
  const passphrase = typeof p.passphrase === 'string' ? p.passphrase : '';
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow || null;
  const openRes = await dialog.showOpenDialog(win, {
    title: '选择 AirDesk 加密配置备份文件',
    properties: ['openFile'],
    filters: [{ name: 'AirDesk 加密备份 (*.json)', extensions: ['json'] }],
  });
  if (openRes.canceled || !openRes.filePaths || !openRes.filePaths[0]) {
    return { ok: false, canceled: true };
  }
  try {
    const raw = fs.readFileSync(openRes.filePaths[0], 'utf8');
    const restored = importEncryptedBackup({ envelope: raw, passphrase });
    let importedHosts = 0;
    for (const h of restored.hosts) {
      if (h && typeof h === 'object' && (h.hostId || h.lastLanIp)) {
        viewerStore.upsertHost(h);
        importedHosts += 1;
      }
    }
    if (restored.prefs) viewerStore.updatePrefs(restored.prefs);
    if (restored.lastEndpoint) viewerStore.saveLastEndpoint(restored.lastEndpoint);
    if (restored.hostSettings) trustStore.updateHostSettings(restored.hostSettings);
    return {
      ok: true,
      importedHosts,
      exportedAt: restored.exportedAt,
      appVersion: restored.appVersion,
    };
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'IMPORT_FAILED', error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('airdesk:export-diag-bundle', async (event) => {
  validateIpcSender(event, 'host');
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow || null;
  const defaultName = formatDiagBundleFilename(new Date());
  const defaultDir = (() => {
    try {
      return app.getPath('desktop');
    } catch {
      return os.homedir();
    }
  })();
  const saveRes = await dialog.showSaveDialog(win || undefined, {
    title: '导出脱敏诊断包',
    defaultPath: path.join(defaultDir, defaultName),
    filters: [{ name: 'JSON 诊断包', extensions: ['json'] }],
  });
  if (!saveRes || saveRes.canceled || !saveRes.filePath) {
    return { ok: false, canceled: true };
  }
  const relayStatus = managedRelay.getStatus();
  let tsStatus = null;
  try {
    tsStatus = await tailscaleFunnel.inspectStatus({
      managedPort: relayStatus && relayStatus.port ? relayStatus.port : 47821,
    });
  } catch {
    tsStatus = null;
  }
  let proxyTunStatus = null;
  try {
    proxyTunStatus = await mainLoopWatchdog.traceAsync('airdesk:diag-proxy-tun-inspect', () =>
      proxyTunHelper.inspect({ includeTemplates: false })
    );
  } catch {
    proxyTunStatus = null;
  }
  const memAudit = agentAuditLogger.getRecentInMemory(20);
  const auditEntries = memAudit.length > 0 ? memAudit : agentAuditLogger.readRecent(20);
  const bundle = buildDiagnosticBundle({
    appVersion: APP_VERSION,
    userDataDir: app.getPath('userData'),
    hostSettings: trustStore.getHostSettings(),
    managedRelayStatus: relayStatus,
    tailscaleStatus: tsStatus,
    proxyTunStatus,
    agentAuditEntries: auditEntries,
    streamingDiagnostics: {
      encoder: encoderDiagnostics.getEncoderDiagnostics(),
      machNative: typeof machNativeManager !== 'undefined' && machNativeManager ? machNativeManager.getDiagnostics() : null,
      machTimeline: typeof encoderDiagnostics.getMachTimeline === 'function' ? encoderDiagnostics.getMachTimeline() : [],
      mainLoop: getMainLoopDiagnostics(),
      input: getInputDiagnostics(),
    },
  });
  const serialized = JSON.stringify(bundle, null, 2) + '\n';
  fs.writeFileSync(saveRes.filePath, serialized, { encoding: 'utf8', mode: 0o600 });
  return {
    ok: true,
    canceled: false,
    filePath: saveRes.filePath,
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };
});

ipcMain.handle('airdesk:set-titlebar-theme', (event, theme) => {
  validateIpcSender(event, 'host');
  const normalized = theme === 'light' ? 'light' : 'dark';
  const bgColor = normalized === 'light' ? '#F5F5F7' : '#0D0E10';
  if (nativeTheme) {
    try {
      nativeTheme.themeSource = normalized;
    } catch {}
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (typeof mainWindow.setBackgroundColor === 'function') {
      try {
        mainWindow.setBackgroundColor(bgColor);
      } catch {}
    }
    if (typeof mainWindow.setTitleBarOverlay === 'function') {
      try {
        mainWindow.setTitleBarOverlay(
          normalized === 'light'
            ? { color: '#F5F5F7', symbolColor: '#5E626E', height: 34 }
            : { color: '#0D0E10', symbolColor: '#9A9DA6', height: 34 }
        );
      } catch {
        // Non-fatal on platforms or window modes without titleBarOverlay support
      }
    }
  }
  return { ok: true, theme: normalized };
});

ipcMain.handle('airdesk:set-control-permission', (event, enabled) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceSync('airdesk:set-control-permission', () => {
    if (enabled && !hasActiveSession) {
      authoritativeControlEnabled = false;
      return { controlEnabled: false, blocked: true };
    }
    authoritativeControlEnabled = Boolean(enabled);
    if (!authoritativeControlEnabled) {
      privacyCurtain.disable('switched_to_view_only');
      abortAllActiveFileReceives();
      helperManager.releaseAllInputs('switched_to_view_only');
    }
    lanServerManager.updateActiveTrustedTokenMode(
      authoritativeControlEnabled ? 'full_control' : 'view_only'
    );
    return { controlEnabled: authoritativeControlEnabled };
  });
});

ipcMain.handle('airdesk:privacy-curtain-get-state', (event) => {
  validateIpcSender(event, 'host');
  return privacyCurtain.getState();
});

ipcMain.handle('airdesk:privacy-curtain-set', (event, opts) => {
  validateIpcSender(event, 'host');
  const o = opts && typeof opts === 'object' ? opts : {};
  const source = o.source === 'remote' ? 'remote' : 'host';
  if (!o.enabled) {
    return privacyCurtain.disable(source === 'remote' ? 'remote_manual' : 'host_manual');
  }
  return privacyCurtain.enable({ source });
});

function resolvePhysicalDisplayBounds(displayId) {
  try {
    const target = inputRouter.resolveTargetDisplay(displayId);
    if (!target || !target.bounds) return null;
    if (process.platform === 'win32' && typeof screen.dipToScreenRect === 'function') {
      return screen.dipToScreenRect(null, target.bounds);
    }
    return target.bounds;
  } catch {
    return null;
  }
}

ipcMain.handle('airdesk:display-mode-request', (event, opts) => {
  validateIpcSender(event, 'host');
  const o = opts && typeof opts === 'object' ? opts : {};
  const bounds = resolvePhysicalDisplayBounds(o.displayId);
  return displayModeManager.requestModes({
    deviceName: typeof o.deviceName === 'string' ? o.deviceName : '',
    bounds,
    viewerWidth: Number(o.viewerWidth) || 0,
    viewerHeight: Number(o.viewerHeight) || 0,
  });
});

ipcMain.handle('airdesk:display-mode-set', (event, opts) => {
  validateIpcSender(event, 'host');
  const o = opts && typeof opts === 'object' ? opts : {};
  const bounds = resolvePhysicalDisplayBounds(o.displayId);
  return displayModeManager.setMode({
    deviceName: typeof o.deviceName === 'string' ? o.deviceName : '',
    bounds,
    width: Number(o.width),
    height: Number(o.height),
    refreshRate: Number(o.refreshRate) || 0,
  });
});

ipcMain.handle('airdesk:display-mode-confirm', (event) => {
  validateIpcSender(event, 'host');
  return displayModeManager.confirmMode();
});

ipcMain.handle('airdesk:display-mode-revert', (event, arg) => {
  validateIpcSender(event, 'host');
  if (arg && typeof arg === 'object') {
    const reason = typeof arg.reason === 'string' && arg.reason ? arg.reason : 'reverted_manual';
    const deviceName = typeof arg.deviceName === 'string' ? arg.deviceName : '';
    const requireControl = Boolean(arg.requireControl);
    return displayModeManager.revertMode(reason, { deviceName, requireControl });
  }
  return displayModeManager.revertMode(typeof arg === 'string' && arg ? arg : 'reverted_manual');
});

ipcMain.handle('airdesk:display-mode-transport-event', (event, kind) => {
  validateIpcSender(event, 'host');
  if (kind === 'disconnected') {
    displayModeManager.onTransportDisconnected();
  } else if (kind === 'reconnected') {
    displayModeManager.onTransportReconnected();
  }
  return { ok: true, state: displayModeManager.getState() };
});

ipcMain.handle('airdesk:remote-power-get-state', (event) => {
  validateIpcSender(event, 'host');
  return remotePowerManager.getPolicyState();
});

ipcMain.handle('airdesk:remote-power-execute', (event, opts) => {
  validateIpcSender(event, 'host');
  const o = opts && typeof opts === 'object' ? opts : {};
  return remotePowerManager.execute(o.action, { caller: o.caller });
});

ipcMain.handle('airdesk:heartbeat', (event) => {
  validateIpcSender(event);
  lastHeartbeatAt = Date.now();
  return { ok: true };
});

// Read-only encoder observation from the renderer, surfaced via /api/health.
// Purely diagnostic: the renderer remains the only place that acts on it.
ipcMain.handle('airdesk:report-encoder-diag', (event, payload) => {
  validateIpcSender(event);
  return encoderDiagnostics.updateEncoderDiagnostics(payload);
});

ipcMain.handle('airdesk:inject-input', (event, msg) => {
  validateIpcSender(event);
  return mainLoopWatchdog.traceSync('airdesk:inject-input', () => inputRouter.handleValidatedInput(msg));
});

ipcMain.handle('airdesk:clipboard-read', (event) => {
  validateIpcSender(event);
  if (!authoritativeControlEnabled || !sessionCapabilities.isClipboardSyncAllowed()) {
    return { text: '', denied: true };
  }
  return { text: clipboard.readText() };
});

ipcMain.handle('airdesk:clipboard-write', (event, text) => {
  validateIpcSender(event);
  if (!authoritativeControlEnabled || !sessionCapabilities.isClipboardSyncAllowed()) {
    return { ok: false, denied: true };
  }
  if (typeof text === 'string' && text.length <= 100000) {
    clipboard.writeText(text);
    return { ok: true };
  }
  return { ok: false, denied: true };
});

ipcMain.handle('airdesk:clipboard-read-image', (event) => {
  validateIpcSender(event, 'host');
  if (!authoritativeControlEnabled || !sessionCapabilities.isClipboardSyncAllowed()) {
    return { ok: false, denied: true, reason: 'clipboard_sync_denied' };
  }
  return readClipboardImagePng(clipboard);
});

ipcMain.handle('airdesk:clipboard-write-image', (event, rawData) => {
  validateIpcSender(event, 'host');
  if (!authoritativeControlEnabled || !sessionCapabilities.isClipboardSyncAllowed()) {
    return { ok: false, denied: true, reason: 'clipboard_sync_denied' };
  }
  return writeClipboardImagePng(clipboard, nativeImage, rawData);
});

// --- WebRTC Independent File Transfer Storage & Lifecycle (Downloads/AirDesk) ---
ipcMain.handle('airdesk:file-recv-begin', async (event, meta) => {
  validateIpcSender(event);
  if (!authoritativeControlEnabled) {
    return { ok: false, reason: '当前为只读模式，需先开启操控权限才可向电脑传文件' };
  }
  if (!sessionCapabilities.isFileTransferAllowed()) {
    return { ok: false, reason: '当前会话已禁用文件传输' };
  }
  if (!meta || typeof meta !== 'object') {
    return { ok: false, reason: '无效的文件元数据' };
  }
  const transferId = String(meta.id || '').slice(0, 64);
  const expectedSize = Number(meta.size);
  if (!transferId || !Number.isFinite(expectedSize) || expectedSize < 0 || expectedSize > MAX_FILE_TRANSFER_BYTES) {
    return { ok: false, reason: '文件大小超出上限 (500MB) 或参数无效' };
  }
  if (activeFileReceives.size >= 4) {
    return { ok: false, reason: '当前正在接收文件，请等待传输完成' };
  }
  if (activeFileReceives.has(transferId)) {
    return { ok: false, reason: '重复的传输任务 ID' };
  }
  try {
    pruneStagedFileParts();
    const fingerprint = typeof meta.fingerprint === 'string' ? meta.fingerprint.slice(0, 128) : '';
    const resumeCapable = meta.resumeCapable === true;
    const dir = getAirDeskDownloadsDir();
    // B4-6: Receiver disk size is the single source of truth. Reuse staged .part only when
    // fingerprint matches AND sender declares resumeCapable === true; legacy senders always
    // truncate and rewrite from byte 0.
    if (fingerprint && resumeCapable) {
      const staged = stagedFileParts.get(fingerprint);
      if (staged && staged.expectedSize === expectedSize && staged.tempPath && fs.existsSync(staged.tempPath)) {
        const st = fs.statSync(staged.tempPath);
        if (st.size > 0 && st.size < expectedSize) {
          stagedFileParts.delete(fingerprint);
          const fh = await fs.promises.open(staged.tempPath, 'r+');
          activeFileReceives.set(transferId, {
            fh,
            tempPath: staged.tempPath,
            finalPath: staged.finalPath,
            finalName: staged.finalName,
            expectedSize,
            receivedBytes: st.size,
            fingerprint,
          });
          return { ok: true, finalName: staged.finalName, resumeOffset: st.size };
        }
        stagedFileParts.delete(fingerprint);
        removeFileQuietly(staged.tempPath);
      }
    } else if (fingerprint && stagedFileParts.has(fingerprint)) {
      const oldStaged = stagedFileParts.get(fingerprint);
      stagedFileParts.delete(fingerprint);
      if (oldStaged && oldStaged.tempPath) removeFileQuietly(oldStaged.tempPath);
    }

    const safeName = sanitizeFileName(meta.name);
    const { finalName, finalPath } = allocateUniqueFilePath(dir, safeName);
    const tempPath = finalPath + '.part';
    const fh = await fs.promises.open(tempPath, 'w');
    activeFileReceives.set(transferId, {
      fh,
      tempPath,
      finalPath,
      finalName,
      expectedSize,
      receivedBytes: 0,
      fingerprint,
    });
    return { ok: true, finalName, resumeOffset: 0 };
  } catch (err) {
    return { ok: false, reason: '创建本地接收文件失败: ' + err.message };
  }
});

ipcMain.handle('airdesk:file-recv-chunk', async (event, payload) => {
  validateIpcSender(event);
  if (!authoritativeControlEnabled || !sessionCapabilities.isFileTransferAllowed()) {
    abortAllActiveFileReceives();
    return { ok: false, reason: 'permission_revoked' };
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'invalid_chunk_payload' };
  }
  const rec = activeFileReceives.get(String(payload.transferId || ''));
  if (!rec) {
    return { ok: false, reason: 'transfer_not_found' };
  }
  try {
    const buf = Buffer.isBuffer(payload.chunk)
      ? payload.chunk
      : Buffer.from(
          payload.chunk instanceof ArrayBuffer
            ? new Uint8Array(payload.chunk)
            : payload.chunk
        );
    if (rec.receivedBytes + buf.length > Math.min(MAX_FILE_TRANSFER_BYTES, rec.expectedSize)) {
      return { ok: false, reason: 'file_size_exceeded' };
    }
    await rec.fh.write(buf, 0, buf.length, rec.receivedBytes);
    rec.receivedBytes += buf.length;
    return { ok: true, receivedBytes: rec.receivedBytes };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
});

ipcMain.handle('airdesk:file-recv-end', async (event, payload) => {
  validateIpcSender(event);
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'invalid_end_payload' };
  }
  const transferId = String(payload.transferId || '');
  const rec = activeFileReceives.get(transferId);
  if (!rec) {
    return { ok: false, reason: 'transfer_not_found' };
  }
  activeFileReceives.delete(transferId);
  try {
    if (rec.fh) await rec.fh.close();
  } catch {}
  try {
    if (payload.commit) {
      if (!authoritativeControlEnabled || !sessionCapabilities.isFileTransferAllowed()) {
        if (fs.existsSync(rec.tempPath)) fs.unlinkSync(rec.tempPath);
        return { ok: false, reason: '当前会话不允许文件传输，已取消文件落盘' };
      }
      if (rec.receivedBytes !== rec.expectedSize) {
        if (fs.existsSync(rec.tempPath)) fs.unlinkSync(rec.tempPath);
        return {
          ok: false,
          reason: '文件传输不完整 (' + rec.receivedBytes + '/' + rec.expectedSize + ' B)',
        };
      }
      fs.renameSync(rec.tempPath, rec.finalPath);
      return {
        ok: true,
        finalName: rec.finalName,
        savedPath: rec.finalPath,
        receivedBytes: rec.receivedBytes,
      };
    }
    if (payload.keepForResume && rec.fingerprint && authoritativeControlEnabled && sessionCapabilities.isFileTransferAllowed()) {
      stagePartialFile(rec);
      return { ok: true, aborted: true, stagedForResume: true, receivedBytes: rec.receivedBytes };
    }
    if (fs.existsSync(rec.tempPath)) fs.unlinkSync(rec.tempPath);
    return { ok: true, aborted: true };
  } catch (err) {
    try {
      if (fs.existsSync(rec.tempPath)) fs.unlinkSync(rec.tempPath);
    } catch {}
    return { ok: false, reason: err.message };
  }
});

ipcMain.handle('airdesk:open-downloads-folder', async (event) => {
  validateIpcSender(event);
  const dir = getAirDeskDownloadsDir();
  await shell.openPath(dir);
  return { ok: true, dir };
});

ipcMain.handle('airdesk:viewer-get-state', (event) => {
  validateIpcSender(event, 'viewer');
  return {
    hosts: viewerStore.listHosts(),
    prefs: viewerStore.getPrefs(),
    lastEndpoint: viewerStore.getLastEndpoint(),
    trafficStats: viewerStore.getTrafficStats(),
    localHostname: os.hostname(),
  };
});

ipcMain.handle('airdesk:viewer-get-traffic-stats', (event) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.getTrafficStats();
});

ipcMain.handle('airdesk:viewer-record-traffic-session', (event, entry) => {
  validateIpcSender(event, 'viewer');
  const next = viewerStore.recordTrafficSession(entry && typeof entry === 'object' ? entry : null);
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    try {
      mainWindow.webContents.send('airdesk:traffic-stats-updated', next);
    } catch {}
  }
  return next;
});

ipcMain.handle('airdesk:viewer-clear-traffic-stats', (event) => {
  validateIpcSender(event, 'viewer');
  const next = viewerStore.clearTrafficStats();
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    try {
      mainWindow.webContents.send('airdesk:traffic-stats-updated', next);
    } catch {}
  }
  return next;
});

ipcMain.handle('airdesk:viewer-save-last-endpoint', (event, patch) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.saveLastEndpoint(patch);
});

ipcMain.handle('airdesk:viewer-upsert-host', (event, profile) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.upsertHost(profile);
});

ipcMain.handle('airdesk:viewer-remove-host', (event, target) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.removeHost(target);
});

ipcMain.handle('airdesk:viewer-get-token', (event, opts) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.getToken(opts);
});

ipcMain.handle('airdesk:viewer-save-token', (event, opts) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.saveToken(opts);
});

ipcMain.handle('airdesk:viewer-remove-token', (event, opts) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.removeToken(opts);
});

ipcMain.handle('airdesk:viewer-update-prefs', (event, patch) => {
  validateIpcSender(event, 'viewer');
  return viewerStore.updatePrefs(patch);
});

ipcMain.handle('airdesk:viewer-set-hotkey-capture', (event, active) => {
  validateIpcSender(event, 'viewer');
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  setViewerHotkeyCaptureActive(active, {
    webContentsId: event.sender.id,
    hwndStr: getWindowHwndString(senderWin),
  });
  return { ok: true, active: viewerHotkeyCaptureActive, pointerLockGameMode: viewerPointerLockGameMode };
});

ipcMain.handle('airdesk:viewer-open-window', (event, connectSpec) => {
  validateIpcSender(event, 'viewer');
  return openOrFocusViewerPopoutWindow(connectSpec);
});

ipcMain.handle('airdesk:viewer-clipboard-read', (event) => {
  validateIpcSender(event, 'viewer');
  return { text: clipboard.readText() };
});

ipcMain.handle('airdesk:viewer-clipboard-write', (event, text) => {
  validateIpcSender(event, 'viewer');
  if (typeof text === 'string' && text.length <= 100000) {
    clipboard.writeText(text);
    return { ok: true };
  }
  return { ok: false, denied: true };
});

ipcMain.handle('airdesk:viewer-clipboard-read-image', (event) => {
  validateIpcSender(event, 'viewer');
  return readClipboardImagePng(clipboard);
});

ipcMain.handle('airdesk:viewer-clipboard-write-image', (event, rawData) => {
  validateIpcSender(event, 'viewer');
  return writeClipboardImagePng(clipboard, nativeImage, rawData);
});

ipcMain.handle('airdesk:viewer-discover-lan', async (event, opts) => {
  validateIpcSender(event, 'viewer');
  const o = opts && typeof opts === 'object' ? opts : {};
  const selfIdentity = trustStore.getOrCreateHostIdentity();
  return discoverLanHosts({
    port: Number(o.port) || 47820,
    timeoutMs: Number(o.timeoutMs) || 1200,
    excludeHostId: selfIdentity && selfIdentity.hostId ? selfIdentity.hostId : '',
  });
});

ipcMain.handle('airdesk:viewer-send-wol', async (event, opts) => {
  validateIpcSender(event, 'viewer');
  const o = opts && typeof opts === 'object' ? opts : {};
  let broadcastAddresses = null;
  if (o.broadcastAddresses !== undefined && o.broadcastAddresses !== null) {
    const rawList = Array.isArray(o.broadcastAddresses)
      ? o.broadcastAddresses
      : [o.broadcastAddresses];
    const cleaned = rawList
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
    if (cleaned.length > 0) {
      for (const addr of cleaned) {
        if (!isAllowedWolBroadcast(addr)) {
          return { ok: false, reason: 'invalid_broadcast_address', rejectedAddress: addr };
        }
      }
      broadcastAddresses = cleaned;
    }
  }
  return sendWakeOnLan({
    macAddress: typeof o.macAddress === 'string' ? o.macAddress : '',
    broadcastAddresses,
    port: Number(o.port) === 7 ? 7 : 9,
    repeats: Number(o.repeats) || 3,
    intervalMs: Number.isFinite(Number(o.intervalMs)) ? Number(o.intervalMs) : 80,
  });
});

ipcMain.handle('airdesk:viewer-compute-password-proof', async (event, opts) => {
  validateIpcSender(event, 'viewer');
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const password = typeof o.password === 'string' ? o.password : '';
    const saltHex = typeof o.saltHex === 'string' ? o.saltHex.trim() : '';
    const hostId = typeof o.hostId === 'string' ? o.hostId.trim() : '';
    const challengeId = typeof o.challengeId === 'string' ? o.challengeId.trim() : '';
    const nonce = typeof o.nonce === 'string' ? o.nonce.trim() : '';
    const n = Number.isInteger(o.n) ? o.n : 16384;
    const r = Number.isInteger(o.r) ? o.r : 8;
    const p = Number.isInteger(o.p) ? o.p : 1;
    const dkLen = Number.isInteger(o.dkLen) ? o.dkLen : 32;
    if (!password || !/^[0-9a-f]+$/i.test(saltHex) || !hostId || !challengeId || !nonce) {
      return { ok: false, error: 'invalid_challenge_params' };
    }
    if (n < 1024 || n > 65536 || (n & (n - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 8 || dkLen < 16 || dkLen > 64) {
      return { ok: false, error: 'unsafe_scrypt_params' };
    }
    const derivedKey = await new Promise((resolve, reject) => {
      crypto.scrypt(
        Buffer.from(password, 'utf8'),
        Buffer.from(saltHex, 'hex'),
        dkLen,
        { N: n, r, p, maxmem: 64 * 1024 * 1024 },
        (err, key) => (err ? reject(err) : resolve(key))
      );
    });
    const proof = crypto
      .createHmac('sha256', derivedKey)
      .update(`airdesk-pw-v1:${hostId}:${challengeId}:${nonce}`)
      .digest('hex');
    return { ok: true, proof };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'scrypt_failed' };
  }
});

// --- Phase 3: Viewer-side Local MCP Server (127.0.0.1 Streamable HTTP + stdio forwarder) ---
ipcMain.handle('airdesk:viewer-mcp-get-info', (event) => {
  validateIpcSender(event, 'viewer');
  return mcpServer.getInfo();
});

ipcMain.handle('airdesk:viewer-mcp-toggle', async (event, enable) => {
  validateIpcSender(event, 'viewer');
  if (enable) {
    return mcpServer.start();
  }
  rejectPendingViewerMcpCalls(null, 'Local MCP Server stopped');
  return mcpServer.stop();
});

ipcMain.handle('airdesk:viewer-mcp-rotate-token', (event) => {
  validateIpcSender(event, 'viewer');
  return mcpServer.rotateToken();
});

ipcMain.handle('airdesk:viewer-mcp-register-bridge', (event, meta) => {
  validateIpcSender(event, 'viewer');
  const sender = event.sender;
  const ownerId = String(sender.id);
  const m = meta && typeof meta === 'object' ? meta : {};

  if (!watchedViewerMcpSenders.has(sender.id)) {
    watchedViewerMcpSenders.add(sender.id);
    const cleanupViewerSender = (reason) => {
      mcpServer.unregisterViewerBridge(ownerId);
      rejectPendingViewerMcpCalls(ownerId, reason);
    };
    sender.once('destroyed', () => {
      watchedViewerMcpSenders.delete(sender.id);
      cleanupViewerSender('Viewer window closed');
    });
    sender.on('render-process-gone', () => {
      cleanupViewerSender('Viewer renderer crashed');
    });
    sender.on('did-start-navigation', (_ev, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) cleanupViewerSender('Viewer renderer reloaded');
    });
  }

  const bridgeMode = typeof m.mode === 'string' ? m.mode : 'off';
  const bridgeRpcTimeoutMs = bridgeMode === 'confirm' ? 175000 : 150000;

  mcpServer.registerViewerBridge({
    ownerId,
    hostLabel: typeof m.hostLabel === 'string' ? m.hostLabel : '',
    mode: bridgeMode,
    mediaMode: m.mediaMode === 'data_only' ? 'data_only' : 'av',
    invoke: ({ tool, args, sessionId }) =>
      new Promise((resolve, reject) => {
        if (sender.isDestroyed()) {
          const err = new Error('Viewer window is no longer available');
          err.code = 'BRIDGE_DISCONNECTED';
          reject(err);
          return;
        }
        const callId = crypto.randomUUID();
        const timer = setTimeout(() => {
          pendingViewerMcpCalls.delete(callId);
          const err = new Error(`Remote agent tool "${tool}" timed out`);
          err.code = 'TIMEOUT';
          reject(err);
        }, bridgeRpcTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        pendingViewerMcpCalls.set(callId, { resolve, reject, timer, ownerId });
        try {
          sender.send('airdesk:viewer-mcp-rpc-call', { callId, tool, args, sessionId });
        } catch (sendErr) {
          clearTimeout(timer);
          pendingViewerMcpCalls.delete(callId);
          const err = new Error((sendErr && sendErr.message) || 'Failed to dispatch Viewer MCP RPC');
          err.code = 'BRIDGE_DISCONNECTED';
          reject(err);
        }
      }),
  });

  return mcpServer.getInfo();
});

ipcMain.handle('airdesk:viewer-mcp-unregister-bridge', (event) => {
  validateIpcSender(event, 'viewer');
  const ownerId = String(event.sender.id);
  mcpServer.unregisterViewerBridge(ownerId);
  rejectPendingViewerMcpCalls(ownerId, 'Remote session disconnected');
  return mcpServer.getInfo();
});

ipcMain.handle('airdesk:viewer-mcp-rpc-reply', (event, payload) => {
  validateIpcSender(event, 'viewer');
  const p = payload && typeof payload === 'object' ? payload : {};
  const callId = typeof p.callId === 'string' ? p.callId : '';
  const entry = pendingViewerMcpCalls.get(callId);
  if (!entry || entry.ownerId !== String(event.sender.id)) {
    return { ok: false, ignored: true };
  }
  clearTimeout(entry.timer);
  pendingViewerMcpCalls.delete(callId);
  if (p.ok) {
    entry.resolve(p.result);
  } else {
    const err = new Error((p.error && p.error.message) || 'Remote agent execution failed');
    err.code = (p.error && p.error.code) || 'REMOTE_ERROR';
    entry.reject(err);
  }
  return { ok: true };
});

// P1-17: Host-local clipboard helper for copying local MCP config JSON without
// requiring an active remote control session (still strictly host-window scoped).
ipcMain.handle('airdesk:copy-host-text', (event, text) => {
  validateIpcSender(event, 'host');
  if (typeof text === 'string' && text.length > 0 && text.length <= 100000) {
    clipboard.writeText(text);
    return { ok: true };
  }
  return { ok: false, denied: true };
});

// --- v0.33.0: Host-side Reverse Mobile MCP Server (127.0.0.1:47831 -> Connected Android) ---
ipcMain.handle('airdesk:mobile-mcp-get-info', (event) => {
  validateIpcSender(event, 'host');
  return mobileMcpServer.getInfo();
});

ipcMain.handle('airdesk:mobile-mcp-toggle', async (event, enable) => {
  validateIpcSender(event, 'host');
  if (enable) {
    return mobileMcpServer.start();
  }
  rejectPendingMobileMcpCalls(null, 'Local Mobile MCP Server stopped');
  return mobileMcpServer.stop();
});

ipcMain.handle('airdesk:mobile-mcp-rotate-token', (event) => {
  validateIpcSender(event, 'host');
  return mobileMcpServer.rotateToken();
});

ipcMain.handle('airdesk:mobile-mcp-register-bridge', (event, meta) => {
  validateIpcSender(event, 'host');
  const sender = event.sender;
  const ownerId = String(sender.id);
  const m = meta && typeof meta === 'object' ? meta : {};

  if (!watchedMobileMcpSenders.has(sender.id)) {
    watchedMobileMcpSenders.add(sender.id);
    const cleanupSender = (reason) => {
      mobileMcpServer.unregisterBridge(ownerId);
      rejectPendingMobileMcpCalls(ownerId, reason);
    };
    sender.once('destroyed', () => {
      watchedMobileMcpSenders.delete(sender.id);
      cleanupSender('Host window closed');
    });
    // P2-6: Immediately clean up on renderer crash or reload instead of waiting 50-75s timeout.
    sender.on('render-process-gone', () => {
      cleanupSender('Host renderer crashed');
    });
    sender.on('did-start-navigation', (_ev, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) cleanupSender('Host renderer reloaded');
    });
  }

  const bridgeMode = typeof m.mode === 'string' ? m.mode : 'off';
  const bridgeRpcTimeoutMs = bridgeMode === 'confirm' ? 75000 : 50000;

  mobileMcpServer.registerBridge({
    ownerId,
    hostLabel: typeof m.hostLabel === 'string' ? m.hostLabel : 'Android',
    mode: bridgeMode,
    mediaMode: m.mediaMode === 'data_only' ? 'data_only' : 'av',
    platform: 'android',
    tiers: m.tiers && typeof m.tiers === 'object' ? m.tiers : null,
    paused: Boolean(m.paused),
    invoke: ({ tool, args, sessionId }) =>
      new Promise((resolve, reject) => {
        if (sender.isDestroyed()) {
          const err = new Error('Host window is no longer available');
          err.code = 'BRIDGE_DISCONNECTED';
          reject(err);
          return;
        }
        const callId = crypto.randomUUID();
        const timer = setTimeout(() => {
          pendingMobileMcpCalls.delete(callId);
          const err = new Error(`Android Mobile MCP tool "${tool}" timed out`);
          err.code = 'TIMEOUT';
          reject(err);
        }, bridgeRpcTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        pendingMobileMcpCalls.set(callId, { resolve, reject, timer, ownerId });
        try {
          sender.send('airdesk:mobile-mcp-rpc-call', { callId, tool, args, sessionId });
        } catch (sendErr) {
          clearTimeout(timer);
          pendingMobileMcpCalls.delete(callId);
          const err = new Error((sendErr && sendErr.message) || 'Failed to dispatch Mobile MCP RPC to Host');
          err.code = 'BRIDGE_DISCONNECTED';
          reject(err);
        }
      }),
  });

  return mobileMcpServer.getInfo();
});

ipcMain.handle('airdesk:mobile-mcp-unregister-bridge', (event) => {
  validateIpcSender(event, 'host');
  const ownerId = String(event.sender.id);
  mobileMcpServer.unregisterBridge(ownerId);
  rejectPendingMobileMcpCalls(ownerId, 'Android session disconnected');
  return mobileMcpServer.getInfo();
});

ipcMain.handle('airdesk:mobile-mcp-rpc-reply', (event, payload) => {
  validateIpcSender(event, 'host');
  const p = payload && typeof payload === 'object' ? payload : {};
  const callId = typeof p.callId === 'string' ? p.callId : '';
  const entry = pendingMobileMcpCalls.get(callId);
  if (!entry || entry.ownerId !== String(event.sender.id)) {
    return { ok: false, ignored: true };
  }
  clearTimeout(entry.timer);
  pendingMobileMcpCalls.delete(callId);
  if (p.ok) {
    entry.resolve(p.result);
  } else {
    const err = new Error((p.error && p.error.message) || 'Android agent execution failed');
    err.code = (p.error && p.error.code) || 'REMOTE_ERROR';
    entry.reject(err);
  }
  return { ok: true };
});

