// Pure UI/input state machines for viewer cursor UX & stall/anti-cheat detection.
// Zero DOM dependencies; safe to import in both Electron renderer and Node tests.

function hypot2(dx, dy) {
  return Math.hypot(Number(dx) || 0, Number(dy) || 0);
}

/**
 * Detects when the viewer continuously sends absolute mouse movements (`m:abs`)
 * and receives fresh `cursor:pos` telemetry from the host, yet the remote OS
 * cursor stays motionless (typical of kernel anti-cheat like Vanguard/ACE
 * silently dropping user-mode SendInput, or games requiring relative Pointer Lock).
 */
export function createCursorStallDetector({
  nowFn = () => Date.now(),
  onStateChange = null,
  minAbsTravel = 0.08,
  minDistanceFromRemote = 0.04,
  remoteMoveClearThreshold = 0.008,
  remoteStallMaxJitter = 0.004,
  minFreshPosSamples = 3,
  idleExpireMs = 1500,
  cooldownMs = 60000,
} = {}) {
  let status = 'idle'; // 'idle' | 'probing' | 'stalled' | 'cooldown'
  let lastRemotePos = null; // { x, y, at }
  let probeStartAt = 0;
  let probeBaseRemote = null;
  let probeFreshSamples = 0;
  let probeMaxRemoteDisp = 0;
  let probeAbsTravel = 0;
  let lastAbsPoint = null;
  let lastAbsAt = 0;
  let lastRttMs = 60;
  let cooldownUntil = 0;

  function emitState() {
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(getState());
      } catch {}
    }
  }

  function setStatus(next) {
    if (status === next) return;
    status = next;
    emitState();
  }

  function clearProbe() {
    probeStartAt = 0;
    probeBaseRemote = null;
    probeFreshSamples = 0;
    probeMaxRemoteDisp = 0;
    probeAbsTravel = 0;
    lastAbsPoint = null;
    lastAbsAt = 0;
  }

  function reset() {
    clearProbe();
    lastRemotePos = null;
    cooldownUntil = 0;
    setStatus('idle');
  }

  function dismiss() {
    const now = nowFn();
    clearProbe();
    cooldownUntil = now + cooldownMs;
    setStatus('cooldown');
  }

  function recordRemoteCursorPos(x, y) {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return getState();
    const now = nowFn();
    const prevRemote = lastRemotePos;
    lastRemotePos = { x: nx, y: ny, at: now };

    if (status === 'stalled' || status === 'cooldown') {
      const ref = probeBaseRemote || prevRemote;
      if (ref && hypot2(nx - ref.x, ny - ref.y) >= remoteMoveClearThreshold) {
        clearProbe();
        cooldownUntil = 0;
        setStatus('idle');
      }
      return getState();
    }

    if (status === 'probing') {
      if (now - lastAbsAt > idleExpireMs) {
        clearProbe();
        setStatus('idle');
        return getState();
      }
      if (!probeBaseRemote) {
        probeBaseRemote = { x: nx, y: ny };
        return getState();
      }
      const disp = hypot2(nx - probeBaseRemote.x, ny - probeBaseRemote.y);
      if (disp > probeMaxRemoteDisp) probeMaxRemoteDisp = disp;
      const rttSettleMs = Math.max(60, Math.min(200, lastRttMs));
      if (now - probeStartAt >= rttSettleMs) {
        probeFreshSamples += 1;
      }
      if (disp >= remoteMoveClearThreshold) {
        clearProbe();
        setStatus('idle');
      }
    }
    return getState();
  }

  function recordAbsSent(
    x,
    y,
    { rttMs = 60, controlEnabled = true, pointerLocked = false, secureDesktop = false } = {}
  ) {
    if (!controlEnabled || pointerLocked || secureDesktop) {
      if (status !== 'idle') {
        clearProbe();
        cooldownUntil = 0;
        setStatus('idle');
      } else {
        clearProbe();
      }
      return getState();
    }
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return getState();

    const now = nowFn();
    if (status === 'cooldown') {
      if (now >= cooldownUntil) {
        cooldownUntil = 0;
        setStatus('idle');
      } else {
        return getState();
      }
    }
    if (status === 'stalled') {
      lastAbsPoint = { x: nx, y: ny };
      lastAbsAt = now;
      return getState();
    }

    if (lastAbsAt > 0 && now - lastAbsAt > idleExpireMs) {
      clearProbe();
      setStatus('idle');
    }

    if (lastAbsPoint) {
      probeAbsTravel += hypot2(nx - lastAbsPoint.x, ny - lastAbsPoint.y);
    }
    lastAbsPoint = { x: nx, y: ny };
    lastAbsAt = now;

    if (!lastRemotePos) return getState();

    const distFromRemote = hypot2(nx - lastRemotePos.x, ny - lastRemotePos.y);
    if (status === 'idle') {
      if (probeAbsTravel >= minAbsTravel && distFromRemote >= minDistanceFromRemote) {
        probeStartAt = now;
        probeBaseRemote = { x: lastRemotePos.x, y: lastRemotePos.y };
        probeFreshSamples = 0;
        probeMaxRemoteDisp = 0;
        setStatus('probing');
      }
      return getState();
    }

    if (status === 'probing') {
      const safeRtt = Number.isFinite(Number(rttMs)) && Number(rttMs) > 0 ? Number(rttMs) : 60;
      lastRttMs = safeRtt;
      const durationGateMs = Math.min(1800, Math.max(700, 3 * safeRtt));
      const posIsFresh = lastRemotePos && now - lastRemotePos.at <= 300;
      if (
        now - probeStartAt >= durationGateMs &&
        posIsFresh &&
        probeFreshSamples >= minFreshPosSamples &&
        probeMaxRemoteDisp < remoteStallMaxJitter &&
        distFromRemote >= minDistanceFromRemote
      ) {
        setStatus('stalled');
      }
    }
    return getState();
  }

  function getState() {
    return {
      status,
      stalled: status === 'stalled',
    };
  }

  return {
    recordAbsSent,
    recordRemoteCursorPos,
    dismiss,
    reset,
    getState,
  };
}

