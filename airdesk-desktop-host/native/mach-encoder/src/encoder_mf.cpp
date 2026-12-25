#include "encoder_mf.h"

#include <mferror.h>
#include <propvarutil.h>
#include <chrono>
#include <cstdio>
#include <cstring>

using Microsoft::WRL::ComPtr;

namespace airdesk {

namespace {

GUID codecToMfSubtype(const std::string& codec) {
  if (codec == "hevc" || codec == "h265") return MFVideoFormat_HEVC;
  if (codec == "av1") return MFVideoFormat_AV1;
  return MFVideoFormat_H264;
}

std::string hrTag(const char* prefix, HRESULT hr) {
  char buf[64];
  std::snprintf(buf, sizeof(buf), "%s:0x%08X", prefix, static_cast<unsigned int>(hr));
  return std::string(buf);
}

bool trySetVariantUInt32(ICodecAPI* api, const GUID& key, UINT32 val) {
  if (!api) return false;
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_UI4;
  v.ulVal = val;
  return SUCCEEDED(api->SetValue(&key, &v));
}

bool trySetQpIfH26xRange(ICodecAPI* api, const GUID& key, UINT32 val) {
  if (!api) return false;
  VARIANT vMin, vMax, vDelta;
  VariantInit(&vMin);
  VariantInit(&vMax);
  VariantInit(&vDelta);
  HRESULT hr = api->GetParameterRange(&key, &vMin, &vMax, &vDelta);
  bool okRange = false;
  if (SUCCEEDED(hr)) {
    uint64_t maxVal = 0;
    if (vMax.vt == VT_UI4) {
      maxVal = vMax.ulVal;
    } else if (vMax.vt == VT_I4 && vMax.lVal > 0) {
      maxVal = static_cast<uint64_t>(vMax.lVal);
    } else if (vMax.vt == VT_UI8) {
      maxVal = vMax.ullVal;
    }
    // Only apply 0..51 QP scale when driver explicitly reports max <= 51 (never AV1 0..255 qindex).
    okRange = (maxVal > 0 && maxVal <= 51u);
  }
  VariantClear(&vMin);
  VariantClear(&vMax);
  VariantClear(&vDelta);
  if (!okRange) return false;
  return trySetVariantUInt32(api, key, val);
}

void setVariantUInt32(ICodecAPI* api, const GUID& key, UINT32 val) {
  trySetVariantUInt32(api, key, val);
}

void setVariantBool(ICodecAPI* api, const GUID& key, bool val) {
  if (!api) return;
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_BOOL;
  v.boolVal = val ? VARIANT_TRUE : VARIANT_FALSE;
  api->SetValue(&key, &v);
}

} // namespace

bool MfHardwareEncoder::hasHardwareEncoder(const GUID& subtype) {
  MFT_REGISTER_TYPE_INFO outputType = { MFMediaType_Video, subtype };
  IMFActivate** activates = nullptr;
  UINT32 count = 0;
  HRESULT hr = MFTEnumEx(
      MFT_CATEGORY_VIDEO_ENCODER,
      MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
      nullptr,
      &outputType,
      &activates,
      &count);
  bool found = SUCCEEDED(hr) && count > 0;
  if (activates) {
    for (UINT32 i = 0; i < count; ++i) {
      if (activates[i]) activates[i]->Release();
    }
    CoTaskMemFree(activates);
  }
  return found;
}

void MfHardwareEncoder::shutdown() {
  if (mft_) {
    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
  }
  eventGen_.Reset();
  codecApi_.Reset();
  mft_.Reset();
  dxgiMgr_.Reset();
  cpuStagingNv12_.Reset();
  context_.Reset();
  device_ = nullptr;
  width_ = 0;
  height_ = 0;
  isAsync_ = false;
  useD3dManager_ = false;
  providesSamples_ = false;
  lastBitrateKbps_ = 0;
  pendingNeedInputCount_ = 0;
  outBufSize_ = 0;
  lastEncodeMs_ = 0.0;
  lastDrainTimedOut_ = false;
}

bool MfHardwareEncoder::init(ID3D11Device* device, const MfEncoderConfig& cfg, std::string& errOut) {
  shutdown();
  if (!device || cfg.width < 64 || cfg.height < 64) {
    errOut = "mf_invalid_args";
    return false;
  }

  device_ = device;
  device_->GetImmediateContext(&context_);
  width_ = cfg.width;
  height_ = cfg.height;
  activeCodec_ = cfg.codec;
  lastError_.clear();

  const GUID outSubtype = codecToMfSubtype(cfg.codec);
  MFT_REGISTER_TYPE_INFO outInfo = { MFMediaType_Video, outSubtype };
  IMFActivate** activates = nullptr;
  UINT32 count = 0;
  HRESULT hr = MFTEnumEx(
      MFT_CATEGORY_VIDEO_ENCODER,
      MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
      nullptr,
      &outInfo,
      &activates,
      &count);
  if (FAILED(hr) || count == 0 || !activates) {
    if (activates) CoTaskMemFree(activates);
    errOut = "mf_no_hw_encoder";
    return false;
  }

  hr = activates[0]->ActivateObject(IID_PPV_ARGS(&mft_));
  for (UINT32 i = 0; i < count; ++i) {
    if (activates[i]) activates[i]->Release();
  }
  CoTaskMemFree(activates);
  if (FAILED(hr) || !mft_) {
    errOut = "mf_activate_failed";
    return false;
  }

  // Unlock async hardware MFTs (NVENC / AMF / QSV MFTs are commonly async)
  ComPtr<IMFAttributes> attrs;
  if (SUCCEEDED(mft_->GetAttributes(&attrs)) && attrs) {
    UINT32 asyncVal = 0;
    if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncVal)) && asyncVal != 0) {
      attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
      isAsync_ = true;
      mft_.As(&eventGen_);
    }
  }

  // Bind D3D11 device manager for zero-copy GPU NV12 input; track whether MFT accepted it
  if (SUCCEEDED(MFCreateDXGIDeviceManager(&resetToken_, &dxgiMgr_)) && dxgiMgr_) {
    if (SUCCEEDED(dxgiMgr_->ResetDevice(device_, resetToken_))) {
      HRESULT hrD3d = mft_->ProcessMessage(
          MFT_MESSAGE_SET_D3D_MANAGER,
          reinterpret_cast<ULONG_PTR>(dxgiMgr_.Get()));
      useD3dManager_ = SUCCEEDED(hrD3d);
    }
  }

  DWORD inCount = 0;
  DWORD outCount = 0;
  if (SUCCEEDED(mft_->GetStreamCount(&inCount, &outCount)) && inCount > 0 && outCount > 0) {
    std::vector<DWORD> inIds(inCount);
    std::vector<DWORD> outIds(outCount);
    if (SUCCEEDED(mft_->GetStreamIDs(inCount, inIds.data(), outCount, outIds.data()))) {
      inStreamId_ = inIds[0];
      outStreamId_ = outIds[0];
    } else {
      inStreamId_ = 0;
      outStreamId_ = 0;
    }
  }

  const uint32_t fps = cfg.fps >= 30 && cfg.fps <= 240 ? cfg.fps : 60;
  wanMode_ = cfg.wanMode;
  lastEncodeMs_ = 0.0;
  lastDrainTimedOut_ = false;
  // B1-5: clamp non-zero bitrate to [500, 100000] kbps instead of jumping <500 up to 40000.
  const uint32_t effectiveKbps =
      cfg.bitrateKbps == 0
          ? 40000u
          : (cfg.bitrateKbps < 500u ? 500u : (cfg.bitrateKbps > 100000u ? 100000u : cfg.bitrateKbps));
  lastBitrateKbps_ = effectiveKbps;
  const uint32_t bitrateBps = effectiveKbps * 1000u;
  const uint32_t maxRatePct = wanMode_ ? 105u : 115u;
  const uint32_t maxBitrateBps = static_cast<uint32_t>(
      static_cast<uint64_t>(bitrateBps) * maxRatePct / 100u);
  const uint32_t rawVbvBytes = wanMode_
      ? static_cast<uint32_t>((static_cast<uint64_t>(bitrateBps) / 8u) * 250u / 1000u) // ~250ms VBV for WAN (tightens CBR burst overshoot)
      : (bitrateBps / 8u) / 4u;                                                        // ~250ms VBV for LAN
  const uint32_t minVbvBytes = wanMode_ ? (32u * 1024u) : (128u * 1024u);
  const uint32_t vbvBufferBytes = rawVbvBytes < minVbvBytes ? minVbvBytes : rawVbvBytes;

  // Set ICodecAPI low-latency properties BEFORE SetOutputType (required by many HW MFTs)
  if (SUCCEEDED(mft_.As(&codecApi_)) && codecApi_) {
    setVariantBool(codecApi_.Get(), CODECAPI_AVLowLatencyMode, true);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    setVariantUInt32(
        codecApi_.Get(),
        CODECAPI_AVEncCommonRateControlMode,
        wanMode_ ? eAVEncCommonRateControlMode_CBR : eAVEncCommonRateControlMode_LowDelayVBR);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonMeanBitRate, bitrateBps);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonMaxBitRate, maxBitrateBps);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonBufferSize, vbvBufferBytes);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonQualityVsSpeed, wanMode_ ? 50u : 30u);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncAdaptiveMode, eAVEncAdaptiveMode_Resolution);
    // Safe long GOP (60s -> 30s fallback) eliminates 2s periodic IDR breathing blur across all GPU vendors.
    if (!trySetVariantUInt32(codecApi_.Get(), CODECAPI_AVEncMPVGOPSize, fps * 60u)) {
      trySetVariantUInt32(codecApi_.Get(), CODECAPI_AVEncMPVGOPSize, fps * 30u);
    }
    // Best-effort H.264/HEVC QP guardrails (never applied to AV1 0..255 qindex; range-verified <= 51).
    if (outSubtype != MFVideoFormat_AV1) {
      trySetQpIfH26xRange(codecApi_.Get(), CODECAPI_AVEncVideoMinQP, 14u);
      trySetQpIfH26xRange(codecApi_.Get(), CODECAPI_AVEncVideoMaxQP, wanMode_ ? 46u : 42u);
    }
  }

  ComPtr<IMFMediaType> outType;
  if (FAILED(MFCreateMediaType(&outType))) {
    errOut = "mf_create_out_type_failed";
    return false;
  }
  outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  outType->SetGUID(MF_MT_SUBTYPE, outSubtype);
  outType->SetUINT32(MF_MT_AVG_BITRATE, bitrateBps);
  outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  MFSetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
  MFSetAttributeRatio(outType.Get(), MF_MT_FRAME_RATE, fps, 1);
  MFSetAttributeRatio(outType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  // B1-6: Explicit BT.709 limited-range VUI metadata to prevent BT.601 color shifts.
  outType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
  outType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
  outType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
  outType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
  hr = mft_->SetOutputType(outStreamId_, outType.Get(), 0);
  if (FAILED(hr)) {
    // Some strict AMD/Intel HW MFTs reject explicit BT.709 color tags during negotiation; retry once without them.
    outType->DeleteItem(MF_MT_YUV_MATRIX);
    outType->DeleteItem(MF_MT_VIDEO_PRIMARIES);
    outType->DeleteItem(MF_MT_TRANSFER_FUNCTION);
    outType->DeleteItem(MF_MT_VIDEO_NOMINAL_RANGE);
    hr = mft_->SetOutputType(outStreamId_, outType.Get(), 0);
  }
  if (FAILED(hr)) {
    errOut = hrTag("mf_set_output_type", hr);
    return false;
  }

  ComPtr<IMFMediaType> inType;
  if (FAILED(MFCreateMediaType(&inType))) {
    errOut = "mf_create_in_type_failed";
    return false;
  }
  inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
  inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
  MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, fps, 1);
  MFSetAttributeRatio(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  inType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
  inType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
  inType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
  inType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
  hr = mft_->SetInputType(inStreamId_, inType.Get(), 0);
  if (FAILED(hr)) {
    inType->DeleteItem(MF_MT_YUV_MATRIX);
    inType->DeleteItem(MF_MT_VIDEO_PRIMARIES);
    inType->DeleteItem(MF_MT_TRANSFER_FUNCTION);
    inType->DeleteItem(MF_MT_VIDEO_NOMINAL_RANGE);
    hr = mft_->SetInputType(inStreamId_, inType.Get(), 0);
  }
  if (FAILED(hr)) {
    errOut = hrTag("mf_set_input_type", hr);
    return false;
  }

  MFT_OUTPUT_STREAM_INFO outStreamInfo{};
  if (SUCCEEDED(mft_->GetOutputStreamInfo(outStreamId_, &outStreamInfo))) {
    providesSamples_ = (outStreamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
    outBufSize_ = outStreamInfo.cbSize > 0 ? outStreamInfo.cbSize : (cfg.width * cfg.height);
  }

  mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
  mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
  pendingNeedInputCount_ = 0;
  forceIdrPending_.store(true);
  if (!drainTimer_) {
    drainTimer_ = CreateWaitableTimerExW(
        nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
  }
  return true;
}

void MfHardwareEncoder::requestIdr() {
  forceIdrPending_.store(true);
}

bool MfHardwareEncoder::updateBitrateKbps(uint32_t bitrateKbps) {
  if (!codecApi_) return false;
  const uint32_t clamped = bitrateKbps < 500u ? 500u : (bitrateKbps > 100000u ? 100000u : bitrateKbps);
  // >= 5% deadband avoids frequent ICodecAPI::SetValue churn without skipping JS +8% recovery steps.
  if (lastBitrateKbps_ > 0) {
    const uint32_t diff = clamped >= lastBitrateKbps_ ? (clamped - lastBitrateKbps_) : (lastBitrateKbps_ - clamped);
    if (static_cast<uint64_t>(diff) * 100u < static_cast<uint64_t>(lastBitrateKbps_) * 5u) {
      return false;
    }
  }
  lastBitrateKbps_ = clamped;
  const uint32_t bitrateBps = clamped * 1000u;
  const uint32_t maxRatePct = wanMode_ ? 105u : 115u;
  const uint32_t maxBitrateBps = static_cast<uint32_t>(
      static_cast<uint64_t>(bitrateBps) * maxRatePct / 100u);
  // Never overwrite CODECAPI_AVEncCommonBufferSize at runtime (triggers VBV/RC reset on NVENC/QSV MFTs).
  setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonMeanBitRate, bitrateBps);
  setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonMaxBitRate, maxBitrateBps);
  return true;
}

