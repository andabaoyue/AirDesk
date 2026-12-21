'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

/**
 * Manages the Windows low-level keyboard hook helper (`airdesk-viewer-kbd-hook.exe`).
 * Lazy-spawns on first exclusive-mode activation, keeps the helper warm for instant
 * re-entry, and tears it down cleanly on app quit. No-op on non-Windows platforms.
 */
function createViewerKbdHookManager({ app, appRootDir, onHookEvent, log } = {}) {
  let child = null;
  let stdoutBuf = '';
  let stopping = false;
  let missingLogged = false;
  let lastState = { enabled: false, hwndStr: '0' };

  function emitLog(msg) {
    if (typeof log === 'function') {
      try {
        log(msg);
      } catch {}
    }
  }

  function resolveHookExePath() {
    const baseDir =
      app && app.isPackaged
        ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native')
        : path.join(appRootDir || path.join(__dirname, '..', '..'), 'native');
    return path.join(baseDir, 'airdesk-viewer-kbd-hook.exe');
  }

  function sendCommand(payload) {
    if (!child || !child.stdin || !child.stdin.writable || child.stdin.destroyed) {
      return false;
    }
    try {
      child.stdin.write(JSON.stringify(payload) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  function handleStdoutChunk(chunk) {
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf('\n');
    while (nl !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) {
        try {
          const evt = JSON.parse(line);
          if (evt && typeof evt === 'object') {
            if (evt.event === 'hook_ready' && lastState.enabled && lastState.hwndStr && lastState.hwndStr !== '0') {
              sendCommand({ cmd: 'set_state', enabled: true, hwnd: lastState.hwndStr });
            }
            if (typeof onHookEvent === 'function') {
              onHookEvent(evt);
            }
          }
        } catch {}
      }
      nl = stdoutBuf.indexOf('\n');
    }
  }

  function ensureStarted() {
    if (process.platform !== 'win32' || stopping) return false;
    if (child && !child.killed && child.exitCode === null) return true;

    const exePath = resolveHookExePath();
    if (!fs.existsSync(exePath)) {
      if (!missingLogged) {
        missingLogged = true;
        emitLog(`[viewer-kbd-hook] helper not found at ${exePath}; falling back to before-input-event`);
      }
      return false;
    }

    stdoutBuf = '';
    try {
      const proc = spawn(exePath, ['--parent-pid', String(process.pid)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      child = proc;

      if (proc.stdin) {
        proc.stdin.on('error', () => {});
      }
      if (proc.stdout) {
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', handleStdoutChunk);
        proc.stdout.on('error', () => {});
      }
      proc.on('error', (err) => {
        emitLog(`[viewer-kbd-hook] spawn error: ${err && err.message ? err.message : String(err)}`);
        if (child === proc) child = null;
      });
      proc.on('exit', () => {
        if (child === proc) child = null;
      });
      return true;
    } catch (err) {
      emitLog(`[viewer-kbd-hook] failed to start: ${err && err.message ? err.message : String(err)}`);
      child = null;
      return false;
    }
  }

  function setExclusiveState({ enabled = false, hwndStr = '0' } = {}) {
    const wantEnabled = Boolean(enabled);
    const safeHwnd = wantEnabled && hwndStr ? String(hwndStr) : '0';
    lastState = { enabled: wantEnabled, hwndStr: safeHwnd };

    if (process.platform !== 'win32' || stopping) return false;
    if (wantEnabled) {
      if (!ensureStarted()) return false;
      return sendCommand({ cmd: 'set_state', enabled: true, hwnd: safeHwnd });
    }
    if (child && !child.killed && child.exitCode === null) {
      return sendCommand({ cmd: 'set_state', enabled: false, hwnd: '0' });
    }
    return true;
  }

  function stop() {
    stopping = true;
    lastState = { enabled: false, hwndStr: '0' };
    const proc = child;
    child = null;
    if (!proc) return;
    try {
      if (proc.stdin && proc.stdin.writable && !proc.stdin.destroyed) {
        proc.stdin.write('{"cmd":"stop"}\n');
        proc.stdin.end();
      }
    } catch {}
    const killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null && !proc.killed) {
          proc.kill();
        }
      } catch {}
    }, 400);
    if (typeof killTimer.unref === 'function') {
      killTimer.unref();
    }
  }

  return {
    setExclusiveState,
    stop,
    getState: () => ({
      running: Boolean(child && !child.killed && child.exitCode === null),
      enabled: lastState.enabled,
      hwndStr: lastState.hwndStr,
    }),
  };
}

module.exports = {
  createViewerKbdHookManager,
};
