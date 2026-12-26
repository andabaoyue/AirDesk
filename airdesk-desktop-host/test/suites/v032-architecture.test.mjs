import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createClipboardSyncController } from '../../renderer/modules/clipboard-sync.mjs';
import { formatLatencyBreakdown, classifyHudHealthTier } from '../../renderer/modules/viewer-hud-controller.mjs';
import { createAbrController } from '../../renderer/modules/abr-controller.mjs';
import { createStreamEngine, ENGINE_MODES } from '../../renderer/engines/engine-contract.mjs';

const require = createRequire(import.meta.url);
const { createLanServerManager } = require('../../electron/modules/lan-server.cjs');
const { createTrustStore } = require('../../electron/modules/trust-store.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');

test('v0.32.0 Batch 12C: clipboard-sync prevents first-poll auto-push and CRLF echo loop', () => {
  const ctrl = createClipboardSyncController();
  assert.equal(ctrl.evaluateHostPoll('initial stale text').shouldPush, false);
  assert.equal(ctrl.evaluateHostPoll('initial stale text').shouldPush, false);
  const changed = ctrl.evaluateHostPoll('fresh copy\r\nline2');
  assert.equal(changed.shouldPush, true);
  assert.equal(changed.normalized, 'fresh copy\nline2');
  ctrl.recordInbound('remote text\r\nend');
  assert.equal(ctrl.evaluateHostPoll('remote text\nend').shouldPush, false);
  ctrl.reset();
  assert.equal(ctrl.getState().baselineCaptured, false);
});

test('v0.32.0 Batch 12C: viewer-hud-controller formats 4-stage latency and health tier', () => {
  const fmt = formatLatencyBreakdown({
    rttMs: 6,
    encodeMs: 8.2,
    txHw: true,
    encoderName: 'MediaFoundationVideoEncodeAccelerator',
    fps: 60,
    decodeMs: 1.5,
    jbMs: 18,
    jbTargetMs: 20,
    kbps: 7500,
  });
  assert.equal(fmt.netMs, 3);
  assert.equal(fmt.totalMs, 30.7);
  assert.equal(fmt.encWarn, false);
  assert.equal(fmt.healthTier, 'good');
  assert.ok(fmt.tooltipText.includes('估算') || fmt.tooltipText.includes('≈ 估 30.7ms'));
  assert.equal(classifyHudHealthTier({ rttMs: 150, jbMs: 20 }), 'poor');
  assert.equal(classifyHudHealthTier({ rttMs: 60, jbMs: 20 }), 'warn');
});

test('v0.32.0 Batch 12C (B2-10): Cruise engine shares host ABR single source of truth', () => {
  const sharedAbr = createAbrController();
  const cruise = createStreamEngine(ENGINE_MODES.CRUISE, { abr: sharedAbr });
  assert.equal(cruise.abr, sharedAbr, 'B2-10: cruise engine must reuse shared host ABR controller');
});

test('v0.32.0: Cruise Native-Lite architecture evaluation doc exists', () => {
  const docPath = path.join(repoRoot, 'docs', 'eval-v0.32.0-cruise-native-lite.md');
  assert.equal(fs.existsSync(docPath), true);
  const content = fs.readFileSync(docPath, 'utf8');
  assert.ok(content.includes('28.0–31.7 ms') && content.includes('6.1–6.8 ms'));
});

test('v0.32.0 BUG-01 regression: lan-server rejects EADDRINUSE cleanly without hanging or uncaught wss error', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '::', resolve));
  const busyPort = blocker.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-bug01-'));
  try {
    const trustStore = createTrustStore({ userDataDir: tmpDir });
    const lanMgr = createLanServerManager({
      appVersion: '0.32.0',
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
    await assert.rejects(
      () => lanMgr.startLocalSignalingServer(busyPort),
      (err) => err && err.code === 'EADDRINUSE'
    );
    const relaySrc = fs.readFileSync(path.join(repoRoot, 'airdesk-relay-server', 'server.mjs'), 'utf8');
    assert.ok(relaySrc.includes("wss.on('error'"), 'relay server wss must attach an error handler');
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.32.0 BUG-02 & BUG-03 regression: host.js has no bare activeDisplayId ref and uses local clipboard IPC', () => {
  const hostSrc = fs.readFileSync(path.join(repoRoot, 'airdesk-desktop-host', 'renderer', 'host.js'), 'utf8');
  const bareRefs = hostSrc.match(/(?<!['".\w])activeDisplayId(?!\s*:)/g) || [];
  assert.deepEqual(bareRefs, [], 'host.js must not reference undeclared bare activeDisplayId');
  assert.ok(hostSrc.includes('viewerWriteClipboard'), 'writeTextToClipboardSafe must use local viewerWriteClipboard IPC');
  assert.ok(hostSrc.includes('当前已连接会话需断开重连后生效'), 'agentBridgeModeSelect must warn when re-enabling after channel close');
});
