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
  ...(contract.dataChannels['agent-rpc'] || []),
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
const signalingClientSrc = readRel('airdesk-desktop-host/renderer/modules/signaling-client.mjs');
const webPwaSrc = readRel('airdesk-desktop-host/electron/modules/web-client-template.cjs');
const androidRtcSrc = readRel('airdesk-android/lib/services/webrtc_session_service.dart');
const fileTransferSrc = readRel('airdesk-desktop-host/renderer/modules/file-transfer.mjs');
const agentRpcSrc = readRel('airdesk-desktop-host/renderer/modules/agent-rpc.mjs');
const inputRouterSrc = readRel('airdesk-desktop-host/electron/modules/input-router.cjs');

// Filter out non-signaling object `type:` literals (e.g. WebRTC SDP 'offer'/'answer'/'rollback', dgram 'udp4')
const NON_SIGNALING_TYPE_LITERALS = new Set([
  'offer',
  'answer',
  'rollback',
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
const hostEmitted = new Set([
  ...extractJsSignalingEmitted(hostJsSrc),
  ...extractJsSignalingEmitted(signalingClientSrc),
]);
const viewerHandled = extractJsSignalingHandled(viewerJsSrc);
const viewerEmitted = new Set([
  ...extractJsSignalingEmitted(viewerJsSrc),
  ...extractJsSignalingEmitted(viewerProtoSrc),
]);
const signalingClientHandled = extractJsSignalingHandled(signalingClientSrc);

for (const [label, set, allowed] of [
  ['lan-server.cjs (handled)', lanHandled, sharedSignaling],
  ['lan-server.cjs (emitted)', lanEmitted, sharedSignaling],
  ['relay-server/server.mjs (handled)', relayHandled, allSignaling],
  ['relay-server/server.mjs (emitted)', relayEmitted, allSignaling],
  ['renderer/host.js (handled)', hostHandled, allSignaling],
  ['renderer/host.js (emitted)', hostEmitted, allSignaling],
  ['renderer/modules/signaling-client.mjs (handled)', signalingClientHandled, allSignaling],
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
    /(?:(?:data|msg|payload|parsed)\.t\s*===\s*|\{\s*t\s*:\s*)['"]([a-z0-9:_-]+)['"]/g
  );
  const allowedSetMatch = src.match(/ALLOWED_INPUT_TYPES\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/);
  if (allowedSetMatch) {
    for (const m of allowedSetMatch[1].matchAll(/['"]([a-z0-9:_-]+)['"]/g)) {
      if (m[1]) found.add(m[1]);
    }
  }
  for (const skip of NON_DC_T_LITERALS) found.delete(skip);
  return found;
}

for (const [label, src] of [
  ['renderer/host.js', hostJsSrc],
  ['renderer/viewer.js', viewerJsSrc],
  ['renderer/modules/file-transfer.mjs', fileTransferSrc],
  ['renderer/modules/agent-rpc.mjs', agentRpcSrc],
  ['electron/modules/input-router.cjs', inputRouterSrc],
]) {
  for (const t of extractDcTypes(src)) {
    if (!allDataChannelTypes.has(t)) {
      fail(`[datachannel] Unknown DataChannel type "${t}" in ${label}`);
    }
  }
}

function listFilesRecursive(relDir, ext) {
  const full = path.join(repoRoot, relDir);
  if (!fs.existsSync(full)) return [];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(childRel, ext));
    else if (entry.name.endsWith(ext)) out.push(childRel);
  }
  return out;
}

const desktopEngineFiles = listFilesRecursive('airdesk-desktop-host/renderer/engines', '.mjs');
for (const rel of desktopEngineFiles) {
  const src = readRel(rel);
  for (const t of extractDcTypes(src)) {
    if (!allDataChannelTypes.has(t)) {
      fail(`[datachannel] Unknown DataChannel type "${t}" in ${rel}`);
    }
  }
}

// 5. Android Dart & Embedded Web PWA colon-scoped protocol literals check
const ANDROID_IGNORE = new Set([
  'dart:async',
  'dart:convert',
  'dart:io',
  'dart:ui',
  'dart:typed_data',
  'dart:math',
  'dart:isolate',
  'package:flutter',
  'airdesk:here', // UDP LAN discovery beacon, not WS/DC
]);
const androidServiceFiles = listFilesRecursive('airdesk-android/lib/services', '.dart');
for (const rel of androidServiceFiles) {
  const src = readRel(rel);
  const colonLiterals = extractMatches(src, /['"]([a-z]+:[a-z0-9_]+)['"]/g);
  for (const lit of colonLiterals) {
    if (ANDROID_IGNORE.has(lit) || lit.startsWith('http:') || lit.startsWith('https:') || lit.startsWith('ws:') || lit.startsWith('wss:')) continue;
    if (!allSignaling.has(lit) && !allDataChannelTypes.has(lit)) {
      fail(`[android] Unregistered protocol literal "${lit}" in ${rel}`);
    }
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

// 6. LAN vs Relay protoVersion parity check (verify EVERY client:approved block)
for (const [label, src] of [
  ['lan-server.cjs', lanServerSrc],
  ['relay-server/server.mjs', relayServerSrc],
]) {
  const blocks = [...src.matchAll(/type\s*:\s*['"]client:approved['"][\s\S]{0,400}?\}/g)];
  if (blocks.length === 0) {
    fail(`[parity] ${label} has no client:approved response blocks`);
  }
  for (let i = 0; i < blocks.length; i += 1) {
    if (!/protoVersion\s*:\s*2\b/.test(blocks[i][0])) {
      fail(`[parity] ${label} client:approved block #${i + 1} is missing protoVersion: 2`);
    }
  }
}

// 7. Mobile Agent Bridge capability & tool contract parity
if (contract.clientCapabilities) {
  for (const clientKey of ['desktopHost', 'desktopViewer', 'android', 'webPwa']) {
    const caps = contract.clientCapabilities[clientKey];
    if (!caps || typeof caps.mobileAgentBridge !== 'string') {
      fail(`[capabilities] clientCapabilities.${clientKey} is missing mobileAgentBridge`);
    }
  }
}
if (!contract.mobileAgentTools || !Array.isArray(contract.mobileAgentTools.tier1) || !Array.isArray(contract.mobileAgentTools.tier2)) {
  fail('[mobile-mcp] contract.mobileAgentTools.tier1 and tier2 must be defined arrays');
} else {
  const expectedMobileTools = [
    ...contract.mobileAgentTools.tier1,
    ...contract.mobileAgentTools.tier2,
  ];
  const expectedSet = new Set(expectedMobileTools);
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const mcpMod = req(path.join(repoRoot, 'airdesk-desktop-host/electron/modules/mcp-server.cjs'));
  const hostMobileTools = Array.isArray(mcpMod.MOBILE_MCP_TOOLS) ? mcpMod.MOBILE_MCP_TOOLS : [];
  const hostByName = new Map(hostMobileTools.map((t) => [t.name, t]));

  // P1-7: Reject unregistered tools on Host MCP server
  for (const t of hostMobileTools) {
    if (!expectedSet.has(t.name)) {
      fail(`[mobile-mcp] mcp-server.cjs declares unregistered tool "${t.name}"`);
    }
  }

  const mobileExecSrc = readRel('airdesk-android/lib/services/mobile_agent_executor.dart');
  const mainActSrc = readRel('airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MainActivity.kt');
  const sandboxSrc = readRel('airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MobileAgentSandboxBridge.kt');
  const a11ySrc = readRel('airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/AirDeskAccessibilityService.kt');
  const screenCapSrc = readRel('airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MobileScreenCaptureHelper.kt');
  const mainCjsSrc = readRel('airdesk-desktop-host/electron/main.cjs');
  const hostJsSrc = readRel('airdesk-desktop-host/renderer/host.js');
  const mcpServerSrc = readRel('airdesk-desktop-host/electron/modules/mcp-server.cjs');

  // Re-audit #8: Exact bidirectional set check on contracts keys, Dart registry, and Kotlin dispatch
  const toolContracts = contract.mobileAgentTools.contracts || {};
  for (const contractKey of Object.keys(toolContracts)) {
    if (!expectedSet.has(contractKey)) {
      fail(`[mobile-mcp] contract.mobileAgentTools.contracts contains unregistered tool "${contractKey}"`);
    }
  }

  const dartRegBlockMatch = mobileExecSrc.match(/kMobileAgentToolRegistry\s*=\s*\{([\s\S]*?)\n\};/);
  if (!dartRegBlockMatch) {
    fail('[mobile-mcp] mobile_agent_executor.dart missing kMobileAgentToolRegistry block');
  } else {
    const dartDeclaredTools = [...dartRegBlockMatch[1].matchAll(/'(mobile_[a-z0-9_]+)'\s*:/g)].map((m) => m[1]);
    const dartSet = new Set(dartDeclaredTools);
    for (const dt of dartDeclaredTools) {
      if (!expectedSet.has(dt)) {
        fail(`[mobile-mcp] mobile_agent_executor.dart declares unregistered tool "${dt}"`);
      }
    }
    for (const exp of expectedMobileTools) {
      if (!dartSet.has(exp)) {
        fail(`[mobile-mcp] mobile_agent_executor.dart is missing tool registry "${exp}"`);
      }
    }
  }

  const ktDispatchBlockMatch = mainActSrc.match(/private fun executeMobileAgentTool\([\s\S]*?\n    \}/);
  if (!ktDispatchBlockMatch) {
    fail('[mobile-mcp] MainActivity.kt missing executeMobileAgentTool block');
  } else {
    const ktDispatched = [...ktDispatchBlockMatch[0].matchAll(/"(mobile_[a-z0-9_]+)"\s*->/g)].map((m) => m[1]);
    const ktSet = new Set(ktDispatched);
    for (const kt of ktDispatched) {
      if (!expectedSet.has(kt)) {
        fail(`[mobile-mcp] MainActivity.kt dispatches unregistered tool "${kt}"`);
      }
    }
    for (const exp of expectedMobileTools) {
      if (!ktSet.has(exp)) {
        fail(`[mobile-mcp] MainActivity.kt is missing native dispatch for "${exp}"`);
      }
    }
  }

  // Deep normalized inputSchema comparison (strips only human description strings)
  function normalizeSchema(node) {
    if (Array.isArray(node)) return node.map(normalizeSchema);
    if (node && typeof node === 'object') {
      const out = {};
      for (const k of Object.keys(node).sort()) {
        if (k === 'description') continue;
        out[k] = normalizeSchema(node[k]);
      }
      return out;
    }
    return node;
  }

  for (const toolName of expectedMobileTools) {
    const hostTool = hostByName.get(toolName);
    const tc = toolContracts[toolName];
    if (!hostTool) {
      fail(`[mobile-mcp] mcp-server.cjs is missing tool schema "${toolName}"`);
      continue;
    }
    if (!tc || !tc.inputSchema) {
      fail(`[mobile-mcp] contract.mobileAgentTools.contracts.${toolName} missing inputSchema`);
      continue;
    }
    const actualNorm = JSON.stringify(normalizeSchema(hostTool.inputSchema || {}));
    const expectedNorm = JSON.stringify(normalizeSchema(tc.inputSchema));
    if (actualNorm !== expectedNorm) {
      fail(`[mobile-mcp] ${toolName} inputSchema mismatch:\n    host:     ${actualNorm}\n    contract: ${expectedNorm}`);
    }
  }

  // Re-audit #8: Extract emitted error codes strictly from real code emission sites (never comments/descriptions)
  const emittedErrorCodes = new Set();
  const codeSources = [mobileExecSrc, sandboxSrc, a11ySrc, screenCapSrc, mainCjsSrc, hostJsSrc, mcpServerSrc];
  const emissionPatterns = [
    /AgentRpcException\(\s*'([A-Z0-9_]+)'/g,
    /"code"\s+to\s+"([A-Z0-9_]+)"/g,
    /\bcode:\s*['"]([A-Z0-9_]+)['"]/g,
    /\.code\s*=\s*['"]([A-Z0-9_]+)['"]/g,
    /disconnectedCode:\s*['"]([A-Z0-9_]+)['"]/g,
    /`\[([A-Z0-9_]+)\]/g,
    /\|\|\s*['"]([A-Z0-9_]+)['"]/g,
    /\?\?\s*'([A-Z0-9_]+)'/g,
    /if\s*\(\w+\)\s*"([A-Z0-9_]+)"\s*else\s*"([A-Z0-9_]+)"/g,
  ];
  for (const src of codeSources) {
    for (const pat of emissionPatterns) {
      for (const m of src.matchAll(pat)) {
        if (m[1]) emittedErrorCodes.add(m[1]);
        if (m[2]) emittedErrorCodes.add(m[2]);
      }
    }
  }
  for (const errCode of (contract.mobileAgentTools.errorCodes || [])) {
    if (!emittedErrorCodes.has(errCode)) {
      fail(`[mobile-mcp] Contract errorCode "${errCode}" has no real code emission site`);
    }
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
