export const PLAYOUT_DELAY_EXT_URI = 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';

const CLASH_FAKE_IP_RE = /^198\.1[89]\./;
const SINGBOX_TUN_IPV4_RE = /^172\.19\.0\.[12]$/;
const FAKE_IPV6_RE = /^fdfe:dcba:9876:/i;
const TAILSCALE_IPV4_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const TAILSCALE_IPV6_RE = /^fd7a:115c:a1e0:/i;
const PRIVATE_LAN_IPV4_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.|169\.254\.)/;

export function isOverlayAddress(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  if (!ip) return false;
  return TAILSCALE_IPV4_RE.test(ip) || TAILSCALE_IPV6_RE.test(ip);
}

/**
 * Returns true if an ICE candidate IP represents an overlay (Tailscale IPv4/IPv6)
 * or public internet address (IPv4 or global IPv6 2000::/3), i.e. NOT a local private LAN.
 */
export function isNonLanAddress(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  if (!ip) return false;
  if (isOverlayAddress(ip)) return true;
  if (ip.includes(':')) {
    const low = ip.toLowerCase();
    // Loopback, link-local (fe80::), or non-Tailscale ULA (fc00::/7) are local
    if (low === '::1' || low.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(low)) return false;
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    return !PRIVATE_LAN_IPV4_RE.test(ip);
  }
  return false;
}

/**
 * Classifies whether an active ICE candidate pair is a true WAN / Overlay / Relay path.
 * Distinguishes dual-stack local LAN global IPv6 (e.g. 240e:: at 2-5ms RTT) from real WAN.
 */
export function isWanCandidatePath({
  localIp = '',
  remoteIp = '',
  localType = '',
  remoteType = '',
  rttMs = null,
} = {}) {
  if (localType === 'relay' || remoteType === 'relay') return true;
  if (isOverlayAddress(localIp) || isOverlayAddress(remoteIp)) return true;
  if (isNonLanAddress(localIp) || isNonLanAddress(remoteIp)) {
    if (rttMs === null || rttMs === undefined) return false;
    const rtt = Number(rttMs);
    if (!Number.isFinite(rtt) || rtt <= 0) return false;
    return rtt > 18;
  }
  return false;
}

export function hasTurnServerInIceList(iceServers) {
  if (!Array.isArray(iceServers) || iceServers.length === 0) return false;
  for (const item of iceServers) {
    if (!item || typeof item !== 'object') continue;
    const urls = Array.isArray(item.urls)
      ? item.urls
      : typeof item.urls === 'string'
        ? [item.urls]
        : [];
    for (const u of urls) {
      if (typeof u === 'string' && /^turns?:/i.test(u.trim())) {
        return true;
      }
    }
  }
  return false;
}

export function shouldDropIceCandidate({
  candidateStr,
  effectiveChannel = 'lan',
  hasTurnServer = false,
  allowVirtualNet = false,
  activePeerIsOverlay = false,
} = {}) {
  const parts = String(candidateStr || '').trim().split(/\s+/);
  const address = parts[4] || '';
  if (!address) return false;
  const typIdx = parts.indexOf('typ');
  const candType = typIdx >= 0 && parts[typIdx + 1] ? parts[typIdx + 1].toLowerCase() : '';

  if (CLASH_FAKE_IP_RE.test(address) || SINGBOX_TUN_IPV4_RE.test(address) || FAKE_IPV6_RE.test(address)) {
    // Only filter Fake-IP / Clash / Mihomo / sing-box TUN local host candidates; never block valid relay/srflx candidates
    return !candType || candType === 'host';
  }

  const isTailscaleOverlay = TAILSCALE_IPV4_RE.test(address) || TAILSCALE_IPV6_RE.test(address);
  if (isTailscaleOverlay) {
    // B3-8: Keep Tailscale overlay candidates when allowVirtualNet or activePeerIsOverlay is enabled
    // so ICE can race direct/Tailscale against TURN instead of blindly discarding a working path.
    if (!allowVirtualNet && !activePeerIsOverlay) {
      return true;
    }
  }
  return false;
}

