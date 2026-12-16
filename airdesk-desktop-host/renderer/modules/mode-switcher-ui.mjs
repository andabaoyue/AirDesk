import { ENGINE_MODES, normalizeEngineMode } from '../engines/engine-contract.mjs';

export const ENGINE_MODE_STORAGE_KEY = 'airdesk.engineMode';
export const MACH_TRAFFIC_GUARD_KEY = 'airdesk.machTrafficGuard';

export function readStoredEngineMode() {
  try {
    return normalizeEngineMode(localStorage.getItem(ENGINE_MODE_STORAGE_KEY));
  } catch {
    return ENGINE_MODES.CRUISE;
  }
}

export function writeStoredEngineMode(mode) {
  const normalized = normalizeEngineMode(mode);
  try {
    localStorage.setItem(ENGINE_MODE_STORAGE_KEY, normalized);
  } catch {}
  return normalized;
}

export function readMachTrafficGuardEnabled() {
  try {
    const raw = localStorage.getItem(MACH_TRAFFIC_GUARD_KEY);
    return raw === null ? true : raw !== '0';
  } catch {
    return true;
  }
}

export function writeMachTrafficGuardEnabled(enabled) {
  const val = Boolean(enabled);
  try {
    localStorage.setItem(MACH_TRAFFIC_GUARD_KEY, val ? '1' : '0');
  } catch {}
  return val;
}

const SLASH_ANGLE_RAD = (56 * Math.PI) / 180;
const SLASH_SIN = Math.sin(SLASH_ANGLE_RAD);
const SLASH_COS = Math.cos(SLASH_ANGLE_RAD);

export function isPointInSlashDeadZone(localX, localY, size = 232, deadZonePx = 6) {
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 8;
  const dx = localX - cx;
  const dy = localY - cy;
  const distFromCenter = Math.hypot(dx, dy);
  if (distFromCenter > r) return true;
  // 56° diagonal '/' through (cx, cy): signed normal distance = dx*sin(56°) + dy*cos(56°)
  const distFromSlash = Math.abs(dx * SLASH_SIN + dy * SLASH_COS);
  return distFromSlash < deadZonePx;
}

export function applyEngineModeToDocument(mode) {
  const normalized = normalizeEngineMode(mode);
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-engine-mode', normalized);
    if (document.body) {
      document.body.setAttribute('data-engine-mode', normalized);
    }
    const badge = document.getElementById('sidebarEngineBadge');
    if (badge) {
      badge.textContent = normalized === ENGINE_MODES.MACH ? '音爆' : '巡航';
    }
    const statusLine = document.getElementById('engineModeStatusLine');
    if (statusLine) {
      statusLine.textContent =
        normalized === ENGINE_MODES.MACH
          ? '当前处于 音爆 · Mach 模式：锁定原生 1:1 分辨率、高起跳码率与 0ms 激进排空。'
          : '当前处于 巡航 · Cruise 模式：省流稳连、支持弱网自适应降采样与空闲节能。';
    }
    const btnCruise = document.getElementById('btnModeCruise');
    const btnMach = document.getElementById('btnModeMach');
    if (btnCruise) {
      const active = normalized === ENGINE_MODES.CRUISE;
      btnCruise.classList.toggle('is-active', active);
      btnCruise.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (btnMach) {
      const active = normalized === ENGINE_MODES.MACH;
      btnMach.classList.toggle('is-active', active);
      btnMach.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const imgChulan = document.getElementById('imgModeChulan');
    if (imgChulan) {
      imgChulan.setAttribute(
        'href',
        normalized === ENGINE_MODES.CRUISE
          ? 'assets/modes/chulan_smile.png'
          : 'assets/modes/chulan_normal.png'
      );
    }
    const imgHakimi = document.getElementById('imgModeHakimi');
    if (imgHakimi) {
      imgHakimi.setAttribute(
        'href',
        normalized === ENGINE_MODES.MACH
          ? 'assets/modes/hakimi_smile.webp'
          : 'assets/modes/hakimi_normal.webp'
      );
    }
  }
  return normalized;
}

export function initEngineModeSwitcher({ onRequestSwitch } = {}) {
  const current = applyEngineModeToDocument(readStoredEngineMode());
  const svg = typeof document !== 'undefined' ? document.getElementById('engineSlashSvg') : null;
  const btnCruise = typeof document !== 'undefined' ? document.getElementById('btnModeCruise') : null;
  const btnMach = typeof document !== 'undefined' ? document.getElementById('btnModeMach') : null;
  const chkGuard = typeof document !== 'undefined' ? document.getElementById('chkMachTrafficGuard') : null;

  if (chkGuard) {
    chkGuard.checked = readMachTrafficGuardEnabled();
    chkGuard.addEventListener('change', () => {
      writeMachTrafficGuardEnabled(chkGuard.checked);
      window.dispatchEvent(
        new CustomEvent('airdesk:mach-guard-changed', {
          detail: { enabled: chkGuard.checked },
        })
      );
    });
  }

  function triggerSelect(targetMode, evt) {
    if (evt && svg && typeof evt.clientX === 'number' && evt.clientX > 0) {
      const rect = svg.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const localX = ((evt.clientX - rect.left) / rect.width) * 232;
        const localY = ((evt.clientY - rect.top) / rect.height) * 232;
        if (isPointInSlashDeadZone(localX, localY, 232, 6)) {
          return;
        }
      }
    }
    const normalized = normalizeEngineMode(targetMode);
    if (typeof onRequestSwitch === 'function') {
      onRequestSwitch(normalized);
      return;
    }
    writeStoredEngineMode(normalized);
    applyEngineModeToDocument(normalized);
    window.dispatchEvent(
      new CustomEvent('airdesk:engine-mode-changed', {
        detail: { engineMode: normalized },
      })
    );
  }

  function bindSector(el, sectorMode, oppositeMode) {
    if (!el) return;
    el.addEventListener('click', (evt) => triggerSelect(sectorMode, evt));
    el.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        triggerSelect(sectorMode, null);
      } else if (evt.key === 'ArrowRight' || evt.key === 'ArrowDown' || evt.key === 'ArrowLeft' || evt.key === 'ArrowUp') {
        evt.preventDefault();
        const nextEl = oppositeMode === ENGINE_MODES.MACH ? btnMach : btnCruise;
        if (nextEl) nextEl.focus();
      }
    });
  }

  bindSector(btnCruise, ENGINE_MODES.CRUISE, ENGINE_MODES.MACH);
  bindSector(btnMach, ENGINE_MODES.MACH, ENGINE_MODES.CRUISE);

  return {
    getCurrentMode: readStoredEngineMode,
    setMode(mode) {
      const normalized = writeStoredEngineMode(mode);
      applyEngineModeToDocument(normalized);
      window.dispatchEvent(
        new CustomEvent('airdesk:engine-mode-changed', {
          detail: { engineMode: normalized },
        })
      );
      return normalized;
    },
    initialMode: current,
  };
}
