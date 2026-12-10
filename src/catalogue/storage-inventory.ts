import type { CatalogueDatabase } from './d1.ts';

export const storageCategories = [
  'originals',
  'draftSources',
  'draftPreviews',
  'pendingUploads',
  'pendingRemoval',
  'ready',
  'published',
  'staged',
  'retained',
  'manifests',
  'rootJpegs',
  'unaccounted',
] as const;

type StorageCategory = (typeof storageCategories)[number];
type ObjectUsage = { objects: number; bytes: number };
export type StorageTotals = Record<StorageCategory, ObjectUsage>;
export interface StorageInventoryPage {
  totals: StorageTotals;
  databaseBytes: number | null;
  nextCursor: string | null;
}

interface ListedObject {
  key: string;
  size: number;
}

export interface InventoryBucket {
  list(options: {
    limit: number;
    cursor?: string;
    prefix?: string;
  }): Promise<
    { objects: ListedObject[] } & (
      { truncated: false } | { truncated: true; cursor: string }
    )
  >;
}

export function emptyStorageTotals(): StorageTotals {
  return Object.fromEntries(
    storageCategories.map((name) => [name, { objects: 0, bytes: 0 }]),
  ) as StorageTotals;
}

const draftKey = /^draft-jpegs\/([A-Za-z0-9_-]{1,80})(\/thumbnail)?$/;
const variantKey =
  /^published-jpegs\/([A-Za-z0-9_-]{1,80})\/([1-9]\d*)\/([a-f0-9]{64})\.jpg$/;
const manifestKey =
  /^catalogue-releases\/([1-9]\d*)\/([a-z][a-z0-9-]{0,31})\/([a-f0-9]{64})\.json$/;

function draftRefs(objects: ListedObject[]) {
  return objects.flatMap(({ key, size }) => {
    const match = draftKey.exec(key);
    return match
      ? [{ key, size, id: match[1], thumbnail: Boolean(match[2]) }]
      : [];
  });
}

function variantRefs(objects: ListedObject[]) {
  return objects.flatMap(({ key, size }) => {
    const match = variantKey.exec(key);
    if (!match || !Number.isSafeInteger(Number(match[2]))) return [];
    return [
      { key, size, id: match[1], version: Number(match[2]), digest: match[3] },
    ];
  });
}

function manifestRefs(objects: ListedObject[]) {
  return objects.flatMap(({ key, size }) => {
    const match = manifestKey.exec(key);
    if (!match || !Number.isSafeInteger(Number(match[1]))) return [];
    return [
      {
        key,
        size,
        version: Number(match[1]),
        name: match[2],
        digest: match[3],
      },
    ];
  });
}

interface ClassifiedKey {
  key: string;
  category: StorageCategory;
}

async function classifyDrafts(
  db: CatalogueDatabase,
  refs: ReturnType<typeof draftRefs>,
) {
  if (!refs.length) return [];
  const { results } = await db
    .prepare(
      `SELECT json_extract(ref.value,'$.key') AS key,
      CASE
        WHEN original.attachment_id IS NOT NULL THEN 'originals'
        WHEN a.state='retired' OR (a.state='pending' AND a.expires_at<=?2) THEN 'pendingRemoval'
        WHEN a.state='pending' THEN 'pendingUploads'
        WHEN json_extract(ref.value,'$.thumbnail') THEN 'draftPreviews'
        ELSE 'draftSources'
      END AS category
    FROM json_each(?1) ref
    LEFT JOIN photo_private_originals original ON original.attachment_id=json_extract(ref.value,'$.id')
      AND NOT json_extract(ref.value,'$.thumbnail')
    LEFT JOIN photo_draft_attachments a ON a.id=json_extract(ref.value,'$.id')
    WHERE CASE
      WHEN original.attachment_id IS NOT NULL THEN original.byte_length=json_extract(ref.value,'$.size')
      ELSE a.id IS NOT NULL AND (json_extract(ref.value,'$.thumbnail') OR a.byte_length=json_extract(ref.value,'$.size'))
    END`,
    )
    .bind(JSON.stringify(refs), Date.now())
    .all<ClassifiedKey>();
  return results;
}

