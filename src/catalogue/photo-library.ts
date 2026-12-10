import type { CatalogueDatabase } from './d1.ts';
import { invalid } from './model.ts';
import { validId } from './validation.ts';
import {
  ownerPhotoAssetPath,
  publicationAssetPath,
  type PublicationVariant,
} from './live-photos.ts';
import { importLimit, latestImport } from './photo-imports.ts';

const pageSize = 24;
const dates = ['from', 'to'] as const;

export interface PhotoLibraryFilters {
  status: 'all' | 'new' | 'draft' | 'ready' | 'published' | 'removal';
  tag: string | null;
  collection: string | null;
  from: string | null;
  to: string | null;
}

export function photoLibraryFilters(
  params: URLSearchParams,
): PhotoLibraryFilters {
  const status = params.get('status') || 'all';
  if (
    status !== 'all' &&
    status !== 'new' &&
    status !== 'draft' &&
    status !== 'ready' &&
    status !== 'published' &&
    status !== 'removal'
  )
    invalid('Choose a valid publication status.');
  const tag = params.get('tag') || null;
  const collection = params.get('collection') || null;
  if (tag) validId(tag);
  if (collection) validId(collection);
  const bounds = {
    from: params.get('from') || null,
    to: params.get('to') || null,
  };
  for (const field of dates) {
    const date = bounds[field];
    if (!date) continue;
    const instant = Date.parse(date + 'T00:00:00Z');
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(instant) ||
      new Date(instant).toISOString().slice(0, 10) !== date
    )
      invalid('Enter a valid capture date.');
  }
  if (bounds.from && bounds.to && bounds.from > bounds.to)
    invalid('The start date must be before or equal to the end date.');
  return { status, tag, collection, ...bounds };
}

function readCursor(value: string | null) {
  if (!value) return null;
  const [date, id, extra] = value.split(':');
  const time = Number(date);
  if (
    !/^\d{1,16}$/.test(date) ||
    !Number.isSafeInteger(time) ||
    !id ||
    extra !== undefined
  )
    invalid('This photo page is unavailable. Start from the first page.');
  validId(id);
  return { time, id };
}

interface PhotoRow {
  id: string;
  created_at: number;
  draft_revision: number | null;
  removal_revision: number | null;
  published_revision: number | null;
  version: number | null;
  base_version: number;
  title: string | null;
  caption: string | null;
  capture_date: string | null;
  attachment: string | null;
  ready_version: number | null;
  variants: string | null;
  has_original: number;
  ready_removal_pending: number;
  tags: string;
}

