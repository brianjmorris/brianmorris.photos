import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inspectImportJpeg,
  inspectJpeg,
  INPUT_LIMITS,
} from '../src/photo-review/jpeg-input.ts';
import { inspectSdrHeic } from '../src/photo-review/heic-input.ts';

test('qualifies an oriented SDR HEIC primary item and stops on HDR or excess dimensions', async () => {
  const box = (name, ...data) => {
    const payload = Buffer.concat(data);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(payload.length + 8);
    header.write(name, 4, 'ascii');
    return Buffer.concat([header, payload]);
  };
  const flags = Buffer.alloc(4);
  const profile = Buffer.alloc(128);
  profile.writeUInt32BE(profile.length);
  profile.write('RGB ', 16);
  profile.write('acsp', 36);
  const fixture = (width, height, aux) => {
    const size = Buffer.alloc(12);
    size.writeUInt32BE(width, 4);
    size.writeUInt32BE(height, 8);
    const properties = [
      box('ispe', size),
      box('pixi', flags, Buffer.from([3, 8, 8, 8])),
      box('colr', Buffer.from('prof'), profile),
      box('irot', Buffer.from([1])),
    ];
    if (aux) properties.push(box('auxC', flags, Buffer.from(aux + '\0')));
    const associations = box(
      'ipma',
      flags,
      Buffer.from([0, 0, 0, 1, 0, 1, 4, 1, 2, 3, 4]),
    );
    return new Blob([
      box('ftyp', Buffer.from('heic'), flags),
      box(
        'meta',
        flags,
        box('pitm', flags, Buffer.from([0, 1])),
        box('iprp', box('ipco', ...properties), associations),
      ),
    ]);
  };
  const result = await inspectSdrHeic(fixture(4032, 3024));
  assert.deepEqual(result, {
    width: 3024,
    height: 4032,
    rotate: 90,
    icc: Uint8Array.from(profile),
  });
  await assert.rejects(
    inspectSdrHeic(
      fixture(4032, 3024, 'urn:com:apple:photo:2020:aux:hdrgainmap'),
    ),
    /HDR data/,
  );
  await assert.rejects(
    inspectSdrHeic(fixture(10_000, 10_000)),
    /supported dimensions/,
  );
});

function header(width, height, marker = 192, channels = 3) {
  const length = 8 + 3 * channels;
  return new Uint8Array([
    255,
    216,
    255,
    marker,
    0,
    length,
    8,
    height >>> 8,
    height & 255,
    width >>> 8,
    width & 255,
    channels,
    ...new Array(channels * 3).fill(0),
  ]);
}

test('checks colour metadata through the first JPEG scan in Manage Photos', async () => {
  const frame = header(800, 600);
  const scan = Uint8Array.from([0xff, 0xda, 0, 2, 42, 0xff, 0xd9]);
  const jpeg = (metadata) => new Blob([frame, metadata, scan]);
  assert.equal(
    (await inspectImportJpeg(jpeg(new Uint8Array()))).colorSpace,
    'srgb',
  );
  const segment = (kind, bytes) => {
    const payload = Buffer.concat([Buffer.from(kind), Buffer.from(bytes)]);
    const size = payload.length + 2;
    return Buffer.concat([
      Buffer.from([0xff, 0xe2, size >> 8, size & 255]),
      payload,
    ]);
  };
  await assert.rejects(
    inspectImportJpeg(jpeg(segment('ICC_PROFILE\0', [1, 2, 42]))),
    /ICC profile is incomplete/,
  );
  await assert.rejects(
    inspectImportJpeg(jpeg(segment('MPF\0', [42]))),
    /HDR gain map/,
  );
});
test('accepts bounded baseline and progressive frame headers', async () => {
  for (const marker of [192, 194])
    assert.deepEqual(
      await inspectJpeg(new Blob([header(8256, 5504, marker)])),
      {
        width: 8256,
        height: 5504,
        channels: 3,
        orientation: 1,
        capture: null,
        gps: null,
      },
    );
  assert.equal(
    (await inspectJpeg(new Blob([header(600, 400, 192, 1)]))).channels,
    1,
  );
});
test('rejects dimension bombs and unsupported layouts before decode', async () => {
  for (const bytes of [
    header(65535, 65535),
    header(10000, 10000),
    header(0, 10),
    header(100, 100, 195),
    header(100, 100, 192, 4),
  ])
    await assert.rejects(inspectJpeg(new Blob([bytes])));
});
test('rejects malformed, truncated and non-JPEG input', async () => {
  for (const bytes of [
    [],
    [255, 216, 255, 218, 0, 2],
    [255, 216, 255, 225, 0, 1],
    [255, 216, 255, 225, 255, 255],
    [...header(600, 400)].slice(0, -1),
    [1, 2, 3],
  ])
    await assert.rejects(inspectJpeg(new Blob([new Uint8Array(bytes)])));
});
test('rejects compressed size before reading bytes', async () => {
  const blob = new Blob([new Uint8Array(INPUT_LIMITS.bytes + 1)]);
  blob.slice = () => {
    throw new Error('must not read oversized file');
  };
  await assert.rejects(inspectJpeg(blob), /40 MiB/);
});
test('bounds header scanning and handles marker fill bytes', async () => {
  const frame = header(600, 400);
  assert.equal(
    (
      await inspectJpeg(
        new Blob([frame.slice(0, 2), new Uint8Array([255]), frame.slice(2)]),
      )
    ).width,
    600,
  );
  const app = new Uint8Array(65537);
  app.set([255, 225, 255, 255]);
  await assert.rejects(
    inspectJpeg(
      new Blob([
        new Uint8Array([255, 216]),
        ...new Array(9).fill(app),
        frame.slice(2),
      ]),
    ),
    /header/i,
  );
});

