import { useEffect, useRef, useState } from 'react';
import {
  resolvedDerivativeRecipe,
  watermarkPlacements,
  type DerivativeRequest,
  type PreparedDerivatives,
} from '../../photo-review/derivative-recipe.ts';
import { prepareDraftDerivatives } from '../../photo-review/derivative-preview.ts';

type PlacementChoice = DerivativeRequest['placement'];

interface Preview {
  placement: PreparedDerivatives['placement'];
  suggestedPlacement: PreparedDerivatives['suggestedPlacement'];
  variants: {
    url: string;
    filename: string;
    width: number;
    height: number;
    bytes: number;
  }[];
  manifestUrl: string;
}

export default function DerivativePreview({
  source,
  disabled,
}: {
  source: string;
  disabled: boolean;
}) {
  const [placement, setPlacement] = useState<PlacementChoice>('auto');
  const [preview, setPreview] = useState<Preview>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const urls = useRef<string[]>([]);

  useEffect(
    () => () => {
      request.current?.abort();
      urls.current.forEach((url) => URL.revokeObjectURL(url));
    },
    [],
  );

  async function prepare() {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setWorking(true);
    setError('');
    try {
      const result = await prepareDraftDerivatives(
        source,
        placement,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const manifest = {
        sourceSha256: result.sourceSha256,
        recipeSha256: result.recipeSha256,
        recipe: resolvedDerivativeRecipe(result.placement),
        variants: result.variants.map(({ image, ...details }) => ({
          ...details,
          filename: `photo-${details.width}x${details.height}-${details.sha256.slice(0, 12)}.jpg`,
          bytes: image.size,
        })),
      };
      const variants = manifest.variants.map((variant, index) => ({
        ...variant,
        url: URL.createObjectURL(result.variants[index].image),
      }));
      const manifestUrl = URL.createObjectURL(
        new Blob([JSON.stringify(manifest, null, 2)], {
          type: 'application/json',
        }),
      );
      urls.current.forEach((url) => URL.revokeObjectURL(url));
      urls.current = [...variants.map(({ url }) => url), manifestUrl];
      setPreview({
        placement: result.placement,
        suggestedPlacement: result.suggestedPlacement,
        variants,
        manifestUrl,
      });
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
        if (!controller.signal.aborted) setWorking(false);
      }
    }
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setWorking(false);
  }

  const largest = preview?.variants.at(-1);
  const nextPlacement =
    placement === 'auto' ? preview?.suggestedPlacement : placement;
  return (
    <details className="derivative-preview">
      <summary>Watermarked sizes</summary>
      <div className="derivative-controls">
        <label>
          Watermark placement
          <select
            value={placement}
            disabled={working || disabled}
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
          onClick={() => void prepare()}
          disabled={
            disabled ||
            working ||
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
      {working && <p role="status">Preparing JPEGs…</p>}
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
          <a href={preview.manifestUrl} download="photo-derivatives.json">
            Download processing manifest
          </a>
        </div>
      )}
    </details>
  );
}
