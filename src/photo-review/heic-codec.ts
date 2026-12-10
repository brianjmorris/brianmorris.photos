import { embedDerivativeIcc } from './derivative-jpeg.ts';
import { inspectQualifiedHeic } from './heic-input.ts';

export function heicSurface(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', {
    alpha: false,
    colorSpace: 'display-p3',
  });
  if (
    !context ||
    !('getContextAttributes' in context) ||
    typeof context.getContextAttributes !== 'function' ||
    context.getContextAttributes()?.colorSpace !== 'display-p3'
  )
    throw new Error(
      'This browser cannot preserve Display P3. Use a browser with verified Display P3 processing.',
    );
  return { canvas, context };
}

export async function decodeHeic(image: Blob) {
  const { width, height, icc } = await inspectQualifiedHeic(image);
  const { canvas, context } = heicSurface(width, height);
  const pixels = new ImageData(width, height, { colorSpace: 'display-p3' });
  const { default: initHeif } =
    await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
  const { HeifDecoder } = await initHeif();
  const images = new HeifDecoder().decode(
    new Uint8Array(await image.arrayBuffer()),
  );
  try {
    const [primary] = images;
    if (
      images.length !== 1 ||
      primary.get_width() !== width ||
      primary.get_height() !== height
    )
      throw new Error(
        'The decoded HEIC does not match its inspected geometry.',
      );
    await new Promise<void>((resolve, reject) => {
      primary.display(pixels, (result) => {
        if (result) resolve();
        else reject(new Error('The HEIC pixels could not be decoded.'));
      });
    });
    context.putImageData(pixels, 0, 0);
    return { bitmap: canvas.transferToImageBitmap(), width, height, icc };
  } finally {
    for (const item of images) item.free();
    canvas.width = canvas.height = 1;
  }
}

export async function encodeImportDerivative(
  context: OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  icc: Uint8Array | null,
  colorSpace: PredefinedColorSpace,
) {
  const { default: encode } = await import('@jsquash/jpeg/encode.js');
  const { default: decode } = await import('@jsquash/jpeg/decode.js');
  const pixels = context.getImageData(0, 0, width, height, {
    colorSpace,
  });
  const encoded = await encode(pixels, {
    quality: 100,
    auto_subsample: false,
    chroma_subsample: 1,
  });
  const tagged = icc
    ? embedDerivativeIcc(new Uint8Array(encoded), icc)
    : new Uint8Array(encoded);
  if (tagged.byteLength > 4 * 1024 * 1024)
    throw new Error(
      'The best-quality JPEG exceeds the 4 MiB delivery limit. The photo was not saved as Ready.',
    );
  const roundTrip = await decode(encoded);
  if (roundTrip.width !== width || roundTrip.height !== height)
    throw new Error(
      'The JPEG verification returned different image dimensions.',
    );
  let outsideTolerance = 0;
  for (let index = 0; index < pixels.data.length; index += 4) {
    for (let channel = 0; channel < 3; channel++) {
      const difference = Math.abs(
        pixels.data[index + channel] - roundTrip.data[index + channel],
      );
      if (difference > 2) outsideTolerance++;
    }
  }
  if (outsideTolerance > width * height * 3 * 0.01)
    throw new Error(
      'The JPEG changed too many colour values. The photo was not saved as Ready.',
    );
  return new Blob([tagged], { type: 'image/jpeg' });
}
