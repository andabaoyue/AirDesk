/**
 * AirDesk v0.16.0 Phase D: Tailscale Funnel Port-Isolation Manager.
 *
 * Security invariants (hard-enforced in code):
 * 1. Uses ONLY `child_process.execFile` with argument arrays (zero shell concatenation).
 * 2. Hard-forbids `reset` in every Tailscale invocation.
 * 3. Strictly avoids port 443; only allows isolated Funnel ports `8443` and `10000`.
 * 4. Before disabling a Funnel port, performs a live second ownership verification
 *    confirming the target port still proxies to `127.0.0.1:<managedPort>`.
 */

const { execFile } = require('child_process');

const ALLOWED_FUNNEL_PORTS = Object.freeze([8443, 10000]);
const FORBIDDEN_FUNNEL_PORTS = Object.freeze([443]);
const DEFAULT_MANAGED_PORT = 47821;
const FORBIDDEN_LAN_PORT = 47820;

function assertSafeTailscaleArgs(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('Tailscale arguments must be a non-empty array');
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new Error('Every Tailscale argument must be a string');
    }
    if (arg.trim().toLowerCase() === 'reset') {
      throw new Error('FORBIDDEN_TAILSCALE_COMMAND: reset is strictly prohibited');
    }
  }
}

function validateFunnelPort(rawPort) {
  const port = Number(rawPort);
  if (FORBIDDEN_FUNNEL_PORTS.includes(port)) {
    throw new Error('Port 443 is strictly protected and cannot be modified by AirDesk Funnel');
  }
  if (!ALLOWED_FUNNEL_PORTS.includes(port)) {
    throw new Error(
      `Unsupported Funnel port ${rawPort}; AirDesk only permits isolated ports: ${ALLOWED_FUNNEL_PORTS.join(', ')}`
    );
  }
  return port;
}

function validateManagedPort(rawPort) {
  const port = Number(rawPort || DEFAULT_MANAGED_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === FORBIDDEN_LAN_PORT) {
    throw new Error(`Invalid managed relay port: ${rawPort}`);
  }
  return port;
}

function isManagedLoopbackTarget(proxyTarget, managedPort) {
  if (typeof proxyTarget !== 'string' || !proxyTarget.trim()) return false;
  const raw = proxyTarget.trim().toLowerCase();
  const portStr = String(managedPort);
  if (raw === `127.0.0.1:${portStr}` || raw === `localhost:${portStr}`) {
    return true;
  }
  try {
    const parsed = new URL(raw.includes('://') ? raw : `http://${raw}`);
    const host = (parsed.hostname || '').toLowerCase();
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') && port === portStr;
  } catch {
    return false;
  }
}

function extractPortFromHostPortKey(key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) return null;
  const m = /:(\d+)$/.exec(trimmed);
  if (m) {
    const port = Number(m[1]);
    return Number.isInteger(port) ? port : null;
  }
  if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/i.test(trimmed)) {
    return 443;
  }
  return null;
}

function extractProxyFromWebEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const handlers = entry.Handlers;
  if (handlers && typeof handlers === 'object') {
    if (handlers['/'] && typeof handlers['/'].Proxy === 'string') {
      return handlers['/'].Proxy;
    }
    for (const h of Object.values(handlers)) {
      if (h && typeof h.Proxy === 'string' && h.Proxy.trim()) {
        return h.Proxy;
      }
    }
  }
  return '';
}

