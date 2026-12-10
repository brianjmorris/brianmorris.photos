import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  DraftAttachmentRepository,
  draftAttachmentPrefix,
  type DraftAttachment,
  type DraftCleanupTrigger,
} from '../catalogue/draft-attachments.ts';
import { CatalogueError, invalid } from '../catalogue/model.ts';
import { publicationAssetKey } from '../catalogue/live-photos.ts';
import { CatalogueRepository } from '../catalogue/repository.ts';
import type { InventoryBucket } from '../catalogue/storage-inventory.ts';
import { INPUT_LIMITS, inspectJpeg } from '../photo-review/jpeg-input.ts';
import {
  heicMime,
  inspectQualifiedHeic,
  isHeicType,
} from '../photo-review/heic-input.ts';
import { collectionError, CollectionRequestError } from './collections.ts';

interface StoredJpeg {
  size: number;
  checksums: { sha256?: ArrayBuffer };
  httpMetadata?: { contentType?: string };
}

export interface DraftPhotoBucket extends InventoryBucket {
  head(key: string): Promise<StoredJpeg | null>;
  get(
    key: string,
    options?: { range: { offset: number; length: number } },
  ): Promise<{
    body: ReadableStream;
    size: number;
    httpMetadata?: { contentType?: string };
  } | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer,
    options: {
      onlyIf: { etagDoesNotMatch: string };
      sha256: string;
      httpMetadata: { contentType: string };
    },
  ): Promise<StoredJpeg | null>;
  delete(keys: string[]): Promise<void>;
}

declare const FixedLengthStream: new (
  bytes: number,
) => TransformStream<Uint8Array, Uint8Array>;

function key(id: string) {
  return draftAttachmentPrefix + id;
}

const thumbnailLimit = 256 * 1024;

function thumbnailKey(id: string) {
  return `${key(id)}/thumbnail`;
}

export async function writeAttachment<T>(
  repository: DraftAttachmentRepository,
  attachmentId: string,
  write: () => Promise<T>,
) {
  const writeId = await repository.startWrite(attachmentId, Date.now());
  if (!writeId)
    throw new CatalogueError(
      'conflict',
      'The attachment was removed or expired.',
    );
  try {
    return await write();
  } finally {
    await repository.finishWrite(attachmentId, writeId);
  }
}

async function boundedThumbnail(request: Request) {
  const raw = request.headers.get('Content-Length') ?? '';
  const size = Number(raw);
  if (
    request.headers.get('Content-Type') !== 'image/jpeg' ||
    !/^\d{1,6}$/.test(raw) ||
    size < 1 ||
    size > thumbnailLimit ||
    !request.body
  )
    invalid('Supply a JPEG thumbnail within 256 KiB.');
  const reader = request.body.getReader();
  const bytes = new Uint8Array(size);
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (received + value.length > size) {
      await reader.cancel();
      invalid('The thumbnail length does not match the upload.');
    }
    bytes.set(value, received);
    received += value.length;
  }
  if (received !== size)
    invalid('The thumbnail length does not match the upload.');
  const header = await inspectJpeg(new Blob([bytes])).catch(() =>
    invalid('Choose a valid JPEG thumbnail.'),
  );
  if (Math.max(header.width, header.height) > 320)
    invalid('The thumbnail must fit within 320 pixels.');
  return bytes.buffer;
}

export async function writeDraftThumbnail(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
  request: Request,
) {
  const attachment = await repository.get(photoId, Date.now());
  if (
    attachment?.state !== 'attached' ||
    attachment.sha256 !== request.headers.get('X-Photo-SHA256')
  )
    throw new CatalogueError('conflict', 'The attached JPEG has changed.');
  const bytes = await boundedThumbnail(request);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  await writeAttachment(repository, attachment.id, () =>
    bucket.put(thumbnailKey(attachment.id), bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      sha256: Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join(''),
      httpMetadata: { contentType: 'image/jpeg' },
    }),
  );
  return new Response(null, { status: 204 });
}

