import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  publicationAssetPath,
  type PublicationVariant,
} from '../catalogue/live-photos.ts';
import type { FlowPhoto, FlowTag, LiveScope } from '../flow/view.ts';
import type { PhotoQuery, PhotoViewReference } from './contracts.ts';
import {
  completeDiscoveryWindow,
  prepareDiscoveryWindow,
  type PreparedWindow,
} from './reader.ts';
import { photoQueryForTags } from './selection.ts';

export const browseId = (id: string) => /^[A-Za-z0-9_-]{1,80}$/.test(id);

function photoQuery(scope: LiveScope): PhotoQuery {
  if (scope.kind === 'tags') return photoQueryForTags(scope.ids);
  if (scope.kind === 'all') return { collection: { kind: 'all', id: 'all' } };
  return { collection: { kind: scope.kind, id: scope.id } };
}

interface BrowseRow {
  photo_id: string;
  photo_revision: number;
  first_published_at: number;
  asset_version: number;
  title: string | null;
  caption: string | null;
  alt_text: string | null;
  credit: string | null;
  copyright: string | null;
  copyright_owners: string | null;
  creators: string | null;
  tags: string;
  places: string;
  variants: string;
}

interface BrowseContext {
  name: string;
  notes: string;
  links?: FlowTag[];
  namedCollection: boolean;
}

function publishFields(row: BrowseRow): FlowPhoto {
  const variants = (JSON.parse(row.variants) as PublicationVariant[]).map(
    ({ sha256, width, height }) => ({
      src: publicationAssetPath(row.photo_id, row.asset_version, sha256),
      width,
      height,
    }),
  );
  if (!variants.length)
    throw new Error('Published photo has no viewable image.');
  const images = [
    ...new Map(variants.map((image) => [image.width, image])).values(),
  ].sort((a, b) => a.width - b.width);
  const places = JSON.parse(row.places) as FlowTag[];
  return {
    id: row.photo_id,
    title: row.title || 'Photograph',
    caption: row.caption ?? '',
    alt: row.alt_text || row.title || 'Photograph',
    credit: row.credit ?? '',
    copyright: row.copyright ?? '',
    copyrightOwners: row.copyright_owners
      ? (JSON.parse(row.copyright_owners) as string[])
      : [],
    creators: row.creators ? (JSON.parse(row.creators) as string[]) : [],
    tags: JSON.parse(row.tags) as FlowTag[],
    places,
    place: [...new Set(places.map(({ name }) => name))].join(', '),
    images,
    thumbnail: variants[0],
  };
}

const SELECT_TAGS = `SELECT t.tag_id AS id,t.name,t.notes
  FROM tag_public t JOIN published_tags p ON p.tag_id=t.tag_id AND p.tag_revision=t.revision`;
const EMPTY_TEXT = { name: 'Photographs', notes: '' };
const nextPosition = '(m.first_published_at, m.photo_id)';
const activeVersionSQL =
  'SELECT version FROM catalogue_active_release WHERE singleton=1';
type BatchPart<T> = { results: T[] };

export function currentCatalogueVersion(db: CatalogueDatabase) {
  return db.prepare(activeVersionSQL).first<{ version: number }>();
}

export async function resolvePublicTag(db: CatalogueDatabase, address: string) {
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(address)) return null;
  return db
    .prepare(
      `SELECT tag_id AS id FROM published_tags WHERE tag_id=?1
    UNION ALL SELECT s.tag_id AS id FROM tag_slugs s JOIN published_tags t ON t.tag_id=s.tag_id
      WHERE s.slug=?1 AND NOT EXISTS (SELECT 1 FROM published_tags WHERE tag_id=?1) LIMIT 1`,
    )
    .bind(address)
    .first<{ id: string }>();
}

function browseContext(db: CatalogueDatabase, scope: LiveScope) {
  if (scope.kind === 'all')
    return db.prepare(`SELECT 'Photographs' AS name, '' AS notes`);
  if (scope.kind === 'tag')
    return db.prepare(SELECT_TAGS + ' WHERE t.tag_id=?').bind(scope.id);
  if (scope.kind === 'place')
    return db
      .prepare(
        `SELECT v.name,v.parents,'' AS notes FROM catalogue_browse_places v
    JOIN catalogue_browse_counts c ON c.kind='place' AND c.view_id=v.id WHERE v.id=?`,
      )
      .bind(scope.id);
  return db
    .prepare(
      `SELECT c.name,c.notes,
    (SELECT json_group_array(json_object('id',id,'name',name)) FROM (
      ${SELECT_TAGS} JOIN json_each(?1) s ON s.value=t.tag_id ORDER BY t.normalized_name,t.tag_id
    )) AS tags
    FROM (SELECT 1) LEFT JOIN collections i ON i.tag_set_key=?1
    LEFT JOIN published_collections p ON p.collection_id=i.id
    LEFT JOIN collection_public c ON c.collection_id=p.collection_id AND c.revision=p.collection_revision`,
    )
    .bind(JSON.stringify(scope.ids));
}

