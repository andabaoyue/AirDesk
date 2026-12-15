export function createSignalingClient({
  WebSocketCtor = WebSocket,
  reconnectDelaysMs = [2000, 5000, 10000, 30000],
  heartbeatIntervalMs = 25000,
  pongTimeoutMs = 10000,
  onOpen,
  onMessage,
  onClose,
  onError,
  onReconnectScheduled,
} = {}) {
  let ws = null;
  let heartbeatTimer = null;
  let pongTimeoutTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let stopped = false;

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearPongTimeout() {
    if (pongTimeoutTimer) {
      clearTimeout(pongTimeoutTimer);
      pongTimeoutTimer = null;
    }
  }

  function clearHeartbeatTimer() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function closeSocketOnly() {
    clearPongTimeout();
    clearHeartbeatTimer();
    if (ws) {
      const old = ws;
      ws = null;
      old.onopen = null;
      old.onerror = null;
      old.onclose = null;
      old.onmessage = null;
      try {
        old.close();
      } catch {}
    }
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocketCtor.OPEN) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function isOpen() {
    return Boolean(ws && ws.readyState === WebSocketCtor.OPEN);
  }

  function getSocket() {
    return ws;
  }

  function startHeartbeat(sock, shouldSendPing) {
    clearHeartbeatTimer();
    if (!shouldSendPing) return;
    heartbeatTimer = setInterval(() => {
      if (ws !== sock || sock.readyState !== WebSocketCtor.OPEN) return;
      sock.send(JSON.stringify({ type: 'ws:ping', ts: Date.now() }));
      if (!pongTimeoutTimer) {
        pongTimeoutTimer = setTimeout(() => {
          pongTimeoutTimer = null;
          if (ws === sock && sock.readyState === WebSocketCtor.OPEN) {
            try {
              sock.close(4008, 'pong timeout');
            } catch {}
          }
        }, pongTimeoutMs);
      }
    }, heartbeatIntervalMs);
  }

  function connect(wsUrl, { enableHeartbeat = false } = {}) {
    stopped = false;
    clearReconnectTimer();
    closeSocketOnly();

    let sock;
    try {
      sock = new WebSocketCtor(wsUrl);
    } catch (err) {
      if (onError) onError(err, reconnectAttempt, true);
      return null;
    }
    ws = sock;

    sock.onopen = () => {
      if (ws !== sock || stopped) {
        try {
          sock.close();
        } catch {}
        return;
      }
      reconnectAttempt = 0;
      clearReconnectTimer();
      startHeartbeat(sock, enableHeartbeat);
      if (onOpen) onOpen(sock);
    };

    sock.onerror = (err) => {
      if (ws !== sock) return;
      if (onError) onError(err, reconnectAttempt, false);
    };

    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      clearPongTimeout();
      clearHeartbeatTimer();
      if (onClose) onClose(ev, sock);
    };

    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      clearPongTimeout();
      if (onMessage) onMessage(msg, sock);
    };

    return sock;
  }

  function scheduleReconnect(wsUrl, opts = {}) {
    if (stopped) return false;
    const delayMs = reconnectDelaysMs[Math.min(reconnectAttempt, reconnectDelaysMs.length - 1)];
    reconnectAttempt += 1;
    clearReconnectTimer();
    if (onReconnectScheduled) {
      onReconnectScheduled(delayMs, reconnectAttempt);
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) {
        connect(wsUrl, opts);
      }
    }, delayMs);
    return true;
  }

  function resetReconnectAttempts() {
    reconnectAttempt = 0;
  }

  function getReconnectAttempt() {
    return reconnectAttempt;
  }

  function stop({ closePayload } = {}) {
    stopped = true;
    reconnectAttempt = 0;
    clearReconnectTimer();
    clearPongTimeout();
    clearHeartbeatTimer();
    if (ws) {
      const old = ws;
      ws = null;
      if (closePayload && old.readyState === WebSocketCtor.OPEN) {
        try {
          old.send(JSON.stringify(closePayload));
        } catch {}
      }
      old.onopen = null;
      old.onerror = null;
      old.onclose = null;
      old.onmessage = null;
      try {
        old.close();
      } catch {}
    }
  }

  return {
    connect,
    scheduleReconnect,
    resetReconnectAttempts,
    getReconnectAttempt,
    send,
    isOpen,
    getSocket,
    clearPongTimeout,
    clearReconnectTimer,
    stop,
  };
}

