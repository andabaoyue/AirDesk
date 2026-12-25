/**
 * AirDesk v0.13 Agent RPC DataChannel Transport (zero external dependencies).
 *
 * Provides:
 * - 16KB SCTP-safe chunking & backpressure drain (matching file-transfer.mjs)
 * - Multiplexed concurrent request/response tracking by `reqId`
 * - Cancellation (`agent:cancel`) wired to `AbortController`
 * - Bounded reassembly buffers (4MB / request, 32 concurrent, TTL eviction)
 * - Pure SDP/PC helpers for Headless Data-Only detection & in-place AV upgrade
 */

export const AGENT_RPC_DC_LABEL = 'agent-rpc';
export const AGENT_RPC_PROTOCOL_VERSION = 1;
export const AGENT_RPC_CHUNK_BYTES = 16384;
export const MAX_AGENT_RPC_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_CONCURRENT_REASSEMBLIES = 32;
export const REASSEMBLY_TTL_MS = 30000;
export const BUFFERED_HIGH_WATER_BYTES = 1048576;
export const BUFFERED_LOW_WATER_BYTES = 262144;

const VALID_AGENT_BRIDGE_MODES = new Set(['off', 'readonly', 'confirm', 'full']);

export function normalizeAgentBridgeMode(raw, isEphemeral = false) {
  if (isEphemeral) return 'off';
  return typeof raw === 'string' && VALID_AGENT_BRIDGE_MODES.has(raw) ? raw : 'off';
}

/**
 * Returns true if an SDP string declares a video media section (`m=video ...`).
 * Data-only offers only contain `m=application` and return false.
 */
export function hasVideoMediaInSdp(sdp) {
  if (typeof sdp !== 'string' || !sdp) return false;
  return /^m=video\s+\d+/m.test(sdp);
}

/**
 * Returns true if an SDP string declares at least one active video media section
 * (port > 0 and not marked `a=inactive`). Unlike `hasVideoMediaInSdp`, this correctly
 * returns false after Unified Plan downgrades an existing video transceiver to `inactive`.
 */
export function hasActiveVideoMediaInSdp(sdp) {
  if (typeof sdp !== 'string' || !sdp) return false;
  const sections = sdp.split(/(?=^m=)/m);
  for (const sec of sections) {
    const match = /^m=video\s+(\d+)/m.exec(sec);
    if (!match) continue;
    const port = Number(match[1]);
    if (!Number.isFinite(port) || port <= 0) continue;
    if (/^a=inactive(?:\r?$|\s)/m.test(sec)) continue;
    return true;
  }
  return false;
}

/**
 * Returns true when an existing RTCPeerConnection can accept an in-place
 * renegotiation offer (e.g. `data_only -> av` upgrade) without tearing down
 * active DataChannels such as `agent-rpc`.
 */
export function canRenegotiateInPlace(peer) {
  if (!peer) return false;
  if (peer.signalingState !== 'stable') return false;
  const conn = peer.connectionState;
  if (conn === 'closed' || conn === 'failed') return false;
  return true;
}

function byteLengthUtf8(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.byteLength(str, 'utf8');
  }
  return str.length * 3;
}

function jsonEncodedUtf8BytesOfCodeUnit(code, isSurrogatePair) {
  if (isSurrogatePair) return 4;
  if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
    return 2; // \", \\, \b, \f, \n, \r, \t
  }
  if (code < 0x20) return 6; // \u00XX
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return 3; // BMP CJK / symbols
}

/**
 * Splits `str` into chunks such that each chunk's JSON-escaped UTF-8 byte length
 * (inside `{ t: 'agent:chunk', ..., data: chunk }`) fits strictly within `maxDataBytes`,
 * without splitting UTF-16 surrogate pairs.
 */
