import { INPUT_LIMITS } from './jpeg-input.ts';
import { qualifiedColourProfile } from './import-colour.ts';

type Box = { type: string; start: number; end: number };
const ascii = new TextDecoder();
const stillBrands = new Set(['heic', 'heix']);
export const heicMime = 'image/heic';
const heifMime = 'image/heif';

export function isHeicType(type: string | null) {
  return type === heicMime || type === heifMime;
}

export function isHeicFile(file: File) {
  return isHeicType(file.type) || /\.hei[cf]$/i.test(file.name);
}

export async function inspectQualifiedHeic(image: Blob) {
  const frame = await inspectSdrHeic(image);
  const profile = await qualifiedColourProfile(frame.icc);
  if (profile.colorSpace !== 'display-p3')
    invalid(
      'This HEIC colour profile has not been qualified for faithful JPEG export.',
    );
  return { ...frame, ...profile };
}

function invalid(
  message = 'The HEIC image metadata could not be verified.',
): never {
  throw new Error(message);
}

function fourCc(view: DataView, offset: number) {
  return String.fromCharCode(
    ...new Uint8Array(view.buffer, view.byteOffset + offset, 4),
  );
}

function* boxes(view: DataView, start: number, end: number): Generator<Box> {
  while (start < end) {
    if (end - start < 8) invalid();
    let size = view.getUint32(start);
    const type = fourCc(view, start + 4);
    let header = 8;
    if (size === 1) {
      if (end - start < 16) invalid();
      size = Number(view.getBigUint64(start + 8));
      header = 16;
    }
    if (size < header || size > end - start) invalid();
    yield { type, start: start + header, end: start + size };
    start += size;
  }
}

function one(list: Box[], type: string) {
  const matches = list.filter((box) => box.type === type);
  if (matches.length !== 1) invalid();
  return matches[0];
}

function primaryProperties(
  view: DataView,
  table: Box,
  primary: number,
  properties: Box[],
) {
  if (table.end - table.start < 8) invalid();
  const version = view.getUint8(table.start);
  const flags = view.getUint32(table.start) & 0xffffff;
  if (version > 1 || flags > 1) invalid();
  const entries = view.getUint32(table.start + 4);
  const idBytes = version ? 4 : 2;
  const indexBytes = flags ? 2 : 1;
  const mask = flags ? 0x7fff : 0x7f;
  let cursor = table.start + 8;
  let selected: Box[] | undefined;
  for (let entry = 0; entry < entries; entry++) {
    if (cursor + idBytes + 1 > table.end) invalid();
    const id = version ? view.getUint32(cursor) : view.getUint16(cursor);
    cursor += idBytes;
    const count = view.getUint8(cursor++);
    if (cursor + count * indexBytes > table.end) invalid();
    if (id === primary) {
      if (selected) invalid();
      selected = [];
      for (let i = 0; i < count; i++) {
        const offset = cursor + i * indexBytes;
        const index =
          (flags ? view.getUint16(offset) : view.getUint8(offset)) & mask;
        if (index > properties.length) invalid();
        if (index) selected.push(properties[index - 1]);
      }
    }
    cursor += count * indexBytes;
  }
  if (cursor !== table.end || !selected) invalid();
  return selected;
}

/** Read only the bounded metadata needed before decoding an SDR HEIC still. */
export async function inspectSdrHeic(image: Blob) {
  if (image.size < 16 || image.size > INPUT_LIMITS.bytes)
    invalid('Choose a HEIC within the 40 MiB input limit.');
  const bytes = await image.slice(0, INPUT_LIMITS.headerBytes).arrayBuffer();
  const view = new DataView(bytes);
  let still = false;
  let meta: Box | undefined;
  for (const box of boxes(view, 0, view.byteLength)) {
    if (box.type === 'ftyp') {
      if (box.end - box.start < 8 || (box.end - box.start) % 4) invalid();
      still = stillBrands.has(fourCc(view, box.start));
      for (let i = box.start + 8; i < box.end; i += 4)
        still ||= stillBrands.has(fourCc(view, i));
      if (!still) invalid('Choose a supported HEIC still photograph.');
    }
    if (box.type === 'meta') {
      meta = box;
      break;
    }
  }
  if (
    !still ||
    !meta ||
    meta.end - meta.start < 4 ||
    view.getUint32(meta.start) !== 0
  )
    invalid();
  const items = [...boxes(view, meta.start + 4, meta.end)];
  const primary = one(items, 'pitm');
  if (primary.end - primary.start < 6) invalid();
  const version = view.getUint8(primary.start);
  if (version > 1 || primary.end - primary.start !== (version ? 8 : 6))
    invalid();
  const primaryId = version
    ? view.getUint32(primary.start + 4)
    : view.getUint16(primary.start + 4);
  const iprp = one(items, 'iprp');
  const tables = [...boxes(view, iprp.start, iprp.end)];
  const container = one(tables, 'ipco');
  const properties = [...boxes(view, container.start, container.end)];
  for (const property of properties) {
    if (property.type !== 'auxC') continue;
    const name = ascii
      .decode(bytes.slice(property.start + 4, property.end))
      .split('\0')[0];
    if (/hdr|gain.?map/i.test(name))
      invalid(
        'This HEIC contains HDR data. An HDR-preserving JPEG export is unavailable.',
      );
  }
  const selected = primaryProperties(
    view,
    one(tables, 'ipma'),
    primaryId,
    properties,
  );
  const dimensions = one(selected, 'ispe');
  const precision = one(selected, 'pixi');
  if (dimensions.end - dimensions.start !== 12) invalid();
  const width = view.getUint32(dimensions.start + 4);
  const height = view.getUint32(dimensions.start + 8);
  if (
    !width ||
    !height ||
    Math.max(width, height) > INPUT_LIMITS.side ||
    width * height > INPUT_LIMITS.pixels
  )
    invalid('The HEIC image exceeds the supported dimensions.');
  if (
    precision.end - precision.start !== 8 ||
    view.getUint32(precision.start + 4) !== 0x03080808
  )
    invalid('This HEIC uses an unqualified bit depth or pixel layout.');
  const profiles = selected.filter((box) => box.type === 'colr');
  if (profiles.length !== 1)
    invalid('The HEIC colour profile cannot be verified.');
  const colour = profiles[0];
  if (
    colour.end - colour.start < 132 ||
    !['prof', 'rICC'].includes(fourCc(view, colour.start))
  )
    invalid('This HEIC needs a verifiable RGB ICC profile.');
  const profileStart = colour.start + 4;
  if (
    view.getUint32(profileStart) !== colour.end - profileStart ||
    fourCc(view, profileStart + 36) !== 'acsp' ||
    fourCc(view, profileStart + 16) !== 'RGB '
  )
    invalid('The HEIC colour profile cannot be verified.');
  const rotation = selected.find((box) => box.type === 'irot');
  if (
    (rotation &&
      (rotation.end !== rotation.start + 1 ||
        view.getUint8(rotation.start) > 3)) ||
    selected.some((box) => box.type === 'clap')
  )
    invalid();
  const rotate = rotation ? view.getUint8(rotation.start) * 90 : 0;
  const swapped = rotate === 90 || rotate === 270;
  return {
    width: swapped ? height : width,
    height: swapped ? width : height,
    rotate,
    icc: new Uint8Array(bytes.slice(profileStart, colour.end)),
  };
}
