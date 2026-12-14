'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const yaml = require('js-yaml');

const CLASH_VERGE_CLIENT_ID = 'clash-verge-rev';
const CLASH_VERGE_CLIENT_NAME = 'Clash Verge Rev';
const CLASH_VERGE_REL_DIR = 'io.github.clash-verge-rev.clash-verge-rev';
const MAX_BACKUP_BATCHES = 10;
const DEFAULT_ROUTE_PROBE_TIMEOUT_MS = 6000;

const SAFE_YAML_FILENAME_RE = /^[A-Za-z0-9._-]+\.ya?ml$/;
const PROXY_TUN_NAME_RE =
  /^(?:meta|mihomo|clash|sing-?box|nekobox|nekoray|flclash|v2ray|xray|hiddify|wintun|utun\d+|tun\d+)/i;
const MESH_NAME_RE = /(?:tailscale|zerotier)/i;

const PROBE_TARGETS = Object.freeze({
  lan: '192.168.0.1',
  tailscale: '100.64.0.1',
  cnIpv6: '240a:42ac::1',
  stunIpv6: '2600:3c18::1',
});

const COMMON_LAN_AND_TAILSCALE_CIDRS = Object.freeze([
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  'fd7a:115c:a1e0::/48',
]);

const CN_IPV6_CIDRS = Object.freeze([
  '2408::/16',
  '2409::/16',
  '240a::/16',
  '240e::/16',
]);

const BYPASS_PROCESS_NAMES = Object.freeze([
  'AirDesk Host.exe',
  'tailscaled.exe',
  'tailscale.exe',
  'tailscale-ipn.exe',
]);

const BYPASS_FAKE_IP_FILTER = Object.freeze([
  '+.ts.net',
  '+.tailscale.com',
  '+.tailscale.io',
  '*.local',
]);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isIpv4In198_18(addr) {
  if (typeof addr !== 'string') return false;
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 198 && (b === 18 || b === 19);
}

function isIpv4In100_64(addr) {
  if (typeof addr !== 'string') return false;
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127;
}

function isPublicIpv6(addr) {
  if (typeof addr !== 'string') return false;
  const clean = addr.split('%')[0].trim().toLowerCase();
  if (!clean.includes(':')) return false;
  // 2000::/3 global unicast IPv6 requires 4 hex digits in first hextet (2000-3fff)
  return /^[23][0-9a-f]{3}:/.test(clean);
}

function isFakeIpv6(addr) {
  if (typeof addr !== 'string') return false;
  const clean = addr.split('%')[0].trim().toLowerCase();
  return clean.startsWith('fdfe:dcba:9876:');
}

function isTailscaleIpv6(addr) {
  if (typeof addr !== 'string') return false;
  const clean = addr.split('%')[0].trim().toLowerCase();
  return clean.startsWith('fd7a:115c:a1e0:');
}

function analyzeNetworkInterfaces(ifaces) {
  const map = ifaces && typeof ifaces === 'object' ? ifaces : {};
  const tunInterfaceNames = [];
  let hasTailscale = false;
  let hasPublicIpv6 = false;

  for (const [ifaceName, addrs] of Object.entries(map)) {
    if (!Array.isArray(addrs) || addrs.length === 0) continue;
    const isMeshName = MESH_NAME_RE.test(ifaceName);
    let hasFakeIp4 = false;
    let hasFakeIp6 = false;
    let hasMeshIp4 = false;
    let hasMeshIp6 = false;
    let hasNonInternalPubV6 = false;

    for (const item of addrs) {
      if (!item || typeof item.address !== 'string') continue;
      const fam = String(item.family || '');
      const isV4 = fam === 'IPv4' || fam === '4';
      const isV6 = fam === 'IPv6' || fam === '6';
      if (isV4) {
        if (isIpv4In198_18(item.address)) hasFakeIp4 = true;
        if (isIpv4In100_64(item.address)) hasMeshIp4 = true;
      } else if (isV6) {
        if (isFakeIpv6(item.address)) hasFakeIp6 = true;
        if (isTailscaleIpv6(item.address)) hasMeshIp6 = true;
        if (!item.internal && isPublicIpv6(item.address)) hasNonInternalPubV6 = true;
      }
    }

    const isMesh = isMeshName || hasMeshIp4 || hasMeshIp6;
    const isProxyTun =
      !isMesh && (hasFakeIp4 || hasFakeIp6 || PROXY_TUN_NAME_RE.test(ifaceName));

    if (isMesh) {
      hasTailscale = true;
    }
    if (isProxyTun) {
      tunInterfaceNames.push(ifaceName);
    }
    if (!isMesh && !isProxyTun && hasNonInternalPubV6) {
      hasPublicIpv6 = true;
    }
  }

  return {
    tunDetected: tunInterfaceNames.length > 0,
    tunInterfaceNames,
    primaryTunInterface: tunInterfaceNames[0] || '',
    hasTailscale,
    hasPublicIpv6,
  };
}

