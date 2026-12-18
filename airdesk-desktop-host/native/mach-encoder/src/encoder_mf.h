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
};

class MfHardwareEncoder {
 public:
  MfHardwareEncoder() = default;
  ~MfHardwareEncoder() { shutdown(); }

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

 private:
  bool drainOutputSync(EncodedPacket& outPacket);
  bool processAsyncFrame(IMFSample* inputSample, std::vector<EncodedPacket>& outPackets);
  bool extractSampleBytes(IMFSample* sample, EncodedPacket& outPacket);

  Microsoft::WRL::ComPtr<IMFTransform> mft_;
  Microsoft::WRL::ComPtr<ICodecAPI> codecApi_;
  Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> dxgiMgr_;
  Microsoft::WRL::ComPtr<IMFMediaEventGenerator> eventGen_;

  UINT resetToken_ = 0;
  DWORD inStreamId_ = 0;
  DWORD outStreamId_ = 0;
  bool isAsync_ = false;
  bool providesSamples_ = false;
  int pendingNeedInputCount_ = 0;
  uint32_t outBufSize_ = 0;
  std::string activeCodec_ = "h264";
  std::atomic<bool> forceIdrPending_{ true };
};

} // namespace airdesk
