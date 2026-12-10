import type {
  GalleryText,
  PhotoPublicationSnapshot,
  PublicationVariant,
} from '../catalogue/live-photos.ts';

export interface Preview {
  version: number;
  sealed: boolean;
  snapshot: PhotoPublicationSnapshot;
  strictJpeg: boolean;
}
export interface Status {
  baseVersion: number;
  live: { version: number | null; revision: number } | null;
  prepared: Preview | null;
  ready: Preview | null;
  gallery: GalleryText;
  hasOriginal: boolean;
  sourceRemovalPending: boolean;
}
export async function requestPublication<T>(
  path: string,
  signal: AbortSignal,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(path, {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
    ...init,
  });
  if (response.status === 204) return undefined as T;
  const type = response.headers.get('Content-Type');
  const result = type?.includes('application/json')
    ? await response.json()
    : null;
  if (!response.ok)
    throw new Error(
      result?.error ??
        'Publication could not continue. Check your sign-in and reload the photo.',
    );
  return result as T;
}

export function publicationPath(photoId: string) {
  return `/api/owner/photos/${encodeURIComponent(photoId)}/publication`;
}

export function postPublication<T>(
  path: string,
  body: unknown,
  signal: AbortSignal,
) {
  return requestPublication<T>(path, signal, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function stagePhotoDerivatives(
  path: string,
  plan: unknown,
  variants: readonly PublicationVariant[],
  images: readonly Blob[],
  signal: AbortSignal,
  onVariant: (index: number, total: number) => void,
) {
  const preview = await postPublication<Preview>(path, plan, signal);
  if (!preview.sealed) {
    for (const [index, asset] of variants.entries()) {
      signal.throwIfAborted();
      onVariant(index + 1, variants.length);
      await requestPublication(
        `${path}/${preview.version}/${asset.sha256}`,
        signal,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'image/jpeg' },
          body: images[index],
        },
      );
    }
  }
  return preview.version;
}