function buildWindowsRouteProbeScript() {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    `$targets = @{ lan='${PROBE_TARGETS.lan}'; tailscale='${PROBE_TARGETS.tailscale}'; cnIpv6='${PROBE_TARGETS.cnIpv6}'; stunIpv6='${PROBE_TARGETS.stunIpv6}' };`,
    '$out = @{};',
    'foreach ($k in $targets.Keys) {',
    '  $r = Find-NetRoute -RemoteIPAddress $targets[$k] -ErrorAction SilentlyContinue | Select-Object -Last 1;',
    '  if ($r) {',
    '    $out[$k] = @{ interface = [string]$r.InterfaceAlias; nextHop = [string]$r.NextHop };',
    '  } else {',
    '    $out[$k] = @{ interface = ""; nextHop = "" };',
    '  }',
    '}',
    '$out | ConvertTo-Json -Compress',
  ].join(' ');
}

function probeWindowsRoutes({ execFileFn = execFile, timeoutMs = DEFAULT_ROUTE_PROBE_TIMEOUT_MS } = {}) {
  const script = buildWindowsRouteProbeScript();
  return new Promise((resolve) => {
    try {
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 64 * 1024,
          encoding: 'utf8',
        },
        (err, stdout) => {
          if (err) {
            resolve({ ok: false, error: (err && err.message) || String(err), routes: null });
            return;
          }
          const rawText = String(stdout || '').trim();
          if (!rawText) {
            resolve({ ok: false, error: 'EMPTY_ROUTE_PROBE_OUTPUT', routes: null });
            return;
          }
          try {
            const parsed = JSON.parse(rawText);
            if (!isPlainObject(parsed)) {
              resolve({ ok: false, error: 'INVALID_ROUTE_PROBE_JSON', routes: null });
              return;
            }
            resolve({ ok: true, routes: parsed });
          } catch (parseErr) {
            resolve({
              ok: false,
              error: (parseErr && parseErr.message) || 'JSON_PARSE_FAILED',
              routes: null,
            });
          }
        }
      );
    } catch (invokeErr) {
      resolve({ ok: false, error: (invokeErr && invokeErr.message) || String(invokeErr), routes: null });
    }
  });
}

function isProxyTunInterfaceName(ifaceName, tunInterfaceNames) {
  const clean = String(ifaceName || '').trim();
  if (!clean) return false;
  if (MESH_NAME_RE.test(clean)) return false;
  const lower = clean.toLowerCase();
  if (Array.isArray(tunInterfaceNames)) {
    for (const known of tunInterfaceNames) {
      if (String(known || '').trim().toLowerCase() === lower) return true;
    }
  }
  return PROXY_TUN_NAME_RE.test(clean);
}

function evaluateRoutesAndSeverity(nicInfo, rawRoutes) {
  const nic = nicInfo || {
    tunDetected: false,
    tunInterfaceNames: [],
    primaryTunInterface: '',
    hasTailscale: false,
    hasPublicIpv6: false,
  };
  const raw = isPlainObject(rawRoutes) ? rawRoutes : null;

  const evalOne = (key, applicable) => {
    if (!applicable) {
      return { applicable: false, interface: '', nextHop: '', bypassed: true, status: 'na' };
    }
    const entry = raw && isPlainObject(raw[key]) ? raw[key] : null;
    const iface = entry && typeof entry.interface === 'string' ? entry.interface.trim() : '';
    const nextHop = entry && typeof entry.nextHop === 'string' ? entry.nextHop.trim() : '';
    if (!iface) {
      return { applicable: true, interface: '', nextHop, bypassed: null, status: 'unknown' };
    }
    if (isProxyTunInterfaceName(iface, nic.tunInterfaceNames)) {
      return { applicable: true, interface: iface, nextHop, bypassed: false, status: 'hijacked' };
    }
    return { applicable: true, interface: iface, nextHop, bypassed: true, status: 'bypassed' };
  };

  const routes = {
    lan: evalOne('lan', true),
    tailscale: evalOne('tailscale', Boolean(nic.hasTailscale)),
    cnIpv6: evalOne('cnIpv6', Boolean(nic.hasPublicIpv6)),
    stunIpv6: evalOne('stunIpv6', Boolean(nic.hasPublicIpv6)),
  };

  const tunName = nic.primaryTunInterface || '代理';
  if (!nic.tunDetected) {
    return {
      routes,
      severity: 'none',
      summary: '未检测到代理 TUN 虚拟网卡，当前网络无需代理绕行配置。',
    };
  }

  const lanHijacked = routes.lan.status === 'hijacked' || routes.tailscale.status === 'hijacked';
  const cnIpv6Hijacked = routes.cnIpv6.status === 'hijacked';
  const stunIpv6Hijacked = routes.stunIpv6.status === 'hijacked';
  const anyApplicableUnknown = Object.values(routes).some((r) => r.applicable && r.status === 'unknown');

  if (lanHijacked && (cnIpv6Hijacked || stunIpv6Hijacked)) {
    return {
      routes,
      severity: 'warn_both',
      summary: `检测到 ${tunName} TUN 同时劫持了局域网/Tailscale 与公网 IPv6，建议添加绕行规则。`,
    };
  }
  if (lanHijacked) {
    return {
      routes,
      severity: 'warn_lan',
      summary: `检测到 ${tunName} TUN 劫持了局域网或 Tailscale 路由，可能导致直连失败或高延迟。`,
    };
  }
  if (cnIpv6Hijacked) {
    return {
      routes,
      severity: 'warn_ipv6',
      summary: `检测到 ${tunName} TUN 劫持了国内公网 IPv6，建议添加绕行规则以恢复 IPv6 P2P 直连。`,
    };
  }
  if (stunIpv6Hijacked) {
    return {
      routes,
      severity: 'warn_stun',
      summary: `国内 IPv6 已绕行，但海外 IPv6 STUN（${PROBE_TARGETS.stunIpv6}）仍经过 ${tunName} TUN；勾选下方「深度 IPv6 P2P 穿透」可彻底解除端口篡改。`,
    };
  }
  if (!raw && anyApplicableUnknown) {
    return {
      routes,
      severity: 'unknown',
      summary: `已检测到 ${tunName} TUN，但未能获取实时路由表；可直接使用下方通用绕行模板配置。`,
    };
  }
  return {
    routes,
    severity: 'ok',
    summary: `已检测到 ${tunName} TUN，局域网与适用路由均已正常绕行。`,
  };
}