function parseTailscaleServeStatus(serveJson, { managedPort = DEFAULT_MANAGED_PORT, dnsName = '' } = {}) {
  const safeObj = serveJson && typeof serveJson === 'object' ? serveJson : {};
  const webMap = safeObj.Web && typeof safeObj.Web === 'object' ? safeObj.Web : {};
  const allowFunnelMap =
    safeObj.AllowFunnel && typeof safeObj.AllowFunnel === 'object' ? safeObj.AllowFunnel : {};

  const occupiedSet = new Set();
  const portTargets = {};
  let detectedDns = String(dnsName || '').replace(/\.$/, '');

  for (const [hostPortKey, entry] of Object.entries(webMap)) {
    const port = extractPortFromHostPortKey(hostPortKey);
    if (!port) continue;
    occupiedSet.add(port);
    if (!detectedDns) {
      const colonIdx = hostPortKey.lastIndexOf(':');
      const hostPart = (colonIdx >= 0 ? hostPortKey.slice(0, colonIdx) : hostPortKey).replace(/\.$/, '');
      if (hostPart) detectedDns = hostPart;
    }
    const proxy = extractProxyFromWebEntry(entry);
    const funnelEnabled = Boolean(allowFunnelMap[hostPortKey]);
    const ownedByManagedRelay = isManagedLoopbackTarget(proxy, managedPort);
    portTargets[port] = {
      hostPortKey,
      proxy,
      funnelEnabled,
      ownedByManagedRelay,
    };
  }

  for (const [hostPortKey, enabled] of Object.entries(allowFunnelMap)) {
    if (!enabled) continue;
    const port = extractPortFromHostPortKey(hostPortKey);
    if (!port) continue;
    occupiedSet.add(port);
    if (!portTargets[port]) {
      portTargets[port] = {
        hostPortKey,
        proxy: '',
        funnelEnabled: true,
        ownedByManagedRelay: false,
      };
    } else {
      portTargets[port].funnelEnabled = true;
    }
  }

  const occupiedPorts = Array.from(occupiedSet).sort((a, b) => a - b);
  const port443Occupied = occupiedSet.has(443);

  let ownedFunnelPort = null;
  for (const p of ALLOWED_FUNNEL_PORTS) {
    if (portTargets[p] && portTargets[p].ownedByManagedRelay) {
      ownedFunnelPort = p;
      break;
    }
  }

  let recommendedPort = ownedFunnelPort;
  if (!recommendedPort) {
    for (const p of ALLOWED_FUNNEL_PORTS) {
      if (!occupiedSet.has(p)) {
        recommendedPort = p;
        break;
      }
    }
  }

  const activeOwnedEntry = ownedFunnelPort ? portTargets[ownedFunnelPort] : null;
  const activePublicUrl =
    activeOwnedEntry && activeOwnedEntry.funnelEnabled && detectedDns
      ? `https://${detectedDns}:${ownedFunnelPort}`
      : '';
  const activePublicWssUrl =
    activeOwnedEntry && activeOwnedEntry.funnelEnabled && detectedDns
      ? `wss://${detectedDns}:${ownedFunnelPort}/ws/signaling`
      : '';

  return {
    managedPort,
    dnsName: detectedDns,
    occupiedPorts,
    port443Occupied,
    portTargets,
    allowedPorts: [...ALLOWED_FUNNEL_PORTS],
    ownedFunnelPort,
    recommendedPort,
    activePublicUrl,
    activePublicWssUrl,
  };
}

