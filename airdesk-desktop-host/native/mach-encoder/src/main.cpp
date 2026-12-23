// AirDesk v0.28.0 — Windows Native Capture & HW Encoder Sidecar (C++20, Zero Kernel Drivers)
// Modes:
//   --self-test   : Runs AMF1 header + HLSL Compute Shader compile self-check, prints JSON, exits 0
//   --probe       : Probes DXGI GPU adapters, NVENC DLL, and MF Hardware MFT encoders, prints JSON, exits 0
//   --pipe <name> --secret <hex64> --parent-pid <pid> : Runs NDJSON control loop + DXGI -> D3D11 CSC -> MF HW MFT -> Named Pipe stream

#include "amf1_protocol.h"
#include "capture_dxgi.h"
#include "csc_d3d11.h"
#include "encoder_mf.h"
#include "pipe_transport.h"

#include <windows.h>
#include <dxgi1_2.h>
#include <mfapi.h>
#include <wrl/client.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>

using Microsoft::WRL::ComPtr;

namespace {

std::mutex g_stdoutMutex;

void emitJsonLine(const std::string& json) {
  std::lock_guard<std::mutex> lock(g_stdoutMutex);
  std::cout << json << "\n" << std::flush;
}

std::string extractJsonString(const std::string& json, const std::string& key, const std::string& fallback = "") {
  const std::string needle = "\"" + key + "\"";
  size_t pos = json.find(needle);
  if (pos == std::string::npos) return fallback;
  pos = json.find(':', pos + needle.size());
  if (pos == std::string::npos) return fallback;
  size_t q1 = json.find('"', pos + 1);
  if (q1 == std::string::npos) return fallback;
  std::string out;
  out.reserve(64);
  for (size_t i = q1 + 1; i < json.size(); ++i) {
    char c = json[i];
    if (c == '\\' && i + 1 < json.size()) {
      char next = json[++i];
      if (next == '\\' || next == '"' || next == '/') {
        out.push_back(next);
      } else if (next == 'n') {
        out.push_back('\n');
      } else if (next == 'r') {
        out.push_back('\r');
      } else if (next == 't') {
        out.push_back('\t');
      } else {
        out.push_back(next);
      }
      continue;
    }
    if (c == '"') {
      return out;
    }
    out.push_back(c);
  }
  return fallback;
}

int extractJsonInt(const std::string& json, const std::string& key, int fallback) {
  const std::string needle = "\"" + key + "\"";
  size_t pos = json.find(needle);
  if (pos == std::string::npos) return fallback;
  pos = json.find(':', pos + needle.size());
  if (pos == std::string::npos) return fallback;
  ++pos;
  while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t')) ++pos;
  if (pos >= json.size()) return fallback;
  char* endPtr = nullptr;
  long val = std::strtol(json.c_str() + pos, &endPtr, 10);
  if (endPtr == json.c_str() + pos) return fallback;
  return static_cast<int>(val);
}

struct ProbeResult {
  bool supported = false;
  std::string vendor = "unknown";
  bool dxgiAvailable = false;
  bool nvencDllLoaded = false;
  bool hevc444 = false;
  bool hevc10 = false;
  bool hevc420 = false;
  bool av1444 = false;
  bool av1420 = false;
  bool h264444 = false;
  bool h264420 = false;
  int maxFps = 60;
};

ProbeResult runHardwareProbe() {
  ProbeResult res;
  HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  HRESULT mfHr = MFStartup(MF_VERSION, MFSTARTUP_LITE);

  ComPtr<IDXGIFactory1> factory;
  if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) {
    for (UINT idx = 0;; ++idx) {
      ComPtr<IDXGIAdapter1> adapter;
      if (factory->EnumAdapters1(idx, &adapter) == DXGI_ERROR_NOT_FOUND) break;
      DXGI_ADAPTER_DESC1 desc{};
      if (FAILED(adapter->GetDesc1(&desc))) continue;
      if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
      if (desc.VendorId == 0x10DE) {
        res.vendor = "nvidia";
        res.dxgiAvailable = true;
        break;
      } else if (desc.VendorId == 0x1002 && res.vendor == "unknown") {
        res.vendor = "amd";
        res.dxgiAvailable = true;
      } else if (desc.VendorId == 0x8086 && res.vendor == "unknown") {
        res.vendor = "intel";
        res.dxgiAvailable = true;
      }
    }
  }

  HMODULE nvMod = LoadLibraryW(L"nvEncodeAPI64.dll");
  if (nvMod) {
    res.nvencDllLoaded = GetProcAddress(nvMod, "NvEncodeAPICreateInstance") != nullptr;
    FreeLibrary(nvMod);
  }

