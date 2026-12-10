import { useEffect, useId, useRef, useState } from 'react';
import type { ImportBatch, ImportItem } from '../../catalogue/photo-imports.ts';
import {
  processImportedPhoto,
  type ImportProcessingStage,
} from '../../photo-review/import-processing.ts';
import type { ReviewDraft } from '../../photo-review/model.ts';
import { previewFile } from '../../photo-review/preview.ts';
import {
  photoDraftUrl,
  request,
  reviewRequest,
  ReviewRequestError,
  uploadDraftJpeg,
  uploadDraftThumbnail,
} from '../../photo-review/requests.ts';
import './PhotoImportDialog.css';

const batchLimit = 30;
const importPath = '/api/owner/photo-imports';

type ImportStatus =
  | 'Checking'
  | 'Queued'
  | 'Unsupported photo'
  | 'Duplicate in this batch'
  | 'Resolving duplicate'
  | 'Creating draft'
  | 'Uploading'
  | ImportProcessingStage
  | 'Ready'
  | 'Choose original photo'
  | 'Possible duplicate'
  | 'Skipped'
  | 'Already in the library'
  | 'Failed';

interface ImportPhoto {
  id: string;
  name: string;
  title: string;
  file?: File;
  hash?: string;
  visualHash?: string | null;
  status: ImportStatus;
  image?: { thumbnail: Blob; url: string };
  message?: string;
  matchingPhotoId?: string;
  possibleId?: string;
  possibleTitle?: string;
  discardRevision?: number;
}

function restoredPhoto(item: ImportItem): ImportPhoto {
  const originalNeeded = item.state === 'waiting';
  const status =
    item.state === 'ready'
      ? 'Ready'
      : item.state === 'skipped'
        ? item.duplicateId
          ? 'Already in the library'
          : 'Skipped'
        : item.state === 'review'
          ? 'Possible duplicate'
          : originalNeeded
            ? 'Choose original photo'
            : 'Failed';
  return {
    id: item.id,
    name: item.title,
    title: item.title,
    hash: item.hash,
    matchingPhotoId: item.duplicateId ?? undefined,
    possibleId: item.possibleId ?? undefined,
    possibleTitle: item.possibleTitle ?? undefined,
    status,
    message: originalNeeded
      ? 'Reselect the original to continue this upload.'
      : status === 'Failed'
        ? 'Retry to finish preparing this photo.'
        : undefined,
  };
}

