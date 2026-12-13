import type { CatalogueDatabase } from '../catalogue/d1.ts';
import {
  emptySearchResults,
  findPublicSearch,
  normalizeSearch,
  searchNameGroups,
  searchPageSize,
  searchQueryLimit,
  searchResultLimit,
  type PublicSearchEntry,
  type SearchCategory,
  type SearchLexicon,
  type SearchPage,
  type SearchPageRequest,
} from './search.ts';

const lexiconSize = 192 * 1024;
const pageSize = 1500;

class SearchReleaseChanged extends Error {}
type SearchSource = SearchCategory | 'graph' | null;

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
  category: SearchSource = null,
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
        WHERE (?4 IS NULL OR ?4 IN ('tag','graph'))
          AND (?1<'tag' OR (?1='tag' AND t.tag_id>?2)) AND n.photo_count>0
        UNION ALL
        SELECT 'place',v.id,v.name,n.photo_count,v.parents,NULL
        FROM catalogue_browse_counts n JOIN catalogue_browse_places v ON v.id=n.view_id
        WHERE (?4 IS NULL OR ?4 IN ('place','graph')) AND n.kind='place' AND n.photo_count>0
          AND (?1<'place' OR (?1='place' AND v.id>?2))
        UNION ALL
        SELECT 'collection',c.collection_id,c.name,n.photo_count,NULL,NULL
        FROM published_collections p JOIN collection_public c
          ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
        JOIN catalogue_collection_counts n ON n.collection_id=c.collection_id
        WHERE (?4 IS NULL OR ?4 IN ('collection','graph')) AND c.name IS NOT NULL AND n.photo_count>0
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

async function readEditorialMatches(
  db: CatalogueDatabase,
  query: string,
  {
    version,
    category,
    limit,
    offset = 0,
    collectionIds,
    excludeCollections = false,
  }: {
    version: number;
    category: SearchCategory | null;
    limit: number;
    offset?: number;
    collectionIds?: string[];
    excludeCollections?: boolean;
  },
) {
  const matches = emptySearchResults();
  const terms = query
    .normalize('NFC')
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu);
  if (!terms) return matches;
  // Quote each word and bind the MATCH expression. Punctuation and FTS
  // operators in visitor input cannot change the query's meaning.
  const quoted = terms.map((term) => `"${term}"`);
  const prefixExpression = quoted.map((term) => `${term}*`).join(' AND ');
  const phraseExpression = `"${terms.join(' ')}"`;
  const wordExpression = quoted.join(' AND ');
  const { results } = await db
    .prepare(
      `WITH phrase_hits AS MATERIALIZED (
        SELECT rowid FROM catalogue_editorial_search WHERE catalogue_editorial_search MATCH ?7
      ), word_hits AS MATERIALIZED (
        SELECT rowid FROM catalogue_editorial_search WHERE ?7<>?8 AND catalogue_editorial_search MATCH ?8
      ), photo_matches AS (
        SELECT d.kind,d.entity_id,s.title,s.rank,s.rowid,NULL AS photo_count,
          CASE WHEN s.rowid IN phrase_hits THEN 0 WHEN s.rowid IN word_hits THEN 1 ELSE 2 END AS preference,
          snippet(catalogue_editorial_search, 0, '', '', '…', 16) AS excerpt
        FROM catalogue_editorial_search s
        JOIN catalogue_editorial_search_documents d ON d.id=s.rowid
        WHERE (?3 IS NULL OR ?3='photo') AND catalogue_editorial_search MATCH ?1 AND d.kind='photo'
        ORDER BY preference,s.rank,s.rowid LIMIT ?2 OFFSET ?4
      ), collection_matches AS (
        SELECT d.kind,d.entity_id,s.title,s.rank,s.rowid,n.photo_count,
          CASE WHEN s.rowid IN phrase_hits THEN 0 WHEN s.rowid IN word_hits THEN 1 ELSE 2 END AS preference,
          snippet(catalogue_editorial_search, 0, '', '', '…', 16) AS excerpt
        FROM catalogue_editorial_search s
        JOIN catalogue_editorial_search_documents d ON d.id=s.rowid
        JOIN catalogue_collection_counts n ON n.collection_id=d.entity_id
        WHERE (?3 IS NULL OR ?3='collection') AND catalogue_editorial_search MATCH ?1
          AND d.kind='collection' AND n.photo_count>0
          AND (?5 IS NULL OR (d.entity_id IN (SELECT value FROM json_each(?5)))=?6)
        ORDER BY preference,s.rank,s.rowid LIMIT ?2 OFFSET ?4
      ), matches AS (
        SELECT * FROM photo_matches UNION ALL SELECT * FROM collection_matches
      )
      SELECT a.version,m.kind,m.entity_id,m.title,m.excerpt,m.photo_count
      FROM catalogue_active_release a LEFT JOIN matches m ON true
      WHERE a.singleton=1 ORDER BY m.kind,m.preference,m.rank,m.rowid`,
    )
    .bind(
      prefixExpression,
      limit,
      category,
      offset,
      collectionIds ? JSON.stringify(collectionIds) : null,
      excludeCollections ? 0 : 1,
      phraseExpression,
      wordExpression,
    )
    .all<{
      version: number;
      kind: 'photo' | 'collection' | null;
      entity_id: string | null;
      title: string | null;
      excerpt: string | null;
      photo_count: number | null;
    }>();
  if (results[0]?.version !== version)
    throw new SearchReleaseChanged('Search release changed');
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
      matches.collection.push({
        kind: 'collection',
        id,
        name: row.title,
        count: row.photo_count,
        excerpt,
      });
    }
  }
  return matches;
}

