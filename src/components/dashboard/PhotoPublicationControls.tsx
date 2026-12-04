import { useEffect, useRef, useState } from 'react';
import {
  ownerPhotoAssetPath,
  photoPublicationPath,
  type PhotoPublicationSnapshot,
  type PublicationVariant,
} from '../../catalogue/live-photos.ts';
import type { ExportMetadataFields } from '../../photo-review/derivative-metadata.ts';

interface Preview {
  version: number;
  sealed: boolean;
  snapshot: PhotoPublicationSnapshot;
}
interface Status {
  baseVersion: number;
  live: { version: number | null; revision: number } | null;
  prepared: Preview | null;
  ready: Preview | null;
  sourceRemovalPending: boolean;
}
interface Inputs {
  sourceSha256: string;
  metadata: ExportMetadataFields;
  variants: PublicationVariant[];
  images: Blob[];
}

async function request<T>(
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

export default function PhotoPublicationControls({
  photoId,
  revision,
  inputs,
  disabled,
  onReady,
}: {
  photoId: string;
  revision: number;
  inputs: Inputs | null;
  disabled: boolean;
  onReady: (ready: { version: number; digest: string }) => void;
}) {
  const base = `/api/owner/photos/${encodeURIComponent(photoId)}/publication`;
  const [status, setStatus] = useState<Status>();
  const [working, setWorking] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [altText, setAltText] = useState<string>();
  const work = useRef<AbortController | null>(null);
  const lastRequest = useRef<{ key: string; id: string } | null>(null);

  useEffect(() => () => work.current?.abort(), []);

  async function run(
    label: string,
    action: (signal: AbortSignal) => Promise<unknown>,
  ) {
    if (work.current || disabled) return;
    const controller = new AbortController();
    work.current = controller;
    setWorking(label);
    setNotice('');
    setError('');
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Publication could not continue.',
        );
    } finally {
      if (work.current === controller) {
        work.current = null;
        if (!controller.signal.aborted) setWorking('');
      }
    }
  }

  function requestId(key: string) {
    if (lastRequest.current?.key !== key)
      lastRequest.current = { key, id: crypto.randomUUID() };
    return lastRequest.current.id;
  }

  function post<T>(body: unknown, signal: AbortSignal) {
    return request<T>(base, signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function refresh(signal: AbortSignal) {
    const next = await request<Status>(base, signal);
    setStatus(next);
    const digest = next.ready?.snapshot.variants[0]?.sha256;
    if (next.ready && digest) onReady({ version: next.ready.version, digest });
    return next;
  }

  async function saveReady(version: number, signal: AbortSignal) {
    try {
      await post({ action: 'save-ready', version }, signal);
    } catch (cause) {
      const current = await refresh(signal).catch(() => null);
      if (current?.ready?.version === version && current.sourceRemovalPending)
        throw new Error(
          'Temporary source removal is pending. Retry source removal.',
        );
      throw cause;
    }
    await refresh(signal);
    setNotice(
      'Ready. Watermarked sizes verified and temporary source removed.',
    );
  }

  async function prepare() {
    if (!inputs || !status) return;
    await run('Saving watermarked sizes…', async (signal) => {
      const { sourceSha256, metadata, variants, images } = inputs;
      const plan = {
        action: 'prepare-processing',
        baseVersion: status.baseVersion,
        revision,
        sourceSha256,
        metadata,
        variants,
        altText: altText ?? '',
      };
      const preview = await post<Preview>(
        { ...plan, requestId: requestId(JSON.stringify(plan)) },
        signal,
      );
      if (!preview.sealed) {
        for (const [index, asset] of variants.entries()) {
          signal.throwIfAborted();
          setWorking(`Checking JPEG ${index + 1} of ${variants.length}…`);
          await request(`${base}/${preview.version}/${asset.sha256}`, signal, {
            method: 'PUT',
            headers: { 'Content-Type': 'image/jpeg' },
            body: images[index],
          });
        }
      }
      await saveReady(preview.version, signal);
    });
  }

  async function publish() {
    if (!status) return;
    const { ready, prepared } = status;
    if (!ready && (!prepared || prepared.snapshot.revision !== revision))
      return;
    await run('Publishing the prepared photo…', async (signal) => {
      if (ready) {
        const plan = {
          action: 'publish-ready',
          baseVersion: status.baseVersion,
          revision,
          version: ready.version,
          altText: altText ?? ready.snapshot.altText,
        };
        await post(
          { ...plan, requestId: requestId(JSON.stringify(plan)) },
          signal,
        );
      } else if (prepared) {
        await post({ action: 'publish', version: prepared.version }, signal);
      }
      await refresh(signal);
      setNotice('Photo published.');
    });
  }

  async function withdraw() {
    if (
      !status?.live ||
      !window.confirm(
        'Unpublish this photograph and remove its public image links?',
      )
    )
      return;
    await run('Unpublishing the photograph…', async (signal) => {
      const input = {
        action: 'withdraw',
        baseVersion: status.baseVersion,
        expected: status.live,
      };
      await post(
        { ...input, requestId: requestId(JSON.stringify(input)) },
        signal,
      );
      await refresh(signal);
      setNotice('Photo unpublished.');
    });
  }

  const preview = status?.ready ?? status?.prepared;
  const image = preview?.snapshot.variants.at(-1);
  const blocked = disabled || !!working;
  const details = preview
    ? [
        ['Image description', preview.snapshot.altText],
        ['Creators', preview.snapshot.metadata.creators.join(', ')],
        [
          'Copyright owners',
          preview.snapshot.metadata.copyrightOwners.join(', '),
        ],
        ['Keywords', preview.snapshot.metadata.keywords.join(', ')],
        ['Capture date', preview.snapshot.metadata.captureDate],
      ].filter(([, value]) => value)
    : [];
  return (
    <details
      className="derivative-metadata photo-publication"
      onToggle={(event) => {
        if (event.currentTarget.open && !status)
          void run('Loading publication status…', refresh);
      }}
    >
      <summary>Publication</summary>
      {status && (
        <p>
          {status.live
            ? `Published draft revision ${status.live.revision}`
            : 'Unpublished'}
        </p>
      )}
      <label className="publication-alt">
        Image description for accessibility
        <input
          value={altText ?? status?.ready?.snapshot.altText ?? ''}
          maxLength={1000}
          disabled={blocked}
          onChange={(event) => setAltText(event.currentTarget.value)}
        />
      </label>
      {!status?.ready &&
        !inputs &&
        (!preview || preview.snapshot.revision !== revision) && (
          <p>
            Prepare the watermarked sizes and apply any JPEG metadata changes
            first.
          </p>
        )}
      {!status?.ready && inputs && (
        <p>
          Saving as Ready verifies the watermarked files and removes the
          temporary source from cloud storage.
        </p>
      )}
      <div className="derivative-controls">
        {!status?.ready && (
          <button
            type="button"
            className="secondary"
            disabled={blocked || !inputs || !status}
            onClick={() => void prepare()}
          >
            Save as Ready
          </button>
        )}
        {status?.ready && status.sourceRemovalPending && (
          <button
            type="button"
            className="secondary"
            disabled={blocked}
            onClick={() =>
              void run('Removing the temporary source…', (signal) =>
                saveReady(status.ready!.version, signal),
              )
            }
          >
            Retry source removal
          </button>
        )}
        <button
          type="button"
          className="text-button"
          disabled={blocked}
          onClick={() => void run('Loading publication status…', refresh)}
        >
          Refresh publication status
        </button>
      </div>
      {preview && image && (
        <section>
          <h3>{status?.ready ? 'Ready' : 'Private preview'}</h3>
          {status?.sourceRemovalPending && (
            <p>Temporary source removal pending.</p>
          )}
          <img
            className="derivative-image"
            src={ownerPhotoAssetPath(photoId, preview.version, image.sha256)}
            width={image.width}
            height={image.height}
            alt={preview.snapshot.altText || 'Prepared photograph'}
          />
          {preview.snapshot.metadata.title && (
            <p>
              <strong>{preview.snapshot.metadata.title}</strong>
            </p>
          )}
          {preview.snapshot.metadata.caption && (
            <p>{preview.snapshot.metadata.caption}</p>
          )}
          <p>
            {[
              preview.snapshot.metadata.credit,
              preview.snapshot.metadata.copyrightNotice,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {details.length > 0 && (
            <dl>
              {details.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {[
            preview.snapshot.metadata.place,
            preview.snapshot.metadata.city,
            preview.snapshot.metadata.region,
            preview.snapshot.metadata.country,
          ].some(Boolean) && (
            <p>
              {[
                preview.snapshot.metadata.place,
                preview.snapshot.metadata.city,
                preview.snapshot.metadata.region,
                preview.snapshot.metadata.country,
              ]
                .filter(Boolean)
                .join(', ')}
            </p>
          )}
          {!status?.ready && (
            <ul aria-label="Tags included in this release">
              {preview.snapshot.tags.map((tag) => (
                <li key={tag.id}>
                  {tag.name}
                  {tag.becomesPublic && ' (will become public)'}
                  {tag.becomesPublic && tag.aliases.length > 0 && (
                    <p>Aliases {tag.aliases.join(', ')}</p>
                  )}
                  {tag.becomesPublic && tag.notes && <p>{tag.notes}</p>}
                </li>
              ))}
            </ul>
          )}
          {!status?.ready && preview.snapshot.revision !== revision && (
            <p>The draft changed. Prepare a new preview to publish it.</p>
          )}
          <button
            type="button"
            className="primary"
            disabled={
              blocked ||
              !!status?.sourceRemovalPending ||
              (!status?.ready && preview.snapshot.revision !== revision)
            }
            onClick={() => void publish()}
          >
            {status?.ready ? 'Publish' : 'Publish this preview'}
          </button>
        </section>
      )}
      {status?.live && (
        <div className="derivative-controls">
          {status.live.version !== null && (
            <a href={photoPublicationPath(photoId)}>
              View published photograph
            </a>
          )}
          <button
            type="button"
            className="text-button"
            disabled={blocked}
            onClick={() => void withdraw()}
          >
            Unpublish photograph
          </button>
        </div>
      )}
      {(working || notice) && <p role="status">{working || notice}</p>}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
