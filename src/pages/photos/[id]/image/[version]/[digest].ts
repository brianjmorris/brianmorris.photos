import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import {
  publicationAssetKey,
  publicationHeaders,
  readLivePhotoAsset,
} from '../../../../../catalogue/live-photos.ts';

export const GET: APIRoute = async ({ params, request }) => {
  const headers = publicationHeaders();
  const id = params.id!,
    version = Number(params.version),
    digest = params.digest!;
  try {
    const asset =
      env.CATALOGUE &&
      env.DRAFT_PHOTOS &&
      (await readLivePhotoAsset(env.CATALOGUE, id, version, digest));
    if (!asset) return new Response(null, { status: 404, headers });
    const key = publicationAssetKey(id, asset.asset_version, digest);
    const object =
      request.method === 'HEAD'
        ? await env.DRAFT_PHOTOS!.head(key)
        : await env.DRAFT_PHOTOS!.get(key);
    if (!object || object.size !== asset.bytes)
      return new Response(null, { status: 404, headers });
    return new Response('body' in object ? object.body : null, {
      headers: {
        ...headers,
        'Content-Type': 'image/jpeg',
        'Content-Length': String(asset.bytes),
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return new Response(null, { status: 503, headers });
  }
};

export const HEAD = GET;