test('reads all eight EXIF orientations in both byte orders and rejects bad offsets', async () => {
  const exif = (orientation, little) => {
    const tiff = new Uint8Array(26),
      view = new DataView(tiff.buffer);
    tiff.set(little ? [73, 73] : [77, 77]);
    view.setUint16(2, 42, little);
    view.setUint32(4, 8, little);
    view.setUint16(8, 1, little);
    view.setUint16(10, 274, little);
    view.setUint16(12, 3, little);
    view.setUint32(14, 1, little);
    view.setUint16(18, orientation, little);
    return tiff;
  };
  const jpeg = (tiff) =>
    new Blob([
      new Uint8Array([255, 216, 255, 225, 0, 34, 69, 120, 105, 102, 0, 0]),
      tiff,
      header(600, 400).slice(2),
    ]);
  for (const little of [true, false])
    for (let orientation = 1; orientation <= 8; orientation++)
      assert.equal(
        (await inspectJpeg(jpeg(exif(orientation, little)))).orientation,
        orientation,
      );
  await assert.rejects(inspectJpeg(jpeg(exif(9, true))), /orientation/);
  const bad = exif(1, true);
  new DataView(bad.buffer).setUint32(4, 0xffffffff, true);
  await assert.rejects(inspectJpeg(jpeg(bad)), /directory/);
});

function captureFixture(little) {
  const tiff = new Uint8Array(98);
  const view = new DataView(tiff.buffer);
  const short = (offset, value) => view.setUint16(offset, value, little);
  const long = (offset, value) => view.setUint32(offset, value, little);
  const field = (offset, tag, type, length) => {
    short(offset, tag);
    short(offset + 2, type);
    long(offset + 4, length);
  };
  const ascii = (offset, text) =>
    tiff.set(new TextEncoder().encode(text), offset);
  ascii(0, little ? 'II' : 'MM');
  short(2, 42);
  long(4, 8);
  short(8, 1);
  field(10, 0x8769, 4, 1);
  long(18, 26);
  short(26, 3);
  field(28, 0x9003, 2, 20);
  long(36, 70);
  field(40, 0x9011, 2, 7);
  long(48, 90);
  field(52, 0x9291, 2, 4);
  ascii(60, '040\0');
  ascii(70, '2024:11:03 01:30:00\0');
  ascii(90, '-05:00\0');
  const jpeg = () =>
    new Blob([
      new Uint8Array([
        255,
        216,
        255,
        225,
        0,
        tiff.length + 8,
        69,
        120,
        105,
        102,
        0,
        0,
      ]),
      tiff,
      header(600, 400).slice(2),
    ]);
  return { jpeg, short, long };
}

test('reads the original EXIF time, fractional seconds and explicit offset in either byte order', async () => {
  for (const little of [true, false]) {
    const { jpeg } = captureFixture(little);
    assert.deepEqual((await inspectJpeg(jpeg())).capture, {
      dateTime: '2024:11:03 01:30:00',
      subseconds: '040',
      offset: '-05:00',
    });
  }
});

test('keeps the preview available when optional EXIF capture entries are missing, invalid or ambiguous', async () => {
  const { jpeg, short, long } = captureFixture(true);
  long(48, 0xffffffff);
  assert.deepEqual((await inspectJpeg(jpeg())).capture, {
    dateTime: '2024:11:03 01:30:00',
    subseconds: '040',
    offset: null,
  });
  short(40, 0x9003);
  assert.deepEqual((await inspectJpeg(jpeg())).capture, {
    dateTime: null,
    subseconds: '040',
    offset: null,
  });
  long(18, 0xffffffff);
  const inspected = await inspectJpeg(jpeg());
  assert.equal(inspected.capture, null);
  assert.equal(inspected.width, 600);
});

test('reads GPS hemisphere and rational coordinates within the bounded EXIF segment', async () => {
  for (const little of [true, false]) {
    const tiff = new Uint8Array(128);
    const view = new DataView(tiff.buffer);
    const short = (offset, value) => view.setUint16(offset, value, little);
    const long = (offset, value) => view.setUint32(offset, value, little);
    const field = (offset, tag, type, count) => {
      short(offset, tag);
      short(offset + 2, type);
      long(offset + 4, count);
    };
    tiff.fill(little ? 73 : 77, 0, 2);
    short(2, 42);
    long(4, 8);
    short(8, 1);
    field(10, 0x8825, 4, 1);
    long(18, 26);
    short(26, 4);
    field(28, 1, 2, 2);
    tiff[36] = 78;
    field(40, 2, 5, 3);
    long(48, 80);
    field(52, 3, 2, 2);
    tiff[60] = 87;
    field(64, 4, 5, 3);
    long(72, 104);
    const rationals = [43, 1, 40, 1, 30, 2, 79, 1, 22, 1, 0, 1];
    rationals.forEach((value, index) => long(80 + index * 4, value));
    const jpeg = () =>
      new Blob([
        new Uint8Array([
          255,
          216,
          255,
          225,
          0,
          tiff.length + 8,
          69,
          120,
          105,
          102,
          0,
          0,
        ]),
        tiff,
        header(600, 400).slice(2),
      ]);
    const result = await inspectJpeg(jpeg());
    assert.deepEqual(result.gps, {
      latitude: 43 + 40 / 60 + 15 / 3600,
      longitude: -(79 + 22 / 60),
    });
    long(84, 0);
    assert.equal((await inspectJpeg(jpeg())).gps, null);
  }
});
