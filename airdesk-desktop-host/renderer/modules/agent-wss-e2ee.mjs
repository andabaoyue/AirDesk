/**
 * AirDesk v0.15 E2EE WSS Fallback Adapter for `agent-rpc` (zero external dependencies).
 *
 * Security design:
 * - Ephemeral ECDH (P-256) key exchange per session via `agent:e2ee_init`
 * - HKDF-SHA256 directional key derivation (`host->viewer` and `viewer->host`)
 * - AES-256-GCM authenticated encryption with per-frame monotonic `seq` + 12-byte IV
 * - AAD binds `hostId | direction | seq`
 * - Strict anti-replay (`seq > lastRecvSeq`, updated only after GCM auth tag verifies)
 * - Relay server only blind-forwards ciphertext frames; zero plaintext visibility
 *
 * Exposes a virtual `RTCDataChannel`-compatible wrapper so `createAgentRpcTransport`
 * works transparently without rewriting chunking, multiplexing, or cancellation.
 */

export const MAX_E2EE_FRAME_CT_B64_CHARS = 96 * 1024;
export const MAX_E2EE_PLAINTEXT_BYTES = 70 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle || typeof c.getRandomValues !== 'function') {
    throw new Error('WebCrypto (crypto.subtle) is unavailable in this environment');
  }
  return c;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  if (typeof b64 !== 'string' || !b64) {
    throw new Error('Invalid base64 input');
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function isValidP256Jwk(jwk) {
  return Boolean(
    jwk &&
      typeof jwk === 'object' &&
      jwk.kty === 'EC' &&
      jwk.crv === 'P-256' &&
      typeof jwk.x === 'string' &&
      jwk.x.length >= 32 &&
      typeof jwk.y === 'string' &&
      jwk.y.length >= 32
  );
}

function buildIv(prefix4, seq) {
  const iv = new Uint8Array(12);
  iv.set(prefix4, 0);
  const view = new DataView(iv.buffer);
  const high = Math.floor(seq / 0x100000000);
  const low = seq >>> 0;
  view.setUint32(4, high, false);
  view.setUint32(8, low, false);
  return iv;
}

function buildAad(hostId, direction, seq) {
  return textEncoder.encode(`${String(hostId || '')}|${direction}|${seq}`);
}

function constantTimeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function computeHandshakeAuthTag(sessionToken, hostId, senderRole, pubKeyJwk, saltB64) {
  const c = getCrypto();
  const key = await c.subtle.importKey(
    'raw',
    textEncoder.encode(sessionToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const transcript = `airdesk-e2ee-auth-v1|${String(hostId || '')}|${senderRole}|${pubKeyJwk.x}|${pubKeyJwk.y}|${saltB64}`;
  const sig = await c.subtle.sign('HMAC', key, textEncoder.encode(transcript));
  return new Uint8Array(sig);
}

export function createAgentWssE2eeChannel({
  role = 'viewer',
  hostId = '',
  sessionToken = '',
  requireAuth = null,
  sendSignaling = null,
  onError = null,
} = {}) {
  const normalizedRole = role === 'host' ? 'host' : 'viewer';
  const peerRole = normalizedRole === 'host' ? 'viewer' : 'host';
  const sendDirection = normalizedRole === 'host' ? 'host->viewer' : 'viewer->host';
  const recvDirection = normalizedRole === 'host' ? 'viewer->host' : 'host->viewer';
  const normalizedSessionToken = typeof sessionToken === 'string' ? sessionToken.trim() : '';
  const strictAuth = typeof requireAuth === 'boolean' ? requireAuth : Boolean(normalizedSessionToken);

  let keyPair = null;
  let localPubJwk = null;
  let localSaltB64 = '';
  let localSaltBytes = null;
  let ivPrefix = null;
  let sendKey = null;
  let recvKey = null;
  let sendSeq = 0;
  let lastRecvSeq = 0;
  let readyState = 'connecting';
  let bufferedAmount = 0;
  let bufferedAmountLowThreshold = 262144;
  let sendChain = Promise.resolve();
  let recvChain = Promise.resolve();
  let initPromise = null;
  let destroyed = false;

  const listeners = {
    open: new Set(),
    message: new Set(),
    close: new Set(),
    error: new Set(),
    bufferedamountlow: new Set(),
  };

  function emit(eventName, eventObj) {
    const propHandler = channel[`on${eventName}`];
    if (typeof propHandler === 'function') {
      try {
        propHandler(eventObj);
      } catch {}
    }
    const set = listeners[eventName];
    if (set) {
      for (const fn of Array.from(set)) {
        try {
          fn(eventObj);
        } catch {}
      }
    }
  }

  function reportError(err) {
    if (typeof onError === 'function') {
      try {
        onError(err);
      } catch {}
    }
    emit('error', { error: err, message: err && err.message ? err.message : String(err) });
  }

  async function ensureLocalKeys() {
    if (destroyed) throw new Error('E2EE channel is closed');
    if (keyPair && localPubJwk && localSaltB64) {
      return { pubKeyJwk: localPubJwk, saltB64: localSaltB64 };
    }
    if (!initPromise) {
      initPromise = (async () => {
        const c = getCrypto();
        const generated = await c.subtle.generateKey(
          { name: 'ECDH', namedCurve: 'P-256' },
          true,
          ['deriveBits']
        );
        const exported = await c.subtle.exportKey('jwk', generated.publicKey);
        const pub = { kty: exported.kty, crv: exported.crv, x: exported.x, y: exported.y };
        const salt = new Uint8Array(16);
        c.getRandomValues(salt);
        const prefix = new Uint8Array(4);
        c.getRandomValues(prefix);

        if (destroyed) {
          throw new Error('E2EE channel closed during key generation');
        }
        keyPair = generated;
        localPubJwk = pub;
        localSaltBytes = salt;
        localSaltB64 = bytesToBase64(salt);
        ivPrefix = prefix;
        return { pubKeyJwk: localPubJwk, saltB64: localSaltB64 };
      })();
    }
    return initPromise;
  }

  async function createInitMessage() {
    const { pubKeyJwk, saltB64 } = await ensureLocalKeys();
    const msg = {
      type: 'agent:e2ee_init',
      pubKeyJwk,
      saltB64,
    };
    if (strictAuth) {
      if (!normalizedSessionToken) {
        const err = new Error('E2EE sessionToken is required for authenticated handshake');
        err.code = 'E2EE_AUTH_KEY_MISSING';
        throw err;
      }
      const tagBytes = await computeHandshakeAuthTag(
        normalizedSessionToken,
        hostId,
        normalizedRole,
        pubKeyJwk,
        saltB64
      );
      msg.authVersion = 2;
      msg.authTag = bytesToBase64(tagBytes);
    }
    return msg;
  }

  async function sendInit() {
    const msg = await createInitMessage();
    if (destroyed) return false;
    if (typeof sendSignaling === 'function') {
      return sendSignaling(msg) !== false;
    }
    return false;
  }

  async function handleInit(msg) {
    if (destroyed) throw new Error('E2EE channel is closed');
    if (readyState === 'open') {
      const err = new Error('E2EE channel is already initialized');
      err.code = 'E2EE_ALREADY_INITIALIZED';
      throw err;
    }
    if (!msg || typeof msg !== 'object') throw new Error('Invalid agent:e2ee_init message');
    if (!isValidP256Jwk(msg.pubKeyJwk)) {
      throw new Error('Invalid peer ECDH P-256 public key');
    }
    const remoteSaltB64 = typeof msg.saltB64 === 'string' ? msg.saltB64.trim() : '';
    const remoteSaltBytes = base64ToBytes(remoteSaltB64);
    if (remoteSaltBytes.byteLength !== 16) {
      throw new Error('Invalid peer E2EE salt length');
    }

    if (strictAuth) {
      if (!normalizedSessionToken) {
        const err = new Error('E2EE sessionToken is required for authenticated handshake');
        err.code = 'E2EE_AUTH_KEY_MISSING';
        throw err;
      }
      if (msg.authVersion !== 2 || typeof msg.authTag !== 'string' || msg.authTag.trim().length < 32) {
        const err = new Error('Peer E2EE handshake missing authenticated HMAC tag');
        err.code = 'E2EE_AUTH_TAG_REQUIRED';
        throw err;
      }
      let receivedTag;
      try {
        receivedTag = base64ToBytes(msg.authTag.trim());
      } catch {
        const err = new Error('Invalid peer E2EE authTag encoding');
        err.code = 'E2EE_HANDSHAKE_AUTH_FAILED';
        throw err;
      }
      const expectedTag = await computeHandshakeAuthTag(
        normalizedSessionToken,
        hostId,
        peerRole,
        msg.pubKeyJwk,
        remoteSaltB64
      );
      if (!constantTimeEqualBytes(receivedTag, expectedTag)) {
        const err = new Error('Peer E2EE handshake HMAC authentication failed (possible MITM)');
        err.code = 'E2EE_HANDSHAKE_AUTH_FAILED';
        throw err;
      }
    }

    await ensureLocalKeys();
    if (destroyed) throw new Error('E2EE channel is closed');

    const c = getCrypto();
    const peerPubKey = await c.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: msg.pubKeyJwk.x, y: msg.pubKeyJwk.y, ext: true },
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
    const sharedBits = await c.subtle.deriveBits(
      { name: 'ECDH', public: peerPubKey },
      keyPair.privateKey,
      256
    );
    const hkdfKey = await c.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);

    // Deterministic salt order across both peers; mix SHA-256(sessionToken) when authenticated (B6-3)
    const first = localSaltB64 <= remoteSaltB64 ? localSaltBytes : remoteSaltBytes;
    const second = localSaltB64 <= remoteSaltB64 ? remoteSaltBytes : localSaltBytes;
    let combinedSalt;
    if (strictAuth && normalizedSessionToken) {
      const pskDigest = new Uint8Array(
        await c.subtle.digest('SHA-256', textEncoder.encode(normalizedSessionToken))
      );
      combinedSalt = new Uint8Array(first.byteLength + second.byteLength + pskDigest.byteLength);
      combinedSalt.set(first, 0);
      combinedSalt.set(second, first.byteLength);
      combinedSalt.set(pskDigest, first.byteLength + second.byteLength);
    } else {
      combinedSalt = new Uint8Array(first.byteLength + second.byteLength);
      combinedSalt.set(first, 0);
      combinedSalt.set(second, first.byteLength);
    }

    const deriveDirectionalAesKey = (dirLabel) =>
      c.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: combinedSalt,
          info: textEncoder.encode(`airdesk-agent-e2ee-v1:${String(hostId || '')}:${dirLabel}`),
        },
        hkdfKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );

    const [h2vKey, v2hKey] = await Promise.all([
      deriveDirectionalAesKey('host->viewer'),
      deriveDirectionalAesKey('viewer->host'),
    ]);

    if (destroyed) throw new Error('E2EE channel closed during handshake');

    sendKey = normalizedRole === 'host' ? h2vKey : v2hKey;
    recvKey = normalizedRole === 'host' ? v2hKey : h2vKey;
    sendSeq = 0;
    lastRecvSeq = 0;

    if (readyState !== 'open') {
      readyState = 'open';
      emit('open', {});
    }
    return true;
  }

  async function encryptFrame(plaintextStr) {
    if (destroyed || readyState !== 'open' || !sendKey || !ivPrefix) {
      throw new Error('E2EE channel is not open');
    }
    if (typeof plaintextStr !== 'string') {
      throw new Error('E2EE payload must be a string');
    }
    const plainBytes = textEncoder.encode(plaintextStr);
    if (plainBytes.byteLength > MAX_E2EE_PLAINTEXT_BYTES) {
      throw new Error(
        `E2EE plaintext exceeds limit (${plainBytes.byteLength} > ${MAX_E2EE_PLAINTEXT_BYTES})`
      );
    }
    const seq = ++sendSeq;
    const iv = buildIv(ivPrefix, seq);
    const aad = buildAad(hostId, sendDirection, seq);
    const c = getCrypto();
    const ctBuf = await c.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      sendKey,
      plainBytes
    );
    const ctB64 = bytesToBase64(new Uint8Array(ctBuf));
    if (ctB64.length > MAX_E2EE_FRAME_CT_B64_CHARS) {
      throw new Error(`E2EE ciphertext exceeds wire cap (${ctB64.length} > ${MAX_E2EE_FRAME_CT_B64_CHARS})`);
    }
    return {
      type: 'agent:e2ee_frame',
      seq,
      ivB64: bytesToBase64(iv),
      ctB64,
    };
  }

  async function decryptFrameInner(msg) {
    if (destroyed || readyState !== 'open' || !recvKey) {
      throw new Error('E2EE channel is not open');
    }
    if (!msg || typeof msg !== 'object') {
      throw new Error('Invalid agent:e2ee_frame');
    }
    const seq = Number(msg.seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      throw new Error('Invalid E2EE frame sequence number');
    }
    if (seq <= lastRecvSeq) {
      const err = new Error(`Replayed or out-of-order E2EE frame (seq=${seq} <= ${lastRecvSeq})`);
      err.code = 'E2EE_REPLAY';
      throw err;
    }
    if (typeof msg.ctB64 !== 'string' || !msg.ctB64) {
      throw new Error('Missing E2EE ciphertext');
    }
    if (msg.ctB64.length > MAX_E2EE_FRAME_CT_B64_CHARS) {
      const err = new Error(`E2EE frame exceeds wire cap (${msg.ctB64.length})`);
      err.code = 'E2EE_FRAME_TOO_LARGE';
      throw err;
    }
    const iv = base64ToBytes(msg.ivB64);
    if (iv.byteLength !== 12) {
      throw new Error('Invalid E2EE IV length');
    }
    const ivView = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
    const ivSeq = ivView.getUint32(4, false) * 0x100000000 + ivView.getUint32(8, false);
    if (ivSeq !== seq) {
      const err = new Error(`E2EE frame IV seq mismatch (ivSeq=${ivSeq}, seq=${seq})`);
      err.code = 'E2EE_IV_SEQ_MISMATCH';
      throw err;
    }
    const ct = base64ToBytes(msg.ctB64);
    if (ct.byteLength < 16) {
      throw new Error('Truncated E2EE ciphertext');
    }
    const aad = buildAad(hostId, recvDirection, seq);
    const c = getCrypto();
    let plainBuf;
    try {
      plainBuf = await c.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        recvKey,
        ct
      );
    } catch {
      const err = new Error('E2EE frame authentication failed (tampered or mismatched key)');
      err.code = 'E2EE_AUTH_FAILED';
      throw err;
    }
    // Advance anti-replay watermark ONLY after GCM tag verifies.
    lastRecvSeq = seq;
    return textDecoder.decode(plainBuf);
  }

  // Security (B3-6): strictly serialize inbound decryption so high-concurrency
  // frames never emit out of order or regress `lastRecvSeq`.
  function decryptFrame(msg) {
    const task = recvChain.then(() => decryptFrameInner(msg));
    recvChain = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  function handleFrame(msg) {
    const task = recvChain.then(async () => {
      const plaintext = await decryptFrameInner(msg);
      if (!destroyed && readyState === 'open') {
        emit('message', { data: plaintext });
      }
      return plaintext;
    });
    recvChain = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  function close(reason = 'closed') {
    if (destroyed) return;
    destroyed = true;
    const wasClosed = readyState === 'closed';
    readyState = 'closed';
    keyPair = null;
    localPubJwk = null;
    localSaltB64 = '';
    localSaltBytes = null;
    ivPrefix = null;
    sendKey = null;
    recvKey = null;
    bufferedAmount = 0;
    if (!wasClosed) {
      emit('close', { reason });
    }
  }

  const channel = {
    label: 'agent-rpc',
    transportKind: 'wss-e2ee',
    get readyState() {
      return readyState;
    },
    get bufferedAmount() {
      return bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(v) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) bufferedAmountLowThreshold = n;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    onbufferedamountlow: null,
    addEventListener(type, fn) {
      if (listeners[type] && typeof fn === 'function') {
        listeners[type].add(fn);
      }
    },
    removeEventListener(type, fn) {
      if (listeners[type] && typeof fn === 'function') {
        listeners[type].delete(fn);
      }
    },
    send(str) {
      if (destroyed || readyState !== 'open') {
        throw new Error('E2EE virtual channel is not open');
      }
      const approxBytes = typeof str === 'string' ? str.length * 2 : 0;
      bufferedAmount += approxBytes;
      sendChain = sendChain
        .then(async () => {
          if (destroyed || readyState !== 'open') return;
          const frame = await encryptFrame(str);
          if (destroyed || readyState !== 'open') return;
          if (typeof sendSignaling === 'function') {
            const ok = sendSignaling(frame);
            if (ok === false) {
              throw new Error('Signaling WebSocket send failed');
            }
          }
        })
        .catch((err) => {
          reportError(err);
        })
        .finally(() => {
          const prev = bufferedAmount;
          bufferedAmount = Math.max(0, bufferedAmount - approxBytes);
          if (prev > bufferedAmountLowThreshold && bufferedAmount <= bufferedAmountLowThreshold) {
            emit('bufferedamountlow', {});
          }
        });
    },
    close,
  };

  return {
    channel,
    createInitMessage,
    sendInit,
    handleInit,
    encryptFrame,
    decryptFrame,
    handleFrame,
    close,
    isOpen: () => readyState === 'open' && !destroyed,
    getState: () => ({
      role: normalizedRole,
      readyState,
      sendSeq,
      lastRecvSeq,
    }),
  };
}