export function buildRelayHealthUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (/^wss:\/\//i.test(candidate)) {
    candidate = 'https://' + candidate.slice('wss://'.length);
  } else if (/^ws:\/\//i.test(candidate)) {
    candidate = 'http://' + candidate.slice('ws://'.length);
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = 'https://' + candidate;
  }
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return '';
    }
    let basePath = parsed.pathname.replace(/\/+$/, '');
    if (basePath.endsWith('/ws/signaling')) {
      basePath = basePath.slice(0, -'/ws/signaling'.length);
    } else if (basePath.endsWith('/health')) {
      basePath = basePath.slice(0, -'/health'.length);
    }
    return `${parsed.origin}${basePath}/health`;
  } catch {
    return '';
  }
}

export async function probeRelayHealth(rawUrl, { timeoutMs = 5000, fetchFn } = {}) {
  const healthUrl = buildRelayHealthUrl(rawUrl);
  if (!healthUrl) {
    return {
      ok: false,
      status: 0,
      rttMs: 0,
      isAirDeskRelay: false,
      requiresAccessKey: false,
      hasTurn: false,
      stunCount: 0,
      protocolVersion: 0,
      service: '',
      error: '无效的信令地址格式',
    };
  }
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return {
      ok: false,
      status: 0,
      rttMs: 0,
      isAirDeskRelay: false,
      requiresAccessKey: false,
      hasTurn: false,
      stunCount: 0,
      protocolVersion: 0,
      service: '',
      error: '当前运行环境不支持 fetch',
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer =
    controller && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          try {
            controller.abort();
          } catch {}
        }, timeoutMs)
      : null;

  const t0 = Date.now();
  try {
    const resp = await doFetch(healthUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    const rttMs = Math.max(0, Date.now() - t0);
    const status = Number(resp && resp.status) || 0;
    let body = null;
    try {
      const text = await resp.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const service = body && typeof body.service === 'string' ? body.service : '';
    const isAirDeskRelay = status === 200 && Boolean(body && body.ok === true && service === 'airdesk-relay-server');
    const turnProvider =
      body && typeof body.turnProvider === 'string'
        ? body.turnProvider
        : body && body.hasTurn
          ? 'configured'
          : 'none';
    return {
      ok: isAirDeskRelay,
      status,
      rttMs,
      isAirDeskRelay,
      requiresAccessKey: Boolean(body && body.requiresAccessKey),
      hasTurn: Boolean(body && body.hasTurn),
      turnProvider,
      stunCount: body && Number.isFinite(Number(body.stunCount)) ? Number(body.stunCount) : 0,
      protocolVersion: body && Number.isFinite(Number(body.protocolVersion)) ? Number(body.protocolVersion) : 0,
      service,
      error: isAirDeskRelay ? '' : status === 200 ? '非 AirDesk 中继服务' : `HTTP ${status}`,
    };
  } catch (err) {
    const rttMs = Math.max(0, Date.now() - t0);
    const isAbort = Boolean(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || ''))));
    return {
      ok: false,
      status: 0,
      rttMs,
      isAirDeskRelay: false,
      requiresAccessKey: false,
      hasTurn: false,
      turnProvider: 'none',
      stunCount: 0,
      protocolVersion: 0,
      service: '',
      error: isAbort ? `请求超时（>${timeoutMs}ms）` : String((err && err.message) || err || '网络不可达'),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildRelayIceUrl(rawUrl) {
  const healthUrl = buildRelayHealthUrl(rawUrl);
  if (!healthUrl || !healthUrl.endsWith('/health')) return '';
  return `${healthUrl.slice(0, -'/health'.length)}/api/ice`;
}

export async function fetchRelayIceServers(rawUrl, { accessKey = '', timeoutMs = 5000, fetchFn } = {}) {
  const iceUrl = buildRelayIceUrl(rawUrl);
  if (!iceUrl) {
    return { ok: false, status: 0, iceServers: [], hasTurn: false, turnProvider: 'none', error: '无效的信令地址格式' };
  }
  const doFetch = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, status: 0, iceServers: [], hasTurn: false, turnProvider: 'none', error: '当前运行环境不支持 fetch' };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer =
    controller && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          try {
            controller.abort();
          } catch {}
        }, timeoutMs)
      : null;
  const headers = {};
  const trimmedKey = String(accessKey || '').trim();
  if (trimmedKey) {
    headers['X-AirDesk-Access-Key'] = trimmedKey;
  }
  try {
    const resp = await doFetch(iceUrl, {
      method: 'GET',
      cache: 'no-store',
      headers,
      signal: controller ? controller.signal : undefined,
    });
    const status = Number(resp && resp.status) || 0;
    let body = null;
    try {
      const text = await resp.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (status === 401 || status === 403) {
      return {
        ok: false,
        status,
        iceServers: [],
        hasTurn: false,
        turnProvider: 'none',
        error: '访问密钥无效或未填写（HTTP 401）',
      };
    }
    if (status !== 200 || !body || body.ok !== true || !Array.isArray(body.iceServers)) {
      return {
        ok: false,
        status,
        iceServers: [],
        hasTurn: false,
        turnProvider: 'none',
        error: `获取 ICE 列表失败（HTTP ${status || 'ERR'}）`,
      };
    }
    return {
      ok: true,
      status,
      iceServers: body.iceServers,
      hasTurn: Boolean(body.hasTurn),
      turnProvider: typeof body.turnProvider === 'string' ? body.turnProvider : body.hasTurn ? 'configured' : 'none',
      error: '',
    };
  } catch (err) {
    const isAbort = Boolean(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || ''))));
    return {
      ok: false,
      status: 0,
      iceServers: [],
      hasTurn: false,
      turnProvider: 'none',
      error: isAbort ? `请求超时（>${timeoutMs}ms）` : String((err && err.message) || err || '网络不可达'),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function hasTurnUrlInIceServers(iceServers) {
  if (!Array.isArray(iceServers)) return false;
  for (const s of iceServers) {
    if (!s) continue;
    const urls = Array.isArray(s.urls) ? s.urls : typeof s.urls === 'string' ? [s.urls] : [];
    for (const u of urls) {
      if (typeof u === 'string' && /^turns?:/i.test(u.trim())) return true;
    }
  }
  return false;
}

export async function probeTurnRelayReachability({ iceServers = [], timeoutMs = 3000, RTCPeerConnectionCtor } = {}) {
  const t0 = Date.now();
  if (!hasTurnUrlInIceServers(iceServers)) {
    return {
      ok: false,
      relayFound: false,
      candidateCount: 0,
      elapsedMs: 0,
      error: 'ICE 列表中不包含 TURN 中继服务器',
    };
  }
  const PcCtor = typeof RTCPeerConnectionCtor === 'function' ? RTCPeerConnectionCtor : globalThis.RTCPeerConnection;
  if (typeof PcCtor !== 'function') {
    return {
      ok: false,
      relayFound: false,
      candidateCount: 0,
      elapsedMs: 0,
      error: '当前运行环境不支持 WebRTC 实测',
    };
  }

  let probePc = null;
  let timer = null;
  let settled = false;
  let candidateCount = 0;

  return new Promise((resolve) => {
    const finish = (relayFound, error = '') => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (probePc) {
        try {
          probePc.onicecandidate = null;
          probePc.onicegatheringstatechange = null;
          probePc.close();
        } catch {}
        probePc = null;
      }
      resolve({
        ok: relayFound,
        relayFound,
        candidateCount,
        elapsedMs: Math.max(0, Date.now() - t0),
        error,
      });
    };

    try {
      probePc = new PcCtor({ iceServers, iceTransportPolicy: 'relay' });
    } catch {
      try {
        probePc = new PcCtor({ iceServers });
      } catch (err) {
        finish(false, String((err && err.message) || err || '无法创建 RTCPeerConnection'));
        return;
      }
    }

    timer = setTimeout(() => {
      finish(false, `在 ${timeoutMs}ms 内未采集到 TURN 中继候选 (typ relay)`);
    }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 3000);

    probePc.onicecandidate = (evt) => {
      if (settled) return;
      if (!evt || !evt.candidate) {
        finish(false, 'ICE 收集完成但未获得 TURN 中继候选 (typ relay)');
        return;
      }
      candidateCount += 1;
      const candStr = typeof evt.candidate === 'string' ? evt.candidate : String(evt.candidate.candidate || '');
      if (/\btyp\s+relay\b/i.test(candStr)) {
        finish(true, '');
      }
    };

    probePc.onicegatheringstatechange = () => {
      if (settled || !probePc) return;
      if (probePc.iceGatheringState === 'complete') {
        finish(false, 'ICE 收集完成但未获得 TURN 中继候选 (typ relay)');
      }
    };

    try {
      if (typeof probePc.createDataChannel === 'function') {
        probePc.createDataChannel('turn-probe');
      }
      Promise.resolve(probePc.createOffer())
        .then((offer) => (probePc ? probePc.setLocalDescription(offer) : null))
        .catch((err) => {
          finish(false, String((err && err.message) || err || 'TURN 探测初始化失败'));
        });
    } catch (err) {
      finish(false, String((err && err.message) || err || 'TURN 探测初始化失败'));
    }
  });
}

