export interface FlowTag {
  id: string;
  name: string;
}

export interface FlowImage {
  src: string;
  width: number;
  height: number;
}

export interface FlowPhoto {
  id: string;
  title: string;
  caption: string;
  alt: string;
  place: string;
  source?: string;
  credit?: string;
  copyright?: string;
  copyrightOwners?: string[];
  creators?: string[];
  places?: FlowTag[];
  tags: FlowTag[];
  images: FlowImage[];
  thumbnail: FlowImage;
}

export interface RelatedCollection {
  name: string;
  tagIds: string[];
  previews: { id: string; title: string; image: FlowImage }[];
  alternatives?: { name: string; tagIds: string[] }[];
}

export type LiveScope =
  | { kind: 'all' }
  | { kind: 'tag'; id: string }
  | { kind: 'place'; id: string }
  | { kind: 'tags'; ids: string[] };

export type FlowScope = LiveScope | { kind: 'sample'; id: string };

export interface FlowBoundaries {
  previous: string | null;
  next: string | null;
}

export interface FlowState {
  scope: FlowScope;
  index: number;
  photos: FlowPhoto[];
  version?: number;
  boundaries: FlowBoundaries;
  discovery?: {
    origin: string;
    indexingEnabled: boolean;
    namedCollection: boolean;
    name: string;
    notes: string;
  };
}

export function scopePath(scope: FlowScope) {
  switch (scope.kind) {
    case 'all':
      return '/';
    case 'tag':
      return `/tags/${scope.id}`;
    case 'place':
      return `/places/${scope.id}`;
    case 'tags':
      return '/explore?' + new URLSearchParams({ tags: scope.ids.join(',') });
    case 'sample':
      return '/flow';
  }
}

export function flowHref(tag: string, photo: string) {
  return '/flow?' + new URLSearchParams({ tag, photo });
}

function withParams(path: string, values: Record<string, string>) {
  const [pathname, query] = path.split('?');
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(values)) params.set(key, value);
  return pathname + '?' + params;
}

export function photoHref(scope: FlowScope, photo: string) {
  if (scope.kind === 'sample') return flowHref(scope.id, photo);
  if (scope.kind === 'all') return `/photos/${photo}`;
  return withParams(scopePath(scope), { photo });
}

export function pageHref(scope: LiveScope, cursor: string, from: string) {
  return withParams(scopePath(scope), { cursor, from });
}

export function photoFromUrl(scope: FlowScope, url: URL) {
  return scope.kind === 'all'
    ? (url.pathname.match(/^\/photos\/([A-Za-z0-9_-]+)\/?$/)?.[1] ?? null)
    : url.searchParams.get('photo');
}

export function tagScope(scope: FlowScope, id: string): FlowScope {
  return { kind: scope.kind === 'sample' ? 'sample' : 'tag', id };
}

export function isSelectedTag(scope: FlowScope, id: string) {
  if (scope.kind === 'tags') return scope.ids.includes(id);
  return (scope.kind === 'tag' || scope.kind === 'sample') && scope.id === id;
}

export function photoGraphHref(scope: FlowScope, tags: FlowTag[]) {
  const tag = tags.find(({ id }) => isSelectedTag(scope, id)) ?? tags[0];
  return tag
    ? withParams('/explore/graph', { focus: `tag:${tag.id}` })
    : '/explore/graph';
}

export function flowStep(
  state: FlowState,
  index: number,
  direction: number,
): { index: number } | { href: string } | null {
  if (state.scope.kind === 'sample')
    return { index: stepIndex(state.photos.length, index, direction) };
  const next = index + direction;
  if (next >= 0 && next < state.photos.length) return { index: next };
  const href =
    direction < 0 ? state.boundaries.previous : state.boundaries.next;
  return href ? { href } : null;
}

export function flowStepHref(
  state: FlowState,
  index: number,
  direction: number,
) {
  const step = flowStep(state, index, direction);
  return (
    step &&
    ('index' in step
      ? photoHref(state.scope, state.photos[step.index].id)
      : step.href)
  );
}

export function photoSources(photo: FlowPhoto) {
  const largest = photo.images.at(-1)!;
  const ratio = largest.width / largest.height;
  return {
    ...largest,
    src: photo.images[0].src,
    srcset: photo.images.map(({ src, width }) => `${src} ${width}w`).join(', '),
    sizes: `(max-width: 42rem) min(calc(100vw - 2rem), calc(clamp(15rem, min(49svh, (100vw - 2rem) * 0.82), 31rem) * ${ratio})), min(calc(100vw - 2 * clamp(1rem, 3vw, 4rem)), calc(clamp(16rem, 70svh, 64rem) * ${ratio}))`,
  };
}

export function stepIndex(length: number, current: number, direction: number) {
  return (current + direction + length) % length;
}

export function filmWindow(length: number, index: number) {
  const size = 7;
  const start = Math.max(
    0,
    Math.min(index - Math.floor(size / 2), length - size),
  );
  return { start, end: Math.min(start + size, length) };
}
