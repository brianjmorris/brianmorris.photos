import {
  emptySearchResults,
  findPublicSearch,
  normalizeSearch,
  publicSearchDetail,
  publicSearchHref,
  searchGroups,
  type SearchLexicon,
  type SearchResult,
  type SearchResults,
} from '../discovery/search.ts';

const root = document.querySelector<HTMLElement>('[data-search]');

if (root) {
  const input = root.querySelector<HTMLInputElement>('input[name="q"]')!;
  const status = root.querySelector<HTMLElement>('[data-search-status]')!;
  const results = root.querySelector<HTMLElement>('[data-search-results]')!;
  let lexicon: Promise<SearchLexicon> | undefined;
  let active: AbortController | undefined;
  const groups = searchGroups.map(({ kind }) => ({
    kind,
    section: results.querySelector<HTMLElement>(`[data-group="${kind}"]`)!,
  }));

  function loadLexicon() {
    if (lexicon) return lexicon;
    const pending = fetch('/api/public/search')
      .then(async (response) => {
        if (!response.ok) throw new Error('Search unavailable');
        return (await response.json()) as SearchLexicon;
      })
      .catch((error) => {
        if (lexicon === pending) lexicon = undefined;
        throw error;
      });
    lexicon = pending;
    return pending;
  }

  function item(result: SearchResult) {
    const row = document.createElement('li');
    const link = document.createElement('a');
    link.href = publicSearchHref(result);
    const name = document.createElement('span');
    name.textContent = result.name;
    const detail = document.createElement('small');
    detail.textContent = publicSearchDetail(result);
    link.append(name, detail);
    row.append(link);
    return row;
  }

  function render(matches: SearchResults) {
    for (const { kind, section } of groups) {
      section.querySelector('ul')!.replaceChildren(...matches[kind].map(item));
      section.hidden = !matches[kind].length;
    }
  }

  function remember(query: string) {
    const url = new URL(window.location.href);
    if (query) url.searchParams.set('q', query);
    else url.searchParams.delete('q');
    if (url.href !== window.location.href)
      history.replaceState(history.state, '', url);
  }

  async function update(query: string, signal: AbortSignal) {
    try {
      const snapshot = await loadLexicon();
      if (signal.aborted) return;
      let matches;
      if (snapshot.complete) {
        matches = findPublicSearch(snapshot.entries, query);
      } else {
        await new Promise((resolve) => window.setTimeout(resolve, 140));
        if (signal.aborted) return;
        const response = await fetch(
          '/api/public/search?' + new URLSearchParams({ q: query }),
          { signal },
        );
        if (!response.ok) throw new Error('Search unavailable');
        matches = (await response.json()) as SearchResults;
      }
      if (signal.aborted) return;
      render(matches);
      remember(query);
      const count = Object.values(matches).flat().length;
      status.textContent = count
        ? `Showing ${count} ${count === 1 ? 'result' : 'results'}.`
        : 'No matching places, collections or tags.';
    } catch {
      if (signal.aborted) return;
      render(emptySearchResults());
      status.textContent = 'Search is temporarily unavailable. Try again.';
    }
  }

  function search() {
    active?.abort();
    const query = input.value;
    if (!normalizeSearch(query)) {
      render(emptySearchResults());
      remember('');
      status.textContent = '';
      return;
    }
    active = new AbortController();
    status.textContent = 'Searching…';
    void update(query, active.signal);
  }

  input.addEventListener('focus', () => void loadLexicon().catch(() => {}));
  input.addEventListener('input', (event) => {
    if (!(event as InputEvent).isComposing) search();
  });
  input.addEventListener('compositionend', search);
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    // Reload the release after returning from a photo via browser history.
    active?.abort();
    lexicon = undefined;
    search();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown') return;
    const link = results.querySelector<HTMLAnchorElement>(
      'section:not([hidden]) a',
    );
    if (!link) return;
    event.preventDefault();
    link.focus();
  });

  results.addEventListener('keydown', (event) => {
    const links = [
      ...results.querySelectorAll<HTMLAnchorElement>('section:not([hidden]) a'),
    ];
    const index = links.findIndex((link) => link === document.activeElement);
    if (index < 0) return;
    if (event.key === 'Escape' || (event.key === 'ArrowUp' && index === 0)) {
      event.preventDefault();
      input.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      links[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }
  });
}
