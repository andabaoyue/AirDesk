/**
 * AirDesk v0.15 WebRTC ICE / NAT Automated Diagnostics (zero external dependencies).
 *
 * Pure analysis module usable in both Electron renderer and Node unit tests.
 */

export function parseIceCandidate(raw) {
  const line = typeof raw === 'string' ? raw : raw && typeof raw.candidate === 'string' ? raw.candidate : '';
  if (!line) return null;
  const normalized = line.trim().replace(/^a=/, '');
  if (!normalized.startsWith('candidate:')) return null;

  const parts = normalized.split(/\s+/);
  // candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> ...
  if (parts.length < 8) return null;

  const protocol = String(parts[2] || '').toLowerCase();
  const address = String(parts[4] || '').trim();
  const port = Number.parseInt(parts[5], 10);
  let candidateType = '';
  let raddr = '';
  let rport = 0;

  for (let i = 6; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const val = parts[i + 1];
    if (key === 'typ') {
      candidateType = String(val || '').toLowerCase();
      i += 1;
    } else if (key === 'raddr') {
      raddr = String(val || '').trim();
      i += 1;
    } else if (key === 'rport') {
      rport = Number.parseInt(val, 10) || 0;
      i += 1;
    }
  }

  return {
    raw: line,
    protocol,
    address,
    port: Number.isFinite(port) ? port : 0,
    candidateType,
    raddr,
    rport,
  };
}

