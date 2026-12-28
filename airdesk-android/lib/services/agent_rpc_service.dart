import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter_webrtc/flutter_webrtc.dart';

const String agentRpcDcLabel = 'agent-rpc';
const int agentRpcProtocolVersion = 1;
const int agentRpcChunkBytes = 16384;
const int maxAgentRpcMessageBytes = 4 * 1024 * 1024;
const int maxConcurrentReassemblies = 32;
const int reassemblyTtlMs = 30000;

class AgentRpcException implements Exception {
  final String code;
  final String message;

  const AgentRpcException(this.code, this.message);

  @override
  String toString() => 'AgentRpcException($code, $message)';
}

class AgentRpcCancelToken {
  bool _cancelled = false;
  String _reason = '';
  final List<void Function(String reason)> _listeners = [];

  bool get isCancelled => _cancelled;
  String get reason => _reason;

  void addListener(void Function(String reason) fn) {
    if (_cancelled) {
      fn(_reason);
      return;
    }
    _listeners.add(fn);
  }

  void removeListener(void Function(String reason) fn) {
    _listeners.remove(fn);
  }

  void cancel([String reason = 'cancelled']) {
    if (_cancelled) return;
    _cancelled = true;
    _reason = reason;
    final copy = List<void Function(String)>.from(_listeners);
    _listeners.clear();
    for (final fn in copy) {
      try {
        fn(reason);
      } catch (_) {}
    }
  }
}

/// Abstract channel wrapper so [AgentRpcTransport] can run both over real
/// [RTCDataChannel] and in pure Dart unit tests without WebRTC platform mocks.
abstract class AgentRpcChannelAdapter {
  bool get isOpen;
  Future<void> sendText(String text);
  void setHandlers({
    required void Function() onOpen,
    required void Function() onClose,
    required void Function(String text) onMessage,
  });
  void clearHandlers();
}

class RtcDataChannelRpcAdapter implements AgentRpcChannelAdapter {
  final RTCDataChannel channel;
  bool _open = false;

  RtcDataChannelRpcAdapter(this.channel) {
    _open = channel.state == RTCDataChannelState.RTCDataChannelOpen;
  }

  @override
  bool get isOpen =>
      _open || channel.state == RTCDataChannelState.RTCDataChannelOpen;

  @override
  Future<void> sendText(String text) async {
    await channel.send(RTCDataChannelMessage(text));
  }

  @override
  void setHandlers({
    required void Function() onOpen,
    required void Function() onClose,
    required void Function(String text) onMessage,
  }) {
    channel.onDataChannelState = (RTCDataChannelState state) {
      if (state == RTCDataChannelState.RTCDataChannelOpen) {
        _open = true;
        onOpen();
      } else if (state == RTCDataChannelState.RTCDataChannelClosed ||
          state == RTCDataChannelState.RTCDataChannelClosing) {
        _open = false;
        onClose();
      }
    };
    channel.onMessage = (RTCDataChannelMessage msg) {
      if (!msg.isBinary && msg.text.isNotEmpty) {
        onMessage(msg.text);
      }
    };
  }

  @override
  void clearHandlers() {
    channel.onDataChannelState = null;
    channel.onMessage = null;
  }
}

int _jsonEncodedUtf8BytesOfCodeUnit(int code, bool isSurrogatePair) {
  if (isSurrogatePair) return 4;
  if (code == 0x22 ||
      code == 0x5c ||
      code == 0x08 ||
      code == 0x0c ||
      code == 0x0a ||
      code == 0x0d ||
      code == 0x09) {
    return 2;
  }
  if (code < 0x20) return 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return 3;
}

/// Splits [str] into chunks such that each chunk's JSON-escaped UTF-8 byte
/// length fits strictly within [maxDataBytes] without splitting UTF-16
/// surrogate pairs. Matches `splitWireSafeChunks` in desktop `agent-rpc.mjs`.
List<String> splitWireSafeChunks(String str, int maxDataBytes) {
  final budget = max(256, maxDataBytes);
  if (str.isEmpty) return const [''];
  final chunks = <String>[];
  var start = 0;
  var accBytes = 0;

  var i = 0;
  while (i < str.length) {
    final code = str.codeUnitAt(i);
    final isHighSurrogate =
        code >= 0xd800 && code <= 0xdbff && i + 1 < str.length;
    final nextCode = isHighSurrogate ? str.codeUnitAt(i + 1) : 0;
    final isSurrogatePair =
        isHighSurrogate && nextCode >= 0xdc00 && nextCode <= 0xdfff;
    final step = isSurrogatePair ? 2 : 1;
    final charBytes = _jsonEncodedUtf8BytesOfCodeUnit(code, isSurrogatePair);

    if (accBytes + charBytes > budget && i > start) {
      chunks.add(str.substring(start, i));
      start = i;
      accBytes = 0;
    }
    accBytes += charBytes;
    i += step;
  }
  if (start < str.length) {
    chunks.add(str.substring(start));
  }
  return chunks.isNotEmpty ? chunks : const [''];
}

