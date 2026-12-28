import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);

const {
  DEFAULT_MCP_PORT,
  DEFAULT_MOBILE_MCP_PORT,
  MCP_TOOLS,
  MOBILE_MCP_TOOLS,
  createMcpServer,
} = require('../../electron/modules/mcp-server.cjs');

import { createAgentRpcTransport } from '../../renderer/modules/agent-rpc.mjs';

function createLinkedMockDataChannels() {
  const makeSide = () => ({
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    onbufferedamountlow: null,
    _peer: null,
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open');
      const peer = this._peer;
      queueMicrotask(() => {
        if (peer && peer.readyState === 'open' && typeof peer.onmessage === 'function') {
          peer.onmessage({ data });
        }
      });
    },
    close() {
      this.readyState = 'closed';
      if (typeof this.onclose === 'function') this.onclose();
    },
  });
  const a = makeSide();
  const b = makeSide();
  a._peer = b;
  b._peer = a;
  return [a, b];
}

async function postMcp(url, token, bodyObj, extraHeaders = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify(bodyObj),
  });
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id') || '',
    json: text ? JSON.parse(text) : null,
  };
}

test('v0.33.0: MOBILE_MCP_TOOLS matches protocol/airdesk-protocol.v2.json Single Source of Truth', () => {
  const contractPath = path.join(repoRoot, 'protocol', 'airdesk-protocol.v2.json');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  const expected = [...contract.mobileAgentTools.tier1, ...contract.mobileAgentTools.tier2];
  const actual = MOBILE_MCP_TOOLS.map((t) => t.name);
  assert.deepEqual(actual, expected);
  assert.equal(DEFAULT_MCP_PORT, 47830);
  assert.equal(DEFAULT_MOBILE_MCP_PORT, 47831);
  assert.ok(MCP_TOOLS.every((t) => !t.name.startsWith('mobile_')));
  assert.ok(MOBILE_MCP_TOOLS.every((t) => t.name.startsWith('mobile_')));
});