// EXPLAIN and execute the same statement in tests. Select the least-populated
// required membership as the ordered driver, then use exact membership lookups
// for the intersection. Only the bounded result is sorted and hydrated.
export function browseWindowSql({ query, seek, limit }: PreparedWindow) {
  const memberships: PhotoViewReference[] = [
    query.collection,
    ...query.filters.tagIds.map((id) => ({ kind: 'tag' as const, id })),
  ];
  if (query.filters.placeId)
    memberships.push({ kind: 'place', id: query.filters.placeId });
  const bindings: (string | number)[] = [JSON.stringify(memberships)];
  let anchor = '';
  let window: string;
  const ordered = (
    predicate: string,
    direction: 'ASC' | 'DESC',
    count: number,
  ) =>
    `SELECT m.* FROM filtered m WHERE ${predicate}
    ORDER BY m.first_published_at ${direction},m.photo_id ${direction} LIMIT ${count}`;
  if (seek.kind === 'anchor') {
    bindings.push(seek.photoId);
    anchor =
      'anchor AS MATERIALIZED (SELECT first_published_at,photo_id FROM filtered WHERE photo_id=?),';
    const newer = Math.floor((limit - 1) / 2);
    const at = '(SELECT first_published_at,photo_id FROM anchor)';
    window = `SELECT * FROM (${ordered(`${nextPosition} > ${at}`, 'ASC', newer + 1)})
      UNION ALL SELECT * FROM (${ordered(`${nextPosition} <= ${at}`, 'DESC', limit - newer + 1)})`;
  } else {
    const reverse = seek.kind === 'keyset' && seek.direction === 'newer';
    if (seek.kind === 'keyset')
      bindings.push(seek.position.firstPublishedAt, seek.position.photoId);
    window = ordered(
      seek.kind === 'keyset'
        ? `${nextPosition} ${reverse ? '>' : '<'} (?,?)`
        : '1',
      reverse ? 'ASC' : 'DESC',
      limit + 1,
    );
  }
  return {
    bindings,
    sql: `WITH selected AS MATERIALIZED (
      SELECT json_extract(value,'$.kind') AS kind,json_extract(value,'$.id') AS id FROM json_each(?)
    ), driver AS MATERIALIZED (
      SELECT s.kind,s.id,coalesce(c.photo_count,0) AS count FROM selected s
      LEFT JOIN catalogue_browse_counts c ON c.kind=s.kind AND c.view_id=s.id
      ORDER BY count,s.kind,s.id LIMIT 1
    ), filtered AS NOT MATERIALIZED (
      SELECT m.* FROM catalogue_browse_members m
      WHERE m.kind=(SELECT kind FROM driver) AND m.view_id=(SELECT id FROM driver)
        AND NOT EXISTS (SELECT 1 FROM selected s WHERE NOT EXISTS (
          SELECT 1 FROM catalogue_browse_members f WHERE f.kind=s.kind AND f.view_id=s.id AND f.photo_id=m.photo_id
        ))
    ), ${anchor}
    page AS MATERIALIZED (${window})
    SELECT w.photo_id,p.photo_revision,w.first_published_at,l.version AS asset_version,
      json_extract(j.plan_json,'$.snapshot.metadata.title') AS title,
      json_extract(j.plan_json,'$.snapshot.metadata.caption') AS caption,
      json_extract(j.plan_json,'$.snapshot.altText') AS alt_text,
      json_extract(j.plan_json,'$.snapshot.metadata.credit') AS credit,
      json_extract(j.plan_json,'$.snapshot.metadata.copyrightNotice') AS copyright,
      json_extract(j.plan_json,'$.snapshot.metadata.copyrightOwners') AS copyright_owners,
      json_extract(j.plan_json,'$.snapshot.metadata.creators') AS creators,
      json_extract(j.plan_json,'$.snapshot.variants') AS variants,
      (SELECT json_group_array(json_object('id',json_extract(t.value,'$.id'),'name',json_extract(t.value,'$.name')))
        FROM json_each(j.plan_json,'$.snapshot.tags') t) AS tags,
      (SELECT json_group_array(json_object('id',id,'name',name)) FROM (
        SELECT v.id,v.name FROM catalogue_browse_members m JOIN catalogue_browse_places v ON v.id=m.view_id
        WHERE m.photo_id=w.photo_id AND m.kind='place' ORDER BY json_extract(v.place_key,'$[0]')
      )) AS places
    FROM page w
    JOIN catalogue_live_photos l ON l.photo_id=w.photo_id
    JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=w.photo_id
    JOIN published_photos p ON p.photo_id=w.photo_id AND p.photo_revision=json_extract(j.plan_json,'$.snapshot.revision')
    ORDER BY w.first_published_at DESC,w.photo_id DESC`,
  };
}

