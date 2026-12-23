// AirDesk v0.28.0 — Main-process manager for Windows Mach Phase 2 Native Encoder Sidecar
// Handles --probe caching, per-session authenticated Named Pipe (32-byte secret + 8MB frameLen cap),
// NDJSON control channel, MessagePortMain zero-JSON frame forwarding, and crash fallback.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const MAX_PIPE_FRAME_BYTES = 8 * 1024 * 1024;
const MIN_PIPE_FRAME_BYTES = 24;
const PIPE_SECRET_BYTES = 32;
const PIPE_AUTH_TIMEOUT_MS = 3000;

function createMachNativeManager({
  app,
  getMainWindow = () => null,
  MessageChannelMain = null,
  binaryPathOverride = null,
  platform = process.platform,
} = {}) {
  let cachedProbe = null;
  let sessionGen = 0;
  let activeProc = null;
  let activePipeServer = null;
  let activePipeSocket = null;
  let activePortMain = null;
  let pipeAuthTimer = null;
  let sessionActive = false;
  let expectedSecretBuf = null;
  let pipeAuthed = false;
  let pipeConnected = false;
  let pipeFramesIn = 0;
  let pipeFramesDroppedOverload = 0;
  let awaitingKeyframeAfterDrop = false;
  let lastEvent = null;
  let lastStopReason = '';
  let rxChunks = [];
  let rxTotalBytes = 0;
  let lastStats = null;

  function resolveBinaryPath() {
    if (binaryPathOverride) return binaryPathOverride;
    const baseDir =
      app && app.isPackaged
        ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native')
        : path.join(__dirname, '..', '..', 'native');
    return path.join(baseDir, 'airdesk-mach-encoder.exe');
  }

  function sendHostEvent(channel, payload) {
    const win = getMainWindow();
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      try {
        win.webContents.send(channel, payload);
      } catch {}
    }
  }

  function probeCapabilities({ force = false } = {}) {
    if (!force && cachedProbe) {
      return Promise.resolve(cachedProbe);
    }
    if (platform !== 'win32') {
      cachedProbe = { supported: false, reason: 'host_non_windows', vendor: 'unknown', captureApis: [] };
      return Promise.resolve(cachedProbe);
    }
    const bin = resolveBinaryPath();
    if (!fs.existsSync(bin)) {
      cachedProbe = { supported: false, reason: 'sidecar_binary_missing', vendor: 'unknown', captureApis: [] };
      return Promise.resolve(cachedProbe);
    }
    return new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        cachedProbe = val;
        resolve(val);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish({ supported: false, reason: 'probe_timeout', vendor: 'unknown', captureApis: [] });
      }, 4000);
      if (typeof timer.unref === 'function') timer.unref();

      let child;
      try {
        child = spawn(bin, ['--probe'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch {
        clearTimeout(timer);
        finish({ supported: false, reason: 'probe_spawn_failed', vendor: 'unknown', captureApis: [] });
        return;
      }
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 65536) stdout = stdout.slice(0, 65536);
      });
      child.on('error', () => {
        clearTimeout(timer);
        finish({ supported: false, reason: 'probe_error', vendor: 'unknown', captureApis: [] });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          finish({ supported: false, reason: 'probe_nonzero_exit', vendor: 'unknown', captureApis: [] });
          return;
        }
        try {
          const line = stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .pop();
          const parsed = JSON.parse(line || '{}');
          finish({
            supported: parsed.supported === true,
            vendor: typeof parsed.vendor === 'string' ? parsed.vendor : 'unknown',
            captureApis: Array.isArray(parsed.captureApis) ? parsed.captureApis : [],
            hevc444: parsed.hevc444 === true,
            hevc10: parsed.hevc10 === true,
            hevc420: parsed.hevc420 === true,
            av1444: parsed.av1444 === true,
            av1420: parsed.av1420 === true,
            h264444: parsed.h264444 === true,
            h264420: parsed.h264420 === true,
            maxFps: Number.isFinite(Number(parsed.maxFps)) ? Math.round(Number(parsed.maxFps)) : 60,
            minBitrateKbps:
              Number.isFinite(Number(parsed.minBitrateKbps)) && Number(parsed.minBitrateKbps) >= 500
                ? Math.round(Number(parsed.minBitrateKbps))
                : 800,
          });
        } catch {
          finish({ supported: false, reason: 'probe_parse_failed', vendor: 'unknown', captureApis: [] });
        }
      });
    });
  }

  // B1-7: Drain exactly `n` bytes from rxChunks directly into an independent Uint8Array (zero full-queue Buffer.concat, no Node 8KB slab sharing).
  function takeRxUint8Array(n, skipBytes = 0) {
    if (rxTotalBytes < n || skipBytes < 0 || skipBytes > n) return null;
    const out = new Uint8Array(n - skipBytes);
    let remaining = n;
    let skipped = 0;
    let writeOffset = 0;
    while (remaining > 0 && rxChunks.length > 0) {
      const head = rxChunks[0];
      const take = Math.min(head.length, remaining);
      if (skipped < skipBytes) {
        const toSkip = Math.min(take, skipBytes - skipped);
        skipped += toSkip;
        if (take > toSkip) {
          out.set(head.subarray(toSkip, take), writeOffset);
          writeOffset += take - toSkip;
        }
      } else {
        out.set(head.subarray(0, take), writeOffset);
        writeOffset += take;
      }
      if (take === head.length) {
        rxChunks.shift();
      } else {
        rxChunks[0] = head.subarray(take);
      }
      remaining -= take;
      rxTotalBytes -= take;
    }
    return out;
  }

  function takeRxBytes(n) {
    const u8 = takeRxUint8Array(n, 0);
    return u8 ? Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength) : null;
  }

  function peekRxUint32LE() {
    if (rxTotalBytes < 4) return -1;
    if (rxChunks[0].length >= 4) return rxChunks[0].readUInt32LE(0);
    const flat = Buffer.concat(rxChunks, rxTotalBytes);
    rxChunks = [flat];
    return flat.readUInt32LE(0);
  }

  function handlePipeData(chunk, onFrame) {
    if (chunk && chunk.length > 0) {
      rxChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      rxTotalBytes += chunk.length;
    }

    if (!pipeAuthed) {
      if (rxTotalBytes < PIPE_SECRET_BYTES) return;
      const receivedSecret = takeRxBytes(PIPE_SECRET_BYTES);
      if (
        !expectedSecretBuf ||
        !receivedSecret ||
        receivedSecret.length !== expectedSecretBuf.length ||
        !crypto.timingSafeEqual(receivedSecret, expectedSecretBuf)
      ) {
        stopSession('pipe_auth_rejected');
        sendHostEvent('airdesk:mach-native-event', { event: 'error', reason: 'pipe_auth_rejected' });
        return;
      }
      pipeAuthed = true;
      if (pipeAuthTimer) {
        clearTimeout(pipeAuthTimer);
        pipeAuthTimer = null;
      }
    }

    let framesThisTick = 0;
    while (rxTotalBytes >= 4) {
      const frameLen = peekRxUint32LE();
      if (frameLen < MIN_PIPE_FRAME_BYTES || frameLen > MAX_PIPE_FRAME_BYTES) {
        stopSession('sidecar_protocol_error');
        sendHostEvent('airdesk:mach-native-event', { event: 'error', reason: 'sidecar_protocol_error' });
        return;
      }
      if (rxTotalBytes < 4 + frameLen) break;
      const frameBuf = takeRxUint8Array(4 + frameLen, 4);
      pipeFramesIn += 1;
      framesThisTick += 1;

      const isKeyframe = (frameBuf[3] & 1) !== 0;
      if (awaitingKeyframeAfterDrop) {
        if (!isKeyframe) {
          pipeFramesDroppedOverload += 1;
          continue;
        }
        awaitingKeyframeAfterDrop = false;
      } else if (!isKeyframe && (framesThisTick > 6 || rxTotalBytes > 1024 * 1024)) {
        // Main-process overload protection: never drop an isolated delta without requesting
        // a fresh IDR, otherwise the WebCodecs decoder will corrupt or fall back.
        pipeFramesDroppedOverload += 1;
        awaitingKeyframeAfterDrop = true;
        requestIdr('main_overload_drop');
        continue;
      }

      if (typeof onFrame === 'function') {
        onFrame(frameBuf);
      } else if (activePortMain) {
        try {
          activePortMain.postMessage(frameBuf);
        } catch {}
      }
    }
  }

  function stopSession(reason = 'stopped', opts = {}) {
    const rawExpectedGen = opts && typeof opts === 'object' ? opts.expectedGen : undefined;
    const expectedGen =
      rawExpectedGen !== undefined &&
      rawExpectedGen !== null &&
      rawExpectedGen !== '' &&
      Number.isSafeInteger(Number(rawExpectedGen))
        ? Number(rawExpectedGen)
        : null;
    if (expectedGen !== null && expectedGen !== sessionGen) {
      return { ok: true, ignored: true, reason: 'stale_stop_ignored' };
    }
    sessionGen += 1;
    if (pipeAuthTimer) {
      clearTimeout(pipeAuthTimer);
      pipeAuthTimer = null;
    }
    const wasActive = sessionActive;
    sessionActive = false;
    pipeAuthed = false;
    pipeConnected = false;
    awaitingKeyframeAfterDrop = false;
    if (wasActive || !lastStopReason) {
      lastStopReason = String(reason || 'stopped');
    }
    expectedSecretBuf = null;
    rxChunks = [];
    rxTotalBytes = 0;

    if (activeProc && !activeProc.killed) {
      try {
        if (activeProc.stdin && activeProc.stdin.writable) {
          activeProc.stdin.write(JSON.stringify({ cmd: 'stop', reason }) + '\n');
          activeProc.stdin.end();
        }
      } catch {}
      const procRef = activeProc;
      const t = setTimeout(() => {
        try {
          if (!procRef.killed) procRef.kill();
        } catch {}
      }, 200);
      if (typeof t.unref === 'function') t.unref();
    }
    activeProc = null;

    if (activePipeSocket) {
      try {
        activePipeSocket.destroy();
      } catch {}
      activePipeSocket = null;
    }
    if (activePipeServer) {
      try {
        activePipeServer.close();
      } catch {}
      activePipeServer = null;
    }
    if (activePortMain) {
      try {
        activePortMain.close();
      } catch {}
      activePortMain = null;
    }
    return { ok: true, wasActive, reason };
  }

  function startSession(opts = {}, { onFrame = null, spawnOverride = null } = {}) {
    stopSession('restart');
    const myGen = ++sessionGen;
    if (platform !== 'win32' && !spawnOverride) {
      return Promise.resolve({ ok: false, reason: 'host_non_windows' });
    }
    const bin = resolveBinaryPath();
    if (!spawnOverride && !fs.existsSync(bin)) {
      return Promise.resolve({ ok: false, reason: 'sidecar_binary_missing' });
    }

    const tokenHex = crypto.randomBytes(8).toString('hex');
    let pipeName;
    if (platform === 'win32') {
      pipeName = `\\\\.\\pipe\\AirDeskMachVideo-${process.pid}-${tokenHex}`;
    } else {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
      const sockDir = path.join(os.tmpdir(), `airdesk-mach-${uid}`);
      try {
        fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      } catch {}
      pipeName = path.join(sockDir, `airdesk-mach-${process.pid}-${tokenHex}.sock`);
    }
    expectedSecretBuf = crypto.randomBytes(PIPE_SECRET_BYTES);
    const secretHex = expectedSecretBuf.toString('hex');
    pipeAuthed = false;
    pipeConnected = false;
    pipeFramesIn = 0;
    pipeFramesDroppedOverload = 0;
    awaitingKeyframeAfterDrop = false;
    lastEvent = null;
    lastStats = null;
    rxChunks = [];
    rxTotalBytes = 0;

    return new Promise((resolve) => {
      const server = net.createServer((sock) => {
        if (activePipeSocket) {
          sock.destroy();
          return;
        }
        activePipeSocket = sock;
        pipeConnected = true;
        sock.on('data', (chunk) => handlePipeData(chunk, onFrame));
        sock.on('error', () => {});
      });

      server.on('error', (err) => {
        if (myGen !== sessionGen) {
          try { server.close(); } catch {}
          resolve({ ok: false, reason: 'stale_session_start' });
          return;
        }
        stopSession('pipe_server_error');
        resolve({ ok: false, reason: 'pipe_server_error', detail: err.message });
      });

      server.listen(pipeName, () => {
        if (myGen !== sessionGen) {
          try { server.close(); } catch {}
          resolve({ ok: false, reason: 'stale_session_start' });
          return;
        }
        if (platform !== 'win32') {
          try {
            fs.chmodSync(pipeName, 0o600);
          } catch {}
        }
        activePipeServer = server;
        const win = getMainWindow();
        if (MessageChannelMain && win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
          const { port1, port2 } = new MessageChannelMain();
          activePortMain = port1;
          port1.start();
          // Transfer port2 to preload.cjs; preload holds port2 internally (contextIsolation safe)
          win.webContents.postMessage('airdesk:mach-video-port', null, [port2]);
        }

        try {
          // B6-4: Never pass pipe secret on CLI (--secret); deliver via private stdin `auth` command.
          const args = ['--pipe', pipeName, '--parent-pid', String(process.pid)];
          activeProc = spawnOverride
            ? spawnOverride(args, { pipeName, secretHex })
            : spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        } catch (err) {
          stopSession('sidecar_spawn_failed');
          resolve({ ok: false, reason: 'sidecar_spawn_failed', detail: err.message });
          return;
        }

        sessionActive = true;
        pipeAuthTimer = setTimeout(() => {
          pipeAuthTimer = null;
          if (sessionActive && myGen === sessionGen && !pipeAuthed) {
            stopSession('pipe_auth_timeout');
            sendHostEvent('airdesk:mach-native-event', { event: 'error', reason: 'pipe_auth_timeout' });
          }
        }, PIPE_AUTH_TIMEOUT_MS);
        if (typeof pipeAuthTimer.unref === 'function') pipeAuthTimer.unref();
        const procRef = activeProc;
        let outBuf = '';
        if (procRef.stdout) {
          procRef.stdout.on('data', (chunk) => {
            if (!sessionActive || activeProc !== procRef || myGen !== sessionGen) return;
            outBuf += chunk.toString('utf8');
            let nl;
            while ((nl = outBuf.indexOf('\n')) >= 0) {
              const line = outBuf.slice(0, nl).trim();
              outBuf = outBuf.slice(nl + 1);
              if (!line) continue;
              if (!sessionActive || activeProc !== procRef || myGen !== sessionGen) return;
              try {
                const evt = JSON.parse(line);
                lastEvent = evt;
                if (evt.event === 'stats') lastStats = evt;
                sendHostEvent('airdesk:mach-native-event', evt);
              } catch {}
            }
          });
        }
        procRef.on('exit', (code) => {
          if (activeProc !== procRef || myGen !== sessionGen) return;
          const unexpected = sessionActive;
          if (unexpected) {
            stopSession('sidecar_crashed');
            sendHostEvent('airdesk:mach-native-event', {
              event: 'error',
              reason: 'sidecar_crashed',
              exitCode: code,
            });
          }
        });
        procRef.on('error', () => {
          if (activeProc !== procRef || myGen !== sessionGen) return;
          if (sessionActive) {
            stopSession('sidecar_error');
            sendHostEvent('airdesk:mach-native-event', { event: 'error', reason: 'sidecar_error' });
          }
        });

        sendControl({ cmd: 'auth', pipe: pipeName, secret: secretHex });
        sendControl({ cmd: 'start', ...opts });
        resolve({ ok: true, pipeName, sessionGen: myGen });
      });
    });
  }

  function sendControl(obj) {
    if (!activeProc || !activeProc.stdin || !activeProc.stdin.writable) return false;
    try {
      activeProc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  function reconfigure(opts = {}) {
    return { ok: sendControl({ cmd: 'reconfigure', ...opts }) };
  }

  function requestIdr(reason = 'pli') {
    return { ok: sendControl({ cmd: 'request_idr', reason }) };
  }

  return {
    probeCapabilities,
    startSession,
    stopSession,
    reconfigure,
    requestIdr,
    isActive: () => sessionActive,
    getLastStats: () => lastStats,
    getDiagnostics: () => ({
      active: sessionActive,
      pipeConnected,
      pipeAuthed,
      pipeFramesIn,
      pipeFramesDroppedOverload,
      lastEvent,
      lastStats,
      lastStopReason,
    }),
    MAX_PIPE_FRAME_BYTES,
  };
}

module.exports = {
  createMachNativeManager,
  MAX_PIPE_FRAME_BYTES,
  MIN_PIPE_FRAME_BYTES,
};
