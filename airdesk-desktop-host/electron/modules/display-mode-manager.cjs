/**
 * AirDesk Driverless Dynamic Display Mode Manager (v0.21.0 Phase D1.2).
 *
 * Pure state machine with full dependency injection (zero Electron / Node OS coupling).
 * Enforces:
 *   1. Authoritative session/control/ephemeral/mediaMode/platform gating
 *   2. Aspect-ratio recommendation (<= 2% tolerance) with honest fallback (never forces non-EDID modes)
 *   3. 15s confirmation countdown with automatic revert on timeout
 *   4. Automatic revert on emergency_stop, session:close, 20s disconnect timeout, and app will-quit
 */

function pickRecommendedModes(modes, viewerWidth, viewerHeight) {
  const safeModes = Array.isArray(modes)
    ? modes
        .filter(
          (m) =>
            m &&
            Number.isFinite(Number(m.width)) &&
            Number.isFinite(Number(m.height)) &&
            Number(m.width) >= 800 &&
            Number(m.height) >= 600
        )
        .map((m) => ({
          width: Math.round(Number(m.width)),
          height: Math.round(Number(m.height)),
          refreshRate: Math.max(1, Math.round(Number(m.refreshRate) || 60)),
        }))
    : [];

  const vw = Number(viewerWidth);
  const vh = Number(viewerHeight);
  const hasViewerDims = Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0;
  if (!hasViewerDims || safeModes.length === 0) {
    return {
      exactAspectMatch: false,
      recommendedMode: null,
      fallbackNotice:
        safeModes.length === 0
          ? '未检测到可切换的合法原生分辨率模式。'
          : '',
      modes: safeModes.map((m) => ({
        ...m,
        aspectMatch: false,
        recommended: false,
      })),
    };
  }

  const viewerAspect = vw / vh;
  const scored = safeModes.map((m) => {
    const aspect = m.width / m.height;
    const aspectDiff = Math.abs(aspect - viewerAspect) / viewerAspect;
    const exactAspect = aspectDiff <= 0.02;
    const dimDiff = Math.abs(m.width - vw) + Math.abs(m.height - vh);
    return {
      ...m,
      aspectDiff,
      exactAspect,
      dimDiff,
    };
  });

  const exactCandidates = scored.filter((m) => m.exactAspect);
  let best = null;
  let exactAspectMatch = false;

  if (exactCandidates.length > 0) {
    exactAspectMatch = true;
    exactCandidates.sort((a, b) => {
      if (a.dimDiff !== b.dimDiff) return a.dimDiff - b.dimDiff;
      if (b.refreshRate !== a.refreshRate) return b.refreshRate - a.refreshRate;
      return b.width * b.height - a.width * a.height;
    });
    best = exactCandidates[0];
  } else {
    const fallbackCandidates = scored.slice().sort((a, b) => {
      if (Math.abs(a.aspectDiff - b.aspectDiff) > 0.005) {
        return a.aspectDiff - b.aspectDiff;
      }
      if (a.dimDiff !== b.dimDiff) return a.dimDiff - b.dimDiff;
      return b.refreshRate - a.refreshRate;
    });
    best = fallbackCandidates[0] || null;
  }

  const annotated = scored.map((m) => ({
    width: m.width,
    height: m.height,
    refreshRate: m.refreshRate,
    aspectMatch: m.exactAspect,
    recommended:
      exactAspectMatch &&
      best !== null &&
      m.width === best.width &&
      m.height === best.height &&
      m.refreshRate === best.refreshRate,
  }));

  return {
    exactAspectMatch,
    recommendedMode: exactAspectMatch && best
      ? { width: best.width, height: best.height, refreshRate: best.refreshRate }
      : null,
    fallbackNotice: exactAspectMatch
      ? ''
      : '被控端物理显示器未提供与本机同比例的原生分辨率（未强写非枚举分辨率），以下为驱动支持的合法模式。',
    modes: annotated,
  };
}