type Navigation = { cursor?: string; anchorPhotoId?: string };
type ContextRow = {
  name: string | null;
  notes: string | null;
  tags?: string;
  parents?: string;
};

function trimBrowseWindow(rows: BrowseRow[], { seek, limit }: PreparedWindow) {
  let hasNewer = false;
  let hasOlder = rows.length > limit;
  if (seek.kind === 'anchor') {
    const anchor = rows.findIndex(({ photo_id }) => photo_id === seek.photoId);
    if (anchor < 0) return { rows: [], hasNewer: false, hasOlder: false };
    const newer = Math.floor((limit - 1) / 2);
    hasNewer = anchor > newer;
    hasOlder = rows.length - anchor > limit - newer;
  } else if (seek.kind === 'keyset' && seek.direction === 'newer') {
    hasNewer = rows.length > limit;
    hasOlder = true;
    return { rows: hasNewer ? rows.slice(1) : rows, hasNewer, hasOlder };
  } else {
    return {
      rows: hasOlder ? rows.slice(0, limit) : rows,
      hasNewer: seek.kind === 'keyset',
      hasOlder,
    };
  }
  return {
    rows: rows.slice(hasNewer ? 1 : 0, hasOlder ? -1 : undefined),
    hasNewer,
    hasOlder,
  };
}

export async function readPublishedBrowse(
  db: CatalogueDatabase,
  scope: LiveScope,
  navigation: Navigation = {},
) {
  const prepared = prepareDiscoveryWindow({
    ...photoQuery(scope),
    ...navigation,
    limit: 7,
  });
  if (!prepared.ok) return prepared;
  const { request } = prepared;
  const { sql, bindings } = browseWindowSql(request);
  const [release, context, page] = (await db.batch([
    db.prepare(activeVersionSQL),
    browseContext(db, scope),
    db.prepare(sql).bind(...bindings),
  ])) as [
    BatchPart<{ version: number }>,
    BatchPart<ContextRow>,
    BatchPart<BrowseRow>,
  ];
  const catalogueVersion = release.results[0].version;
  const contextRow = context.results[0];
  const links = contextRow?.tags
    ? (JSON.parse(contextRow.tags) as FlowTag[])
    : undefined;
  const missingScope =
    !contextRow ||
    (scope.kind === 'tags' && links?.length !== scope.ids.length);
  const { rows, hasNewer, hasOlder } = trimBrowseWindow(page.results, request);
  const result = completeDiscoveryWindow(
    request,
    missingScope || (request.seek.kind === 'anchor' && !rows.length)
      ? { status: 'not_found', version: catalogueVersion }
      : {
          status: 'ready',
          version: catalogueVersion,
          items: rows.map((row) => ({
            photoId: row.photo_id,
            revision: row.photo_revision,
            firstPublishedAt: row.first_published_at,
            title: row.title,
            altText: row.alt_text,
          })),
          hasNewer,
          hasOlder,
        },
  );
  if (!result.ok) return result;
  const contextName =
    contextRow?.name ||
    links?.map(({ name }) => name).join(' + ') ||
    EMPTY_TEXT.name;
  const parents = contextRow?.parents
    ? (JSON.parse(contextRow.parents) as string[])
    : [];
  const view: BrowseContext = {
    name: [...new Set([contextName, ...parents].filter(Boolean))].join(', '),
    notes: contextRow?.notes || EMPTY_TEXT.notes,
    links,
    namedCollection: scope.kind === 'tags' && !!contextRow?.name,
  };
  return {
    ...result,
    view,
    photos: rows.map(publishFields),
    opensNewerEdge:
      request.seek.kind === 'keyset' && request.seek.direction === 'newer',
  };
}
