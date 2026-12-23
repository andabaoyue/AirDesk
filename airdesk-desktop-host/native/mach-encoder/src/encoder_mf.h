#pragma once

#include <windows.h>
#include <d3d11.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <strmif.h>
#include <codecapi.h>
#include <wrl/client.h>

#include <atomic>
#include <cstdint>
#include <string>
#include <vector>

namespace airdesk {

struct EncodedPacket {
  std::vector<uint8_t> data;
  uint64_t ptsUs = 0;
  bool keyframe = false;
};

struct MfEncoderConfig {
  std::string codec = "hevc"; // "hevc" | "h264" | "av1"
  uint32_t width = 1920;
  uint32_t height = 1080;
  uint32_t fps = 60;
  uint32_t bitrateKbps = 40000;
  bool wanMode = false;
};

class MfHardwareEncoder {
 public:
  MfHardwareEncoder() = default;
  ~MfHardwareEncoder() {
    shutdown();
    if (drainTimer_) {
      CloseHandle(drainTimer_);
      drainTimer_ = nullptr;
    }
  }

  static bool hasHardwareEncoder(const GUID& subtype);

  bool init(ID3D11Device* device, const MfEncoderConfig& cfg, std::string& errOut);
  void shutdown();

  bool encodeNv12Texture(
      ID3D11Texture2D* nv12Tex,
      uint64_t ptsUs,
      uint64_t durationUs,
      std::vector<EncodedPacket>& outPackets);

  void requestIdr();
  bool updateBitrateKbps(uint32_t bitrateKbps);
  const std::string& activeCodec() const { return activeCodec_; }
  const std::string& lastError() const { return lastError_; }
  bool isAsync() const { return isAsync_; }
  bool usingD3dManager() const { return useD3dManager_; }
  double lastEncodeMs() const { return lastEncodeMs_; }
  bool lastDrainTimedOut() const { return lastDrainTimedOut_; }

 private:
  bool createInputSample(ID3D11Texture2D* nv12Tex, uint64_t ptsUs, uint64_t durationUs, Microsoft::WRL::ComPtr<IMFSample>& sampleOut);
  bool drainOutputSync(EncodedPacket& outPacket);
  bool processAsyncFrame(IMFSample* inputSample, std::vector<EncodedPacket>& outPackets);
  bool extractSampleBytes(IMFSample* sample, EncodedPacket& outPacket);

  ID3D11Device* device_ = nullptr;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> cpuStagingNv12_;
  Microsoft::WRL::ComPtr<IMFTransform> mft_;
  Microsoft::WRL::ComPtr<ICodecAPI> codecApi_;
  Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> dxgiMgr_;
  Microsoft::WRL::ComPtr<IMFMediaEventGenerator> eventGen_;

  UINT resetToken_ = 0;
  DWORD inStreamId_ = 0;
  DWORD outStreamId_ = 0;
  uint32_t width_ = 0;
  uint32_t height_ = 0;
  bool isAsync_ = false;
  bool useD3dManager_ = false;
  bool providesSamples_ = false;
  bool wanMode_ = false;
  uint32_t lastBitrateKbps_ = 0;
  int pendingNeedInputCount_ = 0;
  uint32_t outBufSize_ = 0;
  HANDLE drainTimer_ = nullptr;
  std::string activeCodec_ = "h264";
  std::string lastError_;
  double lastEncodeMs_ = 0.0;
  bool lastDrainTimedOut_ = false;
  std::atomic<bool> forceIdrPending_{ true };
};

} // namespace airdesk
