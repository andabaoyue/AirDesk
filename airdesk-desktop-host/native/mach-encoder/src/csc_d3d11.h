#pragma once

#include <d3d11.h>
#include <wrl/client.h>

#include <cstdint>
#include <string>

namespace airdesk {

// Hardware-accelerated RGB/BGRA/HDR -> NV12 color converter + single-pass GPU scaler
// using D3D11 VideoProcessorBlt (100% compatible with NVIDIA/AMD/Intel drivers).
class D3D11ColorConverter {
 public:
  D3D11ColorConverter() = default;
  ~D3D11ColorConverter() { shutdown(); }

  static bool selfTestCompile(std::string& errOut);

  bool init(
      ID3D11Device* device,
      ID3D11DeviceContext* context,
      uint32_t inWidth,
      uint32_t inHeight,
      uint32_t outWidth,
      uint32_t outHeight,
      std::string& errOut,
      DXGI_FORMAT inputFmt = DXGI_FORMAT_B8G8R8A8_UNORM);

  bool init(ID3D11Device* device, ID3D11DeviceContext* context, uint32_t width, uint32_t height, std::string& errOut) {
    return init(device, context, width, height, width, height, errOut);
  }

  void shutdown();

  bool convertBgraToNv12(ID3D11Texture2D* inputTex, uint64_t textureGen = 0);
  ID3D11Texture2D* nv12Texture() const { return nv12Tex_.Get(); }
  uint32_t inputWidth() const { return inWidth_; }
  uint32_t inputHeight() const { return inHeight_; }
  uint32_t width() const { return width_; }
  uint32_t height() const { return height_; }

 private:
  ID3D11Device* device_ = nullptr;
  ID3D11DeviceContext* context_ = nullptr;
  uint32_t inWidth_ = 0;
  uint32_t inHeight_ = 0;
  uint32_t width_ = 0;
  uint32_t height_ = 0;

  Microsoft::WRL::ComPtr<ID3D11VideoDevice> videoDevice_;
  Microsoft::WRL::ComPtr<ID3D11VideoContext> videoContext_;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessorEnumerator> vpEnum_;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessor> vp_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> nv12Tex_;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessorOutputView> vpOutView_;
  Microsoft::WRL::ComPtr<ID3D11VideoProcessorInputView> cachedInputView_;
  const void* cachedInputTexPtr_ = nullptr;
  uint64_t cachedInputGen_ = 0;
};

} // namespace airdesk