/**
 * Manages the non-intrusive hint bar when the remote app hides the OS cursor
 * (`cursor:shape === 'none'`, common in games using custom in-game cursors).
 * Requires both sustained 'none' (>= 450ms) and local pointer activity so
 * Windows "hide pointer while typing" never triggers false positives.
 */
export function createHiddenCursorHintController({
  nowFn = () => Date.now(),
  onStateChange = null,
  sustainMs = 450,
} = {}) {
  let shape = 'default';
  let noneSinceMs = 0;
  let pointerMovedDuringNone = false;
  let dismissedForCurrentNone = false;
  let visible = false;

  function emitState() {
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(getState());
      } catch {}
    }
  }

  function setVisible(next) {
    const v = Boolean(next);
    if (visible === v) return;
    visible = v;
    emitState();
  }

  function evaluate({ controlEnabled = true, pointerLocked = false, secureDesktop = false } = {}) {
    if (!controlEnabled || pointerLocked || secureDesktop || shape !== 'none' || dismissedForCurrentNone) {
      setVisible(false);
      return getState();
    }
    const now = nowFn();
    if (pointerMovedDuringNone && noneSinceMs > 0 && now - noneSinceMs >= sustainMs) {
      setVisible(true);
    }
    return getState();
  }

  function setRemoteShape(nextShape, ctx = {}) {
    const normalized = typeof nextShape === 'string' && nextShape ? nextShape : 'default';
    if (normalized !== 'none') {
      shape = normalized;
      noneSinceMs = 0;
      pointerMovedDuringNone = false;
      dismissedForCurrentNone = false;
      setVisible(false);
      return getState();
    }
    if (shape !== 'none') {
      shape = 'none';
      noneSinceMs = nowFn();
      pointerMovedDuringNone = false;
      dismissedForCurrentNone = false;
    }
    return evaluate(ctx);
  }

  function recordUserPointerActivity(ctx = {}) {
    if (shape !== 'none') return getState();
    pointerMovedDuringNone = true;
    return evaluate(ctx);
  }

  function dismiss() {
    dismissedForCurrentNone = true;
    setVisible(false);
    return getState();
  }

  function reset() {
    shape = 'default';
    noneSinceMs = 0;
    pointerMovedDuringNone = false;
    dismissedForCurrentNone = false;
    setVisible(false);
    return getState();
  }

  function getState() {
    return { visible, shape };
  }

  return {
    setRemoteShape,
    recordUserPointerActivity,
    evaluate,
    dismiss,
    reset,
    getState,
  };
}