function buildBypassRulesSpec({ deepIpv6 = false } = {}) {
  const isDeep = Boolean(deepIpv6);
  const ipv6Cidrs = isDeep ? ['2000::/3'] : [...CN_IPV6_CIDRS];
  const routeExcludeAddress = [...COMMON_LAN_AND_TAILSCALE_CIDRS, ...ipv6Cidrs];
  const prependRules = [
    ...BYPASS_PROCESS_NAMES.map((procName) => `PROCESS-NAME,${procName},DIRECT`),
    'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
    'IP-CIDR6,fd7a:115c:a1e0::/48,DIRECT,no-resolve',
    ...ipv6Cidrs.map((cidr) => `IP-CIDR6,${cidr},DIRECT,no-resolve`),
  ];
  const fakeIpFilter = [...BYPASS_FAKE_IP_FILTER];
  return {
    deepIpv6: isDeep,
    routeExcludeAddress,
    prependRules,
    fakeIpFilter,
    setDnsIpv6False: isDeep,
  };
}

function buildClashYamlTemplate({ deepIpv6 = false } = {}) {
  const spec = buildBypassRulesSpec({ deepIpv6 });
  const doc = {
    tun: {
      'route-exclude-address': spec.routeExcludeAddress,
    },
    'prepend-rules': spec.prependRules,
    dns: {
      'fake-ip-filter': spec.fakeIpFilter,
    },
  };
  if (spec.setDnsIpv6False) {
    doc.dns.ipv6 = false;
  }
  const header = spec.deepIpv6
    ? '# AirDesk 代理 TUN 深度 IPv6 P2P 穿透绕行模板 (Clash / Mihomo Merge)\n# 注意：若机场节点本身仅支持 IPv6 连接，请勿启用 dns.ipv6: false 与 2000::/3 绕行\n'
    : '# AirDesk 代理 TUN 基础绕行模板 (Clash / Mihomo Merge · 零副作用)\n';
  return header + yaml.dump(doc, { lineWidth: -1, noRefs: true, quotingType: '"', sortKeys: false });
}

function buildSingboxJsonTemplate({ deepIpv6 = false } = {}) {
  const spec = buildBypassRulesSpec({ deepIpv6 });
  const singboxCidrs = spec.deepIpv6
    ? ['100.64.0.0/10', 'fd7a:115c:a1e0::/48', '2000::/3']
    : ['100.64.0.0/10', 'fd7a:115c:a1e0::/48', ...CN_IPV6_CIDRS];
  const doc = {
    inbounds: [
      {
        type: 'tun',
        route_exclude_address: spec.routeExcludeAddress,
      },
    ],
    route: {
      rules: [
        {
          process_name: [...BYPASS_PROCESS_NAMES],
          outbound: 'direct',
        },
        {
          ip_cidr: singboxCidrs,
          outbound: 'direct',
        },
      ],
    },
  };
  if (spec.setDnsIpv6False) {
    doc.dns = { strategy: 'ipv4_only' };
  }
  return JSON.stringify(doc, null, 2) + '\n';
}

function generateBypassTemplates() {
  return {
    basic: {
      clashYaml: buildClashYamlTemplate({ deepIpv6: false }),
      singboxJson: buildSingboxJsonTemplate({ deepIpv6: false }),
    },
    deepIpv6: {
      clashYaml: buildClashYamlTemplate({ deepIpv6: true }),
      singboxJson: buildSingboxJsonTemplate({ deepIpv6: true }),
    },
  };
}

function normalizeRuleKey(val) {
  return String(val == null ? '' : val)
    .trim()
    .split(',')
    .map((part) => part.trim())
    .join(',')
    .toLowerCase();
}

