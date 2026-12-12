// Windows streaming process priority manager.
// Boosts Electron main / GPU / Tab processes to ABOVE_NORMAL during active sessions
// only when their native priority is lower (numerically higher in Node's os.getPriority),
// and restores each PID's exact prior priority while verifying PID + creationTime identity
// so reused Windows PIDs are never touched.

function createProcessPriorityManager({
  platform = process.platform,
  osModule = require('os'),
  appModule,
  selfPid = process.pid,
} = {}) {
  // Map<pid, { prevPriority: number, creationTime: number | null, isSelf: boolean }>
  const boosted = new Map();

  function getAppMetricsSafe() {
    try {
      if (appModule && typeof appModule.getAppMetrics === 'function') {
        const list = appModule.getAppMetrics();
        if (Array.isArray(list)) return list;
      }
    } catch {}
    return [];
  }

  function pruneExitedChildren(metrics = getAppMetricsSafe()) {
    const aliveByPid = new Map();
    for (const m of metrics) {
      if (m && typeof m.pid === 'number') {
        aliveByPid.set(m.pid, m);
      }
    }
    for (const [pid, rec] of Array.from(boosted.entries())) {
      if (rec.isSelf) continue;
      const live = aliveByPid.get(pid);
      if (!live || (rec.creationTime !== null && live.creationTime !== rec.creationTime)) {
        boosted.delete(pid);
      }
    }
    return aliveByPid;
  }

  function sync(active) {
    if (
      platform !== 'win32' ||
      !osModule ||
      typeof osModule.setPriority !== 'function' ||
      typeof osModule.getPriority !== 'function'
    ) {
      return;
    }
    const prio = osModule.constants && osModule.constants.priority ? osModule.constants.priority : null;
    if (!prio || typeof prio.PRIORITY_ABOVE_NORMAL !== 'number') return;

    const metrics = getAppMetricsSafe();
    const aliveByPid = pruneExitedChildren(metrics);

    if (active) {
      const targets = [{ pid: selfPid, creationTime: null, isSelf: true }];
      for (const m of metrics) {
        if (m && typeof m.pid === 'number' && (m.type === 'GPU' || m.type === 'Tab')) {
          targets.push({
            pid: m.pid,
            creationTime: typeof m.creationTime === 'number' ? m.creationTime : null,
            isSelf: false,
          });
        }
      }
      for (const t of targets) {
        if (boosted.has(t.pid)) continue;
        try {
          const prevPriority = osModule.getPriority(t.pid);
          // In libuv/Node os.getPriority(), lower numeric value = higher priority
          // (e.g. PRIORITY_HIGH=-14, PRIORITY_ABOVE_NORMAL=-7, PRIORITY_NORMAL=0, PRIORITY_LOW=19).
          // Never downgrade a process already running at or above ABOVE_NORMAL (like Electron GPU at -7).
          if (typeof prevPriority !== 'number' || prevPriority <= prio.PRIORITY_ABOVE_NORMAL) {
            continue;
          }
          osModule.setPriority(t.pid, prio.PRIORITY_ABOVE_NORMAL);
          boosted.set(t.pid, {
            prevPriority,
            creationTime: t.creationTime,
            isSelf: t.isSelf,
          });
        } catch {}
      }
    } else {
      for (const [pid, rec] of Array.from(boosted.entries())) {
        boosted.delete(pid);
        if (!rec.isSelf) {
          const live = aliveByPid.get(pid);
          if (!live || (rec.creationTime !== null && live.creationTime !== rec.creationTime)) {
            continue;
          }
        }
        try {
          osModule.setPriority(pid, rec.prevPriority);
        } catch {}
      }
    }
  }

  return {
    boosted,
    pruneExitedChildren,
    sync,
  };
}

module.exports = {
  createProcessPriorityManager,
};
