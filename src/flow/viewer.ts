import {
  filmWindow,
  flowHref,
  photoSources,
  stepIndex,
  type FlowPhoto,
} from './view.ts';

interface ViewData {
  tag: string;
  index: number;
  photos: FlowPhoto[];
}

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
  const { tag, photos, index } = JSON.parse(viewer.dataset.flow!) as ViewData;
  const hero = viewer.querySelector<HTMLAnchorElement>('[data-hero]')!;
  const title = viewer.querySelector<HTMLElement>('[data-title]')!;
  const caption = viewer.querySelector<HTMLElement>('[data-caption]')!;
  const place = viewer.querySelector<HTMLElement>('[data-place]')!;
  const tags = viewer.querySelector<HTMLUListElement>('[data-tags]')!;
  const source = viewer.querySelector<HTMLAnchorElement>('[data-source]')!;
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
      const neighbor = stepIndex(photos.length, displayed, direction);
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
      const next = stepIndex(
        photos.length,
        requested,
        Number(link.dataset.step),
      );
      link.href = flowHref(tag, photos[next].id);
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
        link.href = flowHref(tag, item.id);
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
    place.textContent = photo.place;
    source.href = photo.source;
    counter.textContent = `${displayed + 1} / ${photos.length}`;
    tags.replaceChildren(
      ...photo.tags.map(({ id, name }) => {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = flowHref(id, photo.id);
        link.textContent = name;
        if (id === tag) link.setAttribute('aria-current', 'true');
        item.append(link);
        return item;
      }),
    );
    updateFilm(photo);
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
    try {
      await image.decode();
    } catch {
      if (pending !== image) return;
      pending = undefined;
      status.textContent = `Could not load ${photo.title}.`;
      retry.hidden = false;
      return;
    }
    if (pending !== image) return;

    pending = undefined;
    displayed = target;
    renderPhoto(image, photo);
    const url = flowHref(tag, photo.id);
    if (addHistory && url !== location.pathname + location.search)
      history.pushState(null, '', url);
    status.textContent = '';
    announcement.textContent = `${photo.title}. Photograph ${displayed + 1} of ${photos.length}.`;
    schedulePrefetch(direction);
  }

  function step(direction: number) {
    void select(stepIndex(photos.length, requested, direction), direction);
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
    const params = new URLSearchParams(location.search);
    const id = params.get('photo');
    const target = Math.max(
      0,
      photos.findIndex((photo) => photo.id === id),
    );
    void select(target, Math.sign(target - displayed) || 1, false);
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
