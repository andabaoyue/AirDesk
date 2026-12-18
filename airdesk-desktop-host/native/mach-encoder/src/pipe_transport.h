#pragma once

#include <windows.h>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

namespace airdesk {

class PipeTransport {
 public:
  PipeTransport() = default;
  ~PipeTransport();

  PipeTransport(const PipeTransport&) = delete;
  PipeTransport& operator=(const PipeTransport&) = delete;

  bool connectAndAuthenticate(const std::string& pipeName, const std::string& secretHex, std::string& errOut);
  bool writeFrame(const uint8_t header24[24], const uint8_t* payload, size_t payloadLen);
  void close();
  bool isOpen() const { return pipe_ != INVALID_HANDLE_VALUE; }

 private:
  bool writeAll(const uint8_t* data, size_t len);

  HANDLE pipe_ = INVALID_HANDLE_VALUE;
  std::mutex writeMutex_;
  std::vector<uint8_t> scratch_;
};

} // namespace airdesk
