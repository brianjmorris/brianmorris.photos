import {
  removeRetiredDraftFiles,
  writeAttachment,
  type DraftPhotoBucket,
} from './photo-attachments.ts';
import { readPhotoExportMetadata } from './photo-export-metadata.ts';
import {
  writeCatalogueBatch,
  type CatalogueDatabase,
} from '../catalogue/d1.ts';
import {
  DraftAttachmentRepository,
  draftAttachmentPrefix,
} from '../catalogue/draft-attachments.ts';
import {
  applyGalleryText,
  publicationAssetKey,
  readLivePhoto,
  type GalleryText,
  type PhotoPublicationSnapshot,
  type PublicationVariant,
} from '../catalogue/live-photos.ts';
import type { CaptureTime } from '../catalogue/metadata.ts';
import {
  CatalogueError,
  invalid,
  type PhotoRevision,
} from '../catalogue/model.ts';
import {
  stageReleaseArtifact,
  verifyStoredArtifact,
} from '../catalogue/release-artifacts.ts';
import { ReleaseRepository } from '../catalogue/releases.ts';
import { CatalogueRepository } from '../catalogue/repository.ts';
import { validId, validRevision, text } from '../catalogue/validation.ts';
import {
  readDerivativeIcc,
  verifyDerivativeJpeg,
  verifyFullChromaJpeg,
} from '../photo-review/derivative-jpeg.ts';
import {
  inspectQualifiedHeic,
  isHeicType,
} from '../photo-review/heic-input.ts';
import {
  createExportMetadata,
  emptyExportMetadata,
  type ExportMetadataFields,
} from '../photo-review/derivative-metadata.ts';
import { derivativeGeometry } from '../photo-review/derivative-recipe.ts';
import {
  INPUT_LIMITS,
  inspectImportJpeg,
  inspectJpeg,
} from '../photo-review/jpeg-input.ts';

const maxAssetBytes = 4 * 1024 * 1024;
const fingerprint = /^[a-f0-9]{64}$/;
const manifestRequirement = {
  name: 'photo-change',
  schemaVersion: 1,
  maxBytes: 512 * 1024,
  maxItems: 1,
};

interface PublishRequest {
  requestId: string;
  baseVersion: number;
  revision: number;
  sourceSha256: string;
  altText: string;
  metadata: ExportMetadataFields;
  variants: PublicationVariant[];
}

interface LivePointer {
  revision: number;
  version: number | null;
}
type RestoreSnapshot = Pick<
  PhotoPublicationSnapshot,
  | 'photoId'
  | 'revision'
  | 'firstPublishedAt'
  | 'metadata'
  | 'altText'
  | 'variants'
> & { tags: { id: string; revision: number }[] };
type Before = { version: number; snapshot: RestoreSnapshot } | null;
type Job = {
  version: number;
  photoId: string;
  inputSha256: string;
  baseVersion: number;
  before: Before;
} & (
  | {
      operation: 'publish';
      snapshot: PhotoPublicationSnapshot;
      sourceId: string;
      sourceSha256: string;
      metadata: ExportMetadataFields;
      capture: CaptureTime | null;
      processing?: true;
      replacesReadyVersion?: number;
      heicProfileSha256?: string;
      jpegImportProfileSha256?: string | null;
      assetVersion?: number;
    }
  | { operation: 'withdraw'; expected: LivePointer }
);

function fail(
  message: string,
  code: 'conflict' | 'not_found' = 'conflict',
): never {
  throw new CatalogueError(code, message);
}

export function publishRequest(value: unknown): PublishRequest {
  if (!value || typeof value !== 'object')
    invalid('Supply a publication plan.');
  const input = value as PublishRequest;
  validId(input.requestId);
  validRevision(input.baseVersion);
  validRevision(input.revision);
  if (
    typeof input.sourceSha256 !== 'string' ||
    !fingerprint.test(input.sourceSha256) ||
    typeof input.altText !== 'string' ||
    !input.metadata ||
    typeof input.metadata !== 'object' ||
    !Array.isArray(input.variants) ||
    !input.variants.length ||
    input.variants.length > 4
  )
    invalid('Supply the attached source and its prepared JPEG sizes.');
  const metadata = { ...emptyExportMetadata };
  for (const key of Object.keys(metadata) as (keyof ExportMetadataFields)[]) {
    if (typeof input.metadata[key] !== 'string')
      invalid('Supply the approved JPEG metadata fields.');
    metadata[key] = input.metadata[key];
  }
  const variants = input.variants.map((variant) => {
    if (
      !variant ||
      !Number.isSafeInteger(variant.width) ||
      !Number.isSafeInteger(variant.height) ||
      !Number.isSafeInteger(variant.bytes) ||
      variant.bytes < 1 ||
      variant.bytes > maxAssetBytes ||
      typeof variant.sha256 !== 'string' ||
      typeof variant.encodedSha256 !== 'string' ||
      !fingerprint.test(variant.sha256) ||
      !fingerprint.test(variant.encodedSha256)
    )
      invalid('A prepared JPEG size is invalid or exceeds 4 MiB.');
    return {
      width: variant.width,
      height: variant.height,
      bytes: variant.bytes,
      sha256: variant.sha256,
      encodedSha256: variant.encodedSha256,
    };
  });
  if (new Set(variants.map(({ sha256 }) => sha256)).size !== variants.length)
    invalid('Prepared JPEG sizes must be distinct.');
  return {
    requestId: input.requestId,
    baseVersion: input.baseVersion,
    revision: input.revision,
    sourceSha256: input.sourceSha256,
    altText: text(input.altText, 1000)?.trim() ?? '',
    metadata,
    variants,
  };
}

