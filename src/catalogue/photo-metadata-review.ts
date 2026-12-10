import type { CatalogueDatabase } from './d1.ts';

export interface MetadataReviewFields {
  tags: string[];
  caption: string;
  location: string;
}

export interface MetadataReviewPhoto {
  id: string;
  title: string;
  thumbnail: string | null;
  revision: number;
  tags: { id: string; name: string }[];
  current: Omit<MetadataReviewFields, 'tags'> & { collections: string[] };
  suggested?: MetadataReviewFields;
}

// Editorial examples for the disposable design catalogue. The preview uses
// no model and supplies suggestions only for these known sample photographs.
const examples = new Map<string, MetadataReviewFields>([
  [
    'The long way north',
    {
      tags: ['Water', 'Mountains', 'Reflections'],
      caption:
        'A still fjord mirrors the clouds between two steep mountain slopes.',
      location: 'Aurland, Norway',
    },
  ],
  [
    'Harbour before the day',
    {
      tags: ['Water', 'Boats', 'Harbours'],
      caption:
        'A quiet harbour below a row of red and ochre waterfront houses.',
      location: 'Bergen, Norway',
    },
  ],
  [
    'A small red interruption',
    {
      tags: ['Quiet places', 'Mountains', 'Cabins'],
      caption:
        'A red cabin sits below the mountains under a sky of moving clouds.',
      location: 'Grøtfjord, Norway',
    },
  ],
]);

export function metadataReviewExample(title: string) {
  return examples.get(title);
}

export async function readMetadataReview(
  db: CatalogueDatabase,
  ids: string[],
): Promise<Omit<MetadataReviewPhoto, 'thumbnail' | 'suggested'>[]> {
  if (!ids.length) return [];
  const { results } = await db
    .prepare(
      `SELECT p.id,p.draft_revision AS revision,d.title,
    g.caption,g.location,d.caption AS draft_caption,
    coalesce(json_extract(ready_job.plan_json,'$.snapshot.metadata'),
      json_extract(live_job.plan_json,'$.snapshot.metadata')) AS metadata,
    (SELECT json_group_array(json_object('id',tag_id,'name',name)) FROM (
      SELECT t.tag_id,t.name FROM photo_draft_tags pt
      JOIN tag_drafts t ON t.tag_id=pt.tag_id
      WHERE pt.photo_id=p.id AND pt.photo_revision=p.draft_revision
      ORDER BY t.name COLLATE NOCASE,t.tag_id
    )) AS tags,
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
    LEFT JOIN photo_gallery_drafts g ON g.photo_id=p.id
    LEFT JOIN photo_ready_sets ready ON ready.photo_id=p.id
    LEFT JOIN catalogue_live_photos live ON live.photo_id=p.id
    LEFT JOIN catalogue_photo_release_jobs ready_job ON ready_job.version=ready.version
    LEFT JOIN catalogue_photo_release_jobs live_job ON live_job.version=live.version
    WHERE p.draft_revision IS NOT NULL AND p.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(ids))
    .all<{
      id: string;
      revision: number;
      title: string | null;
      caption: string | null;
      draft_caption: string | null;
      location: string | null;
      metadata: string | null;
      tags: string;
      collections: string;
    }>();
  return results.map((row) => {
    const tags = JSON.parse(row.tags) as MetadataReviewPhoto['tags'];
    const metadata = JSON.parse(row.metadata ?? '{}') as {
      title?: string;
      caption?: string;
      place?: string;
      city?: string;
      region?: string;
      country?: string;
    };
    const location = [
      metadata.place,
      metadata.city,
      metadata.region,
      metadata.country,
    ];
    const caption =
      row.caption ?? (metadata.caption || row.draft_caption || '');
    return {
      id: row.id,
      revision: row.revision,
      title: caption || row.title || metadata.title || 'Untitled photograph',
      tags,
      current: {
        collections: JSON.parse(row.collections) as string[],
        caption,
        location:
          row.location ?? [...new Set(location.filter(Boolean))].join(', '),
      },
    };
  });
}
