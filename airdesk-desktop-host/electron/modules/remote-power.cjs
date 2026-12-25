const { execFile } = require('child_process');
const path = require('path');

function resolveWinSystem32Exe(exeName) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(sysRoot, 'System32', exeName);
}

const VALID_POWER_ACTIONS = Object.freeze(['lock', 'sleep', 'restart']);
const VALID_POWER_ACTION_SET = new Set(VALID_POWER_ACTIONS);

function runExecFile(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr && stderr.trim()) || err.message || String(err)));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function createRemotePowerManager({
  platform = process.platform,
  getSessionGate = () => ({
    hasActiveSession: false,
    authoritativeControlEnabled: false,
    ephemeral: false,
    caller: 'remote',
  }),
  getPowerPolicy = () => ({
    allowRemoteLock: true,
    allowRemotePower: false,
  }),
  auditLogger = null,
  resolveWinHelperExePath = () => '',
  execLock = null,
  execSleep = null,
  execRestart = null,
  onBeforeDisconnectPower = null,
  graceDelayMs = 400,
  waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let inFlight = false;
  let reqSeq = 0;

  function logAudit({ reqId, caller, action, ok, errorCode = '', error = '' }) {
    if (!auditLogger || typeof auditLogger.log !== 'function') return;
    try {
      auditLogger.log({
        reqId: reqId || `pwr_${++reqSeq}_${Date.now()}`,
        caller: String(caller || 'remote'),
        mode: 'power',
        tool: `sys:power:${String(action || 'unknown')}`,
        target: String(action || ''),
        ok: Boolean(ok),
        errorCode: String(errorCode || ''),
        error: String(error || ''),
      });
    } catch {}
  }

  function getPolicyState() {
    const gate = getSessionGate() || {};
    const policy = getPowerPolicy() || {};
    return {
      supported: platform === 'win32',
      allowRemoteLock:
        typeof policy.allowRemoteLock === 'boolean' ? policy.allowRemoteLock : true,
      allowRemotePower: Boolean(policy.allowRemotePower),
      ephemeralBlocked: Boolean(gate.ephemeral),
      controlEnabled: Boolean(gate.authoritativeControlEnabled),
    };
  }

  async function defaultExecLock() {
    await runExecFile(resolveWinSystem32Exe('rundll32.exe'), ['user32.dll,LockWorkStation']);
  }

  async function defaultExecSleep() {
    const helperPath = typeof resolveWinHelperExePath === 'function' ? resolveWinHelperExePath() : '';
    if (!helperPath) {
      throw new Error('win_helper_unavailable');
    }
    const res = await runExecFile(helperPath, ['--power-sleep'], 10000);
    const trimmed = String(res.stdout || '').trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && parsed.ok === false) {
          throw new Error(parsed.error || 'sleep_failed');
        }
      } catch (parseErr) {
        if (parseErr && parseErr.message && !/JSON/i.test(parseErr.message)) {
          throw parseErr;
        }
      }
    }
  }

  async function defaultExecRestart() {
    await runExecFile(resolveWinSystem32Exe('shutdown.exe'), ['/r', '/t', '3']);
  }

  async function execute(action, opts = {}) {
    const reqId = `pwr_${++reqSeq}_${Date.now()}`;
    const gate = getSessionGate() || {};
    const caller =
      (opts && typeof opts.caller === 'string' && opts.caller.trim()) ||
      (typeof gate.caller === 'string' && gate.caller.trim()) ||
      'remote';
    const act = typeof action === 'string' ? action.trim() : '';
    const state = getPolicyState();

    const rejectWith = (errorCode, errorMsg) => {
      logAudit({ reqId, caller, action: act, ok: false, errorCode, error: errorMsg });
      return { ok: false, action: act, errorCode, error: errorMsg, state: getPolicyState() };
    };

    if (!VALID_POWER_ACTION_SET.has(act)) {
      return rejectWith('invalid_action', '不支持的电源操作');
    }
    if (platform !== 'win32') {
      return rejectWith('unsupported_platform', '当前被控端系统不支持远程电源控制');
    }
    if (!gate.hasActiveSession) {
      return rejectWith('no_active_session', '当前无活跃远程会话');
    }
    if (!gate.authoritativeControlEnabled) {
      return rejectWith('control_disabled', '当前为仅观看模式，无法执行远程电源操作');
    }
    if (gate.ephemeral) {
      return rejectWith('ephemeral_forbidden', '临时协助会话禁止执行远程电源操作');
    }
    if (act === 'lock' && !state.allowRemoteLock) {
      return rejectWith('remote_lock_disabled', '被控端已关闭远程锁屏权限');
    }
    if ((act === 'sleep' || act === 'restart') && !state.allowRemotePower) {
      return rejectWith('remote_power_disabled', '被控端未开启远程睡眠/重启权限');
    }
    if (inFlight) {
      return rejectWith('power_action_in_flight', '已有电源操作正在执行中');
    }

    inFlight = true;
    try {
      if (act === 'sleep' || act === 'restart') {
        if (typeof onBeforeDisconnectPower === 'function') {
          try {
            await onBeforeDisconnectPower(act);
          } catch {}
        }
        if (graceDelayMs > 0) {
          await waitMs(graceDelayMs);
        }
      }

      if (act === 'lock') {
        await (execLock || defaultExecLock)();
      } else if (act === 'sleep') {
        await (execSleep || defaultExecSleep)();
      } else if (act === 'restart') {
        await (execRestart || defaultExecRestart)();
      }

      logAudit({ reqId, caller, action: act, ok: true });
      return { ok: true, accepted: true, action: act, state: getPolicyState() };
    } catch (err) {
      const msg = (err && err.message) || String(err);
      logAudit({ reqId, caller, action: act, ok: false, errorCode: 'exec_failed', error: msg });
      return { ok: false, action: act, errorCode: 'exec_failed', error: msg, state: getPolicyState() };
    } finally {
      inFlight = false;
    }
  }

  return {
    getPolicyState,
    execute,
  };
}

module.exports = {
  VALID_POWER_ACTIONS,
  createRemotePowerManager,
};
