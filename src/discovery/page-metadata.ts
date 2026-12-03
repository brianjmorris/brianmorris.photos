import {
  photoFromUrl,
  photoHref,
  scopePath,
  type FlowPhoto,
  type FlowState,
} from '../flow/view.ts';

export const siteName = 'Brian Morris Photography';
export const siteAuthor = 'Brian Morris';
const siteDescription = 'Photography by Brian Morris.';
export const noIndex = 'noindex, nofollow';

export function indexingAllowed(
  url: URL,
  site: URL | undefined,
  flag: string | undefined,
) {
  return (
    flag === 'enabled' &&
    site?.protocol === 'https:' &&
    url.origin === site.origin
  );
}

function compact(text: string, max: number) {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  return chars.length <= max
    ? chars.join('')
    : chars
        .slice(0, max - 1)
        .join('')
        .trimEnd() + '…';
}

export function jsonLdText(value: object) {
  // An editorial title may contain a literal closing script tag.
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function imageObject(origin: string, photo: FlowPhoto) {
  const page = new URL(photoHref({ kind: 'all' }, photo.id), origin).href;
  const image = photo.images.at(-1)!;
  const party = (name: string) =>
    name === siteAuthor ? { '@id': origin + '/#brian-morris' } : { name };
  return {
    '@type': 'ImageObject',
    '@id': page + '#image',
    contentUrl: new URL(image.src, origin).href,
    url: page,
    name: photo.title,
    encodingFormat: 'image/jpeg',
    width: image.width,
    height: image.height,
    thumbnailUrl: new URL(photo.thumbnail.src, origin).href,
    ...(photo.caption && { caption: photo.caption }),
    ...(photo.credit && { creditText: photo.credit }),
    ...(photo.copyright && { copyrightNotice: photo.copyright }),
    ...(photo.creators?.length && { creator: photo.creators.map(party) }),
    ...(photo.copyrightOwners?.length && {
      copyrightHolder: photo.copyrightOwners.map(party),
    }),
    ...(photo.place && {
      contentLocation: { '@type': 'Place', name: photo.place },
    }),
  };
}

export interface PageMetadata {
  title: string;
  canonical: string;
  robots: string;
  description: string;
  structured: object;
}

export function publishedPageMetadata(
  state: FlowState,
  index: number,
  request: URL,
): PageMetadata | null {
  const context = state.discovery;
  if (!context) return null;
  const { scope, photos } = state;
  const { origin, name, notes } = context;
  const photo = photos[index];
  const isPhoto =
    scope.kind === 'all' &&
    !!photo &&
    Boolean(photoFromUrl(scope, request) ?? request.searchParams.get('photo'));
  const isHome = scope.kind === 'all' && !isPhoto;
  const canonical = new URL(
    isPhoto ? photoHref(scope, photo.id) : scopePath(scope),
    origin,
  ).href;
  const canonicalUrl = new URL(canonical);
  const title = isHome
    ? siteName
    : `${isPhoto ? photo.title : name} · ${siteName}`;
  const description = compact(
    isPhoto
      ? photo.caption ||
          (photo.title !== 'Photograph' ? photo.title : siteDescription)
      : isHome
        ? siteDescription
        : notes || `Photographs in ${name}.`,
    220,
  );
  const indexable =
    !!photo &&
    context.indexingEnabled &&
    (scope.kind !== 'tags' || context.namedCollection) &&
    request.pathname === canonicalUrl.pathname &&
    request.search === canonicalUrl.search;
  const person = {
    '@type': 'Person',
    '@id': origin + '/#brian-morris',
    name: siteAuthor,
  };
  const website = {
    '@type': 'WebSite',
    '@id': origin + '/#website',
    url: origin + '/',
    name: siteName,
    inLanguage: 'en',
    publisher: { '@id': person['@id'] },
  };
  const page = isPhoto
    ? {
        '@type': 'WebPage',
        '@id': canonical + '#page',
        url: canonical,
        name: title,
        description,
        isPartOf: { '@id': website['@id'] },
        mainEntity: imageObject(origin, photo),
      }
    : {
        '@type': isHome ? 'WebPage' : 'CollectionPage',
        '@id': canonical + '#page',
        url: canonical,
        name: title,
        description,
        isPartOf: { '@id': website['@id'] },
        ...(photos.length && {
          mainEntity: {
            '@type': 'ItemList',
            itemListElement: photos.map(({ id, title }, position) => ({
              '@type': 'ListItem',
              position: position + 1,
              name: title,
              url: new URL(photoHref({ kind: 'all' }, id), origin).href,
            })),
          },
        }),
      };
  return {
    title,
    canonical,
    description,
    robots: indexable ? 'index, follow, max-image-preview:large' : noIndex,
    structured: {
      '@context': 'https://schema.org',
      '@graph': [website, person, page],
    },
  };
}