  if (SUCCEEDED(mfHr)) {
    res.h264420 = airdesk::MfHardwareEncoder::hasHardwareEncoder(MFVideoFormat_H264);
    res.hevc420 = airdesk::MfHardwareEncoder::hasHardwareEncoder(MFVideoFormat_HEVC);
    res.av1420 = airdesk::MfHardwareEncoder::hasHardwareEncoder(MFVideoFormat_AV1);
  }

  // Honest capability reporting: current active encoder tier is MF Hardware MFT (NV12 4:2:0).
  // Do NOT advertise 4:4:4 until direct NVENC YUV444 encoder session is active.
  res.hevc444 = false;
  res.hevc10 = false;
  res.av1444 = false;
  res.h264444 = false;

  if (res.dxgiAvailable && (res.hevc420 || res.h264420 || res.av1420)) {
    res.supported = true;
    res.maxFps = 120;
  }

  if (SUCCEEDED(mfHr)) MFShutdown();
  if (SUCCEEDED(comHr)) CoUninitialize();
  return res;
}

int runSelfTest() {
  uint8_t hdr[airdesk::kAmf1HeaderBytes]{};
  bool ok = airdesk::packAmf1Header(
      hdr,
      static_cast<uint8_t>(airdesk::kFlagKeyframe | airdesk::kFlagHasConfig | (1 << 5)),
      42,
      0,
      1,
      123456789ULL,
      2560,
      1440);
  if (!ok || hdr[0] != 0x41 || hdr[1] != 0x4D || hdr[2] != 0x01) {
    emitJsonLine("{\"ok\":false,\"error\":\"amf1_header_pack_failed\"}");
    return 1;
  }
  std::string shaderErr;
  if (!airdesk::D3D11ColorConverter::selfTestCompile(shaderErr)) {
    emitJsonLine("{\"ok\":false,\"error\":\"hlsl_shader_compile_failed\"}");
    return 1;
  }
  emitJsonLine("{\"ok\":true,\"selfTest\":\"passed\",\"headerBytes\":24,\"maxFrameBytes\":8388608,\"hlslCompiled\":true}");
  return 0;
}

void attachOrphanProtection(DWORD parentPid) {
  if (parentPid == 0) return;
  HANDLE hParent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
  if (!hParent) return;
  std::thread([hParent]() {
    WaitForSingleObject(hParent, INFINITE);
    CloseHandle(hParent);
    ExitProcess(0);
  }).detach();
}

struct SessionParams {
  std::string codec = "hevc";
  uint32_t fps = 60;
  uint32_t bitrateKbps = 40000;
  uint32_t targetWidth = 0;
  uint32_t targetHeight = 0;
  bool cursorComposite = true;
  bool wanMode = false;
  airdesk::DisplayBounds bounds{};
};

