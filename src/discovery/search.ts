import { scopePath } from '../flow/view.ts';

export const searchQueryLimit = 120;
const resultsPerGroup = 5;
export const searchGroups = [
  { kind: 'place', label: 'Places' },
  { kind: 'collection', label: 'Collections' },
  { kind: 'tag', label: 'Tags' },
] as const;

type SearchKind = (typeof searchGroups)[number]['kind'];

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

export interface SearchResult extends PublicSearchEntry {
  matchedAlias?: string;
}

export type SearchResults = Record<SearchKind, SearchResult[]>;

export function emptySearchResults(): SearchResults {
  return { place: [], collection: [], tag: [] };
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
    if (results[entry.kind].length < resultsPerGroup) {
      results[entry.kind].push({ ...entry, matchedAlias });
    }
  }
  return results;
}

export function publicSearchHref({ kind, id }: PublicSearchEntry) {
  return kind === 'collection' ? `/collections/${id}` : scopePath({ kind, id });
}

export function publicSearchDetail({
  context,
  matchedAlias,
  count,
}: SearchResult) {
  return [context, matchedAlias, `${count} ${count === 1 ? 'photo' : 'photos'}`]
    .filter(Boolean)
    .join(' · ');
}
