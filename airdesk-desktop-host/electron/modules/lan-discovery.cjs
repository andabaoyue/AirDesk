const dgram = require('dgram');
const os = require('os');

function computeSubnetBroadcast(address, netmask) {
  const a = String(address || '').split('.').map(Number);
  const m = String(netmask || '').split('.').map(Number);
  if (a.length !== 4 || m.length !== 4) return null;
  if (a.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  if (m.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return a.map((octet, i) => (octet | (~m[i] & 255))).join('.');
}

function collectDefaultBroadcastTargets() {
  const targets = new Set(['255.255.255.255']);
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || entry.internal || entry.family !== 'IPv4') continue;
        const bcast = computeSubnetBroadcast(entry.address, entry.netmask);
        if (bcast) targets.add(bcast);
      }
    }
  } catch {
    // Non-fatal fallback to global broadcast
  }
  return Array.from(targets);
}

function discoverLanHosts({
  port = 47820,
  timeoutMs = 1200,
  excludeHostId = '',
  broadcastAddresses = null,
} = {}) {
  const targetPort = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535
    ? Number(port)
    : 47820;
  const waitMs = Math.max(100, Math.min(5000, Number(timeoutMs) || 1200));
  const cleanExclude = typeof excludeHostId === 'string' ? excludeHostId.trim() : '';
  const targets = Array.isArray(broadcastAddresses) && broadcastAddresses.length > 0
    ? broadcastAddresses
    : collectDefaultBroadcastTargets();

  return new Promise((resolve) => {
    const found = new Map();
    let settled = false;
    let timer = null;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        sock.close();
      } catch {}
      const list = Array.from(found.values()).sort((a, b) =>
        String(a.hostname || '').localeCompare(String(b.hostname || ''))
      );
      resolve(list);
    };

    sock.on('error', () => {
      finish();
    });

    sock.on('message', (buf, rinfo) => {
      let msg;
      try {
        msg = JSON.parse(buf.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || msg.t !== 'airdesk:here' || msg.service !== 'airdesk') return;
      const hostId = typeof msg.hostId === 'string' ? msg.hostId.trim() : '';
      if (cleanExclude && hostId && hostId === cleanExclude) return;

      const replyPort =
        Number.isInteger(Number(msg.port)) && Number(msg.port) > 0 && Number(msg.port) <= 65535
          ? Number(msg.port)
          : targetPort;
      const ip = String((rinfo && rinfo.address) || '').trim();
      if (!ip) return;

      const key = hostId || `${ip}:${replyPort}`;
      if (!found.has(key)) {
        found.set(key, {
          hostId,
          hostname: typeof msg.hostname === 'string' && msg.hostname.trim() ? msg.hostname.trim() : ip,
          ip,
          port: replyPort,
          version: typeof msg.version === 'string' ? msg.version : '',
          addresses: Array.isArray(msg.addresses) ? msg.addresses.slice(0, 8) : [ip],
        });
      }
    });

    sock.bind(0, '0.0.0.0', () => {
      try {
        sock.setBroadcast(true);
      } catch {}
      const probe = Buffer.from('AIRDESK_DISCOVER', 'utf8');
      for (const addr of targets) {
        try {
          sock.send(probe, targetPort, addr, () => {});
        } catch {}
      }
      timer = setTimeout(finish, waitMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  });
}

module.exports = {
  computeSubnetBroadcast,
  collectDefaultBroadcastTargets,
  discoverLanHosts,
};
