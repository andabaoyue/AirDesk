const { contextBridge, ipcRenderer } = require('electron');

/**
 * Least-privilege preload bridge for the standalone Viewer popout window (?viewerPopout=1).
 * Exposes ONLY Viewer-scoped APIs; Host-privileged IPCs (input injection, elevated service,
 * trust-store mutation, local signaling, file receive) are intentionally omitted.
 */
const viewerOnlyAPI = Object.freeze({
  viewerGetState: () => ipcRenderer.invoke('airdesk:viewer-get-state'),
  viewerUpsertHost: (profile) =>
    ipcRenderer.invoke(
      'airdesk:viewer-upsert-host',
      profile && typeof profile === 'object' ? profile : {}
    ),
  viewerRemoveHost: (target) =>
    ipcRenderer.invoke(
      'airdesk:viewer-remove-host',
      target && typeof target === 'object' ? target : {}
    ),
  viewerGetToken: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-get-token', opts && typeof opts === 'object' ? opts : {}),
  viewerSaveToken: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-save-token', opts && typeof opts === 'object' ? opts : {}),
  viewerRemoveToken: (opts) =>
    ipcRenderer.invoke(
      'airdesk:viewer-remove-token',
      opts && typeof opts === 'object' ? opts : {}
    ),
  viewerUpdatePrefs: (patch) =>
    ipcRenderer.invoke(
      'airdesk:viewer-update-prefs',
      patch && typeof patch === 'object' ? patch : {}
    ),
  viewerSaveLastEndpoint: (patch) =>
    ipcRenderer.invoke(
      'airdesk:viewer-save-last-endpoint',
      patch && typeof patch === 'object' ? patch : {}
    ),
  viewerGetTrafficStats: () => ipcRenderer.invoke('airdesk:viewer-get-traffic-stats'),
  viewerRecordTrafficSession: (entry) =>
    ipcRenderer.invoke(
      'airdesk:viewer-record-traffic-session',
      entry && typeof entry === 'object' ? entry : {}
    ),
  viewerClearTrafficStats: () => ipcRenderer.invoke('airdesk:viewer-clear-traffic-stats'),
  onTrafficStatsUpdated: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:traffic-stats-updated', listener);
    return () => ipcRenderer.removeListener('airdesk:traffic-stats-updated', listener);
  },
  viewerComputePasswordProof: (opts) =>
    ipcRenderer.invoke(
      'airdesk:viewer-compute-password-proof',
      opts && typeof opts === 'object' ? opts : {}
    ),
  viewerSetHotkeyCapture: (active) =>
    ipcRenderer.invoke(
      'airdesk:viewer-set-hotkey-capture',
      active && typeof active === 'object'
        ? { active: Boolean(active.active), pointerLockGameMode: Boolean(active.pointerLockGameMode) }
        : Boolean(active)
    ),
  viewerDiscoverLan: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-discover-lan', opts && typeof opts === 'object' ? opts : {}),
  viewerSendWol: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-send-wol', opts && typeof opts === 'object' ? opts : {}),
  viewerOpenWindow: (connectSpec) =>
    ipcRenderer.invoke(
      'airdesk:viewer-open-window',
      connectSpec && typeof connectSpec === 'object' ? connectSpec : {}
    ),
  viewerReadClipboard: () => ipcRenderer.invoke('airdesk:viewer-clipboard-read'),
  viewerWriteClipboard: (text) => {
    if (typeof text !== 'string' || text.length > 100000) {
      return Promise.resolve({ ok: false, denied: true });
    }
    return ipcRenderer.invoke('airdesk:viewer-clipboard-write', text);
  },
  viewerReadClipboardImage: () => ipcRenderer.invoke('airdesk:viewer-clipboard-read-image'),
  viewerWriteClipboardImage: (rawData) =>
    ipcRenderer.invoke('airdesk:viewer-clipboard-write-image', rawData),
  onViewerPopoutConnect: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:viewer-popout-connect', listener);
    return () => ipcRenderer.removeListener('airdesk:viewer-popout-connect', listener);
  },
  onViewerCapturedKey: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:viewer-captured-key', listener);
    return () => ipcRenderer.removeListener('airdesk:viewer-captured-key', listener);
  },
  viewerMcpGetInfo: () => ipcRenderer.invoke('airdesk:viewer-mcp-get-info'),
  viewerMcpToggle: (enable) => ipcRenderer.invoke('airdesk:viewer-mcp-toggle', Boolean(enable)),
  viewerMcpRotateToken: () => ipcRenderer.invoke('airdesk:viewer-mcp-rotate-token'),
  viewerMcpRegisterBridge: (meta) =>
    ipcRenderer.invoke(
      'airdesk:viewer-mcp-register-bridge',
      meta && typeof meta === 'object' ? meta : {}
    ),
  viewerMcpUnregisterBridge: () => ipcRenderer.invoke('airdesk:viewer-mcp-unregister-bridge'),
  viewerMcpRpcReply: (payload) =>
    ipcRenderer.invoke(
      'airdesk:viewer-mcp-rpc-reply',
      payload && typeof payload === 'object' ? payload : {}
    ),
  onViewerMcpRpcCall: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:viewer-mcp-rpc-call', listener);
    return () => ipcRenderer.removeListener('airdesk:viewer-mcp-rpc-call', listener);
  },
  onViewerMcpStatus: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:viewer-mcp-status', listener);
    return () => ipcRenderer.removeListener('airdesk:viewer-mcp-status', listener);
  },
});

contextBridge.exposeInMainWorld('airdeskAPI', viewerOnlyAPI);