bool MfHardwareEncoder::createInputSample(
    ID3D11Texture2D* nv12Tex,
    uint64_t ptsUs,
    uint64_t durationUs,
    ComPtr<IMFSample>& sampleOut) {
  ComPtr<IMFMediaBuffer> mediaBuf;
  if (useD3dManager_) {
    HRESULT hr = MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nv12Tex, 0, FALSE, &mediaBuf);
    if (SUCCEEDED(hr) && mediaBuf) {
      ComPtr<IMF2DBuffer> buf2d;
      if (SUCCEEDED(mediaBuf.As(&buf2d)) && buf2d) {
        DWORD len = 0;
        if (SUCCEEDED(buf2d->GetContiguousLength(&len))) {
          mediaBuf->SetCurrentLength(len);
        }
      }
    } else {
      useD3dManager_ = false;
      mediaBuf.Reset();
    }
  }

  if (!mediaBuf) {
    // Fallback: stage NV12 texture to CPU memory buffer for MFTs that decline D3D manager
    if (!device_ || !context_) {
      lastError_ = "no_d3d_ctx";
      return false;
    }
    if (!cpuStagingNv12_) {
      D3D11_TEXTURE2D_DESC td{};
      td.Width = width_;
      td.Height = height_;
      td.MipLevels = 1;
      td.ArraySize = 1;
      td.Format = DXGI_FORMAT_NV12;
      td.SampleDesc.Count = 1;
      td.Usage = D3D11_USAGE_STAGING;
      td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      if (FAILED(device_->CreateTexture2D(&td, nullptr, &cpuStagingNv12_))) {
        lastError_ = "staging_nv12_failed";
        return false;
      }
    }
    context_->CopyResource(cpuStagingNv12_.Get(), nv12Tex);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    HRESULT hr = context_->Map(cpuStagingNv12_.Get(), 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr) || !mapped.pData) {
      lastError_ = hrTag("map_nv12", hr);
      return false;
    }
    const DWORD nv12Bytes = width_ * height_ * 3 / 2;
    hr = MFCreateMemoryBuffer(nv12Bytes, &mediaBuf);
    if (FAILED(hr) || !mediaBuf) {
      context_->Unmap(cpuStagingNv12_.Get(), 0);
      lastError_ = hrTag("alloc_nv12", hr);
      return false;
    }
    BYTE* dst = nullptr;
    if (SUCCEEDED(mediaBuf->Lock(&dst, nullptr, nullptr)) && dst) {
      const uint8_t* srcY = static_cast<const uint8_t*>(mapped.pData);
      for (uint32_t y = 0; y < height_; ++y) {
        std::memcpy(dst + y * width_, srcY + y * mapped.RowPitch, width_);
      }
      const uint8_t* srcUv = srcY + height_ * mapped.RowPitch;
      uint8_t* dstUv = dst + width_ * height_;
      for (uint32_t y = 0; y < height_ / 2; ++y) {
        std::memcpy(dstUv + y * width_, srcUv + y * mapped.RowPitch, width_);
      }
      mediaBuf->Unlock();
      mediaBuf->SetCurrentLength(nv12Bytes);
    }
    context_->Unmap(cpuStagingNv12_.Get(), 0);
  }

  HRESULT hr = MFCreateSample(&sampleOut);
  if (FAILED(hr) || !sampleOut) {
    lastError_ = hrTag("create_sample", hr);
    return false;
  }
  sampleOut->AddBuffer(mediaBuf.Get());
  sampleOut->SetSampleTime(static_cast<LONGLONG>(ptsUs * 10));
  sampleOut->SetSampleDuration(static_cast<LONGLONG>(durationUs * 10));
  return true;
}

