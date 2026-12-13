import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  publicationAssetPath,
  type PublicationVariant,
} from '../catalogue/live-photos.ts';
import type { RelatedCollection } from '../flow/view.ts';
import { overlapGroups } from './graph.ts';

interface PreviewRow {
  id: string;
  version: number;
  title: string | null;
  variant: PublicationVariant;
}
interface RelatedRow {
  id: string;
  name: string;
  count: number;
  tag_set_key: string;
  overlaps: string;
  previews: string;
  cover: string | null;
}
type Rows<T> = { results: T[] };

// Each recommendation contains the current photo. Resolve it by the public
// collection membership index, then read a bounded thumbnail window.
export function relatedCollectionsStatement(
  db: CatalogueDatabase,
  photo: string,
  omit: readonly string[],
) {
  const preview = (id: string, live: string, job: string) => `json_object(
    'id',${id},'version',${live}.version,'title',json_extract(${job}.plan_json,'$.snapshot.metadata.title'),
    'variant',json_extract(${job}.plan_json,'$.snapshot.variants[0]')
  )`;
  return db
    .prepare(
      `WITH choices AS MATERIALIZED (
    SELECT p.collection_id,p.name,p.cover_photo_id,i.tag_set_key,n.photo_count,
      row_number() OVER (ORDER BY n.photo_count>1 DESC,p.featured_order IS NULL,p.featured_order,
        json_array_length(i.tag_set_key) DESC,p.name COLLATE NOCASE,m.collection_id) AS rank
    FROM catalogue_collection_members m
    JOIN published_collections active ON active.collection_id=m.collection_id
    JOIN collection_public p ON p.collection_id=active.collection_id AND p.revision=active.collection_revision
    JOIN collections i ON i.id=m.collection_id
    JOIN catalogue_collection_counts n ON n.collection_id=m.collection_id
    WHERE m.photo_id=?1 AND p.name IS NOT NULL AND i.tag_set_key<>?2
    ORDER BY rank LIMIT 12
  )
  SELECT c.collection_id AS id,c.name,c.photo_count AS count,c.tag_set_key,
    (SELECT json_group_object(o.collection_id,p.shared_count) FROM choices o
      JOIN catalogue_graph_overlap p
        ON p.first_node='collection:'||min(c.collection_id,o.collection_id)
        AND p.second_node='collection:'||max(c.collection_id,o.collection_id)
      WHERE o.rank>c.rank) AS overlaps,
    (SELECT json_group_array(${preview('w.photo_id', 'l', 'j')}) FROM (
      SELECT m.photo_id FROM catalogue_collection_members m
      WHERE m.collection_id=c.collection_id AND m.photo_id<>?1
      ORDER BY m.first_published_at DESC,m.photo_id DESC LIMIT 6
    ) w
    JOIN catalogue_live_photos l ON l.photo_id=w.photo_id
    JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=w.photo_id
    ) AS previews,
    CASE WHEN cover.photo_id IS NULL THEN NULL ELSE ${preview('cover.photo_id', 'cl', 'cj')} END AS cover
  FROM choices c
  LEFT JOIN catalogue_collection_members cover ON cover.collection_id=c.collection_id AND cover.photo_id=c.cover_photo_id AND cover.photo_id<>?1
  LEFT JOIN catalogue_live_photos cl ON cl.photo_id=cover.photo_id
  LEFT JOIN catalogue_photo_release_jobs cj ON cj.version=cl.version AND cj.photo_id=cl.photo_id
  ORDER BY c.rank`,
    )
    .bind(photo, JSON.stringify(omit));
}

export async function readRelatedCollections(
  db: CatalogueDatabase,
  photo: string,
  version: number,
  omit: readonly string[] = [],
): Promise<RelatedCollection[] | null> {
  const [active, memberships] = (await db.batch([
    db.prepare(
      'SELECT version FROM catalogue_active_release WHERE singleton=1',
    ),
    relatedCollectionsStatement(db, photo, omit),
  ])) as [Rows<{ version: number }>, Rows<RelatedRow>];
  if (active.results[0]?.version !== version) return null;
  const seen = new Set([photo]);
  const candidates = memberships.results.map((row) => ({
    ...row,
    shared: JSON.parse(row.overlaps) as Record<string, number>,
  }));
  const groups = overlapGroups(
    candidates,
    (a, b) => a.shared[b.id] ?? b.shared[a.id] ?? 0,
  );
  return groups.slice(0, 3).map(([row, ...alternatives]) => {
    const options = JSON.parse(row.previews) as PreviewRow[];
    if (row.cover) options.unshift(JSON.parse(row.cover) as PreviewRow);
    const previews: RelatedCollection['previews'] = [];
    for (const { id, version, title, variant } of options) {
      if (!variant || seen.has(id)) continue;
      seen.add(id);
      previews.push({
        id,
        title: title || 'Photograph',
        image: {
          src: publicationAssetPath(id, version, variant.sha256),
          width: variant.width,
          height: variant.height,
        },
      });
      if (previews.length === 3) break;
    }
    return {
      name: row.name,
      tagIds: JSON.parse(row.tag_set_key) as string[],
      previews,
      ...(alternatives.length && {
        alternatives: alternatives.map(({ name, tag_set_key }) => ({
          name,
          tagIds: JSON.parse(tag_set_key) as string[],
        })),
      }),
    };
  });
}
