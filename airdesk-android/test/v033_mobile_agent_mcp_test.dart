import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:airdesk_app/services/agent_rpc_service.dart';
import 'package:airdesk_app/services/mobile_agent_executor.dart';

class _MockRpcChannel implements AgentRpcChannelAdapter {
  bool _open = true;
  final List<String> sentFrames = [];
  void Function()? _onOpen;
  void Function()? _onClose;
  void Function(String)? _onMessage;

  @override
  bool get isOpen => _open;

  @override
  Future<void> sendText(String text) async {
    if (!_open) throw StateError('closed');
    sentFrames.add(text);
  }

  @override
  void setHandlers({
    required void Function() onOpen,
    required void Function() onClose,
    required void Function(String text) onMessage,
  }) {
    _onOpen = onOpen;
    _onClose = onClose;
    _onMessage = onMessage;
  }

  @override
  void clearHandlers() {
    _onOpen = null;
    _onClose = null;
    _onMessage = null;
  }

  void deliverIncoming(String raw) {
    _onMessage?.call(raw);
  }

  void triggerOpen() => _onOpen?.call();

  void close() {
    _open = false;
    _onClose?.call();
  }
}

class _MockPlatformAdapter implements MobileAgentPlatformAdapter {
  MobileAgentTiers mockTiers = const MobileAgentTiers(
    appSandbox: true,
    accessibility: true,
    screenCapture: true,
  );
  final List<String> executedTools = [];
  final List<String> shownPrompts = [];
  final List<String> dismissedPrompts = [];
  bool fgsActive = false;

  @override
  Future<MobileAgentTiers> queryTiers() async => mockTiers;

  @override
  Future<Map<String, dynamic>> executeNativeTool(
    String tool,
    Map<String, dynamic> args,
  ) async {
    executedTools.add(tool);
    if (tool == 'mobile_info') {
      return {'ok': true, 'model': 'Xiaomi 13', 'androidVersion': '15'};
    }
    return {'ok': true, 'tool': tool, 'echoArgs': args};
  }

  @override
  Future<void> setForegroundServiceActive(
    bool active, {
    String statusText = '',
  }) async {
    fgsActive = active;
  }

  @override
  Future<void> showBackgroundConfirmPrompt(
    MobileAgentApprovalRequest req,
  ) async {
    shownPrompts.add(req.confirmId);
  }

  @override
  Future<void> dismissBackgroundConfirmPrompt(String confirmId) async {
    dismissedPrompts.add(confirmId);
  }

  @override
  Future<void> updateFloatingPill({
    required bool visible,
    required String statusText,
    required bool paused,
  }) async {}
}