export function isProxyTunIpv4(addr) {
  const s = String(addr || '').trim();
  if (/^fdfe:dcba:9876:/i.test(s)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  // 198.18.0.0/15 (RFC 2544, Clash/Mihomo Fake-IP TUN) or 172.19.0.1/2 (sing-box/Mihomo default TUN)
  if (a === 198 && (b === 18 || b === 19)) return true;
  return a === 172 && b === 19 && Number(m[3]) === 0 && (Number(m[4]) === 1 || Number(m[4]) === 2);
}

export function isPublicIpv6(addr) {
  const s = String(addr || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!s.includes(':')) return false;
  if (s === '::1' || s === '::') return false;
  if (s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('::ffff:')) {
    return false;
  }
  const firstGroup = s.split(':')[0];
  if (!firstGroup || !/^[0-9a-f]{1,4}$/.test(firstGroup)) return false;
  const val = Number.parseInt(firstGroup, 16);
  // Global Unicast IPv6: 2000::/3 (0x2000 - 0x3fff)
  return val >= 0x2000 && val <= 0x3fff;
}

export function hasTurnServerConfigured(iceServers) {
  if (!Array.isArray(iceServers)) return false;
  for (const srv of iceServers) {
    if (!srv || typeof srv !== 'object') continue;
    const urls = Array.isArray(srv.urls) ? srv.urls : typeof srv.urls === 'string' ? [srv.urls] : [];
    for (const u of urls) {
      if (typeof u === 'string' && /^turns?:/i.test(u.trim())) {
        return true;
      }
    }
  }
  return false;
}

function detectSymmetricNatInCandidates(parsedList) {
  const mapping = new Map(); // `${raddr}:${rport}` -> Set<publicPort>
  for (const c of parsedList) {
    if (!c || c.candidateType !== 'srflx') continue;
    if (!c.raddr || !c.rport || !c.port) continue;
    const key = `${c.raddr}:${c.rport}`;
    let ports = mapping.get(key);
    if (!ports) {
      ports = new Set();
      mapping.set(key, ports);
    }
    ports.add(c.port);
    if (ports.size >= 2) {
      return { detected: true, raddrPort: key, observedPorts: Array.from(ports) };
    }
  }
  return { detected: false, raddrPort: '', observedPorts: [] };
}

export function analyzeIceDiagnostics(snapshot = {}) {
  const localRaw = Array.isArray(snapshot.localCandidates) ? snapshot.localCandidates : [];
  const remoteRaw = Array.isArray(snapshot.remoteCandidates) ? snapshot.remoteCandidates : [];
  const iceServers = Array.isArray(snapshot.iceServers) ? snapshot.iceServers : [];
  const iceConnectionState = String(snapshot.iceConnectionState || '');
  const elapsedMs = Number(snapshot.elapsedMs) || 0;

  const localParsed = localRaw.map(parseIceCandidate).filter(Boolean);
  const remoteParsed = remoteRaw.map(parseIceCandidate).filter(Boolean);

  const hasTurnConfigured = hasTurnServerConfigured(iceServers);
  const hasRelayCandidate =
    localParsed.some((c) => c.candidateType === 'relay') ||
    remoteParsed.some((c) => c.candidateType === 'relay');

  const detectedProxyTun = localParsed.some(
    (c) =>
      (c.candidateType === 'host' && isProxyTunIpv4(c.address)) ||
      (c.raddr && isProxyTunIpv4(c.raddr))
  );

  const localSym = detectSymmetricNatInCandidates(localParsed);
  const remoteSym = detectSymmetricNatInCandidates(remoteParsed);
  const detectedSymmetricNat = localSym.detected || remoteSym.detected;

  const localHasPublicIpv6 = localParsed.some((c) => isPublicIpv6(c.address));
  const remoteHasPublicIpv6 = remoteParsed.some((c) => isPublicIpv6(c.address));
  const localSrflxCount = localParsed.filter((c) => c.candidateType === 'srflx').length;
  const remoteSrflxCount = remoteParsed.filter((c) => c.candidateType === 'srflx').length;

  const flags = {
    hasTurnConfigured,
    hasRelayCandidate,
    detectedProxyTun,
    detectedSymmetricNat,
    localSymmetricNat: localSym.detected,
    remoteSymmetricNat: remoteSym.detected,
    localHasPublicIpv6,
    remoteHasPublicIpv6,
    localSrflxCount,
    remoteSrflxCount,
    localCandidateCount: localParsed.length,
    remoteCandidateCount: remoteParsed.length,
    iceConnectionState,
    elapsedMs,
  };

  // Priority A: Symmetric NAT without TURN
  if (detectedSymmetricNat && !hasTurnConfigured) {
    return {
      code: 'SYMMETRIC_NAT_NO_TURN',
      severity: 'error',
      title: '检测到本机处于对称型 NAT，且中继未配置 TURN，纯 P2P 无法穿透',
      advice:
        '建议：在中继服务端配置 TURN 中继（推荐支持 TCP 443），或切换至 ZeroTier / Tailscale 异地组网；若仅需 AI 远程操作，可直接点击下方切换纯数据 AI 通道 (WSS)。',
      flags,
    };
  }

  // Priority B: Proxy TUN (198.18.0.0/15) without Relay
  if (detectedProxyTun && !hasRelayCandidate) {
    return {
      code: 'PROXY_TUN_NO_RELAY',
      severity: 'warn',
      title: '检测到代理虚拟网卡（TUN / 198.18.x.x）接管了 UDP 出口',
      advice:
        '建议：临时关闭代理软件的 TUN 模式改用系统代理，或在中继服务端配置 TURN 中继以绕过 UDP 劫持。',
      flags,
    };
  }

  // Priority C: One-sided Public IPv6 without TURN
  if (localHasPublicIpv6 !== remoteHasPublicIpv6 && !hasTurnConfigured) {
    return {
      code: 'ONE_SIDED_IPV6_NO_TURN',
      severity: 'warn',
      title: '仅单端拥有公网 IPv6，若另一端路由器开启 IPv6 可免 TURN 直连',
      advice:
        '建议：在未获取公网 IPv6 的一端路由器开启 IPv6，或在中继服务端配置 TURN 中继；若仅需 AI 远程开发，可切换至 E2EE WSS 纯数据通道。',
      flags,
    };
  }

  // Priority D: Both sides have zero srflx candidates (STUN timeout / UDP blocked)
  if (localSrflxCount === 0 && remoteSrflxCount === 0 && !hasRelayCandidate) {
    return {
      code: 'STUN_TIMEOUT_NO_SRFLX',
      severity: 'error',
      title: 'STUN 探测全部超时，请检查防火墙或更换国内 STUN',
      advice:
        '建议：检查本机/路由器防火墙是否放行 UDP 3478，或在高级 NAT 设置中配置国内可用的 STUN / TURN 服务器。',
      flags,
    };
  }

  return {
    code: 'ICE_CONNECTIVITY_DEGRADED',
    severity: 'warn',
    title: 'WebRTC P2P 打洞超时或中断',
    advice: hasTurnConfigured
      ? '已配置 TURN 但仍未建连，请检查 TURN 凭据与 443/3478 端口连通性，或切换至 E2EE WSS 纯数据 AI 通道。'
      : '双方 NAT 环境暂不支持直连，建议在中继端配置 TURN，或使用 E2EE WSS 纯数据 AI 通道。',
    flags,
  };
}