bool MfHardwareEncoder::extractSampleBytes(IMFSample* sample, EncodedPacket& outPacket) {
  if (!sample) return false;
  ComPtr<IMFMediaBuffer> buf;
  if (FAILED(sample->ConvertToContiguousBuffer(&buf)) || !buf) return false;

  BYTE* ptr = nullptr;
  DWORD maxLen = 0;
  DWORD curLen = 0;
  if (FAILED(buf->Lock(&ptr, &maxLen, &curLen))) return false;
  if (ptr && curLen > 0) {
    outPacket.data.assign(ptr, ptr + curLen);
  }
  buf->Unlock();

  LONGLONG hns = 0;
  if (SUCCEEDED(sample->GetSampleTime(&hns)) && hns >= 0) {
    outPacket.ptsUs = static_cast<uint64_t>(hns / 10);
  }
  UINT32 cleanPoint = 0;
  outPacket.keyframe = SUCCEEDED(sample->GetUINT32(MFSampleExtension_CleanPoint, &cleanPoint)) && cleanPoint != 0;
  return !outPacket.data.empty();
}

bool MfHardwareEncoder::drainOutputSync(EncodedPacket& outPacket) {
  for (int attempt = 0; attempt < 2; ++attempt) {
    MFT_OUTPUT_DATA_BUFFER outData{};
    outData.dwStreamID = outStreamId_;
    ComPtr<IMFSample> allocatedSample;
    if (!providesSamples_) {
      if (FAILED(MFCreateSample(&allocatedSample))) return false;
      ComPtr<IMFMediaBuffer> mb;
      if (FAILED(MFCreateMemoryBuffer(outBufSize_ > 0 ? outBufSize_ : (2 * 1024 * 1024), &mb))) return false;
      allocatedSample->AddBuffer(mb.Get());
      outData.pSample = allocatedSample.Get();
    }

    DWORD status = 0;
    HRESULT hr = mft_->ProcessOutput(0, 1, &outData, &status);
    if (outData.pEvents) {
      outData.pEvents->Release();
      outData.pEvents = nullptr;
    }
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> newType;
      if (SUCCEEDED(mft_->GetOutputAvailableType(outStreamId_, 0, &newType)) && newType) {
        mft_->SetOutputType(outStreamId_, newType.Get(), 0);
      }
      MFT_OUTPUT_STREAM_INFO info{};
      if (SUCCEEDED(mft_->GetOutputStreamInfo(outStreamId_, &info))) {
        providesSamples_ = (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
        if (info.cbSize > 0) outBufSize_ = info.cbSize;
      }
      continue;
    }
    if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
      return false;
    }
    if (FAILED(hr) || !outData.pSample) {
      lastError_ = hrTag("proc_out", hr);
      return false;
    }
    bool ok = extractSampleBytes(outData.pSample, outPacket);
    if (providesSamples_) {
      outData.pSample->Release();
    }
    return ok;
  }
  return false;
}

