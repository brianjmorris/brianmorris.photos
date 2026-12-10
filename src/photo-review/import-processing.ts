import {
  defaultExportMetadata,
  createExportMetadata,
} from './derivative-metadata.ts';
import {
  finalizeDerivativeExports,
  prepareDerivatives,
  prepareDraftDerivatives,
} from './derivative-preview.ts';
import {
  publicationPath,
  postPublication,
  requestPublication,
  stagePhotoDerivatives,
  type Status,
} from './publication-client.ts';
import { attachmentUrl } from './requests.ts';
import { heicMime, isHeicFile } from './heic-input.ts';

export type ImportProcessingStage =
  'Converting' | 'Watermarking' | 'Saving watermarked images' | 'Verifying';

export async function processImportedPhoto(
  photoId: string,
  revision: number,
  source: { file: File; hash: string } | undefined,
  onStage: (stage: ImportProcessingStage) => void,
) {
  const signal = AbortSignal.timeout(120_000);
  const path = publicationPath(photoId);
  const status = await requestPublication<Status>(path, signal);
  if (status.ready && !status.sourceRemovalPending) return;
  let version = status.ready?.version;
  if (version === undefined) {
    onStage('Converting');
    const onWatermarking = () => onStage('Watermarking');
    const prepared = source
      ? await prepareDerivatives(
          isHeicFile(source.file)
            ? new Blob([source.file], { type: heicMime })
            : source.file,
          source.hash,
          'auto',
          signal,
          onWatermarking,
          true,
        )
      : await prepareDraftDerivatives(
          attachmentUrl(photoId),
          'auto',
          signal,
          onWatermarking,
          true,
        );
    const { manifest } = await finalizeDerivativeExports(
      prepared,
      createExportMetadata(defaultExportMetadata),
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
      action: 'prepare-processing',
      baseVersion: status.baseVersion,
      revision,
      sourceSha256: prepared.sourceSha256,
      metadata: defaultExportMetadata,
      variants,
      altText: '',
    };
    // Replaying the same inputs after an interrupted request reuses its image set.
    const input = new TextEncoder().encode(
      JSON.stringify({ photoId, ...plan }),
    );
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    const requestId =
      'import-' +
      Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    onStage('Saving watermarked images');
    version = await stagePhotoDerivatives(
      path,
      { ...plan, requestId },
      variants,
      prepared.variants.map(({ image }) => image),
      signal,
      () => {},
    );
  }
  onStage('Verifying');
  await postPublication(path, { action: 'save-ready', version }, signal);
}
