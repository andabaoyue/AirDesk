const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { getInputDiagnostics } = require('./input-router.cjs');
const { getEncoderDiagnostics } = require('./encoder-diagnostics.cjs');
const { getMainLoopDiagnostics } = require('./main-loop-watchdog.cjs');
const { pickPrimaryPhysicalMac } = require('./wol.cjs');

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}
const { WebSocketServer, WebSocket } = require('ws');

const PAIR_CODE_TTL_MS = 30 * 60 * 1000; // 30 分钟

function isOverlayIp(ip) {
  const s = String(ip || '').trim().replace(/^::ffff:/i, '');
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s) || /^fd7a:115c:a1e0:/i.test(s);
}

function createLanServerManager({
  appVersion,
  trustStore,
  getMainWindow,
  getHasActiveSession,
  getAuthoritativeControl,
  isFileTransferAllowed = null,
  getAirDeskDownloadsDir,
  sanitizeFileName,
  allocateUniqueFilePath,
  maxFileTransferBytes,
  buildEmbeddedMobileClientHtml,
  getMachNativeDiagnostics = null,
  // Called when a client presents a still-valid trusted token but no room is
  // available yet (host just restarted, or auto-host has not run). The main
  // process uses this to wake the renderer into startHost(). Never called for
  // invalid or expired tokens.
  onWakeHostForReconnect = null,
  // How long a verified client waits for the room to appear before being told
  // the host is not ready yet. Overridable so tests do not have to sleep.
  reconnectWaitMs = 5000,
  wsPingIntervalMs = 30000,
  wsStaleTimeoutMs = 75000,
  clientGracePeriodMs = 15000,
}) {
  let localHttpServer = null;
  let localWss = null;
  let localUdpDiscoverySocket = null;
  let localSignalingPort = 47820;
  let localSignalingRunning = false;
  const LOCAL_HOST_SIGNALING_SECRET = crypto.randomBytes(24).toString('hex');
  let detectedAdbUsbLanIp = '';

  let revokeAllTrustedTokensCallback = null;
  let revokeOneTrustedTokenCallback = null;
  let updateActiveTrustedTokenModeCallback = null;

  // Verified-but-waiting reconnects: token already checked against the trust
  // store, socket still open, waiting for a room to attach to. Each entry keeps
  // its own timer so a late host:create can attach it without re-verifying.
  const pendingTrustedWaiters = new Set();
  // Per-socket pending scrypt password challenge for direct LAN/Tailscale login.
  const pendingLanPasswordAuth = new Map();

  function getPublicHostId() {
    try {
      const identity =
        trustStore && typeof trustStore.getOrCreateHostIdentity === 'function'
          ? trustStore.getOrCreateHostIdentity()
          : null;
      return identity && typeof identity.hostId === 'string' ? identity.hostId : '';
    } catch {
      return '';
    }
  }

  function notifyTrustedDevicesUpdated() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('airdesk:trusted-devices-updated');
    }
  }

  function isFilteredVirtualTunIpv4(address) {
    if (typeof address !== 'string') return false;
    // Filter Clash/Meta TUN fake-IP range (RFC 2544: 198.18.0.0/15)
    // and Mihomo/sing-box default TUN interface addresses (172.19.0.1 / 172.19.0.2).
    return /^198\.1[89]\./.test(address) || address === '172.19.0.1' || address === '172.19.0.2';
  }

  function getLocalNetworkInterfaces() {
    const nets = os.networkInterfaces();
    const list = [];
    for (const [name, addrs] of Object.entries(nets)) {
      for (const addr of addrs || []) {
        if (addr.internal) continue;
        if (addr.family === 'IPv4' && isFilteredVirtualTunIpv4(addr.address)) continue;
        let tag = 'LAN';
        if (addr.family === 'IPv6' && addr.address.startsWith('2')) tag = 'IPv6 公网';
        else if (addr.address.startsWith('100.')) tag = 'Tailscale / 虚拟网';
        else if (
          addr.family === 'IPv4' &&
          (/rndis|usb/i.test(name) ||
            addr.address.startsWith('192.168.42.') ||
            (detectedAdbUsbLanIp && addr.address === detectedAdbUsbLanIp))
        ) {
          tag = 'USB 有线共享';
        } else if (addr.address.startsWith('172.20.10.') || addr.address.startsWith('192.168.43.')) {
          tag = '手机热点网段';
        }
        list.push({ name, family: addr.family, address: addr.address, tag });
      }
    }
    return list;
  }

  function getPreferredLanIp() {
    const ifaces = getLocalNetworkInterfaces().filter((i) => i.family === 'IPv4');
    // Prioritize USB RNDIS tethered interface, then mobile personal hotspot subnets, then private LAN
    const usbIface = ifaces.find((i) => i.tag === 'USB 有线共享');
    if (usbIface) return usbIface.address;
    const hotspot = ifaces.find(
      (i) => i.address.startsWith('172.20.10.') || i.address.startsWith('192.168.43.')
    );
    if (hotspot) return hotspot.address;
    const rfc1918 = ifaces.find(
      (i) =>
        i.address.startsWith('192.168.') ||
        i.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(i.address)
    );
    if (rfc1918) return rfc1918.address;
    return (ifaces[0] && ifaces[0].address) || '127.0.0.1';
  }

  function getLocalSignalingInfo() {
    const ipv4List = getLocalNetworkInterfaces()
      .filter((i) => i.family === 'IPv4')
      .map((i) => ({
        tag: i.tag,
        ip: i.address,
        httpUrl: 'http://' + i.address + ':' + localSignalingPort,
        wsUrl: 'ws://' + i.address + ':' + localSignalingPort + '/ws/signaling',
      }));
    const preferredIp = getPreferredLanIp();
    const tsEntry = ipv4List.find((e) => isOverlayIp(e.ip));
    const usbEntry = ipv4List.find((e) => e.tag === 'USB 有线共享');
    const usbIp = usbEntry ? usbEntry.ip : '';
    return {
      running: localSignalingRunning,
      port: localSignalingPort,
      localHostToken: LOCAL_HOST_SIGNALING_SECRET,
      preferredHttpUrl: 'http://' + preferredIp + ':' + localSignalingPort,
      preferredWsUrl: 'ws://' + preferredIp + ':' + localSignalingPort + '/ws/signaling',
      usbIp,
      usbHttpUrl: usbIp ? 'http://' + usbIp + ':' + localSignalingPort : '',
      tailscaleIp: tsEntry ? tsEntry.ip : '',
      tailscaleHttpUrl: tsEntry ? tsEntry.httpUrl : '',
      tailscaleWsUrl: tsEntry ? tsEntry.wsUrl : '',
      endpoints: ipv4List,
    };
  }

  async function checkFirewallRule(port = 47820) {
    const ruleName = 'AirDesk-' + port;
    if (process.platform !== 'win32') {
      return { supported: false, allowed: true, ruleName };
    }
    try {
      await execFileAsync('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=' + ruleName], {
        windowsHide: true,
        timeout: 3500,
      });
      return { supported: true, allowed: true, ruleName };
    } catch {
      return { supported: true, allowed: false, ruleName };
    }
  }

  async function ensureFirewallRule(port = 47820, { includePublic = false } = {}) {
    const p = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 47820;
    const ruleName = 'AirDesk-' + p;
    const fwProfile = includePublic ? 'any' : 'private,domain';
    if (process.platform !== 'win32') {
      return { ok: true, firewall: { supported: false, allowed: true, ruleName, profile: fwProfile } };
    }
    try {
      const exeEsc = String(process.execPath || '').replace(/'/g, "''");
      const appRuleCmd = exeEsc
        ? ' & netsh advfirewall firewall delete rule name="AirDesk-App" >nul 2>&1 & ' +
          'netsh advfirewall firewall add rule name="AirDesk-App" dir=in action=allow program="' +
          exeEsc +
          '" enable=yes profile=' +
          fwProfile
        : '';
      const cmdArgs =
        '/c netsh advfirewall firewall delete rule name="' +
        ruleName +
        '" >nul 2>&1 & ' +
        'netsh advfirewall firewall add rule name="' +
        ruleName +
        '" dir=in action=allow protocol=TCP localport=' +
        p +
        ' profile=' +
        fwProfile +
        ' & ' +
        'netsh advfirewall firewall add rule name="' +
        ruleName +
        '" dir=in action=allow protocol=UDP localport=' +
        p +
        ' profile=' +
        fwProfile +
        appRuleCmd;
      const psScript =
        "Start-Process -FilePath 'cmd.exe' -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '" +
        cmdArgs +
        "'";
      await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        windowsHide: true,
        timeout: 30000,
      });
      const status = await checkFirewallRule(p);
      return { ok: status.allowed, firewall: status };
    } catch {
      return {
        ok: false,
        firewall: await checkFirewallRule(p),
        error: '用户取消了管理员授权或执行失败',
      };
    }
  }

  async function setupUsbDirectConnection(port = 47820, openTetherSettings = false) {
    const p = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 47820;
    let adbAvailable = false;
    let devices = [];
    let reverseActive = false;
    let message = '';
    detectedAdbUsbLanIp = '';

    try {
      const { stdout: out } = await execFileAsync('adb', ['devices'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 3000,
      });
      adbAvailable = true;
      for (const line of String(out || '').split(/\r?\n/)) {
        const m = line.trim().match(/^(\S+)\s+device$/);
        if (m) devices.push(m[1]);
      }
    } catch {
      adbAvailable = false;
    }

    if (devices.length > 0) {
      const serial = devices[0];
      try {
        await execFileAsync('adb', ['-s', serial, 'reverse', 'tcp:' + p, 'tcp:' + p], {
          windowsHide: true,
          timeout: 3000,
        });
        reverseActive = true;
      } catch {
        reverseActive = false;
      }

      if (openTetherSettings) {
        try {
          await execFileAsync(
            'adb',
            ['-s', serial, 'shell', 'am', 'start', '-n', 'com.android.settings/.TetherSettings'],
            { windowsHide: true, timeout: 3000 }
          );
        } catch {
          // Non-fatal on ROMs with custom tether activity
        }
      }

      try {
        const { stdout: addrOut } = await execFileAsync('adb', ['-s', serial, 'shell', 'ip', '-4', '-o', 'addr', 'show'], {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 3000,
        });
        const phonePrefixes = [];
        for (const line of String(addrOut || '').split(/\r?\n/)) {
          if (!/\b(rndis\d*|usb\d*|ncm\d*)\b/i.test(line)) continue;
          const ipMatch = line.match(/\binet\s+(\d+\.\d+\.\d+)\.\d+/);
          if (ipMatch) phonePrefixes.push(ipMatch[1] + '.');
        }
        if (phonePrefixes.length > 0) {
          const nets = os.networkInterfaces();
          outer: for (const addrs of Object.values(nets)) {
            for (const addr of addrs || []) {
              if (addr.internal || addr.family !== 'IPv4') continue;
              if (phonePrefixes.some((prefix) => addr.address.startsWith(prefix))) {
                detectedAdbUsbLanIp = addr.address;
                break outer;
              }
            }
          }
        }
      } catch {
        // Non-fatal interface probe error
      }
    }

    const localSignaling = getLocalSignalingInfo();
    if (!adbAvailable && !localSignaling.usbIp) {
      message = '未检测到 ADB 命令或 USB 共享网卡；请插上数据线并开启手机「USB 网络共享」或 USB 调试';
    } else if (devices.length === 0 && !localSignaling.usbIp) {
      message = '未检测到已授权的 ADB 设备或 USB 共享网卡，请确认手机已开启 USB 调试/USB 网络共享';
    } else if (localSignaling.usbIp && reverseActive) {
      message = 'USB RNDIS 网卡 (' + localSignaling.usbIp + ') 与 adb reverse tcp:' + p + ' 均已就绪';
    } else if (localSignaling.usbIp) {
      message = '已检测到 USB 有线共享网卡：' + localSignaling.usbIp;
    } else if (reverseActive) {
      message =
        '已建立 adb reverse tcp:' +
        p +
        ' -> tcp:' +
        p +
        '（若未开 USB 网络共享，可点「弹出手机 USB 共享设置」开启有线直连）';
    }

    return {
      ok: Boolean(reverseActive || localSignaling.usbIp),
      adbAvailable,
      devices,
      reverseActive,
      usbIp: localSignaling.usbIp,
      usbHttpUrl: localSignaling.usbHttpUrl,
      localSignaling,
      message,
    };
  }

  function startLocalSignalingServer(port = 47820) {
    if (localSignalingRunning && localHttpServer) {
      return Promise.resolve(getLocalSignalingInfo());
    }
    // `0` means "let the OS pick a free port" (used by tests). `Number(port) || 47820`
    // silently turned that into 47820, so test runs grabbed the port a real running
    // host was using and died with EADDRINUSE.
    const requested = Number(port);
    localSignalingPort =
      Number.isInteger(requested) && requested >= 0 && requested <= 65535 ? requested : 47820;

    return new Promise((resolve, reject) => {
      const roomsByCode = new Map();
      const socketRoom = new Map();
      const lanFileIpBuckets = new Map();
      const lanSignalingIpBuckets = new Map();
      let activeLanUploads = 0;

      const sendWs = (ws, obj) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(obj));
        }
      };

      // A room counts as live only if its host socket is still open. After a
      // host restart roomsByCode is empty; a room whose host socket died would
      // otherwise be picked and the client would attach to nothing.
      function findLiveRoom() {
        for (const room of roomsByCode.values()) {
          if (room && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
            return room;
          }
        }
        return null;
      }

      function clearClientGraceTimer(room) {
        if (!room) return;
        if (room.clientGraceTimer) {
          clearTimeout(room.clientGraceTimer);
          room.clientGraceTimer = null;
        }
        room.detachedSessionToken = null;
      }

      function normalizeEngineMode(raw) {
        return raw === 'mach' ? 'mach' : 'cruise';
      }

      function normalizeVideoEncoders(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        return {
          hevcHw: raw.hevcHw === true,
          av1Hw: raw.av1Hw === true,
          h264Hw: raw.h264Hw !== false,
        };
      }

      function normalizeHostPlatform(raw) {
        if (raw === 'win32' || raw === 'darwin' || raw === 'linux') return raw;
        return null;
      }

      function normalizeHostMachNative(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const vendorRaw = typeof raw.vendor === 'string' ? raw.vendor.trim().toLowerCase() : '';
        const vendor =
          vendorRaw === 'nvidia' || vendorRaw === 'amd' || vendorRaw === 'intel' || vendorRaw === 'software'
            ? vendorRaw
            : 'unknown';
        const captureApis = Array.isArray(raw.captureApis)
          ? raw.captureApis
              .filter((a) => a === 'dxgi_dd' || a === 'wgc')
              .filter((v, idx, arr) => arr.indexOf(v) === idx)
          : [];
        const maxFpsNum = Number(raw.maxFps);
        const maxFps =
          Number.isFinite(maxFpsNum) && maxFpsNum >= 30 && maxFpsNum <= 240 ? Math.round(maxFpsNum) : 60;
        const minBrNum = Number(raw.minBitrateKbps);
        const minBitrateKbps =
          Number.isFinite(minBrNum) && minBrNum >= 300 && minBrNum <= 10000 ? Math.round(minBrNum) : undefined;
        return {
          supported: raw.supported === true,
          vendor,
          captureApis,
          hevc444: raw.hevc444 === true,
          hevc10: raw.hevc10 === true,
          hevc420: raw.hevc420 === true,
          av1444: raw.av1444 === true,
          av1420: raw.av1420 === true,
          h264444: raw.h264444 === true,
          h264420: raw.h264420 === true,
          maxFps,
          ...(minBitrateKbps !== undefined ? { minBitrateKbps } : {}),
        };
      }

      function bindClientToRoom(
        room,
        ws,
        sessionToken,
        tokenRecord,
        maskedIp,
        isOverlayPeer,
        { attachExisting = false, mediaMode = 'av', engineMode = 'cruise' } = {}
      ) {
        const canReattach = Boolean(
          attachExisting &&
            getHasActiveSession() &&
            sessionToken &&
            (room.activeSessionToken === sessionToken || room.detachedSessionToken === sessionToken)
        );
        clearClientGraceTimer(room);
        if (room.activeClientWs && room.activeClientWs !== ws) {
          const staleWs = room.activeClientWs;
          room.activeClientWs = null;
          socketRoom.delete(staleWs);
          try {
            staleWs.close();
          } catch {}
        }
        room.activeClientWs = ws;
        room.activeSessionToken = sessionToken;
        const requestedMediaMode = mediaMode === 'data_only' ? 'data_only' : 'av';
        const requestedEngineMode = normalizeEngineMode(engineMode);
        const hostSettings = trustStore.getHostSettings();
        const hostAgentBridge =
          hostSettings &&
          (hostSettings.agentBridgeMode === 'readonly' ||
            hostSettings.agentBridgeMode === 'confirm' ||
            hostSettings.agentBridgeMode === 'full')
            ? hostSettings.agentBridgeMode
            : 'off';
        if (!canReattach) {
          room.activeSessionEphemeral = false;
          room.activeSessionCapabilities = {
            fileTransfer: true,
            clipboardSync: true,
            agentBridge: hostAgentBridge,
            agentWssFallback: hostAgentBridge !== 'off',
          };
        }
        socketRoom.set(ws, { room, role: 'client' });
        const reconnectPreferredIp =
          (ws && ws._socket && typeof ws._socket.localAddress === 'string' && ws._socket.localAddress) ||
          getPreferredLanIp();
        const reconnectMac = pickPrimaryPhysicalMac(os.networkInterfaces(), reconnectPreferredIp);
        sendWs(ws, {
          type: 'client:approved',
          protoVersion: 2,
          mode: tokenRecord.mode,
          mediaMode: requestedMediaMode,
          engineMode: requestedEngineMode,
          capabilities: room.activeSessionCapabilities,
          hostId: getPublicHostId(),
          hostLabel: room.hostLabel,
          audioEnabled: Boolean(room.audioEnabled),
          sessionToken,
          reconnected: true,
          reattached: canReattach,
          ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
              ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
              ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
          ...(reconnectMac ? { macAddress: reconnectMac } : {}),
        });
        sendWs(room.hostWs, {
          type: canReattach ? 'host:client_reattached' : 'host:client_reconnected',
          mode: tokenRecord.mode,
          deviceLabel: tokenRecord.deviceLabel,
          ipMasked: maskedIp,
          isOverlayPeer,
          engineMode: requestedEngineMode,
        });
      }

      // Park a verified client until a room exists. The token has already been
      // checked, so this only waits for transport, never for authorization.
      function parkWaiter(ws, msg, tokenRecord, maskedIp, isOverlayPeer) {
        // A retrying client can send client:join more than once on the same
        // socket. Drop its previous waiter first so it does not hold two timers
        // or get picked twice by drainTrustedWaiters.
        for (const existing of Array.from(pendingTrustedWaiters)) {
          if (existing.ws === ws) {
            if (existing.timer) {
              clearTimeout(existing.timer);
              existing.timer = null;
            }
            pendingTrustedWaiters.delete(existing);
          }
        }
        const waiter = {
          ws,
          msg,
          tokenRecord,
          maskedIp,
          isOverlayPeer,
          timer: null,
        };
        const cleanup = () => {
          if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
          }
          pendingTrustedWaiters.delete(waiter);
        };
        waiter.timer = setTimeout(() => {
          cleanup();
          // The host is reachable but not serving yet. retryable + HOST_OFFLINE
          // tells the Android client to keep the token and try again.
          sendWs(ws, {
            type: 'error',
            code: 'HOST_OFFLINE',
            retryable: true,
            message: '电脑端共享尚未就绪，请稍后重试',
          });
        }, reconnectWaitMs);
        if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
        try {
          ws.once('close', cleanup);
        } catch {}
        pendingTrustedWaiters.add(waiter);
        if (typeof onWakeHostForReconnect === 'function') {
          try {
            onWakeHostForReconnect();
          } catch {}
        }
      }

      // Called right after a room is created so parked clients attach at once.
      function drainTrustedWaiters(room) {
        if (!room || pendingTrustedWaiters.size === 0) return;
        let bound = false;
        for (const waiter of Array.from(pendingTrustedWaiters)) {
          if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
          }
          pendingTrustedWaiters.delete(waiter);
          const w = waiter.ws;
          if (!w || w.readyState !== WebSocket.OPEN) continue;

          // Only one client can own the room's slot. Every remaining waiter is
          // still cleaned up above (timer cleared, removed from the set) - do
          // not `break` out, or the rest keep dangling timers.
          if (bound) {
            sendWs(w, { type: 'error', message: '该电脑当前已有设备正在连接' });
            continue;
          }

          // Re-verify: the token may have been revoked while it waited.
          const touched = trustStore.verifyAndTouchToken(waiter.msg.sessionToken, {
            ipMasked: waiter.maskedIp,
            deviceLabel: waiter.msg.deviceLabel,
            platformHint: waiter.msg.platformHint,
          });
          if (!touched.ok) {
            sendWs(w, {
              type: 'error',
              code: 'TOKEN_INVALID',
              message: '自动重连凭证已过期，请重新扫码或输入 6 位配对码',
            });
            continue;
          }
          bindClientToRoom(
            room,
            w,
            waiter.msg.sessionToken,
            touched.record,
            waiter.maskedIp,
            waiter.isOverlayPeer,
            {
              attachExisting: waiter.msg.attachExisting === true,
              mediaMode: waiter.msg.mediaMode === 'data_only' ? 'data_only' : 'av',
              engineMode: normalizeEngineMode(waiter.msg.engineMode),
            }
          );
          bound = true;
        }
      }

      revokeAllTrustedTokensCallback = () => {
        for (const room of new Set(roomsByCode.values())) {
          clearClientGraceTimer(room);
          room.activeSessionToken = null;
          if (room.activeClientWs) {
            sendWs(room.activeClientWs, {
              type: 'session:permission_updated',
              controlEnabled: false,
              reason: '电脑端已清空所有免密凭证',
            });
          }
        }
        trustStore.revokeAllTokens();
        notifyTrustedDevicesUpdated();
      };

      revokeOneTrustedTokenCallback = (tokenPrefix) => {
        if (!tokenPrefix || typeof tokenPrefix !== 'string') return;
        const revokedTokens = trustStore.revokeToken(tokenPrefix);
        for (const room of new Set(roomsByCode.values())) {
          if (room.detachedSessionToken && revokedTokens.includes(room.detachedSessionToken)) {
            clearClientGraceTimer(room);
            if (!room.activeClientWs) {
              sendWs(room.hostWs, { type: 'host:client_disconnected', reason: '电脑端已移除当前设备信任凭证' });
            }
          }
          if (room.activeSessionToken && revokedTokens.includes(room.activeSessionToken)) {
            clearClientGraceTimer(room);
            room.activeSessionToken = null;
            room.activeSessionEphemeral = false;
            room.activeSessionCapabilities = null;
            if (room.activeClientWs) {
              const target = room.activeClientWs;
              room.activeClientWs = null;
              socketRoom.delete(target);
              sendWs(target, { type: 'session:closed', reason: '电脑端已移除当前设备信任凭证' });
              try { target.close(); } catch {}
            }
          }
        }
        notifyTrustedDevicesUpdated();
      };

      updateActiveTrustedTokenModeCallback = (nextMode) => {
        if (nextMode !== 'full_control' && nextMode !== 'view_only') return;
        for (const room of new Set(roomsByCode.values())) {
          if (room.activeSessionToken) {
            trustStore.updateTokenMode(room.activeSessionToken, nextMode);
          }
        }
      };

      const genCode = () => {
        for (let i = 0; i < 20; i++) {
          const c = String(crypto.randomInt(100000, 1000000));
          if (!roomsByCode.has(c)) return c;
        }
        return String(crypto.randomInt(100000, 1000000));
      };

      const rotateCode = (room, reason) => {
        roomsByCode.delete(room.code);
        room.code = genCode();
        room.expiresAt = Date.now() + PAIR_CODE_TTL_MS;
        room.failedAttempts = 0;
        roomsByCode.set(room.code, room);
        if (room.pendingClientWs) {
          const stalePending = room.pendingClientWs;
          room.pendingClientWs = null;
          room.pendingClientMeta = null;
          socketRoom.delete(stalePending);
          sendWs(stalePending, {
            type: 'error',
            message: '配对码已轮换，请核对电脑端最新 6 位码重新连接',
          });
        }
        sendWs(room.hostWs, {
          type: 'host:code_rotated',
          code: room.code,
          expiresAt: room.expiresAt,
          reason,
        });
      };

      const mobileHtml = buildEmbeddedMobileClientHtml();
      const manifestJson = JSON.stringify({
        name: 'AirDesk',
        short_name: 'AirDesk',
        display: 'standalone',
        // Landscape so a 16:9 desktop fills the screen when launched from the home screen.
        orientation: 'landscape',
        start_url: '/',
        background_color: '#05070A',
        theme_color: '#0B0F14',
      });

      const isIpBucketLimited = (buckets, ip, limit) => {
        const now = Date.now();
        const b = buckets.get(ip);
        if (!b || now > b.resetAt) return false;
        return b.count >= limit;
      };

      const recordIpBucketFailure = (buckets, ip) => {
        const now = Date.now();
        let b = buckets.get(ip);
        if (!b || now > b.resetAt) {
          if (!b && buckets.size >= 1000) {
            const oldest = buckets.keys().next().value;
            if (oldest !== undefined) buckets.delete(oldest);
          }
          b = { count: 0, resetAt: now + 60000 };
          buckets.set(ip, b);
        }
        b.count += 1;
      };

      const isLanFileRateLimited = (ip) => isIpBucketLimited(lanFileIpBuckets, ip, 5);
      const recordLanFileFailure = (ip) => recordIpBucketFailure(lanFileIpBuckets, ip);
      const isLanSignalingRateLimited = (ip) => isIpBucketLimited(lanSignalingIpBuckets, ip, 15);
      const recordLanSignalingFailure = (ip) => recordIpBucketFailure(lanSignalingIpBuckets, ip);

      const safeEqualToken = (a, b) => {
        if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
        try {
          return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
        } catch {
          return false;
        }
      };

      const recordPinAttemptFailure = (room) => {
        if (!room) return;
        room.failedAttempts = (room.failedAttempts || 0) + 1;
        if (room.failedAttempts >= 5) {
          rotateCode(room, 'pin_bruteforce_rotated');
        }
      };

      const verifyLanFileAuth = (req, requireWrite = false) => {
        const clientIp = String((req.socket && req.socket.remoteAddress) || 'LAN').replace(/^::ffff:/, '');
        if (isLanFileRateLimited(clientIp)) {
          return { ok: false, status: 429, error: '尝试次数过多，请 1 分钟后再试' };
        }

        const hasActiveSession = getHasActiveSession();
        const authoritativeControlEnabled = getAuthoritativeControl();
        if (typeof isFileTransferAllowed === 'function' && !isFileTransferAllowed()) {
          return { ok: false, status: 403, error: '当前会话已禁用文件传输（隐私保护）' };
        }
        const liveRoomForFile = findLiveRoom();
        if (
          liveRoomForFile &&
          liveRoomForFile.activeSessionCapabilities &&
          liveRoomForFile.activeSessionCapabilities.fileTransfer === false
        ) {
          return { ok: false, status: 403, error: '当前会话已禁用文件传输（隐私保护）' };
        }

        // Security (B6-2): require an active approved session and reject bare 6-digit PIN or idle token access.
        const sessionHdr = String(req.headers['x-airdesk-session'] || '').trim();
        const tokHdr = String(req.headers['x-airdesk-token'] || '').trim();
        const pinHdr = String(req.headers['x-airdesk-pin'] || '').trim();
        const candidateToken = sessionHdr || tokHdr;

        const hasLiveApprovedSession = Boolean(
          hasActiveSession &&
            liveRoomForFile &&
            liveRoomForFile.activeClientWs &&
            liveRoomForFile.activeClientWs.readyState === 1 &&
            typeof liveRoomForFile.activeSessionToken === 'string' &&
            liveRoomForFile.activeSessionToken.length >= 16
        );

        if (candidateToken && candidateToken.length >= 16) {
          if (!hasLiveApprovedSession) {
            recordLanFileFailure(clientIp);
            return { ok: false, status: 401, error: '未授权：请先在电脑端审批并建立活跃会话后再传输文件' };
          }
          if (!safeEqualToken(candidateToken, liveRoomForFile.activeSessionToken)) {
            recordLanFileFailure(clientIp);
            return { ok: false, status: 401, error: '未授权：会话凭证与当前活跃会话不匹配' };
          }
          const matchedRec = trustStore.getValidTokenRecord(candidateToken);
          if (matchedRec) {
            if (requireWrite && (!authoritativeControlEnabled || matchedRec.mode !== 'full_control')) {
              return { ok: false, status: 403, error: '当前为只读模式，禁止向电脑上传文件' };
            }
            return { ok: true };
          }
          recordLanFileFailure(clientIp);
          return { ok: false, status: 401, error: '未授权：会话凭证已失效' };
        }

        if (pinHdr) {
          recordLanFileFailure(clientIp);
          return { ok: false, status: 403, error: '未授权：禁止凭 6 位配对码直接读写文件，请先建立已审批会话' };
        }

        if (sessionHdr || tokHdr) {
          recordLanFileFailure(clientIp);
        }

        return { ok: false, status: 401, error: '未授权：请先建立已审批活跃会话后再传输文件' };
      };

      const server = http.createServer((req, res) => {
        const urlObj = new URL(req.url || '/', 'http://localhost');
        const urlPath = urlObj.pathname;
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (urlPath === '/api/health') {
          const remoteAddr = String((req.socket && req.socket.remoteAddress) || '');
          const isLoopbackHealth =
            remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
          const stripLocalPaths = (obj) => {
            if (Array.isArray(obj)) return obj.map(stripLocalPaths);
            if (!obj || typeof obj !== 'object') return obj;
            const out = {};
            for (const [k, v] of Object.entries(obj)) {
              if (/(?:logPath|savedPath|telemetryLogPath|userDataDir|exePath|binaryPath|helperPath|pipeName)$/i.test(k)) continue;
              out[k] = v && typeof v === 'object' ? stripLocalPaths(v) : v;
            }
            return out;
          };
          const payload = {
            ok: true,
            mode: 'local_embedded_signaling',
            version: appVersion,
            port: localSignalingPort,
            lanFileTransfer: true,
            controlEnabled: getAuthoritativeControl(),
            hasActiveSession: getHasActiveSession(),
            input: getInputDiagnostics(),
            encoder: getEncoderDiagnostics(),
            machNative: typeof getMachNativeDiagnostics === 'function' ? getMachNativeDiagnostics() : null,
            mainLoop: getMainLoopDiagnostics(),
          };
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'close',
          });
          res.end(JSON.stringify(isLoopbackHealth ? payload : stripLocalPaths(payload)));
          return;
        }
        if (urlPath === '/api/discover') {
          const info = getLocalSignalingInfo();
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'close',
          });
          res.end(
            JSON.stringify({
              ok: true,
              service: 'airdesk',
              version: appVersion,
              lanFileTransfer: true,
              unattendedPasswordEnabled: Boolean(
                trustStore &&
                typeof trustStore.getUnattendedPasswordStatus === 'function' &&
                trustStore.getUnattendedPasswordStatus().enabled
              ),
              hostId: getPublicHostId(),
              hostname: os.hostname(),
              port: localSignalingPort,
              preferredHttpUrl: info.preferredHttpUrl,
              addresses: getLocalNetworkInterfaces()
                .filter((i) => i.family === 'IPv4')
                .map((i) => i.address),
            })
          );
          return;
        }
        if (urlPath === '/api/lan-files/list' && req.method === 'GET') {
          const auth = verifyLanFileAuth(req, false);
          if (!auth.ok) {
            res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: auth.error }));
            return;
          }
          try {
            const dir = getAirDeskDownloadsDir();
            const items = fs
              .readdirSync(dir, { withFileTypes: true })
              .filter((d) => d.isFile() && !d.name.endsWith('.part'))
              .map((d) => {
                const st = fs.statSync(path.join(dir, d.name));
                return { name: d.name, size: st.size, mtimeMs: st.mtimeMs };
              })
              .sort((a, b) => b.mtimeMs - a.mtimeMs)
              .slice(0, 50);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, files: items }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
          return;
        }
        if (urlPath === '/api/lan-files/upload' && req.method === 'POST') {
          const auth = verifyLanFileAuth(req, true);
          if (!auth.ok) {
            res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: auth.error }));
            return;
          }
          if (activeLanUploads >= 2) {
            res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '当前已有文件正在上传，请稍后再试' }));
            return;
          }
          const rawName = urlObj.searchParams.get('name') || 'airdesk-file.bin';
          const dir = getAirDeskDownloadsDir();
          const safeName = sanitizeFileName(rawName);
          const { finalName, finalPath } = allocateUniqueFilePath(dir, safeName);
          const tempPath = finalPath + '.part';
          const wsOut = fs.createWriteStream(tempPath);
          activeLanUploads += 1;
          let slotReleased = false;
          const releaseUploadSlot = () => {
            if (!slotReleased) {
              slotReleased = true;
              activeLanUploads = Math.max(0, activeLanUploads - 1);
            }
          };
          let received = 0;
          let failed = false;
          let drainPending = false;

          const cleanupTemp = () => {
            releaseUploadSlot();
            try { wsOut.destroy(); } catch {}
            try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
          };

          wsOut.on('error', (err) => {
            if (failed) return;
            failed = true;
            cleanupTemp();
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err.message }));
            }
            try { req.destroy(); } catch {}
          });

          req.on('data', (chunk) => {
            if (failed) return;
            received += chunk.length;
            if (received > maxFileTransferBytes) {
              failed = true;
              cleanupTemp();
              if (!res.headersSent) {
                res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: '文件超出 500MB 上限' }));
              }
              req.destroy();
              return;
            }
            if (!wsOut.write(chunk) && !drainPending) {
              drainPending = true;
              req.pause();
              wsOut.once('drain', () => {
                drainPending = false;
                if (!failed && !req.destroyed) req.resume();
              });
            }
          });
          req.on('aborted', () => {
            failed = true;
            cleanupTemp();
          });
          req.on('error', () => {
            failed = true;
            cleanupTemp();
          });
          req.on('end', () => {
            if (failed) return;
            wsOut.end(() => {
              releaseUploadSlot();
              try {
                fs.renameSync(tempPath, finalPath);
                const win = getMainWindow();
                if (win && !win.isDestroyed()) {
                  win.webContents.send('airdesk:lan-file-received', {
                    finalName,
                    savedPath: finalPath,
                    size: received,
                  });
                }
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: true, savedName: finalName, savedPath: finalPath, size: received }));
              } catch (err) {
                cleanupTemp();
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err.message }));
                }
              }
            });
          });
          return;
        }
        if (urlPath === '/api/lan-files/download' && req.method === 'GET') {
          const auth = verifyLanFileAuth(req, false);
          if (!auth.ok) {
            res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: auth.error }));
            return;
          }
          const reqName = path.basename(urlObj.searchParams.get('name') || '');
          if (!reqName || reqName.endsWith('.part')) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '无效文件名' }));
            return;
          }
          const dir = getAirDeskDownloadsDir();
          const filePath = path.join(dir, reqName);
          if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '文件不存在' }));
            return;
          }
          const stat = fs.statSync(filePath);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(stat.size),
            'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(reqName),
          });
          const rs = fs.createReadStream(filePath);
          rs.on('error', () => {
            try { res.destroy(); } catch {}
          });
          res.on('close', () => {
            rs.destroy();
          });
          rs.pipe(res);
          return;
        }
        if (urlPath === '/manifest.webmanifest') {
          res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(manifestJson);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(mobileHtml);
      });

      server.keepAliveTimeout = 5000;
      server.headersTimeout = 10000;
      // requestTimeout 保持 Node 默认（不设）：局域网大文件上传/下载是单请求
      // 长时间传输，设成 15s 会把超过 15 秒的传输直接掐断。
      // Security (B6-1): block cross-origin browser WebSocket upgrades (CSWSH protection).
      const isAllowedWsOrigin = (info) => {
        const origin = String(
          (info && info.origin) ||
            (info && info.req && info.req.headers && info.req.headers.origin) ||
            ''
        ).trim();
        if (!origin) return true;
        // Reject `Origin: null` (sandboxed cross-origin iframe CSWSH bypass); allow Electron `file://` renderer.
        if (origin === 'file://' || origin.startsWith('file://')) return true;
        const reqHost = String(
          (info && info.req && info.req.headers && info.req.headers.host) || ''
        )
          .trim()
          .toLowerCase();
        if (!reqHost) return false;
        try {
          const parsed = new URL(origin);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
          return parsed.host.toLowerCase() === reqHost;
        } catch {
          return false;
        }
      };

      const wss = new WebSocketServer({
        server,
        path: '/ws/signaling',
        maxPayload: 256 * 1024,
        verifyClient: (info, cb) => {
          if (isAllowedWsOrigin(info)) {
            cb(true);
            return;
          }
          cb(false, 403, 'Forbidden: cross-origin WebSocket rejected');
        },
      });
      wss.on('error', (err) => {
        // Listen-phase errors (e.g. EADDRINUSE) are handled by server's onListenError;
        // keep an error handler on wss so ws never synchronously throws and aborts error dispatch.
        if (localSignalingRunning) {
          console.warn('[AirDesk Local WSS] Non-fatal error:', err && err.message ? err.message : err);
        }
      });

      const ttlTimer = setInterval(() => {
        const now = Date.now();
        for (const room of new Set(roomsByCode.values())) {
          if (!room.activeClientWs && !room.pendingClientWs && now >= room.expiresAt) {
            rotateCode(room, 'ttl_expired');
          }
        }
        for (const [ip, b] of lanFileIpBuckets.entries()) {
          if (now > b.resetAt) lanFileIpBuckets.delete(ip);
        }
        for (const [ip, b] of lanSignalingIpBuckets.entries()) {
          if (now > b.resetAt) lanSignalingIpBuckets.delete(ip);
        }
      }, 5000);

      const pingTimer = setInterval(() => {
        const now = Date.now();
        for (const client of wss.clients) {
          if (client.isAlive === false || now - (client.lastActivityAt || 0) > wsStaleTimeoutMs) {
            try {
              client.terminate();
            } catch {}
            continue;
          }
          client.isAlive = false;
          try {
            client.ping();
          } catch {}
        }
      }, wsPingIntervalMs);

      wss.on('connection', (ws, req) => {
        const rawIp = (req.socket && req.socket.remoteAddress) || 'LAN';
        const maskedIp = rawIp.replace(/^::ffff:/, '');
        ws.isAlive = true;
        ws.lastActivityAt = Date.now();
        ws.on('pong', () => {
          ws.isAlive = true;
          ws.lastActivityAt = Date.now();
        });

        ws.on('message', (raw) => {
          ws.isAlive = true;
          ws.lastActivityAt = Date.now();
          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }
          if (msg.type === 'ws:ping') {
            sendWs(ws, { type: 'ws:pong', ts: msg.ts });
            return;
          }
          if (msg.type === 'host:create') {
            const isLoopback = rawIp === '127.0.0.1' || rawIp === '::1' || rawIp === '::ffff:127.0.0.1';
            const candToken = typeof msg.localHostToken === 'string' ? msg.localHostToken : '';
            let hasValidSecret = false;
            if (candToken.length === LOCAL_HOST_SIGNALING_SECRET.length) {
              try {
                hasValidSecret = crypto.timingSafeEqual(
                  Buffer.from(candToken, 'utf8'),
                  Buffer.from(LOCAL_HOST_SIGNALING_SECRET, 'utf8')
                );
              } catch {}
            }
            if (!isLoopback || !hasValidSecret) {
              sendWs(ws, { type: 'error', message: 'Forbidden: host registration is restricted to local desktop host' });
              try { ws.close(1008, 'Forbidden'); } catch {}
              return;
            }
            const prevMeta = socketRoom.get(ws);
            if (prevMeta) {
              if (prevMeta.role !== 'host') {
                sendWs(ws, { type: 'error', message: 'Forbidden: client socket cannot register as host' });
                try { ws.close(1008, 'Forbidden'); } catch {}
                return;
              }
              if (prevMeta.room) {
                clearClientGraceTimer(prevMeta.room);
                if (prevMeta.room.activeClientWs) {
                  const oldClient = prevMeta.room.activeClientWs;
                  prevMeta.room.activeClientWs = null;
                  socketRoom.delete(oldClient);
                  sendWs(oldClient, { type: 'session:closed', reason: '电脑端正在重新上线' });
                }
                if (prevMeta.room.pendingClientWs) {
                  const oldPending = prevMeta.room.pendingClientWs;
                  prevMeta.room.pendingClientWs = null;
                  prevMeta.room.pendingClientMeta = null;
                  socketRoom.delete(oldPending);
                  sendWs(oldPending, { type: 'session:closed', reason: '电脑端正在重新上线' });
                }
                roomsByCode.delete(prevMeta.room.code);
              }
              socketRoom.delete(ws);
            }
            const code = genCode();
            const room = {
              code,
              expiresAt: Date.now() + PAIR_CODE_TTL_MS,
              hostWs: ws,
              hostLabel: msg.hostLabel || os.hostname(),
              audioEnabled: Boolean(msg.audioEnabled),
              hostVideoEncoders: normalizeVideoEncoders(msg.hostVideoEncoders),
              hostPlatform: normalizeHostPlatform(msg.hostPlatform) || normalizeHostPlatform(process.platform),
              hostMachNative: normalizeHostMachNative(msg.hostMachNative),
              pendingClientWs: null,
              activeClientWs: null,
              activeSessionToken: null,
              failedAttempts: 0,
            };
            roomsByCode.set(code, room);
            socketRoom.set(ws, { room, role: 'host' });
            sendWs(ws, {
              type: 'host:created',
              protoVersion: 2,
              code,
              expiresAt: room.expiresAt,
              hostId: getPublicHostId(),
            });
            // A trusted client may have been parked waiting for exactly this.
            drainTrustedWaiters(room);
            return;
          }
          if (msg.type === 'client:password_response') {
            const entry = pendingLanPasswordAuth.get(ws);
            pendingLanPasswordAuth.delete(ws);
            if (!entry || typeof msg.challengeId !== 'string' || msg.challengeId !== entry.challengeId) {
              sendWs(ws, {
                type: 'error',
                code: 'CHALLENGE_EXPIRED',
                message: '密码验证挑战已过期，请重试',
              });
              return;
            }
            const verifyRes = trustStore.verifyPasswordChallenge({
              challengeId: msg.challengeId,
              proof: msg.proof,
              deviceLabel: entry.deviceLabel,
              platformHint: entry.platformHint,
              ipMasked: entry.maskedIp,
              source: 'lan',
            });
            if (!verifyRes || !verifyRes.ok || !verifyRes.sessionToken) {
              sendWs(ws, {
                type: 'error',
                code: (verifyRes && verifyRes.code) || 'PASSWORD_INVALID',
                message: (verifyRes && verifyRes.message) || '无人值守访问密码错误',
                lockedUntilMs: verifyRes && verifyRes.lockedUntilMs,
                remainingSec: verifyRes && verifyRes.remainingSec,
              });
              return;
            }
            const tokenRecord = verifyRes.record || {
              mode: verifyRes.mode || 'full_control',
              deviceLabel: entry.deviceLabel,
              platformHint: entry.platformHint,
              ipMasked: entry.maskedIp,
            };
            const liveRoom = findLiveRoom();
            if (liveRoom) {
              bindClientToRoom(
                liveRoom,
                ws,
                verifyRes.sessionToken,
                tokenRecord,
                entry.maskedIp,
                entry.isOverlayPeer,
                {
                  mediaMode: entry.mediaMode === 'data_only' ? 'data_only' : 'av',
                  engineMode: normalizeEngineMode(entry.engineMode),
                }
              );
              return;
            }
            parkWaiter(
              ws,
              {
                sessionToken: verifyRes.sessionToken,
                deviceLabel: entry.deviceLabel,
                platformHint: entry.platformHint,
                mediaMode: entry.mediaMode === 'data_only' ? 'data_only' : 'av',
                engineMode: normalizeEngineMode(entry.engineMode),
              },
              tokenRecord,
              entry.maskedIp,
              entry.isOverlayPeer
            );
            return;
          }
          if (msg.type === 'client:join') {
            if (isLanSignalingRateLimited(maskedIp)) {
              sendWs(ws, { type: 'error', message: '尝试次数过多，请 1 分钟后再试' });
              return;
            }
            const isOverlayPeer = isOverlayIp(maskedIp);
            const requestedEngineMode = normalizeEngineMode(msg.engineMode);
            if (msg.authMode === 'password') {
              const chal = trustStore.createPasswordChallenge({ clientIp: maskedIp });
              if (!chal || !chal.ok) {
                sendWs(ws, {
                  type: 'error',
                  code: (chal && chal.code) || 'PASSWORD_DISABLED',
                  message: (chal && chal.message) || '目标电脑未开启无人值守访问密码',
                  lockedUntilMs: chal && chal.lockedUntilMs,
                  remainingSec: chal && chal.remainingSec,
                });
                return;
              }
              pendingLanPasswordAuth.set(ws, {
                challengeId: chal.challengeId,
                deviceLabel: String(msg.deviceLabel || '局域网移动设备').slice(0, 64),
                platformHint: String(msg.platformHint || 'Mobile').slice(0, 32),
                maskedIp,
                isOverlayPeer,
                mediaMode: msg.mediaMode === 'data_only' ? 'data_only' : 'av',
                engineMode: requestedEngineMode,
              });
              sendWs(ws, {
                type: 'client:password_challenge',
                challengeId: chal.challengeId,
                nonce: chal.nonce,
                salt: chal.salt,
                kdf: chal.kdf,
                n: chal.n,
                r: chal.r,
                p: chal.p,
                dkLen: chal.dkLen,
                hostId: getPublicHostId(),
              });
              return;
            }
            if (typeof msg.sessionToken === 'string' && msg.sessionToken.length >= 16) {
              // Step 1: is the token itself still good? This is the only
              // authorization question; room availability is a separate concern.
              // Use the read-only lookup first so a host that merely restarted
              // does not get its client's token deleted by a failed verify.
              const tokenRecord = trustStore.getValidTokenRecord(msg.sessionToken);
              if (!tokenRecord) {
                recordLanSignalingFailure(maskedIp);
                // Genuinely invalid or expired: clearing it on the client is correct.
                trustStore.verifyAndTouchToken(msg.sessionToken, {
                  ipMasked: maskedIp,
                  deviceLabel: msg.deviceLabel,
                  platformHint: msg.platformHint,
                });
                sendWs(ws, { type: 'error', code: 'TOKEN_INVALID', message: '自动重连凭证已过期，请重新扫码或输入 6 位配对码' });
                return;
              }

              // Step 2: attach to a room that is actually serving right now.
              const liveRoom = findLiveRoom();
              if (liveRoom) {
                const touched = trustStore.verifyAndTouchToken(msg.sessionToken, {
                  ipMasked: maskedIp,
                  deviceLabel: msg.deviceLabel,
                  platformHint: msg.platformHint,
                });
                if (touched.ok) {
                  bindClientToRoom(liveRoom, ws, msg.sessionToken, touched.record, maskedIp, isOverlayPeer, {
                    attachExisting: msg.attachExisting === true,
                    mediaMode: msg.mediaMode === 'data_only' ? 'data_only' : 'av',
                    engineMode: requestedEngineMode,
                  });
                  return;
                }
              }

              // Step 3: valid token, but the host has no room yet. Ask the main
              // process to wake the renderer, and keep the socket parked so the
              // client attaches the moment host:create lands. Never answer
              // TOKEN_INVALID here - that would make the client discard a token
              // that is still perfectly valid.
              parkWaiter(ws, msg, tokenRecord, maskedIp, isOverlayPeer);
              return;
            }
            const clean = String(msg.code || '').replace(/\D/g, '');
            const room = roomsByCode.get(clean);
            if (!room) {
              recordLanSignalingFailure(maskedIp);
              recordPinAttemptFailure(findLiveRoom());
              sendWs(ws, { type: 'error', message: '配对码无效或已过期，请核对电脑端最新 6 位码' });
              return;
            }
            if (Date.now() > room.expiresAt) {
              rotateCode(room, 'ttl_expired');
              sendWs(ws, { type: 'error', message: '配对码无效或已过期，请核对电脑端最新 6 位码' });
              return;
            }
            if (room.activeClientWs || room.pendingClientWs) {
              sendWs(ws, { type: 'error', message: '该电脑当前已有设备正在连接' });
              return;
            }
            if (room.detachedSessionToken) {
              room.detachedSessionToken = null;
              clearClientGraceTimer(room);
              room.activeSessionEphemeral = false;
              room.activeSessionCapabilities = null;
              if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
                sendWs(room.hostWs, { type: 'host:client_disconnected', reason: '宽限期被新连接打断' });
              }
            } else {
              clearClientGraceTimer(room);
            }
            room.failedAttempts = 0;
            room.pendingClientWs = ws;
            const requestedSessionKind = msg.sessionKind === 'ephemeral' ? 'ephemeral' : 'persistent';
            const requestedMediaMode = msg.mediaMode === 'data_only' ? 'data_only' : 'av';
            room.pendingClientMeta = {
              deviceLabel: String(msg.deviceLabel || '局域网移动设备').slice(0, 64),
              platformHint: String(msg.platformHint || 'Mobile').slice(0, 32),
              ipMasked: maskedIp,
              isOverlayPeer,
              sessionKind: requestedSessionKind,
              mediaMode: requestedMediaMode,
              engineMode: requestedEngineMode,
            };
            socketRoom.set(ws, { room, role: 'client' });
            sendWs(ws, { type: 'client:waiting_approval', hostLabel: room.hostLabel });
            sendWs(room.hostWs, {
              type: 'host:approval_request',
              engineMode: requestedEngineMode,
              client: {
                clientId: crypto.randomUUID(),
                deviceLabel: room.pendingClientMeta.deviceLabel,
                platformHint: room.pendingClientMeta.platformHint,
                ipMasked: maskedIp,
                isOverlayPeer,
                sessionKind: requestedSessionKind,
                mediaMode: requestedMediaMode,
                engineMode: requestedEngineMode,
                requestedAt: Date.now(),
              },
            });
            return;
          }
          const meta = socketRoom.get(ws);
          if (!meta) return;
          const { room, role } = meta;

          if (role === 'host' && msg.type === 'host:update_config') {
            if (typeof msg.audioEnabled === 'boolean') {
              room.audioEnabled = msg.audioEnabled;
            }
            const updatedEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
            if (updatedEncoders) {
              room.hostVideoEncoders = updatedEncoders;
            }
            const updatedPlatform = normalizeHostPlatform(msg.hostPlatform);
            if (updatedPlatform) {
              room.hostPlatform = updatedPlatform;
            }
            const updatedMachNative = normalizeHostMachNative(msg.hostMachNative);
            if (updatedMachNative) {
              room.hostMachNative = updatedMachNative;
            }
            if (msg.activeMode === 'full_control' || msg.activeMode === 'view_only') {
              if (room.activeSessionToken) {
                trustStore.updateTokenMode(room.activeSessionToken, msg.activeMode);
              }
            }
            if (msg.capabilities && typeof msg.capabilities === 'object' && room.activeSessionCapabilities) {
              const nextBridge =
                !room.activeSessionEphemeral &&
                (msg.capabilities.agentBridge === 'readonly' ||
                  msg.capabilities.agentBridge === 'confirm' ||
                  msg.capabilities.agentBridge === 'full')
                  ? msg.capabilities.agentBridge
                  : 'off';
              room.activeSessionCapabilities = {
                ...room.activeSessionCapabilities,
                agentBridge: nextBridge,
                agentWssFallback:
                  !room.activeSessionEphemeral &&
                  nextBridge !== 'off' &&
                  msg.capabilities.agentWssFallback !== false,
              };
            }
            return;
          }
          if (role === 'host' && msg.type === 'host:approval_decision') {
            const pending = room.pendingClientWs;
            const pendingMeta = room.pendingClientMeta || {};
            room.pendingClientWs = null;
            room.pendingClientMeta = null;
            if (!pending) return;
            if (!msg.approved) {
              sendWs(pending, {
                type: 'client:rejected',
                reason: msg.reason || '电脑端已拒绝本次连接请求',
              });
              socketRoom.delete(pending);
              return;
            }
            room.activeClientWs = pending;
            const approvedMode = msg.mode || 'view_only';
            const isEphemeral = msg.ephemeral === true || pendingMeta.sessionKind === 'ephemeral';
            const approvedMediaMode = pendingMeta.mediaMode === 'data_only' ? 'data_only' : 'av';
            const approvedEngineMode = normalizeEngineMode(pendingMeta.engineMode);
            const rawAgentBridge = msg.capabilities && msg.capabilities.agentBridge;
            const agentBridge =
              !isEphemeral &&
              (rawAgentBridge === 'readonly' || rawAgentBridge === 'confirm' || rawAgentBridge === 'full')
                ? rawAgentBridge
                : 'off';
            const capabilities = {
              fileTransfer:
                msg.capabilities && typeof msg.capabilities.fileTransfer === 'boolean'
                  ? msg.capabilities.fileTransfer
                  : !isEphemeral,
              clipboardSync:
                msg.capabilities && typeof msg.capabilities.clipboardSync === 'boolean'
                  ? msg.capabilities.clipboardSync
                  : !isEphemeral,
              agentBridge,
              agentWssFallback:
                !isEphemeral &&
                agentBridge !== 'off' &&
                Boolean(msg.capabilities && msg.capabilities.agentWssFallback),
            };
            room.activeSessionCapabilities = capabilities;
            const decisionEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
            if (decisionEncoders) room.hostVideoEncoders = decisionEncoders;
            const decisionPlatform = normalizeHostPlatform(msg.hostPlatform);
            if (decisionPlatform) room.hostPlatform = decisionPlatform;
            const decisionMachNative = normalizeHostMachNative(msg.hostMachNative);
            if (decisionMachNative) room.hostMachNative = decisionMachNative;
            if (isEphemeral) {
              // Ephemeral one-time support: never issue or persist a trusted token,
              // and immediately burn/rotate the 6-digit pairing code so it cannot be reused.
              room.activeSessionToken = null;
              room.activeSessionEphemeral = true;
              rotateCode(room, 'ephemeral_consumed');
              const approvedHostHz =
                Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0
                  ? Math.round(Number(msg.hostDisplayFrequency))
                  : null;
              sendWs(pending, {
                type: 'client:approved',
                protoVersion: 2,
                mode: approvedMode,
                ephemeral: true,
                capabilities,
                mediaMode: approvedMediaMode,
                engineMode: approvedEngineMode,
                ...(approvedHostHz !== null ? { hostDisplayFrequency: approvedHostHz } : {}),
                ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
              ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
              ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
                hostId: getPublicHostId(),
                hostLabel: room.hostLabel,
                audioEnabled: Boolean(room.audioEnabled),
              });
              return;
            }
            const issued = trustStore.issueToken({
              mode: approvedMode,
              deviceLabel: pendingMeta.deviceLabel || '局域网移动设备',
              platformHint: pendingMeta.platformHint || 'Mobile',
              ipMasked: pendingMeta.ipMasked || 'LAN',
              source: 'lan',
            });
            const sessionToken = issued.sessionToken;
            room.activeSessionToken = sessionToken;
            room.activeSessionEphemeral = false;
            const approvedPreferredIp =
              (pending && pending._socket && typeof pending._socket.localAddress === 'string' && pending._socket.localAddress) ||
              getPreferredLanIp();
            const approvedMac = pickPrimaryPhysicalMac(os.networkInterfaces(), approvedPreferredIp);
            const approvedHostHzTrusted =
              Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0
                ? Math.round(Number(msg.hostDisplayFrequency))
                : null;
            sendWs(pending, {
              type: 'client:approved',
              protoVersion: 2,
              mode: approvedMode,
              ephemeral: false,
              capabilities,
              mediaMode: approvedMediaMode,
              engineMode: approvedEngineMode,
              ...(approvedHostHzTrusted !== null ? { hostDisplayFrequency: approvedHostHzTrusted } : {}),
              ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
              ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
              ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
              hostId: getPublicHostId(),
              hostLabel: room.hostLabel,
              audioEnabled: Boolean(room.audioEnabled),
              sessionToken,
              ...(approvedMac ? { macAddress: approvedMac } : {}),
            });
            return;
          }
          if (role === 'host' && msg.type === 'host:emergency_stop') {
            trustStore.revokeAllTokens();
            clearClientGraceTimer(room);
            room.activeSessionToken = null;
            if (room.activeSessionCapabilities) {
              room.activeSessionCapabilities = {
                ...room.activeSessionCapabilities,
                agentBridge: 'off',
                agentWssFallback: false,
              };
            }
            if (room.activeClientWs) {
              sendWs(room.activeClientWs, {
                type: 'session:permission_updated',
                controlEnabled: false,
                reason: '电脑端已触发物理急停 (Ctrl+Alt+Esc)，已切换至只读观看模式',
              });
            }
            return;
          }
          if (msg.type === 'rtc:offer' || msg.type === 'rtc:answer' || msg.type === 'rtc:ice') {
            const peer = role === 'host' ? room.activeClientWs : room.hostWs;
            if (peer) sendWs(peer, msg);
            return;
          }
          if (msg.type === 'session:engine_switch') {
            const isApprovedClient =
              Boolean(room.hostWs && room.activeClientWs) &&
              role === 'client' &&
              ws === room.activeClientWs;
            if (!isApprovedClient) {
              sendWs(ws, { type: 'error', message: 'Forbidden: session:engine_switch requires an active paired client' });
              return;
            }
            const nextMode = normalizeEngineMode(msg.engineMode);
            sendWs(room.hostWs, {
              type: 'session:engine_switch',
              engineMode: nextMode,
              ...(msg.machConfig && typeof msg.machConfig === 'object' && !Array.isArray(msg.machConfig) ? { machConfig: msg.machConfig } : {}),
              ...(msg.force === true ? { force: true } : {}),
              ...(typeof msg.reason === 'string' && msg.reason ? { reason: msg.reason.slice(0, 128) } : {}),
            });
            return;
          }
          if (msg.type === 'session:engine_ready') {
            const isApprovedHost =
              Boolean(room.hostWs && room.activeClientWs) &&
              role === 'host' &&
              ws === room.hostWs;
            if (!isApprovedHost) {
              sendWs(ws, { type: 'error', message: 'Forbidden: session:engine_ready requires an active paired host' });
              return;
            }
            const nextMode = normalizeEngineMode(msg.engineMode);
            const readyEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
            if (readyEncoders) room.hostVideoEncoders = readyEncoders;
            const readyPlatform = normalizeHostPlatform(msg.hostPlatform);
            if (readyPlatform) room.hostPlatform = readyPlatform;
            const readyMachNative = normalizeHostMachNative(msg.hostMachNative);
            if (readyMachNative) room.hostMachNative = readyMachNative;
            sendWs(room.activeClientWs, {
              type: 'session:engine_ready',
              engineMode: nextMode,
              ok: msg.ok !== false,
              ...(Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0
                ? { hostDisplayFrequency: Math.round(Number(msg.hostDisplayFrequency)) }
                : {}),
              ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
              ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
              ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
              ...(msg.busyMcp === true ? { busyMcp: true } : {}),
              ...(typeof msg.reason === 'string' && msg.reason ? { reason: msg.reason.slice(0, 160) } : {}),
            });
            return;
          }
          if (msg.type === 'agent:e2ee_init' || msg.type === 'agent:e2ee_frame') {
            const isApprovedPair =
              Boolean(room.hostWs && room.activeClientWs) &&
              (role === 'host' ? ws === room.hostWs : ws === room.activeClientWs);
            if (!isApprovedPair) {
              sendWs(ws, { type: 'error', message: 'Forbidden: agent E2EE channel requires an approved session' });
              return;
            }
            if (room.activeSessionEphemeral) {
              sendWs(ws, { type: 'error', message: 'Forbidden: agent E2EE channel is disabled for ephemeral sessions' });
              return;
            }
            if (!room.activeSessionCapabilities || room.activeSessionCapabilities.agentWssFallback !== true) {
              sendWs(ws, {
                type: 'error',
                message: 'Forbidden: agentWssFallback capability is not enabled for this session',
              });
              return;
            }
            const peer = role === 'host' ? room.activeClientWs : room.hostWs;
            if (msg.type === 'agent:e2ee_init') {
              const jwk = msg.pubKeyJwk;
              const validJwk =
                jwk &&
                typeof jwk === 'object' &&
                jwk.kty === 'EC' &&
                jwk.crv === 'P-256' &&
                typeof jwk.x === 'string' &&
                jwk.x.length >= 32 &&
                jwk.x.length <= 128 &&
                typeof jwk.y === 'string' &&
                jwk.y.length >= 32 &&
                jwk.y.length <= 128;
              const validSalt = typeof msg.saltB64 === 'string' && msg.saltB64.length >= 16 && msg.saltB64.length <= 64;
              if (!validJwk || !validSalt) {
                sendWs(ws, { type: 'error', message: 'Invalid agent:e2ee_init payload' });
                return;
              }
              const hasValidAuthTag =
                msg.authVersion === 2 &&
                typeof msg.authTag === 'string' &&
                msg.authTag.length >= 32 &&
                msg.authTag.length <= 128;
              if (peer) {
                const fwdInit = {
                  type: 'agent:e2ee_init',
                  pubKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
                  saltB64: msg.saltB64,
                  ...(hasValidAuthTag ? { authVersion: 2, authTag: msg.authTag } : {}),
                  ...(role === 'client' && room.activeSessionToken
                    ? { localSessionToken: room.activeSessionToken }
                    : {}),
                };
                sendWs(peer, fwdInit);
              }
              return;
            }
            const seq = Number(msg.seq);
            if (!Number.isSafeInteger(seq) || seq <= 0) {
              sendWs(ws, { type: 'error', message: 'Invalid agent:e2ee_frame seq' });
              return;
            }
            if (typeof msg.ivB64 !== 'string' || msg.ivB64.length < 12 || msg.ivB64.length > 32) {
              sendWs(ws, { type: 'error', message: 'Invalid agent:e2ee_frame ivB64' });
              return;
            }
            if (typeof msg.ctB64 !== 'string' || !msg.ctB64 || msg.ctB64.length > 96 * 1024) {
              sendWs(ws, { type: 'error', message: 'agent:e2ee_frame exceeds size limit' });
              return;
            }
            const direction = role === 'host' ? 'host->client' : 'client->host';
            if (!room.agentE2eeBuckets) room.agentE2eeBuckets = {};
            const nowMs = Date.now();
            let bucket = room.agentE2eeBuckets[direction];
            if (!bucket) {
              bucket = { tokens: 150, lastMs: nowMs };
              room.agentE2eeBuckets[direction] = bucket;
            } else {
              const elapsedSec = Math.max(0, (nowMs - bucket.lastMs) / 1000);
              bucket.tokens = Math.min(150, bucket.tokens + elapsedSec * 120);
              bucket.lastMs = nowMs;
            }
            if (bucket.tokens < 1) {
              sendWs(ws, { type: 'error', message: 'agent:e2ee_frame rate limit exceeded' });
              return;
            }
            bucket.tokens -= 1;
            if (peer) {
              sendWs(peer, {
                type: 'agent:e2ee_frame',
                seq,
                ivB64: msg.ivB64,
                ctB64: msg.ctB64,
              });
            }
            return;
          }
          if (msg.type === 'session:close') {
            const peer = role === 'host' ? room.activeClientWs || room.pendingClientWs : room.hostWs;
            if (peer) {
              sendWs(peer, {
                type: role === 'host' ? 'session:closed' : 'host:client_disconnected',
                reason: msg.reason || '对方已断开连接',
              });
            }
            if (role === 'host') {
              clearClientGraceTimer(room);
              room.detachedSessionToken = null;
              if (room.activeClientWs) {
                const activeWs = room.activeClientWs;
                room.activeClientWs = null;
                room.activeSessionToken = null;
                room.activeSessionEphemeral = false;
                room.activeSessionCapabilities = null;
                socketRoom.delete(activeWs);
                try {
                  activeWs.close();
                } catch {}
              }
              if (room.pendingClientWs) {
                const pendingWs = room.pendingClientWs;
                room.pendingClientWs = null;
                room.pendingClientMeta = null;
                socketRoom.delete(pendingWs);
                try {
                  pendingWs.close();
                } catch {}
              }
            } else {
              clearClientGraceTimer(room);
              if (room.activeClientWs === ws) {
                room.activeClientWs = null;
                room.activeSessionToken = null;
                room.activeSessionEphemeral = false;
                room.activeSessionCapabilities = null;
              }
              if (room.pendingClientWs === ws) {
                room.pendingClientWs = null;
                room.pendingClientMeta = null;
              }
              socketRoom.delete(ws);
            }
          }
        });

        ws.on('close', () => {
          pendingLanPasswordAuth.delete(ws);
          const meta = socketRoom.get(ws);
          if (!meta) return;
          socketRoom.delete(ws);
          const { room, role } = meta;
          if (role === 'host') {
            clearClientGraceTimer(room);
            roomsByCode.delete(room.code);
            if (room.activeClientWs) {
              sendWs(room.activeClientWs, { type: 'session:closed', reason: '电脑端已关闭共享' });
            }
            if (room.pendingClientWs) {
              sendWs(room.pendingClientWs, { type: 'session:closed', reason: '电脑端已关闭共享' });
            }
          } else {
            const wasActive = room.activeClientWs === ws;
            const wasPending = room.pendingClientWs === ws;
            if (wasActive) {
              const detachedToken = room.activeSessionToken;
              room.activeClientWs = null;
              room.activeSessionToken = null;
              if (clientGracePeriodMs > 0 && detachedToken) {
                clearClientGraceTimer(room);
                room.detachedSessionToken = detachedToken;
                room.clientGraceTimer = setTimeout(() => {
                  room.clientGraceTimer = null;
                  room.detachedSessionToken = null;
                  if (!room.activeClientWs) {
                    room.activeSessionEphemeral = false;
                    room.activeSessionCapabilities = null;
                  }
                  if (!room.activeClientWs && room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
                    sendWs(room.hostWs, { type: 'host:client_disconnected', reason: '控制设备已断开' });
                  }
                }, clientGracePeriodMs);
                if (typeof room.clientGraceTimer.unref === 'function') {
                  room.clientGraceTimer.unref();
                }
              } else {
                room.activeSessionEphemeral = false;
                room.activeSessionCapabilities = null;
                sendWs(room.hostWs, { type: 'host:client_disconnected', reason: '控制设备已断开' });
              }
            } else if (wasPending) {
              room.pendingClientWs = null;
              room.pendingClientMeta = null;
              sendWs(room.hostWs, { type: 'host:pending_cancelled', reason: '请求连接的设备已断开' });
            }
          }
        });
      });

      server.on('close', () => {
        clearInterval(ttlTimer);
        clearInterval(pingTimer);
        for (const room of new Set(roomsByCode.values())) {
          clearClientGraceTimer(room);
        }
        localSignalingRunning = false;
        revokeAllTrustedTokensCallback = null;
        revokeOneTrustedTokenCallback = null;
        updateActiveTrustedTokenModeCallback = null;
      });

      let triedIpv4Fallback = false;
      const onListenError = (err) => {
        if (!triedIpv4Fallback && err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
          triedIpv4Fallback = true;
          server.once('error', onListenError);
          server.listen(localSignalingPort, '0.0.0.0', onListening);
          return;
        }
        clearInterval(ttlTimer);
        clearInterval(pingTimer);
        localSignalingRunning = false;
        revokeAllTrustedTokensCallback = null;
        revokeOneTrustedTokenCallback = null;
        updateActiveTrustedTokenModeCallback = null;
        reject(err);
      };

      const onListening = () => {
        server.removeListener('error', onListenError);
        // With port 0 the OS picks the real port; capture it so every URL and
        // discovery reply reports the bound port instead of 0.
        const bound = server.address();
        if (bound && typeof bound === 'object' && bound.port) {
          localSignalingPort = bound.port;
        }
        localHttpServer = server;
        localWss = wss;
        localSignalingRunning = true;
        // Start zero-dependency UDP LAN/Hotspot discovery responder on same port (non-fatal)
        try {
          if (localUdpDiscoverySocket) {
            try { localUdpDiscoverySocket.close(); } catch {}
            localUdpDiscoverySocket = null;
          }
          const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
          udp.on('error', (err) => {
            console.warn('[AirDesk Discovery UDP] Non-fatal socket error:', err.message);
          });
          udp.on('message', (buf, rinfo) => {
            const text = buf.toString('utf8', 0, Math.min(buf.length, 64)).trim();
            if (!text.startsWith('AIRDESK_DISCOVER')) return;
            const reply = Buffer.from(
              JSON.stringify({
                t: 'airdesk:here',
                service: 'airdesk',
                version: appVersion,
                hostId: getPublicHostId(),
                hostname: os.hostname(),
                port: localSignalingPort,
                addresses: getLocalNetworkInterfaces()
                  .filter((i) => i.family === 'IPv4')
                  .map((i) => i.address),
              }),
              'utf8'
            );
            udp.send(reply, rinfo.port, rinfo.address, () => {});
          });
          udp.bind(localSignalingPort, '0.0.0.0', () => {
            try { udp.setBroadcast(true); } catch {}
          });
          localUdpDiscoverySocket = udp;
        } catch (udpErr) {
          console.warn('[AirDesk Discovery UDP] Failed to bind:', udpErr.message);
        }
        resolve(getLocalSignalingInfo());
      };

      server.once('error', onListenError);
      // B3-8: Dual-stack listen with automatic fallback to 0.0.0.0 when IPv6 is disabled.
      server.listen({ port: localSignalingPort, host: '::', ipv6Only: false }, onListening);
    });
  }

  function stopLocalSignalingServer() {
    revokeAllTrustedTokensCallback = null;
    revokeOneTrustedTokenCallback = null;
    updateActiveTrustedTokenModeCallback = null;
    for (const waiter of pendingTrustedWaiters) {
      if (waiter.timer) {
        try {
          clearTimeout(waiter.timer);
        } catch {}
        waiter.timer = null;
      }
    }
    pendingTrustedWaiters.clear();
    pendingLanPasswordAuth.clear();
    if (localUdpDiscoverySocket) {
      try {
        localUdpDiscoverySocket.close();
      } catch {}
      localUdpDiscoverySocket = null;
    }
    if (localWss) {
      for (const client of localWss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      try {
        localWss.close();
      } catch {}
      localWss = null;
    }
    if (localHttpServer) {
      try {
        localHttpServer.close();
      } catch {}
      localHttpServer = null;
    }
    localSignalingRunning = false;
    return getLocalSignalingInfo();
  }

  function listTrustedDevices() {
    return trustStore.listTrustedDevices();
  }

  function revokeAllTrustedTokens() {
    if (revokeAllTrustedTokensCallback) {
      revokeAllTrustedTokensCallback();
    } else {
      trustStore.revokeAllTokens();
    }
  }

  function revokeTrustedToken(tokenPrefix) {
    if (revokeOneTrustedTokenCallback) {
      revokeOneTrustedTokenCallback(tokenPrefix);
    } else {
      trustStore.revokeToken(tokenPrefix);
    }
  }

  function updateActiveTrustedTokenMode(nextMode) {
    if (updateActiveTrustedTokenModeCallback) {
      updateActiveTrustedTokenModeCallback(nextMode);
    }
  }

  function getLocalSignalingPort() {
    return localSignalingPort;
  }

  // Diagnostics: how many verified clients are currently parked waiting for a
  // room. Exposed so tests can assert no waiter (and therefore no timer) is
  // left behind after a drain.
  function getPendingTrustedWaiterCount() {
    return pendingTrustedWaiters.size;
  }

  return {
    getLocalNetworkInterfaces,
    getLocalSignalingInfo,
    getLocalSignalingPort,
    checkFirewallRule,
    ensureFirewallRule,
    setupUsbDirectConnection,
    startLocalSignalingServer,
    stopLocalSignalingServer,
    listTrustedDevices,
    revokeAllTrustedTokens,
    revokeTrustedToken,
    updateActiveTrustedTokenMode,
    getPendingTrustedWaiterCount,
  };
}

module.exports = {
  createLanServerManager,
};