void main() {
  group('v0.33.0 AgentRpcTransport', () {
    test('splitWireSafeChunks respects byte budget without splitting UTF-16 surrogates', () {
      final sample = '你好世界🚀AirDesk"quoted"\n' * 400;
      final chunks = splitWireSafeChunks(sample, 512);
      expect(chunks.length, greaterThan(1));
      expect(chunks.join(), equals(sample));
      for (final c in chunks) {
        final encoded = jsonEncode(c);
        // Strip surrounding quotes; inner JSON-escaped UTF-8 bytes must fit budget.
        final inner = encoded.substring(1, encoded.length - 1);
        expect(utf8.encode(inner).length, lessThanOrEqualTo(512));
      }
    });

    test('handles chunked incoming agent:req and emits chunked large agent:res', () async {
      final ch = _MockRpcChannel();
      final largePayload = 'X' * 40000;
      final transport = AgentRpcTransport(
        role: 'android',
        onRequest: ({
          required String reqId,
          required String tool,
          required Map<String, dynamic> args,
          required AgentRpcCancelToken cancelToken,
        }) async {
          return {'tool': tool, 'echoLen': (args['blob'] as String).length, 'big': largePayload};
        },
      );
      transport.attachChannel(ch);

      final fullReq = jsonEncode({
        't': 'agent:req',
        'reqId': 'req_chunk_1',
        'tool': 'mobile_write_file',
        'args': {'path': 'demo.txt', 'blob': 'A' * 20000},
      });
      final reqParts = splitWireSafeChunks(fullReq, 4096);
      for (var i = 0; i < reqParts.length; i++) {
        ch.deliverIncoming(jsonEncode({
          't': 'agent:chunk',
          'reqId': 'req_chunk_1',
          'msgType': 'agent:req',
          'seq': i,
          'total': reqParts.length,
          'eof': i == reqParts.length - 1,
          'data': reqParts[i],
        }));
      }

      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(ch.sentFrames.length, greaterThan(1));
      final reassembled = StringBuffer();
      for (final raw in ch.sentFrames) {
        final frame = jsonDecode(raw) as Map<String, dynamic>;
        expect(frame['t'], equals('agent:chunk'));
        expect(utf8.encode(raw).length, lessThanOrEqualTo(agentRpcChunkBytes));
        reassembled.write(frame['data']);
      }
      final response = jsonDecode(reassembled.toString()) as Map<String, dynamic>;
      expect(response['t'], equals('agent:res'));
      expect(response['ok'], isTrue);
      expect(response['result']['echoLen'], equals(20000));
      expect((response['result']['big'] as String).length, equals(40000));
    });
  });

  group('v0.33.0 MobileAgentExecutor guardrails', () {
    test('defaults to off and locks off on ephemeral sessions', () async {
      final platform = _MockPlatformAdapter();
      final exec = MobileAgentExecutor(platform: platform);
      expect(exec.effectiveMode, equals(MobileAgentBridgeMode.off));

      await exec.setConfiguredMode(MobileAgentBridgeMode.full);
      exec.setSessionContext(connected: true, isEphemeral: true);
      expect(exec.effectiveMode, equals(MobileAgentBridgeMode.off));

      await expectLater(
        () => exec.executeTool(
          reqId: 'r1',
          tool: 'mobile_info',
          args: const {},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'MOBILE_AGENT_DISABLED')),
      );
      exec.dispose();
    });

    test('readonly mode allows info/read but blocks write/tap', () async {
      final platform = _MockPlatformAdapter();
      final exec = MobileAgentExecutor(platform: platform);
      await exec.setConfiguredMode(MobileAgentBridgeMode.readonly);
      exec.setSessionContext(connected: true, isEphemeral: false);

      final info = await exec.executeTool(
        reqId: 'r2',
        tool: 'mobile_info',
        args: const {},
        cancelToken: AgentRpcCancelToken(),
      );
      expect(info['bridgeMode'], equals('readonly'));

      await expectLater(
        () => exec.executeTool(
          reqId: 'r3',
          tool: 'mobile_tap',
          args: const {'x': 0.5, 'y': 0.5},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'PERMISSION_DENIED')),
      );
      exec.dispose();
    });

    test('confirm mode prompts and honors allow/deny & blocks path traversal / bad URL', () async {
      final platform = _MockPlatformAdapter();
      final exec = MobileAgentExecutor(platform: platform, confirmTimeoutMs: 5000);
      await exec.setConfiguredMode(MobileAgentBridgeMode.confirm);
      exec.setSessionContext(connected: true, isEphemeral: false);

      // Path traversal must fail BEFORE prompting user
      await expectLater(
        () => exec.executeTool(
          reqId: 'r4',
          tool: 'mobile_write_file',
          args: const {'path': '../evil.txt', 'content': 'x'},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'INVALID_PATH')),
      );
      expect(platform.shownPrompts, isEmpty);

      // Dangerous URL scheme must fail BEFORE prompting user
      await expectLater(
        () => exec.executeTool(
          reqId: 'r5',
          tool: 'mobile_open_url',
          args: const {'url': 'javascript:alert(1)'},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'INVALID_ARGS')),
      );

      // Valid interactive call opens prompt and proceeds when approved
      final pendingFuture = exec.executeTool(
        reqId: 'r6',
        tool: 'mobile_tap',
        args: const {'x': 0.4, 'y': 0.6},
        cancelToken: AgentRpcCancelToken(),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(exec.currentApproval, isNotNull);
      final cid = exec.currentApproval!.confirmId;
      exec.resolveApproval(cid, true);
      final res = await pendingFuture;
      expect(res['ok'], isTrue);
      expect(platform.executedTools, contains('mobile_tap'));

      // Emergency stop cancels pending approval and pauses execution
      final deniedFuture = exec.executeTool(
        reqId: 'r7',
        tool: 'mobile_tap',
        args: const {'x': 0.2, 'y': 0.3},
        cancelToken: AgentRpcCancelToken(),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      exec.triggerEmergencyStop(reason: 'test_estop');
      await expectLater(
        () => deniedFuture,
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'CONFIRM_DENIED')),
      );
      expect(exec.paused, isTrue);
      exec.dispose();
    });

    test('sensitive launch packages reject before prompting & concurrent approvals serialize FIFO', () async {
      final platform = _MockPlatformAdapter();
      final exec = MobileAgentExecutor(platform: platform, confirmTimeoutMs: 5000);
      await exec.setConfiguredMode(MobileAgentBridgeMode.confirm);
      exec.setSessionContext(connected: true, isEphemeral: false);

      // Sensitive package must fail BEFORE showing any confirm prompt
      await expectLater(
        () => exec.executeTool(
          reqId: 's1',
          tool: 'mobile_launch_app',
          args: const {'packageName': 'com.android.permissioncontroller'},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'ERR_SENSITIVE_WINDOW_BLOCKED')),
      );
      expect(platform.shownPrompts, isEmpty);

      // Two concurrent confirm requests must serialize (only 1 prompt shown at a time)
      final f1 = exec.executeTool(
        reqId: 'q1',
        tool: 'mobile_tap',
        args: const {'x': 0.2, 'y': 0.2},
        cancelToken: AgentRpcCancelToken(),
      );
      final f2 = exec.executeTool(
        reqId: 'q2',
        tool: 'mobile_tap',
        args: const {'x': 0.8, 'y': 0.8},
        cancelToken: AgentRpcCancelToken(),
      );

      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(platform.shownPrompts.length, equals(1));
      expect(exec.shouldPauseOnExternalInteraction, isFalse);
      final firstId = exec.currentApproval!.confirmId;
      exec.resolveApproval(firstId, true);

      final r1 = await f1;
      expect(r1['ok'], isTrue);
      // Immediately after approval, cooldown prevents accidental auto-pause
      expect(exec.shouldPauseOnExternalInteraction, isFalse);

      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(platform.shownPrompts.length, equals(2));
      final secondId = exec.currentApproval!.confirmId;
      expect(secondId, isNot(equals(firstId)));
      exec.resolveApproval(secondId, false);
      await expectLater(
        () => f2,
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'CONFIRM_DENIED')),
      );
      exec.dispose();
    });

    test('P0-2 & P1-3 & P1-6: write slot holds across native execution, readonly downgrade cancels approvals, invalid mode fails pre-prompt', () async {
      final slowExecCompleter = Completer<Map<String, dynamic>>();
      final platform = _SlowTapMockPlatformAdapter(slowExecCompleter.future);
      final exec = MobileAgentExecutor(platform: platform, confirmTimeoutMs: 5000);
      await exec.setConfiguredMode(MobileAgentBridgeMode.confirm);
      exec.setSessionContext(connected: true, isEphemeral: false);

      // P1-6: invalid write mode must fail BEFORE prompting
      await expectLater(
        () => exec.executeTool(
          reqId: 'inv_mode',
          tool: 'mobile_write_file',
          args: const {'path': 'a.txt', 'content': 'x', 'mode': 'append'},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'INVALID_ARGS')),
      );
      expect(platform.shownPrompts, isEmpty);

      // P1-2: AirDesk self-launch & authenticators must fail BEFORE prompting
      for (final pkg in const [
        'dev.airdesk.airdesk_app',
        'com.google.android.apps.authenticator2',
        'com.microsoft.authenticator',
      ]) {
        await expectLater(
          () => exec.executeTool(
            reqId: 'sens_$pkg',
            tool: 'mobile_launch_app',
            args: {'packageName': pkg},
            cancelToken: AgentRpcCancelToken(),
          ),
          throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'ERR_SENSITIVE_WINDOW_BLOCKED')),
        );
      }
      expect(platform.shownPrompts, isEmpty);

      // P0-2: Start two concurrent confirm taps; approving #1 must NOT show #2's
      // approval prompt until #1 finishes executeNativeTool!
      final f1 = exec.executeTool(
        reqId: 'p0_1',
        tool: 'mobile_tap',
        args: const {'x': 0.5, 'y': 0.5},
        cancelToken: AgentRpcCancelToken(),
      );
      final f2 = exec.executeTool(
        reqId: 'p0_2',
        tool: 'mobile_write_file',
        args: const {'path': 'b.txt', 'content': 'ok'},
        cancelToken: AgentRpcCancelToken(),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(platform.shownPrompts.length, equals(1));
      exec.resolveApproval(exec.currentApproval!.confirmId, true);

      // #1 is now inside executeNativeTool (still pending); #2 MUST NOT have shown yet!
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(platform.shownPrompts.length, equals(1));
      expect(exec.currentApproval, isNull);

      // Now finish #1's native execution -> #2's prompt may appear
      slowExecCompleter.complete({'ok': true});
      await f1;
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(platform.shownPrompts.length, equals(2));
      expect(exec.currentApproval, isNotNull);

      // P1-3: Downgrading confirm -> readonly immediately cancels #2's pending approval
      final f2Expect = expectLater(
        f2,
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'CONFIRM_DENIED')),
      );
      await exec.setConfiguredMode(MobileAgentBridgeMode.readonly);
      await f2Expect;

      // P1-3 & Re-audit #6: Ephemeral session refuses ALL persistent config writes
      exec.setSessionContext(connected: true, isEphemeral: true);
      await exec.setConfiguredMode(MobileAgentBridgeMode.full);
      await exec.setConfiguredMode(MobileAgentBridgeMode.off);
      await exec.setAutoDowngradeFull(false);
      expect(exec.configuredMode, equals(MobileAgentBridgeMode.readonly));
      expect(exec.autoDowngradeFull, isTrue);
      expect(exec.effectiveMode, equals(MobileAgentBridgeMode.off));

      // Re-audit P2: mobile_notify requires write permission (blocked in readonly) and redacted approval details
      exec.setSessionContext(connected: true, isEphemeral: false);
      await expectLater(
        () => exec.executeTool(
          reqId: 'notify_ro',
          tool: 'mobile_notify',
          args: const {'title': 'T', 'body': 'B'},
          cancelToken: AgentRpcCancelToken(),
        ),
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'PERMISSION_DENIED')),
      );

      await exec.setConfiguredMode(MobileAgentBridgeMode.confirm);
      final secretFuture = exec.executeTool(
        reqId: 'redact_1',
        tool: 'mobile_clipboard_set',
        args: const {'text': 'SUPER_SECRET_TOKEN_999'},
        cancelToken: AgentRpcCancelToken(),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(exec.currentApproval, isNotNull);
      expect(exec.currentApproval!.detail.contains('SUPER_SECRET_TOKEN_999'), isFalse);
      final secretExpect = expectLater(
        secretFuture,
        throwsA(isA<AgentRpcException>().having((e) => e.code, 'code', 'CONFIRM_DENIED')),
      );
      exec.resolveApproval(exec.currentApproval!.confirmId, false);
      await secretExpect;

      exec.dispose();
    });
  });
}

class _SlowTapMockPlatformAdapter extends _MockPlatformAdapter {
  final Future<Map<String, dynamic>> tapFuture;
  _SlowTapMockPlatformAdapter(this.tapFuture);

  @override
  Future<Map<String, dynamic>> executeNativeTool(
    String tool,
    Map<String, dynamic> args,
  ) {
    if (tool == 'mobile_tap') {
      executedTools.add(tool);
      return tapFuture;
    }
    return super.executeNativeTool(tool, args);
  }
}