export function formatRelayProbeFeedback(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, text: '连通性检测失败' };
  }
  if (res.isAirDeskRelay) {
    const keyTxt = res.requiresAccessKey ? '是' : '否';
    const providerMap = { cloudflare: 'Cloudflare', coturn: 'Coturn', static: '静态' };
    const providerSuffix =
      res.hasTurn && res.turnProvider && providerMap[res.turnProvider]
        ? ` (${providerMap[res.turnProvider]})`
        : '';
    const turnTxt = res.hasTurn ? `已配置${providerSuffix}` : '未配置';
    return {
      ok: true,
      text: `连通成功（RTT ${res.rttMs}ms · 需要密钥: ${keyTxt} · TURN 中继: ${turnTxt}）`,
    };
  }
  if (res.status === 200) {
    return {
      ok: false,
      text: '该地址返回了其他服务（非 AirDesk 公网中继），请检查端口或反向代理配置',
    };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      text: `鉴权失败（HTTP ${res.status}），请检查访问密钥或反向代理权限`,
    };
  }
  if (res.status === 404) {
    return {
      ok: false,
      text: '路径不存在（HTTP 404），请确认地址指向 AirDesk 公网中继服务',
    };
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return {
      ok: false,
      text: `后端中继不可达（HTTP ${res.status}），请确认 airdesk-relay-server 进程已启动`,
    };
  }
  return {
    ok: false,
    text: `连通检测失败：${res.error || '请检查地址与网络'}`,
  };
}

