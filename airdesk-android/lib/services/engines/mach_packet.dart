import 'dart:async';
import 'dart:typed_data';

const int amf1Magic0 = 0x41; // 'A'
const int amf1Magic1 = 0x4d; // 'M'
const int amf1Version = 0x01;
const int amf1HeaderBytes = 24;
const int amf1MaxPayloadBytes = 16000;
const int amf1MaxFragCount = 512;

const int amf1FlagKeyframe = 1 << 0;
const int amf1FlagHasConfig = 1 << 1;
const int amf1FlagChroma444 = 1 << 2;
const int amf1FlagBitDepth10 = 1 << 3;
const int amf1FlagFullRange = 1 << 4;

String amf1CodecIdToName(int id) {
  if (id == 1) return 'hevc';
  if (id == 2) return 'av1';
  return 'h264';
}

int amf1CodecNameToId(String name) {
  final n = name.toLowerCase();
  if (n == 'hevc' || n == 'h265') return 1;
  if (n == 'av1') return 2;
  return 0;
}

class Amf1Packet {
  final int flags;
  final bool keyframe;
  final bool hasConfig;
  final bool chroma444;
  final bool bitDepth10;
  final bool fullRange;
  final int codecId;
  final String codec;
  final int frameId;
  final int fragIndex;
  final int fragCount;
  final int ptsUs;
  final int width;
  final int height;
  final Uint8List payload;

  const Amf1Packet({
    required this.flags,
    required this.keyframe,
    required this.hasConfig,
    required this.chroma444,
    required this.bitDepth10,
    required this.fullRange,
    required this.codecId,
    required this.codec,
    required this.frameId,
    required this.fragIndex,
    required this.fragCount,
    required this.ptsUs,
    required this.width,
    required this.height,
    required this.payload,
  });
}

class AssembledMachFrame {
  final int frameId;
  final int flags;
  final bool keyframe;
  final bool hasConfig;
  final bool chroma444;
  final bool bitDepth10;
  final bool fullRange;
  final String codec;
  final int ptsUs;
  final int width;
  final int height;
  final Uint8List data;

  const AssembledMachFrame({
    required this.frameId,
    required this.flags,
    required this.keyframe,
    required this.hasConfig,
    required this.chroma444,
    required this.bitDepth10,
    required this.fullRange,
    required this.codec,
    required this.ptsUs,
    required this.width,
    required this.height,
    required this.data,
  });

  /// Packs a 16-byte little-endian header + Annex-B payload for Kotlin BinaryCodec.
  /// [0..7] ptsUs (uint64), [8..9] width, [10..11] height, [12] flags, [13..15] reserved
  Uint8List toNativeBinaryEnvelope() {
    final out = Uint8List(16 + data.length);
    final bd = ByteData.sublistView(out);
    bd.setUint64(0, ptsUs, Endian.little);
    bd.setUint16(8, width & 0xffff, Endian.little);
    bd.setUint16(10, height & 0xffff, Endian.little);
    out[12] = flags & 0xff;
    out[13] = 0;
    out[14] = 0;
    out[15] = 0;
    out.setRange(16, 16 + data.length, data);
    return out;
  }
}

Amf1Packet? parseAmf1Packet(Uint8List raw) {
  if (raw.length <= amf1HeaderBytes) return null;
  if (raw[0] != amf1Magic0 || raw[1] != amf1Magic1 || raw[2] != amf1Version) {
    return null;
  }
  final bd = ByteData.sublistView(raw);
  final flags = raw[3];
  final frameId = bd.getUint32(4, Endian.little);
  final fragIndex = bd.getUint16(8, Endian.little);
  final fragCount = bd.getUint16(10, Endian.little);
  if (fragCount < 1 || fragCount > amf1MaxFragCount || fragIndex >= fragCount) {
    return null;
  }
  final payloadLen = raw.length - amf1HeaderBytes;
  if (payloadLen <= 0 || payloadLen > amf1MaxPayloadBytes) {
    return null;
  }
  final ptsUs = bd.getUint64(12, Endian.little);
  final width = bd.getUint16(20, Endian.little);
  final height = bd.getUint16(22, Endian.little);
  final codecId = (flags >> 5) & 0x07;
  return Amf1Packet(
    flags: flags,
    keyframe: (flags & amf1FlagKeyframe) != 0,
    hasConfig: (flags & amf1FlagHasConfig) != 0,
    chroma444: (flags & amf1FlagChroma444) != 0,
    bitDepth10: (flags & amf1FlagBitDepth10) != 0,
    fullRange: (flags & amf1FlagFullRange) != 0,
    codecId: codecId,
    codec: amf1CodecIdToName(codecId),
    frameId: frameId,
    fragIndex: fragIndex,
    fragCount: fragCount,
    ptsUs: ptsUs,
    width: width,
    height: height,
    payload: Uint8List.sublistView(raw, amf1HeaderBytes),
  );
}

