const ENCRYPTED_PREFIX = 'enc:v1:';

function isEncryptedValue(value) {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

/**
 * Wraps Electron's safeStorage (DPAPI on Windows, Keychain on macOS, Secret Service on Linux)
 * with transparent legacy plaintext compatibility and graceful fallback when unavailable.
 */
function createSecretCodec({ safeStorage } = {}) {
  function isAvailable() {
    try {
      return Boolean(
        safeStorage &&
          typeof safeStorage.isEncryptionAvailable === 'function' &&
          typeof safeStorage.encryptString === 'function' &&
          typeof safeStorage.decryptString === 'function' &&
          safeStorage.isEncryptionAvailable()
      );
    } catch {
      return false;
    }
  }

  function encrypt(plaintext) {
    if (typeof plaintext !== 'string' || !plaintext) return '';
    if (isEncryptedValue(plaintext)) return plaintext;
    if (!isAvailable()) return plaintext;
    try {
      const buf = safeStorage.encryptString(plaintext);
      return ENCRYPTED_PREFIX + Buffer.from(buf).toString('base64');
    } catch {
      return plaintext;
    }
  }

  function decrypt(stored) {
    if (typeof stored !== 'string' || !stored) return null;
    if (!isEncryptedValue(stored)) {
      return stored;
    }
    if (!isAvailable()) {
      return null;
    }
    try {
      const b64 = stored.slice(ENCRYPTED_PREFIX.length);
      if (!b64) return null;
      const buf = Buffer.from(b64, 'base64');
      return safeStorage.decryptString(buf);
    } catch {
      return null;
    }
  }

  return {
    isAvailable,
    isEncrypted: isEncryptedValue,
    encrypt,
    decrypt,
  };
}

module.exports = {
  ENCRYPTED_PREFIX,
  isEncryptedValue,
  createSecretCodec,
};