void runEncodeLoop(
    std::atomic<bool>& running,
    std::atomic<bool>& idrRequested,
    std::atomic<uint32_t>& pendingBitrateKbps,
    std::atomic<int>& pendingCursorComposite,
    std::atomic<uint64_t>& pendingTargetSize,
    std::atomic<int>& pendingWanMode,
    const SessionParams& params,
    airdesk::PipeTransport& pipe) {
  HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  HRESULT mfHr = MFStartup(MF_VERSION, MFSTARTUP_LITE);
  if (FAILED(mfHr)) {
    emitJsonLine("{\"event\":\"error\",\"reason\":\"mf_startup_failed\"}");
    if (SUCCEEDED(comHr)) CoUninitialize();
    return;
  }

  {
  airdesk::DxgiCapture capture;
  airdesk::D3D11ColorConverter csc;
  airdesk::MfHardwareEncoder encoder;

  std::string err;
  capture.setCursorCompositeEnabled(params.cursorComposite);
  bool pipelineReady = capture.init(params.bounds, err);
  if (!pipelineReady) {
    emitJsonLine("{\"event\":\"error\",\"reason\":\"" + err + "\"}");
  }

  uint32_t activeTargetW = params.targetWidth;
  uint32_t activeTargetH = params.targetHeight;
  bool activeWanMode = params.wanMode;
  uint32_t activeBitrateKbps = params.bitrateKbps;

  auto initPipeline = [&]() -> bool {
    const uint32_t srcW = capture.width() & ~1u;
    const uint32_t srcH = capture.height() & ~1u;
    const uint32_t outW = (activeTargetW >= 64 && activeTargetW <= srcW) ? (activeTargetW & ~1u) : srcW;
    const uint32_t outH = (activeTargetH >= 64 && activeTargetH <= srcH) ? (activeTargetH & ~1u) : srcH;
    if (!csc.init(
            capture.device(),
            capture.context(),
            srcW,
            srcH,
            outW,
            outH,
            err,
            static_cast<DXGI_FORMAT>(capture.desktopFormat()))) {
      emitJsonLine("{\"event\":\"error\",\"reason\":\"" + err + "\"}");
      return false;
    }
    airdesk::MfEncoderConfig encCfg;
    encCfg.codec = params.codec;
    encCfg.width = csc.width();
    encCfg.height = csc.height();
    encCfg.fps = params.fps;
    encCfg.bitrateKbps = activeBitrateKbps;
    encCfg.wanMode = activeWanMode;
    if (!encoder.init(capture.device(), encCfg, err)) {
      emitJsonLine("{\"event\":\"error\",\"reason\":\"" + err + "\"}");
      return false;
    }
    return true;
  };

  if (pipelineReady) {
    pipelineReady = initPipeline();
  }

  const uint32_t targetFps = params.fps >= 30 && params.fps <= 240 ? params.fps : 60;
  const uint64_t frameIntervalUs = 1000000ULL / targetFps;
  uint8_t codecIdBits = pipelineReady
      ? static_cast<uint8_t>((airdesk::codecNameToId(encoder.activeCodec()) & 0x07) << 5)
      : 0;

  HANDLE hTimer = pipelineReady
      ? CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS)
      : nullptr;
  uint32_t frameId = 0;
  uint32_t framesInSec = 0;
  uint64_t bytesInSec = 0;
  uint32_t capOkInSec = 0;
  uint32_t cscOkInSec = 0;
  uint32_t cscFailInSec = 0;
  uint32_t encCallsInSec = 0;
  uint32_t idrAutoInSec = 0;
  uint32_t idrForcedInSec = 0;
  uint32_t maxIdrBytesInSec = 0;
  uint64_t deltaBytesInSec = 0;
  uint32_t deltaFramesInSec = 0;
  uint32_t bitrateUpdatesInSec = 0;
  uint32_t reinitCountInSec = 0;
  double encMsSumInSec = 0.0;
  double maxEncMsInSec = 0.0;
  uint32_t encMsCountInSec = 0;
  uint32_t drainTimeoutsInSec = 0;
  uint32_t consecutiveFailStreak = 0;
  bool runtimeReinitAttempted = false;
  bool inSecureDesktop = false;
  bool pendingIdrFlush = true;
  bool forcedIdrPendingForStats = true;
  uint32_t staticBoostFramesLeft = 0;
  bool staticRefreshArmed = false;
  bool inDesktopMotion = false;
  auto startClock = std::chrono::steady_clock::now();
  auto lastStatsAt = startClock;
  auto lastEncodedAt = startClock;
  auto desktopMotionStartAt = startClock;
  auto lastDesktopMotionAt = startClock;
  auto lastStaticRefreshAt = startClock - std::chrono::seconds(10);

  while (pipelineReady && running.load()) {
    const auto loopStart = std::chrono::steady_clock::now();

    bool cursorCompToggled = false;
    const int nextCursorComp = pendingCursorComposite.exchange(-1);
    if (nextCursorComp == 0 || nextCursorComp == 1) {
      const bool nextEnabled = (nextCursorComp == 1);
      if (nextEnabled != capture.cursorCompositeEnabled()) {
        capture.setCursorCompositeEnabled(nextEnabled);
        cursorCompToggled = true;
      }
    }

    const uint32_t nextBr = pendingBitrateKbps.exchange(0);
    if (nextBr > 0) {
      activeBitrateKbps = nextBr;
      if (encoder.updateBitrateKbps(nextBr)) {
        ++bitrateUpdatesInSec;
      }
    }

    bool needPipelineReinit = false;
    const uint64_t packedTarget = pendingTargetSize.exchange(0);
    const uint32_t reqW = static_cast<uint32_t>(packedTarget >> 32);
    const uint32_t reqH = static_cast<uint32_t>(packedTarget & 0xFFFFFFFFu);
    if (reqW >= 64 && reqH >= 64) {
      const uint32_t srcW = capture.width() & ~1u;
      const uint32_t srcH = capture.height() & ~1u;
      const uint32_t clampedW = (reqW <= srcW ? reqW : srcW) & ~1u;
      const uint32_t clampedH = (reqH <= srcH ? reqH : srcH) & ~1u;
      activeTargetW = clampedW;
      activeTargetH = clampedH;
      if (clampedW != csc.width() || clampedH != csc.height()) {
        needPipelineReinit = true;
      }
    }
    const int reqWan = pendingWanMode.exchange(-1);
    if (reqWan == 0 || reqWan == 1) {
      const bool nextWan = (reqWan == 1);
      if (nextWan != activeWanMode) {
        activeWanMode = nextWan;
        needPipelineReinit = true;
      }
    }
    if (needPipelineReinit) {
      if (!initPipeline()) break;
      ++reinitCountInSec;
      codecIdBits = static_cast<uint8_t>((airdesk::codecNameToId(encoder.activeCodec()) & 0x07) << 5);
      encoder.requestIdr();
      pendingIdrFlush = true;
      forcedIdrPendingForStats = true;
    }

    if (idrRequested.exchange(false)) {
      encoder.requestIdr();
      pendingIdrFlush = true;
      forcedIdrPendingForStats = true;
    }

    // Keep short acquireFrame timeout (16ms) even when idle so any 1-pixel desktop change
    // wakes DXGI immediately with zero wakeup latency, while skipping redundant re-encodes.
    const uint32_t acqTimeout = inSecureDesktop ? 250 : (capture.hasValidFrame() ? 16 : 50);
    const auto status = capture.acquireFrame(acqTimeout);
    if (status == airdesk::CaptureStatus::Ok) {
      ++capOkInSec;
      // B3: Ignore pure cursor-only wakeups so moving the mouse on a static desktop never arms a 70KB full IDR.
      if (capture.lastFrameHadDesktopUpdate()) {
        const auto motionNow = std::chrono::steady_clock::now();
        if (!inDesktopMotion ||
            std::chrono::duration_cast<std::chrono::milliseconds>(motionNow - lastDesktopMotionAt).count() > 250) {
          inDesktopMotion = true;
          desktopMotionStartAt = motionNow;
        }
        lastDesktopMotionAt = motionNow;
        staticBoostFramesLeft = 3;
        if (std::chrono::duration_cast<std::chrono::milliseconds>(motionNow - desktopMotionStartAt).count() >= 500) {
          staticRefreshArmed = true;
        }
      }
    }
    if (status == airdesk::CaptureStatus::SecureDesktop) {
      if (!inSecureDesktop) {
        inSecureDesktop = true;
        emitJsonLine("{\"event\":\"paused_secure_desktop\"}");
      }
      Sleep(200);
      continue;
    }
    if (inSecureDesktop) {
      inSecureDesktop = false;
      emitJsonLine("{\"event\":\"resumed_secure_desktop\"}");
      encoder.requestIdr();
      pendingIdrFlush = true;
      forcedIdrPendingForStats = true;
    }
    if (status == airdesk::CaptureStatus::FatalError) {
      emitJsonLine("{\"event\":\"error\",\"reason\":\"dxgi_capture_fatal\"}");
      break;
    }
    if (status == airdesk::CaptureStatus::Reconfigured) {
      if (activeTargetW >= 64 && activeTargetH >= 64) {
        // Preserve aspect ratio if host display changed aspect ratio (e.g. 16:10 -> 16:9)
        const uint32_t newSrcW = capture.width() & ~1u;
        const uint32_t newSrcH = capture.height() & ~1u;
        const uint32_t maxEdge = activeTargetW >= activeTargetH ? activeTargetW : activeTargetH;
        const uint32_t srcMaxEdge = newSrcW >= newSrcH ? newSrcW : newSrcH;
        if (srcMaxEdge <= maxEdge) {
          activeTargetW = newSrcW;
          activeTargetH = newSrcH;
        } else if (newSrcW >= newSrcH) {
          activeTargetW = maxEdge & ~1u;
          activeTargetH = static_cast<uint32_t>(
              (static_cast<uint64_t>(newSrcH) * activeTargetW + newSrcW / 2) / newSrcW) & ~1u;
        } else {
          activeTargetH = maxEdge & ~1u;
          activeTargetW = static_cast<uint32_t>(
              (static_cast<uint64_t>(newSrcW) * activeTargetH + newSrcH / 2) / newSrcH) & ~1u;
        }
      }
      if (!initPipeline()) break;
      ++reinitCountInSec;
      codecIdBits = static_cast<uint8_t>((airdesk::codecNameToId(encoder.activeCodec()) & 0x07) << 5);
      encoder.requestIdr();
      pendingIdrFlush = true;
      forcedIdrPendingForStats = true;
    }

    if (cursorCompToggled && status == airdesk::CaptureStatus::Timeout) {
      capture.refreshStagingCursor();
    }

    const auto preEncodeNow = std::chrono::steady_clock::now();
    // B3: Controlled one-shot static clarity refresh only on LAN (!activeWanMode) after sustained real desktop motion (>= 500ms),
    // with >= 4s cooldown and >= 2000 kbps budget; WAN relies on lightweight 3-frame staticBoostFramesLeft delta sharpening instead of 100KB full IDRs.
    if (!activeWanMode && status == airdesk::CaptureStatus::Timeout && staticRefreshArmed && frameId > 0) {
      const auto idleAfterMotionMs =
          std::chrono::duration_cast<std::chrono::milliseconds>(preEncodeNow - lastDesktopMotionAt).count();
      const auto sinceLastRefreshMs =
          std::chrono::duration_cast<std::chrono::milliseconds>(preEncodeNow - lastStaticRefreshAt).count();
      if (idleAfterMotionMs >= 400 && activeBitrateKbps >= 2000 && sinceLastRefreshMs >= 4000) {
        staticRefreshArmed = false;
        inDesktopMotion = false;
        lastStaticRefreshAt = preEncodeNow;
        encoder.requestIdr();
        pendingIdrFlush = true;
        forcedIdrPendingForStats = true;
      } else if (idleAfterMotionMs >= 1000) {
        // Expire stale armed flag so a skipped refresh never fires unexpectedly on a long-static desktop.
        staticRefreshArmed = false;
        inDesktopMotion = false;
      }
    } else if (activeWanMode && staticRefreshArmed) {
      staticRefreshArmed = false;
      inDesktopMotion = false;
    }
    const int64_t rawIdleUs =
        std::chrono::duration_cast<std::chrono::microseconds>(preEncodeNow - lastEncodedAt).count();
    const uint64_t idleSinceEncodeUs = rawIdleUs > 0 ? static_cast<uint64_t>(rawIdleUs) : 0ULL;
    const auto idleSinceEncodeMs = idleSinceEncodeUs / 1000ULL;
    const bool skipIdleReencode =
        (status == airdesk::CaptureStatus::Timeout) &&
        (frameId > 0) &&
        !pendingIdrFlush &&
        !cursorCompToggled &&
        (idleSinceEncodeMs < 200);

    if (!skipIdleReencode && capture.hasValidFrame() && capture.currentBgraTexture()) {
      if (csc.convertBgraToNv12(capture.currentBgraTexture(), capture.currentTextureGen())) {
        ++cscOkInSec;
        const auto now = std::chrono::steady_clock::now();
        lastEncodedAt = now;
        const uint64_t ptsUs = static_cast<uint64_t>(
            std::chrono::duration_cast<std::chrono::microseconds>(now - startClock).count());
        uint64_t sampleDurationUs = frameIntervalUs;
        if (status == airdesk::CaptureStatus::Timeout && staticBoostFramesLeft > 0) {
          // Static-frame clarity boost: grant up to 4x single-frame CBR budget (~66.7ms) for
          // the first 3 idle frames after motion stops so text snaps crisp without bufferbloat.
          const uint64_t cappedIdleUs = idleSinceEncodeUs > 66667ULL ? 66667ULL : idleSinceEncodeUs;
          if (cappedIdleUs > sampleDurationUs) {
            sampleDurationUs = cappedIdleUs;
          }
          --staticBoostFramesLeft;
        }
        std::vector<airdesk::EncodedPacket> pkts;
        bool pipeFailed = false;
        ++encCallsInSec;
        const bool encodedOk = encoder.encodeNv12Texture(csc.nv12Texture(), ptsUs, sampleDurationUs, pkts);
        const double encMs = encoder.lastEncodeMs();
        encMsSumInSec += encMs;
        if (encMs > maxEncMsInSec) {
          maxEncMsInSec = encMs;
        }
        ++encMsCountInSec;
        if (encoder.lastDrainTimedOut()) {
          ++drainTimeoutsInSec;
        }
        if (encodedOk) {
          for (const auto& pkt : pkts) {
            if (pkt.data.empty()) continue;
            ++frameId;
            uint8_t flags = codecIdBits;
            if (pkt.keyframe) {
              flags |= static_cast<uint8_t>(airdesk::kFlagKeyframe | airdesk::kFlagHasConfig);
            }
            uint8_t hdr[airdesk::kAmf1HeaderBytes]{};
            airdesk::packAmf1Header(
                hdr,
                flags,
                frameId,
                0,
                1,
                pkt.ptsUs,
                static_cast<uint16_t>(csc.width()),
                static_cast<uint16_t>(csc.height()));
            if (!pipe.writeFrame(hdr, pkt.data.data(), pkt.data.size())) {
              emitJsonLine("{\"event\":\"error\",\"reason\":\"pipe_write_failed\"}");
              pipeFailed = true;
              break;
            }
            if (pkt.keyframe) {
              pendingIdrFlush = false;
              // Any emitted IDR (PLI, reinit, or static refresh) already refreshes the frame; disarm stale static refresh.
              staticRefreshArmed = false;
              inDesktopMotion = false;
              lastStaticRefreshAt = now;
              if (forcedIdrPendingForStats) {
                ++idrForcedInSec;
                forcedIdrPendingForStats = false;
              } else {
                ++idrAutoInSec;
              }
              const uint32_t pktBytes = static_cast<uint32_t>(pkt.data.size());
              if (pktBytes > maxIdrBytesInSec) {
                maxIdrBytesInSec = pktBytes;
              }
            } else {
              deltaBytesInSec += pkt.data.size();
              ++deltaFramesInSec;
            }
            ++framesInSec;
            bytesInSec += pkt.data.size();
            consecutiveFailStreak = 0;
            runtimeReinitAttempted = false;
          }
        } else if (!encoder.lastError().empty()) {
          // B1-1: Track runtime encode failures globally (not just frameId==0); try 1 full reinit before falling back.
          if (++consecutiveFailStreak >= 30) {
            if (!runtimeReinitAttempted) {
              runtimeReinitAttempted = true;
              consecutiveFailStreak = 0;
              if (initPipeline()) {
                ++reinitCountInSec;
                codecIdBits = static_cast<uint8_t>((airdesk::codecNameToId(encoder.activeCodec()) & 0x07) << 5);
                encoder.requestIdr();
                pendingIdrFlush = true;
                forcedIdrPendingForStats = true;
              } else {
                emitJsonLine("{\"event\":\"error\",\"reason\":\"runtime_encode_failed:" + encoder.lastError() + "\"}");
                break;
              }
            } else {
              emitJsonLine("{\"event\":\"error\",\"reason\":\"runtime_encode_failed:" + encoder.lastError() + "\"}");
              break;
            }
          }
        }
        if (pipeFailed) break;
      } else {
        ++cscFailInSec;
        if (++consecutiveFailStreak >= 30) {
          emitJsonLine("{\"event\":\"error\",\"reason\":\"runtime_encode_failed:csc_convert_failed\"}");
          break;
        }
      }
    }

    const auto now = std::chrono::steady_clock::now();
    const auto statsElapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastStatsAt).count();
    if (statsElapsedMs >= 1000) {
      const double kbps = (static_cast<double>(bytesInSec) * 8.0) / static_cast<double>(statsElapsedMs);
      const uint32_t avgDeltaBytes =
          deltaFramesInSec > 0 ? static_cast<uint32_t>(deltaBytesInSec / deltaFramesInSec) : 0u;
      const double avgEncMs = encMsCountInSec > 0 ? (encMsSumInSec / static_cast<double>(encMsCountInSec)) : 0.0;
      char avgEncMsBuf[32];
      char maxEncMsBuf[32];
      std::snprintf(avgEncMsBuf, sizeof(avgEncMsBuf), "%.1f", avgEncMs);
      std::snprintf(maxEncMsBuf, sizeof(maxEncMsBuf), "%.1f", maxEncMsInSec);
      std::ostringstream oss;
      oss << "{\"event\":\"stats\",\"fps\":" << framesInSec
          << ",\"kbps\":" << static_cast<uint32_t>(kbps)
          << ",\"width\":" << csc.width()
          << ",\"height\":" << csc.height()
          << ",\"srcW\":" << csc.inputWidth()
          << ",\"srcH\":" << csc.inputHeight()
          << ",\"wanMode\":" << (activeWanMode ? "true" : "false")
          << ",\"codec\":\"" << encoder.activeCodec() << "\""
          << ",\"capOk\":" << capOkInSec
          << ",\"cscOk\":" << cscOkInSec
          << ",\"cscFail\":" << cscFailInSec
          << ",\"encCalls\":" << encCallsInSec
          << ",\"avgEncMs\":" << avgEncMsBuf
          << ",\"maxEncMs\":" << maxEncMsBuf
          << ",\"drainTimeouts\":" << drainTimeoutsInSec
          << ",\"idrAuto\":" << idrAutoInSec
          << ",\"idrForced\":" << idrForcedInSec
          << ",\"maxIdrBytes\":" << maxIdrBytesInSec
          << ",\"avgDeltaBytes\":" << avgDeltaBytes
          << ",\"bitrateUpdates\":" << bitrateUpdatesInSec
          << ",\"reinitCount\":" << reinitCountInSec
          << ",\"async\":" << (encoder.isAsync() ? "true" : "false")
          << ",\"d3dMgr\":" << (encoder.usingD3dManager() ? "true" : "false")
          << ",\"cursorFmtSkip\":" << (capture.cursorFormatUnsupported() ? "true" : "false")
          << ",\"cursorComp\":" << (capture.cursorCompositeEnabled() ? "true" : "false")
          << ",\"dxgiFmt\":" << capture.desktopFormat()
          << ",\"lastErr\":\"" << encoder.lastError() << "\"}";
      emitJsonLine(oss.str());
      framesInSec = 0;
      bytesInSec = 0;
      capOkInSec = 0;
      cscOkInSec = 0;
      cscFailInSec = 0;
      encCallsInSec = 0;
      idrAutoInSec = 0;
      idrForcedInSec = 0;
      maxIdrBytesInSec = 0;
      deltaBytesInSec = 0;
      deltaFramesInSec = 0;
      bitrateUpdatesInSec = 0;
      reinitCountInSec = 0;
      encMsSumInSec = 0.0;
      maxEncMsInSec = 0.0;
      encMsCountInSec = 0;
      drainTimeoutsInSec = 0;
      lastStatsAt = now;
    }

    const auto elapsedUs = static_cast<uint64_t>(
        std::chrono::duration_cast<std::chrono::microseconds>(now - loopStart).count());
    if (elapsedUs < frameIntervalUs) {
      const uint64_t remainUs = frameIntervalUs - elapsedUs;
      if (hTimer) {
        LARGE_INTEGER due{};
        due.QuadPart = -static_cast<LONGLONG>(remainUs * 10);
        SetWaitableTimer(hTimer, &due, 0, nullptr, nullptr, FALSE);
        WaitForSingleObject(hTimer, 50);
      } else {
        Sleep(static_cast<DWORD>(remainUs / 1000));
      }
    }
  }

  if (hTimer) CloseHandle(hTimer);
  encoder.shutdown();
  csc.shutdown();
  capture.shutdown();
  }
  MFShutdown();
  if (SUCCEEDED(comHr)) CoUninitialize();
}

} // namespace