export async function readDraftThumbnail(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
) {
  const attachment = await repository.get(photoId, Date.now());
  if (attachment?.state !== 'attached')
    throw new CatalogueError('not_found', 'The thumbnail is unavailable.');
  const headers = {
    'Content-Type': 'image/jpeg',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  const preview = await bucket.get(thumbnailKey(attachment.id));
  if (preview && preview.size <= thumbnailLimit)
    return new Response(preview.body, {
      headers: { ...headers, 'Content-Length': String(preview.size) },
    });

  // Older attachments may serve a small image directly. Never request the
  // full original for a card when it exceeds the thumbnail byte budget.
  if (attachment.byte_length <= thumbnailLimit) {
    const original = await bucket.get(key(attachment.id));
    if (original && original.size <= thumbnailLimit) {
      const bytes = await new Response(original.body).arrayBuffer();
      const info = await inspectJpeg(new Blob([bytes])).catch(() => null);
      if (info && Math.max(info.width, info.height) <= 640)
        return new Response(bytes, { headers });
    }
  }
  throw new CatalogueError('not_found', 'The thumbnail is unavailable.');
}

function uploadDetails(request: Request) {
  const type = request.headers.get('Content-Type');
  if (type !== 'image/jpeg' && !isHeicType(type))
    invalid('Choose a JPEG or HEIC photograph.');
  const contentType = isHeicType(type) ? heicMime : 'image/jpeg';
  const length = request.headers.get('Content-Length');
  const size = Number(length);
  const sha256 = request.headers.get('X-Photo-SHA256');
  if (
    !length ||
    !/^\d{1,8}$/.test(length) ||
    !size ||
    size > INPUT_LIMITS.bytes
  )
    invalid('Choose a photo within the 40 MiB input limit.');
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256))
    invalid('The JPEG fingerprint is missing or invalid.');
  if (!request.body) invalid('The JPEG upload is empty.');
  return {
    size,
    sha256,
    contentType,
    body: request.body as ReadableStream<Uint8Array>,
  };
}

function matches(object: StoredJpeg | null, attachment: DraftAttachment) {
  if (!object?.checksums.sha256 || object.size !== attachment.byte_length)
    return false;
  const digest = new Uint8Array(object.checksums.sha256);
  return (
    Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    ) === attachment.sha256
  );
}

async function storeSource(
  bucket: DraftPhotoBucket,
  attachment: DraftAttachment,
  body: ReadableStream<Uint8Array>,
  contentType: string,
) {
  const length = attachment.byte_length;
  const header = new Uint8Array(Math.min(length, INPUT_LIMITS.headerBytes));
  let received = 0;
  let validationError: CatalogueError | undefined;
  const fail = (message: string): never => {
    validationError = new CatalogueError('invalid_input', message);
    throw validationError;
  };
  const checked = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        const prior = received;
        received += chunk.byteLength;
        if (received > length)
          fail('The JPEG length does not match the upload.');
        if (prior < header.length) {
          header.set(chunk.subarray(0, header.length - prior), prior);
          if (received >= header.length) {
            try {
              const prefix = new Blob([header]);
              if (isHeicType(contentType)) await inspectQualifiedHeic(prefix);
              else await inspectJpeg(prefix);
            } catch (error) {
              fail(
                error instanceof Error
                  ? error.message
                  : 'Invalid photo header.',
              );
            }
          }
        }
        controller.enqueue(chunk);
      },
      flush() {
        if (received !== length)
          fail('The JPEG length does not match the upload.');
      },
    }),
  );
  const fixed = new FixedLengthStream(length);
  const abort = new AbortController();
  const transfer = checked.pipeTo(fixed.writable, { signal: abort.signal });
  const store = bucket
    .put(key(attachment.id), fixed.readable, {
      onlyIf: { etagDoesNotMatch: '*' },
      sha256: attachment.sha256,
      httpMetadata: { contentType },
    })
    .then(
      (object) => {
        if (!object) abort.abort();
        return object;
      },
      (error) => {
        abort.abort();
        throw error;
      },
    );
  const [stored, transferred] = await Promise.allSettled([store, transfer]);
  if (validationError) throw validationError;
  if (stored.status === 'rejected') {
    if (/checksum|sha-?256.*(match|digest)/i.test(String(stored.reason)))
      invalid('The received JPEG did not match its fingerprint.');
    throw stored.reason;
  }
  if (stored.value && transferred.status === 'rejected')
    throw transferred.reason;
  return stored.value ?? (await bucket.head(key(attachment.id)));
}

const attachmentStatus = (status: 'attached' | 'none') =>
  Response.json({ status });

