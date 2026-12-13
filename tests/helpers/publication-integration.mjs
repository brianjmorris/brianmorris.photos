import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { CatalogueRepository } from '../../src/catalogue/repository.ts';
import { CollectionRepository } from '../../src/catalogue/collections.ts';
import { PhotoPublication } from '../../src/authoring/photo-publication.ts';
import {
  publicationAssetKey,
  publicationAssetPath,
  readLivePhoto,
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
  const homeHtml = await (await publicGet('/')).text();
  assert.match(homeHtml, /<p>Photography is coming soon\.<\/p>/);
  assert.doesNotMatch(homeHtml, /Approved harbour/);
  const legacyPhoto = await publicGet('/?photo=' + id);
  assert.equal(legacyPhoto.status, 200);
  assert.match(await legacyPhoto.text(), /Approved harbour/);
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
  assert.equal((await publicGet('/?photo=' + id)).status, 404);
  assert.equal(await (await publicGet('/')).text(), homeHtml);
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

  const untagged = await catalogue.createPhoto();
  const ingest = await catalogue.savePhotoMetadataDraft(
    untagged.photoId,
    untagged.revision,
    {
      title: 'Ready workflow fixture',
      capture: { precision: 'date', localDate: '2024-06-18' },
    },
  );
  const ownerPhoto = '/api/owner/photos/' + ingest.photoId;
  const readyPath = ownerPhoto + '/publication';
  const originalPath = ownerPhoto + '/original';
  const readySource = withComment('Temporary source for Ready workflow');
  const readySourceHeaders = {
    'Content-Type': 'image/jpeg',
    'X-Photo-SHA256': hash(readySource),
  };
  const attachSource = () =>
    send(ownerPhoto + '/attachment', {
      method: 'PUT',
      headers: readySourceHeaders,
      body: readySource,
    });
  assert.equal((await attachSource()).status, 200);
  assert.equal((await send(originalPath)).status, 404);
  assert.equal(
    (
      await send(ownerPhoto + '/thumbnail', {
        method: 'PUT',
        headers: readySourceHeaders,
        body: cleanJpeg,
      })
    ).status,
    204,
  );
  const sourceRow = await database
    .prepare(
      "SELECT id FROM photo_draft_attachments WHERE photo_id=? AND state='attached'",
    )
    .bind(ingest.photoId)
    .first();
  const sourceKey = 'draft-jpegs/' + sourceRow.id;
  const readyAction = (body) =>
    send(readyPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const readyStatus = async () => (await send(readyPath)).json();
  const storageTotals = async () =>
    (await (await send('/api/owner/storage/inventory')).json()).totals;
  const processPlan = {
    action: 'prepare-processing',
    baseVersion: (await readyStatus()).baseVersion,
    requestId: randomUUID(),
    revision: ingest.revision,
    sourceSha256: hash(readySource),
    metadata,
    altText: 'A private photograph',
    variants: [variant],
  };
  const process = await readyAction(processPlan);
  assert.equal(process.status, 200, await process.clone().text());
  const { version } = await process.json();
  const complete = { action: 'save-ready', version };
  const preparedAsset = `${readyPath}/${version}/${variant.sha256}`;
  assert.equal((await readyAction(complete)).status, 409);
  assert(await bucket.head(sourceKey));
  assert.equal(
    (
      await send(preparedAsset, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        body: cleanJpeg,
      })
    ).status,
    204,
  );
  const extraAttempt = await readyAction({
    ...processPlan,
    requestId: randomUUID(),
  });
  assert.equal(extraAttempt.status, 200);
  const abandoned = await extraAttempt.json();
  const abandonedKey = publicationAssetKey(
    ingest.photoId,
    abandoned.version,
    variant.sha256,
  );
  const abandonedPath = `${readyPath}/${abandoned.version}/${variant.sha256}`;
  const writeAbandoned = () =>
    send(abandonedPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: cleanJpeg,
    });
  assert.equal((await writeAbandoned()).status, 204);
  assert(await bucket.head(abandonedKey));
  assert.equal((await readyAction({ action: 'publish', version })).status, 409);
  const missingOriginal = new PhotoPublication(database, {
    head: (key) => (key === sourceKey ? null : bucket.head(key)),
  });
  await assert.rejects(
    missingOriginal.saveReady(ingest.photoId, version),
    /original JPEG artifact is missing/,
  );
  assert.equal((await readyStatus()).ready, null);
  const brokenStorage = new PhotoPublication(database, {
    head: bucket.head.bind(bucket),
    async delete() {
      throw new Error('Simulated storage outage');
    },
  });
  await assert.rejects(
    brokenStorage.saveReady(ingest.photoId, version),
    /removal is pending/,
  );
  assert.equal((await readyStatus()).sourceRemovalPending, true);
  const removalTotals = await storageTotals();
  assert.equal(removalTotals.ready.bytes, variant.bytes);
  assert.equal(removalTotals.originals.bytes, readySource.length);
  assert.equal((await send(ownerPhoto + '/attachment')).status, 404);
  assert(await bucket.head(sourceKey));
  assert(await bucket.head(sourceKey + '/thumbnail'));
  const retry = await send(
    '/dashboard/manage-photos?status=removal&action=retry-source',
    {
      method: 'POST',
      body: new URLSearchParams({
        photoId: ingest.photoId,
        version: String(version),
      }),
      redirect: 'manual',
    },
  );
  assert.equal(retry.status, 303, await retry.clone().text());
  assert.equal((await readyAction(complete)).status, 200);
  assert.equal((await readyStatus()).sourceRemovalPending, false);
  assert(await bucket.head(sourceKey));
  assert.equal(await bucket.head(sourceKey + '/thumbnail'), null);
  assert.equal(await bucket.head(abandonedKey), null);
  const cleanedTotals = await storageTotals();
  assert.equal(
    cleanedTotals.pendingRemoval.objects,
    removalTotals.pendingRemoval.objects - 2,
  );
  assert.equal(
    cleanedTotals.pendingRemoval.bytes,
    removalTotals.pendingRemoval.bytes - cleanJpeg.length - variant.bytes,
  );
  assert.equal((await writeAbandoned()).status, 409);
  assert.equal((await attachSource()).status, 409);
  await assert.rejects(
    catalogue.discardPhotoDraft(ingest.photoId, ingest.revision),
    /verified image set/,
  );
  assert.equal((await publicGet(preparedAsset)).status, 401);
  assert.deepEqual(
    Buffer.from(await (await send(preparedAsset)).arrayBuffer()),
    exported,
  );
  assert.match(
    await (await send('/dashboard/manage-photos?status=ready')).text(),
    /Ready workflow fixture/,
  );
  assert.equal((await publicGet('/photos/' + ingest.photoId)).status, 404);
  assert.equal((await publicGet(originalPath)).status, 401);
  const original = await send(originalPath);
  assert.equal(original.status, 200);
  assert.match(original.headers.get('Cache-Control'), /no-store/);
  assert.match(original.headers.get('Content-Disposition'), /^attachment/);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), readySource);

  const tagged = await catalogue.savePhotoDraft(
    ingest.photoId,
    ingest.revision,
    [tag.tagId],
  );
  const publishReady = {
    action: 'publish-ready',
    requestId: randomUUID(),
    version,
    revision: tagged.revision,
    baseVersion: (await readyStatus()).baseVersion,
    altText: 'An approved photograph',
  };
  const readyPublished = await readyAction(publishReady);
  assert.equal(readyPublished.status, 200, await readyPublished.clone().text());
  const release = await readyPublished.json();
  const publishedTotals = await storageTotals();
  assert.equal(publishedTotals.ready.bytes, 0);
  assert.equal(publishedTotals.originals.bytes, readySource.length);
  assert.equal(
    publishedTotals.published.bytes,
    cleanedTotals.published.bytes + variant.bytes,
  );
  assert.equal((await readyAction(publishReady)).status, 200);
  const publiclyReady = await publicGet(
    publicationAssetPath(ingest.photoId, release.version, variant.sha256),
  );
  assert.equal(publiclyReady.status, 200);
  assert.deepEqual(Buffer.from(await publiclyReady.arrayBuffer()), exported);
  assert.equal(
    (
      await publicGet(
        publicationAssetPath(ingest.photoId, version, variant.sha256),
      )
    ).status,
    404,
  );
  assert.deepEqual(
    (
      await bucket.list({ prefix: `published-jpegs/${ingest.photoId}/` })
    ).objects.map(({ key }) => key),
    [publicationAssetKey(ingest.photoId, version, variant.sha256)],
  );
  assert.equal(
    (
      await publicGet(
        publicationAssetPath(
          ingest.photoId,
          release.version,
          hash(readySource),
        ),
      )
    ).status,
    404,
  );
  const publishedStatus = await readyStatus();
  assert.equal(
    (
      await readyAction({
        action: 'withdraw',
        baseVersion: publishedStatus.baseVersion,
        expected: publishedStatus.live,
        requestId: randomUUID(),
      })
    ).status,
    200,
  );
  let cursor;
  do {
    const cleanup = await send(
      '/api/owner/photos/attachment-cleanup' +
        (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
      { method: 'POST' },
    );
    assert.equal(cleanup.status, 200);
    cursor = (await cleanup.json()).nextCursor;
  } while (cursor);
  assert.equal((await storageTotals()).originals.bytes, readySource.length);
  assert.deepEqual(
    Buffer.from(await (await send(originalPath)).arrayBuffer()),
    readySource,
  );
  assert.equal((await publicGet('/photos/' + ingest.photoId)).status, 404);
  assert.equal(
    (
      await readyAction({
        ...publishReady,
        requestId: randomUUID(),
        baseVersion: (await readyStatus()).baseVersion,
      })
    ).status,
    200,
  );

  const beforeReplacement = await readyStatus();
  assert.equal(beforeReplacement.hasOriginal, true);
  const currentPublic = publicationAssetPath(
    ingest.photoId,
    beforeReplacement.live.version,
    variant.sha256,
  );
  const replacementJpeg = Buffer.from(cleanJpeg);
  replacementJpeg[7] += 1; // Change a JPEG quantization value to create distinct bytes.
  const replacementExport = Buffer.from(
    await (
      await embedExportMetadata(
        new Blob([replacementJpeg]),
        createExportMetadata(metadata).segment,
      )
    ).arrayBuffer(),
  );
  const replacementVariant = {
    ...variant,
    encodedSha256: hash(replacementJpeg),
    sha256: hash(replacementExport),
    bytes: replacementExport.length,
  };
  const prepareReplacement = async (revision) => {
    const response = await readyAction({
      ...processPlan,
      requestId: randomUUID(),
      action: 'prepare-replacement',
      readyVersion: version,
      baseVersion: beforeReplacement.baseVersion,
      revision,
      variants: [replacementVariant],
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).version;
  };
  const replacementPath = (version) =>
    `${readyPath}/${version}/${replacementVariant.sha256}`;
  const uploadReplacement = (version) =>
    send(replacementPath(version), {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: replacementJpeg,
    });
  const saveReplacement = (version) =>
    readyAction({ action: 'save-ready', version });
  const staleRevision = await prepareReplacement(tagged.revision);
  assert.equal((await saveReplacement(staleRevision)).status, 409);
  assert.equal((await uploadReplacement(staleRevision)).status, 204);
  const edited = await catalogue.savePhotoDraft(
    ingest.photoId,
    tagged.revision,
    [tag.tagId, secondTag.tagId],
  );
  assert.equal((await saveReplacement(staleRevision)).status, 409);
  assert.equal((await readyStatus()).ready.version, version);
  assert.deepEqual(
    Buffer.from(await (await send(preparedAsset)).arrayBuffer()),
    exported,
  );

  const replacement = await prepareReplacement(edited.revision);
  const competing = await prepareReplacement(edited.revision);
  assert.equal((await uploadReplacement(replacement)).status, 204);
  assert.equal((await uploadReplacement(competing)).status, 204);
  const savedReplacement = await saveReplacement(replacement);
  assert.equal(
    savedReplacement.status,
    200,
    await savedReplacement.clone().text(),
  );
  assert.equal((await saveReplacement(replacement)).status, 200);
  assert.equal((await saveReplacement(competing)).status, 409);
  const replacedStatus = await readyStatus();
  assert.equal(replacedStatus.ready.version, replacement);
  assert.deepEqual(
    replacedStatus.ready.snapshot.metadata,
    beforeReplacement.ready.snapshot.metadata,
  );
  assert.deepEqual(
    Buffer.from(await (await send(replacementPath(replacement))).arrayBuffer()),
    replacementExport,
  );
  assert.equal((await publicGet(replacementPath(replacement))).status, 401);
  assert.deepEqual(
    Buffer.from(await (await publicGet(currentPublic)).arrayBuffer()),
    exported,
  );
  assert.deepEqual(
    Buffer.from(await (await send(originalPath)).arrayBuffer()),
    readySource,
  );
  const reviewPath = `/api/owner/photos/${ingest.photoId}/metadata`;
  assert.equal((await publicGet(reviewPath)).status, 401);
  const galleryBefore = await readLivePhoto(database, ingest.photoId);
  const beforeReview = await (await send(reviewPath)).json();
  const saveMetadata = (input) =>
    send(reviewPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  const changes = {
    expectedRevision: beforeReview.revision,
    caption: 'Reviewed gallery caption',
    location: 'Reviewed harbour',
    tags: { ids: [tag.tagId], names: ['Test alias', 'Reviewed tag'] },
  };
  const reviewSaved = await saveMetadata(changes);
  assert.equal(reviewSaved.status, 200, await reviewSaved.clone().text());
  const reviewed = await reviewSaved.json();
  assert.equal(reviewed.revision, edited.revision + 1);
  assert.equal(reviewed.current.caption, changes.caption);
  assert.equal(reviewed.current.location, changes.location);
  const reviewedTags = reviewed.tags.map(({ name }) => name);
  assert.deepEqual(reviewedTags, ['Reviewed tag', tag.name]);
  assert.equal(
    (
      await saveMetadata({
        ...changes,
        caption: 'Stale edit',
        tags: { ids: [], names: ['Stale new tag'] },
      })
    ).status,
    409,
  );
  assert.equal(await catalogue.findDraftTag('Stale new tag'), null);
  assert.deepEqual(await (await send(reviewPath)).json(), reviewed);
  assert.deepEqual(
    await readLivePhoto(database, ingest.photoId),
    galleryBefore,
  );
  const gallerySearchPath = '/api/public/search?q=reviewed+gallery';
  const searchBeforePublish = await publicGet(gallerySearchPath);
  assert.equal(searchBeforePublish.status, 200);
  assert.deepEqual((await searchBeforePublish.json()).photo, []);
  const replacementPublished = await readyAction({
    ...publishReady,
    requestId: randomUUID(),
    baseVersion: replacedStatus.baseVersion,
    revision: reviewed.revision,
    version: replacement,
  });
  assert.equal(
    replacementPublished.status,
    200,
    await replacementPublished.clone().text(),
  );
  const nextRelease = await replacementPublished.json();
  const approved = (await readLivePhoto(database, ingest.photoId)).snapshot;
  assert.equal(approved.metadata.caption, changes.caption);
  assert.equal(approved.metadata.place, changes.location);
  assert.deepEqual(approved.tags.map(({ name }) => name).sort(), reviewedTags);
  const galleryPage = await publicGet('/photos/' + ingest.photoId);
  assert.equal(galleryPage.status, 200);
  const galleryHtml = await galleryPage.text();
  assert.match(galleryHtml, /Reviewed gallery caption/);
  assert.match(galleryHtml, /Reviewed harbour/);
  const searchAfterPublish = await publicGet(`${gallerySearchPath}&type=photo`);
  assert.equal(searchAfterPublish.status, 200);
  const [captionResult] = (await searchAfterPublish.json()).photo;
  assert.equal(captionResult.id, ingest.photoId);
  assert.equal(captionResult.excerpt, changes.caption);
  const searchPage = await publicGet('/explore?q=reviewed+gallery&type=photo');
  assert.equal(searchPage.status, 200);
  const searchHtml = await searchPage.text();
  assert.match(searchHtml, /Reviewed gallery caption/);
  assert.match(searchHtml, /<option\b[^>]*\bvalue="photo"[^>]*\sselected\b/);
  const staleSearchPage = await publicGet(
    '/explore?q=reviewed+gallery&type=photo&page=2&v=999999',
    { redirect: 'manual' },
  );
  assert.equal(staleSearchPage.status, 302);
  assert.equal(
    staleSearchPage.headers.get('location'),
    '/explore?q=reviewed+gallery&type=photo',
  );
  const pagedSearch = await publicGet(`${gallerySearchPath}&type=photo&page=1`);
  assert.equal(pagedSearch.status, 200);
  const photoPage = await pagedSearch.json();
  assert.equal(photoPage.number, 1);
  assert.equal(photoPage.hasNext, false);
  assert.equal(photoPage.results.photo[0].id, ingest.photoId);
  const replacementPublic = publicationAssetPath(
    ingest.photoId,
    nextRelease.version,
    replacementVariant.sha256,
  );
  assert.deepEqual(
    Buffer.from(await (await publicGet(replacementPublic)).arrayBuffer()),
    replacementExport,
  );
  assert.deepEqual(
    (await database.prepare('PRAGMA foreign_key_check').all()).results,
    [],
  );
}
