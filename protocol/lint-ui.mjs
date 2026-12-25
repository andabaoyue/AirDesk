#!/usr/bin/env node
/**
 * AirDesk v0.23.0 Cross-Platform UI Quality & Anti-Slop Static Lint Gate
 * Zero external dependencies. Exits 1 on any violation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const errors = [];
function fail(rule, detail) {
  errors.push(`[${rule}] ${detail}`);
}

function walkDartFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'build') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDartFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.dart')) {
      out.push(full);
    }
  }
  return out;
}

const indexHtmlPath = path.join(repoRoot, 'airdesk-desktop-host', 'renderer', 'index.html');
const themeCssPath = path.join(repoRoot, 'airdesk-desktop-host', 'renderer', 'theme.css');
const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
const themeCss = fs.readFileSync(themeCssPath, 'utf8');

// Rule 1: Desktop index.html must not use Emoji/Unicode character icons in buttons, card titles, tab labels, or peek handle
const FORBIDDEN_ICON_CHARS = ['⚙', '⌨', '🔒', '🌙', '↻', '▾', '▴', '🔥', '✨', '🚀'];
const elementPatterns = [
  { label: '<button>', regex: /<button\b[^>]*>[\s\S]*?<\/button>/gi },
  { label: '.card-title', regex: /<div\b[^>]*class="[^"]*\bcard-title\b[^"]*"[^>]*>[\s\S]*?<\/div>/gi },
  { label: '.tab-label', regex: /<span\b[^>]*class="[^"]*\btab-label\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi },
  { label: '#vHudPeekHandle', regex: /<div\b[^>]*id="vHudPeekHandle"[^>]*>[\s\S]*?<\/div>/gi },
];
for (const { label, regex } of elementPatterns) {
  let m;
  while ((m = regex.exec(indexHtml)) !== null) {
    const snippet = m[0];
    for (const ch of FORBIDDEN_ICON_CHARS) {
      if (snippet.includes(ch)) {
        const line = indexHtml.slice(0, m.index).split('\n').length;
        fail('desktop-no-emoji-icons', `index.html:${line} (${label}) contains forbidden icon char "${ch}"`);
      }
    }
  }
}

// Rule 2: Desktop theme.css must use Neutral Obsidian (#0D0E10), Clean Paper (#F5F5F7), and prefers-reduced-motion
if (!/#0D0E10/i.test(themeCss)) {
  fail('desktop-theme-tokens', 'theme.css is missing Neutral Obsidian canvas token #0D0E10');
}
if (!/#F5F5F7/i.test(themeCss)) {
  fail('desktop-theme-tokens', 'theme.css is missing Clean Paper canvas token #F5F5F7');
}
if (!/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i.test(themeCss)) {
  fail('desktop-reduced-motion', 'theme.css is missing @media (prefers-reduced-motion: reduce)');
}

// Rule 3: Desktop index.html must not hardcode stale version & theme.css must not use undefined --warning
const hostPkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'airdesk-desktop-host', 'package.json'), 'utf8')
);
if (indexHtml.includes('v0.18.1')) {
  fail('desktop-stale-version', 'index.html still contains stale version string "v0.18.1"');
}
if (!hostPkg || typeof hostPkg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(hostPkg.version)) {
  fail('desktop-package-version', 'airdesk-desktop-host/package.json is missing a valid semver version');
}
if (/var\(\s*--warning\b/.test(themeCss)) {
  fail('desktop-undefined-css-var', 'theme.css references undefined var(--warning); use var(--warn)');
}
// Basic smoke check for embedded Web PWA template
const webClientPath = path.join(repoRoot, 'airdesk-desktop-host', 'electron', 'modules', 'web-client-template.cjs');
const webClientSrc = fs.readFileSync(webClientPath, 'utf8');
if (!/<!doctype\s+html>/i.test(webClientSrc) || !webClientSrc.includes('module.exports')) {
  fail('web-pwa-template', 'web-client-template.cjs is missing expected HTML document or exports');
}

// Rule 4: Android UI files must not regress to old cold-blue Slate hexes
const OLD_SLATE_HEXES = [
  '0xFF05070A',
  '0xFF0F172A',
  '0xFF101622',
  '0xFF141D2B',
  '0xFF1E293B',
  '0xFF090E16',
  '0xFF172554',
];
const androidRoot = path.join(repoRoot, 'airdesk-android');
const androidTargets = [
  ...walkDartFiles(path.join(androidRoot, 'lib', 'theme')),
  ...walkDartFiles(path.join(androidRoot, 'lib', 'widgets', 'home')),
  path.join(androidRoot, 'lib', 'pages', 'home_connect_page.dart'),
  path.join(androidRoot, 'lib', 'widgets', 'stage', 'stage_host_display_panel.dart'),
  path.join(androidRoot, 'lib', 'widgets', 'stage', 'stage_display_confirm_banner.dart'),
  path.join(androidRoot, 'lib', 'widgets', 'stage', 'stage_secure_desktop_banner.dart'),
  path.join(androidRoot, 'lib', 'widgets', 'stage', 'stage_telemetry_hud.dart'),
  path.join(androidRoot, 'lib', 'widgets', 'stage', 'stage_overlays.dart'),
];
for (const filePath of androidTargets) {
  if (!fs.existsSync(filePath)) continue;
  const content = fs.readFileSync(filePath, 'utf8');
  const rel = path.relative(repoRoot, filePath);
  for (const hex of OLD_SLATE_HEXES) {
    const re = new RegExp(hex, 'gi');
    let m;
    while ((m = re.exec(content)) !== null) {
      const line = content.slice(0, m.index).split('\n').length;
      fail('android-no-old-slate', `${rel}:${line} contains legacy Slate hex ${hex}`);
    }
  }
}

// Rule 5: Flutter 3.50 CI guardrail — every .dart file importing package:flutter/material.dart
// must have // ignore: deprecated_member_use immediately above the import line
const allAndroidDartFiles = [
  ...walkDartFiles(path.join(androidRoot, 'lib')),
  ...walkDartFiles(path.join(androidRoot, 'test')),
];
for (const filePath of allAndroidDartFiles) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const rel = path.relative(repoRoot, filePath);
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*import\s+['"]package:flutter\/material\.dart['"]/.test(lines[i])) {
      const prev = i > 0 ? lines[i - 1].trim() : '';
      if (!prev.startsWith('// ignore: deprecated_member_use')) {
        fail(
          'android-flutter-material-ignore',
          `${rel}:${i + 1} imports package:flutter/material.dart without preceding "// ignore: deprecated_member_use"`
        );
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`[AirDesk UI Lint] FAILED with ${errors.length} violation(s):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[AirDesk UI Lint] OK (desktop SVG/tokens/version + ${androidTargets.length} Android UI files + ${allAndroidDartFiles.length} Dart material-import guards).`
);
