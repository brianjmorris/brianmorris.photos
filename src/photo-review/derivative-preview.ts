import type {
  DerivativeRequest,
  PreparedDerivatives,
} from './derivative-recipe.ts';
import { INPUT_LIMITS } from './jpeg-input.ts';

export async function prepareDraftDerivatives(
  url: string,
  placement: DerivativeRequest['placement'],
  signal: AbortSignal,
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
    contentType !== 'image/jpeg' ||
    !sourceSha256 ||
    !/^[0-9a-f]{64}$/.test(sourceSha256) ||
    !Number.isInteger(length) ||
    length < 1 ||
    length > INPUT_LIMITS.bytes
  ) {
    await response.body?.cancel();
    throw new Error(
      'Could not read the private JPEG. Check the attachment and your sign-in.',
    );
  }
  const image = await response.blob();
  if (image.size !== length)
    throw new Error('The private JPEG download was incomplete.');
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
    }: MessageEvent<PreparedDerivatives | { error: string }>) => {
      stop();
      if ('error' in data) reject(new Error(data.error));
      else resolve(data);
    };
    worker.postMessage({
      image,
      sourceSha256,
      placement,
    } satisfies DerivativeRequest);
  });
}
