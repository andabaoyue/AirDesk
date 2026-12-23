// AirDesk v0.28.0 — AMF1 (AirDesk Mach Frame v1) binary packetizer & sliding-window reassembler
// Header: 24 bytes little-endian
// [0..1]  magic: 0x41 ('A'), 0x4D ('M')
// [2]     version: 0x01
// [3]     flags: bit0=KEYFRAME, bit1=HAS_CONFIG, bit2=CHROMA_444, bit3=BITDEPTH_10, bit4=FULL_RANGE, bit5..7=codecId(0:h264,1:hevc,2:av1)
// [4..7]  frameId (uint32)
// [8..9]  fragIndex (uint16)
// [10..11] fragCount (uint16, 1..512)
// [12..19] ptsUs (uint64)
// [20..21] width (uint16)
// [22..23] height (uint16)
// [24..]  payload (1..16000 bytes)

export const AMF1_MAGIC_0 = 0x41;
export const AMF1_MAGIC_1 = 0x4d;
export const AMF1_VERSION = 0x01;
export const AMF1_HEADER_BYTES = 24;
export const AMF1_MAX_PAYLOAD_BYTES = 16000;
export const AMF1_MAX_FRAG_COUNT = 512;
export const AMF1_MAX_FRAME_BYTES = AMF1_MAX_PAYLOAD_BYTES * AMF1_MAX_FRAG_COUNT;

export const AMF1_FLAGS = Object.freeze({
  KEYFRAME: 1 << 0,
  HAS_CONFIG: 1 << 1,
  CHROMA_444: 1 << 2,
  BITDEPTH_10: 1 << 3,
  FULL_RANGE: 1 << 4,
});

export const AMF1_CODEC_IDS = Object.freeze({
  h264: 0,
  hevc: 1,
  av1: 2,
});

export function codecIdToName(id) {
  if (id === 1) return 'hevc';
  if (id === 2) return 'av1';
  return 'h264';
}

export function codecNameToId(name) {
  const n = String(name || '').toLowerCase();
  if (n === 'hevc' || n === 'h265') return 1;
  if (n === 'av1') return 2;
  return 0;
}

export function encodeAmf1Flags({
  keyframe = false,
  hasConfig = false,
  chroma444 = false,
  bitDepth10 = false,
  fullRange = false,
  codec = 'hevc',
} = {}) {
  let flags = 0;
  if (keyframe) flags |= AMF1_FLAGS.KEYFRAME;
  if (hasConfig) flags |= AMF1_FLAGS.HAS_CONFIG;
  if (chroma444) flags |= AMF1_FLAGS.CHROMA_444;
  if (bitDepth10) flags |= AMF1_FLAGS.BITDEPTH_10;
  if (fullRange) flags |= AMF1_FLAGS.FULL_RANGE;
  flags |= (codecNameToId(codec) & 0x07) << 5;
  return flags & 0xff;
}

export function decodeAmf1Flags(flags) {
  const f = Number(flags) & 0xff;
  return {
    keyframe: Boolean(f & AMF1_FLAGS.KEYFRAME),
    hasConfig: Boolean(f & AMF1_FLAGS.HAS_CONFIG),
    chroma444: Boolean(f & AMF1_FLAGS.CHROMA_444),
    bitDepth10: Boolean(f & AMF1_FLAGS.BITDEPTH_10),
    fullRange: Boolean(f & AMF1_FLAGS.FULL_RANGE),
    codecId: (f >> 5) & 0x07,
    codec: codecIdToName((f >> 5) & 0x07),
  };
}

export function computeSafeMaxPayloadBytes(sctpMaxMessageSize) {
  const raw = Number(sctpMaxMessageSize);
  if (!Number.isFinite(raw) || raw <= AMF1_HEADER_BYTES + 256) {
    return AMF1_MAX_PAYLOAD_BYTES;
  }
  return Math.max(1024, Math.min(AMF1_MAX_PAYLOAD_BYTES, Math.floor(raw) - AMF1_HEADER_BYTES));
}