/**
 * Decides whether the viewer should display the zero-latency local OS cursor
 * in Mach Native mode (WAN RTT > 25ms by default to avoid 100ms+ cursor lag feel,
 * or whenever explicitly enabled by the user).
 */
export function shouldShowLocalCursorInMach({
  rttMs = null,
  showLocalCursorInMach = null,
  showLocalCursorMode = 'auto',
  lastRemoteCursorShape = 'default',
  prevShowLocal = null,
} = {}) {
  if (lastRemoteCursorShape === 'none') return false;
  if (showLocalCursorMode === 'show' || showLocalCursorInMach === true) return true;
  if (showLocalCursorMode === 'hide' || showLocalCursorInMach === false) return false;
  const rtt = Number(rttMs);
  if (!Number.isFinite(rtt)) return Boolean(prevShowLocal);
  // Hysteresis band (18ms..30ms) prevents cursor flicker on borderline Wi-Fi links.
  if (rtt > 30) return true;
  if (rtt < 18) return false;
  return typeof prevShowLocal === 'boolean' ? prevShowLocal : rtt > 25;
}

/**
 * Decides whether the remote Mach Native sidecar should composite the Windows
 * hardware cursor into the encoded video stream. Disabling remote compositing
 * when the viewer already renders the zero-latency local OS cursor eliminates
 * both double-cursors and the per-frame DXGI GPU->CPU readback stall.
 */
export function shouldCompositeRemoteCursor({
  machNativeActive = false,
  pointerLocked = false,
  rttMs = null,
  showLocalCursorInMach = null,
  showLocalCursorMode = 'auto',
  lastRemoteCursorShape = 'default',
  prevShowLocal = null,
} = {}) {
  if (!machNativeActive) return true;
  if (pointerLocked || lastRemoteCursorShape === 'none') return true;
  return !shouldShowLocalCursorInMach({
    rttMs,
    showLocalCursorInMach,
    showLocalCursorMode,
    lastRemoteCursorShape,
    prevShowLocal,
  });
}

/**
 * Unified single-source-of-truth priority table for `viewerVideo.style.cursor`.
 * Returns `null` when pointerLock is active (caller should not overwrite CSS).
 */
export function resolveViewerCursorStyle({
  connected = false,
  controlEnabled = false,
  pointerLocked = false,
  inputStalled = false,
  machNativeActive = false,
  machFirstFrameRendered = false,
  showLocalCursorInMach = null,
  showLocalCursorMode = 'auto',
  rttMs = null,
  lastRemoteCursorShape = 'default',
  prevShowLocal = null,
  normalizeShape = (s) => (typeof s === 'string' && s ? s : 'default'),
} = {}) {
  if (!connected || !controlEnabled) return 'default';
  if (pointerLocked) return null;
  if (inputStalled) return 'default';
  const normalizedShape = normalizeShape(lastRemoteCursorShape);
  const remoteHidden = lastRemoteCursorShape === 'none' || normalizedShape === 'none';
  if (machNativeActive && machFirstFrameRendered) {
    if (remoteHidden) {
      return showLocalCursorMode === 'hide' || showLocalCursorInMach === false ? 'none' : 'default';
    }
    const showLocal = shouldShowLocalCursorInMach({
      rttMs,
      showLocalCursorInMach,
      showLocalCursorMode,
      lastRemoteCursorShape,
      prevShowLocal,
    });
    if (!showLocal) return 'none';
  }
  if (remoteHidden) return 'default';
  return normalizedShape;
}

