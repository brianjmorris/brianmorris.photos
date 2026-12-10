import { heicMime, isHeicFile } from './heic-input.ts';

export class ReviewRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly existingPhotoId?: string,
  ) {
    super(message);
  }
}
export async function request<T>(url: string, body?: unknown): Promise<T> {
  return reviewRequest<T>(
    url,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
}
export async function reviewRequest<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    ...init,
  });
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('application/json'))
    throw new ReviewRequestError(
      'Your sign-in may have expired. Keep this tab open and sign in again in another tab.',
      response.status,
    );
  const data = await response.json();
  if (!response.ok)
    throw new ReviewRequestError(
      data.error ?? 'Draft details could not be saved. Try again.',
      response.status,
      typeof data.existingPhotoId === 'string'
        ? data.existingPhotoId
        : undefined,
    );
  return data as T;
}

export function photoDraftUrl(photoId: string) {
  return `/api/owner/photos/${encodeURIComponent(photoId)}`;
}

export function attachmentUrl(photoId: string) {
  return photoDraftUrl(photoId) + '/attachment';
}

export function originalUrl(photoId: string) {
  return photoDraftUrl(photoId) + '/original';
}

export function uploadDraftJpeg(
  photoId: string,
  file: File,
  hash: string,
  allowHeic = false,
) {
  return reviewRequest<{ status: 'attached' | 'none' }>(
    attachmentUrl(photoId),
    {
      method: 'PUT',
      body: file,
      headers: {
        'Content-Type': allowHeic && isHeicFile(file) ? heicMime : 'image/jpeg',
        'X-Photo-SHA256': hash,
      },
    },
  );
}

export async function uploadDraftThumbnail(
  photoId: string,
  thumbnail: Blob,
  hash: string,
) {
  // The source is already saved. Preview failure does not invalidate it.
  await fetch(photoDraftUrl(photoId) + '/thumbnail', {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg', 'X-Photo-SHA256': hash },
    body: thumbnail,
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}
