import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { publicationHeaders } from '../../../catalogue/live-photos.ts';
import { currentCatalogueVersion } from '../../../discovery/published.ts';

export const GET: APIRoute = async () => {
  const headers = publicationHeaders();
  try {
    const release =
      env.CATALOGUE && (await currentCatalogueVersion(env.CATALOGUE));
    if (release)
      return Response.json({ version: release.version }, { headers });
  } catch {
    // Treat missing or unavailable storage the same way.
  }
  return new Response(null, { headers, status: 503 });
};
