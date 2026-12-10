import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  collectionError,
  readCollectionBody,
} from '../../../authoring/collections.ts';
import {
  decidePossibleDuplicate,
  readLatestPhotoImport,
  startPhotoImport,
} from '../../../catalogue/photo-imports.ts';

const importApi: APIRoute = async ({ locals, request }) => {
  if (!locals.owner)
    return Response.json({ error: 'Sign-in required.' }, { status: 401 });
  const db = env.CATALOGUE;
  if (!db || !env.DRAFT_PHOTOS)
    return Response.json(
      { error: 'Photo storage is unavailable.' },
      { status: 503 },
    );
  try {
    if (request.method !== 'POST')
      return Response.json(await readLatestPhotoImport(db));
    const body = await readCollectionBody(request, 'json');
    return Response.json(
      body && typeof body === 'object' && 'decision' in body
        ? await decidePossibleDuplicate(db, body)
        : await startPhotoImport(db, body),
    );
  } catch (cause) {
    const { message, status } = collectionError(cause);
    return Response.json({ error: message }, { status });
  }
};

export const GET = importApi;
export const POST = importApi;
