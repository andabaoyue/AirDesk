import 'dart:convert';

const String relaySharePrefix = 'airdesk-relay://v1/';
const int maxRelayShareTokenLen = 2048;

class RelayShareTokenResult {
  final bool ok;
  final String code;
  final String error;
  final String role;
  final String url;
  final String accessKey;
  final String hostId;
  final String label;

  const RelayShareTokenResult({
    required this.ok,
    this.code = '',
    this.error = '',
    this.role = '',
    this.url = '',
    this.accessKey = '',
    this.hostId = '',
    this.label = '',
  });
}

bool _isLocalOrPrivateHost(String hostname) {
  final h = hostname.trim().toLowerCase().replaceAll(RegExp(r'^\[|\]$'), '');
  if (h.isEmpty) return false;
  if (h == 'localhost' || h == '127.0.0.1' || h == '::1') return true;
  if (RegExp(r'^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$').hasMatch(h)) return true;
  if (RegExp(r'^192\.168\.\d{1,3}\.\d{1,3}$').hasMatch(h)) return true;
  final m172 = RegExp(r'^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$').firstMatch(h);
  if (m172 != null) {
    final second = int.tryParse(m172.group(1)!) ?? -1;
    if (second >= 16 && second <= 31) return true;
  }
  final m100 = RegExp(r'^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$').firstMatch(h);
  if (m100 != null) {
    final second = int.tryParse(m100.group(1)!) ?? -1;
    if (second >= 64 && second <= 127) return true;
  }
  return false;
}

String _validateRelayShareUrl(String rawUrl) {
  final trimmed = rawUrl.trim();
  if (trimmed.isEmpty || trimmed.length > 512) return '';
  final candidate = RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://').hasMatch(trimmed)
      ? trimmed
      : 'https://$trimmed';
  final Uri parsed;
  try {
    parsed = Uri.parse(candidate);
  } catch (_) {
    return '';
  }
  final scheme = parsed.scheme.toLowerCase();
  if (parsed.host.isEmpty) return '';
  if (scheme == 'https' || scheme == 'wss') {
    return parsed.toString().replaceAll(RegExp(r'/+$'), '');
  }
  if ((scheme == 'http' || scheme == 'ws') && _isLocalOrPrivateHost(parsed.host)) {
    return parsed.toString().replaceAll(RegExp(r'/+$'), '');
  }
  return '';
}

String _sliceMax(String input, int maxLen) {
  final trimmed = input.trim();
  return trimmed.length <= maxLen ? trimmed : trimmed.substring(0, maxLen);
}

/// Isomorphic Dart port of desktop `viewer-protocol.mjs:decodeRelayShareToken`.
RelayShareTokenResult decodeRelayShareToken(String raw) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'EMPTY',
      error: '分享口令为空',
    );
  }
  if (trimmed.length > maxRelayShareTokenLen) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'TOO_LONG',
      error: '分享口令长度超出安全上限',
    );
  }
  if (!trimmed.startsWith(relaySharePrefix)) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'INVALID_PREFIX',
      error: '无效的分享口令格式（必须以 airdesk-relay://v1/ 开头）',
    );
  }
  final b64Part = trimmed.substring(relaySharePrefix.length);
  if (!RegExp(r'^[A-Za-z0-9_-]+$').hasMatch(b64Part)) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'MALFORMED_PAYLOAD',
      error: '分享口令内容已损坏，无法解析',
    );
  }
  dynamic parsed;
  try {
    final normalized = base64Url.normalize(b64Part);
    final decoded = utf8.decode(base64Url.decode(normalized));
    parsed = jsonDecode(decoded);
  } catch (_) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'MALFORMED_PAYLOAD',
      error: '分享口令内容已损坏，无法解析',
    );
  }
  if (parsed is! Map || parsed['v'] != 1) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      error: '不支持的分享口令版本',
    );
  }
  final rawRole = parsed['role'];
  final role = rawRole == 'host'
      ? 'host'
      : rawRole == 'viewer'
          ? 'viewer'
          : '';
  if (role.isEmpty) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'INVALID_ROLE',
      error: '分享口令缺少有效的角色标识 (host/viewer)',
    );
  }
  final cleanUrl = _validateRelayShareUrl((parsed['url'] ?? '').toString());
  if (cleanUrl.isEmpty) {
    return const RelayShareTokenResult(
      ok: false,
      code: 'INVALID_URL',
      error: '分享口令中的中继地址不合法或存在安全风险',
    );
  }
  return RelayShareTokenResult(
    ok: true,
    role: role,
    url: cleanUrl,
    accessKey: role == 'host' && parsed['accessKey'] is String
        ? _sliceMax(parsed['accessKey'] as String, 256)
        : '',
    hostId: parsed['hostId'] is String ? _sliceMax(parsed['hostId'] as String, 64) : '',
    label: parsed['label'] is String ? _sliceMax(parsed['label'] as String, 64) : '',
  );
}

String encodeRelayShareToken({
  required String url,
  String accessKey = '',
  String hostId = '',
  String label = '',
  String role = 'viewer',
}) {
  final cleanUrl = _validateRelayShareUrl(url);
  if (cleanUrl.isEmpty) {
    throw ArgumentError('无效的公网中继地址（仅支持 https:// 或 wss://，以及局域网/本机调试地址）');
  }
  final targetRole = role == 'host' ? 'host' : 'viewer';
  final payload = <String, dynamic>{
    'v': 1,
    'role': targetRole,
    'url': cleanUrl,
  };
  final cleanLabel = _sliceMax(label, 64);
  if (cleanLabel.isNotEmpty) payload['label'] = cleanLabel;
  if (targetRole == 'viewer') {
    final cleanHostId = _sliceMax(hostId, 64);
    if (cleanHostId.isNotEmpty) payload['hostId'] = cleanHostId;
  } else {
    final cleanKey = _sliceMax(accessKey, 256);
    if (cleanKey.isNotEmpty) payload['accessKey'] = cleanKey;
  }
  final b64 = base64UrlEncode(utf8.encode(jsonEncode(payload))).replaceAll('=', '');
  final encoded = '$relaySharePrefix$b64';
  if (encoded.length > maxRelayShareTokenLen) {
    throw ArgumentError('分享口令长度超出限制');
  }
  return encoded;
}
