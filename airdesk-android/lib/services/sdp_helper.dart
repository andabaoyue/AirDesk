class SdpHelper {
  static const String playoutDelayExtUri =
      'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';

  static bool _isClashFakeIpv4(String addr) {
    return RegExp(r'^198\.1[89]\.').hasMatch(addr) ||
        addr == '172.19.0.1' ||
        addr == '172.19.0.2';
  }

  static bool isTailscaleAddr(String addr) {
    final lower = addr.trim().toLowerCase();
    if (lower.startsWith('fd7a:115c:a1e0:')) return true;
    final m = RegExp(r'^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$').firstMatch(lower);
    if (m != null) {
      final second = int.tryParse(m.group(1)!) ?? -1;
      if (second >= 64 && second <= 127) return true;
    }
    return false;
  }

  static String? extractCandidateAddress(String candStr) {
    final parts = candStr.trim().split(RegExp(r'\s+'));
    if (parts.length < 5) return null;
    return parts[4].trim();
  }

  static String? extractCandidateType(String candStr) {
    final m = RegExp(r'\btyp\s+(host|srflx|prflx|relay)\b', caseSensitive: false)
        .firstMatch(candStr);
    return m?.group(1)?.toLowerCase();
  }

  static bool isVirtualCandidate(String candStr) {
    final addr = extractCandidateAddress(candStr);
    if (addr == null || addr.isEmpty) return false;
    final typ = extractCandidateType(candStr);
    if (_isClashFakeIpv4(addr)) {
      return typ == null || typ == 'host';
    }
    return false;
  }

  /// Aligns with desktop v0.19.1 ICE candidate filtering:
  /// - 198.18.0.0/15 and 172.19.0.1/2 are only dropped when typ == host (never drops relay/srflx)
  /// - 100.64.0.0/10 and fd7a:115c:a1e0:* (Tailscale) are dropped on relay+TURN to prevent
  ///   slow TCP DERP preemption over Cloudflare UDP TURN; otherwise honors [allowOverlayTun].
  static bool shouldDropIceCandidate({
    required String candidateStr,
    required bool isRelayChannel,
    required bool hasTurnServer,
    required bool allowOverlayTun,
  }) {
    final addr = extractCandidateAddress(candidateStr);
    if (addr == null || addr.isEmpty) return false;
    final typ = extractCandidateType(candidateStr);
    if (_isClashFakeIpv4(addr)) {
      return typ == null || typ == 'host';
    }
    if (isTailscaleAddr(addr)) {
      if (isRelayChannel && hasTurnServer) {
        return true;
      }
      if (!allowOverlayTun && (typ == null || typ == 'host')) {
        return true;
      }
    }
    return false;
  }

  /// Reorders the m=video SDP payload types so H.265/HEVC (when [preferHevc] is enabled)
  /// or H.264 (preferring hardware-friendly 640c / 42001f / 4d001f / 6400 over 42e01f) is listed first,
  /// ensuring desktop NVENC/MediaFoundation and Android MediaCodec hardware codecs engage consistently.
  static String prioritizeVideoCodecs(
    String sdp, {
    bool preferHevc = false,
    String codecPreference = '',
  }) {
    if (sdp.isEmpty) return sdp;
    final eol = sdp.contains('\r\n') ? '\r\n' : '\n';
    final lines = sdp.split(RegExp(r'\r?\n'));
    var inVideo = false;
    var mLineIdx = -1;
    final Map<String, String> rtpmap = {};
    final Map<String, String> fmtp = {};
    final Map<String, String> rtxApt = {};

    for (var i = 0; i < lines.length; i++) {
      final line = lines[i];
      if (line.startsWith('m=')) {
        inVideo = line.startsWith('m=video ');
        if (inVideo) mLineIdx = i;
        continue;
      }
      if (!inVideo) continue;
      final rm = RegExp(r'^a=rtpmap:(\d+)\s+([^\s]+)').firstMatch(line);
      if (rm != null) {
        rtpmap[rm.group(1)!] = rm.group(2)!.toLowerCase();
        continue;
      }
      final fm = RegExp(r'^a=fmtp:(\d+)\s+(.+)$').firstMatch(line);
      if (fm != null) {
        final pt = fm.group(1)!;
        final val = fm.group(2)!.toLowerCase();
        fmtp[pt] = val;
        final aptMatch = RegExp(r'apt=(\d+)').firstMatch(val);
        if (aptMatch != null) {
          rtxApt[aptMatch.group(1)!] = pt;
        }
      }
    }

    if (mLineIdx < 0) return sdp;
    final parts = lines[mLineIdx].trim().split(RegExp(r'\s+'));
    if (parts.length <= 4) return sdp;
    final header = parts.take(3).toList();
    final pts = parts.skip(3).toList();

    final prefLow = codecPreference.trim().toLowerCase();
    final wantAv1 = prefLow == 'av1';
    final wantHevc = prefLow == 'hevc' || prefLow == 'h265' || (prefLow.isEmpty && preferHevc);

    final hevcPts = <String>[];
    final av1Pts = <String>[];
    final h264Pts = <String>[];
    final otherPts = <String>[];

    for (final pt in pts) {
      final codec = rtpmap[pt] ?? '';
      if (codec.startsWith('h265/') || codec.startsWith('hevc/')) {
        hevcPts.add(pt);
      } else if (codec.startsWith('av1/')) {
        av1Pts.add(pt);
      } else if (codec.startsWith('h264/')) {
        h264Pts.add(pt);
      }
    }
    if (h264Pts.isEmpty && (!wantHevc || hevcPts.isEmpty) && (!wantAv1 || av1Pts.isEmpty)) {
      return sdp;
    }

    int scorePt(String pt) {
      final f = fmtp[pt] ?? '';
      if (f.contains('640c')) return 0;
      if (f.contains('42001f')) return 1;
      if (f.contains('4d001f')) return 2;
      if (f.contains('6400')) return 3;
      if (f.contains('4200')) return 4;
      if (f.contains('42e01f')) return 5;
      if (f.contains('42e0')) return 6;
      return 7;
    }

    h264Pts.sort((a, b) => scorePt(a).compareTo(scorePt(b)));

    List<String> withRtx(List<String> list) {
      final out = <String>[];
      for (final pt in list) {
        out.add(pt);
        if (rtxApt.containsKey(pt)) out.add(rtxApt[pt]!);
      }
      return out;
    }

    final prioritized = <String>[];
    if (wantAv1) {
      prioritized.addAll(withRtx(av1Pts));
      prioritized.addAll(withRtx(hevcPts));
      prioritized.addAll(withRtx(h264Pts));
    } else if (wantHevc) {
      prioritized.addAll(withRtx(hevcPts));
      prioritized.addAll(withRtx(h264Pts));
      prioritized.addAll(withRtx(av1Pts));
    } else {
      prioritized.addAll(withRtx(h264Pts));
    }

    final included = prioritized.toSet();
    for (final pt in pts) {
      if (!included.contains(pt)) {
        otherPts.add(pt);
      }
    }

    lines[mLineIdx] = [...header, ...prioritized, ...otherPts].join(' ');
    return ensurePlayoutDelayExt(lines.join(eol));
  }

  static String injectBitrateFmtp(
    String sdp, {
    required int startKbps,
    required int minKbps,
    required int maxKbps,
  }) {
    if (sdp.isEmpty) return sdp;
    final eol = sdp.contains('\r\n') ? '\r\n' : '\n';
    final lines = sdp.split(RegExp(r'\r?\n'));
    var inVideo = false;
    final targetPts = <String>{};
    final fmtpLineByPt = <String, int>{};
    final rtpmapLineByPt = <String, int>{};

    for (var i = 0; i < lines.length; i++) {
      final line = lines[i];
      if (line.startsWith('m=')) {
        inVideo = line.startsWith('m=video ');
        continue;
      }
      if (!inVideo) continue;
      final rm = RegExp(r'^a=rtpmap:(\d+)\s+([^\s]+)').firstMatch(line);
      if (rm != null) {
        final pt = rm.group(1)!;
        final codec = rm.group(2)!.toLowerCase();
        if (codec.startsWith('h265/') ||
            codec.startsWith('hevc/') ||
            codec.startsWith('h264/') ||
            codec.startsWith('av1/')) {
          targetPts.add(pt);
          rtpmapLineByPt[pt] = i;
        }
        continue;
      }
      final fm = RegExp(r'^a=fmtp:(\d+)\s+(.+)$').firstMatch(line);
      if (fm != null) {
        fmtpLineByPt[fm.group(1)!] = i;
      }
    }

    if (targetPts.isEmpty) return sdp;
    final extraEntries = <String, String>{
      'x-google-start-bitrate': startKbps.toString(),
      'x-google-min-bitrate': minKbps.toString(),
      'x-google-max-bitrate': maxKbps.toString(),
    };

    final insertions = <MapEntry<int, String>>[];
    for (final pt in targetPts) {
      if (fmtpLineByPt.containsKey(pt)) {
        final idx = fmtpLineByPt[pt]!;
        final raw = lines[idx];
        final spaceIdx = raw.indexOf(' ');
        final prefix = spaceIdx >= 0 ? raw.substring(0, spaceIdx) : 'a=fmtp:$pt';
        final paramsRaw = spaceIdx >= 0 ? raw.substring(spaceIdx + 1) : '';
        final kept = paramsRaw
            .split(';')
            .map((p) => p.trim())
            .where((p) => p.isNotEmpty)
            .where((p) {
              final k = p.split('=').first.trim().toLowerCase();
              return !extraEntries.containsKey(k);
            })
            .toList();
        for (final entry in extraEntries.entries) {
          kept.add('${entry.key}=${entry.value}');
        }
        lines[idx] = '$prefix ${kept.join(';')}';
      } else if (rtpmapLineByPt.containsKey(pt)) {
        final joined = extraEntries.entries.map((e) => '${e.key}=${e.value}').join(';');
        insertions.add(MapEntry(rtpmapLineByPt[pt]! + 1, 'a=fmtp:$pt $joined'));
      }
    }

    insertions.sort((a, b) => b.key.compareTo(a.key));
    for (final ins in insertions) {
      lines.insert(ins.key, ins.value);
    }
    return lines.join(eol);
  }

  static String ensurePlayoutDelayExt(String sdp) {
    if (sdp.isEmpty) return sdp;
    final eol = sdp.contains('\r\n') ? '\r\n' : '\n';
    final lines = sdp.split(RegExp(r'\r?\n'));
    final usedIds = <int>{};
    var inVideo = false;
    var videoStartIdx = -1;
    var videoEndIdx = lines.length;
    var lastVideoExtIdx = -1;
    var firstVideoRtpmapIdx = -1;

    for (var i = 0; i < lines.length; i++) {
      final line = lines[i];
      final em = RegExp(r'^a=extmap:(\d+)(?:/[^\s]+)?\s+(\S+)', caseSensitive: false)
          .firstMatch(line);
      if (em != null) {
        final id = int.tryParse(em.group(1)!);
        if (id != null) usedIds.add(id);
        if (inVideo) {
          lastVideoExtIdx = i;
          if (em.group(2)!.toLowerCase() == playoutDelayExtUri) {
            return sdp;
          }
        }
        continue;
      }
      if (line.startsWith('m=')) {
        if (inVideo && videoEndIdx == lines.length) {
          videoEndIdx = i;
        }
        inVideo = line.startsWith('m=video ');
        if (inVideo) videoStartIdx = i;
        continue;
      }
      if (inVideo && firstVideoRtpmapIdx < 0 && line.startsWith('a=rtpmap:')) {
        firstVideoRtpmapIdx = i;
      }
    }

    if (videoStartIdx < 0) return sdp;
    int? chosenId;
    for (var id = 1; id <= 14; id++) {
      if (!usedIds.contains(id)) {
        chosenId = id;
        break;
      }
    }
    if (chosenId == null) return sdp;

    final insertAt = lastVideoExtIdx >= 0
        ? lastVideoExtIdx + 1
        : (firstVideoRtpmapIdx >= 0 ? firstVideoRtpmapIdx : videoEndIdx);
    lines.insert(insertAt, 'a=extmap:$chosenId $playoutDelayExtUri');
    return lines.join(eol);
  }
}
