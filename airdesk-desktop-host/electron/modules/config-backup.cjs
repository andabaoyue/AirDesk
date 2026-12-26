/**
 * AirDesk v0.31.0 Zero-Cloud Encrypted Local Config Backup (AES-256-GCM + scrypt).
 *
 * Allows migrating saved hosts, viewer preferences, and non-secret host settings
 * between devices via a single passphrase-encrypted `.airdesk-backup.json` file
 * with zero cloud account or database dependency.
 */

const crypto = require('crypto');

const BACKUP_FORMAT_VERSION = 'airdesk-backup-v1';
const MIN_BACKUP_PASSPHRASE_LEN = 8;
const MAX_BACKUP_FILE_BYTES = 2 * 1024 * 1024;
const SCRYPT_OPTS = Object.freeze({ N: 16384, r: 8, p: 1 });

function deriveBackupKey(passphrase, saltBuf) {
  return crypto.scryptSync(passphrase, saltBuf, 32, SCRYPT_OPTS);
}

function exportEncryptedBackup({
  passphrase,
  hosts = [],
  prefs = null,
  lastEndpoint = null,
  hostSettings = null,
  appVersion = '0.0.0',
} = {}) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_BACKUP_PASSPHRASE_LEN) {
    const err = new Error(`备份加密口令至少需要 ${MIN_BACKUP_PASSPHRASE_LEN} 位字符`);
    err.code = 'WEAK_PASSPHRASE';
    throw err;
  }
  const payload = {
    v: 1,
    exportedAt: Date.now(),
    appVersion: String(appVersion || '0.0.0'),
    hosts: Array.isArray(hosts) ? hosts : [],
    prefs: prefs && typeof prefs === 'object' ? prefs : null,
    lastEndpoint: lastEndpoint && typeof lastEndpoint === 'object' ? lastEndpoint : null,
    hostSettings: hostSettings && typeof hostSettings === 'object' ? hostSettings : null,
  };
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  if (plaintext.length > MAX_BACKUP_FILE_BYTES) {
    const err = new Error('Backup payload exceeds maximum size');
    err.code = 'BACKUP_TOO_LARGE';
    throw err;
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveBackupKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(BACKUP_FORMAT_VERSION, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: BACKUP_FORMAT_VERSION,
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    exportedAt: payload.exportedAt,
    appVersion: payload.appVersion,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

function importEncryptedBackup({ envelope, passphrase } = {}) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_BACKUP_PASSPHRASE_LEN) {
    const err = new Error(`解密口令至少需要 ${MIN_BACKUP_PASSPHRASE_LEN} 位字符`);
    err.code = 'WEAK_PASSPHRASE';
    throw err;
  }
  let obj = envelope;
  if (typeof envelope === 'string') {
    if (Buffer.byteLength(envelope, 'utf8') > MAX_BACKUP_FILE_BYTES) {
      const err = new Error('备份文件体积超出安全上限');
      err.code = 'BACKUP_TOO_LARGE';
      throw err;
    }
    try {
      obj = JSON.parse(envelope.replace(/^\uFEFF/, ''));
    } catch {
      const err = new Error('备份文件不是有效的 JSON 格式');
      err.code = 'INVALID_FORMAT';
      throw err;
    }
  }
  if (
    !obj ||
    typeof obj !== 'object' ||
    obj.format !== BACKUP_FORMAT_VERSION ||
    obj.cipher !== 'aes-256-gcm' ||
    typeof obj.salt !== 'string' ||
    typeof obj.iv !== 'string' ||
    typeof obj.tag !== 'string' ||
    typeof obj.ciphertext !== 'string'
  ) {
    const err = new Error('不支持的 AirDesk 备份格式或文件已损坏');
    err.code = 'INVALID_FORMAT';
    throw err;
  }
  try {
    const salt = Buffer.from(obj.salt, 'base64');
    const iv = Buffer.from(obj.iv, 'base64');
    const tag = Buffer.from(obj.tag, 'base64');
    const ciphertext = Buffer.from(obj.ciphertext, 'base64');
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      throw new Error('Malformed cipher fields');
    }
    const key = deriveBackupKey(passphrase, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(BACKUP_FORMAT_VERSION, 'utf8'));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
      throw new Error('Unsupported backup payload version');
    }
    return {
      ok: true,
      exportedAt: Number(parsed.exportedAt) || 0,
      appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : '',
      hosts: Array.isArray(parsed.hosts) ? parsed.hosts : [],
      prefs: parsed.prefs && typeof parsed.prefs === 'object' ? parsed.prefs : null,
      lastEndpoint: parsed.lastEndpoint && typeof parsed.lastEndpoint === 'object' ? parsed.lastEndpoint : null,
      hostSettings: parsed.hostSettings && typeof parsed.hostSettings === 'object' ? parsed.hostSettings : null,
    };
  } catch (err) {
    const wrapped = new Error('解密失败：口令错误或备份文件已被篡改');
    wrapped.code = 'DECRYPT_FAILED';
    throw wrapped;
  }
}

module.exports = {
  BACKUP_FORMAT_VERSION,
  MIN_BACKUP_PASSPHRASE_LEN,
  exportEncryptedBackup,
  importEncryptedBackup,
};
