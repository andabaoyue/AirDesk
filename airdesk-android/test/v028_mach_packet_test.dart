import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:airdesk_app/services/engines/mach_packet.dart';

void main() {
  group('v0.28.0 AMF1 binary packetizer & sliding-window reassembler', () {
    test('fragments and reassembles multi-chunk keyframe out of order with exact bytes', () {
      final payload = Uint8List.fromList(List<int>.generate(35000, (i) => (i * 31 + 7) & 0xff));
      final flags = amf1FlagKeyframe | amf1FlagHasConfig | amf1FlagChroma444 | (1 << 5); // hevc
      final pkts = fragmentMachFrame(
        payload,
        frameId: 42,
        ptsUs: 123456789,
        width: 2560,
        height: 1440,
        flags: flags,
      );
      expect(pkts.length, 3);
      expect(pkts[0][0], amf1Magic0);
      expect(pkts[0][1], amf1Magic1);
      expect(pkts[0][2], amf1Version);

      final reassembler = MachFrameReassembler();
      expect(reassembler.pushPacket(pkts[2]), isNull);
      expect(reassembler.pushPacket(pkts[0]), isNull);
      final assembled = reassembler.pushPacket(pkts[1]);
      expect(assembled, isNotNull);
      expect(assembled!.frameId, 42);
      expect(assembled.keyframe, true);
      expect(assembled.chroma444, true);
      expect(assembled.codec, 'hevc');
      expect(assembled.ptsUs, 123456789);
      expect(assembled.width, 2560);
      expect(assembled.height, 1440);
      expect(assembled.data, payload);

      final env = assembled.toNativeBinaryEnvelope();
      expect(env.length, 16 + payload.length);
      expect(env[12], flags);
    });

    test('rejects corrupt packets and triggers throttled PLI on frame gap', () {
      var now = 1000;
      final pliReasons = <String>[];
      final reassembler = MachFrameReassembler(
        nowMs: () => now,
        onRequestPli: (reason, _) => pliReasons.add(reason),
      );

      expect(reassembler.pushPacket(Uint8List.fromList([0, 1, 2])), isNull);
      expect(reassembler.invalidPackets, 1);

      final keyPkts = fragmentMachFrame(
        Uint8List.fromList([0, 0, 0, 1, 0x26, 0x01]),
        frameId: 1,
        ptsUs: 1000,
        width: 1920,
        height: 1080,
        flags: amf1FlagKeyframe | (1 << 5),
      );
      expect(reassembler.pushPacket(keyPkts.first), isNotNull);

      // Skip frame 2, send delta frame 3 -> should drop and request PLI
      now += 16;
      final gapDelta = fragmentMachFrame(
        Uint8List.fromList([0, 0, 0, 1, 0x02, 0x01]),
        frameId: 3,
        ptsUs: 3000,
        width: 1920,
        height: 1080,
        flags: 1 << 5,
      );
      expect(reassembler.pushPacket(gapDelta.first), isNull);
      expect(pliReasons, contains('frame_gap'));
      expect(reassembler.awaitingKeyframe, true);
    });

    test('tolerates 42ms WAN slow-start keyframes and ignores late fragments of expired frames', () {
      var now = 1000;
      var pliCount = 0;
      final reassembler = MachFrameReassembler(
        nowMs: () => now,
        onRequestPli: (_, _) => pliCount += 1,
      );

      final keyPayload = Uint8List(160 * 1024);
      final flags = amf1FlagKeyframe | amf1FlagHasConfig | (1 << 5);
      final keyPkts = fragmentMachFrame(
        keyPayload,
        frameId: 1,
        ptsUs: 1000,
        width: 2560,
        height: 1600,
        flags: flags,
        maxPayloadBytes: 16000,
      );
      AssembledMachFrame? assembled;
      for (var i = 0; i < keyPkts.length; i++) {
        now = 1000 + i * 14; // ~140ms across 10+ fragments
        assembled = reassembler.pushPacket(keyPkts[i]);
      }
      expect(assembled, isNotNull);
      expect(pliCount, 0);

      // Expired frame late fragment must not resurrect a zombie slot
      final stalePkts = fragmentMachFrame(
        keyPayload,
        frameId: 2,
        ptsUs: 2000,
        width: 2560,
        height: 1600,
        flags: flags,
        maxPayloadBytes: 16000,
      );
      now = 2000;
      expect(reassembler.pushPacket(stalePkts[0]), isNull);
      now = 2600; // > 450ms keyframeTimeoutMs
      expect(reassembler.pushPacket(stalePkts[1]), isNull);
      expect(reassembler.droppedFrames, 1);
    });
  });
}