List<Uint8List> fragmentMachFrame(
  Uint8List payload, {
  required int frameId,
  required int ptsUs,
  required int width,
  required int height,
  required int flags,
  int maxPayloadBytes = amf1MaxPayloadBytes,
}) {
  if (payload.isEmpty) return const [];
  final chunkLimit = maxPayloadBytes.clamp(1024, amf1MaxPayloadBytes);
  final fragCount = (payload.length + chunkLimit - 1) ~/ chunkLimit;
  if (fragCount < 1 || fragCount > amf1MaxFragCount) return const [];
  final out = <Uint8List>[];
  for (var i = 0; i < fragCount; i++) {
    final start = i * chunkLimit;
    final end = (start + chunkLimit).clamp(0, payload.length);
    final sliceLen = end - start;
    final pkt = Uint8List(amf1HeaderBytes + sliceLen);
    final bd = ByteData.sublistView(pkt);
    pkt[0] = amf1Magic0;
    pkt[1] = amf1Magic1;
    pkt[2] = amf1Version;
    pkt[3] = flags & 0xff;
    bd.setUint32(4, frameId & 0xffffffff, Endian.little);
    bd.setUint16(8, i, Endian.little);
    bd.setUint16(10, fragCount, Endian.little);
    bd.setUint64(12, ptsUs, Endian.little);
    bd.setUint16(20, width & 0xffff, Endian.little);
    bd.setUint16(22, height & 0xffff, Endian.little);
    pkt.setRange(amf1HeaderBytes, amf1HeaderBytes + sliceLen, payload, start);
    out.add(pkt);
  }
  return out;
}

class _FrameSlot {
  final int frameId;
  final int fragCount;
  final int flags;
  final bool keyframe;
  final bool hasConfig;
  final bool chroma444;
  final bool bitDepth10;
  final bool fullRange;
  final String codec;
  final int ptsUs;
  final int width;
  final int height;
  final int createdAtMs;
  final List<Uint8List?> parts;
  int receivedCount = 0;
  int totalBytes = 0;

  _FrameSlot({
    required this.frameId,
    required this.fragCount,
    required this.flags,
    required this.keyframe,
    required this.hasConfig,
    required this.chroma444,
    required this.bitDepth10,
    required this.fullRange,
    required this.codec,
    required this.ptsUs,
    required this.width,
    required this.height,
    required this.createdAtMs,
  }) : parts = List<Uint8List?>.filled(fragCount, null);
}

class MachFrameReassembler {
  final int maxSlots;
  final int frameTimeoutMs;
  final int keyframeTimeoutMs;
  final int reorderGraceMs;
  final int pliThrottleMs;
  final int pliStormWindowMs;
  final int pliStormThreshold;
  final int Function() nowMs;
  final void Function(String reason, int lastFrameId)? onRequestPli;
  final void Function(int count, String reason)? onPliStorm;
  final void Function(AssembledMachFrame frame)? onFrame;

