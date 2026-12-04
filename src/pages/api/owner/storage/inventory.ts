import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { readStorageInventory } from '../../../../catalogue/storage-inventory.ts';

export const GET: APIRoute = async ({ locals, url }) => {
  if (!locals.owner)
    return Response.json({ error: 'Sign-in required.' }, { status: 401 });
  const { CATALOGUE, DRAFT_PHOTOS } = env;
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null && (!cursor.length || cursor.length > 4096))
    return Response.json(
      { error: 'Invalid storage inventory cursor.' },
      { status: 400 },
    );
  try {
    if (CATALOGUE && DRAFT_PHOTOS)
      return Response.json(
        await readStorageInventory(
          CATALOGUE,
          DRAFT_PHOTOS,
          cursor ?? undefined,
        ),
      );
  } catch {
    // Provider errors can contain private object keys.
  }
  return Response.json(
    { error: 'Storage inventory is temporarily unavailable.' },
    { status: 503 },
  );
};
