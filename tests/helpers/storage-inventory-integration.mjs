import assert from 'node:assert/strict';

export async function verifyStorageInventory(
  worker,
  bucket,
  identity,
  assertPrivate,
) {
  const origin = 'https://photos.example.test';
  const route = origin + '/api/owner/storage/inventory';
  const denied = await worker.dispatchFetch(route);
  assert.equal(denied.status, 401);
  assertPrivate(denied);

  const invalid = await worker.dispatchFetch(route + '?cursor=', {
    headers: identity,
  });
  assert.equal(invalid.status, 400);
  assertPrivate(invalid);

  const first = await worker.dispatchFetch(route, { headers: identity });
  assert.equal(first.status, 200);
  assertPrivate(first);
  const baseline = await first.json();
  assert.equal(baseline.nextCursor, null);
  assert(baseline.databaseBytes > 0);
  for (const category of [
    'originals',
    'draftSources',
    'pendingUploads',
    'published',
    'staged',
    'retained',
    'manifests',
  ])
    assert(baseline.totals[category].objects > 0, category);

  const files = new Map(
    Array.from({ length: 132 }, (_, index) => [
      `legacy-inventory-fixture-${String(index).padStart(3, '0')}.JPEG`,
      new Uint8Array(index + 1),
    ]),
  );
  const unknownKey = `published-jpegs/no-catalogue-entry/1/${'f'.repeat(64)}.jpg`;
  files.set(unknownKey, new Uint8Array(19));
  for (const [key, bytes] of files) await bucket.put(key, bytes);
  const totals = Object.fromEntries(
    Object.keys(baseline.totals).map((category) => [
      category,
      { bytes: 0, objects: 0 },
    ]),
  );
  let cursor = null;
  let pages = 0;
  do {
    const url = new URL(route);
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await worker.dispatchFetch(url, { headers: identity });
    assert.equal(response.status, 200, await response.clone().text());
    assertPrivate(response);
    const text = await response.text();
    assert.doesNotMatch(text, /legacy-inventory-fixture|no-catalogue-entry/);
    const page = JSON.parse(text);
    assert.equal(page.databaseBytes > 0, pages === 0);
    for (const [category, usage] of Object.entries(page.totals)) {
      totals[category].bytes += usage.bytes;
      totals[category].objects += usage.objects;
    }
    if (page.nextCursor) assert.notEqual(page.nextCursor, cursor);
    cursor = page.nextCursor;
    assert(++pages <= 4);
  } while (cursor);
  assert(pages > 1);
  assert.deepEqual(totals, {
    ...baseline.totals,
    rootJpegs: {
      bytes: baseline.totals.rootJpegs.bytes + (132 * 133) / 2,
      objects: baseline.totals.rootJpegs.objects + 132,
    },
    unaccounted: {
      bytes: baseline.totals.unaccounted.bytes + 19,
      objects: baseline.totals.unaccounted.objects + 1,
    },
  });
  for (const key of files.keys()) assert(await bucket.head(key));

  const page = await worker.dispatchFetch(origin + '/dashboard/storage', {
    headers: identity,
  });
  assert.equal(page.status, 200);
  assertPrivate(page);
  const html = await page.text();
  for (const label of [
    'Storage usage',
    'Private originals',
    'Cloudflare D1 catalogue',
    'Bucket-root JPEGs',
    'Run one cleanup pass',
  ])
    assert.match(html, new RegExp(label));
}
