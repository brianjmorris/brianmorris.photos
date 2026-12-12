import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  publicationAssetPath,
  type PublicationVariant,
} from '../catalogue/live-photos.ts';
import { scopePath } from '../flow/view.ts';
import {
  overlapGroups,
  overlapKey,
  type GraphEdge,
  type GraphNode,
  type PublicGraph,
} from './graph.ts';

const tagLimit = 30;
const collectionLimit = 18;

type NodeRow = Omit<GraphNode, 'href' | 'thumbnail'> & {
  entity: string;
  preview: { id: string; version: number; variant: PublicationVariant } | null;
};
interface PairRow {
  first: string;
  second: string;
  shared: number;
}

export async function readPublicGraph(
  db: CatalogueDatabase,
): Promise<PublicGraph> {
  // Only the selected overview nodes are paired here. Shared-photo counts
  // are maintained by the publication transaction, not counted at read time.
  const row = await db
    .prepare(
      `WITH tags AS MATERIALIZED (
      SELECT 'tag:'||t.tag_id AS id,'tag' AS kind,t.tag_id AS entity,t.name,n.photo_count AS count
      FROM catalogue_browse_counts n
      JOIN published_tags p ON p.tag_id=n.view_id
      JOIN tag_public t ON t.tag_id=p.tag_id AND t.revision=p.tag_revision
      WHERE n.kind='tag' AND n.photo_count>0
      ORDER BY count DESC,t.name COLLATE NOCASE,id LIMIT ?1+1
    ), named AS MATERIALIZED (
      SELECT 'collection:'||c.collection_id AS id,'collection' AS kind,c.collection_id AS entity,c.name,n.photo_count AS count
      FROM catalogue_collection_counts n
      JOIN published_collections p USING (collection_id)
      JOIN collection_public c ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
      WHERE c.name IS NOT NULL AND n.photo_count>0
      ORDER BY count DESC,c.name COLLATE NOCASE,id LIMIT ?2+1
    ), nodes AS MATERIALIZED (
      SELECT * FROM (SELECT * FROM named ORDER BY count DESC,name COLLATE NOCASE,id LIMIT ?2)
      UNION ALL
      SELECT * FROM (SELECT * FROM tags ORDER BY count DESC,name COLLATE NOCASE,id LIMIT ?1)
    ), previews AS MATERIALIZED (
      SELECT n.*, CASE n.kind WHEN 'tag' THEN (
        SELECT photo_id FROM catalogue_browse_members
        WHERE kind='tag' AND view_id=n.entity ORDER BY first_published_at DESC,photo_id DESC LIMIT 1
      ) ELSE (
        SELECT photo_id FROM catalogue_collection_members
        WHERE collection_id=n.entity ORDER BY first_published_at DESC,photo_id DESC LIMIT 1
      ) END AS photo_id FROM nodes n
    )
    SELECT a.version,
      (SELECT json_group_array(json_object('id',n.id,'kind',n.kind,'entity',n.entity,'name',n.name,'count',n.count,
        'preview',CASE WHEN j.version IS NOT NULL THEN json_object('id',n.photo_id,'version',j.version,
          'variant',json_extract(j.plan_json,'$.snapshot.variants[0]')) END))
        FROM previews n LEFT JOIN catalogue_live_photos l ON l.photo_id=n.photo_id
        LEFT JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=n.photo_id) AS nodes,
      (SELECT json_group_array(json_object('first',p.first_node,'second',p.second_node,'shared',p.shared_count))
        FROM nodes first CROSS JOIN nodes second JOIN catalogue_graph_overlap p
          ON p.first_node=first.id AND p.second_node=second.id WHERE first.id<second.id) AS edges,
      ((SELECT count(*) FROM tags)>?1 OR (SELECT count(*) FROM named)>?2) AS limited
    FROM catalogue_active_release a WHERE a.singleton=1`,
    )
    .bind(tagLimit, collectionLimit)
    .first<{
      version: number;
      nodes: string;
      edges: string;
      limited: number;
    }>();
  if (!row) throw new Error('Active graph release unavailable');
  const nodes = (JSON.parse(row.nodes) as NodeRow[]).map(
    ({ entity, preview, ...node }) => ({
      ...node,
      href:
        node.kind === 'tag'
          ? scopePath({ kind: 'tag', id: entity })
          : `/collections/${encodeURIComponent(entity)}`,
      ...(preview?.variant && {
        thumbnail: {
          src: publicationAssetPath(
            preview.id,
            preview.version,
            preview.variant.sha256,
          ),
          width: preview.variant.width,
          height: preview.variant.height,
        },
      }),
    }),
  );
  const indexes = new Map(nodes.map(({ id }, index) => [id, index]));
  const pairs = JSON.parse(row.edges) as PairRow[];
  const overlap = new Map(
    pairs.map(({ first, second, shared }) => [
      overlapKey(first, second),
      shared,
    ]),
  );
  const edges: GraphEdge[] = pairs.map(({ first, second, shared }) => [
    indexes.get(first)!,
    indexes.get(second)!,
    shared,
  ]);
  const groups = overlapGroups(
    nodes,
    (a, b) => overlap.get(overlapKey(a.id, b.id)) ?? 0,
    (a, b) => a.kind === b.kind,
  )
    .filter((group) => group.length > 1)
    .map((group) => group.map(({ id }) => indexes.get(id)!));
  return {
    version: row.version,
    nodes,
    edges,
    groups,
    limited: row.limited === 1,
  };
}
