const { contextBridge, ipcRenderer } = require('electron');

const FAST_POINTER_TYPES = new Set(['m:rel', 'm:abs', 'm:whl']);
const RELIABLE_INPUT_TYPES = new Set(['m:btn', 'k:down', 'k:up', 'k:release_all', 'text:unicode', 'sys:sas']);

const airdeskAPI = Object.freeze({
  getSystemInfo: () => ipcRenderer.invoke('airdesk:get-system-info'),
  getScreenSources: () => ipcRenderer.invoke('airdesk:get-screen-sources'),
  setActiveDisplay: (displayId) => {
    if (typeof displayId !== 'string' || displayId.length > 64) {
      return Promise.reject(new Error('Invalid displayId'));
    }
    return ipcRenderer.invoke('airdesk:set-active-display', displayId);
  },
  setSessionActive: (activeOrOpts) =>
    ipcRenderer.invoke(
      'airdesk:set-session-active',
      activeOrOpts && typeof activeOrOpts === 'object'
        ? {
            active: Boolean(activeOrOpts.active),
            mediaMode: activeOrOpts.mediaMode === 'data_only' ? 'data_only' : 'av',
          }
        : Boolean(activeOrOpts)
    ),
  setSessionCapabilities: (opts) =>
    ipcRenderer.invoke(
      'airdesk:set-session-capabilities',
      opts && typeof opts === 'object' ? opts : {}
    ),
  setHostingActive: (active) =>
    ipcRenderer.invoke('airdesk:set-hosting-active', Boolean(active)),
  setControlPermission: (enabled) =>
    ipcRenderer.invoke('airdesk:set-control-permission', Boolean(enabled)),
  sendHeartbeat: () => ipcRenderer.invoke('airdesk:heartbeat'),
  reportEncoderDiag: (payload) => ipcRenderer.invoke('airdesk:report-encoder-diag', payload),

  // Fire-and-forget one-way IPC for 60-120Hz mouse moves & wheel (zero Promise overhead)
  sendPointerFast: (payload) => {
    if (!payload || typeof payload !== 'object' || !FAST_POINTER_TYPES.has(payload.t)) return;
    ipcRenderer.send('airdesk:pointer-fast', payload);
  },

  // Reliable invoke channel for clicks, stateful key down/up, and Unicode IME text
  injectInput: (payload) => {
    if (!payload || typeof payload !== 'object') {
      return Promise.resolve({ dropped: true, reason: 'invalid_payload' });
    }
    if (FAST_POINTER_TYPES.has(payload.t)) {
      ipcRenderer.send('airdesk:pointer-fast', payload);
      return Promise.resolve({ ok: true });
    }
    if (!RELIABLE_INPUT_TYPES.has(payload.t)) {
      return Promise.resolve({ dropped: true, reason: 'invalid_payload' });
    }
    return ipcRenderer.invoke('airdesk:inject-input', payload);
  },

  readClipboard: () => ipcRenderer.invoke('airdesk:clipboard-read'),
  writeClipboard: (text) => {
    if (typeof text !== 'string' || text.length > 100000) {
      return Promise.resolve({ ok: false, denied: true });
    }
    return ipcRenderer.invoke('airdesk:clipboard-write', text);
  },
  readClipboardImage: () => ipcRenderer.invoke('airdesk:clipboard-read-image'),
  writeClipboardImage: (rawData) => ipcRenderer.invoke('airdesk:clipboard-write-image', rawData),
  fileRecvBegin: (meta) => ipcRenderer.invoke('airdesk:file-recv-begin', meta),
  fileRecvChunk: (transferId, chunk) =>
    ipcRenderer.invoke('airdesk:file-recv-chunk', { transferId: String(transferId || ''), chunk }),
  fileRecvEnd: (transferId, commit, opts) =>
    ipcRenderer.invoke('airdesk:file-recv-end', {
      transferId: String(transferId || ''),
      commit: Boolean(commit),
      ...(opts && opts.keepForResume === true ? { keepForResume: true } : {}),
    }),
  openDownloadsFolder: () => ipcRenderer.invoke('airdesk:open-downloads-folder'),
  onLanFileReceived: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:lan-file-received', listener);
    return () => ipcRenderer.removeListener('airdesk:lan-file-received', listener);
  },
  getElevatedServiceStatus: () => ipcRenderer.invoke('airdesk:get-elevated-service-status'),
  installElevatedService: () => ipcRenderer.invoke('airdesk:install-elevated-service'),
  uninstallElevatedService: () => ipcRenderer.invoke('airdesk:uninstall-elevated-service'),
  getVirtualAudioInfo: () => ipcRenderer.invoke('airdesk:get-virtual-audio-info'),
  setVirtualAudioRoute: (opts) =>
    ipcRenderer.invoke(
      'airdesk:set-virtual-audio-route',
      opts && typeof opts === 'object'
        ? {
            enable: Boolean(opts.enable),
            deviceId: typeof opts.deviceId === 'string' ? opts.deviceId : '',
          }
        : { enable: false, deviceId: '' }
    ),
  startLocalSignaling: (port) => ipcRenderer.invoke('airdesk:start-local-signaling', port),
  stopLocalSignaling: () => ipcRenderer.invoke('airdesk:stop-local-signaling'),
  checkFirewall: () => ipcRenderer.invoke('airdesk:check-firewall'),
  ensureFirewallRule: () => ipcRenderer.invoke('airdesk:ensure-firewall-rule'),
  setupUsbDirect: (opts) =>
    ipcRenderer.invoke(
      'airdesk:usb-direct-setup',
      opts && typeof opts === 'object' ? { openTetherSettings: Boolean(opts.openTetherSettings) } : {}
    ),
  getTrustedDevices: () => ipcRenderer.invoke('airdesk:get-trusted-devices'),
  revokeTrustedDevice: (tokenIdOrAll) =>
    ipcRenderer.invoke('airdesk:revoke-trusted-device', String(tokenIdOrAll || '')),
  onTrustedDevicesUpdated: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('airdesk:trusted-devices-updated', listener);
    return () => ipcRenderer.removeListener('airdesk:trusted-devices-updated', listener);
  },
  onTrustedTokenRevoked: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:trusted-token-revoked', listener);
    return () => ipcRenderer.removeListener('airdesk:trusted-token-revoked', listener);
  },
  getHostSettings: () => ipcRenderer.invoke('airdesk:get-host-settings'),
  updateHostSettings: (patch) =>
    ipcRenderer.invoke(
      'airdesk:update-host-settings',
      patch && typeof patch === 'object' ? patch : {}
    ),
  agentExecute: (payload) =>
    ipcRenderer.invoke(
      'airdesk:agent-execute',
      payload && typeof payload === 'object' ? payload : {}
    ),
  agentCancel: (reqId) => ipcRenderer.invoke('airdesk:agent-cancel', String(reqId || '')),
  agentKillAll: (reason) => ipcRenderer.invoke('airdesk:agent-kill-all', String(reason || 'manual_stop')),
  agentGetStatus: () => ipcRenderer.invoke('airdesk:agent-get-status'),
  agentSetPaused: (paused, reason = 'manual_ui') =>
    ipcRenderer.invoke('airdesk:agent-set-paused', {
      paused: Boolean(paused),
      reason: String(reason || 'manual_ui'),
    }),
  onAgentStatus: (cb) => {
    const listener = (_e, st) => cb(st);
    ipcRenderer.on('airdesk:agent-status', listener);
    return () => ipcRenderer.removeListener('airdesk:agent-status', listener);
  },
  agentAuditGetRecent: (limit = 20) =>
    ipcRenderer.invoke(
      'airdesk:agent-audit-recent',
      Math.max(1, Math.min(50, Number(limit) || 20))
    ),
  onAgentAuditEntry: (cb) => {
    const listener = (_e, entry) => cb(entry);
    ipcRenderer.on('airdesk:agent-audit-entry', listener);
    return () => ipcRenderer.removeListener('airdesk:agent-audit-entry', listener);
  },
  onAgentConfirmRequest: (cb) => {
    const listener = (_e, req) => cb(req);
    ipcRenderer.on('airdesk:agent-confirm-request', listener);
    return () => ipcRenderer.removeListener('airdesk:agent-confirm-request', listener);
  },
  onAgentConfirmDismiss: (cb) => {
    const listener = (_e, info) => cb(info);
    ipcRenderer.on('airdesk:agent-confirm-dismiss', listener);
    return () => ipcRenderer.removeListener('airdesk:agent-confirm-dismiss', listener);
  },
  agentConfirmDecision: (payload) =>
    ipcRenderer.invoke(
      'airdesk:agent-confirm-decision',
      payload && typeof payload === 'object' ? payload : {}
    ),
  managedRelayGetStatus: () => ipcRenderer.invoke('airdesk:managed-relay-status'),
  managedRelayStart: (opts) =>
    ipcRenderer.invoke(
      'airdesk:managed-relay-start',
      opts && typeof opts === 'object' ? opts : {}
    ),
  managedRelayStop: () => ipcRenderer.invoke('airdesk:managed-relay-stop'),
  managedRelaySaveTurn: (cfg) =>
    ipcRenderer.invoke(
      'airdesk:managed-relay-save-turn',
      cfg && typeof cfg === 'object' ? cfg : {}
    ),
  managedRelayClearTurn: () => ipcRenderer.invoke('airdesk:managed-relay-clear-turn'),
  tailscaleFunnelGetStatus: (opts) =>
    ipcRenderer.invoke(
      'airdesk:tailscale-funnel-status',
      opts && typeof opts === 'object' ? opts : {}
    ),
  tailscaleFunnelEnable: (opts) =>
    ipcRenderer.invoke(
      'airdesk:tailscale-funnel-enable',
      opts && typeof opts === 'object' ? opts : {}
    ),
  tailscaleFunnelDisable: (opts) =>
    ipcRenderer.invoke(
      'airdesk:tailscale-funnel-disable',
      opts && typeof opts === 'object' ? opts : {}
    ),
  proxyTunInspect: (opts) =>
    ipcRenderer.invoke(
      'airdesk:proxy-tun-inspect',
      opts && typeof opts === 'object' ? { forceRouteProbe: Boolean(opts.forceRouteProbe) } : {}
    ),
  proxyTunPreview: (opts) =>
    ipcRenderer.invoke(
      'airdesk:proxy-tun-preview',
      opts && typeof opts === 'object' ? { deepIpv6: Boolean(opts.deepIpv6) } : {}
    ),
  proxyTunApply: (opts) =>
    ipcRenderer.invoke(
      'airdesk:proxy-tun-apply',
      opts && typeof opts === 'object'
        ? {
            deepIpv6: Boolean(opts.deepIpv6),
            expectedPreviewDigest:
              typeof opts.expectedPreviewDigest === 'string' ? opts.expectedPreviewDigest.slice(0, 128) : '',
          }
        : {}
    ),
  proxyTunRollback: () => ipcRenderer.invoke('airdesk:proxy-tun-rollback'),
  exportDiagBundle: () => ipcRenderer.invoke('airdesk:export-diag-bundle'),
  checkUpdate: () => ipcRenderer.invoke('airdesk:check-update'),
  openReleaseUrl: (url) => ipcRenderer.invoke('airdesk:open-release-url', String(url || '')),
  exportConfigBackup: (passphrase) =>
    ipcRenderer.invoke('airdesk:config-export-backup', { passphrase: String(passphrase || '') }),
  importConfigBackup: (passphrase) =>
    ipcRenderer.invoke('airdesk:config-import-backup', { passphrase: String(passphrase || '') }),
  setTitlebarTheme: (theme) =>
    ipcRenderer.invoke('airdesk:set-titlebar-theme', theme === 'light' ? 'light' : 'dark'),
  issueRelayTrustedToken: (opts) =>
    ipcRenderer.invoke(
      'airdesk:issue-relay-trusted-token',
      opts && typeof opts === 'object' ? opts : {}
    ),
  verifyRelayTrustedToken: (opts) =>
    ipcRenderer.invoke(
      'airdesk:verify-relay-trusted-token',
      opts && typeof opts === 'object' ? opts : {}
    ),
  updateRelayTokenMode: (opts) =>
    ipcRenderer.invoke(
      'airdesk:update-relay-token-mode',
      opts && typeof opts === 'object' ? opts : {}
    ),
  getUnattendedPasswordStatus: () =>
    ipcRenderer.invoke('airdesk:get-unattended-password-status'),
  setUnattendedPassword: (password) =>
    ipcRenderer.invoke('airdesk:set-unattended-password', String(password || '')),
  clearUnattendedPassword: () =>
    ipcRenderer.invoke('airdesk:clear-unattended-password'),
  createPasswordChallenge: (opts) =>
    ipcRenderer.invoke(
      'airdesk:create-password-challenge',
      opts && typeof opts === 'object' ? opts : {}
    ),
  verifyPasswordChallenge: (opts) =>
    ipcRenderer.invoke(
      'airdesk:verify-password-challenge',
      opts && typeof opts === 'object' ? opts : {}
    ),
  generateQrDataUrl: (text) => {
    if (typeof text !== 'string' || text.length > 512) {
      return Promise.resolve({ dataUrl: '' });
    }
    return ipcRenderer.invoke('airdesk:generate-qr', text);
  },
  onEmergencyStop: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('airdesk:emergency-stop', listener);
    return () => ipcRenderer.removeListener('airdesk:emergency-stop', listener);
  },
  onHotkeyAction: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:hotkey-action', listener);
    return () => ipcRenderer.removeListener('airdesk:hotkey-action', listener);
  },
  onPhysicalOverride: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:physical-override', listener);
    return () => ipcRenderer.removeListener('airdesk:physical-override', listener);
  },
  onInputsReleased: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:inputs-released', listener);
    return () => ipcRenderer.removeListener('airdesk:inputs-released', listener);
  },
  onDisplaysChanged: (cb) => {
    const listener = (_e, displays) => cb(displays);
    ipcRenderer.on('airdesk:displays-changed', listener);
    return () => ipcRenderer.removeListener('airdesk:displays-changed', listener);
  },
  onCursorPos: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:cursor-pos', listener);
    return () => ipcRenderer.removeListener('airdesk:cursor-pos', listener);
  },
  onCursorShape: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:cursor-shape', listener);
    return () => ipcRenderer.removeListener('airdesk:cursor-shape', listener);
  },
  onSecureDesktop: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:secure-desktop', listener);
    return () => ipcRenderer.removeListener('airdesk:secure-desktop', listener);
  },
  getPrivacyCurtainState: () => ipcRenderer.invoke('airdesk:privacy-curtain-get-state'),
  setPrivacyCurtain: (opts) =>
    ipcRenderer.invoke(
      'airdesk:privacy-curtain-set',
      opts && typeof opts === 'object' ? opts : {}
    ),
  onPrivacyCurtainChanged: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:privacy-curtain-changed', listener);
    return () => ipcRenderer.removeListener('airdesk:privacy-curtain-changed', listener);
  },
  displayModeRequest: (opts) =>
    ipcRenderer.invoke(
      'airdesk:display-mode-request',
      opts && typeof opts === 'object' ? opts : {}
    ),
  displayModeSet: (opts) =>
    ipcRenderer.invoke(
      'airdesk:display-mode-set',
      opts && typeof opts === 'object' ? opts : {}
    ),
  displayModeConfirm: () => ipcRenderer.invoke('airdesk:display-mode-confirm'),
  displayModeRevert: (arg) => {
    if (arg && typeof arg === 'object') {
      return ipcRenderer.invoke('airdesk:display-mode-revert', {
        reason: typeof arg.reason === 'string' && arg.reason ? arg.reason : 'reverted_manual',
        deviceName: typeof arg.deviceName === 'string' ? arg.deviceName : '',
        requireControl: Boolean(arg.requireControl),
      });
    }
    return ipcRenderer.invoke(
      'airdesk:display-mode-revert',
      typeof arg === 'string' && arg ? arg : 'reverted_manual'
    );
  },
  displayModeTransportEvent: (kind) =>
    ipcRenderer.invoke('airdesk:display-mode-transport-event', String(kind || '')),
  onDisplayModeState: (cb) => {
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('airdesk:display-mode-state', listener);
    return () => ipcRenderer.removeListener('airdesk:display-mode-state', listener);
  },
  getRemotePowerState: () => ipcRenderer.invoke('airdesk:remote-power-get-state'),
  executeRemotePower: (opts) =>
    ipcRenderer.invoke(
      'airdesk:remote-power-execute',
      opts && typeof opts === 'object' ? opts : {}
    ),
  onPowerPolicyChanged: (cb) => {
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('airdesk:power-policy-changed', listener);
    return () => ipcRenderer.removeListener('airdesk:power-policy-changed', listener);
  },
  onPowerBeforeDisconnect: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:power-before-disconnect', listener);
    return () => ipcRenderer.removeListener('airdesk:power-before-disconnect', listener);
  },
  onWakeHostForReconnect: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('airdesk:wake-host-for-reconnect', listener);
    return () => ipcRenderer.removeListener('airdesk:wake-host-for-reconnect', listener);
  },
  viewerGetState: () => ipcRenderer.invoke('airdesk:viewer-get-state'),
  viewerUpsertHost: (profile) =>
    ipcRenderer.invoke('airdesk:viewer-upsert-host', profile && typeof profile === 'object' ? profile : {}),
  viewerRemoveHost: (target) =>
    ipcRenderer.invoke('airdesk:viewer-remove-host', target && typeof target === 'object' ? target : {}),
  viewerGetToken: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-get-token', opts && typeof opts === 'object' ? opts : {}),
  viewerSaveToken: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-save-token', opts && typeof opts === 'object' ? opts : {}),
  viewerRemoveToken: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-remove-token', opts && typeof opts === 'object' ? opts : {}),
  viewerUpdatePrefs: (patch) =>
    ipcRenderer.invoke('airdesk:viewer-update-prefs', patch && typeof patch === 'object' ? patch : {}),
  viewerSaveLastEndpoint: (patch) =>
    ipcRenderer.invoke('airdesk:viewer-save-last-endpoint', patch && typeof patch === 'object' ? patch : {}),
  viewerComputePasswordProof: (opts) =>
    ipcRenderer.invoke('airdesk:viewer-compute-password-proof', opts && typeof opts === 'object' ? opts : {}),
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
  copyHostText: (text) => {
    if (typeof text !== 'string' || text.length === 0 || text.length > 100000) {
      return Promise.resolve({ ok: false, denied: true });
    }
    return ipcRenderer.invoke('airdesk:copy-host-text', text);
  },
  mobileMcpGetInfo: () => ipcRenderer.invoke('airdesk:mobile-mcp-get-info'),
  mobileMcpToggle: (enable) => ipcRenderer.invoke('airdesk:mobile-mcp-toggle', Boolean(enable)),
  mobileMcpRotateToken: () => ipcRenderer.invoke('airdesk:mobile-mcp-rotate-token'),
  mobileMcpRegisterBridge: (meta) =>
    ipcRenderer.invoke(
      'airdesk:mobile-mcp-register-bridge',
      meta && typeof meta === 'object' ? meta : {}
    ),
  mobileMcpUnregisterBridge: () => ipcRenderer.invoke('airdesk:mobile-mcp-unregister-bridge'),
  mobileMcpRpcReply: (payload) =>
    ipcRenderer.invoke(
      'airdesk:mobile-mcp-rpc-reply',
      payload && typeof payload === 'object' ? payload : {}
    ),
  onMobileMcpRpcCall: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:mobile-mcp-rpc-call', listener);
    return () => ipcRenderer.removeListener('airdesk:mobile-mcp-rpc-call', listener);
  },
  onMobileMcpStatus: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:mobile-mcp-status', listener);
    return () => ipcRenderer.removeListener('airdesk:mobile-mcp-status', listener);
  },
  getMacPermissions: () => ipcRenderer.invoke('airdesk:get-mac-permissions'),
  openMacPrivacySettings: (pane) =>
    ipcRenderer.invoke(
      'airdesk:open-mac-privacy-settings',
      pane === 'accessibility' ? 'accessibility' : 'screen'
    ),
  restartInputHelper: () => ipcRenderer.invoke('airdesk:restart-input-helper'),
  onMacPermissionStatus: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:mac-permission-status', listener);
    return () => ipcRenderer.removeListener('airdesk:mac-permission-status', listener);
  },
  machNativeProbe: (opts) =>
    ipcRenderer.invoke('airdesk:mach-native-probe', opts && typeof opts === 'object' ? opts : {}),
  machNativeStart: (opts) =>
    ipcRenderer.invoke('airdesk:mach-native-start', opts && typeof opts === 'object' ? opts : {}),
  machNativeStop: (reasonOrOpts) =>
    ipcRenderer.invoke(
      'airdesk:mach-native-stop',
      reasonOrOpts && typeof reasonOrOpts === 'object'
        ? {
            reason: typeof reasonOrOpts.reason === 'string' ? reasonOrOpts.reason : 'stopped',
            ...(Number.isSafeInteger(Number(reasonOrOpts.expectedGen))
              ? { expectedGen: Number(reasonOrOpts.expectedGen) }
              : {}),
          }
        : typeof reasonOrOpts === 'string'
          ? reasonOrOpts
          : 'stopped'
    ),
  machNativeReconfigure: (opts) =>
    ipcRenderer.invoke(
      'airdesk:mach-native-reconfigure',
      opts && typeof opts === 'object' ? opts : {}
    ),
  machNativeRequestIdr: (reason) =>
    ipcRenderer.invoke('airdesk:mach-native-idr', typeof reason === 'string' ? reason : 'pli'),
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
  onMachNativeEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('airdesk:mach-native-event', listener);
    return () => ipcRenderer.removeListener('airdesk:mach-native-event', listener);
  },
  onMachVideoFrame: (cb) => {
    machVideoFrameListeners.add(cb);
    return () => machVideoFrameListeners.delete(cb);
  },
});

const machVideoFrameListeners = new Set();
let activeMachVideoPort = null;
ipcRenderer.on('airdesk:mach-video-port', (event) => {
  const port = event.ports && event.ports[0];
  if (!port) return;
  if (activeMachVideoPort) {
    try {
      activeMachVideoPort.close();
    } catch {}
  }
  activeMachVideoPort = port;
  port.onmessage = (msgEvt) => {
    const data = msgEvt && msgEvt.data;
    if (!data) return;
    for (const fn of machVideoFrameListeners) {
      try {
        fn(data);
      } catch {}
    }
  };
  port.start();
});

contextBridge.exposeInMainWorld('airdeskAPI', airdeskAPI);
