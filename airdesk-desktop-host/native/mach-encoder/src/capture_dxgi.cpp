#include "capture_dxgi.h"

#include <d3d10.h>
#include <cmath>
#include <limits>

using Microsoft::WRL::ComPtr;

namespace airdesk {

DxgiCapture::~DxgiCapture() {
  shutdown();
}

void DxgiCapture::shutdown() {
  duplication_.Reset();
  stagingCopy_.Reset();
  output1_.Reset();
  context_.Reset();
  device_.Reset();
  width_ = 0;
  height_ = 0;
  consecutiveTimeouts_ = 0;
  outputRect_ = {};
  hasFrame_ = false;
}

bool DxgiCapture::init(const DisplayBounds& targetBounds, std::string& errOut) {
  shutdown();
  targetBounds_ = targetBounds;

  ComPtr<IDXGIFactory1> factory;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) {
    errOut = "dxgi_factory_failed";
    return false;
  }

  ComPtr<IDXGIAdapter1> chosenAdapter;
  ComPtr<IDXGIOutput1> chosenOutput1;
  int64_t bestScore = std::numeric_limits<int64_t>::max();

  for (UINT aIdx = 0;; ++aIdx) {
    ComPtr<IDXGIAdapter1> adapter;
    if (factory->EnumAdapters1(aIdx, &adapter) == DXGI_ERROR_NOT_FOUND) break;
    DXGI_ADAPTER_DESC1 aDesc{};
    if (FAILED(adapter->GetDesc1(&aDesc))) continue;
    if (aDesc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;

    for (UINT oIdx = 0;; ++oIdx) {
      ComPtr<IDXGIOutput> output;
      if (adapter->EnumOutputs(oIdx, &output) == DXGI_ERROR_NOT_FOUND) break;
      DXGI_OUTPUT_DESC oDesc{};
      if (FAILED(output->GetDesc(&oDesc)) || !oDesc.AttachedToDesktop) continue;
      ComPtr<IDXGIOutput1> out1;
      if (FAILED(output.As(&out1))) continue;

      if (!targetBounds.hasBounds) {
        chosenAdapter = adapter;
        chosenOutput1 = out1;
        outputRect_ = oDesc.DesktopCoordinates;
        bestScore = 0;
        break;
      }

      const int ox = oDesc.DesktopCoordinates.left;
      const int oy = oDesc.DesktopCoordinates.top;
      const int ow = oDesc.DesktopCoordinates.right - oDesc.DesktopCoordinates.left;
      const int oh = oDesc.DesktopCoordinates.bottom - oDesc.DesktopCoordinates.top;
      const int64_t score =
          std::abs(ox - targetBounds.x) +
          std::abs(oy - targetBounds.y) +
          std::abs(ow - targetBounds.width) +
          std::abs(oh - targetBounds.height);
      if (score < bestScore) {
        bestScore = score;
        chosenAdapter = adapter;
        chosenOutput1 = out1;
        outputRect_ = oDesc.DesktopCoordinates;
      }
    }
    if (!targetBounds.hasBounds && chosenOutput1) break;
  }

  if (!chosenAdapter || !chosenOutput1) {
    errOut = "dxgi_no_attached_output";
    return false;
  }

  D3D_FEATURE_LEVEL flOut = D3D_FEATURE_LEVEL_11_0;
  const D3D_FEATURE_LEVEL levels[] = {
      D3D_FEATURE_LEVEL_11_1,
      D3D_FEATURE_LEVEL_11_0,
  };
  UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
  HRESULT hr = D3D11CreateDevice(
      chosenAdapter.Get(),
      D3D_DRIVER_TYPE_UNKNOWN,
      nullptr,
      flags,
      levels,
      static_cast<UINT>(sizeof(levels) / sizeof(levels[0])),
      D3D11_SDK_VERSION,
      &device_,
      &flOut,
      &context_);
  if (FAILED(hr)) {
    // Fallback without VIDEO_SUPPORT flag if driver rejects it
    flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    hr = D3D11CreateDevice(
        chosenAdapter.Get(),
        D3D_DRIVER_TYPE_UNKNOWN,
        nullptr,
        flags,
        levels,
        static_cast<UINT>(sizeof(levels) / sizeof(levels[0])),
        D3D11_SDK_VERSION,
        &device_,
        &flOut,
        &context_);
    if (FAILED(hr)) {
      errOut = "d3d11_create_device_failed";
      return false;
    }
  }

  ComPtr<ID3D10Multithread> mt;
  if (SUCCEEDED(device_.As(&mt)) && mt) {
    mt->SetMultithreadProtected(TRUE);
  }

  output1_ = chosenOutput1;
  return recreateDuplication(errOut);
}

bool DxgiCapture::recreateDuplication(std::string& errOut) {
  duplication_.Reset();
  if (!output1_ || !device_) {
    errOut = "dxgi_output_missing";
    return false;
  }
  HRESULT hr = output1_->DuplicateOutput(device_.Get(), &duplication_);
  if (hr == E_ACCESSDENIED) {
    errOut = "secure_desktop";
    return false;
  }
  if (FAILED(hr)) {
    errOut = "dxgi_duplicate_output_failed";
    return false;
  }
  DXGI_OUTDUPL_DESC desc{};
  duplication_->GetDesc(&desc);
  width_ = desc.ModeDesc.Width;
  height_ = desc.ModeDesc.Height;
  consecutiveTimeouts_ = 0;
  hasFrame_ = false;
  return ensureCopyTexture(width_, height_, DXGI_FORMAT_B8G8R8A8_UNORM);
}

bool DxgiCapture::seedInitialFrameViaGdi() {
  if (!context_ || !stagingCopy_ || width_ == 0 || height_ == 0) return false;
  D3D11_TEXTURE2D_DESC td{};
  stagingCopy_->GetDesc(&td);
  if (td.Format != DXGI_FORMAT_B8G8R8A8_UNORM || td.Width != width_ || td.Height != height_) {
    return false;
  }
  HDC screenDc = GetDC(nullptr);
  if (!screenDc) return false;
  HDC memDc = CreateCompatibleDC(screenDc);
  if (!memDc) {
    ReleaseDC(nullptr, screenDc);
    return false;
  }
  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = static_cast<LONG>(width_);
  bmi.bmiHeader.biHeight = -static_cast<LONG>(height_); // top-down BGRA
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  bool ok = false;
  if (dib && bits) {
    HGDIOBJ prev = SelectObject(memDc, dib);
    const int srcX = outputRect_.left;
    const int srcY = outputRect_.top;
    if (BitBlt(memDc, 0, 0, static_cast<int>(width_), static_cast<int>(height_), screenDc, srcX, srcY, SRCCOPY | CAPTUREBLT)) {
      context_->UpdateSubresource(stagingCopy_.Get(), 0, nullptr, bits, width_ * 4, 0);
      hasFrame_ = true;
      ok = true;
    }
    SelectObject(memDc, prev);
  }
  if (dib) DeleteObject(dib);
  DeleteDC(memDc);
  ReleaseDC(nullptr, screenDc);
  return ok;
}

bool DxgiCapture::ensureCopyTexture(uint32_t w, uint32_t h, DXGI_FORMAT fmt) {
  if (w == 0 || h == 0) return false;
  if (stagingCopy_) {
    D3D11_TEXTURE2D_DESC existing{};
    stagingCopy_->GetDesc(&existing);
    if (existing.Width == w && existing.Height == h && existing.Format == fmt) {
      return true;
    }
  }
  stagingCopy_.Reset();
  D3D11_TEXTURE2D_DESC td{};
  td.Width = w;
  td.Height = h;
  td.MipLevels = 1;
  td.ArraySize = 1;
  td.Format = fmt;
  td.SampleDesc.Count = 1;
  td.Usage = D3D11_USAGE_DEFAULT;
  td.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
  return SUCCEEDED(device_->CreateTexture2D(&td, nullptr, &stagingCopy_));
}

CaptureStatus DxgiCapture::acquireFrame(uint32_t timeoutMs) {
  if (!duplication_) {
    std::string err;
    if (!recreateDuplication(err)) {
      return err == "secure_desktop" ? CaptureStatus::SecureDesktop : CaptureStatus::FatalError;
    }
    return CaptureStatus::Reconfigured;
  }

  DXGI_OUTDUPL_FRAME_INFO frameInfo{};
  ComPtr<IDXGIResource> desktopRes;
  HRESULT hr = duplication_->AcquireNextFrame(timeoutMs, &frameInfo, &desktopRes);
  if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
    if (!hasFrame_ && ++consecutiveTimeouts_ >= 3) {
      consecutiveTimeouts_ = 0;
      if (seedInitialFrameViaGdi()) {
        return CaptureStatus::Ok;
      }
    }
    return CaptureStatus::Timeout;
  }
  consecutiveTimeouts_ = 0;
  if (hr == E_ACCESSDENIED) {
    duplication_.Reset();
    return CaptureStatus::SecureDesktop;
  }
  if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_INVALID_CALL) {
    std::string err;
    if (!recreateDuplication(err)) {
      return err == "secure_desktop" ? CaptureStatus::SecureDesktop : CaptureStatus::FatalError;
    }
    return CaptureStatus::Reconfigured;
  }
  if (FAILED(hr) || !desktopRes) {
    return CaptureStatus::FatalError;
  }

  ComPtr<ID3D11Texture2D> frameTex;
  hr = desktopRes.As(&frameTex);
  if (SUCCEEDED(hr) && frameTex) {
    D3D11_TEXTURE2D_DESC desc{};
    frameTex->GetDesc(&desc);
    const bool sizeChanged = (desc.Width != width_ || desc.Height != height_);
    width_ = desc.Width;
    height_ = desc.Height;
    if (ensureCopyTexture(width_, height_, desc.Format)) {
      context_->CopyResource(stagingCopy_.Get(), frameTex.Get());
      hasFrame_ = true;
    }
    duplication_->ReleaseFrame();
    return sizeChanged ? CaptureStatus::Reconfigured : CaptureStatus::Ok;
  }

  duplication_->ReleaseFrame();
  return CaptureStatus::Timeout;
}

} // namespace airdesk
