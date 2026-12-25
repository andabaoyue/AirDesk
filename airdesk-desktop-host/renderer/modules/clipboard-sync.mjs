/**
 * AirDesk v0.32.0 (Batch 12C) — Clipboard Sync Loop-Suppression Controller.
 *
 * Extracted from host.js via Strangler Fig pattern:
 * - Normalizes CRLF/LF consistently so Windows <-> macOS/Android sync never loops
 * - Captures silent baseline on first poll so connecting never auto-pushes stale clipboard text
 * - Marks inbound remote writes before writing OS clipboard so host auto-poll never echoes them back
 */

export function normalizeClipboardText(raw) {
  return String(raw || '').replace(/\r\n/g, '\n');
}

export function createClipboardSyncController() {
  let lastSyncedNormalized = '';
  let baselineCaptured = false;

  function reset() {
    lastSyncedNormalized = '';
    baselineCaptured = false;
  }

  function recordInbound(rawText) {
    lastSyncedNormalized = normalizeClipboardText(rawText);
    baselineCaptured = true;
    return lastSyncedNormalized;
  }

  function recordPulled(rawText) {
    lastSyncedNormalized = normalizeClipboardText(rawText);
    baselineCaptured = true;
    return lastSyncedNormalized;
  }

  function evaluateHostPoll(rawText) {
    const normTxt = normalizeClipboardText(rawText);
    if (!baselineCaptured) {
      lastSyncedNormalized = normTxt;
      baselineCaptured = true;
      return { shouldPush: false, normalized: normTxt };
    }
    if (normTxt && normTxt !== lastSyncedNormalized) {
      lastSyncedNormalized = normTxt;
      return { shouldPush: true, text: String(rawText || ''), normalized: normTxt };
    }
    return { shouldPush: false, normalized: normTxt };
  }

  return {
    reset,
    recordInbound,
    recordPulled,
    evaluateHostPoll,
    getState: () => ({ lastSyncedNormalized, baselineCaptured }),
  };
}
