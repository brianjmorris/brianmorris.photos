import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  draftPhotoApi,
  readDraftThumbnail,
  writeDraftThumbnail,
} from '../../../../../authoring/photo-attachments.ts';

export const GET: APIRoute = ({ locals, params }) =>
  draftPhotoApi(
    locals.owner,
    env.CATALOGUE,
    env.DRAFT_PHOTOS,
    (repository, bucket) => readDraftThumbnail(repository, bucket, params.id!),
  );

export const PUT: APIRoute = ({ locals, params, request }) =>
  draftPhotoApi(
    locals.owner,
    env.CATALOGUE,
    env.DRAFT_PHOTOS,
    (repository, bucket) =>
      writeDraftThumbnail(repository, bucket, params.id!, request),
  );
