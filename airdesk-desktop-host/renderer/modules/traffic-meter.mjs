// AirDesk — Pure traffic metering & formatting helper (resilient to ICE restart & live engine switch)

export function formatTrafficBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 1 : 2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTrafficRate(bytesPerSec) {
  const n = Math.max(0, Number(bytesPerSec) || 0);
  if (n < 1024) return `${Math.round(n)} B/s`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB/s`;
  return `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 1 : 2)} MB/s`;
}

export function formatTrafficDuration(durationMs) {
  const totalSec = Math.max(0, Math.round((Number(durationMs) || 0) / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}小时${remMins}分` : `${hrs}小时`;
}

export function createTrafficMeter({ nowFn = () => Date.now() } = {}) {
  let active = false;
  let sessionId = '';
  let hostLabel = '';
  let hostId = '';
  let engineMode = 'cruise';
  let route = '';
  let startedAtMs = 0;

  let baseRxBytes = 0;
  let baseTxBytes = 0;
  const pairBytes = new Map();

  let lastSampleAtMs = 0;

  let rxBytesPerSec = 0;
  let txBytesPerSec = 0;

  function sumPairBytes() {
    let segRx = 0;
    let segTx = 0;
    for (const entry of pairBytes.values()) {
      segRx += entry.rx;
      segTx += entry.tx;
    }
    return { segRx, segTx };
  }

  function startSession({ hostLabel: label = '', hostId: hid = '', engineMode: mode = 'cruise', route: r = '' } = {}) {
    const now = nowFn();
    active = true;
    sessionId = `${now}-${Math.random().toString(36).slice(2, 8)}`;
    hostLabel = String(label || hid || '远程电脑').slice(0, 64);
    hostId = String(hid || '').slice(0, 128);
    engineMode = mode === 'mach' ? 'mach' : 'cruise';
    route = String(r || '').slice(0, 32);
    startedAtMs = now;
    baseRxBytes = 0;
    baseTxBytes = 0;
    pairBytes.clear();
    lastSampleAtMs = now;
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
  }

  function updateMeta({ hostLabel: label, hostId: hid, engineMode: mode, route: r } = {}) {
    if (!active) return;
    if (typeof label === 'string' && label.trim()) hostLabel = label.trim().slice(0, 64);
    if (typeof hid === 'string' && hid.trim()) hostId = hid.trim().slice(0, 128);
    if (mode === 'mach' || mode === 'cruise') engineMode = mode;
    if (typeof r === 'string' && r.trim()) route = r.trim().slice(0, 32);
  }

  // Call when PeerConnection resets during the same logical session (e.g. Cruise <-> Mach switch)
  function commitSegment() {
    if (!active) return;
    const { segRx, segTx } = sumPairBytes();
    baseRxBytes += segRx;
    baseTxBytes += segTx;
    pairBytes.clear();
    lastSampleAtMs = nowFn();
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
  }

  // Feeds monotonic transport counters (e.g. candidate-pair bytesReceived/bytesSent).
  // Tracking per pairId prevents double-counting when WebRTC briefly jitters between multiple succeeded pairs.
  function updateCounters(rawRxBytes, rawTxBytes, pairId = '') {
    if (!active) return getSnapshot();
    const now = nowFn();
    const rx = Math.max(0, Number(rawRxBytes) || 0);
    const tx = Math.max(0, Number(rawTxBytes) || 0);
    const key = typeof pairId === 'string' && pairId.trim() ? pairId.trim() : '__default__';
    const prev = pairBytes.get(key);

    // Same pairId dropped -> counter reset (e.g. ICE restart / PC recreated without commitSegment)
    if (prev && (rx < prev.rx || tx < prev.tx)) {
      baseRxBytes += prev.rx;
      baseTxBytes += prev.tx;
      pairBytes.set(key, { rx, tx });
      rxBytesPerSec = 0;
      txBytesPerSec = 0;
      lastSampleAtMs = now;
      return getSnapshot();
    }

    const prevRx = prev ? prev.rx : 0;
    const prevTx = prev ? prev.tx : 0;
    const dtSec = Math.max(0.2, (now - lastSampleAtMs) / 1000);
    if (lastSampleAtMs > 0) {
      rxBytesPerSec = Math.max(0, (rx - prevRx) / dtSec);
      txBytesPerSec = Math.max(0, (tx - prevTx) / dtSec);
    }
    pairBytes.set(key, { rx, tx });
    lastSampleAtMs = now;
    return getSnapshot();
  }

  function getSnapshot() {
    const { segRx, segTx } = sumPairBytes();
    const rxBytes = Math.round(baseRxBytes + segRx);
    const txBytes = Math.round(baseTxBytes + segTx);
    return {
      active,
      sessionId,
      hostLabel,
      hostId,
      engineMode,
      route,
      startedAtMs,
      rxBytes,
      txBytes,
      totalBytes: rxBytes + txBytes,
      rxBytesPerSec: Math.round(rxBytesPerSec),
      txBytesPerSec: Math.round(txBytesPerSec),
      totalBytesPerSec: Math.round(rxBytesPerSec + txBytesPerSec),
    };
  }

  function finishSession() {
    if (!active) return null;
    const snap = getSnapshot();
    const endedAtMs = nowFn();
    active = false;
    baseRxBytes = 0;
    baseTxBytes = 0;
    pairBytes.clear();
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
    if (snap.totalBytes <= 0) return null;
    return {
      id: snap.sessionId,
      hostLabel: snap.hostLabel,
      hostId: snap.hostId,
      startedAtMs: snap.startedAtMs,
      endedAtMs,
      engineMode: snap.engineMode,
      route: snap.route,
      rxBytes: snap.rxBytes,
      txBytes: snap.txBytes,
    };
  }

  return {
    startSession,
    updateMeta,
    commitSegment,
    updateCounters,
    getSnapshot,
    finishSession,
  };
}
