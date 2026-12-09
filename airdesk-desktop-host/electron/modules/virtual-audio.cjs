const { execFile } = require('child_process');

const VIRTUAL_AUDIO_PRIORITY_RE = /cable input|vb-audio|vb-cable/i;
const VIRTUAL_AUDIO_FALLBACK_RE = /virtual audio|voicemeeter/i;

function createVirtualAudioManager({ resolveWinHelperExePath }) {
  let virtualAudioSavedDefaultId = null;
  let virtualAudioActiveDeviceId = null;
  let virtualAudioActiveDeviceName = '';
  // 串行链：切换/恢复默认音频设备是「读当前默认 → 写新默认 → 记住旧默认」
  // 的多步过程，并发跑会互相覆盖（快速连点开关时旧默认被记成虚拟设备，
  // 恢复时回不去）。所有对外入口排队执行，一次只跑一个。
  let audioOpChain = Promise.resolve();
  function serializeAudioOp(op) {
    const run = audioOpChain.then(op, op);
    // 让链本身不因单次失败而断掉，同时不吞掉调用方看到的错误。
    audioOpChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function runWinHelperAudioCli(args) {
    if (process.platform !== 'win32') {
      return Promise.resolve({ ok: false, error: 'unsupported_platform' });
    }
    const exePath = resolveWinHelperExePath();
    if (!exePath) {
      return Promise.resolve({ ok: false, error: 'win_helper_unavailable' });
    }
    return new Promise((resolve) => {
      execFile(
        exePath,
        args,
        {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 4000,
        },
        (err, stdout) => {
          if (err) {
            resolve({ ok: false, error: err && err.message ? err.message : 'audio_cli_failed' });
            return;
          }
          try {
            const lines = String(stdout || '')
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean);
            const lastLine = lines[lines.length - 1] || '';
            resolve(lastLine ? JSON.parse(lastLine) : { ok: false, error: 'empty_output' });
          } catch (parseErr) {
            resolve({ ok: false, error: parseErr && parseErr.message ? parseErr.message : 'audio_cli_parse_failed' });
          }
        }
      );
    });
  }

  function pickBestVirtualAudioDevice(devices) {
    if (!Array.isArray(devices) || devices.length === 0) return null;
    const prio = devices.find((d) => VIRTUAL_AUDIO_PRIORITY_RE.test(String(d && d.name ? d.name : '')));
    if (prio) return prio;
    return devices.find((d) => VIRTUAL_AUDIO_FALLBACK_RE.test(String(d && d.name ? d.name : ''))) || null;
  }

  async function queryVirtualAudioInfo() {
    if (process.platform !== 'win32') {
      return { supported: false, available: false, deviceId: '', deviceName: '', active: false, devices: [] };
    }
    const res = await runWinHelperAudioCli(['--audio-list']);
    const devices = res && res.ok && Array.isArray(res.devices) ? res.devices : [];
    const best = pickBestVirtualAudioDevice(devices);
    return {
      supported: true,
      available: Boolean(best),
      deviceId: best ? String(best.id || '') : '',
      deviceName: best ? String(best.name || '') : '',
      active: Boolean(virtualAudioActiveDeviceId),
      devices,
    };
  }

  async function restoreVirtualAudioOutputImpl() {
    const savedId = virtualAudioSavedDefaultId;
    virtualAudioSavedDefaultId = null;
    virtualAudioActiveDeviceId = null;
    virtualAudioActiveDeviceName = '';
    if (!savedId || process.platform !== 'win32') {
      return { ok: true, restored: false };
    }
    try {
      const res = await runWinHelperAudioCli(['--audio-set', savedId]);
      return { ok: Boolean(res && res.ok), restored: Boolean(res && res.ok), error: res && res.error };
    } catch {
      return { ok: false, restored: false };
    }
  }

  async function setVirtualAudioRouteImpl(enable, requestedDeviceId = '') {
    if (process.platform !== 'win32') {
      return { ok: false, active: false, switched: false, reason: '仅支持 Windows 系统' };
    }
    if (!enable) {
      const res = await restoreVirtualAudioOutputImpl();
      return { ok: Boolean(res.ok), active: false, switched: false, restored: Boolean(res.restored) };
    }
    if (virtualAudioActiveDeviceId) {
      return {
        ok: true,
        active: true,
        switched: false,
        deviceId: virtualAudioActiveDeviceId,
        deviceName: virtualAudioActiveDeviceName,
      };
    }
    const listRes = await runWinHelperAudioCli(['--audio-list']);
    if (!listRes || !listRes.ok) {
      return {
        ok: false,
        active: false,
        switched: false,
        reason: (listRes && listRes.error) || '枚举音频设备失败',
      };
    }
    const devices = Array.isArray(listRes.devices) ? listRes.devices : [];
    const target =
      (requestedDeviceId && devices.find((d) => String(d.id) === String(requestedDeviceId))) ||
      pickBestVirtualAudioDevice(devices);
    if (!target || !target.id) {
      return {
        ok: false,
        active: false,
        switched: false,
        reason: '未检测到 VB-Cable 等虚拟音频输出设备',
      };
    }
    const currentDefaultId = String(listRes.defaultId || '');
    if (currentDefaultId && currentDefaultId === String(target.id)) {
      virtualAudioSavedDefaultId = null;
      virtualAudioActiveDeviceId = String(target.id);
      virtualAudioActiveDeviceName = String(target.name || '');
      return {
        ok: true,
        active: true,
        switched: false,
        deviceId: virtualAudioActiveDeviceId,
        deviceName: virtualAudioActiveDeviceName,
      };
    }
    const setRes = await runWinHelperAudioCli(['--audio-set', String(target.id)]);
    if (!setRes || !setRes.ok) {
      return {
        ok: false,
        active: false,
        switched: false,
        reason: (setRes && setRes.error) || '切换默认音频设备失败',
      };
    }
    virtualAudioSavedDefaultId = currentDefaultId || null;
    virtualAudioActiveDeviceId = String(target.id);
    virtualAudioActiveDeviceName = String(target.name || '');
    return {
      ok: true,
      active: true,
      switched: true,
      deviceId: virtualAudioActiveDeviceId,
      deviceName: virtualAudioActiveDeviceName,
    };
  }

  // 对外入口：排队执行，避免并发的 set/restore 交错覆盖默认设备。
  function restoreVirtualAudioOutput() {
    return serializeAudioOp(() => restoreVirtualAudioOutputImpl());
  }

  function setVirtualAudioRoute(enable, requestedDeviceId = '') {
    return serializeAudioOp(() => setVirtualAudioRouteImpl(enable, requestedDeviceId));
  }

  return {
    queryVirtualAudioInfo,
    setVirtualAudioRoute,
    restoreVirtualAudioOutput,
  };
}

module.exports = {
  createVirtualAudioManager,
};
