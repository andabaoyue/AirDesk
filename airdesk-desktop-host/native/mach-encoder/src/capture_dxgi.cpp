#include "capture_dxgi.h"

#include <d3d10.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>

using Microsoft::WRL::ComPtr;

namespace airdesk {

DxgiCapture::~DxgiCapture() {
  shutdown();
}

void DxgiCapture::shutdown() {
  duplication_.Reset();
  desktopCopy_.Reset();
  stagingCopy_.Reset();
  cursorReadback_.Reset();
  cursorReadbackW_ = 0;
  cursorReadbackH_ = 0;
  cursorReadbackFmt_ = DXGI_FORMAT_UNKNOWN;
  pointerVisible_ = false;
  pointerX_ = 0;
  pointerY_ = 0;
  pointerShapeInfo_ = {};
  pointerShape_.clear();
  cursorBlendBuf_.clear();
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
  desktopFormat_ = static_cast<uint32_t>(DXGI_FORMAT_B8G8R8A8_UNORM);
  consecutiveTimeouts_ = 0;
  hasFrame_ = false;
  // Preserve last cached pointerShape_ across DXGI_ERROR_ACCESS_LOST (e.g. fullscreen switch)
  // so hardware cursors remain visible even if the driver does not immediately re-send shape bytes.
  return ensureCopyTexture(width_, height_, DXGI_FORMAT_B8G8R8A8_UNORM);
}

bool DxgiCapture::seedInitialFrameViaGdi() {
  if (!context_ || !desktopCopy_ || !stagingCopy_ || width_ == 0 || height_ == 0) return false;
  D3D11_TEXTURE2D_DESC td{};
  desktopCopy_->GetDesc(&td);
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
      context_->UpdateSubresource(desktopCopy_.Get(), 0, nullptr, bits, width_ * 4, 0);
      context_->CopyResource(stagingCopy_.Get(), desktopCopy_.Get());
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
  if (desktopCopy_ && stagingCopy_) {
    D3D11_TEXTURE2D_DESC existing{};
    desktopCopy_->GetDesc(&existing);
    if (existing.Width == w && existing.Height == h && existing.Format == fmt) {
      return true;
    }
  }
  desktopCopy_.Reset();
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
  if (FAILED(device_->CreateTexture2D(&td, nullptr, &desktopCopy_))) return false;
  if (FAILED(device_->CreateTexture2D(&td, nullptr, &stagingCopy_))) {
    desktopCopy_.Reset();
    return false;
  }
  ++textureGen_;
  return true;
}

bool DxgiCapture::ensureCursorReadbackTexture(uint32_t w, uint32_t h, DXGI_FORMAT fmt) {
  if (w == 0 || h == 0 || !device_) return false;
  if (cursorReadback_ && cursorReadbackW_ >= w && cursorReadbackH_ >= h && cursorReadbackFmt_ == fmt) {
    return true;
  }
  cursorReadback_.Reset();
  const uint32_t allocW = (std::max)(w, 64u);
  const uint32_t allocH = (std::max)(h, 64u);
  D3D11_TEXTURE2D_DESC td{};
  td.Width = allocW;
  td.Height = allocH;
  td.MipLevels = 1;
  td.ArraySize = 1;
  td.Format = fmt;
  td.SampleDesc.Count = 1;
  td.Usage = D3D11_USAGE_STAGING;
  td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  if (FAILED(device_->CreateTexture2D(&td, nullptr, &cursorReadback_))) {
    cursorReadbackW_ = 0;
    cursorReadbackH_ = 0;
    cursorReadbackFmt_ = DXGI_FORMAT_UNKNOWN;
    return false;
  }
  cursorReadbackW_ = allocW;
  cursorReadbackH_ = allocH;
  cursorReadbackFmt_ = fmt;
  return true;
}

void DxgiCapture::updatePointerState(const DXGI_OUTDUPL_FRAME_INFO& frameInfo) {
  if (frameInfo.LastMouseUpdateTime.QuadPart != 0) {
    pointerVisible_ = (frameInfo.PointerPosition.Visible != FALSE);
    pointerX_ = frameInfo.PointerPosition.Position.x;
    pointerY_ = frameInfo.PointerPosition.Position.y;
  }
  if (frameInfo.PointerShapeBufferSize > 0 && duplication_) {
    pointerShape_.resize(frameInfo.PointerShapeBufferSize);
    UINT reqSize = 0;
    HRESULT hr = duplication_->GetFramePointerShape(
        frameInfo.PointerShapeBufferSize,
        pointerShape_.data(),
        &reqSize,
        &pointerShapeInfo_);
    if (FAILED(hr)) {
      pointerShape_.clear();
    }
  }
}

void DxgiCapture::compositeCursorToStaging() {
  if (!context_ || !desktopCopy_ || !stagingCopy_) return;
  context_->CopyResource(stagingCopy_.Get(), desktopCopy_.Get());
  D3D11_TEXTURE2D_DESC desktopDesc{};
  desktopCopy_->GetDesc(&desktopDesc);
  desktopFormat_ = static_cast<uint32_t>(desktopDesc.Format);
  const bool bgraFmt =
      desktopDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM ||
      desktopDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB;
  cursorFormatUnsupported_ = !bgraFmt;
  if (!cursorCompositeEnabled_ || !bgraFmt || !pointerVisible_ || pointerShape_.empty() || width_ == 0 || height_ == 0) {
    return;
  }

  const bool isMono = (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME);
  const int shapeW = static_cast<int>(pointerShapeInfo_.Width);
  const int shapeH = static_cast<int>(isMono ? (pointerShapeInfo_.Height / 2) : pointerShapeInfo_.Height);
  if (shapeW <= 0 || shapeH <= 0) return;

  const int dstLeft = (std::max)(0, pointerX_);
  const int dstTop = (std::max)(0, pointerY_);
  const int dstRight = (std::min)(static_cast<int>(width_), pointerX_ + shapeW);
  const int dstBottom = (std::min)(static_cast<int>(height_), pointerY_ + shapeH);
  if (dstRight <= dstLeft || dstBottom <= dstTop) return;

  const uint32_t copyW = static_cast<uint32_t>(dstRight - dstLeft);
  const uint32_t copyH = static_cast<uint32_t>(dstBottom - dstTop);
  if (!ensureCursorReadbackTexture(copyW, copyH, desktopDesc.Format)) return;

  D3D11_BOX srcBox{};
  srcBox.left = static_cast<UINT>(dstLeft);
  srcBox.top = static_cast<UINT>(dstTop);
  srcBox.front = 0;
  srcBox.right = static_cast<UINT>(dstRight);
  srcBox.bottom = static_cast<UINT>(dstBottom);
  srcBox.back = 1;
  context_->CopySubresourceRegion(cursorReadback_.Get(), 0, 0, 0, 0, desktopCopy_.Get(), 0, &srcBox);

  D3D11_MAPPED_SUBRESOURCE mapped{};
  if (FAILED(context_->Map(cursorReadback_.Get(), 0, D3D11_MAP_READ, 0, &mapped)) || !mapped.pData) {
    return;
  }
  const size_t dstRowBytes = static_cast<size_t>(copyW) * 4u;
  cursorBlendBuf_.resize(dstRowBytes * static_cast<size_t>(copyH));
  const auto* mappedBytes = static_cast<const uint8_t*>(mapped.pData);
  for (uint32_t row = 0; row < copyH; ++row) {
    std::memcpy(
        cursorBlendBuf_.data() + static_cast<size_t>(row) * dstRowBytes,
        mappedBytes + static_cast<size_t>(row) * mapped.RowPitch,
        dstRowBytes);
  }
  context_->Unmap(cursorReadback_.Get(), 0);

  const int srcOffX = dstLeft - pointerX_;
  const int srcOffY = dstTop - pointerY_;
  const uint32_t pitch = pointerShapeInfo_.Pitch;
  const size_t shapeBytes = pointerShape_.size();

  if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
    for (uint32_t y = 0; y < copyH; ++y) {
      const size_t sy = static_cast<size_t>(srcOffY + static_cast<int>(y));
      const size_t rowOff = sy * pitch;
      if (rowOff + static_cast<size_t>(srcOffX + static_cast<int>(copyW)) * 4u > shapeBytes) break;
      uint8_t* dp = cursorBlendBuf_.data() + static_cast<size_t>(y) * dstRowBytes;
      const uint8_t* sp = pointerShape_.data() + rowOff + static_cast<size_t>(srcOffX) * 4u;
      for (uint32_t x = 0; x < copyW; ++x, dp += 4, sp += 4) {
        const uint32_t a = sp[3];
        if (a == 255u) {
          dp[0] = sp[0];
          dp[1] = sp[1];
          dp[2] = sp[2];
          dp[3] = 255u;
        } else if (a > 0u) {
          const uint32_t inv = 255u - a;
          dp[0] = static_cast<uint8_t>((sp[0] * a + dp[0] * inv) / 255u);
          dp[1] = static_cast<uint8_t>((sp[1] * a + dp[1] * inv) / 255u);
          dp[2] = static_cast<uint8_t>((sp[2] * a + dp[2] * inv) / 255u);
          dp[3] = 255u;
        }
      }
    }
  } else if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
    for (uint32_t y = 0; y < copyH; ++y) {
      const size_t sy = static_cast<size_t>(srcOffY + static_cast<int>(y));
      const size_t rowOff = sy * pitch;
      if (rowOff + static_cast<size_t>(srcOffX + static_cast<int>(copyW)) * 4u > shapeBytes) break;
      uint8_t* dp = cursorBlendBuf_.data() + static_cast<size_t>(y) * dstRowBytes;
      const uint8_t* sp = pointerShape_.data() + rowOff + static_cast<size_t>(srcOffX) * 4u;
      for (uint32_t x = 0; x < copyW; ++x, dp += 4, sp += 4) {
        if (sp[3] == 0u) {
          dp[0] = sp[0];
          dp[1] = sp[1];
          dp[2] = sp[2];
        } else {
          dp[0] ^= sp[0];
          dp[1] ^= sp[1];
          dp[2] ^= sp[2];
        }
        dp[3] = 255u;
      }
    }
  } else if (pointerShapeInfo_.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
    for (uint32_t y = 0; y < copyH; ++y) {
      const size_t sy = static_cast<size_t>(srcOffY + static_cast<int>(y));
      const size_t andOff = sy * pitch;
      const size_t xorOff = (sy + static_cast<size_t>(shapeH)) * pitch;
      if (xorOff + pitch > shapeBytes) break;
      uint8_t* dp = cursorBlendBuf_.data() + static_cast<size_t>(y) * dstRowBytes;
      const uint8_t* andRow = pointerShape_.data() + andOff;
      const uint8_t* xorRow = pointerShape_.data() + xorOff;
      for (uint32_t x = 0; x < copyW; ++x, dp += 4) {
        const uint32_t sx = static_cast<uint32_t>(srcOffX + static_cast<int>(x));
        const uint8_t bit = static_cast<uint8_t>(0x80u >> (sx & 7u));
        const bool andSet = (andRow[sx >> 3] & bit) != 0;
        const bool xorSet = (xorRow[sx >> 3] & bit) != 0;
        if (!andSet && !xorSet) {
          dp[0] = 0;
          dp[1] = 0;
          dp[2] = 0;
        } else if (!andSet && xorSet) {
          dp[0] = 255;
          dp[1] = 255;
          dp[2] = 255;
        } else if (andSet && xorSet) {
          dp[0] ^= 0xFF;
          dp[1] ^= 0xFF;
          dp[2] ^= 0xFF;
        }
        dp[3] = 255u;
      }
    }
  } else {
    return;
  }

  context_->UpdateSubresource(
      stagingCopy_.Get(),
      0,
      &srcBox,
      cursorBlendBuf_.data(),
      static_cast<UINT>(dstRowBytes),
      0);
}

