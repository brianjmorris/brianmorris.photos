import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  collectionError,
  readCollectionBody,
} from '../../../../../authoring/collections.ts';
import {
  PhotoPublication,
  publishRequest,
} from '../../../../../authoring/photo-publication.ts';
import { invalid } from '../../../../../catalogue/model.ts';

export async function publicationResponse(
  owner: unknown,
  operation: (service: PhotoPublication) => Promise<Response>,
) {
  if (!owner)
    return Response.json({ error: 'Sign-in required.' }, { status: 401 });
  if (!env.CATALOGUE || !env.DRAFT_PHOTOS)
    return Response.json(
      { error: 'Publication storage is unavailable.' },
      { status: 503 },
    );
  try {
    return await operation(
      new PhotoPublication(env.CATALOGUE, env.DRAFT_PHOTOS),
    );
  } catch (cause) {
    const { status, message } = collectionError(cause);
    return Response.json(
      {
        error:
          status === 503
            ? 'Publication is temporarily unavailable. Try again.'
            : message,
      },
      { status },
    );
  }
}

export const GET: APIRoute = ({ locals, params }) =>
  publicationResponse(locals.owner, async (service) =>
    Response.json(await service.status(params.id!)),
  );

export const POST: APIRoute = ({ locals, request, params }) =>
  publicationResponse(locals.owner, async (service) => {
    const input = await readCollectionBody(request, 'json');
    if (!input || typeof input !== 'object' || !('action' in input))
      invalid('Supply a publication action.');
    const id = params.id!;
    if (input.action === 'prepare')
      return Response.json(await service.prepare(id, publishRequest(input)));
    if (input.action === 'finish' || input.action === 'publish') {
      if (!('version' in input) || typeof input.version !== 'number')
        invalid('Supply the prepared release version.');
      if (input.action === 'publish')
        return Response.json(await service.activate(id, input.version));
      await service.finish(id, input.version);
      return Response.json(await service.preview(id, input.version));
    }
    if (input.action === 'withdraw') {
      if (
        !('requestId' in input) ||
        typeof input.requestId !== 'string' ||
        !('baseVersion' in input) ||
        typeof input.baseVersion !== 'number' ||
        !('expected' in input) ||
        !input.expected ||
        typeof input.expected !== 'object' ||
        !('revision' in input.expected) ||
        typeof input.expected.revision !== 'number' ||
        !('version' in input.expected) ||
        (input.expected.version !== null &&
          typeof input.expected.version !== 'number')
      )
        invalid('Supply the published version to withdraw.');
      return Response.json(
        await service.withdraw(id, input.requestId, input.baseVersion, {
          revision: input.expected.revision,
          version: input.expected.version,
        }),
      );
    }
    invalid('Unknown publication action.');
  });