export function fragmentMachFrame(
  payload,
  {
    frameId = 0,
    ptsUs = 0,
    width = 0,
    height = 0,
    flags = 0,
    maxPayloadBytes = AMF1_MAX_PAYLOAD_BYTES,
  } = {}
) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload || 0);
  if (bytes.byteLength === 0 || bytes.byteLength > AMF1_MAX_FRAME_BYTES) {
    return [];
  }
  const chunkLimit = Math.max(1024, Math.min(AMF1_MAX_PAYLOAD_BYTES, Math.floor(maxPayloadBytes)));
  const fragCount = Math.ceil(bytes.byteLength / chunkLimit);
  if (fragCount < 1 || fragCount > AMF1_MAX_FRAG_COUNT) {
    return [];
  }
  const ptsBig = typeof ptsUs === 'bigint' ? ptsUs : BigInt(Math.max(0, Math.round(Number(ptsUs) || 0)));
  const packets = new Array(fragCount);
  for (let i = 0; i < fragCount; i++) {
    const start = i * chunkLimit;
    const end = Math.min(bytes.byteLength, start + chunkLimit);
    const sliceLen = end - start;
    const out = new Uint8Array(AMF1_HEADER_BYTES + sliceLen);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    out[0] = AMF1_MAGIC_0;
    out[1] = AMF1_MAGIC_1;
    out[2] = AMF1_VERSION;
    out[3] = flags & 0xff;
    view.setUint32(4, frameId >>> 0, true);
    view.setUint16(8, i, true);
    view.setUint16(10, fragCount, true);
    view.setBigUint64(12, ptsBig, true);
    view.setUint16(20, width & 0xffff, true);
    view.setUint16(22, height & 0xffff, true);
    out.set(bytes.subarray(start, end), AMF1_HEADER_BYTES);
    packets[i] = out;
  }
  return packets;
}

export function parseAmf1Packet(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw || 0);
  if (bytes.byteLength <= AMF1_HEADER_BYTES) return null;
  if (bytes[0] !== AMF1_MAGIC_0 || bytes[1] !== AMF1_MAGIC_1 || bytes[2] !== AMF1_VERSION) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[3];
  const frameId = view.getUint32(4, true);
  const fragIndex = view.getUint16(8, true);
  const fragCount = view.getUint16(10, true);
  if (fragCount < 1 || fragCount > AMF1_MAX_FRAG_COUNT || fragIndex >= fragCount) {
    return null;
  }
  const payloadLen = bytes.byteLength - AMF1_HEADER_BYTES;
  if (payloadLen <= 0 || payloadLen > AMF1_MAX_PAYLOAD_BYTES) {
    return null;
  }
  const ptsUs = Number(view.getBigUint64(12, true));
  const width = view.getUint16(20, true);
  const height = view.getUint16(22, true);
  return {
    flags,
    ...decodeAmf1Flags(flags),
    frameId,
    fragIndex,
    fragCount,
    ptsUs,
    width,
    height,
    payload: bytes.subarray(AMF1_HEADER_BYTES),
  };
}

