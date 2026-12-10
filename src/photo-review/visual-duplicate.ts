// A difference hash records the direction of neighboring luminance changes.
// Low-contrast images carry too little information for a useful comparison.
export function imageDifferenceHash(rgba: Uint8ClampedArray): string | null {
  const values = Array.from({ length: 72 }, (_, index) => {
    const offset = index * 4;
    return (
      (rgba[offset] * 299 + rgba[offset + 1] * 587 + rgba[offset + 2] * 114) /
      1000
    );
  });
  if (Math.max(...values) - Math.min(...values) < 24) return null;
  let bits = 0n;
  let differences = 0;
  let descending = 0;
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const offset = row * 9 + column;
      const left = values[offset],
        right = values[offset + 1];
      if (Math.abs(left - right) >= 4) differences++;
      if (left > right) descending++;
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return differences >= 16 && descending >= 6 && descending <= 58
    ? bits.toString(16).padStart(16, '0')
    : null;
}

export function visualDistance(first: string, second: string): number {
  let bits = BigInt('0x' + first) ^ BigInt('0x' + second);
  let distance = 0;
  while (bits) {
    bits &= bits - 1n;
    distance++;
  }
  return distance;
}
