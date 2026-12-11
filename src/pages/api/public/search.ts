import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { publicationHeaders } from '../../../catalogue/live-photos.ts';
import { noIndex } from '../../../discovery/page-metadata.ts';
import { readSearchCategory } from '../../../discovery/search.ts';
import {
  readSearchLexicon,
  readSearchResults,
} from '../../../discovery/search-catalogue.ts';

export const GET: APIRoute = async ({ url }) => {
  const headers = { ...publicationHeaders(), 'X-Robots-Tag': noIndex };
  try {
    if (env.CATALOGUE && env.DRAFT_PHOTOS) {
      const query = url.searchParams.get('q');
      const category = readSearchCategory(url.searchParams.get('type'));
      const payload =
        query === null
          ? await readSearchLexicon(env.CATALOGUE)
          : await readSearchResults(env.CATALOGUE, query, category);
      return Response.json(payload, { headers });
    }
  } catch {
    // The search page offers a retry without revealing storage errors.
  }
  return new Response(null, { headers, status: 503 });
};
