import type { FlowPhoto } from './view.ts';

const tags = {
  'nordic-2026': {
    name: 'Nordic 2026',
    notes:
      'Harbours, steep horizons, and the quiet between places. A journey north, told in small moments.',
  },
  boats: {
    name: 'Boats',
    notes: 'Between leaving and coming home, there is the water.',
  },
  mountains: { name: 'Mountains', notes: 'Where the earth meets the weather.' },
  'quiet-places': {
    name: 'Quiet places',
    notes: 'Small buildings. Still water. A little longer to look.',
  },
};

type TagId = keyof typeof tags;

interface Sample {
  id: string;
  title: string;
  place: string;
  caption: string;
  alt: string;
  source: string;
  tags: TagId[];
  heights: [number, number, number, number];
}

// Public Unsplash samples from the Flow prototype. The WebP files are
// prepared fixtures, with full-frame hero variants and cropped thumbnails.
const samples: Sample[] = [
  {
    id: 'fjord',
    title: 'The long way north',
    place: 'Western fjords',
    caption: 'The mountains meet their reflections in the blue fjord.',
    alt: 'Steep mountains and white clouds reflected in a still blue fjord.',
    source: 'a-large-body-of-water-surrounded-by-mountains-ur1CldF6mNw',
    tags: ['mountains'],
    heights: [320, 640, 854, 1067],
  },
  {
    id: 'harbour',
    title: 'Harbour, before the day',
    place: 'Bergen',
    caption: 'Boats settle against the old timber waterfront.',
    alt: 'A row of red and ochre waterfront houses across a wide harbour.',
    source: 'a-body-of-water-with-a-bunch-of-boats-in-it-l-XeCold7E4',
    tags: ['boats'],
    heights: [720, 1440, 1920, 2400],
  },
  {
    id: 'waterfront',
    title: 'Along the waterfront',
    place: 'Bergen',
    caption: 'Bright wooden buildings line the harbour behind the masts.',
    alt: 'Colourful wooden buildings and sailboats across Bergen harbour.',
    source: 'iK1SPKOd0AI',
    tags: ['boats'],
    heights: [320, 640, 854, 1067],
  },
  {
    id: 'cabin',
    title: 'A small red interruption',
    place: 'Grøtfjord',
    caption: 'A red cabin beneath a mountain and a sky of moving clouds.',
    alt: 'A red cabin on brown moorland below dark clouds and snowy mountains.',
    source: 'a-red-house-with-a-mountain-in-the-background-N9U7T3eDx8w',
    tags: ['mountains', 'quiet-places'],
    heights: [720, 1440, 1920, 2400],
  },
  {
    id: 'tide',
    title: 'Waiting for the tide',
    place: 'Bergen',
    caption: 'Boats wait on soft water beneath an overcast sky.',
    alt: 'Moored sailboats on a grey harbour with clouds low over the hills.',
    source: 'body-of-water-and-ships-MefSxQTZL8I',
    tags: ['boats'],
    heights: [360, 720, 960, 1200],
  },
  {
    id: 'lofoten',
    title: 'At the edge of the water',
    place: 'Lofoten',
    caption: 'A house on the rocks looks out towards the snowy peaks.',
    alt: 'A red wooden house above a rocky shore opposite a snow-covered mountain.',
    source:
      'red-and-white-wooden-house-near-body-of-water-and-snow-covered-mountain-during-daytime-yQoAlbuxb48',
    tags: ['mountains', 'quiet-places'],
    heights: [600, 1200, 1600, 2000],
  },
  {
    id: 'stillness',
    title: 'Room for stillness',
    place: 'Lofoten',
    caption: 'Red houses gather beneath the snowline.',
    alt: 'Red timber houses at the foot of a mountain dusted with snow.',
    source: 'a-row-of-red-houses-with-a-mountain-in-the-background-Yoz5EEuSmaM',
    tags: ['mountains', 'quiet-places'],
    heights: [720, 1440, 1920, 2400],
  },
  {
    id: 'road',
    title: 'Where the road follows water',
    place: 'Western fjords',
    caption: 'The road traces the water through the mountains.',
    alt: 'A narrow road curling along a blue fjord between green mountains.',
    source: 'a-large-body-of-water-surrounded-by-mountains-_kjJcigg4Yg',
    tags: ['mountains'],
    heights: [320, 640, 854, 1067],
  },
];

const widths = [480, 960, 1280, 1600];
const photos: FlowPhoto[] = samples.map(
  ({ id, source, tags: sampleTags, heights, ...photo }) => ({
    ...photo,
    id,
    source: 'https://unsplash.com/photos/' + source,
    tags: (['nordic-2026', ...sampleTags] as TagId[]).map((tag) => ({
      id: tag,
      name: tags[tag].name,
    })),
    images: widths.map((width, index) => ({
      src: `/flow-samples/${id}-${width}.webp`,
      width,
      height: heights[index],
    })),
    thumbnail: {
      src: `/flow-samples/${id}-thumb.webp`,
      width: 176,
      height: 128,
    },
  }),
);

export function sampleView(tag: string | null, photo: string | null) {
  const id = tag && Object.hasOwn(tags, tag) ? (tag as TagId) : 'nordic-2026';
  const viewPhotos = photos.filter((item) =>
    item.tags.some((itemTag) => itemTag.id === id),
  );
  return {
    tag: { id, ...tags[id] },
    photos: viewPhotos,
    index: Math.max(
      0,
      viewPhotos.findIndex((item) => item.id === photo),
    ),
  };
}
