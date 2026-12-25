import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  analyzeCommandRisk,
  validateCommandAgainstAllowlist,
  buildLineDiffPreview,
  normalizeScreenshotCrop,
  resolveAgentWorkspacePreset,
} = require('../../electron/modules/agent-executor.cjs');

test('v0.30.0: analyzeCommandRisk flags recursive delete and long commands', () => {
  const cmd = 'rm -rf /tmp/foo && ' + 'echo ok '.repeat(50);
  const r = analyzeCommandRisk(cmd);
  assert.equal(r.level, 'high');
  assert.ok(r.flags.some((f) => f.id === 'recursive_delete'));
  assert.ok(r.flags.some((f) => f.id === 'long_command'));
});

test('v0.30.0: validateCommandAgainstAllowlist blocks chaining bypass', () => {
  const preset = resolveAgentWorkspacePreset('project_build', { projectDir: 'D:/work' });
  assert.equal(validateCommandAgainstAllowlist('npm run test', preset.allowedCommandPrefixes).ok, true);
  assert.equal(validateCommandAgainstAllowlist('npm run test; whoami', preset.allowedCommandPrefixes).ok, false);
  assert.equal(validateCommandAgainstAllowlist('cmd /c dir', preset.allowedCommandPrefixes).ok, false);
});

test('v0.30.0: buildLineDiffPreview generates accurate edit/write diff lines', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airdesk-suite-v030-'));
  try {
    const filePath = path.join(tmpDir, 'a.txt');
    fs.writeFileSync(filePath, 'alpha\nbeta\ngamma\n', 'utf8');
    const diff = buildLineDiffPreview({ tool: 'edit_file', filePath, oldText: 'beta', newText: 'BETA_2' });
    assert.equal(diff.removedLines, 1);
    assert.equal(diff.addedLines, 1);
    assert.ok(diff.lines.some((l) => l.kind === 'del' && l.text === '-beta'));
    assert.ok(diff.lines.some((l) => l.kind === 'add' && l.text === '+BETA_2'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.30.0: normalizeScreenshotCrop clamps normalized and pixel rectangles', () => {
  assert.deepEqual(normalizeScreenshotCrop({ x: 0.5, y: 0.25, width: 0.5, height: 0.5 }, 1000, 800), {
    x: 500,
    y: 200,
    width: 500,
    height: 400,
  });
  assert.deepEqual(normalizeScreenshotCrop({ x: 10, y: 20, width: 2000, height: 2000, normalized: false }, 640, 480), {
    x: 10,
    y: 20,
    width: 630,
    height: 460,
  });
});
