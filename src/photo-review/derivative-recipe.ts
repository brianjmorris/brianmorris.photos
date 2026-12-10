export const derivativeRecipe = {
  version: 1,
  format: 'image/jpeg',
  colorSpace: 'srgb',
  metadata: 'encoder-jfif-icc-only',
  variants: [
    { longEdge: 320, quality: 0.82 },
    { longEdge: 640, quality: 0.84 },
    { longEdge: 1280, quality: 0.85 },
    { longEdge: 2400, quality: 0.85 },
  ],
  watermark: {
    version: 1,
    text: 'brianmorris.photos',
    scale: 0.035,
    opacity: 0.72,
  },
} as const;

export const watermarkPlacements = [
  'Top left',
  'Top center',
  'Top right',
  'Middle left',
  'Middle center',
  'Middle right',
  'Bottom left',
  'Bottom center',
  'Bottom right',
] as const;

export type WatermarkPlacement = (typeof watermarkPlacements)[number];

export function resolvedDerivativeRecipe(
  position: WatermarkPlacement | 'none',
) {
  return {
    ...derivativeRecipe,
    watermark:
      position === 'none' ? null : { ...derivativeRecipe.watermark, position },
  };
}

export function fitDerivative(width: number, height: number, longEdge: number) {
  const sourceEdge = Math.max(width, height);
  if (sourceEdge <= longEdge) return { width, height };
  let a = width;
  let b = height;
  while (b) [a, b] = [b, a % b];
  const step = sourceEdge / a;
  const exactEdge = longEdge - (longEdge % step);
  // Keep the exact ratio whenever a whole-pixel multiple fits the size cap.
  const scale = (exactEdge || longEdge) / sourceEdge;
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
}

export function derivativeGeometry(width: number, height: number) {
  return derivativeRecipe.variants
    .map(({ longEdge, quality }) => ({
      ...fitDerivative(width, height, longEdge),
      quality,
    }))
    .filter(
      (size, index, sizes) =>
        Math.min(size.width, size.height) >= 16 &&
        (size.width !== sizes[index - 1]?.width ||
          size.height !== sizes[index - 1]?.height),
    );
}

export interface DerivativeVariant {
  image: Blob;
  sha256: string;
  width: number;
  height: number;
  longEdge: number;
}

export interface PreparedDerivatives {
  sourceSha256: string;
  recipeSha256: string;
  suggestedPlacement: WatermarkPlacement;
  placement: WatermarkPlacement | 'none';
  variants: DerivativeVariant[];
}

export interface DerivativeRequest {
  image: Blob;
  sourceSha256: string;
  placement: WatermarkPlacement | 'auto' | 'none';
  strictImport?: boolean;
}
