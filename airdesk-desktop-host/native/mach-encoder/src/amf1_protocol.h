#pragma once

#include <cstdint>
#include <cstddef>
#include <string>
#include <vector>

namespace airdesk {

constexpr uint8_t kAmf1Magic0 = 0x41; // 'A'
constexpr uint8_t kAmf1Magic1 = 0x4D; // 'M'
constexpr uint8_t kAmf1Version = 0x01;
constexpr size_t kAmf1HeaderBytes = 24;
constexpr size_t kMaxFrameBytes = 8 * 1024 * 1024;

constexpr uint8_t kFlagKeyframe = 1 << 0;
constexpr uint8_t kFlagHasConfig = 1 << 1;
constexpr uint8_t kFlagChroma444 = 1 << 2;
constexpr uint8_t kFlagBitDepth10 = 1 << 3;
constexpr uint8_t kFlagFullRange = 1 << 4;

inline uint8_t codecNameToId(const std::string& codec) {
  if (codec == "hevc" || codec == "h265") return 1;
  if (codec == "av1") return 2;
  return 0; // h264
}

inline void writeU16LE(uint8_t* dst, uint16_t v) {
  dst[0] = static_cast<uint8_t>(v & 0xff);
  dst[1] = static_cast<uint8_t>((v >> 8) & 0xff);
}

inline void writeU32LE(uint8_t* dst, uint32_t v) {
  dst[0] = static_cast<uint8_t>(v & 0xff);
  dst[1] = static_cast<uint8_t>((v >> 8) & 0xff);
  dst[2] = static_cast<uint8_t>((v >> 16) & 0xff);
  dst[3] = static_cast<uint8_t>((v >> 24) & 0xff);
}

inline void writeU64LE(uint8_t* dst, uint64_t v) {
  for (int i = 0; i < 8; ++i) {
    dst[i] = static_cast<uint8_t>((v >> (i * 8)) & 0xff);
  }
}

inline bool packAmf1Header(
    uint8_t* out24,
    uint8_t flags,
    uint32_t frameId,
    uint16_t fragIndex,
    uint16_t fragCount,
    uint64_t ptsUs,
    uint16_t width,
    uint16_t height) {
  if (!out24 || fragCount < 1 || fragIndex >= fragCount) return false;
  out24[0] = kAmf1Magic0;
  out24[1] = kAmf1Magic1;
  out24[2] = kAmf1Version;
  out24[3] = flags;
  writeU32LE(out24 + 4, frameId);
  writeU16LE(out24 + 8, fragIndex);
  writeU16LE(out24 + 10, fragCount);
  writeU64LE(out24 + 12, ptsUs);
  writeU16LE(out24 + 20, width);
  writeU16LE(out24 + 22, height);
  return true;
}

inline bool hexToBytes(const std::string& hex, std::vector<uint8_t>& out) {
  if (hex.size() % 2 != 0) return false;
  out.clear();
  out.reserve(hex.size() / 2);
  auto hexVal = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
  };
  for (size_t i = 0; i < hex.size(); i += 2) {
    int hi = hexVal(hex[i]);
    int lo = hexVal(hex[i + 1]);
    if (hi < 0 || lo < 0) return false;
    out.push_back(static_cast<uint8_t>((hi << 4) | lo));
  }
  return true;
}

} // namespace airdesk
