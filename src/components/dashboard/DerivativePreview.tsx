import { useEffect, useRef, useState } from 'react';
import {
  watermarkPlacements,
  type DerivativeRequest,
  type PreparedDerivatives,
} from '../../photo-review/derivative-recipe.ts';
import {
  createExportMetadata,
  defaultExportMetadata,
  type ExportMetadataFields,
} from '../../photo-review/derivative-metadata.ts';
import {
  finalizeDerivativeExports,
  loadDraftExportMetadata,
  prepareDraftDerivatives,
} from '../../photo-review/derivative-preview.ts';
import DerivativeMetadataFields from './DerivativeMetadataFields.tsx';
import PhotoPublicationControls from './PhotoPublicationControls.tsx';
import type { PublicationVariant } from '../../catalogue/live-photos.ts';

type PlacementChoice = DerivativeRequest['placement'];

interface Preview {
  placement: PreparedDerivatives['placement'];
  suggestedPlacement: PreparedDerivatives['suggestedPlacement'];
  variants: (PublicationVariant & {
    url: string;
    filename: string;
    width: number;
    height: number;
    bytes: number;
  })[];
  manifestUrl: string;
  metadataSignature: string;
}

export default function DerivativePreview({
  photoId,
  revision,
  hasTags,
  source,
  disabled,
  onReady,
}: {
  photoId: string;
  revision: number;
  hasTags: boolean;
  source?: string;
  disabled: boolean;
  onReady: (ready: { version: number; digest: string }) => void;
}) {
  const [placement, setPlacement] = useState<PlacementChoice>('auto');
  const [preview, setPreview] = useState<Preview>();
  const [metadata, setMetadata] = useState(defaultExportMetadata);
  const [captureDate, setCaptureDate] = useState('');
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');
  const prepared = useRef<PreparedDerivatives | null>(null);
  const request = useRef<AbortController | null>(null);
  const urls = useRef<string[]>([]);
  const metadataSignature = JSON.stringify(metadata);
  const changedMetadata =
    !!preview && preview.metadataSignature !== metadataSignature;

  useEffect(
    () => () => {
      request.current?.abort();
      urls.current.forEach((url) => URL.revokeObjectURL(url));
    },
    [],
  );

  async function run(
    message: string,
    action: (signal: AbortSignal) => Promise<void>,
  ) {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setWorking(message);
    setError('');
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Image sizes could not be prepared.',
        );
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setWorking('');
      }
    }
  }

  async function prepare(reencode: boolean) {
    if (!source) return;
    await run(
      reencode ? 'Preparing JPEGs…' : 'Applying metadata…',
      async (signal) => {
        const packet = createExportMetadata(metadata);
        const result = reencode
          ? await prepareDraftDerivatives(source, placement, signal)
          : prepared.current;
        if (!result) return;
        const { images, manifest } = await finalizeDerivativeExports(
          result,
          packet,
          signal,
        );
        signal.throwIfAborted();
        const variants = manifest.variants.map((variant, index) => ({
          ...variant,
          url: URL.createObjectURL(images[index]),
        }));
        const manifestUrl = URL.createObjectURL(
          new Blob([JSON.stringify(manifest, null, 2)], {
            type: 'application/json',
          }),
        );
        urls.current.forEach((url) => URL.revokeObjectURL(url));
        urls.current = [...variants.map(({ url }) => url), manifestUrl];
        prepared.current = result;
        setPreview({
          placement: result.placement,
          suggestedPlacement: result.suggestedPlacement,
          variants,
          manifestUrl,
          metadataSignature,
        });
      },
    );
  }

  async function loadSavedDetails() {
    await run('Loading saved photo details…', async (signal) => {
      const { captureDate: savedDate, ...fields } =
        await loadDraftExportMetadata(photoId, signal);
      signal.throwIfAborted();
      setCaptureDate(savedDate);
      setMetadata((current) => ({
        ...fields,
        creators: fields.creators || defaultExportMetadata.creators,
        credit: fields.credit || defaultExportMetadata.credit,
        title: current.title,
        captureDate: current.captureDate ? savedDate : '',
      }));
    });
  }

  function editMetadata(name: keyof ExportMetadataFields, value: string) {
    setMetadata((current) => ({ ...current, [name]: value }));
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setWorking('');
  }

  const largest = preview?.variants.at(-1);
  const nextPlacement =
    placement === 'auto' ? preview?.suggestedPlacement : placement;
  const ready =
    preview &&
    prepared.current &&
    !changedMetadata &&
    nextPlacement === preview.placement;
  return (
    <details className="derivative-preview">
      <summary>Watermarked sizes</summary>
      {source && (
        <>
          <div className="derivative-controls">
            <label>
              Watermark placement
              <select
                value={placement}
                disabled={!!working || disabled}
                onChange={(event) =>
                  setPlacement(event.currentTarget.value as PlacementChoice)
                }
              >
                <option value="auto">Automatic</option>
                {watermarkPlacements.map((position) => (
                  <option key={position}>{position}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="secondary"
              onClick={() => void prepare(true)}
              disabled={
                disabled ||
                !!working ||
                (preview !== undefined && nextPlacement === preview.placement)
              }
            >
              {preview ? 'Apply placement' : 'Prepare image sizes'}
            </button>
            {working && (
              <button type="button" className="text-button" onClick={cancel}>
                Cancel preparation
              </button>
            )}
          </div>
          <DerivativeMetadataFields
            fields={metadata}
            captureDate={captureDate}
            disabled={disabled || !!working}
            canApply={changedMetadata}
            onChange={editMetadata}
            onLoad={() => void loadSavedDetails()}
            onApply={() => void prepare(false)}
          />
          {working && <p role="status">{working}</p>}
          {error && <p role="alert">{error}</p>}
          {preview && largest && (
            <div aria-live="polite">
              <p>
                Suggested placement: {preview.suggestedPlacement}. Preview
                placement: {preview.placement}.
              </p>
              <img
                className="derivative-image"
                src={largest.url}
                width={largest.width}
                height={largest.height}
                alt="Photo with its baked-in watermark"
              />
              {changedMetadata ? (
                <p>Apply JPEG metadata to update the downloads.</p>
              ) : (
                <>
                  <ul>
                    {preview.variants.map((variant) => (
                      <li key={variant.filename}>
                        <a href={variant.url} download={variant.filename}>
                          Download {variant.width} × {variant.height} JPEG
                        </a>{' '}
                        <span>({Math.ceil(variant.bytes / 1024)} KB)</span>
                      </li>
                    ))}
                  </ul>
                  <a
                    href={preview.manifestUrl}
                    download="photo-derivatives.json"
                  >
                    Download processing manifest
                  </a>
                </>
              )}
            </div>
          )}
        </>
      )}
      <PhotoPublicationControls
        photoId={photoId}
        revision={revision}
        hasTags={hasTags}
        disabled={disabled || !!working}
        onReady={onReady}
        inputs={
          source && ready
            ? {
                sourceSha256: prepared.current!.sourceSha256,
                metadata,
                variants: preview.variants.map(
                  ({ width, height, bytes, sha256, encodedSha256 }) => ({
                    width,
                    height,
                    bytes,
                    sha256,
                    encodedSha256,
                  }),
                ),
                images: prepared.current!.variants.map(({ image }) => image),
              }
            : null
        }
      />
    </details>
  );
}