  static const int _maxExpiredIds = 32;
  final Map<int, _FrameSlot> _slots = <int, _FrameSlot>{};
  final Map<int, AssembledMachFrame> _readyFrames = <int, AssembledMachFrame>{};
  final Set<int> _expiredFrameIds = <int>{};
  int _lastCompletedFrameId = -1;
  bool _awaitingKeyframe = true;
  int _lastPliAtMs = 0;
  int? _gapWaitSinceMs;
  Timer? _reorderTimer;
  final List<int> _pliTimestamps = <int>[];
  int completedFrames = 0;
  int droppedFrames = 0;
  int invalidPackets = 0;
  int reorderGraceTriggers = 0;
  int reorderGraceMaxWaitMs = 0;

  MachFrameReassembler({
    this.maxSlots = 4,
    this.frameTimeoutMs = 160,
    this.keyframeTimeoutMs = 450,
    this.reorderGraceMs = 20,
    this.pliThrottleMs = 250,
    this.pliStormWindowMs = 10000,
    this.pliStormThreshold = 6,
    int Function()? nowMs,
    this.onRequestPli,
    this.onPliStorm,
    this.onFrame,
  }) : nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  bool get awaitingKeyframe => _awaitingKeyframe;
  int get recentPliCount => _pliTimestamps.length;

  void _markExpired(int fid) {
    _expiredFrameIds.add(fid);
    if (_expiredFrameIds.length > _maxExpiredIds) {
      _expiredFrameIds.remove(_expiredFrameIds.first);
    }
  }

  void _triggerPli(String reason, int now) {
    _awaitingKeyframe = true;
    if (now - _lastPliAtMs < pliThrottleMs) return;
    _lastPliAtMs = now;
    _pliTimestamps.add(now);
    while (_pliTimestamps.isNotEmpty && now - _pliTimestamps.first > pliStormWindowMs) {
      _pliTimestamps.removeAt(0);
    }
    onRequestPli?.call(reason, _lastCompletedFrameId);
    if (_pliTimestamps.length >= pliStormThreshold) {
      onPliStorm?.call(_pliTimestamps.length, reason);
    }
  }

  void _pruneStale(int now) {
    final expired = <int>[];
    _slots.forEach((fid, slot) {
      final limit = slot.keyframe ? keyframeTimeoutMs : frameTimeoutMs;
      if (now - slot.createdAtMs > limit) {
        expired.add(fid);
      }
    });
    for (final fid in expired) {
      _slots.remove(fid);
      _markExpired(fid);
      droppedFrames += 1;
      _triggerPli('frame_timeout', now);
    }
  }

  void _evictOldestIfNeeded(int now) {
    while (_slots.length >= maxSlots) {
      int? oldestId;
      int oldestAt = 1 << 62;
      _slots.forEach((fid, slot) {
        if (slot.createdAtMs < oldestAt) {
          oldestAt = slot.createdAtMs;
          oldestId = fid;
        }
      });
      if (oldestId == null) break;
      _slots.remove(oldestId);
      _markExpired(oldestId!);
      droppedFrames += 1;
      _triggerPli('slot_evicted', now);
    }
  }

