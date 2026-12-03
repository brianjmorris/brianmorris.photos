import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { indexingAllowed } from '../discovery/page-metadata.ts';
import { publicationHeaders } from '../catalogue/live-photos.ts';

export const GET: APIRoute = ({ site, url }) => {
  const lines = [
    'User-agent: *',
    'Disallow: /dashboard',
    'Disallow: /api/owner',
  ];
  if (
    env.CATALOGUE &&
    env.DRAFT_PHOTOS &&
    indexingAllowed(url, site, env.PUBLIC_INDEXING)
  )
    lines.push(`Sitemap: ${new URL('/sitemap.xml', site)}`);
  return new Response(lines.join('\n') + '\n', {
    headers: {
      ...publicationHeaders(),
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
};