function mergeClashProfileYaml(rawYaml, { deepIpv6 = false } = {}) {
  const text = typeof rawYaml === 'string' ? rawYaml : '';
  let parsed = {};
  if (text.trim().length > 0) {
    try {
      parsed = yaml.load(text);
    } catch (err) {
      return {
        ok: false,
        code: 'YAML_PARSE_FAILED',
        error: (err && err.message) || String(err),
      };
    }
    if (parsed == null) {
      parsed = {};
    } else if (!isPlainObject(parsed)) {
      return {
        ok: false,
        code: 'YAML_ROOT_NOT_OBJECT',
        error: 'YAML 根节点必须为映射对象',
      };
    }
  }

  // parsed is a freshly allocated object from yaml.load() local to this call;
  // avoid JSON round-trip which fails on recursive YAML aliases and mangles YAML scalars.
  const doc = parsed;

  if (doc.tun == null) {
    doc.tun = {};
  } else if (!isPlainObject(doc.tun)) {
    return {
      ok: false,
      code: 'YAML_FIELD_TYPE_INVALID',
      field: 'tun',
      error: '现有 YAML 中 tun 字段不是映射对象，已拒绝写入以避免覆盖',
    };
  }

  if (doc.dns == null) {
    doc.dns = {};
  } else if (!isPlainObject(doc.dns)) {
    return {
      ok: false,
      code: 'YAML_FIELD_TYPE_INVALID',
      field: 'dns',
      error: '现有 YAML 中 dns 字段不是映射对象，已拒绝写入以避免覆盖',
    };
  }

  if (doc.tun['route-exclude-address'] == null) {
    doc.tun['route-exclude-address'] = [];
  } else if (!Array.isArray(doc.tun['route-exclude-address'])) {
    return {
      ok: false,
      code: 'YAML_FIELD_TYPE_INVALID',
      field: 'tun.route-exclude-address',
      error: '现有 YAML 中 tun.route-exclude-address 不是数组，已拒绝写入',
    };
  }

  if (doc['prepend-rules'] == null) {
    doc['prepend-rules'] = [];
  } else if (!Array.isArray(doc['prepend-rules'])) {
    return {
      ok: false,
      code: 'YAML_FIELD_TYPE_INVALID',
      field: 'prepend-rules',
      error: '现有 YAML 中 prepend-rules 不是数组，已拒绝写入',
    };
  }

  if (doc.dns['fake-ip-filter'] == null) {
    doc.dns['fake-ip-filter'] = [];
  } else if (!Array.isArray(doc.dns['fake-ip-filter'])) {
    return {
      ok: false,
      code: 'YAML_FIELD_TYPE_INVALID',
      field: 'dns.fake-ip-filter',
      error: '现有 YAML 中 dns.fake-ip-filter 不是数组，已拒绝写入',
    };
  }

  const spec = buildBypassRulesSpec({ deepIpv6 });

  const appendMissing = (targetArr, additions) => {
    const existingKeys = new Set(targetArr.map((item) => normalizeRuleKey(item)));
    const added = [];
    for (const candidate of additions) {
      const key = normalizeRuleKey(candidate);
      if (!existingKeys.has(key)) {
        targetArr.push(candidate);
        existingKeys.add(key);
        added.push(candidate);
      }
    }
    return added;
  };

  const addedRouteExclude = appendMissing(doc.tun['route-exclude-address'], spec.routeExcludeAddress);
  const addedPrependRules = appendMissing(doc['prepend-rules'], spec.prependRules);
  const addedFakeIpFilter = appendMissing(doc.dns['fake-ip-filter'], spec.fakeIpFilter);

  let dnsIpv6Change = null;
  if (spec.setDnsIpv6False && doc.dns.ipv6 !== false) {
    dnsIpv6Change = {
      from: doc.dns.ipv6 === undefined ? null : doc.dns.ipv6,
      to: false,
    };
    doc.dns.ipv6 = false;
  }

  const changed =
    addedRouteExclude.length > 0 ||
    addedPrependRules.length > 0 ||
    addedFakeIpFilter.length > 0 ||
    dnsIpv6Change !== null;

  if (!changed) {
    return {
      ok: true,
      changed: false,
      alreadyConfigured: true,
      added: {
        routeExcludeAddress: [],
        prependRules: [],
        fakeIpFilter: [],
      },
      dnsIpv6Change: null,
      nextYaml: text,
    };
  }

  let nextYaml;
  try {
    nextYaml = yaml.dump(doc, {
      lineWidth: -1,
      noRefs: true,
      quotingType: '"',
      sortKeys: false,
    });
  } catch (dumpErr) {
    return {
      ok: false,
      code: 'YAML_DUMP_FAILED',
      error: (dumpErr && dumpErr.message) || String(dumpErr),
    };
  }

  return {
    ok: true,
    changed: true,
    alreadyConfigured: false,
    added: {
      routeExcludeAddress: addedRouteExclude,
      prependRules: addedPrependRules,
      fakeIpFilter: addedFakeIpFilter,
    },
    dnsIpv6Change,
    nextYaml,
  };
}

function isPathInsideDir(parentDir, targetPath, platform) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep;
  if (platform === 'win32') {
    return resolvedTarget.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return resolvedTarget.startsWith(prefix);
}

