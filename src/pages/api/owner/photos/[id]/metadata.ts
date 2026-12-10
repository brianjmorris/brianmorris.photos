import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { readCollectionBody } from '../../../../../authoring/collections.ts';
import { photoApi } from '../../../../../authoring/photos.ts';
import { CatalogueError, invalid } from '../../../../../catalogue/model.ts';
import { readMetadataReview } from '../../../../../catalogue/photo-metadata-review.ts';
import { validId } from '../../../../../catalogue/validation.ts';

async function current(id: string) {
  validId(id);
  const [photo] = await readMetadataReview(env.CATALOGUE!, [id]);
  if (!photo) throw new CatalogueError('not_found', 'Photo draft unavailable.');
  return Response.json(photo);
}

export const GET: APIRoute = ({ locals, params }) =>
  photoApi(locals.owner, env.CATALOGUE, () => current(params.id!));

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function tagChanges(value: unknown) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('Supply tag IDs and proposed names.');
  const { ids, names, ...unexpected } = value as Record<string, unknown>;
  if (Object.keys(unexpected).length || !strings(ids) || !strings(names))
    invalid('Supply tag IDs and proposed names.');
  return { ids, names };
}

export const POST: APIRoute = ({ locals, params, request }) =>
  photoApi(locals.owner, env.CATALOGUE, async (repository) => {
    const body = await readCollectionBody(request, 'json');
    if (!body || typeof body !== 'object' || Array.isArray(body))
      invalid('Supply the metadata changes.');
    const { expectedRevision, caption, location, tags, ...unexpected } =
      body as Record<string, unknown>;
    if (
      Object.keys(unexpected).length ||
      typeof expectedRevision !== 'number' ||
      (caption !== undefined && typeof caption !== 'string') ||
      (location !== undefined && typeof location !== 'string')
    )
      invalid('Supply only the photo revision, caption, location and tags.');
    await repository.savePhotoGalleryDraft(params.id!, expectedRevision, {
      caption,
      location,
      tags: tagChanges(tags),
    });
    return current(params.id!);
  });
