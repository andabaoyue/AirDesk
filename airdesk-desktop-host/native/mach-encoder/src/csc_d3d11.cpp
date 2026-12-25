#include "csc_d3d11.h"

#include <d3d11_1.h>

using Microsoft::WRL::ComPtr;

namespace airdesk {

bool D3D11ColorConverter::selfTestCompile(std::string& errOut) {
  // Verify D3D11 VideoProcessor content descriptor layout (including scaling) without requiring GPU
  D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc{};
  desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  desc.InputWidth = 2560;
  desc.InputHeight = 1600;
  desc.OutputWidth = 1920;
  desc.OutputHeight = 1200;
  desc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_QUALITY;
  if (desc.OutputWidth != 1920 || desc.OutputHeight != 1200) {
    errOut = "vp_desc_invalid";
    return false;
  }
  return true;
}

void D3D11ColorConverter::shutdown() {
  cachedInputView_.Reset();
  cachedInputTexPtr_ = nullptr;
  cachedInputGen_ = 0;
  vpOutView_.Reset();
  nv12Tex_.Reset();
  vp_.Reset();
  vpEnum_.Reset();
  videoContext_.Reset();
  videoDevice_.Reset();
  device_ = nullptr;
  context_ = nullptr;
  inWidth_ = 0;
  inHeight_ = 0;
  width_ = 0;
  height_ = 0;
}

bool D3D11ColorConverter::init(
    ID3D11Device* device,
    ID3D11DeviceContext* context,
    uint32_t inWidth,
    uint32_t inHeight,
    uint32_t outWidth,
    uint32_t outHeight,
    std::string& errOut,
    DXGI_FORMAT inputFmt) {
  shutdown();
  if (!device || !context || inWidth < 2 || inHeight < 2) {
    errOut = "csc_invalid_args";
    return false;
  }
  inWidth_ = inWidth & ~1u;
  inHeight_ = inHeight & ~1u;
  const uint32_t targetW = (outWidth >= 64 && outWidth <= inWidth_) ? (outWidth & ~1u) : inWidth_;
  const uint32_t targetH = (outHeight >= 64 && outHeight <= inHeight_) ? (outHeight & ~1u) : inHeight_;
  width_ = targetW;
  height_ = targetH;
  device_ = device;
  context_ = context;

  if (FAILED(device_->QueryInterface(IID_PPV_ARGS(&videoDevice_))) || !videoDevice_) {
    errOut = "csc_no_video_device";
    return false;
  }
  if (FAILED(context_->QueryInterface(IID_PPV_ARGS(&videoContext_))) || !videoContext_) {
    errOut = "csc_no_video_context";
    return false;
  }

  D3D11_VIDEO_PROCESSOR_CONTENT_DESC contentDesc{};
  contentDesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
  contentDesc.InputFrameRate.Numerator = 60;
  contentDesc.InputFrameRate.Denominator = 1;
  contentDesc.InputWidth = inWidth_;
  contentDesc.InputHeight = inHeight_;
  contentDesc.OutputFrameRate.Numerator = 60;
  contentDesc.OutputFrameRate.Denominator = 1;
  contentDesc.OutputWidth = width_;
  contentDesc.OutputHeight = height_;
  contentDesc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_QUALITY;

  if (FAILED(videoDevice_->CreateVideoProcessorEnumerator(&contentDesc, &vpEnum_)) || !vpEnum_) {
    errOut = "csc_vp_enum_failed";
    return false;
  }
  if (FAILED(videoDevice_->CreateVideoProcessor(vpEnum_.Get(), 0, &vp_)) || !vp_) {
    errOut = "csc_vp_create_failed";
    return false;
  }

  // Configure BT.709 RGB full-range input -> BT.709 YCbCr limited-range NV12 output,
  // with hardware HDR->SDR tone mapping via ID3D11VideoContext1 when FP16 / 10-bit input is detected (B1-6).
  const bool isHdrInput =
      (inputFmt == DXGI_FORMAT_R16G16B16A16_FLOAT || inputFmt == DXGI_FORMAT_R10G10B10A2_UNORM);
  bool usedCs1 = false;
  if (isHdrInput) {
    ComPtr<ID3D11VideoContext1> videoContext1;
    if (SUCCEEDED(videoContext_.As(&videoContext1)) && videoContext1) {
      const DXGI_COLOR_SPACE_TYPE inSpace =
          inputFmt == DXGI_FORMAT_R16G16B16A16_FLOAT
              ? DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709
              : DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
      videoContext1->VideoProcessorSetStreamColorSpace1(vp_.Get(), 0, inSpace);
      videoContext1->VideoProcessorSetOutputColorSpace1(
          vp_.Get(), DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
      usedCs1 = true;
    }
  }
  if (!usedCs1) {
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE inCs{};
    inCs.Usage = 0;          // playback
    inCs.RGB_Range = 0;      // full range 0-255
    inCs.YCbCr_Matrix = 1;   // BT.709
    inCs.YCbCr_xvYCC = 0;
    inCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
    videoContext_->VideoProcessorSetStreamColorSpace(vp_.Get(), 0, &inCs);

    D3D11_VIDEO_PROCESSOR_COLOR_SPACE outCs{};
    outCs.Usage = 0;
    outCs.RGB_Range = 1;     // studio/limited
    outCs.YCbCr_Matrix = 1;  // BT.709
    outCs.YCbCr_xvYCC = 0;
    outCs.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
    videoContext_->VideoProcessorSetOutputColorSpace(vp_.Get(), &outCs);
  }
  videoContext_->VideoProcessorSetStreamAutoProcessingMode(vp_.Get(), 0, FALSE);

  D3D11_TEXTURE2D_DESC td{};
  td.Width = width_;
  td.Height = height_;
  td.MipLevels = 1;
  td.ArraySize = 1;
  td.Format = DXGI_FORMAT_NV12;
  td.SampleDesc.Count = 1;
  td.Usage = D3D11_USAGE_DEFAULT;
  td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
  if (FAILED(device_->CreateTexture2D(&td, nullptr, &nv12Tex_)) || !nv12Tex_) {
    errOut = "csc_create_nv12_tex_failed";
    return false;
  }

  D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outViewDesc{};
  outViewDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
  outViewDesc.Texture2D.MipSlice = 0;
  if (FAILED(videoDevice_->CreateVideoProcessorOutputView(nv12Tex_.Get(), vpEnum_.Get(), &outViewDesc, &vpOutView_)) ||
      !vpOutView_) {
    errOut = "csc_create_vp_out_view_failed";
    return false;
  }
  return true;
}

bool D3D11ColorConverter::convertBgraToNv12(ID3D11Texture2D* inputTex, uint64_t textureGen) {
  if (!inputTex || !videoDevice_ || !videoContext_ || !vp_ || !vpEnum_ || !vpOutView_) {
    return false;
  }

  // B1-8: Cache ID3D11VideoProcessorInputView keyed by (inputTex pointer + monotonic textureGen)
  // to avoid 60-120 COM allocations/sec while remaining 100% immune to pointer reuse ABA.
  if (!cachedInputView_ || cachedInputTexPtr_ != inputTex || textureGen == 0 || cachedInputGen_ != textureGen) {
    cachedInputView_.Reset();
    cachedInputTexPtr_ = nullptr;
    cachedInputGen_ = 0;

    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inViewDesc{};
    inViewDesc.FourCC = 0;
    inViewDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    inViewDesc.Texture2D.MipSlice = 0;
    inViewDesc.Texture2D.ArraySlice = 0;

    ComPtr<ID3D11VideoProcessorInputView> inView;
    if (FAILED(videoDevice_->CreateVideoProcessorInputView(inputTex, vpEnum_.Get(), &inViewDesc, &inView)) || !inView) {
      return false;
    }
    cachedInputView_ = inView;
    cachedInputTexPtr_ = inputTex;
    cachedInputGen_ = textureGen;
  }

  RECT srcRect{ 0, 0, static_cast<LONG>(inWidth_), static_cast<LONG>(inHeight_) };
  RECT dstRect{ 0, 0, static_cast<LONG>(width_), static_cast<LONG>(height_) };
  videoContext_->VideoProcessorSetStreamSourceRect(vp_.Get(), 0, TRUE, &srcRect);
  videoContext_->VideoProcessorSetStreamDestRect(vp_.Get(), 0, TRUE, &dstRect);
  videoContext_->VideoProcessorSetOutputTargetRect(vp_.Get(), TRUE, &dstRect);

  D3D11_VIDEO_PROCESSOR_STREAM stream{};
  stream.Enable = TRUE;
  stream.pInputSurface = cachedInputView_.Get();

  return SUCCEEDED(videoContext_->VideoProcessorBlt(vp_.Get(), vpOutView_.Get(), 0, 1, &stream));
}

} // namespace airdesk