class _ReassemblyEntry {
  final int total;
  final List<String?> parts;
  int receivedCount = 0;
  int totalBytes = 0;
  int updatedAt;

  _ReassemblyEntry({required this.total, required this.updatedAt})
      : parts = List<String?>.filled(total, null);
}

typedef AgentRpcRequestHandler = Future<dynamic> Function({
  required String reqId,
  required String tool,
  required Map<String, dynamic> args,
  required AgentRpcCancelToken cancelToken,
});

class AgentRpcTransport {
  final String role;
  final AgentRpcRequestHandler? onRequest;
  final void Function(Map<String, dynamic> msg)? onHello;
  final void Function(Map<String, dynamic> msg)? onEvent;
  final void Function(Map<String, dynamic> msg)? onError;
  final void Function(String state, String detail)? onStateChange;
  final int chunkBytes;
  final int maxMessageBytes;
  final int maxReassemblies;
  final int ttlMs;
  final int Function() nowMs;

  AgentRpcChannelAdapter? _channel;
  Future<void> _sendChain = Future<void>.value();
  final Map<String, AgentRpcCancelToken> _activeIncoming = {};
  final Map<String, _ReassemblyEntry> _reassemblies = {};
  int _reqCounter = 0;

  AgentRpcTransport({
    this.role = 'android',
    this.onRequest,
    this.onHello,
    this.onEvent,
    this.onError,
    this.onStateChange,
    this.chunkBytes = agentRpcChunkBytes,
    this.maxMessageBytes = maxAgentRpcMessageBytes,
    this.maxReassemblies = maxConcurrentReassemblies,
    this.ttlMs = reassemblyTtlMs,
    int Function()? nowMs,
  }) : nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  bool get isOpen => _channel != null && _channel!.isOpen;

  int get activeIncomingCount => _activeIncoming.length;
  int get activeReassemblyCount => _reassemblies.length;

  void attachChannel(AgentRpcChannelAdapter adapter) {
    if (_channel != null && !identical(_channel, adapter)) {
      detachChannel('replaced');
    }
    _channel = adapter;
    adapter.setHandlers(
      onOpen: () => _emitState('open', ''),
      onClose: () {
        if (identical(_channel, adapter)) {
          _channel = null;
        }
        _abortAll('agent-rpc channel closed');
        _emitState('closed', 'channel_closed');
      },
      onMessage: _handleRawText,
    );
    if (adapter.isOpen) {
      _emitState('open', '');
    }
  }

  void attachRtcChannel(RTCDataChannel dc) {
    attachChannel(RtcDataChannelRpcAdapter(dc));
  }

  void detachChannel([String reason = 'detached']) {
    final prev = _channel;
    _channel = null;
    prev?.clearHandlers();
    _abortAll(reason);
    _emitState('closed', reason);
  }

  void cancelAllIncoming([String reason = 'emergency_stop']) {
    final entries = _activeIncoming.entries.toList();
    _activeIncoming.clear();
    for (final entry in entries) {
      entry.value.cancel(reason);
    }
  }

  Future<void> sendHello(Map<String, dynamic> info) {
    return _enqueuePayloadSend({
      't': 'agent:hello',
      'protocolVersion': agentRpcProtocolVersion,
      ...info,
    });
  }

  Future<void> sendEvent(String eventName, Map<String, dynamic> data) {
    return _enqueuePayloadSend({
      't': 'agent:event',
      'event': eventName,
      'data': data,
    });
  }

  void _emitState(String state, String detail) {
    try {
      onStateChange?.call(state, detail);
    } catch (_) {}
  }

  void _abortAll(String reason) {
    cancelAllIncoming(reason);
    _reassemblies.clear();
  }

  String _nextReqId() {
    _reqCounter += 1;
    return 'mob_${nowMs().toRadixString(36)}_$_reqCounter';
  }

