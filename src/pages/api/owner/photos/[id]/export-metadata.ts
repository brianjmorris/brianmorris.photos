import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { readPhotoExportMetadata } from '../../../../../authoring/photo-export-metadata.ts';
import { photoApi } from '../../../../../authoring/photos.ts';

export const GET: APIRoute = ({ locals, params }) =>
  photoApi(locals.owner, env.CATALOGUE, async (catalogue) =>
    Response.json(await readPhotoExportMetadata(catalogue, params.id!)),
  );
