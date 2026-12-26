/**
 * AirDesk v0.31.0 Lightweight GitHub Releases Update Checker (zero external dependencies).
 *
 * Security guarantees:
 * - Only queries official GitHub Releases API over HTTPS
 * - Strictly validates release & asset URLs to https://github.com/<owner>/<repo>/...
 * - Zero background auto-download/auto-exec; user explicitly clicks to open release page
 */

const https = require('https');

const DEFAULT_REPO = 'andabaoyue/AirDesk';
const DEFAULT_TIMEOUT_MS = 8000;

function parseSemver(raw) {
  const clean = String(raw || '').trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(clean);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || '',
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

function isAllowedGithubReleaseUrl(rawUrl, repo = DEFAULT_REPO) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== 'github.com') return false;
    const prefix = `/${String(repo || DEFAULT_REPO).toLowerCase()}/releases`;
    return parsed.pathname.toLowerCase().startsWith(prefix);
  } catch {
    return false;
  }
}

function defaultFetchGithubJson(url, { userAgent = 'AirDesk-Updater', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 512 * 1024) body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 404) {
            resolve({ _notFound: true });
            return;
          }
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`GitHub API HTTP ${res.statusCode || 'ERR'}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(new Error('Invalid JSON from GitHub Releases API'));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('GitHub Releases request timed out'));
    });
    req.on('error', (err) => reject(err));
  });
}

async function checkGithubReleaseUpdate({
  currentVersion = '0.0.0',
  repo = DEFAULT_REPO,
  platform = process.platform,
  fetchJson = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''))
    ? String(repo)
    : DEFAULT_REPO;
  const apiUrl = `https://api.github.com/repos/${safeRepo}/releases/latest`;
  const fetcher = typeof fetchJson === 'function' ? fetchJson : defaultFetchGithubJson;
  try {
    const data = await fetcher(apiUrl, {
      userAgent: `AirDesk/${String(currentVersion || '0.0.0')}`,
      timeoutMs,
    });
    if (!data || data._notFound || !data.tag_name) {
      return {
        ok: true,
        hasUpdate: false,
        currentVersion: String(currentVersion),
        latestVersion: String(currentVersion),
        releaseUrl: `https://github.com/${safeRepo}/releases`,
        notes: '当前仓库暂无已发布的正式 Release',
      };
    }
    const latestTag = String(data.tag_name).trim();
    const latestVersion = latestTag.replace(/^v/i, '');
    const cmp = compareSemver(latestVersion, currentVersion);
    const releaseUrl = isAllowedGithubReleaseUrl(data.html_url, safeRepo)
      ? data.html_url
      : `https://github.com/${safeRepo}/releases`;
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const matchedAsset = assets.find((a) => {
      const name = String((a && a.name) || '').toLowerCase();
      if (platform === 'win32') return name.endsWith('.exe') || name.endsWith('-win.zip');
      if (platform === 'darwin') return name.endsWith('.dmg');
      return name.endsWith('.apk') || name.endsWith('.zip');
    });
    const downloadUrl =
      matchedAsset && isAllowedGithubReleaseUrl(matchedAsset.browser_download_url, safeRepo)
        ? matchedAsset.browser_download_url
        : releaseUrl;
    return {
      ok: true,
      hasUpdate: cmp > 0,
      currentVersion: String(currentVersion),
      latestVersion,
      tagName: latestTag,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : '',
      releaseUrl,
      downloadUrl,
      assetName: matchedAsset && typeof matchedAsset.name === 'string' ? matchedAsset.name : '',
      notes: typeof data.body === 'string' ? data.body.trim().slice(0, 1200) : '',
    };
  } catch (err) {
    return {
      ok: false,
      hasUpdate: false,
      currentVersion: String(currentVersion),
      error: (err && err.message) || '检查更新失败',
      releaseUrl: `https://github.com/${safeRepo}/releases`,
    };
  }
}

module.exports = {
  DEFAULT_REPO,
  parseSemver,
  compareSemver,
  isAllowedGithubReleaseUrl,
  checkGithubReleaseUpdate,
};
