const dgram = require('dgram');
const os = require('os');
const { collectDefaultBroadcastTargets } = require('./lan-discovery.cjs');

const VIRTUAL_ADAPTER_RE =
  /(tailscale|wireguard|wintun|clash|mihomo|sing-?box|hyper-?v|vethernet|vmware|vmnet|virtualbox|vbox|docker|wsl|zerotier|hamachi|radmin|openvpn|tap-|tun\d|utun|loopback|pseudo|teredo|isatap|bluetooth|npcap)/i;

const WIRED_ADAPTER_RE = /(ethernet|以太网|eth\d|enp\d|eno\d|^en0$|local area connection|本地连接)/i;
const WIFI_ADAPTER_RE = /(wi-?fi|wlan|wireless|无线|wlp\d)/i;

function parseIpv4Octets(ip) {
  if (typeof ip !== 'string') return null;
  const trimmed = ip.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith('0')) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isRfc1918Ipv4(ip) {
  const o = parseIpv4Octets(ip);
  if (!o) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  return false;
}

function isAllowedWolBroadcast(ip) {
  if (typeof ip !== 'string') return false;
  const trimmed = ip.trim();
  if (trimmed === '255.255.255.255') return true;
  return isRfc1918Ipv4(trimmed);
}

function isVirtualIpv4(ip) {
  const o = parseIpv4Octets(ip);
  if (!o) return true;
  // Loopback 127.0.0.0/8
  if (o[0] === 127) return true;
  // Link-local 169.254.0.0/16
  if (o[0] === 169 && o[1] === 254) return true;
  // Clash/Meta TUN fake-IP range 198.18.0.0/15
  if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true;
  // Mihomo / sing-box default TUN
  if (o[0] === 172 && o[1] === 19 && o[2] === 0 && (o[3] === 1 || o[3] === 2)) return true;
  // Tailscale / CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
  return false;
}

function isVirtualAdapterName(name) {
  if (typeof name !== 'string' || !name.trim()) return true;
  return VIRTUAL_ADAPTER_RE.test(name);
}

function parseMacAddress(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let hex = '';
  if (/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(trimmed)) {
    hex = trimmed.replace(/[:-]/g, '').toUpperCase();
  } else if (/^[0-9a-fA-F]{12}$/.test(trimmed)) {
    hex = trimmed.toUpperCase();
  } else {
    return null;
  }
  if (hex === '000000000000' || hex === 'FFFFFFFFFFFF') return null;
  const bytes = Buffer.from(hex, 'hex');
  if (bytes.length !== 6) return null;
  const mac = hex.match(/.{2}/g).join(':');
  return { mac, bytes };
}

function buildMagicPacket(macAddress) {
  const parsed = parseMacAddress(macAddress);
  if (!parsed) {
    throw new Error('invalid_mac');
  }
  const packet = Buffer.alloc(102);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    parsed.bytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

function pickPrimaryPhysicalMac(networkInterfaces, preferredIpv4 = '') {
  const ifaces =
    networkInterfaces && typeof networkInterfaces === 'object'
      ? networkInterfaces
      : os.networkInterfaces();
  const cleanPreferred =
    typeof preferredIpv4 === 'string'
      ? preferredIpv4.trim().replace(/^::ffff:/i, '')
      : '';

  const candidates = [];
  for (const [name, entries] of Object.entries(ifaces || {})) {
    if (!Array.isArray(entries)) continue;
    if (isVirtualAdapterName(name)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4) continue;
      if (isVirtualIpv4(entry.address)) continue;
      const parsedMac = parseMacAddress(entry.mac);
      if (!parsedMac) continue;

      const isPreferred = Boolean(cleanPreferred && entry.address === cleanPreferred);
      const isWifi = WIFI_ADAPTER_RE.test(name);
      const isWired = !isWifi && WIRED_ADAPTER_RE.test(name);
      const isPrivate = isRfc1918Ipv4(entry.address);

      let score = 10;
      if (isPreferred) score += 1000;
      if (isWired) score += 200;
      else if (isWifi) score += 100;
      if (isPrivate) score += 20;

      candidates.push({
        name,
        address: entry.address,
        mac: parsedMac.mac,
        score,
      });
    }
  }

  if (candidates.length === 0) return '';
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].mac;
}

function sendUdpPacket(sock, packet, port, address) {
  return new Promise((resolve) => {
    try {
      sock.send(packet, port, address, (err) => {
        resolve(!err);
      });
    } catch {
      resolve(false);
    }
  });
}

async function sendWakeOnLan({
  macAddress,
  broadcastAddresses = null,
  port = 9,
  repeats = 3,
  intervalMs = 80,
} = {}) {
  const parsed = parseMacAddress(macAddress);
  if (!parsed) {
    return { ok: false, reason: 'invalid_mac' };
  }
  const packet = buildMagicPacket(parsed.mac);
  const targetPort = Number(port) === 7 ? 7 : 9;
  const repeatCount = Math.max(1, Math.min(5, Math.round(Number(repeats) || 3)));
  const delayMs = Math.max(0, Math.min(500, Math.round(Number(intervalMs) || 0)));

  let targets = [];
  if (broadcastAddresses !== null && broadcastAddresses !== undefined) {
    const rawList = Array.isArray(broadcastAddresses)
      ? broadcastAddresses
      : [broadcastAddresses];
    const cleaned = rawList
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
    if (cleaned.length > 0) {
      for (const addr of cleaned) {
        if (!isAllowedWolBroadcast(addr)) {
          return { ok: false, reason: 'invalid_broadcast_address', rejectedAddress: addr };
        }
      }
      targets = Array.from(new Set(cleaned));
    }
  }

  if (targets.length === 0) {
    try {
      const defaults =
        typeof collectDefaultBroadcastTargets === 'function' ? collectDefaultBroadcastTargets() : [];
      targets = Array.from(new Set(defaults.filter((addr) => isAllowedWolBroadcast(addr))));
    } catch {
      targets = [];
    }
  }
  if (targets.length === 0) {
    targets = ['255.255.255.255'];
  }

  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let packetsSent = 0;
  try {
    await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(0, '0.0.0.0', () => {
        sock.removeListener('error', reject);
        try {
          sock.setBroadcast(true);
        } catch {}
        resolve();
      });
    });

    for (let r = 0; r < repeatCount; r += 1) {
      for (const addr of targets) {
        const sent = await sendUdpPacket(sock, packet, targetPort, addr);
        if (sent) packetsSent += 1;
      }
      if (r < repeatCount - 1 && delayMs > 0) {
        await new Promise((res) => setTimeout(res, delayMs));
      }
    }

    return {
      ok: packetsSent > 0,
      reason: packetsSent > 0 ? '' : 'udp_send_failed',
      macAddress: parsed.mac,
      targets,
      port: targetPort,
      packetsSent,
    };
  } catch (err) {
    return {
      ok: false,
      reason: (err && err.message) || 'wol_failed',
    };
  } finally {
    try {
      sock.close();
    } catch {}
  }
}

module.exports = {
  parseMacAddress,
  buildMagicPacket,
  isRfc1918Ipv4,
  isAllowedWolBroadcast,
  isVirtualIpv4,
  isVirtualAdapterName,
  pickPrimaryPhysicalMac,
  sendWakeOnLan,
};
