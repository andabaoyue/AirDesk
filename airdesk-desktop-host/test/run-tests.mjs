import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const net = require('node:net');
const cp = require('node:child_process');
const { WebSocket } = require('ws');
const { createTrustStore } = require('../electron/modules/trust-store.cjs');
const { createLanServerManager } = require('../electron/modules/lan-server.cjs');

import {
  isLanLikeConnection,
  computeTieredVideoBitrates,
  resolveEffectiveChannel,
  resolvePolicyBitrateCapKbps,
  resolveEffectiveLanNoStun,
  resolveChannelIceServers,
  scoreH264Fmtp,
  sortPreferredVideoCodecs,
  boostVideoSdpBitrate,
  enhanceAudioOpusSdp,
  sdpPrefersHevc,
  ensurePlayoutDelayExtInSdp,
  parseIceServerInput,
  PLAYOUT_DELAY_EXT_URI,
} from '../renderer/modules/sdp-codec.mjs';
import {
  clampScaleDownBy,
  computeAbrFloorKbps,
  computeScaleLadder,
  createAbrController,
} from '../renderer/modules/abr-controller.mjs';
import {
  computeAspectPreservingCaptureBounds,
  createMediaCaptureManager,
} from '../renderer/modules/media-capture.mjs';
import {
  createJitterBufferGuard,
  getJitterBufferProfile,
} from '../renderer/modules/jitter-buffer-guard.mjs';
import { createSignalingClient } from '../renderer/modules/signaling-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function collectFiles(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, ext));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

// 1. Syntax checks across all Electron CJS, Renderer ESM, and test scripts
const cjsFiles = collectFiles(path.join(rootDir, 'electron'), '.cjs');
assert.ok(cjsFiles.length >= 7, 'Expected at least 7 .cjs files under electron/');
for (const file of cjsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

const mjsFiles = [
  ...collectFiles(path.join(rootDir, 'renderer', 'modules'), '.mjs'),
  ...collectFiles(path.join(rootDir, 'renderer', 'engines'), '.mjs'),
  ...collectFiles(path.join(rootDir, 'scripts'), '.mjs'),
  ...collectFiles(path.join(rootDir, 'bin'), '.mjs'),
  ...collectFiles(path.join(rootDir, 'test'), '.mjs'),
];
assert.ok(mjsFiles.length >= 5, 'Expected at least 5 .mjs files across renderer/modules, engines, scripts, bin, and test/');
for (const file of mjsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}
execFileSync(process.execPath, ['--check', path.join(rootDir, 'renderer', 'viewer.js')], { stdio: 'inherit' });

const hostJsPath = path.join(rootDir, 'renderer', 'host.js');
execFileSync(process.execPath, ['--input-type=module', '--check'], {
  input: fs.readFileSync(hostJsPath),
  stdio: ['pipe', 'inherit', 'inherit'],
});

// 2. Unit tests: SDP & codec utilities (sdp-codec.mjs)
{
  assert.equal(scoreH264Fmtp('level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f'), 0);
  assert.equal(scoreH264Fmtp('profile-level-id=42001f'), 1);
  assert.equal(scoreH264Fmtp('profile-level-id=4d001f'), 2);
  assert.equal(scoreH264Fmtp('profile-level-id=64001f'), 3);
  assert.equal(scoreH264Fmtp('profile-level-id=42001e'), 4);
  assert.equal(scoreH264Fmtp('profile-level-id=42e01f'), 5);
  assert.equal(scoreH264Fmtp('profile-level-id=42e01e'), 6);
  assert.equal(scoreH264Fmtp(''), 7);

  const sampleCodecs = [
    { mimeType: 'video/VP8', sdpFmtpLine: '' },
    { mimeType: 'video/rtx', sdpFmtpLine: 'apt=96' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42001f' },
    { mimeType: 'video/H265', sdpFmtpLine: '' },
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=640c1f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
    { mimeType: 'video/red', sdpFmtpLine: '' },
    { mimeType: 'video/ulpfec', sdpFmtpLine: '' },
  ];
  const h264First = sortPreferredVideoCodecs(sampleCodecs, false);
  assert.deepEqual(
    h264First.map((c) => `${c.mimeType}:${c.sdpFmtpLine}`),
    [
      'video/H264:profile-level-id=640c1f',
      'video/H264:profile-level-id=42001f',
      'video/H264:profile-level-id=42e01f',
      'video/H265:',
      'video/VP8:',
      'video/rtx:apt=96',
      'video/VP9:profile-id=0',
      'video/red:',
      'video/ulpfec:',
    ]
  );
  const hevcFirst = sortPreferredVideoCodecs(sampleCodecs, true);
  assert.equal(hevcFirst[0].mimeType, 'video/H265');
  assert.equal(hevcFirst[1].sdpFmtpLine, 'profile-level-id=640c1f');
  assert.equal(hevcFirst.length, sampleCodecs.length);
  assert.deepEqual(
    hevcFirst.slice(4).map((c) => c.mimeType),
    ['video/VP8', 'video/rtx', 'video/VP9', 'video/red', 'video/ulpfec']
  );
  // Fallback-only codec list (e.g. Electron without proprietary H.264) must remain intact.
  const vpOnly = sortPreferredVideoCodecs(
    [
      { mimeType: 'video/VP9', sdpFmtpLine: '' },
      { mimeType: 'video/VP8', sdpFmtpLine: '' },
      { mimeType: 'video/rtx', sdpFmtpLine: 'apt=98' },
    ],
    false
  );
  assert.deepEqual(
    vpOnly.map((c) => c.mimeType),
    ['video/VP9', 'video/VP8', 'video/rtx']
  );

  assert.equal(isLanLikeConnection({ isRelay: false, lanNoStun: true, activePeerIsOverlay: false }), true);
  assert.equal(isLanLikeConnection({ isRelay: true, lanNoStun: true, activePeerIsOverlay: false }), false);
  assert.equal(isLanLikeConnection({ isRelay: false, lanNoStun: true, activePeerIsOverlay: true }), false);

  assert.deepEqual(
    computeTieredVideoBitrates({ isRelay: false, lanNoStun: true, activePeerIsOverlay: false, fps: 30, resolution: '1080p' }),
    { minKbps: 2000, startKbps: 7000, maxKbps: 12000 }
  );
  assert.deepEqual(
    computeTieredVideoBitrates({ isRelay: false, lanNoStun: true, activePeerIsOverlay: false, fps: 60, resolution: 'native' }),
    { minKbps: 2000, startKbps: 10000, maxKbps: 28000 }
  );
  assert.deepEqual(
    computeTieredVideoBitrates({ isRelay: true, lanNoStun: false, activePeerIsOverlay: false, fps: 30, resolution: '1080p' }),
    { minKbps: 800, startKbps: 3000, maxKbps: 8000 }
  );

  const rawSdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97',
    'c=IN IP4 0.0.0.0',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 level-asymmetry-allowed=1;profile-level-id=640c1f',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
  ].join('\r\n');

  const boosted = boostVideoSdpBitrate(rawSdp, 2000, 6000, 12000);
  assert.ok(boosted.includes('b=AS:12000'));
  assert.ok(boosted.includes('x-google-min-bitrate=2000;x-google-start-bitrate=6000;x-google-max-bitrate=12000'));
  assert.ok(!boosted.includes('apt=96;x-google-min-bitrate'));

  const opusSdp = enhanceAudioOpusSdp(boosted);
  assert.ok(opusSdp.includes('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000'));

  const extRes = ensurePlayoutDelayExtInSdp(opusSdp);
  assert.equal(extRes.extId, 1);
  assert.ok(extRes.sdp.includes(`a=extmap:1 ${PLAYOUT_DELAY_EXT_URI}`));
  const idempotent = ensurePlayoutDelayExtInSdp(extRes.sdp);
  assert.equal(idempotent.extId, 1);

  assert.equal(sdpPrefersHevc('m=video 9 UDP/TLS/RTP/SAVPF 98 96\r\na=rtpmap:98 H265/90000'), true);
  assert.equal(sdpPrefersHevc(rawSdp), false);

  assert.deepEqual(parseIceServerInput('stun:stun.example.com:3478, turn:u%3A1:p%402@turn.example.com:3478'), [
    { urls: 'stun:stun.example.com:3478' },
    { urls: 'turn:turn.example.com:3478', username: 'u:1', credential: 'p@2' },
  ]);
}

// 3. Unit tests: AIMD Adaptive Bitrate controller (abr-controller.mjs)
{
  assert.equal(computeAbrFloorKbps(true), 2500);
  assert.equal(computeAbrFloorKbps(false), 1200);

  const abr = createAbrController();
  abr.reset({ baseMaxOverride: 12000, isLanLike: true });
  assert.equal(abr.state.currentTargetKbps, 12000);
  assert.equal(abr.state.minFloorKbps, 2500);
  assert.equal(abr.state.state, 'normal');

  // Idle throttled or secure desktop skips evaluation
  assert.equal(
    abr.evaluate({
      hasActivePeer: true,
      hasPc: true,
      hasVideoSender: true,
      isIdleThrottled: true,
      hostInSecureDesktop: false,
      isLanLike: true,
      captureMaxFps: 30,
      limitReason: 'bandwidth',
      encodeMs: 10,
      rttMs: 20,
      lastClientDiag: null,
      lastClientDiagAt: 0,
      nowMs: 10000,
    }),
    null
  );

  // First congested tick increments streak without stepping down
  const baseEval = {
    hasActivePeer: true,
    hasPc: true,
    hasVideoSender: true,
    isIdleThrottled: false,
    hostInSecureDesktop: false,
    isLanLike: true,
    captureMaxFps: 30,
    limitReason: 'bandwidth',
    encodeMs: 10,
    rttMs: 20,
    lastClientDiag: null,
    lastClientDiagAt: 0,
  };
  assert.equal(abr.evaluate({ ...baseEval, nowMs: 10000 }), null);
  assert.equal(abr.state.congestedStreak, 1);

  // Second consecutive congested tick steps down to 0.75x
  const stepDown = abr.evaluate({ ...baseEval, nowMs: 12000 });
  assert.deepEqual(stepDown, { action: 'step_down', targetKbps: 9000, fps: 30 });
  assert.equal(abr.state.state, 'throttled');

  // Cooldown debounce (< 4000ms) prevents immediate second drop even on freeze
  assert.equal(
    abr.evaluate({
      ...baseEval,
      lastClientDiag: { jbMs: 50, dropped: 4, freezes: 1 },
      lastClientDiagAt: 13500,
      nowMs: 14000,
    }),
    null
  );

  // Freeze after 4000ms cooldown triggers single-cycle step-down
  const freezeStep = abr.evaluate({
    ...baseEval,
    lastClientDiag: { jbMs: 50, dropped: 5, freezes: 2 },
    lastClientDiagAt: 16500,
    nowMs: 17000,
  });
  assert.deepEqual(freezeStep, { action: 'step_down', targetKbps: 6750, fps: 30 });

  // CPU bottleneck at 60fps caps adaptiveFpsCap at 30
  abr.evaluate({ ...baseEval, captureMaxFps: 60, limitReason: 'cpu', encodeMs: 25, nowMs: 22000 });
  const cpuStep = abr.evaluate({ ...baseEval, captureMaxFps: 60, limitReason: 'cpu', encodeMs: 25, nowMs: 24000 });
  assert.deepEqual(cpuStep, { action: 'step_down', targetKbps: 5063, fps: 30 });
  assert.equal(abr.state.adaptiveFpsCap, 30);

  // 4 healthy cycles after 6s cooldown lifts fps cap first, before ramping bitrate
  for (let i = 0; i < 3; i++) {
    assert.equal(
      abr.evaluate({
        ...baseEval,
        captureMaxFps: 60,
        limitReason: 'none',
        encodeMs: 8,
        rttMs: 15,
        nowMs: 31000 + i * 2000,
      }),
      null
    );
  }
  const restoreFps = abr.evaluate({
    ...baseEval,
    captureMaxFps: 60,
    limitReason: 'none',
    encodeMs: 8,
    rttMs: 15,
    nowMs: 37000,
  });
  assert.deepEqual(restoreFps, { action: 'ramp_up', targetKbps: 5063, fps: 60 });
  assert.equal(abr.state.adaptiveFpsCap, null);

  // Floor clamping for LAN (>= 2500 kbps)
  abr.reset({ baseMaxOverride: 3000, isLanLike: true });
  abr.evaluate({ ...baseEval, nowMs: 10000 });
  const clamped = abr.evaluate({ ...baseEval, nowMs: 12000 });
  assert.equal(clamped.targetKbps, 2500);

  // JitterBuffer hysteresis: >75ms triggers congestion, <=55ms allows recovery, 56..75ms holds steady
  abr.reset({ baseMaxOverride: 12000, isLanLike: true });
  const jbEval = { ...baseEval, limitReason: 'none', encodeMs: 8, rttMs: 15 };
  for (let i = 0; i < 3; i++) {
    assert.equal(
      abr.evaluate({
        ...jbEval,
        lastClientDiag: { jbMs: 65, dropped: 0, freezes: 0 },
        lastClientDiagAt: 9500 + i * 2000,
        nowMs: 10000 + i * 2000,
      }),
      null
    );
    assert.equal(abr.state.congestedStreak, 0);
    assert.equal(abr.state.healthyStreak, 0);
  }
  assert.equal(
    abr.evaluate({
      ...jbEval,
      lastClientDiag: { jbMs: 80, dropped: 0, freezes: 0 },
      lastClientDiagAt: 19500,
      nowMs: 20000,
    }),
    null
  );
  assert.equal(abr.state.congestedStreak, 1);
  const jbStepDown = abr.evaluate({
    ...jbEval,
    lastClientDiag: { jbMs: 80, dropped: 0, freezes: 0 },
    lastClientDiagAt: 21500,
    nowMs: 22000,
  });
  assert.deepEqual(jbStepDown, { action: 'step_down', targetKbps: 9000, fps: 30 });

  // 60ms JB (between 55 and 75) prevents ramp-up even over >=4 cycles
  for (let i = 0; i < 5; i++) {
    assert.equal(
      abr.evaluate({
        ...jbEval,
        lastClientDiag: { jbMs: 60, dropped: 0, freezes: 0 },
        lastClientDiagAt: 28500 + i * 2000,
        nowMs: 29000 + i * 2000,
      }),
      null
    );
    assert.equal(abr.state.healthyStreak, 0);
  }

  // <=55ms JB recovers after 4 healthy cycles
  for (let i = 0; i < 3; i++) {
    assert.equal(
      abr.evaluate({
        ...jbEval,
        lastClientDiag: { jbMs: 55, dropped: 0, freezes: 0 },
        lastClientDiagAt: 38500 + i * 2000,
        nowMs: 39000 + i * 2000,
      }),
      null
    );
  }
  const jbRampUp = abr.evaluate({
    ...jbEval,
    lastClientDiag: { jbMs: 55, dropped: 0, freezes: 0 },
    lastClientDiagAt: 44500,
    nowMs: 45000,
  });
  assert.deepEqual(jbRampUp, { action: 'ramp_up', targetKbps: 10350, fps: 30 });

  // Bandwidth bottleneck below 3500 kbps caps 60fps to 30fps; recovery restores fps before bitrate
  abr.reset({ baseMaxOverride: 4000, isLanLike: true });
  abr.evaluate({ ...baseEval, captureMaxFps: 60, limitReason: 'bandwidth', nowMs: 10000 });
  const bwFpsCap = abr.evaluate({
    ...baseEval,
    captureMaxFps: 60,
    limitReason: 'bandwidth',
    nowMs: 12000,
  });
  assert.deepEqual(bwFpsCap, { action: 'step_down', targetKbps: 3000, fps: 30 });
  assert.equal(abr.state.adaptiveFpsCap, 30);

  for (let i = 0; i < 3; i++) {
    assert.equal(
      abr.evaluate({
        ...jbEval,
        captureMaxFps: 60,
        lastClientDiag: { jbMs: 50, dropped: 0, freezes: 0 },
        lastClientDiagAt: 18500 + i * 2000,
        nowMs: 19000 + i * 2000,
      }),
      null
    );
  }
  const bwRestoreFps = abr.evaluate({
    ...jbEval,
    captureMaxFps: 60,
    lastClientDiag: { jbMs: 50, dropped: 0, freezes: 0 },
    lastClientDiagAt: 24500,
    nowMs: 25000,
  });
  assert.deepEqual(bwRestoreFps, { action: 'ramp_up', targetKbps: 3000, fps: 60 });
  assert.equal(abr.state.adaptiveFpsCap, null);

  for (let i = 0; i < 3; i++) {
    assert.equal(
      abr.evaluate({
        ...jbEval,
        captureMaxFps: 60,
        lastClientDiag: { jbMs: 50, dropped: 0, freezes: 0 },
        lastClientDiagAt: 31500 + i * 2000,
        nowMs: 32000 + i * 2000,
      }),
      null
    );
  }
  const bwRestoreKbps = abr.evaluate({
    ...jbEval,
    captureMaxFps: 60,
    lastClientDiag: { jbMs: 50, dropped: 0, freezes: 0 },
    lastClientDiagAt: 37500,
    nowMs: 38000,
  });
  assert.deepEqual(bwRestoreKbps, { action: 'ramp_up', targetKbps: 4000, fps: 60 });
  assert.equal(abr.state.state, 'normal');
}

// 4. Unit tests: Persistent Host Identity & Unified Trust Store (trust-store.cjs)
{
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-trust-test-'));
  try {
    let changeNotifies = 0;
    const store1 = createTrustStore({
      userDataDir: tmpUserData,
      onTrustedDevicesChanged: () => {
        changeNotifies += 1;
      },
    });
    const id1 = store1.getOrCreateHostIdentity();
    assert.match(id1.hostId, /^[0-9a-z]{12}$/);
    assert.ok(id1.hostSecret.length >= 32);

    // Reloading from disk preserves exact same hostId & hostSecret
    const store2 = createTrustStore({ userDataDir: tmpUserData });
    const id2 = store2.getOrCreateHostIdentity();
    assert.deepEqual(id2, id1);

    // Backward compatibility: legacy 9-digit hostId persisted on disk is preserved as-is
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-legacy-id-'));
    try {
      fs.writeFileSync(
        path.join(legacyDir, 'host-identity.json'),
        JSON.stringify({
          hostId: '482910537',
          hostSecret: 'a'.repeat(64),
          createdAt: 1700000000000,
        }),
        'utf8'
      );
      const legacyStore = createTrustStore({ userDataDir: legacyDir });
      assert.equal(legacyStore.getOrCreateHostIdentity().hostId, '482910537');
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // Default TTL is 7d; can switch to 30d and never
    assert.equal(store1.getHostSettings().trustTtlOption, '7d');
    const issued7d = store1.issueToken({
      mode: 'full_control',
      deviceLabel: 'Xiaomi 13',
      platformHint: 'Android App',
      ipMasked: '1.2.3.4',
      source: 'relay',
    });
    assert.ok(issued7d.record.expiresAt > Date.now() + 6 * 24 * 60 * 60 * 1000);
    assert.equal(changeNotifies >= 1, true);

    store1.updateHostSettings({ trustTtlOption: 'never', autoStartOnBoot: true, autoHostOnStartup: true });
    assert.deepEqual(store1.getHostSettings(), {
      trustTtlOption: 'never',
      autoStartOnBoot: true,
      autoHostOnStartup: true,
      enableLocalLanAlongsideRelay: true,
      agentBridgeMode: 'off',
      agentAllowedRoots: [],
      agentCommandAllowlist: [],
      agentAutoPauseOnOverride: true,
      allowRemotePrivacyCurtain: false,
      allowRemoteLock: true,
      allowRemotePower: false,
    });
    const verifiedNever = store1.verifyAndTouchToken(issued7d.sessionToken, { ipMasked: '5.6.7.8' });
    assert.equal(verifiedNever.ok, true);
    assert.equal(verifiedNever.mode, 'full_control');
    assert.equal(verifiedNever.record.expiresAt, null);

    // Reload from disk preserves never-expiring token & settings
    const store3 = createTrustStore({ userDataDir: tmpUserData });
    assert.equal(store3.getHostSettings().trustTtlOption, 'never');
    const listed = store3.listTrustedDevices();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].source, 'relay');
    assert.equal(listed[0].expiresAt, null);
    assert.equal(listed[0].ipMasked, '5.6.7.8');

    // Mode update & single-token revocation
    assert.equal(store3.updateTokenMode(issued7d.sessionToken, 'view_only'), true);
    assert.equal(store3.verifyAndTouchToken(issued7d.sessionToken).mode, 'view_only');
    const revoked = store3.revokeToken(listed[0].tokenId);
    assert.equal(revoked.length, 1);
    assert.equal(store3.verifyAndTouchToken(issued7d.sessionToken).ok, false);
    assert.equal(store3.listTrustedDevices().length, 0);

    // 5. Unattended fixed access password: min length, scrypt challenge-response, single-use nonce & 5-attempt lockout
    assert.equal(store3.getUnattendedPasswordStatus().enabled, false);
    assert.equal(store3.createPasswordChallenge({ challengeId: 'c0' }).code, 'PASSWORD_DISABLED');
    assert.equal(store3.setUnattendedPassword('12345').ok, false);

    const testPw = 'AirDesk@2026!中文';
    assert.equal(store3.setUnattendedPassword(testPw).ok, true);
    assert.equal(store3.getUnattendedPasswordStatus().enabled, true);

    const chal1 = store3.createPasswordChallenge({ challengeId: 'c1', nowTs: 10000 });
    assert.equal(chal1.ok, true);
    assert.equal(chal1.kdf, 'scrypt');
    assert.ok(chal1.nonce.length >= 32);

    const dk = crypto.scryptSync(testPw, Buffer.from(chal1.salt, 'hex'), chal1.dkLen, {
      N: chal1.n,
      r: chal1.r,
      p: chal1.p,
    });
    const goodProof = crypto
      .createHmac('sha256', dk)
      .update(`airdesk-pw-v1:${id1.hostId}:c1:${chal1.nonce}`)
      .digest('hex');

    const okVerify = store3.verifyPasswordChallenge({
      challengeId: 'c1',
      proof: goodProof,
      deviceLabel: 'Test Phone',
      platformHint: 'Android App',
      ipMasked: '1.2.3.4',
      nowTs: 11000,
    });
    assert.equal(okVerify.ok, true);
    assert.equal(okVerify.mode, 'full_control');
    assert.ok(okVerify.sessionToken.length >= 16);

    // Replay of same challengeId/nonce must fail (single-use nonce)
    const replayVerify = store3.verifyPasswordChallenge({
      challengeId: 'c1',
      proof: goodProof,
      nowTs: 12000,
    });
    assert.equal(replayVerify.ok, false);
    assert.equal(replayVerify.code, 'CHALLENGE_EXPIRED');

    // Failed verification also consumes nonce and triggers 5-attempt lockout for 5 minutes
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const cid = `bad-${attempt}`;
      const ch = store3.createPasswordChallenge({ challengeId: cid, nowTs: 20000 + attempt * 100 });
      assert.equal(ch.ok, true);
      const res = store3.verifyPasswordChallenge({
        challengeId: cid,
        proof: '00'.repeat(32),
        nowTs: 20050 + attempt * 100,
      });
      assert.equal(res.ok, false);
      if (attempt < 5) {
        assert.equal(res.code, 'PASSWORD_INVALID');
        assert.equal(res.remainingAttempts, 5 - attempt);
      } else {
        assert.equal(res.code, 'PASSWORD_LOCKED');
      }
      // Same nonce cannot be reused even after failure
      const reuseBad = store3.verifyPasswordChallenge({
        challengeId: cid,
        proof: '00'.repeat(32),
        nowTs: 20060 + attempt * 100,
      });
      assert.equal(reuseBad.ok, false);
    }

    const lockedUntil = store3.getUnattendedPasswordStatus(21000).lockedUntilMs;
    assert.ok(lockedUntil > 21000);
    // Attempts during lockout must NOT extend lockedUntilMs
    const lockedChal = store3.createPasswordChallenge({ challengeId: 'c-locked', nowTs: 60000 });
    assert.equal(lockedChal.ok, false);
    assert.equal(lockedChal.code, 'PASSWORD_LOCKED');
    assert.equal(store3.getUnattendedPasswordStatus(60000).lockedUntilMs, lockedUntil);

    // Lockout persists across store reload and clears after 5 minutes
    const store4 = createTrustStore({ userDataDir: tmpUserData });
    assert.equal(store4.getUnattendedPasswordStatus(60000).locked, true);
    const unlockedAfter = store4.createPasswordChallenge({
      challengeId: 'c-after-lock',
      nowTs: lockedUntil + 1000,
    });
    assert.equal(unlockedAfter.ok, true);

    assert.equal(store4.clearUnattendedPassword().ok, true);
    assert.equal(store4.getUnattendedPasswordStatus().enabled, false);
  } finally {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }
}

// 6. Unit tests: PR 0 idle capture release & power-saving guards
{
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let displayVideoStops = 0;
  let audioStops = 0;
  let virtualAudioDisables = 0;
  let hasActivePeer = false;
  let hasPc = false;
  let isHosting = true;

  const makeTrack = (kind, onStop) => ({
    kind,
    readyState: 'live',
    enabled: true,
    muted: false,
    contentHint: '',
    stop() {
      this.readyState = 'ended';
      if (onStop) onStop();
    },
  });

  const makeStream = (tracks) => ({
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    removeTrack: () => {},
  });

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints) {
          if (constraints && constraints.audio) {
            return makeStream([
              makeTrack('video'),
              makeTrack('audio', () => {
                audioStops += 1;
              }),
            ]);
          }
          return makeStream([
            makeTrack('video', () => {
              displayVideoStops += 1;
            }),
          ]);
        },
      },
    },
  });

  try {
    let statusText = '';
    const mgr = createMediaCaptureManager({
      getScreenSources: () => [{ id: 'screen:0:0', displayId: '1', name: 'Display 1' }],
      getSelectedDisplayId: () => '1',
      setSelectedDisplayId: () => {},
      getSelectedResolution: () => '1080p',
      getCaptureMaxFps: () => 30,
      getContentHintPref: () => 'auto',
      getAudioEnabled: () => true,
      setAudioEnabledState: () => {},
      getVirtualAudioInfo: () => null,
      getMuteHostVirtualAudio: () => false,
      getIsHosting: () => isHosting,
      getHasActivePeer: () => hasActivePeer,
      getHasPc: () => hasPc,
      getPcStats: async () => new Map(),
      getHostInSecureDesktop: () => false,
      getVideoSender: () => null,
      getAudioSender: () => null,
      getReliableDc: () => null,
      getWs: () => null,
      onAudioRenegotiatePreserveCtrl: () => {},
      applyVideoParameters: async () => {},
      getAbrTargetKbps: () => 6000,
      getAbrFpsCap: () => 30,
      getIsIdleThrottled: () => false,
      pushDisplaysListToClient: () => {},
      pushUiConfigToClient: () => {},
      showNotice: () => {},
      setStatusText: (t) => {
        statusText = t;
      },
      airdeskAPI: {
        setActiveDisplay: async () => ({ ok: true }),
        setVirtualAudioRoute: async (opts) => {
          if (opts && opts.enable === false) virtualAudioDisables += 1;
          return { ok: true };
        },
      },
    });

    await mgr.ensureLocalCaptureReady();
    assert.ok(mgr.getLocalStream() !== null);
    assert.ok(mgr.getLocalAudioTrack() !== null);

    // Must NOT release when cancelled before timer fires
    mgr.scheduleIdleCaptureRelease(20);
    mgr.cancelIdleCaptureRelease();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(mgr.getLocalStream() !== null);
    assert.equal(displayVideoStops, 0);

    // Must NOT release if peer is active
    hasActivePeer = true;
    mgr.scheduleIdleCaptureRelease(20);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(mgr.getLocalStream() !== null);
    assert.equal(displayVideoStops, 0);

    // Must release video + audio tracks and restore virtual audio when idle
    hasActivePeer = false;
    mgr.scheduleIdleCaptureRelease(20);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(mgr.getLocalStream(), null);
    assert.equal(mgr.getLocalAudioTrack(), null);
    assert.equal(displayVideoStops, 1);
    assert.ok(audioStops >= 1);
    assert.ok(virtualAudioDisables >= 1);
    assert.ok(statusText.includes('自动释放'));
  } finally {
    if (prevNavDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    } else {
      delete globalThis.navigator;
    }
  }

  // Structural guards: native helpers must gate hooks/polling on sys:session_state & main.cjs must gate throttling/watchdog
  const winHelperSrc = fs.readFileSync(path.join(rootDir, 'native', 'win-input-helper.cs'), 'utf8');
  assert.ok(winHelperSrc.includes('"sys:session_state"'));
  assert.ok(winHelperSrc.includes('SetSessionActive('));
  assert.ok(winHelperSrc.includes('SampleSecureDesktop()'));
  const helperStartSec = winHelperSrc.slice(
    winHelperSrc.indexOf('static void StartSecureDesktopMonitor()'),
    winHelperSrc.indexOf('while (!_secureDesktopStopping)')
  );
  assert.ok(helperStartSec.includes('SampleSecureDesktop()'));
  const helperMainSection = winHelperSrc.slice(winHelperSrc.indexOf('static void Main('));
  assert.equal(helperMainSection.includes('StartPhysicalMouseMonitor()'), false);
  assert.equal(helperMainSection.includes('StartSecureDesktopMonitor()'), false);

  const elevSrc = fs.readFileSync(path.join(rootDir, 'native', 'win-elevated-service.cs'), 'utf8');
  assert.ok(elevSrc.includes('"sys:session_state"'));
  assert.ok(elevSrc.includes('SetSessionActive('));
  assert.ok(elevSrc.includes('SampleSecureDesktop(out '));
  const elevStartSec = elevSrc.slice(
    elevSrc.indexOf('private static void StartSecureDesktopMonitor()'),
    elevSrc.indexOf('while (!_secureDesktopStopping)')
  );
  assert.ok(elevStartSec.includes('SampleSecureDesktop(out '));
  const elevRunSection = elevSrc.slice(elevSrc.indexOf('public static void Run('), elevSrc.indexOf('while (true)'));
  assert.equal(elevRunSection.includes('StartPhysicalMouseMonitor()'), false);
  assert.equal(elevRunSection.includes('StartSecureDesktopMonitor()'), false);

  const mainCjsSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainCjsSrc.includes('setBackgroundThrottling('));
  assert.ok(mainCjsSrc.includes('startHeartbeatWatchdog'));
  assert.ok(mainCjsSrc.includes('stopHeartbeatWatchdog'));
  assert.ok(mainCjsSrc.includes("'airdesk:set-hosting-active'"));
}

// 7. Unit tests: PR 1 LAN zombie WS cleanup, hot audio replaceTrack, & host.js stability checks
{
  // 7a. LAN server zombie WS heartbeat cleanup
  const tmpLanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-lan-ws-test-'));
  const trustStore = createTrustStore({ userDataDir: tmpLanDir });
  const lanMgr = createLanServerManager({
    appVersion: '0.9.0',
    trustStore,
    getMainWindow: () => null,
    getHasActiveSession: () => false,
    getAuthoritativeControl: () => false,
    getAirDeskDownloadsDir: () => tmpLanDir,
    sanitizeFileName: (n) => n,
    allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
    wsPingIntervalMs: 35,
    wsStaleTimeoutMs: 80,
  });

  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });

  try {
    const info = await lanMgr.startLocalSignalingServer(freePort);
    const wsUrl = `ws://127.0.0.1:${info.port}/ws/signaling`;

    const hostWs = new WebSocket(wsUrl);
    const pairCode = await new Promise((resolve, reject) => {
      hostWs.once('error', reject);
      hostWs.on('open', () => {
        hostWs.send(
          JSON.stringify({
            type: 'host:create',
            localHostToken: info.localHostToken,
            hostLabel: 'Test-PC',
          })
        );
      });
      hostWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'host:created') resolve(msg.code);
      });
    });
    assert.match(pairCode, /^\d{6}$/);

    // Connect a silent client that ignores protocol pings (autoPong: false) -> server must terminate it
    const silentClient = new WebSocket(wsUrl, { autoPong: false });
    let closedByServer = false;
    let hostSawCancelled = false;
    hostWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'host:pending_cancelled') hostSawCancelled = true;
    });
    await new Promise((resolve, reject) => {
      silentClient.once('error', reject);
      silentClient.on('open', () => {
        silentClient.send(JSON.stringify({ type: 'client:join', code: pairCode, deviceLabel: 'ZombiePhone' }));
      });
      silentClient.on('close', () => {
        closedByServer = true;
        resolve();
      });
      setTimeout(() => reject(new Error('Zombie client was not terminated by lan-server heartbeat')), 2000);
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(closedByServer, true);
    assert.equal(hostSawCancelled, true);
    hostWs.close();
  } finally {
    lanMgr.stopLocalSignalingServer();
    fs.rmSync(tmpLanDir, { recursive: true, force: true });
  }

  // 7b. Hot audio toggle: audioSender != null uses replaceTrack and skips renegotiation; audioSender == null falls back
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let audioEnabledState = false;
  let renegotiateCalls = 0;
  let replacedTracks = [];
  let currentAudioSender = {
    async replaceTrack(track) {
      replacedTracks.push(track);
    },
  };
  const makeTrack = (kind) => ({ kind, readyState: 'live', enabled: true, muted: false, stop() { this.readyState = 'ended'; } });
  const makeStream = (tracks) => ({
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    removeTrack: () => {},
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints) {
          if (constraints && constraints.audio) return makeStream([makeTrack('video'), makeTrack('audio')]);
          return makeStream([makeTrack('video')]);
        },
      },
    },
  });

  try {
    const mgr = createMediaCaptureManager({
      getScreenSources: () => [{ id: 'screen:0:0', displayId: '1', name: 'Display 1' }],
      getSelectedDisplayId: () => '1',
      setSelectedDisplayId: () => {},
      getSelectedResolution: () => '1080p',
      getCaptureMaxFps: () => 30,
      getContentHintPref: () => 'auto',
      getAudioEnabled: () => audioEnabledState,
      setAudioEnabledState: (v) => {
        audioEnabledState = Boolean(v);
      },
      getVirtualAudioInfo: () => null,
      getMuteHostVirtualAudio: () => false,
      getIsHosting: () => true,
      getHasActivePeer: () => true,
      getHasPc: () => true,
      getPcStats: async () => new Map(),
      getHostInSecureDesktop: () => false,
      getVideoSender: () => null,
      getAudioSender: () => currentAudioSender,
      getReliableDc: () => null,
      getWs: () => null,
      onAudioRenegotiatePreserveCtrl: () => {
        renegotiateCalls += 1;
      },
      applyVideoParameters: async () => {},
      getAbrTargetKbps: () => 6000,
      getAbrFpsCap: () => 30,
      getIsIdleThrottled: () => false,
      pushDisplaysListToClient: () => {},
      pushUiConfigToClient: () => {},
      showNotice: () => {},
      setStatusText: () => {},
      airdeskAPI: {
        setActiveDisplay: async () => ({ ok: true }),
        setVirtualAudioRoute: async () => ({ ok: true }),
      },
    });
    await mgr.ensureLocalCaptureReady();
    await mgr.setDesktopAudioEnabled(true, false);
    assert.equal(renegotiateCalls, 0);
    assert.equal(replacedTracks.length, 1);
    assert.equal(replacedTracks[0].kind, 'audio');

    await mgr.setDesktopAudioEnabled(false, false);
    assert.equal(renegotiateCalls, 0);
    assert.equal(replacedTracks.length, 2);
    assert.equal(replacedTracks[1], null);

    // Fallback path when audioSender is null (e.g. legacy/Web PWA client)
    currentAudioSender = null;
    await mgr.setDesktopAudioEnabled(true, false);
    assert.equal(renegotiateCalls, 1);
    mgr.releaseLocalCaptureMedia();
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
  }

  // 7c. Structural assertions for PR 1 in host.js & signaling-client.mjs
  const hostSrc = fs.readFileSync(hostJsPath, 'utf8');
  assert.ok(hostSrc.includes("audioTransceiver.direction = 'sendonly'"));
  assert.ok(hostSrc.includes("RTCRtpSender.getCapabilities('video')"));
  assert.ok(hostSrc.includes('iceCandidatePoolSize: resolvedIceServers.length > 0 ? 2 : 0'));
  assert.ok(hostSrc.includes('cachedHostname'));
}

// 8. Unit tests: PR 2 signaling-client.mjs & host.js decoupling checks
{
  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      MockWebSocket.instances.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code, reason) {
      this.closedWith = { code, reason };
      this.readyState = MockWebSocket.CLOSED;
      if (this.onclose) this.onclose({ code, reason });
    }
    emitOpen() {
      this.readyState = MockWebSocket.OPEN;
      if (this.onopen) this.onopen();
    }
    emitMessage(obj) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
    }
  }

  let closedCount = 0;
  let scheduledInfo = null;
  const sc = createSignalingClient({
    WebSocketCtor: MockWebSocket,
    reconnectDelaysMs: [20, 40],
    heartbeatIntervalMs: 25,
    pongTimeoutMs: 45,
    onClose: () => {
      closedCount += 1;
    },
    onReconnectScheduled: (delayMs, attempt) => {
      scheduledInfo = { delayMs, attempt };
    },
  });

  const sock1 = sc.connect('wss://relay.example.com/ws/signaling', { enableHeartbeat: true });
  sock1.emitOpen();
  // First ping receives ws:pong -> socket must stay open
  // Poll instead of sleeping a fixed 35ms. heartbeatIntervalMs is 25, so a
  // fixed 35ms wait leaves only 10ms of slack; on a loaded CI runner the timer
  // fires late and the assertion fails even though the code is correct. This
  // bit us once on main (run 48284769972) and passed on rerun with no code
  // change. Polling removes the timing assumption without weakening the check.
  const waitForPing = async (sock, timeoutMs = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (sock.sent.some((m) => m.type === 'ws:ping')) return true;
      await new Promise((r) => setTimeout(r, 5));
    }
    return false;
  };
  assert.ok(await waitForPing(sock1), 'heartbeat must send ws:ping after open');
  sock1.emitMessage({ type: 'ws:pong' });
  await new Promise((r) => setTimeout(r, 25));
  // Wait without replying to second ping -> pong timeout must close socket with 4008
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(closedCount, 1);
  assert.equal(sock1.closedWith.code, 4008);

  // Backoff reconnect scheduling + clean stop()
  const beforeCount = MockWebSocket.instances.length;
  sc.scheduleReconnect('wss://relay.example.com/ws/signaling', { enableHeartbeat: true });
  assert.deepEqual(scheduledInfo, { delayMs: 20, attempt: 1 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(MockWebSocket.instances.length, beforeCount + 1);
  const sock2 = MockWebSocket.instances[MockWebSocket.instances.length - 1];
  sock2.emitOpen();
  sc.stop({ closePayload: { type: 'session:close', reason: 'test_stop' } });
  assert.ok(sock2.sent.some((m) => m.type === 'session:close'));

  // Structural guards in host.js for PR 2 decoupling
  const hostSrc = fs.readFileSync(hostJsPath, 'utf8');
  assert.ok(hostSrc.includes("from './modules/signaling-client.mjs'"));
  assert.ok(hostSrc.includes('createPayload.resumeIfActive = true'));
  assert.ok(hostSrc.includes("msg.type === 'host:client_reattached'"));
  assert.ok(hostSrc.includes('activeRelaySessionToken === msg.sessionToken'));
  assert.ok(hostSrc.includes('12000'));
}

// 9. PR 3: Dual signaling policy helpers, lan-server hostId exposure & trust-store dual setting
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-pr3-test-'));
  try {
    const store = createTrustStore({ userDataDir: tmpDir });
    const identity = store.getOrCreateHostIdentity();
    assert.equal(store.getHostSettings().enableLocalLanAlongsideRelay, true);
    const updated = store.updateHostSettings({ enableLocalLanAlongsideRelay: false });
    assert.equal(updated.enableLocalLanAlongsideRelay, false);

    // 9a. lan-server /api/discover and local client:approved include hostId and never leak hostSecret
    const lanMgr = createLanServerManager({
      appVersion: '0.9.0-test',
      trustStore: store,
      getMainWindow: () => null,
      getHasActiveSession: () => false,
      getAuthoritativeControl: () => false,
      getAirDeskDownloadsDir: () => tmpDir,
      sanitizeFileName: (n) => n,
      allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
      maxFileTransferBytes: 1024 * 1024,
      buildEmbeddedMobileClientHtml: () => '<html></html>',
    });

    const freePort = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        srv.close((err) => (err ? reject(err) : resolve(addr.port)));
      });
    });

    const lanSrvInfo = await lanMgr.startLocalSignalingServer(freePort);
    try {
      const discoverRes = await fetch(`http://127.0.0.1:${freePort}/api/discover`);
      assert.equal(discoverRes.status, 200);
      const discoverJson = await discoverRes.json();
      assert.equal(discoverJson.ok, true);
      assert.equal(discoverJson.hostId, identity.hostId);
      assert.equal('hostSecret' in discoverJson, false);
      assert.ok(!JSON.stringify(discoverJson).includes(identity.hostSecret));

      const hostWs = new WebSocket(`ws://127.0.0.1:${freePort}/ws/signaling`);
      await new Promise((resolve) => hostWs.once('open', resolve));
      const createdP = new Promise((resolve) => {
        hostWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'host:created') resolve(msg);
        });
      });
      hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'DualHost', localHostToken: lanSrvInfo.localHostToken }));
      const created = await createdP;
      assert.equal(created.hostId, identity.hostId);

      const clientWs = new WebSocket(`ws://127.0.0.1:${freePort}/ws/signaling`);
      await new Promise((resolve) => clientWs.once('open', resolve));
      const approvalReqP = new Promise((resolve) => {
        hostWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'host:approval_request') resolve(msg);
        });
      });
      clientWs.send(JSON.stringify({ type: 'client:join', code: created.code, deviceLabel: 'Pixel' }));
      await approvalReqP;

      const approvedP = new Promise((resolve) => {
        clientWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'client:approved') resolve(msg);
        });
      });
      hostWs.send(JSON.stringify({ type: 'host:approval_decision', approved: true, mode: 'full_control' }));
      const approved = await approvedP;
      assert.equal(approved.hostId, identity.hostId);
      assert.equal('hostSecret' in approved, false);

      // Host session:close must clear active/pending client slots & close old client so a new LAN client can join immediately
      const clientClosedMsgP = new Promise((resolve) => {
        const handler = (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'session:closed') {
            clientWs.off('message', handler);
            resolve(msg);
          }
        };
        clientWs.on('message', handler);
      });
      const clientWsClosedP = new Promise((resolve) => clientWs.once('close', resolve));
      hostWs.send(JSON.stringify({ type: 'session:close', reason: 'evicted_by_relay' }));
      const closedMsg = await clientClosedMsgP;
      assert.equal(closedMsg.reason, 'evicted_by_relay');
      await clientWsClosedP;

      const clientWs2 = new WebSocket(`ws://127.0.0.1:${freePort}/ws/signaling`);
      await new Promise((resolve) => clientWs2.once('open', resolve));
      const waiting2P = new Promise((resolve) => {
        clientWs2.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'client:waiting_approval' || msg.type === 'error') resolve(msg);
        });
      });
      const approvalReq2P = new Promise((resolve) => {
        hostWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'host:approval_request') resolve(msg);
        });
      });
      clientWs2.send(JSON.stringify({ type: 'client:join', code: created.code, deviceLabel: 'Pixel-2' }));
      const waiting2 = await waiting2P;
      assert.equal(waiting2.type, 'client:waiting_approval');
      const approvalReq2 = await approvalReq2P;
      assert.equal(approvalReq2.client.deviceLabel, 'Pixel-2');

      clientWs2.close();
      hostWs.close();
    } finally {
      lanMgr.stopLocalSignalingServer();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 9b. Dual-mode channel policy ensures LAN traffic in remote mode is NOT capped at 8 Mbps or forced to use STUN/TURN
  assert.equal(resolveEffectiveChannel({ activeSignalingChannel: 'lan', signalingMode: 'remote' }), 'lan');
  assert.equal(resolvePolicyBitrateCapKbps({ activeSignalingChannel: 'lan', signalingMode: 'remote' }), 35000);
  assert.equal(resolvePolicyBitrateCapKbps({ activeSignalingChannel: 'relay', signalingMode: 'remote' }), 12000);

  const dualLanNoStun = resolveEffectiveLanNoStun({
    activeSignalingChannel: 'lan',
    signalingMode: 'remote',
    lanNoStun: false,
    activePeerIsOverlay: false,
  });
  assert.equal(dualLanNoStun, true);
  assert.equal(
    isLanLikeConnection({
      isRelay: resolveEffectiveChannel({ activeSignalingChannel: 'lan', signalingMode: 'remote' }) === 'relay',
      lanNoStun: dualLanNoStun,
      activePeerIsOverlay: false,
    }),
    true
  );
  assert.deepEqual(
    resolveChannelIceServers({
      activeSignalingChannel: 'lan',
      signalingMode: 'remote',
      lanNoStun: false,
      activePeerIsOverlay: false,
      remoteIceServers: [{ urls: 'turn:relay.example.com:3478' }],
      customIceServers: [{ urls: 'stun:stun.example.com:3478' }],
    }),
    []
  );
  assert.equal(
    computeTieredVideoBitrates({
      isRelay: false,
      lanNoStun: dualLanNoStun,
      activePeerIsOverlay: false,
      fps: 60,
      resolution: '1080p',
    }).maxKbps,
    22000
  );

  const dualRelayIce = resolveChannelIceServers({
    activeSignalingChannel: 'relay',
    signalingMode: 'remote',
    lanNoStun: false,
    activePeerIsOverlay: false,
    remoteIceServers: [{ urls: 'turn:relay.example.com:3478' }],
    customIceServers: [],
  });
  assert.equal(dualRelayIce.length, 1);
  assert.equal(dualRelayIce[0].urls, 'turn:relay.example.com:3478');

  // 9c. Structural guards in host.js for PR 3 dual signaling
  const hostSrc = fs.readFileSync(hostJsPath, 'utf8');
  assert.ok(hostSrc.includes('relaySignalingClient'));
  assert.ok(hostSrc.includes('localSignalingClient'));
  assert.ok(hostSrc.includes('ws://127.0.0.1:'));
  assert.ok(hostSrc.includes('resolvePolicyBitrateCapKbps'));
  assert.ok(hostSrc.includes('resolveChannelIceServers'));
  assert.ok(hostSrc.includes('enableLocalLanAlongsideRelay'));

  // 9d. Encoder diagnostics: the snapshot must record facts only, never decide.
  const encoderDiagPath = path.join(rootDir, 'electron', 'modules', 'encoder-diagnostics.cjs');
  assert.ok(fs.existsSync(encoderDiagPath), 'encoder-diagnostics.cjs should exist');
  delete require.cache[require.resolve(encoderDiagPath)];
  const encoderDiag = require(encoderDiagPath);

  const empty = encoderDiag.getEncoderDiagnostics();
  assert.equal(empty.encoder, null);
  assert.equal(empty.powerEfficientEncoder, null);
  assert.equal(empty.at, null);

  const stored = encoderDiag.updateEncoderDiagnostics({
    encoder: 'OpenH264',
    hw: false,
    codec: 'H264',
    profile: '42e01f',
    txFps: 30,
    encodeMs: 12.4,
    w: 1440,
    h: 900,
    txKbps: 176,
    limit: 'bandwidth',
    contentHint: 'detail',
  });
  assert.equal(stored.encoder, 'OpenH264');
  assert.equal(stored.powerEfficientEncoder, false);
  assert.equal(stored.codec, 'H264');
  assert.equal(stored.frameWidth, 1440);
  assert.equal(stored.frameHeight, 900);
  assert.equal(stored.fps, 30);
  assert.equal(stored.encodeMs, 12.4);
  assert.equal(stored.txKbps, 176);
  assert.equal(stored.qualityLimitationReason, 'bandwidth');
  assert.equal(stored.contentHint, 'detail');
  assert.ok(typeof stored.at === 'number' && stored.at > 0);

  // Rejected / malformed input must not corrupt the snapshot or throw.
  encoderDiag.updateEncoderDiagnostics(null);
  assert.equal(encoderDiag.getEncoderDiagnostics().encoder, 'OpenH264');
  encoderDiag.updateEncoderDiagnostics({ encoder: '   ', w: Number.NaN, h: 'x' });
  const cleaned = encoderDiag.getEncoderDiagnostics();
  assert.equal(cleaned.encoder, null, 'blank strings become null');
  assert.equal(cleaned.frameWidth, null, 'NaN dimensions become null');
  assert.equal(cleaned.frameHeight, null);

  encoderDiag.clearEncoderDiagnostics();
  assert.equal(encoderDiag.getEncoderDiagnostics().encoder, null);

  // The health endpoint must expose it, and the renderer must feed it.
  // The endpoint now calls getEncoderDiagnostics() directly (top-level require)
  // instead of a per-request require, so assert the behaviour rather than one
  // exact spelling.
  const lanSrc = fs.readFileSync(path.join(rootDir, 'electron', 'modules', 'lan-server.cjs'), 'utf8');
  assert.ok(lanSrc.includes('encoder-diagnostics.cjs'), 'health endpoint reads encoder diagnostics');
  assert.ok(
    lanSrc.includes('encoder: getEncoderDiagnostics()') || lanSrc.includes('encoder: encoderDiag'),
    'health payload carries encoder section'
  );
  assert.ok(hostSrc.includes('reportEncoderDiag'), 'renderer reports encoder diagnostics');
  assert.ok(hostSrc.includes('lastEncoderDiagAt'), 'renderer throttles encoder reports');
}

// 10. Trusted reconnect: a valid token must never be answered with TOKEN_INVALID
// merely because the host has no room yet (e.g. right after a restart).
async function runTrustedReconnectTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-reconnect-test-'));
  const store = createTrustStore({ userDataDir: tmpDir });
  store.getOrCreateHostIdentity();

  let wakeCount = 0;
  const lanMgr = createLanServerManager({
    appVersion: '0.10.2-test',
    trustStore: store,
    getMainWindow: () => null,
    getHasActiveSession: () => false,
    getAuthoritativeControl: () => false,
    getAirDeskDownloadsDir: () => tmpDir,
    sanitizeFileName: (n) => n,
    allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
    onWakeHostForReconnect: () => {
      wakeCount += 1;
    },
    reconnectWaitMs: 250,
  });

  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });

  const wsUrl = `ws://127.0.0.1:${freePort}/ws/signaling`;

  function openWs() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  }

  // Resolves with the first message matching pred, or rejects on timeout.
  function nextMessage(ws, pred, timeoutMs = 4000, label = 'message') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for ' + label)),
        timeoutMs
      );
      const onMsg = (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (pred(msg)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(msg);
        }
      };
      ws.on('message', onMsg);
    });
  }

  const lanSrvInfo = await lanMgr.startLocalSignalingServer(freePort);
  const opened = [];
  try {
    const issued = store.issueToken({
      mode: 'full_control',
      deviceLabel: 'Test Phone',
      platformHint: 'Android App',
      ipMasked: '100.93.120.12',
      source: 'lan',
    });

    // 10a. Valid token + no room + wake succeeds: client attaches without a code.
    {
      const before = wakeCount;
      const clientWs = await openWs();
      opened.push(clientWs);
      clientWs.send(
        JSON.stringify({
          type: 'client:join',
          sessionToken: issued.sessionToken,
          deviceLabel: 'Test Phone',
          platformHint: 'Android App',
        })
      );

      // Wait for the host to be woken, then create the room like startHost() would.
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(wakeCount, before + 1, 'a valid token must wake the host');

      const hostWs = await openWs();
      opened.push(hostWs);
      const hostCreatedP = nextMessage(hostWs, (m) => m.type === 'host:created', 4000, 'host:created');
      hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'RestartedHost', localHostToken: lanSrvInfo.localHostToken }));
      await hostCreatedP;

      const approved = await nextMessage(clientWs, (m) => m.type === 'client:approved', 4000, 'client:approved');
      assert.equal(approved.reconnected, true);
      assert.equal(approved.mode, 'full_control');
      assert.equal(approved.sessionToken, issued.sessionToken);
      assert.equal(approved.hostLabel, 'RestartedHost');
      hostWs.close();
    }

    // 10b. Valid token + no room + wake times out: HOST_OFFLINE/retryable, never
    // TOKEN_INVALID, so the Android client keeps its token.
    {
      const before = wakeCount;
      const clientWs = await openWs();
      opened.push(clientWs);
      clientWs.send(
        JSON.stringify({
          type: 'client:join',
          sessionToken: issued.sessionToken,
          deviceLabel: 'Test Phone',
        })
      );
      const err = await nextMessage(clientWs, (m) => m.type === 'error', 4000, 'error');
      assert.equal(err.code, 'HOST_OFFLINE', 'must not be TOKEN_INVALID');
      assert.equal(err.retryable, true);
      assert.ok(wakeCount > before, 'still wakes the host before giving up');
      assert.equal(store.getValidTokenRecord(issued.sessionToken) !== null, true);
      clientWs.close();
    }

    // 10c. Invalid token: TOKEN_INVALID immediately, and never wakes the host.
    {
      const before = wakeCount;
      const clientWs = await openWs();
      opened.push(clientWs);
      clientWs.send(
        JSON.stringify({
          type: 'client:join',
          sessionToken: 'f'.repeat(32),
          deviceLabel: 'Attacker',
        })
      );
      const err = await nextMessage(clientWs, (m) => m.type === 'error', 4000, 'error');
      assert.equal(err.code, 'TOKEN_INVALID');
      assert.equal(err.retryable, undefined, 'invalid token is not retryable');
      assert.equal(wakeCount, before, 'an invalid token must not wake the host');
      clientWs.close();
    }

    // 10d. Client disconnects while parked: no throw, and a later host:create
    // must not write to the dead socket.
    {
      const clientWs = await openWs();
      opened.push(clientWs);
      clientWs.send(
        JSON.stringify({
          type: 'client:join',
          sessionToken: issued.sessionToken,
          deviceLabel: 'Test Phone',
        })
      );
      await new Promise((r) => setTimeout(r, 60));
      clientWs.close();
      await new Promise((r) => setTimeout(r, 60));

      const hostWs = await openWs();
      opened.push(hostWs);
      const hostCreatedP = nextMessage(hostWs, (m) => m.type === 'host:created', 4000, 'host:created');
      hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'LateHost', localHostToken: lanSrvInfo.localHostToken }));
      await hostCreatedP;

      // The host must NOT receive a reconnect for the vanished client.
      // Collect any reconnect message that arrives during a short window; a
      // plain timer is used so the "nothing arrived" case is not an error.
      const reconnects = [];
      const onHostMsg = (raw) => {
        try {
          const m = JSON.parse(raw.toString('utf8'));
          if (m.type === 'host:client_reconnected') reconnects.push(m);
        } catch {}
      };
      hostWs.on('message', onHostMsg);
      await new Promise((r) => setTimeout(r, 500));
      hostWs.off('message', onHostMsg);
      assert.equal(reconnects.length, 0, 'a disconnected waiter must not attach');
      hostWs.close();
    }

    // 10e. Two valid waiters parked, then host:create: the first is approved,
    // the second is told the host is taken - and neither keeps a dangling timer
    // (stopLocalSignalingServer would otherwise have work left to clean up).
    {
      const secondToken = store.issueToken({
        mode: 'view_only',
        deviceLabel: 'Second Phone',
        platformHint: 'Android App',
        ipMasked: '100.93.120.13',
        source: 'lan',
      });

      const clientA = await openWs();
      const clientB = await openWs();
      opened.push(clientA, clientB);

      clientA.send(
        JSON.stringify({
          type: 'client:join',
          sessionToken: issued.sessionToken,
          deviceLabel: 'Test Phone',
        })
      );
      // Give A a head start so it is unambiguously first in the waiter set.
      await new Promise((r) => setTimeout(r, 60));
      clientB.send(
        JSON.stringify({
          type: 'client:join',
          sessionToken: secondToken.sessionToken,
          deviceLabel: 'Second Phone',
        })
      );
      await new Promise((r) => setTimeout(r, 60));

      const approvedAP = nextMessage(clientA, (m) => m.type === 'client:approved', 4000, 'approved A');
      const busyBP = nextMessage(
        clientB,
        (m) => m.type === 'error' && /已有设备正在连接/.test(String(m.message || '')),
        4000,
        'busy B'
      );

      const hostWs = await openWs();
      opened.push(hostWs);
      const hostCreatedP = nextMessage(hostWs, (m) => m.type === 'host:created', 4000, 'host:created');
      hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'TwoWaiterHost', localHostToken: lanSrvInfo.localHostToken }));
      await hostCreatedP;

      const approvedA = await approvedAP;
      assert.equal(approvedA.reconnected, true);
      assert.equal(approvedA.sessionToken, issued.sessionToken);

      const busyB = await busyBP;
      assert.ok(
        !busyB.code || busyB.code !== 'TOKEN_INVALID',
        'the loser must not be told its token is invalid'
      );

      // B's token must survive: it was never invalid, the host was just busy.
      assert.ok(
        store.getValidTokenRecord(secondToken.sessionToken) !== null,
        'the second device keeps its valid token'
      );

      // No dangling waiters or timers left behind.
      const pendingAfter = lanMgr.getPendingTrustedWaiterCount();
      assert.equal(pendingAfter, 0, 'no waiter may be left parked after a drain');

      clientA.close();
      clientB.close();
      hostWs.close();
    }
  } finally {
    for (const ws of opened) {
      try {
        ws.close();
      } catch {}
    }
    lanMgr.stopLocalSignalingServer();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runTrustedReconnectTests();
// 11. Direct LAN/Tailscale unattended fixed-password login (with wake-on-auth)
async function runDirectUnattendedPasswordTests() {
  const crypto = require('crypto');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-lan-pw-test-'));
  const store = createTrustStore({ userDataDir: tmpDir });
  const identity = store.getOrCreateHostIdentity();

  let wakeCount = 0;
  const lanMgr = createLanServerManager({
    appVersion: '0.11.0-test',
    trustStore: store,
    getMainWindow: () => null,
    getHasActiveSession: () => false,
    getAuthoritativeControl: () => false,
    getAirDeskDownloadsDir: () => tmpDir,
    sanitizeFileName: (n) => n,
    allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
    onWakeHostForReconnect: () => {
      wakeCount += 1;
    },
    reconnectWaitMs: 300,
  });

  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });

  const wsUrl = `ws://127.0.0.1:${freePort}/ws/signaling`;
  function openWs() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  }
  function nextMessage(ws, pred, timeoutMs = 4000, label = 'message') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), timeoutMs);
      const onMsg = (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (pred(msg)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(msg);
        }
      };
      ws.on('message', onMsg);
    });
  }
  function computeProof(password, chal) {
    const derived = crypto.scryptSync(password, Buffer.from(chal.salt, 'hex'), chal.dkLen, {
      N: chal.n,
      r: chal.r,
      p: chal.p,
    });
    return crypto
      .createHmac('sha256', derived)
      .update(`airdesk-pw-v1:${chal.hostId}:${chal.challengeId}:${chal.nonce}`)
      .digest('hex');
  }

  const lanSrvInfo = await lanMgr.startLocalSignalingServer(freePort);
  const opened = [];
  try {
    // 11a. Password not enabled -> PASSWORD_DISABLED
    {
      const c = await openWs();
      opened.push(c);
      c.send(JSON.stringify({ type: 'client:join', authMode: 'password', deviceLabel: 'Phone' }));
      const err = await nextMessage(c, (m) => m.type === 'error', 4000, 'PASSWORD_DISABLED');
      assert.equal(err.code, 'PASSWORD_DISABLED');
      assert.equal(wakeCount, 0);
      c.close();
    }

    // Enable unattended password
    const setRes = store.setUnattendedPassword('MySecretPass123');
    assert.equal(setRes.ok, true);

    // /api/discover advertises unattendedPasswordEnabled = true
    {
      const res = await fetch(`http://127.0.0.1:${freePort}/api/discover`);
      const body = await res.json();
      assert.equal(body.unattendedPasswordEnabled, true);
      assert.equal(body.hostId, identity.hostId);
    }

    // 11b. Wrong password -> PASSWORD_INVALID, does not wake host
    {
      const c = await openWs();
      opened.push(c);
      c.send(JSON.stringify({ type: 'client:join', authMode: 'password', deviceLabel: 'Phone' }));
      const chal = await nextMessage(c, (m) => m.type === 'client:password_challenge', 4000, 'challenge');
      const badProof = computeProof('WrongPassword999', chal);
      c.send(JSON.stringify({ type: 'client:password_response', challengeId: chal.challengeId, proof: badProof }));
      const err = await nextMessage(c, (m) => m.type === 'error', 4000, 'PASSWORD_INVALID');
      assert.equal(err.code, 'PASSWORD_INVALID');
      assert.equal(wakeCount, 0);
      c.close();
    }

    // 11c. Valid password + NO room yet -> wakes host, issues full_control token, attaches on host:create
    {
      const c = await openWs();
      opened.push(c);
      c.send(JSON.stringify({ type: 'client:join', authMode: 'password', deviceLabel: 'Travel Phone' }));
      const chal = await nextMessage(c, (m) => m.type === 'client:password_challenge', 4000, 'challenge');
      const goodProof = computeProof('MySecretPass123', chal);
      c.send(JSON.stringify({ type: 'client:password_response', challengeId: chal.challengeId, proof: goodProof }));

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(wakeCount, 1, 'verified password login must wake host when no room exists');

      const hostWs = await openWs();
      opened.push(hostWs);
      const createdP = nextMessage(hostWs, (m) => m.type === 'host:created', 4000, 'host:created');
      const reconnectedP = nextMessage(hostWs, (m) => m.type === 'host:client_reconnected', 4000, 'reconnected');
      const approvedP = nextMessage(c, (m) => m.type === 'client:approved', 4000, 'approved');
      hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'HomeDesktop', localHostToken: lanSrvInfo.localHostToken }));
      await createdP;

      const approved = await approvedP;
      assert.equal(approved.mode, 'full_control');
      assert.equal(approved.hostId, identity.hostId);
      assert.ok(typeof approved.sessionToken === 'string' && approved.sessionToken.length >= 16);
      assert.ok(store.getValidTokenRecord(approved.sessionToken) !== null);
      const rec = await reconnectedP;
      assert.equal(rec.mode, 'full_control');

      c.close();
      hostWs.close();
    }
  } finally {
    for (const ws of opened) {
      try {
        ws.close();
      } catch {}
    }
    lanMgr.stopLocalSignalingServer();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 11. Main-loop freeze watchdog (worker_threads) & /api/health CloseWait hardening
async function runMainLoopWatchdogAndHealthTests() {
  const { createMainLoopWatchdog } = require('../electron/modules/main-loop-watchdog.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-watchdog-test-'));
  const watchdog = createMainLoopWatchdog({
    userDataDir: tmpDir,
    tickIntervalMs: 40,
    pollIntervalMs: 40,
    stallThresholdMs: 120,
    logThrottleMs: 100,
    registerSingleton: true,
  });

  try {
    watchdog.start();
    watchdog.setSessionActive(true);
    // Let the worker thread boot cleanly before inducing a synthetic stall.
    await new Promise((r) => setTimeout(r, 150));

    // Deliberately block the main event loop inside a traced IPC call.
    watchdog.traceSync('airdesk:set-session-active', () => {
      const end = Date.now() + 320;
      while (Date.now() < end) {}
    });

    // Give the worker thread a moment to flush the freeze + recovery entries.
    await new Promise((r) => setTimeout(r, 150));

    const diag = watchdog.getDiagnostics();
    assert.equal(diag.running, true);
    assert.ok(diag.freezeCount >= 1, 'worker must detect main-loop freeze');
    assert.ok(diag.maxLagMs >= 120, 'maxLagMs should capture the blocked duration');
    assert.equal(diag.activeIpc, 'idle', 'activeIpc must reset after IPC exits');
    assert.equal(diag.lastIpc, 'airdesk:set-session-active');

    const logContent = fs.readFileSync(diag.logPath, 'utf8');
    assert.ok(logContent.includes('MAIN_LOOP_FREEZE'), 'freeze entry must be logged to disk');
    assert.ok(
      logContent.includes('activeIpc=airdesk:set-session-active'),
      'freeze log must pinpoint the blocking IPC'
    );
    assert.ok(logContent.includes('hasActiveSession=true'));

    // Also verify /api/health exposes mainLoop diagnostics and Connection: close.
    const store = createTrustStore({ userDataDir: tmpDir });
    store.getOrCreateHostIdentity();
    const lanMgr = createLanServerManager({
      appVersion: '0.10.2-test',
      trustStore: store,
      getMainWindow: () => null,
      getHasActiveSession: () => true,
      getAuthoritativeControl: () => true,
      getAirDeskDownloadsDir: () => tmpDir,
      sanitizeFileName: (n) => n,
      allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
      maxFileTransferBytes: 1024 * 1024,
      buildEmbeddedMobileClientHtml: () => '<html></html>',
    });
    const freePort = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        srv.close((err) => (err ? reject(err) : resolve(addr.port)));
      });
    });
    await lanMgr.startLocalSignalingServer(freePort);
    try {
      const res = await fetch(`http://127.0.0.1:${freePort}/api/health`);
      assert.equal(res.status, 200);
      assert.equal((res.headers.get('connection') || '').toLowerCase(), 'close');
      const body = await res.json();
      assert.ok(body.mainLoop && typeof body.mainLoop.freezeCount === 'number');
      assert.ok(body.mainLoop.freezeCount >= 1);
      assert.equal(body.mainLoop.lastIpc, 'airdesk:set-session-active');
    } finally {
      lanMgr.stopLocalSignalingServer();
    }
  } finally {
    watchdog.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runDirectUnattendedPasswordTests();

await runMainLoopWatchdogAndHealthTests();

// 4. traceAsync 并发交错时 activeIpc 不得残留过期值
async function runTraceAsyncInterleaveTests() {
  const { createMainLoopWatchdog } = require('../electron/modules/main-loop-watchdog.cjs');
  const watchdog = createMainLoopWatchdog({ userDataDir: null, registerSingleton: false });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    // 场景：A 先进入且先退出，B 后进入且仍在跑。
    // 旧实现退出时把"进入前的 prev"写回，会把正在跑的 B 抹成 prev，
    // 并且全部结束后永久残留 A 的名字。
    const a = watchdog.traceAsync('airdesk:check-firewall', async () => {
      await sleep(20);
    });
    await sleep(5);
    const b = watchdog.traceAsync('airdesk:usb-direct-setup', async () => {
      await sleep(120);
    });

    await sleep(50);
    const midActive = watchdog.getDiagnostics().activeIpc;
    assert.equal(midActive, 'airdesk:usb-direct-setup', 'a finished IPC must not clobber the running one');

    await Promise.all([a, b]);
    assert.equal(watchdog.getDiagnostics().activeIpc, 'idle', 'activeIpc must end at idle');
  } finally {
    watchdog.stop();
  }
}

await runTraceAsyncInterleaveTests();

// 5. 虚拟音频切换/恢复必须串行，不能并发交错覆盖默认设备
async function runVirtualAudioSerializationTests() {
  const events = [];
  let depth = 0;
  let maxDepth = 0;

  const orig = cp.execFile;
  // 打桩必须在 require 之前：virtual-audio.cjs 在模块顶层解构了 execFile，
  // 先加载再替换 cp.execFile 是无效的（拿到的是旧引用）。
  // 打桩：列表 120ms、设置 40ms，故意拉大交错窗口
  cp.execFile = function (file, args, opts, cb) {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const action = args[0];
    depth += 1;
    maxDepth = Math.max(maxDepth, depth);
    events.push('start:' + action);
    const delay = action === '--audio-list' ? 120 : 40;
    setTimeout(() => {
      depth -= 1;
      events.push('end:' + action);
      const payload =
        action === '--audio-list'
          ? { ok: true, devices: [{ id: 'cable-1', name: 'CABLE Input' }], defaultId: 'speaker-1' }
          : { ok: true };
      cb(null, JSON.stringify(payload), '');
    }, delay);
  };

  const vaPath = require.resolve('../electron/modules/virtual-audio.cjs');
  delete require.cache[vaPath];
  // virtual-audio.cjs is Windows-only and short-circuits with ok:false on other
  // platforms. The serialization logic under test (execFile interleaving) is
  // platform-independent, so pretend to be win32 instead of skipping the test.
  const origVaPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const { createVirtualAudioManager } = require('../electron/modules/virtual-audio.cjs');
    const mgr = createVirtualAudioManager({ resolveWinHelperExePath: () => 'fake-helper.exe' });

    // 两次 enable 同时发起（真机上是快速重复点击"开启虚拟音频"）。
    // 必须用两个 enable：enable+disable 里的 disable 立即走 restore 分支、
    // 不 await，天然不会交错，测不出有没有串行。
    const [on1, on2] = await Promise.all([
      mgr.setVirtualAudioRoute(true),
      mgr.setVirtualAudioRoute(true),
    ]);
    assert.equal(on1.ok, true);
    assert.equal(on1.active, true);
    assert.equal(on1.switched, true, 'first enable must actually switch the device');
    assert.equal(on2.ok, true);
    assert.equal(on2.active, true);
    assert.equal(on2.switched, false, 'second enable must see the already-active device');
    assert.equal(maxDepth, 1, 'helper invocations must never overlap (got depth ' + maxDepth + ')');

    // 关掉后应恢复到原默认设备
    const off = await mgr.setVirtualAudioRoute(false);
    assert.equal(off.ok, true);
    assert.equal(off.active, false);
    assert.equal(off.restored, true, 'restore must bring back the original default device');
    assert.equal(maxDepth, 1);
  } finally {
    if (origVaPlatform) Object.defineProperty(process, 'platform', origVaPlatform);
    cp.execFile = orig;
    delete require.cache[vaPath];
  }
}

await runVirtualAudioSerializationTests();

async function runLanSilentReattachTests() {
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const { createLanServerManager } = require('../electron/modules/lan-server.cjs');
  const { WebSocket } = require('ws');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-reattach-test-'));
  const trustStore = createTrustStore({ userDataDir: tmpDir });
  const issued = trustStore.issueToken({
    mode: 'full_control',
    deviceLabel: 'Pixel Test',
    platformHint: 'Android App',
    ipMasked: '100.93.120.12',
    source: 'lan',
  });
  const mgr = createLanServerManager({
    appVersion: '0.11.0',
    trustStore,
    getMainWindow: () => null,
    getHasActiveSession: () => true,
    getAuthoritativeControl: () => true,
    getAirDeskDownloadsDir: () => tmpDir,
    sanitizeFileName: (n) => n,
    allocateUniqueFilePath: (d, n) => path.join(d, n),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
    clientGracePeriodMs: 180,
  });

  const info = await mgr.startLocalSignalingServer(0);
  const port = info.port;
  const localHostToken = info.localHostToken;
  const wsUrl = `ws://127.0.0.1:${port}/ws/signaling`;

  const connectWs = () =>
    new Promise((resolve, reject) => {
      const sock = new WebSocket(wsUrl);
      const queue = [];
      const waiters = [];
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (waiters.length > 0) {
          waiters.shift()(msg);
        } else {
          queue.push(msg);
        }
      });
      sock.nextMsg = (timeoutMs = 2000) =>
        new Promise((res, rej) => {
          if (queue.length > 0) return res(queue.shift());
          const t = setTimeout(() => rej(new Error('timeout waiting ws msg')), timeoutMs);
          waiters.push((m) => {
            clearTimeout(t);
            res(m);
          });
        });
      sock.once('open', () => resolve(sock));
      sock.once('error', reject);
    });

  let hostWs, client1, client2, client3;
  try {
    hostWs = await connectWs();
    hostWs.send(JSON.stringify({ type: 'host:create', localHostToken, hostLabel: 'DeskTest' }));
    const created = await hostWs.nextMsg();
    assert.equal(created.type, 'host:created');

    // 1. Initial trusted join
    client1 = await connectWs();
    client1.send(JSON.stringify({
      type: 'client:join',
      sessionToken: issued.sessionToken,
      deviceLabel: 'Pixel Test',
      platformHint: 'Android App',
    }));
    const approved1 = await client1.nextMsg();
    assert.equal(approved1.type, 'client:approved');
    assert.equal(approved1.reattached, false);
    const hostMsg1 = await hostWs.nextMsg();
    assert.equal(hostMsg1.type, 'host:client_reconnected');

    // 2. Abrupt drop + silent reattach within grace period (180ms)
    client1.terminate();
    await new Promise((r) => setTimeout(r, 40));
    client2 = await connectWs();
    client2.send(JSON.stringify({
      type: 'client:join',
      sessionToken: issued.sessionToken,
      deviceLabel: 'Pixel Test',
      platformHint: 'Android App',
      attachExisting: true,
    }));
    const approved2 = await client2.nextMsg();
    assert.equal(approved2.type, 'client:approved');
    assert.equal(approved2.reattached, true, 'reattach within grace window must set reattached=true');
    const hostMsg2 = await hostWs.nextMsg();
    assert.equal(
      hostMsg2.type,
      'host:client_reattached',
      'host must receive host:client_reattached instead of host:client_disconnected'
    );

    // 3. Abrupt drop + let grace period expire -> host must receive host:client_disconnected
    client2.terminate();
    const hostMsg3 = await hostWs.nextMsg(1000);
    assert.equal(hostMsg3.type, 'host:client_disconnected');

    // 4. Explicit session:close -> immediate disconnect without waiting grace period
    client3 = await connectWs();
    client3.send(JSON.stringify({
      type: 'client:join',
      sessionToken: issued.sessionToken,
      deviceLabel: 'Pixel Test',
      platformHint: 'Android App',
    }));
    await client3.nextMsg();
    await hostWs.nextMsg();
    const t0 = Date.now();
    client3.send(JSON.stringify({ type: 'session:close', reason: 'user_exit' }));
    const hostMsg4 = await hostWs.nextMsg(500);
    assert.equal(hostMsg4.type, 'host:client_disconnected');
    assert.ok(Date.now() - t0 < 140, 'explicit session:close must disconnect immediately');
  } finally {
    try { client1 && client1.close(); } catch {}
    try { client2 && client2.close(); } catch {}
    try { client3 && client3.close(); } catch {}
    try { hostWs && hostWs.close(); } catch {}
    mgr.stopLocalSignalingServer();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runElevatedPipeReconnectTests() {
  const net = require('net');
  const EventEmitter = require('events');
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const origCreateConnection = net.createConnection;
  const origExistsSync = fs.existsSync;
  const origReadFileSync = fs.readFileSync;
  const nhPath = require.resolve('../electron/modules/native-helper.cjs');
  delete require.cache[nhPath];

  let connectCalls = 0;
  const sockets = [];
  class FakePipeSocket extends EventEmitter {
    constructor() {
      super();
      this.writable = true;
      this.destroyed = false;
      this.writableEnded = false;
      this.writes = [];
    }
    write(chunk, cb) {
      this.writes.push(String(chunk));
      if (typeof cb === 'function') cb();
      return true;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.writable = false;
      this.emit('close');
    }
  }

  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    fs.existsSync = (p) => (String(p).includes('pipe.secret') ? true : origExistsSync(p));
    fs.readFileSync = (p, enc) =>
      String(p).includes('pipe.secret') ? '0123456789abcdef0123456789abcdef' : origReadFileSync(p, enc);
    net.createConnection = () => {
      connectCalls += 1;
      const sock = new FakePipeSocket();
      sockets.push(sock);
      const attempt = connectCalls;
      setImmediate(() => {
        if (attempt === 2) {
          // Simulate transient service restart failure on first reconnect attempt
          sock.emit('error', new Error('ENOENT'));
          sock.destroy();
          return;
        }
        sock.emit('connect');
        setImmediate(() => {
          sock.emit('data', Buffer.from(JSON.stringify({ event: 'elevated_ready', compactProto: true }) + '\n'));
        });
      });
      return sock;
    };

    const { createNativeHelperManager } = require('../electron/modules/native-helper.cjs');
    const mgr = createNativeHelperManager({
      app: { isPackaged: false, getPath: () => os.tmpdir() },
      appRootDir: os.tmpdir(),
      getMainWindow: () => null,
      getIsQuitting: () => false,
      getAuthoritativeControl: () => true,
      getHasActiveSession: () => false,
      onPhysicalOverride: null,
      activePressedKeys: new Set(),
      activePressedMouseButtons: new Set(),
      elevatedReconnectDelaysMs: [20, 30, 50],
    });

    const firstOk = await mgr.connectElevatedPipe(500);
    assert.equal(firstOk, true);
    assert.equal(connectCalls, 1);

    // Unexpected pipe drop -> attempt #2 fails, attempt #3 succeeds automatically
    sockets[0].destroy();
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(connectCalls, 3, 'elevated pipe must auto-reconnect after transient drop');
    assert.equal(mgr.isHelperReady(), true, 'elevated pipe must be ready after auto-reconnect');

    // shutdown() must cancel further reconnects
    mgr.shutdown();
    const callsAfterShutdown = connectCalls;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(connectCalls, callsAfterShutdown, 'no reconnect attempts after shutdown()');
  } finally {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    net.createConnection = origCreateConnection;
    fs.existsSync = origExistsSync;
    fs.readFileSync = origReadFileSync;
    delete require.cache[nhPath];
  }
}

await runLanSilentReattachTests();
await runElevatedPipeReconnectTests();



async function runViewerPhase1Tests() {
  const { createViewerStore, hostTokenKey } = require('../electron/modules/viewer-store.cjs');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const viewerProto = await import('../renderer/modules/viewer-protocol.mjs');

  // 1. viewer-store: hostId-scoped token reuse across LAN & Tailscale + prefs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-viewer-store-'));
  try {
    const store1 = createViewerStore({ userDataDir: tmpDir });
    store1.upsertHost({
      hostId: 'm7yea4wu18zw',
      hostLabel: 'QIHAIDENGZI',
      lastLanIp: '192.168.0.172',
      lastLanPort: 47820,
      lastMode: 'direct',
      lastUsedMs: 1000,
    });
    store1.saveToken({
      hostId: 'm7yea4wu18zw',
      ip: '192.168.0.172',
      port: 47820,
      sessionToken: 'tok_v12_abc',
    });
    store1.updatePrefs({ preset: 'smooth', preferHevc: true });

    const store2 = createViewerStore({ userDataDir: tmpDir });
    assert.equal(store2.listHosts().length, 1);
    assert.equal(store2.listHosts()[0].hostLabel, 'QIHAIDENGZI');
    assert.equal(
      store2.getToken({ hostId: 'm7yea4wu18zw', ip: '192.168.0.172', port: 47820 }),
      'tok_v12_abc',
      'bound LAN endpoint must resolve saved token'
    );
    assert.equal(
      store2.getToken({ hostId: 'm7yea4wu18zw', ip: '100.127.63.64', port: 47820 }),
      null,
      'unbound IP spoofing same hostId must NOT receive the saved token (P0-1)'
    );
    // Sequence regression (P0-1 pre-save attack): simulating a pre-save to an
    // attacker IP (without hostId, as viewer.js now enforces) must NOT overwrite
    // the victim host profile nor unlock the victim token on a second getToken.
    store2.upsertHost({
      lastLanIp: '192.168.1.66',
      lastLanPort: 47820,
      lastMode: 'direct',
      lastUsedMs: 2000,
    });
    assert.equal(
      store2.getToken({ hostId: 'm7yea4wu18zw', ip: '192.168.1.66', port: 47820 }),
      null,
      'pre-save of an attacker IP must NOT unlock victim token on subsequent getToken'
    );
    const victimRow = store2.listHosts().find((h) => h.hostId === 'm7yea4wu18zw');
    assert.ok(
      victimRow && victimRow.lastLanIp === '192.168.0.172',
      'pre-save of an attacker IP must NOT overwrite the victim saved host lastLanIp'
    );
    store2.removeHost({ lastLanIp: '192.168.1.66', lastLanPort: 47820 });
    // Also verify viewer.js pre-save block does not pass unverified hostId.
    const viewerSrcForPreSave = fs.readFileSync(
      new URL('../renderer/viewer.js', import.meta.url),
      'utf8'
    );
    const preSaveMatch = viewerSrcForPreSave.match(
      /if \(!isEphemeralChoice && mode === 'direct' && ip\) \{[\s\S]*?viewerUpsertHost\(\{([\s\S]*?)\}\)/
    );
    assert.ok(preSaveMatch, 'viewer.js must contain the direct-mode pre-save block');
    assert.ok(
      !/\bhostId\b/.test(preSaveMatch[1]),
      'viewer.js pre-save must NOT pass unverified hostId before client:approved'
    );
    // Once the Tailscale endpoint is explicitly verified and saved, both endpoints resolve.
    store2.saveToken({
      hostId: 'm7yea4wu18zw',
      ip: '100.127.63.64',
      port: 47820,
      sessionToken: 'tok_v12_abc',
    });
    assert.equal(
      store2.getToken({ hostId: 'm7yea4wu18zw', ip: '100.127.63.64', port: 47820 }),
      'tok_v12_abc',
      'explicitly bound Tailscale IP must resolve token'
    );
    assert.equal(hostTokenKey(' m7yea4wu18zw '), 'host:m7yea4wu18zw');
    assert.equal(store2.getPrefs().preset, 'smooth');
    assert.equal(store2.getPrefs().preferHevc, true);

    store2.removeToken({ hostId: 'm7yea4wu18zw', ip: '100.127.63.64', port: 47820 });
    assert.equal(store2.getToken({ hostId: 'm7yea4wu18zw', ip: '100.127.63.64', port: 47820 }), null);
    // Regression: the token was saved under the LAN endpoint key. Removing it
    // via the Tailscale endpoint must not leave that key behind for the
    // getToken() legacy fallback to resurrect on the next connect.
    assert.equal(
      store2.getToken({ hostId: 'm7yea4wu18zw', ip: '192.168.0.172', port: 47820 }),
      null,
      'forgetting a host must purge every endpoint key it was saved under'
    );
    store2.removeHost({ hostId: 'm7yea4wu18zw' });
    assert.equal(store2.listHosts().length, 0);

    // removeHost() ("删除" in the saved-hosts list) must likewise drop the token
    // so a later manual connect to the same IP cannot silently auto-login.
    const store3 = createViewerStore({ userDataDir: tmpDir });
    store3.upsertHost({
      hostId: 'm7yea4wu18zw',
      hostLabel: 'QIHAIDENGZI',
      lastLanIp: '192.168.0.172',
      lastLanPort: 47820,
    });
    store3.saveToken({
      hostId: 'm7yea4wu18zw',
      ip: '192.168.0.172',
      port: 47820,
      sessionToken: 'tok_v12_abc',
    });
    store3.removeHost({ hostId: 'm7yea4wu18zw' });
    assert.equal(
      store3.getToken({ hostId: 'm7yea4wu18zw', ip: '192.168.0.172', port: 47820 }),
      null,
      'removeHost must purge the remembered token, not just the profile row'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. viewer-protocol: URL normalization, join payloads, letterbox coordinate mapping
  assert.equal(
    viewerProto.normalizeSignalingWsUrl({ mode: 'direct', ip: '100.127.63.64', port: 47820 }),
    'ws://100.127.63.64:47820/ws/signaling'
  );
  assert.equal(
    viewerProto.normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'https://relay.example.com/' }),
    'wss://relay.example.com/ws/signaling'
  );

  const pwJoin = viewerProto.buildViewerJoinPayload({
    deviceLabel: 'Laptop',
    hostId: 'm7yea4wu18zw',
    authMode: 'password',
  });
  assert.equal(pwJoin.authMode, 'password');
  assert.equal(pwJoin.hostId, 'm7yea4wu18zw');
  assert.equal(pwJoin.platformHint, 'Desktop Viewer');

  const reattachJoin = viewerProto.buildViewerJoinPayload({
    deviceLabel: 'Laptop',
    sessionToken: 'tok_123',
    hostId: 'm7yea4wu18zw',
    attachExisting: true,
  });
  assert.equal(reattachJoin.sessionToken, 'tok_123');
  assert.equal(reattachJoin.attachExisting, true);

  // Letterboxed 16:9 video inside 1000x1000 square container -> video renders at y=[218.75..781.25]
  const centerPt = viewerProto.computeNormalizedPoint({
    clientX: 500,
    clientY: 500,
    rect: { left: 0, top: 0, width: 1000, height: 1000 },
    videoWidth: 1920,
    videoHeight: 1080,
  });
  assert.deepEqual(centerPt, { x: 0.5, y: 0.5 });

  const topLetterboxPt = viewerProto.computeNormalizedPoint({
    clientX: 500,
    clientY: 100,
    rect: { left: 0, top: 0, width: 1000, height: 1000 },
    videoWidth: 1920,
    videoHeight: 1080,
  });
  assert.equal(topLetterboxPt.y, 0, 'top black bar clamps cleanly to y=0');
  assert.equal(viewerProto.mapMouseButton(0), 'left');
  assert.equal(viewerProto.mapMouseButton(2), 'right');
  assert.equal(viewerProto.clampWheelDelta(999), 500);
  assert.ok(viewerProto.VIEWER_SCENE_PRESETS.lan_ultra.maxBitrateKbps === 35000);

  // The viewer and the host must agree on the diagnostics channel name. host.js
  // dispatches on `diag:rx` and sends anything else to injectInput(), which
  // rejects it as an invalid payload — so a mismatched name fails silently and
  // the whole RTT/FPS/jitter readback never arrives.
  const viewerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'viewer.js'),
    'utf8'
  );
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  assert.ok(
    viewerSrc.includes("t: 'diag:rx'"),
    "viewer must send the `diag:rx` message type the host actually handles"
  );
  assert.ok(
    !/t:\s*'rx_diag'/.test(viewerSrc),
    'rx_diag is not a host-recognised message type'
  );
  assert.ok(hostSrc.includes("data.t === 'diag:rx'"), 'host must dispatch on diag:rx');

  // 3. scrypt + HMAC proof compatibility with trustStore.verifyPasswordChallenge
  const pwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-viewer-pw-'));
  try {
    const ts = createTrustStore({ userDataDir: pwDir });
    const identity = ts.getOrCreateHostIdentity();
    ts.setUnattendedPassword('MySecretPass123');
    const chal = ts.createPasswordChallenge({});
    assert.equal(chal.ok, true);
    const derived = crypto.scryptSync(
      Buffer.from('MySecretPass123', 'utf8'),
      Buffer.from(chal.salt, 'hex'),
      chal.dkLen,
      { N: chal.n, r: chal.r, p: chal.p, maxmem: 64 * 1024 * 1024 }
    );
    const proof = crypto
      .createHmac('sha256', derived)
      .update(`airdesk-pw-v1:${identity.hostId}:${chal.challengeId}:${chal.nonce}`)
      .digest('hex');
    const verified = ts.verifyPasswordChallenge({
      challengeId: chal.challengeId,
      proof,
      deviceLabel: 'Laptop',
      platformHint: 'Desktop Viewer',
      ipMasked: '100.x.x.x',
      source: 'lan',
    });
    assert.equal(verified.ok, true);
    assert.ok(verified.sessionToken.length > 10);
  } finally {
    fs.rmSync(pwDir, { recursive: true, force: true });
  }
}

await runViewerPhase1Tests();

async function runViewerPhase2Tests() {
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const viewerProto = await import('../renderer/modules/viewer-protocol.mjs');

  // 1. DataChannel labels must match host.js verbatim
  assert.equal(viewerProto.VIEWER_DC_LABELS.reliable, 'ctrl-reliable');
  assert.equal(viewerProto.VIEWER_DC_LABELS.unreliable, 'input-unreliable');
  assert.equal(viewerProto.VIEWER_DC_LABELS.file, 'file-transfer');

  // Asserting the constants alone is not enough: the constants could be right
  // while viewer.js hardcodes something else, or host.js could change its
  // dispatch labels and only the host side would move. Phase 1 shipped exactly
  // that mismatch (`reliable-ctrl` vs `ctrl-reliable`), which left host.js's
  // reliableDc null and silently killed perm / displays:list / policy. Check
  // both real sources agree.
  const hostJsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const viewerJsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  for (const label of ['ctrl-reliable', 'input-unreliable', 'file-transfer']) {
    assert.ok(
      hostJsSrc.includes(`dc.label === '${label}'`),
      `host.js must dispatch on the DataChannel label '${label}'`
    );
  }
  assert.ok(
    !/createDataChannel\(\s*'/.test(viewerJsSrc),
    'viewer.js must create channels from VIEWER_DC_LABELS, not hardcoded strings'
  );
  for (const stale of ['reliable-ctrl', 'unreliable-input']) {
    assert.ok(
      !viewerJsSrc.includes(stale) && !hostJsSrc.includes(stale),
      `stale Phase 1 channel label '${stale}' must not linger in either side`
    );
  }

  // 2. Policy payload builder for custom resolution / FPS / bitrate / latencyMode
  const ultra = viewerProto.buildViewerPolicyPayload({
    preset: 'office',
    resolution: 'native',
    fps: 60,
    maxBitrateKbps: 25000,
    latencyMode: 'ultra_low',
  });
  assert.equal(ultra.t, 'policy');
  assert.equal(ultra.resolution, 'native');
  assert.equal(ultra.fps, 60);
  assert.equal(ultra.maxBitrateKbps, 25000);
  assert.equal(ultra.contentHint, undefined);
  assert.equal(ultra.playoutDelayHintSec, 0);

  const sharp = viewerProto.buildViewerPolicyPayload({
    preset: 'smooth',
    resolution: '1080p',
    fps: 30,
    maxBitrateKbps: 8000,
    latencyMode: 'sharp_text',
  });
  assert.equal(sharp.contentHint, 'detail');
  assert.equal(sharp.playoutDelayHintSec, 0.035);

  // 3. Fullscreen hotkey capture rules + Ctrl+Alt+Shift+F escape hatch
  assert.equal(viewerProto.shouldCaptureViewerHotkey({ alt: true, code: 'Tab' }, true), true);
  assert.equal(viewerProto.shouldCaptureViewerHotkey({ code: 'MetaLeft' }, true), true);
  assert.equal(viewerProto.shouldCaptureViewerHotkey({ control: true, code: 'KeyW' }, true), true);
  assert.equal(viewerProto.shouldCaptureViewerHotkey({ alt: true, code: 'Tab' }, false), false);
  assert.equal(
    viewerProto.shouldCaptureViewerHotkey(
      { control: true, alt: true, shift: true, code: 'KeyF' },
      true
    ),
    false,
    'Ctrl+Alt+Shift+F must never be captured to remote host'
  );
  assert.equal(
    viewerProto.isViewerEscapeCombo({ control: true, alt: true, shift: true, code: 'KeyF' }),
    true
  );

  // The main process cannot import the renderer ES module, so it re-implements
  // the same interception rules in before-input-event. Two hand-maintained
  // copies of one rule set drift silently: the unit tests above only exercise
  // the protocol copy, so a change to main.cjs alone would stay green while the
  // escape hatch or an intercepted key quietly stopped working. Pin the main
  // process source to the same rule set.
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const captureBlock = mainSrc.slice(
    mainSrc.indexOf("on('before-input-event'"),
    mainSrc.indexOf("mainWindow.on('blur'")
  );
  assert.ok(captureBlock.length > 0, 'before-input-event block not found in main.cjs');
  for (const token of ['MetaLeft', 'MetaRight', 'F11', 'KeyW', 'KeyR']) {
    assert.ok(
      captureBlock.includes(token),
      `main.cjs before-input-event must still intercept ${token}`
    );
  }
  assert.ok(
    /input\.control && input\.alt && input\.shift && code === 'KeyF'/.test(captureBlock),
    'main.cjs must keep the Ctrl+Alt+Shift+F escape hatch'
  );
  assert.ok(
    captureBlock.includes('event.preventDefault()'),
    'main.cjs must call preventDefault so intercepted keys never reach the local window'
  );
  assert.ok(
    captureBlock.includes('viewerHotkeyCaptureActive'),
    'main.cjs must gate interception on the capture flag'
  );

  // 4. viewer-store persists custom tuning prefs across reloads
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-viewer-p2-'));
  try {
    const s1 = createViewerStore({ userDataDir: tmpDir });
    s1.updatePrefs({
      preset: 'lan_ultra',
      resolution: 'native',
      fps: 60,
      maxBitrateKbps: 35000,
      latencyMode: 'ultra_low',
    });
    const s2 = createViewerStore({ userDataDir: tmpDir });
    const p = s2.getPrefs();
    assert.equal(p.resolution, 'native');
    assert.equal(p.fps, 60);
    assert.equal(p.maxBitrateKbps, 35000);
    assert.equal(p.latencyMode, 'ultra_low');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runViewerPhase2Tests();

async function runViewerPhase3Tests() {
  const { discoverLanHosts, computeSubnetBroadcast } = require('../electron/modules/lan-discovery.cjs');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const { createLanServerManager } = require('../electron/modules/lan-server.cjs');
  const viewerProto = await import('../renderer/modules/viewer-protocol.mjs');

  // 1. Cursor shape allowlist normalization
  assert.equal(viewerProto.normalizeCursorShape('text'), 'text');
  assert.equal(viewerProto.normalizeCursorShape('ew-resize'), 'ew-resize');
  assert.equal(viewerProto.normalizeCursorShape('none'), 'none');
  assert.equal(viewerProto.normalizeCursorShape('url(javascript:alert(1))'), 'default');
  assert.equal(viewerProto.normalizeCursorShape(''), 'default');

  // 2. Subnet broadcast calculation
  assert.equal(computeSubnetBroadcast('192.168.1.42', '255.255.255.0'), '192.168.1.255');
  assert.equal(computeSubnetBroadcast('10.0.5.9', '255.255.0.0'), '10.0.255.255');

  // 3. Live UDP loopback discovery against real lan-server.cjs + excludeHostId self-filter
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-discover-test-'));
  const trustStore = createTrustStore({ userDataDir: tmpDir });
  const identity = trustStore.getOrCreateHostIdentity();
  const mgr = createLanServerManager({
    appVersion: '0.12.0',
    trustStore,
    getMainWindow: () => null,
    getHasActiveSession: () => false,
    getAuthoritativeControl: () => false,
    getAirDeskDownloadsDir: () => tmpDir,
    sanitizeFileName: (n) => n,
    allocateUniqueFilePath: (d, n) => path.join(d, n),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
  });
  try {
    const info = await mgr.startLocalSignalingServer(0);
    const found = await discoverLanHosts({
      port: info.port,
      timeoutMs: 250,
      broadcastAddresses: ['127.0.0.1'],
    });
    assert.equal(found.length, 1, 'must discover live local signaling server over UDP');
    assert.equal(found[0].hostId, identity.hostId);
    assert.equal(found[0].port, info.port);
    assert.equal(found[0].version, '0.12.0');

    const filtered = await discoverLanHosts({
      port: info.port,
      timeoutMs: 200,
      excludeHostId: identity.hostId,
      broadcastAddresses: ['127.0.0.1'],
    });
    assert.equal(filtered.length, 0, 'excludeHostId must filter out self');
  } finally {
    mgr.stopLocalSignalingServer();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runViewerPhase3Tests();

// Regression guard for "mouse does nothing" (fixed 2026-12-10).
// viewer.js sets controlEnabled from client:approved, then immediately calls
// startRtc(), whose first act is cleanupRtc() — which reset controlEnabled to
// false. Every input handler starts with `if (!controlEnabled) return;`, so
// every pointer and key event was dropped silently: the session looked healthy
// (video flowing, HUD updating) while nothing the user did reached the host.
// No existing test covered this path, which is why it shipped.
// These assertions pin the contract structurally: the reset inside cleanupRtc
// must be followed by a restore in startRtc fed from an initialControlEnabled
// argument, and the approved branch must pass it through.
async function runViewerControlRegressionTests() {
  const viewerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'viewer.js'),
    'utf8'
  );

  // startRtc must accept the initial control state and restore it after cleanup.
  assert.ok(
    /async function startRtc\(\s*iceServers[^)]*\{\s*initialControlEnabled/.test(viewerSrc),
    'startRtc must accept an initialControlEnabled option'
  );
  assert.ok(
    /await cleanupRtc\(\);\s*\n\s*if \(manualDisconnect \|\| rtcGen !== myRtcGen\) return;\s*\n\s*controlEnabled = Boolean\(initialControlEnabled\);/.test(
      viewerSrc
    ),
    'startRtc must restore controlEnabled right after cleanupRtc(), not leave it false'
  );

  // cleanupRtc genuinely resets it — if that ever changes, the restore above
  // becomes dead code and this guard should be revisited deliberately.
  assert.ok(
    /cleanupRtc[\s\S]{0,3200}?controlEnabled = false;/.test(viewerSrc),
    'cleanupRtc is expected to reset controlEnabled; startRtc compensates for it'
  );

  // The approved branch must actually pass the mode through.
  assert.ok(
    /startRtc\(iceServers,\s*\{[\s\S]{0,120}?initialControlEnabled:\s*msg\.mode === 'full_control'/.test(
      viewerSrc
    ),
    "client:approved must forward full_control into startRtc's initialControlEnabled"
  );

  // Codec preference: the helper was imported but never called, so the viewer
  // negotiated VP8 software encode instead of H.264.
  assert.ok(
    /videoTransceiver\.setCodecPreferences\(sorted\)/.test(viewerSrc),
    'viewer must apply sortPreferredVideoCodecs to the video transceiver'
  );

  // host.js must not rely solely on dc.onopen, which never fires when the
  // channel is already open at ondatachannel time.
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  assert.ok(
    /if \(dc\.readyState === 'open'\) \{\s*\n\s*onReliableOpen\(\);/.test(hostSrc),
    'host.js must invoke the reliable-open handler immediately when the channel is already open'
  );
}

await runViewerControlRegressionTests();

// Regression guard for the codec-preference fallback (fixed 2026-12-10).
// host.js used to call setCodecPreferences() once with RTCRtpSender's codec
// list and swallow the failure. On Electron 33 that list carries an H.264
// profile the receiver list does not (640032), so the call threw
// InvalidModificationError on *every* connection and the host silently lost all
// say over which codec was used — the viewer's offer order decided it alone.
// The fix retries with the receiver's list. Pin both halves: the throw must not
// be swallowed without a retry, and the persistence of the viewer-supplied
// contentHint must stay removed.
async function runCodecFallbackRegressionTests() {
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');

  // Must iterate over both capability sources, not pick one via ||.
  assert.ok(
    /capabilitySources\s*=\s*\[/.test(hostSrc),
    'host.js must try multiple codec capability sources instead of a single || chain'
  );
  assert.ok(
    hostSrc.includes("RTCRtpReceiver.getCapabilities('video')"),
    'host.js must fall back to RTCRtpReceiver capabilities'
  );

  // The retry loop must exist and mark success.
  assert.ok(
    /let applied = false;[\s\S]{0,2000}applied = true;/.test(hostSrc),
    'codec preference loop must record that a preference was actually applied'
  );

  // A total failure must be reported, not silently dropped.
  assert.ok(
    /Codec preference could not be applied from any capability source/.test(hostSrc),
    'host.js must warn when no codec capability source could be applied'
  );

  // The viewer-supplied contentHint must no longer be written to localStorage:
  // it arrives from whichever client connected last and used to become a
  // permanent machine-wide setting affecting later phone sessions too.
  const policyBlock = hostSrc.slice(
    hostSrc.indexOf("data.contentHint === 'detail'"),
    hostSrc.indexOf("data.contentHint === 'detail'") + 900
  );
  assert.ok(policyBlock.length > 0, 'policy contentHint block not found');
  assert.ok(
    !/localStorage\.setItem\(\s*STORAGE_HINT_KEY/.test(policyBlock),
    'viewer-supplied contentHint must not be persisted by the policy handler'
  );

  // Auto fallback must NOT switch contentHint to 'motion' (doing so disables
  // MediaFoundation NVENC HW encoding in Electron/Chromium and traps the host
  // in OpenH264 software encoding).
  assert.ok(
    !/activeVt\.contentHint\s*=\s*'motion'/.test(hostSrc),
    'host.js auto fallback must never force activeVt.contentHint to motion'
  );
  assert.ok(
    !policyBlock.includes("data.contentHint === 'motion'"),
    'host.js policy handler must ignore remote motion contentHint to preserve HW encode'
  );

  // Disconnect cleanup must restore the operator's saved contentHint selection
  // so a session-only viewer override does not linger in the UI or warm track.
  const cleanupIdx = hostSrc.indexOf('function cleanupPeerConnection(');
  assert.ok(cleanupIdx >= 0, 'cleanupPeerConnection not found');
  const cleanupBlock = hostSrc.slice(cleanupIdx, cleanupIdx + 1800);
  assert.ok(
    cleanupBlock.includes('restoreSavedContentHintSelect()'),
    'cleanupPeerConnection must restore saved contentHintSelect value on disconnect'
  );

  // Last capability source rejection should not print "(trying next source)".
  assert.ok(
    hostSrc.includes('hasMoreSources') && hostSrc.includes("'(no more sources)'"),
    'capability source fallback warning must distinguish last source from intermediate retries'
  );
}

await runCodecFallbackRegressionTests();

// Regression guard for ABR static-desktop freeze suppression, rAF pointer coalescing,
// and standalone pop-out remote window security/IPC wiring.
async function runPopoutAndSmoothnessTests() {
  // 1. ABR must NOT slash bitrate on static-desktop idle freezeCount increments (txFps < 6, 0 drops)
  const abr = createAbrController();
  abr.reset({ baseMaxOverride: 8000, defaultMaxKbps: 8000, isLanLike: false });
  const baseArgs = {
    hasActivePeer: true,
    hasPc: true,
    hasVideoSender: true,
    isIdleThrottled: false,
    hostInSecureDesktop: false,
    isLanLike: false,
    captureMaxFps: 60,
    limitReason: 'none',
    encodeMs: 1.5,
    rttMs: 75,
    txFps: 1,
    lastClientDiagAt: 10000,
    nowMs: 10500,
  };
  abr.evaluate({ ...baseArgs, lastClientDiag: { jbMs: 12, dropped: 0, freezes: 1 } });
  const idleRes = abr.evaluate({
    ...baseArgs,
    lastClientDiag: { jbMs: 12, dropped: 0, freezes: 6 },
    nowMs: 15000,
    lastClientDiagAt: 14500,
  });
  assert.equal(idleRes, null, 'ABR must ignore static-desktop freezeCount when txFps < 6 and dropped === 0');
  assert.equal(abr.state.currentTargetKbps, 8000, 'ABR target bitrate must remain intact on static desktop');

  // Active stream (txFps >= 6) with 0 drops, healthy JB/RTT, and limit='none' MUST NOT step down on false-positive freezes
  const benignFreezeRes = abr.evaluate({
    ...baseArgs,
    txFps: 30,
    rttMs: 45,
    limitReason: 'none',
    lastClientDiag: { jbMs: 25, dropped: 0, freezes: 9 },
    nowMs: 20000,
    lastClientDiagAt: 19500,
  });
  assert.equal(benignFreezeRes, null, 'ABR must ignore freezes when dropped===0, jbMs<=60, rttMs<=120, and limit===none');
  assert.equal(abr.state.currentTargetKbps, 8000, 'ABR target bitrate must remain intact on benign freezes');

  // Active stream freezes accompanied by real congestion (e.g. jbMs > 60) MUST still step down
  const activeRes = abr.evaluate({
    ...baseArgs,
    txFps: 30,
    rttMs: 45,
    limitReason: 'none',
    lastClientDiag: { jbMs: 65, dropped: 0, freezes: 11 },
    nowMs: 25000,
    lastClientDiagAt: 24500,
  });
  assert.ok(activeRes && activeRes.action === 'step_down', 'ABR must still step down when freezes accompany real congestion');

  // 2. Standalone pop-out window IPC & security whitelist checks
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');

  assert.ok(
    mainSrc.includes('EXPECTED_VIEWER_POPOUT_URL') &&
      mainSrc.includes("ipcMain.handle('airdesk:viewer-open-window'") &&
      mainSrc.includes('backgroundThrottling: false'),
    'main.cjs must whitelist popout URL, expose viewer-open-window, and disable backgroundThrottling'
  );
  assert.ok(
    preloadSrc.includes('viewerOpenWindow') && preloadSrc.includes('onViewerPopoutConnect'),
    'preload.cjs must expose viewerOpenWindow and onViewerPopoutConnect'
  );
  assert.ok(
    hostSrc.includes('IS_VIEWER_POPOUT') && hostSrc.includes('if (!IS_VIEWER_POPOUT)'),
    'host.js must skip Host init() when loaded inside viewerPopout window'
  );
  assert.ok(
    viewerSrc.includes('POINTER_THROTTLE_MS') &&
      viewerSrc.includes('flushPendingPointerMove') &&
      viewerSrc.includes('IS_POPOUT_WINDOW') &&
      viewerSrc.includes('if (dEmit >= 1)'),
    'viewer.js must throttle pointermove via POINTER_THROTTLE_MS + flushPendingPointerMove, support IS_POPOUT_WINDOW, and report jbMs at dEmit >= 1'
  );
}

await runPopoutAndSmoothnessTests();

// Regression guard for "the connect form forgets the target every launch".
// The form used to have no persistence at all, so the IP had to be retyped every
// restart, and 常用远程电脑 stayed empty until a fully successful connection.
async function runConnectFormPersistenceTests() {
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-lastendpoint-'));
  try {
    // 1. lastEndpoint round-trips across a simulated restart
    {
      const s1 = createViewerStore({ userDataDir: tmpDir });
      assert.deepEqual(
        s1.getLastEndpoint(),
        { mode: 'direct', ip: '', port: 47820, relayUrl: '', hostId: '', authMode: 'auto' },
        'a fresh store must expose an empty default endpoint'
      );
      s1.saveLastEndpoint({
        mode: 'direct',
        ip: '100.127.63.64',
        port: 47820,
        authMode: 'pin',
      });
      const s2 = createViewerStore({ userDataDir: tmpDir });
      const ep = s2.getLastEndpoint();
      assert.equal(ep.ip, '100.127.63.64', 'typed IP must survive a restart');
      assert.equal(ep.port, 47820, 'port must survive a restart');
      assert.equal(ep.authMode, 'pin', 'auth mode must survive a restart');
    }

    // 2. Partial patches must not wipe unrelated fields
    {
      const s = createViewerStore({ userDataDir: tmpDir });
      s.saveLastEndpoint({ hostId: 'je7i0vuz7kt7' });
      const ep = s.getLastEndpoint();
      assert.equal(ep.ip, '100.127.63.64', 'saving hostId must keep the IP');
      assert.equal(ep.hostId, 'je7i0vuz7kt7', 'hostId must be stored');
    }

    // 3. Garbage input is sanitized rather than persisted verbatim
    {
      const s = createViewerStore({ userDataDir: tmpDir });
      s.saveLastEndpoint({ mode: 'nonsense', port: 99999, authMode: 'bogus' });
      const ep = s.getLastEndpoint();
      assert.equal(ep.mode, 'direct', 'invalid mode falls back to direct');
      assert.equal(ep.port, 47820, 'out-of-range port falls back to 47820');
      assert.equal(ep.authMode, 'auto', 'invalid auth mode falls back to auto');
    }

    // 4. Pre-save on connect + re-upsert on approval must merge into ONE entry.
    //    This is the duplicate-row risk: connect saves without a hostId, then
    //    client:approved saves again with the real hostId on the same endpoint.
    {
      const s = createViewerStore({ userDataDir: tmpDir });
      s.upsertHost({ lastLanIp: '192.168.1.50', lastLanPort: 47820, lastMode: 'direct' });
      let hosts = s.listHosts();
      assert.equal(hosts.length, 1, 'pre-save creates one pending host');
      assert.equal(hosts[0].hostId, '', 'pre-saved host has no hostId yet');

      hosts = s.upsertHost({
        hostId: 'abc123',
        hostLabel: 'QIHAIDENGZI',
        lastLanIp: '192.168.1.50',
        lastLanPort: 47820,
        lastMode: 'direct',
      });
      assert.equal(hosts.length, 1, 'approval must merge into the pre-saved row, not add a second');
      assert.equal(hosts[0].hostId, 'abc123', 'merged row learns the hostId');
      assert.equal(hosts[0].hostLabel, 'QIHAIDENGZI', 'merged row learns the hostname');
    }

    // 5. A pre-save must not downgrade a known hostname to a bare IP
    {
      const s = createViewerStore({ userDataDir: tmpDir });
      const hosts = s.upsertHost({ lastLanIp: '192.168.1.50', lastLanPort: 47820 });
      assert.equal(hosts[0].hostLabel, 'QIHAIDENGZI', 're-connect keeps the learned hostname');
    }

    // 6. Two DIFFERENT hostIds on the same endpoint must stay separate
    {
      const s = createViewerStore({ userDataDir: tmpDir });
      s.upsertHost({ hostId: 'id-one', hostLabel: 'A', lastLanIp: '10.0.0.9', lastLanPort: 47820 });
      const hosts = s.upsertHost({ hostId: 'id-two', hostLabel: 'B', lastLanIp: '10.0.0.9', lastLanPort: 47820 });
      const onEndpoint = hosts.filter((h) => h.lastLanIp === '10.0.0.9');
      assert.equal(onEndpoint.length, 2, 'distinct hostIds on one IP must not be merged');
    }

    // 7. The renderer actually wires the persistence (guard against silent removal)
    {
      const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
      assert.ok(viewerSrc.includes('viewerSaveLastEndpoint'), 'viewer.js must call the save channel');
      assert.ok(viewerSrc.includes('applyLastEndpointToForm'), 'viewer.js must restore the form on init');
      assert.ok(viewerSrc.includes('readConnectForm'), 'viewer.js must read the form through one helper');
      assert.ok(
        viewerSrc.includes('persistLastEndpointNow();'),
        'startViewerConnect must flush the endpoint when the user commits'
      );
      const preloadSrc = fs.readFileSync(path.join(rootDir, 'electron', 'preload.cjs'), 'utf8');
      assert.ok(preloadSrc.includes('viewerSaveLastEndpoint'), 'preload must expose viewerSaveLastEndpoint');
      const mainSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf8');
      assert.ok(
        mainSrc.includes("ipcMain.handle('airdesk:viewer-save-last-endpoint'"),
        'main must register the save-last-endpoint handler'
      );
      assert.ok(
        mainSrc.includes('lastEndpoint: viewerStore.getLastEndpoint()'),
        'viewer-get-state must return lastEndpoint'
      );
    }

    // 8. A UTF-8 BOM must not destroy the store. PowerShell's
    //    `Set-Content -Encoding utf8` writes one; JSON.parse throws on it, and the
    //    old code then fell back to empty state AND persisted that empty state,
    //    wiping saved hosts and tokens.
    {
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-bom-'));
      try {
        const storeFile = path.join(dir2, 'viewer-state.json');
        const payload = {
          hosts: [{ hostId: 'keepme', hostLabel: 'QIHAIDENGZI', lastLanIp: '100.127.63.64', lastLanPort: 47820 }],
          tokens: { 'host:keepme': 'tok-keep' },
          lastEndpoint: { mode: 'direct', ip: '100.127.63.64', port: 47820, relayUrl: '', hostId: 'keepme', authMode: 'auto' },
          prefs: { preset: 'office', preferHevc: false, resolution: '1080p', fps: 30, maxBitrateKbps: 8000, latencyMode: 'balanced' },
        };
        // Write WITH a BOM, exactly like PowerShell would.
        fs.writeFileSync(storeFile, '\uFEFF' + JSON.stringify(payload, null, 2), 'utf8');

        const s = createViewerStore({ userDataDir: dir2 });
        assert.equal(s.listHosts().length, 1, 'a BOM-prefixed store must still be readable');
        assert.equal(s.listHosts()[0].hostId, 'keepme', 'saved host must survive a BOM');
        assert.equal(s.getLastEndpoint().ip, '100.127.63.64', 'saved endpoint must survive a BOM');
        assert.equal(
          s.getToken({ hostId: 'keepme', ip: '100.127.63.64', port: 47820 }),
          'tok-keep',
          'saved token must survive a BOM'
        );
      } finally {
        fs.rmSync(dir2, { recursive: true, force: true });
      }
    }

    // 9. A genuinely corrupt store must NOT be overwritten. Losing the file is
    //    recoverable; silently replacing it with empty state is not.
    {
      const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-corrupt-'));
      try {
        const storeFile = path.join(dir3, 'viewer-state.json');
        const original = '{ this is not valid json at all ';
        fs.writeFileSync(storeFile, original, 'utf8');

        const s = createViewerStore({ userDataDir: dir3 });
        // Reading degrades to defaults rather than throwing.
        assert.deepEqual(s.listHosts(), [], 'unreadable store degrades to an empty list');
        // But writing must not clobber the original bytes.
        s.upsertHost({ hostId: 'x', lastLanIp: '10.0.0.1' });
        assert.equal(
          fs.readFileSync(storeFile, 'utf8'),
          original,
          'an unreadable store must never be overwritten'
        );
        const salvaged = fs.readdirSync(dir3).filter((n) => n.includes('unreadable'));
        assert.ok(salvaged.length >= 1, 'a copy of the unreadable store must be kept');
      } finally {
        fs.rmSync(dir3, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runConnectFormPersistenceTests();

async function runDualModeEphemeralTests() {
  const viewerProto = await import('../renderer/modules/viewer-protocol.mjs');
  const ephJoin = viewerProto.buildViewerJoinPayload({
    deviceLabel: 'HelperLaptop',
    pinCode: '654321',
    sessionToken: 'should-not-be-sent-token',
    authMode: 'password',
    sessionKind: 'ephemeral',
  });
  assert.equal(ephJoin.sessionKind, 'ephemeral');
  assert.equal(ephJoin.code, '654321');
  assert.equal(ephJoin.sessionToken, undefined, 'ephemeral join must never send sessionToken');
  assert.equal(ephJoin.authMode, undefined, 'ephemeral join must never send password authMode');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-ephemeral-'));
  const trustStore = createTrustStore({ userDataDir: tmpDir });
  const lanMgr = createLanServerManager({
    trustStore,
    getPublicHostId: () => trustStore.getOrCreateHostIdentity().hostId,
    getHostStatusSnapshot: () => ({}),
    getActiveHostWs: () => null,
    getHasActiveSession: () => true,
    getAuthoritativeControl: () => true,
    getAirDeskDownloadsDir: () => tmpDir,
    isLanNoStunEnabled: () => true,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
  });

  const info = await lanMgr.startLocalSignalingServer(0);
  const wsUrl = `ws://127.0.0.1:${info.port}/ws/signaling`;
  const hostWs = new WebSocket(wsUrl);
  const clientWs = new WebSocket(wsUrl);
  let burnedClientWs = null;
  let downgradeClientWs = null;

  const waitMsg = (sock, predicate, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for ws message')), timeoutMs);
      const handler = (raw) => {
        let parsed;
        try {
          parsed = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (predicate(parsed)) {
          clearTimeout(timer);
          sock.off('message', handler);
          resolve(parsed);
        }
      };
      sock.on('message', handler);
    });

  try {
    await Promise.all([
      new Promise((r) => hostWs.once('open', r)),
      new Promise((r) => clientWs.once('open', r)),
    ]);

    const createdP = waitMsg(hostWs, (m) => m.type === 'host:created');
    hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'TargetPC', audioEnabled: false, localHostToken: info.localHostToken }));
    const created = await createdP;
    assert.ok(created.code && created.code.length === 6);

    const reqP = waitMsg(hostWs, (m) => m.type === 'host:approval_request');
    const waitP = waitMsg(clientWs, (m) => m.type === 'client:waiting_approval');
    clientWs.send(
      JSON.stringify({
        type: 'client:join',
        code: created.code,
        sessionKind: 'ephemeral',
        deviceLabel: 'OneTimeHelper',
        platformHint: 'Desktop Viewer',
      })
    );
    const [reqMsg] = await Promise.all([reqP, waitP]);
    assert.equal(reqMsg.client.sessionKind, 'ephemeral');

    const approvedP = waitMsg(clientWs, (m) => m.type === 'client:approved');
    const rotatedP = waitMsg(hostWs, (m) => m.type === 'host:code_rotated');
    hostWs.send(
      JSON.stringify({
        type: 'host:approval_decision',
        approved: true,
        mode: 'full_control',
        ephemeral: true,
        capabilities: { fileTransfer: false, clipboardSync: false },
      })
    );
    const [approved, rotated] = await Promise.all([approvedP, rotatedP]);
    assert.equal(approved.ephemeral, true);
    assert.equal(approved.sessionToken, undefined, 'ephemeral approval must NOT issue a sessionToken');
    assert.deepEqual(approved.capabilities, {
      fileTransfer: false,
      clipboardSync: false,
      agentBridge: 'off',
      agentWssFallback: false,
    });
    assert.equal(trustStore.listTrustedDevices().length, 0, 'ephemeral approval must NOT persist any trusted device');
    assert.equal(rotated.reason, 'ephemeral_consumed');
    assert.notEqual(rotated.code, created.code, 'one-time code must be burned immediately on ephemeral approval');

    // P1 #4: LAN HTTP file API must return 403 while fileTransfer capability is disabled
    const lanFilesRes = await fetch(`http://127.0.0.1:${info.port}/api/lan-files/list`);
    assert.equal(lanFilesRes.status, 403, '/api/lan-files/list must be blocked when fileTransfer is disabled');

    // Disconnect ephemeral client -> host immediately notified
    const hostDiscP = waitMsg(hostWs, (m) => m.type === 'host:client_disconnected');
    clientWs.close();
    await hostDiscP;

    // Reusing the burned 6-digit code must be rejected
    burnedClientWs = new WebSocket(wsUrl);
    await new Promise((r) => burnedClientWs.once('open', r));
    const burnedErrP = waitMsg(burnedClientWs, (m) => m.type === 'error');
    burnedClientWs.send(JSON.stringify({ type: 'client:join', code: created.code, deviceLabel: 'ReplayAttacker' }));
    const burnedErr = await burnedErrP;
    assert.equal(burnedErr.type, 'error', 'reusing burned ephemeral code must fail');

    // Host unilateral ephemeral downgrade on a persistent join must still issue no token & persist zero trusted devices
    downgradeClientWs = new WebSocket(wsUrl);
    await new Promise((r) => downgradeClientWs.once('open', r));
    const req2P = waitMsg(hostWs, (m) => m.type === 'host:approval_request');
    downgradeClientWs.send(
      JSON.stringify({
        type: 'client:join',
        code: rotated.code,
        sessionKind: 'persistent',
        deviceLabel: 'DowngradedPeer',
      })
    );
    const req2 = await req2P;
    assert.equal(req2.client.sessionKind, 'persistent');

    const approved2P = waitMsg(downgradeClientWs, (m) => m.type === 'client:approved');
    const rotated2P = waitMsg(hostWs, (m) => m.type === 'host:code_rotated');
    hostWs.send(
      JSON.stringify({
        type: 'host:approval_decision',
        approved: true,
        mode: 'view_only',
        ephemeral: true,
        capabilities: { fileTransfer: false, clipboardSync: false },
      })
    );
    const [approved2, rotated2] = await Promise.all([approved2P, rotated2P]);
    assert.equal(approved2.protoVersion, 2);
    assert.equal(approved2.ephemeral, true);
    assert.equal(approved2.sessionToken, undefined, 'host unilateral ephemeral downgrade must NOT issue a sessionToken');
    assert.equal(trustStore.listTrustedDevices().length, 0, 'host unilateral ephemeral downgrade must persist zero trusted devices');
    assert.equal(rotated2.reason, 'ephemeral_consumed');
  } finally {
    try { hostWs.close(); } catch {}
    try { clientWs.close(); } catch {}
    try { if (burnedClientWs) burnedClientWs.close(); } catch {}
    try { if (downgradeClientWs) downgradeClientWs.close(); } catch {}
    await lanMgr.stopLocalSignalingServer();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Audit P0/P1/P2 regression checks:
  // P0 #4: viewer-store fresh defaults must be smooth / 60fps / 16000kbps / ultra_low
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const freshStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-fresh-prefs-'));
  try {
    const freshStore = createViewerStore({ userDataDir: freshStoreDir });
    const freshPrefs = freshStore.getPrefs();
    assert.equal(freshPrefs.preset, 'smooth');
    assert.equal(freshPrefs.fps, 60);
    assert.equal(freshPrefs.maxBitrateKbps, 16000);
    assert.equal(freshPrefs.latencyMode, 'ultra_low');
  } finally {
    fs.rmSync(freshStoreDir, { recursive: true, force: true });
  }

  // P0 #1, #2, P2 #1: host.js structural invariants
  const hostSrc = fs.readFileSync(hostJsPath, 'utf8');
  assert.ok(
    hostSrc.includes('cleanupPeerConnection(false, { preserveSessionPolicy: true })'),
    'handleOffer must preserve activeSessionEphemeral/activeSessionCapabilities across initial peer cleanup'
  );
  assert.ok(
    hostSrc.includes('activeSessionCapabilities.clipboardSync &&'),
    'auto-clipboard monitor must honor activeSessionCapabilities.clipboardSync'
  );
  assert.ok(
    hostSrc.includes("if (savedHint === 'motion')"),
    'stale localStorage motion contentHint must migrate to auto'
  );

  // P0 #3, P1 #1, P1 #2: viewer.js structural invariants
  const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(
    viewerSrc.includes("if (snapshot.authMode === 'ephemeral') return;"),
    'persistLastEndpointNow must not write lastEndpoint in ephemeral mode'
  );
  assert.ok(
    viewerSrc.includes("if (live.authMode === 'ephemeral') return;"),
    'reconcileFormAgainstStore must not write lastEndpoint in ephemeral mode'
  );
  assert.ok(
    viewerSrc.includes("latencyMode: p.latencyMode || (p.id === 'office' ? 'wan_low' : 'ultra_low')"),
    'HUD preset selector must honor per-preset latencyMode and map smooth/lan_ultra to ultra_low'
  );
  assert.ok(
    viewerSrc.includes("if (ep.ephemeral || ep.sessionKind === 'ephemeral')"),
    'HUD popout button must block ephemeral sessions from reconnecting as persistent pin'
  );
}

await runDualModeEphemeralTests();

async function runPhase1ArchitectureHardeningTests() {
  const {
    createIpcSenderValidator,
    createSessionCapabilityState,
  } = require('../electron/modules/session-guard.cjs');
  const { createSecretCodec, isEncryptedValue } = require('../electron/modules/secret-codec.cjs');
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');

  // 1. IPC sender role isolation: viewerPopoutWindow cannot call host-only IPCs
  const mainWebContents = { id: 'main-wc' };
  const popoutWebContents = { id: 'popout-wc' };
  const mainUrl = 'file:///app/renderer/index.html';
  const popoutUrl = 'file:///app/renderer/index.html?viewerPopout=1';
  const validate = createIpcSenderValidator({
    getMainWindow: () => ({ isDestroyed: () => false, webContents: mainWebContents }),
    getViewerPopoutWindow: () => ({ isDestroyed: () => false, webContents: popoutWebContents }),
    expectedMainUrl: mainUrl,
    expectedViewerPopoutUrl: popoutUrl,
  });

  assert.equal(validate({ sender: mainWebContents, senderFrame: { url: mainUrl } }, 'host'), 'host');
  assert.equal(validate({ sender: mainWebContents, senderFrame: { url: mainUrl } }, 'viewer'), 'host');
  assert.equal(validate({ sender: popoutWebContents, senderFrame: { url: popoutUrl } }, 'viewer'), 'viewer');
  assert.throws(
    () => validate({ sender: popoutWebContents, senderFrame: { url: popoutUrl } }, 'host'),
    /host-only/
  );
  assert.throws(
    () => validate({ sender: popoutWebContents, senderFrame: { url: mainUrl } }, 'viewer'),
    /unauthorized popout frame URL/
  );
  assert.throws(
    () => validate({ sender: { id: 'rogue' }, senderFrame: { url: mainUrl } }, 'viewer'),
    /untrusted webContents/
  );

  // 2. Main-process authoritative session capability state
  const capState = createSessionCapabilityState();
  assert.equal(capState.isFileTransferAllowed(), true);
  assert.equal(capState.isClipboardSyncAllowed(), true);
  capState.update({ ephemeral: true });
  assert.equal(capState.isFileTransferAllowed(), false);
  assert.equal(capState.isClipboardSyncAllowed(), false);
  capState.update({ ephemeral: true, capabilities: { fileTransfer: false, clipboardSync: true } });
  assert.equal(capState.isFileTransferAllowed(), false);
  assert.equal(capState.isClipboardSyncAllowed(), true);
  capState.reset();
  assert.equal(capState.isFileTransferAllowed(), true);
  assert.equal(capState.isClipboardSyncAllowed(), true);

  // 3. Static contract: preload-viewer.cjs must omit all Host-privileged APIs,
  //    and viewer.js must use viewerReadClipboard / viewerWriteClipboard
  const preloadViewerSrc = fs.readFileSync(path.join(rootDir, 'electron', 'preload-viewer.cjs'), 'utf8');
  for (const forbidden of [
    'injectInput',
    'sendPointerFast',
    'setControlPermission',
    'installElevatedService',
    'fileRecvBegin',
    'getTrustedDevices',
    'setUnattendedPassword',
    'startLocalSignaling',
  ]) {
    assert.ok(
      !preloadViewerSrc.includes(forbidden),
      `preload-viewer.cjs must NOT expose host API: ${forbidden}`
    );
  }
  assert.ok(preloadViewerSrc.includes('viewerReadClipboard'), 'preload-viewer.cjs must expose viewerReadClipboard');
  assert.ok(preloadViewerSrc.includes('viewerWriteClipboard'), 'preload-viewer.cjs must expose viewerWriteClipboard');

  const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(!viewerSrc.includes('airdeskAPI.readClipboard('), 'viewer.js must not call host-scoped readClipboard');
  assert.ok(!viewerSrc.includes('airdeskAPI.writeClipboard('), 'viewer.js must not call host-scoped writeClipboard');
  assert.ok(viewerSrc.includes('airdeskAPI.viewerReadClipboard('), 'viewer.js must call viewerReadClipboard');
  assert.ok(viewerSrc.includes('airdeskAPI.viewerWriteClipboard('), 'viewer.js must call viewerWriteClipboard');

  const mainSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes("preload: path.join(__dirname, 'preload-viewer.cjs')"), 'viewerPopoutWindow must use preload-viewer.cjs');
  assert.ok(mainSrc.includes("ipcMain.handle('airdesk:set-session-capabilities'"), 'main.cjs must expose set-session-capabilities');
  assert.ok(mainSrc.includes("ipcMain.handle('airdesk:viewer-clipboard-read'"), 'main.cjs must expose viewer-clipboard-read');

  // 4. Secret codec + encrypted persistence & legacy plaintext migration (viewer-store + trust-store)
  const makeMockSafeStorage = (available = true) => ({
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.from('MOCK_ENC:' + str, 'utf8'),
    decryptString: (buf) => {
      const s = Buffer.from(buf).toString('utf8');
      if (!s.startsWith('MOCK_ENC:')) throw new Error('bad_cipher');
      return s.slice('MOCK_ENC:'.length);
    },
  });

  const encDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-enc-store-'));
  try {
    // 4a. viewer-store: legacy plaintext -> read -> re-persist encrypted -> decrypt on reload
    const legacyViewerPath = path.join(encDir, 'viewer-state.json');
    fs.writeFileSync(
      legacyViewerPath,
      JSON.stringify({
        hosts: [{ hostId: 'host12345678', hostLabel: 'Desk', lastLanIp: '10.0.0.5', lastLanPort: 47820 }],
        tokens: { 'host:host12345678': 'legacy_plain_token_abc123' },
      }),
      'utf8'
    );
    const encCodec = createSecretCodec({ safeStorage: makeMockSafeStorage(true) });
    const vStore1 = createViewerStore({ userDataDir: encDir, secretCodec: encCodec });
    assert.equal(vStore1.getToken({ hostId: 'host12345678' }), 'legacy_plain_token_abc123');
    vStore1.saveToken({ hostId: 'host12345678', ip: '10.0.0.5', port: 47820, sessionToken: 'fresh_secret_token_999' });

    const rawDiskViewer = JSON.parse(fs.readFileSync(legacyViewerPath, 'utf8'));
    assert.ok(isEncryptedValue(rawDiskViewer.tokens['host:host12345678']), 'viewer token on disk must be encrypted');
    assert.ok(!JSON.stringify(rawDiskViewer).includes('fresh_secret_token_999'), 'plaintext token must not appear on disk');

    const vStore2 = createViewerStore({ userDataDir: encDir, secretCodec: encCodec });
    assert.equal(vStore2.getToken({ hostId: 'host12345678' }), 'fresh_secret_token_999');

    // When safeStorage is unavailable, encrypted token returns null AND is NOT clobbered on other writes
    const unavailCodec = createSecretCodec({ safeStorage: makeMockSafeStorage(false) });
    const vStore3 = createViewerStore({ userDataDir: encDir, secretCodec: unavailCodec });
    assert.equal(vStore3.getToken({ hostId: 'host12345678' }), null);
    vStore3.updatePrefs({ fps: 30 });
    const rawAfterUnavail = JSON.parse(fs.readFileSync(legacyViewerPath, 'utf8'));
    assert.ok(isEncryptedValue(rawAfterUnavail.tokens['host:host12345678']), 'encrypted token must survive persist when safeStorage unavailable');

    // 4b. trust-store: hostSecret + trusted-tokens.json v2 encrypted envelope + no-clobber on unavailable
    const trustDir = path.join(encDir, 'trust');
    const tStore1 = createTrustStore({ userDataDir: trustDir, secretCodec: encCodec });
    const id1 = tStore1.getOrCreateHostIdentity();
    const rawIdDisk = JSON.parse(fs.readFileSync(path.join(trustDir, 'host-identity.json'), 'utf8'));
    assert.ok(isEncryptedValue(rawIdDisk.hostSecret), 'hostSecret on disk must be encrypted');
    assert.ok(!JSON.stringify(rawIdDisk).includes(id1.hostSecret), 'plaintext hostSecret must not appear on disk');

    const issued = tStore1.issueToken({ mode: 'full_control', deviceLabel: 'Laptop' });
    const rawTokensDisk = JSON.parse(fs.readFileSync(path.join(trustDir, 'trusted-tokens.json'), 'utf8'));
    assert.equal(rawTokensDisk._format, 'airdesk-trusted-tokens-v2');
    assert.ok(isEncryptedValue(rawTokensDisk.encrypted), 'trusted-tokens envelope must be encrypted');
    assert.ok(!JSON.stringify(rawTokensDisk).includes(issued.sessionToken), 'plaintext sessionToken must not appear on disk');

    const tStore2 = createTrustStore({ userDataDir: trustDir, secretCodec: encCodec });
    assert.equal(tStore2.getOrCreateHostIdentity().hostSecret, id1.hostSecret);
    assert.equal(tStore2.verifyAndTouchToken(issued.sessionToken).ok, true);

    const tStoreUnavail = createTrustStore({ userDataDir: trustDir, secretCodec: unavailCodec });
    assert.equal(tStoreUnavail.getOrCreateHostIdentity().ephemeralSecretFallback, true, 'undecryptable hostSecret must flag ephemeralSecretFallback');
    assert.equal(tStoreUnavail.listTrustedDevices().length, 0);
    // Normal reads / failed revokeToken must NOT clobber encrypted trusted-tokens.json
    tStoreUnavail.revokeToken('abcdef1234');
    const rawTokensStillIntact = JSON.parse(fs.readFileSync(path.join(trustDir, 'trusted-tokens.json'), 'utf8'));
    assert.equal(rawTokensStillIntact._format, 'airdesk-trusted-tokens-v2', 'encrypted trusted-tokens must not be clobbered on normal ops when decryption fails');
    // Explicit revokeAllTokens (emergency stop) MUST back up and irreversibly clear disk tokens
    assert.equal(tStoreUnavail.revokeAllTokens(), true);
    const revokedBackups = fs.readdirSync(trustDir).filter((f) => f.startsWith('trusted-tokens.json.revoked-'));
    assert.ok(revokedBackups.length >= 1, 'revokeAllTokens must back up unreadable encrypted file before clearing');
    const tStoreAfterEmergency = createTrustStore({ userDataDir: trustDir, secretCodec: encCodec });
    assert.equal(tStoreAfterEmergency.verifyAndTouchToken(issued.sessionToken).ok, false, 'revoked token must not resurrect after safeStorage recovers');

    // 4c. Corrupt trusted-tokens.json must back up to .unreadable-* and refuse silent clobber
    const corruptTrustDir = path.join(encDir, 'corrupt-trust');
    fs.mkdirSync(corruptTrustDir, { recursive: true });
    fs.writeFileSync(path.join(corruptTrustDir, 'trusted-tokens.json'), '{ broken json', 'utf8');
    const tStoreCorrupt = createTrustStore({ userDataDir: corruptTrustDir, secretCodec: encCodec });
    assert.equal(tStoreCorrupt.listTrustedDevices().length, 0);
    const unreadableBackups = fs.readdirSync(corruptTrustDir).filter((f) => f.startsWith('trusted-tokens.json.unreadable-'));
    assert.ok(unreadableBackups.length >= 1, 'corrupt trusted-tokens.json must be backed up');
    assert.equal(fs.readFileSync(path.join(corruptTrustDir, 'trusted-tokens.json'), 'utf8'), '{ broken json', 'corrupt trusted-tokens.json must not be clobbered by read');

    // 4d. P1-1: LAN HTTP /api/lan-files/* must obey main-process isFileTransferAllowed even when LAN room has no restriction
    const lanCapDir = path.join(encDir, 'lan-cap');
    const lanTrust = createTrustStore({ userDataDir: lanCapDir });
    const lanIssued = lanTrust.issueToken({ mode: 'full_control', deviceLabel: 'Phone' });
    let allowFileFromMain = false;
    const lanCapMgr = createLanServerManager({
      appVersion: '0.12.0',
      trustStore: lanTrust,
      getMainWindow: () => null,
      getHasActiveSession: () => true,
      getAuthoritativeControl: () => true,
      isFileTransferAllowed: () => allowFileFromMain,
      getAirDeskDownloadsDir: () => lanCapDir,
      sanitizeFileName: (n) => path.basename(String(n || 'f')),
      allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
      maxFileTransferBytes: 1024 * 1024,
      buildEmbeddedMobileClientHtml: () => '<html></html>',
    });
    const capSrv = await lanCapMgr.startLocalSignalingServer(0);
    let capHostWs = null;
    let capClientWs = null;
    try {
      const capWsUrl = `ws://127.0.0.1:${capSrv.port}/ws/signaling`;
      const waitCapMsg = (sock, pred) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('capSrv ws timeout')), 4000);
          const onMsg = (raw) => {
            const m = JSON.parse(raw.toString('utf8'));
            if (pred(m)) {
              clearTimeout(t);
              sock.off('message', onMsg);
              resolve(m);
            }
          };
          sock.on('message', onMsg);
        });
      capHostWs = new WebSocket(capWsUrl);
      await new Promise((r) => capHostWs.once('open', r));
      const createdP = waitCapMsg(capHostWs, (m) => m.type === 'host:created');
      capHostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'CapHost', localHostToken: capSrv.localHostToken }));
      await createdP;

      capClientWs = new WebSocket(capWsUrl);
      await new Promise((r) => capClientWs.once('open', r));
      const approvedP = waitCapMsg(capClientWs, (m) => m.type === 'client:approved');
      capClientWs.send(JSON.stringify({ type: 'client:join', sessionToken: lanIssued.sessionToken, deviceLabel: 'Phone' }));
      await approvedP;

      const blockedRes = await fetch(`http://127.0.0.1:${capSrv.port}/api/lan-files/list`, {
        headers: { 'x-airdesk-session': lanIssued.sessionToken },
      });
      assert.equal(blockedRes.status, 403, 'LAN file API must return 403 when main-process isFileTransferAllowed is false');
      allowFileFromMain = true;
      const okRes = await fetch(`http://127.0.0.1:${capSrv.port}/api/lan-files/list`, {
        headers: { 'x-airdesk-session': lanIssued.sessionToken },
      });
      assert.equal(okRes.status, 200, 'LAN file API must return 200 when main-process allows fileTransfer');
    } finally {
      try { if (capClientWs) capClientWs.close(); } catch {}
      try { if (capHostWs) capHostWs.close(); } catch {}
      await lanCapMgr.stopLocalSignalingServer();
    }

    // 6. Real sanitizeFileName behavioral test (path traversal, drive prefix, control chars, dot-only)
    const sanitizeMatch = mainSrc.match(/function sanitizeFileName\(name\)\s*\{[\s\S]*?\n\}/);
    assert.ok(sanitizeMatch, 'main.cjs must define sanitizeFileName');
    const realSanitizeFileName = new Function('path', `${sanitizeMatch[0]}; return sanitizeFileName;`)(path.win32);
    for (const [raw, check] of [
      ['..', (out) => out === 'airdesk-file.bin'],
      ['../secret.txt', (out) => out === 'secret.txt'],
      ['C:\\Windows\\System32\\cmd.exe', (out) => out === 'cmd.exe'],
      ['a/../../b/evil.txt', (out) => out === 'evil.txt'],
      ['...leadingdots', (out) => out === 'leadingdots'],
      ['bad\x00name:<>|?.txt', (out) => !/[<>:"/\\|?*\x00-\x1f]/.test(out)],
      ['   ', (out) => out === 'airdesk-file.bin'],
      ['x'.repeat(250), (out) => out.length <= 160],
    ]) {
      const sanitized = realSanitizeFileName(raw);
      assert.ok(check(sanitized), `sanitizeFileName(${JSON.stringify(raw)}) -> ${JSON.stringify(sanitized)}`);
    }
  } finally {
    fs.rmSync(encDir, { recursive: true, force: true });
  }
}

await runPhase1ArchitectureHardeningTests();

async function runV0121FixesTests() {
  // 1. P2-2: Virtual TUN IPv4 filtering (198.18.0.0/15 + Mihomo/sing-box 172.19.0.1 & 172.19.0.2)
  const tunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-tun-filter-'));
  const origNetworkInterfaces = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({
      'Meta': [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
      'ClashFake': [{ address: '198.19.255.254', family: 'IPv4', internal: false }],
      'Mihomo1': [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
      'Mihomo2': [{ address: '172.19.0.2', family: 'IPv4', internal: false }],
      'CorpVlan': [{ address: '172.19.0.5', family: 'IPv4', internal: false }],
      'Ethernet': [{ address: '192.168.0.172', family: 'IPv4', internal: false }],
      'Tailscale': [{ address: '100.127.63.64', family: 'IPv4', internal: false }],
      'Loopback': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    });
    const trustStore = createTrustStore({ userDataDir: tunDir });
    const lanMgr = createLanServerManager({
      appVersion: '0.12.1-test',
      trustStore,
      getMainWindow: () => null,
      getHasActiveSession: () => false,
      getAuthoritativeControl: () => false,
      getAirDeskDownloadsDir: () => tunDir,
      sanitizeFileName: (n) => path.basename(String(n || 'f')),
      allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
      maxFileTransferBytes: 1024 * 1024,
      buildEmbeddedMobileClientHtml: () => '<html></html>',
    });
    const srv = await lanMgr.startLocalSignalingServer(0);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/discover`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(!data.addresses.includes('198.18.0.1'), 'must filter 198.18.0.1');
      assert.ok(!data.addresses.includes('198.19.255.254'), 'must filter 198.19.255.254');
      assert.ok(!data.addresses.includes('172.19.0.1'), 'must filter 172.19.0.1');
      assert.ok(!data.addresses.includes('172.19.0.2'), 'must filter 172.19.0.2');
      assert.ok(data.addresses.includes('172.19.0.5'), 'must preserve non-TUN 172.19.0.5');
      assert.ok(data.addresses.includes('192.168.0.172'), 'must preserve LAN IP');
      assert.ok(data.addresses.includes('100.127.63.64'), 'must preserve Tailscale IP');
    } finally {
      await lanMgr.stopLocalSignalingServer();
    }
  } finally {
    os.networkInterfaces = origNetworkInterfaces;
    fs.rmSync(tunDir, { recursive: true, force: true });
  }

  // 2. P2-1: Single-instance lock must execute and early-return BEFORE lifecycle hooks & managers
  const mainSrc = fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'electron', 'main.cjs'), 'utf8');
  const lockIdx = mainSrc.indexOf('const gotSingleInstanceLock = app.requestSingleInstanceLock();');
  assert.ok(lockIdx > 0, 'main.cjs must request single-instance lock');
  const quitReturnIdx = mainSrc.indexOf('if (!gotSingleInstanceLock)', lockIdx);
  assert.ok(quitReturnIdx > lockIdx, 'main.cjs must check !gotSingleInstanceLock immediately after request');
  const secondInstIdx = mainSrc.indexOf("app.on('second-instance'", quitReturnIdx);
  assert.ok(secondInstIdx > quitReturnIdx, 'main.cjs must register second-instance handler');
  assert.ok(
    mainSrc.slice(secondInstIdx, secondInstIdx + 250).includes('mainWindow && !mainWindow.isDestroyed()'),
    'second-instance must guard mainWindow && !mainWindow.isDestroyed()'
  );
  for (const marker of [
    'createLanServerManager(',
    'createNativeHelperManager(',
    'createVirtualAudioManager(',
    "app.on('before-quit'",
    "app.on('will-quit'",
    'app.whenReady()',
  ]) {
    const idx = mainSrc.indexOf(marker);
    assert.ok(idx > quitReturnIdx, `single-instance lock must precede ${marker}`);
  }

  // 3. Popout Viewer cold-start IPC race guard: onViewerPopoutConnect must be
  // registered synchronously at module load (not after await viewerGetState()).
  const viewerSrc = fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'renderer', 'viewer.js'), 'utf8');
  const initViewerCallIdx = viewerSrc.lastIndexOf('initViewer();');
  const onPopoutRegIdx = viewerSrc.indexOf('window.airdeskAPI.onViewerPopoutConnect(');
  const initViewerDefIdx = viewerSrc.indexOf('async function initViewer()');
  assert.ok(onPopoutRegIdx > initViewerDefIdx, 'onViewerPopoutConnect must exist');
  assert.ok(onPopoutRegIdx < initViewerCallIdx, 'onViewerPopoutConnect must be registered before initViewer() runs');
  assert.ok(viewerSrc.includes('pendingPopoutSpec'), 'viewer.js must buffer early popout connect spec before init completes');

  // 4. WAN low-latency optimization regressions:
  // (a) main.cjs force-fieldtrials must not force pacing_factor:10.0 and must have balanced slash pairs
  const ftMatch = mainSrc.match(/'force-fieldtrials',\s*([\s\S]*?)\);/);
  assert.ok(ftMatch, 'main.cjs must configure force-fieldtrials');
  const ftExpr = ftMatch[1];
  assert.ok(!ftExpr.includes('pacing_factor:10.0'), 'force-fieldtrials must not hardcode pacing_factor:10.0');
  const ftMerged = Array.from(ftExpr.matchAll(/'([^']*)'/g)).map((m) => m[1]).join('');
  assert.ok(ftMerged.includes('WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/'), 'must preserve ForceSendPlayoutDelay');
  assert.ok(ftMerged.includes('WebRTC-Pacer-DrainQueue/Enabled/'), 'must preserve Pacer-DrainQueue');
  assert.ok(ftMerged.includes('WebRTC-Pacer-KeyframeFlushing/Enabled/'), 'must preserve Pacer-KeyframeFlushing');
  const ftParts = ftMerged.split('/').filter((s) => s.length > 0);
  assert.equal(ftParts.length % 2, 0, 'force-fieldtrials must have even Trial/Group pairs');
  assert.ok(ftMerged.endsWith('/'), 'force-fieldtrials must end with trailing slash');

  // (b) VIEWER_LATENCY_MODES.wan_low must exist with 15ms playoutDelayHintSec
  const { VIEWER_LATENCY_MODES, buildViewerPolicyPayload } = await import('../renderer/modules/viewer-protocol.mjs');
  assert.ok(VIEWER_LATENCY_MODES.wan_low, 'VIEWER_LATENCY_MODES must define wan_low');
  assert.equal(VIEWER_LATENCY_MODES.wan_low.playoutDelayHintSec, 0.01, 'wan_low must use 10ms (0.010s) buffer');
  const wanPolicy = buildViewerPolicyPayload({ preset: 'smooth', latencyMode: 'wan_low' });
  assert.equal(wanPolicy.playoutDelayHintSec, 0.01, 'buildViewerPolicyPayload must propagate wan_low 0.010s');

  // (c) media-capture.mjs native branch must explicitly set maxWidth / maxHeight
  const mediaCapSrc = fs.readFileSync(
    path.join(path.resolve(__dirname, '..'), 'renderer', 'modules', 'media-capture.mjs'),
    'utf8'
  );
  const nativeIdx = mediaCapSrc.indexOf("resPref === 'native'");
  assert.ok(nativeIdx > 0, 'media-capture.mjs must handle native resolution explicitly');
  const nativeBlock = mediaCapSrc.slice(nativeIdx, nativeIdx + 700);
  assert.ok(nativeBlock.includes('mandatory.maxWidth'), 'native branch must set mandatory.maxWidth');
  assert.ok(nativeBlock.includes('mandatory.maxHeight'), 'native branch must set mandatory.maxHeight');

  // (d) viewer.js must use leading-edge + 8ms throttle + trailing flush and flush on pointerup & cleanupRtc
  assert.ok(viewerSrc.includes('const POINTER_THROTTLE_MS = 8;'), 'viewer.js must throttle pointermove at 8ms');
  assert.ok(!viewerSrc.includes('pointerFlushRaf'), 'viewer.js must not stall pointermove on rAF');
  assert.ok(viewerSrc.includes('clearPendingPointerFlush();'), 'cleanupRtc must clear pending pointer timer');
  const pointerUpIdx = viewerSrc.indexOf("viewerVideo.addEventListener('pointerup'");
  assert.ok(pointerUpIdx > 0, 'viewer.js must bind pointerup');
  const pointerUpEnd = viewerSrc.indexOf("sendReliable({ t: 'm:btn', button, state: 'up' });", pointerUpIdx);
  const pointerUpBlock = viewerSrc.slice(pointerUpIdx, pointerUpEnd > pointerUpIdx ? pointerUpEnd : pointerUpIdx + 1200);
  assert.ok(pointerUpBlock.includes('flushPendingPointerMove'), 'pointerup must flush pending pointer coordinates before click up');

  // 5. Stream telemetry ring log (encoder-diagnostics.cjs): appends JSONL, preserves rx snapshot, and trims when over maxBytes
  const encDiag = require('../electron/modules/encoder-diagnostics.cjs');
  const telDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-telemetry-'));
  const telFile = path.join(telDir, 'stream-telemetry.jsonl');
  try {
    encDiag.configureTelemetryLog(telFile, { maxBytes: 4096 });
    const snap = encDiag.updateEncoderDiagnostics({
      encoder: 'MediaFoundationVideoEncodeAccelerator',
      hw: true,
      codec: 'H264',
      profile: '42001f',
      w: 1920,
      h: 1080,
      txFps: 60,
      encodeMs: 3.2,
      txKbps: 5200,
      rttMs: 42,
      abrKbps: 16000,
      abrState: 'normal',
      limit: 'none',
      contentHint: 'detail',
      rx: { rxFps: 59, decodeMs: 0.6, decoder: 'D3D11VideoDecoder', hw: true, jbMs: 6, jbTargetMs: 15, jbMinMs: 0, dropped: 0, freezes: 0, rxKbps: 5100, rttMs: 42 },
    });
    assert.equal(snap.rttMs, 42);
    assert.equal(snap.rx.jbMs, 6);
    assert.equal(snap.rx.decoder, 'D3D11VideoDecoder');
    assert.equal(snap.logPath, telFile);
    await encDiag.flushTelemetryWrites();
    assert.ok(fs.existsSync(telFile), 'telemetry log file must be created on update');
    for (let i = 0; i < 40; i++) {
      encDiag.updateEncoderDiagnostics({ txFps: 60, encodeMs: 3.0, txKbps: 5000 + i, rttMs: 40 + (i % 10), rx: { jbMs: 5 + i } });
    }
    await encDiag.flushTelemetryWrites();
    const statAfter = fs.statSync(telFile);
    assert.ok(statAfter.size <= 4096, `telemetry log must stay bounded <= 4096 bytes, got ${statAfter.size}`);
    const lines = fs.readFileSync(telFile, 'utf8').trim().split('\n');
    assert.ok(lines.length > 0, 'trimmed telemetry log must retain recent entries');
    const lastEntry = JSON.parse(lines[lines.length - 1]);
    assert.equal(lastEntry.txKbps, 5039);
    assert.equal(lastEntry.rx.jbMs, 44);
  } finally {
    encDiag.configureTelemetryLog(null);
    encDiag.clearEncoderDiagnostics();
    fs.rmSync(telDir, { recursive: true, force: true });
  }

  // 6. Manual exe launch must show main window even when autoHostOnStartup=true (only --autostart/--hidden starts minimized)
  assert.ok(
    mainSrc.includes("process.argv.includes('--autostart')") &&
      mainSrc.includes('isAutoStartLaunch && Boolean(hostSettings.autoHostOnStartup)'),
    'main.cjs must only start minimized to tray on --autostart/--hidden launch'
  );

  // 7. viewer.js must apply latency hint to both videoReceiver and audioReceiver
  assert.ok(
    viewerSrc.includes('let audioReceiver = null;') &&
      viewerSrc.includes('[videoReceiver, audioReceiver]'),
    'viewer.js must apply playoutDelayHint/jitterBufferTarget to both videoReceiver and audioReceiver'
  );

  // 8. Decoupled audio/video MediaStreams (distinct SDP msid) + top-level maintain-resolution + wan_game preset
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.ok(
    hostSrc.includes("params.degradationPreference = 'maintain-resolution';"),
    'host.js must set top-level params.degradationPreference = maintain-resolution so Chromium does not silently downscale desktop text to 240p/360p'
  );
  assert.ok(
    !hostSrc.includes("contentHint = 'motion'"),
    'host.js must never assign contentHint = motion (breaks MediaFoundation NVENC in Electron 33)'
  );
  assert.ok(
    hostSrc.includes('const videoStream = new MediaStream([vTrack]);') &&
      hostSrc.includes('const audioStream = aTrack ? new MediaStream([aTrack]) : new MediaStream();') &&
      hostSrc.includes('audioSender.setStreams(audioStream);'),
    'host.js must place video and audio tracks on distinct MediaStreams to prevent AVSync jbMinMs coupling'
  );
  assert.ok(
    htmlSrc.includes('<audio id="viewerAudio"') &&
      viewerSrc.includes("const viewerAudio = el('viewerAudio');") &&
      viewerSrc.includes('viewerAudio.srcObject = null;') &&
      viewerSrc.includes('viewerAudio.muted = audioMuted;') &&
      viewerSrc.includes('viewerVideo.muted = true;'),
    'viewer must route audio to dedicated viewerAudio element with mute sync and cleanupRtc teardown'
  );
  const { VIEWER_SCENE_PRESETS } = await import('../renderer/modules/viewer-protocol.mjs');
  assert.ok(VIEWER_SCENE_PRESETS.wan_game, 'VIEWER_SCENE_PRESETS must define wan_game preset');
  assert.equal(VIEWER_SCENE_PRESETS.wan_game.resolution, '1080p');
  assert.equal(VIEWER_SCENE_PRESETS.wan_game.fps, 60);
  assert.equal(VIEWER_SCENE_PRESETS.wan_game.maxBitrateKbps, 12000);
  assert.equal(VIEWER_SCENE_PRESETS.wan_game.contentHint, 'detail');
  assert.equal(VIEWER_SCENE_PRESETS.wan_game.latencyMode, 'wan_low');
  const wanGamePolicy = buildViewerPolicyPayload({
    preset: 'wan_game',
    latencyMode: VIEWER_SCENE_PRESETS.wan_game.latencyMode,
  });
  assert.equal(wanGamePolicy.resolution, '1080p');
  assert.equal(wanGamePolicy.fps, 60);
  assert.equal(wanGamePolicy.maxBitrateKbps, 12000);
  assert.equal(wanGamePolicy.playoutDelayHintSec, 0.01);
}

await runV0121FixesTests();

async function runBatch1UiAndQualitySpecTests() {
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const {
    VIEWER_PRESET_GROUPS,
    VIEWER_SCENE_PRESETS,
    normalizeResolution,
    buildViewerPolicyPayload,
  } = await import('../renderer/modules/viewer-protocol.mjs');

  // 1. Grouped presets cover all 6 tiers cleanly (LAN/broadband + WAN/cellular)
  assert.equal(VIEWER_PRESET_GROUPS.length, 2);
  assert.deepEqual(VIEWER_PRESET_GROUPS[0].presetIds, ['lan_ultra', 'lan_2k', 'smooth']);
  assert.deepEqual(VIEWER_PRESET_GROUPS[1].presetIds, ['wan_game', 'office', 'wan_eco']);

  assert.equal(VIEWER_SCENE_PRESETS.lan_2k.resolution, '1440p');
  assert.equal(VIEWER_SCENE_PRESETS.lan_2k.fps, 60);
  assert.equal(VIEWER_SCENE_PRESETS.lan_2k.maxBitrateKbps, 24000);
  assert.equal(VIEWER_SCENE_PRESETS.lan_2k.latencyMode, 'ultra_low');

  assert.equal(VIEWER_SCENE_PRESETS.office.resolution, '1080p');
  assert.equal(VIEWER_SCENE_PRESETS.office.fps, 60);
  assert.equal(VIEWER_SCENE_PRESETS.office.maxBitrateKbps, 8000);
  assert.equal(VIEWER_SCENE_PRESETS.office.latencyMode, 'wan_low');

  assert.equal(VIEWER_SCENE_PRESETS.wan_eco.resolution, '720p');
  assert.equal(VIEWER_SCENE_PRESETS.wan_eco.fps, 30);
  assert.equal(VIEWER_SCENE_PRESETS.wan_eco.maxBitrateKbps, 4000);
  assert.equal(VIEWER_SCENE_PRESETS.wan_eco.latencyMode, 'balanced');

  // 2. 1440p support + silent legacy 900p -> 1080p migration in protocol & policy builder
  assert.equal(normalizeResolution('1440p'), '1440p');
  assert.equal(normalizeResolution('900p'), '1080p');
  assert.equal(normalizeResolution('invalid', '720p'), '720p');

  const p2k = buildViewerPolicyPayload({ preset: 'lan_2k', latencyMode: 'ultra_low' });
  assert.equal(p2k.resolution, '1440p');
  assert.equal(p2k.fps, 60);
  assert.equal(p2k.maxBitrateKbps, 24000);
  assert.equal(p2k.playoutDelayHintSec, 0);

  const pLegacy900 = buildViewerPolicyPayload({ preset: 'smooth', resolution: '900p', latencyMode: 'ultra_low' });
  assert.equal(pLegacy900.resolution, '1080p');

  // 3. sdp-codec tiered bitrate for 1440p
  assert.deepEqual(
    computeTieredVideoBitrates({ isRelay: false, lanNoStun: true, activePeerIsOverlay: false, fps: 60, resolution: '1440p' }),
    { minKbps: 2000, startKbps: 10000, maxKbps: 24000 }
  );

  // 4. viewer-store persists 1440p and silently migrates legacy 900p on load & updatePrefs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-batch1-res-'));
  try {
    const storePath = path.join(tmpDir, 'viewer-state.json');
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        hosts: [],
        tokens: {},
        prefs: { preset: 'smooth', resolution: '900p', fps: 60, maxBitrateKbps: 16000, latencyMode: 'ultra_low' },
      }),
      'utf8'
    );
    const s1 = createViewerStore({ userDataDir: tmpDir });
    assert.equal(s1.getPrefs().resolution, '1080p', 'legacy 900p on disk must silently migrate to 1080p');
    s1.updatePrefs({ preset: 'lan_2k', resolution: '1440p', fps: 60, maxBitrateKbps: 20000, latencyMode: 'ultra_low' });
    const s2 = createViewerStore({ userDataDir: tmpDir });
    assert.equal(s2.getPrefs().resolution, '1440p');
    assert.equal(s2.getPrefs().maxBitrateKbps, 20000);
    s2.updatePrefs({ resolution: '900p' });
    assert.equal(s2.getPrefs().resolution, '1080p', 'updatePrefs(900p) must silently map to 1080p');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. media-capture.mjs maps 1440p -> 2560x1440 and legacy 900p -> 1920x1080
  const captureSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'modules', 'media-capture.mjs'), 'utf8');
  assert.ok(captureSrc.includes("resPref === '1440p'") && captureSrc.includes('mandatory.maxWidth = 2560;') && captureSrc.includes('mandatory.maxHeight = 1440;'));
  assert.ok(captureSrc.includes("resPref === '900p' || resPref === '1080p'"));

  // 6. HUD dark capsule, quality popover, health dot, pin toggle, and focus restoration
  const htmlSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'index.html'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(htmlSrc.includes('id="vHudQualityBtn"') && htmlSrc.includes('id="vHudQualityPopover"'));
  assert.ok(htmlSrc.includes('id="vHudHealthDot"') && htmlSrc.includes('id="vHudPinBtn"'));
  assert.ok(htmlSrc.includes('<option value="1440p">2K (2560×1440)</option>'));
  assert.ok(!htmlSrc.includes('<option value="900p">'), 'UI dropdowns must no longer expose 900p');
  assert.ok(viewerSrc.includes('VIEWER_PRESET_GROUPS') && viewerSrc.includes("document.createElement('optgroup')"));
  assert.ok(viewerSrc.includes('setQualityPopoverOpen') && viewerSrc.includes('viewerStage.focus()'));
  // P1/P2 audit regression guards: HUD key bubble isolation, capture-phase Escape, and floating HUD cleanup
  const viewerNorm = viewerSrc.replace(/\r\n/g, '\n');
  assert.ok(
    viewerNorm.includes("if (qualityPopoverOpen || (e.target && e.target.closest && e.target.closest('.viewer-hud'))) return;"),
    'viewerStage keydown/keyup must ignore events originating in .viewer-hud or while quality popover is open'
  );
  assert.ok(
    viewerNorm.includes('{ capture: true }') && viewerNorm.includes('setQualityPopoverOpen(false);\n  showFloatingHud();'),
    'quality popover Escape must run in capture phase and cleanupRtc must restore floating HUD visibility'
  );
  assert.ok(
    viewerNorm.includes('if (isHudAutoHideActive()) {\n      scheduleFloatingHudHide();\n    }'),
    'closing quality popover must re-arm floating HUD auto-hide when in popout/fullscreen mode'
  );

  // 7. Batch 2: Front-and-center fixed password card on Overview + collapsible advanced drawers
  const overviewStart = htmlSrc.indexOf('<section id="tab-overview"');
  const settingsStart = htmlSrc.indexOf('<section id="tab-settings"');
  const overviewHtml = htmlSrc.slice(overviewStart, settingsStart);
  assert.ok(
    overviewStart > 0 && settingsStart > overviewStart,
    'index.html must contain tab-overview before tab-settings'
  );
  assert.ok(
    overviewHtml.includes('id="unattendedPwCard"') &&
      overviewHtml.includes('id="unattendedPwInput"') &&
      overviewHtml.includes('id="btnToggleUnattendedPwVis"') &&
      overviewHtml.includes('id="btnSetUnattendedPw"') &&
      overviewHtml.includes('id="btnClearUnattendedPw"'),
    'fixed unattended password card must be placed on the Overview home tab with visibility toggle'
  );
  assert.equal(
    (htmlSrc.match(/id="unattendedPwInput"/g) || []).length,
    1,
    'unattendedPwInput ID must not be duplicated across tabs'
  );
  assert.ok(
    htmlSrc.includes('<details class="adv-drawer"') &&
      htmlSrc.includes('id="contentHintSelect"') &&
      htmlSrc.includes('id="customStunUrl"') &&
      htmlSrc.includes('id="serviceStatusBadge"') &&
      htmlSrc.includes('body:not(.viewer-popout-mode) #tab-viewer'),
    'Batch 2 advanced drawers and viewer tab alignment must preserve all DOM IDs'
  );
  // 8. Viewer direct/relay mode buttons must NOT reuse .tab-btn (which collides with main tab switcher and blanks the view)
  const hostSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'host.js'), 'utf8');
  assert.ok(
    htmlSrc.includes('id="vModeDirectBtn" type="button" class="mode-btn active"') &&
      htmlSrc.includes('id="vModeRelayBtn" type="button" class="mode-btn"'),
    'vModeDirectBtn and vModeRelayBtn must use .mode-btn instead of .tab-btn'
  );
  assert.ok(
    hostSrc.includes("document.querySelectorAll('.tabs .tab-btn[data-tab]')") &&
      hostSrc.includes('if (!target) return;'),
    'host.js tab switcher must only bind .tabs .tab-btn[data-tab] and ignore missing data-tab'
  );
  // 9. Popout/fullscreen video container must not clip via inline padding or fixed 16:9 aspect-ratio;
  //    win-input-helper must resolve Minimize/Maximize/Close via WM_GETTITLEBARINFOEX
  assert.ok(
    htmlSrc.includes('id="viewerStageCard" class="card viewer-stage-card" style="display:none;"') &&
      htmlSrc.includes('aspect-ratio: auto;'),
    'popout viewerStageCard must avoid inline padding and reset aspect-ratio so full desktop fits without clipping'
  );
  const winHelperSrc = fs.readFileSync(path.join(rootDir, 'native', 'win-input-helper.cs'), 'utf8');
  assert.ok(
    winHelperSrc.includes('WM_GETTITLEBARINFOEX') &&
      winHelperSrc.includes('ResolveCaptionButtonHit'),
    'win-input-helper.cs must resolve native DWM caption buttons via WM_GETTITLEBARINFOEX'
  );

  // 10. WAN ABR anti-sawtooth, capture-starvation guard (with jbMs<=60 boundary), and main.cjs priority boost
  const wanAbr = createAbrController();
  wanAbr.reset({ baseMaxOverride: 2500, isLanLike: false });
  const wanBase = {
    hasActivePeer: true,
    hasPc: true,
    hasVideoSender: true,
    isIdleThrottled: false,
    hostInSecureDesktop: false,
    isLanLike: false,
    captureMaxFps: 30,
    limitReason: 'none',
    encodeMs: 2.9,
    rttMs: 60,
    txFps: 29,
    lastClientDiag: { jbMs: 30, dropped: 0, freezes: 0 },
    lastClientDiagAt: 9500,
  };
  // Seed baseline freeze counter
  assert.equal(wanAbr.evaluate({ ...wanBase, nowMs: 10000 }), null);
  // Capture starvation (txFps=14 < 22.5, 0 drops, encodeMs<10, rtt<=180, jb<=60) must NOT throttle
  assert.equal(
    wanAbr.evaluate({
      ...wanBase,
      txFps: 14,
      lastClientDiag: { jbMs: 45, dropped: 0, freezes: 2 },
      lastClientDiagAt: 11500,
      nowMs: 12000,
    }),
    null
  );
  assert.equal(wanAbr.state.currentTargetKbps, 2500);
  // Real cellular queue congestion (jbMs=80 > 60) even with low txFps & 0 drops MUST still throttle
  const cellDrop = wanAbr.evaluate({
    ...wanBase,
    txFps: 14,
    lastClientDiag: { jbMs: 80, dropped: 0, freezes: 4 },
    lastClientDiagAt: 13500,
    nowMs: 14000,
  });
  assert.deepEqual(cellDrop, { action: 'step_down', targetKbps: 1875, fps: 30 });
  assert.equal(wanAbr.state.wanBackoffActive, false);
  // WAN ramp-up requires 4 healthy ticks + >=8s cooldown and steps proportionally (min +600k)
  for (let i = 0; i < 3; i++) {
    assert.equal(
      wanAbr.evaluate({
        ...wanBase,
        lastClientDiag: { jbMs: 30, dropped: 0, freezes: 4 },
        lastClientDiagAt: 15500 + i * 2000,
        nowMs: 16000 + i * 2000,
      }),
      null
    );
  }
  const wanRamp = wanAbr.evaluate({
    ...wanBase,
    lastClientDiag: { jbMs: 30, dropped: 0, freezes: 4 },
    lastClientDiagAt: 21500,
    nowMs: 22000,
  });
  assert.deepEqual(wanRamp, { action: 'ramp_up', targetKbps: 2475, fps: 30 });
  // Second step-down within 60s activates 16s WAN backoff; reset() must clear both fields
  const secondDrop = wanAbr.evaluate({
    ...wanBase,
    lastClientDiag: { jbMs: 85, dropped: 0, freezes: 6 },
    lastClientDiagAt: 31500,
    nowMs: 32000,
  });
  assert.deepEqual(secondDrop, { action: 'step_down', targetKbps: 1856, fps: 30 });
  assert.equal(wanAbr.state.wanBackoffActive, true);
  assert.equal(wanAbr.state.lastStepDownAtMs, 32000);
  // 12s later (44000ms) is still blocked by 16s backoff even after 4+ healthy ticks
  for (let i = 0; i < 6; i++) {
    assert.equal(
      wanAbr.evaluate({
        ...wanBase,
        lastClientDiag: { jbMs: 30, dropped: 0, freezes: 6 },
        lastClientDiagAt: 33500 + i * 2000,
        nowMs: 34000 + i * 2000,
      }),
      null
    );
  }
  // At 48000ms (16s after 32000ms), backoff allows ramp-up (+600k -> 2456)
  const afterBackoff = wanAbr.evaluate({
    ...wanBase,
    lastClientDiag: { jbMs: 30, dropped: 0, freezes: 6 },
    lastClientDiagAt: 47500,
    nowMs: 48000,
  });
  assert.deepEqual(afterBackoff, { action: 'ramp_up', targetKbps: 2456, fps: 30 });
  wanAbr.reset({ baseMaxOverride: 2500, isLanLike: false });
  assert.equal(wanAbr.state.lastStepDownAtMs, 0);
  assert.equal(wanAbr.state.wanBackoffActive, false);

  // Behavioral tests for Windows process-priority manager (P1-1 PID+creationTime, P1-2 native GPU -7 fidelity)
  const { createProcessPriorityManager } = require('../electron/modules/process-priority.cjs');
  const fakePrios = new Map([
    [100, 0], // main process (NORMAL)
    [200, -7], // GPU process natively ABOVE_NORMAL (-7) on Electron 33
    [300, 0], // Tab renderer (NORMAL)
    [400, 10], // Unrelated OS process that later reuses PID 300
  ]);
  const setCalls = [];
  let fakeMetrics = [
    { pid: 200, type: 'GPU', creationTime: 1001 },
    { pid: 300, type: 'Tab', creationTime: 1002 },
  ];
  const fakeOs = {
    constants: { priority: { PRIORITY_ABOVE_NORMAL: -7, PRIORITY_NORMAL: 0 } },
    getPriority(pid) {
      if (!fakePrios.has(pid)) throw new Error('ESRCH');
      return fakePrios.get(pid);
    },
    setPriority(pid, val) {
      setCalls.push([pid, val]);
      fakePrios.set(pid, val);
    },
  };
  const pm = createProcessPriorityManager({
    platform: 'win32',
    osModule: fakeOs,
    appModule: { getAppMetrics: () => fakeMetrics },
    selfPid: 100,
  });
  pm.sync(true);
  // Main(100) and Tab(300) boosted to -7; GPU(200) already at -7 must NOT be touched or tracked
  assert.equal(fakePrios.get(100), -7);
  assert.equal(fakePrios.get(300), -7);
  assert.equal(fakePrios.get(200), -7);
  assert.equal(pm.boosted.has(200), false);
  assert.equal(setCalls.some(([pid]) => pid === 200), false);

  // Simulate Tab(300) crashing and Windows reusing PID 300 with a different creationTime (9999)
  fakeMetrics = [
    { pid: 200, type: 'GPU', creationTime: 1001 },
    { pid: 300, type: 'Tab', creationTime: 9999 },
  ];
  fakePrios.set(300, 10); // unrelated process priority
  pm.pruneExitedChildren();
  assert.equal(pm.boosted.has(300), false, 'reused PID with different creationTime must be pruned');
  pm.sync(false);
  // Main(100) restored to 0; GPU(200) still native -7; reused PID 300 untouched at 10
  assert.equal(fakePrios.get(100), 0);
  assert.equal(fakePrios.get(200), -7);
  assert.equal(fakePrios.get(300), 10);

  // Verify ResolveCaptionButtonHit checks rgrect BEFORE returning fallbackHt (P1-3 maximized Restore fix)
  const resolveIdx = winHelperSrc.indexOf('static int ResolveCaptionButtonHit(');
  const resolveBlock = winHelperSrc.slice(resolveIdx, resolveIdx + 1400);
  const rgrectIdx = resolveBlock.indexOf('PointInRect(tb.rgrect[3], pt)');
  const fallbackRetIdx = resolveBlock.indexOf('return fallbackHt;');
  assert.ok(
    rgrectIdx > 0 && fallbackRetIdx > rgrectIdx && !resolveBlock.includes('if (fallbackHt == HTMINBUTTON'),
    'ResolveCaptionButtonHit must check WM_GETTITLEBARINFOEX rgrect before falling back to fallbackHt'
  );

  // 11. Viewer wheel normalization (no double-negation & detent scaling), pointer capture, and key repeat
  const vp = await import('../renderer/modules/viewer-protocol.mjs');
  assert.equal(vp.normalizeWheelDelta(100, 0), 1);
  assert.equal(vp.normalizeWheelDelta(-100, 0), -1);
  assert.equal(vp.normalizeWheelDelta(3, 1), 1);
  assert.equal(vp.normalizeWheelDelta(-1, 2), -3);
  assert.equal(vp.normalizeWheelDelta(0.2, 0), 0.05);
  assert.equal(vp.normalizeWheelDelta(-0.2, 0), -0.05);
  assert.equal(vp.normalizeWheelDelta(9999, 0), 20);
  assert.equal(vp.normalizeWheelDelta(-9999, 0), -20);
  assert.equal(vp.normalizeWheelDelta(0, 0), 0);
  assert.equal(vp.normalizeWheelDelta(NaN, 0), 0);
  assert.equal(vp.isModifierKeyCode('ControlLeft'), true);
  assert.equal(vp.isModifierKeyCode('ShiftRight'), true);
  assert.equal(vp.isModifierKeyCode('AltLeft'), true);
  assert.equal(vp.isModifierKeyCode('MetaLeft'), true);
  assert.equal(vp.isModifierKeyCode('Backspace'), false);
  assert.equal(vp.isModifierKeyCode('ArrowDown'), false);

  assert.ok(
    viewerSrc.includes('normalizeWheelDelta(e.deltaX, e.deltaMode)') &&
      viewerSrc.includes('normalizeWheelDelta(e.deltaY, e.deltaMode)') &&
      !viewerSrc.includes('clampWheelDelta(-e.deltaY)'),
    'viewer.js must use normalizeWheelDelta without negating DOM deltaX/deltaY'
  );
  assert.ok(
    viewerSrc.includes('viewerVideo.setPointerCapture(e.pointerId)') &&
      viewerSrc.includes("viewerVideo.addEventListener('pointercancel'") &&
      viewerSrc.includes("viewerVideo.addEventListener('lostpointercapture'") &&
      viewerSrc.includes('e.repeat && !isModifierKeyCode(e.code)') &&
      viewerSrc.includes('evt.isAutoRepeat && !isModifierKeyCode(evt.code)'),
    'viewer.js must capture pointer on drag, release on cancel/lostcapture, and allow non-modifier key repeat'
  );
  const delIdx = viewerSrc.indexOf('pressedMouseButtons.delete(button);');
  const relIdx = viewerSrc.indexOf('releaseLocalPointerCapture();', delIdx);
  assert.ok(
    delIdx > 0 && relIdx > delIdx,
    'pointerup must delete button from pressedMouseButtons before releasing pointer capture'
  );
}

await runBatch1UiAndQualitySpecTests();

async function runV013Phase1AgentRpcAndHeadlessTests() {
  const agentRpc = await import('../renderer/modules/agent-rpc.mjs');
  const vp = await import('../renderer/modules/viewer-protocol.mjs');
  const sessionGuard = require('../electron/modules/session-guard.cjs');

  // 1. SDP & in-place renegotiation helpers
  const dataOnlySdp = [
    'v=0',
    'o=- 123 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  ].join('\r\n');
  const avSdp = dataOnlySdp + '\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
  assert.equal(agentRpc.hasVideoMediaInSdp(dataOnlySdp), false);
  assert.equal(agentRpc.hasVideoMediaInSdp(avSdp), true);
  assert.equal(agentRpc.hasVideoMediaInSdp(''), false);

  assert.equal(agentRpc.canRenegotiateInPlace({ signalingState: 'stable', connectionState: 'connected' }), true);
  assert.equal(agentRpc.canRenegotiateInPlace({ signalingState: 'stable', connectionState: 'closed' }), false);
  assert.equal(agentRpc.canRenegotiateInPlace({ signalingState: 'stable', connectionState: 'failed' }), false);
  assert.equal(agentRpc.canRenegotiateInPlace({ signalingState: 'have-local-offer', connectionState: 'connected' }), false);
  assert.equal(agentRpc.canRenegotiateInPlace(null), false);

  // 2. Ephemeral sessions MUST force agentBridge='off' in both helper and session-guard
  assert.equal(agentRpc.normalizeAgentBridgeMode('full', false), 'full');
  assert.equal(agentRpc.normalizeAgentBridgeMode('readonly', false), 'readonly');
  assert.equal(agentRpc.normalizeAgentBridgeMode('full', true), 'off');
  assert.equal(agentRpc.normalizeAgentBridgeMode('invalid', false), 'off');

  const capState = sessionGuard.createSessionCapabilityState();
  assert.equal(capState.getAgentBridgeMode(), 'off');
  capState.update({ ephemeral: false, capabilities: { agentBridge: 'full' } });
  assert.equal(capState.getAgentBridgeMode(), 'full');
  capState.update({ ephemeral: true, capabilities: { agentBridge: 'full' } });
  assert.equal(capState.getAgentBridgeMode(), 'off', 'ephemeral session must lock agentBridge to off');
  capState.reset();
  assert.equal(capState.getAgentBridgeMode(), 'off');

  // 3. viewer-protocol mediaMode backward compatibility
  assert.equal(vp.VIEWER_DC_LABELS.agent, 'agent-rpc');
  const defaultJoin = vp.buildViewerJoinPayload({ pinCode: '123456' });
  assert.equal('mediaMode' in defaultJoin, false, 'default join payload must omit mediaMode for backward compatibility');
  const dataOnlyJoin = vp.buildViewerJoinPayload({ pinCode: '123456', mediaMode: 'data_only' });
  assert.equal(dataOnlyJoin.mediaMode, 'data_only');

  // 4. End-to-end paired in-memory DataChannel tests for agent-rpc (chunking, mux, cancel, size cap, upgrade continuity)
  function createMockDcPair() {
    const framesAtoB = [];
    const framesBtoA = [];
    const dcA = {
      label: 'agent-rpc',
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(data) {
        if (this.readyState !== 'open') throw new Error('dcA closed');
        framesAtoB.push(data);
        queueMicrotask(() => {
          if (dcB.readyState === 'open' && typeof dcB.onmessage === 'function') {
            dcB.onmessage({ data });
          }
        });
      },
      close() {
        this.readyState = 'closed';
        if (typeof this.onclose === 'function') this.onclose();
        if (dcB.readyState !== 'closed') {
          dcB.readyState = 'closed';
          if (typeof dcB.onclose === 'function') dcB.onclose();
        }
      },
    };
    const dcB = {
      label: 'agent-rpc',
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send(data) {
        if (this.readyState !== 'open') throw new Error('dcB closed');
        framesBtoA.push(data);
        queueMicrotask(() => {
          if (dcA.readyState === 'open' && typeof dcA.onmessage === 'function') {
            dcA.onmessage({ data });
          }
        });
      },
      close() {
        this.readyState = 'closed';
        if (typeof this.onclose === 'function') this.onclose();
        if (dcA.readyState !== 'closed') {
          dcA.readyState = 'closed';
          if (typeof dcA.onclose === 'function') dcA.onclose();
        }
      },
    };
    return { dcA, dcB, framesAtoB, framesBtoA };
  }

  const { dcA: viewerDc, dcB: hostDc, framesAtoB, framesBtoA } = createMockDcPair();
  let abortedReqIds = [];
  let releaseSlowHandler = null;
  const hostErrors = [];

  const hostRpc = agentRpc.createAgentRpcTransport({
    role: 'host',
    chunkBytes: 16384,
    maxMessageBytes: 256 * 1024,
    onRequest: async ({ reqId, tool, args, signal }) => {
      if (tool === 'echo') {
        return { echoed: args.payload, len: String(args.payload || '').length };
      }
      if (tool === 'delayed') {
        await new Promise((r) => setTimeout(r, args.delayMs || 10));
        return { id: args.id };
      }
      if (tool === 'wait_upgrade') {
        await new Promise((resolve, reject) => {
          releaseSlowHandler = () => resolve({ survivedUpgrade: true });
          signal.addEventListener('abort', () => {
            abortedReqIds.push(reqId);
            reject(new Error('aborted'));
          });
        });
        return { survivedUpgrade: true };
      }
      if (tool === 'cancellable') {
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            abortedReqIds.push(reqId);
            reject(new Error('cancelled_in_handler'));
          });
        });
      }
      throw new Error('unknown tool');
    },
  });

  const viewerRpc = agentRpc.createAgentRpcTransport({
    role: 'viewer',
    chunkBytes: 16384,
    maxMessageBytes: 256 * 1024,
    onError: (errMsg) => hostErrors.push(errMsg),
  });

  hostRpc.attachChannel(hostDc);
  viewerRpc.attachChannel(viewerDc);

  // 4a. Large payload (>16KB) chunking & reassembly both ways + strict wire UTF-8 <= 16KB for CJK/escaped/emoji text
  const largePayload = 'X'.repeat(48000);
  const echoRes = await viewerRpc.sendRequest('echo', { payload: largePayload });
  assert.equal(echoRes.len, 48000);
  assert.equal(echoRes.echoed, largePayload);
  assert.ok(
    framesAtoB.some((f) => JSON.parse(f).t === 'agent:chunk') &&
      framesBtoA.some((f) => JSON.parse(f).t === 'agent:chunk'),
    'payloads > 16KB must use agent:chunk framing in both directions'
  );

  const cjkAndEscapedPayload = '台式机日志\\路径\\引号"换行\n制表\t🚀测试内容'.repeat(900);
  const preCountA = framesAtoB.length;
  const preCountB = framesBtoA.length;
  const cjkRes = await viewerRpc.sendRequest('echo', { payload: cjkAndEscapedPayload });
  assert.equal(cjkRes.echoed, cjkAndEscapedPayload, 'CJK + escaped + emoji payload must round-trip losslessly');
  const cjkFrames = [...framesAtoB.slice(preCountA), ...framesBtoA.slice(preCountB)];
  assert.ok(cjkFrames.length >= 4, 'CJK payload must split into multiple chunks');
  for (const frame of cjkFrames) {
    const wireBytes = Buffer.byteLength(frame, 'utf8');
    assert.ok(
      wireBytes <= 16384,
      `every agent:chunk wire frame must stay <= 16384 UTF-8 bytes, got ${wireBytes}`
    );
  }

  // 4b. Multiplexed concurrent out-of-order responses
  const [r1, r2, r3] = await Promise.all([
    viewerRpc.sendRequest('delayed', { id: 'first', delayMs: 35 }),
    viewerRpc.sendRequest('delayed', { id: 'second', delayMs: 5 }),
    viewerRpc.sendRequest('delayed', { id: 'third', delayMs: 20 }),
  ]);
  assert.equal(r1.id, 'first');
  assert.equal(r2.id, 'second');
  assert.equal(r3.id, 'third');

  // 4c. Cancellation via AbortController triggers server handler signal.abort
  const ac = new AbortController();
  const cancelPromise = viewerRpc.sendRequest('cancellable', {}, { reqId: 'req_cancel_1', signal: ac.signal });
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(cancelPromise, (err) => err && err.code === 'CANCELLED');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(abortedReqIds.includes('req_cancel_1'), 'agent:cancel must abort server-side handler');

  // 4d. Simulated data_only -> av in-place renegotiation preserves open agent-rpc and in-flight request
  const mockPc = { signalingState: 'stable', connectionState: 'connected', tracks: [] };
  const inFlightDuringUpgrade = viewerRpc.sendRequest('wait_upgrade', {}, { reqId: 'req_upgrade_1' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(agentRpc.canRenegotiateInPlace(mockPc), true);
  // In-place upgrade adds media tracks onto existing PC without closing agent-rpc DataChannel
  mockPc.tracks.push('video', 'audio');
  assert.equal(viewerRpc.isOpen(), true, 'agent-rpc must stay open during in-place AV upgrade');
  assert.equal(hostRpc.isOpen(), true);
  releaseSlowHandler();
  const upgradeRes = await inFlightDuringUpgrade;
  assert.equal(upgradeRes.survivedUpgrade, true);

  // 4e. Oversized reassembly is rejected with PAYLOAD_TOO_LARGE
  const hugeChunk = 'Z'.repeat(150 * 1024);
  viewerDc.send(JSON.stringify({ t: 'agent:chunk', reqId: 'req_huge', msgType: 'agent:req', seq: 0, total: 2, eof: false, data: hugeChunk }));
  viewerDc.send(JSON.stringify({ t: 'agent:chunk', reqId: 'req_huge', msgType: 'agent:req', seq: 1, total: 2, eof: true, data: hugeChunk }));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    hostErrors.some((e) => e && e.reqId === 'req_huge' && e.code === 'PAYLOAD_TOO_LARGE'),
    'reassembly exceeding maxMessageBytes must emit PAYLOAD_TOO_LARGE error'
  );

  // 4f. Verify main.cjs set-session-active skips priority boost on data_only while keeping throttling off
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const mainSrc = fs.readFileSync(path.resolve(testDir, '../electron/main.cjs'), 'utf8');
  assert.ok(
    mainSrc.includes("activeOrOpts.mediaMode === 'data_only'") &&
      mainSrc.includes("const wantsVideoBoost = mediaMode !== 'data_only'") &&
      mainSrc.includes('syncStreamingProcessPriority(wantsVideoBoost)'),
    'main.cjs must keep backgroundThrottling/powerSaveBlocker active on data_only while skipping GPU priority boost'
  );

  // 4g. Verify P1-1 fixes: strict msg.renegotiate routing, capture-before-SRD with rollback, and answer-gated viewer mode flip
  const hostSrc = fs.readFileSync(path.resolve(testDir, '../renderer/host.js'), 'utf8');
  assert.ok(
    hostSrc.includes('else if (msg.renegotiate === true && canRenegotiateInPlace(pc))') &&
      !hostSrc.includes("msg.renegotiate === true || activeSessionMediaMode === 'data_only'"),
    'host.js must route to handleMediaUpgradeOffer ONLY when msg.renegotiate === true'
  );
  const upgStart = hostSrc.indexOf('async function handleMediaUpgradeOffer(');
  const upgEnd = hostSrc.indexOf('async function handleOffer(', upgStart);
  const upgBody = hostSrc.slice(upgStart, upgEnd);
  assert.ok(
    upgBody.indexOf('mediaCapture.ensureLocalCaptureReady()') > 0 &&
      upgBody.indexOf('mediaCapture.ensureLocalCaptureReady()') < upgBody.indexOf('currentPc.setRemoteDescription(') &&
      upgBody.includes("setLocalDescription({ type: 'rollback' })"),
    'handleMediaUpgradeOffer must acquire capture before setRemoteDescription and rollback on error'
  );
  const viewerSrcNow = fs.readFileSync(path.resolve(testDir, '../renderer/viewer.js'), 'utf8');
  const vUpgStart = viewerSrcNow.indexOf('async function upgradeDataOnlyToAv(');
  const vUpgEnd = viewerSrcNow.indexOf('async function startRtc(', vUpgStart);
  const vUpgBody = viewerSrcNow.slice(vUpgStart, vUpgEnd);
  assert.ok(
    !vUpgBody.includes("activeMediaMode = 'av'") &&
      vUpgBody.includes("pendingMediaTransition = 'av'") &&
      vUpgBody.includes("setLocalDescription({ type: 'rollback' })"),
    'upgradeDataOnlyToAv must wait for rtc:answer before flipping activeMediaMode and rollback on local error'
  );

  viewerDc.close();
}

await runV013Phase1AgentRpcAndHeadlessTests();

async function runV013Phase2AgentExecutorTests() {
  const { createAgentAuditLogger, redactSensitiveText } = require('../electron/modules/agent-audit.cjs');
  const {
    resolveAndValidatePath,
    createAgentExecutor,
  } = require('../electron/modules/agent-executor.cjs');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-agent-p2-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeUserData = path.join(tmpRoot, 'userdata');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.aws'), { recursive: true });
  fs.mkdirSync(fakeUserData, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_ed25519'), 'PRIVATE_KEY', 'utf8');
  fs.writeFileSync(path.join(fakeHome, '.aws', 'credentials'), 'AWS_SECRET', 'utf8');
  fs.writeFileSync(path.join(fakeUserData, 'trusted-tokens.json'), '{"tok":1}', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'ext.txt'), 'outside', 'utf8');

  try {
    // 1. trust-store migration & defaults
    fs.writeFileSync(
      path.join(fakeUserData, 'host-settings.json'),
      JSON.stringify({ trustTtlOption: '30d', autoStartOnBoot: false }),
      'utf8'
    );
    const ts = createTrustStore({ userDataDir: fakeUserData });
    const legacySettings = ts.getHostSettings();
    assert.equal(legacySettings.agentBridgeMode, 'off', 'legacy host-settings.json must default agentBridgeMode to off');
    assert.deepEqual(legacySettings.agentAllowedRoots, []);
    const badUpdate = ts.updateHostSettings({ agentBridgeMode: 'root_admin' });
    assert.equal(badUpdate.agentBridgeMode, 'off', 'invalid agentBridgeMode must clamp to off');
    const goodUpdate = ts.updateHostSettings({ agentBridgeMode: 'readonly', agentAllowedRoots: [fakeHome, '  '] });
    assert.equal(goodUpdate.agentBridgeMode, 'readonly');
    assert.deepEqual(goodUpdate.agentAllowedRoots, [fakeHome]);

    // 2. Path security: empty roots -> homeDir only; sensitive deny-list ALWAYS enforced even with ["*"]
    assert.throws(
      () => resolveAndValidatePath(path.join(outsideDir, 'ext.txt'), { allowedRoots: [], homeDir: fakeHome, userDataDir: fakeUserData }),
      (err) => err && err.code === 'PATH_OUT_OF_BOUNDS'
    );
    assert.equal(
      resolveAndValidatePath(path.join(outsideDir, 'ext.txt'), { allowedRoots: ['*'], homeDir: fakeHome, userDataDir: fakeUserData }),
      fs.realpathSync(path.join(outsideDir, 'ext.txt'))
    );
    for (const sensitiveTarget of [
      path.join(fakeHome, '.ssh', 'id_ed25519'),
      path.join(fakeHome, '.aws', 'credentials'),
      path.join(fakeUserData, 'trusted-tokens.json'),
    ]) {
      assert.throws(
        () => resolveAndValidatePath(sensitiveTarget, { allowedRoots: ['*'], homeDir: fakeHome, userDataDir: fakeUserData }),
        (err) => err && err.code === 'PATH_SENSITIVE_DENIED',
        `sensitive path must be blocked even with ["*"]: ${sensitiveTarget}`
      );
    }

    // 3. Audit redaction
    const redacted = redactSensitiveText('curl -H "Authorization: Bearer abcdef1234567890" --token=mysecret99 sk-1234567890abcdef1234');
    assert.equal(redacted.includes('abcdef1234567890'), false);
    assert.equal(redacted.includes('mysecret99'), false);
    assert.equal(redacted.includes('sk-1234567890abcdef1234'), false);

    // 4. Executor tier enforcement + 9 primitives
    let currentPolicy = { mode: 'off', allowedRoots: [] };
    const auditLogger = createAgentAuditLogger({ userDataDir: fakeUserData });
    const executor = createAgentExecutor({
      getPolicy: () => currentPolicy,
      userDataDir: fakeUserData,
      homeDir: fakeHome,
      auditLogger,
      captureScreenshot: async ({ maxWidth, quality }) => ({
        mimeType: 'image/jpeg',
        width: maxWidth,
        height: 720,
        quality,
        dataBase64: 'ZmFrZQ==',
      }),
    });

    // off rejects everything
    await assert.rejects(
      executor.execute({ tool: 'sys_info', args: {} }),
      (err) => err && err.code === 'AGENT_BRIDGE_DISABLED'
    );

    // readonly allows sys_info / list_dir / read_file / remote_screenshot, blocks write/edit/exec/start_job
    currentPolicy = { mode: 'readonly', allowedRoots: [] };
    const sysInfo = await executor.execute({ tool: 'sys_info', args: {} });
    assert.equal(sysInfo.agentMode, 'readonly');
    assert.deepEqual(sysInfo.allowedRoots, [fakeHome]);

    const shot = await executor.execute({ tool: 'remote_screenshot', args: { maxWidth: 800, quality: 70 } });
    assert.equal(shot.mimeType, 'image/jpeg');
    assert.equal(shot.width, 800);

    const listRes = await executor.execute({ tool: 'list_dir', args: { path: fakeHome } });
    assert.equal(
      listRes.entries.some((e) => e.name === '.ssh' || e.name === '.aws'),
      false,
      'list_dir must hide sensitive directories'
    );

    for (const fullTool of ['write_file', 'edit_file', 'exec', 'start_job']) {
      await assert.rejects(
        executor.execute({ tool: fullTool, args: {} }),
        (err) => err && err.code === 'PERMISSION_DENIED'
      );
    }

    // full mode: write_file into non-existent nested dirs (ancestor realpathSync, no ENOENT) + edit_file + read_file pagination
    currentPolicy = { mode: 'full', allowedRoots: [] };
    const nestedFile = path.join(fakeHome, 'proj', 'sub', 'demo.txt');
    const writeRes = await executor.execute({
      tool: 'write_file',
      args: { path: nestedFile, content: 'line1\nline2\nline3\nline4\nline5', createDirs: true, mode: 'create_only' },
    });
    assert.ok(writeRes.bytes > 0);
    await assert.rejects(
      executor.execute({ tool: 'write_file', args: { path: nestedFile, content: 'dup', mode: 'create_only' } }),
      (err) => err && err.code === 'FILE_EXISTS'
    );

    await assert.rejects(
      executor.execute({ tool: 'edit_file', args: { path: nestedFile, oldText: 'not_found', newText: 'x' } }),
      (err) => err && err.code === 'EDIT_MATCH_MISMATCH'
    );
    const editRes = await executor.execute({
      tool: 'edit_file',
      args: { path: nestedFile, oldText: 'line3', newText: 'LINE_THREE' },
    });
    assert.equal(editRes.matchesReplaced, 1);

    const readRes = await executor.execute({
      tool: 'read_file',
      args: { path: nestedFile, startLine: 2, endLine: 4 },
    });
    assert.equal(readRes.totalLines, 5);
    assert.equal(readRes.content, 'line2\nLINE_THREE\nline4');

    // 5. Flood output truncation without pipe deadlock (>200KB stdout capped to 4KB)
    const floodRes = await executor.execute({
      tool: 'exec',
      args: {
        command: `"${process.execPath}" -e "process.stdout.write('A'.repeat(210000))"`,
        cwd: fakeHome,
        maxOutputBytes: 4096,
        timeoutMs: 15000,
      },
    });
    assert.equal(floodRes.exitCode, 0);
    assert.equal(floodRes.truncated, true);
    assert.ok(floodRes.stdoutTotalBytes >= 210000);
    assert.ok(Buffer.byteLength(floodRes.stdout, 'utf8') <= 4096);

    // 6. Async job + real child process tree termination (parent shell -> child node process)
    const pidFile = path.join(fakeHome, 'child.pid');
    const childScript = path.join(fakeHome, 'sleeper.cjs');
    fs.writeFileSync(
      childScript,
      `const fs=require('fs');fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));console.log('CHILD_READY');setInterval(()=>{}, 1000);`,
      'utf8'
    );
    const started = await executor.execute({
      tool: 'start_job',
      args: { command: `"${process.execPath}" "${childScript}"`, cwd: fakeHome, timeoutMs: 60000 },
    });
    assert.ok(started.jobId);
    let childPid = 0;
    for (let i = 0; i < 40; i += 1) {
      if (fs.existsSync(pidFile)) {
        const rawPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(rawPid) && rawPid > 0) {
          childPid = rawPid;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(childPid > 0, 'child process must start and write its PID');

    let combinedJobOut = '';
    let nextJobOffset = 0;
    for (let i = 0; i < 20; i += 1) {
      const jobOut = await executor.execute({
        tool: 'get_job_output',
        args: { jobId: started.jobId, offset: nextJobOffset },
      });
      if (jobOut && typeof jobOut.output === 'string' && jobOut.output.length > 0) {
        combinedJobOut += jobOut.output;
      }
      if (jobOut && Number.isFinite(jobOut.nextOffset)) {
        nextJobOffset = jobOut.nextOffset;
      }
      if (combinedJobOut.includes('CHILD_READY')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(combinedJobOut.includes('CHILD_READY'), `Expected CHILD_READY in job output, got: ${JSON.stringify(combinedJobOut)}`);

    await executor.execute({ tool: 'stop_job', args: { jobId: started.jobId } });
    // Verify grandchild node process is truly dead (no orphan)
    let childAlive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch (err) {
        if (err && err.code === 'ESRCH') {
          childAlive = false;
          break;
        }
      }
    }
    assert.equal(childAlive, false, 'stop_job must kill the entire process tree including child node process');

    // 7. Oversized file guard (read_file & edit_file reject before readFileSync) + will-quit killAll
    const cappedExecutor = createAgentExecutor({
      getPolicy: () => ({ mode: 'full', allowedRoots: [] }),
      userDataDir: fakeUserData,
      homeDir: fakeHome,
      maxReadSourceBytes: 1024,
      maxWriteBytes: 512,
    });
    const bigFile = path.join(fakeHome, 'too-big.log');
    fs.writeFileSync(bigFile, 'B'.repeat(2048), 'utf8');
    await assert.rejects(
      cappedExecutor.execute({ tool: 'read_file', args: { path: bigFile } }),
      (err) => err && err.code === 'FILE_TOO_LARGE',
      'read_file must reject oversized files before reading into memory'
    );
    await assert.rejects(
      cappedExecutor.execute({ tool: 'edit_file', args: { path: bigFile, oldText: 'B', newText: 'C' } }),
      (err) => err && err.code === 'FILE_TOO_LARGE',
      'edit_file must reject oversized source files before reading into memory'
    );
    const mainSrcP2 = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/main.cjs'),
      'utf8'
    );
    const willQuitIdx = mainSrcP2.indexOf("app.on('will-quit'");
    const willQuitBlock = mainSrcP2.slice(willQuitIdx, willQuitIdx + 600);
    assert.ok(
      willQuitBlock.includes("agentExecutor.killAll('app_quit')"),
      'will-quit must kill all active agent jobs/execs to prevent orphan processes'
    );

    // 8. Audit log file persisted with redacted entries
    await executor.execute({
      tool: 'exec',
      args: { command: `"${process.execPath}" -e "console.log('ok')" --token=supersecret999`, cwd: fakeHome },
    });
    const recentAudit = auditLogger.readRecent(20);
    assert.ok(recentAudit.length >= 5);
    const rawAuditText = fs.readFileSync(auditLogger.logPath, 'utf8');
    assert.equal(rawAuditText.includes('supersecret999'), false, 'audit log must redact secrets');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

await runV013Phase2AgentExecutorTests();

// v0.13 Phase 3: Viewer-side Local MCP Server (127.0.0.1 Streamable HTTP + stdio forwarder)
async function runV013Phase3McpServerTests() {
  const mcpMod = require('../electron/modules/mcp-server.cjs');
  const { createMcpServer, MCP_TOOLS, isAllowedLoopbackHost } = mcpMod;
  const http = require('http');
  const { spawn } = require('child_process');

  // 1. Host allowlist helper (strict loopback + bound port)
  assert.equal(isAllowedLoopbackHost('127.0.0.1:47821', 47821), true);
  assert.equal(isAllowedLoopbackHost('localhost:47821', 47821), true);
  assert.equal(isAllowedLoopbackHost('[::1]:47821', 47821), true);
  assert.equal(isAllowedLoopbackHost('127.0.0.1:9999', 47821), false);
  assert.equal(isAllowedLoopbackHost('evil.com:47821', 47821), false);
  assert.equal(isAllowedLoopbackHost('127.0.0.1.evil.com:47821', 47821), false);

  const stdioScriptPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../bin/airdesk-mcp-stdio.mjs'
  );
  assert.ok(fs.existsSync(stdioScriptPath), 'bin/airdesk-mcp-stdio.mjs must exist');

  const server = createMcpServer({ preferredPort: 0, stdioScriptPath });
  const info = await server.start();
  assert.equal(info.running, true);
  assert.ok(info.port > 0);
  assert.ok(info.token && info.token.length >= 32);
  assert.ok(info.httpConfigJson.includes(info.url));
  assert.ok(info.stdioConfigJson.includes('airdesk-mcp-stdio.mjs'));

  function rawHttpPost(bodyObj, headers = {}) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(bodyObj);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: info.port,
          path: '/mcp',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {}
            resolve({ status: res.statusCode, headers: res.headers, text, json });
          });
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  try {
    // 2. Bearer token auth: missing or wrong token -> 401
    const noAuth = await rawHttpPost({ jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(noAuth.status, 401, 'missing Bearer token must return 401');

    const badAuth = await rawHttpPost(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { Authorization: 'Bearer wrong-token' }
    );
    assert.equal(badAuth.status, 401, 'wrong Bearer token must return 401');

    // 3. DNS Rebinding defense: forged Host or any Origin -> 403
    const badHost = await rawHttpPost(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { Authorization: `Bearer ${info.token}`, Host: 'evil.com:47821' }
    );
    assert.equal(badHost.status, 403, 'forged Host header must return 403');

    const withOrigin = await rawHttpPost(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { Authorization: `Bearer ${info.token}`, Origin: 'https://evil.example' }
    );
    assert.equal(withOrigin.status, 403, 'any Origin header must return 403');

    // 4. Concurrent multi-session initialize + 202 Accepted for notifications
    const initA = await rawHttpPost(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { Authorization: `Bearer ${info.token}` }
    );
    assert.equal(initA.status, 200);
    const sidA = initA.headers['mcp-session-id'];
    assert.ok(sidA, 'initialize must return Mcp-Session-Id');

    const initB = await rawHttpPost(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { Authorization: `Bearer ${info.token}` }
    );
    assert.equal(initB.status, 200);
    const sidB = initB.headers['mcp-session-id'];
    assert.ok(sidB && sidB !== sidA, 'second client must receive a distinct Mcp-Session-Id');

    const notif = await rawHttpPost(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidA }
    );
    assert.equal(notif.status, 202, 'JSON-RPC notification must return 202 Accepted');
    assert.equal(notif.text, '', '202 Accepted notification response must have empty body');

    // Both concurrent sessions work simultaneously
    const listA = await rawHttpPost(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidA }
    );
    const listB = await rawHttpPost(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidB }
    );
    assert.equal(listA.status, 200);
    assert.equal(listB.status, 200);
    assert.equal(listA.json.result.tools.length, MCP_TOOLS.length);
    assert.equal(MCP_TOOLS.length, 10, 'MCP must expose all 10 remote tools');

    // 5. tools/call before bridge connected -> clean isError: true
    const noBridge = await rawHttpPost(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sys_info', arguments: {} } },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidA }
    );
    assert.equal(noBridge.status, 200);
    assert.equal(noBridge.json.result.isError, true);

    // 6. Register Viewer bridge -> tools/call routes cleanly (including image result for remote_screenshot)
    server.registerViewerBridge({
      ownerId: 'win-1',
      hostLabel: 'QIHAIDENGZI',
      mode: 'full',
      mediaMode: 'data_only',
      invoke: async ({ tool, args }) => {
        if (tool === 'sys_info') return { hostname: 'QIHAIDENGZI', platform: 'win32', echo: args };
        if (tool === 'remote_screenshot') {
          return { mimeType: 'image/jpeg', dataBase64: Buffer.from('fakejpg').toString('base64') };
        }
        throw Object.assign(new Error('unknown tool'), { code: 'UNKNOWN_TOOL' });
      },
    });

    const callSys = await rawHttpPost(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sys_info', arguments: { ping: 1 } } },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidA }
    );
    assert.equal(callSys.status, 200);
    assert.equal(callSys.json.result.isError, undefined);
    assert.ok(callSys.json.result.content[0].text.includes('QIHAIDENGZI'));

    const callShot = await rawHttpPost(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'remote_screenshot', arguments: {} } },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidB }
    );
    assert.equal(callShot.status, 200);
    assert.equal(callShot.json.result.content[0].type, 'image');
    assert.equal(callShot.json.result.content[0].mimeType, 'image/jpeg');

    // 7. End-to-end stdio forwarder child process test
    const stdioResponses = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [stdioScriptPath], {
        env: {
          ...process.env,
          AIRDESK_MCP_URL: info.url,
          AIRDESK_MCP_TOKEN: info.token,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outLines = [];
      let buf = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error(`stdio forwarder timed out; stderr=${stderr}`));
      }, 10000);
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
      });
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            outLines.push(JSON.parse(line));
            if (outLines.length >= 2) {
              clearTimeout(timer);
              child.stdin.end();
              resolve(outLines);
            }
          }
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'sys_info', arguments: {} } }) +
          '\n'
      );
    });
    assert.equal(stdioResponses[0].id, 10);
    assert.ok(stdioResponses[0].result.protocolVersion);
    assert.equal(stdioResponses[1].id, 11);
    assert.ok(stdioResponses[1].result.content[0].text.includes('QIHAIDENGZI'));

    // 8. Unregister bridge -> clean isError: true
    server.unregisterViewerBridge('win-1');
    const afterUnreg = await rawHttpPost(
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'sys_info', arguments: {} } },
      { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': sidA }
    );
    assert.equal(afterUnreg.json.result.isError, true);

    // 9. rotateToken invalidates old token (401) and old sessions (404)
    const rotated = server.rotateToken();
    assert.notEqual(rotated.token, info.token);
    const oldTokRes = await rawHttpPost(
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      { Authorization: `Bearer ${info.token}` }
    );
    assert.equal(oldTokRes.status, 401, 'old token must be rejected after rotation');
    const oldSidRes = await rawHttpPost(
      { jsonrpc: '2.0', id: 8, method: 'ping' },
      { Authorization: `Bearer ${rotated.token}`, 'Mcp-Session-Id': sidA }
    );
    assert.equal(oldSidRes.status, 404, 'old Mcp-Session-Id must be cleared after token rotation');
  } finally {
    await server.stop();
  }

  // 10. Packaging & preload/main wiring checks
  const pkgJson = JSON.parse(
    fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8')
  );
  assert.ok(
    Array.isArray(pkgJson.build.asarUnpack) && pkgJson.build.asarUnpack.includes('bin/**/*'),
    'package.json build.asarUnpack must include bin/**/* so stdio forwarder is runnable when packaged'
  );
  const preloadSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload.cjs'),
    'utf8'
  );
  const preloadViewerSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload-viewer.cjs'),
    'utf8'
  );
  for (const apiName of ['viewerMcpGetInfo', 'viewerMcpToggle', 'viewerMcpRegisterBridge', 'onViewerMcpRpcCall']) {
    assert.ok(preloadSrc.includes(apiName), `preload.cjs must expose ${apiName}`);
    assert.ok(preloadViewerSrc.includes(apiName), `preload-viewer.cjs must expose ${apiName}`);
  }
  const mainSrcP3 = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/main.cjs'),
    'utf8'
  );
  assert.ok(
    /createMcpServer\(\{[\s\S]{0,240}onStateChanged\s*:/.test(mainSrcP3),
    'main.cjs must pass onStateChanged callback to createMcpServer so viewer MCP status broadcasts fire'
  );
  const willQuitBlockP3 = mainSrcP3.slice(mainSrcP3.indexOf("app.on('will-quit'"), mainSrcP3.indexOf("app.on('will-quit'") + 700);
  assert.ok(willQuitBlockP3.includes('mcpServer.stop()'), 'will-quit must stop local MCP server');
}

await runV013Phase3McpServerTests();

// v0.14 Phase A: Bidirectional Image Clipboard Sync (in-memory file-transfer fork, mutex, 8MB & PNG magic)
async function runV014PhaseAClipboardImageTests() {
  const clipMod = require('../electron/modules/clipboard-image.cjs');
  const {
    MAX_CLIPBOARD_IMAGE_BYTES,
    PNG_MAGIC,
    isValidPngBuffer,
    readClipboardImagePng,
    writeClipboardImagePng,
  } = clipMod;
  const { createFileTransferManager, FILE_CHUNK_BYTES } = await import(
    '../renderer/modules/file-transfer.mjs'
  );

  // 1. PNG magic & size guard unit checks
  const validPng = Buffer.concat([PNG_MAGIC, Buffer.alloc(24000, 0x42)]);
  assert.equal(isValidPngBuffer(validPng), true);
  assert.equal(isValidPngBuffer(Buffer.from('not-a-png-header')), false);
  assert.equal(isValidPngBuffer(Buffer.concat([PNG_MAGIC, Buffer.alloc(64)]), 32), false);

  let storedImg = null;
  const mockNativeImage = {
    createFromBuffer: (buf) => ({
      isEmpty: () => buf.length < 16,
      toPNG: () => buf,
    }),
  };
  const mockClipboard = {
    readImage: () => storedImg || { isEmpty: () => true, toPNG: () => Buffer.alloc(0) },
    writeImage: (img) => {
      storedImg = img;
    },
  };

  assert.deepEqual(readClipboardImagePng(mockClipboard), { ok: true, empty: true });
  assert.equal(writeClipboardImagePng(mockClipboard, mockNativeImage, Buffer.from('bad')).reason, 'invalid_png_magic');
  assert.equal(
    writeClipboardImagePng(mockClipboard, mockNativeImage, validPng, 1024).reason,
    'image_too_large'
  );
  const wrote = writeClipboardImagePng(mockClipboard, mockNativeImage, validPng);
  assert.equal(wrote.ok, true);
  assert.equal(wrote.bytes, validPng.length);
  const readBack = readClipboardImagePng(mockClipboard);
  assert.equal(readBack.ok, true);
  assert.equal(readBack.empty, false);
  assert.ok(readBack.buffer.equals(validPng));
  assert.equal(readClipboardImagePng(mockClipboard, 1024).reason, 'image_too_large');
  assert.equal(MAX_CLIPBOARD_IMAGE_BYTES, 8 * 1024 * 1024);

  // 2. file-transfer.mjs behavioral tests: memory-only fork + permission separation + channel mutex
  function makeMockDc() {
    const sent = [];
    return {
      readyState: 'open',
      bufferedAmount: 0,
      sent,
      onmessage: null,
      send(data) {
        sent.push(typeof data === 'string' ? JSON.parse(data) : new Uint8Array(data));
      },
      close() {
        this.readyState = 'closed';
      },
      emit(data) {
        if (typeof this.onmessage === 'function') {
          this.onmessage({ data: typeof data === 'string' ? data : data });
        }
      },
    };
  }

  let fileRecvBeginCalls = 0;
  let fileRecvEndCalls = 0;
  let writtenClipBuf = null;
  let allowFile = false;
  let allowClip = true;
  const mockApi = {
    fileRecvBegin: async () => {
      fileRecvBeginCalls += 1;
      return { ok: true, finalName: 'doc.bin' };
    },
    fileRecvChunk: async (_id, u8) => ({ ok: true, receivedBytes: u8.byteLength }),
    fileRecvEnd: async () => {
      fileRecvEndCalls += 1;
      return { ok: true, finalName: 'doc.bin' };
    },
    writeClipboardImage: async (u8) => {
      writtenClipBuf = Buffer.from(u8);
      return { ok: true, bytes: u8.byteLength };
    },
  };

  const mgr = createFileTransferManager({
    showNotice: () => {},
    airdeskAPI: mockApi,
    isFileTransferAllowed: () => allowFile,
    isClipboardSyncAllowed: () => allowClip,
  });
  const dc = makeMockDc();
  mgr.attachFileTransferChannel(dc);

  // 2a. With fileTransfer=false, clipboardSync=true: regular file rejected, clipboard_image accepted in-memory
  dc.emit(JSON.stringify({ t: 'file:offer', id: 'f1', name: 'a.txt', size: 100 }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.sent[dc.sent.length - 1].t, 'file:reject', 'regular file must be rejected when fileTransfer=false');
  assert.equal(fileRecvBeginCalls, 0);

  dc.emit(JSON.stringify({ t: 'file:offer', id: 'c1', kind: 'clipboard_image', name: 'clipboard.png', size: validPng.length, mime: 'image/png' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.sent[dc.sent.length - 1].t, 'file:accept', 'clipboard_image must be accepted when clipboardSync=true');
  assert.equal(fileRecvBeginCalls, 0, 'clipboard_image must NEVER call fileRecvBegin (no disk .part)');

  // Send in 16KB chunks
  for (let off = 0; off < validPng.length; off += FILE_CHUNK_BYTES) {
    const slice = validPng.subarray(off, Math.min(validPng.length, off + FILE_CHUNK_BYTES));
    dc.emit(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength));
  }
  dc.emit(JSON.stringify({ t: 'file:done', id: 'c1', bytes: validPng.length }));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(writtenClipBuf && writtenClipBuf.equals(validPng), 'aggregated clipboard PNG must match byte-for-byte');
  assert.equal(dc.sent[dc.sent.length - 1].t, 'file:ack');
  assert.equal(dc.sent[dc.sent.length - 1].ok, true);

  // 2b. With fileTransfer=true, clipboardSync=false: clipboard_image must be rejected
  allowFile = true;
  allowClip = false;
  dc.emit(JSON.stringify({ t: 'file:offer', id: 'c2', kind: 'clipboard_image', size: 100 }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.sent[dc.sent.length - 1].t, 'file:reject', 'clipboard_image must be rejected when clipboardSync=false');

  // 2c. Shared channel mutex: while regular file is active, incoming clipboard_image is rejected with channel_busy
  allowClip = true;
  dc.emit(JSON.stringify({ t: 'file:offer', id: 'f2', name: 'big.zip', size: 50000 }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.sent[dc.sent.length - 1].t, 'file:accept');
  dc.emit(JSON.stringify({ t: 'file:offer', id: 'c3', kind: 'clipboard_image', size: 100 }));
  await new Promise((r) => setTimeout(r, 20));
  const lastReject = dc.sent[dc.sent.length - 1];
  assert.equal(lastReject.t, 'file:reject');
  assert.equal(lastReject.reason, 'channel_busy', 'clipboard_image must be rejected with channel_busy when file transfer is active');
  dc.emit(JSON.stringify({ t: 'file:cancel', id: 'f2' }));
  await new Promise((r) => setTimeout(r, 20));

  // 2d. Outgoing sendClipboardImageToPeer uses 16KB chunks + kind='clipboard_image'
  const sendPromise = mgr.sendClipboardImageToPeer(validPng);
  await new Promise((r) => setTimeout(r, 10));
  const outOffer = dc.sent.find((m) => m && m.t === 'file:offer' && m.kind === 'clipboard_image');
  assert.ok(outOffer && outOffer.size === validPng.length, 'outgoing clipboard image must emit file:offer with kind=clipboard_image');
  dc.emit(JSON.stringify({ t: 'file:accept', id: outOffer.id }));
  await new Promise((r) => setTimeout(r, 20));
  dc.emit(JSON.stringify({ t: 'file:ack', id: outOffer.id, ok: true }));
  const sendRes = await sendPromise;
  assert.equal(sendRes.ok, true);

  // 2e. Audit P1 regression: dc.onclose during active incoming clipboard_image must NOT call fileRecvEnd
  const recvEndBeforeClose = fileRecvEndCalls;
  dc.emit(JSON.stringify({ t: 'file:offer', id: 'c4', kind: 'clipboard_image', name: 'clipboard.png', size: validPng.length, mime: 'image/png' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dc.sent[dc.sent.length - 1].t, 'file:accept');
  dc.readyState = 'closed';
  if (typeof dc.onclose === 'function') dc.onclose();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fileRecvEndCalls, recvEndBeforeClose, 'dc.onclose must not call fileRecvEnd for in-memory clipboard_image');
  mgr.cleanupOnDisconnect();

  // 3. Backward-compatibility, audit P1/P2 fixes & least-privilege preload checks
  const hostSrcA = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/host.js'),
    'utf8'
  );
  assert.ok(
    /const prefer = data\.prefer === 'auto' \|\| data\.prefer === 'image' \? data\.prefer : 'text'/.test(hostSrcA),
    'host.js clip:pull must default omitted prefer to text so legacy clients never receive clipboard_image'
  );
  const fileTransferSrcA = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/modules/file-transfer.mjs'),
    'utf8'
  );
  assert.equal(
    fileTransferSrcA.includes('processNextOutgoingFile'),
    false,
    'file-transfer.mjs must not reference non-existent processNextOutgoingFile'
  );
  assert.ok(
    fileTransferSrcA.includes('processOutgoingFileQueue().catch'),
    'sendClipboardImageToPeer finally must resume queued regular files via processOutgoingFileQueue()'
  );
  assert.ok(
    /sendClipboardImageToPeer[\s\S]*if\s*\(\s*accepted\s*&&\s*fileDc\s*&&\s*fileDc\.readyState\s*===\s*'open'\s*\)[\s\S]*t:\s*'file:cancel'/.test(
      fileTransferSrcA
    ),
    'sendClipboardImageToPeer must send file:cancel on post-accept failure/timeout'
  );
  const viewerSrcA = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/viewer.js'),
    'utf8'
  );
  assert.ok(
    /sendClipboardImageToHost[\s\S]*if\s*\(\s*accepted\s*&&\s*fileDc\s*&&\s*fileDc\.readyState\s*===\s*'open'\s*\)[\s\S]*t:\s*'file:cancel'/.test(
      viewerSrcA
    ),
    'sendClipboardImageToHost must send file:cancel on post-accept failure/timeout'
  );
  assert.ok(
    viewerSrcA.includes('viewerIncomingClipChain = viewerIncomingClipChain'),
    'viewer.js fileDc.onmessage must serialize clipboard_image frames through a promise chain'
  );
  const preloadSrcA = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload.cjs'),
    'utf8'
  );
  const preloadViewerSrcA = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload-viewer.cjs'),
    'utf8'
  );
  assert.ok(preloadSrcA.includes('readClipboardImage') && preloadSrcA.includes('writeClipboardImage'));
  assert.ok(preloadSrcA.includes('viewerReadClipboardImage') && preloadSrcA.includes('viewerWriteClipboardImage'));
  assert.ok(preloadViewerSrcA.includes('viewerReadClipboardImage') && preloadViewerSrcA.includes('viewerWriteClipboardImage'));
  assert.equal(preloadViewerSrcA.includes('airdesk:clipboard-read-image'), false, 'popout preload must NOT expose host clipboard image IPC');
}

await runV014PhaseAClipboardImageTests();

// v0.14 Phase B (Wake-on-LAN) & Phase C (Aspect Ratio & Letterboxing Adaptation)
async function runV014PhaseBAndCTests() {
  const wol = require('../electron/modules/wol.cjs');
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const { computeNormalizedPoint } = await import('../renderer/modules/viewer-protocol.mjs');
  const {
    parseMacAddress,
    buildMagicPacket,
    isAllowedWolBroadcast,
    pickPrimaryPhysicalMac,
    sendWakeOnLan,
  } = wol;

  // --- Phase B: Wake-on-LAN ---
  // 1. MAC parsing & 102-byte Magic Packet
  const parsedColon = parseMacAddress('aa:bb:cc:dd:ee:ff');
  assert.equal(parsedColon.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(parseMacAddress('11-22-33-44-55-66').mac, '11:22:33:44:55:66');
  assert.equal(parseMacAddress('aabbccddeeff').mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(parseMacAddress('00:00:00:00:00:00'), null, 'all-zero MAC must be rejected');
  assert.equal(parseMacAddress('FF:FF:FF:FF:FF:FF'), null, 'broadcast MAC must be rejected');
  assert.equal(parseMacAddress('not-a-mac'), null);

  const packet = buildMagicPacket('AA:BB:CC:DD:EE:FF');
  assert.equal(packet.length, 102, 'WoL magic packet must be strictly 102 bytes');
  for (let i = 0; i < 6; i += 1) {
    assert.equal(packet[i], 0xff, `byte ${i} must be 0xFF`);
  }
  const macBytes = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
  for (let r = 0; r < 16; r += 1) {
    assert.ok(packet.subarray(6 + r * 6, 6 + (r + 1) * 6).equals(macBytes), `repeat ${r} must match MAC`);
  }
  assert.throws(() => buildMagicPacket('bad-mac'), /invalid_mac/);

  // 2. Virtual NIC filtering & physical priority (preferredIpv4 -> Ethernet -> Wi-Fi)
  const mockIfaces = {
    Tailscale: [{ family: 'IPv4', internal: false, address: '100.127.63.64', mac: '02:00:00:00:00:01' }],
    'Clash Meta': [{ family: 'IPv4', internal: false, address: '198.18.0.1', mac: '02:00:00:00:00:02' }],
    Mihomo: [{ family: 'IPv4', internal: false, address: '172.19.0.1', mac: '02:00:00:00:00:03' }],
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.25.16.1', mac: '00:15:5D:11:22:33' }],
    'VMware Network Adapter VMnet8': [{ family: 'IPv4', internal: false, address: '192.168.184.1', mac: '00:50:56:C0:00:08' }],
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.55', mac: 'AA:11:22:33:44:55' }],
    '以太网': [{ family: 'IPv4', internal: false, address: '192.168.1.10', mac: 'BB:11:22:33:44:55' }],
  };
  assert.equal(pickPrimaryPhysicalMac(mockIfaces), 'BB:11:22:33:44:55', 'wired Ethernet must beat Wi-Fi and virtual NICs');
  assert.equal(
    pickPrimaryPhysicalMac(mockIfaces, '192.168.1.55'),
    'AA:11:22:33:44:55',
    'preferredIpv4 must select matching physical Wi-Fi NIC'
  );
  assert.equal(
    pickPrimaryPhysicalMac({
      Tailscale: mockIfaces.Tailscale,
      'Clash Meta': mockIfaces['Clash Meta'],
      'vEthernet (WSL)': mockIfaces['vEthernet (WSL)'],
    }),
    '',
    'must return empty string when only virtual adapters exist'
  );

  // 3. RFC1918 / 255.255.255.255 broadcast allowlist
  assert.equal(isAllowedWolBroadcast('255.255.255.255'), true);
  assert.equal(isAllowedWolBroadcast('192.168.1.255'), true);
  assert.equal(isAllowedWolBroadcast('10.255.255.255'), true);
  assert.equal(isAllowedWolBroadcast('172.16.0.255'), true);
  assert.equal(isAllowedWolBroadcast('172.31.255.255'), true);
  assert.equal(isAllowedWolBroadcast('8.8.8.8'), false, 'public IP must be blocked');
  assert.equal(isAllowedWolBroadcast('100.64.0.255'), false, 'Tailscale CGNAT must be blocked');
  assert.equal(isAllowedWolBroadcast('198.18.0.255'), false, 'Clash TUN range must be blocked');
  assert.equal(isAllowedWolBroadcast('127.0.0.1'), false, 'loopback must be blocked');
  assert.equal(isAllowedWolBroadcast('172.32.0.255'), false, 'non-RFC1918 172.32 must be blocked');

  const rejectedWol = await sendWakeOnLan({
    macAddress: 'AA:BB:CC:DD:EE:FF',
    broadcastAddresses: ['8.8.8.8'],
  });
  assert.equal(rejectedWol.ok, false);
  assert.equal(rejectedWol.reason, 'invalid_broadcast_address');
  const invalidMacWol = await sendWakeOnLan({ macAddress: '00:00:00:00:00:00' });
  assert.equal(invalidMacWol.ok, false);
  assert.equal(invalidMacWol.reason, 'invalid_mac');

  // 4. viewer-store legacy migration & Phase B/C persistence
  const tmpWolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v014-bc-'));
  try {
    const legacyState = {
      hosts: [
        {
          hostId: 'host-legacy-1',
          hostLabel: 'OldDesk',
          lastLanIp: '192.168.1.88',
          lastLanPort: 47820,
          lastSignalingUrl: '',
          lastMode: 'direct',
          lastUsedMs: 1700000000000,
        },
      ],
      tokens: {},
      prefs: {
        preset: 'smooth',
        resolution: '1080p',
        fps: 60,
        maxBitrateKbps: 16000,
        latencyMode: 'ultra_low',
        scaleMode: 'invalid_mode',
      },
    };
    fs.writeFileSync(path.join(tmpWolDir, 'viewer-state.json'), JSON.stringify(legacyState), 'utf8');
    const vStore = createViewerStore({ userDataDir: tmpWolDir });
    const loadedHosts = vStore.listHosts();
    assert.equal(loadedHosts.length, 1);
    assert.equal(loadedHosts[0].macAddress, '', 'legacy host must default macAddress to empty string');
    assert.equal(loadedHosts[0].wolBroadcast, '', 'legacy host must default wolBroadcast to empty string');
    assert.equal(vStore.getPrefs().scaleMode, 'contain', 'invalid legacy scaleMode must fallback to contain');

    vStore.upsertHost({
      hostId: 'host-legacy-1',
      macAddress: 'aa-bb-cc-dd-ee-ff',
      wolBroadcast: '192.168.1.255',
    });
    assert.equal(vStore.listHosts()[0].macAddress, 'AA:BB:CC:DD:EE:FF');
    assert.equal(vStore.listHosts()[0].wolBroadcast, '192.168.1.255');
    // Re-upsert without macAddress must preserve previously learned MAC
    vStore.upsertHost({ hostId: 'host-legacy-1', lastLanIp: '192.168.1.89' });
    assert.equal(vStore.listHosts()[0].macAddress, 'AA:BB:CC:DD:EE:FF');

    // scaleMode prefs validation
    assert.equal(vStore.updatePrefs({ scaleMode: 'cover' }).scaleMode, 'cover');
    assert.equal(vStore.updatePrefs({ scaleMode: 'native' }).scaleMode, 'native');
    assert.equal(vStore.updatePrefs({ scaleMode: 'bogus' }).scaleMode, 'native', 'bogus scaleMode must be ignored');
  } finally {
    fs.rmSync(tmpWolDir, { recursive: true, force: true });
  }

  // 5. Phase B security boundaries in lan-server.cjs / main.cjs / preloads
  const lanSrcBC = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/modules/lan-server.cjs'),
    'utf8'
  );
  const hereIdx = lanSrcBC.indexOf("t: 'airdesk:here'");
  assert.ok(hereIdx > 0);
  const hereSnippet = lanSrcBC.slice(hereIdx, hereIdx + 400);
  assert.equal(hereSnippet.includes('macAddress'), false, 'airdesk:here UDP broadcast must NEVER expose macAddress');
  const ephemIdx = lanSrcBC.indexOf('ephemeral: true,');
  assert.ok(ephemIdx > 0);
  const ephemSnippet = lanSrcBC.slice(ephemIdx, ephemIdx + 350);
  assert.equal(ephemSnippet.includes('macAddress'), false, 'ephemeral client:approved must NEVER expose macAddress');

  const mainSrcBC = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/main.cjs'),
    'utf8'
  );
  assert.ok(
    /ipcMain\.handle\('airdesk:viewer-send-wol'[\s\S]{0,400}validateIpcSender\(event, 'viewer'\)[\s\S]{0,600}isAllowedWolBroadcast/.test(
      mainSrcBC
    ),
    'airdesk:viewer-send-wol must enforce validateIpcSender(viewer) and isAllowedWolBroadcast'
  );
  const preloadSrcBC = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload.cjs'),
    'utf8'
  );
  const preloadViewerSrcBC = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload-viewer.cjs'),
    'utf8'
  );
  assert.ok(preloadSrcBC.includes('viewerSendWol') && preloadViewerSrcBC.includes('viewerSendWol'));

  // --- Phase C: Cross-Machine Aspect Ratio & Letterboxing Adaptation ---
  // 6a. contain mode (default) with 16:9 video in 4:3 box (letterbox) & 21:9 box (pillarbox)
  const containCenter = computeNormalizedPoint({
    clientX: 400,
    clientY: 300,
    rect: { left: 0, top: 0, width: 800, height: 600 },
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'contain',
  });
  assert.deepEqual(containCenter, { x: 0.5, y: 0.5 });
  // Top black bar in 4:3 box (video height = 800/(16/9) = 450, top margin = 75) -> clamped to y=0
  const containTopBar = computeNormalizedPoint({
    clientX: 400,
    clientY: 20,
    rect: { left: 0, top: 0, width: 800, height: 600 },
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'contain',
  });
  assert.deepEqual(containTopBar, { x: 0.5, y: 0 });

  // 6b. cover mode: 16:9 video in 1:1 square box (left/right cropped)
  const coverSquareCenter = computeNormalizedPoint({
    clientX: 500,
    clientY: 500,
    rect: { left: 0, top: 0, width: 1000, height: 1000 },
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'cover',
  });
  assert.deepEqual(coverSquareCenter, { x: 0.5, y: 0.5 });
  const coverSquareLeft = computeNormalizedPoint({
    clientX: 0,
    clientY: 500,
    rect: { left: 0, top: 0, width: 1000, height: 1000 },
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'cover',
  });
  assert.equal(coverSquareLeft.x, 0.21875);
  assert.equal(coverSquareLeft.y, 0.5);
  const coverSquareRight = computeNormalizedPoint({
    clientX: 1000,
    clientY: 500,
    rect: { left: 0, top: 0, width: 1000, height: 1000 },
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'cover',
  });
  assert.equal(coverSquareRight.x, 0.78125);

  // 6c. cover mode extreme aspect ratios: 21:9 ultrawide & 9:16 portrait in 16:9 box
  const cover21x9Center = computeNormalizedPoint({
    clientX: 960,
    clientY: 540,
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    videoWidth: 3440,
    videoHeight: 1440,
    scaleMode: 'cover',
  });
  assert.deepEqual(cover21x9Center, { x: 0.5, y: 0.5 });
  const cover21x9Left = computeNormalizedPoint({
    clientX: 0,
    clientY: 540,
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    videoWidth: 3440,
    videoHeight: 1440,
    scaleMode: 'cover',
  });
  assert.ok(cover21x9Left.x > 0.12 && cover21x9Left.x < 0.14, '21:9 cover left edge should map inside cropped region');

  const cover9x16Top = computeNormalizedPoint({
    clientX: 960,
    clientY: 0,
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    videoWidth: 1080,
    videoHeight: 1920,
    scaleMode: 'cover',
  });
  const cover9x16Bottom = computeNormalizedPoint({
    clientX: 960,
    clientY: 1080,
    rect: { left: 0, top: 0, width: 1920, height: 1080 },
    videoWidth: 1080,
    videoHeight: 1920,
    scaleMode: 'cover',
  });
  assert.equal(cover9x16Top.x, 0.5);
  assert.ok(Math.abs(cover9x16Top.y + cover9x16Bottom.y - 1) < 0.0001, '9:16 cover top/bottom crop must be symmetric');
  assert.ok(cover9x16Top.y > 0.34 && cover9x16Top.y < 0.35);

  // 6d. native mode: scrolled container with negative rect.left & rect.top
  const nativeScrolledCenter = computeNormalizedPoint({
    clientX: 880,
    clientY: 470,
    rect: { left: -400, top: -250, width: 2560, height: 1440 },
    videoWidth: 2560,
    videoHeight: 1440,
    scaleMode: 'native',
  });
  assert.deepEqual(nativeScrolledCenter, { x: 0.5, y: 0.5 });
  const nativeScrolledOrigin = computeNormalizedPoint({
    clientX: 0,
    clientY: 0,
    rect: { left: -400, top: -250, width: 2560, height: 1440 },
    videoWidth: 2560,
    videoHeight: 1440,
    scaleMode: 'native',
  });
  assert.equal(nativeScrolledOrigin.x, 0.15625);
  assert.equal(nativeScrolledOrigin.y, 0.17361);
  // Out-of-bounds clamp in native mode
  const nativeClamped = computeNormalizedPoint({
    clientX: 3000,
    clientY: -500,
    rect: { left: -400, top: -250, width: 2560, height: 1440 },
    videoWidth: 2560,
    videoHeight: 1440,
    scaleMode: 'native',
  });
  assert.deepEqual(nativeClamped, { x: 1, y: 0 });

  // 7. UI & wiring checks for Phase B & Phase C
  const htmlSrcBC = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/index.html'),
    'utf8'
  );
  assert.ok(htmlSrcBC.includes('id="vHudScaleModeSelect"'));
  assert.ok(htmlSrcBC.includes('id="vHudScaleHint"'));
  assert.ok(htmlSrcBC.includes('data-scale-mode="native"'));
  const viewerSrcBC = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/viewer.js'),
    'utf8'
  );
  assert.ok(viewerSrcBC.includes('局域网唤醒 (WoL)'));
  assert.ok(viewerSrcBC.includes('scaleMode: normalizeViewerScaleMode(viewerPrefs.scaleMode)'));
  assert.ok(viewerSrcBC.includes("viewerVideoWrap.addEventListener('scroll', invalidateVideoRect"));
}

await runV014PhaseBAndCTests();

// v0.14 Phase D: Privacy Curtain (WDA_EXCLUDEFROMCAPTURE, opt-in remote policy, 6-layer anti-lockout)
async function runV014PhaseDPrivacyCurtainTests() {
  const {
    parseWindowsBuild,
    isPrivacyCurtainSupported,
    createPrivacyCurtainManager,
  } = require('../electron/modules/privacy-curtain.cjs');

  // 1. OS & Windows build gating (>= 19041)
  assert.equal(parseWindowsBuild('10.0.19041'), 19041);
  assert.equal(parseWindowsBuild('10.0.22631'), 22631);
  assert.equal(parseWindowsBuild('6.1.7601'), 0);
  assert.equal(isPrivacyCurtainSupported({ platform: 'win32', osRelease: '10.0.19041' }), true);
  assert.equal(isPrivacyCurtainSupported({ platform: 'win32', osRelease: '10.0.22631' }), true);
  assert.equal(isPrivacyCurtainSupported({ platform: 'win32', osRelease: '10.0.18363' }), false);
  assert.equal(isPrivacyCurtainSupported({ platform: 'darwin', osRelease: '10.0.22631' }), false);

  // 2. Full 6-layer gate & synchronous destroy() verification with multi-monitor mock
  const createdWindows = [];
  class MockCurtainWindow {
    constructor(opts) {
      this.opts = opts;
      this.contentProtection = false;
      this.ignoreMouse = false;
      this.alwaysOnTopArgs = null;
      this.shownInactive = false;
      this.destroyed = false;
      this.closed = false;
      createdWindows.push(this);
    }
    setContentProtection(v) {
      this.contentProtection = Boolean(v);
    }
    setIgnoreMouseEvents(v) {
      this.ignoreMouse = Boolean(v);
    }
    setAlwaysOnTop(v, level) {
      this.alwaysOnTopArgs = [v, level];
    }
    setBounds(b) {
      this.bounds = b;
    }
    loadURL(u) {
      this.url = u;
      return Promise.resolve();
    }
    showInactive() {
      this.shownInactive = true;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
    close() {
      this.closed = true;
    }
  }

  const displayListeners = new Map();
  const mockScreen = {
    getAllDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
      { id: 2, bounds: { x: 2560, y: 0, width: 1920, height: 1080 } },
    ],
    on: (evt, fn) => {
      displayListeners.set(evt, fn);
    },
    removeListener: (evt, fn) => {
      if (displayListeners.get(evt) === fn) displayListeners.delete(evt);
    },
  };

  let gate = {
    hasActiveSession: false,
    authoritativeControlEnabled: false,
    ephemeral: false,
    mediaMode: 'av',
  };
  let allowRemote = false;
  const stateEvents = [];
  const mgr = createPrivacyCurtainManager({
    BrowserWindow: MockCurtainWindow,
    screen: mockScreen,
    platform: 'win32',
    osRelease: '10.0.22631',
    getSessionGate: () => gate,
    getAllowRemote: () => allowRemote,
    onStateChanged: (st) => stateEvents.push(st),
  });

  // Gate checks
  assert.equal(mgr.enable({ source: 'host' }).reason, 'no_active_session');
  gate.hasActiveSession = true;
  gate.mediaMode = 'data_only';
  gate.authoritativeControlEnabled = true;
  assert.equal(mgr.enable({ source: 'host' }).reason, 'data_only_mode');
  gate.mediaMode = 'av';
  gate.authoritativeControlEnabled = false;
  assert.equal(mgr.enable({ source: 'host' }).reason, 'view_only_mode');
  gate.authoritativeControlEnabled = true;
  gate.ephemeral = true;
  assert.equal(mgr.enable({ source: 'host' }).reason, 'ephemeral_session');
  gate.ephemeral = false;

  // Remote opt-in gate (default false)
  assert.equal(mgr.enable({ source: 'remote' }).reason, 'remote_privacy_not_allowed');
  assert.equal(mgr.getActiveWindowCount(), 0);

  // Host local enable works even when allowRemote=false
  const hostOn = mgr.enable({ source: 'host' });
  assert.equal(hostOn.ok, true);
  assert.equal(mgr.getActiveWindowCount(), 2, 'must cover every display');
  assert.equal(createdWindows.length, 2);
  for (const w of createdWindows) {
    assert.equal(w.contentProtection, true, 'WDA_EXCLUDEFROMCAPTURE via setContentProtection(true) is mandatory');
    assert.equal(w.ignoreMouse, true);
    assert.deepEqual(w.alwaysOnTopArgs, [true, 'screen-saver']);
    assert.equal(w.shownInactive, true);
  }
  assert.equal(displayListeners.size, 3);

  // Remote unconditional dismiss must work even when allowRemote=false, and must use synchronous destroy()
  const dismissed = mgr.disable('remote_manual');
  assert.equal(dismissed.ok, true);
  assert.equal(mgr.getState().active, false);
  assert.equal(mgr.getActiveWindowCount(), 0);
  assert.equal(displayListeners.size, 0, 'display listeners must be cleaned up on disable');
  for (const w of createdWindows) {
    assert.equal(w.destroyed, true, 'must call synchronous win.destroy()');
    assert.equal(w.closed, false, 'must not rely on async win.close()');
  }

  // Remote enable when allowRemote=true, then instant auto-dismiss when Host flips allowRemote -> false
  allowRemote = true;
  const remoteOn = mgr.enable({ source: 'remote' });
  assert.equal(remoteOn.ok, true);
  assert.equal(mgr.getState().active, true);
  assert.equal(mgr.getState().openedBy, 'remote');
  allowRemote = false;
  const afterPolicyOff = mgr.notifyPolicyChanged();
  assert.equal(afterPolicyOff.active, false, 'turning off allowRemotePrivacyCurtain must immediately dismiss active curtain');
  assert.equal(afterPolicyOff.reason, 'remote_policy_disabled');
  assert.equal(mgr.getActiveWindowCount(), 0);

  // 3. trust-store.cjs default allowRemotePrivacyCurtain === false
  const tmpTrustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v014-d-'));
  try {
    const tStore = createTrustStore({ userDataDir: tmpTrustDir });
    assert.equal(tStore.getHostSettings().allowRemotePrivacyCurtain, false, 'allowRemotePrivacyCurtain must default to false');
    assert.equal(tStore.updateHostSettings({ allowRemotePrivacyCurtain: true }).allowRemotePrivacyCurtain, true);
    assert.equal(tStore.updateHostSettings({ allowRemotePrivacyCurtain: false }).allowRemotePrivacyCurtain, false);
  } finally {
    fs.rmSync(tmpTrustDir, { recursive: true, force: true });
  }

  // 4. Main-process 6-layer wiring & least-privilege preload isolation
  const mainSrcD = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/main.cjs'),
    'utf8'
  );
  assert.ok(mainSrcD.includes("privacyCurtain.disable('uncaught_exception')"));
  assert.ok(mainSrcD.includes("privacyCurtain.disable('app_quit')"));
  assert.ok(mainSrcD.includes("privacyCurtain.disable('physical_mouse_override')"));
  assert.ok(mainSrcD.includes("privacyCurtain.disable('secure_desktop_entered')"));
  assert.ok(mainSrcD.includes("privacyCurtain.disable('session_inactive')"));
  assert.ok(mainSrcD.includes("privacyCurtain.disable('ephemeral_session')"));
  assert.ok(mainSrcD.includes("privacyCurtain.disable('switched_to_view_only')"));
  assert.ok(mainSrcD.includes('privacyCurtain.notifyPolicyChanged()'));
  assert.ok(mainSrcD.includes('trustStore.getHostSettings().allowRemotePrivacyCurtain'));

  const preloadSrcD = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload.cjs'),
    'utf8'
  );
  const preloadViewerSrcD = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../electron/preload-viewer.cjs'),
    'utf8'
  );
  assert.ok(preloadSrcD.includes('getPrivacyCurtainState') && preloadSrcD.includes('setPrivacyCurtain'));
  assert.equal(preloadViewerSrcD.includes('setPrivacyCurtain'), false, 'popout preload must NOT expose host privacy curtain IPC');
  assert.equal(preloadViewerSrcD.includes('airdesk:privacy-curtain-set'), false);

  const hostSrcD = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/host.js'),
    'utf8'
  );
  assert.ok(hostSrcD.includes("data.t === 'privacy:set'") && hostSrcD.includes("t: 'privacy:state'"));
  const viewerSrcD = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/viewer.js'),
    'utf8'
  );
  assert.ok(viewerSrcD.includes("msg.t === 'privacy:state'") && viewerSrcD.includes("t: 'privacy:set'"));
}

await runV014PhaseDPrivacyCurtainTests();

async function runV0141WanCompatPhase1Tests() {
  const { normalizeSignalingWsUrl } = await import('../renderer/modules/viewer-protocol.mjs');
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'https://a.ts.net:8443' }),
    'wss://a.ts.net:8443/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'https://a.ts.net:8443/' }),
    'wss://a.ts.net:8443/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'wss://a.ts.net:8443/ws/signaling' }),
    'wss://a.ts.net:8443/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'http://127.0.0.1:47821' }),
    'ws://127.0.0.1:47821/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'relay.example.com' }),
    'wss://relay.example.com/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'https://a.ts.net/custom/ws/signaling' }),
    'wss://a.ts.net/custom/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'https://a.ts.net/custom/ws/signaling/' }),
    'wss://a.ts.net/custom/ws/signaling'
  );
  assert.equal(
    normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'https://a.ts.net:8443?foo=bar' }),
    'wss://a.ts.net:8443/ws/signaling?foo=bar'
  );
  assert.equal(normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'ftp://bad.example.com' }), '');
  assert.equal(normalizeSignalingWsUrl({ mode: 'relay', relayUrl: 'http://bad host name' }), '');

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const viewerSrc = fs.readFileSync(path.resolve(testDir, '../renderer/viewer.js'), 'utf8');
  assert.ok(viewerSrc.includes("const effectiveIp = mode === 'relay' ? '' : ip;"));
  assert.ok(viewerSrc.includes("ip: ep.mode === 'relay' ? '' : ep.ip"));
  assert.ok(viewerSrc.includes('if (IS_POPOUT_WINDOW && msg.hostLabel)'));
  assert.ok(viewerSrc.includes('首次连接该电脑，请填入对方屏幕上的 6 位配对码'));

  const indexHtml = fs.readFileSync(path.resolve(testDir, '../renderer/index.html'), 'utf8');
  const relayKeyIdx = indexHtml.indexOf('id="relayAccessKeyField"');
  const natDrawerIdx = indexHtml.indexOf('高级 NAT 穿透与双模网络');
  assert.ok(relayKeyIdx > 0 && natDrawerIdx > 0 && relayKeyIdx < natDrawerIdx, 'relayAccessKeyField must appear above NAT adv-drawer');

  const hostSrc = fs.readFileSync(path.resolve(testDir, '../renderer/host.js'), 'utf8');
  assert.ok(hostSrc.includes("document.getElementById('relayAccessKeyField')"));
}

await runV0141WanCompatPhase1Tests();

async function runV015WanDiagAndAgentE2eeTests() {
  // 1. Task 2.1: probeRelayHealth, formatRelayProbeFeedback, isNonTransientSignalingError
  const {
    buildRelayHealthUrl,
    probeRelayHealth,
    formatRelayProbeFeedback,
    isNonTransientSignalingError,
  } = await import('../renderer/modules/signaling-client.mjs');

  assert.equal(buildRelayHealthUrl('wss://a.ts.net:8443/ws/signaling'), 'https://a.ts.net:8443/health');
  assert.equal(buildRelayHealthUrl('http://127.0.0.1:47821'), 'http://127.0.0.1:47821/health');
  assert.equal(buildRelayHealthUrl('relay.example.com'), 'https://relay.example.com/health');
  assert.equal(buildRelayHealthUrl('ftp://invalid'), '');

  const okRelayRes = await probeRelayHealth('https://relay.example.com:8443', {
    fetchFn: async (url) => {
      assert.equal(url, 'https://relay.example.com:8443/health');
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            service: 'airdesk-relay-server',
            protocolVersion: 2,
            stunCount: 3,
            hasTurn: false,
            requiresAccessKey: true,
          }),
      };
    },
  });
  assert.equal(okRelayRes.isAirDeskRelay, true);
  assert.equal(okRelayRes.requiresAccessKey, true);
  assert.equal(okRelayRes.hasTurn, false);
  assert.equal(okRelayRes.stunCount, 3);
  const okFb = formatRelayProbeFeedback(okRelayRes);
  assert.equal(okFb.ok, true);
  assert.match(okFb.text, /需要密钥: 是/);
  assert.match(okFb.text, /TURN 中继: 未配置/);

  const wrongServiceRes = await probeRelayHealth('https://other.example.com', {
    fetchFn: async () => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, service: 'WindowsPCAgent' }),
    }),
  });
  assert.equal(wrongServiceRes.isAirDeskRelay, false);
  assert.match(formatRelayProbeFeedback(wrongServiceRes).text, /返回了其他服务/);

  const badGatewayRes = await probeRelayHealth('https://down.example.com', {
    fetchFn: async () => ({ status: 502, text: async () => 'Bad Gateway' }),
  });
  assert.match(formatRelayProbeFeedback(badGatewayRes).text, /502/);

  assert.equal(isNonTransientSignalingError({ message: 'Invalid RELAY_ACCESS_KEY' }), true);
  assert.equal(
    isNonTransientSignalingError({ message: 'Forbidden: host registration is restricted to local desktop host' }),
    true
  );
  assert.equal(isNonTransientSignalingError({ message: 'Temporary network timeout' }), false);

  // 2. Task 2.2: ice-diagnostics.mjs (4 NAT scenarios)
  const { analyzeIceDiagnostics } = await import('../renderer/modules/ice-diagnostics.mjs');

  // 2a. China Mobile Symmetric NAT sample (same raddr:rport -> 2 different srflx public ports, no TURN)
  const symDiag = analyzeIceDiagnostics({
    localCandidates: [
      'candidate:1 1 udp 2122260223 192.168.1.25 51234 typ host generation 0',
      'candidate:2 1 udp 1686052607 117.136.40.88 41001 typ srflx raddr 192.168.1.25 rport 51234 generation 0',
      'candidate:3 1 udp 1686052606 117.136.40.88 41999 typ srflx raddr 192.168.1.25 rport 51234 generation 0',
    ],
    remoteCandidates: [
      'candidate:4 1 udp 1686052607 223.104.90.12 52010 typ srflx raddr 192.168.0.10 rport 52010 generation 0',
    ],
    iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
    iceConnectionState: 'failed',
    elapsedMs: 9200,
  });
  assert.equal(symDiag.code, 'SYMMETRIC_NAT_NO_TURN');
  assert.equal(symDiag.flags.detectedSymmetricNat, true);
  assert.equal(symDiag.flags.hasTurnConfigured, false);
  assert.match(symDiag.title, /对称型 NAT/);

  // 2b. Clash / Mihomo 198.18.0.1 Fake-IP TUN sample (no relay)
  const tunDiag = analyzeIceDiagnostics({
    localCandidates: [
      'candidate:1 1 udp 2122260223 198.18.0.1 54321 typ host generation 0',
      'candidate:2 1 udp 1686052607 183.14.22.10 54321 typ srflx raddr 198.18.0.1 rport 54321 generation 0',
    ],
    remoteCandidates: [
      'candidate:3 1 udp 1686052607 120.230.11.9 50000 typ srflx raddr 192.168.1.8 rport 50000 generation 0',
    ],
    iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
    iceConnectionState: 'failed',
    elapsedMs: 8500,
  });
  assert.equal(tunDiag.code, 'PROXY_TUN_NO_RELAY');
  assert.equal(tunDiag.flags.detectedProxyTun, true);
  assert.match(tunDiag.title, /TUN \/ 198\.18/);

  // 2c. Single-ended public IPv6 without TURN
  const v6Diag = analyzeIceDiagnostics({
    localCandidates: [
      'candidate:1 1 udp 2122260223 2409:8a55:1234:5678::10 51000 typ host generation 0',
      'candidate:2 1 udp 1686052607 111.20.30.40 51000 typ srflx raddr 192.168.1.5 rport 51000 generation 0',
    ],
    remoteCandidates: [
      'candidate:3 1 udp 2122260223 fe80::1 52000 typ host generation 0',
      'candidate:4 1 udp 1686052607 112.20.30.41 52000 typ srflx raddr 192.168.0.5 rport 52000 generation 0',
    ],
    iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
    iceConnectionState: 'checking',
    elapsedMs: 8100,
  });
  assert.equal(v6Diag.code, 'ONE_SIDED_IPV6_NO_TURN');
  assert.equal(v6Diag.flags.localHasPublicIpv6, true);
  assert.equal(v6Diag.flags.remoteHasPublicIpv6, false);

  // 2d. STUN timeout (zero srflx on both sides)
  const noStunDiag = analyzeIceDiagnostics({
    localCandidates: ['candidate:1 1 udp 2122260223 192.168.1.5 51000 typ host generation 0'],
    remoteCandidates: ['candidate:2 1 udp 2122260223 192.168.0.9 52000 typ host generation 0'],
    iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
    iceConnectionState: 'failed',
    elapsedMs: 9000,
  });
  assert.equal(noStunDiag.code, 'STUN_TIMEOUT_NO_SRFLX');

  // 3. Task 2.3: agent-wss-e2ee.mjs (ECDH + AES-256-GCM + tamper + anti-replay + oversize + close)
  const {
    createAgentWssE2eeChannel,
    MAX_E2EE_PLAINTEXT_BYTES,
    MAX_E2EE_FRAME_CT_B64_CHARS,
  } = await import('../renderer/modules/agent-wss-e2ee.mjs');

  const hostE2ee = createAgentWssE2eeChannel({ role: 'host', hostId: 'host_e2ee_test' });
  const viewerE2ee = createAgentWssE2eeChannel({ role: 'viewer', hostId: 'host_e2ee_test' });

  const hostInit = await hostE2ee.createInitMessage();
  const viewerInit = await viewerE2ee.createInitMessage();
  await hostE2ee.handleInit(viewerInit);
  await viewerE2ee.handleInit(hostInit);
  assert.equal(hostE2ee.isOpen(), true);
  assert.equal(viewerE2ee.isOpen(), true);

  const f1 = await viewerE2ee.encryptFrame('hello-from-viewer');
  assert.equal(f1.seq, 1);
  assert.equal(await hostE2ee.decryptFrame(f1), 'hello-from-viewer');

  // Tampered ciphertext MUST be rejected without advancing lastRecvSeq
  const f2 = await viewerE2ee.encryptFrame('secret-payload-2');
  const rawCt = Buffer.from(f2.ctB64, 'base64');
  rawCt[0] ^= 0xff;
  const tamperedF2 = Object.assign({}, f2, { ctB64: rawCt.toString('base64') });
  await assert.rejects(() => hostE2ee.decryptFrame(tamperedF2), /authentication failed/i);

  // Legitimate f2 (seq=2) must still succeed because tampered frame did not advance watermark
  assert.equal(await hostE2ee.decryptFrame(f2), 'secret-payload-2');

  // Replaying old seq=1 or seq=2 MUST be rejected
  await assert.rejects(() => hostE2ee.decryptFrame(f1), /replayed/i);
  await assert.rejects(() => hostE2ee.decryptFrame(f2), /replayed/i);

  // Oversized plaintext & ciphertext cap rejection
  await assert.rejects(
    () => viewerE2ee.encryptFrame('X'.repeat(MAX_E2EE_PLAINTEXT_BYTES + 10)),
    /exceeds limit/i
  );
  await assert.rejects(
    () =>
      hostE2ee.decryptFrame({
        type: 'agent:e2ee_frame',
        seq: 99,
        ivB64: f2.ivB64,
        ctB64: 'A'.repeat(MAX_E2EE_FRAME_CT_B64_CHARS + 4),
      }),
    /wire cap/i
  );

  // Key destruction on close
  hostE2ee.close('test_done');
  viewerE2ee.close('test_done');
  assert.equal(hostE2ee.isOpen(), false);
  await assert.rejects(() => viewerE2ee.encryptFrame('after-close'), /not open/i);

  // 4. Task 2.3 E2E Integration Test: WebRTC ICE failed (no DataChannel), Viewer calls Host sys_info & read_file over E2EE WSS
  const { createAgentRpcTransport } = await import('../renderer/modules/agent-rpc.mjs');
  const { createAgentAuditLogger } = require('../electron/modules/agent-audit.cjs');
  const { createAgentExecutor } = require('../electron/modules/agent-executor.cjs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-e2ee-e2e-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeUserData = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeUserData, { recursive: true });
  const targetFile = path.join(fakeHome, 'wan-e2ee-secret.txt');
  const secretFileContent = 'AIRDESK_E2EE_WSS_FALLBACK_VERIFIED_2026';
  fs.writeFileSync(targetFile, secretFileContent, 'utf8');

  try {
    const auditLogger = createAgentAuditLogger({ userDataDir: fakeUserData });
    const executor = createAgentExecutor({
      getPolicy: () => ({ mode: 'readonly', allowedRoots: [fakeHome] }),
      userDataDir: fakeUserData,
      homeDir: fakeHome,
      auditLogger,
    });

    const wireObservedFrames = [];
    let e2eHostE2ee = null;
    let e2eViewerE2ee = null;

    // Blind-forwarding simulated signaling relay (never decrypts, inspects wire for plaintext leak)
    const relayForward = (fromRole, msg) => {
      const serialized = JSON.stringify(msg);
      wireObservedFrames.push(serialized);
      assert.equal(
        serialized.includes(secretFileContent),
        false,
        'Relay wire MUST NEVER contain plaintext file contents'
      );
      assert.equal(
        serialized.includes('sys_info'),
        false,
        'Relay wire MUST NEVER contain plaintext RPC tool names'
      );
      queueMicrotask(() => {
        const target = fromRole === 'host' ? e2eViewerE2ee : e2eHostE2ee;
        if (!target) return;
        if (msg.type === 'agent:e2ee_init') {
          target.handleInit(msg).catch(() => {});
        } else if (msg.type === 'agent:e2ee_frame') {
          target.handleFrame(msg).catch(() => {});
        }
      });
      return true;
    };

    e2eHostE2ee = createAgentWssE2eeChannel({
      role: 'host',
      hostId: 'e2e_host_01',
      sendSignaling: (m) => relayForward('host', m),
    });
    e2eViewerE2ee = createAgentWssE2eeChannel({
      role: 'viewer',
      hostId: 'e2e_host_01',
      sendSignaling: (m) => relayForward('viewer', m),
    });

    const hostRpc = createAgentRpcTransport({
      role: 'host',
      onRequest: async ({ reqId, tool, args, signal }) =>
        executor.execute({
          reqId,
          tool,
          args,
          signal,
          deviceLabel: 'E2EE-Viewer',
          ephemeral: false,
        }),
    });
    const viewerRpc = createAgentRpcTransport({ role: 'viewer' });

    // Handshake via blind relay (simulating WebRTC ICE failure with zero DataChannels)
    const hostOpenP = new Promise((resolve) => e2eHostE2ee.channel.addEventListener('open', resolve));
    const viewerOpenP = new Promise((resolve) => e2eViewerE2ee.channel.addEventListener('open', resolve));
    await Promise.all([e2eHostE2ee.sendInit(), e2eViewerE2ee.sendInit()]);
    await Promise.all([hostOpenP, viewerOpenP]);

    hostRpc.attachChannel(e2eHostE2ee.channel);
    viewerRpc.attachChannel(e2eViewerE2ee.channel);
    assert.equal(hostRpc.isOpen(), true);
    assert.equal(viewerRpc.isOpen(), true);

    const sysInfoRes = await viewerRpc.sendRequest('sys_info', {});
    assert.equal(typeof sysInfoRes.hostname, 'string');
    assert.ok(sysInfoRes.hostname.length > 0);

    const readRes = await viewerRpc.sendRequest('read_file', { path: targetFile });
    assert.equal(readRes.content, secretFileContent);
    assert.ok(wireObservedFrames.length >= 4, 'Expected encrypted signaling frames on the wire');

    hostRpc.detachChannel('e2e_done');
    viewerRpc.detachChannel('e2e_done');
    e2eHostE2ee.close('e2e_done');
    e2eViewerE2ee.close('e2e_done');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await runV015WanDiagAndAgentE2eeTests();

async function runV0151AuditRegressionTests() {
  const { buildRelayHealthUrl } = await import('../renderer/modules/signaling-client.mjs');
  const { createAgentWssE2eeChannel } = await import('../renderer/modules/agent-wss-e2ee.mjs');

  // 1. P2-2: buildRelayHealthUrl preserves reverse-proxy subpath prefixes
  assert.equal(buildRelayHealthUrl('https://a.com/airdesk/ws/signaling'), 'https://a.com/airdesk/health');
  assert.equal(buildRelayHealthUrl('wss://a.com/airdesk/ws/signaling'), 'https://a.com/airdesk/health');
  assert.equal(buildRelayHealthUrl('wss://a.com/ws/signaling'), 'https://a.com/health');
  assert.equal(buildRelayHealthUrl('http://127.0.0.1:8787/proxy/'), 'http://127.0.0.1:8787/proxy/health');

  // 2. P1-2: E2EE rejects duplicate handleInit on open channel & rejects IV/seq mismatch
  const sentByHost = [];
  const sentByViewer = [];
  const hostCh = createAgentWssE2eeChannel({
    role: 'host',
    hostId: 'v0151_sec_host',
    sendSignaling: (m) => {
      sentByHost.push(m);
      return true;
    },
  });
  const viewerCh = createAgentWssE2eeChannel({
    role: 'viewer',
    hostId: 'v0151_sec_host',
    sendSignaling: (m) => {
      sentByViewer.push(m);
      return true;
    },
  });
  await hostCh.sendInit();
  await viewerCh.sendInit();
  await hostCh.handleInit(sentByViewer[0]);
  await viewerCh.handleInit(sentByHost[0]);
  assert.equal(hostCh.isOpen(), true);
  assert.equal(viewerCh.isOpen(), true);

  await assert.rejects(
    () => hostCh.handleInit(sentByViewer[0]),
    (err) => err && err.code === 'E2EE_ALREADY_INITIALIZED'
  );

  // Send one valid frame from viewer, then tamper IV seq bytes and verify rejection
  viewerCh.channel.send('hello-v0151');
  for (let i = 0; i < 20 && !sentByViewer.some((m) => m.type === 'agent:e2ee_frame'); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const validFrame = sentByViewer.find((m) => m.type === 'agent:e2ee_frame');
  assert.ok(validFrame, 'Expected encrypted frame from viewer');
  const ivBytes = Buffer.from(validFrame.ivB64, 'base64');
  ivBytes[ivBytes.length - 1] ^= 0x01; // Corrupt seq in IV
  const tamperedFrame = {
    ...validFrame,
    ivB64: ivBytes.toString('base64'),
  };
  await assert.rejects(
    () => hostCh.handleFrame(tamperedFrame),
    (err) => err && err.code === 'E2EE_IV_SEQ_MISMATCH'
  );
  // Original untouched frame still decrypts cleanly
  const received = [];
  hostCh.channel.addEventListener('message', (ev) => received.push(ev.data));
  await hostCh.handleFrame(validFrame);
  assert.deepEqual(received, ['hello-v0151']);
  hostCh.close('done');
  viewerCh.close('done');

  // 3. P0-2: #vIceDiagBanner is outside .card in index.html & styled for popout mode
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  assert.ok(
    indexHtml.includes('body.viewer-popout-mode #vIceDiagBanner'),
    'index.html must define floating popout CSS for #vIceDiagBanner'
  );
  assert.ok(
    indexHtml.includes('id="vBtnCloseIceDiag"'),
    'index.html must include #vBtnCloseIceDiag dismiss button'
  );
  const discIdx = indexHtml.indexOf('id="vDiscoveredHostsList"');
  const bannerIdx = indexHtml.indexOf('id="vIceDiagBanner"');
  assert.ok(
    discIdx > 0 && bannerIdx > discIdx,
    '#vIceDiagBanner must be placed after the connection card closing tag (outside .card)'
  );

  // 4. P1-1 & P2-1: host.js closes hostAgentWssE2ee on emergency stop / off switch & resets relayFatalErrorMsg
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  const startInnerIdx = hostSrc.indexOf('async function startHostInner');
  assert.ok(
    startInnerIdx > 0 && hostSrc.slice(startInnerIdx, startInnerIdx + 400).includes("relayFatalErrorMsg = ''"),
    'startHostInner must reset relayFatalErrorMsg'
  );
  const emergIdx = hostSrc.indexOf('window.airdeskAPI.onEmergencyStop');
  assert.ok(
    emergIdx > 0 && hostSrc.slice(emergIdx, emergIdx + 1200).includes('hostAgentWssE2ee.close'),
    'onEmergencyStop must close hostAgentWssE2ee'
  );
  const lanSrc = fs.readFileSync(path.join(hostDir, 'electron', 'modules', 'lan-server.cjs'), 'utf8');
  const lanEmergIdx = lanSrc.indexOf("msg.type === 'host:emergency_stop'");
  assert.ok(
    lanEmergIdx > 0 && lanSrc.slice(lanEmergIdx, lanEmergIdx + 500).includes('agentWssFallback: false'),
    'lan-server.cjs host:emergency_stop must clear agentWssFallback'
  );

  // 5. P1-3: viewer.js enforces activeAgentWssSupported & unified MCP transport readiness
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(
    viewerSrc.includes('function isViewerAgentTransportOpen()') &&
      viewerSrc.includes('if (!activeAgentWssSupported) return false;') &&
      viewerSrc.includes("const vBtnCloseIceDiag = el('vBtnCloseIceDiag');"),
    'viewer.js must enforce activeAgentWssSupported, unified transport readiness, and close button'
  );
}

await runV0151AuditRegressionTests();

async function runV016PhaseATurnProbeTests() {
  const {
    buildRelayIceUrl,
    fetchRelayIceServers,
    probeTurnRelayReachability,
    formatRelayProbeFeedback,
  } = await import('../renderer/modules/signaling-client.mjs');

  // 1. buildRelayIceUrl preserves reverse-proxy subpaths
  assert.equal(buildRelayIceUrl('https://a.com/airdesk/ws/signaling'), 'https://a.com/airdesk/api/ice');
  assert.equal(buildRelayIceUrl('wss://a.com/ws/signaling'), 'https://a.com/api/ice');
  assert.equal(buildRelayIceUrl('https://relay.example.com:8443'), 'https://relay.example.com:8443/api/ice');

  // 2. formatRelayProbeFeedback surfaces turnProvider label
  const cfFb = formatRelayProbeFeedback({
    isAirDeskRelay: true,
    rttMs: 22,
    requiresAccessKey: true,
    hasTurn: true,
    turnProvider: 'cloudflare',
  });
  assert.equal(cfFb.ok, true);
  assert.match(cfFb.text, /Cloudflare/);

  // 3. fetchRelayIceServers sends X-AirDesk-Access-Key and handles 200 / 401
  let seenHeaders = null;
  const okIce = await fetchRelayIceServers('https://relay.example.com/sub/ws/signaling', {
    accessKey: 'my-key-123',
    fetchFn: async (url, init) => {
      assert.equal(url, 'https://relay.example.com/sub/api/ice');
      seenHeaders = init.headers;
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            hasTurn: true,
            turnProvider: 'cloudflare',
            iceServers: [{ urls: 'turns:turn.cloudflare.com:443?transport=tcp', username: 'u', credential: 'p' }],
          }),
      };
    },
  });
  assert.equal(okIce.ok, true);
  assert.equal(seenHeaders['X-AirDesk-Access-Key'], 'my-key-123');
  assert.equal(okIce.turnProvider, 'cloudflare');
  assert.equal(okIce.iceServers.length, 1);

  const unauthIce = await fetchRelayIceServers('https://relay.example.com', {
    fetchFn: async () => ({ status: 401, text: async () => JSON.stringify({ ok: false }) }),
  });
  assert.equal(unauthIce.ok, false);
  assert.equal(unauthIce.status, 401);

  // 4. probeTurnRelayReachability: rejects missing TURN, detects typ relay, and handles missing relay
  const noTurnRes = await probeTurnRelayReachability({
    iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
  });
  assert.equal(noTurnRes.ok, false);
  assert.equal(noTurnRes.relayFound, false);

  let closedRelayPc = false;
  class MockRelaySuccessPc {
    constructor() {
      this.onicecandidate = null;
      this.onicegatheringstatechange = null;
      this.iceGatheringState = 'gathering';
    }
    createDataChannel() {}
    async createOffer() {
      return { sdp: 'v=0' };
    }
    async setLocalDescription() {
      queueMicrotask(() => {
        if (this.onicecandidate) {
          this.onicecandidate({
            candidate: { candidate: 'candidate:1 1 udp 16777215 1.2.3.4 443 typ relay raddr 0.0.0.0 rport 0' },
          });
        }
      });
    }
    close() {
      closedRelayPc = true;
    }
  }
  const relayOk = await probeTurnRelayReachability({
    iceServers: [{ urls: 'turns:turn.cloudflare.com:443?transport=tcp', username: 'u', credential: 'p' }],
    timeoutMs: 1000,
    RTCPeerConnectionCtor: MockRelaySuccessPc,
  });
  assert.equal(relayOk.ok, true);
  assert.equal(relayOk.relayFound, true);
  assert.equal(closedRelayPc, true);

  let closedFailPc = false;
  class MockRelayFailPc {
    constructor() {
      this.onicecandidate = null;
      this.onicegatheringstatechange = null;
      this.iceGatheringState = 'gathering';
    }
    createDataChannel() {}
    async createOffer() {
      return { sdp: 'v=0' };
    }
    async setLocalDescription() {
      queueMicrotask(() => {
        if (this.onicecandidate) {
          this.onicecandidate({
            candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host' },
          });
          this.onicecandidate({ candidate: null });
        }
      });
    }
    close() {
      closedFailPc = true;
    }
  }
  const relayFail = await probeTurnRelayReachability({
    iceServers: [{ urls: 'turns:turn.cloudflare.com:443?transport=tcp', username: 'u', credential: 'p' }],
    timeoutMs: 1000,
    RTCPeerConnectionCtor: MockRelayFailPc,
  });
  assert.equal(relayFail.ok, false);
  assert.equal(relayFail.relayFound, false);
  assert.equal(closedFailPc, true);
}

await runV016PhaseATurnProbeTests();

async function runV016PhaseBSnapshotAndShareTokenTests() {
  const {
    buildSafeSnapshotDataUrl,
    encodeRelayShareToken,
    decodeRelayShareToken,
    RELAY_SHARE_PREFIX,
  } = await import('../renderer/modules/viewer-protocol.mjs');

  // 1. B1: buildSafeSnapshotDataUrl strict CSP data: validation
  const jpegUrl = buildSafeSnapshotDataUrl({ mimeType: 'image/jpeg', dataBase64: '/9j/4AAQ' });
  assert.equal(jpegUrl, 'data:image/jpeg;base64,/9j/4AAQ');
  const pngUrl = buildSafeSnapshotDataUrl({ mimeType: 'IMAGE/PNG', dataBase64: 'iVBORw0K\n' });
  assert.equal(pngUrl, 'data:image/png;base64,iVBORw0K');
  assert.equal(buildSafeSnapshotDataUrl({ mimeType: 'image/svg+xml', dataBase64: 'PHN2Zz4=' }), '');
  assert.equal(buildSafeSnapshotDataUrl({ mimeType: 'image/jpeg', dataBase64: 'not*valid*b64!' }), '');
  assert.equal(buildSafeSnapshotDataUrl({ mimeType: 'image/jpeg', dataBase64: 'abc' }), '');
  assert.equal(buildSafeSnapshotDataUrl(null), '');

  // 2. B2: encodeRelayShareToken / decodeRelayShareToken dual-role & security checks
  const viewerTok = encodeRelayShareToken({
    url: 'https://relay.example.com:8443/airdesk/',
    accessKey: 'should-never-leak-to-viewer',
    hostId: 'k7m2p9x4q1w8',
    label: '工作室台式机',
    role: 'viewer',
  });
  assert.ok(viewerTok.startsWith(RELAY_SHARE_PREFIX));
  assert.equal(viewerTok.includes('should-never-leak'), false);
  const decodedViewer = decodeRelayShareToken(viewerTok);
  assert.equal(decodedViewer.ok, true);
  assert.equal(decodedViewer.role, 'viewer');
  assert.equal(decodedViewer.url, 'https://relay.example.com:8443/airdesk');
  assert.equal(decodedViewer.hostId, 'k7m2p9x4q1w8');
  assert.equal(decodedViewer.label, '工作室台式机');
  assert.equal(decodedViewer.accessKey, '', 'Viewer share token must NEVER carry accessKey');

  const hostTok = encodeRelayShareToken({
    url: 'wss://relay.example.com:8443/ws/signaling',
    accessKey: 'secret-relay-key-999',
    label: '朋友电脑',
    role: 'host',
  });
  const decodedHost = decodeRelayShareToken(hostTok);
  assert.equal(decodedHost.ok, true);
  assert.equal(decodedHost.role, 'host');
  assert.equal(decodedHost.url, 'wss://relay.example.com:8443/ws/signaling');
  assert.equal(decodedHost.accessKey, 'secret-relay-key-999');
  assert.equal(decodedHost.label, '朋友电脑');

  // Allow localhost / Tailscale private http/ws debug URLs, reject public http & dangerous schemes
  const localTok = encodeRelayShareToken({ url: 'http://127.0.0.1:47821', role: 'host' });
  assert.equal(decodeRelayShareToken(localTok).ok, true);
  const tsTok = encodeRelayShareToken({ url: 'ws://100.88.1.5:47821', role: 'viewer' });
  assert.equal(decodeRelayShareToken(tsTok).ok, true);
  assert.throws(() => encodeRelayShareToken({ url: 'javascript:alert(1)', role: 'viewer' }));
  assert.throws(() => encodeRelayShareToken({ url: 'file:///C:/Windows/win.ini', role: 'viewer' }));
  assert.throws(() => encodeRelayShareToken({ url: 'http://public-insecure.example.com', role: 'viewer' }));

  // Malformed / oversized / forged viewer token with accessKey
  assert.equal(decodeRelayShareToken('').code, 'EMPTY');
  assert.equal(decodeRelayShareToken('https://not-a-token').code, 'INVALID_PREFIX');
  assert.equal(decodeRelayShareToken(`${RELAY_SHARE_PREFIX}${'A'.repeat(2100)}`).code, 'TOO_LONG');
  assert.equal(decodeRelayShareToken(`${RELAY_SHARE_PREFIX}!!!bad!!!`).code, 'MALFORMED_PAYLOAD');
  const forgedViewerPayload = Buffer.from(
    JSON.stringify({ v: 1, role: 'viewer', url: 'https://relay.example.com', accessKey: 'forged-key' }),
    'utf8'
  ).toString('base64url');
  const decodedForged = decodeRelayShareToken(`${RELAY_SHARE_PREFIX}${forgedViewerPayload}`);
  assert.equal(decodedForged.ok, true);
  assert.equal(decodedForged.accessKey, '', 'Decoder must strip accessKey from viewer-role tokens');

  // 3. Structural wiring checks for CSP-safe snapshot & dual-end share controls
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  assert.ok(
    indexHtml.includes('id="vFallbackSnapshotImg"') &&
      indexHtml.includes('id="vBtnGrabSnapshot"') &&
      indexHtml.includes('id="vAutoSnapshotCheck"') &&
      indexHtml.includes('id="btnCopyViewerShareToken"') &&
      indexHtml.includes('id="btnCopyHostShareToken"') &&
      indexHtml.includes('id="btnImportHostShareToken"') &&
      indexHtml.includes('id="vBtnImportShareToken"'),
    'index.html must include Phase B snapshot preview and dual-end share token controls'
  );
  assert.ok(
    viewerSrc.includes('buildSafeSnapshotDataUrl(res)') &&
      viewerSrc.includes('clearFallbackOnLiveVideo') &&
      viewerSrc.includes('stopFallbackSnapshotPreview({ clearImage: true })'),
    'viewer.js must render CSP-safe data: snapshots, auto-yield on live video, and clean up'
  );
  assert.ok(
    hostSrc.includes("role: 'viewer'") &&
      hostSrc.includes("role: 'host'") &&
      hostSrc.includes('decodeRelayShareToken('),
    'host.js must support dual-tier share export and clipboard token import'
  );
}

await runV016PhaseBSnapshotAndShareTokenTests();

async function runV016PhaseCAndPolishTests() {
  const { createAgentAuditLogger } = require('../electron/modules/agent-audit.cjs');

  // 1. Behavioral test: in-memory ring buffer (20-entry cap), subscribe/unsubscribe, redaction, error isolation
  const audit = createAgentAuditLogger({ userDataDir: '', maxMemoryEntries: 20 });
  const received = [];
  const unsubGood = audit.subscribe((rec) => received.push(rec));
  const unsubThrow = audit.subscribe(() => {
    throw new Error('boom-subscriber');
  });

  for (let i = 1; i <= 25; i += 1) {
    audit.log({
      reqId: `req-${i}`,
      caller: 'mcp-client',
      mode: 'full',
      tool: i % 2 === 0 ? 'exec_command' : 'read_file',
      target: i === 25 ? 'curl -H "Authorization: Bearer super_secret_token_987654" --password=mySecret99' : `/tmp/file-${i}.txt`,
      ok: i !== 24,
      durationMs: i * 10,
      errorCode: i === 24 ? 'TIMEOUT' : null,
      error: i === 24 ? 'token=abc123456789 timed out' : null,
    });
  }

  const recent = audit.getRecentInMemory(20);
  assert.equal(recent.length, 20, 'In-memory audit ring buffer must cap at 20 entries');
  assert.equal(recent[0].reqId, 'req-6', 'Ring buffer must evict oldest entries first');
  assert.equal(recent[19].reqId, 'req-25');
  assert.equal(received.length, 25, 'Subscriber must receive every entry even when another subscriber throws');
  assert.ok(
    !recent[19].target.includes('super_secret_token_987654') &&
      !recent[19].target.includes('mySecret99') &&
      recent[19].target.includes('[REDACTED]'),
    'In-memory and pushed audit entries must strictly reuse redacted target'
  );
  assert.ok(
    recent[18].error && !recent[18].error.includes('abc123456789') && recent[18].error.includes('[REDACTED]'),
    'Error strings must remain redacted in memory ring buffer'
  );

  unsubGood();
  unsubThrow();
  audit.log({ reqId: 'req-26', tool: 'list_dir', target: '/tmp', ok: true, durationMs: 5 });
  assert.equal(received.length, 25, 'Unsubscribed listener must stop receiving new entries');
  assert.equal(audit.getRecentInMemory(5).length, 5, 'getRecentInMemory(limit) must respect limit');
  assert.equal(audit.getRecentInMemory(5)[4].reqId, 'req-26');

  // 2. Phase B polish + Phase C IPC / UI / kill-switch wiring checks
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');

  // Phase B polish assertions
  assert.ok(
    !hostSrc.includes('updateSignalingModeUi(') && hostSrc.includes('else syncSignalingInputState();'),
    'host.js share-token import must fall back to syncSignalingInputState()'
  );
  assert.ok(
    hostSrc.includes("if (relayAccessKeyInput && decoded.role === 'host')") &&
      hostSrc.includes("const nextKey = decoded.accessKey || '';"),
    'host.js must clear stale relay access key when importing a keyless host share token'
  );
  assert.ok(
    viewerSrc.includes('window.airdeskAPI.viewerReadClipboard()') &&
      viewerSrc.includes('persistLastEndpointNow().catch(() => {});'),
    'viewer.js share-token import must support viewerReadClipboard fallback and persist lastEndpoint'
  );
  assert.ok(
    viewerSrc.includes('if (fromAuto && typeof document !== \'undefined\' && document.hidden)') &&
      viewerSrc.includes("document.addEventListener('visibilitychange'"),
    'viewer.js 2s fallback snapshot loop must pause when document.hidden and resume on visibilitychange'
  );

  // Phase C IPC & UI assertions
  assert.ok(
    mainSrc.includes("mainWindow.webContents.send('airdesk:agent-audit-entry', record)") &&
      mainSrc.includes("ipcMain.handle('airdesk:agent-audit-recent'") &&
      mainSrc.includes("validateIpcSender(event, 'host')"),
    'main.cjs must push airDesk agent audit entries and expose host-scoped recent query IPC'
  );
  assert.ok(
    preloadSrc.includes('agentAuditGetRecent:') &&
      preloadSrc.includes("'airdesk:agent-audit-recent'") &&
      preloadSrc.includes('onAgentAuditEntry:') &&
      preloadSrc.includes("ipcRenderer.on('airdesk:agent-audit-entry'"),
    'preload.cjs must expose agentAuditGetRecent and onAgentAuditEntry'
  );
  assert.ok(
    indexHtml.includes('<details id="agentAuditDetails"') &&
      !indexHtml.includes('<details id="agentAuditDetails" open') &&
      indexHtml.includes('id="agentAuditCountBadge"') &&
      indexHtml.includes('id="agentAuditList"') &&
      indexHtml.includes('id="btnKillAgentBridge"'),
    'index.html must include default-collapsed AI audit stream panel and kill-switch button'
  );
  assert.ok(
    hostSrc.includes('.agentAuditGetRecent(AGENT_AUDIT_MAX_ITEMS)') &&
      hostSrc.includes('window.airdeskAPI.onAgentAuditEntry(') &&
      hostSrc.includes("agentBridgeModeSelect.value = 'off'") &&
      hostSrc.includes("agentKillAll('manual_kill_switch')"),
    'host.js must subscribe to real-time AI audit stream and wire one-click AI kill switch'
  );
}

await runV016PhaseCAndPolishTests();

async function runV016PhaseDManagedRelayAndFunnelTests() {
  const managedRelayMod = require('../electron/modules/managed-relay.cjs');
  const funnelMod = require('../electron/modules/tailscale-funnel.cjs');

  // 1. managed-relay.cjs port guardrails + isolated packaged-layout startup + secret-codec key persistence + trustProxy
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { createSecretCodec } = require('../electron/modules/secret-codec.cjs');
  assert.throws(
    () => managedRelayMod.validateManagedRelayPort(47820),
    /47820/,
    'Managed relay MUST strictly forbid binding reserved LAN signaling port 47820'
  );
  assert.equal(managedRelayMod.validateManagedRelayPort(47821), 47821);
  assert.ok(
    managedRelayMod.resolveRelayServerPath().endsWith(path.join('airdesk-relay-server', 'server.mjs')),
    'Dev fallback must resolve ../../airdesk-relay-server/server.mjs'
  );

  // Isolated temp directory mimicking packaged resources/relay/{server.mjs,node_modules/ws}
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-isolated-relay-'));
  const isolatedRelayDir = path.join(isolatedRoot, 'relay');
  const isolatedDataDir = path.join(isolatedRoot, 'userdata');
  const mockCodec = createSecretCodec({
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('mock:' + s, 'utf8'),
      decryptString: (b) => {
        const str = Buffer.from(b).toString('utf8');
        if (!str.startsWith('mock:')) throw new Error('bad');
        return str.slice(5);
      },
    },
  });
  try {
    fs.mkdirSync(path.join(isolatedRelayDir, 'node_modules'), { recursive: true });
    const srcServer = managedRelayMod.resolveRelayServerPath();
    const isolatedServerPath = path.join(isolatedRelayDir, 'server.mjs');
    fs.copyFileSync(srcServer, isolatedServerPath);
    fs.cpSync(path.join(hostDir, 'node_modules', 'ws'), path.join(isolatedRelayDir, 'node_modules', 'ws'), {
      recursive: true,
    });

    const relay1 = managedRelayMod.createManagedRelay({
      relayServerPath: isolatedServerPath,
      allowEphemeralPort: true,
      userDataDir: isolatedDataDir,
      secretCodec: mockCodec,
    });
    await assert.rejects(() => relay1.start({ port: 47820 }), /47820/);
    const started1 = await relay1.start({ port: 0 });
    let firstKey = '';
    try {
      assert.equal(started1.running, true);
      assert.equal(started1.host, '127.0.0.1');
      assert.ok(started1.port > 0 && started1.port !== 47820);
      assert.equal(started1.hasAccessKey, true, 'Managed relay must auto-generate an accessKey when omitted');
      assert.ok(started1.accessKey.length >= 16);
      firstKey = started1.accessKey;
      const healthRes = await fetch(`${started1.localHttpUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.requiresAccessKey, true);
    } finally {
      const stopped1 = await relay1.stop();
      assert.equal(stopped1.running, false);
    }

    // Verify encrypted persistence on disk & reuse across restarts
    const persistedRaw = JSON.parse(fs.readFileSync(path.join(isolatedDataDir, 'managed-relay-key.json'), 'utf8'));
    assert.ok(
      typeof persistedRaw.accessKey === 'string' && persistedRaw.accessKey.startsWith('enc:v1:'),
      'Persisted managed relay accessKey must be encrypted via secret-codec'
    );
    const relay2 = managedRelayMod.createManagedRelay({
      relayServerPath: isolatedServerPath,
      allowEphemeralPort: true,
      userDataDir: isolatedDataDir,
      secretCodec: mockCodec,
    });
    const started2 = await relay2.start({ port: 0 });
    try {
      assert.equal(started2.accessKey, firstKey, 'Restarted managed relay must reuse persisted accessKey');
    } finally {
      await relay2.stop();
    }
  } finally {
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }

  const managedRelaySrc = fs.readFileSync(
    path.join(hostDir, 'electron', 'modules', 'managed-relay.cjs'),
    'utf8'
  );
  assert.ok(
    managedRelaySrc.includes('trustProxy: true'),
    'managed-relay.cjs must pass trustProxy: true to createRelayServer'
  );

  // 2. tailscale-funnel.cjs hard security invariants: execFile-only, no reset, no 443, ownership check, portless domain -> 443
  const funnelSrc = fs.readFileSync(
    path.join(hostDir, 'electron', 'modules', 'tailscale-funnel.cjs'),
    'utf8'
  );
  assert.equal(funnelMod.extractPortFromHostPortKey('desk.tail123.ts.net'), 443);
  assert.equal(funnelMod.extractPortFromHostPortKey('desk.tail123.ts.net.'), 443);
  assert.equal(funnelMod.extractPortFromHostPortKey('desk.tail123.ts.net:8443'), 8443);
  assert.equal(funnelMod.extractPortFromHostPortKey(''), null);
  assert.equal(funnelMod.extractPortFromHostPortKey('bad host/path'), null);
  const parsedPortless443 = funnelMod.parseTailscaleServeStatus(
    {
      Web: {
        'desk.tail123.ts.net': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
      },
      AllowFunnel: {
        'desk.tail123.ts.net': true,
      },
    },
    { managedPort: 47821 }
  );
  assert.equal(parsedPortless443.port443Occupied, true, 'Portless domain key must default to port 443');
  assert.equal(parsedPortless443.dnsName, 'desk.tail123.ts.net');
  assert.equal(parsedPortless443.recommendedPort, 8443);
  assert.ok(
    funnelSrc.includes('execFile') &&
      !funnelSrc.includes('execSync') &&
      !funnelSrc.includes('shell: true'),
    'tailscale-funnel.cjs must use execFile array args only (zero shell execution)'
  );
  assert.throws(
    () => funnelMod.assertSafeTailscaleArgs(['serve', 'reset']),
    /FORBIDDEN_TAILSCALE_COMMAND/
  );
  assert.throws(
    () => funnelMod.assertSafeTailscaleArgs(['funnel', 'RESET']),
    /FORBIDDEN_TAILSCALE_COMMAND/
  );
  assert.throws(() => funnelMod.validateFunnelPort(443), /443/);
  assert.throws(() => funnelMod.validateFunnelPort(80), /Unsupported/);
  assert.equal(funnelMod.validateFunnelPort(8443), 8443);
  assert.equal(funnelMod.validateFunnelPort(10000), 10000);

  // Port isolation parsing: 443 + 8443 occupied by other apps -> recommend 10000 (never 443)
  const parsedWith443And8443 = funnelMod.parseTailscaleServeStatus(
    {
      Web: {
        'desk.tail123.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
        'desk.tail123.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } },
      },
      AllowFunnel: {
        'desk.tail123.ts.net:443': true,
        'desk.tail123.ts.net:8443': true,
      },
    },
    { managedPort: 47821 }
  );
  assert.equal(parsedWith443And8443.port443Occupied, true);
  assert.equal(parsedWith443And8443.recommendedPort, 10000);
  assert.equal(parsedWith443And8443.ownedFunnelPort, null);

  // Behavioral mock: ownership mismatch MUST refuse disableFunnel without calling `off`
  const calls = [];
  let mockServeJson = {
    Web: {
      'desk.tail123.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
      'desk.tail123.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } },
    },
    AllowFunnel: {
      'desk.tail123.ts.net:8443': true,
    },
  };
  const mockExecFile = async (_bin, args) => {
    calls.push(args);
    if (args[0] === 'serve' && args[1] === 'status') {
      return { stdout: JSON.stringify(mockServeJson), stderr: '' };
    }
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ Self: { DNSName: 'desk.tail123.ts.net.' } }), stderr: '' };
    }
    if (args[0] === 'funnel' && args[1] === '--bg') {
      const portMatch = /--https=(\d+)/.exec(args[2]);
      const p = portMatch ? portMatch[1] : '8443';
      mockServeJson.Web[`desk.tail123.ts.net:${p}`] = { Handlers: { '/': { Proxy: args[3] } } };
      mockServeJson.AllowFunnel[`desk.tail123.ts.net:${p}`] = true;
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'funnel' && args[2] === 'off') {
      const portMatch = /--https=(\d+)/.exec(args[1]);
      const p = portMatch ? portMatch[1] : '8443';
      delete mockServeJson.Web[`desk.tail123.ts.net:${p}`];
      delete mockServeJson.AllowFunnel[`desk.tail123.ts.net:${p}`];
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const tsFunnel = funnelMod.createTailscaleFunnel({ execFileImpl: mockExecFile });
  await assert.rejects(() => tsFunnel.runTailscale(['serve', 'reset']), /FORBIDDEN_TAILSCALE_COMMAND/);

  // Refuse overwriting 8443 occupied by 127.0.0.1:9999
  const overwriteRes = await tsFunnel.enableFunnel({ funnelPort: 8443, managedPort: 47821 });
  assert.equal(overwriteRes.ok, false);
  assert.equal(overwriteRes.code, 'PORT_OCCUPIED_BY_OTHER_SERVICE');

  // Refuse disabling 8443 owned by 127.0.0.1:9999 (second ownership check!)
  const mismatchDisable = await tsFunnel.disableFunnel({ funnelPort: 8443, managedPort: 47821 });
  assert.equal(mismatchDisable.ok, false);
  assert.equal(mismatchDisable.code, 'OWNERSHIP_MISMATCH');
  assert.equal(
    calls.some((a) => a.includes('off')),
    false,
    'Ownership mismatch must never invoke tailscale funnel off'
  );

  // Enable isolated port 10000 -> succeeds and returns wssUrl
  const enableRes = await tsFunnel.enableFunnel({ funnelPort: 10000, managedPort: 47821 });
  assert.equal(enableRes.ok, true);
  assert.equal(enableRes.funnelPort, 10000);
  assert.equal(enableRes.wssUrl, 'wss://desk.tail123.ts.net:10000/ws/signaling');

  // Disable port 10000 (verified owned by 127.0.0.1:47821) -> succeeds cleanly without reset or touching 443
  const disableRes = await tsFunnel.disableFunnel({ funnelPort: 10000, managedPort: 47821 });
  assert.equal(disableRes.ok, true);
  assert.equal(disableRes.stopped, true);
  assert.ok(
    calls.some((a) => a.join(' ') === 'funnel --https=10000 off'),
    'Verified disableFunnel must invoke funnel --https=10000 off'
  );
  assert.equal(
    calls.some((a) => a.some((x) => x.toLowerCase() === 'reset')),
    false,
    'tailscale-funnel.cjs must NEVER invoke reset'
  );
  assert.ok(mockServeJson.Web['desk.tail123.ts.net:443'], 'Port 443 must remain untouched');

  // 3. Packaging + IPC + UI wiring checks
  const pkgJson = JSON.parse(fs.readFileSync(path.join(hostDir, 'package.json'), 'utf8'));
  const extraRes = (pkgJson.build && pkgJson.build.extraResources) || [];
  assert.ok(
    extraRes.some((r) => r.from === '../airdesk-relay-server/server.mjs' && r.to === 'relay/server.mjs') &&
      extraRes.some((r) => r.from === 'node_modules/ws' && r.to === 'relay/node_modules/ws'),
    'package.json build.extraResources must bundle both server.mjs and node_modules/ws into relay/'
  );
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  assert.ok(
    mainSrc.includes("ipcMain.handle('airdesk:managed-relay-start'") &&
      mainSrc.includes("ipcMain.handle('airdesk:tailscale-funnel-disable'") &&
      mainSrc.includes('managedRelay.stop().catch(() => {});') &&
      mainSrc.includes('createManagedRelay({\n  userDataDir:') || mainSrc.includes('createManagedRelay({\r\n  userDataDir:'),
    'main.cjs must wire managed relay (with userDataDir & secretCodec) & Tailscale Funnel IPCs and stop managed relay on will-quit'
  );
  assert.ok(
    preloadSrc.includes('managedRelayStart:') &&
      preloadSrc.includes('tailscaleFunnelDisable:'),
    'preload.cjs must expose managed relay and Tailscale Funnel APIs'
  );
  assert.ok(
    indexHtml.includes('id="managedRelayDetails"') &&
      indexHtml.includes('id="btnStartManagedRelay"') &&
      indexHtml.includes('id="btnDisableTailscaleFunnel"') &&
      !indexHtml.includes('value="443"'),
    'index.html must include Phase D managed relay & Funnel UI without offering port 443'
  );
  assert.ok(
    hostSrc.includes('window.airdeskAPI.managedRelayStart(') &&
      hostSrc.includes('window.airdeskAPI.tailscaleFunnelDisable(') &&
      hostSrc.includes("normalizeSignalingWsUrl({ mode: 'relay', relayUrl: rawServer })") &&
      hostSrc.includes('(ts && ts.activePublicUrl) || (st && st.localHttpUrl)'),
    'host.js must wire managed relay & Funnel controls, use normalizeSignalingWsUrl, and apply base URL without doubling /ws/signaling'
  );
}

await runV016PhaseDManagedRelayAndFunnelTests();

async function runV017PhaseACloudflareTurnManagedRelayTests() {
  const http = require('http');
  const managedRelayMod = require('../electron/modules/managed-relay.cjs');
  const { createSecretCodec } = require('../electron/modules/secret-codec.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v017-turn-'));
  const mockCodec = createSecretCodec({
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('encmock:' + s, 'utf8'),
      decryptString: (b) => {
        const str = Buffer.from(b).toString('utf8');
        if (!str.startsWith('encmock:')) throw new Error('bad');
        return str.slice(8);
      },
    },
  });

  // Mock Cloudflare Realtime TURN endpoint
  const cfMockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        iceServers: {
          urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
          username: 'cf-mock-user',
          credential: 'cf-mock-pass',
        },
      })
    );
  });
  await new Promise((resolve) => cfMockServer.listen(0, '127.0.0.1', resolve));
  const cfPort = cfMockServer.address().port;
  const cfEndpoint = `http://127.0.0.1:${cfPort}/v1/turn/keys`;

  try {
    // 1. Legacy v:1 file containing only accessKey must remain readable & preserved
    const keyFilePath = path.join(tmpDir, 'managed-relay-key.json');
    const legacyKey = 'legacy-access-key-987654321';
    fs.writeFileSync(
      keyFilePath,
      JSON.stringify({ v: 1, accessKey: mockCodec.encrypt(legacyKey), updatedAt: Date.now() }),
      'utf8'
    );

    const relay1 = managedRelayMod.createManagedRelay({
      allowEphemeralPort: true,
      userDataDir: tmpDir,
      secretCodec: mockCodec,
    });
    const rawToken = 'cf_super_secret_api_token_abcdef123456';
    const saveRes1 = relay1.saveTurnConfig({
      cloudflareTurnKeyId: 'cfkey1234567890',
      cloudflareTurnApiToken: rawToken,
      cloudflareTurnTtlSec: 3600,
    });
    assert.equal(saveRes1.ok, true);
    assert.equal(saveRes1.hasCloudflareTurn, true);
    assert.equal(saveRes1.cloudflareTurnKeyPreview, 'cfkey1***');
    assert.equal(saveRes1.turnProvider, 'cloudflare');
    assert.equal(
      JSON.stringify(saveRes1).includes(rawToken),
      false,
      'getStatus() / saveTurnConfig() MUST NEVER leak plaintext apiToken'
    );

    // Verify encrypted on disk (no plaintext apiToken)
    const diskText = fs.readFileSync(keyFilePath, 'utf8');
    assert.equal(diskText.includes(rawToken), false, 'Disk file MUST NEVER store plaintext apiToken');
    const diskJson = JSON.parse(diskText);
    assert.equal(diskJson.v, 2);
    assert.ok(diskJson.cloudflareTurnApiToken.startsWith('enc:v1:'));
    assert.ok(diskJson.cloudflareTurnKeyId.startsWith('enc:v1:'));

    // Leave-blank preserves existing apiToken when updating only keyId
    const saveRes2 = relay1.saveTurnConfig({
      cloudflareTurnKeyId: 'newkey99887766',
      cloudflareTurnApiToken: undefined,
    });
    assert.equal(saveRes2.ok, true);
    assert.equal(saveRes2.cloudflareTurnKeyPreview, 'newkey***');

    // 2. Fresh createManagedRelay instance loads encrypted TURN config & starts with Cloudflare TURN active
    const relay2 = managedRelayMod.createManagedRelay({
      allowEphemeralPort: true,
      cloudflareTurnEndpoint: cfEndpoint,
      userDataDir: tmpDir,
      secretCodec: mockCodec,
    });
    const preStatus = relay2.getStatus();
    assert.equal(preStatus.hasCloudflareTurn, true);
    assert.equal(preStatus.cloudflareTurnKeyPreview, 'newkey***');
    assert.equal(JSON.stringify(preStatus).includes(rawToken), false);

    const started = await relay2.start({ port: 0 });
    try {
      assert.equal(started.accessKey, legacyKey, 'Legacy v1 accessKey must be preserved after TURN save');
      assert.equal(started.hasCloudflareTurn, true);
      assert.equal(started.turnProvider, 'cloudflare');
      assert.equal(JSON.stringify(started).includes(rawToken), false);

      const healthRes = await fetch(`${started.localHttpUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.hasTurn, true);
      assert.equal(healthJson.turnProvider, 'cloudflare');
    } finally {
      await relay2.stop();
    }

    // 3. clearTurnConfig() wipes TURN credentials while keeping persisted accessKey intact
    const cleared = relay2.clearTurnConfig();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.hasCloudflareTurn, false);
    assert.equal(cleared.turnProvider, 'none');
    assert.equal(cleared.cloudflareTurnKeyPreview, '');

    const relay3 = managedRelayMod.createManagedRelay({
      allowEphemeralPort: true,
      userDataDir: tmpDir,
      secretCodec: mockCodec,
    });
    const startedAfterClear = await relay3.start({ port: 0 });
    try {
      assert.equal(startedAfterClear.accessKey, legacyKey, 'clearTurnConfig must NOT delete persisted accessKey');
      assert.equal(startedAfterClear.hasCloudflareTurn, false);
      assert.equal(startedAfterClear.turnProvider, 'none');
    } finally {
      await relay3.stop();
    }

    // 4. IPC & UI wiring checks
    const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
    const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
    assert.ok(
      mainSrc.includes("ipcMain.handle('airdesk:managed-relay-save-turn'") &&
        mainSrc.includes("ipcMain.handle('airdesk:managed-relay-clear-turn'"),
      'main.cjs must register host-scoped TURN save/clear IPC handlers'
    );
    assert.ok(
      preloadSrc.includes('managedRelaySaveTurn:') && preloadSrc.includes('managedRelayClearTurn:'),
      'preload.cjs must expose managedRelaySaveTurn and managedRelayClearTurn'
    );
    assert.ok(
      indexHtml.includes('id="managedRelayCfKeyIdInput"') &&
        indexHtml.includes('id="managedRelayCfApiTokenInput"') &&
        indexHtml.includes('id="btnSaveManagedRelayTurn"') &&
        indexHtml.includes('id="btnClearManagedRelayTurn"'),
      'index.html must include Cloudflare TURN inputs and save/clear buttons inside managed relay drawer'
    );
    assert.ok(
      hostSrc.includes('window.airdeskAPI.managedRelaySaveTurn(') &&
        hostSrc.includes('window.airdeskAPI.managedRelayClearTurn(') &&
        hostSrc.includes('TURN: Cloudflare 已启用'),
      'host.js must wire Cloudflare TURN save/clear buttons and status display'
    );
  } finally {
    await new Promise((resolve) => cfMockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runV017PhaseACloudflareTurnManagedRelayTests();

async function runV017PhaseBConfirmModeTests() {
  const { createAgentExecutor } = require('../electron/modules/agent-executor.cjs');
  const { createAgentAuditLogger } = require('../electron/modules/agent-audit.cjs');
  const sessionGuard = require('../electron/modules/session-guard.cjs');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const agentRpc = await import('../renderer/modules/agent-rpc.mjs');

  // 1. Whitelist normalization across session-guard, trust-store, agent-rpc (and ephemeral lockout)
  assert.equal(agentRpc.normalizeAgentBridgeMode('confirm', false), 'confirm');
  assert.equal(agentRpc.normalizeAgentBridgeMode('confirm', true), 'off');
  const capState = sessionGuard.createSessionCapabilityState();
  capState.update({ ephemeral: false, capabilities: { agentBridge: 'confirm' } });
  assert.equal(capState.getAgentBridgeMode(), 'confirm');
  capState.update({ ephemeral: true, capabilities: { agentBridge: 'confirm' } });
  assert.equal(capState.getAgentBridgeMode(), 'off', 'ephemeral session must lock confirm to off');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v017-confirm-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeUserData = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
  fs.mkdirSync(fakeUserData, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, 'readme.txt'), 'hello confirm\n', 'utf8');
  fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_ed25519'), 'PRIVATE KEY', 'utf8');

  try {
    const trustStore = createTrustStore({ userDataDir: fakeUserData });
    const updatedSettings = trustStore.updateHostSettings({ agentBridgeMode: 'confirm' });
    assert.equal(updatedSettings.agentBridgeMode, 'confirm', 'trust-store must persist confirm mode');

    // 2. Behavioral approval engine tests
    const audit = createAgentAuditLogger({ userDataDir: '' });
    let approvalCalls = [];
    let approvalHandler = async () => ({ approved: true });
    let currentMode = 'confirm';

    const executor = createAgentExecutor({
      getPolicy: () => ({ mode: currentMode, allowedRoots: [fakeHome] }),
      homeDir: fakeHome,
      userDataDir: fakeUserData,
      auditLogger: audit,
      confirmTimeoutMs: 120,
      maxConfirmQueue: 4,
      requestToolApproval: (req) => {
        approvalCalls.push(req);
        return approvalHandler(req);
      },
    });

    // 2a. Readonly tool runs automatically without triggering approval modal
    const readRes = await executor.execute({
      reqId: 'c-read-1',
      tool: 'read_file',
      args: { path: path.join(fakeHome, 'readme.txt') },
    });
    assert.ok(readRes.content.includes('hello confirm'));
    assert.equal(approvalCalls.length, 0, 'read_file must run automatically in confirm mode');

    // 2b. Sensitive path (.ssh/id_ed25519) MUST throw PATH_SENSITIVE_DENIED and NEVER trigger approval modal!
    await assert.rejects(
      () =>
        executor.execute({
          reqId: 'c-ssh-1',
          tool: 'write_file',
          args: { path: path.join(fakeHome, '.ssh', 'id_ed25519'), content: 'pwn' },
        }),
      (err) => err && err.code === 'PATH_SENSITIVE_DENIED'
    );
    assert.equal(approvalCalls.length, 0, 'Sensitive path must be rejected BEFORE prompting approval');

    // 2c. Approved write_file succeeds
    approvalHandler = async () => ({ approved: true });
    const writePath = path.join(fakeHome, 'approved.txt');
    const writeRes = await executor.execute({
      reqId: 'c-write-ok',
      tool: 'write_file',
      args: { path: writePath, content: 'approved-content' },
    });
    assert.equal(writeRes.bytes, 16);
    assert.equal(fs.readFileSync(writePath, 'utf8'), 'approved-content');
    assert.equal(approvalCalls.length, 1);

    // 2d. Denied exec -> CONFIRM_DENIED + written to audit log
    approvalHandler = async () => ({ approved: false, reason: 'User denied' });
    await assert.rejects(
      () =>
        executor.execute({
          reqId: 'c-exec-deny',
          tool: 'exec',
          args: { command: 'echo secret-token=abc123456', cwd: fakeHome },
        }),
      (err) => err && err.code === 'CONFIRM_DENIED'
    );
    const denyAudit = audit.getRecentInMemory(20).find((e) => e.reqId === 'c-exec-deny');
    assert.ok(denyAudit && denyAudit.ok === false && denyAudit.errorCode === 'CONFIRM_DENIED');

    // 2e. Timeout -> CONFIRM_TIMEOUT + written to audit log
    approvalHandler = () => new Promise(() => {}); // never resolves
    await assert.rejects(
      () =>
        executor.execute({
          reqId: 'c-exec-timeout',
          tool: 'exec',
          args: { command: 'echo timeout', cwd: fakeHome },
        }),
      (err) => err && err.code === 'CONFIRM_TIMEOUT'
    );
    const timeoutAudit = audit.getRecentInMemory(20).find((e) => e.reqId === 'c-exec-timeout');
    assert.ok(timeoutAudit && timeoutAudit.ok === false && timeoutAudit.errorCode === 'CONFIRM_TIMEOUT');

    // 2f. AbortSignal cancel -> CONFIRM_CANCELLED + written to audit log
    const ac = new AbortController();
    approvalHandler = ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ approved: false, code: 'CONFIRM_CANCELLED' }));
      });
    const cancelP = executor.execute({
      reqId: 'c-exec-cancel',
      tool: 'exec',
      args: { command: 'echo cancel', cwd: fakeHome },
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(() => cancelP, (err) => err && err.code === 'CONFIRM_CANCELLED');
    const cancelAudit = audit.getRecentInMemory(20).find((e) => e.reqId === 'c-exec-cancel');
    assert.ok(cancelAudit && cancelAudit.ok === false && cancelAudit.errorCode === 'CONFIRM_CANCELLED');

    // 2g. Queue cap (> 4 pending) -> 5th immediately throws CONFIRM_QUEUE_FULL, and killAll() cancels all 4
    const slowExec = createAgentExecutor({
      getPolicy: () => ({ mode: 'confirm', allowedRoots: [fakeHome] }),
      homeDir: fakeHome,
      userDataDir: fakeUserData,
      auditLogger: audit,
      confirmTimeoutMs: 5000,
      maxConfirmQueue: 4,
      requestToolApproval: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ approved: false, code: 'CONFIRM_CANCELLED' }));
        }),
    });
    const p1 = slowExec.execute({ reqId: 'q-1', tool: 'exec', args: { command: 'echo 1', cwd: fakeHome } });
    const p2 = slowExec.execute({ reqId: 'q-2', tool: 'exec', args: { command: 'echo 2', cwd: fakeHome } });
    const p3 = slowExec.execute({ reqId: 'q-3', tool: 'exec', args: { command: 'echo 3', cwd: fakeHome } });
    const p4 = slowExec.execute({ reqId: 'q-4', tool: 'exec', args: { command: 'echo 4', cwd: fakeHome } });
    await assert.rejects(
      () => slowExec.execute({ reqId: 'q-5', tool: 'exec', args: { command: 'echo 5', cwd: fakeHome } }),
      (err) => err && err.code === 'CONFIRM_QUEUE_FULL'
    );
    slowExec.killAll('emergency_stop');
    for (const p of [p1, p2, p3, p4]) {
      await assert.rejects(() => p, (err) => err && err.code === 'CONFIRM_CANCELLED');
    }

    // 2h. P2: narrowing allowedRoots during pending approval must be enforced by postPolicy
    const subOnlyDir = path.join(fakeHome, 'sub-only');
    fs.mkdirSync(subOnlyDir, { recursive: true });
    let dynamicRoots = [fakeHome];
    const narrowingExec = createAgentExecutor({
      getPolicy: () => ({ mode: 'confirm', allowedRoots: dynamicRoots }),
      homeDir: fakeHome,
      userDataDir: fakeUserData,
      auditLogger: audit,
      confirmTimeoutMs: 5000,
      requestToolApproval: async () => {
        dynamicRoots = [subOnlyDir];
        return { approved: true };
      },
    });
    await assert.rejects(
      () =>
        narrowingExec.execute({
          reqId: 'c-narrow-1',
          tool: 'write_file',
          args: { path: path.join(fakeHome, 'should-not-write.txt'), content: 'blocked' },
        }),
      (err) => err && err.code === 'PATH_OUT_OF_BOUNDS'
    );
    assert.equal(fs.existsSync(path.join(fakeHome, 'should-not-write.txt')), false);

    // 2i. P1-1: mcpServer.registerViewerBridge preserves mode='confirm'
    const { createMcpServer } = require('../electron/modules/mcp-server.cjs');
    const confirmMcp = createMcpServer({ userDataDir: fakeUserData });
    confirmMcp.registerViewerBridge({
      ownerId: 'viewer-confirm-1',
      hostLabel: 'Confirm-Host',
      mode: 'confirm',
      mediaMode: 'av',
      invoke: async () => ({ ok: true }),
    });
    assert.equal(confirmMcp.getInfo().activeBridge.mode, 'confirm');

    // 3. Structural wiring checks (7th spot AGENT_MODE_RANK in main.cjs, IPC, UI, Viewer, Phase A polish)
    const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
    const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
    const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');
    const managedRelaySrc = fs.readFileSync(
      path.join(hostDir, 'electron', 'modules', 'managed-relay.cjs'),
      'utf8'
    );

    assert.ok(
      mainSrc.includes('Object.freeze({ off: 0, readonly: 1, confirm: 2, full: 3 })') &&
        mainSrc.includes("minRank === 2 ? 'confirm'") &&
        mainSrc.includes("ipcMain.handle('airdesk:agent-confirm-decision'") &&
        mainSrc.includes("next.agentBridgeMode !== 'full' && next.agentBridgeMode !== 'confirm'") &&
        mainSrc.includes("next.capabilities.agentBridge !== 'full' && next.capabilities.agentBridge !== 'confirm'") &&
        mainSrc.includes("bridgeMode === 'confirm' ? 175000 : 150000"),
      'main.cjs must rank confirm=2 / full=3, preserve confirm across settings/capabilities updates, align MCP timeout to 175s, and register host-scoped airdesk:agent-confirm-decision'
    );
    assert.ok(
      preloadSrc.includes('onAgentConfirmRequest:') &&
        preloadSrc.includes('agentConfirmDecision:'),
      'preload.cjs must expose agent confirmation IPCs'
    );
    assert.ok(
      indexHtml.includes('<option value="confirm">') &&
        indexHtml.includes('id="agentConfirmCard"') &&
        indexHtml.includes('id="btnAgentConfirmAllow"') &&
        indexHtml.includes('id="btnAgentConfirmDeny"') &&
        indexHtml.includes('id="btnAgentConfirmKill"'),
      'index.html must include confirm mode option and non-blocking confirmation card'
    );
    assert.ok(
      hostSrc.includes('window.airdeskAPI.onAgentConfirmRequest(') &&
        hostSrc.includes('window.airdeskAPI.agentConfirmDecision(') &&
        hostSrc.includes('turnPendingRestart'),
      'host.js must wire interactive confirm modal and managed relay turnPendingRestart hint'
    );
    assert.ok(
      viewerSrc.includes("bridge.mode === 'confirm'") &&
        viewerSrc.includes("activeAgentBridgeMode === 'confirm' ? 165000 : 140000"),
      'viewer.js must display confirm mode status and relax MCP timeout >= 45s'
    );
    assert.ok(
      managedRelaySrc.includes('hasSavedCloudflareTurn:') &&
        managedRelaySrc.includes('turnPendingRestart,'),
      'managed-relay.cjs must expose hasSavedCloudflareTurn and turnPendingRestart'
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await runV017PhaseBConfirmModeTests();

async function runV017PhaseCDiagBundleTests() {
  const {
    buildDiagnosticBundle,
    formatDiagBundleFilename,
  } = require('../electron/modules/diag-bundle.cjs');
  const { parseTailscaleServeStatus } = require('../electron/modules/tailscale-funnel.cjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v017-diag-'));
  try {
    const secrets = [
      'my-secret-jwt-token-99999',
      'sk-testSecretApiKey1234567890abcd',
      'U2FsdGVkX19secretCiphertextBlob',
      'adk_live_secret_token_987654321',
      'eyJ1cmwiOiJodHRwczovL2V4YW1wbGUuY29tIiwiYWNjZXNzS2V5Ijoic2VjcmV0In0',
      'super-secret-relay-key-777',
      'live-managed-relay-access-key-888',
      'cf-api-token-secret-666',
      'sess-secret-token-555',
      'host-secret-444',
      'cookie-secret-333',
      'password-hash-secret-222',
      '5678:abcd:ef01:2345:6789',
    ];

    fs.writeFileSync(
      path.join(tmpDir, 'host-settings.json'),
      JSON.stringify({
        trustTtl: '30d',
        trustTtlOption: '30d',
        autoHostOnStartup: true,
        enableLocalLanAlongsideRelay: true,
        agentBridgeMode: 'confirm',
        agentAllowedRoots: ['D:\\Workspace'],
        agentAllowWssFallback: true,
        passwordHash: 'password-hash-secret-222',
        hostSecret: 'host-secret-444',
        encryptedToken: 'enc:v1:U2FsdGVkX19secretCiphertextBlob',
      }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpDir, 'main-process-errors.log'),
      [
        '2026-12-14T00:00:01Z ERROR Authorization: Bearer my-secret-jwt-token-99999',
        '2026-12-14T00:00:02Z WARN leaked key sk-testSecretApiKey1234567890abcd',
        '2026-12-14T00:00:03Z INFO cipher enc:v1:U2FsdGVkX19secretCiphertextBlob',
        '2026-12-14T00:00:04Z INFO mcp token adk_live_secret_token_987654321',
        '2026-12-14T00:00:05Z INFO share airdesk-relay://v1/eyJ1cmwiOiJodHRwczovL2V4YW1wbGUuY29tIiwiYWNjZXNzS2V5Ijoic2VjcmV0In0',
        '2026-12-14T00:00:06Z INFO env RELAY_ACCESS_KEY=super-secret-relay-key-777 Cookie: cookie-secret-333',
      ].join('\n') + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpDir, 'main-freeze-diag.log'),
      '2026-12-14T00:01:00Z FREEZE apiToken=cf-api-token-secret-666 sessionToken=sess-secret-token-555\n',
      'utf8'
    );

    const realParsedTs = parseTailscaleServeStatus(
      {
        TCP: {
          '443': { HTTPS: true },
          '8443': { HTTPS: true },
        },
        Web: {
          'desk.tailnet.ts.net:443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } },
          },
          'desk.tailnet.ts.net:8443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:47821' } },
          },
        },
        AllowFunnel: {
          'desk.tailnet.ts.net:8443': true,
        },
      },
      { managedPort: 47821, dnsName: 'desk.tailnet.ts.net' }
    );

    const bundle = buildDiagnosticBundle({
      appVersion: '0.16.0',
      userDataDir: tmpDir,
      managedRelayStatus: {
        running: true,
        host: '127.0.0.1',
        port: 47821,
        accessKey: 'live-managed-relay-access-key-888',
        hasAccessKey: true,
        hasCloudflareTurn: true,
        hasSavedCloudflareTurn: true,
        turnPendingRestart: true,
        cloudflareTurnKeyPreview: 'cf_key_...99',
        turnProvider: 'cloudflare',
        startedAt: 1700000000000,
        cloudflareTurnApiToken: 'cf-api-token-secret-666',
      },
      tailscaleStatus: {
        ok: true,
        available: true,
        ...realParsedTs,
      },
      agentAuditEntries: [
        {
          reqId: 'a1',
          tool: 'exec',
          target: 'curl -H "Authorization: Bearer my-secret-jwt-token-99999" https://example.com',
          ok: false,
          errorCode: 'CONFIRM_DENIED',
          sessionToken: 'sess-secret-token-555',
        },
      ],
      networkInterfaces: {
        'Ethernet': [
          { address: '192.168.1.50', family: 'IPv4', internal: false },
          { address: '2409:8a1e:1234:5678:abcd:ef01:2345:6789', family: 'IPv6', internal: false },
        ],
        'Tailscale': [{ address: '100.127.63.64', family: 'IPv4', internal: false }],
        'Mihomo-TUN': [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
      },
    });

    const jsonText = JSON.stringify(bundle, null, 2);
    const parsed = JSON.parse(jsonText);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.hostSettings.agentBridgeMode, 'confirm');
    assert.equal(parsed.hostSettings.trustTtlOption, '30d');
    assert.equal(parsed.hostSettings.autoHostOnStartup, true);
    assert.equal(parsed.hostSettings.enableLocalLanAlongsideRelay, true);
    assert.equal(parsed.hostSettings.passwordHash, undefined);
    assert.equal(parsed.hostSettings.hostSecret, undefined);
    assert.equal(parsed.managedRelay.running, true);
    assert.equal(parsed.managedRelay.hasAccessKey, true);
    assert.equal(parsed.managedRelay.accessKey, undefined, 'managedRelay.accessKey must be stripped');
    assert.equal(parsed.managedRelay.turnPendingRestart, true);
    assert.equal(parsed.tailscaleFunnel.ok, true);
    assert.equal(parsed.tailscaleFunnel.available, true);
    assert.equal(parsed.tailscaleFunnel.managedPort, 47821);
    assert.deepEqual(parsed.tailscaleFunnel.occupiedPorts, [443, 8443]);
    assert.equal(parsed.tailscaleFunnel.port443Occupied, true);
    assert.equal(parsed.tailscaleFunnel.ownedFunnelPort, 8443);
    assert.equal(parsed.tailscaleFunnel.recommendedPort, 8443);
    assert.equal(parsed.tailscaleFunnel.hasActivePublicUrl, true);
    assert.equal(parsed.tailscaleFunnel.hasDnsName, true);
    assert.equal(parsed.tailscaleFunnel.dnsName, undefined);
    assert.equal(parsed.tailscaleFunnel.activePublicUrl, undefined);
    assert.equal(parsed.logs.mainProcessErrors.length, 6);
    assert.equal(parsed.logs.mainFreezeDiag.length, 1);

    const kinds = parsed.networkInterfaces.map((n) => n.kind);
    assert.ok(kinds.includes('lan'));
    assert.ok(kinds.includes('tailscale'));
    assert.ok(kinds.includes('proxy_tun'));
    assert.ok(kinds.includes('public_ipv6'));

    for (const secret of secrets) {
      assert.equal(
        jsonText.includes(secret),
        false,
        `Diagnostic bundle MUST NOT leak sensitive secret: ${secret}`
      );
    }

    assert.match(formatDiagBundleFilename(new Date('2026-12-14T08:30:45Z')), /^airdesk-diag-\d{8}-\d{6}\.json$/);

    // Structural wiring checks
    const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
    const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
    assert.ok(
      mainSrc.includes("ipcMain.handle('airdesk:export-diag-bundle'") &&
        mainSrc.includes('dialog.showSaveDialog('),
      'main.cjs must register host-scoped airdesk:export-diag-bundle with showSaveDialog'
    );
    assert.ok(preloadSrc.includes('exportDiagBundle:'), 'preload.cjs must expose exportDiagBundle');
    assert.ok(indexHtml.includes('id="btnExportDiagBundle"'), 'index.html must include export diag bundle button');
    assert.ok(hostSrc.includes('window.airdeskAPI.exportDiagBundle('), 'host.js must wire exportDiagBundle');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runV017PhaseCDiagBundleTests();

async function runV018Phase1UiShellTests() {
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const themeCssPath = path.join(hostDir, 'renderer', 'theme.css');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');

  assert.ok(fs.existsSync(themeCssPath), 'renderer/theme.css must exist');
  const themeCss = fs.readFileSync(themeCssPath, 'utf8');
  assert.ok(themeCss.includes('[data-theme="dark"]'), 'theme.css must define dark theme tokens');
  assert.ok(themeCss.includes('[data-theme="light"]'), 'theme.css must define light theme tokens');
  assert.ok(
    themeCss.includes('.trusted-device-row') && themeCss.includes('.audit-log-row') && themeCss.includes('.saved-host-title'),
    'theme.css must define semantic classes for dynamic JS rows'
  );
  assert.ok(indexHtml.includes('href="./theme.css"'), 'index.html must link ./theme.css');
  assert.ok(indexHtml.includes('class="tabs"'), 'index.html must preserve .tabs container');
  for (const tab of ['overview', 'viewer', 'settings', 'devices']) {
    assert.ok(
      indexHtml.includes(`data-tab="${tab}"`),
      `index.html must preserve .tab-btn[data-tab="${tab}"]`
    );
  }
  for (const id of ['btnToggleTheme', 'capPillStream', 'capPillRelay', 'capPillAgent']) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html must include #${id}`);
  }
  assert.ok(
    mainSrc.includes("ipcMain.handle('airdesk:set-titlebar-theme'") &&
      mainSrc.includes("validateIpcSender(event, 'host')") &&
      mainSrc.includes('setTitleBarOverlay'),
    'main.cjs must register host-scoped airdesk:set-titlebar-theme with setTitleBarOverlay guard'
  );
  assert.ok(preloadSrc.includes('setTitlebarTheme:'), 'preload.cjs must expose setTitlebarTheme');
  assert.ok(
    hostSrc.includes('initThemeToggle()') && hostSrc.includes('syncCapabilityStrip('),
    'host.js must wire initThemeToggle and syncCapabilityStrip'
  );
}

await runV018Phase1UiShellTests();

async function runV018Phase2UiPolishTests() {
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const themeCss = fs.readFileSync(path.join(hostDir, 'renderer', 'theme.css'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');

  for (const kpiId of ['kpiFps', 'kpiEncoder', 'kpiRtt', 'kpiBitrate']) {
    assert.ok(indexHtml.includes(`id="${kpiId}"`), `index.html must include KPI tile #${kpiId}`);
  }
  assert.ok(themeCss.includes('.kpi-grid') && themeCss.includes('.kpi-tile'), 'theme.css must define .kpi-grid and .kpi-tile');
  assert.ok(themeCss.includes('.file-drop-zone.is-dragover'), 'theme.css must define .file-drop-zone.is-dragover');
  assert.ok(themeCss.includes('scroll-margin-top: 108px;'), 'theme.css must set scroll-margin-top to avoid sticky topbar overlap');
  assert.ok(mainSrc.includes('mainWindow.setBackgroundColor('), 'main.cjs must sync window backgroundColor on theme switch');
  assert.ok(hostSrc.includes('updateTelemetryKpis('), 'host.js must update and reset 4-tile KPI telemetry');
  assert.ok(
    !hostSrc.includes("hk.active ? '#CBD5E1' : '#F87171'") &&
      !hostSrc.includes("fileDropZone.style.borderColor = '#60A5FA'"),
    'host.js must not hardcode dark hex colors in hotkeys or fileDropZone'
  );
  assert.ok(
    !viewerSrc.includes("title.style.color = '#E2E8F0'"),
    'viewer.js must use .saved-host-title instead of hardcoded #E2E8F0'
  );
}

await runV018Phase2UiPolishTests();

async function runWeakNetPhase1AbrScalingTests() {
  assert.deepEqual(computeScaleLadder(1280, 720), [1.0]);
  assert.deepEqual(computeScaleLadder(1920, 1080), [1.0, 1.5]);
  assert.deepEqual(computeScaleLadder(2560, 1600), [1.0, 1.5, 2.0]);
  assert.deepEqual(computeScaleLadder(3840, 2160), [1.0, 1.5, 2.0, 2.5]);
  assert.equal(clampScaleDownBy(0.5), 1.0);
  assert.equal(clampScaleDownBy(1.5), 1.5);
  assert.equal(clampScaleDownBy(9), 2.5);

  // 1. High-res 2560x1600 WAN link stuck at 800 kbps floor with jbTargetMs=951ms MUST step down 1.0 -> 1.5 -> 2.0
  const abr2k = createAbrController();
  abr2k.reset({ baseMaxOverride: 8000, isLanLike: false });
  const base2k = {
    hasActivePeer: true,
    hasPc: true,
    hasVideoSender: true,
    isIdleThrottled: false,
    hostInSecureDesktop: false,
    isLanLike: false,
    captureMaxFps: 60,
    sourceWidth: 2560,
    sourceHeight: 1600,
    limitReason: 'bandwidth',
    encodeMs: 22,
    rttMs: 195,
    txFps: 24,
  };
  abr2k.evaluate({
    ...base2k,
    lastClientDiag: { jbMs: 400, jbTargetMs: 951, dropped: 0, freezes: 2 },
    lastClientDiagAt: 9500,
    nowMs: 10000,
  });
  const step1 = abr2k.evaluate({
    ...base2k,
    lastClientDiag: { jbMs: 420, jbTargetMs: 951, dropped: 0, freezes: 4 },
    lastClientDiagAt: 11500,
    nowMs: 12000,
  });
  assert.ok(step1 && step1.action === 'step_down', '2560x1600 congested WAN must step down');
  assert.equal(step1.scaleDownBy, 1.5, 'first severe step-down on 2560x1600 should scale down to 1.5x');

  // Force bitrate down to 1200 kbps floor and verify floor still allows 1.5 -> 2.0 downscale
  abr2k.state.currentTargetKbps = 1200;
  abr2k.state.adaptiveFpsCap = 30;
  const step2 = abr2k.evaluate({
    ...base2k,
    lastClientDiag: { jbMs: 360, jbTargetMs: 600, jbBloated: true, dropped: 0, freezes: 5 },
    lastClientDiagAt: 16500,
    nowMs: 17000,
  });
  assert.ok(step2 && step2.action === 'step_down', '1200kbps floor + jbBloated must still trigger scale step-down');
  assert.equal(step2.targetKbps, 1200);
  assert.equal(step2.scaleDownBy, 2.0, '2560x1600 must step down to 2.0x (1280x800)');

  // 2. Anti-sawtooth hysteresis recovery: at 1200 kbps, healthy ticks MUST ramp bitrate FIRST before lifting 2.0x -> 1.5x
  let now = 20000;
  let rampRes = null;
  for (let i = 0; i < 4; i++) {
    now += 4000;
    rampRes = abr2k.evaluate({
      ...base2k,
      limitReason: 'none',
      encodeMs: 6,
      rttMs: 45,
      txFps: 30,
      lastClientDiag: { jbMs: 25, jbTargetMs: 40, jbBloated: false, dropped: 0, freezes: 5 },
      lastClientDiagAt: now - 500,
      nowMs: now,
    });
  }
  assert.ok(rampRes && rampRes.action === 'ramp_up', 'sustained healthy WAN ticks must ramp up');
  assert.ok(rampRes.targetKbps > 1200, 'must ramp bitrate before restoring resolution');
  assert.equal(rampRes.scaleDownBy, 2.0, 'must NOT jump scale back to 1.5x/1.0x while bitrate is below restore threshold');

  // Once bitrate crosses >= 2200 kbps, next healthy ramp lifts 2.0 -> 1.5
  abr2k.state.currentTargetKbps = 2400;
  abr2k.state.wanBackoffActive = false;
  for (let i = 0; i < 4; i++) {
    now += 2500;
    rampRes = abr2k.evaluate({
      ...base2k,
      limitReason: 'none',
      encodeMs: 6,
      rttMs: 40,
      txFps: 30,
      lastClientDiag: { jbMs: 22, jbTargetMs: 35, jbBloated: false, dropped: 0, freezes: 5 },
      lastClientDiagAt: now - 500,
      nowMs: now,
    });
  }
  assert.equal(rampRes.action, 'ramp_up');
  assert.equal(rampRes.scaleDownBy, 1.5, 'crossing >=2200kbps restores 2.0x -> 1.5x');

  // At 2400 kbps (< 4500 restore threshold for 1.5 -> 1.0 on 2K), next ramp raises bitrate instead of bouncing to 1.0x
  for (let i = 0; i < 4; i++) {
    now += 2500;
    rampRes = abr2k.evaluate({
      ...base2k,
      limitReason: 'none',
      encodeMs: 6,
      rttMs: 40,
      txFps: 30,
      lastClientDiag: { jbMs: 22, jbTargetMs: 35, jbBloated: false, dropped: 0, freezes: 5 },
      lastClientDiagAt: now - 500,
      nowMs: now,
    });
  }
  assert.equal(rampRes.scaleDownBy, 1.5, 'must stay at 1.5x until bitrate reaches >=4500kbps');

  // Crossing >= 4500 kbps restores 1.5 -> 1.0
  abr2k.state.currentTargetKbps = 4800;
  for (let i = 0; i < 4; i++) {
    now += 2500;
    rampRes = abr2k.evaluate({
      ...base2k,
      limitReason: 'none',
      encodeMs: 6,
      rttMs: 40,
      txFps: 30,
      lastClientDiag: { jbMs: 22, jbTargetMs: 35, jbBloated: false, dropped: 0, freezes: 5 },
      lastClientDiagAt: now - 500,
      nowMs: now,
    });
  }
  assert.equal(rampRes.scaleDownBy, 1.0, 'crossing >=4500kbps restores 1.5x -> 1.0x');

  // 3. 720p source MUST never scale down even under extreme congestion
  const abr720 = createAbrController();
  abr720.reset({ baseMaxOverride: 2500, isLanLike: false });
  const drop720 = abr720.evaluate({
    ...base2k,
    sourceWidth: 1280,
    sourceHeight: 720,
    lastClientDiag: { jbMs: 400, jbTargetMs: 900, jbBloated: true, dropped: 10, freezes: 4 },
    lastClientDiagAt: 9500,
    nowMs: 10000,
  });
  assert.ok(drop720 && drop720.scaleDownBy === 1.0, '720p source must never downscale below 1.0x');

  // 4. reset() restores adaptiveScaleDownBy to 1.0 & host.js no longer hardcodes scaleResolutionDownBy = 1.0
  abr2k.reset({ baseMaxOverride: 8000, isLanLike: false });
  assert.equal(abr2k.state.adaptiveScaleDownBy, 1.0);
  const hostSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'host.js'), 'utf8');
  assert.ok(
    !hostSrc.includes('params.encodings[0].scaleResolutionDownBy = 1.0;') &&
      hostSrc.includes('params.encodings[0].scaleResolutionDownBy = effectiveScale;') &&
      (hostSrc.includes('scaleDownBy: abr.state.adaptiveScaleDownBy') ||
        hostSrc.includes('scaleDownBy: effectiveScaleDiag')),
    'host.js must wire dynamic scaleResolutionDownBy and export scaleDownBy telemetry'
  );

  // 5. 200ms DERP relay static desktop with jbTargetMs=0 MUST recover instead of deadlocking at 1200kbps + 2.0x
  const abrRelay = createAbrController();
  abrRelay.reset({ baseMaxOverride: 8000, isLanLike: false });
  abrRelay.state.currentTargetKbps = 1200;
  abrRelay.state.adaptiveScaleDownBy = 2.0;
  abrRelay.state.state = 'throttled';
  let relayNow = 50000;
  let relayRamp = null;
  for (let i = 0; i < 4; i++) {
    relayNow += 3000;
    relayRamp = abrRelay.evaluate({
      ...base2k,
      limitReason: 'none',
      encodeMs: 6.6,
      rttMs: 210,
      txFps: 4,
      lastClientDiag: { jbMs: 121, jbTargetMs: 0, jbBloated: false, dropped: 62, freezes: 57 },
      lastClientDiagAt: relayNow - 400,
      nowMs: relayNow,
    });
  }
  assert.ok(relayRamp && relayRamp.action === 'ramp_up', '210ms stable relay with jbTargetMs=0 must recover bitrate');
  assert.ok(relayRamp.targetKbps > 1200, '210ms relay recovery must raise bitrate above 1200kbps floor');

  // 5b. LAN Android HW decoder benign VSync drops (jbMs=0, rttMs=4, deltaDropped=1..5) MUST NOT throttle or downscale
  const abrLanAndroid = createAbrController();
  abrLanAndroid.reset({ baseMaxOverride: 12000, isLanLike: true });
  let lanNow = 10000;
  let droppedCounter = 700;
  let freezeCounter = 190;
  for (let i = 0; i < 6; i++) {
    lanNow += 2000;
    droppedCounter += 3;
    freezeCounter += 1;
    const res = abrLanAndroid.evaluate({
      hasActivePeer: true,
      hasPc: true,
      hasVideoSender: true,
      isIdleThrottled: false,
      hostInSecureDesktop: false,
      isLanLike: true,
      captureMaxFps: 30,
      sourceWidth: 1920,
      sourceHeight: 1080,
      limitReason: 'none',
      encodeMs: 12,
      rttMs: 4,
      txFps: 23,
      txKbps: 120,
      lastClientDiag: {
        jbMs: 0,
        jbTargetMs: 48,
        jbBloated: false,
        dropped: droppedCounter,
        freezes: freezeCounter,
      },
      lastClientDiagAt: lanNow - 300,
      nowMs: lanNow,
    });
    assert.equal(res, null, 'benign Android VSync drops on clean 4ms LAN must not step down bitrate/resolution');
  }
  assert.equal(abrLanAndroid.state.currentTargetKbps, 12000);
  assert.equal(abrLanAndroid.state.adaptiveScaleDownBy, 1.0);

  // 5c. Stale ALR bandwidth limit on static low-bitrate LAN desktop (txKbps=35, rtt=4ms, jb=0ms) MUST recover instead of deadlocking
  const abrAlr = createAbrController();
  abrAlr.reset({ baseMaxOverride: 12000, isLanLike: true });
  abrAlr.state.currentTargetKbps = 2500;
  abrAlr.state.adaptiveScaleDownBy = 1.5;
  abrAlr.state.state = 'throttled';
  let alrNow = 40000;
  let alrRamp = null;
  for (let i = 0; i < 4; i++) {
    alrNow += 2000;
    alrRamp = abrAlr.evaluate({
      hasActivePeer: true,
      hasPc: true,
      hasVideoSender: true,
      isIdleThrottled: false,
      hostInSecureDesktop: false,
      isLanLike: true,
      captureMaxFps: 30,
      sourceWidth: 1920,
      sourceHeight: 1080,
      limitReason: 'bandwidth',
      encodeMs: 3.1,
      rttMs: 4,
      txFps: 22,
      txKbps: 35,
      lastClientDiag: {
        jbMs: 0,
        jbTargetMs: 65,
        jbBloated: false,
        dropped: 3600 + i * 2,
        freezes: 1400 + i,
      },
      lastClientDiagAt: alrNow - 300,
      nowMs: alrNow,
    });
  }
  assert.ok(alrRamp && alrRamp.action === 'ramp_up', 'stale ALR bandwidth flag on clean 4ms static LAN must recover');
  assert.equal(alrRamp.scaleDownBy, 1.0, 'stale ALR recovery at 2500kbps on 1080p must restore 1.5x -> 1.0x');

  // 6. Aspect-preserving capture bounds prevent cropping non-16:9 displays (16:10, 21:9, portrait)
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(2560, 1600, 1280, 720),
    { width: 1152, height: 720 },
    '2560x1600 (16:10) at 720p must fit to 1152x720 instead of cropping to 1280x720'
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(2560, 1600, 1920, 1080),
    { width: 1728, height: 1080 }
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(2560, 1600, 2560, 1440),
    { width: 2304, height: 1440 }
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(1920, 1080, 1280, 720),
    { width: 1280, height: 720 }
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(1920, 1080, 2560, 1440),
    { width: 1920, height: 1080 },
    'must not upscale 1080p display when 1440p cap is selected'
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(3440, 1440, 1920, 1080),
    { width: 1920, height: 804 }
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(1080, 1920, 1920, 1080),
    { width: 1080, height: 1920 },
    'portrait display must preserve full vertical orientation'
  );
  assert.deepEqual(
    computeAspectPreservingCaptureBounds(0, 0, 1280, 720),
    { width: 1280, height: 720 }
  );

  // 7. Pointer Lock (m:rel) entry warp spike filter + Windows SendRelativeMouseSmooth sub-stepping
  const { filterPointerLockDelta } = await import('../renderer/modules/viewer-protocol.mjs');
  assert.deepEqual(
    filterPointerLockDelta({ movementX: 450, movementY: -20, sinceLockMs: 30 }),
    { dx: 0, dy: 0, dropped: true },
    'bogus Pointer Lock entry recenter spike within first 120ms must be dropped'
  );
  assert.deepEqual(
    filterPointerLockDelta({ movementX: 12, movementY: -8, sinceLockMs: 30 }),
    { dx: 12, dy: -8, dropped: false },
    'normal small movement during Pointer Lock entry settle window must pass'
  );
  assert.deepEqual(
    filterPointerLockDelta({ movementX: 600, movementY: -500, sinceLockMs: 500 }),
    { dx: 320, dy: -320, dropped: false },
    'extreme single-event hardware spikes must clamp to +/-320px'
  );
  assert.deepEqual(
    filterPointerLockDelta({ movementX: 0, movementY: 0, sinceLockMs: 500 }),
    { dx: 0, dy: 0, dropped: true }
  );
  const winHelperSrc = fs.readFileSync(path.join(rootDir, 'native', 'win-input-helper.cs'), 'utf8');
  const winElevSrc = fs.readFileSync(path.join(rootDir, 'native', 'win-elevated-service.cs'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(
    winHelperSrc.includes('SendRelativeMouseSmooth(') &&
      winElevSrc.includes('SendRelativeMouseSmooth('),
    'both Windows native helpers must sub-step relative mouse deltas via SendRelativeMouseSmooth'
  );
  assert.ok(
    viewerSrc.includes('filterPointerLockDelta(') && viewerSrc.includes('pointerLockEnteredAt'),
    'viewer.js must filter Pointer Lock entry warp spikes via filterPointerLockDelta'
  );
}

await runWeakNetPhase1AbrScalingTests();

async function runWeakNetPhase2JitterBufferGuardTests() {
  assert.equal(getJitterBufferProfile('ultra_low').softMs, 85);
  assert.equal(getJitterBufferProfile('balanced').baseTargetMs, 15);

  const guard = createJitterBufferGuard();

  // 1. Static stream (rxFps === 0) must never misfire
  assert.equal(
    guard.evaluate({ latencyMode: 'ultra_low', jbMs: 500, jbTargetMs: 900, rxFps: 0, nowMs: 10000 }),
    null
  );

  // 2. Single spike (> softMs) must not fire; second consecutive tick fires soft_reclamp
  assert.equal(
    guard.evaluate({ latencyMode: 'ultra_low', jbMs: 240, jbTargetMs: 260, rxFps: 30, nowMs: 10000 }),
    null
  );
  const soft = guard.evaluate({ latencyMode: 'ultra_low', jbMs: 250, jbTargetMs: 270, rxFps: 30, nowMs: 12000 });
  assert.ok(soft && soft.action === 'soft_reclamp', '2 consecutive ticks > softMs must trigger soft_reclamp');
  assert.equal(soft.applyTargetMs, 0);
  assert.equal(soft.resetNullFirst, true);
  assert.equal(guard.state.healCount, 1);

  // Cooldown (3s for ultra_low) blocks immediate second soft_reclamp
  assert.equal(
    guard.evaluate({ latencyMode: 'ultra_low', jbMs: 110, jbTargetMs: 120, rxFps: 30, nowMs: 13000 }),
    null
  );
  assert.equal(
    guard.evaluate({ latencyMode: 'ultra_low', jbMs: 110, jbTargetMs: 120, rxFps: 30, nowMs: 14500 }),
    null
  );

  // 3. Severe bloat (> hardMs, e.g. 951ms) for 3 consecutive ticks triggers hard_escalate + jbBloated + rebind
  const gHard = createJitterBufferGuard();
  assert.equal(
    gHard.evaluate({ latencyMode: 'balanced', jbMs: 420, jbTargetMs: 951, rxFps: 24, nowMs: 10000 }),
    null
  );
  const earlySoft = gHard.evaluate({ latencyMode: 'balanced', jbMs: 450, jbTargetMs: 951, rxFps: 24, nowMs: 12000 });
  assert.equal(earlySoft && earlySoft.action, 'soft_reclamp');
  const hard = gHard.evaluate({ latencyMode: 'balanced', jbMs: 480, jbTargetMs: 951, rxFps: 24, nowMs: 22000 });
  assert.ok(hard && hard.action === 'hard_escalate', '3 consecutive ticks > hardMs must trigger hard_escalate');
  assert.equal(hard.applyTargetMs, 0);
  assert.equal(hard.jbBloated, true);
  assert.equal(hard.requestTrackRebind, true, 'observedMs > 600ms must allow extreme-bloat track rebind');
  assert.equal(gHard.state.jbBloated, true);

  // 4. Hard cooldown (12s for balanced) prevents immediate repeat escalation
  assert.equal(
    gHard.evaluate({ latencyMode: 'balanced', jbMs: 520, jbTargetMs: 900, rxFps: 24, nowMs: 24000 }),
    null
  );

  // 5. Three consecutive healthy ticks restore baseTargetMs (15ms for balanced) and clear jbBloated
  assert.equal(
    gHard.evaluate({ latencyMode: 'balanced', jbMs: 40, jbTargetMs: 60, rxFps: 30, nowMs: 30000 }),
    null
  );
  assert.equal(
    gHard.evaluate({ latencyMode: 'balanced', jbMs: 38, jbTargetMs: 55, rxFps: 30, nowMs: 32000 }),
    null
  );
  const restored = gHard.evaluate({ latencyMode: 'balanced', jbMs: 35, jbTargetMs: 50, rxFps: 30, nowMs: 34000 });
  assert.ok(restored && restored.action === 'restore_base', '3 healthy ticks must restore base target delay');
  assert.equal(restored.applyTargetMs, 15);
  assert.equal(gHard.state.jbBloated, false);

  // 6. Verify viewer.js wires jbGuard and reports jbSettingMs / jbBloated / jbHealCount in diag:rx
  const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(
    viewerSrc.includes('createJitterBufferGuard') &&
      viewerSrc.includes('jbGuard.evaluate(') &&
      viewerSrc.includes('jbSettingMs: activeVideoJbTargetMs') &&
      viewerSrc.includes('jbBloated: Boolean(jbGuard.state.jbBloated)') &&
      viewerSrc.includes('jbHealCount: jbGuard.state.healCount'),
    'viewer.js must wire jitter-buffer-guard and emit jbSettingMs/jbBloated/jbHealCount in diag:rx'
  );
}

await runWeakNetPhase2JitterBufferGuardTests();

async function runV019ProxyTunHelperTests() {
  const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const requireCjs = createRequire(import.meta.url);
  const yaml = requireCjs('js-yaml');
  const crypto = requireCjs('crypto');
  const helperMod = requireCjs(path.join(hostDir, 'electron', 'modules', 'proxy-tun-helper.cjs'));
  const diagMod = requireCjs(path.join(hostDir, 'electron', 'modules', 'diag-bundle.cjs'));

  // 1. Network interface scanning & route severity matrix
  let execCalled = 0;
  const noTunHelper = helperMod.createProxyTunHelper({
    platform: 'win32',
    networkInterfacesFn: () => ({
      WLAN: [{ family: 'IPv4', address: '192.168.1.50', internal: false }],
      Tailscale: [{ family: 'IPv4', address: '100.66.1.2', internal: false }],
    }),
    execFileFn: (_cmd, _args, _opts, cb) => {
      execCalled += 1;
      cb(null, '{}');
    },
    clashBaseDir: path.join(os.tmpdir(), 'nonexistent-clash-dir-' + Date.now()),
  });
  const noTunRes = await noTunHelper.inspect();
  assert.equal(noTunRes.tunDetected, false, 'Tailscale alone must not be misidentified as proxy TUN');
  assert.equal(noTunRes.hasTailscale, true);
  assert.equal(noTunRes.severity, 'none');
  assert.equal(execCalled, 0, 'No TUN must short-circuit without spawning PowerShell');
  assert.ok(noTunRes.templates && noTunRes.templates.basic && noTunRes.templates.deepIpv6);

  const noTplRes = await noTunHelper.inspect({ includeTemplates: false });
  assert.equal(noTplRes.templates, undefined, 'inspect({ includeTemplates: false }) must omit templates');

  // Meta TUN + WLAN (public IPv6) + Tailscale severity variants
  const fullIfaces = {
    Meta: [
      { family: 'IPv4', address: '198.18.0.1', internal: false },
      { family: 'IPv6', address: 'fdfe:dcba:9876::1', internal: false },
    ],
    WLAN: [
      { family: 'IPv4', address: '192.168.0.10', internal: false },
      { family: 'IPv6', address: '240a:42ac:1234::5', internal: false },
    ],
    Tailscale: [
      { family: 'IPv4', address: '100.66.0.9', internal: false },
      { family: 'IPv6', address: 'fd7a:115c:a1e0::1', internal: false },
    ],
  };
  const fullNic = helperMod.analyzeNetworkInterfaces(fullIfaces);
  assert.equal(fullNic.tunDetected, true);
  assert.equal(fullNic.primaryTunInterface, 'Meta');
  assert.equal(fullNic.hasTailscale, true);
  assert.equal(fullNic.hasPublicIpv6, true);

  const okEval = helperMod.evaluateRoutesAndSeverity(fullNic, {
    lan: { interface: 'WLAN', nextHop: '192.168.0.1' },
    tailscale: { interface: 'Tailscale', nextHop: '0.0.0.0' },
    cnIpv6: { interface: 'WLAN', nextHop: 'fe80::1' },
    stunIpv6: { interface: 'WLAN', nextHop: 'fe80::1' },
  });
  assert.equal(okEval.severity, 'ok');

  const warnLan = helperMod.evaluateRoutesAndSeverity(fullNic, {
    lan: { interface: 'Meta', nextHop: '0.0.0.0' },
    tailscale: { interface: 'Tailscale', nextHop: '0.0.0.0' },
    cnIpv6: { interface: 'WLAN', nextHop: 'fe80::1' },
    stunIpv6: { interface: 'WLAN', nextHop: 'fe80::1' },
  });
  assert.equal(warnLan.severity, 'warn_lan');

  const warnIpv6 = helperMod.evaluateRoutesAndSeverity(fullNic, {
    lan: { interface: 'WLAN', nextHop: '192.168.0.1' },
    tailscale: { interface: 'Tailscale', nextHop: '0.0.0.0' },
    cnIpv6: { interface: 'Meta', nextHop: '::' },
    stunIpv6: { interface: 'Meta', nextHop: '::' },
  });
  assert.equal(warnIpv6.severity, 'warn_ipv6');

  const warnStun = helperMod.evaluateRoutesAndSeverity(fullNic, {
    lan: { interface: 'WLAN', nextHop: '192.168.0.1' },
    tailscale: { interface: 'Tailscale', nextHop: '0.0.0.0' },
    cnIpv6: { interface: 'WLAN', nextHop: 'fe80::1' },
    stunIpv6: { interface: 'Meta', nextHop: '::' },
  });
  assert.equal(warnStun.severity, 'warn_stun');

  const warnBoth = helperMod.evaluateRoutesAndSeverity(fullNic, {
    lan: { interface: 'Meta', nextHop: '0.0.0.0' },
    tailscale: { interface: 'Meta', nextHop: '0.0.0.0' },
    cnIpv6: { interface: 'Meta', nextHop: '::' },
    stunIpv6: { interface: 'Meta', nextHop: '::' },
  });
  assert.equal(warnBoth.severity, 'warn_both');

  // Machine without Tailscale & without public IPv6 must mark those routes na and not warn
  const simpleNic = helperMod.analyzeNetworkInterfaces({
    Meta: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    '以太网': [
      { family: 'IPv4', address: '192.168.1.20', internal: false },
      { family: 'IPv6', address: 'fe80::1234', internal: false },
    ],
  });
  assert.equal(simpleNic.hasTailscale, false);
  assert.equal(simpleNic.hasPublicIpv6, false);
  const simpleEval = helperMod.evaluateRoutesAndSeverity(simpleNic, {
    lan: { interface: '以太网', nextHop: '192.168.1.1' },
    tailscale: { interface: 'Meta', nextHop: '0.0.0.0' },
    cnIpv6: { interface: 'Meta', nextHop: '::' },
    stunIpv6: { interface: 'Meta', nextHop: '::' },
  });
  assert.equal(simpleEval.severity, 'ok');
  assert.equal(simpleEval.routes.lan.interface, '以太网');
  assert.equal(simpleEval.routes.tailscale.status, 'na');
  assert.equal(simpleEval.routes.cnIpv6.status, 'na');
  assert.equal(simpleEval.routes.stunIpv6.status, 'na');

  // Verify PowerShell UTF-8 encoding & flags + Chinese interface alias handling
  let capturedPsArgs = null;
  let capturedPsOpts = null;
  const cnHelper = helperMod.createProxyTunHelper({
    platform: 'win32',
    networkInterfacesFn: () => ({
      Meta: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
      '本地连接* 1': [{ family: 'IPv4', address: '192.168.50.8', internal: false }],
    }),
    execFileFn: (_cmd, args, opts, cb) => {
      capturedPsArgs = args;
      capturedPsOpts = opts;
      cb(null, JSON.stringify({ lan: { interface: '本地连接* 1', nextHop: '192.168.50.1' } }));
    },
    clashBaseDir: path.join(os.tmpdir(), 'nonexistent-clash-dir-cn-' + Date.now()),
  });
  const cnRes = await cnHelper.inspect();
  assert.equal(cnRes.severity, 'ok');
  assert.equal(cnRes.routes.lan.interface, '本地连接* 1');
  assert.ok(Array.isArray(capturedPsArgs) && capturedPsArgs.includes('-NoProfile') && capturedPsArgs.includes('-NonInteractive'));
  assert.ok(capturedPsArgs.some((a) => String(a).includes('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')));
  assert.equal(capturedPsOpts.timeout, 6000);
  assert.equal(capturedPsOpts.windowsHide, true);

  // macOS / Linux graceful degradation
  const macHelper = helperMod.createProxyTunHelper({
    platform: 'darwin',
    networkInterfacesFn: () => ({ en0: [{ family: 'IPv4', address: '192.168.1.9', internal: false }] }),
  });
  const macRes = await macHelper.inspect();
  assert.equal(macRes.supported, true);
  assert.equal(macRes.routeProbeSupported, false);
  assert.ok(macRes.templates && macRes.templates.basic.clashYaml && macRes.templates.basic.singboxJson);

  // 2. Universal template syntax validation
  const tpls = helperMod.generateBypassTemplates();
  const basicClashObj = yaml.load(tpls.basic.clashYaml);
  const deepClashObj = yaml.load(tpls.deepIpv6.clashYaml);
  assert.equal(basicClashObj.dns.ipv6, undefined, 'basic template must not set dns.ipv6: false');
  assert.equal(deepClashObj.dns.ipv6, false, 'deepIpv6 template must set dns.ipv6: false');
  assert.ok(deepClashObj.tun['route-exclude-address'].includes('2000::/3'));
  const basicSb = JSON.parse(tpls.basic.singboxJson);
  const deepSb = JSON.parse(tpls.deepIpv6.singboxJson);
  assert.ok(Array.isArray(basicSb.inbounds[0].route_exclude_address));
  assert.equal(deepSb.dns.strategy, 'ipv4_only');

  // 3. Clash Verge YAML idempotent merge + null subtree + invalid type rejection
  const userYaml = [
    '# User custom comment',
    'tun:',
    '  stack: gvisor',
    '  route-exclude-address:',
    '    - 10.20.0.0/16',
    'prepend-rules:',
    '  - DOMAIN-SUFFIX,corp.internal,DIRECT',
    '  - IP-CIDR, 100.64.0.0/10, DIRECT, no-resolve',
    'dns:',
    '  fake-ip-filter:',
    '    - "+.mycorp.local"',
  ].join('\n');
  const m1 = helperMod.mergeClashProfileYaml(userYaml, { deepIpv6: false });
  assert.equal(m1.ok, true);
  assert.equal(m1.changed, true);
  const parsedM1 = yaml.load(m1.nextYaml);
  assert.equal(parsedM1.tun.stack, 'gvisor');
  assert.equal(parsedM1.tun.enable, undefined, 'must never write tun.enable');
  assert.ok(parsedM1.tun['route-exclude-address'].includes('10.20.0.0/16'));
  assert.ok(parsedM1['prepend-rules'].includes('DOMAIN-SUFFIX,corp.internal,DIRECT'));
  assert.ok(parsedM1.dns['fake-ip-filter'].includes('+.mycorp.local'));
  const tsCidrMatches = parsedM1['prepend-rules'].filter(
    (r) => helperMod.normalizeRuleKey(r) === 'ip-cidr,100.64.0.0/10,direct,no-resolve'
  );
  assert.equal(tsCidrMatches.length, 1, 'whitespace variant must deduplicate cleanly');

  const m2 = helperMod.mergeClashProfileYaml(m1.nextYaml, { deepIpv6: false });
  assert.equal(m2.ok, true);
  assert.equal(m2.changed, false);
  assert.equal(m2.alreadyConfigured, true);

  // Null subtrees must auto-initialize without TypeError
  const nullSubtreeRes = helperMod.mergeClashProfileYaml('tun:\ndns:\nprepend-rules:\n', { deepIpv6: true });
  assert.equal(nullSubtreeRes.ok, true);
  assert.equal(nullSubtreeRes.changed, true);
  const parsedNull = yaml.load(nullSubtreeRes.nextYaml);
  assert.equal(parsedNull.dns.ipv6, false);

  // Invalid field types must fail with YAML_FIELD_TYPE_INVALID
  const badTun = helperMod.mergeClashProfileYaml('tun: "broken"\n', { deepIpv6: false });
  assert.equal(badTun.ok, false);
  assert.equal(badTun.code, 'YAML_FIELD_TYPE_INVALID');
  const badArr = helperMod.mergeClashProfileYaml('prepend-rules: "not-array"\n', { deepIpv6: false });
  assert.equal(badArr.ok, false);
  assert.equal(badArr.code, 'YAML_FIELD_TYPE_INVALID');

  // Malformed YAML & non-object root
  const malformed = helperMod.mergeClashProfileYaml('tun:\n  bad: [unclosed\n', { deepIpv6: false });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'YAML_PARSE_FAILED');
  const rootArr = helperMod.mergeClashProfileYaml('- a\n- b\n', { deepIpv6: false });
  assert.equal(rootArr.ok, false);
  assert.equal(rootArr.code, 'YAML_ROOT_NOT_OBJECT');

  // 4. Dual-layer Merge discovery, path traversal guard, stale digest, byte-level rollback & privacy
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v019-test-'));
  try {
    const clashDir = path.join(tmpRoot, 'clash-verge');
    const profilesDir = path.join(clashDir, 'profiles');
    const userDataDir = path.join(tmpRoot, 'userdata');
    fs.mkdirSync(profilesDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const origMergeContent = '# Global Merge comment\r\ntun:\r\n  stack: system\r\n';
    const origSubMergeContent = '# Profile Merge comment\r\nprepend-rules:\r\n  - DOMAIN,keep.me,DIRECT\r\n';
    const mergePath = path.join(profilesDir, 'Merge.yaml');
    const subMergePath = path.join(profilesDir, 'mXu2OqlM8WUO.yaml');
    fs.writeFileSync(mergePath, origMergeContent, 'utf8');
    fs.writeFileSync(subMergePath, origSubMergeContent, 'utf8');
    fs.writeFileSync(
      path.join(clashDir, 'profiles.yaml'),
      yaml.dump({
        current: 'sub-1',
        items: [
          {
            uid: 'sub-1',
            name: 'MySecretAirport',
            url: 'https://sub.example.com/secret?token=TOPSECRET',
            option: { merge: 'merge-1' },
          },
          { uid: 'merge-1', file: 'mXu2OqlM8WUO.yaml' },
        ],
      }),
      'utf8'
    );

    const origMergeSha = crypto.createHash('sha256').update(fs.readFileSync(mergePath)).digest('hex');
    const origSubSha = crypto.createHash('sha256').update(fs.readFileSync(subMergePath)).digest('hex');

    const realHelper = helperMod.createProxyTunHelper({
      userDataDir,
      platform: 'win32',
      clashBaseDir: clashDir,
      networkInterfacesFn: () => fullIfaces,
      execFileFn: (_c, _a, _o, cb) =>
        cb(
          null,
          JSON.stringify({
            lan: { interface: 'WLAN', nextHop: '192.168.0.1' },
            tailscale: { interface: 'Tailscale', nextHop: '0.0.0.0' },
            cnIpv6: { interface: 'WLAN', nextHop: 'fe80::1' },
            stunIpv6: { interface: 'Meta', nextHop: '::' },
          })
        ),
    });

    const inspectBefore = await realHelper.inspect();
    assert.equal(inspectBefore.detectedClients[0].hasBackup, false);
    const previewRes = realHelper.previewClashVergeApply({ deepIpv6: true });
    assert.equal(previewRes.ok, true);
    assert.equal(previewRes.files.length, 2);
    assert.deepEqual(
      previewRes.files.map((f) => f.fileName),
      ['Merge.yaml', 'mXu2OqlM8WUO.yaml']
    );

    // Privacy check: neither inspect, preview, nor diag bundle may leak secrets or full paths
    const diagBundle = diagMod.buildDiagnosticBundle({
      appVersion: '0.19.0',
      proxyTunStatus: inspectBefore,
    });
    const combinedJson = JSON.stringify({ inspectBefore, previewRes, diagBundle });
    assert.ok(!combinedJson.includes('TOPSECRET'), 'must never leak subscription token');
    assert.ok(!combinedJson.includes('sub.example.com'), 'must never leak subscription URL');
    assert.ok(!combinedJson.includes('MySecretAirport'), 'must never leak subscription name');
    assert.ok(!combinedJson.includes(profilesDir), 'must never leak full local profiles path');
    assert.equal(diagBundle.proxyTunSummary.severity, 'warn_stun');
    assert.deepEqual(diagBundle.proxyTunSummary.detectedClientIds, ['clash-verge-rev']);

    // Stale digest check
    const staleRes = realHelper.applyClashVerge({
      deepIpv6: true,
      expectedPreviewDigest: 'deadbeef',
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.code, 'PREVIEW_STALE');

    // Apply both files
    const applyRes = realHelper.applyClashVerge({
      deepIpv6: true,
      expectedPreviewDigest: previewRes.previewDigest,
    });
    assert.equal(applyRes.ok, true);
    assert.deepEqual(applyRes.changedFiles, ['Merge.yaml', 'mXu2OqlM8WUO.yaml']);
    assert.equal(applyRes.hasBackup, true);

    const inspectAfterApply = await realHelper.inspect();
    assert.equal(inspectAfterApply.detectedClients[0].hasBackup, true);

    // Rollback must restore exact original bytes (including comments & CRLF) and set hasBackup=false
    const rbRes = realHelper.rollbackLatestClashVerge();
    assert.equal(rbRes.ok, true);
    assert.equal(rbRes.hasBackup, false);
    const restoredMergeSha = crypto.createHash('sha256').update(fs.readFileSync(mergePath)).digest('hex');
    const restoredSubSha = crypto.createHash('sha256').update(fs.readFileSync(subMergePath)).digest('hex');
    assert.equal(restoredMergeSha, origMergeSha, 'Merge.yaml must be byte-for-byte restored');
    assert.equal(restoredSubSha, origSubSha, 'profile merge yaml must be byte-for-byte restored');

    const inspectAfterRollback = await realHelper.inspect();
    assert.equal(inspectAfterRollback.detectedClients[0].hasBackup, false);
    const rbAgain = realHelper.rollbackLatestClashVerge();
    assert.equal(rbAgain.ok, false);
    assert.equal(rbAgain.code, 'NO_ACTIVE_BACKUP');

    // Path traversal in profiles.yaml must be strictly ignored
    fs.writeFileSync(
      path.join(clashDir, 'profiles.yaml'),
      yaml.dump({
        current: 'sub-evil',
        items: [
          { uid: 'sub-evil', option: { merge: '../../evil.yaml' } },
        ],
      }),
      'utf8'
    );
    const evilResolved = helperMod.resolveClashVergeTargets({
      platform: 'win32',
      clashBaseDir: clashDir,
    });
    assert.deepEqual(
      evilResolved.targets.map((t) => t.fileName),
      ['Merge.yaml'],
      'path traversal merge target must be rejected'
    );

    // Non-merge profile type (e.g. remote subscription YAML) referenced by option.merge must be rejected
    const remoteSubFile = path.join(profilesDir, 'R_subscription.yaml');
    fs.writeFileSync(remoteSubFile, 'proxies: []\n', 'utf8');
    fs.writeFileSync(
      path.join(clashDir, 'profiles.yaml'),
      yaml.dump({
        current: 'sub-remote-ref',
        items: [
          { uid: 'sub-remote-ref', type: 'remote', file: 'R_subscription.yaml', option: { merge: 'sub-remote-ref' } },
        ],
      }),
      'utf8'
    );
    const remoteRefResolved = helperMod.resolveClashVergeTargets({
      platform: 'win32',
      clashBaseDir: clashDir,
    });
    assert.deepEqual(
      remoteRefResolved.targets.map((t) => t.fileName),
      ['Merge.yaml'],
      'option.merge pointing to non-merge profile type must be ignored'
    );

    // Non-existent Merge.yaml creation + clean unlink on rollback
    fs.unlinkSync(mergePath);
    const previewNew = realHelper.previewClashVergeApply({ deepIpv6: false });
    assert.equal(previewNew.ok, true);
    assert.equal(previewNew.files[0].existedBefore, false);
    const applyNew = realHelper.applyClashVerge({
      deepIpv6: false,
      expectedPreviewDigest: previewNew.previewDigest,
    });
    assert.equal(applyNew.ok, true);
    assert.equal(fs.existsSync(mergePath), true);
    const rbNew = realHelper.rollbackLatestClashVerge();
    assert.equal(rbNew.ok, true);
    assert.equal(fs.existsSync(mergePath), false, 'newly created Merge.yaml must be removed on rollback');

    // Empty sha256Before on existedBefore=true must fail rollback checksum validation
    fs.writeFileSync(mergePath, origMergeContent, 'utf8');
    const badBatchDir = path.join(userDataDir, 'proxy-backups', '99999999-999999-badsha');
    fs.mkdirSync(badBatchDir, { recursive: true });
    fs.writeFileSync(path.join(badBatchDir, '0.raw'), origMergeContent, 'utf8');
    fs.writeFileSync(
      path.join(badBatchDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        batchId: '99999999-999999-badsha',
        clientId: helperMod.CLASH_VERGE_CLIENT_ID,
        createdAt: '2099-01-01T00:00:00.000Z',
        restoredAt: null,
        files: [
          {
            fileName: 'Merge.yaml',
            originalPath: mergePath,
            existedBefore: true,
            backupFile: '0.raw',
            sha256Before: '',
            sha256After: 'abc',
          },
        ],
      }),
      'utf8'
    );
    const emptyShaRb = realHelper.rollbackLatestClashVerge();
    assert.equal(emptyShaRb.ok, false);
    assert.equal(emptyShaRb.code, 'BACKUP_CHECKSUM_MISMATCH');
    fs.rmSync(badBatchDir, { recursive: true, force: true });

    // Backup belonging to a different clientId must not count as active Clash Verge backup
    const otherClientBatchDir = path.join(userDataDir, 'proxy-backups', '99999999-999998-other');
    fs.mkdirSync(otherClientBatchDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherClientBatchDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        batchId: '99999999-999998-other',
        clientId: 'mihomo-party',
        createdAt: '2099-01-01T00:00:00.000Z',
        restoredAt: null,
        files: [
          {
            fileName: 'Merge.yaml',
            originalPath: mergePath,
            existedBefore: false,
            backupFile: '',
            sha256Before: '',
            sha256After: 'abc',
          },
        ],
      }),
      'utf8'
    );
    assert.equal(realHelper.hasActiveBackup(), false, 'other clientId backups must be ignored');
    fs.rmSync(otherClientBatchDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // Non-2000::/3 short-hextet IPv6 addresses (e.g. 2::1, 200::1) must NOT be classified as public IPv6
  const shortHexNic = helperMod.analyzeNetworkInterfaces({
    WLAN: [
      { family: 'IPv6', address: '2::1', internal: false },
      { family: 'IPv6', address: '200::1', internal: false },
    ],
  });
  assert.equal(shortHexNic.hasPublicIpv6, false, '2::1 and 200::1 are outside 2000::/3');
  const routeProbeScript = helperMod.buildWindowsRouteProbeScript();
  assert.ok(
    routeProbeScript.includes('Select-Object -Last 1'),
    'Find-NetRoute script must select MSFT_NetRoute via Select-Object -Last 1'
  );

  // 5. Security isolation, Layer 0 switch & UI static source contracts
  const pkgJson = JSON.parse(fs.readFileSync(path.join(hostDir, 'package.json'), 'utf8'));
  assert.ok(pkgJson.dependencies && pkgJson.dependencies['js-yaml'], 'package.json dependencies must include js-yaml');
  const pkgLock = JSON.parse(fs.readFileSync(path.join(hostDir, 'package-lock.json'), 'utf8'));
  assert.ok(
    pkgLock.packages &&
      pkgLock.packages[''] &&
      pkgLock.packages[''].dependencies &&
      pkgLock.packages[''].dependencies['js-yaml'],
    'package-lock.json root dependencies must stay in sync with js-yaml for npm ci'
  );
  assert.notEqual(
    pkgLock.packages['node_modules/js-yaml'] && pkgLock.packages['node_modules/js-yaml'].dev,
    true,
    'node_modules/js-yaml must not be marked dev-only in package-lock.json'
  );

  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload.cjs'), 'utf8');
  const preloadViewerSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload-viewer.cjs'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const themeCss = fs.readFileSync(path.join(hostDir, 'renderer', 'theme.css'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');

  assert.ok(
    mainSrc.includes("'proxy-bypass-rules'") &&
      mainSrc.includes('fc00::/7;fe80::/10') &&
      !mainSrc.includes('<-loopback>'),
    'main.cjs must set corrected proxy-bypass-rules without <-loopback>'
  );
  for (const ch of [
    'airdesk:proxy-tun-inspect',
    'airdesk:proxy-tun-preview',
    'airdesk:proxy-tun-apply',
    'airdesk:proxy-tun-rollback',
  ]) {
    const idx = mainSrc.indexOf(`ipcMain.handle('${ch}'`);
    assert.ok(idx >= 0, `main.cjs must register ${ch}`);
    assert.ok(
      mainSrc.slice(idx, idx + 220).includes("validateIpcSender(event, 'host')"),
      `${ch} must enforce validateIpcSender(event, 'host')`
    );
  }
  for (const api of ['proxyTunInspect:', 'proxyTunPreview:', 'proxyTunApply:', 'proxyTunRollback:']) {
    assert.ok(preloadSrc.includes(api), `preload.cjs must expose ${api}`);
  }
  assert.ok(!preloadViewerSrc.includes('proxyTun'), 'preload-viewer.cjs must never expose proxyTun APIs');
  assert.ok(
    indexHtml.includes('<details id="proxyTunDetails" class="adv-drawer"') &&
      !indexHtml.includes('<details id="proxyTunDetails" class="adv-drawer" open') &&
      indexHtml.includes('id="capPillProxy"') &&
      indexHtml.includes('id="proxyTunPreviewBox"') &&
      indexHtml.includes('id="proxyTunDeepIpv6Check"'),
    'index.html must include collapsed #proxyTunDetails and required controls'
  );
  assert.ok(
    themeCss.includes('.proxy-route-strip') && themeCss.includes('.proxy-preview-box'),
    'theme.css must define .proxy-route-strip and .proxy-preview-box'
  );
  assert.ok(
    hostSrc.includes('proxyTunInspectSeq') &&
      hostSrc.includes('initProxyTunHelper()') &&
      hostSrc.includes('btnEl.dataset.origLabel') &&
      hostSrc.includes('forceRouteProbe: true') &&
      !hostSrc.includes('btnRollback.disabled = false;'),
    'host.js must wire initProxyTunHelper with race guard, safe copy timer, manual forceRouteProbe, and rollback disabled sync'
  );
}

await runV019ProxyTunHelperTests();

async function runV0191VpnAgnosticTurnAndUxTests() {
  const sdpCodec = await import('../renderer/modules/sdp-codec.mjs');
  const { createNativeHelperManager } = require('../electron/modules/native-helper.cjs');

  // 1. hasTurnServerInIceList detection
  assert.equal(sdpCodec.hasTurnServerInIceList([]), false);
  assert.equal(sdpCodec.hasTurnServerInIceList([{ urls: 'stun:stun.miwifi.com:3478' }]), false);
  assert.equal(sdpCodec.hasTurnServerInIceList([{ urls: 'turn:141.101.90.1:3478?transport=udp' }]), true);
  assert.equal(
    sdpCodec.hasTurnServerInIceList([{ urls: ['stun:a:3478', 'turns:turn.cloudflare.com:5349?transport=tcp'] }]),
    true
  );

  // 2. shouldDropIceCandidate matrix
  const fakeIpHost = 'candidate:1 1 udp 2122260223 198.18.0.1 54321 typ host';
  const fakeIpRelay = 'candidate:2 1 udp 16777215 198.18.0.1 54321 typ relay raddr 0.0.0.0 rport 0';
  const tsIpv4Host = 'candidate:3 1 udp 2122260223 100.127.63.64 51234 typ host';
  const tsIpv6Host = 'candidate:4 1 udp 2122260223 fd7a:115c:a1e0::ab12:3456 51234 typ host';
  const turnRelayCand = 'candidate:5 1 udp 16777215 141.101.90.1 40000 typ relay raddr 0.0.0.0 rport 0';
  const lanHostCand = 'candidate:6 1 udp 2122260223 192.168.1.10 51234 typ host';

  assert.equal(
    sdpCodec.shouldDropIceCandidate({ candidateStr: fakeIpHost, effectiveChannel: 'relay', hasTurnServer: true }),
    true,
    'Fake-IP 198.18.x.x host candidate must be dropped'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({ candidateStr: fakeIpRelay, effectiveChannel: 'relay', hasTurnServer: true }),
    false,
    'Non-host candidate type must not be mistakenly dropped by Fake-IP host filter'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: tsIpv4Host,
      effectiveChannel: 'relay',
      hasTurnServer: true,
      allowVirtualNet: true,
      activePeerIsOverlay: true,
    }),
    false,
    'B3-8: relay + TURN must keep Tailscale IPv4 100.64/10 host candidates to race against TURN when virtual net is allowed'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: tsIpv6Host,
      effectiveChannel: 'relay',
      hasTurnServer: true,
      allowVirtualNet: true,
    }),
    false,
    'B3-8: relay + TURN must keep Tailscale IPv6 fd7a:115c:a1e0:: host candidates when virtual net is allowed'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: tsIpv4Host,
      effectiveChannel: 'relay',
      hasTurnServer: true,
      allowVirtualNet: false,
      activePeerIsOverlay: false,
    }),
    true,
    'B3-8: relay + TURN must drop Tailscale IPv4 host candidates when virtual net is disabled'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: tsIpv4Host,
      effectiveChannel: 'lan',
      hasTurnServer: false,
      allowVirtualNet: true,
    }),
    false,
    'LAN/direct mode must preserve Tailscale candidates when virtual net is allowed'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: tsIpv4Host,
      effectiveChannel: 'relay',
      hasTurnServer: false,
      allowVirtualNet: true,
    }),
    false,
    'Relay without TURN must keep Tailscale fallback candidates when allowed'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: turnRelayCand,
      effectiveChannel: 'relay',
      hasTurnServer: true,
    }),
    false,
    'Valid TURN relay candidate must never be dropped'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: lanHostCand,
      effectiveChannel: 'relay',
      hasTurnServer: true,
    }),
    false,
    'LAN host candidate remains intact'
  );

  // 3. classifyCandidatePairPath
  assert.equal(
    sdpCodec.classifyCandidatePairPath({ candidateType: 'relay', address: '141.101.90.1' }, { candidateType: 'srflx', address: '1.2.3.4' }),
    'TURN 中继'
  );
  assert.equal(
    sdpCodec.classifyCandidatePairPath({ candidateType: 'host', address: '100.127.63.64' }, { candidateType: 'host', address: '100.64.1.2' }),
    'Tailscale/虚拟网'
  );
  assert.equal(
    sdpCodec.classifyCandidatePairPath({ candidateType: 'host', address: '192.168.1.8' }, { candidateType: 'host', address: '192.168.1.9' }),
    '直连 P2P'
  );

  // 4. native-helper.cjs skips stale prebuilt exe when .cs source is newer (win32)
  if (process.platform === 'win32') {
    const tmpHelperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-native-mtime-'));
    try {
      const fakeNativeDir = path.join(tmpHelperDir, 'native');
      const fakeUserData = path.join(tmpHelperDir, 'userdata');
      fs.mkdirSync(fakeNativeDir, { recursive: true });
      fs.mkdirSync(fakeUserData, { recursive: true });
      const prebuiltExe = path.join(fakeNativeDir, 'airdesk-win-helper.exe');
      const csSrc = path.join(fakeNativeDir, 'win-input-helper.cs');
      const csContent = '// newer cs source v0.19.1';
      fs.writeFileSync(prebuiltExe, 'old-exe');
      fs.writeFileSync(csSrc, csContent);
      const expectedHash = crypto.createHash('sha256').update(Buffer.from(csContent)).digest('hex').slice(0, 12);
      const cachedCompiledExe = path.join(fakeUserData, `airdesk-win-helper-${expectedHash}.exe`);
      fs.writeFileSync(cachedCompiledExe, 'fresh-compiled-exe');
      const oldTime = new Date(Date.now() - 60000);
      const newTime = new Date(Date.now());
      fs.utimesSync(prebuiltExe, oldTime, oldTime);
      fs.utimesSync(csSrc, newTime, newTime);

      const mockApp = { isPackaged: false, getPath: () => fakeUserData };
      const mgrStale = createNativeHelperManager({
        app: mockApp,
        appRootDir: tmpHelperDir,
      });
      assert.equal(
        mgrStale.resolveWinHelperExePath(),
        cachedCompiledExe,
        'stale prebuilt win-helper.exe older than .cs source must be skipped in favor of hash-compiled binary'
      );

      const newerExeTime = new Date(Date.now() + 60000);
      fs.utimesSync(prebuiltExe, newerExeTime, newerExeTime);
      const mgrFresh = createNativeHelperManager({
        app: mockApp,
        appRootDir: tmpHelperDir,
      });
      assert.equal(
        mgrFresh.resolveWinHelperExePath(),
        prebuiltExe,
        'fresh prebuilt win-helper.exe newer than .cs source should be reused'
      );
    } finally {
      fs.rmSync(tmpHelperDir, { recursive: true, force: true });
    }
  }

  // 5. Static UI & wiring checks for manual token fallback, ICE filtering, HUD path label, and loopback warning
  const hostDir = path.join(__dirname, '..');
  const indexHtml = fs.readFileSync(path.join(hostDir, 'renderer', 'index.html'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');
  const nativeHelperSrc = fs.readFileSync(path.join(hostDir, 'electron', 'modules', 'native-helper.cjs'), 'utf8');

  for (const id of [
    'hostManualTokenRow',
    'hostManualTokenInput',
    'btnApplyHostManualToken',
    'vManualTokenRow',
    'vManualTokenInput',
    'vBtnApplyManualToken',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html must include #${id}`);
  }
  assert.ok(
    hostSrc.includes('shouldDropIceCandidate') &&
      hostSrc.includes('resolvePreferredPublicRelayUrl') &&
      hostSrc.includes('isLoopbackRelayUrl') &&
      hostSrc.includes('hostManualTokenRow'),
    'host.js must wire shared ICE filter, Funnel public URL resolution, loopback warning, and manual token fallback'
  );
  assert.ok(
    viewerSrc.includes('shouldDropIceCandidate') &&
      viewerSrc.includes('classifyCandidatePairPath') &&
      viewerSrc.includes('latestIcePathLabel') &&
      viewerSrc.includes('vManualTokenRow'),
    'viewer.js must wire shared ICE filter, HUD active path label, and manual token fallback'
  );
  assert.ok(
    nativeHelperSrc.includes('isPrebuiltExeFresh'),
    'native-helper.cjs must guard prebuilt executables with isPrebuiltExeFresh'
  );
}

await runV0191VpnAgnosticTurnAndUxTests();

async function runV0200Milestone0MacPassthroughTests() {
  const hostDir = path.join(__dirname, '..');
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'host.js'), 'utf8');
  const protoJson = JSON.parse(
    fs.readFileSync(path.join(hostDir, '..', 'protocol', 'airdesk-protocol.v2.json'), 'utf8')
  );

  // 1. Protocol v2 contract registers macAddress on all 4 signaling messages
  assert.ok(protoJson.signaling.shared['host:approval_decision'].optionalFields.includes('macAddress'));
  assert.ok(protoJson.signaling.shared['client:approved'].optionalFields.includes('macAddress'));
  assert.ok(protoJson.signaling.relayOnly['host:token_verified'].optionalFields.includes('macAddress'));
  assert.ok(protoJson.signaling.relayOnly['host:password_verified'].optionalFields.includes('macAddress'));

  // 2. main.cjs imports pickPrimaryPhysicalMac and returns it on the 3 relay IPC handlers
  assert.ok(mainSrc.includes('pickPrimaryPhysicalMac'), 'main.cjs must import pickPrimaryPhysicalMac');
  for (const ipcName of [
    'airdesk:issue-relay-trusted-token',
    'airdesk:verify-relay-trusted-token',
    'airdesk:verify-password-challenge',
  ]) {
    const idx = mainSrc.indexOf(`ipcMain.handle('${ipcName}'`);
    assert.ok(idx > 0, `main.cjs must define ${ipcName}`);
    const slice = mainSrc.slice(idx, idx + 700);
    assert.ok(slice.includes('pickPrimaryPhysicalMac()'), `${ipcName} must attach pickPrimaryPhysicalMac()`);
  }

  // 3. host.js attaches macAddress only on approved / non-ephemeral paths
  assert.ok(hostSrc.includes('pwPayload.macAddress = verifyRes.macAddress'), 'host.js must attach macAddress on password_verified');
  assert.ok(hostSrc.includes('tokenPayload.macAddress = verifyRes.macAddress'), 'host.js must attach macAddress on token_verified');
  const approveIdx = hostSrc.indexOf("if (!isEphemeral && targetChannel === 'relay'");
  assert.ok(approveIdx > 0, 'host.js must guard relay approval with !isEphemeral');
  const approveSlice = hostSrc.slice(approveIdx, approveIdx + 650);
  assert.ok(
    approveSlice.includes('decisionPayload.macAddress = issued.macAddress'),
    'host.js must attach macAddress inside !isEphemeral && targetChannel === relay block'
  );
}

await runV0200Milestone0MacPassthroughTests();

async function runV0210PhaseD1Tests() {
  const hostDir = path.join(__dirname, '..');
  const {
    mapMouseButton,
    parseViewerDisplaySwitchHotkey,
  } = await import('../renderer/modules/viewer-protocol.mjs');
  const { createInputRouter } = require('../electron/modules/input-router.cjs');
  const {
    pickRecommendedModes,
    createDisplayModeManager,
  } = require('../electron/modules/display-mode-manager.cjs');
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');

  // 1. D1.4 Mouse side buttons (x1/x2) & horizontal wheel validation
  assert.equal(mapMouseButton(0), 'left');
  assert.equal(mapMouseButton(1), 'middle');
  assert.equal(mapMouseButton(2), 'right');
  assert.equal(mapMouseButton(3), 'x1');
  assert.equal(mapMouseButton(4), 'x2');
  assert.equal(mapMouseButton(5), null);

  const sentToHelper = [];
  const activeKeys = new Set();
  const activeBtns = new Set();
  const mockScreen = {
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    dipToScreenPoint: (p) => p,
  };
  const router = createInputRouter({
    screen: mockScreen,
    getMainWindow: () => null,
    getActiveDisplayId: () => '1',
    getAuthoritativeControl: () => true,
    getHasActiveSession: () => true,
    getPhysicalMouseSilencedUntil: () => 0,
    updateLastHeartbeat: () => {},
    sendToHelper: (m) => sentToHelper.push(m),
    releaseAllInputs: () => {},
    activePressedKeys: activeKeys,
    activePressedMouseButtons: activeBtns,
  });

  assert.equal(router.validateInputPayload({ t: 'm:btn', button: 'x1', state: 'down' }), true);
  assert.equal(router.validateInputPayload({ t: 'm:btn', button: 'x2', state: 'up' }), true);
  assert.equal(router.validateInputPayload({ t: 'm:btn', button: 'x3', state: 'down' }), false);
  assert.equal(router.validateInputPayload({ t: 'm:whl', dx: 1.5 }), true);

  router.handleValidatedInput({ t: 'm:btn', button: 'x1', state: 'down' });
  assert.ok(activeBtns.has('x1'), 'x1 must be tracked in activePressedMouseButtons');
  router.handleValidatedInput({ t: 'm:btn', button: 'x1', state: 'up' });
  assert.ok(!activeBtns.has('x1'), 'x1 must be cleared on up');
  router.handleValidatedInput({ t: 'm:whl', dx: -2.0, dy: 0 });
  assert.equal(sentToHelper.length, 3);
  assert.equal(sentToHelper[2].dx, -2.0);

  // 2. D1.3 Multi-monitor hotkey family Ctrl+Alt+Shift+0..9
  assert.deepEqual(
    parseViewerDisplaySwitchHotkey({ control: true, alt: true, shift: true, code: 'Digit1', type: 'keyDown' }),
    { targetIndex: 0, digit: 1 }
  );
  assert.deepEqual(
    parseViewerDisplaySwitchHotkey({ ctrlKey: true, altKey: true, shiftKey: true, code: 'Numpad3' }),
    { targetIndex: 2, digit: 3 }
  );
  assert.deepEqual(
    parseViewerDisplaySwitchHotkey({ control: true, alt: true, shift: true, code: 'Digit0', type: 'keyDown' }),
    { targetIndex: -1, digit: 0 }
  );
  assert.equal(
    parseViewerDisplaySwitchHotkey({ control: true, alt: true, shift: false, code: 'Digit1', type: 'keyDown' }),
    null
  );
  assert.equal(
    parseViewerDisplaySwitchHotkey({ control: true, alt: true, shift: true, meta: true, code: 'Digit1', type: 'keyDown' }),
    null
  );
  assert.equal(
    parseViewerDisplaySwitchHotkey({ control: true, alt: true, shift: true, code: 'Digit1', type: 'keyUp' }),
    null
  );

  // 3. D1.2 Dynamic Display Mode recommendation & state machine
  const modes16x9Only = [
    { width: 2560, height: 1440, refreshRate: 144 },
    { width: 1920, height: 1080, refreshRate: 60 },
  ];
  const noExact = pickRecommendedModes(modes16x9Only, 2560, 1600);
  assert.equal(noExact.exactAspectMatch, false);
  assert.equal(noExact.recommendedMode, null);
  assert.ok(noExact.fallbackNotice.length > 0, 'non-matching EDID must return honest fallbackNotice');

  const modesWith16x10 = [
    ...modes16x9Only,
    { width: 1920, height: 1200, refreshRate: 60 },
    { width: 2560, height: 1600, refreshRate: 60 },
  ];
  const exact = pickRecommendedModes(modesWith16x10, 2560, 1600);
  assert.equal(exact.exactAspectMatch, true);
  assert.deepEqual(exact.recommendedMode, { width: 2560, height: 1600, refreshRate: 60 });
  assert.equal(exact.fallbackNotice, '');

  // Fake timers & helper stub for displayModeManager
  let fakeNow = 10000;
  let nextTimerId = 1;
  const timers = new Map();
  const helperSent = [];
  const emittedStates = [];
  let sessionGate = {
    hasActiveSession: true,
    authoritativeControlEnabled: true,
    ephemeral: false,
    mediaMode: 'av',
  };
  let dmMgr;
  dmMgr = createDisplayModeManager({
    platform: 'win32',
    getSessionState: () => sessionGate,
    sendToUserHelper: (payload) => {
      helperSent.push(payload);
      if (payload.t === 'sys:display_set_mode') {
        queueMicrotask(() =>
          dmMgr.handleHelperEvent({
            event: 'display_mode_changed',
            reqId: payload.reqId,
            ok: true,
            deviceName: '\\\\.\\DISPLAY1',
            original: { width: 2560, height: 1440, refreshRate: 144 },
            mode: { width: payload.width, height: payload.height, refreshRate: payload.refreshRate || 60 },
          })
        );
      } else if (payload.t === 'sys:display_revert_mode') {
        queueMicrotask(() =>
          dmMgr.handleHelperEvent({
            event: 'display_mode_changed',
            reqId: payload.reqId,
            ok: true,
            revertedCount: 1,
          })
        );
      }
      return true;
    },
    onStateChange: (st) => emittedStates.push(st),
    confirmTimeoutMs: 15000,
    disconnectRevertMs: 20000,
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, due: fakeNow + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });

  // Ephemeral session must be blocked from changing display mode
  sessionGate.ephemeral = true;
  const ephBlocked = await dmMgr.setMode({ width: 1920, height: 1200, refreshRate: 60 });
  assert.equal(ephBlocked.ok, false);
  assert.equal(ephBlocked.error, 'ephemeral_forbidden');

  // Trusted session setMode -> pending_confirm -> 15s auto-revert
  sessionGate.ephemeral = false;
  const setRes = await dmMgr.setMode({ width: 1920, height: 1200, refreshRate: 60 });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.state.status, 'pending_confirm');
  assert.equal(setRes.state.hasModifiedMode, true);
  assert.equal(setRes.state.confirmDeadlineMs, 25000);

  // Fire 15s confirmation timeout
  fakeNow = 25001;
  for (const [id, entry] of Array.from(timers.entries())) {
    if (entry.due <= fakeNow) {
      timers.delete(id);
      entry.fn();
    }
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dmMgr.getState().status, 'reverted_timeout');
  assert.equal(dmMgr.getState().hasModifiedMode, false);

  // Set -> Confirm -> Disconnect grace cancelled on reconnect -> Emergency stop reverts immediately
  const setRes2 = await dmMgr.setMode({ width: 1920, height: 1080, refreshRate: 60 });
  assert.equal(setRes2.ok, true);
  const confRes = dmMgr.confirmMode();
  assert.equal(confRes.ok, true);
  assert.equal(confRes.state.status, 'confirmed');
  dmMgr.onTransportDisconnected();
  assert.equal(timers.size, 1, 'disconnect grace timer must be armed');
  dmMgr.onTransportReconnected();
  assert.equal(timers.size, 0, 'reconnect must cancel disconnect revert timer');
  await dmMgr.onEmergencyStop();
  assert.equal(dmMgr.getState().status, 'reverted_emergency_stop');
  assert.equal(dmMgr.getState().hasModifiedMode, false);

  // Set -> onAppQuit issues synchronous revert
  await dmMgr.setMode({ width: 1920, height: 1080, refreshRate: 60 });
  const quitReverted = dmMgr.onAppQuit();
  assert.equal(quitReverted, true);
  assert.equal(dmMgr.getState().hasModifiedMode, false);
  dmMgr.destroy();

  // 3b. v0.22.0 Multi-monitor Map isolation + confirmRemainingMs + superseded protection
  let fakeNow2 = 50000;
  let nextTimerId2 = 1;
  const timers2 = new Map();
  const helperSent2 = [];
  let dmMulti;
  dmMulti = createDisplayModeManager({
    platform: 'win32',
    getSessionState: () => ({
      hasActiveSession: true,
      authoritativeControlEnabled: true,
      ephemeral: false,
      mediaMode: 'av',
    }),
    sendToUserHelper: (payload) => {
      helperSent2.push(payload);
      if (payload.t === 'sys:display_set_mode') {
        const dev = payload.deviceName || '\\\\.\\DISPLAY1';
        queueMicrotask(() =>
          dmMulti.handleHelperEvent({
            event: 'display_mode_changed',
            reqId: payload.reqId,
            ok: true,
            deviceName: dev,
            original:
              dev === '\\\\.\\DISPLAY2'
                ? { width: 1920, height: 1080, refreshRate: 60 }
                : { width: 2560, height: 1440, refreshRate: 144 },
            mode: { width: payload.width, height: payload.height, refreshRate: payload.refreshRate || 60 },
          })
        );
      } else if (payload.t === 'sys:display_revert_mode') {
        queueMicrotask(() =>
          dmMulti.handleHelperEvent({
            event: 'display_mode_changed',
            reqId: payload.reqId,
            ok: true,
            revertedCount: payload.deviceName ? 1 : 2,
          })
        );
      }
      return true;
    },
    confirmTimeoutMs: 15000,
    disconnectRevertMs: 20000,
    now: () => fakeNow2,
    setTimer: (fn, ms) => {
      const id = nextTimerId2++;
      timers2.set(id, { fn, due: fakeNow2 + ms });
      return id;
    },
    clearTimer: (id) => timers2.delete(id),
  });

  // confirmRemainingMs tracks remaining ms and resets to 0 after confirm
  const r1 = await dmMulti.setMode({ deviceName: '\\\\.\\DISPLAY1', width: 1600, height: 900, refreshRate: 60 });
  assert.equal(r1.ok, true);
  assert.equal(r1.state.confirmRemainingMs, 15000);
  fakeNow2 = 54000;
  assert.equal(dmMulti.getState().confirmRemainingMs, 11000);
  const c1 = dmMulti.confirmMode();
  assert.equal(c1.ok, true);
  assert.equal(c1.state.confirmRemainingMs, 0);
  assert.equal(c1.state.modifiedDevices.length, 1);

  // Modify DISPLAY2 and let 15s timeout revert ONLY DISPLAY2, keeping DISPLAY1 intact
  const r2 = await dmMulti.setMode({ deviceName: '\\\\.\\DISPLAY2', width: 1280, height: 720, refreshRate: 60 });
  assert.equal(r2.ok, true);
  assert.equal(r2.state.modifiedDevices.length, 2);
  fakeNow2 = 69001;
  for (const [id, entry] of Array.from(timers2.entries())) {
    if (entry.due <= fakeNow2) {
      timers2.delete(id);
      entry.fn();
    }
  }
  await new Promise((r) => setTimeout(r, 10));
  const afterTimeoutState = dmMulti.getState();
  assert.equal(afterTimeoutState.status, 'reverted_timeout');
  assert.equal(afterTimeoutState.hasModifiedMode, true);
  assert.equal(afterTimeoutState.modifiedDevices.length, 1);
  assert.equal(afterTimeoutState.modifiedDevices[0].deviceName, '\\\\.\\DISPLAY1');
  const lastRevertPayload = helperSent2.filter((x) => x.t === 'sys:display_revert_mode').pop();
  assert.equal(lastRevertPayload.deviceName, '\\\\.\\DISPLAY2');

  // Re-modify DISPLAY2 & confirm, then onSessionClose must revert ALL with empty deviceName
  await dmMulti.setMode({ deviceName: '\\\\.\\DISPLAY2', width: 1280, height: 720, refreshRate: 60 });
  dmMulti.confirmMode();
  assert.equal(dmMulti.getState().modifiedDevices.length, 2);
  await dmMulti.onSessionClose();
  assert.equal(dmMulti.getState().hasModifiedMode, false);
  assert.equal(dmMulti.getState().modifiedDevices.length, 0);
  const closeRevertPayload = helperSent2.filter((x) => x.t === 'sys:display_revert_mode').pop();
  assert.equal(closeRevertPayload.deviceName, '');

  // Unconfirmed DISPLAY1 superseded by DISPLAY2 must auto-revert DISPLAY1 first
  await dmMulti.setMode({ deviceName: '\\\\.\\DISPLAY1', width: 1600, height: 900, refreshRate: 60 });
  await dmMulti.setMode({ deviceName: '\\\\.\\DISPLAY2', width: 1280, height: 720, refreshRate: 60 });
  const supState = dmMulti.getState();
  assert.equal(supState.modifiedDevices.length, 1);
  assert.equal(supState.modifiedDevices[0].deviceName, '\\\\.\\DISPLAY2');
  dmMulti.destroy();

  // 3c. P0/P1 red-team regressions: failed setMode must NOT cancel active 15s confirm timer,
  // and confirmMode / remote revertMode must enforce authoritativeControlEnabled.
  let fakeNow3 = 80000;
  let nextTimerId3 = 1;
  const timers3 = new Map();
  let failNextSetMode = false;
  const sessionGate3 = {
    hasActiveSession: true,
    authoritativeControlEnabled: true,
    ephemeral: false,
    mediaMode: 'av',
  };
  let dmGuard;
  dmGuard = createDisplayModeManager({
    platform: 'win32',
    getSessionState: () => sessionGate3,
    sendToUserHelper: (payload) => {
      if (payload.t === 'sys:display_set_mode') {
        if (failNextSetMode) {
          failNextSetMode = false;
          queueMicrotask(() =>
            dmGuard.handleHelperEvent({
              event: 'display_mode_changed',
              reqId: payload.reqId,
              ok: false,
              error: 'set_mode_failed',
            })
          );
          return true;
        }
        queueMicrotask(() =>
          dmGuard.handleHelperEvent({
            event: 'display_mode_changed',
            reqId: payload.reqId,
            ok: true,
            deviceName: '\\\\.\\DISPLAY1',
            original: { width: 2560, height: 1440, refreshRate: 144 },
            mode: { width: payload.width, height: payload.height, refreshRate: payload.refreshRate || 60 },
          })
        );
      } else if (payload.t === 'sys:display_revert_mode') {
        queueMicrotask(() =>
          dmGuard.handleHelperEvent({
            event: 'display_mode_changed',
            reqId: payload.reqId,
            ok: true,
            revertedCount: 1,
          })
        );
      }
      return true;
    },
    confirmTimeoutMs: 15000,
    disconnectRevertMs: 20000,
    now: () => fakeNow3,
    setTimer: (fn, ms) => {
      const id = nextTimerId3++;
      timers3.set(id, { fn, due: fakeNow3 + ms });
      return id;
    },
    clearTimer: (id) => timers3.delete(id),
  });

  const okSet = await dmGuard.setMode({ deviceName: '\\\\.\\DISPLAY1', width: 1600, height: 900, refreshRate: 60 });
  assert.equal(okSet.ok, true);
  assert.equal(timers3.size, 1);

  // Second setMode fails -> existing 15s confirm timer MUST remain armed and fire
  failNextSetMode = true;
  const badSet = await dmGuard.setMode({ deviceName: '\\\\.\\DISPLAY1', width: 1280, height: 720, refreshRate: 60 });
  assert.equal(badSet.ok, false);
  assert.equal(timers3.size, 1, 'failed setMode must NOT clear active confirm timer');
  fakeNow3 = 95001;
  for (const [id, entry] of Array.from(timers3.entries())) {
    if (entry.due <= fakeNow3) {
      timers3.delete(id);
      entry.fn();
    }
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dmGuard.getState().status, 'reverted_timeout');
  assert.equal(dmGuard.getState().hasModifiedMode, false);

  // Control revoked during pending_confirm -> confirmMode & remote revertMode must be blocked,
  // while internal onSessionClose still reverts safely
  await dmGuard.setMode({ deviceName: '\\\\.\\DISPLAY1', width: 1600, height: 900, refreshRate: 60 });
  sessionGate3.authoritativeControlEnabled = false;
  const blockedConfirm = dmGuard.confirmMode();
  assert.equal(blockedConfirm.ok, false);
  assert.equal(blockedConfirm.error, 'control_disabled');
  const blockedRemoteRevert = await dmGuard.revertMode('reverted_manual', { requireControl: true });
  assert.equal(blockedRemoteRevert.ok, false);
  assert.equal(blockedRemoteRevert.error, 'control_disabled');
  const internalCloseRevert = await dmGuard.onSessionClose();
  assert.equal(internalCloseRevert.ok, true);
  assert.equal(dmGuard.getState().hasModifiedMode, false);
  dmGuard.destroy();

  // 4. viewer-store captureSystemKeys preference persistence
  const tmpPrefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-d1-prefs-'));
  try {
    const storeA = createViewerStore({ userDataDir: tmpPrefDir });
    assert.equal(storeA.getPrefs().captureSystemKeys, true);
    storeA.updatePrefs({ captureSystemKeys: false });
    const storeB = createViewerStore({ userDataDir: tmpPrefDir });
    assert.equal(storeB.getPrefs().captureSystemKeys, false);
  } finally {
    fs.rmSync(tmpPrefDir, { recursive: true, force: true });
  }

  // 5. Security isolation & static wiring checks
  const preloadViewerSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload-viewer.cjs'), 'utf8');
  assert.ok(!preloadViewerSrc.includes('displayMode'), 'preload-viewer.cjs must NOT expose host displayMode IPCs');
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes("win.on('app-command'"), 'main.cjs must block browser-backward/forward app-command');
  assert.ok(mainSrc.includes('display_switch_hotkey'), 'main.cjs must handle Ctrl+Alt+Shift+0..9 display switch hotkey');
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(viewerSrc.includes('navigator.keyboard'), 'viewer.js must integrate navigator.keyboard.lock/unlock');
  assert.ok(viewerSrc.includes('vHudKeysPopover') && viewerSrc.includes('vHudDisplayConfirmBar'), 'viewer.js must wire HUD Keys popover and 15s confirm bar');
  const winHelperSrc = fs.readFileSync(path.join(hostDir, 'native', 'win-input-helper.cs'), 'utf8');
  assert.ok(
    winHelperSrc.includes('MOUSEEVENTF_XDOWN') &&
      winHelperSrc.includes('XBUTTON1') &&
      winHelperSrc.includes('RevertAllSavedDisplayModes'),
    'win-input-helper.cs must support XButton1/2 and finally RevertAllSavedDisplayModes'
  );
  const winSvcSrc = fs.readFileSync(path.join(hostDir, 'native', 'win-elevated-service.cs'), 'utf8');
  assert.ok(winSvcSrc.includes('MOUSEEVENTF_XDOWN') && winSvcSrc.includes('XBUTTON2'), 'win-elevated-service.cs must support XButton1/2');
  const macHelperSrc = fs.readFileSync(path.join(hostDir, 'native', 'mac-input-helper.swift'), 'utf8');
  assert.ok(macHelperSrc.includes('rawValue: 3') && macHelperSrc.includes('rawValue: 4'), 'mac-input-helper.swift must support x1/x2');
}

await runV0210PhaseD1Tests();

async function runV0210PhaseD2Tests() {
  const hostDir = path.join(__dirname, '..');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const { VALID_POWER_ACTIONS, createRemotePowerManager } = require(path.join(
    hostDir,
    'electron',
    'modules',
    'remote-power.cjs'
  ));
  const { probeRelayHosts, normalizeRelayProbeWsUrl } = await import(
    '../renderer/modules/signaling-client.mjs'
  );

  // 1. remote-power.cjs: gating, default policy, ephemeral block, sleep/restart pre-disconnect hook & full audit
  assert.deepEqual(VALID_POWER_ACTIONS, ['lock', 'sleep', 'restart']);
  const auditLogs = [];
  const callOrder = [];
  let gate = {
    hasActiveSession: true,
    authoritativeControlEnabled: true,
    ephemeral: false,
    caller: 'viewer-a',
  };
  let policy = { allowRemoteLock: true, allowRemotePower: false };

  const powerMgr = createRemotePowerManager({
    platform: 'win32',
    getSessionGate: () => gate,
    getPowerPolicy: () => policy,
    auditLogger: { log: (rec) => auditLogs.push(rec) },
    execLock: async () => {
      callOrder.push('exec:lock');
    },
    execSleep: async () => {
      callOrder.push('exec:sleep');
    },
    execRestart: async () => {
      callOrder.push('exec:restart');
    },
    onBeforeDisconnectPower: async (act) => {
      callOrder.push(`before:${act}`);
    },
    graceDelayMs: 0,
  });

  // Default policy: lock allowed, sleep/restart denied
  const lockOk = await powerMgr.execute('lock');
  assert.equal(lockOk.ok, true);
  assert.deepEqual(callOrder, ['exec:lock']);

  const sleepDenied = await powerMgr.execute('sleep');
  assert.equal(sleepDenied.ok, false);
  assert.equal(sleepDenied.errorCode, 'remote_power_disabled');

  const restartDenied = await powerMgr.execute('restart');
  assert.equal(restartDenied.ok, false);
  assert.equal(restartDenied.errorCode, 'remote_power_disabled');

  // Enable allowRemotePower -> sleep/restart invoke onBeforeDisconnectPower before exec
  policy.allowRemotePower = true;
  callOrder.length = 0;
  const sleepOk = await powerMgr.execute('sleep');
  assert.equal(sleepOk.ok, true);
  assert.deepEqual(callOrder, ['before:sleep', 'exec:sleep']);

  callOrder.length = 0;
  const restartOk = await powerMgr.execute('restart');
  assert.equal(restartOk.ok, true);
  assert.deepEqual(callOrder, ['before:restart', 'exec:restart']);

  // Ephemeral session hard-blocks all power actions even when policies enabled
  gate.ephemeral = true;
  const ephLock = await powerMgr.execute('lock');
  assert.equal(ephLock.ok, false);
  assert.equal(ephLock.errorCode, 'ephemeral_forbidden');

  // Read-only session rejects
  gate.ephemeral = false;
  gate.authoritativeControlEnabled = false;
  const roLock = await powerMgr.execute('lock');
  assert.equal(roLock.ok, false);
  assert.equal(roLock.errorCode, 'control_disabled');

  // Every attempt (allowed + denied) must be audited
  assert.equal(auditLogs.length, 7, 'every power attempt (ok and denied) must write audit log');
  assert.ok(auditLogs.every((e) => e.mode === 'power' && e.tool.startsWith('sys:power:')));

  // 2. trust-store.cjs: allowRemoteLock (default true) & allowRemotePower (default false) persistence
  const tmpTrustDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-d2-trust-'));
  try {
    const tA = createTrustStore({ userDataDir: tmpTrustDir });
    const s0 = tA.getHostSettings();
    assert.equal(s0.allowRemoteLock, true);
    assert.equal(s0.allowRemotePower, false);
    tA.updateHostSettings({ allowRemoteLock: false, allowRemotePower: true });
    const tB = createTrustStore({ userDataDir: tmpTrustDir });
    const s1 = tB.getHostSettings();
    assert.equal(s1.allowRemoteLock, false);
    assert.equal(s1.allowRemotePower, true);
  } finally {
    fs.rmSync(tmpTrustDir, { recursive: true, force: true });
  }

  // 3. viewer-store.cjs: audioVolume clamping & autoSyncClipboard default false persistence
  const tmpViewerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-d2-viewer-'));
  try {
    const vA = createViewerStore({ userDataDir: tmpViewerDir });
    assert.equal(vA.getPrefs().audioVolume, 1);
    assert.equal(vA.getPrefs().autoSyncClipboard, false);
    vA.updatePrefs({ audioVolume: -0.5, autoSyncClipboard: true });
    assert.equal(vA.getPrefs().audioVolume, 0);
    assert.equal(vA.getPrefs().autoSyncClipboard, true);
    vA.updatePrefs({ audioVolume: 1.8 });
    assert.equal(vA.getPrefs().audioVolume, 1);
    vA.updatePrefs({ audioVolume: 0.45 });
    const vB = createViewerStore({ userDataDir: tmpViewerDir });
    assert.equal(vB.getPrefs().audioVolume, 0.45);
    assert.equal(vB.getPrefs().autoSyncClipboard, true);
  } finally {
    fs.rmSync(tmpViewerDir, { recursive: true, force: true });
  }

  // 4. signaling-client.mjs: probeRelayHosts mock WS success, dedup, and timeout close
  assert.equal(normalizeRelayProbeWsUrl('https://relay.example.com'), 'wss://relay.example.com/ws/signaling');
  let sentProbePayload = null;
  let mockClosedCount = 0;
  class MockProbeWsOk {
    constructor(url) {
      this.url = url;
      setTimeout(() => {
        if (this.onopen) this.onopen();
      }, 5);
    }
    send(raw) {
      sentProbePayload = JSON.parse(raw);
      setTimeout(() => {
        if (this.onmessage) {
          this.onmessage({
            data: JSON.stringify({
              type: 'client:hosts_status',
              hosts: [
                { hostId: 'host-1', online: true, busy: false },
                { hostId: 'host-2', online: false, busy: false },
              ],
            }),
          });
        }
      }, 5);
    }
    close() {
      mockClosedCount += 1;
    }
  }
  const probeOk = await probeRelayHosts('https://relay.example.com', ['host-1', 'host-1', 'host-2'], {
    WebSocketImpl: MockProbeWsOk,
    timeoutMs: 1000,
  });
  assert.equal(probeOk.ok, true);
  assert.deepEqual(sentProbePayload, { type: 'client:probe_hosts', hostIds: ['host-1', 'host-2'] });
  assert.equal(probeOk.hosts['host-1'].online, true);
  assert.equal(probeOk.hosts['host-2'].online, false);
  assert.equal(mockClosedCount, 1, 'probeRelayHosts must close temp WebSocket after response');

  let timeoutClosed = false;
  class MockProbeWsTimeout {
    constructor() {}
    send() {}
    close() {
      timeoutClosed = true;
    }
  }
  const probeTimeout = await probeRelayHosts('wss://relay.example.com/ws/signaling', ['host-3'], {
    WebSocketImpl: MockProbeWsTimeout,
    timeoutMs: 320,
  });
  assert.equal(probeTimeout.ok, false);
  assert.equal(probeTimeout.error, 'probe_timeout');
  assert.equal(timeoutClosed, true, 'probeRelayHosts must close temp WebSocket on timeout');

  // 5. Security isolation & native --power-sleep static assertions
  const preloadViewerSrc = fs.readFileSync(path.join(hostDir, 'electron', 'preload-viewer.cjs'), 'utf8');
  assert.ok(!preloadViewerSrc.includes('remotePower'), 'preload-viewer.cjs must NOT expose remotePower IPCs');
  assert.ok(!preloadViewerSrc.includes('power-before-disconnect'), 'preload-viewer.cjs must NOT expose power-before-disconnect');
  const mainSrc = fs.readFileSync(path.join(hostDir, 'electron', 'main.cjs'), 'utf8');
  assert.ok(
    mainSrc.includes('onBeforeDisconnectPower') && mainSrc.includes('airdesk:power-before-disconnect'),
    'main.cjs must wire onBeforeDisconnectPower via Host-only airdesk:power-before-disconnect IPC'
  );
  const viewerSrc = fs.readFileSync(path.join(hostDir, 'renderer', 'viewer.js'), 'utf8');
  assert.ok(
    viewerSrc.includes('activeSessionEphemeral = Boolean(activeEndpoint && activeEndpoint.ephemeral)') &&
      viewerSrc.includes("msg.reason === 'host_sleeping'") &&
      viewerSrc.includes("msg.reason === 'host_restarting'"),
    'viewer.js must restore activeSessionEphemeral after cleanupRtc in startRtc and map host_sleeping/host_restarting'
  );
  const winHelperSrc = fs.readFileSync(path.join(hostDir, 'native', 'win-input-helper.cs'), 'utf8');
  assert.ok(
    winHelperSrc.includes('--power-sleep') && winHelperSrc.includes('SetSuspendState(false, false, false)'),
    'win-input-helper.cs must implement --power-sleep using SetSuspendState(false, false, false)'
  );
}

await runV0210PhaseD2Tests();

// 29. v0.23.0 Desktop UI Redesign static visual & HUD regression tests
function runV023DesktopUiRedesignTests() {
  const themeCss = fs.readFileSync(path.join(rootDir, 'renderer', 'theme.css'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(rootDir, 'renderer', 'index.html'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');

  // 1. Neutral Obsidian / Clean Paper palette + prefers-reduced-motion in theme.css
  assert.ok(themeCss.includes('#0D0E10'), 'theme.css must use Neutral Obsidian canvas #0D0E10');
  assert.ok(themeCss.includes('#F5F5F7'), 'theme.css must use Clean Paper canvas #F5F5F7');
  assert.ok(
    /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i.test(themeCss),
    'theme.css must include @media (prefers-reduced-motion: reduce)'
  );
  assert.ok(themeCss.includes('.setting-row'), 'theme.css must define .setting-row');
  assert.ok(themeCss.includes('.hud-more-popover'), 'theme.css must define .hud-more-popover');

  // 2. main.cjs titlebar overlay colors synchronized to #0D0E10 / #F5F5F7
  assert.ok(mainSrc.includes('#0D0E10'), 'main.cjs must sync dark titlebar/window color to #0D0E10');
  assert.ok(mainSrc.includes('#F5F5F7'), 'main.cjs must sync light titlebar color to #F5F5F7');

  // 3. index.html HUD declutter, SVG icons (no emoji chars), no stale v0.18.1
  assert.ok(indexHtml.includes('id="vHudMoreBtn"'), 'index.html must include #vHudMoreBtn');
  assert.ok(indexHtml.includes('id="vHudMorePopover"'), 'index.html must include #vHudMorePopover');
  assert.ok(indexHtml.includes('id="telemetryCard"'), 'index.html must include #telemetryCard');
  assert.ok(!indexHtml.includes('v0.18.1'), 'index.html must not contain stale v0.18.1');
  for (const ch of ['⚙', '⌨', '🔒', '🌙', '↻', '▾', '▴']) {
    assert.ok(!indexHtml.includes(ch), `index.html must not contain legacy icon character "${ch}"`);
  }

  // 4. host.js & viewer.js wiring
  assert.ok(hostSrc.includes('telemetry-idle'), 'host.js must toggle telemetry-idle on #telemetryCard');
  assert.ok(viewerSrc.includes('setMorePopoverOpen'), 'viewer.js must wire setMorePopoverOpen for #vHudMorePopover');
}

runV023DesktopUiRedesignTests();

// 30. v0.24.0 Dual-Mode (Cruise / Mach) Engine, Protocol & UI Contract Tests (Batch 1 Phase D4)
async function runV024DualModeDesktopTests() {
  const {
    ENGINE_MODES,
    normalizeEngineMode,
    clampRefreshFps,
    isEncodeBottlenecked,
    createStreamEngine,
    MACH_PRESETS,
  } = await import('../renderer/engines/engine-contract.mjs');
  const { injectVideoBitrateFmtp, sortPreferredVideoCodecs } = await import('../renderer/modules/sdp-codec.mjs');
  const { createJitterBufferGuard, JITTER_BUFFER_PROFILES } = await import(
    '../renderer/modules/jitter-buffer-guard.mjs'
  );
  const { buildViewerJoinPayload, buildViewerPolicyPayload } = await import(
    '../renderer/modules/viewer-protocol.mjs'
  );
  const { isPointInSlashDeadZone } = await import('../renderer/modules/mode-switcher-ui.mjs');

  // 1. engine-contract.mjs
  assert.equal(normalizeEngineMode('mach'), ENGINE_MODES.MACH);
  assert.equal(normalizeEngineMode('MACH'), ENGINE_MODES.CRUISE);
  assert.equal(normalizeEngineMode('cruise'), ENGINE_MODES.CRUISE);
  assert.equal(normalizeEngineMode('unknown'), ENGINE_MODES.CRUISE);
  assert.equal(normalizeEngineMode(null), ENGINE_MODES.CRUISE);

  const clampedZeroHz = clampRefreshFps(120, 0);
  assert.equal(clampedZeroHz.effectiveFps, 60, 'displayRefreshRateHz <= 0 must fall back to 60fps');
  assert.equal(clampedZeroHz.capped, true);
  const clamped144Hz = clampRefreshFps(120, 144);
  assert.equal(clamped144Hz.effectiveFps, 120);
  assert.equal(clamped144Hz.capped, false);

  assert.equal(isEncodeBottlenecked(7.5, 120), true, '7.5ms > (1000/120)*0.85 must trigger bottleneck');
  assert.equal(isEncodeBottlenecked(5.0, 120), false, '5.0ms <= (1000/120)*0.85 must not trigger bottleneck');
  assert.equal(isEncodeBottlenecked(15.0, 60), true, '15.0ms > (1000/60)*0.85 must trigger bottleneck');

  // 2. mach-engine.mjs
  assert.ok(MACH_PRESETS.mach_native_60 && MACH_PRESETS.mach_relay_capped);
  const machEngine = createStreamEngine('mach');
  assert.equal(machEngine.mode, 'mach');
  assert.equal(machEngine.allowIdleThrottle(), false, 'Mach engine must disable idle fps throttle');
  assert.equal(machEngine.getJitterProfileKind('balanced'), 'mach');
  const senderParams = machEngine.resolveSenderParams({ targetKbps: 80000, targetFps: 120 });
  assert.equal(senderParams.scaleResolutionDownBy, 1.0, 'Mach must lock scaleResolutionDownBy = 1.0');
  assert.equal(
    senderParams.degradationPreference,
    'maintain-resolution',
    'Mach must lock degradationPreference = maintain-resolution'
  );
  const uncappedEnv = machEngine.resolveBitrateEnvelope({ requestedMaxKbps: 80000 });
  assert.equal(uncappedEnv.maxKbps, 80000);
  assert.ok(
    uncappedEnv.minKbps > 0 && uncappedEnv.minKbps <= uncappedEnv.maxKbps * 0.6,
    'Mach minKbps must keep burst headroom <= 60% of maxKbps'
  );
  assert.equal(uncappedEnv.capReason, null);
  const relayCappedEnv = machEngine.resolveBitrateEnvelope({
    requestedMaxKbps: 80000,
    relayMaxBitrateKbps: 20000,
  });
  assert.equal(relayCappedEnv.maxKbps, 20000, 'Mach must strictly respect relayMaxBitrateKbps cap');
  assert.equal(relayCappedEnv.capReason, 'relay_cap');
  assert.ok(relayCappedEnv.minKbps <= relayCappedEnv.maxKbps * 0.6);

  const cruiseEngine = createStreamEngine('cruise');
  assert.equal(cruiseEngine.mode, 'cruise');
  assert.equal(cruiseEngine.allowIdleThrottle(), true);
  assert.equal(cruiseEngine.getJitterProfileKind('ultra_low'), 'ultra_low');
  machEngine.dispose();
  cruiseEngine.dispose();

  // 3. sdp-codec.mjs: injectVideoBitrateFmtp idempotent injection
  const sampleSdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 98',
    'a=rtpmap:96 H265/90000',
    'a=fmtp:96 profile-id=1;tier-flag=0',
    'a=rtpmap:98 H264/90000',
    'a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
  ].join('\r\n');
  const patched1 = injectVideoBitrateFmtp(sampleSdp, { startKbps: 20000, minKbps: 8000, maxKbps: 60000 });
  assert.ok(patched1.includes('profile-id=1'), 'injectVideoBitrateFmtp must preserve existing fmtp params');
  assert.ok(patched1.includes('profile-level-id=42e01f'), 'injectVideoBitrateFmtp must preserve H264 profile-level-id');
  assert.ok(patched1.includes('x-google-start-bitrate=20000'));
  assert.ok(patched1.includes('x-google-min-bitrate=8000'));
  assert.ok(patched1.includes('x-google-max-bitrate=60000'));
  const patched2 = injectVideoBitrateFmtp(patched1, { startKbps: 25000, minKbps: 10000, maxKbps: 80000 });
  assert.ok(patched2.includes('x-google-max-bitrate=80000'));
  assert.ok(!patched2.includes('x-google-max-bitrate=60000'), 'injectVideoBitrateFmtp must replace existing bitrate keys idempotently');

  // 4. jitter-buffer-guard.mjs: mach profile softMs: 90 without polluting legacy profiles
  assert.equal(JITTER_BUFFER_PROFILES.mach.softMs, 90);
  assert.equal(JITTER_BUFFER_PROFILES.mach.hardMs, 190);
  assert.equal(JITTER_BUFFER_PROFILES.ultra_low.baseTargetMs, 0);
  assert.equal(JITTER_BUFFER_PROFILES.balanced.baseTargetMs, 15);
  const machJbGuard = createJitterBufferGuard();
  const s1 = machJbGuard.evaluate({ latencyMode: 'mach', jbMs: 95, rxFps: 60, nowMs: 10000 });
  assert.equal(s1, null, 'single sample must not immediately drain');
  const s2 = machJbGuard.evaluate({ latencyMode: 'mach', jbMs: 105, rxFps: 60, nowMs: 12000 });
  assert.ok(s2 && s2.action === 'soft_reclamp' && s2.applyTargetMs === 0, 'mach profile must trigger soft_reclamp above 90ms');

  // 5. viewer-protocol.mjs: engineMode optional join + Mach policy
  const legacyJoin = buildViewerJoinPayload({ deviceLabel: 'LegacyPC', pinCode: '123456' });
  assert.equal('engineMode' in legacyJoin, false, 'omitting engineMode must keep legacy join payload unchanged');
  const machJoin = buildViewerJoinPayload({
    deviceLabel: 'MachPC',
    pinCode: '123456',
    engineMode: 'mach',
    clientCapabilities: { dualEngineMach: true, videoDecoders: ['hevc', 'h264'] },
  });
  assert.equal(machJoin.engineMode, 'mach');
  assert.equal(machJoin.clientCapabilities.dualEngineMach, true);

  const machPolicy = buildViewerPolicyPayload({
    engineMode: 'mach',
    fps: 120,
    maxBitrateKbps: 80000,
    startBitrateKbps: 25000,
    minBitrateKbps: 10000,
    codecPreference: 'hevc',
  });
  assert.equal(machPolicy.engineMode, 'mach');
  assert.equal(machPolicy.resolution, 'native');
  assert.equal(machPolicy.fps, 120);
  assert.equal(machPolicy.maxBitrateKbps, 80000);
  assert.equal(machPolicy.lockNativeResolution, true);

  // 6. NVENC red line: NO contentHint = 'motion' in executable code of mach-engine.mjs or host.js
  const stripJsComments = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const machEngineSrc = stripJsComments(
    fs.readFileSync(path.join(rootDir, 'renderer', 'engines', 'mach', 'mach-engine.mjs'), 'utf8')
  );
  const hostSrc = stripJsComments(fs.readFileSync(path.join(rootDir, 'renderer', 'host.js'), 'utf8'));
  assert.ok(
    !/contentHint\s*=\s*['"]motion['"]/.test(machEngineSrc),
    'mach-engine.mjs must NEVER assign contentHint = "motion" (NVENC red line)'
  );
  assert.ok(
    !/contentHint\s*=\s*['"]motion['"]/.test(hostSrc),
    'host.js must NEVER assign contentHint = "motion" (NVENC red line)'
  );

  // 7. Static UI contract assertions (index.html & theme.css)
  const indexHtml = fs.readFileSync(path.join(rootDir, 'renderer', 'index.html'), 'utf8');
  const themeCss = fs.readFileSync(path.join(rootDir, 'renderer', 'theme.css'), 'utf8');
  for (const id of [
    'engineModeHubCard',
    'btnModeCruise',
    'btnModeMach',
    'hostRemoteMachBanner',
    'vMachTrafficGuardBanner',
    'vMachHudTelemetry',
    'vMachControlStrip',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html must include #${id}`);
  }
  assert.ok(themeCss.includes('[data-engine-mode="mach"]'), 'theme.css must define [data-engine-mode="mach"]');
  assert.ok(themeCss.includes('#F97316'), 'theme.css must use Mach Dark accent #F97316');
  assert.ok(themeCss.includes('#C2410C'), 'theme.css must use Mach Light accent #C2410C');
  // Ensure --warn tokens remain untouched
  assert.ok(themeCss.includes('--warn: #EAB308') || themeCss.includes('--warn: #eab308'));

  // 8. mode-switcher-ui 56° diagonal slash dead-zone check (r = 108 matching SVG #slashClipCircle)
  assert.equal(isPointInSlashDeadZone(116, 116, 232, 6), true, 'center point lies on 56° diagonal seam');
  assert.equal(isPointInSlashDeadZone(149.7, 66, 232, 6), true, 'off-center point on 56° slash lies in dead-zone');
  assert.equal(isPointInSlashDeadZone(166, 66, 232, 6), false, 'point on legacy 45° line is now safely outside 56° seam');
  assert.equal(isPointInSlashDeadZone(50, 50, 232, 6), false, 'upper-left Cruise sector is outside seam');
  assert.equal(isPointInSlashDeadZone(180, 180, 232, 6), false, 'lower-right Mach sector is outside seam');
  assert.equal(isPointInSlashDeadZone(226, 116, 232, 6), true, 'point outside r=108 visual circle is rejected');

  // 9. Batch 1 audit fixes: multi-codec sortPreferredVideoCodecs + Mach high-Hz capture + no Cruise DOM mutation
  const sampleCodecs = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
    { mimeType: 'video/H265' },
    { mimeType: 'video/AV1' },
    { mimeType: 'video/rtx' },
  ];
  assert.equal(sortPreferredVideoCodecs(sampleCodecs, 'av1')[0].mimeType, 'video/AV1');
  assert.equal(sortPreferredVideoCodecs(sampleCodecs, 'hevc')[0].mimeType, 'video/H265');
  assert.equal(sortPreferredVideoCodecs(sampleCodecs, 'h264')[0].mimeType, 'video/H264');
  assert.equal(sortPreferredVideoCodecs(sampleCodecs, true)[0].mimeType, 'video/H265');
  assert.equal(sortPreferredVideoCodecs(sampleCodecs, false)[0].mimeType, 'video/H264');

  assert.ok(
    hostSrc.includes('function getEffectiveCaptureMaxFps()') &&
      hostSrc.includes('getCaptureMaxFps: getEffectiveCaptureMaxFps'),
    'host.js must wire mode-aware getEffectiveCaptureMaxFps into mediaCapture for 90/120fps Mach capture'
  );
  assert.ok(
    !hostSrc.includes("resolutionSelect.value = 'native'"),
    'host.js Mach policy must NOT mutate host Cruise resolutionSelect DOM value'
  );
  const viewerSrcV24 = stripJsComments(
    fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8')
  );
  assert.ok(
    viewerSrcV24.includes('sortPreferredVideoCodecs(caps.codecs, resolveViewerCodecPreference())') &&
      viewerSrcV24.includes('requestSessionEngineSwitch(ENGINE_MODES.MACH, true)'),
    'viewer.js must negotiate Mach codecPreference via resolveViewerCodecPreference and rebuild on change'
  );
}

await runV024DualModeDesktopTests();

// ============================================================================
// v0.26.0 Cruise Mode Quality (WebGL2 CAS + Static Frame Boost + Smart HEVC)
// ============================================================================
async function runV026CruiseQualityTests() {
  const casMod = await import('../renderer/engines/cruise/cas-render-pipeline.mjs');
  const sfbMod = await import('../renderer/engines/cruise/static-frame-boost.mjs');
  const codecMod = await import('../renderer/engines/cruise/codec-capability-probe.mjs');
  const { createMachEngine } = await import('../renderer/engines/mach/mach-engine.mjs');
  const { createCruiseEngine } = await import('../renderer/engines/cruise/cruise-engine.mjs');

  // 1. CAS pure helpers
  assert.equal(casMod.normalizeCasLevel('text'), 'text');
  assert.equal(casMod.normalizeCasLevel('OFF'), 'off');
  assert.equal(casMod.normalizeCasLevel('invalid', 'standard'), 'standard');
  assert.equal(casMod.getCasSharpness('off'), 0.0);
  assert.equal(casMod.getCasSharpness('standard'), 0.45);
  assert.equal(casMod.getCasSharpness('text'), 0.80);

  const containLayout = casMod.computeCasCanvasBackingSize({
    cssWidth: 1000,
    cssHeight: 800,
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'contain',
    dpr: 3.0,
  });
  assert.equal(Math.round(containLayout.cssWidth), 1000);
  assert.equal(Math.round(containLayout.cssHeight), 563);
  assert.equal(containLayout.backingWidth, 2000, 'dpr must be capped at 2.0');

  const coverLayout = casMod.computeCasCanvasBackingSize({
    cssWidth: 1000,
    cssHeight: 800,
    videoWidth: 1920,
    videoHeight: 1080,
    scaleMode: 'cover',
    dpr: 1.5,
  });
  assert.equal(Math.round(coverLayout.cssHeight), 800);
  assert.ok(coverLayout.cssWidth > 1000);

  const nativeLayout = casMod.computeCasCanvasBackingSize({
    cssWidth: 1000,
    cssHeight: 800,
    videoWidth: 1280,
    videoHeight: 720,
    scaleMode: 'native',
    dpr: 2.0,
  });
  assert.equal(nativeLayout.cssLeft, 0);
  assert.equal(nativeLayout.cssTop, 0);
  assert.equal(nativeLayout.cssWidth, 640);
  assert.equal(nativeLayout.cssHeight, 360);
  assert.equal(nativeLayout.backingWidth, 1280);
  assert.equal(nativeLayout.backingHeight, 720);

  // 2. Static frame boost state machine
  const sfb = sfbMod.createStaticFrameBoostController();
  const now0 = 100000;
  // Video playback (high txKbps, 30fps) -> must NOT enter boost
  const videoDecision = sfb.evaluate({
    nowMs: now0,
    lastRemoteInputAt: now0 - 5000,
    txKbps: 4500,
    txFps: 30,
    currentTargetKbps: 6000,
    baseMaxKbps: 12000,
    currentScaleDownBy: 1.5,
    hasActivePeer: true,
  });
  assert.equal(videoDecision.actionKind, 'none', 'must not enter static boost during full-screen video');

  // Static reading >= 4s + low motion + scaleDownBy=1.5 -> enter_boost with 15fps, 1.0x, detail
  const boostDecision = sfb.evaluate({
    nowMs: now0 + 500,
    lastRemoteInputAt: now0 - 4000,
    txKbps: 180,
    txFps: 15,
    currentTargetKbps: 4000,
    baseMaxKbps: 12000,
    currentScaleDownBy: 1.5,
    hasActivePeer: true,
  });
  assert.equal(boostDecision.actionKind, 'enter_boost');
  assert.equal(boostDecision.targetFps, 15);
  assert.equal(boostDecision.scaleDownBy, 1.0);
  assert.equal(boostDecision.contentHint, 'detail');
  assert.equal(sfb.isActive(), true);

  // Input wakeup -> immediate wake + cooldown prevents jitter re-entry
  const wakeRes = sfb.notifyInput(now0 + 1000, { currentTargetKbps: 4000, minFloorKbps: 800 });
  assert.equal(wakeRes.shouldWake, true);
  assert.equal(wakeRes.restoreScaleDownBy, 1.0);
  assert.equal(sfb.isActive(), false);
  const duringCooldown = sfb.evaluate({
    nowMs: now0 + 1500,
    lastRemoteInputAt: now0 - 5000,
    txKbps: 100,
    txFps: 10,
    currentTargetKbps: 4000,
    baseMaxKbps: 12000,
    currentScaleDownBy: 1.0,
    hasActivePeer: true,
  });
  assert.equal(duringCooldown.actionKind, 'none', 'cooldown must suppress immediate re-entry');

  // Re-enter after cooldown (>= 4000ms since lastRemoteInputAt), then exit on clientJbBloated
  const reEnter = sfb.evaluate({
    nowMs: now0 + 5500,
    lastRemoteInputAt: now0 + 1000,
    txKbps: 120,
    txFps: 15,
    currentTargetKbps: 4000,
    baseMaxKbps: 12000,
    currentScaleDownBy: 1.5,
    hasActivePeer: true,
  });
  assert.equal(reEnter.actionKind, 'enter_boost');
  const bloatExit = sfb.evaluate({
    nowMs: now0 + 6000,
    lastRemoteInputAt: now0 + 1000,
    txKbps: 120,
    txFps: 10,
    currentTargetKbps: 4000,
    baseMaxKbps: 12000,
    currentScaleDownBy: 1.0,
    clientJbBloated: true,
    hasActivePeer: true,
  });
  assert.equal(bloatExit.actionKind, 'exit_boost');
  assert.equal(bloatExit.scaleDownBy, 1.5);

  // ABR with isStaticBoostActive=true must not false step_down on 10fps low bitrate ALR
  const cruiseAbr = createAbrController();
  cruiseAbr.reset({ defaultMaxKbps: 6000, isLanLike: false });
  const abrStaticTick1 = cruiseAbr.evaluate({
    hasActivePeer: true,
    hasPc: true,
    hasVideoSender: true,
    isIdleThrottled: false,
    hostInSecureDesktop: false,
    isLanLike: false,
    captureMaxFps: 60,
    sourceWidth: 1920,
    sourceHeight: 1080,
    limitReason: 'bandwidth',
    encodeMs: 4,
    rttMs: 120,
    txFps: 10,
    txKbps: 180,
    lastClientDiag: { jbMs: 12, jbTargetMs: 40, dropped: 0, freezes: 0, jbBloated: false },
    lastClientDiagAt: 200000,
    isStaticBoostActive: true,
    nowMs: 200500,
  });
  assert.equal(abrStaticTick1, null, 'ABR must not step down during clean static_boost ALR');

  // 3. Smart HEVC AND Gate & Runtime Overload Circuit Breaker
  assert.deepEqual(
    codecMod.resolveCruiseSmartCodec({
      smartHevcEnabled: true,
      hostEncoders: { hevcHw: true, av1Hw: false, h264Hw: true },
      clientDecoders: { hevcHw: true, av1Hw: false, h264Hw: true },
    }),
    { codec: 'hevc', reason: 'dual_hw_hevc' }
  );
  assert.equal(
    codecMod.resolveCruiseSmartCodec({
      smartHevcEnabled: true,
      hostEncoders: { hevcHw: false, av1Hw: false, h264Hw: true },
      clientDecoders: { hevcHw: true, av1Hw: false, h264Hw: true },
    }).reason,
    'host_no_hevc_hw'
  );
  assert.equal(
    codecMod.resolveCruiseSmartCodec({
      smartHevcEnabled: true,
      hostEncoders: null,
      clientDecoders: { hevcHw: true, av1Hw: false, h264Hw: true },
    }).reason,
    'host_no_hevc_hw'
  );
  assert.equal(
    codecMod.resolveCruiseSmartCodec({
      smartHevcEnabled: true,
      hostEncoders: { hevcHw: true, av1Hw: false, h264Hw: true },
      clientDecoders: { hevcHw: false, av1Hw: false, h264Hw: true },
    }).reason,
    'client_no_hevc_hw'
  );
  assert.equal(
    codecMod.resolveCruiseSmartCodec({
      smartHevcEnabled: false,
      hostEncoders: { hevcHw: true, av1Hw: false, h264Hw: true },
      clientDecoders: { hevcHw: true, av1Hw: false, h264Hw: true },
    }).reason,
    'user_disabled'
  );
  assert.equal(
    codecMod.resolveCruiseSmartCodec({
      smartHevcEnabled: true,
      hostEncoders: { hevcHw: true, av1Hw: false, h264Hw: true },
      clientDecoders: { hevcHw: true, av1Hw: false, h264Hw: true },
      runtimeHevcBlocked: true,
    }).reason,
    'runtime_overload_fallback'
  );

  // Runtime overload 3-tick circuit breaker
  let st = codecMod.evaluateCruiseHevcOverload({ activeCodec: 'video/H265', powerEfficient: false, encodeMs: 12, overloadStreak: 0 });
  assert.equal(st.shouldFallbackH264, false);
  assert.equal(st.nextStreak, 1);
  st = codecMod.evaluateCruiseHevcOverload({ activeCodec: 'video/H265', powerEfficient: true, encodeMs: 32, overloadStreak: st.nextStreak });
  assert.equal(st.shouldFallbackH264, false);
  assert.equal(st.nextStreak, 2);
  st = codecMod.evaluateCruiseHevcOverload({ activeCodec: 'video/H265', powerEfficient: true, encodeMs: 35, overloadStreak: st.nextStreak });
  assert.equal(st.shouldFallbackH264, true);
  assert.equal(st.reason, 'hevc_sw_or_overload');
  const h264Guard = codecMod.evaluateCruiseHevcOverload({ activeCodec: 'video/H264', powerEfficient: false, encodeMs: 40, overloadStreak: 5 });
  assert.equal(h264Guard.shouldFallbackH264, false);
  assert.equal(h264Guard.nextStreak, 0);

  // HEVC bitrate runaway (3 consecutive ticks -> hevc_bitrate_runaway)
  let brSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 12,
    txKbps: 24000,
    targetKbps: 6000,
    overloadStreak: 0,
  });
  assert.equal(brSt.shouldFallbackH264, false);
  assert.equal(brSt.nextStreak, 1);
  brSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 13,
    txKbps: 22000,
    targetKbps: 6000,
    overloadStreak: brSt.nextStreak,
  });
  assert.equal(brSt.shouldFallbackH264, false);
  assert.equal(brSt.nextStreak, 2);
  brSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 13,
    txKbps: 21000,
    targetKbps: 6000,
    overloadStreak: brSt.nextStreak,
  });
  assert.equal(brSt.shouldFallbackH264, true);
  assert.equal(brSt.reason, 'hevc_bitrate_runaway');

  // HEVC scaleResolutionDownBy ignored (3 consecutive ticks -> hevc_bitrate_runaway, healthy tick resets)
  let scSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 12,
    txKbps: 9000,
    targetKbps: 4000,
    scaleDownBy: 1.5,
    sourceWidth: 1920,
    frameWidth: 1920,
    overloadStreak: 0,
  });
  assert.equal(scSt.nextStreak, 1);
  scSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 12,
    txKbps: 9000,
    targetKbps: 4000,
    scaleDownBy: 1.5,
    sourceWidth: 1920,
    frameWidth: 1920,
    overloadStreak: scSt.nextStreak,
  });
  assert.equal(scSt.nextStreak, 2);
  scSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 12,
    txKbps: 9000,
    targetKbps: 4000,
    scaleDownBy: 1.5,
    sourceWidth: 1920,
    frameWidth: 1920,
    overloadStreak: scSt.nextStreak,
  });
  assert.equal(scSt.shouldFallbackH264, true);
  assert.equal(scSt.reason, 'hevc_bitrate_runaway');

  // HEVC low-fps high-bitrate per-frame runaway (e.g. AMD MFT 7fps @ 10.5Mbps -> hevc_bitrate_runaway)
  let lowFpsSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 14,
    txFps: 7,
    txKbps: 10500,
    targetKbps: 2500,
    overloadStreak: 0,
  });
  assert.equal(lowFpsSt.shouldFallbackH264, false);
  assert.equal(lowFpsSt.nextStreak, 1);
  lowFpsSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 14,
    txFps: 7,
    txKbps: 10500,
    targetKbps: 2500,
    overloadStreak: lowFpsSt.nextStreak,
  });
  assert.equal(lowFpsSt.shouldFallbackH264, false);
  assert.equal(lowFpsSt.nextStreak, 2);
  lowFpsSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 14,
    txFps: 7,
    txKbps: 10500,
    targetKbps: 2500,
    overloadStreak: lowFpsSt.nextStreak,
  });
  assert.equal(lowFpsSt.shouldFallbackH264, true);
  assert.equal(lowFpsSt.reason, 'hevc_bitrate_runaway');

  // Healthy high-fps HEVC must NOT trigger false fallback
  const healthyHevcSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 11,
    txFps: 30,
    txKbps: 8000,
    targetKbps: 6000,
    overloadStreak: 2,
  });
  assert.equal(healthyHevcSt.shouldFallbackH264, false);
  assert.equal(healthyHevcSt.nextStreak, 0);

  // Idle / weak-net low-bitrate low-fps HEVC must NOT trigger false fallback
  const idleLowRateHevcSt = codecMod.evaluateCruiseHevcOverload({
    activeCodec: 'video/H265',
    powerEfficient: true,
    encodeMs: 10,
    txFps: 2,
    txKbps: 1200,
    targetKbps: 2500,
    overloadStreak: 2,
  });
  assert.equal(idleLowRateHevcSt.shouldFallbackH264, false);
  assert.equal(idleLowRateHevcSt.nextStreak, 0);

  // Zero-playout clean link: nominal inflated jbTargetMs with low real jbMs <= 30ms must NOT step_down or block ramp_up
  const abrZeroPlayout = createAbrController();
  abrZeroPlayout.reset({ defaultMaxKbps: 10000, isLanLike: true });
  abrZeroPlayout.state.currentTargetKbps = 5000;
  abrZeroPlayout.state.state = 'throttled';
  abrZeroPlayout.state.lastAdjustAtMs = 1000;
  let rampRes = null;
  for (let i = 0; i < 5; i++) {
    const tNow = 10000 + i * 2000;
    const adj = abrZeroPlayout.evaluate({
      hasActivePeer: true,
      hasPc: true,
      hasVideoSender: true,
      isIdleThrottled: false,
      hostInSecureDesktop: false,
      isLanLike: true,
      captureMaxFps: 60,
      sourceWidth: 1920,
      sourceHeight: 1080,
      limitReason: 'none',
      encodeMs: 12,
      rttMs: 5,
      txFps: 45,
      txKbps: 5000,
      lastClientDiag: { jbMs: 18, jbTargetMs: 319, jbBloated: false, dropped: 0, freezes: 0 },
      lastClientDiagAt: tNow - 200,
      nowMs: tNow,
    });
    if (adj) {
      assert.notEqual(adj.action, 'step_down', 'zero-playout clean link must not step_down on nominal jbTargetMs');
      if (adj.action === 'ramp_up') rampRes = adj;
    }
  }
  assert.ok(rampRes && rampRes.action === 'ramp_up', 'zero-playout clean link must allow ramp_up despite nominal jbTargetMs > 140');

  // 4. Redline static guard assertions
  const machEngine = createMachEngine();
  assert.equal(machEngine.hooks.renderPipeline, null, 'Mach renderPipeline must remain null');
  assert.equal(machEngine.hooks.staticFrameBoost, null, 'Mach staticFrameBoost must remain null');
  assert.equal(machEngine.allowIdleThrottle(), false);
  const cruiseEngine = createCruiseEngine();
  assert.ok(cruiseEngine.hooks.staticFrameBoost, 'Cruise engine must expose staticFrameBoost hook');

  const mainSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('PlatformHEVCDecoderSupport'), 'main.cjs must enable PlatformHEVCDecoderSupport');
  assert.ok(mainSrc.includes('WebRtcAllowH265Send'), 'main.cjs must enable WebRtcAllowH265Send');
  assert.ok(mainSrc.includes('WebRTC-Video-H26xPacketBuffer/Enabled/'), 'main.cjs must include H26xPacketBuffer fieldtrial');

  const sfbSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'engines', 'cruise', 'static-frame-boost.mjs'), 'utf8');
  assert.ok(!/contentHint\s*=\s*['"]motion['"]/.test(sfbSrc), 'static-frame-boost.mjs must never assign contentHint = motion');
  const hostSrcV26 = fs
    .readFileSync(path.join(rootDir, 'renderer', 'host.js'), 'utf8')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/contentHint\s*=\s*['"]motion['"]/.test(hostSrcV26), 'host.js must never assign contentHint = motion');

  const indexHtmlV26 = fs.readFileSync(path.join(rootDir, 'renderer', 'index.html'), 'utf8');
  for (const id of ['viewerCasCanvas', 'vHudCruiseCasSelect', 'vHudCruiseSmartHevcCheck', 'vHudCruiseCodecStatus', 'enableStaticFrameBoost']) {
    assert.ok(indexHtmlV26.includes(`id="${id}"`), `index.html must include #${id}`);
  }
  const themeCssV26 = fs.readFileSync(path.join(rootDir, 'renderer', 'theme.css'), 'utf8');
  assert.ok(themeCssV26.includes('opacity: 0.001'), 'theme.css must use opacity: 0.001 for #viewerVideo.is-cas-backing');

  // 5. v0.26.1 Cruise sweetspot tuning assertions (#vHudBitrateSelect completeness + relay/overlay/JB profiles)
  assert.ok(indexHtmlV26.includes('<option value="12000">12 Mbps</option>'), '#vHudBitrateSelect must include 12000');
  assert.ok(indexHtmlV26.includes('<option value="24000">24 Mbps</option>'), '#vHudBitrateSelect must include 24000');
  assert.deepEqual(
    computeTieredVideoBitrates({ isRelay: true, lanNoStun: false, activePeerIsOverlay: false, fps: 60, resolution: '1080p' }),
    { minKbps: 1000, startKbps: 4000, maxKbps: 12000 }
  );
  assert.deepEqual(
    computeTieredVideoBitrates({ isRelay: false, lanNoStun: false, activePeerIsOverlay: true, fps: 60, resolution: '1080p' }),
    { minKbps: 1200, startKbps: 6000, maxKbps: 18000 }
  );
  assert.equal(getJitterBufferProfile('wan_low').softMs, 105);
  assert.equal(getJitterBufferProfile('balanced').softMs, 130);
  assert.equal(getJitterBufferProfile('sharp_text').softMs, 260);
  assert.equal(getJitterBufferProfile('mach').softMs, 90, 'Mach JB profile must remain untouched');
  const cruiseRelayCapEnv = cruiseEngine.resolveBitrateEnvelope({
    isRelay: true,
    activeSignalingChannel: 'relay',
    signalingMode: 'remote',
    requestedMaxKbps: 12000,
    relayMaxBitrateKbps: 6000,
  });
  assert.equal(cruiseRelayCapEnv.maxKbps, 6000, 'Cruise relay policy must obey RELAY_MAX_BITRATE_KBPS hard cap');
  assert.equal(cruiseRelayCapEnv.capReason, 'relay_cap');
  assert.ok(
    hostSrcV26.includes('activeSessionEngine.resolveBitrateEnvelope({') &&
      hostSrcV26.includes('activeSessionCapReason = env.capReason || null;'),
    'host.js Cruise path must route through resolveBitrateEnvelope and report relay_cap'
  );
}

await runV026CruiseQualityTests();

async function runV027TabletAndMacOsTests() {
  const keyRemap = await import('../renderer/modules/key-remap.mjs');

  // 1. Cross-platform Cmd <-> Ctrl remapper full matrix
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'auto', clientPlatform: 'win32', hostPlatform: 'darwin' }), true);
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'auto', clientPlatform: 'darwin', hostPlatform: 'win32' }), true);
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'auto', clientPlatform: 'darwin', hostPlatform: 'darwin' }), false);
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'auto', clientPlatform: 'win32', hostPlatform: 'win32' }), false);
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'auto', clientPlatform: 'win32', hostPlatform: '' }), false);
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'off', clientPlatform: 'win32', hostPlatform: 'darwin' }), false);
  assert.equal(keyRemap.shouldSwapCmdCtrl({ mode: 'swap_cmd_ctrl', clientPlatform: 'win32', hostPlatform: 'win32' }), true);

  assert.equal(keyRemap.remapKeyCode('ControlLeft', { swapCmdCtrl: true }), 'MetaLeft');
  assert.equal(keyRemap.remapKeyCode('ControlRight', { swapCmdCtrl: true }), 'MetaRight');
  assert.equal(keyRemap.remapKeyCode('MetaLeft', { swapCmdCtrl: true }), 'ControlLeft');
  assert.equal(keyRemap.remapKeyCode('MetaRight', { swapCmdCtrl: true }), 'ControlRight');
  assert.equal(keyRemap.remapKeyCode('KeyC', { swapCmdCtrl: true }), 'KeyC');
  assert.equal(keyRemap.remapKeyCode('ControlLeft', { swapCmdCtrl: false }), 'ControlLeft');

  // 2. mac-input-helper.swift independent left/right modifier codes, bounds clamping, raw delta & permission check
  const swiftSrc = fs.readFileSync(path.join(rootDir, 'native', 'mac-input-helper.swift'), 'utf8');
  assert.ok(swiftSrc.includes('case "MetaRight": return 54'), 'mac-input-helper must distinguish MetaRight (54)');
  assert.ok(swiftSrc.includes('case "MetaLeft": return 55'), 'mac-input-helper must distinguish MetaLeft (55)');
  assert.ok(swiftSrc.includes('case "ShiftRight": return 60'), 'mac-input-helper must distinguish ShiftRight (60)');
  assert.ok(swiftSrc.includes('case "AltRight": return 61'), 'mac-input-helper must distinguish AltRight (61)');
  assert.ok(swiftSrc.includes('case "ControlRight": return 62'), 'mac-input-helper must distinguish ControlRight (62)');
  assert.ok(swiftSrc.includes('computeModifierFlags(from: activeKeyCodes)'), 'mac-input-helper must derive CGEventFlags dynamically');
  assert.ok(swiftSrc.includes('clampToActiveDisplays'), 'mac-input-helper must clamp m:rel inside active display bounds');
  assert.ok(swiftSrc.includes('.mouseEventDeltaX') && swiftSrc.includes('.mouseEventDeltaY'), 'mac-input-helper must populate raw mouse delta fields');
  assert.ok(swiftSrc.includes('case "sys:check_permission":'), 'mac-input-helper must support live sys:check_permission');

  // 3. macOS main.cjs, preload.cjs, media-capture.mjs, index.html, theme.css & package.json contracts
  const mainSrc = fs.readFileSync(path.join(rootDir, 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes("titleBarStyle: 'hiddenInset'"), 'main.cjs must enable hiddenInset on darwin');
  assert.ok(mainSrc.includes('nativeTheme.themeSource = normalized'), 'main.cjs must sync nativeTheme.themeSource');
  assert.ok(mainSrc.includes("ipcMain.handle('airdesk:get-mac-permissions'"), 'main.cjs must expose airdesk:get-mac-permissions');
  assert.ok(mainSrc.includes("ipcMain.handle('airdesk:open-mac-privacy-settings'"), 'main.cjs must expose airdesk:open-mac-privacy-settings');
  assert.ok(mainSrc.includes("ipcMain.handle('airdesk:restart-input-helper'"), 'main.cjs must expose airdesk:restart-input-helper');
  assert.ok(mainSrc.includes('setDisplayMediaRequestHandler'), 'main.cjs must register setDisplayMediaRequestHandler on darwin');

  const mediaCapSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'modules', 'media-capture.mjs'), 'utf8');
  assert.ok(mediaCapSrc.includes("at.readyState === 'live'"), 'media-capture.mjs must reject ended macOS audio tracks');

  const indexHtml = fs.readFileSync(path.join(rootDir, 'renderer', 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('id="macPermissionCard"'), 'index.html must include #macPermissionCard');
  assert.ok(indexHtml.includes('id="vHudKeyRemapSelect"'), 'index.html must include #vHudKeyRemapSelect');
  assert.ok(indexHtml.includes('image-rendering="pixelated"'), 'index.html #imgModeChulan must declare image-rendering="pixelated"');

  const themeCss = fs.readFileSync(path.join(rootDir, 'renderer', 'theme.css'), 'utf8');
  assert.ok(themeCss.includes('body[data-platform="darwin"] .sidebar-brand'), 'theme.css must reserve traffic-light top padding on darwin');

  const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkgJson.build.mac.hardenedRuntime, false, 'package.json build.mac must disable hardenedRuntime for ad-hoc arm64 dmg');
  assert.ok(pkgJson.build.mac.extendInfo.NSAudioCaptureUsageDescription, 'package.json build.mac must include NSAudioCaptureUsageDescription');
}

await runV027TabletAndMacOsTests();

async function runV028MachPacketAndNegotiatorTests() {
  const pktMod = await import('../renderer/engines/mach/mach-packet.mjs');
  const negMod = await import('../renderer/engines/mach/mach-negotiator.mjs');

  // 1. AMF1 multi-fragment roundtrip + out-of-order reassembly
  const payload = new Uint8Array(35000);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
  const flags = pktMod.encodeAmf1Flags({
    keyframe: true,
    hasConfig: true,
    chroma444: true,
    bitDepth10: false,
    codec: 'hevc',
  });
  const chunks = pktMod.fragmentMachFrame(payload, {
    frameId: 42,
    ptsUs: 123456789,
    width: 2560,
    height: 1440,
    flags,
    maxPayloadBytes: pktMod.computeSafeMaxPayloadBytes(16384),
  });
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0][0], 0x41);
  assert.equal(chunks[0][1], 0x4d);

  let now = 1000;
  const pliEvents = [];
  let stormCount = 0;
  const reassembler = pktMod.createMachFrameReassembler({
    nowFn: () => now,
    onRequestPli: (e) => pliEvents.push(e.reason),
    onPliStorm: () => {
      stormCount += 1;
    },
  });
  assert.equal(reassembler.pushPacket(chunks[2]), null);
  assert.equal(reassembler.pushPacket(chunks[0]), null);
  const frame = reassembler.pushPacket(chunks[1]);
  assert.ok(frame);
  assert.equal(frame.frameId, 42);
  assert.equal(frame.keyframe, true);
  assert.equal(frame.chroma444, true);
  assert.equal(frame.codec, 'hevc');
  assert.equal(frame.width, 2560);
  assert.equal(frame.height, 1440);
  assert.deepEqual(frame.data, payload);

  // 2. Frame gap triggers PLI & PLI storm trips after 6 PLIs within 10s
  for (let n = 0; n < 6; n++) {
    now += 300;
    const gapDelta = pktMod.fragmentMachFrame(new Uint8Array([0, 0, 0, 1, 0x02]), {
      frameId: 50 + n * 2,
      ptsUs: 200000 + n * 16000,
      width: 2560,
      height: 1440,
      flags: pktMod.encodeAmf1Flags({ keyframe: false, codec: 'hevc' }),
    });
    // First re-arm with a keyframe so delta isn't skipped by awaitingKeyframe
    const keyPkt = pktMod.fragmentMachFrame(new Uint8Array([0, 0, 0, 1, 0x26]), {
      frameId: 48 + n * 2,
      ptsUs: 199000 + n * 16000,
      width: 2560,
      height: 1440,
      flags: pktMod.encodeAmf1Flags({ keyframe: true, codec: 'hevc' }),
    });
    assert.ok(reassembler.pushPacket(keyPkt[0]));
    assert.equal(reassembler.pushPacket(gapDelta[0]), null);
  }
  assert.ok(pliEvents.length >= 6);
  assert.ok(stormCount >= 1);

  // 3. Negotiator priority & fallback matrix
  const host444 = {
    supported: true,
    vendor: 'nvidia',
    captureApis: ['dxgi_dd', 'wgc'],
    hevc444: true,
    hevc10: true,
    hevc420: true,
    h264420: true,
    maxFps: 120,
  };
  const desktop444 = { supported: true, hevc444: true, hevc10: true, hevc420: true, h264420: true };
  const android420 = { supported: true, hevc444: false, hevc10: true, hevc420: true, h264420: true };

  const resDesktop = negMod.negotiateMachPipeline({ hostCaps: host444, clientCaps: desktop444, hostPlatform: 'win32' });
  assert.equal(resDesktop.accepted, true);
  assert.equal(resDesktop.codec, 'hevc');
  assert.equal(resDesktop.chroma, '444');
  assert.equal(resDesktop.bitDepth, 10);
  assert.equal(negMod.formatMachPipelineBadge(resDesktop), 'Mach Native (4:4:4 · 10-bit)');

  const resAndroid = negMod.negotiateMachPipeline({ hostCaps: host444, clientCaps: android420, hostPlatform: 'win32' });
  assert.equal(resAndroid.accepted, true);
  assert.equal(resAndroid.chroma, '420');
  assert.equal(resAndroid.bitDepth, 10);

  const resMacHost = negMod.negotiateMachPipeline({ hostCaps: host444, clientCaps: desktop444, hostPlatform: 'darwin' });
  assert.equal(resMacHost.accepted, false);
  assert.equal(resMacHost.fallbackReason, 'host_non_windows');

  const resLowRelay = negMod.negotiateMachPipeline({
    hostCaps: host444,
    clientCaps: desktop444,
    hostPlatform: 'win32',
    routeIsRelay: true,
    relayMaxBitrateKbps: 6000,
  });
  assert.equal(resLowRelay.accepted, false);
  assert.equal(resLowRelay.fallbackReason, 'relay_cap_too_low');
}

await runV028MachPacketAndNegotiatorTests();

async function runV028MachNativeManagerTests() {
  const { createMachNativeManager } = require('../electron/modules/mach-native-manager.cjs');
  const { createMachHostPipeline } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  const pktMod = await import('../renderer/engines/mach/mach-packet.mjs');

  // 1. Graceful fallback when sidecar binary is missing
  const missingMgr = createMachNativeManager({
    platform: 'win32',
    binaryPathOverride: path.join(rootDir, 'native', '__nonexistent_mach_sidecar__.exe'),
  });
  const probeMissing = await missingMgr.probeCapabilities({ force: true });
  assert.equal(probeMissing.supported, false);
  assert.equal(probeMissing.reason, 'sidecar_binary_missing');

  // 2. Host pipeline backpressure: drops delta > 512KB, steps down bitrate > 1.5MB, forwards IDR
  const sentBufs = [];
  let fakeBuffered = 0;
  let steppedBitrate = null;
  let idrCount = 0;
  const fakeDc = {
    readyState: 'open',
    get bufferedAmount() {
      return fakeBuffered;
    },
    send(buf) {
      sentBufs.push(buf);
    },
  };
  const pipe = createMachHostPipeline({
    getDataChannel: () => fakeDc,
    getSctpMaxMessageSize: () => 16384,
    onRequestIdr: () => {
      idrCount += 1;
    },
    onReconfigureBitrate: (kbps) => {
      steppedBitrate = kbps;
    },
  });
  pipe.configure({ bitrateKbps: 50000, minKbps: 8000 });

  const makeSidecarFrame = (keyframe, payloadSize) => {
    const flags = pktMod.encodeAmf1Flags({ keyframe, hasConfig: keyframe, chroma444: true, codec: 'hevc' });
    const raw = new Uint8Array(24 + payloadSize);
    raw[0] = 0x41;
    raw[1] = 0x4d;
    raw[2] = 0x01;
    raw[3] = flags;
    const view = new DataView(raw.buffer);
    view.setBigUint64(12, 10000n, true);
    view.setUint16(20, 1920, true);
    view.setUint16(22, 1080, true);
    return raw;
  };

  const okRes = pipe.handleSidecarFrame(makeSidecarFrame(true, 1000));
  assert.equal(okRes.sent, true);
  assert.equal(sentBufs.length, 1);

  fakeBuffered = 1600 * 1024;
  const dropDelta = pipe.handleSidecarFrame(makeSidecarFrame(false, 1000));
  assert.equal(dropDelta.sent, false);
  assert.equal(dropDelta.reason, 'backpressure_drop_delta');
  assert.equal(steppedBitrate, 40000);

  fakeBuffered = 0;
  const afterDrain = pipe.handleSidecarFrame(makeSidecarFrame(true, 1000));
  assert.equal(afterDrain.sent, true);
  assert.ok(idrCount >= 1);

  // 3. Static security guard: preload-viewer.cjs must NOT expose machNative*
  const preloadViewerSrc = fs.readFileSync(path.join(rootDir, 'electron', 'preload-viewer.cjs'), 'utf8');
  assert.ok(!preloadViewerSrc.includes('machNative'), 'preload-viewer.cjs must never expose Host machNative IPC');
}

await runV028MachNativeManagerTests();

async function runV028ViewerWebCodecsTests() {
  const { probeClientMachWebCodecsCaps } = await import('../renderer/engines/mach/mach-capability-probe.mjs');
  const { createMachWebCodecsDecoder } = await import('../renderer/engines/mach/mach-webcodecs-decoder.mjs');

  // 1. Capability probe with mock VideoDecoder
  const mockCaps = await probeClientMachWebCodecsCaps({
    VideoDecoderCtor: {
      async isConfigSupported(cfg) {
        return { supported: cfg.codec.startsWith('hev1.4.10') || cfg.codec.startsWith('avc1.64') };
      },
    },
  });
  assert.equal(mockCaps.supported, true);
  assert.equal(mockCaps.hevc444, true);
  assert.equal(mockCaps.hevc10, true);
  assert.equal(mockCaps.h264420, true);

  // 2. WebCodecs decoder keyframe gating, canvas draw & VideoFrame.close() 100% guarantee
  let closedCount = 0;
  let drawCount = 0;
  let firstFrameCalled = false;
  let pliReason = '';
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage() {
          drawCount += 1;
        },
      };
    },
  };
  class MockEncodedVideoChunk {
    constructor(init) {
      this.chunkType = init.type;
      this.timestamp = init.timestamp;
      this.data = init.data;
    }
  }
  class MockVideoDecoder {
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
    }
    configure(cfg) {
      this.cfg = cfg;
      this.state = 'configured';
    }
    decode(chunk) {
      this._output({
        displayWidth: 2560,
        displayHeight: 1440,
        close() {
          closedCount += 1;
        },
      });
    }
    reset() {
      this.state = 'unconfigured';
    }
    close() {
      this.state = 'closed';
    }
  }

  const dec = createMachWebCodecsDecoder({
    canvas: fakeCanvas,
    VideoDecoderCtor: MockVideoDecoder,
    EncodedVideoChunkCtor: MockEncodedVideoChunk,
    onFirstFrame: () => {
      firstFrameCalled = true;
    },
    onRequestPli: (r) => {
      pliReason = r;
    },
  });
  assert.equal(dec.configure({ codec: 'hevc', chroma: '444', bitDepth: 8, width: 2560, height: 1440 }), true);
  // Delta before first keyframe must be ignored
  assert.equal(dec.decodeFrame({ keyframe: false, ptsUs: 1000, data: new Uint8Array([1, 2]) }), false);
  // Keyframe decodes & closes VideoFrame
  assert.equal(dec.decodeFrame({ keyframe: true, ptsUs: 2000, data: new Uint8Array([0, 0, 0, 1]) }), true);
  assert.equal(firstFrameCalled, true);
  assert.equal(drawCount, 1);
  assert.equal(closedCount, 1);
  assert.equal(fakeCanvas.width, 2560);
  dec.close();

  // Phase 1 lifecycle & safety regression guards
  const hostRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const viewerSrc = fs.readFileSync(path.join(hostRoot, 'renderer', 'viewer.js'), 'utf8');
  const cleanupIdx = viewerSrc.indexOf('async function cleanupRtc()');
  assert.ok(cleanupIdx > 0, 'cleanupRtc() must exist in viewer.js');
  const cleanupSlice = viewerSrc.slice(cleanupIdx, cleanupIdx + 800);
  assert.ok(
    cleanupSlice.includes("deactivateMachNativePipeline('rtc_cleanup', false)"),
    'cleanupRtc() must deactivate Mach Native pipeline to avoid canvas/decoder leak'
  );
  assert.ok(cleanupSlice.includes('machVideoDc.close()'), 'cleanupRtc() must close machVideoDc');
  assert.ok(
    viewerSrc.includes('const hasVideo = hasActiveVideoFrame();') &&
      viewerSrc.includes("activeMediaMode !== 'data_only' && !hasActiveVideoFrame()"),
    'viewer.js must use hasActiveVideoFrame() for fallback snapshot and ICE diagnostics'
  );

  const mainSrc = fs.readFileSync(path.join(hostRoot, 'electron', 'main.cjs'), 'utf8');
  const emergencyIdx = mainSrc.indexOf('function triggerEmergencyStop(reason)');
  assert.ok(
    mainSrc.slice(emergencyIdx, emergencyIdx + 400).includes('machNativeManager.stopSession'),
    'triggerEmergencyStop must stop Mach Native sidecar'
  );
  const sessionActiveIdx = mainSrc.indexOf("ipcMain.handle('airdesk:set-session-active'");
  const sessionActiveSlice = mainSrc.slice(sessionActiveIdx, sessionActiveIdx + 2400);
  assert.ok(
    sessionActiveSlice.includes("machNativeManager.stopSession('session_inactive')") &&
      sessionActiveSlice.includes("machNativeManager.stopSession('session_data_only')"),
    'airdesk:set-session-active must stop Mach Native sidecar on inactive or data_only'
  );

  const hostSrc = fs.readFileSync(path.join(hostRoot, 'renderer', 'host.js'), 'utf8');
  assert.ok(
    hostSrc.includes('pauseWebRtcVideoForMachNative()') &&
      hostSrc.includes('resumeWebRtcVideoAfterMachFallback()'),
    'host.js must pause Chromium WebRTC video on Mach Native start and restore on fallback'
  );
}

await runV028ViewerWebCodecsTests();

async function runTrafficMeterAndStoreTests() {
  const {
    formatTrafficBytes,
    formatTrafficRate,
    formatTrafficDuration,
    createTrafficMeter,
  } = await import('../renderer/modules/traffic-meter.mjs');

  assert.equal(formatTrafficBytes(0), '0 B');
  assert.equal(formatTrafficBytes(512), '512 B');
  assert.equal(formatTrafficBytes(1536), '1.5 KB');
  assert.equal(formatTrafficBytes(1024 * 1024 * 12.5), '12.50 MB');
  assert.equal(formatTrafficBytes(1024 * 1024 * 1024 * 1.25), '1.25 GB');

  assert.equal(formatTrafficRate(0), '0 B/s');
  assert.equal(formatTrafficRate(2048), '2.0 KB/s');
  assert.equal(formatTrafficRate(2.5 * 1024 * 1024), '2.50 MB/s');

  assert.equal(formatTrafficDuration(45000), '45秒');
  assert.equal(formatTrafficDuration(125000), '2分5秒');
  assert.equal(formatTrafficDuration(3665000), '1小时1分');

  // Monotonic accumulation across segment banking & counter drops (ICE restart / Cruise<->Mach switch)
  let fakeNow = 1000;
  const meter = createTrafficMeter({ nowFn: () => fakeNow });
  meter.startSession({ hostLabel: 'DeskPC', engineMode: 'cruise', route: 'lan' });
  fakeNow = 2000;
  let snap = meter.updateCounters(10000, 2000);
  assert.equal(snap.rxBytes, 10000);
  assert.equal(snap.txBytes, 2000);
  assert.equal(snap.totalBytes, 12000);

  fakeNow = 4000;
  snap = meter.updateCounters(30000, 6000);
  assert.equal(snap.rxBytes, 30000);
  assert.equal(snap.txBytes, 6000);
  assert.equal(snap.rxBytesPerSec, 10000);
  assert.equal(snap.txBytesPerSec, 2000);

  // Explicit commitSegment (e.g. Cruise -> Mach rebuild)
  meter.commitSegment();
  meter.updateMeta({ engineMode: 'mach', route: 'tailscale' });
  fakeNow = 5000;
  snap = meter.updateCounters(5000, 1000);
  assert.equal(snap.rxBytes, 35000, 'rxBytes must keep prior banked segment');
  assert.equal(snap.txBytes, 7000, 'txBytes must keep prior banked segment');

  // Implicit counter drop (ICE restart without commitSegment) -> banks previous segment and resets rate
  fakeNow = 6000;
  snap = meter.updateCounters(2000, 500);
  assert.equal(snap.rxBytes, 37000, 'implicit drop must bank previous segment');
  assert.equal(snap.txBytes, 7500);
  assert.equal(snap.rxBytesPerSec, 0, 'rate must reset to 0 on counter drop');
  assert.equal(snap.txBytesPerSec, 0);

  // Multi-candidate-pair jitter (pair-A -> pair-B -> pair-A) must NOT double-count pair-A
  meter.commitSegment();
  fakeNow = 7000;
  snap = meter.updateCounters(100000, 10000, 'pair-A');
  assert.equal(snap.rxBytes, 137000);
  fakeNow = 8000;
  snap = meter.updateCounters(1000, 100, 'pair-B');
  assert.equal(snap.rxBytes, 138000);
  fakeNow = 9000;
  snap = meter.updateCounters(105000, 11000, 'pair-A');
  assert.equal(snap.rxBytes, 143000, 'returning to pair-A must only add delta (+5000), never double-count');
  assert.equal(snap.txBytes, 18600);

  fakeNow = 11000;
  const summary = meter.finishSession();
  assert.ok(summary);
  assert.equal(summary.hostLabel, 'DeskPC');
  assert.equal(summary.engineMode, 'mach');
  assert.equal(summary.route, 'tailscale');
  assert.equal(summary.rxBytes, 143000);
  assert.equal(summary.txBytes, 18600);
  assert.equal(summary.startedAtMs, 1000);
  assert.equal(summary.endedAtMs, 11000);

  // Guard: theme.css must never reference undefined --bg-surface / --bg-subtle tokens
  const themeCssSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'theme.css'), 'utf8');
  assert.ok(!themeCssSrc.includes('var(--bg-surface)'), 'theme.css must use --surface-1 instead of undefined --bg-surface');
  assert.ok(!themeCssSrc.includes('var(--bg-subtle)'), 'theme.css must use --surface-2 instead of undefined --bg-subtle');

  // Guard: Mach Native startup race & JitterBuffer low-latency fixes
  const viewerSrcLatency = fs.readFileSync(path.join(rootDir, 'renderer', 'viewer.js'), 'utf8');
  const hostSrcLatency = fs.readFileSync(path.join(rootDir, 'renderer', 'host.js'), 'utf8');
  assert.ok(viewerSrcLatency.includes('clientMachWebCodecsCapsPromise'), 'viewer.js must await clientMachWebCodecsCapsPromise before mach:hello');
  assert.ok(viewerSrcLatency.includes("reason: 'mach_config_ready'"), 'viewer.js must request IDR immediately after mach:config configure');
  assert.ok(viewerSrcLatency.includes('postConnectJbDrained'), 'viewer.js must include one-shot post-connect jitter buffer drain');
  assert.ok(
    viewerSrcLatency.includes('const baseMs = activeEngineMode === ENGINE_MODES.MACH ? 0 :'),
    'applyReceiverLatencyHint must force 0ms in Mach mode'
  );
  assert.ok(hostSrcLatency.includes("machHostPipeline.handlePli('mach_dc_open')"), 'host.js must trigger IDR when machVideoDc opens');

  // Guard: startRtc() must never shadow module-level rtcStartedAtMs (prevents TDZ ReferenceError)
  const startRtcIdx = viewerSrcLatency.indexOf('async function startRtc(');
  const startRtcEnd = viewerSrcLatency.indexOf('function scheduleSilentWsReconnect(');
  assert.ok(startRtcIdx > 0 && startRtcEnd > startRtcIdx);
  const startRtcBody = viewerSrcLatency.slice(startRtcIdx, startRtcEnd);
  assert.ok(
    !/\b(const|let|var)\s+rtcStartedAtMs\b/.test(startRtcBody),
    'startRtc() must not redeclare rtcStartedAtMs'
  );

  // Guard: pc_cleanup & ensureLocalCaptureReady must restore track.enabled = true
  const mediaCapSrc = fs.readFileSync(path.join(rootDir, 'renderer', 'modules', 'media-capture.mjs'), 'utf8');
  assert.ok(mediaCapSrc.includes('existingTrack.enabled = true;'), 'ensureLocalCaptureReady must unmute reused track');
  const stopMachIdx = hostSrcLatency.indexOf('function stopMachNativeSession(');
  assert.ok(
    hostSrcLatency.slice(stopMachIdx, stopMachIdx + 1200).includes('track.enabled = true;'),
    'stopMachNativeSession pc_cleanup must restore track.enabled = true'
  );

  // Behavioral test: MachFrameReassembler keyframe WAN slow-start (126ms) + zombie-slot prevention
  const {
    createMachFrameReassembler,
    fragmentMachFrame,
    encodeAmf1Flags,
  } = await import('../renderer/engines/mach/mach-packet.mjs');
  let machClock = 1000;
  let machPliCount = 0;
  const machFrames = [];
  const reasm = createMachFrameReassembler({
    nowFn: () => machClock,
    onFrame: (f) => machFrames.push(f),
    onRequestPli: () => {
      machPliCount += 1;
    },
  });
  const keyPayload = new Uint8Array(160 * 1024);
  keyPayload.fill(0xab);
  const keyFlags = encodeAmf1Flags({ keyframe: true, hasConfig: true, codec: 'hevc' });
  const keyPkts = fragmentMachFrame(keyPayload, {
    frameId: 1,
    ptsUs: 1000,
    width: 2560,
    height: 1600,
    flags: keyFlags,
    maxPayloadBytes: 16000,
  });
  assert.ok(keyPkts.length >= 10);
  for (let i = 0; i < keyPkts.length; i += 1) {
    machClock = 1000 + i * 14; // 10+ fragments spread across ~126-140ms (42ms RTT slow start)
    reasm.pushPacket(keyPkts[i]);
  }
  assert.equal(machFrames.length, 1, 'WAN keyframe spread over ~140ms must reassemble cleanly');
  assert.equal(machPliCount, 0, 'WAN keyframe under keyframeTimeoutMs must not trigger false PLI');

  // Expired frame late fragment must NOT resurrect a zombie slot
  const stalePkts = fragmentMachFrame(keyPayload, {
    frameId: 2,
    ptsUs: 2000,
    width: 2560,
    height: 1600,
    flags: keyFlags,
    maxPayloadBytes: 16000,
  });
  machClock = 2000;
  reasm.pushPacket(stalePkts[0]);
  machClock = 2600; // > 450ms keyframeTimeoutMs -> frameId 2 pruned & marked expired
  reasm.pushPacket(stalePkts[1]);
  assert.equal(reasm.getStats().pendingSlots, 0, 'late fragment of expired frameId must not resurrect zombie slot');

  // Behavioral test: machHostPipeline must NOT send delta frames after a backpressure drop until an IDR arrives
  const { createMachHostPipeline } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  const fakeDc = { readyState: 'open', bufferedAmount: 600 * 1024, sent: [], send(b) { this.sent.push(b); } };
  let hostPliReason = '';
  const hp = createMachHostPipeline({
    getDataChannel: () => fakeDc,
    onRequestIdr: (r) => { hostPliReason = r; },
  });
  hp.configure({ bitrateKbps: 20000, minKbps: 8000 });
  const makeSidecarBuf = (isKey) => {
    const b = new Uint8Array(24 + 64);
    b[0] = 0x41; b[1] = 0x4d; b[2] = 0x01;
    b[3] = encodeAmf1Flags({ keyframe: isKey, hasConfig: isKey, codec: 'hevc' });
    return b;
  };
  assert.equal(hp.handleSidecarFrame(makeSidecarBuf(false)).reason, 'backpressure_drop_delta');
  fakeDc.bufferedAmount = 0; // drained, but still awaiting IDR
  assert.equal(hp.handleSidecarFrame(makeSidecarBuf(false)).reason, 'awaiting_idr_after_drop');
  assert.equal(hostPliReason, 'backpressure_drain');
  assert.equal(hp.handleSidecarFrame(makeSidecarBuf(true)).sent, true, 'keyframe clears awaiting_idr_after_drop');
  assert.equal(hp.handleSidecarFrame(makeSidecarBuf(false)).sent, true, 'delta resumes cleanly after keyframe');

  // Behavioral test: machHostPipeline RTT bufferbloat step-down & recovery
  let rttClock = 10000;
  const reconfigCalls = [];
  const hpRtt = createMachHostPipeline({
    getDataChannel: () => fakeDc,
    nowFn: () => rttClock,
    onReconfigureBitrate: (kbps) => reconfigCalls.push(kbps),
  });
  hpRtt.configure({ bitrateKbps: 12000, minKbps: 1500, isWanPath: true });
  assert.equal(hpRtt.handleRttFeedback(48), null); // sets baseline ~48ms
  rttClock += 2500;
  const stepDown = hpRtt.handleRttFeedback(180); // severe spike (> bloatThreshold + 50ms) steps down 0.68x -> 8160
  assert.ok(stepDown && stepDown.action === 'step_down' && stepDown.bitrateKbps === 8160);
  assert.equal(reconfigCalls[0], 8160);
  // 2 healthy ticks after 3s cooldown -> step-up bounded by congestion ceiling (8160 * 1.05 = 8568)
  rttClock += 2000;
  hpRtt.handleRttFeedback(52);
  rttClock += 2000;
  const stepUp = hpRtt.handleRttFeedback(50);
  assert.ok(stepUp && stepUp.action === 'step_up' && stepUp.bitrateKbps === 8568);
  // WAN soft-start: initialBitrateKbps starts at 3500 and severe spike steps down 0.68x -> 2380
  hpRtt.configure({ bitrateKbps: 12000, initialBitrateKbps: 3500, minKbps: 1500, isWanPath: true });
  assert.equal(hpRtt.getStats().currentBitrateKbps, 3500);
  rttClock += 2000;
  hpRtt.handleRttFeedback(48);
  rttClock += 2000;
  const wanDown = hpRtt.handleRttFeedback(180);
  assert.ok(wanDown && wanDown.action === 'step_down' && wanDown.bitrateKbps === 2380);

  // Fast LAN ramp-up: RTT <= 12ms doubles bitrate on 1 healthy tick after 1s cooldown
  hpRtt.configure({ bitrateKbps: 40000, initialBitrateKbps: 2500, minKbps: 1500 });
  rttClock += 1500;
  const lanUp = hpRtt.handleRttFeedback(4);
  assert.ok(lanUp && lanUp.action === 'step_up' && lanUp.bitrateKbps === 5000);

  // Static contract: sidecar encoder enforces 800 kbps WAN floor + CBR/MaxBitRate peak cap + VBV buffer
  const encMfSrc = fs.readFileSync(
    path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'encoder_mf.cpp'),
    'utf8'
  );
  assert.ok(encMfSrc.includes('CODECAPI_AVEncCommonMaxBitRate'), 'encoder_mf.cpp must cap peak bitrate');
  assert.ok(encMfSrc.includes('CODECAPI_AVEncCommonBufferSize'), 'encoder_mf.cpp must configure tight VBV buffer');
  assert.ok(
    encMfSrc.includes('cfg.bitrateKbps >= 500u') || encMfSrc.includes('cfg.bitrateKbps < 500u ? 500u'),
    'encoder_mf.cpp must allow 500 kbps WAN floor'
  );
  assert.ok(encMfSrc.includes('eAVEncCommonRateControlMode_CBR'), 'encoder_mf.cpp must support strict CBR in WAN mode');
  const hostSrcCheck = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  assert.ok(hostSrcCheck.includes('if (viaOverlay && !activePeerIsOverlay)'), 'host.js must sync activePeerIsOverlay from ICE stats');

  // Static contract: DXGI capture composites hardware cursor (COLOR, MASKED_COLOR, MONOCHROME) & viewer uses active dims
  const dxgiSrc = fs.readFileSync(
    path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'capture_dxgi.cpp'),
    'utf8'
  );
  assert.ok(dxgiSrc.includes('GetFramePointerShape'), 'capture_dxgi.cpp must read DXGI pointer shape');
  assert.ok(dxgiSrc.includes('DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR'), 'capture_dxgi.cpp must composite COLOR cursors');
  assert.ok(dxgiSrc.includes('DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR'), 'capture_dxgi.cpp must composite MASKED_COLOR cursors');
  assert.ok(dxgiSrc.includes('DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME'), 'capture_dxgi.cpp must composite MONOCHROME cursors');
  const viewerSrcCheck = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  assert.ok(viewerSrcCheck.includes('const activeDims = getActiveVideoDimensions()'), 'viewer.js must use active dimensions for m:abs');

  // Zero-byte session returns null so failed dials do not pollute history
  fakeNow = 20000;
  meter.startSession({ hostLabel: 'EmptyHost' });
  fakeNow = 25000;
  assert.equal(meter.finishSession(), null);

  // ViewerStore migration, accumulation, 100-session cap & clear
  const { createViewerStore } = require('../electron/modules/viewer-store.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-traffic-store-'));
  try {
    // Legacy state file without trafficStats must migrate cleanly
    fs.writeFileSync(
      path.join(tmpDir, 'viewer-state.json'),
      JSON.stringify({ hosts: [], tokens: {}, prefs: { resolution: '1080p' } }),
      'utf8'
    );
    const store = createViewerStore({ userDataDir: tmpDir });
    const initial = store.getTrafficStats();
    assert.equal(initial.lifetimeRxBytes, 0);
    assert.equal(initial.lifetimeTxBytes, 0);
    assert.equal(initial.sessions.length, 0);

    // Record 105 sessions -> sessions capped at 100, lifetime totals retain all 105
    for (let i = 1; i <= 105; i += 1) {
      store.recordTrafficSession({
        id: `s-${i}`,
        hostLabel: `Host-${i}`,
        startedAtMs: 1700000000000 + i * 1000,
        endedAtMs: 1700000005000 + i * 1000,
        durationMs: 5000,
        engineMode: i % 2 === 0 ? 'mach' : 'cruise',
        route: 'lan',
        rxBytes: 1000,
        txBytes: 200,
      });
    }
    const stats = store.getTrafficStats();
    assert.equal(stats.lifetimeRxBytes, 105 * 1000);
    assert.equal(stats.lifetimeTxBytes, 105 * 200);
    assert.equal(stats.sessions.length, 100, 'session list must cap at 100 entries');
    assert.equal(stats.sessions[0].id, 's-105', 'newest session must be first');

    // Reload from disk to verify persistence
    const store2 = createViewerStore({ userDataDir: tmpDir });
    const reloaded = store2.getTrafficStats();
    assert.equal(reloaded.lifetimeRxBytes, 105 * 1000);
    assert.equal(reloaded.lifetimeTxBytes, 105 * 200);
    assert.equal(reloaded.sessions.length, 100);

    // Clear resets lifetime + history
    const cleared = store2.clearTrafficStats();
    assert.equal(cleared.lifetimeRxBytes, 0);
    assert.equal(cleared.lifetimeTxBytes, 0);
    assert.equal(cleared.sessions.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runTrafficMeterAndStoreTests();

async function runInputGuardAndCursorUxTests() {
  const {
    createCursorStallDetector,
    createHiddenCursorHintController,
    resolveViewerCursorStyle,
    shouldCompositeRemoteCursor,
  } = await import('../renderer/modules/input-guard.mjs');
  const { isViewerPointerLockHotkey } = await import('../renderer/modules/viewer-protocol.mjs');
  const { recordSendInputError, getInputDiagnostics } = require('../electron/modules/input-router.cjs');

  // 1. createCursorStallDetector (8 scenarios)
  let clock = 1000;
  const det = createCursorStallDetector({ nowFn: () => clock });
  // (a) Normal movement: remote cursor follows -> idle
  det.recordRemoteCursorPos(0.1, 0.1);
  det.recordAbsSent(0.2, 0.1, { rttMs: 50 });
  clock += 100;
  det.recordRemoteCursorPos(0.2, 0.1);
  det.recordAbsSent(0.3, 0.1, { rttMs: 50 });
  clock += 100;
  det.recordRemoteCursorPos(0.3, 0.1);
  assert.equal(det.getState().stalled, false, 'normal remote cursor movement must not stall');

  // (b) Stalled remote cursor with >= 3 fresh cursor:pos samples and >= 700ms duration -> stalled
  det.reset();
  clock = 2000;
  det.recordRemoteCursorPos(0.2, 0.2);
  det.recordAbsSent(0.2, 0.2, { rttMs: 60 });
  clock = 2050;
  det.recordAbsSent(0.35, 0.2, { rttMs: 60 }); // enters probing
  assert.equal(det.getState().status, 'probing');
  clock = 2250;
  det.recordRemoteCursorPos(0.2, 0.2);
  clock = 2500;
  det.recordRemoteCursorPos(0.2005, 0.2);
  clock = 2750;
  det.recordRemoteCursorPos(0.2, 0.2005);
  clock = 2800; // >= 700ms since 2050, 3 fresh samples, disp < 0.004
  det.recordAbsSent(0.5, 0.2, { rttMs: 60 });
  assert.equal(det.getState().stalled, true, 'motionless remote cursor with fresh pos must trigger stalled');

  // (c) Recovery when remote cursor moves >= 0.008
  clock = 2900;
  det.recordRemoteCursorPos(0.25, 0.2);
  assert.equal(det.getState().stalled, false, 'remote cursor recovery must clear stalled');

  // (d) Physical mouse override / packet loss (no fresh cursor:pos during probe) -> no false positive
  det.reset();
  clock = 4000;
  det.recordRemoteCursorPos(0.1, 0.1);
  det.recordAbsSent(0.1, 0.1, { rttMs: 50 });
  clock = 4050;
  det.recordAbsSent(0.3, 0.1, { rttMs: 50 });
  clock = 5000;
  det.recordAbsSent(0.5, 0.1, { rttMs: 50 });
  assert.equal(det.getState().stalled, false, 'missing cursor:pos samples must not trigger false stall');

  // (e) ClipCursor edge drag (remote moves >= 0.008 even if short of target) -> clears probe
  det.reset();
  clock = 6000;
  det.recordRemoteCursorPos(0.5, 0.5);
  det.recordAbsSent(0.5, 0.5, { rttMs: 50 });
  clock = 6050;
  det.recordAbsSent(0.8, 0.5, { rttMs: 50 });
  clock = 6200;
  det.recordRemoteCursorPos(0.52, 0.5);
  assert.equal(det.getState().status, 'idle', 'partial ClipCursor movement must reset probe');

  // (f) Pointer Lock / view_only / secureDesktop immediately reset
  det.reset();
  clock = 7000;
  det.recordRemoteCursorPos(0.1, 0.1);
  det.recordAbsSent(0.1, 0.1, { rttMs: 50 });
  clock = 7050;
  det.recordAbsSent(0.3, 0.1, { rttMs: 50 });
  det.recordAbsSent(0.4, 0.1, { rttMs: 50, pointerLocked: true });
  assert.equal(det.getState().status, 'idle', 'pointerLock must reset stall detector');

  // (g) Manual dismiss enters 60s cooldown and clears when cursor moves again
  det.reset();
  clock = 8000;
  det.recordRemoteCursorPos(0.2, 0.2);
  det.recordAbsSent(0.2, 0.2, { rttMs: 50 });
  clock = 8050;
  det.recordAbsSent(0.4, 0.2, { rttMs: 50 });
  clock = 8300;
  det.recordRemoteCursorPos(0.2, 0.2);
  clock = 8550;
  det.recordRemoteCursorPos(0.2, 0.2);
  clock = 8800;
  det.recordRemoteCursorPos(0.2, 0.2);
  det.recordAbsSent(0.5, 0.2, { rttMs: 50 });
  assert.equal(det.getState().stalled, true);
  det.dismiss();
  assert.equal(det.getState().status, 'cooldown');
  clock = 10000;
  det.recordRemoteCursorPos(0.3, 0.2);
  assert.equal(det.getState().status, 'idle', 'recovery movement clears cooldown');

  // 2. createHiddenCursorHintController (4 scenarios)
  let hClock = 1000;
  const hint = createHiddenCursorHintController({ nowFn: () => hClock });
  // (a) 'none' without pointer activity (typing hide) -> stays hidden
  hint.setRemoteShape('none', { controlEnabled: true, pointerLocked: false });
  hClock = 2000;
  hint.evaluate({ controlEnabled: true, pointerLocked: false });
  assert.equal(hint.getState().visible, false, 'typing-hidden cursor without pointer activity must not show hint');

  // (b) 'none' >= 450ms WITH pointer activity -> visible
  hint.recordUserPointerActivity({ controlEnabled: true, pointerLocked: false });
  assert.equal(hint.getState().visible, true, 'sustained hidden cursor + pointer activity must show hint');

  // (c) Pointer lock hides hint immediately
  hint.evaluate({ controlEnabled: true, pointerLocked: true });
  assert.equal(hint.getState().visible, false, 'pointer lock must hide hidden-cursor hint');

  // (d) Dismiss silences current 'none' cycle, re-arms after returning to 'default'
  hint.evaluate({ controlEnabled: true, pointerLocked: false });
  assert.equal(hint.getState().visible, true);
  hint.dismiss();
  assert.equal(hint.getState().visible, false);
  hint.recordUserPointerActivity({ controlEnabled: true, pointerLocked: false });
  assert.equal(hint.getState().visible, false, 'dismissed cycle must stay quiet');
  hint.setRemoteShape('default', { controlEnabled: true, pointerLocked: false });
  hClock = 3000;
  hint.setRemoteShape('none', { controlEnabled: true, pointerLocked: false });
  hClock = 3500;
  hint.recordUserPointerActivity({ controlEnabled: true, pointerLocked: false });
  assert.equal(hint.getState().visible, true, 'returning to default then none must re-arm hint');

  // 3. resolveViewerCursorStyle (5 scenarios)
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      machNativeActive: true,
      machFirstFrameRendered: true,
      showLocalCursorInMach: false,
      lastRemoteCursorShape: 'pointer',
    }),
    'none',
    'Mach Native after first frame defaults to single remote cursor (hides local)'
  );
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      machNativeActive: true,
      machFirstFrameRendered: false,
      showLocalCursorInMach: false,
      lastRemoteCursorShape: 'pointer',
    }),
    'pointer',
    'before first frame must keep local cursor'
  );
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      machNativeActive: true,
      machFirstFrameRendered: true,
      showLocalCursorInMach: true,
      lastRemoteCursorShape: 'text',
    }),
    'text',
    'showLocalCursorInMach toggle restores local cursor'
  );
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      inputStalled: true,
      machNativeActive: true,
      machFirstFrameRendered: true,
      lastRemoteCursorShape: 'none',
    }),
    'default',
    'stalled input forces visible default local cursor'
  );
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: false,
      machNativeActive: true,
      machFirstFrameRendered: true,
    }),
    'default',
    'view-only mode forces default cursor'
  );

  // 4. isViewerPointerLockHotkey
  assert.equal(
    isViewerPointerLockHotkey({ type: 'keydown', ctrlKey: true, altKey: true, shiftKey: true, metaKey: false, code: 'KeyL' }),
    true
  );
  assert.equal(
    isViewerPointerLockHotkey({ type: 'keyup', ctrlKey: true, altKey: true, shiftKey: true, metaKey: false, code: 'KeyL' }),
    false
  );
  assert.equal(
    isViewerPointerLockHotkey({ type: 'keydown', ctrlKey: true, altKey: true, shiftKey: true, metaKey: true, code: 'KeyL' }),
    false
  );
  assert.equal(
    isViewerPointerLockHotkey({ type: 'keydown', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, code: 'KeyL' }),
    false
  );

  // 5. input-router recordSendInputError diagnostics
  const beforeDiag = getInputDiagnostics();
  recordSendInputError({ failedCount: beforeDiag.sendInputFailCount + 3, lastError: 5 });
  const afterDiag = getInputDiagnostics();
  assert.equal(afterDiag.sendInputFailCount, beforeDiag.sendInputFailCount + 3);
  assert.equal(afterDiag.lastSendInputError, 5);
  assert.ok(typeof afterDiag.lastSendInputErrorAt === 'number' && afterDiag.lastSendInputErrorAt > 0);

  // 6. WAN auto zero-latency local cursor + remote cursor composite toggle
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      machNativeActive: true,
      machFirstFrameRendered: true,
      showLocalCursorMode: 'auto',
      rttMs: 60,
      lastRemoteCursorShape: 'pointer',
    }),
    'pointer',
    'WAN RTT > 25ms in auto mode must show zero-latency local cursor'
  );
  assert.equal(
    shouldCompositeRemoteCursor({
      machNativeActive: true,
      pointerLocked: false,
      rttMs: 60,
      showLocalCursorMode: 'auto',
      lastRemoteCursorShape: 'pointer',
    }),
    false,
    'WAN local-cursor mode must disable remote DXGI cursor compositing to eliminate double cursor & readback stall'
  );
  assert.equal(
    shouldCompositeRemoteCursor({
      machNativeActive: true,
      pointerLocked: true,
      rttMs: 60,
      showLocalCursorMode: 'auto',
      lastRemoteCursorShape: 'pointer',
    }),
    true,
    'Pointer Lock must keep remote cursor compositing enabled'
  );
  assert.equal(
    shouldCompositeRemoteCursor({
      machNativeActive: true,
      pointerLocked: false,
      rttMs: 8,
      showLocalCursorMode: 'auto',
      lastRemoteCursorShape: 'default',
    }),
    true,
    'LAN RTT <= 25ms must keep remote single-cursor compositing enabled'
  );

  // 7. Stall detector must NOT false-positive if cursor:pos stops arriving (physical_mouse_override after early packets)
  det.reset();
  clock = 20000;
  det.recordRemoteCursorPos(0.2, 0.2);
  det.recordAbsSent(0.2, 0.2, { rttMs: 60 });
  clock = 20050;
  det.recordAbsSent(0.4, 0.2, { rttMs: 60 });
  clock = 20130;
  det.recordRemoteCursorPos(0.2, 0.2);
  clock = 20160;
  det.recordRemoteCursorPos(0.2, 0.2);
  clock = 20190;
  det.recordRemoteCursorPos(0.2, 0.2);
  // Now silence cursor:pos for > 300ms (simulating physical_mouse_override)
  clock = 20850;
  det.recordAbsSent(0.6, 0.2, { rttMs: 60 });
  assert.equal(det.getState().stalled, false, 'stale cursor:pos > 300ms must not trigger false anti-cheat stall');

  // 8. machHostPipeline WAN dynamic SCTP backpressure threshold (~96KB floor + 0.85x gentle step-down)
  const { createMachHostPipeline } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  const { encodeAmf1Flags } = await import('../renderer/engines/mach/mach-packet.mjs');
  const wanDc = { readyState: 'open', bufferedAmount: 120 * 1024, sent: [], send(b) { this.sent.push(b); } };
  const wanPipe = createMachHostPipeline({ getDataChannel: () => wanDc });
  wanPipe.configure({ bitrateKbps: 20000, initialBitrateKbps: 3500, minKbps: 1500, isWanPath: true });
  const deltaBuf = new Uint8Array(24 + 64);
  deltaBuf[0] = 0x41; deltaBuf[1] = 0x4d; deltaBuf[2] = 0x01;
  deltaBuf[3] = encodeAmf1Flags({ keyframe: false, hasConfig: false, codec: 'hevc' });
  assert.equal(
    wanPipe.handleSidecarFrame(deltaBuf).reason,
    'backpressure_drop_delta',
    'WAN 3.5Mbps must drop delta when SCTP buffer reaches 120KB (preventing sustained queue bloat)'
  );
  assert.equal(wanPipe.getStats().currentBitrateKbps, 2975, 'WAN backpressure must gently step down 0.85x (3500 -> 2975)');

  // 9. WAN/LAN cursor hysteresis band (18ms..30ms preserves previous state)
  assert.equal(
    shouldCompositeRemoteCursor({
      machNativeActive: true,
      pointerLocked: false,
      rttMs: 24,
      showLocalCursorMode: 'auto',
      lastRemoteCursorShape: 'default',
      prevShowLocal: true,
    }),
    false,
    '24ms inside hysteresis band with prevShowLocal=true must keep local cursor'
  );
  assert.equal(
    shouldCompositeRemoteCursor({
      machNativeActive: true,
      pointerLocked: false,
      rttMs: 24,
      showLocalCursorMode: 'auto',
      lastRemoteCursorShape: 'default',
      prevShowLocal: false,
    }),
    true,
    '24ms inside hysteresis band with prevShowLocal=false must keep remote cursor'
  );

  // 10. isNonLanAddress IPv4/IPv6 Tailscale & public IPv6 direct detection
  const { isNonLanAddress } = await import('../renderer/modules/sdp-codec.mjs');
  assert.equal(isNonLanAddress('100.127.63.64'), true, 'Tailscale IPv4 is non-LAN');
  assert.equal(isNonLanAddress('fd7a:115c:a1e0::8e01:3fe9'), true, 'Tailscale IPv6 is non-LAN');
  assert.equal(isNonLanAddress('240a:42ac:1:3025:bdf7:cc55:30d1:7b35'), true, 'Public IPv6 direct is non-LAN');
  assert.equal(isNonLanAddress('192.168.1.50'), false, 'RFC1918 IPv4 is LAN');
  assert.equal(isNonLanAddress('fe80::1'), false, 'IPv6 link-local is LAN');

  // 11. mach-engine WAN/overlay bitrate envelope cap (prevents 60Mbps fallback flood)
  const { createMachEngine } = await import('../renderer/engines/mach/mach-engine.mjs');
  const machEng = createMachEngine();
  const wanEnv = machEng.resolveBitrateEnvelope({ requestedMaxKbps: 60000, isOverlay: true });
  assert.ok(wanEnv.maxKbps <= 12000, 'WAN Mach WebRTC envelope must cap maxKbps <= 12000');
  assert.ok(wanEnv.startKbps <= 2500, 'WAN Mach WebRTC envelope must cap startKbps <= 2500');
  assert.equal(wanEnv.minKbps, 800, 'WAN Mach WebRTC envelope must allow minKbps down to 800');

  // 12. machHostPipeline must NOT blind-ramp during idle WAN desktop (low actualTxKbps)
  let idleClock = 10000;
  const idleReconfigs = [];
  const idleDc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
  const idlePipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => idleClock,
    onReconfigureBitrate: (kbps) => idleReconfigs.push(kbps),
  });
  idlePipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2600, minKbps: 800, isWanPath: true });
  idlePipe.handleSidecarFrame(deltaBuf); // sends tiny ~64B frame -> actualTxKbps << 2500
  idleClock += 1500;
  idlePipe.handleSidecarFrame(deltaBuf);
  for (let i = 0; i < 6; i += 1) {
    idleClock += 2000;
    idlePipe.handleRttFeedback(55);
  }
  assert.equal(idleReconfigs.length, 0, 'WAN idle desktop must NOT blind-ramp target bitrate');

  // 13. Full-bandwidth adaptive GPU scale tiers & hysteresis (Batch A)
  const {
    computeScaledDimensions,
    resolveInitialScaleTier,
  } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  assert.deepEqual(computeScaledDimensions(2560, 1600, 1920), { width: 1920, height: 1200 }, '16:10 Tier 2');
  assert.deepEqual(computeScaledDimensions(2560, 1440, 1920), { width: 1920, height: 1080 }, '16:9 Tier 2');
  assert.deepEqual(computeScaledDimensions(2560, 1600, 1600), { width: 1600, height: 1000 }, '16:10 Tier 3');
  assert.deepEqual(computeScaledDimensions(1920, 1080, 2560), { width: 1920, height: 1080 }, 'never upscale');
  assert.equal(
    resolveInitialScaleTier({ isWanPath: false, scalePolicy: 'auto', sourceWidth: 2560, sourceHeight: 1600 }).tier,
    0,
    'LAN must stay Tier 0 native'
  );
  assert.equal(
    resolveInitialScaleTier({ isWanPath: true, scalePolicy: 'native', sourceWidth: 2560, sourceHeight: 1600 }).tier,
    0,
    'native policy must force Tier 0'
  );
  const wanInitTier = resolveInitialScaleTier({
    isWanPath: true,
    scalePolicy: 'auto',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });
  assert.deepEqual(wanInitTier, { tier: 2, width: 1920, height: 1200 }, 'WAN auto >1920 must start at Tier 2');

  let scaleClock = 50000;
  const scaleChanges = [];
  const scalePipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => scaleClock,
    onReconfigureResolution: (chg) => scaleChanges.push(chg),
  });
  scalePipe.configure({
    bitrateKbps: 12000,
    initialBitrateKbps: 1500,
    minKbps: 800,
    isWanPath: true,
    scalePolicy: 'auto',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });
  // Cold-start 12s protection: must NOT start downscale timer during first 12s
  scalePipe.evaluateAdaptiveScaleTier(scaleClock, 50);
  scaleClock += 12500; // now past 12s cold start
  // Sustained < 1650 kbps: < 8s must NOT downscale
  scalePipe.evaluateAdaptiveScaleTier(scaleClock, 50);
  scaleClock += 7000;
  scalePipe.evaluateAdaptiveScaleTier(scaleClock, 50);
  assert.equal(scaleChanges.length, 0, 'downscale must hold >= 8s');
  scaleClock += 1500; // total 8.5s
  scalePipe.evaluateAdaptiveScaleTier(scaleClock, 50);
  assert.equal(scaleChanges.length, 1, 'downscale must fire after >= 8s');
  assert.deepEqual(scaleChanges[0], { width: 1600, height: 1000, tier: 3 });
  // Switching policy to native restores 2560x1600 immediately
  scaleClock += 1000;
  scalePipe.setScalePolicy('native');
  assert.equal(scaleChanges.length, 2, 'native policy must restore Tier 0 immediately');
  assert.deepEqual(scaleChanges[1], { width: 2560, height: 1600, tier: 0 });

  // 14. P1 #1 + Death-spiral fix: single-sample 120ms spike ignored; 2nd consecutive spike applies gentle 0.8x backoff without ceiling
  let jitterClock = 10000;
  const jitterPipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => jitterClock,
  });
  jitterPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2500, minKbps: 800, isWanPath: true });
  jitterPipe.handleRttFeedback(48); // establish baseline 48ms
  jitterPipe.handleSidecarFrame(deltaBuf); // tiny frame -> low actualTxKbps
  jitterClock += 1200;
  jitterPipe.handleSidecarFrame(deltaBuf);
  assert.equal(jitterPipe.handleRttFeedback(120), null, 'single-sample moderate RTT spike must NOT trigger false brake');
  jitterClock += 1000;
  const idleSpikeRes = jitterPipe.handleRttFeedback(120);
  assert.equal(idleSpikeRes.action, 'step_down');
  assert.equal(idleSpikeRes.saturated, false, 'low actualTxKbps must be classified as non-saturated jitter');
  assert.equal(idleSpikeRes.bitrateKbps, 2000, 'non-saturated jitter must do gentle 0.8x backoff (2500 -> 2000)');
  assert.equal(jitterPipe.getStats().congestionCeilingKbps, null, 'non-saturated jitter must NOT lock congestion ceiling');

  // Saturated link 2 consecutive RTT spikes must apply 0.65x brake + congestion ceiling, and clear ceiling after 20s clean
  let satClock = 20000;
  const satPipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => satClock,
  });
  satPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2500, minKbps: 800, isWanPath: true });
  satPipe.handleRttFeedback(48);
  const bigFrame = new Uint8Array(24 + 300000); // ~2400 kbps over 1000ms
  bigFrame[0] = 0x41; bigFrame[1] = 0x4d; bigFrame[2] = 0x01;
  bigFrame[3] = encodeAmf1Flags({ keyframe: true, hasConfig: true, codec: 'hevc' });
  satPipe.handleSidecarFrame(bigFrame);
  satClock += 1000;
  satPipe.handleSidecarFrame(bigFrame);
  assert.equal(satPipe.handleRttFeedback(120), null, '1st moderate spike waits for confirmation');
  satClock += 1000;
  const satSpikeRes = satPipe.handleRttFeedback(120);
  assert.equal(satSpikeRes.action, 'step_down');
  assert.equal(satSpikeRes.saturated, true, 'high actualTxKbps must be classified as saturated');
  assert.ok(satSpikeRes.bitrateKbps <= 2100 && satSpikeRes.bitrateKbps >= 2000, 'moderate saturated spike with 0 drops must apply gentle 0.82x brake');
  assert.ok(satPipe.getStats().congestionCeilingKbps > 0, 'saturated spike must set congestion ceiling');
  // 20s of zero-drop clean RTT must completely clear the congestion ceiling
  satClock += 21000;
  satPipe.handleRttFeedback(48);
  assert.equal(satPipe.getStats().congestionCeilingKbps, null, '20s zero-drop clean RTT must clear congestion ceiling');

  // 15. input-router extended lastSendInputDetail diagnostics
  recordSendInputError({
    failedCount: getInputDiagnostics().sendInputFailCount + 1,
    lastError: 5,
    sent: 0,
    expected: 1,
    op: 'm:abs',
    cbSize: 40,
    is64: true,
    elevated: false,
    desktop: 'Default',
  });
  const detailDiag = getInputDiagnostics();
  assert.deepEqual(detailDiag.lastSendInputDetail, {
    op: 'm:abs',
    cbSize: 40,
    is64: true,
    sent: 0,
    expected: 1,
    lastError: 5,
    desktop: 'Default',
    elevated: false,
  });

  // 16. mach-webcodecs-decoder CAS sharpness API & Canvas 2D fallback
  const { createMachWebCodecsDecoder } = await import('../renderer/engines/mach/mach-webcodecs-decoder.mjs');
  const mockCanvas2d = {
    width: 0,
    height: 0,
    getContext(kind) {
      if (kind === '2d') return { drawImage() {} };
      return null;
    },
  };
  const casDec = createMachWebCodecsDecoder({ canvas: mockCanvas2d });
  assert.equal(casDec.setCasSharpness(0.45), 0.45);
  assert.equal(casDec.setCasSharpness(2.5), 1.0);
  assert.equal(casDec.setCasSharpness(-1), 0.0);
  casDec.close();

  // 17. Red-team regressions (P1 #2 WebGL2 shader fail -> onError; P1 #3 idle no-downscale & first-second brake; P1 #5 merged WAN switch)
  let glFailErr = null;
  const badGlCanvas = {
    width: 0,
    height: 0,
    getContext(kind) {
      if (kind === 'webgl2') {
        return {
          VERTEX_SHADER: 1,
          COMPILE_STATUS: 2,
          createShader() { return {}; },
          shaderSource() {},
          compileShader() {},
          getShaderParameter() { return false; },
          deleteShader() {},
          texImage2D() {},
        };
      }
      return null;
    },
  };
  let capturedOutputCb = null;
  class MockVideoDecoder {
    constructor({ output }) { capturedOutputCb = output; this.state = 'unconfigured'; this.decodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    decode() {}
    close() { this.state = 'closed'; }
  }
  class MockEncodedVideoChunk { constructor(o) { Object.assign(this, o); } }
  const badGlDec = createMachWebCodecsDecoder({
    canvas: badGlCanvas,
    VideoDecoderCtor: MockVideoDecoder,
    EncodedVideoChunkCtor: MockEncodedVideoChunk,
    onError: (e) => { glFailErr = e; },
  });
  badGlDec.configure({ codec: 'hevc', width: 1920, height: 1200 });
  capturedOutputCb({ displayWidth: 1920, displayHeight: 1200, close() {} });
  assert.ok(glFailErr && glFailErr.message === 'webgl2_pipeline_failed', 'WebGL2 compile failure must trigger onError instead of silent black screen');
  badGlDec.close();

  // P1 #3: Idle static desktop with settled low actualTxKbps must NOT downscale even after 10s
  let idleScaleClock = 80000;
  const idleScaleChanges = [];
  const idleScalePipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => idleScaleClock,
    onReconfigureResolution: (chg) => idleScaleChanges.push(chg),
  });
  idleScalePipe.configure({
    bitrateKbps: 12000,
    initialBitrateKbps: 1800,
    minKbps: 800,
    isWanPath: true,
    scalePolicy: 'auto',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });
  idleScalePipe.handleSidecarFrame(deltaBuf);
  idleScaleClock += 1200;
  idleScalePipe.handleSidecarFrame(deltaBuf); // settles hasTxSample=true with tiny actualTxKbps
  idleScalePipe.evaluateAdaptiveScaleTier(idleScaleClock, 50);
  idleScaleClock += 10000;
  idleScalePipe.evaluateAdaptiveScaleTier(idleScaleClock, 50);
  assert.equal(idleScaleChanges.length, 0, 'idle static desktop with low actualTxKbps and no congestion must NOT downscale');

  // P1 #5: Late setWanPath(true) merges wanMode + Tier 2 scale into single callback without duplicate resolution emit
  const wanEvents = [];
  const dupScaleEvents = [];
  const lateWanPipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    onWanPathChanged: (isWan, scaleTarget) => wanEvents.push({ isWan, scaleTarget }),
    onReconfigureResolution: (chg) => dupScaleEvents.push(chg),
  });
  lateWanPipe.configure({
    bitrateKbps: 40000,
    initialBitrateKbps: 2500,
    minKbps: 800,
    isWanPath: false,
    scalePolicy: 'auto',
    sourceWidth: 2560,
    sourceHeight: 1600,
  });
  lateWanPipe.setWanPath(true);
  assert.equal(wanEvents.length, 1);
  assert.deepEqual(wanEvents[0].scaleTarget, { width: 1920, height: 1200, tier: 2 });
  assert.equal(dupScaleEvents.length, 0, 'setWanPath must merge scaleTarget instead of firing duplicate onReconfigureResolution');

  // 18. Post-4d5d26e P0/P1 regressions: no 1s double-tap after brake, static self-heal up to 2200, configure() resets drop counters
  let waveClock = 100000;
  const wavePipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => waveClock,
  });
  wavePipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 3800, minKbps: 800, isWanPath: true });
  wavePipe.handleRttFeedback(48);
  waveClock += 2600;
  const firstBrake = wavePipe.handleRttFeedback(230); // severe spike -> 3800 * 0.68 = 2584
  assert.equal(firstBrake.action, 'step_down');
  assert.equal(firstBrake.bitrateKbps, 2584);
  // 1.2s later, still draining -> must NOT double-tap within 2500ms cooldown
  waveClock += 1200;
  assert.equal(wavePipe.handleRttFeedback(200), null, 'must not double-tap within 2500ms drain cooldown');
  // Static self-heal when ceiling cleared and bitrate < 2200
  wavePipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 900, minKbps: 800, isWanPath: true });
  assert.equal(wavePipe.getStats().sentFrames, 0, 'configure() must reset sentFrames');
  assert.equal(wavePipe.getStats().droppedDeltaFrames, 0, 'configure() must reset droppedDeltaFrames');
  wavePipe.handleSidecarFrame(deltaBuf);
  waveClock += 1200;
  wavePipe.handleSidecarFrame(deltaBuf);
  waveClock += 3000;
  wavePipe.handleRttFeedback(48);
  waveClock += 3000;
  const selfHeal = wavePipe.handleRttFeedback(48);
  assert.ok(selfHeal && selfHeal.action === 'step_up' && selfHeal.bitrateKbps > 900, 'clean static desktop < 2600 kbps must self-heal upward');

  // 19. IDR 400ms grace period + 2500ms backpressure cooldown + 2600 steady self-heal & 0.45x motion ramp
  let graceClock = 200000;
  const graceDc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
  const gracePipe = createMachHostPipeline({
    getDataChannel: () => graceDc,
    nowFn: () => graceClock,
  });
  gracePipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2600, minKbps: 800, isWanPath: true });
  const idrBuf = new Uint8Array(24 + 52000);
  idrBuf[0] = 0x41; idrBuf[1] = 0x4d; idrBuf[2] = 0x01;
  idrBuf[3] = encodeAmf1Flags({ keyframe: true, hasConfig: true, codec: 'hevc' });
  assert.equal(gracePipe.handleSidecarFrame(idrBuf).sent, true);
  // 100ms after IDR with 72KB buffered: must NOT drop delta or slash bitrate
  graceClock += 100;
  graceDc.bufferedAmount = 72 * 1024;
  assert.equal(gracePipe.handleSidecarFrame(deltaBuf).sent, true, 'within 400ms IDR grace, 72KB buffer must not drop');
  assert.equal(gracePipe.getStats().currentBitrateKbps, 2600, 'within 400ms IDR grace, bitrate must stay untouched');
  // Past 400ms grace with 112KB buffered: drops delta + 0.85x gentle step-down once, then 2500ms cooldown prevents double-tap
  graceClock += 450;
  graceDc.bufferedAmount = 112 * 1024;
  assert.equal(gracePipe.handleSidecarFrame(deltaBuf).reason, 'backpressure_drop_delta');
  assert.equal(gracePipe.getStats().currentBitrateKbps, 2210, 'post-grace backpressure must step down 0.85x (2600 -> 2210)');
  graceClock += 1000;
  gracePipe.handleSidecarFrame(deltaBuf);
  assert.equal(gracePipe.getStats().currentBitrateKbps, 2210, '2500ms cooldown must prevent second backpressure cut');

  // Short office motion (>= 45% tx) ramps above 2600 toward 3000+ kbps
  let rampClock = 300000;
  const rampPipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => rampClock,
  });
  rampPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2600, minKbps: 800, isWanPath: true });
  const medFrame = new Uint8Array(24 + 170000); // ~1360 kbps (> 45% of 2600 = 1170)
  medFrame[0] = 0x41; medFrame[1] = 0x4d; medFrame[2] = 0x01;
  medFrame[3] = encodeAmf1Flags({ keyframe: true, hasConfig: true, codec: 'hevc' });
  rampPipe.handleSidecarFrame(medFrame);
  rampClock += 1000;
  rampPipe.handleSidecarFrame(medFrame);
  rampClock += 2600;
  rampPipe.handleRttFeedback(48);
  rampClock += 2600;
  const rampUpRes = rampPipe.handleRttFeedback(48);
  assert.ok(rampUpRes && rampUpRes.action === 'step_up' && rampUpRes.bitrateKbps === 2912, '45%+ short motion must ramp 2600 -> 2912 kbps');

  // 20. Pointer-Lock Game Mode 3.333s long-press Escape controller (4 behavioral scenarios + main.cjs guard)
  const { createEscapeHoldExitController } = await import('../renderer/modules/input-guard.mjs');
  let escNow = 10000;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimer = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, at: escNow + ms });
    return id;
  };
  const fakeClearTimer = (id) => {
    timers.delete(id);
  };
  const advanceEscClock = (deltaMs) => {
    const target = escNow + deltaMs;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      escNow = entry.at;
      entry.fn();
    }
    escNow = target;
  };

  let shortTaps = 0;
  let holdExits = 0;
  const progressEvents = [];
  const escCtrl = createEscapeHoldExitController({
    holdDurationMs: 3333,
    showProgressDelayMs: 300,
    shortTapMaxMs: 500,
    nowFn: () => escNow,
    setTimerFn: fakeSetTimer,
    clearTimerFn: fakeClearTimer,
    onProgressStateChange: (st) => progressEvents.push(st),
    onShortTapEscape: () => { shortTaps += 1; },
    onHoldExit: () => { holdExits += 1; },
  });

  // (a) Short tap 120ms: no exit, no progress shown, 1 remote Escape tap emitted
  assert.equal(escCtrl.handleKeyDown({ repeat: false }), true);
  advanceEscClock(120);
  assert.equal(escCtrl.handleKeyUp(), 'short_tap');
  assert.equal(shortTaps, 1);
  assert.equal(holdExits, 0);
  assert.equal(progressEvents.length, 0);
  assert.equal(timers.size, 0);

  // (b) Mid-hold cancel at 2000ms: progress shown at 300ms, hidden on release, no exit, no remote Escape
  assert.equal(escCtrl.handleKeyDown({ repeat: false }), true);
  advanceEscClock(300);
  assert.equal(progressEvents.length, 1);
  assert.equal(progressEvents[0].visible, true);
  advanceEscClock(1700);
  assert.equal(escCtrl.sampleProgress().holding, true);
  assert.equal(escCtrl.handleKeyUp(), 'cancelled');
  assert.equal(shortTaps, 1, 'mid-hold cancel must NOT fire remote Escape');
  assert.equal(holdExits, 0);
  assert.equal(progressEvents[progressEvents.length - 1].visible, false);
  assert.equal(timers.size, 0);

  // (c) Full 3333ms hold with auto-repeats: not exited at 3332ms, exits cleanly at 3333ms without firing Escape
  assert.equal(escCtrl.handleKeyDown({ repeat: false }), true);
  advanceEscClock(1000);
  assert.equal(escCtrl.handleKeyDown({ repeat: true }), false, 'repeat events must be ignored');
  advanceEscClock(2332); // elapsed = 3332ms
  assert.equal(holdExits, 0, 'must not exit at 3332ms');
  advanceEscClock(1); // elapsed = 3333ms
  assert.equal(holdExits, 1, 'must exit at exact 3333ms');
  assert.equal(shortTaps, 1, 'hold exit must NOT fire remote Escape');
  assert.equal(escCtrl.isHolding(), false);
  assert.equal(escCtrl.handleKeyUp(), false, 'subsequent keyup after exit is a no-op');

  // (d) External cancel (blur / disconnect / Ctrl+Alt+Shift+L): clears timers, advancing 5000ms fires nothing
  assert.equal(escCtrl.handleKeyDown({ repeat: false }), true);
  advanceEscClock(1500);
  assert.equal(escCtrl.cancel(), true);
  advanceEscClock(5000);
  assert.equal(holdExits, 1, 'cancelled hold must never ghost-fire');
  assert.equal(shortTaps, 1);
  assert.equal(timers.size, 0);

  // (e) Symmetric mode: 'enter' 3333ms hold enters exclusive mode, 120ms short tap fires Escape, 2000ms cancels cleanly
  const completedModes = [];
  let symShortTaps = 0;
  const symProgress = [];
  const symCtrl = createEscapeHoldExitController({
    holdDurationMs: 3333,
    showProgressDelayMs: 300,
    shortTapMaxMs: 500,
    nowFn: () => escNow,
    setTimerFn: fakeSetTimer,
    clearTimerFn: fakeClearTimer,
    onProgressStateChange: (st) => symProgress.push(st),
    onShortTapEscape: () => { symShortTaps += 1; },
    onHoldComplete: (mode) => completedModes.push(mode),
  });

  // enter short tap 120ms
  assert.equal(symCtrl.handleKeyDown({ repeat: false, mode: 'enter' }), true);
  advanceEscClock(120);
  assert.equal(symCtrl.handleKeyUp(), 'short_tap');
  assert.equal(symShortTaps, 1);
  assert.equal(completedModes.length, 0);

  // enter mid-hold cancel at 2000ms
  assert.equal(symCtrl.handleKeyDown({ repeat: false, mode: 'enter' }), true);
  advanceEscClock(300);
  assert.equal(symProgress[symProgress.length - 1].mode, 'enter');
  assert.equal(symProgress[symProgress.length - 1].visible, true);
  advanceEscClock(1700);
  assert.equal(symCtrl.handleKeyUp(), 'cancelled');
  assert.equal(symShortTaps, 1);
  assert.equal(completedModes.length, 0);

  // enter full 3333ms hold
  assert.equal(symCtrl.handleKeyDown({ repeat: false, mode: 'enter' }), true);
  advanceEscClock(3333);
  assert.deepEqual(completedModes, ['enter'], '3333ms hold in enter mode must fire onHoldComplete("enter")');

  // exit full 3333ms hold
  assert.equal(symCtrl.handleKeyDown({ repeat: false, mode: 'exit' }), true);
  advanceEscClock(300);
  assert.equal(symProgress[symProgress.length - 1].mode, 'exit');
  advanceEscClock(3033);
  assert.deepEqual(completedModes, ['enter', 'exit'], '3333ms hold in exit mode must fire onHoldComplete("exit")');

  // (f) Non-pointerLocked lastRemoteCursorShape === 'none' must NEVER leave cursor invisible
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      pointerLocked: false,
      machNativeActive: true,
      machFirstFrameRendered: true,
      showLocalCursorMode: 'auto',
      rttMs: 10,
      lastRemoteCursorShape: 'none',
    }),
    'default',
    'Mach Native unlocked with remote shape=none must fall back to visible default cursor'
  );
  assert.equal(
    resolveViewerCursorStyle({
      connected: true,
      controlEnabled: true,
      pointerLocked: false,
      machNativeActive: false,
      lastRemoteCursorShape: 'none',
    }),
    'default',
    'Cruise unlocked with remote shape=none must fall back to visible default cursor'
  );

  // Static check: main.cjs supports viewerPointerLockGameMode + unmodified Escape interception + multi-window blur isolation
  const mainCjsSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainCjsSrc.includes('viewerPointerLockGameMode'), 'main.cjs must track viewerPointerLockGameMode');
  assert.ok(mainCjsSrc.includes('activeCaptureWebContentsId'), 'main.cjs must isolate multi-window blur by activeCaptureWebContentsId');
  assert.ok(mainCjsSrc.includes("type: 'game_escape_down'"), 'main.cjs must forward unmodified Escape down in game mode');
  assert.ok(mainCjsSrc.includes("type: 'game_escape_up'"), 'main.cjs must forward Escape up in game mode');
  assert.ok(mainCjsSrc.includes("code === 'AltLeft' || code === 'AltRight'"), 'main.cjs must symmetrically intercept AltLeft/AltRight in game mode');

  // Static check: package.json prebuild:win compiles win-viewer-kbd-hook.cs & viewer-kbd-hook.cjs loads cleanly
  const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(
    pkgJson.scripts && String(pkgJson.scripts['prebuild:win'] || '').includes('win-viewer-kbd-hook.cs'),
    'package.json prebuild:win must compile win-viewer-kbd-hook.cs'
  );
  const { createViewerKbdHookManager } = require('../electron/modules/viewer-kbd-hook.cjs');
  assert.equal(typeof createViewerKbdHookManager, 'function', 'viewer-kbd-hook.cjs must export createViewerKbdHookManager');

  // 21. Mach Phase 2 Quality Oscillation Phase A (T1–T5 + 500ms Timeline)
  const { isWanCandidatePath } = await import('../renderer/modules/sdp-codec.mjs');
  const {
    createMachFrameReassembler: createPhaseAReasm,
    fragmentMachFrame: fragPhaseA,
    encodeAmf1Flags: encFlagsA,
  } = await import('../renderer/engines/mach/mach-packet.mjs');

  // T1: 1080p WAN zero ping-pong — 1920x1080 + isWanPath + 8000kbps must stay Tier 2 (1920x1080) for 120s with 0 reconfigs
  let t1Clock = 500000;
  const t1ResChanges = [];
  const t1Pipe = createMachHostPipeline({
    getDataChannel: () => idleDc,
    nowFn: () => t1Clock,
    onReconfigureResolution: (chg) => t1ResChanges.push(chg),
  });
  t1Pipe.configure({
    bitrateKbps: 8000,
    initialBitrateKbps: 7800,
    minKbps: 800,
    isWanPath: true,
    scalePolicy: 'auto',
    sourceWidth: 1920,
    sourceHeight: 1080,
  });
  assert.equal(t1Pipe.getStats().currentScaleTier, 2, 'T1: 1080p WAN must start at effective top Tier 2');
  for (let i = 0; i < 60; i++) {
    t1Clock += 2000;
    t1Pipe.handleRttFeedback(38);
  }
  assert.equal(t1ResChanges.length, 0, 'T1: 1080p WAN at 7800/8000 kbps must have 0 resolution ping-pong over 120s');
  assert.equal(t1Pipe.getStats().currentEncodedWidth, 1920);
  assert.equal(t1Pipe.getStats().currentEncodedHeight, 1080);
  assert.ok(t1Pipe.getTimeline().length > 0, '500ms timeline ring buffer must record snapshots');

  // T2: IDR-polluted window must NOT trigger overshoot cut, and overshoot shares lastRttAdjustAt cooldown
  let t2Clock = 600000;
  const t2Reconfigs = [];
  const t2Dc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
  const t2Pipe = createMachHostPipeline({
    getDataChannel: () => t2Dc,
    nowFn: () => t2Clock,
    onReconfigureBitrate: (kbps) => t2Reconfigs.push(kbps),
  });
  t2Pipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 3000, minKbps: 800, isWanPath: true });
  const idr80k = new Uint8Array(24 + 80000);
  idr80k[0] = 0x41; idr80k[1] = 0x4d; idr80k[2] = 0x01;
  idr80k[3] = encFlagsA({ keyframe: true, hasConfig: true, codec: 'hevc' });
  t2Clock += 100;
  t2Pipe.handleSidecarFrame(idr80k);
  t2Clock += 550; // past 400ms grace and >= 500ms window, but IDR occurred inside this window
  t2Pipe.handleSidecarFrame(deltaBuf);
  assert.equal(t2Reconfigs.length, 0, 'T2: IDR in window must NOT trigger false overshoot cut');
  // Now send 2 consecutive 500ms clean non-IDR overshoot windows (>1.3x of 3000 = >3900 kbps -> 280KB / 500ms = 4480 kbps)
  const heavyDelta = new Uint8Array(24 + 280000);
  heavyDelta[0] = 0x41; heavyDelta[1] = 0x4d; heavyDelta[2] = 0x01;
  heavyDelta[3] = encFlagsA({ keyframe: false, hasConfig: false, codec: 'hevc' });
  t2Clock += 500;
  t2Pipe.handleSidecarFrame(heavyDelta); // window 1: 4480 kbps (> 3900), overshootStreak = 1
  t2Clock += 500;
  t2Pipe.handleSidecarFrame(heavyDelta); // window 2: 4480 kbps (> 3900), overshootStreak = 2 -> 0.90x cut (2700)
  assert.equal(t2Reconfigs.length, 1, 'T2: 2 consecutive clean overshoot windows must apply gentle 0.90x cut');
  assert.equal(t2Reconfigs[0], 2700);
  // RTT spike 500ms later must be blocked by shared lastRttAdjustAt cooldown (no 0.55x double-tap)
  t2Clock += 500;
  assert.equal(t2Pipe.handleRttFeedback(250), null, 'T2: RTT spike within 2.5s of overshoot cut must not double-tap');

  // T3: In-flight IDR with 60KB bufferedAmount must NOT bypass bloatStreak
  let t3Clock = 700000;
  const t3Dc = { readyState: 'open', bufferedAmount: 60 * 1024, sent: [], send(b) { this.sent.push(b); } };
  const t3Pipe = createMachHostPipeline({
    getDataChannel: () => t3Dc,
    nowFn: () => t3Clock,
  });
  t3Pipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 4000, minKbps: 800, isWanPath: true });
  t3Pipe.handleRttFeedback(40);
  t3Clock += 200;
  t3Pipe.handleSidecarFrame(idr80k);
  t3Clock += 150; // still inside 400ms keyframe grace, bufferedAmount=60KB
  assert.equal(t3Pipe.handleRttFeedback(110), null, 'T3: single RTT spike with 60KB IDR in flight must NOT bypass bloatStreak');

  // T4: Dual-stack LAN IPv6 at 4ms / 0ms / null RTT is NOT WAN; LAN requires 4x >30ms to enter WAN and recovers after 6x <=15ms
  assert.equal(
    isWanCandidatePath({ localIp: '240e:390:1234::1', remoteIp: '240e:390:1234::2', localType: 'host', remoteType: 'host', rttMs: 4 }),
    false,
    'T4: local dual-stack global IPv6 at 4ms RTT must stay LAN'
  );
  assert.equal(
    isWanCandidatePath({ localIp: '240e:390:1234::1', remoteIp: '240e:390:1234::2', localType: 'host', remoteType: 'host', rttMs: 0 }),
    false,
    'T4: sub-ms gigabit LAN global IPv6 (rttMs=0) must stay LAN'
  );
  assert.equal(
    isWanCandidatePath({ localIp: '240e:390:1234::1', remoteIp: '240e:390:1234::2', localType: 'host', remoteType: 'host', rttMs: null }),
    false,
    'T4: unsampled first-hop global IPv6 (rttMs=null) must not prematurely lock WAN'
  );
  assert.equal(
    isWanCandidatePath({ localIp: '100.127.63.64', remoteIp: '100.80.1.2', localType: 'host', remoteType: 'host', rttMs: 4 }),
    true,
    'T4: Tailscale overlay address must still be classified as WAN'
  );
  let t4Clock = 800000;
  const t4Pipe = createMachHostPipeline({ getDataChannel: () => idleDc, nowFn: () => t4Clock });
  t4Pipe.configure({ bitrateKbps: 60000, initialBitrateKbps: 12000, minKbps: 800, isWanPath: false });
  for (let i = 0; i < 3; i++) {
    t4Clock += 2000;
    t4Pipe.handleRttFeedback(35);
  }
  assert.equal(t4Pipe.getStats().isWanPath, false, 'T4: 3 samples >30ms must not prematurely lock LAN into WAN');
  t4Clock += 2000;
  t4Pipe.handleRttFeedback(35);
  assert.equal(t4Pipe.getStats().isWanPath, true, 'T4: 4 consecutive >30ms samples promote to WAN');
  for (let i = 0; i < 6; i++) {
    t4Clock += 2000;
    t4Pipe.handleRttFeedback(10);
  }
  assert.equal(t4Pipe.getStats().isWanPath, false, 'T4: 6 consecutive <=15ms clean samples reversibly recover LAN');

  // T5: Micro-reorder grace (<=20ms) commits both frames in order with 0 PLI, and WebCodecs maxQueueSize=2 accepts 2 queued frames
  let t5Clock = 900000;
  const t5Frames = [];
  const t5Plis = [];
  const t5Reasm = createPhaseAReasm({
    nowFn: () => t5Clock,
    onFrame: (f) => t5Frames.push(f.frameId),
    onRequestPli: (e) => t5Plis.push(e.reason),
  });
  const kfFlags = encFlagsA({ keyframe: true, hasConfig: true, codec: 'hevc' });
  const dfFlags = encFlagsA({ keyframe: false, hasConfig: false, codec: 'hevc' });
  const f1Pkts = fragPhaseA(new Uint8Array(100), { frameId: 1, ptsUs: 1000, width: 1920, height: 1080, flags: kfFlags, maxPayloadBytes: 1200 });
  t5Reasm.pushPacket(f1Pkts[0]); // commit keyframe 1
  const f2Pkts = fragPhaseA(new Uint8Array(2400), { frameId: 2, ptsUs: 17000, width: 1920, height: 1080, flags: dfFlags, maxPayloadBytes: 1200 });
  const f3Pkts = fragPhaseA(new Uint8Array(100), { frameId: 3, ptsUs: 33000, width: 1920, height: 1080, flags: dfFlags, maxPayloadBytes: 1200 });
  t5Clock += 16;
  t5Reasm.pushPacket(f2Pkts[0]); // Frame 2 frag 0/2 arrives
  t5Clock += 5;
  t5Reasm.pushPacket(f3Pkts[0]); // Frame 3 completes 5ms early -> held within <=20ms grace
  t5Clock += 8;
  t5Reasm.pushPacket(f2Pkts[1]); // Frame 2 frag 1/2 arrives (13ms < 20ms) -> commits Frame 2 then Frame 3 immediately
  assert.deepEqual(t5Frames, [1, 2, 3], 'T5: micro-reordered frames within 20ms must flush in exact order');
  assert.equal(t5Plis.length, 0, 'T5: micro-reordered frames within 20ms must emit 0 PLI');

  // Verify default maxQueueSize=2 does not drop at decodeQueueSize===2
  const t5PliDec = [];
  class T5MockDecoder {
    constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 2; }
    configure() { this.state = 'configured'; }
    decode() {}
    close() { this.state = 'closed'; }
  }
  class T5MockChunk { constructor(o) { Object.assign(this, o); } }
  const t5Dec = createMachWebCodecsDecoder({
    canvas: { width: 0, height: 0, getContext: () => null },
    VideoDecoderCtor: T5MockDecoder,
    EncodedVideoChunkCtor: T5MockChunk,
    onRequestPli: (r) => t5PliDec.push(r),
  });
  t5Dec.configure({ codec: 'hevc', width: 1920, height: 1080 });
  t5Dec.decodeFrame({ keyframe: true, ptsUs: 1000, data: new Uint8Array([0, 0, 0, 1, 0x40]) });
  t5Dec.decodeFrame({ keyframe: false, ptsUs: 17000, data: new Uint8Array([0, 0, 0, 1, 0x02]) });
  assert.equal(t5Dec.getStats().droppedQueueFrames, 0, 'T5: decodeQueueSize===2 must NOT trigger false decoder_queue_overflow');
  assert.equal(t5PliDec.length, 0);

  // T5b: Duplicate packet for a readyFrame must NOT create orphan slot; frame_gap/triggerPli clears readyFrames with zero double-PLI
  let t5bClock = 950000;
  const t5bPlis = [];
  const t5bReasm = createPhaseAReasm({
    nowFn: () => t5bClock,
    setTimerFn: () => 1,
    clearTimerFn: () => {},
    onRequestPli: (e) => t5bPlis.push(e.reason),
  });
  const bf1 = fragPhaseA(new Uint8Array(100), { frameId: 10, ptsUs: 1000, width: 1920, height: 1080, flags: kfFlags, maxPayloadBytes: 1200 });
  t5bReasm.pushPacket(bf1[0]);
  const bf2 = fragPhaseA(new Uint8Array(2400), { frameId: 11, ptsUs: 17000, width: 1920, height: 1080, flags: dfFlags, maxPayloadBytes: 1200 });
  const bf3 = fragPhaseA(new Uint8Array(100), { frameId: 12, ptsUs: 33000, width: 1920, height: 1080, flags: dfFlags, maxPayloadBytes: 1200 });
  t5bClock += 10;
  t5bReasm.pushPacket(bf2[0]); // Frame 11 frag 0/2
  t5bClock += 4;
  t5bReasm.pushPacket(bf3[0]); // Frame 12 enters readyFrames
  t5bReasm.pushPacket(bf3[0]); // Duplicate Frame 12 packet -> must be ignored without creating orphan slot
  assert.equal(t5bReasm.getStats().pendingSlots, 1, 'T5b: duplicate packet for readyFrame must not create orphan slot');
  // Expire Frame 11 past 20ms grace and feed a new frame -> single frame_gap PLI, readyFrames cleared
  t5bClock += 25;
  const bf4 = fragPhaseA(new Uint8Array(100), { frameId: 13, ptsUs: 50000, width: 1920, height: 1080, flags: dfFlags, maxPayloadBytes: 1200 });
  t5bReasm.pushPacket(bf4[0]);
  assert.equal(t5bPlis.length, 1, 'T5b: frame_gap must emit exactly 1 PLI and clear readyFrames');

  // Phase B static contract checks (B1 safe long GOP, B2 AV1-safe QP + no runtime AVEncCommonBufferSize + 5% deadband, B3 desktop-update gate)
  const encMfPhaseB = fs.readFileSync(
    path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'encoder_mf.cpp'),
    'utf8'
  );
  assert.ok(encMfPhaseB.includes('fps * 60u'), 'B1: encoder_mf.cpp must configure safe 60s long GOP');
  assert.ok(!encMfPhaseB.includes('0xFFFFFFFFu'), 'B1: encoder_mf.cpp must not blindly pass 0xFFFFFFFFu to AVEncMPVGOPSize');
  assert.ok(encMfPhaseB.includes('outSubtype != MFVideoFormat_AV1'), 'B2: encoder_mf.cpp must never apply 0..51 QP bounds to AV1');
  assert.ok(encMfPhaseB.includes('GetParameterRange'), 'B2: encoder_mf.cpp must validate QP range <= 51 before setting');
  const updateBrBlock = encMfPhaseB.slice(
    encMfPhaseB.indexOf('bool MfHardwareEncoder::updateBitrateKbps'),
    encMfPhaseB.indexOf('bool MfHardwareEncoder::createInputSample')
  );
  assert.ok(updateBrBlock.length > 0, 'B2: updateBitrateKbps block must exist');
  assert.ok(
    !updateBrBlock.includes('setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonBufferSize'),
    'B2: updateBitrateKbps must NOT overwrite CODECAPI_AVEncCommonBufferSize at runtime'
  );
  const mainCppPhaseB = fs.readFileSync(
    path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'main.cpp'),
    'utf8'
  );
  assert.ok(mainCppPhaseB.includes('lastFrameHadDesktopUpdate()'), 'B3: main.cpp must gate static clarity refresh on real desktop updates');
  assert.ok(mainCppPhaseB.includes('\\"idrAuto\\"'), 'Phase B stats must emit idrAuto / idrForced / bitrateUpdates / reinitCount');

  // T9: Phase 2 Sidecar C++20 contract assertions (500kbps floor, 32KB WAN VBV, 105% WAN CBR cap, WAN MaxQP=46 w/ AV1 guard, LAN-only B3 IDR, encMs/drainTimeouts stats)
  assert.ok(encMfPhaseB.includes('32u * 1024u'), 'T9: encoder_mf.cpp must tighten WAN VBV floor to 32KB');
  assert.ok(encMfPhaseB.includes('105u'), 'T9: encoder_mf.cpp must tighten WAN CBR maxBitrate to 105%');
  assert.ok(updateBrBlock.includes('500u'), 'T9: updateBitrateKbps must unlock 500kbps floor');
  assert.ok(encMfPhaseB.includes('wanMode_ ? 46u : 42u'), 'T9: encoder_mf.cpp must relax WAN MaxQP to 46 while keeping LAN at 42');
  assert.ok(encMfPhaseB.includes('lastEncodeMs_') && encMfPhaseB.includes('lastDrainTimedOut_'), 'T9: encoder_mf.cpp must track lastEncodeMs_ and lastDrainTimedOut_');
  assert.ok(mainCppPhaseB.includes('\\"minBitrateKbps\\":500'), 'T9: main.cpp --probe must advertise minBitrateKbps=500');
  assert.ok(mainCppPhaseB.includes('!activeWanMode && status == airdesk::CaptureStatus::Timeout && staticRefreshArmed'), 'T9: main.cpp must gate B3 full-frame static IDR to LAN (!activeWanMode)');
  assert.ok(
    mainCppPhaseB.includes('\\"avgEncMs\\"') && mainCppPhaseB.includes('\\"maxEncMs\\"') && mainCppPhaseB.includes('\\"drainTimeouts\\"'),
    'T9: main.cpp 1s stats must emit avgEncMs, maxEncMs, and drainTimeouts'
  );

  // T6: Stale 22s ICE STUN RTT deduplication + fresh diag:rx.rttMs takeover + WAN 0.25 light-motion ramp
  const { createMachRttSourceTracker } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  const rttTracker = createMachRttSourceTracker({ iceFreshTimeoutMs: 1500 });
  let t6Clock = 1000000;
  const t6Pipe = createMachHostPipeline({ getDataChannel: () => idleDc, nowFn: () => t6Clock });
  t6Pipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2912, minKbps: 800, isWanPath: true });
  // Establish clean 46ms baseline
  const s0 = rttTracker.onIcePairStats({ pairId: 'p1', currentRoundTripTime: 0.046, responsesReceived: 10, nowMs: t6Clock });
  assert.equal(s0.fresh, true);
  t6Pipe.handleRttFeedback(s0.rttMs);
  // Real-world replay: 1 transient 118ms spike on STUN response #11, then frozen at 118ms for 22s while app ping recovers to 52ms
  t6Clock += 2000;
  const sSpike = rttTracker.onIcePairStats({ pairId: 'p1', currentRoundTripTime: 0.118, responsesReceived: 11, nowMs: t6Clock });
  assert.equal(sSpike.fresh, true);
  t6Pipe.handleRttFeedback(sSpike.rttMs); // bloatStreak = 1 (single spike, no cut)
  // Same tick app ping must be suppressed (within 1.5s of fresh ICE sample)
  assert.equal(rttTracker.onAppRttSample({ rttMs: 121, nowMs: t6Clock + 200 }).accept, false);
  // Next 8 ticks (16s): ICE responsesReceived stays 11 with stale 118ms, while fresh app ping reports 52ms
  for (let i = 0; i < 8; i++) {
    t6Clock += 2000;
    const stale = rttTracker.onIcePairStats({ pairId: 'p1', currentRoundTripTime: 0.118, responsesReceived: 11, nowMs: t6Clock });
    assert.equal(stale.fresh, false, 'T6: unchanged responsesReceived must be rejected as stale ICE RTT');
    const app = rttTracker.onAppRttSample({ rttMs: 52, nowMs: t6Clock });
    assert.equal(app.accept, true, 'T6: fresh app ping RTT must take over once ICE STUN is >1.5s old');
    t6Pipe.handleRttFeedback(app.rttMs);
  }
  assert.ok(
    t6Pipe.getStats().currentBitrateKbps >= 2912,
    'T6: 22s stale ICE 118ms spike must NEVER slash bitrate down toward 800kbps when live ping RTT recovered to 52ms'
  );
  // Next genuine STUN response #12 must be accepted even if RTT value is unchanged
  t6Clock += 2000;
  const sNext = rttTracker.onIcePairStats({ pairId: 'p1', currentRoundTripTime: 0.052, responsesReceived: 12, nowMs: t6Clock });
  assert.equal(sNext.fresh, true, 'T6: incremented responsesReceived must mark ICE sample fresh');

  // Light interactive desktop motion (~30% of 2600 = ~780 kbps) must ramp above 2600 kbps on clean WAN
  let lightClock = 1100000;
  const lightPipe = createMachHostPipeline({ getDataChannel: () => idleDc, nowFn: () => lightClock });
  lightPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2600, minKbps: 800, isWanPath: true });
  const lightFrame = new Uint8Array(24 + 50000); // 50KB per 500ms = ~800 kbps (~31% of 2600)
  lightFrame[0] = 0x41; lightFrame[1] = 0x4d; lightFrame[2] = 0x01;
  lightFrame[3] = encodeAmf1Flags({ keyframe: false, hasConfig: false, codec: 'hevc' });
  lightPipe.handleSidecarFrame(lightFrame);
  lightClock += 500;
  lightPipe.handleSidecarFrame(lightFrame);
  lightClock += 2600;
  lightPipe.handleRttFeedback(48);
  lightClock += 2600;
  const lightUp = lightPipe.handleRttFeedback(48);
  assert.ok(
    lightUp && lightUp.action === 'step_up' && lightUp.bitrateKbps > 2600,
    'T6: light desktop interaction (~31% tx) must ramp above 2600 kbps on clean WAN'
  );

  // T7-1..T7-5: Mach WebCodecs Decoder burst-aware overload, PLI cooldown/watchdog, Drop-Stale coalescing & timestamp Ring-Map
  {
    const makeMockFrame = (ts, tracker) => {
      const f = {
        timestamp: ts,
        displayWidth: 1920,
        displayHeight: 1080,
        closed: false,
        close() {
          if (!this.closed) {
            this.closed = true;
            tracker.closed += 1;
          }
        },
      };
      tracker.created += 1;
      return f;
    };

    // T7-1: DERP 8-frame burst (decodeQueueSize 1..8) must NOT drop or emit PLI
    let t71Now = 10000;
    const t71Plis = [];
    let t71Inst = null;
    class T71Decoder {
      constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 0; t71Inst = this; }
      configure() { this.state = 'configured'; }
      reset() { this.state = 'unconfigured'; }
      decode() {}
      close() { this.state = 'closed'; }
    }
    class T71Chunk { constructor(o) { Object.assign(this, o); } }
    const t71Dec = createMachWebCodecsDecoder({
      canvas: { width: 0, height: 0, getContext: () => null },
      VideoDecoderCtor: T71Decoder,
      EncodedVideoChunkCtor: T71Chunk,
      nowMs: () => t71Now,
      onRequestPli: (r) => t71Plis.push(r),
    });
    t71Dec.configure({ codec: 'hevc', width: 1920, height: 1080 });
    assert.equal(t71Dec.decodeFrame({ keyframe: true, ptsUs: 1000, data: new Uint8Array([0, 0, 0, 1]) }), true);
    for (let q = 1; q <= 8; q++) {
      t71Inst.decodeQueueSize = q;
      t71Now += 5;
      assert.equal(
        t71Dec.decodeFrame({ keyframe: false, ptsUs: 1000 + q * 16667, data: new Uint8Array([0, 0, 0, 1, q]) }),
        true,
        `T7-1: burst q=${q} must be accepted without false overflow`
      );
    }
    assert.equal(t71Dec.getStats().droppedQueueFrames, 0, 'T7-1: 8-frame DERP burst must have 0 droppedQueueFrames');
    assert.equal(t71Plis.length, 0, 'T7-1: 8-frame DERP burst must emit 0 PLI');
    t71Dec.close();

    // T7-2: Sustained backlog (q=4 for >= 150ms) must trigger decoder_queue_overflow PLI
    let t72Now = 20000;
    const t72Plis = [];
    let t72Inst = null;
    class T72Decoder {
      constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 0; t72Inst = this; }
      configure() { this.state = 'configured'; }
      reset() { this.state = 'unconfigured'; }
      decode() {}
      close() { this.state = 'closed'; }
    }
    const t72Dec = createMachWebCodecsDecoder({
      canvas: { width: 0, height: 0, getContext: () => null },
      VideoDecoderCtor: T72Decoder,
      EncodedVideoChunkCtor: T71Chunk,
      nowMs: () => t72Now,
      onRequestPli: (r) => t72Plis.push(r),
    });
    t72Dec.configure({ codec: 'hevc', width: 1920, height: 1080 });
    t72Dec.decodeFrame({ keyframe: true, ptsUs: 1000, data: new Uint8Array([0, 0, 0, 1]) });
    t72Inst.decodeQueueSize = 4;
    assert.equal(t72Dec.decodeFrame({ keyframe: false, ptsUs: 17000, data: new Uint8Array([1]) }), true);
    t72Now += 100;
    assert.equal(t72Dec.decodeFrame({ keyframe: false, ptsUs: 33000, data: new Uint8Array([2]) }), true);
    t72Now += 60; // total 160ms >= 150ms
    assert.equal(t72Dec.decodeFrame({ keyframe: false, ptsUs: 50000, data: new Uint8Array([3]) }), false);
    assert.equal(t72Dec.getStats().droppedQueueFrames, 1, 'T7-2: sustained q=4 >=150ms must drop 1 frame');
    assert.deepEqual(t72Plis, ['decoder_queue_overflow'], 'T7-2: sustained q=4 >=150ms must trigger decoder_queue_overflow PLI');
    t72Dec.close();

    // T7-3: PLI cooldown (1000ms) + hardAbortQueueSize (>16) deferred PLI + awaitingKey watchdog anti-deadlock
    let t73Now = 30000;
    const t73Plis = [];
    const t73Timers = new Map();
    let t73NextTid = 1;
    let t73Inst = null;
    class T73Decoder {
      constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 0; t73Inst = this; }
      configure() { this.state = 'configured'; }
      reset() { this.state = 'unconfigured'; }
      decode() {}
      close() { this.state = 'closed'; }
    }
    const t73Dec = createMachWebCodecsDecoder({
      canvas: { width: 0, height: 0, getContext: () => null },
      VideoDecoderCtor: T73Decoder,
      EncodedVideoChunkCtor: T71Chunk,
      nowMs: () => t73Now,
      setTimerFn: (fn, ms) => { const id = t73NextTid++; t73Timers.set(id, { fn, at: t73Now + ms }); return id; },
      clearTimerFn: (id) => { t73Timers.delete(id); },
      onRequestPli: (r) => t73Plis.push(r),
    });
    t73Dec.configure({ codec: 'hevc', width: 1920, height: 1080 });
    t73Dec.decodeFrame({ keyframe: true, ptsUs: 1000, data: new Uint8Array([0, 0, 0, 1]) });
    // First burst overflow (q=9) -> immediate PLI #1
    t73Inst.decodeQueueSize = 9;
    assert.equal(t73Dec.decodeFrame({ keyframe: false, ptsUs: 17000, data: new Uint8Array([1]) }), false);
    assert.equal(t73Plis.length, 1);
    // Recover via keyframe within cooldown (t+200ms)
    t73Now += 200;
    t73Inst.decodeQueueSize = 0;
    assert.equal(t73Dec.decodeFrame({ keyframe: true, ptsUs: 33000, data: new Uint8Array([0, 0, 0, 1]) }), true);
    // Within 1000ms cooldown, extreme q=17 -> drops & sets awaitingKey=true WITHOUT immediate PLI spam, schedules deferred PLI
    t73Now += 100;
    t73Inst.decodeQueueSize = 17;
    assert.equal(t73Dec.decodeFrame({ keyframe: false, ptsUs: 50000, data: new Uint8Array([2]) }), false);
    assert.equal(t73Plis.length, 1, 'T7-3: hardAbort during cooldown must not spam immediate PLI');
    assert.equal(t73Timers.size, 1, 'T7-3: hardAbort during cooldown must schedule deferred PLI timer');
    // Fire deferred PLI at cooldown expiry
    const [tid, entry] = t73Timers.entries().next().value;
    t73Timers.delete(tid);
    t73Now = entry.at;
    entry.fn();
    assert.equal(t73Plis.length, 2, 'T7-3: deferred PLI must fire when cooldown expires');
    // If still awaitingKey after 1200ms with deltas arriving, watchdog must re-emit PLI
    t73Now += 1250;
    t73Inst.decodeQueueSize = 0;
    assert.equal(t73Dec.decodeFrame({ keyframe: false, ptsUs: 66000, data: new Uint8Array([3]) }), false);
    assert.equal(t73Plis[2], 'awaiting_key_watchdog', 'T7-3: awaitingKey watchdog must prevent deadlock');
    // Keyframe recovers cleanly
    assert.equal(t73Dec.decodeFrame({ keyframe: true, ptsUs: 83000, data: new Uint8Array([0, 0, 0, 1]) }), true);
    t73Dec.close();

    // T7-4: Render Drop-Stale coalescing & zero VideoFrame leak (normal burst + configure + close + webglcontextlost)
    let t74Now = 40000;
    let t74Draws = 0;
    const t74Frames = { created: 0, closed: 0 };
    let t74Inst = null;
    class T74Decoder {
      constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 0; t74Inst = this; }
      configure() { this.state = 'configured'; }
      reset() { this.state = 'unconfigured'; }
      decode() {}
      close() { this.state = 'closed'; }
    }
    const t74Canvas2d = {
      width: 0,
      height: 0,
      getContext(type) {
        if (type === '2d') return { drawImage() { t74Draws += 1; } };
        return null;
      },
    };
    const t74Dec = createMachWebCodecsDecoder({
      canvas: t74Canvas2d,
      VideoDecoderCtor: T74Decoder,
      EncodedVideoChunkCtor: T71Chunk,
      preferWebGl2: false,
      nowMs: () => t74Now,
      setTimerFn: () => 1,
      clearTimerFn: () => {},
    });
    t74Dec.configure({ codec: 'hevc', width: 1920, height: 1080 });
    // Burst of 3 frames with q>0 -> coalesced, 0 draws; 4th frame with q===0 -> 1 draw, all 4 closed
    t74Inst.decodeQueueSize = 3;
    t74Inst.init.output(makeMockFrame(1000, t74Frames));
    t74Inst.decodeQueueSize = 2;
    t74Inst.init.output(makeMockFrame(2000, t74Frames));
    t74Inst.decodeQueueSize = 1;
    t74Inst.init.output(makeMockFrame(3000, t74Frames));
    assert.equal(t74Draws, 0, 'T7-4: intermediate burst frames with q>0 must not draw synchronously');
    assert.equal(t74Frames.closed, 2, 'T7-4: superseded pending frames must close immediately');
    t74Inst.decodeQueueSize = 0;
    t74Inst.init.output(makeMockFrame(4000, t74Frames));
    assert.equal(t74Draws, 1, 'T7-4: final burst frame with q===0 must draw once');
    assert.equal(t74Frames.closed, 4, 'T7-4: all 4 VideoFrames must be closed with zero leak');
    assert.equal(t74Dec.getStats().coalescedFrames, 3, 'T7-4: coalescedFrames must equal 3');
    // configure() & close() must close any pending frame
    t74Inst.decodeQueueSize = 2;
    t74Inst.init.output(makeMockFrame(5000, t74Frames));
    t74Dec.configure({ codec: 'h264', width: 1920, height: 1080 });
    assert.equal(t74Frames.closed, 5, 'T7-4: configure() reset must close pending VideoFrame');
    t74Inst.decodeQueueSize = 2;
    t74Inst.init.output(makeMockFrame(6000, t74Frames));
    t74Dec.close();
    assert.equal(t74Frames.closed, 6, 'T7-4: close() must close pending VideoFrame');

    // webglcontextlost must close pending VideoFrame
    const glListeners = {};
    const mockGl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
      TEXTURE_2D: 5, TEXTURE_WRAP_S: 6, TEXTURE_WRAP_T: 7, CLAMP_TO_EDGE: 8,
      TEXTURE_MIN_FILTER: 9, TEXTURE_MAG_FILTER: 10, LINEAR: 11, TEXTURE0: 12,
      RGBA: 13, UNSIGNED_BYTE: 14, TRIANGLES: 15,
      createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true,
      createProgram: () => ({}), attachShader() {}, linkProgram() {}, getProgramParameter: () => true,
      createTexture: () => ({}), bindTexture() {}, texParameteri() {}, getUniformLocation: () => ({}),
      viewport() {}, useProgram() {}, activeTexture() {}, texImage2D() {}, uniform1i() {}, uniform2f() {},
      uniform1f() {}, drawArrays() {}, deleteTexture() {}, deleteProgram() {}, deleteShader() {},
    };
    const glCanvas = {
      width: 0, height: 0,
      getContext: (t) => (t === 'webgl2' ? mockGl : null),
      addEventListener: (ev, fn) => { glListeners[ev] = fn; },
      removeEventListener: (ev) => { delete glListeners[ev]; },
    };
    const glFrames = { created: 0, closed: 0 };
    const t74GlDec = createMachWebCodecsDecoder({
      canvas: glCanvas,
      VideoDecoderCtor: T74Decoder,
      EncodedVideoChunkCtor: T71Chunk,
      preferWebGl2: true,
      nowMs: () => t74Now,
      setTimerFn: () => 1,
      clearTimerFn: () => {},
    });
    t74GlDec.configure({ codec: 'hevc', width: 1920, height: 1080 });
    t74Inst.decodeQueueSize = 0;
    t74Inst.init.output(makeMockFrame(7000, glFrames)); // initializes WebGL2 & attaches webglcontextlost
    t74Inst.decodeQueueSize = 2;
    t74Inst.init.output(makeMockFrame(8000, glFrames)); // held as pendingFrame
    assert.equal(glFrames.closed, 1);
    glListeners.webglcontextlost({ preventDefault() {} });
    assert.equal(glFrames.closed, 2, 'T7-4: webglcontextlost must close pending VideoFrame');
    t74GlDec.close();

    // T7-5: timestamp Ring-Map (cap 64) measures true per-frame decode latency
    let t75Now = 50000;
    const t75Frames = { created: 0, closed: 0 };
    let t75Inst = null;
    class T75Decoder {
      constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 0; t75Inst = this; }
      configure() { this.state = 'configured'; }
      reset() { this.state = 'unconfigured'; }
      decode() {}
      close() { this.state = 'closed'; }
    }
    const t75Dec = createMachWebCodecsDecoder({
      canvas: { width: 0, height: 0, getContext: () => null },
      VideoDecoderCtor: T75Decoder,
      EncodedVideoChunkCtor: T71Chunk,
      nowMs: () => t75Now,
    });
    t75Dec.configure({ codec: 'hevc', width: 1920, height: 1080 });
    t75Dec.decodeFrame({ keyframe: true, ptsUs: 1000, data: new Uint8Array([0, 0, 0, 1]) });
    // Submit 70 frames (>64 cap), each 10ms apart
    for (let i = 1; i <= 70; i++) {
      t75Now += 10;
      t75Dec.decodeFrame({ keyframe: false, ptsUs: 1000 + i * 1000, data: new Uint8Array([i]) });
    }
    // Frame 68 was submitted at 50000 + 680 = 50680; now is 50700 -> advance +3ms -> true decodeMs = 23ms (not 3ms from lastSubmitAt!)
    t75Now += 3;
    t75Inst.init.output(makeMockFrame(1000 + 68 * 1000, t75Frames));
    assert.equal(t75Dec.getStats().lastDecodeMs, 23, 'T7-5: lastDecodeMs must match frame timestamp submit time, not overwritten lastSubmitAt');
    t75Dec.close();
  }

  // T8-1..T8-4: Dynamic WAN SCTP thresholds, PLI coalescing, mid-waterline anti-freeze, minBitrateKbps=500 & new telemetry
  {
    const makeFrameBuf = (isKey, payloadLen = 128) => {
      const b = new Uint8Array(24 + payloadLen);
      b[0] = 0x41; b[1] = 0x4d; b[2] = 0x01;
      b[3] = encodeAmf1Flags({ keyframe: isKey, hasConfig: isKey, codec: 'hevc' });
      return b;
    };

    // T8-1: Dynamic WAN thresholds at 800 kbps vs LAN zero regression
    let t81Clock = 2000000;
    const t81Dc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
    const t81Pipe = createMachHostPipeline({ getDataChannel: () => t81Dc, nowFn: () => t81Clock });
    t81Pipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 1000, minKbps: 800, isWanPath: true });
    // At 1000 kbps (125 KB/s), effStepDown = max(24KB, 15KB) = 24KB; 25KB triggers bp_cut (1000 -> 850)
    t81Dc.bufferedAmount = 25 * 1024;
    assert.equal(t81Pipe.handleSidecarFrame(makeFrameBuf(false)).sent, true, 'T8-1: 25KB < 32KB baseDeltaDrop must still send');
    assert.equal(t81Pipe.getStats().currentBitrateKbps, 850, 'T8-1: 25KB > 24KB effStepDown must trigger bp_cut at 800-1000 kbps WAN');
    // Send IDR -> enters 400ms keyframe grace where effDeltaDrop = 48KB -> 40KB must NOT drop
    t81Dc.bufferedAmount = 0;
    assert.equal(t81Pipe.handleSidecarFrame(makeFrameBuf(true, 20000)).sent, true);
    t81Clock += 100;
    t81Dc.bufferedAmount = 40 * 1024;
    assert.equal(t81Pipe.handleSidecarFrame(makeFrameBuf(false)).sent, true, 'T8-1: within 400ms keyframe grace at 850kbps, 40KB < 48KB must not drop');
    // Past 400ms grace: baseDeltaDrop = 32KB -> 34KB triggers backpressure_drop_delta
    t81Clock += 400;
    t81Dc.bufferedAmount = 34 * 1024;
    assert.equal(t81Pipe.handleSidecarFrame(makeFrameBuf(false)).reason, 'backpressure_drop_delta', 'T8-1: 34KB > 32KB baseDeltaDrop must drop delta on WAN');
    // LAN path: 200KB must neither step down nor drop
    const t81LanDc = { readyState: 'open', bufferedAmount: 200 * 1024, sent: [], send(b) { this.sent.push(b); } };
    const t81LanPipe = createMachHostPipeline({ getDataChannel: () => t81LanDc, nowFn: () => t81Clock });
    t81LanPipe.configure({ bitrateKbps: 40000, initialBitrateKbps: 20000, minKbps: 800, isWanPath: false });
    assert.equal(t81LanPipe.handleSidecarFrame(makeFrameBuf(false)).sent, true, 'T8-1: LAN 200KB must not drop');
    assert.equal(t81LanPipe.getStats().currentBitrateKbps, 20000, 'T8-1: LAN 200KB must not step down');

    // T8-2: Backpressure PLI coalescing (suppress external PLIs during needIdrAfterDrain, emit 1 merged IDR on drain)
    let t82Clock = 2100000;
    const t82Idrs = [];
    const t82Dc = { readyState: 'open', bufferedAmount: 40 * 1024, sent: [], send(b) { this.sent.push(b); } };
    const t82Pipe = createMachHostPipeline({
      getDataChannel: () => t82Dc,
      nowFn: () => t82Clock,
      onRequestIdr: (r) => t82Idrs.push(r),
    });
    t82Pipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 800, minKbps: 800, isWanPath: true });
    assert.equal(t82Pipe.handleSidecarFrame(makeFrameBuf(false)).reason, 'backpressure_drop_delta');
    t82Clock += 250;
    assert.equal(t82Pipe.handlePli('frame_gap'), false, 'T8-2: external frame_gap PLI must be suppressed during needIdrAfterDrain');
    t82Clock += 250;
    assert.equal(t82Pipe.handlePli('decoder_queue_overflow'), false, 'T8-2: external overflow PLI must be suppressed during needIdrAfterDrain');
    assert.equal(t82Idrs.length, 0, 'T8-2: 0 IDR emitted while queue still congested');
    // Drain below effDrainResume (8KB) -> emits single merged IDR
    t82Dc.bufferedAmount = 4 * 1024;
    t82Clock += 50;
    assert.equal(t82Pipe.handleSidecarFrame(makeFrameBuf(false)).reason, 'awaiting_idr_after_drop');
    assert.deepEqual(t82Idrs, ['backpressure_drain'], 'T8-2: drain below 8KB must emit exactly 1 merged IDR');

    // T8-2b: When lastPliAt is < 200ms ago, throttled backpressure_drain must NOT burn 1500ms cooldown;
    // once >200ms passes it emits immediately and records into machNative.timeline
    let t82bClock = 2150000;
    const t82bIdrs = [];
    const t82bDc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
    const t82bPipe = createMachHostPipeline({
      getDataChannel: () => t82bDc,
      nowFn: () => t82bClock,
      onRequestIdr: (r) => t82bIdrs.push(r),
    });
    t82bPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 800, minKbps: 800, isWanPath: true });
    // Fire an unthrottled PLI at t=0 -> sets lastPliAt = t82bClock
    assert.equal(t82bPipe.handlePli('manual_refresh'), true);
    assert.deepEqual(t82bIdrs, ['manual_refresh']);
    // 50ms later, queue spikes and drops delta -> needIdrAfterDrain=true
    t82bClock += 50;
    t82bDc.bufferedAmount = 40 * 1024;
    assert.equal(t82bPipe.handleSidecarFrame(makeFrameBuf(false)).reason, 'backpressure_drop_delta');
    // 50ms later (total 100ms < 200ms pliThrottleMs), queue drains below 8KB -> throttled, must NOT lock 1500ms cooldown
    t82bClock += 50;
    t82bDc.bufferedAmount = 4 * 1024;
    assert.equal(t82bPipe.handleSidecarFrame(makeFrameBuf(false)).reason, 'awaiting_idr_after_drop');
    assert.equal(t82bIdrs.length, 1, 'T8-2b: within 200ms pliThrottleMs, backpressure_drain must be throttled');
    // Advance +120ms (total 220ms >= 200ms, well under 1500ms) -> must immediately emit backpressure_drain
    t82bClock += 120;
    assert.equal(t82bPipe.handleSidecarFrame(makeFrameBuf(false)).reason, 'awaiting_idr_after_drop');
    assert.deepEqual(t82bIdrs, ['manual_refresh', 'backpressure_drain'], 'T8-2b: throttled drain PLI must not burn 1500ms cooldown');
    // Advance +500ms to flush timeline sample and verify backpressure_drain is recorded
    t82bClock += 500;
    t82bPipe.handleSidecarFrame(makeFrameBuf(false));
    const t82bTl = t82bPipe.getTimeline(5);
    assert.ok(
      t82bTl.some((s) => s.pliRxCount >= 1 && s.lastPliReason === 'backpressure_drain'),
      'T8-2b: backpressure_drain must be recorded in machNative.timeline for A/B parity'
    );

    // T8-3: Mid-waterline PLI anti-freeze (buffered=28KB > 24KB effStepDown, < 32KB baseDeltaDrop, needIdrAfterDrain=false)
    let t83Clock = 2200000;
    const t83IdrsA = [];
    const t83DcA = { readyState: 'open', bufferedAmount: 28 * 1024, sent: [], send(b) { this.sent.push(b); } };
    const t83PipeA = createMachHostPipeline({
      getDataChannel: () => t83DcA,
      nowFn: () => t83Clock,
      onRequestIdr: (r) => t83IdrsA.push(r),
    });
    t83PipeA.configure({ bitrateKbps: 12000, initialBitrateKbps: 800, minKbps: 800, isWanPath: true });
    assert.equal(t83PipeA.handlePli('frame_gap'), false, 'T8-3a: PLI at 28KB > 24KB effStepDown must be deferred');
    assert.equal(t83IdrsA.length, 0);
    // Drop to 6KB (< 8KB effDrainResume) -> next frame immediately flushes deferred PLI
    t83DcA.bufferedAmount = 6 * 1024;
    t83Clock += 50;
    t83PipeA.handleSidecarFrame(makeFrameBuf(false));
    assert.deepEqual(t83IdrsA, ['frame_gap'], 'T8-3a: dropping below 8KB must immediately flush deferred PLI');

    // T8-3b: Hovering at 20KB (between 8KB and 24KB) for >= 600ms -> force-emits deferred PLI
    let t83ClockB = 2300000;
    const t83IdrsB = [];
    const t83DcB = { readyState: 'open', bufferedAmount: 28 * 1024, sent: [], send(b) { this.sent.push(b); } };
    const t83PipeB = createMachHostPipeline({
      getDataChannel: () => t83DcB,
      nowFn: () => t83ClockB,
      onRequestIdr: (r) => t83IdrsB.push(r),
    });
    t83PipeB.configure({ bitrateKbps: 12000, initialBitrateKbps: 800, minKbps: 800, isWanPath: true });
    assert.equal(t83PipeB.handlePli('frame_gap'), false);
    t83DcB.bufferedAmount = 20 * 1024;
    t83ClockB += 300;
    t83PipeB.handleSidecarFrame(makeFrameBuf(false));
    assert.equal(t83IdrsB.length, 0, 'T8-3b: must wait before 600ms timeout while hovering at 20KB');
    t83ClockB += 350; // total 650ms >= 600ms
    t83PipeB.handleSidecarFrame(makeFrameBuf(false));
    assert.deepEqual(t83IdrsB, ['frame_gap'], 'T8-3b: hovering <=24KB for >=600ms must force-flush deferred PLI');

    // T8-4: Forward-compat minKbps=800 default vs explicit minKbps=500 + reorderGrace stats + sanitizeRxDiag passthrough
    let t84Clock = 2400000;
    const t84Dc = { readyState: 'open', bufferedAmount: 40 * 1024, sent: [], send(b) { this.sent.push(b); } };
    const t84PipeDef = createMachHostPipeline({ getDataChannel: () => t84Dc, nowFn: () => t84Clock });
    t84PipeDef.configure({ bitrateKbps: 12000, initialBitrateKbps: 800, isWanPath: true });
    t84PipeDef.handleSidecarFrame(makeFrameBuf(false));
    assert.equal(t84PipeDef.getStats().currentBitrateKbps, 800, 'T8-4: default minKbps=800 must clamp at 800 for legacy sidecar compat');

    const t84Pipe500 = createMachHostPipeline({ getDataChannel: () => t84Dc, nowFn: () => t84Clock });
    t84Pipe500.configure({ bitrateKbps: 12000, initialBitrateKbps: 700, minKbps: 500, isWanPath: true });
    t84Pipe500.handleSidecarFrame(makeFrameBuf(false));
    assert.equal(t84Pipe500.getStats().currentBitrateKbps, 595, 'T8-4: explicit minKbps=500 must allow step-down below 800');

    // Reassembler reorderGraceTriggers & reorderGraceMaxWaitMs
    const {
      createMachFrameReassembler: createT84Reasm,
      fragmentMachFrame: fragT84,
    } = await import('../renderer/engines/mach/mach-packet.mjs');
    let t84ReasmClock = 2500000;
    const t84Reasm = createT84Reasm({
      nowFn: () => t84ReasmClock,
      setTimerFn: () => 1,
      clearTimerFn: () => {},
    });
    const kFlags = encodeAmf1Flags({ keyframe: true, hasConfig: true, codec: 'hevc' });
    const dFlags = encodeAmf1Flags({ keyframe: false, hasConfig: false, codec: 'hevc' });
    const p1 = fragT84(new Uint8Array(64), { frameId: 1, ptsUs: 1000, width: 1920, height: 1080, flags: kFlags, maxPayloadBytes: 1200 });
    const p2 = fragT84(new Uint8Array(2400), { frameId: 2, ptsUs: 17000, width: 1920, height: 1080, flags: dFlags, maxPayloadBytes: 1200 });
    const p3 = fragT84(new Uint8Array(64), { frameId: 3, ptsUs: 33000, width: 1920, height: 1080, flags: dFlags, maxPayloadBytes: 1200 });
    t84Reasm.pushPacket(p1[0]);
    t84ReasmClock += 5;
    t84Reasm.pushPacket(p2[0]); // frame 2 frag 0/2
    t84ReasmClock += 4;
    t84Reasm.pushPacket(p3[0]); // frame 3 completes early -> held in grace
    t84ReasmClock += 9;
    t84Reasm.pushPacket(p2[1]); // frame 2 completes -> flushes frame 3 after 9ms wait
    const rStats84 = t84Reasm.getStats();
    assert.equal(rStats84.reorderGraceTriggers, 1, 'T8-4: reorderGraceTriggers must increment to 1');
    assert.equal(rStats84.reorderGraceMaxWaitMs, 9, 'T8-4: reorderGraceMaxWaitMs must record 9ms');

    // encoder-diagnostics.cjs sanitizeRxDiag passthrough
    const { updateEncoderDiagnostics, clearEncoderDiagnostics } = require('../electron/modules/encoder-diagnostics.cjs');
    const snap84 = updateEncoderDiagnostics({
      pipeline: 'mach_native',
      rx: {
        rxFps: 60,
        reorderGraceTriggers: 3,
        reorderGraceMaxWaitMs: 14,
        coalescedFrames: 5,
      },
    });
    assert.equal(snap84.rx.reorderGraceTriggers, 3, 'T8-4: sanitizeRxDiag must pass reorderGraceTriggers');
    assert.equal(snap84.rx.reorderGraceMaxWaitMs, 14, 'T8-4: sanitizeRxDiag must pass reorderGraceMaxWaitMs');
    assert.equal(snap84.rx.coalescedFrames, 5, 'T8-4: sanitizeRxDiag must pass coalescedFrames');
    clearEncoderDiagnostics();

    // T8-5: Phase 1.5 precision收口 — bp_cut ceiling/safeCap, rtt_idle_jitter drop guard, high-RTT WAN 1400kbps static heal cap
    // T8-5a: bp_cut sets congestionCeilingKbps (<= 1.05x) and caps post-clear static self-heal at <= 1.15x
    let t85aClock = 3000000;
    const t85aDc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
    const t85aPipe = createMachHostPipeline({ getDataChannel: () => t85aDc, nowFn: () => t85aClock });
    t85aPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 1600, minKbps: 800, isWanPath: true });
    // Establish static low-traffic sample (sentFrames > 0, tiny actualTxKbps) & 48ms baseline RTT
    t85aPipe.handleSidecarFrame(makeFrameBuf(false, 64));
    t85aClock += 600;
    t85aPipe.handleSidecarFrame(makeFrameBuf(false, 64));
    t85aPipe.handleRttFeedback(48);
    // Trigger bp_cut via bufferedAmount > effStepDown (1600kbps -> 200KB/s -> 24KB effStepDown; 26KB < 32KB baseDeltaDrop)
    t85aClock += 2600;
    t85aDc.bufferedAmount = 26 * 1024;
    t85aPipe.handleSidecarFrame(makeFrameBuf(false, 64));
    const afterBp = t85aPipe.getStats();
    const expectedNewBr = Math.round(1600 * 0.85); // 1360
    assert.equal(afterBp.currentBitrateKbps, expectedNewBr, 'T8-5a: bp_cut must step down 1600 -> 1360');
    assert.ok(
      afterBp.congestionCeilingKbps !== null && afterBp.congestionCeilingKbps <= Math.round(expectedNewBr * 1.05),
      'T8-5a: bp_cut must establish congestionCeilingKbps <= 1.05x newBitrate'
    );
    // Drain & wait >20s clean static RTT so congestionCeilingKbps clears; static self-heal must stay <= 1.15x (1564)
    t85aDc.bufferedAmount = 0;
    t85aClock += 21000;
    for (let i = 0; i < 12; i++) {
      t85aClock += 2600;
      t85aPipe.handleRttFeedback(48);
    }
    const maxSafeCap = Math.round(expectedNewBr * 1.15); // 1564
    assert.equal(t85aPipe.getStats().congestionCeilingKbps, null, 'T8-5a: congestionCeilingKbps must clear after 20s clean');
    assert.ok(
      t85aPipe.getStats().currentBitrateKbps <= maxSafeCap,
      `T8-5a: static self-heal after bp_cut must not exceed safeCap ${maxSafeCap} (got ${t85aPipe.getStats().currentBitrateKbps})`
    );

    // T8-5b: Backpressure drop (low actualTxKbps + hadDropsSinceLastRtt=true) + severe RTT spike must classify as rtt_bloat (not rtt_idle_jitter)
    let t85bClock = 3100000;
    const t85bDc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
    const t85bPipe = createMachHostPipeline({ getDataChannel: () => t85bDc, nowFn: () => t85bClock });
    t85bPipe.configure({ bitrateKbps: 12000, initialBitrateKbps: 2000, minKbps: 800, isWanPath: true });
    // Produce low actualTxKbps sample (< 0.5x currentBitrateKbps)
    t85bPipe.handleSidecarFrame(makeFrameBuf(false, 64));
    t85bClock += 600;
    t85bPipe.handleSidecarFrame(makeFrameBuf(false, 64));
    t85bPipe.handleRttFeedback(50);
    // Trigger backpressure_drop_delta so hadDropsSinceLastRtt becomes true (without triggering bp_cut via keyframe grace or wait cooldown)
    t85bClock += 2600;
    t85bDc.bufferedAmount = 80 * 1024;
    assert.equal(t85bPipe.handleSidecarFrame(makeFrameBuf(false, 64)).reason, 'backpressure_drop_delta');
    // Drain buffer to 0 so hasQueuePressure=false, wait past 2500ms cooldown, feed severe RTT spike -> must be rtt_bloat with ceiling
    t85bDc.bufferedAmount = 0;
    t85bClock += 2600;
    const bloatRes = t85bPipe.handleRttFeedback(240);
    assert.ok(bloatRes && bloatRes.action === 'step_down' && bloatRes.saturated === true, 'T8-5b: drops + RTT spike must be saturated step_down');
    const t85bTlLast = t85bPipe.getTimeline(1)[0];
    assert.equal(
      t85bPipe.getStats().lastAbrEvent || (t85bTlLast && t85bTlLast.lastAbrEvent),
      'rtt_bloat',
      'T8-5b: must classify as rtt_bloat rather than rtt_idle_jitter'
    );
    assert.ok(t85bPipe.getStats().congestionCeilingKbps !== null, 'T8-5b: rtt_bloat must establish congestionCeilingKbps');

    // T8-5c: High-latency WAN (baselineRttMs=185ms) caps static self-heal at 1400 kbps, while 48ms WAN still heals above 1400 toward 2600
    let t85cClock = 3200000;
    const t85cDc = { readyState: 'open', bufferedAmount: 0, sent: [], send(b) { this.sent.push(b); } };
    const t85cHigh = createMachHostPipeline({ getDataChannel: () => t85cDc, nowFn: () => t85cClock });
    t85cHigh.configure({ bitrateKbps: 12000, initialBitrateKbps: 1100, minKbps: 800, isWanPath: true });
    t85cHigh.handleSidecarFrame(makeFrameBuf(false, 64));
    t85cClock += 600;
    t85cHigh.handleSidecarFrame(makeFrameBuf(false, 64));
    for (let i = 0; i < 16; i++) {
      t85cClock += 2600;
      t85cHigh.handleRttFeedback(185);
    }
    assert.equal(
      t85cHigh.getStats().currentBitrateKbps,
      1400,
      `T8-5c: 185ms high-RTT WAN static self-heal must stop at 1400 kbps (got ${t85cHigh.getStats().currentBitrateKbps})`
    );

    let t85cCtrlClock = 3300000;
    const t85cCtrl = createMachHostPipeline({ getDataChannel: () => t85cDc, nowFn: () => t85cCtrlClock });
    t85cCtrl.configure({ bitrateKbps: 12000, initialBitrateKbps: 1100, minKbps: 800, isWanPath: true });
    t85cCtrl.handleSidecarFrame(makeFrameBuf(false, 64));
    t85cCtrlClock += 600;
    t85cCtrl.handleSidecarFrame(makeFrameBuf(false, 64));
    for (let i = 0; i < 16; i++) {
      t85cCtrlClock += 2600;
      t85cCtrl.handleRttFeedback(48);
    }
    assert.ok(
      t85cCtrl.getStats().currentBitrateKbps > 1400 && t85cCtrl.getStats().currentBitrateKbps <= 2600,
      `T8-5c: 48ms direct WAN control must still static self-heal above 1400 toward 2600 (got ${t85cCtrl.getStats().currentBitrateKbps})`
    );
  }
}

await runInputGuardAndCursorUxTests();

// v0.28.1 Batch 1 Security Hardening Regressions (B6-1, B6-2, B6-3, B6-7, B3-6)
async function runBatch1SecurityTests() {
  const { createAgentWssE2eeChannel } = await import('../renderer/modules/agent-wss-e2ee.mjs');
  const managedRelayMod = require('../electron/modules/managed-relay.cjs');

  // 1. B6-1 & B6-2: LAN server WS Origin check, loopback secret enforcement, client role guard,
  //    active-session-only /api/lan-files/*, and 5-strike PIN rotation.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-b1-sec-'));
  const trustStore = createTrustStore({ userDataDir: tmpDir });
  const idleTok = trustStore.issueToken({ mode: 'full_control', deviceLabel: 'IdlePhone', source: 'lan' });
  let hasActiveSessionFlag = false;
  const lanMgr = createLanServerManager({
    appVersion: '0.28.1-test',
    trustStore,
    getMainWindow: () => null,
    getHasActiveSession: () => hasActiveSessionFlag,
    getAuthoritativeControl: () => true,
    isFileTransferAllowed: () => true,
    getAirDeskDownloadsDir: () => tmpDir,
    sanitizeFileName: (n) => path.basename(String(n || 'f')),
    allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
  });
  const srv = await lanMgr.startLocalSignalingServer(0);
  const wsUrl = `ws://127.0.0.1:${srv.port}/ws/signaling`;
  const httpBase = `http://127.0.0.1:${srv.port}`;

  const waitMsg = (sock, pred, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Batch1 ws wait timeout')), timeoutMs);
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (pred(m)) {
          clearTimeout(t);
          sock.off('message', onMsg);
          resolve(m);
        }
      };
      sock.on('message', onMsg);
    });

  const opened = [];
  try {
    // 1a. Cross-origin WS upgrade (CSWSH) MUST be rejected with HTTP 403
    const crossOriginStatus = await new Promise((resolve, reject) => {
      const foreignPort = srv.port === 59999 ? 59998 : 59999;
      const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${foreignPort}` } });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
        try { ws.terminate(); } catch {}
      });
      ws.once('open', () => {
        try { ws.close(); } catch {}
        resolve(101);
      });
      ws.once('error', (err) => {
        if (err && /403/.test(String(err.message))) resolve(403);
        else reject(err);
      });
    });
    assert.equal(crossOriginStatus, 403, 'B6-1: cross-origin WebSocket upgrade must return 403');

    // 1a2. Sandboxed iframe `Origin: null` MUST also be rejected with HTTP 403
    const nullOriginStatus = await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: 'null' } });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
        try { ws.terminate(); } catch {}
      });
      ws.once('open', () => {
        try { ws.close(); } catch {}
        resolve(101);
      });
      ws.once('error', (err) => {
        if (err && /403/.test(String(err.message))) resolve(403);
        else reject(err);
      });
    });
    assert.equal(nullOriginStatus, 403, 'B6-1: Origin: null (sandboxed iframe) must return 403');

    // 1b. Same-origin WS upgrade MUST be accepted
    const sameOriginWs = new WebSocket(wsUrl, { headers: { Origin: httpBase } });
    opened.push(sameOriginWs);
    await new Promise((resolve, reject) => {
      sameOriginWs.once('open', resolve);
      sameOriginWs.once('error', reject);
    });
    sameOriginWs.close();

    // 1c. Loopback host:create WITHOUT localHostToken MUST be rejected
    const rogueHostWs = new WebSocket(wsUrl);
    opened.push(rogueHostWs);
    await new Promise((r) => rogueHostWs.once('open', r));
    const rogueErrP = waitMsg(rogueHostWs, (m) => m.type === 'error');
    const rogueCloseP = new Promise((r) => rogueHostWs.once('close', (code) => r(code)));
    rogueHostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'EvilHost' }));
    const rogueErr = await rogueErrP;
    assert.match(rogueErr.message, /Forbidden/i, 'B6-1: loopback host:create without secret must be forbidden');
    assert.equal(await rogueCloseP, 1008);

    // 1d. Valid host:create WITH localHostToken succeeds
    const hostWs = new WebSocket(wsUrl);
    opened.push(hostWs);
    await new Promise((r) => hostWs.once('open', r));
    const createdP = waitMsg(hostWs, (m) => m.type === 'host:created');
    hostWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'LegitHost', localHostToken: srv.localHostToken }));
    const created = await createdP;
    assert.match(created.code, /^\d{6}$/);

    // 1e. B6-2: Bare 6-digit PIN on /api/lan-files/list MUST be rejected (403)
    const pinRes = await fetch(`${httpBase}/api/lan-files/list`, {
      headers: { 'x-airdesk-pin': created.code },
    });
    assert.equal(pinRes.status, 403, 'B6-2: bare 6-digit PIN must not access /api/lan-files/list');

    // 1f. B6-2: Idle trusted token (hasActiveSession === false) MUST be rejected (401)
    const idleRes = await fetch(`${httpBase}/api/lan-files/list`, {
      headers: { 'x-airdesk-token': idleTok.sessionToken },
    });
    assert.equal(idleRes.status, 401, 'B6-2: idle trusted token without active session must be rejected');

    // 1g. B6-2: 5 wrong PIN attempts via WS client:join must rotate the 6-digit code
    const rotatedP = waitMsg(hostWs, (m) => m.type === 'host:code_rotated');
    const bruteWs = new WebSocket(wsUrl);
    opened.push(bruteWs);
    await new Promise((r) => bruteWs.once('open', r));
    const wrongCode = created.code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i += 1) {
      const errP = waitMsg(bruteWs, (m) => m.type === 'error');
      bruteWs.send(JSON.stringify({ type: 'client:join', code: wrongCode }));
      await errP;
    }
    const rotated = await rotatedP;
    assert.equal(rotated.reason, 'pin_bruteforce_rotated');
    assert.notEqual(rotated.code, created.code, 'B6-2: 5 PIN failures must rotate pairing code');
    bruteWs.close();

    // 1h. Client socket attempting host:create (even with valid localHostToken) MUST be rejected without wiping host room
    const clientWs = new WebSocket(wsUrl);
    opened.push(clientWs);
    await new Promise((r) => clientWs.once('open', r));
    const reqP = waitMsg(hostWs, (m) => m.type === 'host:approval_request');
    clientWs.send(JSON.stringify({ type: 'client:join', code: rotated.code, deviceLabel: 'AttackerClient' }));
    await reqP;

    const hijackErrP = waitMsg(clientWs, (m) => m.type === 'error');
    clientWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'Hijack', localHostToken: srv.localHostToken }));
    const hijackErr = await hijackErrP;
    assert.match(hijackErr.message, /Forbidden/i, 'B3-2 mirror: client socket must not invoke host:create');

    // 1i. Approved active session CAN access /api/lan-files/list via x-airdesk-session
    const goodClientWs = new WebSocket(wsUrl);
    opened.push(goodClientWs);
    await new Promise((r) => goodClientWs.once('open', r));
    const approvedP = waitMsg(goodClientWs, (m) => m.type === 'client:approved');
    goodClientWs.send(JSON.stringify({ type: 'client:join', sessionToken: idleTok.sessionToken, deviceLabel: 'IdlePhone' }));
    await approvedP;
    hasActiveSessionFlag = true;
    const okRes = await fetch(`${httpBase}/api/lan-files/list`, {
      headers: { 'x-airdesk-session': idleTok.sessionToken },
    });
    assert.equal(okRes.status, 200, 'B6-2: active approved session must access /api/lan-files/list');
  } finally {
    for (const s of opened) {
      try { s.close(); } catch {}
    }
    await lanMgr.stopLocalSignalingServer();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. B6-3 & B3-6: PSK-authenticated ECDH handshake (MITM tamper detection) + inbound recvChain serialization
  {
    const tok = 'a'.repeat(32);
    const hostE2ee = createAgentWssE2eeChannel({ role: 'host', hostId: 'h_auth_1', sessionToken: tok, requireAuth: true });
    const viewerE2ee = createAgentWssE2eeChannel({ role: 'viewer', hostId: 'h_auth_1', sessionToken: tok, requireAuth: true });

    const viewerInit = await viewerE2ee.createInitMessage();
    assert.equal(viewerInit.authVersion, 2);
    assert.ok(typeof viewerInit.authTag === 'string' && viewerInit.authTag.length >= 32);

    // 2a. MITM tampers pubKeyJwk -> host MUST reject with E2EE_HANDSHAKE_AUTH_FAILED
    const flippedX = (viewerInit.pubKeyJwk.x[0] === 'A' ? 'B' : 'A') + viewerInit.pubKeyJwk.x.slice(1);
    const tamperedInit = {
      ...viewerInit,
      pubKeyJwk: { ...viewerInit.pubKeyJwk, x: flippedX },
    };
    await assert.rejects(
      () => hostE2ee.handleInit(tamperedInit),
      (err) => err && err.code === 'E2EE_HANDSHAKE_AUTH_FAILED',
      'B6-3: tampered ECDH pubKeyJwk must fail HMAC verification'
    );

    // 2b. Missing authTag -> MUST reject with E2EE_AUTH_TAG_REQUIRED
    await assert.rejects(
      () => hostE2ee.handleInit({ type: 'agent:e2ee_init', pubKeyJwk: viewerInit.pubKeyJwk, saltB64: viewerInit.saltB64 }),
      (err) => err && err.code === 'E2EE_AUTH_TAG_REQUIRED',
      'B6-3: unsigned handshake must be rejected when requireAuth=true'
    );

    // 2c. Legitimate authenticated handshake succeeds
    const hostInit = await hostE2ee.createInitMessage();
    await hostE2ee.handleInit(viewerInit);
    await viewerE2ee.handleInit(hostInit);

    // 2d. B3-6: Concurrent inbound frames (large seq=1 + tiny seq=2) must emit in strict order & never regress lastRecvSeq
    const largePayload = 'X'.repeat(48 * 1024);
    const smallPayload = 'ok-seq-2';
    const frame1 = await viewerE2ee.encryptFrame(largePayload);
    const frame2 = await viewerE2ee.encryptFrame(smallPayload);
    const received = [];
    hostE2ee.channel.addEventListener('message', (ev) => received.push(ev.data));
    await Promise.all([hostE2ee.handleFrame(frame1), hostE2ee.handleFrame(frame2)]);
    assert.deepEqual(received, [largePayload, smallPayload], 'B3-6: recvChain must preserve strict arrival order');

    // Replaying frame2 MUST still fail with E2EE_REPLAY (watermark did not regress to 1)
    await assert.rejects(
      () => hostE2ee.handleFrame(frame2),
      (err) => err && err.code === 'E2EE_REPLAY',
      'B3-6: lastRecvSeq must stay monotonic at 2 and reject replay'
    );
    hostE2ee.close();
    viewerE2ee.close();
  }

  // 3. B6-7: managed-relay-start ignores renderer-injected relayServerPath & cloudflareTurnEndpoint
  {
    const mrTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-b1-mr-'));
    const mr = managedRelayMod.createManagedRelay({ allowEphemeralPort: true, userDataDir: mrTmp });
    try {
      const started = await mr.start({
        port: 0,
        relayServerPath: path.join(mrTmp, 'nonexistent-evil-rce.mjs'),
        cloudflareTurnEndpoint: `${httpBase}/injected-turn`,
      });
      assert.equal(started.running, true, 'B6-7: injected relayServerPath must be ignored and bundled relay must start');
      assert.ok(started.port > 0);
    } finally {
      await mr.stop();
      fs.rmSync(mrTmp, { recursive: true, force: true });
    }
  }
}

await runBatch1SecurityTests();

// v0.28.1 Batch 2 Regressions (B3-1 WoL, B4-1/B4-9 Exclusive Kbd Hook & Hotkey Repeat, B4-2/B4-4/B4-10 File Credit Flow Control)
async function runBatch2Tests() {
  const lanDiscovery = require('../electron/modules/lan-discovery.cjs');
  const wolMod = require('../electron/modules/wol.cjs');
  const viewerProto = await import('../renderer/modules/viewer-protocol.mjs');
  const fileTransferMod = await import('../renderer/modules/file-transfer.mjs');

  // 1. B3-1: collectDefaultBroadcastTargets exported & default WoL does not throw TypeError
  assert.equal(typeof lanDiscovery.collectDefaultBroadcastTargets, 'function', 'B3-1: collectDefaultBroadcastTargets must be exported');
  const bcasts = lanDiscovery.collectDefaultBroadcastTargets();
  assert.ok(Array.isArray(bcasts) && bcasts.includes('255.255.255.255'));
  const wolRes = await wolMod.sendWakeOnLan({ macAddress: 'AA:BB:CC:DD:EE:FF', repeatCount: 1, delayMs: 0 });
  assert.equal(wolRes.ok, true, 'B3-1: default WoL without explicit broadcastAddresses must succeed');

  // 2. B4-9: isViewerPointerLockHotkey rejects repeat: true / isAutoRepeat: true
  assert.equal(
    viewerProto.isViewerPointerLockHotkey({ ctrlKey: true, altKey: true, shiftKey: true, code: 'KeyL', repeat: false }),
    true
  );
  assert.equal(
    viewerProto.isViewerPointerLockHotkey({ ctrlKey: true, altKey: true, shiftKey: true, code: 'KeyL', repeat: true }),
    false,
    'B4-9: auto-repeat Ctrl+Alt+Shift+L must be ignored'
  );
  assert.equal(
    viewerProto.isViewerPointerLockHotkey({ control: true, alt: true, shift: true, code: 'KeyL', isAutoRepeat: true }),
    false
  );

  // 3. B4-1 / B4-9: win-viewer-kbd-hook.cs static guard (GetAsyncKeyState reconciliation, PeekMessage, multi-display passthrough)
  const hookCs = fs.readFileSync(path.join(__dirname, '..', 'native', 'win-viewer-kbd-hook.cs'), 'utf8');
  assert.ok(hookCs.includes('GetAsyncKeyState'), 'B4-1: hook must import GetAsyncKeyState');
  assert.ok(hookCs.includes('IsModifierIntercepted'), 'B4-1: SyncPhysicalModifier must skip swallowed modifiers');
  assert.ok(hookCs.includes('ReconcilePhysicalModifiers'), 'B4-1: hook must reconcile physical modifiers');
  assert.ok(hookCs.includes('PeekMessage'), 'B4-9: hook Main() must call PeekMessage before starting background threads');
  assert.ok(hookCs.includes('kb.vkCode >= VK_0 && kb.vkCode <= VK_9'), 'B4-9: hook must pass through Ctrl+Alt+Shift+0..9');

  // 4. B4-2 / B4-4 / B4-10: file-transfer 512KB batching, 4MB credit window, file:credit emission & computeSafeFileChunkSize
  assert.equal(fileTransferMod.computeSafeFileChunkSize(undefined), 16384);
  assert.equal(fileTransferMod.computeSafeFileChunkSize(8192), 8192);
  assert.equal(fileTransferMod.computeSafeFileChunkSize(262144), 65536);
  assert.equal(fileTransferMod.computeSafeFileChunkSize(32768), 32768);

  const sentMsgs = [];
  const fakeDc = {
    readyState: 'open',
    binaryType: '',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send(payload) {
      if (typeof payload === 'string') sentMsgs.push(JSON.parse(payload));
    },
  };
  let ipcChunkCalls = 0;
  let totalWritten = 0;
  let endedOk = null;
  const ft = fileTransferMod.createFileTransferManager({
    showNotice: () => {},
    airdeskAPI: {
      fileRecvBegin: async ({ name }) => ({ ok: true, finalName: name }),
      fileRecvChunk: async (_id, buf) => {
        ipcChunkCalls += 1;
        totalWritten += buf.byteLength;
        return { ok: true, receivedBytes: totalWritten };
      },
      fileRecvEnd: async (_id, commit) => {
        endedOk = commit;
        return { ok: true, finalName: 'big.bin', savedPath: '/tmp/big.bin' };
      },
    },
  });
  ft.attachFileTransferChannel(fakeDc);

  const totalSize = 1536 * 1024; // 1.5 MB = 96 x 16KB chunks
  fakeDc.onmessage({ data: JSON.stringify({ t: 'file:offer', id: 'ft_b2_1', name: 'big.bin', size: totalSize }) });
  const chunk16k = new Uint8Array(16384);
  for (let i = 0; i < 96; i += 1) {
    fakeDc.onmessage({ data: chunk16k.buffer });
  }
  fakeDc.onmessage({ data: JSON.stringify({ t: 'file:done', id: 'ft_b2_1', bytes: totalSize }) });
  // Wait for incomingFileWriteChain to drain
  await new Promise((r) => setTimeout(r, 120));

  const acceptMsg = sentMsgs.find((m) => m.t === 'file:accept');
  assert.ok(acceptMsg && acceptMsg.creditWindowBytes === 4 * 1024 * 1024, 'B4-2: file:accept must advertise 4MB creditWindowBytes');
  const creditMsgs = sentMsgs.filter((m) => m.t === 'file:credit');
  assert.ok(creditMsgs.length >= 1, 'B4-2: receiver must emit file:credit as data is flushed to disk');
  assert.equal(totalWritten, totalSize, 'B4-2: all 1.5MB bytes must be written');
  assert.ok(ipcChunkCalls <= 4, `B4-2: 96 x 16KB chunks must batch into <=4 IPC writes (got ${ipcChunkCalls})`);
  assert.equal(endedOk, true);
  assert.ok(sentMsgs.some((m) => m.t === 'file:ack' && m.ok === true));
}

await runBatch2Tests();

// v0.28.1 Batch 3 Regressions (B2-1 contentHint motion ban, B2-2 engine_switch await, B3-3/B3-5 grace align & viewer reconnect, B3-4 sessionGen)
async function runBatch3Tests() {
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const mediaCaptureSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'media-capture.mjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  const machMgrSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'mach-native-manager.cjs'), 'utf8');

  // 1. B2-1: contentHint='motion' completely banned from UI and media-capture.mjs
  assert.equal(indexHtml.includes('value="motion"'), false, 'B2-1: #contentHintSelect must not expose option value="motion"');
  const mediaCaptureCodeOnly = mediaCaptureSrc.replace(/\/\/.*$/gm, '');
  assert.equal(/return\s+[^;\n]*['"]motion['"]/.test(mediaCaptureCodeOnly), false, 'B2-1: media-capture.mjs must never return motion contentHint');

  // 2. B2-2: session:engine_switch awaits display switch promise with reentrancy guard
  assert.ok(hostSrc.includes('engineSwitchInFlight'), 'B2-2: host.js must guard session:engine_switch against reentrancy');
  assert.ok(hostSrc.includes('lastDisplaySwitchPromise'), 'B2-2: host.js must await lastDisplaySwitchPromise before session:engine_ready');

  // 3. B3-3 / B3-5: grace period > signaling grace & session:close emitted on resetOnConnectionLost
  assert.ok(hostSrc.includes('getHostDisconnectGraceMs'), 'B3-3: host.js must use channel-aware disconnect grace period');
  assert.ok(hostSrc.includes("reason: 'webrtc_connection_lost'"), 'B3-3: resetOnConnectionLost must notify signaling server with session:close');
  assert.ok(viewerSrc.includes("msg.type === 'session:signaling_resumed'"), 'B3-3: viewer.js must handle session:signaling_resumed');
  assert.ok(viewerSrc.includes('tryIceRestart(pc, rtcGen)'), 'B3-3: viewer.js must trigger iceRestart when reattached with disconnected/failed ICE');

  // 4. B3-4: mach-native-manager monotonic sessionGen guard (static + runtime behavioral tests)
  assert.ok(machMgrSrc.includes('stale_session_start'), 'B3-4: mach-native-manager must abort stale server.listen callbacks');
  assert.ok(hostSrc.includes('stale_offer_abort'), 'B3-4: host.js must stop sidecar if pc/dc became stale during start');
  assert.ok(hostSrc.includes('stale_display_switch'), 'B3-4: host.js must stop sidecar if display switch became stale');
  assert.ok(hostSrc.includes('expectedGen: startRes.sessionGen'), 'B3-4: stale stop calls must be guarded by expectedGen');

  const EventEmitter = require('events');
  const { createMachNativeManager } = require('../electron/modules/mach-native-manager.cjs');
  const spawnedProcs = [];
  const makeFakeProc = () => {
    const p = new EventEmitter();
    p.killed = false;
    p.stdin = { writable: true, write() {}, end() {} };
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; };
    return p;
  };
  const machMgr = createMachNativeManager({ app: { isPackaged: false }, platform: 'win32' });
  const r1 = await machMgr.startSession(
    { fps: 60 },
    { spawnOverride: () => { const p = makeFakeProc(); spawnedProcs.push(p); return p; } }
  );
  const r2 = await machMgr.startSession(
    { fps: 60 },
    { spawnOverride: () => { const p = makeFakeProc(); spawnedProcs.push(p); return p; } }
  );
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.ok(r2.sessionGen > r1.sessionGen, 'B3-4: sessionGen must strictly increase across starts');

  // Old proc exiting must NOT kill the newer session
  spawnedProcs[0].emit('exit', 1);
  assert.equal(machMgr.isActive(), true, 'B3-4: stale proc exit must not tear down active newer session');

  // Stale stopSession with old expectedGen must be ignored
  const staleStopRes = machMgr.stopSession('stale_display_switch', { expectedGen: r1.sessionGen });
  assert.equal(staleStopRes.ignored, true, 'B3-4: stopSession with stale expectedGen must be ignored');
  assert.equal(machMgr.isActive(), true, 'B3-4: newer session must stay active after ignored stale stop');

  // Matching stopSession shuts it down cleanly
  const realStopRes = machMgr.stopSession('cleanup', { expectedGen: r2.sessionGen });
  assert.equal(realStopRes.ignored, undefined);
  assert.equal(machMgr.isActive(), false);

  // 5. B3-3 / B3-10: LAN server must not return reattached:true when host has no active session,
  //    and Host session:close must clear detached grace token.
  const b3TmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-b3-grace-'));
  const b3Trust = createTrustStore({ userDataDir: b3TmpDir });
  const b3Tok = b3Trust.issueToken({ mode: 'full_control', deviceLabel: 'PhoneB3', source: 'lan' });
  let b3HostActive = true;
  const b3Lan = createLanServerManager({
    appVersion: '0.28.1-test',
    trustStore: b3Trust,
    getMainWindow: () => null,
    getHasActiveSession: () => b3HostActive,
    getAuthoritativeControl: () => true,
    getAirDeskDownloadsDir: () => b3TmpDir,
    sanitizeFileName: (n) => path.basename(String(n || 'f')),
    allocateUniqueFilePath: (d, n) => ({ finalName: n, finalPath: path.join(d, n) }),
    maxFileTransferBytes: 1024 * 1024,
    buildEmbeddedMobileClientHtml: () => '<html></html>',
    clientGracePeriodMs: 500,
  });
  const b3Srv = await b3Lan.startLocalSignalingServer(0);
  const b3Url = `ws://127.0.0.1:${b3Srv.port}/ws/signaling`;
  const b3Wait = (sock, pred, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Batch3 ws wait timeout')), timeoutMs);
      const onMsg = (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (pred(m)) {
          clearTimeout(t);
          sock.off('message', onMsg);
          resolve(m);
        }
      };
      sock.on('message', onMsg);
    });
  const b3Opened = [];
  try {
    const hWs = new WebSocket(b3Url);
    b3Opened.push(hWs);
    await new Promise((r) => hWs.once('open', r));
    const createdP = b3Wait(hWs, (m) => m.type === 'host:created');
    hWs.send(JSON.stringify({ type: 'host:create', hostLabel: 'B3Host', localHostToken: b3Srv.localHostToken }));
    await createdP;

    const c1 = new WebSocket(b3Url);
    b3Opened.push(c1);
    await new Promise((r) => c1.once('open', r));
    const app1P = b3Wait(c1, (m) => m.type === 'client:approved');
    c1.send(JSON.stringify({ type: 'client:join', sessionToken: b3Tok.sessionToken, deviceLabel: 'PhoneB3' }));
    await app1P;

    // Simulate client drop into grace window, but Host already tore down active session
    c1.terminate();
    await new Promise((r) => setTimeout(r, 40));
    b3HostActive = false;

    const c2 = new WebSocket(b3Url);
    b3Opened.push(c2);
    await new Promise((r) => c2.once('open', r));
    const app2P = b3Wait(c2, (m) => m.type === 'client:approved');
    c2.send(JSON.stringify({ type: 'client:join', sessionToken: b3Tok.sessionToken, attachExisting: true, deviceLabel: 'PhoneB3' }));
    const app2 = await app2P;
    assert.equal(app2.reattached, false, 'B3-3: must not return reattached:true when host has no active session');

    // Host session:close must clear detached grace token immediately
    b3HostActive = true;
    const closedP = b3Wait(c2, (m) => m.type === 'session:closed');
    hWs.send(JSON.stringify({ type: 'session:close', reason: 'host_teardown' }));
    await closedP;
    await new Promise((r) => setTimeout(r, 30));

    const c3 = new WebSocket(b3Url);
    b3Opened.push(c3);
    await new Promise((r) => c3.once('open', r));
    const app3P = b3Wait(c3, (m) => m.type === 'client:approved');
    c3.send(JSON.stringify({ type: 'client:join', sessionToken: b3Tok.sessionToken, attachExisting: true, deviceLabel: 'PhoneB3' }));
    const app3 = await app3P;
    assert.equal(app3.reattached, false, 'B3-10: after host session:close, client must not reattach to cleared grace token');
  } finally {
    for (const s of b3Opened) {
      try { s.close(); } catch {}
    }
    await b3Lan.stopLocalSignalingServer();
    fs.rmSync(b3TmpDir, { recursive: true, force: true });
  }
}

await runBatch3Tests();

// v0.28.1 Batch 5 Regressions (B1-1/2/3/4/5/6, B2-5, B6-4 Named Pipe stdin auth)
async function runBatch5Tests() {
  const EventEmitter = require('events');
  const { createMachNativeManager } = require('../electron/modules/mach-native-manager.cjs');
  const encoderCpp = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'encoder_mf.cpp'), 'utf8');
  const captureCpp = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'capture_dxgi.cpp'), 'utf8');
  const cscCpp = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'csc_d3d11.cpp'), 'utf8');
  const mainCpp = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'main.cpp'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');

  // 1. C++20 sidecar static invariants (verified by MSVC CI)
  assert.ok(encoderCpp.includes('MF_MT_YUV_MATRIX'), 'B1-6: encoder_mf.cpp must set BT.709 VUI matrix');
  assert.ok(encoderCpp.includes('MF_MT_VIDEO_NOMINAL_RANGE'), 'B1-6: encoder_mf.cpp must set limited nominal range');
  assert.ok(encoderCpp.includes('DeleteItem(MF_MT_YUV_MATRIX)'), 'B1-6: encoder_mf.cpp must retry without BT.709 tags on strict MFTs');
  assert.ok(encoderCpp.includes('MFT_MESSAGE_COMMAND_FLUSH'), 'B1-2: encoder_mf.cpp must flush on async wait timeout');
  assert.equal(encoderCpp.includes('GetEvent(0,'), false, 'B1-2: encoder_mf.cpp must not block indefinitely in GetEvent(0)');
  assert.ok(captureCpp.includes('DXGI_ERROR_DEVICE_REMOVED'), 'B1-3: capture_dxgi.cpp must handle DEVICE_REMOVED');
  assert.ok(captureCpp.includes('formatChanged'), 'B1-6: capture_dxgi.cpp must trigger Reconfigured on DXGI format change (HDR)');
  assert.ok(cscCpp.includes('VideoProcessorSetStreamColorSpace1'), 'B1-6: csc_d3d11.cpp must use ID3D11VideoContext1 for HDR->SDR');
  assert.ok(mainCpp.includes('consecutiveFailStreak'), 'B1-1: main.cpp must track runtime encode failures globally');
  assert.ok(mainCpp.includes('resumed_secure_desktop'), 'B1-10: main.cpp must emit resumed_secure_desktop');
  assert.ok(mainCpp.includes('cmd == "auth"'), 'B6-4: main.cpp must accept pipe auth over stdin');
  assert.ok(mainCpp.includes("!pipeName.empty() ? pipeName"), 'B6-4: main.cpp must prefer unescaped CLI pipeName');

  // 2. B6-4 runtime test: no --secret on CLI args, stdin receives { cmd: 'auth', pipe, secret }
  let capturedArgs = null;
  const stdinLines = [];
  const machMgr = createMachNativeManager({ app: { isPackaged: false }, platform: 'win32' });
  const startRes = await machMgr.startSession(
    { fps: 120 },
    {
      spawnOverride: (args) => {
        capturedArgs = args;
        const p = new EventEmitter();
        p.killed = false;
        p.stdin = {
          writable: true,
          write(s) { stdinLines.push(String(s)); },
          end() {},
        };
        p.stdout = new EventEmitter();
        p.stderr = new EventEmitter();
        p.kill = () => { p.killed = true; };
        return p;
      },
    }
  );
  assert.equal(startRes.ok, true);
  assert.equal(capturedArgs.includes('--secret'), false, 'B6-4: CLI args must NOT expose --secret');
  const authLine = stdinLines.find((l) => l.includes('"cmd":"auth"'));
  assert.ok(authLine, 'B6-4: pipe auth secret must be sent via private stdin');
  const authObj = JSON.parse(authLine.trim());
  assert.equal(authObj.pipe, startRes.pipeName);
  assert.ok(typeof authObj.secret === 'string' && authObj.secret.length === 64);

  // expectedGen: null must NOT coerce to 0 and ignore stop
  const stopNullRes = machMgr.stopSession('manual_stop', { expectedGen: null });
  assert.equal(stopNullRes.ignored, undefined, 'expectedGen: null must stop normally');
  assert.equal(machMgr.isActive(), false);

  // 3. B1-4 / B2-5 / resumed_secure_desktop checks
  assert.ok(hostSrc.includes('probedMachMaxFps'), 'B1-4: LAN Mach fps cap must use probed maxFps instead of hard 60');
  assert.ok(hostSrc.includes("evt.event === 'resumed_secure_desktop'"), 'host.js must clear secure desktop banner on resume');
  assert.ok(viewerSrc.includes('Swap canvas visibility atomically on first decoded frame'), 'B2-5: viewer.js must defer is-active until onFirstFrame');
}

await runBatch5Tests();

// v0.28.1 Batch 6A Regressions (B2-4, B3-8, B3-12, B4-3, B4-5)
async function runBatch6ATests() {
  const { createInputRouter } = require('../electron/modules/input-router.cjs');
  const sdpCodec = await import('../renderer/modules/sdp-codec.mjs');
  const iceDiag = await import('../renderer/modules/ice-diagnostics.mjs');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const mrSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'managed-relay.cjs'), 'utf8');

  // 1. B4-5: Mixed-DPI clamping keeps normalized msg.x=1.0, msg.y=1.0 inside display bounds
  const sent = [];
  const fakeDisplay = { id: 1, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
  const router = createInputRouter({
    screen: {
      getAllDisplays: () => [fakeDisplay],
      getPrimaryDisplay: () => fakeDisplay,
      getCursorScreenPoint: () => ({ x: 1920, y: 0 }),
      dipToScreenPoint: (p) => p,
      screenToDipPoint: (p) => p,
    },
    getMainWindow: () => null,
    getHasActiveSession: () => true,
    getAuthoritativeControl: () => true,
    getPhysicalMouseSilencedUntil: () => 0,
    updateLastHeartbeat: () => {},
    activePressedKeys: new Set(),
    activePressedMouseButtons: new Set(),
    releaseAllInputs: () => {},
    sendToHelper: (msg) => sent.push(msg),
    getActiveDisplayId: () => '1',
    isDisplayBoundsActive: () => true,
  });
  router.handleValidatedInput({ t: 'm:abs', x: 1.0, y: 1.0, displayId: '1' });
  const absMsg = sent.find((m) => m.t === 'm:abs');
  assert.ok(absMsg, 'B4-5: m:abs must be forwarded to helper');
  assert.equal(absMsg.px, 3839, 'B4-5: x=1.0 must clamp to bounds.x + width - 1');
  assert.equal(absMsg.py, 1079, 'B4-5: y=1.0 must clamp to bounds.y + height - 1');

  // 2. B3-12: Mihomo/sing-box TUN (172.19.0.1/2, fdfe:dcba:9876:) filtering and diagnostics
  assert.equal(iceDiag.isProxyTunIpv4('198.18.0.1'), true);
  assert.equal(iceDiag.isProxyTunIpv4('172.19.0.1'), true);
  assert.equal(iceDiag.isProxyTunIpv4('172.19.0.2'), true);
  assert.equal(iceDiag.isProxyTunIpv4('fdfe:dcba:9876::1'), true);
  assert.equal(iceDiag.isProxyTunIpv4('192.168.1.10'), false);
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: 'candidate:1 1 udp 2122260223 172.19.0.1 54321 typ host',
      effectiveChannel: 'lan',
    }),
    true,
    'B3-12: sing-box TUN host candidate must be dropped'
  );
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: 'candidate:2 1 udp 2122260223 fdfe:dcba:9876::1 54321 typ host',
      effectiveChannel: 'lan',
    }),
    true,
    'B3-12: Fake-IPv6 host candidate must be dropped'
  );

  // 3. B3-8: Keep Tailscale overlay candidates when allowVirtualNet=true even if TURN is present
  assert.equal(
    sdpCodec.shouldDropIceCandidate({
      candidateStr: 'candidate:3 1 udp 2122260223 100.127.63.64 54321 typ host',
      effectiveChannel: 'relay',
      hasTurnServer: true,
      allowVirtualNet: true,
    }),
    false,
    'B3-8: Tailscale overlay candidate must race against TURN when virtual net is allowed'
  );

  // 4. B2-4 / B4-3 / managed-relay stop() race guards
  const { createMachHostPipeline } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  const reconfLog = [];
  const pipe = createMachHostPipeline({
    onReconfigureBitrate: (kbps) => reconfLog.push(kbps),
  });
  pipe.configure({ bitrateKbps: 60000, initialBitrateKbps: 40000, minKbps: 1000, isWanPath: false });
  const lowered = pipe.updateBitrateCeiling(20000);
  assert.equal(lowered.maxBitrateKbps, 20000, 'B2-4: updateBitrateCeiling must lower maxBitrateKbps');
  assert.equal(lowered.currentBitrateKbps, 20000, 'B2-4: updateBitrateCeiling must clamp currentBitrateKbps when above new cap');
  assert.deepEqual(reconfLog, [20000], 'B2-4: lowering ceiling below current bitrate must invoke onReconfigureBitrate immediately');
  const raised = pipe.updateBitrateCeiling(60000);
  assert.equal(raised.maxBitrateKbps, 60000, 'B2-4: updateBitrateCeiling must raise maxBitrateKbps ceiling for ABR ramp');
  assert.equal(raised.currentBitrateKbps, 20000, 'B2-4: raising ceiling must not jump currentBitrateKbps instantaneously');
  assert.ok(hostSrc.includes('let ctrlMsgChain = Promise.resolve()'), 'B2-4: host.js must declare ctrlMsgChain');
  assert.ok(hostSrc.includes('machHostPipeline.updateBitrateCeiling(nextFullKbps)'), 'B2-4: policy must update machHostPipeline bitrate ceiling');
  assert.ok(hostSrc.includes('hostClipboardSync.recordInbound(data.text)'), 'B4-3: clip:push must normalize and update hostClipboardSync baseline');
  assert.ok(mrSrc.includes('await startPromise'), 'B3-12: managed-relay stop() must wait for in-flight startPromise');
}

await runBatch6ATests();

// v0.28.1 Batch 6B Regressions (B3-8 dual-stack, B3-9 viewer heartbeat, B4-3 baseline & manual clip, B4-6 bounded .part resume, B2-6/B2-7 cruise SFB sync)
async function runBatch6BTests() {
  const lanSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'lan-server.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');

  // 1. B3-8: Dual-stack listen with automatic fallback to 0.0.0.0 on EAFNOSUPPORT / EADDRNOTAVAIL
  assert.ok(
    lanSrc.includes("host: '::', ipv6Only: false"),
    'B3-8: lan-server must attempt dual-stack IPv6 listen with ipv6Only: false'
  );
  assert.ok(
    lanSrc.includes("err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL'") &&
      lanSrc.includes("server.listen(localSignalingPort, '0.0.0.0', onListening)"),
    'B3-8: lan-server must fall back to 0.0.0.0 when IPv6 is disabled'
  );

  // 2. B3-9: Viewer WS 25s ping / 10s pongTimeout heartbeat
  assert.ok(viewerSrc.includes('VIEWER_WS_PING_INTERVAL_MS = 25000'), 'B3-9: viewer heartbeat interval must be 25s');
  assert.ok(viewerSrc.includes('VIEWER_WS_PONG_TIMEOUT_MS = 10000'), 'B3-9: viewer pong timeout must be 10s');
  assert.ok(viewerSrc.includes("type: 'ws:ping'") && viewerSrc.includes("msg.type === 'ws:pong'"), 'B3-9: viewer must send ws:ping and clear timeout on ws:pong');

  // 3. B4-3: Host silent initial clipboard baseline & Viewer manual clip:push sync (extracted to clipboard-sync.mjs in Batch 12C)
  const clipSyncSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'clipboard-sync.mjs'), 'utf8');
  assert.ok(hostSrc.includes('hostClipboardSync.evaluateHostPoll(txt)'), 'B4-3: host auto-poll must delegate to clipboard-sync.mjs');
  assert.ok(clipSyncSrc.includes('if (!baselineCaptured)'), 'B4-3: clipboard-sync must silently record initial clipboard baseline');
  assert.ok(
    /lastAutoSyncedClip = text;\r?\n\s+sendReliable\(\{ t: 'clip:push', text \}\);/.test(viewerSrc),
    'B4-3: viewer manual clip:push must update lastAutoSyncedClip'
  );

  // 4. B2-6/B2-7: Sync user SFB checkbox preference INTO newly created CruiseEngine (never overwrite checkbox with default true)
  assert.ok(
    hostSrc.includes('cruiseSfb.setEnabled(Boolean(enableStaticFrameBoostCheckbox.checked))'),
    'B2-6: setActiveSessionEngine(cruise) must apply enableStaticFrameBoostCheckbox.checked to cruiseSfb'
  );

  // 5. B4-6: Bounded .part resume staging table & legacy offset=0 rewrite compatibility
  assert.ok(mainSrc.includes('STAGED_PART_MAX_ENTRIES = 4'), 'B4-6: .part staging must cap entry count to 4');
  assert.ok(mainSrc.includes('STAGED_PART_MAX_TOTAL_BYTES = 1024 * 1024 * 1024'), 'B4-6: .part staging must cap total bytes to 1GB');
  assert.ok(mainSrc.includes('STAGED_PART_TTL_MS = 15 * 60 * 1000'), 'B4-6: .part staging TTL must be 15 minutes');
  assert.ok(mainSrc.includes("fs.promises.open(staged.tempPath, 'r+')") && mainSrc.includes("fs.promises.open(tempPath, 'w')"), 'B4-6: .part resume must open r+ on valid resumeOffset and truncate w on legacy offset=0');
}

await runBatch6BTests();

// v0.28.1 Batch 6C Regressions (B4-6 E2E resume, B2-6 profile matrix, B2-7/B2-8/B2-9/B2-11)
async function runBatch6CTests() {
  const { createFileTransferManager, buildFileFingerprint } = await import('../renderer/modules/file-transfer.mjs');
  const { negotiateMachPipeline } = await import('../renderer/engines/mach/mach-negotiator.mjs');
  const { createStaticFrameBoostController } = await import('../renderer/engines/cruise/static-frame-boost.mjs');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');

  // 1. B4-6: Real end-to-end 50% disconnect -> reconnect resumeCapable: true -> byte-exact completion
  const totalBytes = 1024 * 1024; // 1MB so 512KB batch flush triggers cleanly at 50%
  const payload = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i++) payload[i] = (i * 31 + 7) & 0xff;
  const fakeFile = {
    name: 'resume-test.bin',
    size: totalBytes,
    lastModified: 1700000000000,
    type: 'application/octet-stream',
    slice(start, end) {
      return {
        arrayBuffer: async () => payload.slice(start, end).buffer,
      };
    },
  };
  const staged = new Map();
  const active = new Map();
  let committedBytes = null;
  let lastKeepForResume = null;
  let phase1Closed = false;
  let recvChunkHook = null;
  const recvApi = {
    fileRecvBegin: async (meta) => {
      if (meta.resumeCapable && meta.fingerprint && staged.has(meta.fingerprint)) {
        const s = staged.get(meta.fingerprint);
        staged.delete(meta.fingerprint);
        active.set(meta.id, { buf: s.buf, size: s.size, fp: meta.fingerprint });
        return { ok: true, finalName: meta.name, resumeOffset: s.buf.length };
      }
      active.set(meta.id, { buf: new Uint8Array(0), size: meta.size, fp: meta.fingerprint || '' });
      return { ok: true, finalName: meta.name, resumeOffset: 0 };
    },
    fileRecvChunk: async (id, chunk) => {
      const rec = active.get(id);
      const u8 = new Uint8Array(chunk);
      const next = new Uint8Array(rec.buf.length + u8.length);
      next.set(rec.buf, 0);
      next.set(u8, rec.buf.length);
      rec.buf = next;
      if (recvChunkHook) recvChunkHook(rec.buf.length);
      return { ok: true, receivedBytes: rec.buf.length };
    },
    fileRecvEnd: async (id, commit, opts) => {
      const rec = active.get(id);
      active.delete(id);
      if (commit) {
        committedBytes = rec.buf;
        return { ok: true, finalName: 'resume-test.bin', savedPath: '/tmp/resume-test.bin' };
      }
      lastKeepForResume = Boolean(opts && opts.keepForResume);
      if (opts && opts.keepForResume && rec && rec.fp && rec.buf.length > 0 && rec.buf.length < rec.size) {
        staged.set(rec.fp, rec);
      }
      return { ok: true, aborted: true };
    },
  };
  const makePair = (onBin) => {
    const a = { readyState: 'open', bufferedAmount: 0, binaryType: 'arraybuffer', send(d) { queueMicrotask(() => { if (b.onmessage) b.onmessage({ data: d }); }); }, close() { this.readyState = 'closed'; if (this.onclose) this.onclose(); } };
    const b = { readyState: 'open', bufferedAmount: 0, binaryType: 'arraybuffer', send(d) { if (onBin) onBin(d, a, b); queueMicrotask(() => { if (a.onmessage) a.onmessage({ data: d }); }); }, close() { this.readyState = 'closed'; if (this.onclose) this.onclose(); } };
    return [a, b];
  };

  // Phase 1: Drop right after receiver flushes the first 512KB (50%)
  const fp = buildFileFingerprint(fakeFile);
  const [dcSend1, dcRecv1] = makePair();
  recvChunkHook = (bytes) => {
    if (!phase1Closed && bytes === 512 * 1024) {
      phase1Closed = true;
      dcRecv1.close();
      dcSend1.close();
    }
  };
  const mgrRecv1 = createFileTransferManager({ airdeskAPI: recvApi, showNotice: () => {} });
  const mgrSend1 = createFileTransferManager({ airdeskAPI: {}, showNotice: () => {} });
  mgrRecv1.attachFileTransferChannel(dcRecv1);
  mgrSend1.attachFileTransferChannel(dcSend1);
  mgrSend1.enqueueFilesForMobile([fakeFile]);
  await new Promise((r) => setTimeout(r, 120));
  recvChunkHook = null;
  assert.equal(lastKeepForResume, true, 'B4-6: disconnect mid-transfer must pass keepForResume: true');
  assert.ok(staged.has(fp) && staged.get(fp).buf.length === 512 * 1024, 'B4-6: staged .part must hold 512KB after 50% disconnect');

  // Phase 2: Reconnect and resume from 512KB -> byte-exact completion
  const resumedOffsets = [];
  const [dcSend2, dcRecv2] = makePair((d) => {
    if (typeof d === 'string' && d.includes('"file:accept"')) {
      try { resumedOffsets.push(JSON.parse(d).resumeOffset); } catch {}
    }
  });
  const mgrRecv2 = createFileTransferManager({ airdeskAPI: recvApi, showNotice: () => {} });
  const mgrSend2 = createFileTransferManager({ airdeskAPI: {}, showNotice: () => {} });
  mgrRecv2.attachFileTransferChannel(dcRecv2);
  mgrSend2.attachFileTransferChannel(dcSend2);
  mgrSend2.enqueueFilesForMobile([fakeFile]);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(resumedOffsets, [512 * 1024], 'B4-6: receiver must reply with exact disk resumeOffset');
  assert.ok(committedBytes && committedBytes.length === payload.length, 'B4-6: resumed file must commit full length');
  assert.equal(Buffer.compare(Buffer.from(committedBytes), Buffer.from(payload)), 0, 'B4-6: resumed file must be byte-exact');

  // 2. B2-6: Exact profile matrix prevents 4:2:0 10-bit + 4:4:4 8-bit from selecting 4:4:4 10-bit
  const neg = negotiateMachPipeline({
    hostCaps: { supported: true, vendor: 'nvidia', captureApis: ['dxgi_dd'], hevc444: true, hevc420: true, hevc10: true, maxFps: 120 },
    clientCaps: {
      supported: true,
      hevc444: true,
      hevc420: true,
      hevc10: true,
      profiles: { hevc444_10: false, hevc444_8: true, hevc420_10: true, hevc420_8: true },
    },
    hostPlatform: 'win32',
  });
  assert.equal(neg.accepted, true);
  assert.equal(neg.codec, 'hevc');
  assert.equal(neg.chroma, '444');
  assert.equal(neg.bitDepth, 8, 'B2-6: negotiator must respect profiles.hevc444_10=false and select 4:4:4 8-bit');

  // 3. B2-8: Dynamic weak-net SFB boost step via public evaluate()
  const sfb1 = createStaticFrameBoostController();
  const enter1 = sfb1.evaluate({
    nowMs: 10000,
    lastRemoteInputAt: 5000,
    txKbps: 100,
    currentTargetKbps: 1000,
    baseMaxKbps: 10000,
    hasActivePeer: true,
  });
  assert.equal(enter1.actionKind, 'enter_boost');
  assert.equal(enter1.targetKbps, 2200, 'B2-8: weak-net SFB floor should be 2200 kbps');
  const sfb2 = createStaticFrameBoostController();
  const enter2 = sfb2.evaluate({
    nowMs: 10000,
    lastRemoteInputAt: 5000,
    txKbps: 100,
    currentTargetKbps: 2000,
    baseMaxKbps: 10000,
    hasActivePeer: true,
  });
  assert.equal(enter2.actionKind, 'enter_boost');
  assert.equal(enter2.targetKbps, 2500, 'B2-8: SFB boost should step by 1.25x');

  // 4. B2-7 / B2-8 / B2-9 / B2-11 / preload / main resumeCapable wiring
  assert.ok(mainSrc.includes('const resumeCapable = meta.resumeCapable === true;'), 'B4-6: main.cjs must use resumeCapable as gate');
  assert.ok(preloadSrc.includes('keepForResume: true'), 'B4-6: preload fileRecvEnd must forward keepForResume');
  assert.ok(hostSrc.includes('abr.state.adaptiveScaleDownBy = restoreScale;'), 'B2-8: exit_boost must sync adaptiveScaleDownBy');
  assert.ok(hostSrc.includes('activeTargetBitrateKbps > 0 && activeTargetBitrateKbps < rawTier.maxKbps'), 'B2-9: handleMediaUpgradeOffer must preserve policy bitrate cap');
  assert.ok(viewerSrc.includes('if (!force && normalized === activeEngineMode)'), 'B2-11: requestSessionEngineSwitch must block duplicate same-mode switch');
  // 5. Long-filename fingerprint never truncates size/lastModified & pendingEngineSwitchTarget cleanup
  const longName = 'a'.repeat(160) + '.bin';
  const fpA = buildFileFingerprint({ name: longName, size: 1024, lastModified: 1700000001000 });
  const fpB = buildFileFingerprint({ name: longName, size: 1024, lastModified: 1700000002000 });
  assert.notEqual(fpA, fpB, 'B4-6: long-filename fingerprint must keep size/lastModified at the front');
  assert.ok(viewerSrc.includes('clearPendingEngineSwitch()'), 'B2-11: viewer must clear pendingEngineSwitchTarget on cleanup/failure/timeout');
  assert.ok(viewerSrc.includes('ENGINE_SWITCH_TIMEOUT_MS = 10000'), 'B2-11: viewer must enforce engine switch timeout');
  assert.ok(viewerSrc.includes('clearPendingEngineSwitch();') && viewerSrc.includes('引擎模式切换失败：'), 'B2-11: viewer must clear pendingEngineSwitchTarget on non-busyMcp ok:false');
  assert.ok(hostSrc.includes('abr.state.adaptiveScaleDownBy = wakeScale;'), 'B2-8: both SFB wake paths must sync adaptiveScaleDownBy');
}

await runBatch6CTests();

// v0.28.1 Batch 8A Regressions (B6-6, B6-9, B6-10, B6-11)
async function runBatch8ATests() {
  const { redactSensitiveText } = require('../electron/modules/agent-audit.cjs');
  const { buildSensitiveDenyPaths } = require('../electron/modules/agent-executor.cjs');
  const diagSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'diag-bundle.cjs'), 'utf8');
  const lanSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'lan-server.cjs'), 'utf8');
  const vsSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'viewer-store.cjs'), 'utf8');
  const rpSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'remote-power.cjs'), 'utf8');
  const execSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'agent-executor.cjs'), 'utf8');

  // 1. B6-10: Strengthened redaction regexes in agent-audit.cjs & diag-bundle.cjs
  assert.ok(!redactSensitiveText('airdesk-relay://host.example?key=supersecret123').includes('supersecret123'), 'B6-10: must redact airdesk-relay URL');
  assert.ok(!redactSensitiveText('localHostToken=deadbeef1234').includes('deadbeef1234'), 'B6-10: must redact localHostToken');
  assert.ok(!redactSensitiveText('AIRDESK_MCP_TOKEN=mcp_secret_99').includes('mcp_secret_99'), 'B6-10: must redact AIRDESK_MCP_TOKEN');
  assert.ok(!redactSensitiveText('x-airdesk-token: tok_xyz_123').includes('tok_xyz_123'), 'B6-10: must redact x-airdesk-token');
  assert.ok(!redactSensitiveText('http://alice:hunter2@proxy.local:8080').includes('hunter2'), 'B6-10: must redact URL credentials');
  assert.ok(!redactSensitiveText('C:\\Users\\Alice\\Desktop\\secret.txt').includes('\\Alice\\'), 'B6-10: must mask Windows username in paths');
  assert.ok(diagSrc.includes('localHostToken') && diagSrc.includes('airdeskMcpToken'), 'B6-10: diag-bundle SENSITIVE_KEY_RE must include localHostToken & airdeskMcpToken');

  // 2. B6-6: Expanded sensitive deny-list & child process env sanitization
  const fakeHome = process.platform === 'win32' ? 'C:\\Users\\TestUser' : '/home/testuser';
  const denies = buildSensitiveDenyPaths({ homeDir: fakeHome });
  assert.ok(denies.some((p) => p.toLowerCase().includes('.npmrc')), 'B6-6: deny-list must include .npmrc');
  assert.ok(denies.some((p) => p.toLowerCase().includes('.env')), 'B6-6: deny-list must include .env');
  assert.ok(denies.some((p) => p.toLowerCase().includes('mcp.json')), 'B6-6: deny-list must include .cursor/mcp.json');
  assert.ok(denies.some((p) => p.toLowerCase().includes('user data')), 'B6-6: deny-list must include Chrome/Edge User Data');
  assert.ok(denies.some((p) => p.toLowerCase().includes('protect')), 'B6-6: deny-list must include DPAPI Protect');
  assert.ok(execSrc.includes('buildSanitizedChildEnv'), 'B6-6: spawnShellCommand must strip sensitive env vars');

  // 3. B6-9 / B6-11: /api/health path stripping for non-loopback, 0o600 store write, absolute System32 paths
  assert.ok(lanSrc.includes('stripLocalPaths(payload)') && lanSrc.includes('isLoopbackHealth'), 'B6-9: /api/health must strip local paths for non-loopback clients');
  assert.ok(vsSrc.includes('mode: 0o600'), 'B6-11: viewer-store must write with mode 0o600');
  assert.ok(rpSrc.includes("resolveWinSystem32Exe('rundll32.exe')") && rpSrc.includes("resolveWinSystem32Exe('shutdown.exe')"), 'B6-11: remote-power must use absolute System32 paths');
}

await runBatch8ATests();

// v0.28.1 Batch 8B Regressions (B6-8 host-security.json encryption migration, B6-5 owner.sid DACL, B4-8 ResolveCaptionButtonHit)
async function runBatch8BTests() {
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const { createSecretCodec } = require('../electron/modules/secret-codec.cjs');
  const elevatedSrc = fs.readFileSync(path.join(__dirname, '..', 'native', 'win-elevated-service.cs'), 'utf8');

  // 1. B6-8: Legacy plaintext host-security.json auto-upgrades to encrypted hash when safeStorage is available
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-b8b-'));
  try {
    const secFile = path.join(tmpDir, 'host-security.json');
    const plainSalt = '0123456789abcdef0123456789abcdef';
    const plainHash = 'a'.repeat(64);
    fs.writeFileSync(secFile, JSON.stringify({ salt: plainSalt, hash: plainHash, failedAttempts: 0, lockedUntilMs: 0, updatedAt: 1 }), 'utf8');
    const fakeCodec = createSecretCodec({
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8'),
      },
    });
    const ts = createTrustStore({ userDataDir: tmpDir, secretCodec: fakeCodec });
    const status = ts.getUnattendedPasswordStatus();
    assert.equal(status.enabled, true, 'B6-8: legacy plaintext host-security.json must load cleanly');
    const upgraded = JSON.parse(fs.readFileSync(secFile, 'utf8'));
    assert.ok(String(upgraded.hash || '').startsWith('enc:v1:'), 'B6-8: legacy plaintext hash must auto-upgrade to enc:v1: on load');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 2. B6-5 & B4-8: Elevated service owner.sid DACL & WM_GETTITLEBARINFOEX caption resolution
  assert.ok(elevatedSrc.includes('TryLoadConfiguredOwnerSid()') && elevatedSrc.includes('BuiltinAdministratorsSid'), 'B6-5: elevated service must narrow DACL to SYSTEM/Admins/owner.sid');
  assert.ok(elevatedSrc.includes('ResolveCaptionButtonHit(root, pt, hitResult.ToInt32())') && elevatedSrc.includes('WM_GETTITLEBARINFOEX'), 'B4-8: elevated service must port WM_GETTITLEBARINFOEX caption hit-testing');
}

await runBatch8BTests();

// v0.28.1 Batch 9 Regressions (B7-1..B7-8 UI/UX, HUD toast, fallback zh, log rotation, streaming diag bundle, packaging slimdown)
async function runBatch9Tests() {
  const { buildDiagnosticBundle } = require('../electron/modules/diag-bundle.cjs');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'theme.css'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const wdSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'main-loop-watchdog.cjs'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

  // 1. B7-1..B7-5: UI bindings, auto codec, HUD toast, Chinese fallback map, popover scroll
  assert.ok(viewerSrc.includes("el('vMachTrafficGuardDesc')"), 'B7-1: viewer must bind vMachTrafficGuardDesc');
  assert.ok(viewerSrc.includes("codecPreference: 'auto'") && viewerSrc.includes("if (pref === 'auto')"), 'B7-2: viewer Mach prefs must support codecPreference=auto');
  assert.ok(htmlSrc.includes('id="vHudToast"') && viewerSrc.includes("el('vHudToast')"), 'B7-3: HUD toast element must be wired');
  assert.ok(viewerSrc.includes('FALLBACK_REASON_ZH') && viewerSrc.includes('formatFallbackReasonZh(reason)'), 'B7-4: Mach fallback reasons must be localized in Chinese');
  assert.ok(cssSrc.includes('max-height: calc(100vh - 96px);') && cssSrc.includes('overflow-y: auto;'), 'B7-5: hud-quality-popover must be scrollable on 720p/150% DPI');

  // 2. B7-6 & B7-7: Log rotation (2MB x 2 backups, 0o600) and main.cjs diagnostic imports
  assert.ok(mainSrc.includes('function appendRotatingLog(') && mainSrc.includes('2 * 1024 * 1024'), 'B7-6: main.cjs must rotate main-process-errors.log at 2MB');
  assert.ok(wdSrc.includes('LOG_MAX_BYTES = 2 * 1024 * 1024') && wdSrc.includes('mode: 0o600'), 'B7-6: main-loop-watchdog must rotate main-freeze-diag.log at 2MB with mode 0o600');
  assert.ok(
    mainSrc.includes('const { createInputRouter, getInputDiagnostics }') &&
      mainSrc.includes('const { createMainLoopWatchdog, getMainLoopDiagnostics }'),
    'B7-7: main.cjs must import getInputDiagnostics and getMainLoopDiagnostics for export-diag-bundle'
  );

  // 3. B7-7: Redacted diagnostic bundle includes streaming section
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-b9-diag-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'stream-telemetry.jsonl'), '{"ts":1,"fps":60,"token":"secret_val"}\n', 'utf8');
    const bundle = buildDiagnosticBundle({
      appVersion: '0.28.1',
      userDataDir: tmpDir,
      streamingDiagnostics: {
        encoder: { activeCodec: 'hevc' },
        machNative: { running: true },
        machTimeline: [{ ts: 1, bitrateKbps: 12000 }],
        mainLoop: { freezeCount: 0 },
        input: { rxTotal: 10 },
      },
    });
    assert.ok(bundle.streaming && bundle.streaming.encoder && bundle.streaming.encoder.activeCodec === 'hevc', 'B7-7: bundle must include streaming.encoder');
    assert.ok(Array.isArray(bundle.streaming.machTimeline) && bundle.streaming.machTimeline.length === 1, 'B7-7: bundle must include streaming.machTimeline');
    assert.ok(bundle.streaming.mainLoop && bundle.streaming.mainLoop.freezeCount === 0, 'B7-7: bundle must include streaming.mainLoop');
    assert.ok(Array.isArray(bundle.streaming.telemetryRecent) && bundle.streaming.telemetryRecent.length === 1, 'B7-7: bundle must include streaming.telemetryRecent');
    assert.ok(!JSON.stringify(bundle.streaming.telemetryRecent).includes('secret_val'), 'B7-7: streaming telemetry must remain redacted');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 4. B7-8: Packaging exclusions for mach-encoder source/build and native C#/Swift sources
  assert.ok(pkg.build.files.includes('!native/mach-encoder/**'), 'B7-8: package.json build.files must exclude native/mach-encoder/**');
  assert.ok(pkg.build.files.includes('!native/**/*.cs'), 'B7-8: package.json build.files must exclude native/**/*.cs');
  assert.ok(pkg.build.asarUnpack.includes('!native/mach-encoder/**'), 'B7-8: package.json asarUnpack must exclude native/mach-encoder/**');
}

await runBatch9Tests();

// v0.28.1 Batch 10 Regressions (B1-7 independent frame Uint8Array, B1-8 D3D11 InputView ABA cache, B1-9 WebGL2 lost timeout & static PLI timer, B7-9 async telemetry)
async function runBatch10Tests() {
  const encDiag = require('../electron/modules/encoder-diagnostics.cjs');
  const { createMachHostPipeline } = await import('../renderer/engines/mach/mach-host-pipeline.mjs');
  const mgrSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'mach-native-manager.cjs'), 'utf8');
  const cscHdr = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'csc_d3d11.h'), 'utf8');
  const cscCpp = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'csc_d3d11.cpp'), 'utf8');
  const capHdr = fs.readFileSync(path.join(__dirname, '..', 'native', 'mach-encoder', 'src', 'capture_dxgi.h'), 'utf8');
  const decSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'engines', 'mach', 'mach-webcodecs-decoder.mjs'), 'utf8');

  // 1. B1-7: Single-frame independent Uint8Array drain without MessagePortMain transfer-list misuse
  assert.ok(mgrSrc.includes('function takeRxUint8Array(') && !mgrSrc.includes('activePortMain.postMessage(frameBuf, ['), 'B1-7: mach-native-manager must drain into independent Uint8Array and never pass ArrayBuffer in Electron MessagePortMain transfer list');

  // 2. B1-8: ABA-safe cached ID3D11VideoProcessorInputView keyed by pointer + monotonic textureGen
  assert.ok(capHdr.includes('currentTextureGen()') && cscHdr.includes('cachedInputView_') && cscCpp.includes('cachedInputGen_ != textureGen'), 'B1-8: D3D11ColorConverter must cache InputView with pointer + textureGen ABA guard');

  // 3. B1-9: WebGL2 2s recovery timeout & static-screen pendingPliAfterDrain 600ms timer
  assert.ok(decSrc.includes('webgl_context_lost_unrecovered') && decSrc.includes('glClearLostTimer'), 'B1-9: WebCodecs decoder must bound webglcontextlost recovery to 2s and clear timer on close/restore');
  const idrReasons = [];
  const pipe = createMachHostPipeline({
    getDataChannel: () => ({ readyState: 'open', bufferedAmount: 512 * 1024, send: () => {} }),
    onRequestIdr: (r) => idrReasons.push(r),
  });
  pipe.configure({ bitrateKbps: 20000, initialBitrateKbps: 10000, minKbps: 1000, isWanPath: false });
  assert.equal(pipe.handlePli('static_test'), false, 'B1-9: congested PLI should defer to pendingPliAfterDrain');
  await new Promise((r) => setTimeout(r, 700));
  pipe.stop();
  assert.ok(idrReasons.includes('static_test'), 'B1-9: deferred PLI must fire within 600ms timer even on static screen');

  // 4. B7-9: Async serialized telemetry writes preserving scaleDownBy/sourceW/sourceH
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-b10-tel-'));
  try {
    const logPath = path.join(tmpDir, 'stream-telemetry.jsonl');
    encDiag.configureTelemetryLog(logPath, { maxBytes: 16384 });
    const snap = encDiag.updateEncoderDiagnostics({
      w: 1920,
      h: 1080,
      sourceW: 2560,
      sourceH: 1440,
      scaleDownBy: 1.33,
      txFps: 60,
    });
    assert.equal(snap.sourceW, 2560, 'B7-9: snapshot must preserve sourceW');
    assert.equal(snap.scaleDownBy, 1.33, 'B7-9: snapshot must preserve scaleDownBy');
    await encDiag.flushTelemetryWrites();
    const written = fs.readFileSync(logPath, 'utf8');
    assert.ok(written.includes('"sourceW":2560') && written.includes('"scaleDownBy":1.33'), 'B7-9: async JSONL record must persist sourceW & scaleDownBy');
  } finally {
    encDiag.configureTelemetryLog(null);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

await runBatch10Tests();

// v0.28.1 Batch 11 Regressions (B5-9 macOS UI guard, B5-10 Swift input polish, B4-7 multi-window hotkey isolation, B4-11 extended VK & 8K clipboard cap)
async function runBatch11Tests() {
  const { readClipboardImagePng } = require('../electron/modules/clipboard-image.cjs');
  const swiftSrc = fs.readFileSync(path.join(__dirname, '..', 'native', 'mac-input-helper.swift'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const winHelperSrc = fs.readFileSync(path.join(__dirname, '..', 'native', 'win-input-helper.cs'), 'utf8');
  const winElevSrc = fs.readFileSync(path.join(__dirname, '..', 'native', 'win-elevated-service.cs'), 'utf8');

  // 1. B5-10: Swift surrogate-safe 16-unit UTF-16 chunking, double-click clickState, x1/x2 drag, fine pixel scroll
  assert.ok(swiftSrc.includes('lastUnit >= 0xD800 && lastUnit <= 0xDBFF'), 'B5-10: Swift text:unicode must avoid splitting UTF-16 surrogate pairs');
  assert.ok(swiftSrc.includes('.mouseEventClickState') && swiftSrc.includes('nextClickState('), 'B5-10: Swift helper must track clickState for double/triple clicks');
  assert.ok(swiftSrc.includes('units: .pixel') && swiftSrc.includes('abs(rawDy) < 0.25'), 'B5-10: Swift helper must use .pixel scroll for fine trackpad deltas');
  assert.ok(swiftSrc.includes('if x1Down, let cgBtn = CGMouseButton(rawValue: 3)'), 'B5-10: Swift moveEventType must support x1/x2 dragging');

  // 2. B4-7: Multi-window hotkey capture isolation
  assert.ok(
    mainSrc.includes('senderMeta.webContentsId !== activeCaptureWebContentsId'),
    'B4-7: setViewerHotkeyCaptureActive(false) must reject release from non-owning webContentsId'
  );

  // 3. B5-9: macOS hides/disables Windows-only controls
  assert.ok(hostSrc.includes("cachedHostPlatform === 'darwin'") && hostSrc.includes("'仅 Windows 支持'"), 'B5-9: host.js must disable Windows-only toggles on darwin');

  // 4. B4-11: Extended VK mapping in both Windows C# helpers & 8K pixel cap in clipboard-image.cjs
  for (const [label, src] of [['win-input-helper.cs', winHelperSrc], ['win-elevated-service.cs', winElevSrc]]) {
    assert.ok(
      src.includes('code == "Pause"') &&
        src.includes('code == "ContextMenu"') &&
        src.includes('code == "NumLock"') &&
        src.includes('code == "ScrollLock"') &&
        src.includes('code == "IntlBackslash"') &&
        src.includes('fn <= 24'),
      `B4-11: ${label} TryMapCodeToVk must map Pause/ContextMenu/NumLock/ScrollLock/IntlBackslash/F13-F24`
    );
  }
  let toPngCalled = false;
  const giantRes = readClipboardImagePng({
    readImage: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 8192, height: 4320 }), // 35.3M pixels > 33M
      toPNG: () => {
        toPngCalled = true;
        return Buffer.alloc(0);
      },
    }),
  });
  assert.equal(giantRes.ok, false, 'B4-11: >33M pixel clipboard image must be rejected');
  assert.equal(giantRes.reason, 'image_resolution_too_large');
  assert.equal(toPngCalled, false, 'B4-11: oversized clipboard image must reject BEFORE synchronous toPNG()');
}

await runBatch11Tests();

// v0.28.1 Batch 12A+12B Regressions (B7-10 CSS/lint, B7-11 a11y & non-blocking confirm, B7-12 static DOM ID & syntax gates)
async function runBatch12Tests() {
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'theme.css'), 'utf8');

  // 1. B7-12: Static DOM ID cross-check for all el('...') bindings in viewer.js against index.html
  const htmlIds = new Set();
  for (const m of htmlSrc.matchAll(/\bid="([^"]+)"/g)) {
    htmlIds.add(m[1]);
  }
  const missingViewerIds = [];
  for (const m of viewerSrc.matchAll(/\bel\(['"]([A-Za-z0-9_-]+)['"]\)/g)) {
    if (!htmlIds.has(m[1])) missingViewerIds.push(m[1]);
  }
  assert.deepEqual(
    missingViewerIds,
    [],
    `B7-12: viewer.js el(...) references missing DOM IDs in index.html: ${missingViewerIds.join(', ')}`
  );

  // 2. B7-10: No undefined var(--warning) in theme.css
  assert.ok(!/var\(\s*--warning\b/.test(cssSrc), 'B7-10: theme.css must use var(--warn) instead of undefined var(--warning)');

  // 3. B7-11: Zero synchronous window.confirm() in viewer.js; a11y attributes & Escape close on trafficStatsModal
  assert.ok(!viewerSrc.includes('window.confirm('), 'B7-11: viewer.js must not call blocking window.confirm()');
  assert.ok(viewerSrc.includes('function showViewerConfirm(') && htmlSrc.includes('id="vConfirmModal"'), 'B7-11: viewer must use non-blocking #vConfirmModal');
  assert.ok(htmlSrc.includes('id="vHudDisplaySelect" aria-label='), 'B7-11: #vHudDisplaySelect must have aria-label');
  assert.ok(viewerSrc.includes("ev.key === 'Escape' && trafficModal.style.display !== 'none'"), 'B7-11: #trafficStatsModal must close on Escape and restore focus');
}

await runBatch12Tests();

// v0.28.2 Phase 1 Regressions (data_only <-> av bidirectional renegotiation, popout upgrade, embedded HUD overlap)
async function runV0282Phase1Tests() {
  const { hasActiveVideoMediaInSdp } = await import('../renderer/modules/agent-rpc.mjs');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'theme.css'), 'utf8');

  // 1. hasActiveVideoMediaInSdp handles active video, a=inactive, port 0, and data-only SDPs
  assert.equal(
    hasActiveVideoMediaInSdp('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'),
    false,
    'pure data-only SDP must return false'
  );
  assert.equal(
    hasActiveVideoMediaInSdp('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'),
    true,
    'active recvonly m=video SDP must return true'
  );
  assert.equal(
    hasActiveVideoMediaInSdp('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=inactive\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'),
    false,
    'Unified Plan a=inactive m=video SDP must return false'
  );
  assert.equal(
    hasActiveVideoMediaInSdp('v=0\r\nm=video 0 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n'),
    false,
    'rejected port-0 m=video SDP must return false'
  );

  // 2. Viewer bidirectional media transition, timeout rollback & popout upgrade routing
  assert.ok(viewerSrc.includes('async function downgradeAvToDataOnly()'), 'viewer.js must implement downgradeAvToDataOnly');
  assert.ok(viewerSrc.includes('function schedulePendingMediaTransitionTimeout('), 'viewer.js must guard renegotiation with timeout rollback');
  assert.ok(viewerSrc.includes('lastApprovedStartRtcOpts.mediaMode = targetMode'), 'viewer.js must sync lastApprovedStartRtcOpts.mediaMode on renegotiation');
  assert.ok(viewerSrc.includes('function buildPopoutSpecFromEndpoint('), 'viewer.js must build popout spec cleanly');
  assert.ok(viewerSrc.includes("vDataOnlyCheck.checked = spec.mediaMode === 'data_only'"), 'popoutConnectRunner must sync vDataOnlyCheck from spec.mediaMode');
  assert.ok(viewerSrc.includes('一次性临时协助不支持跨窗重连，已在主窗口原地开启画面'), 'ephemeral popout upgrade must fall back in-place with notice');

  // 3. Host downgrade cleanup, transceiver reuse & Mach guard
  assert.ok(hostSrc.includes("reason === 'pc_cleanup' || reason === 'downgrade_data_only'"), 'stopMachNativeSession must not resume WebRTC video on downgrade_data_only');
  assert.ok(hostSrc.includes('const hasLiveVideoSender = Boolean('), 'host.js must verify live videoSender track before skipping capture on re-upgrade');
  assert.ok(hostSrc.includes('const existingVideoTransceiver = targetPc'), 'attachMediaTracksToPc must reuse existing video transceiver on re-upgrade');
  assert.ok(hostSrc.includes("mediaMode: nextMediaMode"), 'host.js rtc:answer must echo negotiated mediaMode');

  // 4. Embedded HUD overlap & data-only overlay DOM/CSS
  assert.ok(htmlSrc.includes('id="vBtnDowngradeData"') && htmlSrc.includes('id="vHudDowngradeDataBtn"') && htmlSrc.includes('id="vDataOnlyOverlay"'), 'index.html must include downgrade buttons and data-only overlay');
  assert.ok(htmlSrc.includes('class="hud-group hud-group-left"') && htmlSrc.includes('class="hud-group hud-group-right"'), 'viewer HUD must separate left and right flex groups');
  assert.ok(cssSrc.includes('body[data-engine-mode="mach"] .viewer-hud #vHudStats'), 'theme.css must hide duplicate Cruise stats text in Mach HUD');
  assert.ok(cssSrc.includes('.hud-group-left') && cssSrc.includes('overflow: hidden;') && cssSrc.includes('.hud-group-right'), 'theme.css must isolate left/right HUD groups to prevent overlap');
}

await runV0282Phase1Tests();

// v0.28.2 Phase 2 Regressions (Cruise low-latency: hw 60fps default, tightened JB zero-clamp, 4-stage latency HUD, SFB 200ms/15fps)
async function runV0282Phase2Tests() {
  const { JITTER_BUFFER_PROFILES, createJitterBufferGuard } = await import(
    '../renderer/modules/jitter-buffer-guard.mjs'
  );
  const { VIEWER_SCENE_PRESETS } = await import('../renderer/modules/viewer-protocol.mjs');
  const { createStaticFrameBoostController } = await import(
    '../renderer/engines/cruise/static-frame-boost.mjs'
  );
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const viewerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'viewer.js'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');

  // 1. Tightened Cruise JB profiles & unconditional zero-clamp on soft_reclamp
  assert.equal(JITTER_BUFFER_PROFILES.ultra_low.softMs, 85);
  assert.equal(JITTER_BUFFER_PROFILES.ultra_low.hardMs, 160);
  assert.equal(JITTER_BUFFER_PROFILES.ultra_low.healthyMs, 45);
  assert.equal(JITTER_BUFFER_PROFILES.wan_low.softMs, 105);
  assert.equal(JITTER_BUFFER_PROFILES.wan_low.hardMs, 195);
  assert.equal(JITTER_BUFFER_PROFILES.wan_low.healthyMs, 55);
  assert.equal(JITTER_BUFFER_PROFILES.balanced.baseTargetMs, 15);
  assert.equal(JITTER_BUFFER_PROFILES.balanced.softMs, 130);
  assert.equal(JITTER_BUFFER_PROFILES.balanced.hardMs, 240);
  assert.equal(JITTER_BUFFER_PROFILES.balanced.healthyMs, 70);
  assert.equal(VIEWER_SCENE_PRESETS.office.latencyMode, 'wan_low');

  const jbSharp = createJitterBufferGuard();
  jbSharp.evaluate({ latencyMode: 'sharp_text', jbMs: 280, rxFps: 30, nowMs: 1000 });
  const softDec = jbSharp.evaluate({ latencyMode: 'sharp_text', jbMs: 280, rxFps: 30, nowMs: 3000 });
  assert.ok(softDec && softDec.action === 'soft_reclamp', 'sharp_text must soft_reclamp after 2 ticks');
  assert.equal(softDec.applyTargetMs, 0, 'soft_reclamp must always drain to 0ms');
  assert.equal(softDec.resetNullFirst, true);
  jbSharp.evaluate({ latencyMode: 'sharp_text', jbMs: 100, rxFps: 30, nowMs: 5000 });
  jbSharp.evaluate({ latencyMode: 'sharp_text', jbMs: 100, rxFps: 30, nowMs: 7000 });
  const restoreDec = jbSharp.evaluate({ latencyMode: 'sharp_text', jbMs: 100, rxFps: 30, nowMs: 9000 });
  assert.ok(restoreDec && restoreDec.action === 'restore_base' && restoreDec.applyTargetMs === 35, 'sharp_text must restore baseTargetMs after 3 healthy ticks');

  // 2. SFB 4s enterDelay / 15fps boost & 200ms poll interval
  const sfb = createStaticFrameBoostController();
  const notYet = sfb.evaluate({ nowMs: 103500, lastRemoteInputAt: 100000, txKbps: 200, txFps: 15, currentTargetKbps: 4000, baseMaxKbps: 8000, currentScaleDownBy: 1.0, hasActivePeer: true });
  assert.equal(notYet.actionKind, 'none', 'SFB must wait 4000ms before entering static boost');
  const entered = sfb.evaluate({ nowMs: 104500, lastRemoteInputAt: 100000, txKbps: 200, txFps: 15, currentTargetKbps: 4000, baseMaxKbps: 8000, currentScaleDownBy: 1.0, hasActivePeer: true });
  assert.equal(entered.actionKind, 'enter_boost', 'SFB must enter static boost at >= 4000ms');
  assert.equal(entered.targetFps, 15, 'SFB default boostFps must be 15fps');
  assert.ok(hostSrc.includes('staticBoostPrevTs = ts;\n    } catch {}\n  }, 200);') || hostSrc.includes('staticBoostPrevTs = ts;\r\n    } catch {}\r\n  }, 200);'), 'host.js SFB motion poll must run at 200ms');

  // 3. Capability-aware 60fps, swEncodeWarn floor, 4-stage latency HUD & detail-only invariant
  assert.ok(hostSrc.includes("if (framerateSelect && localStorage.getItem(STORAGE_FPS_KEY) === null && hasHwEnc && framerateSelect.value !== '60')"), 'host.js must auto-default 60fps on hardware-encoder hosts');
  assert.ok(hostSrc.includes('const swEncodeScaleFloor = !isMach && cruiseSwEncodeWarnActive && !sfbActiveNow ? 1.5 : 1.0;'), 'host.js must integrate swEncodeScaleFloor into applyVideoParameters');
  assert.ok(viewerSrc.includes('fps: 60,'), 'viewer.js viewerPrefs initial fps must be 60');
  assert.ok(!viewerSrc.includes("p.id === 'office' ? 'sharp_text'"), 'viewer.js must not fall back office preset to sharp_text');
  assert.ok(htmlSrc.includes('id="vLatencyBreakdownBox"') && htmlSrc.includes('id="vLatNetVal"') && htmlSrc.includes('id="vLatTotalVal"'), 'index.html must include 4-stage latency breakdown HUD');

  // 4. Red-team review fixes (3 P1 + 2 P2)
  assert.ok(viewerSrc.includes('viewerVideo.srcObject = new MediaStream([track]);') && viewerSrc.includes('applyReceiverLatencyHint();') && viewerSrc.includes('sendCurrentPolicy();'), 'P1-1: secondary upgrade must rebind receivers/srcObject and re-apply latency/policy');
  assert.ok(viewerSrc.includes('function ensureMachVideoDataChannel(') && viewerSrc.includes('async function sendMachHelloIfEligible('), 'P1-2: Mach upgrade must ensure machVideoDc and resend mach:hello');
  assert.ok(hostSrc.includes('mediaCapture.clearWarmDisplayTracks();') && hostSrc.includes('mediaCapture.getLocalStream() && displaySelect'), 'P1-3: HW encoder probe switching 30->60fps must refresh active capture tracks');
  assert.ok(viewerSrc.includes('latestTxEncodeMs = null;') && viewerSrc.includes('now - ultraLowJbStickySinceMs >= 1800 && now - lastUltraLowNudgeAtMs >= 3800'), 'P2-4/5: downgrade must clear stale telemetry and ultra_low nudge must tolerate 2s timer jitter');
}

await runV0282Phase2Tests();

// v0.30.0 AI Agent / MCP Workbench Upgrades (full approval + diff preview B6-6, crop screenshot, pause/yield, workspace presets & command allowlist)
async function runV0300Tests() {
  const {
    AGENT_WORKSPACE_PRESETS,
    resolveAgentWorkspacePreset,
    analyzeCommandRisk,
    validateCommandAgainstAllowlist,
    buildLineDiffPreview,
    normalizeScreenshotCrop,
    createAgentExecutor,
  } = require('../electron/modules/agent-executor.cjs');
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'host.js'), 'utf8');
  const mcpSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'mcp-server.cjs'), 'utf8');

  // 1. B6-6: Full-command approval (>320 chars NOT truncated) + risk analyzer + line diff preview
  const longCmd = 'npm test ' + '--arg=value '.repeat(40) + '&& rm -rf /tmp/build';
  assert.ok(longCmd.length > 400);
  const risk = analyzeCommandRisk(longCmd);
  assert.equal(risk.level, 'high', 'v0.30.0: recursive delete + long command must trigger high risk');
  assert.ok(risk.flags.some((f) => f.id === 'recursive_delete'), 'v0.30.0: must detect recursive_delete flag');
  assert.ok(risk.flags.some((f) => f.id === 'long_command'), 'v0.30.0: must detect long_command flag');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v0300-'));
  try {
    const sampleFile = path.join(tmpDir, 'demo.txt');
    fs.writeFileSync(sampleFile, 'line1\nline2\nline3\n', 'utf8');

    const editDiff = buildLineDiffPreview({
      tool: 'edit_file',
      filePath: sampleFile,
      oldText: 'line2',
      newText: 'line2_updated\nline2b',
    });
    assert.equal(editDiff.removedLines, 1);
    assert.equal(editDiff.addedLines, 2);
    assert.ok(editDiff.lines.some((l) => l.kind === 'del' && l.text === '-line2'));
    assert.ok(editDiff.lines.some((l) => l.kind === 'add' && l.text === '+line2_updated'));

    const writeDiff = buildLineDiffPreview({
      tool: 'write_file',
      filePath: sampleFile,
      content: 'line1\nline2_changed\nline3\n',
    });
    assert.equal(writeDiff.isNewFile, false);
    assert.equal(writeDiff.removedLines, 1);
    assert.equal(writeDiff.addedLines, 1);

    // Confirm mode sends full command (>320 chars) + risk + diffPreview
    const capturedApprovals = [];
    const execInstance = createAgentExecutor({
      getPolicy: () => ({ mode: 'confirm', allowedRoots: [tmpDir], allowedCommandPrefixes: [] }),
      homeDir: tmpDir,
      requestToolApproval: async (req) => {
        capturedApprovals.push(req);
        return { approved: false, reason: 'test_inspect' };
      },
      captureScreenshot: async (opts) => ({ ...opts, ok: true }),
    });
    await assert.rejects(
      () => execInstance.execute({ reqId: 'r1', tool: 'exec', args: { command: longCmd, cwd: tmpDir } }),
      (e) => e && e.code === 'CONFIRM_DENIED'
    );
    assert.equal(capturedApprovals.length, 1);
    assert.ok(capturedApprovals[0].target.length > 400, 'B6-6: confirm target must NOT be truncated at 320 chars');
    assert.equal(capturedApprovals[0].risk.level, 'high');

    await assert.rejects(
      () =>
        execInstance.execute({
          reqId: 'r2',
          tool: 'edit_file',
          args: { path: sampleFile, oldText: 'line2', newText: 'line2_v2' },
        }),
      (e) => e && e.code === 'CONFIRM_DENIED'
    );
    assert.equal(capturedApprovals.length, 2);
    assert.ok(capturedApprovals[1].diffPreview && capturedApprovals[1].diffPreview.addedLines === 1);

    // 2. Pause / physical-override yield blocks mutating tools while keeping readonly tools working
    execInstance.setPaused(true, 'physical_mouse_override');
    assert.equal(execInstance.getStatus().paused, true);
    await assert.rejects(
      () => execInstance.execute({ reqId: 'r3', tool: 'write_file', args: { path: sampleFile, content: 'x' } }),
      (e) => e && e.code === 'AGENT_PAUSED'
    );
    const shotRes = await execInstance.execute({
      reqId: 'r4',
      tool: 'remote_screenshot',
      args: { maxWidth: 1280, crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } },
    });
    assert.ok(shotRes && shotRes.crop && shotRes.crop.width === 0.5, 'v0.30.0: remote_screenshot must forward crop');
    execInstance.setPaused(false);
    assert.equal(execInstance.getStatus().paused, false);

    // 3. Screenshot crop normalization (normalized & pixel modes)
    const normCrop = normalizeScreenshotCrop({ x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, 1280, 720);
    assert.deepEqual(normCrop, { x: 320, y: 360, width: 640, height: 360 });
    const pxCrop = normalizeScreenshotCrop({ x: 100, y: 50, width: 400, height: 300, normalized: false }, 1280, 720);
    assert.deepEqual(pxCrop, { x: 100, y: 50, width: 400, height: 300 });

    // 4. Workspace presets & command allowlist (including shell-chaining rejection)
    assert.ok(AGENT_WORKSPACE_PRESETS.project_build && AGENT_WORKSPACE_PRESETS.project_confirm);
    const resolved = resolveAgentWorkspacePreset('project_build', { projectDir: tmpDir });
    assert.equal(resolved.mode, 'full');
    assert.deepEqual(resolved.allowedRoots, [tmpDir]);
    assert.ok(resolved.allowedCommandPrefixes.includes('npm'));
    assert.equal(validateCommandAgainstAllowlist('npm test', resolved.allowedCommandPrefixes).ok, true);
    assert.equal(validateCommandAgainstAllowlist('npm test && del /s /q C:\\', resolved.allowedCommandPrefixes).ok, false);
    assert.equal(validateCommandAgainstAllowlist('powershell -c whoami', resolved.allowedCommandPrefixes).ok, false);

    // 5. TrustStore persists agentCommandAllowlist & agentAutoPauseOnOverride
    const ts = createTrustStore({ userDataDir: tmpDir });
    const updated = ts.updateHostSettings({
      agentCommandAllowlist: ['npm.cmd', 'git', 'bad;cmd'],
      agentAutoPauseOnOverride: false,
    });
    assert.deepEqual(updated.agentCommandAllowlist, ['npm', 'git']);
    assert.equal(updated.agentAutoPauseOnOverride, false);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 6. UI & MCP schema presence checks
  assert.ok(mcpSrc.includes('crop: {') && mcpSrc.includes('normalized:'), 'v0.30.0: MCP remote_screenshot schema must expose crop');
  for (const id of ['agentConfirmRiskBanner', 'agentConfirmDiff', 'agentProgressBar', 'btnAgentPauseToggle', 'agentPresetSelect', 'agentCmdAllowlistInput']) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `v0.30.0: index.html missing #${id}`);
  }
  assert.ok(hostSrc.includes('agentSetPaused'), 'v0.30.0: host.js must wire agentSetPaused');
}

await runV0300Tests();

// v0.31.0 Security Tail Closure (B6-5 owner.sid/host-dir/no-cli-secret, B6-9 firewall private/domain & per-IP lockout) + GitHub Updater + Encrypted Backup
async function runV0310Tests() {
  const { createTrustStore } = require('../electron/modules/trust-store.cjs');
  const {
    compareSemver,
    isAllowedGithubReleaseUrl,
    checkGithubReleaseUpdate,
  } = require('../electron/modules/release-updater.cjs');
  const {
    exportEncryptedBackup,
    importEncryptedBackup,
  } = require('../electron/modules/config-backup.cjs');
  const nhSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'native-helper.cjs'), 'utf8');
  const csSrc = fs.readFileSync(path.join(__dirname, '..', 'native', 'win-elevated-service.cs'), 'utf8');
  const lanSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'modules', 'lan-server.cjs'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');

  // 1. B6-5: owner.sid + host-dir.txt + in-script RNG pipeSecret (never in CLI) + IsAllowedHostBinary dir validation
  assert.ok(nhSrc.includes('ELEVATED_OWNER_SID_PATH') && nhSrc.includes('ELEVATED_HOST_DIR_PATH'), 'B6-5: native-helper must manage owner.sid and host-dir.txt');
  assert.ok(nhSrc.includes('RNGCryptoServiceProvider') && !nhSrc.includes("const pipeSecret = crypto.randomBytes(32)"), 'B6-5: pipeSecret must be generated inside elevated script, not interpolated into command line');
  assert.ok(csSrc.includes('TryLoadConfiguredHostDir()') && csSrc.includes('IsPathUnderDirectory(') && csSrc.includes('\\\\appdata\\\\local\\\\temp\\\\'), 'B6-5: IsAllowedHostBinary must validate directory and block temp/downloads/UNC paths');

  // 2. B6-9: Firewall default private,domain + per-source-IP unattended password lockout
  assert.ok(lanSrc.includes("const fwProfile = includePublic ? 'any' : 'private,domain';"), 'B6-9: firewall rule must default to private,domain');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-v0310-'));
  try {
    const ts = createTrustStore({ userDataDir: tmpDir });
    ts.setUnattendedPassword('SuperSecret#2026');
    const now0 = Date.now();
    // Attacker IP fails 5 times -> locked
    for (let i = 0; i < 5; i++) {
      const ch = ts.createPasswordChallenge({ clientIp: '198.51.100.9', nowTs: now0 + i });
      assert.equal(ch.ok, true);
      const vr = ts.verifyPasswordChallenge({
        challengeId: ch.challengeId,
        proof: '0'.repeat(64),
        ipMasked: '198.51.100.9',
        nowTs: now0 + i + 1,
      });
      if (i < 4) assert.equal(vr.code, 'PASSWORD_INVALID');
      else assert.equal(vr.code, 'PASSWORD_LOCKED');
    }
    const attackerBlocked = ts.createPasswordChallenge({ clientIp: '198.51.100.9', nowTs: now0 + 10 });
    assert.equal(attackerBlocked.ok, false);
    assert.equal(attackerBlocked.code, 'PASSWORD_LOCKED', 'B6-9: attacker IP must be locked');

    // Legitimate owner IP must NOT be locked out by attacker IP
    const ownerChal = ts.createPasswordChallenge({ clientIp: '100.127.63.10', nowTs: now0 + 10 });
    assert.equal(ownerChal.ok, true, 'B6-9: legitimate IP must remain unaffected by another IP lockout');
    const ownerHash = crypto.scryptSync('SuperSecret#2026', Buffer.from(ownerChal.salt, 'hex'), ownerChal.dkLen, {
      N: ownerChal.n,
      r: ownerChal.r,
      p: ownerChal.p,
    }).toString('hex');
    const hostId = ts.getOrCreateHostIdentity().hostId;
    const ownerProof = crypto
      .createHmac('sha256', Buffer.from(ownerHash, 'hex'))
      .update(`airdesk-pw-v1:${hostId}:${ownerChal.challengeId}:${ownerChal.nonce}`)
      .digest('hex');
    const ownerRes = ts.verifyPasswordChallenge({
      challengeId: ownerChal.challengeId,
      proof: ownerProof,
      ipMasked: '100.127.63.10',
      nowTs: now0 + 11,
    });
    assert.equal(ownerRes.ok, true, 'B6-9: legitimate IP with valid proof must succeed while attacker IP is locked');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 3. GitHub Releases lightweight updater
  assert.equal(compareSemver('0.31.0', '0.28.2'), 1);
  assert.equal(compareSemver('v0.31.0', '0.31.0'), 0);
  assert.equal(compareSemver('0.28.2', '0.31.0'), -1);
  assert.equal(isAllowedGithubReleaseUrl('https://github.com/andabaoyue/AirDesk/releases/tag/v0.31.0'), true);
  assert.equal(isAllowedGithubReleaseUrl('https://evil.example.com/andabaoyue/AirDesk/releases'), false);
  const updRes = await checkGithubReleaseUpdate({
    currentVersion: '0.28.2',
    platform: 'win32',
    fetchJson: async () => ({
      tag_name: 'v0.31.0',
      html_url: 'https://github.com/andabaoyue/AirDesk/releases/tag/v0.31.0',
      assets: [{ name: 'AirDesk-Host-Setup-0.31.0.exe', browser_download_url: 'https://github.com/andabaoyue/AirDesk/releases/download/v0.31.0/AirDesk-Host-Setup-0.31.0.exe' }],
    }),
  });
  assert.equal(updRes.ok, true);
  assert.equal(updRes.hasUpdate, true);
  assert.equal(updRes.latestVersion, '0.31.0');
  assert.ok(updRes.downloadUrl.endsWith('.exe'));

  // 4. Zero-cloud encrypted config backup (AES-256-GCM + scrypt)
  assert.throws(() => exportEncryptedBackup({ passphrase: 'short' }), (e) => e && e.code === 'WEAK_PASSPHRASE');
  const env = exportEncryptedBackup({
    passphrase: 'MyBackupPass#2026',
    hosts: [{ hostId: 'desk123', hostLabel: 'RTX 5080', lastLanIp: '100.127.63.64' }],
    prefs: { fps: 60, preset: 'smooth' },
    appVersion: '0.31.0',
  });
  assert.equal(env.format, 'airdesk-backup-v1');
  const dec = importEncryptedBackup({ envelope: JSON.stringify(env), passphrase: 'MyBackupPass#2026' });
  assert.equal(dec.ok, true);
  assert.equal(dec.hosts.length, 1);
  assert.equal(dec.hosts[0].hostId, 'desk123');
  assert.throws(() => importEncryptedBackup({ envelope: env, passphrase: 'WrongPassword123' }), (e) => e && e.code === 'DECRYPT_FAILED');
  const tampered = { ...env, ciphertext: Buffer.from('tampered_payload_bytes').toString('base64') };
  assert.throws(() => importEncryptedBackup({ envelope: tampered, passphrase: 'MyBackupPass#2026' }), (e) => e && e.code === 'DECRYPT_FAILED');

  // 5. UI presence checks
  for (const id of ['btnCheckUpdate', 'btnOpenReleaseDownload', 'updateStatusText', 'backupPassphraseInput', 'btnExportConfigBackup', 'btnImportConfigBackup', 'backupStatusText']) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `v0.31.0: index.html missing #${id}`);
  }
}

await runV0310Tests();

console.log(
  `[AirDesk Tests] Passed syntax checks (${cjsFiles.length} CJS, ${mjsFiles.length} MJS, host.js, viewer.js) + sdp-codec, abr-controller, trust-store, PR 0, PR 1, PR 2, PR 3, dual-mode ephemeral, trusted reconnect, Phase 1 architecture hardening, v0.12.1 fixes, Batch 1 UI/quality spec, v0.13 Phase 1/2/3 AI Agent Bridge & Local MCP, v0.14 Phase A/B/C/D, v0.14.1 WAN compat, v0.15.0 NAT diagnostics & E2EE WSS fallback, v0.15.1 audit regressions, v0.16.0 Phase A/B/C/D, v0.17.0 Phase A managed relay Cloudflare TURN, v0.17.0 Phase B confirm approval mode, v0.17.0 Phase C redacted diagnostics bundle, v0.18.0 Phase 1/2 UI Shell, dual-theme & KPI telemetry, weak-net Phase 1/2 dynamic ABR scaling & JitterBuffer self-healing, v0.19.0 proxy TUN helper, v0.19.1 VPN-agnostic TURN & UX, v0.20.0 M0 MAC passthrough, v0.21.0 Phase D1, v0.21.0 Phase D2, v0.23.0 Desktop UI Redesign, v0.24.0 Dual-Mode (Cruise/Mach) Batch 1, v0.26.0 Cruise Quality, v0.27.0 Tablet & macOS, v0.28.0 Mach Phase 2 + Traffic Meter & Store, v0.28.1 Batch 1-3 + 5 + 6A-C + 8A-B + 9 + 10 + 11 + 12A-B + v0.30.0 AI/MCP Workbench + v0.31.0 Security & Zero-Cloud Distribution.`
);