/**
 * Pure state machine for symmetric Exclusive Mode Escape handling:
 * - Short tap (< shortTapMaxMs, default 500ms): forwards a clean Escape tap to remote PC without toggling Exclusive Mode.
 * - Mid-hold cancellation (shortTapMaxMs .. holdDurationMs - 1): hides progress overlay, cancels action, does NOT fire remote Escape.
 * - Sustained hold (>= holdDurationMs, default 3333ms): triggers onHoldComplete(mode) ('enter' | 'exit') cleanly without sending stuck Escape.
 * - Any cancel() (blur / disconnect / Ctrl+Alt+Shift+L/F) clears all timers immediately.
 */
export function createEscapeHoldExitController({
  holdDurationMs = 3333,
  showProgressDelayMs = 300,
  shortTapMaxMs = 500,
  nowFn = () => Date.now(),
  setTimerFn = (fn, ms) => setTimeout(fn, ms),
  clearTimerFn = (id) => clearTimeout(id),
  onProgressStateChange = () => {},
  onShortTapEscape = () => {},
  onHoldExit = () => {},
  onHoldComplete = null,
} = {}) {
  let holding = false;
  let holdStartedAt = 0;
  let progressVisible = false;
  let activeMode = 'exit';
  let showTimerId = null;
  let exitTimerId = null;

  function clearTimers() {
    if (showTimerId !== null) {
      clearTimerFn(showTimerId);
      showTimerId = null;
    }
    if (exitTimerId !== null) {
      clearTimerFn(exitTimerId);
      exitTimerId = null;
    }
  }

  function emitProgress(visible) {
    if (progressVisible === visible) return;
    progressVisible = visible;
    try {
      onProgressStateChange(sampleProgress());
    } catch {}
  }

  function sampleProgress() {
    if (!holding) {
      return {
        holding: false,
        visible: false,
        mode: activeMode,
        elapsedMs: 0,
        remainingMs: holdDurationMs,
        progress: 0,
      };
    }
    const elapsedMs = Math.max(0, nowFn() - holdStartedAt);
    const remainingMs = Math.max(0, holdDurationMs - elapsedMs);
    const progress = holdDurationMs > 0 ? Math.min(1, elapsedMs / holdDurationMs) : 1;
    return {
      holding: true,
      visible: progressVisible,
      mode: activeMode,
      elapsedMs,
      remainingMs,
      progress,
    };
  }

  function handleKeyDown({ repeat = false, mode = 'exit' } = {}) {
    if (repeat || holding) return false;
    holding = true;
    activeMode = mode === 'enter' ? 'enter' : 'exit';
    holdStartedAt = nowFn();
    progressVisible = false;
    clearTimers();
    showTimerId = setTimerFn(() => {
      showTimerId = null;
      if (!holding) return;
      emitProgress(true);
    }, showProgressDelayMs);
    exitTimerId = setTimerFn(() => {
      exitTimerId = null;
      if (!holding) return;
      const completedMode = activeMode;
      holding = false;
      holdStartedAt = 0;
      clearTimers();
      emitProgress(false);
      if (typeof onHoldComplete === 'function') {
        try {
          onHoldComplete(completedMode);
        } catch {}
      }
      if (completedMode === 'exit') {
        try {
          onHoldExit();
        } catch {}
      }
    }, holdDurationMs);
    return true;
  }

  function handleKeyUp() {
    if (!holding) return false;
    const elapsedMs = Math.max(0, nowFn() - holdStartedAt);
    holding = false;
    holdStartedAt = 0;
    clearTimers();
    emitProgress(false);
    if (elapsedMs < shortTapMaxMs) {
      try {
        onShortTapEscape();
      } catch {}
      return 'short_tap';
    }
    return 'cancelled';
  }

  function cancel() {
    const wasActive = holding || progressVisible || showTimerId !== null || exitTimerId !== null;
    holding = false;
    holdStartedAt = 0;
    clearTimers();
    if (progressVisible) {
      emitProgress(false);
    }
    return wasActive;
  }

  return {
    handleKeyDown,
    handleKeyUp,
    cancel,
    sampleProgress,
    isHolding: () => holding,
  };
}