  void _sendProtocolError(String reqId, String code, String message) {
    final ch = _channel;
    if (ch == null || !ch.isOpen) return;
    final wire = jsonEncode({
      't': 'agent:error',
      'reqId': reqId,
      'code': code,
      'message': message,
    });
    unawaited(ch.sendText(wire).catchError((_) {}));
  }

  Future<void> _enqueuePayloadSend(Map<String, dynamic> msg) {
    final serialized = jsonEncode(msg);
    final bytes = utf8.encode(serialized).length;
    if (bytes > maxMessageBytes) {
      return Future<void>.error(
        AgentRpcException(
          'PAYLOAD_TOO_LARGE',
          'Agent RPC payload exceeds max size ($bytes > $maxMessageBytes)',
        ),
      );
    }

    Future<void> task() async {
      final ch = _channel;
      if (ch == null || !ch.isOpen) {
        throw const AgentRpcException('CHANNEL_CLOSED', 'agent-rpc channel is not open');
      }
      if (bytes <= chunkBytes) {
        await ch.sendText(serialized);
        return;
      }

      final reqId = (msg['reqId']?.toString().isNotEmpty ?? false)
          ? msg['reqId'].toString()
          : _nextReqId();
      final msgType = (msg['t'] ?? '').toString();
      final sampleEnvelope = jsonEncode({
        't': 'agent:chunk',
        'reqId': reqId,
        'msgType': msgType,
        'seq': 9999,
        'total': 9999,
        'eof': true,
        'data': '',
      });
      final envelopeBytes = utf8.encode(sampleEnvelope).length;
      final maxDataBytes = max(256, chunkBytes - envelopeBytes - 16);
      final chunks = splitWireSafeChunks(serialized, maxDataBytes);
      final total = chunks.length;

      for (var seq = 0; seq < total; seq += 1) {
        final liveCh = _channel;
        if (liveCh == null || !liveCh.isOpen) {
          throw const AgentRpcException(
            'CHANNEL_CLOSED',
            'agent-rpc channel closed during chunked send',
          );
        }
        final frame = jsonEncode({
          't': 'agent:chunk',
          'reqId': reqId,
          'msgType': msgType,
          'seq': seq,
          'total': total,
          'eof': seq == total - 1,
          'data': chunks[seq],
        });
        await liveCh.sendText(frame);
        if (seq > 0 && seq % 8 == 0) {
          // Yield briefly between bursts to avoid saturating video DataChannel.
          await Future<void>.delayed(const Duration(milliseconds: 2));
        }
      }
    }

    final next = _sendChain.then((_) => task(), onError: (_) => task());
    _sendChain = next.catchError((_) {});
    return next;
  }

  void _pruneStaleReassemblies() {
    final cutoff = nowMs() - ttlMs;
    final staleKeys = <String>[];
    for (final entry in _reassemblies.entries) {
      if (entry.value.updatedAt < cutoff) {
        staleKeys.add(entry.key);
      }
    }
    for (final k in staleKeys) {
      _reassemblies.remove(k);
    }
  }

  void _handleRawText(String raw) {
    dynamic decoded;
    try {
      decoded = jsonDecode(raw);
    } catch (_) {
      return;
    }
    if (decoded is! Map) return;
    final msg = Map<String, dynamic>.from(decoded);
    if (msg['t'] == 'agent:chunk') {
      _handleIncomingChunk(msg);
    } else {
      _handleCompleteMessage(msg);
    }
  }