export function classifyCandidatePairPath(localCand, remoteCand) {
  const lc = localCand && typeof localCand === 'object' ? localCand : null;
  const rc = remoteCand && typeof remoteCand === 'object' ? remoteCand : null;
  if (!lc && !rc) return '';
  if ((lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay')) {
    return 'TURN 中继';
  }
  const addrs = [
    lc && (lc.address || lc.ip || ''),
    rc && (rc.address || rc.ip || ''),
  ].filter(Boolean);
  for (const addr of addrs) {
    const s = String(addr);
    if (TAILSCALE_IPV4_RE.test(s) || TAILSCALE_IPV6_RE.test(s)) {
      return 'Tailscale/虚拟网';
    }
  }
  return '直连 P2P';
}

export function resolveEffectiveChannel({ activeSignalingChannel, signalingMode } = {}) {
  if (activeSignalingChannel === 'lan' || activeSignalingChannel === 'relay') {
    return activeSignalingChannel;
  }
  return signalingMode === 'remote' ? 'relay' : 'lan';
}

export function resolvePolicyBitrateCapKbps({ activeSignalingChannel, signalingMode } = {}) {
  const effectiveChannel = resolveEffectiveChannel({ activeSignalingChannel, signalingMode });
  return effectiveChannel === 'relay' ? 12000 : 35000;
}

export function resolveEffectiveLanNoStun({
  activeSignalingChannel,
  signalingMode,
  lanNoStun = true,
  activePeerIsOverlay = false,
} = {}) {
  const effectiveChannel = resolveEffectiveChannel({ activeSignalingChannel, signalingMode });
  if (effectiveChannel === 'lan' && signalingMode === 'remote') {
    return !activePeerIsOverlay;
  }
  return Boolean(lanNoStun);
}

export function resolveChannelIceServers({
  activeSignalingChannel,
  signalingMode,
  lanNoStun = true,
  activePeerIsOverlay = false,
  remoteIceServers = [],
  customIceServers = [],
} = {}) {
  const effectiveChannel = resolveEffectiveChannel({ activeSignalingChannel, signalingMode });
  const effectiveLanNoStun = resolveEffectiveLanNoStun({
    activeSignalingChannel: effectiveChannel,
    signalingMode,
    lanNoStun,
    activePeerIsOverlay,
  });
  if (effectiveChannel === 'lan' && effectiveLanNoStun) {
    return [];
  }
  const merged = [];
  if (effectiveChannel === 'relay' && Array.isArray(remoteIceServers) && remoteIceServers.length > 0) {
    merged.push(...remoteIceServers);
  }
  if (Array.isArray(customIceServers) && customIceServers.length > 0) {
    merged.push(...customIceServers);
  }
  if (merged.length > 0) {
    return merged;
  }
  if (effectiveLanNoStun) {
    return [];
  }
  return [{ urls: 'stun:stun.miwifi.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }];
}

export function isLanLikeConnection({ isRelay, lanNoStun, activePeerIsOverlay }) {
  return Boolean(lanNoStun) && !activePeerIsOverlay && !isRelay;
}

export function computeTieredVideoBitrates({
  isRelay,
  lanNoStun,
  activePeerIsOverlay,
  fps,
  resolution,
}) {
  const isLan = isLanLikeConnection({ isRelay, lanNoStun, activePeerIsOverlay });
  const res = resolution || '1080p';

  if (isRelay) {
    return fps >= 60
      ? { minKbps: 1000, startKbps: 4000, maxKbps: 12000 }
      : { minKbps: 800, startKbps: 3000, maxKbps: 8000 };
  }
  if (activePeerIsOverlay) {
    return fps >= 60
      ? { minKbps: 1200, startKbps: 6000, maxKbps: 18000 }
      : { minKbps: 1000, startKbps: 4500, maxKbps: 12000 };
  }
  if (isLan) {
    let maxKbps;
    if (res === 'native') {
      maxKbps = fps >= 60 ? 28000 : 18000;
    } else if (res === '1440p') {
      maxKbps = fps >= 60 ? 24000 : 15000;
    } else if (res === '1080p') {
      maxKbps = fps >= 60 ? 22000 : 12000;
    } else if (res === '900p') {
      maxKbps = fps >= 60 ? 18000 : 10000;
    } else {
      maxKbps = fps >= 60 ? 14000 : 8000;
    }
    return { minKbps: 2000, startKbps: fps >= 60 ? 10000 : 7000, maxKbps };
  }
  return { minKbps: 1200, startKbps: 5000, maxKbps: fps >= 60 ? 16000 : 10000 };
}

export function scoreH264Fmtp(sdpFmtpLine) {
  const f = String(sdpFmtpLine || '').toLowerCase();
  // On Electron 33 / Windows (MediaFoundation NVENC), Constrained Baseline (42e01f)
  // falls back to OpenH264 software encoding, whereas Baseline (42001f), Main (4d001f),
  // and High (64001f) engage hardware NVENC (powerEfficientEncoder=true, ~60fps).
  if (f.includes('640c')) return 0;
  if (f.includes('42001f')) return 1;
  if (f.includes('4d001f')) return 2;
  if (f.includes('6400')) return 3;
  if (f.includes('4200')) return 4;
  if (f.includes('42e01f')) return 5;
  if (f.includes('42e0')) return 6;
  return 7;
}

export function sortPreferredVideoCodecs(codecs, preferHevcOrCodec = false) {
  const list = Array.isArray(codecs) ? codecs : [];
  let pref = 'h264';
  if (typeof preferHevcOrCodec === 'boolean') {
    pref = preferHevcOrCodec ? 'hevc' : 'h264';
  } else if (typeof preferHevcOrCodec === 'string') {
    const low = preferHevcOrCodec.trim().toLowerCase();
    if (low === 'hevc' || low === 'h265') pref = 'hevc';
    else if (low === 'av1') pref = 'av1';
    else pref = 'h264';
  }
  const h264 = [];
  const hevc = [];
  const av1 = [];
  const rest = [];
  for (const c of list) {
    if (!c || !c.mimeType) continue;
    const mt = c.mimeType.toLowerCase();
    if (mt === 'video/h264') {
      h264.push(c);
    } else if (mt === 'video/hevc' || mt === 'video/h265') {
      hevc.push(c);
    } else if (mt === 'video/av1') {
      av1.push(c);
    } else {
      // Preserve fallback codecs (VP9/VP8) and auxiliary payloads
      // (video/rtx, video/red, video/ulpfec) at the tail so setCodecPreferences
      // enforces priority order without breaking negotiation or RTX retransmission.
      rest.push(c);
    }
  }
  h264.sort((a, b) => scoreH264Fmtp(a.sdpFmtpLine) - scoreH264Fmtp(b.sdpFmtpLine));
  if (pref === 'hevc') return [...hevc, ...h264, ...av1, ...rest];
  if (pref === 'av1') return [...av1, ...hevc, ...h264, ...rest];
  return [...h264, ...hevc, ...av1, ...rest];
}

export function parseIceServerInput(raw) {
  const tokens = String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const token of tokens) {
    const schemeMatch = token.match(/^(turns?):(.*)$/i);
    if (schemeMatch) {
      const rest = schemeMatch[2];
      const atIdx = rest.lastIndexOf('@');
      if (atIdx > 0) {
        const creds = rest.slice(0, atIdx);
        const colonIdx = creds.indexOf(':');
        if (colonIdx > 0) {
          out.push({
            urls: schemeMatch[1].toLowerCase() + ':' + rest.slice(atIdx + 1),
            username: decodeURIComponent(creds.slice(0, colonIdx)),
            credential: decodeURIComponent(creds.slice(colonIdx + 1)),
          });
          continue;
        }
      }
    }
    out.push({ urls: token });
  }
  return out;
}

export function boostVideoSdpBitrate(sdp, minKbps = 1500, startKbps = 6000, maxKbps = 15000) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);

  let inVideo = false;
  let mLinePts = [];
  const skipPts = new Set();
  const existingFmtpPts = new Set();

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      if (inVideo) {
        mLinePts = line.trim().split(/\s+/).slice(3);
      }
      continue;
    }
    if (!inVideo) continue;
    const rtpmapMatch = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
    if (rtpmapMatch) {
      const pt = rtpmapMatch[1];
      const codec = rtpmapMatch[2].toLowerCase();
      if (codec === 'rtx' || codec === 'red' || codec === 'ulpfec' || codec === 'flexfec-03') {
        skipPts.add(pt);
      }
      continue;
    }
    const fmtpMatch = line.match(/^a=fmtp:(\d+)\s+/i);
    if (fmtpMatch) {
      existingFmtpPts.add(fmtpMatch[1]);
    }
  }

  const targetPts = new Set(mLinePts.filter((pt) => !skipPts.has(pt)));
  if (targetPts.size === 0) return sdp;

  const bitrateParams =
    'x-google-min-bitrate=' +
    minKbps +
    ';x-google-start-bitrate=' +
    startKbps +
    ';x-google-max-bitrate=' +
    maxKbps;

  inVideo = false;
  let videoBInjected = false;
  const out = [];

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      out.push(line);
      continue;
    }
    if (!inVideo) {
      out.push(line);
      continue;
    }
    if (/^b=(AS|TIAS):/i.test(line)) {
      continue;
    }
    if (line.startsWith('c=IN ')) {
      out.push(line);
      if (!videoBInjected) {
        out.push('b=AS:' + maxKbps);
        videoBInjected = true;
      }
      continue;
    }
    const fmtpMatch = line.match(/^a=fmtp:(\d+)\s+(.*)$/i);
    if (fmtpMatch && targetPts.has(fmtpMatch[1])) {
      const pt = fmtpMatch[1];
      const cleaned = fmtpMatch[2]
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s && !/^x-google-(min|start|max)-bitrate=/i.test(s));
      cleaned.push(bitrateParams);
      out.push('a=fmtp:' + pt + ' ' + cleaned.join(';'));
      continue;
    }
    out.push(line);
    const rtpmapMatch = line.match(/^a=rtpmap:(\d+)\s+/i);
    if (rtpmapMatch && targetPts.has(rtpmapMatch[1]) && !existingFmtpPts.has(rtpmapMatch[1])) {
      out.push('a=fmtp:' + rtpmapMatch[1] + ' ' + bitrateParams);
    }
  }

  if (!videoBInjected) {
    const mIdx = out.findIndex((l) => l.startsWith('m=video '));
    if (mIdx >= 0) {
      out.splice(mIdx + 1, 0, 'b=AS:' + maxKbps);
    }
  }

  return out.join(eol);
}

