import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  draftPhotoApi,
  readPrivateOriginal,
} from '../../../../../authoring/photo-attachments.ts';

export const GET: APIRoute = ({ locals, params }) =>
  draftPhotoApi(
    locals.owner,
    env.CATALOGUE,
    env.DRAFT_PHOTOS,
    (repository, bucket) => readPrivateOriginal(repository, bucket, params.id!),
  );
