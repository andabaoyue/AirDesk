'use strict';

const MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB hard cap
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function toBuffer(rawData) {
  if (!rawData) return null;
  if (Buffer.isBuffer(rawData)) return rawData;
  if (rawData instanceof ArrayBuffer) return Buffer.from(new Uint8Array(rawData));
  if (ArrayBuffer.isView(rawData)) {
    return Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);
  }
  return null;
}

function isValidPngBuffer(rawData, maxBytes = MAX_CLIPBOARD_IMAGE_BYTES) {
  const buf = toBuffer(rawData);
  if (!buf || buf.length < PNG_MAGIC.length || buf.length > maxBytes) return false;
  return buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

function readClipboardImagePng(clipboardApi, maxBytes = MAX_CLIPBOARD_IMAGE_BYTES) {
  if (!clipboardApi || typeof clipboardApi.readImage !== 'function') {
    return { ok: false, empty: true, reason: 'clipboard_unavailable' };
  }
  const img = clipboardApi.readImage();
  if (!img || typeof img.isEmpty !== 'function' || img.isEmpty()) {
    return { ok: true, empty: true };
  }
  const buf = img.toPNG();
  if (!buf || buf.length === 0) {
    return { ok: true, empty: true };
  }
  if (buf.length > maxBytes) {
    return {
      ok: false,
      empty: false,
      reason: 'image_too_large',
      bytes: buf.length,
      maxBytes,
    };
  }
  return {
    ok: true,
    empty: false,
    mime: 'image/png',
    bytes: buf.length,
    buffer: buf,
  };
}

function writeClipboardImagePng(
  clipboardApi,
  nativeImageApi,
  rawData,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES
) {
  if (
    !clipboardApi ||
    typeof clipboardApi.writeImage !== 'function' ||
    !nativeImageApi ||
    typeof nativeImageApi.createFromBuffer !== 'function'
  ) {
    return { ok: false, reason: 'clipboard_unavailable' };
  }
  const buf = toBuffer(rawData);
  if (!buf || buf.length === 0) {
    return { ok: false, reason: 'empty_buffer' };
  }
  if (buf.length > maxBytes) {
    return { ok: false, reason: 'image_too_large', bytes: buf.length, maxBytes };
  }
  if (!isValidPngBuffer(buf, maxBytes)) {
    return { ok: false, reason: 'invalid_png_magic' };
  }
  const img = nativeImageApi.createFromBuffer(buf);
  if (!img || typeof img.isEmpty !== 'function' || img.isEmpty()) {
    return { ok: false, reason: 'invalid_png_image' };
  }
  clipboardApi.writeImage(img);
  return { ok: true, bytes: buf.length };
}

module.exports = {
  MAX_CLIPBOARD_IMAGE_BYTES,
  PNG_MAGIC,
  isValidPngBuffer,
  readClipboardImagePng,
  writeClipboardImagePng,
};