export function splitWireSafeChunks(str, maxDataBytes) {
  const budget = Math.max(256, Math.floor(Number(maxDataBytes) || AGENT_RPC_CHUNK_BYTES));
  if (!str) return [''];
  const chunks = [];
  let start = 0;
  let accBytes = 0;

  for (let i = 0; i < str.length; ) {
    const code = str.charCodeAt(i);
    const isHighSurrogate = code >= 0xd800 && code <= 0xdbff && i + 1 < str.length;
    const nextCode = isHighSurrogate ? str.charCodeAt(i + 1) : 0;
    const isSurrogatePair = isHighSurrogate && nextCode >= 0xdc00 && nextCode <= 0xdfff;
    const step = isSurrogatePair ? 2 : 1;
    const charBytes = jsonEncodedUtf8BytesOfCodeUnit(code, isSurrogatePair);

    if (accBytes + charBytes > budget && i > start) {
      chunks.push(str.slice(start, i));
      start = i;
      accBytes = 0;
    }
    accBytes += charBytes;
    i += step;
  }
  if (start < str.length) {
    chunks.push(str.slice(start));
  }
  return chunks.length > 0 ? chunks : [''];
}

function generateReqId() {
  return 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

async function waitChannelDrain(dc) {
  if (!dc || dc.readyState !== 'open') return;
  if (typeof dc.bufferedAmount !== 'number' || dc.bufferedAmount <= BUFFERED_HIGH_WATER_BYTES) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (dc) {
        try {
          dc.onbufferedamountlow = null;
        } catch {}
      }
      clearInterval(poll);
      resolve();
    };
    try {
      dc.onbufferedamountlow = () => {
        if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= BUFFERED_LOW_WATER_BYTES) {
          finish();
        }
      };
    } catch {}
    const poll = setInterval(() => {
      if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= BUFFERED_LOW_WATER_BYTES) {
        finish();
      }
    }, 20);
  });
}

