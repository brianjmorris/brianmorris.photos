import { verifyDerivativeJpeg } from './derivative-jpeg.ts';
import {
  derivativeRecipe,
  fitDerivative,
  resolvedDerivativeRecipe,
  type DerivativeRequest,
  type DerivativeVariant,
  type PreparedDerivatives,
} from './derivative-recipe.ts';
import { drawWatermark, suggestWatermark } from './derivative-watermark.ts';
import { inspectJpeg } from './jpeg-input.ts';

async function sha256(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

globalThis.onmessage = async ({ data }: MessageEvent<DerivativeRequest>) => {
  let bitmap: ImageBitmap | undefined;
  let canvas: OffscreenCanvas | undefined;
  try {
    const { image, sourceSha256 } = data;
    const header = await inspectJpeg(image);
    if ((await sha256(await image.arrayBuffer())) !== sourceSha256)
      throw new Error('The attached JPEG failed its fingerprint check.');

    const rotated = header.orientation >= 5;
    const width = rotated ? header.height : header.width;
    const height = rotated ? header.width : header.height;
    const geometry = derivativeRecipe.variants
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
    const largest = geometry.at(-1);
    if (!largest)
      throw new Error('This photo is too narrow to apply a legible watermark.');
    bitmap = await createImageBitmap(image, {
      imageOrientation: 'from-image',
      colorSpaceConversion: 'default',
      resizeWidth: largest.width,
      resizeHeight: largest.height,
      resizeQuality: 'high',
    });
    if (bitmap.width !== largest.width || bitmap.height !== largest.height)
      throw new Error('Decoded dimensions disagree with the JPEG orientation.');

    canvas = new OffscreenCanvas(largest.width, largest.height);
    const context = canvas.getContext('2d', {
      alpha: false,
      colorSpace: derivativeRecipe.colorSpace,
    });
    if (
      !context ||
      !('getContextAttributes' in context) ||
      typeof context.getContextAttributes !== 'function' ||
      context.getContextAttributes()?.colorSpace !== derivativeRecipe.colorSpace
    )
      throw new Error('This browser could not prepare sRGB output.');

    const suggestedPlacement = suggestWatermark(bitmap);
    const placement =
      data.placement === 'auto' ? suggestedPlacement : data.placement;
    const variants: DerivativeVariant[] = [];
    for (const size of geometry) {
      canvas.width = size.width;
      canvas.height = size.height;
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, size.width, size.height);
      drawWatermark(context, placement, size.width, size.height);
      const encoded = await canvas.convertToBlob({
        type: derivativeRecipe.format,
        quality: size.quality,
      });
      if (encoded.type !== derivativeRecipe.format)
        throw new Error('This browser could not encode JPEG output.');
      const bytes = await encoded.arrayBuffer();
      verifyDerivativeJpeg(new Uint8Array(bytes));
      const output = await inspectJpeg(encoded);
      if (
        output.width !== size.width ||
        output.height !== size.height ||
        output.orientation !== 1
      )
        throw new Error(
          'The encoded JPEG did not preserve its intended geometry.',
        );
      variants.push({
        image: encoded,
        sha256: await sha256(bytes),
        width: size.width,
        height: size.height,
        longEdge: Math.max(size.width, size.height),
      });
    }
    const recipeSha256 = await sha256(
      new TextEncoder().encode(
        JSON.stringify({
          sourceSha256,
          recipe: resolvedDerivativeRecipe(placement),
        }),
      ).buffer,
    );
    globalThis.postMessage({
      sourceSha256,
      recipeSha256,
      suggestedPlacement,
      placement,
      variants,
    } satisfies PreparedDerivatives);
  } catch (error) {
    globalThis.postMessage({
      error:
        error instanceof Error ? error.message : 'JPEG preparation failed.',
    });
  } finally {
    bitmap?.close();
    if (canvas) canvas.width = canvas.height = 1;
  }
};
