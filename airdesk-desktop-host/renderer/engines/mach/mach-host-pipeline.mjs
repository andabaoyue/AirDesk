// AirDesk v0.28.0 — Host-side Mach Phase 2 pipeline coordinator
// Fragments raw Sidecar frames into AMF1 packets, enforces mach-video DC backpressure,
// throttles PLI -> ForceIDR, and triggers seamless fallback to Phase 1 WebRTC on error.

import {
  AMF1_HEADER_BYTES,
  computeSafeMaxPayloadBytes,
  decodeAmf1Flags,
  fragmentMachFrame,
} from './mach-packet.mjs';

export function createMachHostPipeline({
  getDataChannel = () => null,
  getSctpMaxMessageSize = () => 16384,
  onRequestIdr = () => {},
  onReconfigureBitrate = () => {},
  onFallback = () => {},
  nowFn = () => Date.now(),
  deltaDropThresholdBytes = 512 * 1024,
  bitrateStepDownThresholdBytes = 1536 * 1024,
  idrDropThresholdBytes = 2048 * 1024,
  drainResumeThresholdBytes = 256 * 1024,
  pliThrottleMs = 200,
} = {}) {
  let active = false;
  let frameSeq = 0;
  let needIdrAfterDrain = false;
  let lastPliAt = 0;
  let currentBitrateKbps = 40000;
  let minBitrateKbps = 8000;
  let sentFrames = 0;
  let droppedDeltaFrames = 0;
  let droppedIdrFrames = 0;

  function configure({ bitrateKbps = 40000, minKbps = 8000 } = {}) {
    currentBitrateKbps = Math.max(4000, Math.round(Number(bitrateKbps) || 40000));
    minBitrateKbps = Math.max(4000, Math.round(Number(minKbps) || 8000));
    active = true;
    needIdrAfterDrain = false;
  }

  function stop() {
    active = false;
    needIdrAfterDrain = false;
  }

  function handlePli(reason = 'pli') {
    if (!active) return false;
    const now = nowFn();
    if (now - lastPliAt < pliThrottleMs) return false;
    lastPliAt = now;
    onRequestIdr(reason);
    return true;
  }

  // Accepts a Sidecar frame buffer: [24B AMF1-meta][Annex-B NAL payload]
  function handleSidecarFrame(rawBuf) {
    if (!active) return { sent: false, reason: 'inactive' };
    const dc = getDataChannel();
    if (!dc || dc.readyState !== 'open') {
      return { sent: false, reason: 'dc_not_open' };
    }
    const bytes = rawBuf instanceof Uint8Array ? rawBuf : new Uint8Array(rawBuf || 0);
    if (bytes.byteLength <= AMF1_HEADER_BYTES) {
      return { sent: false, reason: 'too_short' };
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const flags = bytes[3];
    const meta = decodeAmf1Flags(flags);
    const ptsUs = Number(view.getBigUint64(12, true));
    const width = view.getUint16(20, true);
    const height = view.getUint16(22, true);
    const payload = bytes.subarray(AMF1_HEADER_BYTES);

    const buffered = Number(dc.bufferedAmount) || 0;
    if (buffered > bitrateStepDownThresholdBytes && currentBitrateKbps > minBitrateKbps) {
      currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.8));
      onReconfigureBitrate(currentBitrateKbps);
    }

    if (!meta.keyframe && buffered > deltaDropThresholdBytes) {
      droppedDeltaFrames += 1;
      needIdrAfterDrain = true;
      return { sent: false, reason: 'backpressure_drop_delta' };
    }
    if (meta.keyframe && buffered > idrDropThresholdBytes) {
      droppedIdrFrames += 1;
      needIdrAfterDrain = true;
      return { sent: false, reason: 'backpressure_drop_idr' };
    }

    if (needIdrAfterDrain) {
      if (buffered < drainResumeThresholdBytes) {
        handlePli('backpressure_drain');
      }
      if (!meta.keyframe) {
        droppedDeltaFrames += 1;
        return { sent: false, reason: 'awaiting_idr_after_drop' };
      }
    }

    frameSeq = (frameSeq + 1) >>> 0;
    const maxPayloadBytes = computeSafeMaxPayloadBytes(getSctpMaxMessageSize());
    const packets = fragmentMachFrame(payload, {
      frameId: frameSeq,
      ptsUs,
      width,
      height,
      flags,
      maxPayloadBytes,
    });
    if (packets.length === 0) {
      return { sent: false, reason: 'fragment_failed' };
    }

    try {
      for (let i = 0; i < packets.length; i++) {
        dc.send(packets[i]);
      }
      if (meta.keyframe) {
        needIdrAfterDrain = false;
      }
      sentFrames += 1;
      return { sent: true, frameId: frameSeq, fragments: packets.length };
    } catch (err) {
      active = false;
      onFallback('dc_send_failed');
      return { sent: false, reason: 'dc_send_failed', error: err && err.message ? err.message : String(err) };
    }
  }

  function getStats() {
    return {
      active,
      sentFrames,
      droppedDeltaFrames,
      droppedIdrFrames,
      currentBitrateKbps,
    };
  }

  return {
    configure,
    stop,
    handlePli,
    handleSidecarFrame,
    getStats,
  };
}