int main(int argc, char** argv) {
  // Declare Per-Monitor DPI awareness so GDI BitBlt fallback uses physical pixel
  // coordinates matching DXGI DesktopCoordinates on scaled displays (125%/150%/200%).
  if (HMODULE user32 = GetModuleHandleW(L"user32.dll")) {
    using SetDpiCtxFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
    auto setDpiCtx = reinterpret_cast<SetDpiCtxFn>(
        GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
    if (!setDpiCtx || !setDpiCtx(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      SetProcessDPIAware();
    }
  } else {
    SetProcessDPIAware();
  }

  std::string mode;
  std::string pipeName;
  std::string secretHex;
  DWORD parentPid = 0;

  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    if (arg == "--self-test") {
      mode = "self-test";
    } else if (arg == "--probe") {
      mode = "probe";
    } else if (arg == "--pipe" && i + 1 < argc) {
      pipeName = argv[++i];
    } else if (arg == "--secret" && i + 1 < argc) {
      secretHex = argv[++i];
    } else if (arg == "--parent-pid" && i + 1 < argc) {
      parentPid = static_cast<DWORD>(std::strtoul(argv[++i], nullptr, 10));
    }
  }

  if (mode == "self-test") {
    return runSelfTest();
  }

  if (mode == "probe") {
    ProbeResult p = runHardwareProbe();
    std::ostringstream oss;
    oss << "{"
        << "\"supported\":" << (p.supported ? "true" : "false") << ","
        << "\"vendor\":\"" << p.vendor << "\","
        << "\"captureApis\":[" << (p.dxgiAvailable ? "\"dxgi_dd\"" : "") << "],"
        << "\"hevc444\":" << (p.hevc444 ? "true" : "false") << ","
        << "\"hevc10\":" << (p.hevc10 ? "true" : "false") << ","
        << "\"hevc420\":" << (p.hevc420 ? "true" : "false") << ","
        << "\"av1444\":" << (p.av1444 ? "true" : "false") << ","
        << "\"av1420\":" << (p.av1420 ? "true" : "false") << ","
        << "\"h264444\":" << (p.h264444 ? "true" : "false") << ","
        << "\"h264420\":" << (p.h264420 ? "true" : "false") << ","
        << "\"maxFps\":" << p.maxFps << ","
        << "\"minBitrateKbps\":500"
        << "}";
    emitJsonLine(oss.str());
    return 0;
  }

  attachOrphanProtection(parentPid);

  airdesk::PipeTransport pipe;
  if (!pipeName.empty() && !secretHex.empty()) {
    std::string err;
    if (!pipe.connectAndAuthenticate(pipeName, secretHex, err)) {
      emitJsonLine("{\"event\":\"error\",\"reason\":\"" + err + "\"}");
      return 3;
    }
  }

  emitJsonLine("{\"event\":\"ready\"}");

  std::atomic<bool> workerRunning{ false };
  std::atomic<bool> idrRequested{ false };
  std::atomic<uint32_t> pendingBitrateKbps{ 0 };
  std::atomic<int> pendingCursorComposite{ -1 };
  std::atomic<uint64_t> pendingTargetSize{ 0 };
  std::atomic<int> pendingWanMode{ -1 };
  std::thread workerThread;

  auto stopWorker = [&]() {
    workerRunning.store(false);
    if (workerThread.joinable()) {
      workerThread.join();
    }
  };

  std::string line;
  while (std::getline(std::cin, line)) {
    const std::string cmd = extractJsonString(line, "cmd", "");
    if (cmd == "stop" || line.find("\"stop\"") != std::string::npos) {
      break;
    } else if (cmd == "auth") {
      // B6-4: Accept pipe secret over private stdin rather than process command line.
      // Prefer unescaped CLI --pipe path when present to eliminate JSON escaping edge cases.
      const std::string authPipe = !pipeName.empty() ? pipeName : extractJsonString(line, "pipe", "");
      const std::string authSecret = extractJsonString(line, "secret", "");
      if (!authPipe.empty() && !authSecret.empty()) {
        std::string err;
        if (!pipe.connectAndAuthenticate(authPipe, authSecret, err)) {
          emitJsonLine("{\"event\":\"error\",\"reason\":\"" + err + "\"}");
          return 3;
        }
      }
      continue;
    } else if (cmd == "start") {
      stopWorker();
      SessionParams sp;
      sp.codec = extractJsonString(line, "codec", "hevc");
      sp.fps = static_cast<uint32_t>(extractJsonInt(line, "fps", 60));
      sp.bitrateKbps = static_cast<uint32_t>(extractJsonInt(line, "bitrateKbps", 40000));
      const int tw = extractJsonInt(line, "targetWidth", 0);
      const int th = extractJsonInt(line, "targetHeight", 0);
      if (tw >= 64 && th >= 64) {
        sp.targetWidth = static_cast<uint32_t>(tw);
        sp.targetHeight = static_cast<uint32_t>(th);
      }
      if (line.find("\"cursorComposite\":false") != std::string::npos) {
        sp.cursorComposite = false;
      }
      if (line.find("\"wanMode\":true") != std::string::npos) {
        sp.wanMode = true;
      }
      const size_t dbPos = line.find("\"displayBounds\"");
      if (dbPos != std::string::npos) {
        const size_t braceStart = line.find('{', dbPos);
        const size_t braceEnd = braceStart != std::string::npos ? line.find('}', braceStart) : std::string::npos;
        if (braceStart != std::string::npos && braceEnd != std::string::npos && braceEnd > braceStart) {
          const std::string sub = line.substr(braceStart, braceEnd - braceStart + 1);
          sp.bounds.x = extractJsonInt(sub, "x", 0);
          sp.bounds.y = extractJsonInt(sub, "y", 0);
          sp.bounds.width = extractJsonInt(sub, "width", 0);
          sp.bounds.height = extractJsonInt(sub, "height", 0);
          sp.bounds.hasBounds = (sp.bounds.width > 0 && sp.bounds.height > 0);
        }
      }
      workerRunning.store(true);
      idrRequested.store(true);
      pendingCursorComposite.store(-1);
      pendingTargetSize.store(0);
      pendingWanMode.store(-1);
      workerThread = std::thread(
          runEncodeLoop,
          std::ref(workerRunning),
          std::ref(idrRequested),
          std::ref(pendingBitrateKbps),
          std::ref(pendingCursorComposite),
          std::ref(pendingTargetSize),
          std::ref(pendingWanMode),
          sp,
          std::ref(pipe));
    } else if (cmd == "request_idr" || line.find("\"request_idr\"") != std::string::npos) {
      idrRequested.store(true);
      emitJsonLine("{\"event\":\"idr_queued\"}");
    } else if (cmd == "reconfigure" || line.find("\"reconfigure\"") != std::string::npos) {
      const int br = extractJsonInt(line, "bitrateKbps", 0);
      if (br > 0) pendingBitrateKbps.store(static_cast<uint32_t>(br));
      const int tw = extractJsonInt(line, "targetWidth", extractJsonInt(line, "width", 0));
      const int th = extractJsonInt(line, "targetHeight", extractJsonInt(line, "height", 0));
      if (tw >= 64 && th >= 64) {
        const uint64_t packed =
            (static_cast<uint64_t>(static_cast<uint32_t>(tw)) << 32) |
            static_cast<uint64_t>(static_cast<uint32_t>(th));
        pendingTargetSize.store(packed);
      }
      if (line.find("\"wanMode\":false") != std::string::npos) {
        pendingWanMode.store(0);
      } else if (line.find("\"wanMode\":true") != std::string::npos) {
        pendingWanMode.store(1);
      }
      if (line.find("\"cursorComposite\":false") != std::string::npos) {
        pendingCursorComposite.store(0);
      } else if (line.find("\"cursorComposite\":true") != std::string::npos) {
        pendingCursorComposite.store(1);
      }
      emitJsonLine("{\"event\":\"reconfigured\"}");
    }
  }

  stopWorker();
  pipe.close();
  return 0;
}