function createDisplayModeManager({
  platform = process.platform,
  getSessionState = () => ({
    hasActiveSession: false,
    authoritativeControlEnabled: false,
    ephemeral: false,
    mediaMode: 'av',
  }),
  sendToUserHelper = () => false,
  onStateChange = () => {},
  onDisplayChanged = () => {},
  confirmTimeoutMs = 15000,
  disconnectRevertMs = 20000,
  requestTimeoutMs = 5000,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let reqSeq = 0;
  const pendingRequests = new Map();

  let status = 'idle';
  const modifiedDisplays = new Map();
  let pendingDeviceName = '';
  let lastDeviceName = '';
  let lastCurrentMode = null;
  let confirmDeadlineMs = 0;
  let confirmTimer = null;
  let disconnectTimer = null;

  function clearConfirmTimer() {
    if (confirmTimer !== null) {
      clearTimer(confirmTimer);
      confirmTimer = null;
    }
  }

  function clearDisconnectTimer() {
    if (disconnectTimer !== null) {
      clearTimer(disconnectTimer);
      disconnectTimer = null;
    }
  }

  function getState() {
    const focusDev = pendingDeviceName || lastDeviceName || '';
    const focusEntry = focusDev ? modifiedDisplays.get(focusDev) || null : null;
    const remainingMs =
      status === 'pending_confirm' && confirmDeadlineMs > 0
        ? Math.max(0, confirmDeadlineMs - now())
        : 0;
    return {
      status,
      deviceName: focusDev,
      currentMode: focusEntry?.currentMode
        ? { ...focusEntry.currentMode }
        : lastCurrentMode
          ? { ...lastCurrentMode }
          : null,
      originalMode: focusEntry?.originalMode ? { ...focusEntry.originalMode } : null,
      confirmDeadlineMs,
      confirmRemainingMs: remainingMs,
      hasModifiedMode: modifiedDisplays.size > 0,
      modifiedDevices: Array.from(modifiedDisplays.entries()).map(([dev, item]) => ({
        deviceName: dev,
        originalMode: item.originalMode ? { ...item.originalMode } : null,
        currentMode: item.currentMode ? { ...item.currentMode } : null,
        confirmed: Boolean(item.confirmed),
      })),
    };
  }

  function emitState() {
    try {
      onStateChange(getState());
    } catch {}
  }

  function checkPermission({ requireControl = true } = {}) {
    if (platform !== 'win32') {
      return { ok: false, reason: 'unsupported_platform' };
    }
    const s = getSessionState() || {};
    if (!s.hasActiveSession) {
      return { ok: false, reason: 'no_active_session' };
    }
    if (s.mediaMode && s.mediaMode !== 'av') {
      return { ok: false, reason: 'data_only_session' };
    }
    if (requireControl) {
      if (!s.authoritativeControlEnabled) {
        return { ok: false, reason: 'control_disabled' };
      }
      if (s.ephemeral) {
        return { ok: false, reason: 'ephemeral_forbidden' };
      }
    }
    return { ok: true, reason: '' };
  }

  function sendHelperRequest(payload) {
    const reqId = `dm_${++reqSeq}_${now()}`;
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        pendingRequests.delete(reqId);
        resolve({ ok: false, error: 'helper_timeout' });
      }, requestTimeoutMs);
      pendingRequests.set(reqId, {
        resolve: (res) => {
          clearTimer(timer);
          resolve(res);
        },
      });
      const sent = sendToUserHelper({ ...payload, reqId });
      if (!sent) {
        clearTimer(timer);
        pendingRequests.delete(reqId);
        resolve({ ok: false, error: 'helper_unavailable' });
      }
    });
  }

  function handleHelperEvent(evt) {
    if (!evt || typeof evt !== 'object') return false;
    if (evt.event !== 'display_modes_result' && evt.event !== 'display_mode_changed') {
      return false;
    }
    const reqId = typeof evt.reqId === 'string' ? evt.reqId : '';
    if (reqId && pendingRequests.has(reqId)) {
      const entry = pendingRequests.get(reqId);
      pendingRequests.delete(reqId);
      entry.resolve(evt);
    }
    return true;
  }

  async function requestModes({ deviceName = '', bounds = null, viewerWidth = 0, viewerHeight = 0 } = {}) {
    const perm = checkPermission({ requireControl: false });
    if (!perm.ok) {
      return { ok: false, error: perm.reason, state: getState() };
    }
    const payload = { t: 'sys:display_modes' };
    if (deviceName) payload.deviceName = String(deviceName);
    if (bounds && typeof bounds === 'object') {
      if (Number.isFinite(Number(bounds.x))) payload.px = Math.round(Number(bounds.x));
      if (Number.isFinite(Number(bounds.y))) payload.py = Math.round(Number(bounds.y));
      if (Number.isFinite(Number(bounds.width))) payload.pw = Math.round(Number(bounds.width));
      if (Number.isFinite(Number(bounds.height))) payload.ph = Math.round(Number(bounds.height));
    }
    const res = await sendHelperRequest(payload);
    if (!res || !res.ok) {
      return {
        ok: false,
        error: (res && res.error) || 'enum_failed',
        state: getState(),
      };
    }
    const picked = pickRecommendedModes(res.modes, viewerWidth, viewerHeight);
    return {
      ok: true,
      deviceName: res.deviceName || '',
      current: res.current || null,
      modes: picked.modes,
      exactAspectMatch: picked.exactAspectMatch,
      recommendedMode: picked.recommendedMode,
      fallbackNotice: picked.fallbackNotice,
      state: getState(),
    };
  }

  async function setMode({ deviceName = '', bounds = null, width, height, refreshRate = 0 } = {}) {
    const perm = checkPermission({ requireControl: true });
    if (!perm.ok) {
      return { ok: false, error: perm.reason, state: getState() };
    }
    const w = Math.round(Number(width));
    const h = Math.round(Number(height));
    const hz = Math.round(Number(refreshRate) || 0);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 800 || h < 600) {
      return { ok: false, error: 'invalid_mode', state: getState() };
    }

    if (
      status === 'pending_confirm' &&
      pendingDeviceName &&
      deviceName &&
      pendingDeviceName !== deviceName
    ) {
      await revertMode('reverted_superseded', { deviceName: pendingDeviceName });
    }

    const payload = { t: 'sys:display_set_mode', width: w, height: h, refreshRate: hz };
    if (deviceName) payload.deviceName = String(deviceName);
    if (bounds && typeof bounds === 'object') {
      if (Number.isFinite(Number(bounds.x))) payload.px = Math.round(Number(bounds.x));
      if (Number.isFinite(Number(bounds.y))) payload.py = Math.round(Number(bounds.y));
      if (Number.isFinite(Number(bounds.width))) payload.pw = Math.round(Number(bounds.width));
      if (Number.isFinite(Number(bounds.height))) payload.ph = Math.round(Number(bounds.height));
    }

    const res = await sendHelperRequest(payload);
    if (!res || !res.ok) {
      return {
        ok: false,
        error: (res && res.error) || 'set_mode_failed',
        state: getState(),
      };
    }

    const dev = res.deviceName || deviceName || lastDeviceName || 'default';
    if (status === 'pending_confirm' && pendingDeviceName && pendingDeviceName !== dev) {
      await revertMode('reverted_superseded', { deviceName: pendingDeviceName });
    }

    clearConfirmTimer();
    clearDisconnectTimer();

    const nextMode = res.mode
      ? { ...res.mode }
      : { width: w, height: h, refreshRate: hz || 60 };
    const existing = modifiedDisplays.get(dev);
    if (!existing) {
      modifiedDisplays.set(dev, {
        originalMode: res.original ? { ...res.original } : null,
        currentMode: nextMode,
        confirmed: false,
      });
    } else {
      modifiedDisplays.set(dev, {
        originalMode: existing.originalMode || (res.original ? { ...res.original } : null),
        currentMode: nextMode,
        confirmed: false,
      });
    }

    pendingDeviceName = dev;
    lastDeviceName = dev;
    lastCurrentMode = nextMode;
    status = 'pending_confirm';
    confirmDeadlineMs = now() + confirmTimeoutMs;

    confirmTimer = setTimer(() => {
      confirmTimer = null;
      if (status === 'pending_confirm' && pendingDeviceName === dev) {
        revertMode('reverted_timeout', { deviceName: dev }).catch(() => {});
      }
    }, confirmTimeoutMs);

    try {
      onDisplayChanged({ action: 'set', deviceName: dev, mode: nextMode });
    } catch {}
    emitState();
    return { ok: true, state: getState() };
  }

  function confirmMode() {
    const perm = checkPermission({ requireControl: true });
    if (!perm.ok) {
      return { ok: false, error: perm.reason, state: getState() };
    }
    if (status !== 'pending_confirm' || !pendingDeviceName || !modifiedDisplays.has(pendingDeviceName)) {
      return { ok: false, error: 'not_pending_confirm', state: getState() };
    }
    clearConfirmTimer();
    const entry = modifiedDisplays.get(pendingDeviceName);
    modifiedDisplays.set(pendingDeviceName, {
      ...entry,
      confirmed: true,
    });
    lastDeviceName = pendingDeviceName;
    lastCurrentMode = entry.currentMode ? { ...entry.currentMode } : lastCurrentMode;
    pendingDeviceName = '';
    confirmDeadlineMs = 0;
    status = 'confirmed';
    emitState();
    return { ok: true, state: getState() };
  }

  async function revertMode(reason = 'reverted_manual', { deviceName = '', requireControl = false } = {}) {
    if (requireControl) {
      const perm = checkPermission({ requireControl: true });
      if (!perm.ok) {
        return { ok: false, error: perm.reason, state: getState() };
      }
    }
    const targetDev = typeof deviceName === 'string' ? deviceName : '';
    if (modifiedDisplays.size === 0) {
      clearConfirmTimer();
      clearDisconnectTimer();
      pendingDeviceName = '';
      status = 'idle';
      confirmDeadlineMs = 0;
      return { ok: true, reverted: false, state: getState() };
    }

    if (targetDev) {
      if (!modifiedDisplays.has(targetDev)) {
        return { ok: true, reverted: false, state: getState() };
      }
      if (pendingDeviceName === targetDev) {
        clearConfirmTimer();
        pendingDeviceName = '';
        confirmDeadlineMs = 0;
      }
      const entry = modifiedDisplays.get(targetDev);
      const prevOrig = entry && entry.originalMode ? { ...entry.originalMode } : null;
      modifiedDisplays.delete(targetDev);
      lastDeviceName = targetDev;
      lastCurrentMode = prevOrig;
      status = reason;
      if (modifiedDisplays.size === 0) {
        clearDisconnectTimer();
      }

      await sendHelperRequest({ t: 'sys:display_revert_mode', deviceName: targetDev });

      try {
        onDisplayChanged({ action: 'revert', reason, deviceName: targetDev, mode: prevOrig });
      } catch {}
      emitState();
      return { ok: true, reverted: true, state: getState() };
    }

    clearConfirmTimer();
    clearDisconnectTimer();
    const entries = Array.from(modifiedDisplays.entries());
    modifiedDisplays.clear();
    pendingDeviceName = '';
    confirmDeadlineMs = 0;
    status = reason;
    if (entries.length === 1) {
      lastDeviceName = entries[0][0];
      lastCurrentMode = entries[0][1].originalMode ? { ...entries[0][1].originalMode } : null;
    } else {
      lastCurrentMode = null;
    }

    await sendHelperRequest({ t: 'sys:display_revert_mode', deviceName: '' });

    try {
      onDisplayChanged({ action: 'revert', reason, deviceName: '', mode: lastCurrentMode });
    } catch {}
    emitState();
    return { ok: true, reverted: true, state: getState() };
  }

  function onEmergencyStop() {
    if (modifiedDisplays.size === 0) {
      return Promise.resolve({ ok: true, reverted: false, state: getState() });
    }
    return revertMode('reverted_emergency_stop');
  }

  function onSessionClose() {
    if (modifiedDisplays.size === 0) {
      return Promise.resolve({ ok: true, reverted: false, state: getState() });
    }
    return revertMode('reverted_session_close');
  }

  function onTransportDisconnected() {
    if (modifiedDisplays.size === 0) return;
    clearDisconnectTimer();
    disconnectTimer = setTimer(() => {
      disconnectTimer = null;
      if (modifiedDisplays.size > 0) {
        revertMode('reverted_disconnect_timeout').catch(() => {});
      }
    }, disconnectRevertMs);
  }

  function onTransportReconnected() {
    clearDisconnectTimer();
  }

  function onAppQuit() {
    clearConfirmTimer();
    clearDisconnectTimer();
    if (modifiedDisplays.size === 0) return false;
    modifiedDisplays.clear();
    pendingDeviceName = '';
    status = 'reverted_app_quit';
    confirmDeadlineMs = 0;
    lastCurrentMode = null;
    return Boolean(sendToUserHelper({ t: 'sys:display_revert_mode', deviceName: '' }));
  }

  function destroy() {
    clearConfirmTimer();
    clearDisconnectTimer();
    pendingRequests.clear();
  }

  return {
    checkPermission,
    requestModes,
    setMode,
    confirmMode,
    revertMode,
    handleHelperEvent,
    onEmergencyStop,
    onSessionClose,
    onTransportDisconnected,
    onTransportReconnected,
    onAppQuit,
    getState,
    destroy,
  };
}

module.exports = {
  pickRecommendedModes,
  createDisplayModeManager,
};