test('v0.33.0: Dual MCP servers (airdesk-remote + airdesk-mobile) run side-by-side with full isolation & security', async (t) => {
  const viewerSrv = createMcpServer({
    version: '0.33.0',
    preferredPort: 0,
    serverName: 'airdesk-remote',
    tools: MCP_TOOLS,
    imageTools: ['remote_screenshot'],
  });
  const mobileSrv = createMcpServer({
    version: '0.33.0',
    preferredPort: 0,
    serverName: 'airdesk-mobile',
    tools: MOBILE_MCP_TOOLS,
    imageTools: ['mobile_screenshot'],
    disconnectedCode: 'MOBILE_BRIDGE_OFFLINE',
    disconnectedMessage: 'No Android device connected',
  });
  t.after(async () => {
    await viewerSrv.stop();
    await mobileSrv.stop();
  });

  const vInfo = await viewerSrv.start();
  const mInfo = await mobileSrv.start();

  assert.equal(vInfo.running, true);
  assert.equal(mInfo.running, true);
  assert.notEqual(vInfo.port, mInfo.port);
  assert.notEqual(vInfo.token, mInfo.token);
  assert.ok(JSON.parse(mInfo.httpConfigJson).mcpServers['airdesk-mobile']);
  assert.ok(JSON.parse(vInfo.httpConfigJson).mcpServers['airdesk-remote']);

  // DNS Rebinding / Origin rejection check
  const originRejected = await fetch(mInfo.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${mInfo.token}`,
      Origin: 'https://evil.example.com',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(originRejected.status, 403);

  // Cross-token rejection (Viewer token cannot auth Mobile MCP)
  const crossAuth = await postMcp(mInfo.url, vInfo.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'ping',
  });
  assert.equal(crossAuth.status, 401);

  // Initialize & list mobile tools
  const initRes = await postMcp(mInfo.url, mInfo.token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {},
  });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.serverInfo.name, 'airdesk-mobile');
  assert.ok(initRes.sessionId);

  const listRes = await postMcp(
    mInfo.url,
    mInfo.token,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { 'Mcp-Session-Id': initRes.sessionId }
  );
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.result.tools.length, MOBILE_MCP_TOOLS.length);

  // Calling tool before Android connects returns structured [MOBILE_BRIDGE_OFFLINE] isError
  const offlineCall = await postMcp(
    mInfo.url,
    mInfo.token,
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mobile_info', arguments: {} } },
    { 'Mcp-Session-Id': initRes.sessionId }
  );
  assert.equal(offlineCall.json.result.isError, true);
  assert.match(offlineCall.json.result.content[0].text, /^\[MOBILE_BRIDGE_OFFLINE\] No Android device connected/);
});

test('v0.33.0: Reverse Mobile MCP end-to-end over chunked agent-rpc DataChannel (text + image screenshot)', async (t) => {
  const mobileSrv = createMcpServer({
    version: '0.33.0',
    preferredPort: 0,
    serverName: 'airdesk-mobile',
    tools: MOBILE_MCP_TOOLS,
    imageTools: ['mobile_screenshot'],
  });
  t.after(async () => {
    await mobileSrv.stop();
  });

  const info = await mobileSrv.start();
  const [hostDc, androidDc] = createLinkedMockDataChannels();

  let receivedHello = null;
  const hostRpc = createAgentRpcTransport({
    role: 'host',
    onHello: (msg) => {
      receivedHello = msg;
    },
  });

  // Simulated 48KB base64 JPEG payload to verify >16KB multi-chunk reassembly over agent-rpc
  const fakeJpegBase64 = Buffer.alloc(36000, 0xab).toString('base64');
  const androidRpc = createAgentRpcTransport({
    role: 'android',
    onRequest: async ({ tool, args }) => {
      if (tool === 'mobile_info') {
        return { model: 'Xiaomi 13', androidVersion: '15', bridgeMode: 'confirm', tiers: { appSandbox: true, accessibility: true } };
      }
      if (tool === 'mobile_screenshot') {
        return {
          mimeType: 'image/jpeg',
          width: 720,
          height: 1600,
          source: 'accessibility',
          dataBase64: fakeJpegBase64,
        };
      }
      if (tool === 'mobile_tap') {
        return { ok: true, x: args.x, y: args.y };
      }
      const err = new Error(`Unknown tool: ${tool}`);
      err.code = 'UNKNOWN_TOOL';
      throw err;
    },
  });

  hostRpc.attachChannel(hostDc);
  androidRpc.attachChannel(androidDc);

  await androidRpc.sendHello({
    direction: 'host_to_client',
    executorPlatform: 'android',
    bridgeMode: 'confirm',
    deviceLabel: 'Xiaomi 13',
    tiers: { appSandbox: true, accessibility: true, screenCapture: true },
  });

  // Flush microtasks so host receives agent:hello
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(receivedHello);
  assert.equal(receivedHello.direction, 'host_to_client');
  assert.equal(receivedHello.executorPlatform, 'android');

  mobileSrv.registerBridge({
    ownerId: 'host-main',
    hostLabel: receivedHello.deviceLabel,
    mode: receivedHello.bridgeMode,
    platform: 'android',
    tiers: receivedHello.tiers,
    invoke: ({ tool, args }) => hostRpc.sendRequest(tool, args, { timeoutMs: 10000 }),
  });

  const infoCall = await postMcp(info.url, info.token, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'mobile_info', arguments: {} },
  });
  assert.equal(infoCall.status, 200);
  assert.equal(infoCall.json.result.isError, undefined);
  const parsedInfo = JSON.parse(infoCall.json.result.content[0].text);
  assert.equal(parsedInfo.model, 'Xiaomi 13');
  assert.equal(parsedInfo.bridgeMode, 'confirm');

  // Verify chunked large mobile_screenshot returns standard MCP image block
  const shotCall = await postMcp(info.url, info.token, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'mobile_screenshot', arguments: { maxWidth: 720, quality: 70 } },
  });
  assert.equal(shotCall.status, 200);
  assert.equal(shotCall.json.result.content[0].type, 'image');
  assert.equal(shotCall.json.result.content[0].mimeType, 'image/jpeg');
  assert.equal(shotCall.json.result.content[0].data, fakeJpegBase64);

  // Verify bridge info exposes Android metadata
  const latestInfo = mobileSrv.getInfo();
  assert.equal(latestInfo.activeBridge.platform, 'android');
  assert.equal(latestInfo.activeBridge.hostLabel, 'Xiaomi 13');
  assert.equal(latestInfo.activeBridge.tiers.accessibility, true);

  hostRpc.detachChannel('test_done');
  androidRpc.detachChannel('test_done');
});

test('v0.33.0 regression: host.js keeps agent-rpc attached when PC forward agentBridge is off', () => {
  const hostJsPath = path.join(repoRoot, 'airdesk-desktop-host', 'renderer', 'host.js');
  const hostSrc = fs.readFileSync(hostJsPath, 'utf8');
  assert.equal(
    hostSrc.includes("hostAgentRpc.detachChannel('agent_disabled')"),
    false,
    'host.js must not detach bidirectional agent-rpc when forward desktop agentBridge is set to off'
  );
  // P1-17: Mobile MCP copy buttons must use host-local copyHostText (not control-gated writeClipboard)
  assert.ok(hostSrc.includes('copyHostText(txt)'));
  // P2-9: Badge uses .live class and DOM replaceChildren (no innerHTML with remote hostLabel)
  assert.equal(hostSrc.includes("badge.classList.add(bridge.paused ? 'warn' : 'ok')"), false);
  assert.ok(hostSrc.includes("badge.classList.add(bridge.paused ? 'warn' : 'live')"));
  assert.ok(hostSrc.includes('badge.replaceChildren(dot, textSpan)'));
});

test('v0.33.0 P1-6 & P2-4: MCP server validates inputSchema strictly and prevents concurrent start() listener leak', async (t) => {
  const mobileSrv = createMcpServer({
    version: '0.33.0',
    preferredPort: 0,
    serverName: 'airdesk-mobile',
    tools: MOBILE_MCP_TOOLS,
    imageTools: ['mobile_screenshot'],
  });
  t.after(async () => {
    await mobileSrv.stop();
  });

  // P2-4: Concurrent start() must return the exact same port without leaking a second socket
  const [infoA, infoB] = await Promise.all([mobileSrv.start(), mobileSrv.start()]);
  assert.equal(infoA.port, infoB.port);
  assert.ok(infoA.port > 0);

  let invoked = 0;
  mobileSrv.registerBridge({
    ownerId: 'host-schema-test',
    hostLabel: 'Xiaomi 13',
    mode: 'full',
    platform: 'android',
    invoke: async () => {
      invoked += 1;
      return { ok: true };
    },
  });

  // Invalid mode enum on mobile_write_file must be rejected BEFORE calling bridge.invoke
  const badMode = await postMcp(infoA.url, infoA.token, {
    jsonrpc: '2.0',
    id: 101,
    method: 'tools/call',
    params: {
      name: 'mobile_write_file',
      arguments: { path: 'a.txt', content: 'hello', mode: 'append' },
    },
  });
  assert.equal(badMode.status, 200);
  assert.equal(badMode.json.result.isError, true);
  assert.match(badMode.json.result.content[0].text, /\[INVALID_ARGS\]/);

  // mobile_tap {} violates anyOf([nodeId], [x, y])
  const emptyTap = await postMcp(infoA.url, infoA.token, {
    jsonrpc: '2.0',
    id: 102,
    method: 'tools/call',
    params: { name: 'mobile_tap', arguments: {} },
  });
  assert.equal(emptyTap.json.result.isError, true);
  assert.match(emptyTap.json.result.content[0].text, /\[INVALID_ARGS\]/);

  // mobile_notify missing body must fail schema validation
  const badNotify = await postMcp(infoA.url, infoA.token, {
    jsonrpc: '2.0',
    id: 103,
    method: 'tools/call',
    params: { name: 'mobile_notify', arguments: { title: 'Hi' } },
  });
  assert.equal(badNotify.json.result.isError, true);
  assert.match(badNotify.json.result.content[0].text, /\[INVALID_ARGS\]/);

  // Unknown tool rejected cleanly
  const unknownTool = await postMcp(infoA.url, infoA.token, {
    jsonrpc: '2.0',
    id: 104,
    method: 'tools/call',
    params: { name: 'mobile_nonexistent', arguments: {} },
  });
  assert.equal(unknownTool.json.result.isError, true);
  assert.match(unknownTool.json.result.content[0].text, /\[UNKNOWN_TOOL\]/);

  // mobile_notify empty/whitespace title or body must fail minLength: 1 validation
  const blankNotify = await postMcp(infoA.url, infoA.token, {
    jsonrpc: '2.0',
    id: 105,
    method: 'tools/call',
    params: { name: 'mobile_notify', arguments: { title: '   ', body: '' } },
  });
  assert.equal(blankNotify.json.result.isError, true);
  assert.match(blankNotify.json.result.content[0].text, /\[INVALID_ARGS\]/);

  // mobile_write_file >512KB UTF-8 multibyte content must fail maxBytes validation
  const hugeUtf8 = await postMcp(infoA.url, infoA.token, {
    jsonrpc: '2.0',
    id: 106,
    method: 'tools/call',
    params: { name: 'mobile_write_file', arguments: { path: 'big.txt', content: '你'.repeat(200000) } },
  });
  assert.equal(hugeUtf8.json.result.isError, true);
  assert.match(hugeUtf8.json.result.content[0].text, /\[INVALID_ARGS\]/);

  assert.equal(invoked, 0, 'Bridge must never be invoked for schema-invalid requests');
});

test('v0.33.0 re-audit regressions: host engine_switch lock order, mobileAgentBridge hello, Android XML & native fail-closed', () => {
  const hostSrc = fs.readFileSync(path.join(repoRoot, 'airdesk-desktop-host', 'renderer', 'host.js'), 'utf8');
  const switchIdx = hostSrc.indexOf("msg.type === 'session:engine_switch'");
  const switchBlock = hostSrc.slice(switchIdx, switchIdx + 3500);
  const lockSetIdx = switchBlock.indexOf('engineSwitchInFlight = true;');
  const getStatusIdx = switchBlock.indexOf('await window.airdeskAPI.agentGetStatus()');
  assert.ok(lockSetIdx > 0 && getStatusIdx > lockSetIdx, 'engineSwitchInFlight must be locked BEFORE await agentGetStatus()');
  assert.ok(switchBlock.includes("reason: 'switch_in_progress'"));
  assert.ok(switchBlock.includes('busyMcp: false'));
  assert.ok(switchBlock.includes("await window.airdeskAPI.agentKillAll('engine_switch_forced')"));
  assert.ok(hostSrc.includes('mobileAgentBridge: true'), 'host.js agent:hello must advertise mobileAgentBridge: true');

  const xmlSrc = fs.readFileSync(
    path.join(repoRoot, 'airdesk-android/android/app/src/main/res/xml/airdesk_accessibility_service.xml'),
    'utf8'
  );
  assert.ok(xmlSrc.includes('typeViewLongClicked'));
  assert.ok(xmlSrc.includes('typeViewScrolled'));

  const screenCapSrc = fs.readFileSync(
    path.join(repoRoot, 'airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/MobileScreenCaptureHelper.kt'),
    'utf8'
  );
  assert.ok(
    screenCapSrc.includes('val a11y = AirDeskAccessibilityService.instance') &&
      screenCapSrc.includes('ERR_SENSITIVE_WINDOW_BLOCKED'),
    'MediaProjection capture must fail closed when AccessibilityService is unavailable'
  );

  const a11ySrc = fs.readFileSync(
    path.join(repoRoot, 'airdesk-android/android/app/src/main/kotlin/dev/airdesk/airdesk_app/AirDeskAccessibilityService.kt'),
    'utf8'
  );
  assert.ok(a11ySrc.includes('val nodeId = "g${generation}:n$counter"'));
  assert.ok(a11ySrc.includes('isAirDeskFloatingStatusPill(win, pkg)'));
});

test('v0.33.0 P1-16 regression: main.cjs registers macOS activate after initial createWindow and clears mainWindow on closed', () => {
  const mainCjsPath = path.join(repoRoot, 'airdesk-desktop-host', 'electron', 'main.cjs');
  const mainSrc = fs.readFileSync(mainCjsPath, 'utf8');
  const whenReadyIdx = mainSrc.indexOf('app.whenReady().then(');
  const activateIdx = mainSrc.indexOf("app.on('activate'");
  const createWinCallIdx = mainSrc.indexOf('createWindow(startMinimizedToTray)');
  assert.ok(whenReadyIdx > 0 && createWinCallIdx > whenReadyIdx);
  assert.ok(activateIdx > createWinCallIdx, 'app.on(activate) must register after initial createWindow inside whenReady');
  assert.ok(mainSrc.includes("win.on('closed'"));
  assert.ok(mainSrc.includes("ipcMain.handle('airdesk:copy-host-text'"));
});