export function injectVideoBitrateFmtp(
  sdp,
  { startKbps = 20000, minKbps = 8000, maxKbps = 60000 } = {}
) {
  const safeMax = Math.max(1000, Math.round(Number(maxKbps) || 60000));
  const safeMin = Math.max(500, Math.min(safeMax, Math.round(Number(minKbps) || 8000)));
  const safeStart = Math.max(safeMin, Math.min(safeMax, Math.round(Number(startKbps) || 20000)));
  return boostVideoSdpBitrate(sdp, safeMin, safeStart, safeMax);
}

export function enhanceAudioOpusSdp(sdp) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);

  let inAudio = false;
  const opusPts = new Set();
  const existingFmtpPts = new Set();

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudio = line.startsWith('m=audio ');
      continue;
    }
    if (!inAudio) continue;
    const rm = line.match(/^a=rtpmap:(\d+)\s+opus\//i);
    if (rm) {
      opusPts.add(rm[1]);
      continue;
    }
    const fm = line.match(/^a=fmtp:(\d+)\s+/i);
    if (fm) {
      existingFmtpPts.add(fm[1]);
    }
  }

  if (opusPts.size === 0) return sdp;

  const stereoParams = 'stereo=1;sprop-stereo=1;maxaveragebitrate=128000';
  inAudio = false;
  const out = [];

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudio = line.startsWith('m=audio ');
      out.push(line);
      continue;
    }
    if (!inAudio) {
      out.push(line);
      continue;
    }
    const fm = line.match(/^a=fmtp:(\d+)\s+(.*)$/i);
    if (fm && opusPts.has(fm[1])) {
      const pt = fm[1];
      const cleaned = fm[2]
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s && !/^(stereo|sprop-stereo|maxaveragebitrate)=/i.test(s));
      cleaned.push(stereoParams);
      out.push('a=fmtp:' + pt + ' ' + cleaned.join(';'));
      continue;
    }
    out.push(line);
    const rm = line.match(/^a=rtpmap:(\d+)\s+opus\//i);
    if (rm && opusPts.has(rm[1]) && !existingFmtpPts.has(rm[1])) {
      out.push('a=fmtp:' + rm[1] + ' ' + stereoParams);
    }
  }

  return out.join(eol);
}

