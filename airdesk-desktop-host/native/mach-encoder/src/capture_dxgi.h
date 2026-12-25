#pragma once

#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>

#include <cstdint>
#include <string>
#include <vector>

namespace airdesk {

enum class CaptureStatus {
  Ok,
  Timeout,
  SecureDesktop,
  Reconfigured,
  FatalError,
};

struct DisplayBounds {
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
  bool hasBounds = false;
};

class DxgiCapture {
 public:
  DxgiCapture() = default;
  ~DxgiCapture();

  bool init(const DisplayBounds& targetBounds, std::string& errOut);
  void shutdown();

  CaptureStatus acquireFrame(uint32_t timeoutMs);

  ID3D11Device* device() const { return device_.Get(); }
  ID3D11DeviceContext* context() const { return context_.Get(); }
  ID3D11Texture2D* currentBgraTexture() const { return stagingCopy_.Get(); }
  uint64_t currentTextureGen() const { return textureGen_; }
  uint32_t width() const { return width_; }
  uint32_t height() const { return height_; }
  bool hasValidFrame() const { return hasFrame_; }
  bool lastFrameHadDesktopUpdate() const { return lastFrameHadDesktopUpdate_; }
  bool cursorFormatUnsupported() const { return cursorFormatUnsupported_; }
  uint32_t desktopFormat() const { return desktopFormat_; }
  void setCursorCompositeEnabled(bool enabled) { cursorCompositeEnabled_ = enabled; }
  bool cursorCompositeEnabled() const { return cursorCompositeEnabled_; }
  bool refreshStagingCursor();

 private:
  bool recreateDuplication(std::string& errOut);
  bool ensureCopyTexture(uint32_t w, uint32_t h, DXGI_FORMAT fmt);
  bool ensureCursorReadbackTexture(uint32_t w, uint32_t h, DXGI_FORMAT fmt);
  bool seedInitialFrameViaGdi();
  void updatePointerState(const DXGI_OUTDUPL_FRAME_INFO& frameInfo);
  void compositeCursorToStaging();

  DisplayBounds targetBounds_{};
  RECT outputRect_{};
  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
  Microsoft::WRL::ComPtr<IDXGIOutput1> output1_;
  Microsoft::WRL::ComPtr<IDXGIOutputDuplication> duplication_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> desktopCopy_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> stagingCopy_;
  uint64_t textureGen_ = 0;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> cursorReadback_;
  uint32_t cursorReadbackW_ = 0;
  uint32_t cursorReadbackH_ = 0;
  DXGI_FORMAT cursorReadbackFmt_ = DXGI_FORMAT_UNKNOWN;

  bool pointerVisible_ = false;
  int pointerX_ = 0;
  int pointerY_ = 0;
  DXGI_OUTDUPL_POINTER_SHAPE_INFO pointerShapeInfo_{};
  std::vector<uint8_t> pointerShape_;
  std::vector<uint8_t> cursorBlendBuf_;

  uint32_t width_ = 0;
  uint32_t height_ = 0;
  uint32_t consecutiveTimeouts_ = 0;
  bool hasFrame_ = false;
  bool lastFrameHadDesktopUpdate_ = false;
  bool cursorCompositeEnabled_ = true;
  bool cursorFormatUnsupported_ = false;
  uint32_t desktopFormat_ = 0;
};

} // namespace airdesk
