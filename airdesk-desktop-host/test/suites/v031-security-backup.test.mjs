import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compareSemver, isAllowedGithubReleaseUrl, checkGithubReleaseUpdate } = require(
  '../../electron/modules/release-updater.cjs'
);
const { exportEncryptedBackup, importEncryptedBackup } = require(
  '../../electron/modules/config-backup.cjs'
);

test('v0.31.0: semver comparison & GitHub release URL whitelist', async () => {
  assert.equal(compareSemver('0.32.0', '0.31.0'), 1);
  assert.equal(compareSemver('0.32.0', 'v0.32.0'), 0);
  assert.equal(isAllowedGithubReleaseUrl('https://github.com/andabaoyue/AirDesk/releases/tag/v0.32.0'), true);
  assert.equal(isAllowedGithubReleaseUrl('http://github.com/andabaoyue/AirDesk/releases'), false);
  const res = await checkGithubReleaseUpdate({
    currentVersion: '0.31.0',
    platform: 'win32',
    fetchJson: async () => ({ tag_name: 'v0.32.0', html_url: 'https://github.com/andabaoyue/AirDesk/releases/tag/v0.32.0', assets: [] }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(res.latestVersion, '0.32.0');
});

test('v0.31.0: AES-256-GCM encrypted config backup roundtrip & tamper rejection', () => {
  const env = exportEncryptedBackup({
    passphrase: 'AirDesk-Backup-2026!',
    hosts: [{ hostId: 'h1', hostLabel: 'MainPC' }],
    prefs: { fps: 60 },
    appVersion: '0.32.0',
  });
  const ok = importEncryptedBackup({ envelope: env, passphrase: 'AirDesk-Backup-2026!' });
  assert.equal(ok.hosts.length, 1);
  assert.equal(ok.hosts[0].hostLabel, 'MainPC');
  assert.throws(() => importEncryptedBackup({ envelope: env, passphrase: 'wrong-passphrase' }), /DECRYPT_FAILED|解密失败/);
});
