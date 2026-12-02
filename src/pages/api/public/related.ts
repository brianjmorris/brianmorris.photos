import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { publicationHeaders } from '../../../catalogue/live-photos.ts';
import { MAX_FILTER_TAGS } from '../../../discovery/contracts.ts';
import { browseId } from '../../../discovery/published.ts';
import { readRelatedCollections } from '../../../discovery/related-collections.ts';

export const GET: APIRoute = async ({ url }) => {
  const headers = publicationHeaders();
  const photo = url.searchParams.get('photo') ?? '';
  const version = Number(url.searchParams.get('version'));
  const tags = url.searchParams.get('omit')?.split(',') ?? [];
  if (
    !browseId(photo) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    tags.length > MAX_FILTER_TAGS ||
    tags.some((tag) => !browseId(tag))
  ) {
    return new Response(null, { headers, status: 400 });
  }
  if (!env.CATALOGUE || !env.DRAFT_PHOTOS)
    return new Response(null, { headers, status: 503 });
  try {
    const related = await readRelatedCollections(
      env.CATALOGUE,
      photo,
      version,
      [...new Set(tags)].sort(),
    );
    return related === null
      ? new Response(null, { headers, status: 409 })
      : Response.json(related, { headers });
  } catch {
    return new Response(null, { headers, status: 503 });
  }
};
