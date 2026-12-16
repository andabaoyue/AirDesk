import { createCruiseEngine } from './cruise/cruise-engine.mjs';
import { createMachEngine, MACH_PRESETS } from './mach/mach-engine.mjs';

export const ENGINE_MODES = Object.freeze({
  CRUISE: 'cruise',
  MACH: 'mach',
});

export function normalizeEngineMode(raw) {
  return raw === ENGINE_MODES.MACH ? ENGINE_MODES.MACH : ENGINE_MODES.CRUISE;
}

export function clampRefreshFps(requestedFps, displayRefreshRateHz) {
  const rawHz = Number(displayRefreshRateHz);
  const safeHz = Number.isFinite(rawHz) && rawHz > 0 ? Math.round(rawHz) : 60;
  const rawReq = Number(requestedFps);
  const reqFps = Number.isFinite(rawReq) && rawReq > 0 ? Math.round(rawReq) : 60;
  const effectiveFps = Math.min(reqFps, safeHz);
  return {
    effectiveFps,
    capped: reqFps > safeHz,
    displayRefreshRateHz: safeHz,
  };
}

export function isEncodeBottlenecked(encodeMs, targetFps) {
  const ms = Number(encodeMs);
  const fps = Number(targetFps);
  if (!Number.isFinite(ms) || ms <= 0 || !Number.isFinite(fps) || fps <= 0) {
    return false;
  }
  const frameBudgetMs = 1000 / Math.max(1, fps);
  return ms > frameBudgetMs * 0.85;
}

export function createStreamEngine(mode, deps = {}) {
  const normalized = normalizeEngineMode(mode);
  if (normalized === ENGINE_MODES.MACH) {
    return createMachEngine(deps);
  }
  return createCruiseEngine(deps);
}

export { MACH_PRESETS };
