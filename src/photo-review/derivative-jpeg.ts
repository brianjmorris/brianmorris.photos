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
  return derivativeJpegDetails(bytes).metadataOffset;
}

function derivativeJpegDetails(bytes: Uint8Array) {
  const invalid = () => new Error('The encoder returned an invalid JPEG.');
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalid();
  let offset = 2;
  let metadataOffset = offset;
  let inScan = false;
  let sawFrame = false;
  let fullChroma = false;
  let sawScan = false;
  const iccParts: Uint8Array[] = [];
  let iccCount = 0;
  let iccSeen = 0;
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
      if (!sawScan || offset !== bytes.length || iccSeen !== iccCount)
        throw invalid();
      return { metadataOffset, iccParts, fullChroma };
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
      if (marker === applicationMarker + 2) {
        const sequence = bytes[payload + 12];
        const count = bytes[payload + 13];
        if (iccParts[sequence - 1] || (iccCount && iccCount !== count))
          throw new Error('The JPEG ICC profile has conflicting segments.');
        iccCount = count;
        iccSeen++;
        iccParts[sequence - 1] = bytes.subarray(payload + 14, end);
      }
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === commentMarker) {
      throw new Error('Unexpected JPEG encoder metadata.');
    } else if (frameMarkers.has(marker)) {
      if (sawFrame) throw invalid();
      sawFrame = true;
      fullChroma =
        length === 17 &&
        bytes[payload + 5] === 3 &&
        [7, 10, 13].every((index) => bytes[payload + index] === 0x11);
    } else if (!codingMarkers.has(marker)) {
      throw invalid();
    }
    offset = end;
  }
  throw invalid();
}

export function readDerivativeIcc(bytes: Uint8Array) {
  const { iccParts } = derivativeJpegDetails(bytes);
  if (!iccParts.length) return null;
  const profile = new Uint8Array(
    iccParts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of iccParts) {
    profile.set(part, offset);
    offset += part.length;
  }
  return profile;
}

export function verifyFullChromaJpeg(bytes: Uint8Array) {
  if (!derivativeJpegDetails(bytes).fullChroma)
    throw new Error('The JPEG is missing full 4:4:4 colour sampling.');
}

export function embedDerivativeIcc(bytes: Uint8Array, profile: Uint8Array) {
  const { metadataOffset, iccParts } = derivativeJpegDetails(bytes);
  if (iccParts.length) throw new Error('The JPEG already has an ICC profile.');
  const partLimit = 65519;
  const count = Math.ceil(profile.length / partLimit);
  if (profile.length < 128 || count > 255)
    throw new Error('The output ICC profile has an invalid size.');
  const result = new Uint8Array(bytes.length + profile.length + 18 * count);
  const signature = new TextEncoder().encode('ICC_PROFILE\0');
  result.set(bytes.subarray(0, metadataOffset));
  let offset = metadataOffset;
  for (let index = 0; index < count; index++) {
    const part = profile.subarray(index * partLimit, (index + 1) * partLimit);
    const segmentLength = part.length + 16;
    result.set([0xff, 0xe2, segmentLength >> 8, segmentLength & 0xff], offset);
    result.set(signature, offset + 4);
    result.set([index + 1, count], offset + 16);
    result.set(part, offset + 18);
    offset += 18 + part.length;
  }
  result.set(bytes.subarray(metadataOffset), offset);
  return result;
}
