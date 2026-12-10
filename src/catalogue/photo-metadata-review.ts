import type { CatalogueDatabase } from './d1.ts';
import type { readPhotoLibrary } from './photo-library.ts';

export interface MetadataReviewFields {
  tags: string[];
  collections: string[];
  caption: string;
  location: string;
}

export interface MetadataReviewPhoto {
  id: string;
  title: string;
  thumbnail: string | null;
  current: MetadataReviewFields;
  suggested?: MetadataReviewFields;
}

// Editorial examples for the disposable design catalogue. The preview uses
// no model and supplies suggestions only for these known sample photographs.
const examples = new Map<string, MetadataReviewFields>([
  [
    'The long way north',
    {
      tags: ['Water', 'Mountains', 'Reflections'],
      collections: ['Fjord country'],
      caption:
        'A still fjord mirrors the clouds between two steep mountain slopes.',
      location: 'Aurland, Norway',
    },
  ],
  [
    'Harbour before the day',
    {
      tags: ['Water', 'Boats', 'Harbours'],
      collections: ['Harbours at rest'],
      caption:
        'A quiet harbour below a row of red and ochre waterfront houses.',
      location: 'Bergen, Norway',
    },
  ],
  [
    'A small red interruption',
    {
      tags: ['Quiet places', 'Mountains', 'Cabins'],
      collections: ['Quiet places in the north'],
      caption:
        'A red cabin sits below the mountains under a sky of moving clouds.',
      location: 'Grøtfjord, Norway',
    },
  ],
]);

export async function readMetadataReviewPreview(
  db: CatalogueDatabase,
  photos: Awaited<ReturnType<typeof readPhotoLibrary>>['items'],
): Promise<MetadataReviewPhoto[]> {
  const editable = photos.filter(({ draftRevision }) => draftRevision !== null);
  if (!editable.length) return [];
  const { results } = await db
    .prepare(
      `SELECT p.id,
    coalesce(d.private_place_json,d.public_place_json) AS named_place,
    coalesce(ready_job.plan_json,live_job.plan_json) AS release,
    (SELECT json_group_array(name) FROM (
      SELECT c.name FROM collection_drafts c
      WHERE c.name IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM collection_tags t WHERE t.collection_id=c.collection_id
        AND NOT EXISTS (SELECT 1 FROM photo_draft_tags pt WHERE pt.photo_id=p.id
          AND pt.photo_revision=p.draft_revision AND pt.tag_id=t.tag_id)
      ) ORDER BY c.name COLLATE NOCASE
    )) AS collections
    FROM photos p
    LEFT JOIN photo_metadata_drafts d ON d.photo_id=p.id AND d.photo_revision=p.draft_revision
    LEFT JOIN photo_ready_sets ready ON ready.photo_id=p.id
    LEFT JOIN catalogue_live_photos live ON live.photo_id=p.id
    LEFT JOIN catalogue_photo_release_jobs ready_job ON ready_job.version=ready.version
    LEFT JOIN catalogue_photo_release_jobs live_job ON live_job.version=live.version
    WHERE p.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(editable.map(({ id }) => id)))
    .all<{
      id: string;
      named_place: string | null;
      release: string | null;
      collections: string;
    }>();
  const contexts = new Map(results.map((row) => [row.id, row]));
  return editable.map((photo) => {
    const context = contexts.get(photo.id);
    const places = JSON.parse(context?.named_place ?? '[]') as {
      name: string;
    }[];
    const release = JSON.parse(context?.release ?? '{}') as {
      snapshot?: {
        metadata?: {
          place?: string;
          city?: string;
          region?: string;
          country?: string;
        };
      };
    };
    const metadata = release.snapshot?.metadata;
    const location = places.length
      ? places.map(({ name }) => name)
      : [metadata?.place, metadata?.city, metadata?.region, metadata?.country];
    return {
      id: photo.id,
      title: photo.title ?? 'Untitled photograph',
      thumbnail: photo.thumbnail,
      current: {
        tags: photo.tags.map(({ name }) => name),
        collections: JSON.parse(context?.collections ?? '[]') as string[],
        caption: photo.caption ?? '',
        location: [...new Set(location.filter(Boolean))].join(', '),
      },
      suggested: photo.title ? examples.get(photo.title) : undefined,
    };
  });
}
