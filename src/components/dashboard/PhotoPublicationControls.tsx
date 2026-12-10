import { useEffect, useId, useRef, useState } from 'react';
import {
  ownerPhotoAssetPath,
  photoPublicationPath,
  type PublicationVariant,
} from '../../catalogue/live-photos.ts';
import {
  createExportMetadata,
  type ExportMetadataFields,
} from '../../photo-review/derivative-metadata.ts';
import {
  finalizeDerivativeExports,
  prepareDraftDerivatives,
} from '../../photo-review/derivative-preview.ts';
import {
  watermarkPlacements,
  type DerivativeRequest,
} from '../../photo-review/derivative-recipe.ts';
import { originalUrl } from '../../photo-review/requests.ts';

import {
  publicationPath,
  postPublication,
  requestPublication,
  stagePhotoDerivatives,
  type Status,
} from '../../photo-review/publication-client.ts';

interface Inputs {
  sourceSha256: string;
  metadata: ExportMetadataFields;
  variants: PublicationVariant[];
  images: Blob[];
}

export default function PhotoPublicationControls({
  photoId,
  revision,
  hasTags,
  inputs,
  disabled,
  onReady,
}: {
  photoId: string;
  revision: number;
  hasTags: boolean;
  inputs: Inputs | null;
  disabled: boolean;
  onReady: (ready: { version: number; digest: string }) => void;
}) {
  const base = publicationPath(photoId);
  const [status, setStatus] = useState<Status>();
  const [working, setWorking] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [altText, setAltText] = useState<string>();
  const [placement, setPlacement] =
    useState<DerivativeRequest['placement']>('auto');
  const tagHintId = useId();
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
    return postPublication<T>(base, body, signal);
  }

  async function refresh(signal: AbortSignal) {
    const next = await requestPublication<Status>(base, signal);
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
          'Temporary draft files are pending removal. Retry file removal.',
        );
      throw cause;
    }
    const current = await refresh(signal);
    setNotice(
      current.hasOriginal
        ? 'Ready. The verified images and private original are saved.'
        : 'Ready. The verified images are saved.',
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
      const version = await stagePhotoDerivatives(
        base,
        { ...plan, requestId: requestId(JSON.stringify(plan)) },
        variants,
        images,
        signal,
        (index, total) => setWorking(`Checking JPEG ${index} of ${total}…`),
      );
      await saveReady(version, signal);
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

  async function replaceReady() {
    if (!status?.ready || !status.hasOriginal) return;
    const { ready, baseVersion } = status;
    await run('Reading the private original…', async (signal) => {
      const prepared = await prepareDraftDerivatives(
        originalUrl(photoId),
        placement,
        signal,
        () => setWorking('Preparing replacement JPEGs…'),
        ready.strictJpeg,
      );
      const { creators, copyrightOwners, keywords, ...fields } =
        ready.snapshot.metadata;
      const metadata = {
        ...fields,
        creators: creators.join('\n'),
        copyrightOwners: copyrightOwners.join('\n'),
        keywords: keywords.join('\n'),
      };
      const { manifest } = await finalizeDerivativeExports(
        prepared,
        createExportMetadata(metadata),
        signal,
      );
      const variants = manifest.variants.map(
        ({ width, height, bytes, sha256, encodedSha256 }) => ({
          width,
          height,
          bytes,
          sha256,
          encodedSha256,
        }),
      );
      const plan = {
        action: 'prepare-replacement',
        readyVersion: ready.version,
        baseVersion,
        revision,
        sourceSha256: prepared.sourceSha256,
        metadata,
        variants,
        altText: ready.snapshot.altText,
      };
      const version = await stagePhotoDerivatives(
        base,
        { ...plan, requestId: requestId(JSON.stringify(plan)) },
        variants,
        prepared.variants.map(({ image }) => image),
        signal,
        (index, total) => setWorking(`Checking JPEG ${index} of ${total}…`),
      );
      setWorking('Verifying the replacement image set…');
      await post({ action: 'save-ready', version }, signal);
      await refresh(signal);
      setNotice(
        'Replacement images are Ready. Select Publish to make them public.',
      );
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
  const needsTag = status?.ready
    ? !hasTags
    : preview?.snapshot.tags.length === 0;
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
          Saving as Ready verifies the watermarked files and keeps the exact
          uploaded original private.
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
              void run('Removing temporary draft files…', (signal) =>
                saveReady(status.ready!.version, signal),
              )
            }
          >
            Retry file removal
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
          {status?.ready && status.hasOriginal && (
            <div className="derivative-controls">
              <label>
                Watermark placement
                <select
                  value={placement}
                  disabled={blocked}
                  onChange={(event) =>
                    setPlacement(event.currentTarget.value as typeof placement)
                  }
                >
                  <option value="auto">Automatic</option>
                  {watermarkPlacements.map((position) => (
                    <option key={position}>{position}</option>
                  ))}
                  <option value="none">No watermark</option>
                </select>
              </label>
              <button
                type="button"
                className="secondary"
                disabled={blocked || status.sourceRemovalPending}
                onClick={() => void replaceReady()}
              >
                Replace Ready images
              </button>
            </div>
          )}
          {status?.sourceRemovalPending && (
            <p>Temporary draft files pending removal.</p>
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
          {needsTag && (
            <p id={tagHintId}>Add at least one tag before publishing.</p>
          )}
          <button
            type="button"
            className="primary"
            aria-describedby={needsTag ? tagHintId : undefined}
            disabled={
              blocked ||
              needsTag ||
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
