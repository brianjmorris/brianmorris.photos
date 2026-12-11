import { photoPublicationPath } from '../catalogue/live-photos.ts';
import { scopePath } from '../flow/view.ts';

export const searchQueryLimit = 120;
const searchResultsPerGroup = 5;
export const searchPageSize = 20;
export const searchNameGroups = [
  { kind: 'place', label: 'Places' },
  { kind: 'collection', label: 'Collections' },
  { kind: 'tag', label: 'Tags' },
] as const;
export const searchGroups = [
  ...searchNameGroups,
  { kind: 'photo', label: 'Photographs' },
] as const;

type SearchKind = (typeof searchNameGroups)[number]['kind'];
export type SearchCategory = (typeof searchGroups)[number]['kind'];

export function readSearchCategory(value: string | null) {
  return searchGroups.find(({ kind }) => kind === value)?.kind ?? null;
}

export function searchResultLimit(category: SearchCategory | null) {
  return category ? searchPageSize : searchResultsPerGroup;
}

export interface PublicSearchEntry {
  kind: SearchKind;
  id: string;
  name: string;
  count: number;
  context?: string;
  aliases?: string[];
}

export interface SearchLexicon {
  version: number;
  entries: PublicSearchEntry[];
  complete: boolean;
}

interface NameSearchResult extends PublicSearchEntry {
  matchedAlias?: string;
  excerpt?: string;
}

export interface PhotoSearchResult {
  kind: 'photo';
  id: string;
  name: string;
  excerpt: string;
}

export type SearchResult = NameSearchResult | PhotoSearchResult;
export type SearchResults = Record<SearchKind, NameSearchResult[]> & {
  photo: PhotoSearchResult[];
};

export interface SearchPageRequest {
  number: number;
  version: number | null;
}

export interface SearchPage {
  results: SearchResults;
  number: number;
  version: number;
  hasNext: boolean;
}

export function readSearchPageRequest(
  params: URLSearchParams,
): SearchPageRequest {
  const number = positiveInteger(params.get('page'));
  const version = positiveInteger(params.get('v'));
  const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / searchPageSize);
  return number && version && number <= maxPage
    ? { number, version }
    : { number: 1, version: null };
}

function positiveInteger(raw: string | null) {
  if (!raw || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export function publicSearchPageHref(
  query: string,
  category: SearchCategory,
  number = 1,
  version?: number,
) {
  const params = new URLSearchParams({ q: query, type: category });
  if (number > 1 && version !== undefined) {
    params.set('page', String(number));
    params.set('v', String(version));
  }
  return `/explore?${params}`;
}

export function searchPageLinks(
  query: string,
  category: SearchCategory | null,
  page: SearchPage | null,
) {
  if (!category || !page) return { previous: '', next: '' };
  return {
    previous:
      page.number > 1
        ? publicSearchPageHref(query, category, page.number - 1, page.version)
        : '',
    next: page.hasNext
      ? publicSearchPageHref(query, category, page.number + 1, page.version)
      : '',
  };
}

export function emptySearchResults(): SearchResults {
  return { place: [], collection: [], tag: [], photo: [] };
}

export function normalizeSearch(value: string) {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replaceAll('ø', 'o')
    .replaceAll('æ', 'ae')
    .replaceAll('œ', 'oe')
    .replaceAll('ß', 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function rank(text: string, query: string, terms: string[]) {
  if (text === query) return 0;
  if (text.startsWith(query)) return 2;
  const words = text.split(' ');
  return terms.every((term) => words.some((word) => word.startsWith(term)))
    ? 4
    : Infinity;
}

const compareNames = new Intl.Collator('en', {
  sensitivity: 'base',
  numeric: true,
});

export function findPublicSearch(
  entries: readonly PublicSearchEntry[],
  raw: string,
  limit = searchResultsPerGroup,
): SearchResults {
  const results = emptySearchResults();
  const query = normalizeSearch(raw.slice(0, searchQueryLimit));
  if (!query) return results;
  const terms = query.split(' ');
  const matches = [];
  for (const entry of entries) {
    const name = normalizeSearch(entry.name);
    let score = rank(name, query, terms);
    let matchedAlias: string | undefined;
    for (const alias of entry.aliases ?? []) {
      const aliasScore = rank(normalizeSearch(alias), query, terms) + 1;
      if (aliasScore >= score) continue;
      score = aliasScore;
      matchedAlias = alias;
    }
    if (!Number.isFinite(score) && entry.context) {
      const nameWords = name.split(' ');
      if (
        terms.some((term) => nameWords.some((word) => word.startsWith(term)))
      ) {
        score =
          rank(`${name} ${normalizeSearch(entry.context)}`, query, terms) + 6;
      }
    }
    if (!Number.isFinite(score)) continue;
    matches.push({ entry, matchedAlias, score });
  }
  matches.sort(
    (a, b) =>
      a.score - b.score ||
      compareNames.compare(a.entry.name, b.entry.name) ||
      compareNames.compare(a.entry.context ?? '', b.entry.context ?? '') ||
      (a.entry.id < b.entry.id ? -1 : Number(a.entry.id !== b.entry.id)),
  );
  for (const { entry, matchedAlias } of matches) {
    if (results[entry.kind].length < limit) {
      results[entry.kind].push({ ...entry, matchedAlias });
    }
  }
  return results;
}

export function publicSearchHref({ kind, id }: SearchResult) {
  if (kind === 'photo') return photoPublicationPath(id);
  return kind === 'collection' ? `/collections/${id}` : scopePath({ kind, id });
}

export function publicSearchDetail(result: SearchResult) {
  if (result.kind === 'photo') return result.excerpt;
  const { context, matchedAlias, count, excerpt } = result;
  return [
    context,
    matchedAlias,
    `${count} ${count === 1 ? 'photo' : 'photos'}`,
    excerpt,
  ]
    .filter(Boolean)
    .join(' · ');
}
