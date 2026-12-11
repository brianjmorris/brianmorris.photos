import { verifyDerivativeJpeg } from './derivative-jpeg.ts';
import {
  derivativeRecipe,
  derivativeGeometry,
  resolvedDerivativeRecipe,
  type DerivativeRequest,
  type DerivativeVariant,
  type PreparedDerivatives,
} from './derivative-recipe.ts';
import { drawWatermark, suggestWatermark } from './derivative-watermark.ts';
import { inspectImportJpeg, inspectJpeg } from './jpeg-input.ts';
import { isHeicType } from './heic-input.ts';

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
    if ((await sha256(await image.arrayBuffer())) !== sourceSha256)
      throw new Error('The attached photo failed its fingerprint check.');
    const heic = isHeicType(image.type);
    const strict = heic || data.strictImport;
    const codec = strict ? await import('./heic-codec.ts') : null;
    const source = heic ? await codec!.decodeHeic(image) : null;
    bitmap = source?.bitmap;
    const colour =
      !source && data.strictImport ? await inspectImportJpeg(image) : null;
    const header = source ? null : (colour ?? (await inspectJpeg(image)));
    const rotated = (header?.orientation ?? 1) >= 5;
    const width = source?.width ?? (rotated ? header!.height : header!.width);
    const height = source?.height ?? (rotated ? header!.width : header!.height);
    const geometry = derivativeGeometry(width, height);
    const largest = geometry.at(-1);
    if (!largest)
      throw new Error('This photo is too narrow to apply a legible watermark.');
    const primary =
      colour?.thumbnailOffset === undefined
        ? image
        : image.slice(0, colour.thumbnailOffset, 'image/jpeg');
    bitmap ??= await createImageBitmap(primary, {
      imageOrientation: 'from-image',
      colorSpaceConversion: 'default',
      ...(!strict
        ? {
            resizeWidth: largest.width,
            resizeHeight: largest.height,
            resizeQuality: 'high',
          }
        : {}),
    });
    if (
      !source &&
      (bitmap.width !== (strict ? width : largest.width) ||
        bitmap.height !== (strict ? height : largest.height))
    )
      throw new Error('Decoded dimensions disagree with the JPEG orientation.');

    const colorSpace =
      source || colour?.colorSpace === 'display-p3'
        ? 'display-p3'
        : derivativeRecipe.colorSpace;
    const surface =
      colorSpace === 'display-p3'
        ? codec!.heicSurface(largest.width, largest.height)
        : null;
    canvas =
      surface?.canvas ?? new OffscreenCanvas(largest.width, largest.height);
    const context =
      surface?.context ??
      canvas.getContext('2d', {
        alpha: false,
        colorSpace: derivativeRecipe.colorSpace,
      });
    if (
      !context ||
      !('getContextAttributes' in context) ||
      typeof context.getContextAttributes !== 'function' ||
      context.getContextAttributes()?.colorSpace !== colorSpace
    )
      throw new Error('This browser could not prepare sRGB output.');

    const suggestedPlacement = suggestWatermark(bitmap);
    const placement =
      data.placement === 'auto' ? suggestedPlacement : data.placement;
    const variants: DerivativeVariant[] = [];
    globalThis.postMessage({ stage: 'watermarking' });
    // Try the largest import rendition first so oversized images fail before more encoding.
    for (const size of strict ? [...geometry].reverse() : geometry) {
      canvas.width = size.width;
      canvas.height = size.height;
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, size.width, size.height);
      if (placement !== 'none')
        drawWatermark(context, placement, size.width, size.height);
      const encoded = codec
        ? await codec.encodeImportDerivative(
            context,
            size.width,
            size.height,
            source?.icc ?? colour?.icc ?? null,
            colorSpace,
          )
        : await canvas.convertToBlob({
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
    if (strict) variants.reverse();
    const recipeSha256 = await sha256(
      new TextEncoder().encode(
        JSON.stringify({
          sourceSha256,
          recipe: resolvedDerivativeRecipe(placement),
          ...(strict
            ? { profile: colorSpace, encoder: 'MozJPEG q100 4:4:4' }
            : {}),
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
