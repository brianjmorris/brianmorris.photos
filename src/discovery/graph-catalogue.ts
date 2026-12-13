import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  publicationAssetPath,
  type PublicationVariant,
} from '../catalogue/live-photos.ts';
import { scopePath } from '../flow/view.ts';
import {
  overlapGroups,
  overlapKey,
  type GraphConnectionCursor,
  type GraphConnectionPage,
  type GraphEdge,
  type GraphNode,
  type PublicGraph,
} from './graph.ts';

const tagLimit = 30;
const collectionLimit = 18;
const placeLimit = 6;
const connectionsPerView = tagLimit + collectionLimit - 1;

type NodeSeed = Omit<
  GraphNode,
  'href' | 'thumbnail' | 'definingTags' | 'parentPlace'
> & {
  entity: string;
};
type NodeRow = NodeSeed & {
  preview: { id: string; version: number; variant: PublicationVariant } | null;
  definingTags: string[] | null;
  parentPlace: string | null;
};
interface Neighborhood {
  version: number;
  around: string;
  nodes: string;
  connectionPage: GraphConnectionPage;
}
interface PairRow {
  first: string;
  second: string;
  shared: number;
}

export async function readPublicGraph(
  db: CatalogueDatabase,
  focus: string | null = null,
  forceNeighborhood = false,
  cursor?: GraphConnectionCursor,
): Promise<PublicGraph> {
  if (focus && forceNeighborhood) {
    const focused = await readFocusedGraph(db, focus, cursor);
    if (focused) return focused;
  }
  const overview = await readWindow(db);
  if (!overview) throw new Error('Active graph release unavailable');
  if (
    !focus ||
    forceNeighborhood ||
    overview.nodes.some(({ id }) => id === focus)
  )
    return overview;
  return (await readFocusedGraph(db, focus)) ?? overview;
}

async function readFocusedGraph(
  db: CatalogueDatabase,
  focus: string,
  cursor?: GraphConnectionCursor,
) {
  const neighborhood = await readNeighborhood(db, focus, cursor);
  if (neighborhood) {
    const graph = await readWindow(db, neighborhood);
    if (graph) return graph;
  } else if (!cursor) {
    return null;
  }
  // A stale cursor or concurrent publication starts a fresh first page.
  const first = await readNeighborhood(db, focus);
  return first ? readWindow(db, first) : null;
}