bool MfHardwareEncoder::processAsyncFrame(IMFSample* inputSample, std::vector<EncodedPacket>& outPackets) {
  if (!eventGen_ || !inputSample) return false;

  auto drainOne = [&]() {
    EncodedPacket pkt;
    if (drainOutputSync(pkt) && !pkt.data.empty()) {
      outPackets.push_back(std::move(pkt));
    }
  };

  for (int i = 0; i < 16; ++i) {
    ComPtr<IMFMediaEvent> evt;
    HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &evt);
    if (hr == MF_E_NO_EVENTS_AVAILABLE || FAILED(hr) || !evt) break;
    MediaEventType met = MEUnknown;
    evt->GetType(&met);
    if (met == METransformNeedInput) {
      ++pendingNeedInputCount_;
    } else if (met == METransformHaveOutput) {
      drainOne();
    } else if (met == MEError) {
      HRESULT statusHr = S_OK;
      evt->GetStatus(&statusHr);
      lastError_ = hrTag("me_err", statusHr);
      return false;
    }
  }

  // B1-2: Non-blocking async MFT wait with 150ms deadline + MFT_MESSAGE_COMMAND_FLUSH recovery (never block forever in GetEvent(0)).
  const auto needInputDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(150);
  while (pendingNeedInputCount_ <= 0) {
    ComPtr<IMFMediaEvent> evt;
    HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &evt);
    if (hr == MF_E_NO_EVENTS_AVAILABLE) {
      if (std::chrono::steady_clock::now() >= needInputDeadline) {
        mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        pendingNeedInputCount_ = 0;
        lastDrainTimedOut_ = true;
        lastError_ = "async_wait_timeout";
        return false;
      }
      if (drainTimer_) {
        LARGE_INTEGER due{};
        due.QuadPart = -10000LL; // 1.0ms
        SetWaitableTimer(drainTimer_, &due, 0, nullptr, nullptr, FALSE);
        WaitForSingleObject(drainTimer_, 2);
      } else {
        Sleep(1);
      }
      continue;
    }
    if (FAILED(hr) || !evt) break;
    MediaEventType met = MEUnknown;
    evt->GetType(&met);
    if (met == METransformNeedInput) {
      ++pendingNeedInputCount_;
    } else if (met == METransformHaveOutput) {
      drainOne();
    } else if (met == MEError) {
      HRESULT statusHr = S_OK;
      evt->GetStatus(&statusHr);
      lastError_ = hrTag("me_err", statusHr);
      return false;
    }
  }

  if (pendingNeedInputCount_ > 0) {
    HRESULT hr = mft_->ProcessInput(inStreamId_, inputSample, 0);
    if (SUCCEEDED(hr)) {
      --pendingNeedInputCount_;
      lastError_.clear();
    } else {
      lastError_ = hrTag("proc_in", hr);
      if (useD3dManager_) {
        useD3dManager_ = false;
        mft_->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
      }
    }
  }

  // Wait up to ~6ms in short slices for METransformHaveOutput so NVENC's 1-3ms
  // encoded packet is drained immediately on this frame instead of sleeping a full
  // 16.7ms frame interval before retrieval.
  const auto drainDeadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(6);
  for (int pollRound = 0; pollRound < 24; ++pollRound) {
    bool gotEvent = false;
    for (int i = 0; i < 8; ++i) {
      ComPtr<IMFMediaEvent> evt;
      HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &evt);
      if (hr == MF_E_NO_EVENTS_AVAILABLE || FAILED(hr) || !evt) break;
      gotEvent = true;
      MediaEventType met = MEUnknown;
      evt->GetType(&met);
      if (met == METransformNeedInput) {
        ++pendingNeedInputCount_;
      } else if (met == METransformHaveOutput) {
        drainOne();
      } else if (met == MEError) {
        HRESULT statusHr = S_OK;
        evt->GetStatus(&statusHr);
        lastError_ = hrTag("me_err", statusHr);
        return false;
      }
    }
    if (!outPackets.empty()) break;
    if (!gotEvent) {
      if (std::chrono::steady_clock::now() >= drainDeadline) break;
      if (drainTimer_) {
        LARGE_INTEGER due{};
        due.QuadPart = -5000LL; // 500 microseconds (high-resolution timer, avoids 15.6ms Sleep granularity)
        if (SetWaitableTimer(drainTimer_, &due, 0, nullptr, nullptr, FALSE)) {
          WaitForSingleObject(drainTimer_, 2);
        } else {
          Sleep(1);
        }
      } else {
        Sleep(1);
      }
    }
  }

  if (outPackets.empty()) {
    lastDrainTimedOut_ = true;
  }
  return !outPackets.empty();
}

