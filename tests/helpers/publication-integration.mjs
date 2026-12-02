import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { CatalogueRepository } from '../../src/catalogue/repository.ts';
import { CollectionRepository } from '../../src/catalogue/collections.ts';
import {
  publicationAssetKey,
  publicationAssetPath,
} from '../../src/catalogue/live-photos.ts';
import {
  createExportMetadata,
  defaultExportMetadata,
  embedExportMetadata,
} from '../../src/photo-review/derivative-metadata.ts';

// A synthetic 96×64 JPEG. The owner browser tests generate the actual watermark.
const cleanJpeg = Buffer.from(
  '/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCABAAGADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAME/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AiwE2MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//9k=',
  'base64',
);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const withComment = (value) => {
  const comment = Buffer.from(value);
  return Buffer.concat([
    cleanJpeg.subarray(0, 2),
    Buffer.from([255, 254, 0, comment.length + 2]),
    comment,
    cleanJpeg.subarray(2),
  ]);
};

export async function verifyPhotoPublication(
  worker,
  database,
  bucket,
  identity,
  assertPrivate,
) {
  const origin = 'https://photos.example.test';
  const canonicalOrigin = 'https://brianmorris.photos';
  const catalogue = new CatalogueRepository(database);
  const tag = await catalogue.createTag({
    name: 'Synthetic publication',
    aliases: ['Test alias'],
    notes: 'Reviewed public notes',
  });
  const secondTag = await catalogue.createTag({
    name: 'Synthetic coast',
    notes: '',
    aliases: [],
  });
  const photo = await catalogue.createPhoto([tag.tagId, secondTag.tagId]);
  const id = photo.photoId;
  const draft = await catalogue.savePhotoMetadataDraft(id, photo.revision, {
    title: 'private-filename',
    caption: 'private-draft-caption',
    privateLocation: { point: { latitude: 43.2, longitude: -78.4 } },
    capture: { precision: 'date', localDate: '2024-06-18' },
  });
  const path = '/api/owner/photos/' + id + '/publication';
  const publicPath = '/photos/' + id;
  const send = (target, options = {}) =>
    worker.dispatchFetch(origin + target, {
      ...options,
      headers: { ...identity, Origin: origin, ...options.headers },
    });
  const publicGet = (target, options) =>
    worker.dispatchFetch(origin + target, options);
  const discoverableGet = (target) =>
    worker.dispatchFetch(canonicalOrigin + target);
  const action = (body, headers) =>
    send(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const getStatus = async () => (await send(path)).json();

  assert.equal((await publicGet(path)).status, 401);
  assert.equal(
    (
      await action(
        { action: 'publish', version: 2 },
        { Origin: 'https://other.example.test' },
      )
    ).status,
    403,
  );
  const source = withComment('private-camera-comment');
  const attachment = await send('/api/owner/photos/' + id + '/attachment', {
    method: 'PUT',
    body: source,
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(source.length),
      'X-Photo-SHA256': hash(source),
    },
  });
  assert.equal(attachment.status, 200, await attachment.text());
  const metadata = {
    ...defaultExportMetadata,
    copyrightNotice: '© Brian Morris',
    title: 'Approved harbour',
    caption: 'A publicly approved caption',
    city: 'Toronto',
    country: 'Canada',
    captureDate: '2024-06-18',
  };
  const segment = createExportMetadata(metadata).segment;
  const exported = Buffer.from(
    await (
      await embedExportMetadata(new Blob([cleanJpeg]), segment)
    ).arrayBuffer(),
  );
  const variant = {
    width: 96,
    height: 64,
    bytes: exported.length,
    sha256: hash(exported),
    encodedSha256: hash(cleanJpeg),
  };
  const stage = async (revision, overrides = {}) => {
    const input = {
      action: 'prepare',
      requestId: randomUUID(),
      baseVersion: (await getStatus()).baseVersion,
      revision,
      sourceSha256: hash(source),
      metadata,
      altText: 'A synthetic frame beside the harbour',
      variants: [variant],
      ...overrides,
    };
    const response = await action(input);
    assert.equal(response.status, 200, await response.clone().text());
    assertPrivate(response);
    return { preview: await response.json(), input };
  };
  const put = (version, asset = variant, body = cleanJpeg) =>
    send(`${path}/${version}/${asset.sha256}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body,
    });
  const seal = (version) => action({ action: 'finish', version });
  const activate = (version) => action({ action: 'publish', version });

  const contaminated = withComment('unapproved comment');
  const { preview: rejected } = await stage(draft.revision, {
    variants: [{ ...variant, encodedSha256: hash(contaminated) }],
  });
  const bad = await put(rejected.version, variant, contaminated);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /private metadata/i);
  assert.equal((await seal(rejected.version)).status, 409);

  const { preview: candidate, input } = await stage(draft.revision);
  const again = await action(input);
  assert.equal((await again.json()).version, candidate.version);
  const assetPath = publicationAssetPath(id, candidate.version, variant.sha256);
  const previewPath = `${path}/${candidate.version}/${variant.sha256}`;
  assert.equal((await activate(candidate.version)).status, 409);
  assert.equal((await publicGet(publicPath)).status, 404);
  assert.equal((await publicGet('/tags/' + tag.tagId)).status, 404);
  assert.equal((await discoverableGet('/sitemap.xml')).status, 404);
  assert.equal((await publicGet(assetPath)).status, 404);
  assert.equal((await send(previewPath)).status, 404);
  const uploaded = await put(candidate.version);
  assert.equal(uploaded.status, 204, await uploaded.clone().text());
  assert.equal((await put(candidate.version)).status, 204);
  assert.equal((await seal(candidate.version)).status, 200);
  assert.equal((await getStatus()).prepared.version, candidate.version);
  const ownerImage = await send(previewPath);
  assert.equal(ownerImage.status, 200);
  assertPrivate(ownerImage);
  assert.deepEqual(Buffer.from(await ownerImage.arrayBuffer()), exported);
  assert.equal((await publicGet(previewPath)).status, 401);
  assert.equal((await publicGet(assetPath)).status, 404);
  await bucket.delete(
    publicationAssetKey(id, candidate.version, variant.sha256),
  );
  assert.equal((await activate(candidate.version)).status, 409);
  assert.equal((await put(candidate.version)).status, 204);
  const activated = await activate(candidate.version);
  assert.equal(activated.status, 200, await activated.clone().text());
  assert.equal((await activated.json()).version, candidate.version);
  assert.equal((await activate(candidate.version)).status, 200);
  const active = await getStatus();
  assert.equal(active.live.version, candidate.version);
  const response = await publicGet(publicPath);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const html = await response.text();
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert(
    html.includes(
      `rel="canonical" href="https://brianmorris.photos${publicPath}"`,
    ),
  );
  assert.match(html, /loading="eager" fetchpriority="high"/);
  for (const visible of [
    'Approved harbour',
    'A publicly approved caption',
    'A synthetic frame beside the harbour',
    'Synthetic publication',
    'Toronto, Canada',
  ])
    assert(html.includes(visible), visible);
  assert.doesNotMatch(
    html,
    /private-filename|private-draft-caption|43\.2|-78\.4|private-camera-comment/,
  );
  const publishedHead = html.match(
    /<script[^>]*id="public-json-ld"[^>]*>(.*?)<\/script>/s,
  );
  assert(publishedHead);
  const structured = JSON.parse(publishedHead[1])['@graph'];
  const imageObject = structured.find(
    (node) => node['@type'] === 'WebPage',
  ).mainEntity;
  assert.deepEqual(imageObject, {
    '@type': 'ImageObject',
    '@id': canonicalOrigin + publicPath + '#image',
    contentUrl: canonicalOrigin + assetPath,
    url: canonicalOrigin + publicPath,
    name: metadata.title,
    encodingFormat: 'image/jpeg',
    width: 96,
    height: 64,
    thumbnailUrl: canonicalOrigin + assetPath,
    caption: metadata.caption,
    creditText: 'Brian Morris',
    copyrightNotice: '© Brian Morris',
    creator: [{ '@id': canonicalOrigin + '/#brian-morris' }],
    contentLocation: { '@type': 'Place', name: 'Toronto, Canada' },
  });
  const canonicalPhoto = await discoverableGet(publicPath);
  assert.equal(
    canonicalPhoto.headers.get('X-Robots-Tag'),
    'index, follow, max-image-preview:large',
  );
  const noindexPhoto = await discoverableGet(publicPath + '?extra=1');
  assert.equal(noindexPhoto.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(
    (await discoverableGet('/flow')).headers.get('X-Robots-Tag'),
    'noindex, nofollow',
  );
  assert.equal((await publicGet('/sitemap.xml')).status, 404);
  assert.doesNotMatch(
    await (await publicGet('/robots.txt')).text(),
    /Sitemap:/,
  );
  assert.match(
    await (await discoverableGet('/robots.txt')).text(),
    /Sitemap: https:\/\/brianmorris\.photos\/sitemap\.xml/,
  );
  const sitemap = await discoverableGet('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.equal(
    sitemap.headers.get('Content-Type'),
    'application/xml; charset=utf-8',
  );
  assert.match(
    await sitemap.text(),
    /<sitemapindex[^>]*>.*https:\/\/brianmorris\.photos\/sitemap-1\.xml/,
  );
  const urlset = await discoverableGet('/sitemap-1.xml');
  assert.equal(urlset.status, 200);
  const sitemapText = await urlset.text();
  const stamp = (
    await database
      .prepare(
        'SELECT activated_at FROM catalogue_release_activations WHERE release_version=?',
      )
      .bind(candidate.version)
      .first()
  ).activated_at;
  assert(
    sitemapText.includes(
      `<loc>${canonicalOrigin + publicPath}</loc><lastmod>${new Date(stamp).toISOString()}</lastmod>`,
    ),
  );
  assert(
    sitemapText.includes(
      `<image:loc>${canonicalOrigin + assetPath}</image:loc>`,
    ),
  );
  assert.doesNotMatch(
    sitemapText,
    /dashboard|flow|private-|<loc>[^<]*\?photo=/,
  );
  assert.equal((await discoverableGet('/sitemap-10000.xml')).status, 404);
  const tagPath = '/tags/' + tag.tagId;
  const tagView = await publicGet(tagPath);
  assert.equal(tagView.status, 200);
  assert.equal(
    tagView.headers.get('X-Catalogue-Version'),
    String(candidate.version),
  );
  const tagHtml = await tagView.text();
  assert.match(tagHtml, /Reviewed public notes/);
  assert.match(tagHtml, /Approved harbour/);
  const etag = tagView.headers.get('ETag');
  assert(etag);
  assert.equal(
    (await publicGet(tagPath, { headers: { 'If-None-Match': etag } })).status,
    304,
  );
  const [toronto, canada] = (
    await database
      .prepare('SELECT id FROM catalogue_browse_places ORDER BY name DESC')
      .all()
  ).results;
  const torontoPath = '/places/' + toronto.id;
  const placeView = await publicGet(torontoPath + '?photo=' + id);
  assert.equal(placeView.status, 200);
  assert.match(
    await placeView.text(),
    /<h2 id="collection-name">Toronto, Canada<\/h2>/,
  );
  assert.equal((await publicGet('/places/' + canada.id)).status, 200);
  assert.match(await (await publicGet('/')).text(), /Approved harbour/);
  assert.deepEqual(await (await publicGet('/api/public/version')).json(), {
    version: candidate.version,
  });
  const image = await publicGet(assetPath);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(image.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), exported);
  const head = await publicGet(assetPath, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('Content-Length')), exported.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(
    (await catalogue.getPublishedPhotoMetadata(id)).title,
    metadata.title,
  );
  const firstPublishedAt = (
    await catalogue.listPublishedTagPhotos(tag.tagId, 1)
  )[0].firstPublishedAt;

  const collections = new CollectionRepository(database);
  const selected = await collections.createDraft({
    tagIds: [tag.tagId, secondTag.tagId],
    name: 'Public Harbour Collection',
    notes: 'Reviewed collection notes',
    featuredOrder: null,
    coverPhotoId: null,
  });
  const collectionId = selected.collectionId;
  const relatedUrl = (version) =>
    `/api/public/related?photo=${id}&version=${version}`;
  const dashboardCollection = '/dashboard/collections?edit=' + collectionId;
  assert.match(
    await (await send(dashboardCollection)).text(),
    /Publish saved collection/,
  );
  assert.deepEqual(
    await (await publicGet(relatedUrl(active.baseVersion))).json(),
    [],
  );
  const changeCollection = (
    publication,
    expectedRevision,
    baseVersion,
    requestId,
  ) =>
    send('/dashboard/collections', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        collectionId,
        publication,
        expectedRevision,
        baseVersion,
        requestId,
      }),
    });
  const publishId = randomUUID();
  const publishCollection = await changeCollection(
    'publish',
    selected.revision,
    active.baseVersion,
    publishId,
  );
  assert.equal(
    publishCollection.status,
    303,
    await publishCollection.clone().text(),
  );
  assert.equal(
    (
      await changeCollection(
        'publish',
        selected.revision,
        active.baseVersion,
        publishId,
      )
    ).status,
    303,
  );
  const withCollection = await getStatus();
  assert.equal((await publicGet(relatedUrl(active.baseVersion))).status, 409);
  const data = await (
    await publicGet(relatedUrl(withCollection.baseVersion))
  ).json();
  assert.deepEqual(
    data.map(({ name }) => name),
    ['Public Harbour Collection'],
  );
  assert.match(
    await (await publicGet(publicPath)).text(),
    /Related collections.*Public Harbour Collection/s,
  );
  assert.match(
    await (await publicGet('/collections/' + collectionId)).text(),
    /Reviewed collection notes/,
  );
  const draftOnly = await collections.saveDraft(
    collectionId,
    selected.revision,
    {
      ...selected,
      name: 'Private edited name',
    },
  );
  assert.equal(
    (
      await changeCollection(
        'publish',
        selected.revision,
        withCollection.baseVersion,
        randomUUID(),
      )
    ).status,
    409,
  );
  assert.doesNotMatch(
    await (await publicGet(publicPath)).text(),
    /Private edited name/,
  );
  assert.equal(
    (
      await changeCollection(
        'withdraw',
        selected.revision,
        withCollection.baseVersion,
        randomUUID(),
      )
    ).status,
    303,
  );
  assert.equal((await publicGet('/collections/' + collectionId)).status, 404);
  assert.equal(
    (await collections.getDraft(collectionId)).revision,
    draftOnly.revision,
  );
  assert.deepEqual(
    await (await publicGet(relatedUrl((await getStatus()).baseVersion))).json(),
    [],
  );
  assert.equal((await publicGet(assetPath)).status, 200);

  const { preview: next } = await stage(draft.revision);
  assert.equal((await put(next.version)).status, 204);
  assert.equal((await seal(next.version)).status, 200);
  await catalogue.savePhotoMetadataDraft(id, draft.revision, {
    title: 'A newer private draft',
  });
  assert.equal((await activate(next.version)).status, 409);
  assert.equal((await publicGet(assetPath)).status, 200);
  await catalogue.discardPhotoDraft(id, draft.revision + 1);
  const dashboard = await send('/dashboard/publications');
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /Approved harbour/);
  assertPrivate(dashboard);
  const withdraw = {
    action: 'withdraw',
    baseVersion: (await getStatus()).baseVersion,
    expected: active.live,
    requestId: randomUUID(),
  };
  assert.equal((await action(withdraw)).status, 200);
  assert.equal((await action(withdraw)).status, 200);
  assert.equal((await publicGet(publicPath)).status, 404);
  assert.equal((await publicGet(assetPath)).status, 404);
  assert.equal((await publicGet(torontoPath)).status, 404);
  assert.equal((await discoverableGet('/sitemap.xml')).status, 404);
  const emptyShard = await discoverableGet('/sitemap-1.xml');
  assert.equal(emptyShard.status, 200);
  assert.doesNotMatch(await emptyShard.text(), /<url>|<image:image>/);
  assert.equal((await publicGet(tagPath + '?photo=' + id)).status, 404);
  const afterTag = await publicGet(tagPath, {
    headers: { 'If-None-Match': etag },
  });
  assert.equal(afterTag.status, 200);
  assert.match(
    await afterTag.text(),
    /No published photographs match this collection/,
  );
  assert.match(
    await (await publicGet('/')).text(),
    /A new collection is taking shape/,
  );
  assert.equal((await getStatus()).live, null);
  assert.equal(await catalogue.getPublishedPhotoMetadata(id), null);
  assert.deepEqual(await catalogue.listPublishedTagPhotos(tag.tagId, 1), []);
  assert(firstPublishedAt > 0);
  assert(
    await bucket.head(
      publicationAssetKey(id, candidate.version, variant.sha256),
    ),
    'Retained for recovery',
  );
  assert.deepEqual(
    (await database.prepare('PRAGMA foreign_key_check').all()).results,
    [],
  );
}