export async function readPhotoLibrary(
  db: CatalogueDatabase,
  filters: PhotoLibraryFilters,
  after: string | null = null,
) {
  const cursor = readCursor(after);
  const limit = filters.status === 'new' ? importLimit : pageSize;
  const matchingTag = (id: string) => `CASE WHEN p.draft_revision IS NOT NULL
    THEN EXISTS (SELECT 1 FROM photo_draft_tags d WHERE d.photo_id=p.id AND d.photo_revision=p.draft_revision AND d.tag_id=${id})
    ELSE EXISTS (SELECT 1 FROM published_photo_tags t WHERE t.photo_id=p.id AND t.tag_id=${id}) END`;
  const captureDate = `CASE WHEN p.draft_revision IS NOT NULL THEN draft.capture_date
    ELSE coalesce(public.capture_date,substr(nullif(json_extract(job.plan_json,'$.snapshot.metadata.captureDate'),''),1,10)) END`;
  const retiredSource = `EXISTS (
    SELECT 1 FROM photo_draft_attachments a WHERE a.photo_id=p.id AND a.state='retired')`;
  const pendingRemoval = `(p.discarded_draft_revision IS NOT NULL AND ${retiredSource})`;
  const { results } = await db
    .prepare(
      `WITH page AS MATERIALIZED (
    SELECT p.id,p.created_at,p.draft_revision,pub.photo_revision AS published_revision,live.version,
      CASE WHEN ${pendingRemoval} THEN p.discarded_draft_revision END AS removal_revision,
      (SELECT version FROM catalogue_active_release WHERE singleton=1) AS base_version,
      coalesce(draft.title,nullif(json_extract(ready_job.plan_json,'$.snapshot.metadata.title'),''),
        nullif(json_extract(job.plan_json,'$.snapshot.metadata.title'),''),public.title) AS title,
      CASE WHEN gallery.caption IS NOT NULL THEN nullif(gallery.caption,'')
        WHEN draft.photo_id IS NOT NULL THEN nullif(trim(draft.caption),'')
        ELSE coalesce(nullif(trim(json_extract(ready_job.plan_json,'$.snapshot.metadata.caption')),''),
          nullif(trim(json_extract(job.plan_json,'$.snapshot.metadata.caption')),''),nullif(trim(public.caption),''))
      END AS caption,
      ${captureDate} AS capture_date,
      ready.version AS ready_version,
      coalesce(json_extract(ready_job.plan_json,'$.snapshot.variants'),
        json_extract(job.plan_json,'$.snapshot.variants')) AS variants,
      EXISTS (SELECT 1 FROM photo_private_originals original WHERE original.photo_id=p.id) AS has_original,
      ready.version IS NOT NULL AND (${retiredSource}) AS ready_removal_pending,
      attachment.id AS attachment
    FROM photos p
    LEFT JOIN published_photos pub ON pub.photo_id=p.id
    LEFT JOIN catalogue_live_photos live ON live.photo_id=p.id
    LEFT JOIN catalogue_photo_release_jobs job ON job.photo_id=p.id AND job.version=live.version
    LEFT JOIN photo_ready_sets ready ON ready.photo_id=p.id
    LEFT JOIN catalogue_photo_release_jobs ready_job ON ready_job.version=ready.version
    LEFT JOIN photo_metadata_drafts draft ON draft.photo_id=p.id AND draft.photo_revision=p.draft_revision
    LEFT JOIN photo_gallery_drafts gallery ON gallery.photo_id=p.id
    LEFT JOIN photo_metadata_public public ON public.photo_id=p.id AND public.photo_revision=pub.photo_revision
    LEFT JOIN photo_draft_attachments attachment ON attachment.photo_id=p.id AND attachment.state='attached'
    WHERE ((?1='all' AND (p.draft_revision IS NOT NULL OR pub.photo_id IS NOT NULL OR ${pendingRemoval}))
      ${
        filters.status === 'new'
          ? `OR (?1='new' AND (pub.photo_id IS NOT NULL OR
        (p.draft_revision IS NOT NULL AND ready.version IS NOT NULL AND NOT ${retiredSource}))
        AND EXISTS (SELECT 1 FROM photo_import_items item WHERE item.photo_id=p.id AND item.duplicate_photo_id IS NULL
          AND item.duplicate_decision IS NOT 'skip'
          AND item.batch_id=(${latestImport})))`
          : ''
      }
      OR (?1='draft' AND p.draft_revision IS NOT NULL AND pub.photo_id IS NULL AND ready.version IS NULL)
      OR (?1='ready' AND ready.version IS NOT NULL AND pub.photo_id IS NULL)
      OR (?1='published' AND pub.photo_id IS NOT NULL)
      OR (?1='removal' AND (${pendingRemoval} OR (ready.version IS NOT NULL AND (${retiredSource})))))
      AND (?2 IS NULL OR (${matchingTag('?2')}))
      AND (?3 IS NULL OR (EXISTS (SELECT 1 FROM collection_drafts c WHERE c.collection_id=?3)
        AND NOT EXISTS (SELECT 1 FROM collection_tags c WHERE c.collection_id=?3 AND NOT (${matchingTag('c.tag_id')}))))
      AND (?4 IS NULL OR (${captureDate})>=?4)
      AND (?5 IS NULL OR (${captureDate})<=?5)
      ${cursor ? 'AND (p.created_at,p.id)<(?7,?8)' : ''}
    ORDER BY p.created_at DESC,p.id DESC LIMIT ?6
  )
  SELECT page.*, (SELECT json_group_array(json_object('id',id,'name',name)) FROM (
    SELECT t.tag_id AS id,t.name FROM photo_draft_tags d JOIN tag_drafts t ON t.tag_id=d.tag_id
      WHERE d.photo_id=page.id AND d.photo_revision=page.draft_revision
    UNION ALL
    SELECT t.tag_id,t.name FROM published_photo_tags d JOIN published_tags pub ON pub.tag_id=d.tag_id
      JOIN tag_public t ON t.tag_id=pub.tag_id AND t.revision=pub.tag_revision
      WHERE page.draft_revision IS NULL AND d.photo_id=page.id
    ORDER BY name COLLATE NOCASE,id
  )) AS tags FROM page ORDER BY created_at DESC,id DESC`,
    )
    .bind(
      filters.status,
      filters.tag,
      filters.collection,
      filters.from,
      filters.to,
      limit + 1,
      ...(cursor ? [cursor.time, cursor.id] : []),
    )
    .all<PhotoRow>();
  const rows = results.slice(0, limit);
  const last = rows.at(-1);
  return {
    items: rows.map((row) => {
      const variants: PublicationVariant[] = JSON.parse(row.variants ?? '[]');
      const images = variants.map(({ sha256, width }) => ({
        width,
        src:
          row.ready_version !== null
            ? ownerPhotoAssetPath(row.id, row.ready_version, sha256)
            : publicationAssetPath(row.id, row.version!, sha256),
      }));
      return {
        id: row.id,
        title: row.title,
        caption: row.caption,
        draftRevision: row.draft_revision,
        removalRevision: row.removal_revision,
        readyVersion: row.ready_version,
        readyRemovalPending: Boolean(row.ready_removal_pending),
        hasOriginal: Boolean(row.has_original),
        publication:
          row.published_revision === null
            ? null
            : {
                revision: row.published_revision,
                version: row.version,
                baseVersion: row.base_version,
              },
        captureDate: row.capture_date,
        tags: JSON.parse(row.tags) as { id: string; name: string }[],
        thumbnail:
          images[1]?.src ??
          images[0]?.src ??
          (row.attachment
            ? `/api/owner/photos/${encodeURIComponent(row.id)}/thumbnail`
            : null),
        thumbnailSrcset:
          images
            .slice(0, 3)
            .map(({ src, width }) => `${src} ${width}w`)
            .join(', ') || undefined,
      };
    }),
    next:
      last && results.length > limit ? `${last.created_at}:${last.id}` : null,
  };
}

export async function readPhotoLibraryOptions(db: CatalogueDatabase) {
  const [tags, collections] = await Promise.all([
    db
      .prepare(
        'SELECT tag_id AS id,name FROM tag_drafts ORDER BY name COLLATE NOCASE,tag_id',
      )
      .all<{ id: string; name: string }>(),
    db
      .prepare(
        `SELECT c.collection_id AS id,coalesce(c.name,(SELECT group_concat(name,' + ') FROM (
      SELECT t.name FROM collection_tags ct JOIN tag_drafts t ON t.tag_id=ct.tag_id
      WHERE ct.collection_id=c.collection_id ORDER BY t.name COLLATE NOCASE,t.tag_id
    ))) AS name FROM collection_drafts c
    WHERE c.name IS NOT NULL OR c.notes<>'' ORDER BY name COLLATE NOCASE,c.collection_id`,
      )
      .all<{ id: string; name: string }>(),
  ]);
  return { tags: tags.results, collections: collections.results };
}