export function createAgentRpcTransport({
  role = 'viewer',
  onRequest = null,
  onEvent = null,
  onHello = null,
  onError = null,
  onStateChange = null,
  chunkBytes = AGENT_RPC_CHUNK_BYTES,
  maxMessageBytes = MAX_AGENT_RPC_MESSAGE_BYTES,
  maxConcurrentReassemblies = MAX_CONCURRENT_REASSEMBLIES,
  reassemblyTtlMs = REASSEMBLY_TTL_MS,
  now = () => Date.now(),
} = {}) {
  let dc = null;
  let sendChain = Promise.resolve();
  const pendingOutgoing = new Map(); // reqId -> { resolve, reject, timer, signal, onAbort }
  const activeIncomingHandlers = new Map(); // reqId -> AbortController
  const reassemblies = new Map(); // reqId -> { msgType, total, parts, receivedCount, totalBytes, updatedAt }

  function emitState(state, detail = '') {
    if (typeof onStateChange === 'function') {
      try {
        onStateChange({ state, detail, role });
      } catch {}
    }
  }

  function sendRaw(obj) {
    if (!dc || dc.readyState !== 'open') {
      return false;
    }
    try {
      dc.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  function sendProtocolError(reqId, code, message) {
    sendRaw({
      t: 'agent:error',
      reqId: reqId || '',
      code: String(code || 'PROTOCOL_ERROR'),
      message: String(message || 'Agent RPC error'),
    });
  }

  function pruneStaleReassemblies() {
    const cutoff = now() - reassemblyTtlMs;
    for (const [reqId, entry] of reassemblies.entries()) {
      if (entry.updatedAt < cutoff) {
        reassemblies.delete(reqId);
      }
    }
  }

  function enqueuePayloadSend(msg) {
    const serialized = JSON.stringify(msg);
    const bytes = byteLengthUtf8(serialized);
    if (bytes > maxMessageBytes) {
      return Promise.reject(
        new Error(`Agent RPC payload exceeds max size (${bytes} > ${maxMessageBytes})`)
      );
    }

    const task = async () => {
      if (!dc || dc.readyState !== 'open') {
        throw new Error('agent-rpc channel is not open');
      }
      if (bytes <= chunkBytes) {
        await waitChannelDrain(dc);
        if (!dc || dc.readyState !== 'open') {
          throw new Error('agent-rpc channel closed before send');
        }
        dc.send(serialized);
        return;
      }

      // Split into SCTP-safe chunk frames guaranteeing wire UTF-8 bytes <= chunkBytes
      const reqId = String(msg.reqId || generateReqId());
      const sampleEnvelopeBytes = byteLengthUtf8(
        JSON.stringify({
          t: 'agent:chunk',
          reqId,
          msgType: msg.t,
          seq: 9999,
          total: 9999,
          eof: true,
          data: '',
        })
      );
      const maxDataBytes = Math.max(256, chunkBytes - sampleEnvelopeBytes - 16);
      const chunks = splitWireSafeChunks(serialized, maxDataBytes);
      const total = chunks.length;
      for (let seq = 0; seq < total; seq += 1) {
        await waitChannelDrain(dc);
        if (!dc || dc.readyState !== 'open') {
          throw new Error('agent-rpc channel closed during chunked send');
        }
        dc.send(
          JSON.stringify({
            t: 'agent:chunk',
            reqId,
            msgType: msg.t,
            seq,
            total,
            eof: seq === total - 1,
            data: chunks[seq],
          })
        );
      }
    };

    const next = sendChain.then(task, task);
    sendChain = next.catch(() => {});
    return next;
  }

  function handleIncomingCompleteMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const t = msg.t;

    if (t === 'agent:hello') {
      if (typeof onHello === 'function') {
        try {
          onHello(msg);
        } catch {}
      }
      return;
    }

    if (t === 'agent:event') {
      if (typeof onEvent === 'function') {
        try {
          onEvent(msg);
        } catch {}
      }
      return;
    }

    if (t === 'agent:cancel') {
      const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
      if (!reqId) return;
      reassemblies.delete(reqId);
      const controller = activeIncomingHandlers.get(reqId);
      if (controller) {
        try {
          controller.abort(new Error(msg.reason || 'Request cancelled by peer'));
        } catch {}
      }
      return;
    }

    if (t === 'agent:error') {
      const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
      if (reqId && pendingOutgoing.has(reqId)) {
        const waiter = pendingOutgoing.get(reqId);
        pendingOutgoing.delete(reqId);
        cleanupWaiter(waiter);
        const err = new Error(msg.message || 'Agent RPC error');
        err.code = msg.code || 'AGENT_RPC_ERROR';
        waiter.reject(err);
      }
      if (typeof onError === 'function') {
        try {
          onError(msg);
        } catch {}
      }
      return;
    }

    if (t === 'agent:res') {
      const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
      if (!reqId || !pendingOutgoing.has(reqId)) return;
      const waiter = pendingOutgoing.get(reqId);
      pendingOutgoing.delete(reqId);
      cleanupWaiter(waiter);
      if (msg.ok) {
        waiter.resolve(msg.result);
      } else {
        const err = new Error(
          (msg.error && msg.error.message) || msg.message || 'Agent RPC request failed'
        );
        err.code = (msg.error && msg.error.code) || 'AGENT_EXEC_ERROR';
        waiter.reject(err);
      }
      return;
    }

    if (t === 'agent:req') {
      const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
      if (!reqId) {
        sendProtocolError('', 'INVALID_REQUEST', 'Missing reqId');
        return;
      }
      if (typeof onRequest !== 'function') {
        enqueuePayloadSend({
          t: 'agent:res',
          reqId,
          ok: false,
          error: { code: 'NOT_IMPLEMENTED', message: 'Agent RPC handler not attached' },
        }).catch(() => {});
        return;
      }

      const controller = new AbortController();
      activeIncomingHandlers.set(reqId, controller);
      Promise.resolve()
        .then(() =>
          onRequest({
            reqId,
            tool: typeof msg.tool === 'string' ? msg.tool : '',
            args: msg.args && typeof msg.args === 'object' ? msg.args : {},
            signal: controller.signal,
          })
        )
        .then((result) => {
          activeIncomingHandlers.delete(reqId);
          if (controller.signal.aborted) {
            return enqueuePayloadSend({
              t: 'agent:res',
              reqId,
              ok: false,
              error: { code: 'CANCELLED', message: 'Request cancelled' },
            });
          }
          return enqueuePayloadSend({
            t: 'agent:res',
            reqId,
            ok: true,
            result: result === undefined ? null : result,
          });
        })
        .catch((err) => {
          activeIncomingHandlers.delete(reqId);
          const code =
            controller.signal.aborted
              ? 'CANCELLED'
              : (err && err.code) || 'EXECUTION_FAILED';
          return enqueuePayloadSend({
            t: 'agent:res',
            reqId,
            ok: false,
            error: {
              code: String(code),
              message: (err && err.message) || String(err || 'Execution failed'),
            },
          });
        })
        .catch(() => {});
    }
  }

  function handleIncomingChunk(msg) {
    pruneStaleReassemblies();
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
    const seq = Number(msg.seq);
    const total = Number(msg.total);
    const data = typeof msg.data === 'string' ? msg.data : null;

    if (
      !reqId ||
      data === null ||
      !Number.isInteger(seq) ||
      !Number.isInteger(total) ||
      seq < 0 ||
      total <= 0 ||
      seq >= total ||
      total > 4096
    ) {
      if (reqId) reassemblies.delete(reqId);
      sendProtocolError(reqId, 'INVALID_CHUNK', 'Malformed agent:chunk frame');
      return;
    }

    let entry = reassemblies.get(reqId);
    if (!entry) {
      if (reassemblies.size >= maxConcurrentReassemblies) {
        sendProtocolError(reqId, 'TOO_MANY_CONCURRENT', 'Too many concurrent chunked messages');
        return;
      }
      entry = {
        msgType: typeof msg.msgType === 'string' ? msg.msgType : '',
        total,
        parts: new Array(total),
        receivedCount: 0,
        totalBytes: 0,
        updatedAt: now(),
      };
      reassemblies.set(reqId, entry);
    }

    if (entry.total !== total) {
      reassemblies.delete(reqId);
      sendProtocolError(reqId, 'CHUNK_MISMATCH', 'Inconsistent chunk total for reqId');
      return;
    }

    const chunkSize = byteLengthUtf8(data);
    if (entry.parts[seq] === undefined) {
      entry.totalBytes += chunkSize;
      if (entry.totalBytes > maxMessageBytes) {
        reassemblies.delete(reqId);
        sendProtocolError(reqId, 'PAYLOAD_TOO_LARGE', 'Reassembled payload exceeds max limit');
        return;
      }
      entry.parts[seq] = data;
      entry.receivedCount += 1;
    }
    entry.updatedAt = now();

    if (entry.receivedCount === entry.total) {
      reassemblies.delete(reqId);
      const joined = entry.parts.join('');
      let parsed;
      try {
        parsed = JSON.parse(joined);
      } catch {
        sendProtocolError(reqId, 'INVALID_JSON', 'Reassembled agent-rpc JSON is invalid');
        return;
      }
      handleIncomingCompleteMessage(parsed);
    }
  }

  function cleanupWaiter(waiter) {
    if (!waiter) return;
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal && waiter.onAbort) {
      try {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      } catch {}
    }
  }

  function rejectAllPending(reason) {
    const err = new Error(reason || 'agent-rpc disconnected');
    err.code = 'CHANNEL_CLOSED';
    for (const [reqId, waiter] of pendingOutgoing.entries()) {
      pendingOutgoing.delete(reqId);
      cleanupWaiter(waiter);
      waiter.reject(err);
    }
    for (const [reqId, controller] of activeIncomingHandlers.entries()) {
      activeIncomingHandlers.delete(reqId);
      try {
        controller.abort(err);
      } catch {}
    }
    reassemblies.clear();
  }

  function attachChannel(channel) {
    if (dc && dc !== channel) {
      detachChannel('replaced');
    }
    dc = channel;
    if (!dc) return;
    try {
      dc.bufferedAmountLowThreshold = BUFFERED_LOW_WATER_BYTES;
    } catch {}

    dc.onopen = () => {
      emitState('open');
    };
    dc.onclose = () => {
      if (dc === channel) {
        dc = null;
      }
      rejectAllPending('agent-rpc channel closed');
      emitState('closed');
    };
    dc.onerror = () => {
      emitState('error');
    };
    dc.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'agent:chunk') {
        handleIncomingChunk(msg);
      } else {
        handleIncomingCompleteMessage(msg);
      }
    };

    if (dc.readyState === 'open') {
      emitState('open');
    }
  }

  function detachChannel(reason = 'detached') {
    const prev = dc;
    dc = null;
    if (prev) {
      try {
        prev.onopen = null;
        prev.onclose = null;
        prev.onerror = null;
        prev.onmessage = null;
      } catch {}
    }
    rejectAllPending(reason);
    emitState('closed', reason);
  }

  function sendHello(info = {}) {
    return enqueuePayloadSend({
      t: 'agent:hello',
      protocolVersion: AGENT_RPC_PROTOCOL_VERSION,
      ...info,
    });
  }

  function sendEvent(eventName, data = {}) {
    return enqueuePayloadSend({
      t: 'agent:event',
      event: String(eventName || ''),
      data,
    });
  }

  function cancelRequest(reqId, reason = 'cancelled') {
    const id = String(reqId || '');
    if (!id) return false;
    if (pendingOutgoing.has(id)) {
      const waiter = pendingOutgoing.get(id);
      pendingOutgoing.delete(id);
      cleanupWaiter(waiter);
      const err = new Error(reason);
      err.code = 'CANCELLED';
      waiter.reject(err);
    }
    return sendRaw({ t: 'agent:cancel', reqId: id, reason: String(reason) });
  }

  function sendRequest(tool, args = {}, { reqId = '', timeoutMs = 35000, signal = null } = {}) {
    if (!dc || dc.readyState !== 'open') {
      return Promise.reject(Object.assign(new Error('agent-rpc channel is not open'), { code: 'CHANNEL_NOT_OPEN' }));
    }
    const id = reqId || generateReqId();
    if (signal && signal.aborted) {
      return Promise.reject(Object.assign(new Error('Request aborted'), { code: 'CANCELLED' }));
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null, signal, onAbort: null };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (pendingOutgoing.has(id)) {
            pendingOutgoing.delete(id);
            cleanupWaiter(waiter);
            sendRaw({ t: 'agent:cancel', reqId: id, reason: 'timeout' });
            const err = new Error(`Agent RPC request timed out after ${timeoutMs}ms`);
            err.code = 'TIMEOUT';
            reject(err);
          }
        }, timeoutMs);
      }
      if (signal) {
        waiter.onAbort = () => {
          cancelRequest(id, 'aborted');
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      pendingOutgoing.set(id, waiter);

      enqueuePayloadSend({
        t: 'agent:req',
        reqId: id,
        tool: String(tool || ''),
        args: args && typeof args === 'object' ? args : {},
      }).catch((err) => {
        if (pendingOutgoing.has(id)) {
          pendingOutgoing.delete(id);
          cleanupWaiter(waiter);
          reject(err);
        }
      });
    });
  }

  return {
    attachChannel,
    detachChannel,
    sendHello,
    sendEvent,
    sendRequest,
    cancelRequest,
    isOpen: () => Boolean(dc && dc.readyState === 'open'),
    getChannel: () => dc,
    getStats: () => ({
      pendingOutgoing: pendingOutgoing.size,
      activeIncoming: activeIncomingHandlers.size,
      activeReassemblies: reassemblies.size,
    }),
  };
}
