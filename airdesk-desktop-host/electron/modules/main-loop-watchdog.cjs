const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');

const IPC_NAMES = [
  'idle',
  'airdesk:set-session-active',
  'airdesk:set-control-permission',
  'airdesk:pointer-fast',
  'airdesk:inject-input',
  'airdesk:set-virtual-audio-route',
  'airdesk:get-system-info',
  'airdesk:get-elevated-service-status',
  'airdesk:report-encoder-diag',
  'airdesk:get-screen-sources',
  'airdesk:check-firewall',
  'airdesk:ensure-firewall-rule',
  'airdesk:usb-direct-setup',
  'airdesk:heartbeat',
  'airdesk:other',
];

const IPC_ID_BY_NAME = new Map(IPC_NAMES.map((name, idx) => [name, idx]));

// SharedArrayBuffer Int32 layout:
// [0] tickCounter      - incremented by main thread timer
// [1] activeIpcId      - currently executing IPC (0 = idle)
// [2] lastIpcId        - most recently entered IPC
// [3] hasActiveSession - 0 or 1
// [4] freezeCount      - number of detected main-loop stalls
// [5] maxLagMs         - max observed stall duration (ms)
const IDX_TICK = 0;
const IDX_ACTIVE_IPC = 1;
const IDX_LAST_IPC = 2;
const IDX_SESSION_ACTIVE = 3;
const IDX_FREEZE_COUNT = 4;
const IDX_MAX_LAG_MS = 5;

const WORKER_SCRIPT = `
const fs = require('fs');
const { workerData } = require('worker_threads');
const { sab, logPath, ipcNames, stallThresholdMs, pollIntervalMs, logThrottleMs } = workerData;
const view = new Int32Array(sab);

let lastTick = Atomics.load(view, 0);
let lastTickAt = Date.now();
let inStall = false;
let stallStartedAt = 0;
let lastLoggedAt = 0;

const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_MAX_BACKUPS = 2;

function appendLine(line) {
  if (!logPath) return;
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size >= LOG_MAX_BYTES) {
      for (let i = LOG_MAX_BACKUPS; i >= 1; i -= 1) {
        const src = i === 1 ? logPath : logPath + '.' + (i - 1);
        const dst = logPath + '.' + i;
        if (fs.existsSync(src)) {
          try { if (fs.existsSync(dst)) fs.unlinkSync(dst); } catch {}
          fs.renameSync(src, dst);
        }
      }
    }
    fs.appendFileSync(logPath, line + '\\n', { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function ipcName(id) {
  return (id >= 0 && id < ipcNames.length) ? ipcNames[id] : 'airdesk:other';
}

const timer = setInterval(() => {
  const now = Date.now();
  const curTick = Atomics.load(view, 0);
  if (curTick !== lastTick) {
    if (inStall) {
      const blockedMs = now - stallStartedAt;
      const prevMax = Atomics.load(view, 5);
      if (blockedMs > prevMax) Atomics.store(view, 5, blockedMs);
      appendLine(
        '[' + new Date(now).toISOString() + '] MAIN_LOOP_RECOVERED blockedMs=' + blockedMs +
        ' lastIpc=' + ipcName(Atomics.load(view, 2)) +
        ' hasActiveSession=' + (Atomics.load(view, 3) ? 'true' : 'false')
      );
      inStall = false;
      stallStartedAt = 0;
    }
    lastTick = curTick;
    lastTickAt = now;
    return;
  }

  const elapsed = now - lastTickAt;
  if (elapsed >= stallThresholdMs) {
    if (!inStall) {
      inStall = true;
      stallStartedAt = lastTickAt;
      Atomics.add(view, 4, 1);
    }
    const prevMax = Atomics.load(view, 5);
    if (elapsed > prevMax) Atomics.store(view, 5, elapsed);
    if (now - lastLoggedAt >= logThrottleMs) {
      lastLoggedAt = now;
      const activeId = Atomics.load(view, 1);
      const lastId = Atomics.load(view, 2);
      const activeSess = Atomics.load(view, 3) ? 'true' : 'false';
      appendLine(
        '[' + new Date(now).toISOString() + '] MAIN_LOOP_FREEZE blockedMs=' + elapsed +
        ' activeIpc=' + ipcName(activeId) +
        ' lastIpc=' + ipcName(lastId) +
        ' hasActiveSession=' + activeSess
      );
    }
  }
}, pollIntervalMs);

// Keep worker alive until parent calls worker.terminate().
`;