async function readNamedMatches(
  db: CatalogueDatabase,
  query: string,
  category: SearchSource,
  limit: number,
  page: Awaited<ReturnType<typeof readSearchPage>>,
) {
  const version = page.version;
  let results = findPublicSearch(page.entries, query, limit);
  while (!page.complete) {
    page = await readSearchPage(db, category, page.entries.at(-1));
    if (page.version !== version)
      throw new SearchReleaseChanged('Search release changed');
    results = findPublicSearch(
      [
        ...searchNameGroups.flatMap(({ kind }) => results[kind]),
        ...page.entries,
      ],
      query,
      limit,
    );
  }
  return results;
}

export async function readGraphNamePage(
  db: CatalogueDatabase,
  raw: string,
  request: SearchPageRequest,
): Promise<SearchPage> {
  const query = raw.slice(0, searchQueryLimit);
  async function readWindow(requested: SearchPageRequest): Promise<SearchPage> {
    const page = await readSearchPage(db, 'graph');
    const number = requested.version === page.version ? requested.number : 1;
    const offset = (number - 1) * searchPageSize;
    const results = await readNamedMatches(
      db,
      query,
      'graph',
      offset + searchPageSize + 1,
      page,
    );
    const hasNext = searchNameGroups.some(
      ({ kind }) => results[kind].length > offset + searchPageSize,
    );
    for (const { kind } of searchNameGroups)
      results[kind] = results[kind].slice(offset, offset + searchPageSize);
    return { version: page.version, number, results, hasNext };
  }
  try {
    const page = await readWindow(request);
    if (
      page.number === 1 ||
      searchNameGroups.some(({ kind }) => page.results[kind].length)
    )
      return page;
  } catch (error) {
    if (!(error instanceof SearchReleaseChanged)) throw error;
  }
  return readWindow({ number: 1, version: null });
}

export async function readSearchResults(
  db: CatalogueDatabase,
  raw: string,
  category: SearchCategory | null = null,
) {
  const query = raw.slice(0, searchQueryLimit);
  if (!normalizeSearch(query)) return emptySearchResults();
  const limit = searchResultLimit(category);
  const page = await readSearchPage(db, category);
  const results = await readNamedMatches(db, query, category, limit, page);
  if (category === 'place' || category === 'tag') return results;

  const editorial = await readEditorialMatches(db, query, {
    version: page.version,
    category,
    limit,
  });
  const collections = new Map(
    results.collection.map((item) => [item.id, item]),
  );
  for (const item of editorial.collection) {
    collections.set(item.id, { ...item, ...collections.get(item.id) });
  }
  results.collection = [...collections.values()].slice(0, limit);
  results.photo = editorial.photo;
  return results;
}

export async function readCategorySearchPage(
  db: CatalogueDatabase,
  raw: string,
  category: SearchCategory,
  request: SearchPageRequest,
): Promise<SearchPage> {
  const query = raw.slice(0, searchQueryLimit);
  const first = { number: 1, version: null };
  try {
    const page = await categoryWindow(db, query, category, request);
    if (page.number === 1 || page.results[category].length) return page;
  } catch (error) {
    if (!(error instanceof SearchReleaseChanged)) throw error;
  }
  return categoryWindow(db, query, category, first);
}

async function categoryWindow(
  db: CatalogueDatabase,
  query: string,
  category: SearchCategory,
  request: SearchPageRequest,
): Promise<SearchPage> {
  const page = await readSearchPage(db, category);
  const { version } = page;
  const number = request.version === version ? request.number : 1;
  const offset = (number - 1) * searchPageSize;
  const limit = searchPageSize + 1;
  const results = emptySearchResults();
  if (!normalizeSearch(query))
    return { results, number: 1, version, hasNext: false };

  if (category === 'photo') {
    const editorial = await readEditorialMatches(db, query, {
      version,
      category,
      limit,
      offset,
    });
    results.photo = editorial.photo;
  } else {
    const names = await readNamedMatches(
      db,
      query,
      category,
      offset + limit,
      page,
    );
    const pageNames = names[category].slice(offset);
    results[category] = pageNames;
    if (category === 'collection') {
      // Names sort first. A Notes hit for a named result supplies its excerpt
      // without adding the collection again in the Notes portion of the list.
      const [excerpts, notes] = await Promise.all([
        pageNames.length &&
          readEditorialMatches(db, query, {
            version,
            category,
            limit: pageNames.length,
            collectionIds: pageNames.map(({ id }) => id),
          }),
        pageNames.length < limit &&
          readEditorialMatches(db, query, {
            version,
            category,
            limit: limit - pageNames.length,
            offset: Math.max(0, offset - names.collection.length),
            collectionIds: names.collection.map(({ id }) => id),
            excludeCollections: true,
          }),
      ]);
      const byId = new Map(
        (excerpts ? excerpts.collection : []).map(({ id, excerpt }) => [
          id,
          excerpt,
        ]),
      );
      results.collection = pageNames.map((item) => ({
        ...item,
        excerpt: byId.get(item.id),
      }));
      if (notes) results.collection.push(...notes.collection);
    }
  }

  const hasNext = results[category].length > searchPageSize;
  if (hasNext) results[category].pop();
  return { results, number, version, hasNext };
}