export async function draftPhotoApi(
  owner: unknown,
  db: CatalogueDatabase | undefined,
  bucket: DraftPhotoBucket | undefined,
  operation: (
    repository: DraftAttachmentRepository,
    storage: DraftPhotoBucket,
  ) => Promise<Response>,
) {
  if (!owner)
    return Response.json({ error: 'Sign-in required.' }, { status: 401 });
  try {
    if (!db || !bucket) throw new Error('Missing draft attachment storage.');
    return await operation(new DraftAttachmentRepository(db), bucket);
  } catch (cause) {
    const error = collectionError(cause);
    return Response.json(
      {
        error:
          error.status === 503
            ? 'Private photo storage is temporarily unavailable. Try again.'
            : error.message,
      },
      { status: error.status },
    );
  }
}

export async function writeDraftPhoto(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
  request: Request,
) {
  const upload = request.method === 'PUT' ? uploadDetails(request) : null;
  let attachment: DraftAttachment | null;
  if (upload) {
    const { exists, own, duplicate, ready } = await repository.reserve(
      photoId,
      upload.sha256,
      upload.size,
      Date.now(),
    );
    if (!exists) throw new CatalogueError('not_found', 'Draft unavailable.');
    if (ready)
      throw new CatalogueError(
        'conflict',
        'This photo already has a verified image set.',
      );
    if (duplicate && duplicate !== photoId) {
      return Response.json(
        {
          error: 'This exact photo belongs to another draft.',
          existingPhotoId: duplicate,
        },
        { status: 409 },
      );
    }
    if (!own || own.sha256 !== upload.sha256 || own.byte_length !== upload.size)
      throw new CatalogueError(
        'conflict',
        'Remove the current attachment or cancel its upload before attaching a different JPEG.',
      );
    attachment = own;
  } else {
    attachment = await repository.get(photoId, Date.now());
    if (!attachment)
      throw new CatalogueError(
        'not_found',
        'Choose a JPEG to attach to this draft.',
      );
  }
  let object = await bucket.head(key(attachment.id));
  if (attachment.state === 'attached') {
    if (!matches(object, attachment))
      throw new CatalogueError(
        'not_found',
        'The attached JPEG is unavailable.',
      );
    return attachmentStatus('attached');
  }
  if (!object && upload) {
    const pending = attachment;
    object = await writeAttachment(repository, pending.id, () =>
      storeSource(bucket, pending, upload.body, upload.contentType),
    );
  }
  if (!object)
    throw new CatalogueError(
      'conflict',
      'The upload did not finish. Choose the same JPEG to retry.',
    );
  if (!matches(object, attachment))
    throw new CatalogueError(
      'conflict',
      'The stored JPEG could not be verified. Cancel the upload and try again.',
    );
  if (!(await repository.promote(attachment, Date.now())))
    throw new CatalogueError(
      'conflict',
      'This upload was canceled or expired. Attach the JPEG again.',
    );
  return attachmentStatus('attached');
}

export async function readDraftPhoto(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
) {
  const attachment = await repository.get(photoId, Date.now());
  const photo =
    attachment?.state === 'attached'
      ? await bucket.get(key(attachment.id))
      : null;
  if (!attachment || !photo)
    throw new CatalogueError('not_found', 'The attached JPEG is unavailable.');
  return new Response(photo.body, {
    headers: {
      'Content-Type': isHeicType(photo.httpMetadata?.contentType ?? null)
        ? heicMime
        : 'image/jpeg',
      'Content-Length': String(photo.size),
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Photo-SHA256': attachment.sha256,
    },
  });
}