function validateSafeProfileFile(profilesDir, fileName, { fsMod = fs, platform = process.platform } = {}) {
  if (typeof fileName !== 'string' || !fileName) {
    return { ok: false, code: 'INVALID_FILENAME' };
  }
  if (
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    path.basename(fileName) !== fileName ||
    !SAFE_YAML_FILENAME_RE.test(fileName)
  ) {
    return { ok: false, code: 'INVALID_FILENAME' };
  }
  const fullPath = path.resolve(profilesDir, fileName);
  if (!isPathInsideDir(profilesDir, fullPath, platform)) {
    return { ok: false, code: 'PATH_TRAVERSAL_REJECTED' };
  }
  let exists = false;
  try {
    const st = fsMod.lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      return { ok: false, code: 'SYMLINK_REJECTED' };
    }
    if (!st.isFile()) {
      return { ok: false, code: 'NOT_A_FILE' };
    }
    exists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { ok: false, code: 'STAT_FAILED' };
    }
    exists = false;
  }
  return { ok: true, fileName, fullPath, exists };
}

function resolveClashVergeBaseDir({ platform = process.platform, appDataDir = '', clashBaseDir = '' } = {}) {
  if (clashBaseDir) return path.resolve(clashBaseDir);
  if (platform !== 'win32') return '';
  const baseAppData =
    appDataDir ||
    process.env.APPDATA ||
    (os.homedir() ? path.join(os.homedir(), 'AppData', 'Roaming') : '');
  if (!baseAppData) return '';
  return path.join(baseAppData, CLASH_VERGE_REL_DIR);
}

function resolveClashVergeTargets({
  platform = process.platform,
  appDataDir = '',
  clashBaseDir = '',
  fsMod = fs,
} = {}) {
  const baseDir = resolveClashVergeBaseDir({ platform, appDataDir, clashBaseDir });
  if (!baseDir) {
    return { detected: false, profilesDir: '', targets: [] };
  }
  const profilesDir = path.join(baseDir, 'profiles');
  try {
    const st = fsMod.lstatSync(profilesDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { detected: false, profilesDir: '', targets: [] };
    }
  } catch {
    return { detected: false, profilesDir: '', targets: [] };
  }

  const targets = [];
  const seenLower = new Set();

  const globalCheck = validateSafeProfileFile(profilesDir, 'Merge.yaml', { fsMod, platform });
  if (!globalCheck.ok) {
    return {
      detected: true,
      profilesDir,
      targets: [],
      errorCode: globalCheck.code,
    };
  }
  targets.push({
    fileName: globalCheck.fileName,
    fullPath: globalCheck.fullPath,
    exists: globalCheck.exists,
    role: 'global_merge',
  });
  seenLower.add(globalCheck.fileName.toLowerCase());

  // Inspect profiles.yaml in memory ONLY for current -> option.merge -> file name.
  // Clash Verge Rev stores profiles.yaml in baseDir (fallback to profilesDir for older/test layouts).
  // NEVER log, copy, or return url / extra / name / subscription content.
  const profilesYamlCandidates = [
    path.join(baseDir, 'profiles.yaml'),
    path.join(profilesDir, 'profiles.yaml'),
  ];
  const profilesYamlPath = profilesYamlCandidates.find((p) => {
    try {
      const st = fsMod.lstatSync(p);
      return !st.isSymbolicLink() && st.isFile();
    } catch {
      return false;
    }
  });
  try {
    if (profilesYamlPath) {
      const rawProfiles = fsMod.readFileSync(profilesYamlPath, 'utf8');
      const parsedProfiles = yaml.load(rawProfiles);
      if (isPlainObject(parsedProfiles) && typeof parsedProfiles.current === 'string') {
        const items = Array.isArray(parsedProfiles.items) ? parsedProfiles.items : [];
        const currentItem = items.find((it) => isPlainObject(it) && it.uid === parsedProfiles.current);
        const mergeRef =
          currentItem && isPlainObject(currentItem.option) && typeof currentItem.option.merge === 'string'
            ? currentItem.option.merge.trim()
            : '';
        if (mergeRef) {
          const mergeItem = items.find((it) => isPlainObject(it) && it.uid === mergeRef);
          const isNonMergeType =
            mergeItem && typeof mergeItem.type === 'string' && mergeItem.type.trim().toLowerCase() !== 'merge';
          if (!isNonMergeType) {
            const candidateFile =
              mergeItem && typeof mergeItem.file === 'string' && mergeItem.file.trim()
                ? mergeItem.file.trim()
                : mergeRef;
            const mergeCheck = validateSafeProfileFile(profilesDir, candidateFile, { fsMod, platform });
            if (
              mergeCheck.ok &&
              mergeCheck.exists &&
              !seenLower.has(mergeCheck.fileName.toLowerCase())
            ) {
              targets.push({
                fileName: mergeCheck.fileName,
                fullPath: mergeCheck.fullPath,
                exists: true,
                role: 'profile_merge',
              });
              seenLower.add(mergeCheck.fileName.toLowerCase());
            }
          }
        }
      }
    }
  } catch {
    // Gracefully ignore unreadable/malformed profiles.yaml; Merge.yaml remains available
  }

  return { detected: true, profilesDir, targets };
}