async function readNeighborhood(
  db: CatalogueDatabase,
  focus: string,
  requestedCursor?: GraphConnectionCursor,
): Promise<Neighborhood | null> {
  const anchor = await db
    .prepare(
      `
    WITH focus_candidates AS (
      SELECT ?1 AS id,'tag' AS kind,t.tag_id AS entity,t.name,n.photo_count AS count
      FROM catalogue_browse_counts n
      JOIN published_tags p ON p.tag_id=n.view_id
      JOIN tag_public t ON t.tag_id=p.tag_id AND t.revision=p.tag_revision
      WHERE ?1 GLOB 'tag:*' AND n.kind='tag' AND n.view_id=substr(?1,5) AND n.photo_count>0
      UNION ALL
      SELECT ?1,'collection',c.collection_id,c.name,n.photo_count
      FROM catalogue_collection_counts n
      JOIN published_collections p USING (collection_id)
      JOIN collection_public c ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
      WHERE ?1 GLOB 'collection:*' AND n.collection_id=substr(?1,12) AND c.name IS NOT NULL AND n.photo_count>0
      UNION ALL
      SELECT ?1,'place',v.id,v.name,n.photo_count
      FROM catalogue_browse_counts n JOIN catalogue_browse_places v ON v.id=n.view_id
      WHERE ?1 GLOB 'place:*' AND n.kind='place' AND n.view_id=substr(?1,7) AND n.photo_count>0
    )
    SELECT f.*,a.version FROM focus_candidates f CROSS JOIN catalogue_active_release a WHERE a.singleton=1
  `,
    )
    .bind(focus)
    .first<NodeSeed & { version: number }>();
  if (!anchor) return null;
  const { version, ...seed } = anchor;
  const ancestors =
    seed.kind === 'place'
      ? (
          await db
            .prepare(
              `WITH RECURSIVE ancestors(id) AS (
        SELECT parent_id FROM catalogue_graph_place_parents WHERE child_id=?1
        UNION ALL
        SELECT p.parent_id FROM ancestors a JOIN catalogue_graph_place_parents p ON p.child_id=a.id
      ) SELECT 'place:'||id AS id FROM ancestors`,
            )
            .bind(seed.entity)
            .all<{ id: string }>()
        ).results
      : [];
  const cursor =
    requestedCursor?.version === version ? requestedCursor : undefined;
  const reverse = cursor?.direction === 'before';
  const scoreComparison = reverse ? '>' : '<';
  const idComparison = reverse ? '<' : '>';
  const scoreOrder = reverse ? 'ASC' : 'DESC';
  const idOrder = reverse ? 'DESC' : 'ASC';
  const { results: ranked } = await db
    .prepare(
      `WITH adjacent AS MATERIALIZED (
      SELECT second_node AS id,shared_count AS shared
      FROM catalogue_graph_overlap WHERE first_node=?1
      UNION ALL
      SELECT first_node,shared_count FROM catalogue_graph_overlap WHERE second_node=?1
    ), candidates AS MATERIALIZED (
      SELECT g.id,'tag' AS kind,t.tag_id AS entity,t.name,n.photo_count AS count,g.shared,
        g.shared * 1.0 / (n.photo_count + ?5 - g.shared) AS strength,0 AS ancestor
      FROM adjacent g CROSS JOIN catalogue_browse_counts n
      JOIN published_tags p ON p.tag_id=n.view_id
      JOIN tag_public t ON t.tag_id=p.tag_id AND t.revision=p.tag_revision
      WHERE g.id GLOB 'tag:*' AND n.kind='tag' AND n.view_id=substr(g.id,5) AND n.photo_count>0
      UNION ALL
      SELECT g.id,'collection',c.collection_id,c.name,n.photo_count,g.shared,
        g.shared * 1.0 / (n.photo_count + ?5 - g.shared),0
      FROM adjacent g CROSS JOIN catalogue_collection_counts n
      JOIN published_collections p USING (collection_id)
      JOIN collection_public c ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
      WHERE g.id GLOB 'collection:*' AND n.collection_id=substr(g.id,12) AND c.name IS NOT NULL AND n.photo_count>0
      UNION ALL
      SELECT g.id,'place',v.id,v.name,n.photo_count,g.shared,
        g.shared * 1.0 / (n.photo_count + ?5 - g.shared),
        g.id IN (SELECT value FROM json_each(?6))
      FROM adjacent g CROSS JOIN catalogue_browse_counts n
      JOIN catalogue_browse_places v ON v.id=n.view_id
      WHERE g.id GLOB 'place:*' AND n.kind='place' AND n.view_id=substr(g.id,7) AND n.photo_count>0
    ), boundary AS MATERIALIZED (
      SELECT strength,shared,id,ancestor FROM candidates WHERE id=?3
    )
      SELECT s.id,s.kind,s.entity,s.name,s.count
      FROM candidates s LEFT JOIN boundary b ON 1
      WHERE EXISTS (SELECT 1 FROM catalogue_active_release WHERE singleton=1 AND version=?4)
        AND (?3 IS NULL OR s.ancestor ${scoreComparison} b.ancestor
        OR (s.ancestor=b.ancestor AND (s.strength ${scoreComparison} b.strength
          OR (s.strength=b.strength AND (s.shared ${scoreComparison} b.shared
            OR (s.shared=b.shared AND s.id ${idComparison} b.id))))))
      ORDER BY s.ancestor ${scoreOrder},s.strength ${scoreOrder},s.shared ${scoreOrder},s.id ${idOrder}
      LIMIT ?2
  `,
    )
    .bind(
      focus,
      connectionsPerView + 1,
      cursor?.node ?? null,
      version,
      seed.count,
      JSON.stringify(ancestors.map(({ id }) => id)),
    )
    .all<NodeSeed>();
  if (cursor && !ranked.length) return null;
  const hasExtra = ranked.length > connectionsPerView;
  const nodes = ranked.slice(0, connectionsPerView);
  if (reverse) nodes.reverse();
  const first = nodes[0];
  const last = nodes.at(-1);
  const connectionPage: GraphConnectionPage = {
    ...(cursor && { cursor }),
    ...(first &&
      (reverse ? hasExtra : cursor) && {
        previous: { direction: 'before', node: first.id, version },
      }),
    ...(last &&
      (reverse || hasExtra) && {
        next: { direction: 'after', node: last.id, version },
      }),
  };
  return {
    around: seed.id,
    version,
    nodes: JSON.stringify([seed, ...nodes]),
    connectionPage,
  };
}

