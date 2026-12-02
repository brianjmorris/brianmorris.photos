import { photoHref, type FlowState, type RelatedCollection } from './view.ts';

export function relatedCollectionNavigation(
  viewer: HTMLElement,
  { scope, version }: FlowState,
) {
  const section = viewer.querySelector<HTMLElement>('[data-related]');
  if (!section || !version) return;
  const list = section.querySelector<HTMLElement>('[data-related-list]')!;
  const card = section.querySelector<HTMLTemplateElement>(
    '[data-related-card]',
  )!;
  const thumb = section.querySelector<HTMLTemplateElement>(
    '[data-related-preview]',
  )!;
  let pending: AbortController | undefined;

  return async (photo: string) => {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    section.hidden = true;
    list.replaceChildren();
    const params = new URLSearchParams({ photo, version: String(version) });
    if (scope.kind === 'tags') params.set('omit', scope.ids.join(','));
    try {
      const response = await fetch('/api/public/related?' + params, {
        signal: controller.signal,
      });
      if (!response.ok) return;
      const items = (await response.json()) as RelatedCollection[];
      if (controller.signal.aborted) return;
      for (const item of items) {
        const article = card.content.cloneNode(true) as DocumentFragment;
        const collectionScope = { kind: 'tags', ids: item.tagIds } as const;
        const title = article.querySelector('a')!;
        title.textContent = item.name;
        title.href = photoHref(collectionScope, photo);
        const previews = article.querySelector('ul')!;
        for (const preview of item.previews) {
          const itemTemplate = thumb.content.cloneNode(
            true,
          ) as DocumentFragment;
          const link = itemTemplate.querySelector('a')!;
          link.href = photoHref(collectionScope, preview.id);
          link.setAttribute('aria-label', preview.title + ' in ' + item.name);
          const img = itemTemplate.querySelector('img')!;
          img.width = preview.image.width;
          img.height = preview.image.height;
          img.src = preview.image.src;
          previews.append(itemTemplate);
        }
        if (!previews.childElementCount) previews.remove();
        list.append(article);
      }
      section.hidden = !items.length;
    } catch {
      // Photo navigation stays available when suggestions cannot be loaded.
    } finally {
      if (pending === controller) pending = undefined;
    }
  };
}