export default function PhotoImportDialog({
  available,
}: {
  available: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const checking = useRef<AbortController | null>(null);
  const replacement = useRef<string | null>(null);
  const batchId = useRef<string | null>(null);
  const urls = useRef(new Set<string>());
  const titleId = useId();
  const detailsId = useId();
  const [photos, setPhotos] = useState<ImportPhoto[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [started, setStarted] = useState(false);
  const [selectionMessage, setSelectionMessage] = useState('');
  const [startError, setStartError] = useState('');
  const [unfinished, setUnfinished] = useState<ImportBatch | null>(null);
  const queued = photos.filter(({ status }) => status === 'Queued');
  const failed = photos.some(({ status }) => status === 'Failed');
  const needsReview = photos.some(
    ({ status }) => status === 'Possible duplicate',
  );
  const invalid = photos.some(({ status }) => status === 'Unsupported photo');
  const bytes = queued.reduce(
    (total, photo) =>
      total + (photo.file?.size ?? 0) + (photo.image?.thumbnail.size ?? 0),
    0,
  );

  function patchPhoto(id: string, patch: Partial<ImportPhoto>) {
    setPhotos((current) =>
      current.map((photo) =>
        photo.id === id ? { ...photo, ...patch } : photo,
      ),
    );
  }

  function releasePreviews() {
    checking.current?.abort();
    checking.current = null;
    for (const url of urls.current) URL.revokeObjectURL(url);
    urls.current.clear();
  }

  useEffect(() => releasePreviews, []);

  function close() {
    dialog.current?.close();
    releasePreviews();
    setPhotos([]);
    setSelecting(false);
    setSelectionMessage('');
    if (started) window.location.assign('/dashboard/manage-photos?status=new');
  }

  async function open() {
    dialog.current?.showModal();
    if (!available) return;
    try {
      const latest = await request<ImportBatch | null>(importPath);
      setUnfinished(
        latest?.items.some(({ state }) => !['ready', 'skipped'].includes(state))
          ? latest
          : null,
      );
    } catch {
      // A new import can still be tried if checking the latest one failed.
      setUnfinished(null);
    }
  }

  function resumeImport() {
    if (!unfinished) return;
    batchId.current = unfinished.id;
    setPhotos(unfinished.items.map(restoredPhoto));
    setStarted(true);
    setUnfinished(null);
  }

  async function replaceSource(id: string, file: File) {
    const original = photos.find((photo) => photo.id === id);
    if (!original?.hash || checking.current) return;
    const controller = new AbortController();
    checking.current = controller;
    setSelecting(true);
    patchPhoto(id, { status: 'Checking', message: undefined });
    try {
      const { hash, thumbnail } = await previewFile(
        file,
        controller.signal,
        true,
      );
      if (controller.signal.aborted) return;
      if (hash !== original.hash)
        throw new Error('Choose the same original file for this photo.');
      const url = URL.createObjectURL(thumbnail);
      urls.current.add(url);
      patchPhoto(id, {
        file,
        image: { thumbnail, url },
        status: 'Failed',
        message: 'Original selected. Retry to continue.',
      });
    } catch (cause) {
      if (!controller.signal.aborted)
        patchPhoto(id, {
          status: 'Choose original photo',
          message:
            cause instanceof Error
              ? cause.message
              : 'The photo could not be opened.',
        });
    } finally {
      if (checking.current === controller) {
        checking.current = null;
        setSelecting(false);
      }
    }
  }

  async function addFiles(files: File[]) {
    if (!files.length || checking.current || started) return;
    const room = batchLimit - photos.length;
    const incoming = files.slice(0, room).map(
      (file) =>
        ({
          id: crypto.randomUUID(),
          name: file.name,
          title:
            file.name
              .replace(/\.[^.]+$/, '')
              .replace(/[\x00-\x1f\x7f]/g, '')
              .trim()
              .slice(0, 300) || 'Photograph',
          file,
          status: 'Checking',
        }) satisfies ImportPhoto,
    );
    setSelectionMessage(
      files.length > room
        ? `Up to ${batchLimit} files fit in one batch. ${files.length - room} left out.`
        : '',
    );
    if (!incoming.length) return;
    const controller = new AbortController();
    checking.current = controller;
    setSelecting(true);
    setPhotos((current) => [...current, ...incoming]);
    const hashes = new Set(
      photos.flatMap((photo) => (photo.hash ? [photo.hash] : [])),
    );
    try {
      for (const { id, file } of incoming) {
        try {
          const { hash, thumbnail, visualHash } = await previewFile(
            file,
            controller.signal,
            true,
          );
          if (controller.signal.aborted) break;
          if (hashes.has(hash)) {
            patchPhoto(id, { status: 'Duplicate in this batch' });
            continue;
          }
          hashes.add(hash);
          const url = URL.createObjectURL(thumbnail);
          urls.current.add(url);
          patchPhoto(id, {
            status: 'Queued',
            hash,
            visualHash,
            image: { thumbnail, url },
          });
        } catch (cause) {
          if (controller.signal.aborted) break;
          patchPhoto(id, {
            status: 'Unsupported photo',
            message:
              cause instanceof Error
                ? cause.message
                : 'This file could not be opened.',
          });
        }
      }
    } finally {
      if (checking.current === controller) {
        checking.current = null;
        setSelecting(false);
      }
    }
  }

  function remove(photo: ImportPhoto) {
    if (photo.image) {
      URL.revokeObjectURL(photo.image.url);
      urls.current.delete(photo.image.url);
    }
    setPhotos((current) => current.filter(({ id }) => id !== photo.id));
    setSelectionMessage('');
  }

  async function finishDuplicate(
    id: string,
    matchingPhotoId: string,
    discardRevision: number,
  ) {
    patchPhoto(id, {
      status: 'Resolving duplicate',
      matchingPhotoId,
      discardRevision,
      message: undefined,
    });
    try {
      // The discard is revision-checked and can be replayed after a lost response.
      await reviewRequest(photoDraftUrl(id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: discardRevision }),
      });
      patchPhoto(id, { status: 'Already in the library' });
    } catch {
      patchPhoto(id, {
        status: 'Failed',
        message:
          'Found a duplicate, but could not confirm removal of its new draft. Retry to finish.',
      });
    }
  }

  async function uploadPhoto(photo: ImportPhoto) {
    if (photo.matchingPhotoId && photo.discardRevision)
      return finishDuplicate(
        photo.id,
        photo.matchingPhotoId,
        photo.discardRevision,
      );
    const { file, hash, image } = photo;
    let draft: ReviewDraft | undefined;
    patchPhoto(photo.id, { status: 'Creating draft', message: undefined });
    try {
      const { items } = file
        ? await request<{ items: ReviewDraft[] }>('/api/owner/photos', {
            photos: [{ photoId: photo.id, title: photo.title, tagIds: [] }],
          })
        : await request<{ items: ReviewDraft[] }>(
            `/api/owner/photos?ids=${photo.id}`,
          );
      draft = items.find(({ photoId }) => photoId === photo.id);
      if (!draft)
        throw new Error('The draft could not be confirmed. Try again.');
      if (!draft.ready && draft.attachment !== 'attached') {
        if (!file || !hash) {
          patchPhoto(photo.id, {
            status: 'Choose original photo',
            message: 'Reselect the original to continue this upload.',
          });
          return;
        }
        patchPhoto(photo.id, { status: 'Uploading' });
        const result = await uploadDraftJpeg(photo.id, file, hash, true);
        if (result.status !== 'attached')
          throw new Error('The upload could not be confirmed. Try again.');
      }
      if (!draft.ready && image && hash)
        await uploadDraftThumbnail(photo.id, image.thumbnail, hash);
      await processImportedPhoto(
        photo.id,
        draft.revision,
        file && hash ? { file, hash } : undefined,
        (status) => patchPhoto(photo.id, { status }),
      );
      patchPhoto(photo.id, { status: 'Ready' });
    } catch (cause) {
      if (
        cause instanceof ReviewRequestError &&
        cause.existingPhotoId &&
        draft
      ) {
        return finishDuplicate(photo.id, cause.existingPhotoId, draft.revision);
      }
      patchPhoto(photo.id, {
        status: 'Failed',
        message:
          cause instanceof Error
            ? cause.message
            : 'The upload failed. Try again.',
      });
    }
  }

  async function upload(selection: ImportPhoto[]) {
    if (uploading || selecting || !selection.length) return;
    setUploading(true);
    try {
      for (const photo of selection) await uploadPhoto(photo);
    } finally {
      setUploading(false);
    }
  }

  async function startUpload() {
    if (uploading || selecting || !queued.length) return;
    setStarted(true);
    setUploading(true);
    setStartError('');
    const id = (batchId.current ??= crypto.randomUUID());
    try {
      const batch = await request<ImportBatch>(importPath, {
        id,
        items: queued.map((photo) => ({
          id: photo.id,
          title: photo.title,
          hash: photo.hash,
          visualHash: photo.visualHash,
        })),
      });
      for (const item of batch.items) {
        const photo = queued.find((entry) => entry.id === item.id);
        if (!photo) continue;
        if (
          item.state === 'skipped' ||
          item.state === 'ready' ||
          item.state === 'review'
        )
          patchPhoto(photo.id, restoredPhoto(item));
        else await uploadPhoto(photo);
      }
    } catch (cause) {
      setStartError(
        cause instanceof Error
          ? cause.message
          : 'The import could not start. Try again.',
      );
    } finally {
      setUploading(false);
    }
  }

  async function decideDuplicate(
    photo: ImportPhoto,
    decision: 'keep' | 'skip',
  ) {
    if (!batchId.current || uploading || selecting) return;
    setUploading(true);
    try {
      const batch = await request<ImportBatch>(importPath, {
        id: batchId.current,
        photoId: photo.id,
        decision,
      });
      const result = batch.items.find((item) => item.id === photo.id);
      if (!result)
        throw new Error('The duplicate decision could not be confirmed.');
      if (decision === 'keep' && photo.file) await uploadPhoto(photo);
      else patchPhoto(photo.id, restoredPhoto(result));
    } catch (cause) {
      patchPhoto(photo.id, {
        message:
          cause instanceof Error
            ? cause.message
            : 'Could not save the duplicate decision. Try again.',
      });
    } finally {
      setUploading(false);
    }
  }

  return (
    <>
      <a
        className="library-add"
        href="/dashboard/photos"
        aria-haspopup="dialog"
        onClick={(event) => {
          if (!dialog.current) return;
          event.preventDefault();
          void open();
        }}
      >
        Add Photos
      </a>
      <dialog
        ref={dialog}
        className="photo-import"
        aria-labelledby={titleId}
        aria-describedby={detailsId}
        onCancel={(event) => {
          event.preventDefault();
          if (!uploading) close();
        }}
      >
        <header>
          <h2 id={titleId}>Add Photos</h2>
          <p id={detailsId}>
            {started
              ? 'Photos become Ready after their watermarked images are verified. Publication is a separate action.'
              : 'Choose up to 30 JPEG or HEIC photos. Files stay on this device until you select Upload.'}
          </p>
        </header>
        {!available && (
          <p role="status">
            Photo storage is unavailable. Try again when it reconnects.
          </p>
        )}
        {!!photos.length && (
          <ul aria-label="Photos to import" className="photo-import-queue">
            {photos.map((photo) => (
              <li key={photo.id}>
                {photo.image ? (
                  <img src={photo.image.url} alt="" width="64" height="48" />
                ) : (
                  <span className="import-placeholder" aria-hidden="true" />
                )}
                <div className="import-file">
                  <strong>{photo.name}</strong>
                  <span role="status">
                    {photo.status}
                    {photo.message && ` · ${photo.message}`}
                  </span>
                  {photo.matchingPhotoId && (
                    <a
                      href={`/dashboard/photos?photo=${encodeURIComponent(photo.matchingPhotoId)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View matching photo
                    </a>
                  )}
                  {photo.status === 'Possible duplicate' && (
                    <p className="import-match">
                      Looks similar to <strong>{photo.possibleTitle}</strong>.
                      {photo.possibleId &&
                        !photos.some(({ id }) => id === photo.possibleId) && (
                          <>
                            {' '}
                            <a
                              href={`/dashboard/photos?photo=${encodeURIComponent(photo.possibleId)}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              View possible match
                            </a>
                          </>
                        )}
                    </p>
                  )}
                </div>
                {!started ? (
                  <button
                    type="button"
                    className="import-secondary"
                    disabled={selecting}
                    aria-label={`Remove ${photo.name}`}
                    onClick={() => remove(photo)}
                  >
                    Remove
                  </button>
                ) : photo.status === 'Possible duplicate' ? (
                  <div className="import-decisions">
                    <button
                      type="button"
                      className="import-secondary"
                      disabled={uploading || selecting}
                      onClick={() => void decideDuplicate(photo, 'keep')}
                    >
                      Keep
                    </button>
                    <button
                      type="button"
                      className="import-secondary"
                      disabled={uploading || selecting}
                      onClick={() => void decideDuplicate(photo, 'skip')}
                    >
                      Skip
                    </button>
                  </div>
                ) : photo.status === 'Choose original photo' ? (
                  <button
                    type="button"
                    className="import-secondary"
                    disabled={selecting || uploading}
                    onClick={() => {
                      replacement.current = photo.id;
                      picker.current?.click();
                    }}
                  >
                    Reselect original
                  </button>
                ) : (
                  photo.status === 'Failed' && (
                    <button
                      type="button"
                      className="import-secondary"
                      disabled={uploading || selecting}
                      onClick={() => void upload([photo])}
                    >
                      Retry
                    </button>
                  )
                )}
              </li>
            ))}
          </ul>
        )}
        {selectionMessage && <p role="status">{selectionMessage}</p>}
        {startError && <p role="alert">{startError}</p>}
        {needsReview && !uploading && (
          <p className="import-note">
            Review possible duplicates before uploading those photos.
          </p>
        )}
        {!started && invalid && (
          <p className="import-note">
            Unsupported photos will stay out of the upload.
          </p>
        )}
        {!started && bytes > 0 && (
          <p className="import-note">
            Up to{' '}
            {(bytes / (1024 * 1024)).toLocaleString('en-CA', {
              maximumFractionDigits: 2,
            })}{' '}
            MiB of private originals and previews. Ready photos keep the exact
            originals in private storage. Discarding a draft removes its upload
            and preview.
          </p>
        )}
        {started &&
          (failed ||
            photos.some(({ status }) => status === 'Choose original photo')) &&
          !uploading && (
            <p className="import-note">
              Retry failed photos here, or use Resume Import later. Ready photos
              are already saved.
            </p>
          )}
        <input
          ref={picker}
          type="file"
          hidden
          multiple={!started}
          accept="image/jpeg,image/heic,image/heif,.jpg,.jpeg,.heic,.heif"
          aria-label="Choose photos to import"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            const target = replacement.current;
            replacement.current = null;
            if (target && files[0]) void replaceSource(target, files[0]);
            else if (!target) void addFiles(files);
          }}
        />
        <footer>
          {!started && (
            <>
              {unfinished && !photos.length && (
                <button
                  type="button"
                  className="import-secondary"
                  onClick={resumeImport}
                >
                  Resume Import
                </button>
              )}
              <button
                type="button"
                className="import-secondary"
                disabled={selecting || photos.length >= batchLimit}
                onClick={() => picker.current?.click()}
              >
                Add Photos
              </button>
              <button
                type="button"
                disabled={!available || selecting || !queued.length}
                onClick={() => void startUpload()}
              >
                Upload
              </button>
            </>
          )}
          {startError && (
            <button
              type="button"
              disabled={uploading}
              onClick={() => void startUpload()}
            >
              Retry Import
            </button>
          )}
          <button
            type="button"
            className="import-secondary"
            disabled={uploading}
            onClick={close}
          >
            {started ? 'Close' : 'Cancel'}
          </button>
        </footer>
      </dialog>
    </>
  );
}
