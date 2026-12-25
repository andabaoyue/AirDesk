#!/usr/bin/env node
// AirDesk v0.28.0 — Build helper for Windows C++20 Mach Native Sidecar (airdesk-mach-encoder.exe)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const strict = process.argv.includes('--strict');
const hostDir = path.resolve(__dirname, '..');
const srcDir = path.join(hostDir, 'native', 'mach-encoder');
const buildDir = path.join(srcDir, 'build');
const outExe = path.join(hostDir, 'native', 'airdesk-mach-encoder.exe');

if (process.platform !== 'win32') {
  console.log('[prebuild:mach-win] Skipping Windows sidecar build on non-win32 platform.');
  process.exit(0);
}

function hasCommand(cmd) {
  const res = spawnSync(cmd, ['--version'], { stdio: 'pipe', shell: true });
  return res.status === 0;
}

if (!hasCommand('cmake')) {
  const msg =
    '[prebuild:mach-win] CMake / Visual Studio C++ Build Tools not found in PATH. ' +
    'Runtime will automatically fall back to Phase 1 WebRTC Mach.';
  if (strict) {
    console.error(msg);
    process.exit(1);
  }
  console.warn(msg);
  process.exit(0);
}

fs.mkdirSync(buildDir, { recursive: true });

const cfg = spawnSync('cmake', ['-S', srcDir, '-B', buildDir, '-A', 'x64'], {
  stdio: 'inherit',
  shell: false,
});
if (cfg.status !== 0) {
  console.error('[prebuild:mach-win] CMake configure failed.');
  process.exit(strict ? 1 : 0);
}

const bld = spawnSync('cmake', ['--build', buildDir, '--config', 'Release'], {
  stdio: 'inherit',
  shell: false,
});
if (bld.status !== 0) {
  console.error('[prebuild:mach-win] CMake build failed.');
  process.exit(strict ? 1 : 0);
}

const builtExe = path.join(buildDir, 'Release', 'airdesk-mach-encoder.exe');
if (!fs.existsSync(builtExe)) {
  console.error('[prebuild:mach-win] Built binary missing at:', builtExe);
  process.exit(strict ? 1 : 0);
}

fs.copyFileSync(builtExe, outExe);
const stat = fs.statSync(outExe);
console.log(`[prebuild:mach-win] Built ${outExe} (${Math.round(stat.size / 1024)} KB)`);