async function readWindow(
  db: CatalogueDatabase,
  neighborhood?: Neighborhood,
): Promise<PublicGraph | null> {
  // Only the selected overview nodes are paired here. Shared-photo counts
  // are maintained by the publication transaction, not counted at read time.
  const scope = neighborhood
    ? `nodes AS MATERIALIZED (
      SELECT value->>'id' AS id,value->>'kind' AS kind,value->>'entity' AS entity,
        value->>'name' AS name,value->>'count' AS count,CAST(key AS INTEGER) AS ordinal FROM json_each(?1)
    )`
    : `tags AS MATERIALIZED (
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
    ), places AS MATERIALIZED (
      SELECT 'place:'||v.id AS id,'place' AS kind,v.id AS entity,v.name,n.photo_count AS count
      FROM catalogue_browse_counts n JOIN catalogue_browse_places v ON v.id=n.view_id
      WHERE n.kind='place' AND n.photo_count>0
      ORDER BY count DESC,v.place_key->>'$[0]' DESC,v.name COLLATE NOCASE,id LIMIT ?3+1
    ), nodes AS MATERIALIZED (
      SELECT * FROM (SELECT * FROM named ORDER BY count DESC,name COLLATE NOCASE,id LIMIT ?2)
      UNION ALL SELECT * FROM (SELECT * FROM tags ORDER BY count DESC,name COLLATE NOCASE,id
        LIMIT ?1-min(?3,(SELECT count(*) FROM places)))
      UNION ALL SELECT * FROM (SELECT * FROM places LIMIT ?3)
    )`;
  const row = await db
    .prepare(
      `WITH ${scope}, previews AS MATERIALIZED (
      SELECT n.*, CASE WHEN n.kind IN ('tag','place') THEN (
        SELECT photo_id FROM catalogue_browse_members
        WHERE kind=n.kind AND view_id=n.entity ORDER BY first_published_at DESC,photo_id DESC LIMIT 1
      ) ELSE (
        SELECT photo_id FROM catalogue_collection_members
        WHERE collection_id=n.entity ORDER BY first_published_at DESC,photo_id DESC LIMIT 1
      ) END AS photo_id FROM nodes n
    )
    SELECT a.version,
      (SELECT json_group_array(json_object('id',n.id,'kind',n.kind,'entity',n.entity,'name',n.name,'count',n.count,
        'parentPlace',CASE WHEN n.kind='place' THEN (
          SELECT 'place:'||parent_id FROM catalogue_graph_place_parents WHERE child_id=n.entity
        ) END,
        'definingTags',CASE WHEN n.kind='collection' THEN (
          SELECT json_group_array('tag:'||tag_id ORDER BY tag_id) FROM collection_tags WHERE collection_id=n.entity
        ) END,
        'preview',CASE WHEN j.version IS NOT NULL THEN json_object('id',n.photo_id,'version',j.version,
          'variant',json_extract(j.plan_json,'$.snapshot.variants[0]')) END)${neighborhood ? ' ORDER BY n.ordinal' : ''})
        FROM previews n LEFT JOIN catalogue_live_photos l ON l.photo_id=n.photo_id
        LEFT JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=n.photo_id) AS nodes,
      (SELECT json_group_array(json_object('first',p.first_node,'second',p.second_node,'shared',p.shared_count))
        FROM nodes first CROSS JOIN nodes second JOIN catalogue_graph_overlap p
          ON p.first_node=first.id AND p.second_node=second.id WHERE first.id<second.id) AS edges,
      ${neighborhood ? '1' : '((SELECT count(*) FROM tags)>?1-min(?3,(SELECT count(*) FROM places)) OR (SELECT count(*) FROM named)>?2 OR (SELECT count(*) FROM places)>?3)'} AS limited
    FROM catalogue_active_release a WHERE a.singleton=1${neighborhood ? ' AND a.version=?2' : ''}`,
    )
    .bind(
      ...(neighborhood
        ? [neighborhood.nodes, neighborhood.version]
        : [tagLimit, collectionLimit, placeLimit]),
    )
    .first<{
      version: number;
      nodes: string;
      edges: string;
      limited: number;
    }>();
  if (!row) return null;
  const rows = JSON.parse(row.nodes) as NodeRow[];
  const indexes = new Map(rows.map(({ id }, index) => [id, index]));
  const nodes = rows.map(
    ({ entity, preview, definingTags, parentPlace, ...node }) => ({
      ...node,
      ...(parentPlace && { parentPlace }),
      ...(definingTags && {
        definingTags: definingTags.filter((id) => indexes.has(id)),
      }),
      href:
        node.kind === 'collection'
          ? `/collections/${encodeURIComponent(entity)}`
          : scopePath({ kind: node.kind, id: entity }),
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
    (a, b) => a.kind === b.kind && a.kind !== 'place',
  )
    .filter((group) => group.length > 1)
    .map((group) => group.map(({ id }) => indexes.get(id)!));
  return {
    version: row.version,
    ...(neighborhood && {
      around: neighborhood.around,
      connectionPage: neighborhood.connectionPage,
    }),
    nodes,
    edges,
    groups,
    limited: row.limited === 1,
  };
}