export function createMachFrameReassembler({
  maxSlots = 4,
  frameTimeoutMs = 160,
  keyframeTimeoutMs = 450,
  reorderGraceMs = 20,
  pliThrottleMs = 250,
  pliStormWindowMs = 10000,
  pliStormThreshold = 6,
  nowFn = () => Date.now(),
  setTimerFn = (fn, ms) => setTimeout(fn, ms),
  clearTimerFn = (id) => clearTimeout(id),
  onFrame = null,
  onRequestPli = null,
  onPliStorm = null,
} = {}) {
  const slots = new Map();
  const readyFrames = new Map();
  const effReorderGraceMs = Math.max(0, Math.min(20, Math.round(Number(reorderGraceMs) || 0)));
  let reorderTimerId = null;
  const expiredFrameIds = new Set();
  const MAX_EXPIRED_IDS = 32;
  let lastCompletedFrameId = -1;
  let awaitingKeyframe = true;
  let lastPliAt = 0;
  const pliTimestamps = [];
  let droppedFrames = 0;
  let completedFrames = 0;
  let invalidPackets = 0;
  let reorderGraceTriggers = 0;
  let reorderGraceMaxWaitMs = 0;

  function clearReorderTimer() {
    if (reorderTimerId !== null) {
      clearTimerFn(reorderTimerId);
      reorderTimerId = null;
    }
  }

  function scheduleReorderTimerIfNeeded() {
    if (readyFrames.size === 0 || effReorderGraceMs <= 0) {
      clearReorderTimer();
      return;
    }
    if (reorderTimerId !== null) return;
    reorderTimerId = setTimerFn(() => {
      reorderTimerId = null;
      pruneStale(nowFn());
      if (readyFrames.size > 0) {
        scheduleReorderTimerIfNeeded();
      }
    }, effReorderGraceMs + 2);
    if (reorderTimerId && typeof reorderTimerId.unref === 'function') {
      reorderTimerId.unref();
    }
  }

  function markExpired(fid) {
    expiredFrameIds.add(fid);
    if (expiredFrameIds.size > MAX_EXPIRED_IDS) {
      const oldest = expiredFrameIds.values().next().value;
      expiredFrameIds.delete(oldest);
    }
  }

  function dropQueuedReadyFrames(beforeId = Infinity) {
    let dropped = 0;
    for (const [rid] of readyFrames.entries()) {
      if (rid < beforeId) {
        readyFrames.delete(rid);
        dropped += 1;
      }
    }
    if (readyFrames.size === 0) {
      clearReorderTimer();
    }
    return dropped;
  }

  function triggerPli(reason, now) {
    awaitingKeyframe = true;
    // Reference chain is broken once awaitingKeyframe=true; drop all queued ready deltas immediately.
    if (readyFrames.size > 0) {
      droppedFrames += dropQueuedReadyFrames(Infinity);
    } else {
      clearReorderTimer();
    }
    if (now - lastPliAt < pliThrottleMs) return false;
    lastPliAt = now;
    pliTimestamps.push(now);
    while (pliTimestamps.length > 0 && now - pliTimestamps[0] > pliStormWindowMs) {
      pliTimestamps.shift();
    }
    if (typeof onRequestPli === 'function') {
      onRequestPli({ reason, lastFrameId: lastCompletedFrameId });
    }
    if (pliTimestamps.length >= pliStormThreshold && typeof onPliStorm === 'function') {
      onPliStorm({ count: pliTimestamps.length, windowMs: pliStormWindowMs, reason });
    }
    return true;
  }

  function commitSlot(slot) {
    const assembled = new Uint8Array(slot.totalBytes);
    let offset = 0;
    for (let i = 0; i < slot.fragCount; i++) {
      const part = slot.parts[i];
      assembled.set(part, offset);
      offset += part.byteLength;
    }

    lastCompletedFrameId = slot.frameId;
    if (slot.keyframe) awaitingKeyframe = false;
    completedFrames += 1;

    const frame = {
      frameId: slot.frameId,
      flags: slot.flags,
      keyframe: slot.keyframe,
      hasConfig: slot.hasConfig,
      chroma444: slot.chroma444,
      bitDepth10: slot.bitDepth10,
      fullRange: slot.fullRange,
      codec: slot.codec,
      ptsUs: slot.ptsUs,
      width: slot.width,
      height: slot.height,
      data: assembled,
    };
    if (typeof onFrame === 'function') {
      onFrame(frame);
    }
    return frame;
  }

  function flushInOrderReady(now = nowFn()) {
    let lastFrame = null;
    while (lastCompletedFrameId >= 0 && readyFrames.has(lastCompletedFrameId + 1)) {
      const nextId = lastCompletedFrameId + 1;
      const nextSlot = readyFrames.get(nextId);
      readyFrames.delete(nextId);
      if (nextSlot && typeof nextSlot.graceHeldAt === 'number') {
        const waitMs = Math.max(0, Math.round(now - nextSlot.graceHeldAt));
        if (waitMs > reorderGraceMaxWaitMs) reorderGraceMaxWaitMs = waitMs;
      }
      lastFrame = commitSlot(nextSlot);
    }
    if (readyFrames.size === 0) {
      clearReorderTimer();
    }
    return lastFrame;
  }

  function pruneStale(now) {
    for (const [fid, slot] of slots.entries()) {
      const limit = slot.keyframe ? keyframeTimeoutMs : frameTimeoutMs;
      if (now - slot.createdAt > limit) {
        slots.delete(fid);
        markExpired(fid);
        droppedFrames += 1;
        triggerPli('frame_timeout', now);
      }
    }
    if (readyFrames.size > 0 && lastCompletedFrameId >= 0) {
      let minReadyId = Infinity;
      for (const rid of readyFrames.keys()) {
        if (rid < minReadyId) minReadyId = rid;
      }
      let stillWithinGrace = true;
      for (let missingId = lastCompletedFrameId + 1; missingId < minReadyId; missingId++) {
        const pending = slots.get(missingId);
        if (!pending || pending.receivedCount <= 0 || now - pending.createdAt >= effReorderGraceMs) {
          stillWithinGrace = false;
          break;
        }
      }
      if (!stillWithinGrace) {
        for (const [, rSlot] of readyFrames.entries()) {
          if (rSlot && typeof rSlot.graceHeldAt === 'number') {
            const waitMs = Math.max(0, Math.round(now - rSlot.graceHeldAt));
            if (waitMs > reorderGraceMaxWaitMs) reorderGraceMaxWaitMs = waitMs;
          }
        }
        for (const [oldId] of slots.entries()) {
          if (oldId < minReadyId) {
            slots.delete(oldId);
            markExpired(oldId);
            droppedFrames += 1;
          }
        }
        droppedFrames += dropQueuedReadyFrames(Infinity);
        triggerPli('frame_gap', now);
      }
    }
  }

  function evictOldestIfNeeded(now) {
    while (slots.size >= maxSlots) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [fid, slot] of slots.entries()) {
        if (slot.createdAt < oldestAt) {
          oldestAt = slot.createdAt;
          oldestId = fid;
        }
      }
      if (oldestId === null) break;
      slots.delete(oldestId);
      markExpired(oldestId);
      droppedFrames += 1;
      triggerPli('slot_evicted', now);
    }
  }

  function pushPacket(raw) {
    const now = nowFn();
    pruneStale(now);
    const pkt = parseAmf1Packet(raw);
    if (!pkt) {
      invalidPackets += 1;
      return null;
    }
    if (expiredFrameIds.has(pkt.frameId)) {
      return null;
    }
    if (lastCompletedFrameId >= 0 && pkt.frameId <= lastCompletedFrameId) {
      return null;
    }
    if (readyFrames.has(pkt.frameId)) {
      return null;
    }
    if (awaitingKeyframe && !pkt.keyframe) {
      return null;
    }

    let slot = slots.get(pkt.frameId);
    if (!slot) {
      evictOldestIfNeeded(now);
      slot = {
        frameId: pkt.frameId,
        fragCount: pkt.fragCount,
        flags: pkt.flags,
        keyframe: pkt.keyframe,
        hasConfig: pkt.hasConfig,
        chroma444: pkt.chroma444,
        bitDepth10: pkt.bitDepth10,
        fullRange: pkt.fullRange,
        codec: pkt.codec,
        ptsUs: pkt.ptsUs,
        width: pkt.width,
        height: pkt.height,
        createdAt: now,
        receivedCount: 0,
        totalBytes: 0,
        parts: new Array(pkt.fragCount),
      };
      slots.set(pkt.frameId, slot);
    } else if (slot.fragCount !== pkt.fragCount) {
      slots.delete(pkt.frameId);
      droppedFrames += 1;
      triggerPli('frag_count_mismatch', now);
      return null;
    }

    if (!slot.parts[pkt.fragIndex]) {
      // Copy slice so caller's ArrayBuffer can be reused safely
      const copy = new Uint8Array(pkt.payload.byteLength);
      copy.set(pkt.payload);
      slot.parts[pkt.fragIndex] = copy;
      slot.receivedCount += 1;
      slot.totalBytes += copy.byteLength;
    }

    if (slot.receivedCount < slot.fragCount) {
      return null;
    }

    // Frame complete! Check for gaps / micro-reordering before committing
    slots.delete(pkt.frameId);

    // Keyframe always bypasses reorder grace immediately (0ms IDR recovery)
    if (pkt.keyframe) {
      for (const [oldId] of slots.entries()) {
        if (oldId < pkt.frameId) {
          slots.delete(oldId);
          droppedFrames += 1;
        }
      }
      droppedFrames += dropQueuedReadyFrames(pkt.frameId);
      const committed = commitSlot(slot);
      flushInOrderReady();
      return committed;
    }

    const expectedNext = lastCompletedFrameId >= 0 ? lastCompletedFrameId + 1 : pkt.frameId;
    if (pkt.frameId > expectedNext) {
      // Micro-reorder grace: if every missing predecessor already has partial fragments
      // and is younger than reorderGraceMs (<= 20ms), hold this completed frame briefly
      // so the predecessor can arrive and both flush in order with zero PLI.
      let canGraceHold = effReorderGraceMs > 0 && readyFrames.size < maxSlots;
      if (canGraceHold) {
        for (let missingId = expectedNext; missingId < pkt.frameId; missingId++) {
          if (readyFrames.has(missingId)) continue;
          const pending = slots.get(missingId);
          if (!pending || pending.receivedCount <= 0 || now - pending.createdAt >= effReorderGraceMs) {
            canGraceHold = false;
            break;
          }
        }
      }
      if (canGraceHold) {
        slot.graceHeldAt = now;
        reorderGraceTriggers += 1;
        readyFrames.set(pkt.frameId, slot);
        scheduleReorderTimerIfNeeded();
        return null;
      }

      for (const [oldId] of slots.entries()) {
        if (oldId < pkt.frameId) {
          slots.delete(oldId);
          markExpired(oldId);
          droppedFrames += 1;
        }
      }
      droppedFrames += dropQueuedReadyFrames(Infinity);
      droppedFrames += 1;
      triggerPli('frame_gap', now);
      return null;
    }

    for (const [oldId] of slots.entries()) {
      if (oldId < pkt.frameId) {
        slots.delete(oldId);
        markExpired(oldId);
        droppedFrames += 1;
      }
    }

    const committed = commitSlot(slot);
    flushInOrderReady(now);
    return committed;
  }

  function reset() {
    clearReorderTimer();
    slots.clear();
    readyFrames.clear();
    expiredFrameIds.clear();
    lastCompletedFrameId = -1;
    awaitingKeyframe = true;
    lastPliAt = 0;
    pliTimestamps.length = 0;
    reorderGraceTriggers = 0;
    reorderGraceMaxWaitMs = 0;
  }

  function getStats() {
    return {
      completedFrames,
      droppedFrames,
      invalidPackets,
      awaitingKeyframe,
      pendingSlots: slots.size,
      recentPliCount: pliTimestamps.length,
      reorderGraceTriggers,
      reorderGraceMaxWaitMs,
    };
  }

  return {
    pushPacket,
    reset,
    getStats,
  };
}
