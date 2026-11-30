const scanMarker = 0xda;
const endMarker = 0xd9;
const applicationMarker = 0xe0;
const commentMarker = 0xfe;
const frameMarkers = new Set([0xc0, 0xc1, 0xc2]);
const codingMarkers = new Set([0xc4, 0xdb, 0xdd, scanMarker]);
const text = new TextDecoder();

// Canvas writes fresh JPEGs. Permit encoder-generated JFIF and ICC framing
// and reject every other application segment, even between scans.
export function verifyDerivativeJpeg(bytes: Uint8Array): number {
  const invalid = () => new Error('The encoder returned an invalid JPEG.');
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalid();
  let offset = 2;
  let metadataOffset = offset;
  let inScan = false;
  let sawFrame = false;
  let sawScan = false;
  while (offset < bytes.length) {
    if (inScan) {
      offset = bytes.indexOf(0xff, offset);
      if (offset < 0) throw invalid();
    } else if (bytes[offset] !== 0xff) {
      throw invalid();
    }
    const markerStart = offset;
    do offset++;
    while (bytes[offset] === 0xff);
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)))
      continue;
    inScan = marker === scanMarker;
    if (inScan) {
      if (!sawFrame) throw invalid();
      sawScan = true;
    }
    if (marker === endMarker) {
      if (!sawScan || offset !== bytes.length) throw invalid();
      return metadataOffset;
    }
    if (marker < 0xc0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7))
      throw invalid();
    const length = bytes[offset] * 256 + bytes[offset + 1];
    const end = offset + length;
    if (!Number.isInteger(length) || length < 2 || end > bytes.length)
      throw invalid();
    const payload = offset + 2;
    if (marker === applicationMarker || marker === applicationMarker + 2) {
      const allowed =
        marker === applicationMarker
          ? length === 16 &&
            text.decode(bytes.subarray(payload, payload + 5)) === 'JFIF\0' &&
            bytes[end - 2] === 0 &&
            bytes[end - 1] === 0
          : length > 16 &&
            text.decode(bytes.subarray(payload, payload + 12)) ===
              'ICC_PROFILE\0' &&
            bytes[payload + 12] > 0 &&
            bytes[payload + 12] <= bytes[payload + 13];
      if (!allowed) throw new Error('Unexpected JPEG encoder metadata.');
      if (marker === applicationMarker && markerStart === 2)
        metadataOffset = end;
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === commentMarker) {
      throw new Error('Unexpected JPEG encoder metadata.');
    } else if (frameMarkers.has(marker)) {
      if (sawFrame) throw invalid();
      sawFrame = true;
    } else if (!codingMarkers.has(marker)) {
      throw invalid();
    }
    offset = end;
  }
  throw invalid();
}
