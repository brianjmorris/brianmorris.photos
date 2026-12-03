import { verifyDerivativeJpeg } from './derivative-jpeg.ts';

export const emptyExportMetadata = {
  creators: '',
  credit: '',
  copyrightOwners: '',
  copyrightNotice: '',
  title: '',
  caption: '',
  keywords: '',
  place: '',
  city: '',
  region: '',
  country: '',
  captureDate: '',
};

export type ExportMetadataFields = typeof emptyExportMetadata;

export const defaultExportMetadata: ExportMetadataFields = {
  ...emptyExportMetadata,
  creators: 'Brian Morris',
  credit: 'Brian Morris',
};

const utf8 = new TextEncoder();
const xmpHeader = utf8.encode('http://ns.adobe.com/xap/1.0/\0');

function clean(value: string, limit: number, label: string) {
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (normalized.length > limit)
    throw new Error(`${label} must be ${limit} characters or fewer.`);
  if (
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(
      normalized,
    )
  )
    throw new Error(
      `${label} contains a character JPEG metadata cannot store.`,
    );
  return normalized;
}

function lines(value: string, count: number, limit: number, label: string) {
  const items = [
    ...new Set(
      value
        .split(/\r\n?|\n/)
        .map((line) => clean(line, limit, label))
        .filter(Boolean),
    ),
  ];
  if (items.length > count)
    throw new Error(`${label} supports up to ${count} entries.`);
  return items;
}

const escapeXml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

function property(name: string, value: string) {
  return value ? `<${name}>${escapeXml(value)}</${name}>` : '';
}

function alternative(name: string, value: string) {
  return value
    ? `<${name}><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(value)}</rdf:li></rdf:Alt></${name}>`
    : '';
}

function list(
  name: string,
  container: 'Seq' | 'Bag',
  items: readonly string[],
) {
  return items.length
    ? `<${name}><rdf:${container}>${items.map((item) => property('rdf:li', item)).join('')}</rdf:${container}></${name}>`
    : '';
}

export function createExportMetadata(input: ExportMetadataFields) {
  const metadata = {
    creators: lines(input.creators, 16, 200, 'Creators'),
    credit: clean(input.credit, 1000, 'Credit'),
    copyrightOwners: lines(input.copyrightOwners, 3, 200, 'Copyright owners'),
    copyrightNotice: clean(input.copyrightNotice, 1000, 'Copyright notice'),
    title: clean(input.title, 300, 'Title'),
    caption: clean(input.caption, 10000, 'Caption'),
    keywords: lines(input.keywords, 64, 200, 'Keywords'),
    place: clean(input.place, 200, 'Place'),
    city: clean(input.city, 200, 'City'),
    region: clean(input.region, 200, 'Region'),
    country: clean(input.country, 200, 'Country'),
    captureDate: clean(input.captureDate, 40, 'Capture date'),
  };
  const place = [
    alternative('Iptc4xmpExt:LocationName', metadata.place),
    property('Iptc4xmpExt:City', metadata.city),
    property('Iptc4xmpExt:ProvinceState', metadata.region),
    property('Iptc4xmpExt:CountryName', metadata.country),
  ].join('');
  const owners = metadata.copyrightOwners
    .map(
      (name) =>
        `<rdf:li rdf:parseType="Resource">${property('plus:CopyrightOwnerName', name)}</rdf:li>`,
    )
    .join('');
  const properties = [
    list('dc:creator', 'Seq', metadata.creators),
    property('photoshop:Credit', metadata.credit),
    owners
      ? `<plus:CopyrightOwner><rdf:Seq>${owners}</rdf:Seq></plus:CopyrightOwner>`
      : '',
    alternative('dc:rights', metadata.copyrightNotice),
    alternative('dc:title', metadata.title),
    alternative('dc:description', metadata.caption),
    list('dc:subject', 'Bag', metadata.keywords),
    property('photoshop:DateCreated', metadata.captureDate),
    place
      ? `<Iptc4xmpExt:LocationShown><rdf:Bag><rdf:li rdf:parseType="Resource">${place}</rdf:li></rdf:Bag></Iptc4xmpExt:LocationShown>`
      : '',
  ].join('');
  const format = 'iptc-xmp-v1';
  if (!properties)
    return { recipe: { format, fields: metadata }, segment: null };

  const packet = utf8.encode(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
 xmlns:plus="http://ns.useplus.org/ldf/xmp/1.0/"
 xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/">${properties}</rdf:Description>
</rdf:RDF></x:xmpmeta>`);
  const length = 2 + xmpHeader.length + packet.length;
  if (length > 65535)
    throw new Error(
      'There is too much text for one JPEG metadata packet. Shorten the caption or keywords.',
    );
  const segment = new Uint8Array(2 + length);
  segment.set([0xff, 0xe1, length >> 8, length & 0xff]);
  segment.set(xmpHeader, 4);
  segment.set(packet, 4 + xmpHeader.length);
  return { recipe: { format, fields: metadata }, segment };
}

export async function embedExportMetadata(
  image: Blob,
  segment: Uint8Array<ArrayBuffer>,
) {
  const offset = verifyDerivativeJpeg(
    new Uint8Array(await image.arrayBuffer()),
  );
  return new Blob([image.slice(0, offset), segment, image.slice(offset)], {
    type: 'image/jpeg',
  });
}
