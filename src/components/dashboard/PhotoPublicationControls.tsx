import { useEffect, useRef, useState } from 'react';
import {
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
}: {
  photoId: string;
  revision: number;
  inputs: Inputs | null;
  disabled: boolean;
}) {
  const base = `/api/owner/photos/${encodeURIComponent(photoId)}/publication`;
  const [status, setStatus] = useState<Status>();
  const [working, setWorking] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [altText, setAltText] = useState('');
  const work = useRef<AbortController | null>(null);
  const lastRequest = useRef<{ key: string; id: string } | null>(null);

  useEffect(() => () => work.current?.abort(), []);

  async function run(
    label: string,
    action: (signal: AbortSignal) => Promise<void>,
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
    setStatus(await request<Status>(base, signal));
  }

  async function prepare() {
    if (!inputs || !status) return;
    await run('Preparing private preview…', async (signal) => {
      const { sourceSha256, metadata, variants, images } = inputs;
      const plan = {
        action: 'prepare',
        baseVersion: status.baseVersion,
        revision,
        sourceSha256,
        metadata,
        variants,
        altText,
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
        await post<Preview>(
          { action: 'finish', version: preview.version },
          signal,
        );
      }
      await refresh(signal);
      setNotice('Private preview ready. Review it before publishing.');
    });
  }

  async function publish() {
    if (!status?.prepared || status.prepared.snapshot.revision !== revision)
      return;
    const version = status.prepared.version;
    await run('Publishing the prepared photo…', async (signal) => {
      await post({ action: 'publish', version }, signal);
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

  const preview = status?.prepared;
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
          value={altText}
          maxLength={1000}
          disabled={blocked}
          onChange={(event) => setAltText(event.currentTarget.value)}
        />
      </label>
      {!inputs && (!preview || preview.snapshot.revision !== revision) && (
        <p>
          Prepare the watermarked sizes and apply any JPEG metadata changes
          first.
        </p>
      )}
      <div className="derivative-controls">
        <button
          type="button"
          className="secondary"
          disabled={blocked || !inputs || !status}
          onClick={() => void prepare()}
        >
          Prepare publication preview
        </button>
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
          <h3>Private preview</h3>
          <img
            className="derivative-image"
            src={`${base}/${preview.version}/${image.sha256}`}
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
          {preview.snapshot.revision !== revision && (
            <p>The draft changed. Prepare a new preview to publish it.</p>
          )}
          <button
            type="button"
            className="primary"
            disabled={blocked || preview.snapshot.revision !== revision}
            onClick={() => void publish()}
          >
            Publish this preview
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
