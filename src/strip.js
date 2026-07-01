function stripImageMetadataBytes(bytes, mimeType = '') {
  if (isPngBytes(bytes)) {
    return {
      bytes: stripPngMetadata(bytes),
      type: 'image/png',
      preservedEncoding: true,
    };
  }

  if (isJpegBytes(bytes)) {
    return {
      bytes: stripJpegMetadata(bytes),
      type: 'image/jpeg',
      preservedEncoding: true,
    };
  }

  if (isWebpBytes(bytes)) {
    return {
      bytes: stripWebpMetadata(bytes),
      type: 'image/webp',
      preservedEncoding: true,
    };
  }

  return null;
}

function stripPngMetadata(bytes) {
  if (!isPngBytes(bytes)) return bytes;

  const chunks = [bytes.slice(0, 8)];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = chunkType(bytes, offset + 4);
    const end = offset + 12 + length;
    if (end > bytes.length) return bytes;

    if (isCriticalPngChunk(type) || isPixelRequiredPngChunk(type)) {
      chunks.push(bytes.slice(offset, end));
    }

    offset = end;
    if (type === 'IEND') break;
  }

  return concatenateBytes(chunks, bytes);
}

function stripJpegMetadata(bytes) {
  if (!isJpegBytes(bytes)) return bytes;

  const chunks = [bytes.slice(0, 2)];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      chunks.push(bytes.slice(offset));
      break;
    }

    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;

    const marker = bytes[offset];
    offset += 1;

    if (marker === 0xda) {
      if (offset + 2 > bytes.length) break;
      const segmentLength = view.getUint16(offset, false);
      const scanEnd = offset + segmentLength;
      if (scanEnd > bytes.length) break;
      chunks.push(bytes.slice(markerStart));
      break;
    }

    if (marker === 0xd9) {
      chunks.push(bytes.slice(markerStart, offset));
      break;
    }

    if (marker >= 0xd0 && marker <= 0xd7) {
      chunks.push(bytes.slice(markerStart, offset));
      continue;
    }

    if (offset + 2 > bytes.length) break;
    const segmentLength = view.getUint16(offset, false);
    const segmentEnd = offset + segmentLength;
    if (segmentLength < 2 || segmentEnd > bytes.length) break;

    if (!isJpegMetadataMarker(marker)) {
      chunks.push(bytes.slice(markerStart, segmentEnd));
    }

    offset = segmentEnd;
  }

  return concatenateBytes(chunks, bytes);
}

function stripWebpMetadata(bytes) {
  if (!isWebpBytes(bytes)) return bytes;

  const chunks = [bytes.slice(0, 12)];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;

  while (offset + 8 <= bytes.length) {
    const type = chunkType(bytes, offset);
    const length = view.getUint32(offset + 4, true);
    const end = offset + 8 + length + (length % 2);
    if (end > bytes.length) return bytes;

    if (!isWebpMetadataChunk(type)) {
      if (type === 'VP8X') {
        const chunk = bytes.slice(offset, end);
        chunk[8] &= ~0x2c;
        chunks.push(chunk);
      } else {
        chunks.push(bytes.slice(offset, end));
      }
    }

    offset = end;
  }

  const stripped = concatenateBytes(chunks, bytes);
  const viewOut = new DataView(stripped.buffer, stripped.byteOffset, stripped.byteLength);
  viewOut.setUint32(4, stripped.byteLength - 8, true);
  return stripped;
}

function chunkType(bytes, start) {
  return String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3]);
}

function isCriticalPngChunk(type) {
  return type[0] >= 'A' && type[0] <= 'Z';
}

function isPixelRequiredPngChunk(type) {
  return ['acTL', 'fcTL', 'fdAT', 'tRNS'].includes(type);
}

function isJpegMetadataMarker(marker) {
  return marker === 0xfe || (marker >= 0xe1 && marker <= 0xed) || marker === 0xef;
}

function isWebpMetadataChunk(type) {
  return ['EXIF', 'XMP ', 'ICCP', 'C2PA'].includes(type);
}

function isPngBytes(bytes) {
  return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
    (byte, index) => bytes[index] === byte,
  );
}

function isJpegBytes(bytes) {
  return bytes[0] === 0xff && bytes[1] === 0xd8;
}

function isWebpBytes(bytes) {
  return chunkType(bytes, 0) === 'RIFF' && chunkType(bytes, 8) === 'WEBP';
}

function concatenateBytes(chunks, fallback) {
  if (!chunks.length) return fallback;

  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const combined = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return combined;
}

export { stripImageMetadataBytes };