export async function readPrivateOriginal(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
) {
  const original = await repository.original(photoId);
  const photo = original && (await bucket.get(key(original.attachment_id)));
  if (!original || !photo || photo.size !== original.byte_length)
    throw new CatalogueError(
      'not_found',
      'The private original is unavailable.',
    );
  const heic = isHeicType(photo.httpMetadata?.contentType ?? null);
  return new Response(photo.body, {
    headers: {
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="${photoId}.${heic ? 'heic' : 'jpg'}"`,
      'Content-Type': heic ? heicMime : 'image/jpeg',
      'Content-Length': String(photo.size),
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Photo-SHA256': original.sha256,
    },
  });
}

export async function removeDraftPhoto(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
) {
  await repository.retire(photoId);
  try {
    await removeRetiredDraftFiles(repository, bucket, photoId);
  } catch {
    // The attachment is no longer available. Retired files stay eligible for cleanup.
  }
  return attachmentStatus('none');
}

export async function removeRetiredDraftFiles(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  photoId: string,
) {
  try {
    const retired = await repository.retiredIds(photoId);
    if (retired.length)
      await deleteRetiredAttachments(repository, bucket, retired);
    if (!(await repository.hasRetired(photoId))) return;
  } catch {
    // Preserve the retired rows until deletion can be confirmed.
  }
  throw new CollectionRequestError(
    503,
    'Draft file removal is pending. Retry in Manage Photos.',
  );
}

async function deleteRetiredAttachments(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  retired: string[],
) {
  const abandoned = await repository.retiredProcessingAssets(retired);
  const originals = await repository.originalIds(retired);
  const keys = [
    ...retired.flatMap((id) =>
      originals.has(id) ? [thumbnailKey(id)] : [key(id), thumbnailKey(id)],
    ),
    ...abandoned.map(({ photo_id, version, digest }) =>
      publicationAssetKey(photo_id, version, digest),
    ),
  ];
  for (let first = 0; first < keys.length; first += 24) {
    const batch = keys.slice(first, first + 24);
    await bucket.delete(batch);
    const objects = await Promise.all(batch.map((key) => bucket.head(key)));
    if (objects.some((object) => object !== null))
      throw new Error('A retired draft file is still stored.');
  }
  await repository.forgetRetired(retired);
}

export async function discardDraftPhoto(
  db: CatalogueDatabase | undefined,
  bucket: DraftPhotoBucket | undefined,
  photoId: string,
  expectedRevision: number,
) {
  if (!db || !bucket)
    throw new CollectionRequestError(
      503,
      'Private photo storage is unavailable. Try again.',
    );
  await new CatalogueRepository(db).discardPhotoDraft(
    photoId,
    expectedRevision,
  );
  await removeRetiredDraftFiles(
    new DraftAttachmentRepository(db),
    bucket,
    photoId,
  );
}

export async function cleanDraftPhotos(
  repository: DraftAttachmentRepository,
  bucket: DraftPhotoBucket,
  cursor?: string,
) {
  await repository.retireExpired(Date.now());
  const retired = await repository.retiredIds();
  if (retired.length)
    await deleteRetiredAttachments(repository, bucket, retired);
  const page = await bucket.list({
    prefix: draftAttachmentPrefix,
    limit: 32,
    cursor,
  });
  const attachmentId = (object: { key: string }) =>
    object.key.slice(draftAttachmentPrefix.length).replace(/\/thumbnail$/, '');
  const live = await repository.liveIds(page.objects.map(attachmentId));
  // Read retained originals after reading live uploads. The Ready transaction
  // can move an object from one query's result to the other's during cleanup.
  const originals = await repository.originalIds(
    page.objects.map(attachmentId),
  );
  const orphaned = page.objects.filter(
    (object) =>
      !live.has(attachmentId(object)) &&
      (object.key.endsWith('/thumbnail') ||
        !originals.has(attachmentId(object))),
  );
  if (orphaned.length)
    await bucket.delete(orphaned.map((object) => object.key));
  return {
    nextCursor: page.truncated ? page.cursor : null,
    moreRetired: retired.length === 32,
    scanned: page.objects.length,
    retiredKeys: retired.length,
    orphanedKeys: orphaned.length,
  };
}

export async function runDraftPhotoCleanup(
  db: CatalogueDatabase,
  bucket: DraftPhotoBucket,
  trigger: DraftCleanupTrigger,
) {
  const startedAt = Date.now();
  const repository = new DraftAttachmentRepository(db);
  try {
    const progress = await repository.cleanupProgress();
    if (!progress) throw new Error('Missing draft photo cleanup checkpoint.');
    const { nextCursor, ...summary } = await cleanDraftPhotos(
      repository,
      bucket,
      progress.cursor ?? undefined,
    );
    // Concurrent invocations can clean the same page. Only the current
    // revision can move the checkpoint past that page.
    const advanced = await repository.completeCleanup(
      progress.revision,
      nextCursor,
      trigger,
      startedAt,
      { ...summary, moreWork: nextCursor !== null || summary.moreRetired },
    );
    return { ...summary, advanced, scanComplete: nextCursor === null };
  } catch (error) {
    try {
      await repository.recordCleanupFailure(trigger, startedAt);
    } catch {
      // A D1 outage can prevent status recording. Preserve the original failure.
    }
    throw error;
  }
}