function encode(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

async function digest(value: ArrayBuffer) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', value));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

async function boundedBytes(
  body: ReadableStream<Uint8Array> | null,
  max: number,
) {
  if (!body) invalid('The JPEG is missing.');
  const reader = body.getReader();
  const bytes = new Uint8Array(max);
  let used = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      if (used + result.value.byteLength > max) {
        await reader.cancel();
        invalid('The JPEG is larger than the preparation limit.');
      }
      bytes.set(result.value, used);
      used += result.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return bytes.buffer.slice(0, used);
}

function approvedPacket(metadata: ExportMetadataFields) {
  try {
    return createExportMetadata(metadata);
  } catch (error) {
    invalid(
      error instanceof Error ? error.message : 'JPEG metadata is invalid.',
    );
  }
}

function restoreSnapshot(snapshot: PhotoPublicationSnapshot): RestoreSnapshot {
  return {
    ...snapshot,
    tags: snapshot.tags.map(({ id, revision }) => ({ id, revision })),
  };
}

export class PhotoPublication {
  private readonly db: CatalogueDatabase;
  private readonly storage: DraftPhotoBucket;
  private readonly releases: ReleaseRepository;
  private readonly catalogue: CatalogueRepository;

  constructor(db: CatalogueDatabase, storage: DraftPhotoBucket) {
    this.db = db;
    this.storage = storage;
    this.releases = new ReleaseRepository(db);
    this.catalogue = new CatalogueRepository(db);
  }

  private sql(query: string, ...values: (string | number | null)[]) {
    return this.db.prepare(query).bind(...values);
  }

  private async job(photoId: string, version: number): Promise<Job> {
    validId(photoId);
    validRevision(version);
    const row = await this.sql(
      'SELECT plan_json FROM catalogue_photo_release_jobs WHERE version=? AND photo_id=?',
      version,
      photoId,
    ).first<{ plan_json: string }>();
    if (!row) fail('Publication preparation is unavailable.', 'not_found');
    return JSON.parse(row.plan_json) as Job;
  }

  private async replay(
    requestId: string,
    inputHash: string,
    photoId: string,
    operation: Job['operation'],
  ) {
    const row = await this.sql(
      `SELECT j.plan_json,j.input_sha256,j.photo_id,j.operation FROM catalogue_releases r
      JOIN catalogue_photo_release_jobs j ON r.version=j.version WHERE r.request_id=?`,
      requestId,
    ).first<{
      plan_json: string;
      input_sha256: string;
      photo_id: string;
      operation: string;
    }>();
    if (!row) return null;
    if (
      row.input_sha256 !== inputHash ||
      row.photo_id !== photoId ||
      row.operation !== operation
    )
      fail('This request already belongs to a different publication.');
    return JSON.parse(row.plan_json) as Job;
  }

  private async record(job: Job) {
    await this.sql(
      `INSERT INTO catalogue_photo_release_jobs (version,photo_id,operation,input_sha256,plan_json)
      VALUES (?,?,?,?,?) ON CONFLICT(version) DO NOTHING`,
      job.version,
      job.photoId,
      job.operation,
      job.inputSha256,
      JSON.stringify(job),
    ).run();
    return this.job(job.photoId, job.version);
  }

  private async before(photoId: string): Promise<Before> {
    const live = await readLivePhoto(this.db, photoId);
    return (
      live && {
        version: live.version,
        snapshot: restoreSnapshot(live.snapshot),
      }
    );
  }

  async status(photoId: string) {
    validId(photoId);
    const row = await this.sql(
      `SELECT a.version AS base,p.photo_revision,l.version AS live_version,
      (SELECT j.version FROM catalogue_photo_release_jobs j JOIN catalogue_releases r ON j.version=r.version
        WHERE j.photo_id=?1 AND j.operation='publish' AND r.base_version=a.version AND r.sealed_at IS NOT NULL
        ORDER BY j.version DESC LIMIT 1) AS prepared,
      (SELECT version FROM photo_ready_sets WHERE photo_id=?1) AS ready,
      g.caption AS gallery_caption,g.location AS gallery_location,
      EXISTS (SELECT 1 FROM photo_private_originals WHERE photo_id=?1) AS has_original
      FROM catalogue_active_release a LEFT JOIN published_photos p ON p.photo_id=?1
      LEFT JOIN catalogue_live_photos l ON l.photo_id=p.photo_id
      LEFT JOIN photo_gallery_drafts g ON g.photo_id=?1 WHERE a.singleton=1`,
      photoId,
    ).first<{
      base: number;
      photo_revision: number | null;
      live_version: number | null;
      prepared: number | null;
      ready: number | null;
      has_original: number;
      gallery_caption: string | null;
      gallery_location: string | null;
    }>();
    if (!row) throw new Error('Publication storage is unavailable.');
    return {
      baseVersion: row.base,
      live:
        row.photo_revision === null
          ? null
          : { revision: row.photo_revision, version: row.live_version },
      prepared:
        row.prepared === null
          ? null
          : await this.preview(photoId, row.prepared),
      ready: row.ready === null ? null : await this.preview(photoId, row.ready),
      gallery: { caption: row.gallery_caption, location: row.gallery_location },
      hasOriginal: Boolean(row.has_original),
      sourceRemovalPending:
        row.ready !== null &&
        (await new DraftAttachmentRepository(this.db).hasRetired(photoId)),
    };
  }

  async preview(photoId: string, version: number) {
    const job = await this.job(photoId, version);
    if (job.operation !== 'publish')
      fail('Photo preview unavailable.', 'not_found');
    const sealed = job.processing
      ? (await this.readyVersion(photoId)) === version
      : (await this.releases.getCandidate(version)).sealedAt !== null;
    return {
      version,
      sealed,
      snapshot: job.snapshot,
      strictJpeg: job.jpegImportProfileSha256 !== undefined,
    };
  }

  private async readyVersion(photoId: string) {
    return (
      (
        await this.sql(
          'SELECT version FROM photo_ready_sets WHERE photo_id=?',
          photoId,
        ).first<{ version: number }>()
      )?.version ?? null
    );
  }

  async prepare(
    photoId: string,
    input: PublishRequest,
    processing = false,
    replacesReadyVersion?: number,
  ) {
    validId(photoId);
    const replacing = replacesReadyVersion !== undefined;
    if (replacing) validRevision(replacesReadyVersion);
    const inputSha256 = await digest(
      encode({
        photoId,
        ...input,
        ...(processing ? { processing } : {}),
        ...(replacing ? { replacesReadyVersion } : {}),
      }),
    );
    const prior = await this.replay(
      input.requestId,
      inputSha256,
      photoId,
      'publish',
    );
    if (prior) return this.preview(photoId, prior.version);
    const readyVersion = processing ? await this.readyVersion(photoId) : null;
    if (processing && readyVersion !== (replacesReadyVersion ?? null))
      fail(
        'The verified image set changed. Reload the photo before preparing.',
      );
    const draft = await this.catalogue.getPhotoDraft(photoId);
    if (draft?.revision !== input.revision)
      fail('The draft changed. Reload it before preparing publication.');
    const attachments = new DraftAttachmentRepository(this.db);
    const attachment = replacing
      ? await attachments.original(photoId)
      : await attachments.get(photoId, Date.now());
    const sourceId =
      attachment && 'attachment_id' in attachment
        ? attachment.attachment_id
        : attachment?.state === 'attached'
          ? attachment.id
          : null;
    if (!attachment || !sourceId || attachment.sha256 !== input.sourceSha256)
      fail('The private source changed or is unavailable.');
    const replaced = replacing
      ? await this.job(photoId, replacesReadyVersion)
      : null;
    if (replaced?.operation === 'withdraw')
      fail('The verified image set is unavailable.');
    if (replaced && (await attachments.hasRetired(photoId)))
      fail(
        'Finish removing the temporary draft files before replacing images.',
      );
    const source = await this.storage.get(draftAttachmentPrefix + sourceId, {
      range: {
        offset: 0,
        length: Math.min(attachment.byte_length, INPUT_LIMITS.headerBytes),
      },
    });
    if (!source) fail('The private source is unavailable.');
    const newImport = await this.sql(
      'SELECT 1 FROM photo_import_items WHERE photo_id=? LIMIT 1',
      photoId,
    ).first();
    let width, height, heicProfileSha256, jpegImportProfileSha256;
    try {
      const prefix = new Blob([
        await boundedBytes(source.body, INPUT_LIMITS.headerBytes),
      ]);
      if (isHeicType(source.httpMetadata?.contentType ?? null)) {
        if (!processing)
          invalid('Save the HEIC image set as Ready before publishing.');
        const heic = await inspectQualifiedHeic(prefix);
        ({ width, height, profileSha256: heicProfileSha256 } = heic);
      } else {
        const qualified = newImport
          ? await inspectImportJpeg(prefix, attachment.byte_length)
          : null;
        jpegImportProfileSha256 = qualified?.profileSha256;
        const frame = qualified ?? (await inspectJpeg(prefix));
        width = frame.orientation >= 5 ? frame.height : frame.width;
        height = frame.orientation >= 5 ? frame.width : frame.height;
      }
    } catch (error) {
      invalid(
        error instanceof Error
          ? error.message
          : 'The private photo header could not be validated.',
      );
    }
    const geometry = derivativeGeometry(width, height);
    if (
      geometry.length !== input.variants.length ||
      geometry.some(
        (size, index) =>
          size.width !== input.variants[index].width ||
          size.height !== input.variants[index].height ||
          input.variants[index].encodedSha256 === attachment.sha256,
      )
    )
      invalid(
        'Supply the complete JPEG size set for this source, with its original proportions.',
      );
    const metadata =
      replaced?.snapshot.metadata ??
      approvedPacket(input.metadata).recipe.fields;
    if (
      !replaced &&
      metadata.captureDate &&
      metadata.captureDate !==
        (await readPhotoExportMetadata(this.catalogue, photoId)).captureDate
    )
      fail(
        'The saved capture date changed. Reload the photo details before preparing.',
      );
    return this.plan(
      photoId,
      draft,
      replaced
        ? {
            ...input,
            metadata: replaced.metadata,
            altText: replaced.snapshot.altText,
          }
        : input,
      inputSha256,
      sourceId,
      metadata,
      {
        ...(processing ? { processing: true } : {}),
        ...(replacing ? { replacesReadyVersion } : {}),
        ...(heicProfileSha256 ? { heicProfileSha256 } : {}),
        ...(newImport && !heicProfileSha256
          ? { jpegImportProfileSha256: jpegImportProfileSha256 ?? null }
          : {}),
      },
      replaced?.capture,
    );
  }

  private async plan(
    photoId: string,
    draft: PhotoRevision,
    input: PublishRequest,
    inputSha256: string,
    sourceId: string,
    metadata: PhotoPublicationSnapshot['metadata'],
    options: {
      processing?: true;
      replacesReadyVersion?: number;
      assetVersion?: number;
      heicProfileSha256?: string;
      jpegImportProfileSha256?: string | null;
    },
    capture = metadata.captureDate ? (draft.metadata?.capture ?? null) : null,
  ) {
    const rows = (
      await this.sql(
        `SELECT d.tag_id AS id,coalesce(p.revision,d.revision) AS revision,
      coalesce(p.name,d.name) AS name,coalesce(p.notes,d.notes) AS notes,p.tag_id IS NULL AS fresh,
      CASE WHEN p.tag_id IS NULL THEN (SELECT json_group_array(alias) FROM tag_draft_aliases WHERE tag_id=d.tag_id AND tag_revision=d.revision)
           ELSE (SELECT json_group_array(alias) FROM tag_public_aliases WHERE tag_id=p.tag_id AND tag_revision=p.revision) END AS aliases
      FROM photo_draft_tags m JOIN tag_drafts d ON d.tag_id=m.tag_id
      LEFT JOIN tag_public p ON p.tag_id=m.tag_id WHERE m.photo_id=? AND m.photo_revision=? ORDER BY d.tag_id`,
        photoId,
        input.revision,
      ).all<{
        id: string;
        revision: number;
        name: string;
        notes: string;
        fresh: number;
        aliases: string;
      }>()
    ).results;
    if (
      !options.processing &&
      (!rows.length || rows.length !== draft.tagIds.length)
    )
      invalid('Assign at least one tag to the photo before publishing.');
    const before = await this.before(photoId);
    const date = await this.sql(
      `SELECT coalesce((SELECT first_published_at FROM published_photos WHERE photo_id=?1),
      (SELECT min(json_extract(j.plan_json,'$.snapshot.firstPublishedAt')) FROM catalogue_photo_release_jobs j
        JOIN catalogue_release_activations a ON a.release_version=j.version WHERE j.photo_id=?1 AND j.operation='publish')) AS date`,
      photoId,
    ).first<{ date: number | null }>();
    const release = await this.releases.begin({
      requestId: input.requestId,
      baseVersion: input.baseVersion,
      projectionSha256: inputSha256,
      steps: ['assets'],
      artifacts: [manifestRequirement],
    });
    const gallery = options.processing
      ? null
      : await this.sql(
          `SELECT g.caption,g.location FROM photo_gallery_drafts g JOIN photo_drafts d USING(photo_id)
           WHERE g.photo_id=? AND d.revision=?`,
          photoId,
          input.revision,
        ).first<GalleryText>();
    const snapshot: PhotoPublicationSnapshot = {
      photoId,
      revision: input.revision,
      firstPublishedAt: date?.date ?? Date.now(),
      metadata: applyGalleryText(metadata, gallery),
      altText: input.altText,
      variants: input.variants,
      tags: rows.map(({ fresh, aliases, ...tag }) => ({
        ...tag,
        becomesPublic: !!fresh,
        aliases: JSON.parse(aliases) as string[],
      })),
    };
    await this.record({
      version: release.version,
      photoId,
      inputSha256,
      operation: 'publish',
      baseVersion: input.baseVersion,
      sourceId,
      sourceSha256: input.sourceSha256,
      metadata: input.metadata,
      capture,
      snapshot,
      before,
      ...options,
    });
    return this.preview(photoId, release.version);
  }

  async upload(
    photoId: string,
    version: number,
    sha256: string,
    request: Request,
  ) {
    const job = await this.job(photoId, version);
    if (job.operation !== 'publish' || job.assetVersion)
      fail('Publication asset unavailable.', 'not_found');
    const asset = job.snapshot.variants.find((item) => item.sha256 === sha256);
    if (!asset) fail('Publication asset unavailable.', 'not_found');
    if (
      !job.processing &&
      (await this.releases.active()).version !== job.baseVersion
    )
      fail('The active release changed. Prepare publication again.');
    if (request.headers.get('Content-Type') !== 'image/jpeg')
      invalid('Send the prepared JPEG.');
    const bytes = await boundedBytes(request.body, maxAssetBytes);
    if ((await digest(bytes)) !== asset.encodedSha256)
      invalid('The JPEG does not match the prepared encoding.');
    let offset, frame;
    try {
      offset = verifyDerivativeJpeg(new Uint8Array(bytes));
      frame = await inspectJpeg(new Blob([bytes]));
    } catch {
      invalid(
        'The derivative contains unsupported JPEG data or private metadata.',
      );
    }
    if (
      frame.orientation !== 1 ||
      frame.width !== asset.width ||
      frame.height !== asset.height
    )
      invalid('The derivative geometry changed.');
    const requiredProfile =
      job.heicProfileSha256 ?? job.jpegImportProfileSha256;
    if (requiredProfile !== undefined) {
      const derivative = new Uint8Array(bytes);
      try {
        verifyFullChromaJpeg(derivative);
      } catch {
        invalid('The import export must use full 4:4:4 colour sampling.');
      }
      const icc = readDerivativeIcc(derivative);
      const profileSha256 = icc ? await digest(icc.buffer) : null;
      if (profileSha256 !== requiredProfile)
        invalid('The JPEG must preserve the original colour profile.');
    }
    const { segment } = approvedPacket(job.metadata);
    const output = segment
      ? await new Blob([
          bytes.slice(0, offset),
          segment,
          bytes.slice(offset),
        ]).arrayBuffer()
      : bytes;
    if (
      output.byteLength !== asset.bytes ||
      (await digest(output)) !== asset.sha256
    )
      invalid('The JPEG does not match the approved export.');
    const key = publicationAssetKey(photoId, version, asset.sha256);
    const store = async () => {
      await this.storage.put(key, output, {
        onlyIf: { etagDoesNotMatch: '*' },
        sha256,
        httpMetadata: { contentType: 'image/jpeg' },
      });
      await verifyStoredArtifact(this.storage, {
        ...asset,
        key,
        name: 'photo JPEG',
        items: 1,
        schemaVersion: 1,
      });
    };
    if (job.processing && job.replacesReadyVersion === undefined)
      await writeAttachment(
        new DraftAttachmentRepository(this.db),
        job.sourceId,
        store,
      );
    else await store();
  }

  async previewAsset(photoId: string, version: number, sha256: string) {
    const job = await this.job(photoId, version);
    if (job.operation !== 'publish')
      fail('Photo preview unavailable.', 'not_found');
    const { snapshot, sealed } = await this.preview(photoId, version);
    const asset =
      sealed && snapshot.variants.find((item) => item.sha256 === sha256);
    if (!asset) fail('Photo preview unavailable.', 'not_found');
    return this.storage.get(
      publicationAssetKey(photoId, job.assetVersion ?? version, asset.sha256),
    );
  }

  private async verifyAssets(job: Job) {
    if (job.operation !== 'publish') return;
    for (const asset of job.snapshot.variants) {
      await verifyStoredArtifact(this.storage, {
        ...asset,
        name: 'photo JPEG',
        schemaVersion: 1,
        items: 1,
        key: publicationAssetKey(
          job.photoId,
          job.assetVersion ?? job.version,
          asset.sha256,
        ),
      });
    }
  }

  async finish(photoId: string, version: number) {
    const job = await this.job(photoId, version);
    if (job.operation === 'publish' && job.processing)
      fail('Save the verified image set before publishing.');
    const candidate = await this.releases.getCandidate(version);
    if (candidate.sealedAt !== null) return;
    await this.verifyAssets(job);
    await stageReleaseArtifact(
      this.releases,
      this.storage,
      version,
      'photo-change',
      encode({
        version,
        schema: 1,
        items: [
          {
            photoId,
            before: job.before,
            after:
              job.operation === 'publish'
                ? restoreSnapshot(job.snapshot)
                : null,
          },
        ],
      }),
    );
    await this.releases.checkpoint(version, 'assets', 0, {
      cursor: null,
      complete: true,
    });
    await this.releases.seal(version);
  }

  async saveReady(photoId: string, version: number) {
    const job = await this.job(photoId, version);
    if (job.operation !== 'publish' || !job.processing)
      fail('This image set cannot be saved as Ready.');
    const attachments = new DraftAttachmentRepository(this.db);
    if (job.replacesReadyVersion !== undefined) {
      if ((await this.readyVersion(photoId)) === version)
        return this.status(photoId);
      await this.verifyAssets(job);
      const original = await attachments.original(photoId);
      if (
        original?.attachment_id !== job.sourceId ||
        original.sha256 !== job.sourceSha256
      )
        fail('The private original changed or is unavailable.');
      await verifyStoredArtifact(this.storage, {
        name: 'private original',
        schemaVersion: 1,
        items: 1,
        key: draftAttachmentPrefix + job.sourceId,
        bytes: original.byte_length,
        sha256: job.sourceSha256,
      });
      const updated = await this.sql(
        `UPDATE photo_ready_sets SET version=?2
         WHERE photo_id=?1 AND version=?3
           AND EXISTS (SELECT 1 FROM photo_drafts WHERE photo_id=?1 AND revision=?4)
           AND EXISTS (SELECT 1 FROM photo_private_originals WHERE photo_id=?1 AND attachment_id=?5 AND sha256=?6)
         RETURNING version`,
        photoId,
        version,
        job.replacesReadyVersion,
        job.snapshot.revision,
        job.sourceId,
        job.sourceSha256,
      ).first<{ version: number }>();
      if (!updated && (await this.readyVersion(photoId)) !== version)
        fail(
          'The photo, original, or verified image set changed. Reload the photo.',
        );
      return this.status(photoId);
    }
    if ((await this.readyVersion(photoId)) !== version) {
      await this.verifyAssets(job);
      const source = await attachments.get(photoId, Date.now());
      // A concurrent Save as Ready can commit before this request reads the attachment.
      if (source?.id !== job.sourceId || source.state !== 'attached') {
        if ((await this.readyVersion(photoId)) !== version)
          fail('The draft or its source changed. Open the photo again.');
      } else {
        await verifyStoredArtifact(this.storage, {
          name: job.heicProfileSha256
            ? 'private original HEIC'
            : 'private original JPEG',
          schemaVersion: 1,
          items: 1,
          key: draftAttachmentPrefix + source.id,
          bytes: source.byte_length,
          sha256: job.sourceSha256,
        });
        const [, ready] = await writeCatalogueBatch(this.db, [
          this.sql(
            `INSERT INTO photo_ready_sets (photo_id,version)
          SELECT ?1,?2 WHERE EXISTS (SELECT 1 FROM photo_drafts WHERE photo_id=?1 AND revision=?3)
            AND EXISTS (SELECT 1 FROM photo_draft_attachments WHERE photo_id=?1 AND id=?4 AND sha256=?5 AND state='attached')
          ON CONFLICT(photo_id) DO NOTHING`,
            photoId,
            version,
            job.snapshot.revision,
            job.sourceId,
            job.sourceSha256,
          ),
          this.sql(
            'SELECT version FROM photo_ready_sets WHERE photo_id=?',
            photoId,
          ),
          this.sql(
            `INSERT INTO photo_private_originals (photo_id,attachment_id,sha256,byte_length)
          SELECT photo_id,id,sha256,byte_length FROM photo_draft_attachments
          WHERE photo_id=?1 AND id=?2 AND state='attached'
            AND EXISTS (SELECT 1 FROM photo_ready_sets WHERE photo_id=?1 AND version=?3)
          ON CONFLICT(photo_id) DO NOTHING`,
            photoId,
            job.sourceId,
            version,
          ),
          this.sql(
            `UPDATE photo_draft_attachments SET state='retired'
          WHERE id=?1 AND state='attached'
            AND EXISTS (SELECT 1 FROM photo_ready_sets WHERE photo_id=?2 AND version=?3)
            AND EXISTS (SELECT 1 FROM photo_private_originals WHERE photo_id=?2 AND attachment_id=?1)`,
            job.sourceId,
            photoId,
            version,
          ),
        ]);
        if (ready.results[0]?.version !== version)
          fail('The draft or its source changed. Open the photo again.');
      }
    }
    await removeRetiredDraftFiles(attachments, this.storage, photoId);
    return this.status(photoId);
  }

  async publishReady(
    photoId: string,
    requestId: string,
    baseVersion: number,
    revision: number,
    expectedVersion: number,
    altText: string,
  ) {
    validId(photoId);
    validId(requestId);
    validRevision(revision);
    validRevision(expectedVersion);
    const inputSha256 = await digest(
      encode({
        photoId,
        requestId,
        baseVersion,
        revision,
        expectedVersion,
        altText,
      }),
    );
    const prior = await this.replay(requestId, inputSha256, photoId, 'publish');
    if (prior) {
      const committed = await this.releases.getActivated(prior.version);
      if (committed) return committed;
      await this.finish(photoId, prior.version);
      return this.activate(photoId, prior.version);
    }
    if ((await this.readyVersion(photoId)) !== expectedVersion)
      fail(
        'The verified image set changed. Reload the photo before publishing.',
      );
    if (await new DraftAttachmentRepository(this.db).hasRetired(photoId))
      fail('Finish removing the temporary draft files before publishing.');
    const ready = await this.job(photoId, expectedVersion);
    const draft = await this.catalogue.getPhotoDraft(photoId);
    if (ready.operation !== 'publish' || draft?.revision !== revision)
      fail('The photo changed. Reload it before publishing.');
    const snapshot = ready.snapshot;
    const prepared = await this.plan(
      photoId,
      draft,
      {
        requestId,
        baseVersion,
        revision,
        altText,
        sourceSha256: ready.sourceSha256,
        metadata: ready.metadata,
        variants: snapshot.variants,
      },
      inputSha256,
      ready.sourceId,
      snapshot.metadata,
      { assetVersion: expectedVersion },
      ready.capture,
    );
    await this.finish(photoId, prepared.version);
    return this.activate(photoId, prepared.version);
  }

  private removeInvalidCovers(photoId: string) {
    return [
      this.sql(
        `UPDATE collection_public SET cover_photo_id=NULL WHERE cover_photo_id=?1 AND EXISTS (SELECT 1 FROM collection_tags t
        WHERE t.collection_id=collection_public.collection_id AND NOT EXISTS(SELECT 1 FROM published_photo_tags p WHERE p.photo_id=?1 AND p.tag_id=t.tag_id))`,
        photoId,
      ),
      this.sql(
        `UPDATE tag_public SET cover_photo_id=NULL WHERE cover_photo_id=?1 AND NOT EXISTS(SELECT 1 FROM published_photo_tags p WHERE p.photo_id=?1 AND p.tag_id=tag_public.tag_id)`,
        photoId,
      ),
    ];
  }

  private publishStatements(job: Job & { operation: 'publish' }) {
    const {
      photoId,
      version,
      snapshot: { revision, firstPublishedAt, metadata, altText, tags },
      capture,
    } = job;
    const tagPlan = JSON.stringify(
      tags.map(({ id, revision, becomesPublic }) => ({
        id,
        revision,
        becomesPublic,
      })),
    );
    return [
      this.sql(
        `INSERT INTO catalogue_photo_release_guard SELECT CASE WHEN
        EXISTS(SELECT 1 FROM photo_drafts WHERE photo_id=?1 AND revision=?2)
        AND ((?6 IS NULL AND EXISTS(SELECT 1 FROM photo_draft_attachments WHERE photo_id=?1 AND id=?3 AND sha256=?4 AND state='attached'))
          OR EXISTS (SELECT 1 FROM photo_ready_sets WHERE photo_id=?1 AND version=?6))
        AND (SELECT count(*) FROM photo_draft_tags WHERE photo_id=?1 AND photo_revision=?2)=json_array_length(?5)
        AND NOT EXISTS (SELECT 1 FROM json_each(?5) t WHERE NOT EXISTS(
          SELECT 1 FROM photo_draft_tags WHERE photo_id=?1 AND photo_revision=?2 AND tag_id=json_extract(t.value,'$.id'))
          OR (json_extract(t.value,'$.becomesPublic')=1 AND NOT EXISTS (SELECT 1 FROM tag_drafts WHERE tag_id=json_extract(t.value,'$.id') AND revision=json_extract(t.value,'$.revision')))
          OR (json_extract(t.value,'$.becomesPublic')=0 AND NOT EXISTS (SELECT 1 FROM published_tags WHERE tag_id=json_extract(t.value,'$.id') AND tag_revision=json_extract(t.value,'$.revision')))
        ) THEN 1 ELSE 0 END`,
        photoId,
        revision,
        job.sourceId,
        job.sourceSha256,
        tagPlan,
        job.assetVersion ?? null,
      ),
      this.sql(
        `WITH tags_to_publish AS (
        SELECT json_extract(value,'$.id') AS id,json_extract(value,'$.revision') AS revision FROM json_each(?1)
        WHERE json_extract(value,'$.becomesPublic')=1
      ), incoming AS (
        SELECT d.tag_id,d.normalized_name AS claim FROM tags_to_publish t JOIN tag_drafts d ON d.tag_id=t.id AND d.revision=t.revision
        UNION ALL
        SELECT a.tag_id,a.normalized_alias AS claim FROM tags_to_publish t JOIN tag_draft_aliases a ON a.tag_id=t.id AND a.tag_revision=t.revision
      ) INSERT INTO catalogue_photo_release_guard SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM incoming i WHERE EXISTS(SELECT 1 FROM tag_public p WHERE p.normalized_name=i.claim AND p.tag_id<>i.tag_id)
          OR EXISTS(SELECT 1 FROM tag_public_aliases a WHERE a.normalized_alias=i.claim AND a.tag_id<>i.tag_id)
      ) THEN 1 ELSE 0 END`,
        tagPlan,
      ),
      this.sql(
        `INSERT INTO published_tags (tag_id,tag_revision)
        SELECT json_extract(value,'$.id'),json_extract(value,'$.revision') FROM json_each(?) WHERE json_extract(value,'$.becomesPublic')=1`,
        tagPlan,
      ),
      this.sql('DELETE FROM published_photo_tags WHERE photo_id=?', photoId),
      this.sql(
        `INSERT INTO published_photos (photo_id,photo_revision,first_published_at) VALUES (?,?,?)
        ON CONFLICT(photo_id) DO UPDATE SET photo_revision=excluded.photo_revision`,
        photoId,
        revision,
        firstPublishedAt,
      ),
      this.sql(
        `INSERT INTO published_photo_tags (photo_id,photo_revision,tag_id,first_published_at)
        SELECT ?1,?2,json_extract(value,'$.id'),p.first_published_at FROM json_each(?3),published_photos p WHERE p.photo_id=?1`,
        photoId,
        revision,
        tagPlan,
      ),
      this.sql('DELETE FROM photo_metadata_public WHERE photo_id=?', photoId),
      this.sql(
        `INSERT INTO photo_metadata_public (photo_id,photo_revision,title,caption,alt_text,keywords_json,creators_json,copyright_owners_json,copyright_notice,credit_line,
        capture_precision,capture_date,capture_time,capture_subseconds,offset_minutes,offset_source,capture_utc,clock_correction_seconds,public_visibility)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'none')`,
        photoId,
        revision,
        metadata.title || null,
        metadata.caption || null,
        altText || null,
        JSON.stringify(metadata.keywords),
        JSON.stringify(metadata.creators),
        JSON.stringify(metadata.copyrightOwners),
        metadata.copyrightNotice || null,
        metadata.credit || null,
        capture?.precision ?? 'unknown',
        capture?.localDate ?? null,
        capture?.localTime ?? null,
        capture?.subseconds ?? null,
        capture?.offsetMinutes ?? null,
        capture?.offsetMinutes != null ? 'Owner approved' : null,
        capture?.utcInstant ?? null,
      ),
      this.sql(
        `INSERT INTO catalogue_live_photos (photo_id,version) VALUES (?,?) ON CONFLICT(photo_id) DO UPDATE SET version=excluded.version`,
        photoId,
        version,
      ),
      ...this.removeInvalidCovers(photoId),
      this.db.prepare('DELETE FROM catalogue_photo_release_guard'),
    ];
  }

  async activate(photoId: string, version: number) {
    const job = await this.job(photoId, version);
    if (job.operation === 'publish' && job.processing)
      fail('Publish the Ready photo to create a public release.');
    const committed = await this.releases.getActivated(version);
    if (committed) return committed;
    await this.verifyAssets(job);
    const statements =
      job.operation === 'publish'
        ? this.publishStatements(job)
        : [
            this.sql(
              `INSERT INTO catalogue_photo_release_guard SELECT CASE WHEN EXISTS(SELECT 1 FROM published_photos p
        LEFT JOIN catalogue_live_photos l ON l.photo_id=p.photo_id WHERE p.photo_id=? AND p.photo_revision=? AND l.version IS ?) THEN 1 ELSE 0 END`,
              photoId,
              job.expected.revision,
              job.expected.version,
            ),
            this.sql(
              'DELETE FROM catalogue_live_photos WHERE photo_id=?',
              photoId,
            ),
            this.sql(
              'DELETE FROM published_photo_tags WHERE photo_id=?',
              photoId,
            ),
            ...this.removeInvalidCovers(photoId),
            this.sql('DELETE FROM published_photos WHERE photo_id=?', photoId),
            this.db.prepare('DELETE FROM catalogue_photo_release_guard'),
          ];
    return this.releases.activate(
      version,
      { sha256: job.inputSha256, statements },
      this.storage,
    );
  }

  async withdraw(
    photoId: string,
    requestId: string,
    baseVersion: number,
    expected: LivePointer,
  ) {
    validId(photoId);
    validId(requestId);
    validRevision(baseVersion);
    validRevision(expected.revision);
    if (expected.version !== null) validRevision(expected.version);
    const inputSha256 = await digest(
      encode({ photoId, requestId, baseVersion, expected }),
    );
    const prior = await this.replay(
      requestId,
      inputSha256,
      photoId,
      'withdraw',
    );
    let version = prior?.version;
    if (version === undefined) {
      const current = await this.status(photoId);
      if (
        !current.live ||
        current.live.revision !== expected.revision ||
        current.live.version !== expected.version
      )
        fail('The published photo changed. Refresh before unpublishing.');
      const before = await this.before(photoId);
      const release = await this.releases.begin({
        requestId,
        baseVersion,
        projectionSha256: inputSha256,
        steps: ['assets'],
        artifacts: [manifestRequirement],
      });
      version = release.version;
      await this.record({
        version,
        photoId,
        inputSha256,
        operation: 'withdraw',
        baseVersion,
        expected,
        before,
      });
    }
    await this.finish(photoId, version);
    return this.activate(photoId, version);
  }
}
