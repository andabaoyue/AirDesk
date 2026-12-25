#include "pipe_transport.h"
#include "amf1_protocol.h"

#include <cstring>

namespace airdesk {

PipeTransport::~PipeTransport() {
  close();
}

bool PipeTransport::connectAndAuthenticate(
    const std::string& pipeName,
    const std::string& secretHex,
    std::string& errOut) {
  close();
  std::vector<uint8_t> secretBytes;
  if (!hexToBytes(secretHex, secretBytes) || secretBytes.size() != 32) {
    errOut = "invalid_pipe_secret";
    return false;
  }

  std::wstring wPipe(pipeName.begin(), pipeName.end());
  HANDLE h = CreateFileW(wPipe.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) {
    errOut = "pipe_connect_failed";
    return false;
  }

  pipe_ = h;
  if (!writeAll(secretBytes.data(), secretBytes.size())) {
    close();
    errOut = "pipe_handshake_failed";
    return false;
  }
  return true;
}

bool PipeTransport::writeFrame(const uint8_t header24[24], const uint8_t* payload, size_t payloadLen) {
  if (!header24 || !payload || payloadLen == 0) return false;
  const size_t frameLen = kAmf1HeaderBytes + payloadLen;
  if (frameLen < kAmf1HeaderBytes || frameLen > kMaxFrameBytes) return false;

  std::lock_guard<std::mutex> lock(writeMutex_);
  if (pipe_ == INVALID_HANDLE_VALUE) return false;

  scratch_.resize(4 + frameLen);
  writeU32LE(scratch_.data(), static_cast<uint32_t>(frameLen));
  std::memcpy(scratch_.data() + 4, header24, kAmf1HeaderBytes);
  std::memcpy(scratch_.data() + 4 + kAmf1HeaderBytes, payload, payloadLen);
  return writeAll(scratch_.data(), scratch_.size());
}

bool PipeTransport::writeAll(const uint8_t* data, size_t len) {
  size_t offset = 0;
  while (offset < len) {
    DWORD written = 0;
    const DWORD chunk = static_cast<DWORD>(len - offset);
    if (!WriteFile(pipe_, data + offset, chunk, &written, nullptr) || written == 0) {
      return false;
    }
    offset += written;
  }
  return true;
}

void PipeTransport::close() {
  std::lock_guard<std::mutex> lock(writeMutex_);
  if (pipe_ != INVALID_HANDLE_VALUE) {
    CloseHandle(pipe_);
    pipe_ = INVALID_HANDLE_VALUE;
  }
}

} // namespace airdesk