export function isNonTransientSignalingError(msg) {
  const text = String(typeof msg === 'string' ? msg : (msg && msg.message) || '');
  const code = String((msg && msg.code) || '').toUpperCase();
  if (
    code === 'UNAUTHORIZED' ||
    code === 'FORBIDDEN' ||
    code === 'ACCESS_KEY_REQUIRED' ||
    code === 'INVALID_ACCESS_KEY' ||
    code === 'HOST_AUTH_FAILED'
  ) {
    return true;
  }
  return (
    /RELAY_ACCESS_KEY/i.test(text) ||
    /access[_\s-]?key/i.test(text) ||
    /Forbidden:\s*host registration is restricted to local desktop host/i.test(text) ||
    /hostSecret|主机身份密钥|身份校验失败|无权注册/i.test(text)
  );
}

export function normalizeRelayProbeWsUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  let normalized = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) {
    normalized = `wss://${normalized}`;
  }
  try {
    const u = new URL(normalized);
    if (u.protocol === 'http:') u.protocol = 'ws:';
    else if (u.protocol === 'https:') u.protocol = 'wss:';
    else if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return '';
    if (!u.pathname || u.pathname === '/') {
      u.pathname = '/ws/signaling';
    }
    return u.toString();
  } catch {
    return '';
  }
}

export function probeRelayHosts(
  relayUrl,
  hostIds,
  { WebSocketImpl = typeof WebSocket !== 'undefined' ? WebSocket : null, timeoutMs = 3000 } = {}
) {
  const wsUrl = normalizeRelayProbeWsUrl(relayUrl);
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(hostIds) ? hostIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )
  ).slice(0, 32);

  if (!wsUrl || uniqueIds.length === 0 || typeof WebSocketImpl !== 'function') {
    return Promise.resolve({ ok: false, hosts: {}, error: 'invalid_probe_args' });
  }

  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (sock) {
        const old = sock;
        sock = null;
        old.onopen = null;
        old.onmessage = null;
        old.onerror = null;
        old.onclose = null;
        try {
          old.close();
        } catch {}
      }
      resolve(result);
    };

    try {
      sock = new WebSocketImpl(wsUrl);
    } catch (err) {
      finish({ ok: false, hosts: {}, error: (err && err.message) || 'ws_construct_failed' });
      return;
    }

    timer = setTimeout(() => {
      finish({ ok: false, hosts: {}, error: 'probe_timeout' });
    }, Math.max(300, Number(timeoutMs) || 3000));

    sock.onopen = () => {
      try {
        sock.send(JSON.stringify({ type: 'client:probe_hosts', hostIds: uniqueIds }));
      } catch (err) {
        finish({ ok: false, hosts: {}, error: (err && err.message) || 'ws_send_failed' });
      }
    };

    sock.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data || ''));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'client:hosts_status') {
        const map = {};
        const rawHosts = msg.hosts;
        if (Array.isArray(rawHosts)) {
          for (const item of rawHosts) {
            if (item && typeof item.hostId === 'string') {
              map[item.hostId] = {
                online: Boolean(item.online),
                busy: Boolean(item.busy),
              };
            }
          }
        } else if (rawHosts && typeof rawHosts === 'object') {
          for (const [hid, item] of Object.entries(rawHosts)) {
            if (item && typeof item === 'object') {
              map[hid] = {
                online: Boolean(item.online),
                busy: Boolean(item.busy),
              };
            }
          }
        }
        finish({ ok: true, hosts: map, error: '' });
      }
    };

    sock.onerror = () => {
      finish({ ok: false, hosts: {}, error: 'ws_error' });
    };

    sock.onclose = () => {
      finish({ ok: false, hosts: {}, error: 'ws_closed' });
    };
  });
}