export function sdpPrefersHevc(sdp) {
  if (!sdp || typeof sdp !== 'string') return false;
  const lines = sdp.split(/\r?\n/);
  let inVideo = false;
  let firstPt = '';
  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      if (inVideo) {
        const parts = line.trim().split(/\s+/);
        firstPt = parts[3] || '';
      }
      continue;
    }
    if (!inVideo || !firstPt) continue;
    const m = line.match(new RegExp('^a=rtpmap:' + firstPt + '\\s+([^/\\s]+)', 'i'));
    if (m) {
      const codec = m[1].toLowerCase();
      return codec === 'h265' || codec === 'hevc';
    }
  }
  return false;
}

export function ensurePlayoutDelayExtInSdp(sdp, preferredId = null) {
  if (!sdp || typeof sdp !== 'string') return { sdp, extId: null };
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);

  const usedIds = new Set();
  let inVideo = false;
  let videoStartIdx = -1;
  let videoEndIdx = lines.length;
  let lastVideoExtIdx = -1;
  let firstVideoRtpmapIdx = -1;
  let existingExtId = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const em = line.match(/^a=extmap:(\d+)(?:\/[^\s]+)?\s+(\S+)/i);
    if (em) {
      const id = Number(em[1]);
      if (Number.isInteger(id)) usedIds.add(id);
      if (inVideo) {
        lastVideoExtIdx = i;
        if (em[2].toLowerCase() === PLAYOUT_DELAY_EXT_URI) {
          existingExtId = id;
        }
      }
      continue;
    }
    if (line.startsWith('m=')) {
      if (inVideo && videoEndIdx === lines.length) {
        videoEndIdx = i;
      }
      inVideo = line.startsWith('m=video ');
      if (inVideo) videoStartIdx = i;
      continue;
    }
    if (inVideo && firstVideoRtpmapIdx < 0 && line.startsWith('a=rtpmap:')) {
      firstVideoRtpmapIdx = i;
    }
  }

  if (videoStartIdx < 0) return { sdp, extId: null };
  if (existingExtId !== null) return { sdp, extId: existingExtId };

  let chosenId = null;
  if (Number.isInteger(preferredId) && preferredId >= 1 && preferredId <= 14 && !usedIds.has(preferredId)) {
    chosenId = preferredId;
  } else {
    for (let id = 1; id <= 14; id++) {
      if (!usedIds.has(id)) {
        chosenId = id;
        break;
      }
    }
  }
  if (chosenId === null) return { sdp, extId: null };

  const extLine = 'a=extmap:' + chosenId + ' ' + PLAYOUT_DELAY_EXT_URI;
  const insertAt =
    lastVideoExtIdx >= 0
      ? lastVideoExtIdx + 1
      : firstVideoRtpmapIdx >= 0
        ? firstVideoRtpmapIdx
        : videoEndIdx;
  lines.splice(insertAt, 0, extLine);
  return { sdp: lines.join(eol), extId: chosenId };
}