bool DxgiCapture::refreshStagingCursor() {
  if (!hasFrame_ || !context_ || !desktopCopy_ || !stagingCopy_) return false;
  compositeCursorToStaging();
  return true;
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
    lastFrameHadDesktopUpdate_ = false;
    if (!hasFrame_ && ++consecutiveTimeouts_ >= 3) {
      consecutiveTimeouts_ = 0;
      if (seedInitialFrameViaGdi()) {
        lastFrameHadDesktopUpdate_ = true;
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
  if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_INVALID_CALL || hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET) {
    std::string err;
    if (!recreateDuplication(err)) {
      if (err == "secure_desktop") {
        return CaptureStatus::SecureDesktop;
      }
      // B1-3: Two-stage recovery — if lightweight DuplicateOutput fails, rebuild the entire DXGI/D3D11 device.
      if (!init(targetBounds_, err)) {
        return err == "secure_desktop" ? CaptureStatus::SecureDesktop : CaptureStatus::FatalError;
      }
    }
    return CaptureStatus::Reconfigured;
  }
  if (FAILED(hr) || !desktopRes) {
    return CaptureStatus::FatalError;
  }

  // Must query pointer shape while the DXGI frame is acquired.
  updatePointerState(frameInfo);

  ComPtr<ID3D11Texture2D> frameTex;
  hr = desktopRes.As(&frameTex);
  if (SUCCEEDED(hr) && frameTex) {
    D3D11_TEXTURE2D_DESC desc{};
    frameTex->GetDesc(&desc);
    const bool sizeChanged = (desc.Width != width_ || desc.Height != height_);
    const bool formatChanged = (static_cast<uint32_t>(desc.Format) != desktopFormat_);
    // When remote cursor compositing is disabled (viewer uses zero-lag local cursor),
    // ignore mouse-only DXGI wakeups on a static desktop so the 5fps idle throttle stays intact.
    if (!cursorCompositeEnabled_ && frameInfo.LastPresentTime.QuadPart == 0 && hasFrame_ && !sizeChanged && !formatChanged) {
      duplication_->ReleaseFrame();
      return CaptureStatus::Timeout;
    }
    width_ = desc.Width;
    height_ = desc.Height;
    desktopFormat_ = static_cast<uint32_t>(desc.Format);
    const bool desktopUpdated = (frameInfo.LastPresentTime.QuadPart != 0 || !hasFrame_ || sizeChanged || formatChanged);
    lastFrameHadDesktopUpdate_ = desktopUpdated;
    if (ensureCopyTexture(width_, height_, desc.Format)) {
      if (desktopUpdated) {
        context_->CopyResource(desktopCopy_.Get(), frameTex.Get());
        hasFrame_ = true;
      }
      if (hasFrame_) {
        compositeCursorToStaging();
      }
    }
    duplication_->ReleaseFrame();
    return (sizeChanged || formatChanged) ? CaptureStatus::Reconfigured : CaptureStatus::Ok;
  }

  duplication_->ReleaseFrame();
  return CaptureStatus::Timeout;
}

} // namespace airdesk
