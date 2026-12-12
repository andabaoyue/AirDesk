const os = require('os');

const MIN_WINDOWS_PRIVACY_BUILD = 19041; // Windows 10 2004 (WDA_EXCLUDEFROMCAPTURE)

const CURTAIN_HTML =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    '<!doctype html><html><head><meta charset="utf-8"><style>' +
      'html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden;user-select:none;cursor:none;}' +
      '.hint{position:fixed;right:20px;bottom:16px;color:#1f2937;font:12px/1.4 system-ui,-apple-system,sans-serif;pointer-events:none;}' +
      '</style></head><body><div class="hint">AirDesk 隐私幕布已开启 · 移动本机鼠标或按 Ctrl+Alt+Esc 立即退出</div></body></html>'
  );

function parseWindowsBuild(releaseStr) {
  if (typeof releaseStr !== 'string') return 0;
  const parts = releaseStr.trim().split('.');
  if (parts.length < 3) return 0;
  const major = Number(parts[0]);
  const build = Number(parts[2]);
  if (!Number.isInteger(major) || major < 10) return 0;
  if (!Number.isInteger(build) || build < 0) return 0;
  return build;
}

function isPrivacyCurtainSupported({
  platform = process.platform,
  osRelease = os.release(),
} = {}) {
  return platform === 'win32' && parseWindowsBuild(osRelease) >= MIN_WINDOWS_PRIVACY_BUILD;
}

