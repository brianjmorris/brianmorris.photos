import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  emptySearchResults,
  findPublicSearch,
  normalizeSearch,
  searchNameGroups,
  searchQueryLimit,
  searchResultLimit,
  type PublicSearchEntry,
  type SearchCategory,
  type SearchLexicon,
  type SearchResults,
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
  category: SearchCategory | null = null,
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
        WHERE (?4 IS NULL OR ?4='tag')
          AND (?1<'tag' OR (?1='tag' AND t.tag_id>?2)) AND n.photo_count>0
        UNION ALL
        SELECT 'place',v.id,v.name,n.photo_count,v.parents,NULL
        FROM catalogue_browse_counts n JOIN catalogue_browse_places v ON v.id=n.view_id
        WHERE (?4 IS NULL OR ?4='place') AND n.kind='place' AND n.photo_count>0
          AND (?1<'place' OR (?1='place' AND v.id>?2))
        UNION ALL
        SELECT 'collection',c.collection_id,c.name,n.photo_count,NULL,NULL
        FROM published_collections p JOIN collection_public c
          ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
        JOIN catalogue_collection_counts n ON n.collection_id=c.collection_id
        WHERE (?4 IS NULL OR ?4='collection') AND c.name IS NOT NULL AND n.photo_count>0
          AND (?1<'collection' OR (?1='collection' AND c.collection_id>?2))
        ORDER BY kind,id LIMIT ?3
      )
      SELECT active.version,entries.* FROM catalogue_active_release active
      LEFT JOIN entries ON true WHERE active.singleton=1 ORDER BY entries.kind,entries.id`,
    )
    .bind(after?.kind ?? '', after?.id ?? '', pageSize + 1, category)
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

async function addEditorialMatches(
  db: CatalogueDatabase,
  query: string,
  matches: SearchResults,
  {
    version,
    category,
    limit,
  }: { version: number; category: SearchCategory | null; limit: number },
) {
  const terms = query
    .normalize('NFC')
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu);
  if (!terms) return;
  // Quote each word and bind the MATCH expression. Punctuation and FTS
  // operators in visitor input cannot change the query's meaning.
  const expression = terms.map((term) => `"${term}"*`).join(' AND ');
  const { results } = await db
    .prepare(
      `WITH photo_matches AS (
        SELECT d.kind,d.entity_id,s.title,s.rank,s.rowid,NULL AS photo_count,
          snippet(catalogue_editorial_search, 0, '', '', '…', 16) AS excerpt
        FROM catalogue_editorial_search s
        JOIN catalogue_editorial_search_documents d ON d.id=s.rowid
        WHERE (?3 IS NULL OR ?3='photo') AND catalogue_editorial_search MATCH ?1 AND d.kind='photo'
        ORDER BY s.rank,s.rowid LIMIT ?2
      ), collection_matches AS (
        SELECT d.kind,d.entity_id,s.title,s.rank,s.rowid,n.photo_count,
          snippet(catalogue_editorial_search, 0, '', '', '…', 16) AS excerpt
        FROM catalogue_editorial_search s
        JOIN catalogue_editorial_search_documents d ON d.id=s.rowid
        JOIN catalogue_collection_counts n ON n.collection_id=d.entity_id
        WHERE (?3 IS NULL OR ?3='collection') AND catalogue_editorial_search MATCH ?1
          AND d.kind='collection' AND n.photo_count>0
        ORDER BY s.rank,s.rowid LIMIT ?2
      ), matches AS (
        SELECT * FROM photo_matches UNION ALL SELECT * FROM collection_matches
      )
      SELECT a.version,m.kind,m.entity_id,m.title,m.excerpt,m.photo_count
      FROM catalogue_active_release a LEFT JOIN matches m ON true
      WHERE a.singleton=1 ORDER BY m.kind,m.rank,m.rowid`,
    )
    .bind(expression, limit, category)
    .all<{
      version: number;
      kind: 'photo' | 'collection' | null;
      entity_id: string | null;
      title: string | null;
      excerpt: string | null;
      photo_count: number | null;
    }>();
  if (results[0]?.version !== version)
    throw new Error('Search release changed');
  const collections = new Map(
    matches.collection.map((item) => [item.id, item]),
  );
  for (const row of results) {
    if (!row.entity_id || !row.excerpt) continue;
    const id = row.entity_id;
    const excerpt =
      row.excerpt.length > 240 ? `${row.excerpt.slice(0, 239)}…` : row.excerpt;
    if (row.kind === 'photo') {
      matches.photo.push({
        kind: 'photo',
        id,
        name: row.title || 'Photograph',
        excerpt,
      });
    } else if (row.kind === 'collection' && row.title && row.photo_count) {
      collections.set(id, {
        kind: 'collection',
        id,
        name: row.title,
        count: row.photo_count,
        ...collections.get(id),
        excerpt,
      });
    }
  }
  matches.collection = [...collections.values()].slice(0, limit);
}

export async function readSearchResults(
  db: CatalogueDatabase,
  raw: string,
  category: SearchCategory | null = null,
) {
  const query = raw.slice(0, searchQueryLimit);
  if (!normalizeSearch(query)) return emptySearchResults();
  const limit = searchResultLimit(category);
  let page = await readSearchPage(db, category);
  const version = page.version;
  let results = findPublicSearch(page.entries, query, limit);
  while (!page.complete) {
    page = await readSearchPage(db, category, page.entries.at(-1));
    if (page.version !== version) throw new Error('Search release changed');
    results = findPublicSearch(
      [
        ...searchNameGroups.flatMap(({ kind }) => results[kind]),
        ...page.entries,
      ],
      query,
      limit,
    );
  }
  if (category !== 'place' && category !== 'tag')
    await addEditorialMatches(db, query, results, { version, category, limit });
  return results;
}
