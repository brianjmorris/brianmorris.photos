import {
  resolvedDerivativeRecipe,
  type DerivativeRequest,
  type PreparedDerivatives,
} from './derivative-recipe.ts';
import {
  createExportMetadata,
  embedExportMetadata,
  type ExportMetadataFields,
} from './derivative-metadata.ts';
import { INPUT_LIMITS } from './jpeg-input.ts';
import { isHeicType } from './heic-input.ts';

export async function prepareDraftDerivatives(
  url: string,
  placement: DerivativeRequest['placement'],
  signal: AbortSignal,
  onWatermarking?: () => void,
  strictImport = false,
): Promise<PreparedDerivatives> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  const contentType = response.headers.get('Content-Type');
  const sourceSha256 = response.headers.get('X-Photo-SHA256');
  const length = Number(response.headers.get('Content-Length'));
  if (
    !response.ok ||
    (contentType !== 'image/jpeg' && !isHeicType(contentType)) ||
    !sourceSha256 ||
    !/^[0-9a-f]{64}$/.test(sourceSha256) ||
    !Number.isInteger(length) ||
    length < 1 ||
    length > INPUT_LIMITS.bytes
  ) {
    await response.body?.cancel();
    throw new Error(
      'Could not read the private photo. Check the attachment and your sign-in.',
    );
  }
  const image = await response.blob();
  if (image.size !== length)
    throw new Error('The private photo download was incomplete.');
  return prepareDerivatives(
    image,
    sourceSha256,
    placement,
    signal,
    onWatermarking,
    strictImport,
  );
}

export function prepareDerivatives(
  image: Blob,
  sourceSha256: string,
  placement: DerivativeRequest['placement'],
  signal: AbortSignal,
  onWatermarking?: () => void,
  strictImport = false,
): Promise<PreparedDerivatives> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('./derivative.worker.ts', import.meta.url),
      { type: 'module' },
    );
    function stop() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      worker.terminate();
    }
    function abort() {
      stop();
      reject(signal.reason);
    }
    const timeout = setTimeout(() => {
      stop();
      reject(new Error('Preparing image sizes took too long. Try again.'));
    }, 60_000);
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => {
      stop();
      reject(new Error('This browser could not start the image processor.'));
    };
    worker.onmessage = ({
      data,
    }: MessageEvent<
      PreparedDerivatives | { error: string } | { stage: 'watermarking' }
    >) => {
      if ('stage' in data) {
        onWatermarking?.();
        return;
      }
      stop();
      if ('error' in data) reject(new Error(data.error));
      else resolve(data);
    };
    worker.postMessage({
      image,
      sourceSha256,
      placement,
      strictImport,
    } satisfies DerivativeRequest);
  });
}

export async function loadDraftExportMetadata(
  photoId: string,
  signal: AbortSignal,
) {
  const response = await fetch(
    `/api/owner/photos/${encodeURIComponent(photoId)}/export-metadata`,
    {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal,
    },
  );
  if (
    !response.ok ||
    !response.headers.get('Content-Type')?.includes('application/json')
  )
    throw new Error(
      'Could not load saved photo details. Check your sign-in and try again.',
    );
  return (await response.json()) as ExportMetadataFields;
}

async function hash(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

export async function finalizeDerivativeExports(
  result: PreparedDerivatives,
  metadata: ReturnType<typeof createExportMetadata>,
  signal: AbortSignal,
) {
  const recipe = {
    ...resolvedDerivativeRecipe(result.placement),
    exportMetadata: metadata.recipe,
  };
  const recipeSha256 = await hash(
    new TextEncoder().encode(
      JSON.stringify({ sourceSha256: result.sourceSha256, recipe }),
    ).buffer,
  );
  const images: Blob[] = [];
  const variants = [];
  for (const { image, sha256: encodedSha256, ...geometry } of result.variants) {
    signal.throwIfAborted();
    const exported = metadata.segment
      ? await embedExportMetadata(image, metadata.segment)
      : image;
    const sha256 = metadata.segment
      ? await hash(await exported.arrayBuffer())
      : encodedSha256;
    images.push(exported);
    variants.push({
      ...geometry,
      encodedSha256,
      sha256,
      filename: `photo-${geometry.width}x${geometry.height}-${sha256.slice(0, 12)}.jpg`,
      bytes: exported.size,
    });
  }
  return {
    images,
    manifest: {
      sourceSha256: result.sourceSha256,
      encodingRecipeSha256: result.recipeSha256,
      recipeSha256,
      recipe,
      variants,
    },
  };
}
