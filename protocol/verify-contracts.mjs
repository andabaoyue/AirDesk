#!/usr/bin/env node
/**
 * AirDesk Cross-Repo Protocol Contract Verifier (zero external dependencies).
 *
 * Validates all 4 protocol implementations (Desktop Host, Desktop Viewer,
 * Relay Server, Android Client, and Embedded Web PWA) against
 * protocol/airdesk-protocol.v2.json without coupling their runtime builds.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const contractPath = path.join(__dirname, 'airdesk-protocol.v2.json');
const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

const sharedSignaling = new Set(Object.keys(contract.signaling.shared));
const relayOnlySignaling = new Set(Object.keys(contract.signaling.relayOnly));
const allSignaling = new Set([...sharedSignaling, ...relayOnlySignaling]);
const allDataChannelTypes = new Set([
  ...contract.dataChannels['ctrl-reliable'],
  ...contract.dataChannels['input-unreliable'],
  ...contract.dataChannels['file-transfer'],
]);

const errors = [];
function fail(msg) {
  errors.push(msg);
}

function readRel(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function extractMatches(src, regex) {
  const out = new Set();
  for (const m of src.matchAll(regex)) {
    if (m[1]) out.add(m[1]);
  }
  return out;
}

// 1. Verify zero cross-directory runtime imports of ../protocol/ (Docker & Electron build safety)
for (const rel of [
  'airdesk-desktop-host/electron/main.cjs',
  'airdesk-desktop-host/electron/modules/lan-server.cjs',
  'airdesk-desktop-host/renderer/host.js',
  'airdesk-desktop-host/renderer/viewer.js',
  'airdesk-relay-server/server.mjs',
]) {
  const src = readRel(rel);
  if (/from\s+['"][^'"]*protocol\/|require\(\s*['"][^'"]*protocol\//.test(src)) {
    fail(`[build-isolation] ${rel} must not runtime-import repo-root protocol/ (breaks Docker / electron-builder)`);
  }
}

// 2. Extract and validate WS signaling message types across servers and clients
const lanServerSrc = readRel('airdesk-desktop-host/electron/modules/lan-server.cjs');
const relayServerSrc = readRel('airdesk-relay-server/server.mjs');
const hostJsSrc = readRel('airdesk-desktop-host/renderer/host.js');
const viewerJsSrc = readRel('airdesk-desktop-host/renderer/viewer.js');
const viewerProtoSrc = readRel('airdesk-desktop-host/renderer/modules/viewer-protocol.mjs');
const webPwaSrc = readRel('airdesk-desktop-host/electron/modules/web-client-template.cjs');
const androidRtcSrc = readRel('airdesk-android/lib/services/webrtc_session_service.dart');
const fileTransferSrc = readRel('airdesk-desktop-host/renderer/modules/file-transfer.mjs');
const inputRouterSrc = readRel('airdesk-desktop-host/electron/modules/input-router.cjs');

// Filter out non-signaling object `type:` literals (e.g. WebRTC SDP 'offer'/'answer', dgram 'udp4')
const NON_SIGNALING_TYPE_LITERALS = new Set([
  'offer',
  'answer',
  'udp4',
  'udp6',
  'text/html',
  'application/json',
  'application/octet-stream',
]);

function extractJsSignalingHandled(src) {
  return extractMatches(src, /\bmsg\.type\s*===\s*['"]([a-z0-9:_-]+)['"]/g);
}

function extractJsSignalingEmitted(src) {
  const found = extractMatches(src, /\btype\s*:\s*['"]([a-z0-9:_-]+)['"]/g);
  for (const m of src.matchAll(/\btype\s*:\s*[^,\n;]+\?\s*['"]([a-z0-9:_-]+)['"]\s*:\s*['"]([a-z0-9:_-]+)['"]/g)) {
    if (m[1]) found.add(m[1]);
    if (m[2]) found.add(m[2]);
  }
  for (const skip of NON_SIGNALING_TYPE_LITERALS) found.delete(skip);
  return found;
}

const lanHandled = extractJsSignalingHandled(lanServerSrc);
const lanEmitted = extractJsSignalingEmitted(lanServerSrc);
const relayHandled = extractJsSignalingHandled(relayServerSrc);
const relayEmitted = extractJsSignalingEmitted(relayServerSrc);
const hostHandled = extractJsSignalingHandled(hostJsSrc);
const hostEmitted = extractJsSignalingEmitted(hostJsSrc);
const viewerHandled = extractJsSignalingHandled(viewerJsSrc);
const viewerEmitted = new Set([
  ...extractJsSignalingEmitted(viewerJsSrc),
  ...extractJsSignalingEmitted(viewerProtoSrc),
]);

for (const [label, set, allowed] of [
  ['lan-server.cjs (handled)', lanHandled, sharedSignaling],
  ['lan-server.cjs (emitted)', lanEmitted, sharedSignaling],
  ['relay-server/server.mjs (handled)', relayHandled, allSignaling],
  ['relay-server/server.mjs (emitted)', relayEmitted, allSignaling],
  ['renderer/host.js (handled)', hostHandled, allSignaling],
  ['renderer/host.js (emitted)', hostEmitted, allSignaling],
  ['renderer/viewer.js (handled)', viewerHandled, allSignaling],
  ['renderer/viewer.js (emitted)', viewerEmitted, allSignaling],
]) {
  for (const t of set) {
    if (!allowed.has(t)) {
      fail(`[signaling] Unknown or out-of-scope type "${t}" in ${label}`);
    }
  }
}

// 3. Directional pairing: every WS type handled by viewer.js or host.js must have a server emitter
const serverEmittedUnion = new Set([...lanEmitted, ...relayEmitted]);
for (const t of viewerHandled) {
  if (!serverEmittedUnion.has(t) && !t.startsWith('rtc:')) {
    fail(`[orphan-handler] viewer.js handles "${t}" but neither lan-server nor relay-server emits it`);
  }
}
for (const t of hostHandled) {
  if (!serverEmittedUnion.has(t) && !t.startsWith('rtc:')) {
    fail(`[orphan-handler] host.js handles "${t}" but neither lan-server nor relay-server emits it`);
  }
}

// 4. Extract and validate DataChannel `t` types
const NON_DC_T_LITERALS = new Set(['office', 'smooth', 'lan_ultra', 'wan_eco']);
function extractDcTypes(src) {
  const found = extractMatches(
    src,
    /(?:(?:data|msg|payload)\.t\s*===\s*|\{\s*t\s*:\s*)['"]([a-z0-9:_-]+)['"]/g
  );
  for (const skip of NON_DC_T_LITERALS) found.delete(skip);
  return found;
}

for (const [label, src] of [
  ['renderer/host.js', hostJsSrc],
  ['renderer/viewer.js', viewerJsSrc],
  ['renderer/modules/file-transfer.mjs', fileTransferSrc],
  ['electron/modules/input-router.cjs', inputRouterSrc],
]) {
  for (const t of extractDcTypes(src)) {
    if (!allDataChannelTypes.has(t)) {
      fail(`[datachannel] Unknown DataChannel type "${t}" in ${label}`);
    }
  }
}

// 5. Android Dart & Embedded Web PWA colon-scoped protocol literals check
const ANDROID_IGNORE = new Set(['dart:async', 'dart:convert', 'dart:io', 'dart:ui']);
const androidColonLiterals = extractMatches(
  androidRtcSrc,
  /['"]([a-z]+:[a-z0-9_]+)['"]/g
);
for (const lit of androidColonLiterals) {
  if (ANDROID_IGNORE.has(lit)) continue;
  if (!allSignaling.has(lit) && !allDataChannelTypes.has(lit)) {
    fail(`[android] Unregistered protocol literal "${lit}" in webrtc_session_service.dart`);
  }
}

const PWA_IGNORE = new Set(['display:none']);
const pwaColonLiterals = extractMatches(
  webPwaSrc,
  /['"]([a-z]+:[a-z0-9_]+)['"]/g
);
for (const lit of pwaColonLiterals) {
  if (PWA_IGNORE.has(lit)) continue;
  if (!allSignaling.has(lit) && !allDataChannelTypes.has(lit)) {
    fail(`[web-pwa] Unregistered protocol literal "${lit}" in web-client-template.cjs`);
  }
}

// 6. LAN vs Relay protoVersion parity check
for (const [label, src] of [
  ['lan-server.cjs', lanServerSrc],
  ['relay-server/server.mjs', relayServerSrc],
]) {
  if (!/protoVersion\s*:\s*2\b/.test(src)) {
    fail(`[parity] ${label} must echo protoVersion: 2 on handshake responses`);
  }
}

if (errors.length > 0) {
  console.error('[AirDesk Protocol Contract] FAILED with', errors.length, 'issue(s):');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log(
  `[AirDesk Protocol Contract] OK (protoVersion=${contract.protoVersion}; ` +
    `${sharedSignaling.size} shared + ${relayOnlySignaling.size} relay-only signaling types; ` +
    `${allDataChannelTypes.size} DataChannel types verified across Desktop Host/Viewer, LAN, Relay, Android & Web PWA).`
);
