import type { CatalogueDatabase } from '../catalogue/d1.ts';
import { publicationAssetPath } from '../catalogue/live-photos.ts';
import { photoHref, scopePath } from '../flow/view.ts';

export const sitemapPageSize = 500;
export const sitemapMaxPages = 50_000;
const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8"?>';
const sitemapNamespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const imageNamespace = 'http://www.google.com/schemas/sitemap-image/1.1';

const xml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[character]!,
  );

const absolute = (path: string, origin: string) =>
  xml(new URL(path, origin).href);

interface Address {
  kind: 'home' | 'photo' | 'tag' | 'place' | 'collection';
  entity_id: string;
  release: number | null;
  digest: string | null;
  modified: number | null;
  tag_set: string | null;
}

export async function sitemapIndex(db: CatalogueDatabase, origin: string) {
  const row = await db
    .prepare(
      `SELECT
    (SELECT seq FROM catalogue_sitemap_addresses ORDER BY seq DESC LIMIT 1) AS last_seq,
    EXISTS(SELECT 1 FROM catalogue_browse_counts WHERE kind='all' AND view_id='all') AS visible`,
    )
    .first<{ last_seq: number; visible: number }>();
  if (!row?.visible) return null;
  const pages = Math.ceil(row.last_seq / sitemapPageSize);
  if (pages > sitemapMaxPages)
    throw new Error('The sitemap index exceeds the page limit.');
  const items = Array.from(
    { length: pages },
    (_, index) =>
      `<sitemap><loc>${absolute(`/sitemap-${index + 1}.xml`, origin)}</loc></sitemap>`,
  );
  return `${xmlDeclaration}<sitemapindex xmlns="${sitemapNamespace}">${items.join('')}</sitemapindex>`;
}

function pageLocation(row: Address) {
  switch (row.kind) {
    case 'home':
      return '/';
    case 'photo':
      return photoHref({ kind: 'all' }, row.entity_id);
    case 'tag':
    case 'place':
      return scopePath({ kind: row.kind, id: row.entity_id });
    case 'collection':
      return scopePath({
        kind: 'tags',
        ids: JSON.parse(row.tag_set!) as string[],
      });
  }
}

export async function sitemapPage(
  db: CatalogueDatabase,
  origin: string,
  page: number,
) {
  if (!Number.isInteger(page) || page < 1 || page > sitemapMaxPages)
    return null;
  const first = (page - 1) * sitemapPageSize + 1;
  const query = await db
    .prepare(
      `WITH shard AS MATERIALIZED (
    SELECT kind,entity_id,seq FROM catalogue_sitemap_addresses WHERE seq BETWEEN ? AND ?
  ), visible AS (
    SELECT s.*, NULL AS release,NULL AS digest,NULL AS modified,NULL AS tag_set
    FROM shard s JOIN catalogue_browse_counts c ON c.kind='all' AND c.view_id='all' WHERE s.kind='home'
    UNION ALL
    SELECT s.*, l.version, json_extract(j.plan_json,'$.snapshot.variants[#-1].sha256'), a.activated_at, NULL
    FROM shard s JOIN catalogue_live_photos l ON l.photo_id=s.entity_id
    JOIN catalogue_photo_release_jobs j ON j.version=l.version AND j.photo_id=l.photo_id
    JOIN published_photos p ON p.photo_id=l.photo_id AND p.photo_revision=json_extract(j.plan_json,'$.snapshot.revision')
    LEFT JOIN catalogue_release_activations a ON a.release_version=l.version
    WHERE s.kind='photo'
    UNION ALL
    SELECT s.*,NULL,NULL,NULL,NULL FROM shard s
    JOIN published_tags t ON t.tag_id=s.entity_id
    JOIN catalogue_browse_counts c ON c.kind='tag' AND c.view_id=s.entity_id WHERE s.kind='tag'
    UNION ALL
    SELECT s.*,NULL,NULL,NULL,NULL FROM shard s
    JOIN catalogue_browse_counts c ON c.kind='place' AND c.view_id=s.entity_id WHERE s.kind='place'
    UNION ALL
    SELECT s.*,NULL,NULL,NULL,i.tag_set_key FROM shard s
    JOIN collections i ON i.id=s.entity_id
    JOIN published_collections p ON p.collection_id=i.id
    JOIN collection_public d ON d.collection_id=i.id AND d.revision=p.collection_revision AND d.name IS NOT NULL
    WHERE s.kind='collection' AND EXISTS (
      SELECT 1 FROM catalogue_browse_members m
      WHERE m.kind='tag' AND m.view_id=(
        SELECT r.tag_id FROM collection_tags r
        LEFT JOIN catalogue_browse_counts c ON c.kind='tag' AND c.view_id=r.tag_id
        WHERE r.collection_id=i.id ORDER BY coalesce(c.photo_count,0), r.tag_id LIMIT 1
      ) AND NOT EXISTS (
        SELECT 1 FROM collection_tags t WHERE t.collection_id=i.id AND NOT EXISTS (
          SELECT 1 FROM catalogue_browse_members member
          WHERE member.kind='tag' AND member.view_id=t.tag_id AND member.photo_id=m.photo_id
        )
      )
    )
  ) SELECT * FROM visible ORDER BY seq`,
    )
    .bind(first, first + sitemapPageSize - 1)
    .all<Address>();
  // A previously advertised shard can legitimately be empty after withdrawal.
  if (
    !query.results.length &&
    !(await db
      .prepare(
        'SELECT 1 FROM catalogue_sitemap_addresses WHERE seq BETWEEN ? AND ? LIMIT 1',
      )
      .bind(first, first + sitemapPageSize - 1)
      .first())
  )
    return null;
  const items = query.results.map((row) => {
    const location = `<loc>${absolute(pageLocation(row), origin)}</loc>`;
    const modified = row.modified
      ? `<lastmod>${new Date(row.modified).toISOString()}</lastmod>`
      : '';
    const asset =
      row.digest && row.release
        ? `<image:image><image:loc>${absolute(publicationAssetPath(row.entity_id, row.release, row.digest), origin)}</image:loc></image:image>`
        : '';
    return `<url>${location}${modified}${asset}</url>`;
  });
  return `${xmlDeclaration}<urlset xmlns="${sitemapNamespace}" xmlns:image="${imageNamespace}">${items.join('')}</urlset>`;
}
