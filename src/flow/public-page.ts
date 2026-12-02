import { env } from 'cloudflare:workers';
import type { AstroGlobal } from 'astro';
import { publicationHeaders } from '../catalogue/live-photos.ts';
import { browseId, readPublishedBrowse } from '../discovery/published.ts';
import { readRelatedCollections } from '../discovery/related-collections.ts';
import {
  indexingAllowed,
  noIndex,
  publishedPageMetadata,
  type PageMetadata,
} from '../discovery/page-metadata.ts';
import {
  pageHref,
  photoHref,
  scopePath,
  type FlowState,
  type FlowTag,
  type LiveScope,
  type RelatedCollection,
} from './view.ts';

interface PublicPage {
  state: FlowState;
  name: string;
  notes: string;
  links: FlowTag[];
  metadata: PageMetadata;
  related: RelatedCollection[];
}

export function browseFailure(status: 404 | 503) {
  return new Response(
    status === 404
      ? 'Photographs not found.'
      : 'Photographs are temporarily unavailable.',
    {
      status,
      headers: { ...publicationHeaders(), 'X-Robots-Tag': noIndex },
    },
  );
}

function headersFor(astro: AstroGlobal, headers: Record<string, string>) {
  for (const [name, value] of Object.entries(headers))
    astro.response.headers.set(name, value);
}

export async function publicFlowPage(
  astro: AstroGlobal,
  scope: LiveScope,
  directPhoto?: string,
): Promise<PublicPage | Response> {
  const db = env.CATALOGUE;
  const origin = (astro.site ?? astro.url).origin;
  const indexingEnabled = indexingAllowed(
    astro.url,
    astro.site,
    env.PUBLIC_INDEXING,
  );
  const ordinaryHome = scope.kind === 'all' && directPhoto === undefined;
  const root = scopePath(scope);
  const cursor =
    directPhoto === undefined ? astro.url.searchParams.get('cursor') : null;
  const anchor = directPhoto ?? astro.url.searchParams.get('photo');
  if (
    (anchor !== null && !browseId(anchor)) ||
    (cursor !== null && anchor !== null) ||
    ('id' in scope && !browseId(scope.id))
  )
    return browseFailure(404);
  if (!db || !env.DRAFT_PHOTOS) {
    if (!ordinaryHome) return browseFailure(404);
    const state: FlowState = {
      scope,
      index: 0,
      photos: [],
      boundaries: { previous: null, next: null },
      discovery: {
        origin,
        indexingEnabled,
        namedCollection: false,
        name: 'Photographs',
        notes: '',
      },
    };
    headersFor(astro, { ...publicationHeaders(), 'X-Robots-Tag': noIndex });
    return {
      state,
      name: 'Photographs',
      notes: '',
      links: [],
      metadata: publishedPageMetadata(state, state.index, astro.url)!,
      related: [],
    };
  }

  try {
    const page = await readPublishedBrowse(db, scope, {
      cursor: cursor ?? undefined,
      anchorPhotoId: anchor ?? undefined,
    });
    if (!page.ok) {
      if (page.error.code === 'refresh_required') {
        const from = astro.url.searchParams.get('from');
        const available =
          from && browseId(from)
            ? await readPublishedBrowse(db, scope, { anchorPhotoId: from })
            : null;
        return new Response(null, {
          status: 307,
          headers: {
            ...publicationHeaders(),
            Location: available?.ok && from ? photoHref(scope, from) : root,
          },
        });
      }
      return browseFailure(404);
    }
    const { photos, view, version } = page;
    const last = photos.at(-1);
    const first = photos[0];
    // The order is descending even when seeking towards newer photographs.
    const index = anchor
      ? photos.findIndex(({ id }) => id === anchor)
      : page.opensNewerEdge && last
        ? photos.length - 1
        : 0;
    const state: FlowState = {
      scope,
      photos,
      version,
      index,
      discovery: {
        origin,
        indexingEnabled,
        namedCollection: view.namedCollection,
        name: view.name,
        notes: view.notes.slice(0, 1000),
      },
      boundaries: {
        previous:
          page.previousCursor && first
            ? pageHref(scope, page.previousCursor, first.id)
            : null,
        next:
          page.nextCursor && last
            ? pageHref(scope, page.nextCursor, last.id)
            : null,
      },
    };
    const metadata = publishedPageMetadata(state, index, astro.url)!;
    const focus = photos[index];
    const related = focus
      ? ((await readRelatedCollections(
          db,
          focus.id,
          version,
          scope.kind === 'tags' ? scope.ids : [],
        ).catch(() => null)) ?? [])
      : [];
    const contents = {
      state,
      name: view.name,
      notes: view.notes,
      links: view.links ?? [],
      metadata,
      related,
    };
    const headers = {
      ...publicationHeaders(),
      'X-Robots-Tag': metadata.robots,
      'X-Catalogue-Version': String(version),
    };
    if (directPhoto || !photos.length) {
      // Preserve the immediate-revocation behavior of canonical photo URLs.
      headersFor(astro, headers);
    } else {
      const bytes = new TextEncoder().encode(JSON.stringify(contents));
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const tag = Array.from(new Uint8Array(digest), (value) =>
        value.toString(16).padStart(2, '0'),
      ).join('');
      const etag = `W/"flow-3-${version}-${tag}"`;
      const cachedHeaders = {
        ...headers,
        'Cache-Control': 'public, no-cache, must-revalidate',
        ETag: etag,
      };
      const match = astro.request.headers
        .get('If-None-Match')
        ?.split(',')
        .some(
          (value) =>
            value.trim() === '*' ||
            value.trim().replace(/^W\//, '') === etag.slice(2),
        );
      if (match)
        return new Response(null, { status: 304, headers: cachedHeaders });
      headersFor(astro, cachedHeaders);
    }
    return contents;
  } catch {
    return browseFailure(503);
  }
}
