// AirDesk v0.27.0 — Cross-platform Cmd <-> Ctrl key remapper (pure module)

export const KEY_REMAP_MODES = Object.freeze({
  AUTO: 'auto',
  OFF: 'off',
  SWAP: 'swap_cmd_ctrl',
});

export function normalizeKeyRemapMode(raw) {
  if (raw === KEY_REMAP_MODES.OFF || raw === KEY_REMAP_MODES.SWAP || raw === KEY_REMAP_MODES.AUTO) {
    return raw;
  }
  return KEY_REMAP_MODES.AUTO;
}

export function shouldSwapCmdCtrl({ mode = KEY_REMAP_MODES.AUTO, clientPlatform = '', hostPlatform = '' } = {}) {
  const normalized = normalizeKeyRemapMode(mode);
  if (normalized === KEY_REMAP_MODES.OFF) return false;
  if (normalized === KEY_REMAP_MODES.SWAP) return true;
  if (!hostPlatform) return false;
  const clientIsMac = clientPlatform === 'darwin';
  const hostIsMac = hostPlatform === 'darwin';
  return clientIsMac !== hostIsMac;
}

export function remapKeyCode(code, { swapCmdCtrl = false } = {}) {
  if (!swapCmdCtrl || typeof code !== 'string') return code;
  switch (code) {
    case 'ControlLeft':
      return 'MetaLeft';
    case 'ControlRight':
      return 'MetaRight';
    case 'MetaLeft':
      return 'ControlLeft';
    case 'MetaRight':
      return 'ControlRight';
    default:
      return code;
  }
}
