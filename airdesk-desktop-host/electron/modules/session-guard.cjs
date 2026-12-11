/**
 * Authoritative IPC sender role validator & session capability guard for Main Process.
 * Keeps Host-privileged IPCs strictly scoped to mainWindow, while allowing
 * viewerPopoutWindow to invoke only Viewer-scoped IPCs.
 */

function normalizeSessionCapabilities(raw, isEphemeral = false) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    fileTransfer:
      typeof src.fileTransfer === 'boolean' ? src.fileTransfer : !isEphemeral,
    clipboardSync:
      typeof src.clipboardSync === 'boolean' ? src.clipboardSync : !isEphemeral,
  };
}

function createIpcSenderValidator({
  getMainWindow,
  getViewerPopoutWindow,
  expectedMainUrl,
  expectedViewerPopoutUrl,
}) {
  return function validateIpcSender(event, scope = 'host') {
    const frameUrl = (event && event.senderFrame && event.senderFrame.url) || '';
    const mainWin = typeof getMainWindow === 'function' ? getMainWindow() : null;
    const isMainSender = Boolean(
      mainWin && !mainWin.isDestroyed() && event && event.sender === mainWin.webContents
    );
    if (isMainSender) {
      if (frameUrl !== expectedMainUrl) {
        throw new Error('Rejected IPC: unauthorized frame URL ' + frameUrl);
      }
      return 'host';
    }

    const popoutWin =
      typeof getViewerPopoutWindow === 'function' ? getViewerPopoutWindow() : null;
    const isPopoutSender = Boolean(
      popoutWin && !popoutWin.isDestroyed() && event && event.sender === popoutWin.webContents
    );
    if (isPopoutSender) {
      if (frameUrl !== expectedViewerPopoutUrl) {
        throw new Error('Rejected IPC: unauthorized popout frame URL ' + frameUrl);
      }
      if (scope !== 'viewer') {
        throw new Error('Rejected IPC: viewer popout window cannot invoke host-only channel');
      }
      return 'viewer';
    }

    throw new Error('Rejected IPC: untrusted webContents');
  };
}

function createSessionCapabilityState() {
  let ephemeral = false;
  let capabilities = { fileTransfer: true, clipboardSync: true };

  function get() {
    return {
      ephemeral,
      capabilities: {
        fileTransfer: capabilities.fileTransfer,
        clipboardSync: capabilities.clipboardSync,
      },
    };
  }

  function update(opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    ephemeral = Boolean(o.ephemeral);
    capabilities = normalizeSessionCapabilities(o.capabilities, ephemeral);
    return get();
  }

  function reset() {
    ephemeral = false;
    capabilities = { fileTransfer: true, clipboardSync: true };
    return get();
  }

  return {
    get,
    update,
    reset,
    isFileTransferAllowed: () => Boolean(capabilities.fileTransfer),
    isClipboardSyncAllowed: () => Boolean(capabilities.clipboardSync),
  };
}

module.exports = {
  normalizeSessionCapabilities,
  createIpcSenderValidator,
  createSessionCapabilityState,
};
