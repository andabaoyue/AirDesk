#include "encoder_mf.h"

#include <mferror.h>
#include <propvarutil.h>
#include <cstring>

using Microsoft::WRL::ComPtr;

namespace airdesk {

namespace {

GUID codecToMfSubtype(const std::string& codec) {
  if (codec == "hevc" || codec == "h265") return MFVideoFormat_HEVC;
  if (codec == "av1") return MFVideoFormat_AV1;
  return MFVideoFormat_H264;
}

void setVariantUInt32(ICodecAPI* api, const GUID& key, UINT32 val) {
  if (!api) return;
  VARIANT v;
  VariantInit(&v);
  v.vt = VT_UI4;
  v.ulVal = val;
  api->SetValue(&key, &v);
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
  isAsync_ = false;
  providesSamples_ = false;
  pendingNeedInputCount_ = 0;
  outBufSize_ = 0;
}

bool MfHardwareEncoder::init(ID3D11Device* device, const MfEncoderConfig& cfg, std::string& errOut) {
  shutdown();
  if (!device || cfg.width < 64 || cfg.height < 64) {
    errOut = "mf_invalid_args";
    return false;
  }

  activeCodec_ = cfg.codec;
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

  // Bind D3D11 device manager for zero-copy GPU NV12 input
  if (SUCCEEDED(MFCreateDXGIDeviceManager(&resetToken_, &dxgiMgr_)) && dxgiMgr_) {
    if (SUCCEEDED(dxgiMgr_->ResetDevice(device, resetToken_))) {
      mft_->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(dxgiMgr_.Get()));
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
  const uint32_t bitrateBps = (cfg.bitrateKbps >= 4000 ? cfg.bitrateKbps : 40000) * 1000u;

  // Set ICodecAPI low-latency properties BEFORE SetOutputType (required by many HW MFTs)
  if (SUCCEEDED(mft_.As(&codecApi_)) && codecApi_) {
    setVariantBool(codecApi_.Get(), CODECAPI_AVLowLatencyMode, true);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_LowDelayVBR);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonMeanBitRate, bitrateBps);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonQualityVsSpeed, 30);
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncMPVGOPSize, fps * 2);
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
  hr = mft_->SetOutputType(outStreamId_, outType.Get(), 0);
  if (FAILED(hr)) {
    errOut = "mf_set_output_type_failed";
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
  hr = mft_->SetInputType(inStreamId_, inType.Get(), 0);
  if (FAILED(hr)) {
    errOut = "mf_set_input_type_failed";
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
  return true;
}

void MfHardwareEncoder::requestIdr() {
  forceIdrPending_.store(true);
}

bool MfHardwareEncoder::updateBitrateKbps(uint32_t bitrateKbps) {
  if (!codecApi_) return false;
  const uint32_t clamped = bitrateKbps < 4000 ? 4000 : (bitrateKbps > 100000 ? 100000 : bitrateKbps);
  setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncCommonMeanBitRate, clamped * 1000u);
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
    return false;
  }
  if (FAILED(hr) || !outData.pSample) {
    return false;
  }
  bool ok = extractSampleBytes(outData.pSample, outPacket);
  if (providesSamples_) {
    outData.pSample->Release();
  }
  return ok;
}

bool MfHardwareEncoder::processAsyncFrame(IMFSample* inputSample, std::vector<EncodedPacket>& outPackets) {
  if (!eventGen_ || !inputSample) return false;

  auto drainOne = [&]() {
    EncodedPacket pkt;
    if (drainOutputSync(pkt) && !pkt.data.empty()) {
      outPackets.push_back(std::move(pkt));
    }
  };

  // 1. Non-blocking drain of any pending events so NeedInput credits and outputs are never lost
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
      return false;
    }
  }

  // 2. If we have no NeedInput credit yet, wait for the next NeedInput (while draining any Output)
  for (int waitIter = 0; pendingNeedInputCount_ <= 0 && waitIter < 8; ++waitIter) {
    ComPtr<IMFMediaEvent> evt;
    HRESULT hr = eventGen_->GetEvent(0, &evt);
    if (FAILED(hr) || !evt) break;
    MediaEventType met = MEUnknown;
    evt->GetType(&met);
    if (met == METransformNeedInput) {
      ++pendingNeedInputCount_;
    } else if (met == METransformHaveOutput) {
      drainOne();
    } else if (met == MEError) {
      return false;
    }
  }

  // 3. Submit input frame if credit is available
  if (pendingNeedInputCount_ > 0) {
    HRESULT hr = mft_->ProcessInput(inStreamId_, inputSample, 0);
    if (SUCCEEDED(hr)) {
      --pendingNeedInputCount_;
    }
  }

  // 4. Non-blocking check for output produced by this or an earlier pipelined frame
  for (int i = 0; i < 8; ++i) {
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
      return false;
    }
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

  if (forceIdrPending_.exchange(false) && codecApi_) {
    setVariantUInt32(codecApi_.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1);
  }

  ComPtr<IMFMediaBuffer> dxgiBuf;
  HRESULT hr = MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nv12Tex, 0, FALSE, &dxgiBuf);
  if (FAILED(hr) || !dxgiBuf) return false;

  ComPtr<IMF2DBuffer> buf2d;
  if (SUCCEEDED(dxgiBuf.As(&buf2d)) && buf2d) {
    DWORD len = 0;
    if (SUCCEEDED(buf2d->GetContiguousLength(&len))) {
      dxgiBuf->SetCurrentLength(len);
    }
  }

  ComPtr<IMFSample> sample;
  if (FAILED(MFCreateSample(&sample)) || !sample) return false;
  sample->AddBuffer(dxgiBuf.Get());
  sample->SetSampleTime(static_cast<LONGLONG>(ptsUs * 10));
  sample->SetSampleDuration(static_cast<LONGLONG>(durationUs * 10));

  if (isAsync_) {
    return processAsyncFrame(sample.Get(), outPackets);
  }

  hr = mft_->ProcessInput(inStreamId_, sample.Get(), 0);
  if (FAILED(hr)) return false;
  EncodedPacket pkt;
  if (drainOutputSync(pkt) && !pkt.data.empty()) {
    outPackets.push_back(std::move(pkt));
    return true;
  }
  return false;
}

} // namespace airdesk