function createPrivacyCurtainManager({
  BrowserWindow,
  screen,
  platform = process.platform,
  osRelease = os.release(),
  getSessionGate = () => ({
    hasActiveSession: false,
    authoritativeControlEnabled: false,
    ephemeral: false,
    mediaMode: 'av',
  }),
  getAllowRemote = () => false,
  onStateChanged = null,
} = {}) {
  const supported = isPrivacyCurtainSupported({ platform, osRelease });
  let active = false;
  let openedBy = '';
  let lastReason = '';
  const curtainWindows = new Map();
  let displayListenersAttached = false;

  function getState() {
    return {
      supported,
      allowRemote: Boolean(getAllowRemote()),
      active,
      openedBy,
      reason: lastReason,
    };
  }

  function emitState() {
    if (typeof onStateChanged === 'function') {
      try {
        onStateChanged(getState());
      } catch {}
    }
  }

  function destroyWindowSync(win) {
    if (!win) return;
    try {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
      if (typeof win.destroy === 'function') {
        win.destroy();
      } else if (typeof win.close === 'function') {
        win.close();
      }
    } catch {}
  }

  function createWindowForDisplay(display) {
    const bounds = (display && display.bounds) || { x: 0, y: 0, width: 1920, height: 1080 };
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: false,
      backgroundColor: '#000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      movable: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      hasShadow: false,
      enableLargerThanScreen: true,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    if (typeof win.setContentProtection === 'function') {
      win.setContentProtection(true);
    }
    if (typeof win.setIgnoreMouseEvents === 'function') {
      win.setIgnoreMouseEvents(true);
    }
    if (typeof win.setAlwaysOnTop === 'function') {
      win.setAlwaysOnTop(true, 'screen-saver');
    }
    if (typeof win.setBounds === 'function') {
      try {
        win.setBounds(bounds);
      } catch {}
    }
    if (typeof win.loadURL === 'function') {
      Promise.resolve(win.loadURL(CURTAIN_HTML)).catch(() => {});
    }
    if (typeof win.showInactive === 'function') {
      win.showInactive();
    } else if (typeof win.show === 'function') {
      win.show();
    }
    return win;
  }

  function syncCurtainDisplays() {
    if (!active || !screen || typeof screen.getAllDisplays !== 'function' || !BrowserWindow) {
      return;
    }
    const displays = screen.getAllDisplays() || [];
    const activeIds = new Set();
    for (let i = 0; i < displays.length; i += 1) {
      const d = displays[i];
      const key = d && d.id !== undefined ? String(d.id) : `disp_${i}`;
      activeIds.add(key);
      const existing = curtainWindows.get(key);
      if (existing && !(typeof existing.isDestroyed === 'function' && existing.isDestroyed())) {
        if (d && d.bounds && typeof existing.setBounds === 'function') {
          try {
            existing.setBounds(d.bounds);
          } catch {}
        }
      } else {
        curtainWindows.set(key, createWindowForDisplay(d));
      }
    }
    for (const [key, win] of Array.from(curtainWindows.entries())) {
      if (!activeIds.has(key)) {
        destroyWindowSync(win);
        curtainWindows.delete(key);
      }
    }
  }

  function attachDisplayListeners() {
    if (displayListenersAttached || !screen || typeof screen.on !== 'function') return;
    screen.on('display-added', syncCurtainDisplays);
    screen.on('display-removed', syncCurtainDisplays);
    screen.on('display-metrics-changed', syncCurtainDisplays);
    displayListenersAttached = true;
  }

  function detachDisplayListeners() {
    if (!displayListenersAttached || !screen || typeof screen.removeListener !== 'function') return;
    try {
      screen.removeListener('display-added', syncCurtainDisplays);
      screen.removeListener('display-removed', syncCurtainDisplays);
      screen.removeListener('display-metrics-changed', syncCurtainDisplays);
    } catch {}
    displayListenersAttached = false;
  }

  function disable(reason = 'manual') {
    const wasActive = active || curtainWindows.size > 0;
    detachDisplayListeners();
    for (const win of curtainWindows.values()) {
      destroyWindowSync(win);
    }
    curtainWindows.clear();
    active = false;
    openedBy = '';
    lastReason = typeof reason === 'string' && reason ? reason : 'manual';
    if (wasActive) {
      emitState();
    }
    return { ok: true, wasActive, state: getState() };
  }

  function enable({ source = 'host' } = {}) {
    const normalizedSource = source === 'remote' ? 'remote' : 'host';
    if (!supported) {
      lastReason = 'unsupported_os_build';
      return { ok: false, reason: 'unsupported_os_build', state: getState() };
    }
    if (normalizedSource === 'remote' && !getAllowRemote()) {
      lastReason = 'remote_privacy_not_allowed';
      return { ok: false, reason: 'remote_privacy_not_allowed', state: getState() };
    }
    const gate = getSessionGate() || {};
    if (!gate.hasActiveSession) {
      lastReason = 'no_active_session';
      return { ok: false, reason: 'no_active_session', state: getState() };
    }
    if (gate.mediaMode !== 'av') {
      lastReason = 'data_only_mode';
      return { ok: false, reason: 'data_only_mode', state: getState() };
    }
    if (!gate.authoritativeControlEnabled) {
      lastReason = 'view_only_mode';
      return { ok: false, reason: 'view_only_mode', state: getState() };
    }
    if (gate.ephemeral) {
      lastReason = 'ephemeral_session';
      return { ok: false, reason: 'ephemeral_session', state: getState() };
    }
    if (!BrowserWindow || !screen || typeof screen.getAllDisplays !== 'function') {
      lastReason = 'window_api_unavailable';
      return { ok: false, reason: 'window_api_unavailable', state: getState() };
    }

    if (active) {
      return { ok: true, state: getState() };
    }

    try {
      active = true;
      openedBy = normalizedSource;
      lastReason = '';
      syncCurtainDisplays();
      if (curtainWindows.size === 0) {
        active = false;
        openedBy = '';
        lastReason = 'no_displays';
        return { ok: false, reason: 'no_displays', state: getState() };
      }
      attachDisplayListeners();
      emitState();
      return { ok: true, state: getState() };
    } catch (err) {
      disable('create_failed');
      return {
        ok: false,
        reason: (err && err.message) || 'create_failed',
        state: getState(),
      };
    }
  }

  function notifyPolicyChanged() {
    if (active && !getAllowRemote()) {
      // Immediately dismiss any active curtain when Host disables remote privacy permission
      // so no dangling curtain remains, and push updated state to Viewer.
      disable('remote_policy_disabled');
      return getState();
    }
    emitState();
    return getState();
  }

  return {
    isSupported: () => supported,
    getState,
    enable,
    disable,
    notifyPolicyChanged,
    getActiveWindowCount: () => curtainWindows.size,
  };
}

module.exports = {
  MIN_WINDOWS_PRIVACY_BUILD,
  parseWindowsBuild,
  isPrivacyCurtainSupported,
  createPrivacyCurtainManager,
};