function formatBackupBatchId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const hms = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${ymd}-${hms}-${rand}`;
}

function atomicWriteFile(targetPath, contentOrBuf, fsMod = fs) {
  const dir = path.dirname(targetPath);
  const tmpName = `.airdesk-tmp-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fsMod.writeFileSync(tmpPath, contentOrBuf);
    fsMod.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fsMod.existsSync(tmpPath)) fsMod.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

const CLIENT_ADAPTERS = Object.freeze([
  {
    id: CLASH_VERGE_CLIENT_ID,
    name: CLASH_VERGE_CLIENT_NAME,
    resolveTargets: resolveClashVergeTargets,
  },
]);

function createProxyTunHelper({
  userDataDir = '',
  platform = process.platform,
  appDataDir = '',
  clashBaseDir = '',
  networkInterfacesFn = () => os.networkInterfaces(),
  execFileFn = execFile,
  fsMod = fs,
  timeoutMs = DEFAULT_ROUTE_PROBE_TIMEOUT_MS,
} = {}) {
  const backupsRootDir = userDataDir ? path.join(userDataDir, 'proxy-backups') : '';

  function listValidManifestsDesc() {
    if (!backupsRootDir) return [];
    let entries = [];
    try {
      entries = fsMod.readdirSync(backupsRootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const manifests = [];
    for (const entry of entries) {
      if (!entry || !entry.isDirectory()) continue;
      const batchDir = path.join(backupsRootDir, entry.name);
      const manifestPath = path.join(batchDir, 'manifest.json');
      try {
        const raw = fsMod.readFileSync(manifestPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (
          isPlainObject(parsed) &&
          parsed.schemaVersion === 1 &&
          Array.isArray(parsed.files) &&
          parsed.files.length > 0
        ) {
          manifests.push({
            batchId: String(parsed.batchId || entry.name),
            batchDir,
            manifestPath,
            createdAt: String(parsed.createdAt || ''),
            manifest: parsed,
          });
        }
      } catch {
        // Ignore corrupted/incomplete backup entries
      }
    }
    manifests.sort((a, b) => {
      const cmp = b.createdAt.localeCompare(a.createdAt);
      if (cmp !== 0) return cmp;
      return b.batchId.localeCompare(a.batchId);
    });
    return manifests;
  }

  function findLatestActiveBackup() {
    const all = listValidManifestsDesc();
    return (
      all.find(
        (item) =>
          item.manifest.clientId === CLASH_VERGE_CLIENT_ID && item.manifest.restoredAt === null
      ) || null
    );
  }

  function hasActiveBackup() {
    return findLatestActiveBackup() !== null;
  }

  function pruneOldBackups() {
    if (!backupsRootDir) return;
    const all = listValidManifestsDesc();
    if (all.length <= MAX_BACKUP_BATCHES) return;
    const stale = all.slice(MAX_BACKUP_BATCHES);
    for (const item of stale) {
      try {
        fsMod.rmSync(item.batchDir, { recursive: true, force: true });
      } catch {}
    }
  }

  function buildPlanForClashVerge({ deepIpv6 = false } = {}) {
    const resolved = resolveClashVergeTargets({ platform, appDataDir, clashBaseDir, fsMod });
    if (!resolved.detected) {
      return { ok: false, code: 'CLIENT_NOT_DETECTED', error: '未检测到标准目录的 Clash Verge Rev' };
    }
    if (resolved.errorCode) {
      return {
        ok: false,
        code: resolved.errorCode,
        error: `目标配置文件校验失败（${resolved.errorCode}）`,
      };
    }
    const filePlans = [];
    const digestParts = [`deepIpv6=${Boolean(deepIpv6)}`];

    for (const target of resolved.targets) {
      let rawBuf = Buffer.alloc(0);
      let rawText = '';
      if (target.exists) {
        const recheck = validateSafeProfileFile(resolved.profilesDir, target.fileName, { fsMod, platform });
        if (!recheck.ok) {
          return { ok: false, code: recheck.code, error: `${target.fileName} 路径校验失败` };
        }
        rawBuf = fsMod.readFileSync(target.fullPath);
        rawText = rawBuf.toString('utf8');
      }
      const sha256Before = target.exists ? sha256Buffer(rawBuf) : '';
      const merged = mergeClashProfileYaml(rawText, { deepIpv6 });
      if (!merged.ok) {
        return {
          ok: false,
          code: merged.code,
          fileName: target.fileName,
          field: merged.field || '',
          error: `${target.fileName}: ${merged.error}`,
        };
      }
      digestParts.push(`${target.fileName}:${target.exists ? '1' : '0'}:${sha256Before}`);
      filePlans.push({
        fileName: target.fileName,
        fullPath: target.fullPath,
        role: target.role,
        existedBefore: target.exists,
        rawBuf,
        sha256Before,
        changed: merged.changed,
        alreadyConfigured: merged.alreadyConfigured,
        added: merged.added,
        dnsIpv6Change: merged.dnsIpv6Change,
        nextYaml: merged.nextYaml,
      });
    }

    const previewDigest = crypto.createHash('sha256').update(digestParts.join('|')).digest('hex');
    const changedPlans = filePlans.filter((p) => p.changed);

    return {
      ok: true,
      profilesDir: resolved.profilesDir,
      previewDigest,
      alreadyConfigured: changedPlans.length === 0,
      filePlans,
      changedPlans,
    };
  }

  async function inspect({ forceRouteProbe = false, includeTemplates = true } = {}) {
    const nicInfo = analyzeNetworkInterfaces(networkInterfacesFn());
    const routeProbeSupported = platform === 'win32';
    let rawRoutes = null;
    if (routeProbeSupported && (nicInfo.tunDetected || forceRouteProbe)) {
      const probeRes = await probeWindowsRoutes({ execFileFn, timeoutMs });
      if (probeRes && probeRes.ok) {
        rawRoutes = probeRes.routes;
      }
    }

    const { routes, severity, summary } = evaluateRoutesAndSeverity(nicInfo, rawRoutes);

    const detectedClients = [];
    for (const adapter of CLIENT_ADAPTERS) {
      const res = adapter.resolveTargets({ platform, appDataDir, clashBaseDir, fsMod });
      if (res.detected) {
        detectedClients.push({
          id: adapter.id,
          name: adapter.name,
          writable: !res.errorCode && res.targets.length > 0,
          hasBackup: hasActiveBackup(),
        });
      }
    }

    const result = {
      supported: true,
      platform,
      routeProbeSupported,
      tunDetected: nicInfo.tunDetected,
      tunInterfaceName: nicInfo.primaryTunInterface,
      tunInterfaceNames: nicInfo.tunInterfaceNames,
      hasTailscale: nicInfo.hasTailscale,
      hasPublicIpv6: nicInfo.hasPublicIpv6,
      routes,
      severity,
      summary,
      detectedClients,
    };

    if (includeTemplates) {
      result.templates = generateBypassTemplates();
    }
    return result;
  }

  function previewClashVergeApply({ deepIpv6 = false } = {}) {
    const plan = buildPlanForClashVerge({ deepIpv6 });
    if (!plan.ok) return plan;
    return {
      ok: true,
      clientId: CLASH_VERGE_CLIENT_ID,
      deepIpv6: Boolean(deepIpv6),
      alreadyConfigured: plan.alreadyConfigured,
      previewDigest: plan.previewDigest,
      files: plan.filePlans.map((p) => ({
        fileName: p.fileName,
        role: p.role,
        existedBefore: p.existedBefore,
        changed: p.changed,
        alreadyConfigured: p.alreadyConfigured,
        added: p.added,
        dnsIpv6Change: p.dnsIpv6Change,
      })),
    };
  }

  function applyClashVerge({ deepIpv6 = false, expectedPreviewDigest = '' } = {}) {
    if (!backupsRootDir) {
      return { ok: false, code: 'BACKUP_DIR_UNAVAILABLE', error: '缺少 userData 备份目录配置' };
    }
    const expected = typeof expectedPreviewDigest === 'string' ? expectedPreviewDigest.trim() : '';
    if (!expected) {
      return { ok: false, code: 'PREVIEW_REQUIRED', error: '请先预览变更后再确认写入' };
    }

    const plan = buildPlanForClashVerge({ deepIpv6 });
    if (!plan.ok) return plan;

    if (plan.previewDigest !== expected) {
      return {
        ok: false,
        code: 'PREVIEW_STALE',
        error: '配置文件在预览后已发生变化，请重新点击预览确认后再写入',
      };
    }

    if (plan.alreadyConfigured) {
      return {
        ok: true,
        alreadyConfigured: true,
        changedFiles: [],
        batchId: '',
        hasBackup: hasActiveBackup(),
      };
    }

    const batchId = formatBackupBatchId(new Date());
    const batchDir = path.join(backupsRootDir, batchId);
    fsMod.mkdirSync(batchDir, { recursive: true });

    const manifestFiles = [];
    const writtenRollbackStack = [];

    try {
      for (let i = 0; i < plan.changedPlans.length; i += 1) {
        const item = plan.changedPlans[i];
        let backupFile = '';
        if (item.existedBefore) {
          backupFile = `${i}.raw`;
          fsMod.writeFileSync(path.join(batchDir, backupFile), item.rawBuf);
        }
        const nextBuf = Buffer.from(item.nextYaml, 'utf8');
        const sha256After = sha256Buffer(nextBuf);
        manifestFiles.push({
          fileName: item.fileName,
          originalPath: item.fullPath,
          existedBefore: item.existedBefore,
          backupFile,
          sha256Before: item.sha256Before,
          sha256After,
        });
      }

      const manifest = {
        schemaVersion: 1,
        batchId,
        clientId: CLASH_VERGE_CLIENT_ID,
        createdAt: new Date().toISOString(),
        deepIpv6: Boolean(deepIpv6),
        restoredAt: null,
        files: manifestFiles,
      };
      atomicWriteFile(path.join(batchDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', fsMod);

      for (let i = 0; i < plan.changedPlans.length; i += 1) {
        const item = plan.changedPlans[i];
        const nextBuf = Buffer.from(item.nextYaml, 'utf8');
        atomicWriteFile(item.fullPath, nextBuf, fsMod);
        writtenRollbackStack.push(item);
      }

      pruneOldBackups();

      return {
        ok: true,
        alreadyConfigured: false,
        batchId,
        changedFiles: plan.changedPlans.map((p) => p.fileName),
        hasBackup: hasActiveBackup(),
      };
    } catch (writeErr) {
      // Best-effort transactional rollback of any already-written files in this batch
      for (let j = writtenRollbackStack.length - 1; j >= 0; j -= 1) {
        const prev = writtenRollbackStack[j];
        try {
          if (prev.existedBefore) {
            atomicWriteFile(prev.fullPath, prev.rawBuf, fsMod);
          } else if (fsMod.existsSync(prev.fullPath)) {
            fsMod.unlinkSync(prev.fullPath);
          }
        } catch {}
      }
      try {
        fsMod.rmSync(batchDir, { recursive: true, force: true });
      } catch {}
      return {
        ok: false,
        code: 'WRITE_FAILED',
        error: (writeErr && writeErr.message) || String(writeErr),
      };
    }
  }

  function rollbackLatestClashVerge() {
    const active = findLatestActiveBackup();
    if (!active) {
      return { ok: false, code: 'NO_ACTIVE_BACKUP', error: '没有可还原的活跃备份记录' };
    }

    const baseDir = resolveClashVergeBaseDir({ platform, appDataDir, clashBaseDir });
    if (!baseDir) {
      return { ok: false, code: 'CLIENT_NOT_DETECTED', error: '无法定位 Clash Verge 配置目录' };
    }
    const profilesDir = path.join(baseDir, 'profiles');

    const files = active.manifest.files;
    // Pre-validate all paths and backup SHA-256 checksums before mutating any file
    const restoreOps = [];
    for (const entry of files) {
      const safeName = typeof entry.fileName === 'string' ? entry.fileName : '';
      const check = validateSafeProfileFile(profilesDir, safeName, { fsMod, platform });
      if (!check.ok) {
        return {
          ok: false,
          code: check.code,
          error: `还原路径安全校验失败（${safeName}: ${check.code}）`,
        };
      }
      const expectedTarget = path.resolve(entry.originalPath || '');
      if (
        (platform === 'win32'
          ? expectedTarget.toLowerCase() !== check.fullPath.toLowerCase()
          : expectedTarget !== check.fullPath)
      ) {
        return {
          ok: false,
          code: 'MANIFEST_PATH_MISMATCH',
          error: `备份清单路径校验不匹配（${safeName}）`,
        };
      }

      if (entry.existedBefore) {
        const backupName = path.basename(String(entry.backupFile || ''));
        const backupPath = path.join(active.batchDir, backupName);
        let rawBuf;
        try {
          rawBuf = fsMod.readFileSync(backupPath);
        } catch {
          return {
            ok: false,
            code: 'BACKUP_FILE_MISSING',
            error: `备份文件缺失（${safeName}）`,
          };
        }
        const actualHash = sha256Buffer(rawBuf);
        if (!entry.sha256Before || actualHash !== entry.sha256Before) {
          return {
            ok: false,
            code: 'BACKUP_CHECKSUM_MISMATCH',
            error: `备份文件 SHA-256 校验失败（${safeName}）`,
          };
        }
        restoreOps.push({
          fileName: safeName,
          fullPath: check.fullPath,
          existedBefore: true,
          rawBuf,
        });
      } else {
        restoreOps.push({
          fileName: safeName,
          fullPath: check.fullPath,
          existedBefore: false,
          rawBuf: null,
        });
      }
    }

    const restoredFiles = [];
    for (const op of restoreOps) {
      if (op.existedBefore) {
        atomicWriteFile(op.fullPath, op.rawBuf, fsMod);
      } else if (fsMod.existsSync(op.fullPath)) {
        fsMod.unlinkSync(op.fullPath);
      }
      restoredFiles.push(op.fileName);
    }

    active.manifest.restoredAt = new Date().toISOString();
    atomicWriteFile(
      active.manifestPath,
      JSON.stringify(active.manifest, null, 2) + '\n',
      fsMod
    );

    return {
      ok: true,
      batchId: active.batchId,
      restoredFiles,
      hasBackup: hasActiveBackup(),
    };
  }

  return {
    inspect,
    previewClashVergeApply,
    applyClashVerge,
    rollbackLatestClashVerge,
    hasActiveBackup,
  };
}

module.exports = {
  CLASH_VERGE_CLIENT_ID,
  CLASH_VERGE_CLIENT_NAME,
  CLASH_VERGE_REL_DIR,
  DEFAULT_ROUTE_PROBE_TIMEOUT_MS,
  PROBE_TARGETS,
  SAFE_YAML_FILENAME_RE,
  PROXY_TUN_NAME_RE,
  CLIENT_ADAPTERS,
  analyzeNetworkInterfaces,
  buildWindowsRouteProbeScript,
  probeWindowsRoutes,
  evaluateRoutesAndSeverity,
  buildBypassRulesSpec,
  buildClashYamlTemplate,
  buildSingboxJsonTemplate,
  generateBypassTemplates,
  normalizeRuleKey,
  mergeClashProfileYaml,
  validateSafeProfileFile,
  resolveClashVergeTargets,
  createProxyTunHelper,
};