  void _handleIncomingChunk(Map<String, dynamic> msg) {
    _pruneStaleReassemblies();
    final reqId = msg['reqId'] is String ? msg['reqId'] as String : '';
    final seqRaw = msg['seq'];
    final totalRaw = msg['total'];
    final data = msg['data'] is String ? msg['data'] as String : null;

    final seq = seqRaw is int ? seqRaw : -1;
    final total = totalRaw is int ? totalRaw : -1;

    if (reqId.isEmpty ||
        data == null ||
        seq < 0 ||
        total <= 0 ||
        seq >= total ||
        total > 4096) {
      if (reqId.isNotEmpty) _reassemblies.remove(reqId);
      _sendProtocolError(reqId, 'INVALID_CHUNK', 'Malformed agent:chunk frame');
      return;
    }

    var entry = _reassemblies[reqId];
    if (entry == null) {
      if (_reassemblies.length >= maxReassemblies) {
        _sendProtocolError(
          reqId,
          'TOO_MANY_CONCURRENT',
          'Too many concurrent chunked messages',
        );
        return;
      }
      entry = _ReassemblyEntry(total: total, updatedAt: nowMs());
      _reassemblies[reqId] = entry;
    }

    if (entry.total != total) {
      _reassemblies.remove(reqId);
      _sendProtocolError(
        reqId,
        'CHUNK_MISMATCH',
        'Inconsistent chunk total for reqId',
      );
      return;
    }

    final chunkSize = utf8.encode(data).length;
    if (entry.parts[seq] == null) {
      entry.totalBytes += chunkSize;
      if (entry.totalBytes > maxMessageBytes) {
        _reassemblies.remove(reqId);
        _sendProtocolError(
          reqId,
          'PAYLOAD_TOO_LARGE',
          'Reassembled payload exceeds max limit',
        );
        return;
      }
      entry.parts[seq] = data;
      entry.receivedCount += 1;
    }
    entry.updatedAt = nowMs();

    if (entry.receivedCount == entry.total) {
      _reassemblies.remove(reqId);
      final joined = entry.parts.map((p) => p ?? '').join();
      dynamic parsed;
      try {
        parsed = jsonDecode(joined);
      } catch (_) {
        _sendProtocolError(
          reqId,
          'INVALID_JSON',
          'Reassembled agent-rpc JSON is invalid',
        );
        return;
      }
      if (parsed is Map) {
        _handleCompleteMessage(Map<String, dynamic>.from(parsed));
      }
    }
  }

  void _handleCompleteMessage(Map<String, dynamic> msg) {
    final t = msg['t']?.toString() ?? '';

    if (t == 'agent:hello') {
      try {
        onHello?.call(msg);
      } catch (_) {}
      return;
    }

    if (t == 'agent:event') {
      try {
        onEvent?.call(msg);
      } catch (_) {}
      return;
    }

    if (t == 'agent:error') {
      try {
        onError?.call(msg);
      } catch (_) {}
      return;
    }

    if (t == 'agent:cancel') {
      final reqId = msg['reqId'] is String ? msg['reqId'] as String : '';
      if (reqId.isEmpty) return;
      _reassemblies.remove(reqId);
      final token = _activeIncoming[reqId];
      token?.cancel(msg['reason']?.toString() ?? 'Request cancelled by peer');
      return;
    }

    if (t == 'agent:req') {
      final reqId = msg['reqId'] is String ? msg['reqId'] as String : '';
      if (reqId.isEmpty) {
        _sendProtocolError('', 'INVALID_REQUEST', 'Missing reqId');
        return;
      }
      final handler = onRequest;
      if (handler == null) {
        unawaited(
          _enqueuePayloadSend({
            't': 'agent:res',
            'reqId': reqId,
            'ok': false,
            'error': {
              'code': 'NOT_IMPLEMENTED',
              'message': 'Android Mobile Agent handler not attached',
            },
          }).catchError((_) {}),
        );
        return;
      }

      final tool = msg['tool'] is String ? msg['tool'] as String : '';
      final rawArgs = msg['args'];
      final args = rawArgs is Map
          ? Map<String, dynamic>.from(rawArgs)
          : <String, dynamic>{};

      final cancelToken = AgentRpcCancelToken();
      _activeIncoming[reqId] = cancelToken;

      unawaited(() async {
        try {
          final result = await handler(
            reqId: reqId,
            tool: tool,
            args: args,
            cancelToken: cancelToken,
          );
          _activeIncoming.remove(reqId);
          if (cancelToken.isCancelled) {
            await _enqueuePayloadSend({
              't': 'agent:res',
              'reqId': reqId,
              'ok': false,
              'error': {
                'code': 'CANCELLED',
                'message': cancelToken.reason.isNotEmpty
                    ? cancelToken.reason
                    : 'Request cancelled',
              },
            });
            return;
          }
          await _enqueuePayloadSend({
            't': 'agent:res',
            'reqId': reqId,
            'ok': true,
            'result': result,
          });
        } on AgentRpcException catch (e) {
          _activeIncoming.remove(reqId);
          await _enqueuePayloadSend({
            't': 'agent:res',
            'reqId': reqId,
            'ok': false,
            'error': {
              'code': cancelToken.isCancelled ? 'CANCELLED' : e.code,
              'message': e.message,
            },
          }).catchError((_) {});
        } catch (e) {
          _activeIncoming.remove(reqId);
          await _enqueuePayloadSend({
            't': 'agent:res',
            'reqId': reqId,
            'ok': false,
            'error': {
              'code': cancelToken.isCancelled ? 'CANCELLED' : 'EXECUTION_FAILED',
              'message': e.toString(),
            },
          }).catchError((_) {});
        }
      }());
    }
  }
}