bool MfHardwareEncoder::encodeNv12Texture(
    ID3D11Texture2D* nv12Tex,
    uint64_t ptsUs,
    uint64_t durationUs,
    std::vector<EncodedPacket>& outPackets) {
  if (!mft_ || !nv12Tex) return false;
  outPackets.clear();
  const auto encStart = std::chrono::steady_clock::now();
  lastEncodeMs_ = 0.0;
  lastDrainTimedOut_ = false;
  auto finishEncode = [&](bool ok) {
    lastEncodeMs_ = std::chrono::duration<double, std::milli>(
        std::chrono::steady_clock::now() - encStart).count();
    return ok;
  };

  if (forceIdrPending_.exchange(false) && codecApi_) {
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1);
  }

  ComPtr<IMFSample> sample;
  if (!createInputSample(nv12Tex, ptsUs, durationUs, sample)) {
    return finishEncode(false);
  }

  if (isAsync_) {
    return finishEncode(processAsyncFrame(sample.Get(), outPackets));
  }

  HRESULT hr = mft_->ProcessInput(inStreamId_, sample.Get(), 0);
  if (FAILED(hr)) {
    lastError_ = hrTag("proc_in", hr);
    if (useD3dManager_) {
      useD3dManager_ = false;
      mft_->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
    }
    return finishEncode(false);
  }
  lastError_.clear();
  EncodedPacket pkt;
  if (drainOutputSync(pkt) && !pkt.data.empty()) {
    outPackets.push_back(std::move(pkt));
    return finishEncode(true);
  }
  return finishEncode(false);
}

} // namespace airdesk
