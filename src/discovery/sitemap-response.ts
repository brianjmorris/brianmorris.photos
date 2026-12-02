import { env } from 'cloudflare:workers';
import type { APIContext } from 'astro';
import type { CatalogueDatabase } from '../catalogue/d1.ts';
import { publicationHeaders } from '../catalogue/live-photos.ts';
import { indexingAllowed } from './page-metadata.ts';

export async function sitemapResponse(
  { site, url }: APIContext,
  render: (db: CatalogueDatabase, origin: string) => Promise<string | null>,
) {
  const headers = publicationHeaders();
  if (
    !env.CATALOGUE ||
    !env.DRAFT_PHOTOS ||
    !indexingAllowed(url, site, env.PUBLIC_INDEXING)
  )
    return new Response(null, { status: 404, headers });
  try {
    const xml = await render(env.CATALOGUE, site!.origin);
    return xml
      ? new Response(xml, {
          headers: {
            ...headers,
            'Content-Type': 'application/xml; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      : new Response(null, { status: 404, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