  AssembledMachFrame? pushPacket(Uint8List raw) {
    final now = nowMs();
    _pruneStale(now);
    final pkt = parseAmf1Packet(raw);
    if (pkt == null) {
      invalidPackets += 1;
      return null;
    }
    if (_expiredFrameIds.contains(pkt.frameId)) {
      return null;
    }
    if (_lastCompletedFrameId >= 0 && pkt.frameId <= _lastCompletedFrameId) {
      return null;
    }
    if (_awaitingKeyframe && !pkt.keyframe) {
      return null;
    }

    var slot = _slots[pkt.frameId];
    if (slot == null) {
      _evictOldestIfNeeded(now);
      slot = _FrameSlot(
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
        createdAtMs: now,
      );
      _slots[pkt.frameId] = slot;
    } else if (slot.fragCount != pkt.fragCount) {
      _slots.remove(pkt.frameId);
      droppedFrames += 1;
      _triggerPli('frag_count_mismatch', now);
      return null;
    }

    if (slot.parts[pkt.fragIndex] == null) {
      final copy = Uint8List.fromList(pkt.payload);
      slot.parts[pkt.fragIndex] = copy;
      slot.receivedCount += 1;
      slot.totalBytes += copy.length;
    }

    if (slot.receivedCount < slot.fragCount) {
      return null;
    }

    _slots.remove(pkt.frameId);
    final assembled = Uint8List(slot.totalBytes);
    var offset = 0;
    for (var i = 0; i < slot.fragCount; i++) {
      final p = slot.parts[i]!;
      assembled.setRange(offset, offset + p.length, p);
      offset += p.length;
    }
    final frame = AssembledMachFrame(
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
    );

    // B5-3: IDR keyframes bypass the 20ms reorder grace window immediately (0ms delay).
    if (pkt.keyframe) {
      _cancelReorderTimer();
      _gapWaitSinceMs = null;
      _readyFrames.removeWhere((k, _) => k < pkt.frameId);
      final older = _slots.keys.where((k) => k < pkt.frameId).toList();
      for (final k in older) {
        _slots.remove(k);
        droppedFrames += 1;
      }
      _lastCompletedFrameId = pkt.frameId;
      _awaitingKeyframe = false;
      completedFrames += 1;
      onFrame?.call(frame);
      _flushInOrderReady(now);
      return frame;
    }

    final isInOrder = _lastCompletedFrameId < 0 || pkt.frameId == _lastCompletedFrameId + 1;
    if (isInOrder) {
      _cancelReorderTimer();
      _gapWaitSinceMs = null;
      _lastCompletedFrameId = pkt.frameId;
      completedFrames += 1;
      onFrame?.call(frame);
      _flushInOrderReady(now);
      return frame;
    }

    // Hold out-of-order P-frames briefly (20ms) so minor wireless retransmission jitter never triggers a PLI storm.
    if (reorderGraceMs > 0) {
      _readyFrames[pkt.frameId] = frame;
      if (_gapWaitSinceMs == null) {
        _gapWaitSinceMs = now;
        reorderGraceTriggers += 1;
        _reorderTimer?.cancel();
        _reorderTimer = Timer(Duration(milliseconds: reorderGraceMs), () {
          _expireReorderGap(nowMs());
        });
      } else {
        final waited = now - _gapWaitSinceMs!;
        if (waited > reorderGraceMaxWaitMs) reorderGraceMaxWaitMs = waited;
        if (waited >= reorderGraceMs) {
          _expireReorderGap(now);
        }
      }
      return null;
    }

    final older = _slots.keys.where((k) => k < pkt.frameId).toList();
    for (final k in older) {
      _slots.remove(k);
    }
    droppedFrames += 1 + older.length;
    _triggerPli('frame_gap', now);
    return null;
  }

  void _cancelReorderTimer() {
    _reorderTimer?.cancel();
    _reorderTimer = null;
  }

  void _flushInOrderReady(int now) {
    while (_lastCompletedFrameId >= 0) {
      final nextId = _lastCompletedFrameId + 1;
      final ready = _readyFrames.remove(nextId);
      if (ready == null) break;
      _lastCompletedFrameId = nextId;
      completedFrames += 1;
      onFrame?.call(ready);
    }
    if (_readyFrames.isEmpty) {
      _cancelReorderTimer();
      _gapWaitSinceMs = null;
    }
  }

  void _expireReorderGap(int now) {
    _cancelReorderTimer();
    if (_readyFrames.isEmpty) {
      _gapWaitSinceMs = null;
      return;
    }
    final waited = _gapWaitSinceMs != null ? now - _gapWaitSinceMs! : 0;
    if (waited > reorderGraceMaxWaitMs) reorderGraceMaxWaitMs = waited;
    _gapWaitSinceMs = null;
    _readyFrames.clear();
    _slots.clear();
    droppedFrames += 1;
    _triggerPli('frame_gap', now);
  }

  void reset() {
    _cancelReorderTimer();
    _slots.clear();
    _readyFrames.clear();
    _expiredFrameIds.clear();
    _lastCompletedFrameId = -1;
    _awaitingKeyframe = true;
    _lastPliAtMs = 0;
    _gapWaitSinceMs = null;
    _pliTimestamps.clear();
  }

  void dispose() {
    reset();
  }
}