async function classifyVariants(
  db: CatalogueDatabase,
  refs: ReturnType<typeof variantRefs>,
) {
  if (!refs.length) return [];
  const { results } = await db
    .prepare(
      `SELECT json_extract(ref.value,'$.key') AS key,
      CASE
        WHEN coalesce(json_extract(live_job.plan_json,'$.assetVersion'), live.version)=j.version THEN 'published'
        WHEN ready.version IS NOT NULL THEN 'ready'
        WHEN EXISTS (
          SELECT 1 FROM catalogue_photo_release_jobs old
          JOIN catalogue_release_activations activation ON activation.release_version=old.version
          WHERE old.photo_id=j.photo_id
            AND coalesce(json_extract(old.plan_json,'$.assetVersion'),old.version)=j.version
        ) THEN 'retained'
        WHEN json_extract(j.plan_json,'$.replacesReadyVersion') IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM photo_ready_sets current
            WHERE current.photo_id=j.photo_id
              AND current.version=json_extract(j.plan_json,'$.replacesReadyVersion')
          ) THEN 'staged'
        WHEN attachment.state='retired' THEN 'pendingRemoval'
        WHEN json_extract(j.plan_json,'$.processing')=1 AND attachment.id IS NULL THEN 'unaccounted'
        ELSE 'staged'
      END AS category
    FROM json_each(?) ref
    JOIN catalogue_photo_release_jobs j ON j.version=json_extract(ref.value,'$.version')
      AND j.photo_id=json_extract(ref.value,'$.id') AND j.operation='publish'
      AND json_extract(j.plan_json,'$.assetVersion') IS NULL
    JOIN json_each(j.plan_json,'$.snapshot.variants') v
      ON json_extract(v.value,'$.sha256')=json_extract(ref.value,'$.digest')
      AND json_extract(v.value,'$.bytes')=json_extract(ref.value,'$.size')
    LEFT JOIN catalogue_live_photos live ON live.photo_id=j.photo_id
    LEFT JOIN catalogue_photo_release_jobs live_job ON live_job.version=live.version
    LEFT JOIN photo_ready_sets ready ON ready.photo_id=j.photo_id AND ready.version=j.version
    LEFT JOIN photo_draft_attachments attachment ON json_extract(j.plan_json,'$.processing')=1
      AND attachment.id=json_extract(j.plan_json,'$.sourceId')`,
    )
    .bind(JSON.stringify(refs))
    .all<ClassifiedKey>();
  return results;
}

async function classifyManifests(
  db: CatalogueDatabase,
  refs: ReturnType<typeof manifestRefs>,
) {
  if (!refs.length) return [];
  const { results } = await db
    .prepare(
      `SELECT json_extract(ref.value,'$.key') AS key, 'manifests' AS category
    FROM json_each(?) ref
    JOIN catalogue_release_artifacts artifact
      ON artifact.release_version=json_extract(ref.value,'$.version')
      AND artifact.name=json_extract(ref.value,'$.name')
      AND artifact.sha256=json_extract(ref.value,'$.digest')
      AND artifact.byte_length=json_extract(ref.value,'$.size')`,
    )
    .bind(JSON.stringify(refs))
    .all<ClassifiedKey>();
  return results;
}

async function readDatabaseSize(db: CatalogueDatabase) {
  const { meta } = await db.prepare('SELECT 1').all();
  const bytes = meta?.size_after;
  return bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0
    ? bytes
    : null;
}

export async function readStorageInventory(
  db: CatalogueDatabase,
  bucket: InventoryBucket,
  cursor?: string,
): Promise<StorageInventoryPage> {
  const page = await bucket.list({ limit: 128, cursor });
  const [drafts, variants, manifests, databaseBytes] = await Promise.all([
    classifyDrafts(db, draftRefs(page.objects)),
    classifyVariants(db, variantRefs(page.objects)),
    classifyManifests(db, manifestRefs(page.objects)),
    cursor === undefined ? readDatabaseSize(db) : null,
  ]);
  const recognized = new Map(
    [...drafts, ...variants, ...manifests].map(({ key, category }) => [
      key,
      category,
    ]),
  );
  const totals = emptyStorageTotals();
  for (const { key, size } of page.objects) {
    const category =
      recognized.get(key) ??
      (/^[^/]+\.jpe?g$/i.test(key) ? 'rootJpegs' : 'unaccounted');
    totals[category].objects += 1;
    totals[category].bytes += size;
  }
  return {
    totals,
    databaseBytes,
    nextCursor: page.truncated ? page.cursor : null,
  };
}
