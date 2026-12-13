import {
  jsonLdText,
  publishedPageMetadata,
} from '../discovery/page-metadata.ts';
import { relatedCollectionNavigation } from './related.ts';
import {
  filmWindow,
  flowStep,
  flowStepHref,
  isSelectedTag,
  photoFromUrl,
  photoGraphHref,
  photoHref,
  photoSources,
  tagScope,
  type FlowPhoto,
  type FlowState,
} from './view.ts';

function modifiedClick(event: MouseEvent) {
  return (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

function loadImage(
  photo: FlowPhoto,
  priority: 'low' | 'auto' | 'high',
  sizes?: string,
) {
  const source = photoSources(photo);
  const image = new Image(source.width, source.height);
  image.alt = photo.alt;
  image.draggable = false;
  image.decoding = 'async';
  image.fetchPriority = priority;
  image.sizes = sizes ?? source.sizes;
  image.srcset = source.srcset;
  image.src = source.src;
  return image;
}

function releaseImage(image: HTMLImageElement) {
  image.removeAttribute('src');
  image.removeAttribute('srcset');
}

export function initializeFlow(viewer: HTMLElement) {
  const state = JSON.parse(viewer.dataset.flow!) as FlowState;
  const updateRelated = relatedCollectionNavigation(viewer, state);
  const { scope, photos, index, version } = state;
  const hero = viewer.querySelector<HTMLAnchorElement>('[data-hero]')!;
  const title = viewer.querySelector<HTMLElement>('[data-title]')!;
  const caption = viewer.querySelector<HTMLElement>('[data-caption]')!;
  const place = viewer.querySelector<HTMLElement>('[data-place]')!;
  const tags = viewer.querySelector<HTMLUListElement>('[data-tags]')!;
  const miniGraph =
    viewer.querySelector<HTMLAnchorElement>('[data-mini-graph]');
  const spokes = miniGraph?.querySelectorAll('[data-graph-spoke]');
  const collectionTags = viewer.querySelectorAll<HTMLAnchorElement>(
    '[data-collection-tag]',
  );
  const source = viewer.querySelector<HTMLAnchorElement>('[data-source]');
  const rights = viewer.querySelector<HTMLElement>('[data-rights]');
  const film = viewer.querySelector<HTMLUListElement>('[data-film]')!;
  const counter = viewer.querySelector<HTMLElement>('[data-counter]')!;
  const status = viewer.querySelector<HTMLElement>('[data-status]')!;
  const retry = viewer.querySelector<HTMLButtonElement>('[data-retry]')!;
  const dialog = viewer.querySelector<HTMLDialogElement>('[data-dialog]')!;
  const dialogImage = viewer.querySelector<HTMLElement>('[data-dialog-image]')!;
  const dialogTitle = viewer.querySelector<HTMLElement>('[data-dialog-title]')!;
  const steps = Array.from(
    viewer.querySelectorAll<HTMLAnchorElement>('[data-step]'),
  );
  const initialImage = hero.querySelector('img')!;

  let displayed = index;
  let requested = index;
  let addHistory = true;
  let pending: HTMLImageElement | undefined;
  let prefetch: { index: number; image: HTMLImageElement } | undefined;
  let prefetchTimer: number | undefined;
  let filmStart = filmWindow(photos.length, index).start;
  let checkingVersion: Promise<boolean> | undefined;

  function releaseChanged(): Promise<boolean> {
    if (!version) return Promise.resolve(false);
    checkingVersion ??= fetch('/api/public/version', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return false;
        const current = (await response.json()) as { version: number };
        return current.version !== version;
      })
      .catch(() => false)
      .finally(() => {
        checkingVersion = undefined;
      });
    return checkingVersion;
  }

  function canPrefetch() {
    const connection = (
      navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string };
      }
    ).connection;
    return (
      navigator.onLine &&
      document.visibilityState === 'visible' &&
      !connection?.saveData &&
      !['2g', 'slow-2g', '3g'].includes(connection?.effectiveType ?? '') &&
      !matchMedia('(prefers-reduced-data: reduce)').matches
    );
  }

  function schedulePrefetch(direction: number) {
    clearTimeout(prefetchTimer);
    if (photos.length < 2) return;
    prefetchTimer = window.setTimeout(() => {
      if (pending || displayed !== requested || !canPrefetch()) return;
      const step = flowStep(state, displayed, direction);
      if (!step || !('index' in step)) return;
      const neighbor = step.index;
      if (prefetch?.index === neighbor) return;
      if (prefetch) releaseImage(prefetch.image);
      const image = loadImage(photos[neighbor], 'low');
      prefetch = { index: neighbor, image };
      image.addEventListener(
        'error',
        () => {
          if (prefetch?.image === image) prefetch = undefined;
        },
        { once: true },
      );
    }, 750);
  }

  function updateSteps() {
    for (const link of steps) {
      const href = flowStepHref(state, requested, Number(link.dataset.step));
      if (href) {
        link.href = href;
        link.removeAttribute('aria-disabled');
      } else {
        link.removeAttribute('href');
        link.setAttribute('aria-disabled', 'true');
      }
    }
  }

  function updateFilm(photo: FlowPhoto) {
    const { start, end } = filmWindow(photos.length, displayed);
    if (start !== filmStart) {
      const focused = film.contains(document.activeElement)
        ? (document.activeElement as HTMLAnchorElement)
        : null;
      const previousLinks = Array.from(
        film.querySelectorAll<HTMLAnchorElement>('[data-photo]'),
      );
      const items = photos.slice(start, end).map((item) => {
        const reused = previousLinks.find(
          (link) => link.dataset.photo === item.id,
        );
        if (reused) return reused.parentElement!;
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = photoHref(scope, item.id);
        link.dataset.photo = item.id;
        link.setAttribute('aria-label', item.title);
        const thumb = new Image(item.thumbnail.width, item.thumbnail.height);
        thumb.alt = '';
        thumb.loading = 'lazy';
        thumb.decoding = 'async';
        thumb.src = item.thumbnail.src;
        link.append(thumb);
        row.append(link);
        return row;
      });
      film.replaceChildren(...items);
      if (focused) {
        const active = film.contains(focused)
          ? focused
          : film.querySelector<HTMLAnchorElement>(`[data-photo="${photo.id}"]`);
        active?.focus({ preventScroll: true });
      }
      filmStart = start;
    }
    for (const link of film.querySelectorAll<HTMLAnchorElement>(
      '[data-photo]',
    )) {
      if (link.dataset.photo === photo.id) {
        link.setAttribute('aria-current', 'true');
        // Adjust the strip without moving the page when a thumbnail is below the fold.
        const left =
          link.offsetLeft - (film.clientWidth - link.offsetWidth) / 2;
        film.scrollTo({ left });
      } else {
        link.removeAttribute('aria-current');
      }
    }
  }

  function renderPhoto(image: HTMLImageElement, photo: FlowPhoto) {
    hero.querySelector('img')!.replaceWith(image);
    hero.href = photo.images.at(-1)!.src;
    title.textContent = photo.title;
    caption.textContent = photo.caption;
    caption.hidden = !photo.caption;
    place.hidden = !photo.place;
    if (scope.kind === 'sample') {
      place.textContent = photo.place;
      if (source && photo.source) source.href = photo.source;
    } else {
      place.replaceChildren();
      photo.places?.forEach(({ id, name }, index) => {
        if (index) place.append(', ');
        const link = document.createElement('a');
        link.href = photoHref({ kind: 'place', id }, photo.id);
        link.textContent = name;
        place.append(link);
      });
      rights!.textContent = [photo.credit, photo.copyright]
        .filter(Boolean)
        .join(' · ');
    }
    counter.textContent = `${displayed + 1} / ${photos.length}`;
    tags.hidden = !photo.tags.length;
    tags.replaceChildren(
      ...photo.tags.map(({ id, name }) => {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = photoHref(tagScope(scope, id), photo.id);
        link.textContent = name;
        if (isSelectedTag(scope, id)) link.setAttribute('aria-current', 'true');
        item.append(link);
        return item;
      }),
    );
    if (miniGraph && spokes) {
      miniGraph.hidden = !photo.tags.length;
      miniGraph.href = photoGraphHref(scope, photo.tags);
      spokes.forEach((spoke, index) => {
        spoke.setAttribute(
          'display',
          index < photo.tags.length ? 'inline' : 'none',
        );
      });
    }
    for (const link of collectionTags) {
      link.href = photoHref(
        tagScope(scope, link.dataset.collectionTag!),
        photo.id,
      );
    }
    updateFilm(photo);
  }

  function syncPublicHead() {
    const metadata = publishedPageMetadata(
      state,
      displayed,
      new URL(location.href),
    );
    if (!metadata) return;
    document.title = metadata.title;
    document.querySelector<HTMLLinkElement>('[rel="canonical"]')!.href =
      metadata.canonical;
    document.querySelector<HTMLMetaElement>(
      'meta[name="description"]',
    )!.content = metadata.description;
    document.querySelector<HTMLMetaElement>('meta[name="robots"]')!.content =
      metadata.robots;
    document.querySelector('#public-json-ld')!.textContent = jsonLdText(
      metadata.structured,
    );
  }

  async function select(
    target: number,
    direction: number,
    recordHistory = true,
  ) {
    addHistory = recordHistory;
    if (pending && requested === target) return;
    if (pending) releaseImage(pending);
    pending = undefined;
    clearTimeout(prefetchTimer);
    requested = target;
    retry.hidden = true;
    updateSteps();

    if (target === displayed && hero.querySelector('img')!.naturalWidth) {
      status.textContent = '';
      schedulePrefetch(direction);
      syncPublicHead();
      if (!recordHistory && (await releaseChanged()) && requested === target)
        location.reload();
      return;
    }

    const photo = photos[target];
    status.textContent = `Loading ${photo.title}…`;
    const image =
      prefetch?.index === target ? prefetch.image : loadImage(photo, 'high');
    image.fetchPriority = 'high';
    if (prefetch && prefetch.image !== image) releaseImage(prefetch.image);
    prefetch = undefined;
    pending = image;
    const url = photoHref(scope, photo.id);
    const [ready, stale] = await Promise.all([
      image.decode().then(
        () => true,
        () => false,
      ),
      releaseChanged(),
    ]);
    if (pending !== image) return;
    if (stale) {
      // Rebuild the current window around the photograph already on screen.
      // On back/forward the address bar already contains the restored anchor.
      if (addHistory) location.replace(photoHref(scope, photos[displayed].id));
      else location.reload();
      return;
    }
    pending = undefined;
    if (!ready) {
      status.textContent = `Could not load ${photo.title}.`;
      retry.hidden = false;
      return;
    }
    displayed = target;
    renderPhoto(image, photo);
    void updateRelated?.(photo.id);
    if (addHistory && url !== location.pathname + location.search)
      history.pushState(null, '', url);
    syncPublicHead();
    status.textContent = '';
    announcement.textContent = counter.hidden
      ? photo.title
      : `${photo.title}. Photograph ${displayed + 1} of ${photos.length}.`;
    schedulePrefetch(direction);
  }

  function step(direction: number) {
    const target = flowStep(state, requested, direction);
    if (!target) return;
    if ('href' in target) location.assign(target.href);
    else void select(target.index, direction);
  }

  const announcement = document.createElement('p');
  announcement.className = 'flow-announcement';
  announcement.setAttribute('role', 'status');
  status.after(announcement);

  if (initialImage.complete) {
    if (initialImage.naturalWidth) schedulePrefetch(1);
    else showInitialFailure();
  } else {
    initialImage.addEventListener('load', () => schedulePrefetch(1), {
      once: true,
    });
    initialImage.addEventListener('error', showInitialFailure, { once: true });
  }

  function showInitialFailure() {
    if (requested !== index || pending || !initialImage.isConnected) return;
    status.textContent = `Could not load ${photos[index].title}.`;
    retry.hidden = false;
  }

  updateFilm(photos[index]);
  for (const link of steps) {
    link.addEventListener('click', (event) => {
      if (modifiedClick(event)) return;
      event.preventDefault();
      step(Number(link.dataset.step));
    });
  }
  film.addEventListener('click', (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      '[data-photo]',
    );
    if (!link || modifiedClick(event)) return;
    event.preventDefault();
    const target = photos.findIndex(({ id }) => id === link.dataset.photo);
    void select(target, Math.sign(target - displayed) || 1);
  });
  retry.addEventListener('click', () => {
    // The next attempt hides the retry button while it loads.
    hero.focus({ preventScroll: true });
    void select(requested, Math.sign(requested - displayed) || 1, addHistory);
  });
  window.addEventListener('popstate', () => {
    if (dialog.open) dialog.close();
    const id = photoFromUrl(scope, new URL(location.href));
    const found = photos.findIndex((photo) => photo.id === id);
    const target = found < 0 ? index : found;
    void select(target, Math.sign(target - displayed) || 1, false);
  });
  window.addEventListener('pageshow', async (event) => {
    if (event.persisted && (await releaseChanged())) location.reload();
  });
  viewer.addEventListener('keydown', (event) => {
    if (
      dialog.open ||
      event.altKey ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    if (
      !(event.target instanceof Element) ||
      !event.target.closest('[data-hero], [data-step], [data-film]')
    )
      return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    step(event.key === 'ArrowRight' ? 1 : -1);
  });

  let pointer: { id: number; x: number; y: number } | undefined;
  let suppressClick = 0;
  hero.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  hero.addEventListener('pointercancel', () => {
    pointer = undefined;
  });
  hero.addEventListener('pointerup', (event) => {
    if (pointer?.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    pointer = undefined;
    if (Math.abs(dx) < 45 || Math.abs(dx) <= Math.abs(dy) * 1.25) return;
    suppressClick = performance.now() + 450;
    step(dx < 0 ? 1 : -1);
  });
  hero.setAttribute('aria-haspopup', 'dialog');
  hero.addEventListener('click', (event) => {
    if (modifiedClick(event)) return;
    event.preventDefault();
    if (event.detail && performance.now() < suppressClick) return;
    const photo = photos[displayed];
    const full = photo.images.at(-1)!;
    const ratio = full.width / full.height;
    dialogTitle.textContent = photo.title;
    dialogImage.replaceChildren(
      loadImage(photo, 'high', `min(94vw, 77.5rem, calc(84svh * ${ratio}))`),
    );
    dialog.showModal();
  });
  dialog.addEventListener('close', () => {
    const enlarged = dialogImage.querySelector('img');
    if (enlarged) releaseImage(enlarged);
    dialogImage.replaceChildren();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
}