function defaultExecFilePromise(bin, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function createTailscaleFunnel({ tailscaleBin = 'tailscale', execFileImpl = defaultExecFilePromise } = {}) {
  async function runTailscale(args, { timeoutMs = 8000 } = {}) {
    assertSafeTailscaleArgs(args);
    return execFileImpl(tailscaleBin, args, {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
  }

  async function inspectStatus({ managedPort = DEFAULT_MANAGED_PORT } = {}) {
    const safeManagedPort = validateManagedPort(managedPort);
    let serveJson = {};
    let dnsName = '';
    try {
      const serveRes = await runTailscale(['serve', 'status', '--json']);
      const raw = String((serveRes && serveRes.stdout) || '').trim();
      if (raw) {
        serveJson = JSON.parse(raw);
      }
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 'TAILSCALE_NOT_FOUND' : 'TAILSCALE_STATUS_FAILED';
      return {
        ok: false,
        available: err && err.code !== 'ENOENT',
        code,
        error: (err && err.message) || String(err),
        managedPort: safeManagedPort,
        occupiedPorts: [],
        port443Occupied: false,
        portTargets: {},
        allowedPorts: [...ALLOWED_FUNNEL_PORTS],
        ownedFunnelPort: null,
        recommendedPort: ALLOWED_FUNNEL_PORTS[0],
        activePublicUrl: '',
        activePublicWssUrl: '',
      };
    }

    try {
      const tsStatus = await runTailscale(['status', '--json']);
      const parsedStatus = JSON.parse(String((tsStatus && tsStatus.stdout) || '{}'));
      if (parsedStatus && parsedStatus.Self && typeof parsedStatus.Self.DNSName === 'string') {
        dnsName = parsedStatus.Self.DNSName.replace(/\.$/, '');
      }
    } catch {
      // Optional enrichment; serve status may already contain hostPortKey DNSName
    }

    const parsed = parseTailscaleServeStatus(serveJson, { managedPort: safeManagedPort, dnsName });
    return {
      ok: true,
      available: true,
      ...parsed,
    };
  }

  async function enableFunnel({ funnelPort, managedPort = DEFAULT_MANAGED_PORT } = {}) {
    const safeManagedPort = validateManagedPort(managedPort);
    const current = await inspectStatus({ managedPort: safeManagedPort });
    if (!current.ok) {
      return current;
    }

    const chosenPort =
      funnelPort !== undefined && funnelPort !== null && funnelPort !== ''
        ? validateFunnelPort(funnelPort)
        : current.recommendedPort;
    if (!chosenPort) {
      return {
        ok: false,
        code: 'NO_FREE_FUNNEL_PORT',
        error: '隔离端口 8443 与 10000 均已被其他服务占用，AirDesk 拒绝触碰 443 端口',
        status: current,
      };
    }

    const existing = current.portTargets[chosenPort];
    if (existing && !existing.ownedByManagedRelay) {
      return {
        ok: false,
        code: 'PORT_OCCUPIED_BY_OTHER_SERVICE',
        error: `端口 ${chosenPort} 已被其他服务占用（${existing.proxy || 'unknown'}），已拒绝覆盖`,
        status: current,
      };
    }

    await runTailscale([
      'funnel',
      '--bg',
      `--https=${chosenPort}`,
      `http://127.0.0.1:${safeManagedPort}`,
    ]);
    const refreshed = await inspectStatus({ managedPort: safeManagedPort });
    return {
      ok: true,
      funnelPort: chosenPort,
      managedPort: safeManagedPort,
      publicUrl: refreshed.activePublicUrl || (refreshed.dnsName ? `https://${refreshed.dnsName}:${chosenPort}` : ''),
      wssUrl:
        refreshed.activePublicWssUrl ||
        (refreshed.dnsName ? `wss://${refreshed.dnsName}:${chosenPort}/ws/signaling` : ''),
      status: refreshed,
    };
  }

  async function disableFunnel({ funnelPort, managedPort = DEFAULT_MANAGED_PORT } = {}) {
    const safeManagedPort = validateManagedPort(managedPort);
    const safeFunnelPort = validateFunnelPort(funnelPort);

    // Mandatory live second ownership check before stopping the Funnel port
    const liveStatus = await inspectStatus({ managedPort: safeManagedPort });
    if (!liveStatus.ok) {
      return liveStatus;
    }
    const targetEntry = liveStatus.portTargets[safeFunnelPort];
    if (!targetEntry) {
      return {
        ok: true,
        alreadyStopped: true,
        funnelPort: safeFunnelPort,
        managedPort: safeManagedPort,
        status: liveStatus,
      };
    }
    if (!isManagedLoopbackTarget(targetEntry.proxy, safeManagedPort)) {
      return {
        ok: false,
        code: 'OWNERSHIP_MISMATCH',
        error: `二次校验拒绝关闭：端口 ${safeFunnelPort} 当前指向 ${targetEntry.proxy || '(empty)'}，并非本机中继 127.0.0.1:${safeManagedPort}`,
        funnelPort: safeFunnelPort,
        managedPort: safeManagedPort,
        status: liveStatus,
      };
    }

    await runTailscale(['funnel', `--https=${safeFunnelPort}`, 'off']);
    const refreshed = await inspectStatus({ managedPort: safeManagedPort });
    return {
      ok: true,
      stopped: true,
      funnelPort: safeFunnelPort,
      managedPort: safeManagedPort,
      status: refreshed,
    };
  }

  return {
    runTailscale,
    inspectStatus,
    enableFunnel,
    disableFunnel,
  };
}

module.exports = {
  ALLOWED_FUNNEL_PORTS,
  FORBIDDEN_FUNNEL_PORTS,
  DEFAULT_MANAGED_PORT,
  assertSafeTailscaleArgs,
  validateFunnelPort,
  validateManagedPort,
  isManagedLoopbackTarget,
  extractPortFromHostPortKey,
  parseTailscaleServeStatus,
  createTailscaleFunnel,
};
