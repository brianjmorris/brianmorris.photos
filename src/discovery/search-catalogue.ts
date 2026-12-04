import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  emptySearchResults,
  findPublicSearch,
  normalizeSearch,
  searchQueryLimit,
  type PublicSearchEntry,
  type SearchLexicon,
} from './search.ts';

const lexiconSize = 192 * 1024;
const pageSize = 1500;

interface SearchRow {
  kind: PublicSearchEntry['kind'];
  id: string;
  name: string;
  count: number;
  parents: string | null;
  aliases: string | null;
}

// The active version and eligible names come from the same statement snapshot.
// Counts already track live photos, including removals. No draft fields or
// arbitrary photo metadata are needed to assemble the public lexicon.
async function readSearchPage(
  db: CatalogueDatabase,
  after?: PublicSearchEntry,
) {
  const { results } = await db
    .prepare(
      `WITH entries AS (
        SELECT 'tag' AS kind,t.tag_id AS id,t.name,n.photo_count AS count,
          NULL AS parents,(SELECT json_group_array(alias) FROM (
            SELECT a.alias FROM tag_public_aliases a
            WHERE a.tag_id=t.tag_id AND a.tag_revision=t.revision ORDER BY a.normalized_alias
          )) AS aliases
        FROM published_tags p JOIN tag_public t ON t.tag_id=p.tag_id AND t.revision=p.tag_revision
        JOIN catalogue_browse_counts n ON n.kind='tag' AND n.view_id=t.tag_id
        WHERE (?1<'tag' OR (?1='tag' AND t.tag_id>?2)) AND n.photo_count>0
        UNION ALL
        SELECT 'place',v.id,v.name,n.photo_count,v.parents,NULL
        FROM catalogue_browse_counts n JOIN catalogue_browse_places v ON v.id=n.view_id
        WHERE n.kind='place' AND n.photo_count>0 AND (?1<'place' OR (?1='place' AND v.id>?2))
        UNION ALL
        SELECT 'collection',c.collection_id,c.name,n.photo_count,NULL,NULL
        FROM published_collections p JOIN collection_public c
          ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
        JOIN catalogue_collection_counts n ON n.collection_id=c.collection_id
        WHERE c.name IS NOT NULL AND n.photo_count>0
          AND (?1<'collection' OR (?1='collection' AND c.collection_id>?2))
        ORDER BY kind,id LIMIT ?3
      )
      SELECT active.version,entries.* FROM catalogue_active_release active
      LEFT JOIN entries ON true WHERE active.singleton=1 ORDER BY entries.kind,entries.id`,
    )
    .bind(after?.kind ?? '', after?.id ?? '', pageSize + 1)
    .all<SearchRow & { version: number }>();
  const version = results[0]?.version;
  if (version === undefined)
    throw new Error('Active search release unavailable');
  const entries = results
    .slice(0, pageSize)
    .filter((row) => row.id !== null)
    .map(({ kind, id, name, count, parents, aliases }) => {
      const context = parents
        ? (JSON.parse(parents) as string[]).filter(Boolean).join(', ')
        : '';
      const names: string[] = aliases ? JSON.parse(aliases) : [];
      return {
        kind,
        id,
        name,
        count,
        ...(context ? { context } : {}),
        ...(names.length ? { aliases: names } : {}),
      };
    });
  return { version, entries, complete: results.length <= pageSize };
}

export async function readSearchLexicon(
  db: CatalogueDatabase,
): Promise<SearchLexicon> {
  const page = await readSearchPage(db);
  if (
    page.complete &&
    new TextEncoder().encode(JSON.stringify(page)).length <= lexiconSize
  )
    return page;
  return { version: page.version, entries: [], complete: false };
}

export async function readSearchResults(db: CatalogueDatabase, raw: string) {
  const query = raw.slice(0, searchQueryLimit);
  if (!normalizeSearch(query)) return emptySearchResults();
  let page = await readSearchPage(db);
  const version = page.version;
  let results = findPublicSearch(page.entries, query);
  while (!page.complete) {
    page = await readSearchPage(db, page.entries.at(-1));
    if (page.version !== version) throw new Error('Search release changed');
    results = findPublicSearch(
      [...Object.values(results).flat(), ...page.entries],
      query,
    );
  }
  return results;
}
