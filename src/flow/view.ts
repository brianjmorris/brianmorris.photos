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
  source: string;
  tags: FlowTag[];
  images: FlowImage[];
  thumbnail: FlowImage;
}

export function flowHref(tag: string, photo: string) {
  return '/flow?' + new URLSearchParams({ tag, photo });
}

export function photoSources(photo: FlowPhoto) {
  const largest = photo.images.at(-1)!;
  const ratio = largest.width / largest.height;
  return {
    ...largest,
    src: photo.images[0].src,
    srcset: photo.images.map(({ src, width }) => `${src} ${width}w`).join(', '),
    sizes: `(max-width: 42rem) min(calc(100vw - 2rem), calc(clamp(15rem, min(49svh, (100vw - 2rem) * 0.82), 31rem) * ${ratio})), min(calc(100vw - 5rem), 77.5rem, calc(clamp(16rem, 66svh, 44rem) * ${ratio}))`,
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
