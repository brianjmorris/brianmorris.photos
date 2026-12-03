import type { APIRoute } from 'astro';
import { publicationResponse } from '../../publication.ts';

export const PUT: APIRoute = ({ locals, params, request }) =>
  publicationResponse(locals.owner, async (service) => {
    await service.upload(
      params.id!,
      Number(params.version),
      params.digest!,
      request,
    );
    return new Response(null, { status: 204 });
  });

export const GET: APIRoute = ({ locals, params }) =>
  publicationResponse(locals.owner, async (service) => {
    const object = await service.previewAsset(
      params.id!,
      Number(params.version),
      params.digest!,
    );
    return object
      ? new Response(object.body, {
          headers: {
            'Content-Type': 'image/jpeg',
            'Content-Length': String(object.size),
          },
        })
      : new Response(null, { status: 404 });
  });