let activeSingleton = null;

function getMainLoopDiagnostics() {
  if (!activeSingleton) {
    return {
      running: false,
      maxLagMs: 0,
      freezeCount: 0,
      activeIpc: 'idle',
      lastIpc: 'idle',
      logPath: null,
    };
  }
  return activeSingleton.getDiagnostics();
}

function createMainLoopWatchdog({
  userDataDir,
  tickIntervalMs = 250,
  pollIntervalMs = 200,
  stallThresholdMs = 1500,
  logThrottleMs = 5000,
  registerSingleton = true,
} = {}) {
  const sab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 8);
  const view = new Int32Array(sab);
  const logPath = userDataDir ? path.join(userDataDir, 'main-freeze-diag.log') : null;

  let tickTimer = null;
  let worker = null;
  let running = false;

  function resolveIpcId(name) {
    if (!name || typeof name !== 'string') return IPC_ID_BY_NAME.get('airdesk:other');
    return IPC_ID_BY_NAME.has(name) ? IPC_ID_BY_NAME.get(name) : IPC_ID_BY_NAME.get('airdesk:other');
  }

  function start() {
    if (running) return;
    running = true;
    Atomics.add(view, IDX_TICK, 1);

    tickTimer = setInterval(() => {
      Atomics.add(view, IDX_TICK, 1);
    }, tickIntervalMs);
    if (typeof tickTimer.unref === 'function') tickTimer.unref();

    try {
      worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: {
          sab,
          logPath,
          ipcNames: IPC_NAMES,
          stallThresholdMs,
          pollIntervalMs,
          logThrottleMs,
        },
      });
      worker.on('error', () => {});
      if (typeof worker.unref === 'function') worker.unref();
    } catch {
      worker = null;
    }
  }

  function stop() {
    running = false;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (worker) {
      const w = worker;
      worker = null;
      try {
        w.terminate();
      } catch {}
    }
    if (registerSingleton && activeSingleton === api) {
      activeSingleton = null;
    }
  }

  function setSessionActive(active) {
    Atomics.store(view, IDX_SESSION_ACTIVE, active ? 1 : 0);
  }

  function traceSync(ipcName, fn) {
    const id = resolveIpcId(ipcName);
    const prev = Atomics.load(view, IDX_ACTIVE_IPC);
    Atomics.store(view, IDX_ACTIVE_IPC, id);
    Atomics.store(view, IDX_LAST_IPC, id);
    try {
      return fn();
    } finally {
      Atomics.store(view, IDX_ACTIVE_IPC, prev);
    }
  }

  async function traceAsync(ipcName, fn) {
    const id = resolveIpcId(ipcName);
    Atomics.store(view, IDX_ACTIVE_IPC, id);
    Atomics.store(view, IDX_LAST_IPC, id);
    try {
      return await fn();
    } finally {
      // 异步 IPC 会交错：A 进入 → B 进入 → A 退出 → B 退出。退出时若把进入前
      // 记下的 prev 写回去，A 退出会把正在跑的 B 抹成 A 的 prev（过期值）。
      // 只在 activeIpc 仍是自己时才清空，否则说明已有别的 IPC 接手，不要动它。
      Atomics.compareExchange(view, IDX_ACTIVE_IPC, id, 0);
    }
  }

  function getDiagnostics() {
    const activeId = Atomics.load(view, IDX_ACTIVE_IPC);
    const lastId = Atomics.load(view, IDX_LAST_IPC);
    return {
      running,
      maxLagMs: Atomics.load(view, IDX_MAX_LAG_MS),
      freezeCount: Atomics.load(view, IDX_FREEZE_COUNT),
      activeIpc: IPC_NAMES[activeId] || 'idle',
      lastIpc: IPC_NAMES[lastId] || 'idle',
      logPath,
    };
  }

  const api = {
    start,
    stop,
    setSessionActive,
    traceSync,
    traceAsync,
    getDiagnostics,
  };

  if (registerSingleton) {
    activeSingleton = api;
  }

  return api;
}

module.exports = {
  createMainLoopWatchdog,
  getMainLoopDiagnostics,
};
