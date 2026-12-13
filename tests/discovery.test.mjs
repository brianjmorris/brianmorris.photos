import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { describe, it } from 'node:test';
import {
  readPublicCollection,
  normalizeCollectionQuery,
  prepareDiscoveryWindow,
} from '../src/discovery/reader.ts';
import {
  browseWindowSql,
  readPublishedBrowse,
} from '../src/discovery/published.ts';
import { CatalogueRepository } from '../src/catalogue/repository.ts';
import { CollectionRepository } from '../src/catalogue/collections.ts';
import { photoQueryForTags } from '../src/discovery/selection.ts';
import {
  applyLocalMigrations,
  createLocalCatalogue,
} from './helpers/catalogue.mjs';
import { discoverySource, seedDiscovery } from './helpers/discovery.mjs';
import { seedCatalogue } from './helpers/catalogue-fixtures.mjs';
import { attachBrowseFixtures } from './helpers/published-browse.mjs';
import { readRelatedCollections } from '../src/discovery/related-collections.ts';
import { readPublicGraph } from '../src/discovery/graph-catalogue.ts';
import {
  graphNeighborhoodHref,
  graphStartingNode,
  overlapGroups,
  overlapKey,
  readGraphConnectionCursor,
} from '../src/discovery/graph.ts';
import { graphLabelOpacities } from '../src/flow/graph-labels.ts';
import {
  faceSpherePoint,
  graphEmphasis,
  graphWeights,
  initialGraphRotation,
  layoutSphere,
  layoutSphericalGraph,
  projectGraph,
  rotateSphere,
} from '../src/flow/graph-layout.ts';
import {
  readCategorySearchPage,
  readGraphNamePage,
  readSearchLexicon,
  readSearchResults,
} from '../src/discovery/search-catalogue.ts';
import {
  findPublicSearch,
  publicSearchHref,
  readSearchPageRequest,
  searchPageLinks,
} from '../src/discovery/search.ts';
import { indexingAllowed, jsonLdText } from '../src/discovery/page-metadata.ts';
import {
  sitemapIndex,
  sitemapPage,
  sitemapPageSize,
} from '../src/discovery/sitemap.ts';

const request = (overrides = {}) => ({
  version: 1,
  collection: { kind: 'tag', id: 'tag' },
  ...overrides,
});
const error = (code, currentVersion) => ({
  ok: false,
  error: { code, ...(currentVersion ? { currentVersion } : {}) },
});
const preview = (i) => ({
  photoId: `photo-${i}`,
  revision: 1,
  firstPublishedAt: 100 + i,
  title: null,
  altText: null,
});
const ready = (items, extra = {}) => ({
  status: 'ready',
  version: 1,
  items,
  hasNewer: false,
  hasOlder: true,
  ...extra,
});

it('keeps editorial JSON-LD inside its script and requires the canonical host and launch flag', () => {
  const text = '</script><script>test</script> & Québec\u2028';
  const serialized = jsonLdText({ text });
  assert.doesNotMatch(serialized, /<|\u2028/);
  assert.deepEqual(JSON.parse(serialized), { text });
  const site = new URL('https://brianmorris.photos/');
  assert(indexingAllowed(site, site, 'enabled'));
  assert(!indexingAllowed(site, site, undefined));
  assert(
    !indexingAllowed(new URL('https://example.workers.dev/'), site, 'enabled'),
  );
});

it('ranks exact names and aliases before normalized word prefixes', () => {
  const rows = [
    { kind: 'tag', id: 'prefix', name: 'Tromsø Harbour', count: 10 },
    {
      kind: 'tag',
      id: 'alias',
      name: 'Northern ports',
      aliases: ['Tromsø', 'Tromso Harbour'],
      count: 2,
    },
    { kind: 'tag', id: 'exact', name: 'Tromsø', count: 1 },
    { kind: 'collection', id: 'other', name: 'Harbour at Lofoten', count: 1 },
  ];
  const { tag } = findPublicSearch(rows, '  TROMSO  ');
  assert.deepEqual(
    tag.map(({ id }) => id),
    ['exact', 'alias', 'prefix'],
  );
  assert.equal(tag[1].matchedAlias, 'Tromsø');
  assert.equal(findPublicSearch(rows, 'lof har').collection[0].id, 'other');
  assert.equal(publicSearchHref(rows[3]), '/collections/other');
});

it('groups overlapping nodes without chaining and keeps graph emphasis independent of layout', () => {
  const nodes = ['A', 'B', 'C'].map((id) => ({ id, count: 7 }));
  const counts = new Map([
    ['A\0B', 6],
    ['B\0C', 6],
    ['A\0C', 5],
  ]);
  const groups = overlapGroups(
    nodes,
    (a, b) => counts.get(overlapKey(a.id, b.id)) ?? 0,
  );
  assert.deepEqual(
    groups.map((group) => group.map(({ id }) => id)),
    [['A', 'B'], ['C']],
  );
  const graph = {
    nodes: [...nodes, { id: 'D', count: 1 }],
    edges: [
      [0, 1, 6],
      [1, 2, 6],
    ],
    groups: [[0, 1]],
  };
  const weights = graphWeights(graph);
  const firstFocus = graphEmphasis(weights, 0);
  assert.equal(firstFocus[0], 1);
  assert(firstFocus[1] > firstFocus[2] && firstFocus[2] > firstFocus[3]);
  assert.equal(firstFocus[3], 0);
  const layout = layoutSphericalGraph(graph, weights);
  assert.equal(
    new Set(layout.points.map(({ x, y, z }) => `${x},${y},${z}`)).size,
    4,
  );
  assert.deepEqual(layoutSphericalGraph(graph, weights), layout);
});

it('sizes markers and sets their depth by the number of connections in view', () => {
  const graph = {
    nodes: [100, 2, 10, 1].map((count) => ({ count })),
    edges: [
      [1, 2, 1],
      [1, 3, 1],
    ],
  };
  const { points, radius, markerRadii } = layoutSphericalGraph(
    graph,
    graphWeights(graph),
  );
  assert(markerRadii[1] > markerRadii[2] && markerRadii[2] > markerRadii[0]);
  assert.equal(markerRadii[2], markerRadii[3]);
  const frontDepth = (index) =>
    projectGraph(points, radius, faceSpherePoint(points[index]))[index].depth;
  assert(Math.abs(frontDepth(1) - 1) < 1e-9);
  assert(Math.abs(frontDepth(0) - 0.86) < 1e-9);
  assert(frontDepth(1) > frontDepth(2) && frontDepth(2) > frontDepth(0));
});

it('expands a dense graph while keeping room between nodes', () => {
  const layout = layoutSphere(48);
  const extent = (axis) => {
    const coordinates = layout.map((point) => point[axis]);
    return Math.max(...coordinates) - Math.min(...coordinates);
  };
  for (const axis of ['x', 'y', 'z']) assert(extent(axis) > 750);
  for (const [index, a] of layout.entries()) {
    for (const b of layout.slice(index + 1)) {
      assert(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) * 0.8 > 44);
    }
  }
});

it('rotates a sphere through a full turn and can bring any node to the front', () => {
  const sphere = layoutSphere(3);
  const radius = Math.hypot(sphere[0].x, sphere[0].y, sphere[0].z);
  assert(
    sphere.every(
      ({ x, y, z }) => Math.abs(Math.hypot(x, y, z) - radius) < 1e-9,
    ),
  );
  const forward = projectGraph(sphere, radius, initialGraphRotation);
  const reversed = projectGraph(
    sphere,
    radius,
    rotateSphere(initialGraphRotation, Math.PI, 0),
  );
  assert(Math.abs(forward[0].depth + reversed[0].depth) < 1e-9);
  const fullTurn = projectGraph(
    sphere,
    radius,
    rotateSphere(initialGraphRotation, 2 * Math.PI, 0),
  );
  assert(Math.abs(forward[0].x - fullTurn[0].x) < 1e-9);
  for (const [index, point] of sphere.entries()) {
    const front = projectGraph(sphere, radius, faceSpherePoint(point))[index];
    assert(Math.hypot(front.x, front.y) < 1e-9);
    assert(Math.abs(front.depth - 1) < 1e-9);
  }
});

it('places a collection between its defining tags on the sphere', () => {
  const graph = {
    nodes: Array.from({ length: 12 }, (_, i) => ({
      id: i === 0 ? 'collection:coast' : `tag:${i}`,
      count: 10,
      ...(i === 0 && { definingTags: ['tag:8', 'tag:10'] }),
    })),
    edges: [
      [0, 8, 1],
      [0, 10, 1],
      [0, 1, 8],
    ],
    groups: [],
  };
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const unarranged = layoutSphere(graph.nodes.length);
  const graphLayout = layoutSphericalGraph(graph, graphWeights(graph));
  const { radius, points: layout } = graphLayout;
  const directions = layout.map(({ x, y, z }) => {
    const scale = radius / Math.hypot(x, y, z);
    return { x: x * scale, y: y * scale, z: z * scale };
  });
  assert(
    unarranged.every((slot) =>
      directions.some((point) => dist(point, slot) < 1e-9),
    ),
  );
  const [collection] = layout;
  for (const i of [8, 10]) {
    assert(
      dist(collection, layout[i]) < dist(unarranged[0], unarranged[i]) * 0.65,
    );
  }
  const mean = {
    x: (layout[8].x + layout[10].x) / 2,
    y: (layout[8].y + layout[10].y) / 2,
    z: (layout[8].z + layout[10].z) / 2,
  };
  assert(dist(collection, mean) < dist(collection, layout[1]));
  assert.deepEqual(
    graphLayout,
    layoutSphericalGraph(graph, graphWeights(graph)),
  );
});

it('fades labels as they cross each other, foreground markers, and the viewport edge', () => {
  const marker = (x, y, depth, radius = 8) => ({
    x,
    y,
    depth,
    radius,
    label: {
      left: x - 25,
      right: x + 25,
      top: y + radius + 6,
      bottom: y + radius + 21,
    },
  });
  const viewport = { width: 300, height: 200 };
  const front = marker(70, 45, 0.9);
  const labelAt = (x, depth = 0.6) => marker(x, 45, depth);
  const opacityAt = (x, depth) =>
    graphLabelOpacities([front, labelAt(x, depth)], viewport, [])[1];
  const clear = opacityAt(120);
  const touching = opacityAt(118);
  assert(clear > touching && touching > 0);
  assert.equal(opacityAt(110), 0);
  assert.equal(opacityAt(170), clear);
  assert.equal(opacityAt(120, -0.4), 0);
  assert(opacityAt(269) > 0 && opacityAt(269) < clear);
  assert.deepEqual(
    graphLabelOpacities([front, labelAt(110)], viewport, [1]),
    [0, 1],
  );

  const cross = (depth) =>
    graphLabelOpacities([front, labelAt(110, depth)], viewport, []);
  assert.equal(cross(0.9)[0], cross(0.9)[1]);
  assert(Math.abs(cross(0.899)[0] - cross(0.901)[0]) < 0.02);

  const intersectingDot = marker(120, 60, 0.95);
  const touchingDot = marker(120, 53, 0.95);
  const fadedByDot = (dot) =>
    graphLabelOpacities(
      [labelAt(120), { ...dot, label: labelAt(220).label }],
      viewport,
      [],
    )[0];
  assert(clear > fadedByDot(touchingDot));
  assert(fadedByDot(touchingDot) > fadedByDot(intersectingDot));
});

it('starts with a randomly chosen connected node that has at least three photographs', () => {
  const graph = {
    nodes: [1, 4, 8, 2].map((count) => ({ count })),
    edges: [
      [0, 1, 1],
      [0, 2, 1],
    ],
  };
  assert.equal(
    graphStartingNode(graph, () => 0),
    1,
  );
  assert.equal(
    graphStartingNode(graph, () => 0.99),
    2,
  );
  assert.equal(
    graphStartingNode({ nodes: [{ count: 1 }, { count: 2 }], edges: [] }),
    1,
  );
});

it('pages all 1,004 connections of one published graph node in either direction', async (context) => {
  const local = await createLocalCatalogue();
  try {
    const { db } = local;
    await applyLocalMigrations(db);
    const hub = 'hub';
    const anchor = `tag:${hub}`;
    const neighbors = Array.from(
      { length: 1004 },
      (_, i) => `${i % 2 ? 'a' : 'z'}-${String(i).padStart(4, '0')}`,
    );
    const tags = JSON.stringify([hub, ...neighbors]);
    const photos = [];
    const sharedCounts = new Map();
    for (let offset = 0; offset < neighbors.length; offset += 32) {
      const group = neighbors.slice(offset, offset + 32);
      const shared = offset % 64 === 0 ? 2 : 1;
      for (const id of group) sharedCounts.set(`tag:${id}`, shared);
      for (let repeat = 0; repeat < shared; repeat++) {
        photos.push({
          id: `graph-photo-${photos.length}`,
          firstPublishedAt: 1700000000000 + photos.length,
          tagIds: [hub, ...group],
          metadata: { city: null, region: null, country: null },
        });
      }
    }
    const photoJson = JSON.stringify(photos);
    const statement = (sql, json) => db.prepare(sql).bind(json);
    await db.batch([
      statement(
        'INSERT INTO tags (id, created_at) SELECT value,0 FROM json_each(?)',
        tags,
      ),
      statement(
        "INSERT INTO tag_drafts (tag_id, revision, created_at, name, normalized_name) SELECT value,1,0,'Graph '||value,'graph '||value FROM json_each(?)",
        tags,
      ),
      statement(
        'UPDATE tags SET draft_revision=1 WHERE id IN (SELECT value FROM json_each(?))',
        tags,
      ),
      statement(
        'INSERT INTO published_tags SELECT value,1 FROM json_each(?)',
        tags,
      ),
      statement(
        "INSERT INTO photos (id, created_at) SELECT value->>'id',0 FROM json_each(?)",
        photoJson,
      ),
      statement(
        "INSERT INTO photo_draft_tags SELECT p.value->>'id',1,t.value FROM json_each(?) p,json_each(p.value,'$.tagIds') t",
        photoJson,
      ),
      statement(
        "INSERT INTO photo_drafts SELECT value->>'id',1,0 FROM json_each(?)",
        photoJson,
      ),
      statement(
        "UPDATE photos SET draft_revision=1 WHERE id IN (SELECT value->>'id' FROM json_each(?))",
        photoJson,
      ),
      statement(
        "INSERT INTO published_photos SELECT value->>'id',1,value->>'firstPublishedAt' FROM json_each(?)",
        photoJson,
      ),
      statement(
        "INSERT INTO published_photo_tags SELECT p.value->>'id',1,t.value,p.value->>'firstPublishedAt' FROM json_each(?) p,json_each(p.value,'$.tagIds') t",
        photoJson,
      ),
    ]);
    await attachBrowseFixtures(db, photos);
    const { results: queryPlan } = await db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT first_node FROM catalogue_graph_overlap WHERE second_node=?',
      )
      .bind(anchor)
      .all();
    assert(
      queryPlan.some(({ detail }) =>
        detail.includes('catalogue_graph_overlap_second'),
      ),
    );
    const expected = [...sharedCounts]
      .sort(([a, aCount], [b, bCount]) => bCount - aCount || (a < b ? -1 : 1))
      .map(([id]) => id);
    const ids = (graph) => graph.nodes.slice(1).map(({ id }) => id);
    const first = await readPublicGraph(db, anchor, true);
    const pages = [first];
    assert.equal(first.connectionPage.previous, undefined);
    for (let offset = 47; offset < expected.length; offset += 47) {
      const next = pages.at(-1).connectionPage.next;
      const href = new URL(
        graphNeighborhoodHref(anchor, next),
        'https://example.test',
      );
      const cursor = readGraphConnectionCursor(href.searchParams);
      assert.deepEqual(cursor, next);
      const page = await readPublicGraph(db, anchor, true, cursor);
      assert.equal(page.nodes[0].id, anchor);
      assert.deepEqual(ids(page), expected.slice(offset, offset + 47));
      const byNeighbor = new Map(
        page.edges.flatMap(([a, b, shared]) =>
          a === 0
            ? [[page.nodes[b].id, shared]]
            : b === 0
              ? [[page.nodes[a].id, shared]]
              : [],
        ),
      );
      assert.deepEqual(
        ids(page).map((id) => byNeighbor.get(id)),
        ids(page).map((id) => sharedCounts.get(id)),
      );
      pages.push(page);
    }
    const last = pages.at(-1);
    assert.equal(last.connectionPage.next, undefined);
    let page = last;
    for (const expectedPage of pages.slice(0, -1).reverse()) {
      assert(page.connectionPage.previous);
      page = await readPublicGraph(
        db,
        anchor,
        true,
        page.connectionPage.previous,
      );
      assert.deepEqual(ids(page), ids(expectedPage));
    }
    assert.equal(page.connectionPage.previous, undefined);
    for (const cursor of [
      { ...first.connectionPage.next, version: first.version + 1 },
      { ...first.connectionPage.next, node: 'tag:missing-cursor' },
    ]) {
      assert.deepEqual(await readPublicGraph(db, anchor, true, cursor), first);
    }
    assert.equal(
      readGraphConnectionCursor(
        new URLSearchParams({
          after: 'tag:one',
          before: 'tag:two',
          v: '1',
        }),
      ),
      undefined,
    );
    assert.deepEqual(pages.flatMap(ids), expected);
    const found = await readGraphNamePage(db, 'Graph', {
      number: 1,
      version: null,
    });
    assert.equal(found.results.tag.length, 20);
    assert(found.hasNext);
    const foundNext = await readGraphNamePage(db, 'Graph', {
      number: 2,
      version: found.version,
    });
    assert(
      foundNext.results.tag.every(
        ({ id }) => !found.results.tag.some((node) => node.id === id),
      ),
    );
    const exact = await readGraphNamePage(db, 'Graph z-1002', {
      number: 1,
      version: null,
    });
    const overview = await readPublicGraph(db);
    assert.equal(exact.results.tag[0].id, 'z-1002');
    assert(!overview.nodes.some(({ id }) => id === 'tag:z-1002'));
    context.diagnostic(
      `1,005 published graph nodes, 1,004 connections, ${pages.length} bounded views.`,
    );
  } finally {
    await local.close();
  }
});

it('projects published graph counts and related groups through backfill and withdrawal', async () => {
  const local = await createLocalCatalogue();
  try {
    const { db } = local;
    await applyLocalMigrations(db, '0023_public_editorial_search.sql');
    const catalogue = new CatalogueRepository(db);
    const collections = new CollectionRepository(db);
    const tags = [];
    for (const name of [
      'Kelp walks',
      'Tidal pools',
      'Headlands',
      'Rock shelves',
      'Forest',
      'Private graph tag',
    ]) {
      const tag = await catalogue.createTag({ name });
      tags.push(tag.tagId);
      if (name !== 'Private graph tag')
        await db
          .prepare('INSERT INTO published_tags VALUES (?,1)')
          .bind(tag.tagId)
          .run();
    }
    const [a, b, c, d, e] = tags;
    const photos = [];
    for (const tagIds of [
      [a, b, d],
      [a, b, d],
      [a, b, d],
      [a, b, c, d],
      [b, c],
      [e],
    ]) {
      const draft = await catalogue.createPhoto(tagIds);
      const firstPublishedAt = 1000 + photos.length;
      const id = draft.photoId;
      await db.batch([
        db
          .prepare('INSERT INTO published_photos VALUES (?,1,?)')
          .bind(id, firstPublishedAt),
        ...tagIds.map((tag) =>
          db
            .prepare('INSERT INTO published_photo_tags VALUES (?,1,?,?)')
            .bind(id, tag, firstPublishedAt),
        ),
      ]);
      const metadata =
        photos.length < 4
          ? { city: 'Acton', region: 'Ontario', country: 'Canada' }
          : {
              city: 'Acton',
              region: 'Massachusetts',
              country: 'United States',
            };
      photos.push({ id, tagIds, firstPublishedAt, metadata });
    }
    await attachBrowseFixtures(db, photos);
    const published = [];
    for (const [name, tagIds] of [
      ['Low tide', [a, b]],
      ['Rock pools', [a, d]],
      ['The headlands', [b, c]],
    ]) {
      const collection = await collections.createDraft({
        name,
        tagIds,
        notes: '',
        featuredOrder: null,
        coverPhotoId: null,
      });
      await db
        .prepare('INSERT INTO published_collections VALUES (?,1)')
        .bind(collection.collectionId)
        .run();
      published.push({ ...collection, tagIds });
    }
    await applyLocalMigrations(db);

    const [lowTide, rockPools] = published;
    const placeKeys = new Map(
      (
        await db
          .prepare('SELECT id,place_key FROM catalogue_browse_places')
          .all()
      ).results.map(({ id, place_key }) => [id, JSON.parse(place_key)]),
    );
    function assertCounts(graph, live) {
      const sets = graph.nodes.map((node) => {
        const [kind, identity] = node.id.split(':');
        if (kind === 'place') {
          const [level, ...fields] = placeKeys.get(identity);
          const keys = ['place', 'city', 'region', 'country'];
          return new Set(
            live
              .filter(({ metadata }) =>
                fields.every(
                  (field, index) =>
                    index < level ||
                    (metadata[keys[index]] ?? '').toLowerCase() === field,
                ),
              )
              .map(({ id }) => id),
          );
        }
        const filter =
          kind === 'tag'
            ? [identity]
            : published.find((item) => item.collectionId === identity).tagIds;
        return new Set(
          live
            .filter(({ tagIds }) => filter.every((tag) => tagIds.includes(tag)))
            .map(({ id }) => id),
        );
      });
      const expected = new Map();
      for (const [index, node] of graph.nodes.entries()) {
        assert.equal(node.count, sets[index].size);
        for (let other = index + 1; other < graph.nodes.length; other++) {
          const shared = [...sets[index]].filter((photo) =>
            sets[other].has(photo),
          ).length;
          if (shared)
            expected.set(overlapKey(node.id, graph.nodes[other].id), shared);
        }
      }
      const actual = new Map(
        graph.edges.map(([first, second, shared]) => [
          overlapKey(graph.nodes[first].id, graph.nodes[second].id),
          shared,
        ]),
      );
      assert.deepEqual(actual, expected);
    }
    const graph = await readPublicGraph(db);
    assert.equal(graph.version, 1);
    assert.equal(graph.nodes.filter(({ kind }) => kind !== 'place').length, 8);
    assert(!JSON.stringify(graph).includes('Private graph tag'));
    assertCounts(graph, photos);
    for (const node of graph.nodes.filter(
      ({ kind }) => kind === 'collection',
    )) {
      const definition = published.find(
        ({ collectionId }) => node.id === `collection:${collectionId}`,
      );
      assert.deepEqual(
        node.definingTags,
        definition.tagIds.map((id) => `tag:${id}`).sort(),
      );
    }
    const focused = await readPublicGraph(db, `tag:${d}`, true);
    assert.equal(focused.around, `tag:${d}`);
    assert.equal(focused.nodes[0].id, focused.around);
    assertCounts(focused, photos);
    const locationPage = await readGraphNamePage(db, 'Acton', {
      number: 1,
      version: null,
    });
    assert.equal(locationPage.results.place.length, 2);
    assert.equal(locationPage.results.tag.length, 0);
    const acton = locationPage.results.place.find(({ context }) =>
      context.includes('Ontario'),
    );
    const locations = await readPublicGraph(db, `place:${acton.id}`, true);
    const actonNode = locations.nodes[0];
    const ontario = locations.nodes.find(
      ({ id }) => id === actonNode.parentPlace,
    );
    const canada = locations.nodes.find(({ id }) => id === ontario.parentPlace);
    assert.deepEqual(
      [actonNode.name, ontario.name, canada.name],
      ['Acton', 'Ontario', 'Canada'],
    );
    assertCounts(locations, photos);
    assert.deepEqual(await readPublicGraph(db, `tag:${tags[5]}`, true), graph);
    assert(
      graph.groups.some(
        (group) =>
          group.length === 2 &&
          group.every((index) => graph.nodes[index].kind === 'collection'),
      ),
    );
    const [related] = await readRelatedCollections(db, photos[0].id, 1);
    assert.equal(related.name, lowTide.name);
    assert.equal(related.alternatives[0].name, rockPools.name);

    await db.batch(
      photos
        .slice(0, 2)
        .map(({ id }) =>
          db
            .prepare('DELETE FROM catalogue_live_photos WHERE photo_id=?')
            .bind(id),
        ),
    );
    const withdrawn = await readPublicGraph(db);
    assertCounts(withdrawn, photos.slice(2));
    assert(
      withdrawn.groups.every((group) =>
        group.every((index) => withdrawn.nodes[index].kind === 'tag'),
      ),
    );
    assert.equal((await readRelatedCollections(db, photos[2].id, 1)).length, 2);

    await db
      .prepare('INSERT INTO catalogue_live_photos VALUES (?,?)')
      .bind(photos[0].id, 2)
      .run();
    const restored = await readPublicGraph(db);
    assertCounts(restored, [photos[0], ...photos.slice(2)]);
    assert(
      restored.groups.some((group) =>
        group.every((index) => restored.nodes[index].kind === 'collection'),
      ),
    );
  } finally {
    await local.close();
  }
});

it('backfills and seeks the live browse projection with indexed, release-bound windows', async (context) => {
  const local = await createLocalCatalogue();
  try {
    const { db } = local;
    await applyLocalMigrations(db, '0013_photo_publication.sql');
    const fixture = await seedCatalogue(db, 1000, { dense: true });
    const [legacy, ...active] = fixture.expected;
    const testCaptions = [
      'Québec blue heron',
      'Amber kestrel',
      'A creek below the coastal forest after several days of rain in the hills overlooking the village',
      'Forest above a coastal trail',
      'Coastal forestry',
    ];
    await attachBrowseFixtures(
      db,
      active.map((photo, index) =>
        index < testCaptions.length
          ? {
              ...photo,
              metadata: { caption: testCaptions[index] },
            }
          : photo,
      ),
    );
    await applyLocalMigrations(db, '0022_gallery_metadata_drafts.sql');
    const scoped = { kind: 'tag', id: fixture.tags[0].id };
    const old = await readPublishedBrowse(db, scoped);
    const expected = (photos) => photos.map(({ id }) => id);
    assert(old.ok);
    assert.deepEqual(expected(old.photos), expected(active.slice(0, 7)));
    assert.equal(old.previousCursor, null);
    assert(old.nextCursor);
    assert(!JSON.stringify(old).includes('do-not-project'));
    assert.equal(old.photos[0].places[0].name, 'Saint-Pierre');
    assert.match(
      old.photos[0].thumbnail.src,
      new RegExp('^/photos/' + active[0].id + '/image/2/'),
    );
    const next = await readPublishedBrowse(db, scoped, {
      cursor: old.nextCursor,
    });
    assert.deepEqual(expected(next.photos), expected(active.slice(7, 14)));
    const previous = await readPublishedBrowse(db, scoped, {
      cursor: next.previousCursor,
    });
    assert.deepEqual(expected(previous.photos), expected(old.photos));
    assert.equal(previous.opensNewerEdge, true);
    const anchorPhotoId = active[55].id;
    const anchored = await readPublishedBrowse(db, scoped, { anchorPhotoId });
    assert.deepEqual(expected(anchored.photos), expected(active.slice(52, 59)));
    assert.deepEqual(
      await readPublishedBrowse(db, scoped, { anchorPhotoId: legacy.id }),
      error('not_found'),
    );

    const locations = (
      await db
        .prepare(
          'SELECT id,parents FROM catalogue_browse_places WHERE name=? ORDER BY parents',
        )
        .bind('Saint-Pierre')
        .all()
    ).results;
    assert.equal(locations.length, 2);
    assert.notEqual(locations[0].id, locations[1].id);
    const place = { kind: 'place', id: locations[1].id };
    const city = await readPublishedBrowse(db, place);
    assert.equal(city.view.name, 'Saint-Pierre, West, Canada');
    const places = active.filter((_, index) => index % 101 === 0);
    assert.deepEqual(expected(city.photos), expected(places.slice(0, 7)));
    const ids = [fixture.tags[0].id, fixture.tags[3].id];
    const combination = { kind: 'tags', ids };
    const intersection = await readPublishedBrowse(db, combination);
    const matches = active.filter(({ tagIds }) =>
      ids.every((id) => tagIds.includes(id)),
    );
    assert.deepEqual(
      expected(intersection.photos),
      expected(matches.slice(0, 7)),
    );
    const save = new CollectionRepository(db);
    const editorial = await save.createDraft({
      tagIds: ids,
      name: 'Published selection',
      notes: 'Approved collection notes for Published selection',
      featuredOrder: null,
      coverPhotoId: null,
    });
    await db
      .prepare('INSERT INTO published_collections VALUES (?,?)')
      .bind(editorial.collectionId, editorial.revision)
      .run();
    await applyLocalMigrations(db);
    const [captionMatch] = (await readSearchResults(db, 'queb her')).photo;
    assert.equal(captionMatch.id, active[0].id);
    assert.equal(captionMatch.excerpt, 'Québec blue heron');
    assert.equal(publicSearchHref(captionMatch), `/photos/${active[0].id}`);
    const expectedEditorialOrder = active.slice(2, 5).map(({ id }) => id);
    const captionRelevance = await readSearchResults(db, 'coastal forest');
    assert.deepEqual(
      captionRelevance.photo.map(({ id }) => id),
      expectedEditorialOrder,
    );
    const focusedRelevance = await readCategorySearchPage(
      db,
      'coastal forest',
      'photo',
      {
        number: 1,
        version: null,
      },
    );
    assert.deepEqual(
      focusedRelevance.results.photo.map(({ id }) => id),
      expectedEditorialOrder,
    );
    const singleWord = (await readSearchResults(db, 'forest', 'photo')).photo;
    assert.deepEqual(
      new Set(singleWord.slice(0, 2).map(({ id }) => id)),
      new Set(expectedEditorialOrder.slice(0, 2)),
    );
    assert.equal(singleWord[2].id, expectedEditorialOrder[2]);
    assert.deepEqual(
      (await readSearchResults(db, 'queb OR kestrel')).photo,
      [],
    );
    assert.deepEqual((await readSearchResults(db, 'do-not-project')).photo, []);
    assert.equal(
      (await readSearchResults(db, 'published caption')).photo.length,
      5,
    );
    const photographs = await readSearchResults(db, 'published', 'photo');
    assert.equal(photographs.photo.length, 20);
    assert.deepEqual(photographs.collection, []);
    const first = { number: 1, version: null };
    const firstPhotos = await readCategorySearchPage(
      db,
      'published',
      'photo',
      first,
    );
    assert.deepEqual(firstPhotos.results.photo, photographs.photo);
    assert(firstPhotos.hasNext);
    const { next: nextSearchUrl } = searchPageLinks(
      'published',
      'photo',
      firstPhotos,
    );
    const nextRequest = readSearchPageRequest(
      new URL(nextSearchUrl, 'https://photos.test').searchParams,
    );
    const secondPhotos = await readCategorySearchPage(
      db,
      'published',
      'photo',
      nextRequest,
    );
    assert.equal(secondPhotos.number, 2);
    assert.equal(secondPhotos.results.photo.length, 20);
    assert.equal(
      new Set(
        [...firstPhotos.results.photo, ...secondPhotos.results.photo].map(
          ({ id }) => id,
        ),
      ).size,
      40,
    );
    assert.equal(
      searchPageLinks('published', 'photo', secondPhotos).previous,
      '/explore?q=published&type=photo',
    );
    assert.deepEqual(
      readSearchPageRequest(new URLSearchParams('page=2000000000000000&v=1')),
      first,
    );
    const [notesMatch] = (await readSearchResults(db, 'approved coll'))
      .collection;
    assert.equal(notesMatch.id, editorial.collectionId);
    assert.equal(notesMatch.count, matches.length);
    assert.equal(notesMatch.excerpt, editorial.notes);
    assert.equal(
      publicSearchHref(notesMatch),
      `/collections/${editorial.collectionId}`,
    );
    const byNameAndNotes = (await readSearchResults(db, 'published sel'))
      .collection;
    assert.deepEqual(
      byNameAndNotes.map(({ id }) => id),
      [editorial.collectionId],
    );
    assert.equal(byNameAndNotes[0].excerpt, editorial.notes);
    const collectionsOnly = await readSearchResults(
      db,
      'published',
      'collection',
    );
    assert.deepEqual(
      collectionsOnly.collection.map(({ id }) => id),
      [editorial.collectionId],
    );
    assert.deepEqual(collectionsOnly.photo, []);
    const recognized = await readPublishedBrowse(db, combination);
    assert.equal(recognized.view.name, 'Published selection');
    assert.equal(recognized.view.notes, editorial.notes);
    assert.deepEqual(recognized.items, intersection.items);
    assert.equal(recognized.nextCursor, intersection.nextCursor);
    const selected = recognized.photos[0].id;
    const related = await readRelatedCollections(db, selected, 1);
    assert.equal(related[0].name, 'Published selection');
    assert.deepEqual(related[0].tagIds, ids);
    assert(related[0].previews.length > 0);
    assert(related[0].previews.length <= 3);
    assert(
      related[0].previews.every(
        ({ id }) => id !== selected && matches.some((photo) => photo.id === id),
      ),
    );
    assert.deepEqual(await readRelatedCollections(db, selected, 1, ids), []);
    assert.equal(await readRelatedCollections(db, selected, 10000), null);
    assert.deepEqual(await readRelatedCollections(db, legacy.id, 1), []);

    const otherEditorial = await save.createDraft({
      tagIds: fixture.tags.slice(0, 2).map(({ id }) => id),
      name: 'Northern coast',
      notes: 'Extra references for the Published selection',
      featuredOrder: null,
      coverPhotoId: null,
    });
    await db
      .prepare('INSERT INTO published_collections VALUES (?,?)')
      .bind(otherEditorial.collectionId, otherEditorial.revision)
      .run();
    assert.deepEqual(
      (await readSearchResults(db, 'published sel')).collection.map(
        ({ id }) => id,
      ),
      [editorial.collectionId, otherEditorial.collectionId],
    );
    const denseTags = active.find(({ tagIds }) => tagIds.length === 64).tagIds;
    const noteFixtures = [];
    for (const [index, tag] of denseTags.slice(4, 29).entries()) {
      noteFixtures.push(
        await save.createDraft({
          tagIds: [denseTags[0], tag],
          name: index < 12 ? `Winter marsh ${index}` : `Wetland ${index}`,
          notes:
            index >= 12 && index < 15
              ? `A winter marsh with open water. ${testCaptions[index - 10]}`
              : 'A winter marsh with open water',
          featuredOrder: null,
          coverPhotoId: null,
        }),
      );
    }
    await db.batch(
      noteFixtures.map(({ collectionId, revision }) =>
        db
          .prepare('INSERT INTO published_collections VALUES (?,?)')
          .bind(collectionId, revision),
      ),
    );
    const overview = await readPublicGraph(db);
    assert.equal(overview.nodes.length, 48);
    assert(overview.limited);
    const omitted = denseTags.find(
      (id) => !overview.nodes.some((node) => node.id === `tag:${id}`),
    );
    assert(omitted);
    const neighborhood = await readPublicGraph(db, `tag:${omitted}`);
    assert.equal(neighborhood.nodes.length, 48);
    assert.equal(neighborhood.around, `tag:${omitted}`);
    assert.equal(neighborhood.nodes[0].id, neighborhood.around);
    assert.equal(
      neighborhood.edges.filter(([a, b]) => a === 0 || b === 0).length,
      47,
    );
    const graphBytes = gzipSync(JSON.stringify(overview)).length;
    assert(graphBytes < 100 * 1024);
    context.diagnostic(
      `Graph overview, 48 nodes and ${overview.edges.length} exact overlaps: ${graphBytes} gzip bytes.`,
    );
    const firstCollections = await readCategorySearchPage(
      db,
      'winter marsh',
      'collection',
      first,
    );
    const secondCollections = await readCategorySearchPage(
      db,
      'winter marsh',
      'collection',
      { number: 2, version: firstCollections.version },
    );
    assert(firstCollections.hasNext);
    assert.equal(firstCollections.results.collection.length, 20);
    assert.equal(secondCollections.results.collection.length, 5);
    assert(!secondCollections.hasNext);
    const combined = [
      ...firstCollections.results.collection,
      ...secondCollections.results.collection,
    ];
    assert.equal(new Set(combined.map(({ id }) => id)).size, 25);
    assert(
      combined
        .slice(0, 12)
        .every(
          ({ name, excerpt }) => name.startsWith('Winter marsh') && excerpt,
        ),
    );
    const notesRelevance = await readCategorySearchPage(
      db,
      'coastal forest',
      'collection',
      first,
    );
    assert.deepEqual(
      notesRelevance.results.collection.map(({ id }) => id),
      noteFixtures.slice(12, 15).map(({ collectionId }) => collectionId),
    );
    assert(
      combined
        .slice(12)
        .every(({ name, excerpt }) => name.startsWith('Wetland') && excerpt),
    );

    await db
      .prepare('INSERT INTO tag_public_aliases VALUES (?,1,?,?)')
      .bind(scoped.id, 'Havné', 'havné')
      .run();
    await new CatalogueRepository(db).createTag({
      name: 'Private search tag',
    });
    const lexicon = await readSearchLexicon(db);
    assert(lexicon.complete);
    assert.equal(lexicon.version, 1);
    assert.doesNotMatch(
      JSON.stringify(lexicon),
      /Private search tag|Approved collection notes|do-not-project/,
    );
    const search = (query) => findPublicSearch(lexicon.entries, query);
    assert.equal(search('havne').tag[0].id, scoped.id);
    assert.equal(search('havne').tag[0].matchedAlias, 'Havné');
    assert.equal(
      search('published sel').collection[0].id,
      editorial.collectionId,
    );
    assert.equal(search('published sel').collection[0].count, matches.length);
    const cityResults = search('saint pierre').place;
    assert.deepEqual(
      cityResults.map(({ context }) => context),
      ['East, Canada', 'West, Canada'],
    );
    assert.equal(search('saint pierre west').place[0].id, place.id);
    assert.deepEqual(
      await readSearchResults(db, 'saint pierre'),
      search('saint pierre'),
    );
    assert.equal(search('fixture').tag.length, 5);
    const tagsOnly = await readSearchResults(db, 'fixture', 'tag');
    assert.equal(tagsOnly.tag.length, 20);
    assert.deepEqual(tagsOnly.photo, []);
    const editedNotes = await save.saveDraft(
      editorial.collectionId,
      editorial.revision,
      {
        ...editorial,
        notes: 'Fresh alpine context',
      },
    );
    assert.deepEqual(
      (await readSearchResults(db, 'alpine context')).collection,
      [],
    );
    assert.equal(
      (await readSearchResults(db, 'approved coll')).collection[0].excerpt,
      editorial.notes,
    );
    await db
      .prepare(
        'UPDATE published_collections SET collection_revision=? WHERE collection_id=?',
      )
      .bind(editedNotes.revision, editorial.collectionId)
      .run();
    assert.deepEqual(
      (await readSearchResults(db, 'approved coll')).collection,
      [],
    );
    assert.equal(
      (await readSearchResults(db, 'alpine context')).collection[0].excerpt,
      editedNotes.notes,
    );
    context.diagnostic(
      'Search lexicon gzip bytes on the 1,000-photo fixture: ' +
        gzipSync(JSON.stringify(lexicon)).length,
    );

    const origin = 'https://brianmorris.photos';
    const sitemap = await sitemapIndex(db, origin);
    const sitemapCount = [...sitemap.matchAll(/<sitemap>/g)].length;
    assert(sitemapCount >= 2);
    const shards = await Promise.all(
      Array.from({ length: sitemapCount }, (_, i) =>
        sitemapPage(db, origin, i + 1),
      ),
    );
    assert(
      shards.every(
        (shard) => [...shard.matchAll(/<url>/g)].length <= sitemapPageSize,
      ),
    );
    const addresses = shards.flatMap((shard) =>
      [...shard.matchAll(/<url><loc>([^<]+)<\/loc>/g)].map(([, loc]) => loc),
    );
    assert.equal(new Set(addresses).size, addresses.length);
    assert.equal(
      addresses.filter((url) => url.startsWith(origin + '/photos/')).length,
      active.length,
    );
    assert(!addresses.includes(origin + '/photos/' + legacy.id));
    assert(
      addresses.includes(
        origin + '/explore?' + new URLSearchParams({ tags: ids.join(',') }),
      ),
    );
    assert.deepEqual(
      await readPublishedBrowse(db, place, { cursor: old.nextCursor }),
      error('invalid_cursor'),
    );

    const measurements = [];
    for (const input of [
      { collection: scoped },
      { collection: scoped, anchorPhotoId },
      { collection: scoped, cursor: old.nextCursor },
      { collection: scoped, cursor: next.previousCursor },
      { collection: place },
      photoQueryForTags(ids),
    ]) {
      const { request } = prepareDiscoveryWindow({ ...input, limit: 7 });
      const { sql, bindings } = browseWindowSql(request);
      const plan = (
        await db
          .prepare('EXPLAIN QUERY PLAN ' + sql)
          .bind(...bindings)
          .all()
      ).results
        .map(({ detail }) => detail)
        .join('\n');
      assert.match(plan, /USING (?:COVERING )?INDEX catalogue_browse_by_order/);
      assert.doesNotMatch(
        plan,
        /SCAN (?:m|catalogue_browse_members|published_photos)\b/,
      );
      const execution = await db
        .prepare(sql)
        .bind(...bindings)
        .all();
      assert(execution.results.length <= 9);
      measurements.push(execution.meta.rows_read);
    }
    // The intersection intentionally picks photos with up to 64 published
    // tags. Hydration includes those approved chip records for the filmstrip.
    assert(
      Math.max(...measurements.slice(0, -1)) < 300,
      JSON.stringify(measurements),
    );
    assert(measurements.at(-1) < 750, JSON.stringify(measurements));
    context.diagnostic(
      'Production browse SQL rows read per seven-photo window: ' +
        measurements.join(', '),
    );

    await db.batch([
      db.prepare(`INSERT INTO catalogue_releases
        (version,request_id,base_version,projection_sha256,steps_json,artifacts_json,created_at,sealed_at)
        VALUES(10001,'browse-test-withdraw',1,printf('%064d',0),'[]','[]',0,0)`),
      db
        .prepare('DELETE FROM catalogue_live_photos WHERE photo_id=?')
        .bind(active[0].id),
      db
        .prepare(
          `INSERT INTO catalogue_photo_release_jobs VALUES (
        10001,?,'publish',printf('%064d',0),
        (SELECT json_set(j.plan_json,'$.snapshot.metadata.city','New place',
          '$.snapshot.metadata.caption','Silver osprey')
         FROM catalogue_photo_release_jobs j JOIN catalogue_live_photos l ON l.version=j.version WHERE l.photo_id=?)
      )`,
        )
        .bind(active[1].id, active[1].id),
      db
        .prepare(
          'UPDATE catalogue_live_photos SET version=10001 WHERE photo_id=?',
        )
        .bind(active[1].id),
      db.prepare('INSERT INTO catalogue_release_activations VALUES(10001,1)'),
      db.prepare(
        'UPDATE catalogue_active_release SET version=10001 WHERE singleton=1',
      ),
    ]);
    assert.deepEqual(
      await readPublishedBrowse(db, scoped, { cursor: old.nextCursor }),
      error('refresh_required', 10001),
    );
    assert.deepEqual(
      await readPublishedBrowse(db, scoped, { anchorPhotoId: active[0].id }),
      error('not_found'),
    );
    const refreshed = await readPublishedBrowse(db, scoped);
    assert.equal(refreshed.photos[0].id, active[1].id);
    assert.equal(refreshed.photos[0].places[0].name, 'New place');
    assert.match(refreshed.photos[0].thumbnail.src, /\/image\/10001\//);
    assert.equal((await readSearchLexicon(db)).version, 10001);
    const restarted = await readCategorySearchPage(
      db,
      'published',
      'photo',
      nextRequest,
    );
    assert.equal(restarted.number, 1);
    assert.equal(restarted.version, 10001);
    assert.deepEqual(
      restarted,
      await readCategorySearchPage(db, 'published', 'photo', first),
    );
    assert.deepEqual((await readSearchResults(db, 'queb her')).photo, []);
    assert.deepEqual((await readSearchResults(db, 'amber kestrel')).photo, []);
    assert.deepEqual(
      (await readSearchResults(db, 'silv osp')).photo.map(({ id }) => id),
      [active[1].id],
    );
    assert.equal(
      (await readSearchResults(db, 'new place')).place[0].name,
      'New place',
    );
    const merged = (
      await Promise.all(
        Array.from({ length: sitemapCount }, (_, i) =>
          sitemapPage(db, origin, i + 1),
        ),
      )
    ).join('');
    assert(!merged.includes('/photos/' + active[0].id));
    assert(
      merged.includes(
        `<loc>${origin}/photos/${active[1].id}</loc><lastmod>1970-01-01T00:00:00.001Z</lastmod>`,
      ),
    );
    assert.deepEqual(
      (await db.prepare('PRAGMA foreign_key_check').all()).results,
      [],
    );
    await db
      .prepare('DELETE FROM published_collections WHERE collection_id=?')
      .bind(editorial.collectionId)
      .run();
    assert.deepEqual(
      (await readSearchResults(db, 'published sel')).collection.map(
        ({ id }) => id,
      ),
      [otherEditorial.collectionId],
    );
    assert.deepEqual(
      (await readSearchResults(db, 'alpine context')).collection,
      [],
    );

    // Overflow the browser lexicon and verify that server search reaches the
    // last page and the following entity type.
    await db.batch([
      db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1600)
        INSERT INTO catalogue_browse_places (id,place_key,name,parents)
        SELECT printf('search-place-%04d',n),printf('search-place-%04d',n),printf('Synthetic Place %04d',n),'[]' FROM seq`),
      db.prepare(
        `INSERT INTO catalogue_browse_counts SELECT 'place',id,1 FROM catalogue_browse_places WHERE id GLOB 'search-place-*'`,
      ),
    ]);
    assert.deepEqual(await readSearchLexicon(db), {
      version: 10001,
      entries: [],
      complete: false,
    });
    assert.equal(
      (await readSearchResults(db, 'Synthetic Place 1600')).place[0].id,
      'search-place-1600',
    );
    assert.equal((await readSearchResults(db, 'havne')).tag[0].id, scoped.id);
    const lastPlaces = await readCategorySearchPage(
      db,
      'Synthetic Place',
      'place',
      { number: 80, version: 10001 },
    );
    assert.equal(lastPlaces.results.place.length, 20);
    assert.equal(lastPlaces.results.place.at(-1).id, 'search-place-1600');
    assert(!lastPlaces.hasNext);
  } finally {
    await local.close();
  }
});

describe('portable public discovery contracts', () => {
  it('canonicalizes filter sets without mixing tag/group/place identities', () => {
    const query = normalizeCollectionQuery(
      request({
        collection: { kind: 'place', id: 'tag' },
        filters: { tagIds: ['b', 'a', 'b'], placeId: 'region' },
      }),
    );
    assert.deepEqual(query, {
      collection: { kind: 'place', id: 'tag' },
      filters: { tagIds: ['a', 'b'], placeId: 'region' },
      sort: 'first-published-desc',
    });
  });

  it('rejects malformed, excessive, conflicting, and unsupported requests before querying', async () => {
    const source = {
      readWindow() {
        assert.fail('Invalid request reached source');
      },
    };
    for (const input of [
      null,
      request({ version: 0 }),
      request({ version: 1.1 }),
      request({ limit: 0 }),
      request({ limit: 51 }),
      request({ limit: null }),
      request({ collection: { kind: 'synthetic-place', id: 'a' } }),
      request({ collection: { kind: 'tag', id: "x' OR 1=1" } }),
      request({ sort: 'capture-date' }),
      request({ filters: [] }),
      request({ filters: { unknown: 'ignored-filter' } }),
      request({ filters: { tagIds: null } }),
      request({ filters: { placeId: null } }),
      request({ filters: { tagIds: Array(65).fill('a') } }),
      request({ filters: { placeId: '' } }),
      request({ cursor: 'a', anchorPhotoId: 'photo-1' }),
      request({ anchorPhotoId: '' }),
    ]) {
      assert.deepEqual(
        await readPublicCollection(source, input),
        error('invalid_request'),
      );
    }
    for (const cursor of [
      '',
      '!',
      'a'.repeat(4097),
      btoa('{}'),
      btoa('null'),
    ]) {
      assert.deepEqual(
        await readPublicCollection(source, request({ cursor })),
        error('invalid_cursor'),
      );
    }
  });

  it('binds cursors to version, collection kind/id, normalized filters, sort, and direction', async () => {
    const source = {
      async readWindow() {
        return ready([preview(2)]);
      },
    };
    const first = await readPublicCollection(
      source,
      request({ filters: { tagIds: ['b', 'a'] } }),
    );
    let captured;
    await readPublicCollection(
      {
        async readWindow(value) {
          captured = value;
          return ready([preview(1)]);
        },
      },
      request({
        cursor: first.nextCursor,
        filters: { tagIds: ['a', 'b', 'a'] },
      }),
    );
    assert.equal(captured.seek.direction, 'older');
    assert.deepEqual(captured.seek.position, {
      firstPublishedAt: 102,
      photoId: 'photo-2',
    });
    for (const changed of [
      { version: 2 },
      { collection: { kind: 'group', id: 'tag' } },
      { collection: { kind: 'tag', id: 'other' } },
      { filters: { tagIds: ['a'] } },
      { filters: { tagIds: ['a', 'b'], placeId: 'p' } },
    ]) {
      assert.deepEqual(
        await readPublicCollection(
          source,
          request({
            filters: { tagIds: ['a', 'b'] },
            cursor: first.nextCursor,
            ...changed,
          }),
        ),
        error('invalid_cursor'),
      );
    }
    const payload = JSON.parse(
      atob(first.nextCursor.replaceAll('-', '+').replaceAll('_', '/')),
    );
    for (const changed of [
      { schema: 1 },
      { direction: 'sideways' },
      { position: { firstPublishedAt: -1, photoId: 'p' } },
    ]) {
      const cursor = btoa(JSON.stringify({ ...payload, ...changed }))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '');
      assert.deepEqual(
        await readPublicCollection(
          source,
          request({ filters: { tagIds: ['a', 'b'] }, cursor }),
        ),
        error('invalid_cursor'),
      );
    }
  });

  it('returns typed refresh/missing responses and strips private and future source fields', async () => {
    assert.deepEqual(
      await readPublicCollection(
        {
          async readWindow() {
            return ready([preview(1)], { version: 2 });
          },
        },
        request(),
      ),
      error('refresh_required', 2),
    );
    assert.deepEqual(
      await readPublicCollection(
        {
          async readWindow() {
            return { status: 'not_found', version: 1 };
          },
        },
        request(),
      ),
      error('not_found'),
    );
    const page = await readPublicCollection(
      {
        async readWindow() {
          return ready([
            {
              ...preview(1),
              originalFilename: 'private-marker',
              sourceId: 'private-marker',
              privateLocation: { latitude: 42 },
              unexpectedFutureField: 'private-marker',
            },
          ]);
        },
      },
      request(),
    );
    assert.deepEqual(page.items, [preview(1)]);
    assert(!JSON.stringify(page).includes('private-marker'));
    assert(!JSON.stringify(page).includes('latitude'));
    assert.equal(page.items.length, 1);
  });

  it('fails closed on source overflow, wrong ordering, missing anchor, or crossed boundaries', async () => {
    for (const items of [
      [preview(1), preview(2)],
      [preview(1), preview(1)],
      Array(25).fill(preview(1)),
    ]) {
      await assert.rejects(
        readPublicCollection(
          {
            async readWindow() {
              return ready(items);
            },
          },
          request(),
        ),
      );
    }
    await assert.rejects(
      readPublicCollection(
        {
          async readWindow() {
            return ready([preview(1)]);
          },
        },
        request({ anchorPhotoId: 'missing' }),
      ),
    );
    const source = {
      async readWindow() {
        return ready([preview(1)]);
      },
    };
    const page = await readPublicCollection(source, request());
    await assert.rejects(
      readPublicCollection(source, request({ cursor: page.nextCursor })),
      /keyset boundary/,
    );
    await assert.rejects(
      readPublicCollection(
        {
          async readWindow() {
            throw new Error('database unavailable');
          },
        },
        request(),
      ),
      /database unavailable/,
    );
  });

  it('keeps the portable runtime small and independent of catalogue/provider/UI code', async (context) => {
    let source = '';
    for (const file of ['contracts.ts', 'reader.ts'])
      source += await readFile(
        new URL(`../src/discovery/${file}`, import.meta.url),
        'utf8',
      );
    assert.doesNotMatch(
      source,
      /from ['"](?:react|.*catalogue|.*cloudflare|node:)/,
    );
    const bytes = gzipSync(source).length;
    assert(bytes < 10_000);
    context.diagnostic(
      `Contract source gzip baseline (not a client bundle): ${bytes} bytes.`,
    );
  });
});

describe('collection context uses the ordinary tag-filtered photo view', () => {
  it('has identical pages, order, cursors and anchors when Name/Notes are added or changed', async () => {
    const local = await createLocalCatalogue();
    try {
      await applyLocalMigrations(local.db);
      const fixture = await seedDiscovery(local.db, 1000);
      const source = discoverySource(local.db);
      const tags = fixture.tags.slice(0, 2).map((t) => t.id);
      const query = { version: 1, ...photoQueryForTags(tags) };
      const ordinary = await readPublicCollection(source, query);
      const repository = new CollectionRepository(local.db);
      assert.equal(await repository.recognizePublished(tags), null);
      const c = await repository.createDraft({
        tagIds: [...tags].reverse(),
        name: null,
        notes: 'Context for these tags',
        featuredOrder: null,
        coverPhotoId: null,
      });
      await local.db
        .prepare(
          'INSERT INTO published_collections (collection_id, collection_revision) VALUES (?, 1)',
        )
        .bind(c.collectionId)
        .run();
      const context = await repository.recognizePublished(tags);
      const decoratedQuery = {
        version: 1,
        ...photoQueryForTags(context.tagIds),
      };
      assert.deepEqual(query, decoratedQuery);
      assert.deepEqual(
        await readPublicCollection(source, decoratedQuery),
        ordinary,
      );
      const next = { ...query, cursor: ordinary.nextCursor };
      assert.deepEqual(
        await readPublicCollection(source, next),
        await readPublicCollection(source, {
          ...decoratedQuery,
          cursor: ordinary.nextCursor,
        }),
      );
      const anchor = ordinary.items[10].photoId;
      assert.deepEqual(
        await readPublicCollection(source, { ...query, anchorPhotoId: anchor }),
        await readPublicCollection(source, {
          ...decoratedQuery,
          anchorPhotoId: anchor,
        }),
      );
      await repository.saveDraft(c.collectionId, 1, {
        ...c,
        name: 'A name without Notes',
        notes: '',
      });
      await local.db
        .prepare(
          'UPDATE published_collections SET collection_revision = 2 WHERE collection_id = ?',
        )
        .bind(c.collectionId)
        .run();
      assert.equal(
        (await repository.recognizePublished(tags)).name,
        'A name without Notes',
      );
      assert.deepEqual(
        await readPublicCollection(source, decoratedQuery),
        ordinary,
      );
      const many = fixture.tags.slice(0, 64).map((t) => t.id);
      const result = await readPublicCollection(source, {
        version: 1,
        ...photoQueryForTags(many),
      });
      assert(result.ok);
      assert(
        result.items.every(
          (p) =>
            fixture.expected.find((photo) => photo.id === p.photoId).tagIds
              .length === 64,
        ),
      );
      assert(
        source.build({
          version: 1,
          query: normalizeCollectionQuery({
            version: 1,
            ...photoQueryForTags(many),
          }),
          limit: 24,
          seek: { kind: 'start' },
        }).values.length < 10,
      );
    } finally {
      await local.close();
    }
  });
});

for (const size of [1000, 10000]) {
  describe(`${size} synthetic photos: public discovery D1 contract qualification`, () => {
    it('qualifies bounded pages, reverse navigation, deep anchors, prepared groups/places, privacy and query cost', async (context) => {
      const local = await createLocalCatalogue();
      try {
        const db = local.db;
        await applyLocalMigrations(db);
        const fixture = await seedDiscovery(db, size);
        const source = discoverySource(db);
        const base = request({
          collection: { kind: 'tag', id: fixture.tags[0].id },
        });
        const ids = (result) => {
          assert.equal(result.ok, true);
          return result.items.map((row) => row.photoId);
        };
        const first = await readPublicCollection(source, base);
        assert.deepEqual(
          ids(first),
          fixture.expected.slice(0, 24).map((p) => p.id),
        );
        assert.equal(first.previousCursor, null);
        assert.deepEqual(
          ids(await readPublicCollection(source, { ...base, limit: 50 })),
          fixture.expected.slice(0, 50).map((p) => p.id),
        );
        assert(fixture.expected.some((p) => p.tagIds.length === 64));
        const second = await readPublicCollection(source, {
          ...base,
          cursor: first.nextCursor,
        });
        assert.deepEqual(
          ids(second),
          fixture.expected.slice(24, 48).map((p) => p.id),
        );
        assert.deepEqual(
          ids(
            await readPublicCollection(source, {
              ...base,
              cursor: second.previousCursor,
            }),
          ),
          ids(first),
        );
        const anchorIndex = Math.floor(fixture.expected.length * 0.8);
        const anchored = await readPublicCollection(source, {
          ...base,
          anchorPhotoId: fixture.expected[anchorIndex].id,
        });
        assert.deepEqual(
          ids(anchored),
          fixture.expected
            .slice(anchorIndex - 11, anchorIndex + 13)
            .map((p) => p.id),
        );
        assert.deepEqual(
          ids(
            await readPublicCollection(source, {
              ...base,
              limit: 1,
              anchorPhotoId: fixture.expected[anchorIndex].id,
            }),
          ),
          [fixture.expected[anchorIndex].id],
        );
        const last = await readPublicCollection(source, {
          ...base,
          anchorPhotoId: fixture.expected.at(-1).id,
        });
        assert.equal(last.nextCursor, null);
        assert.equal(last.items.at(-1).photoId, fixture.expected.at(-1).id);
        assert.deepEqual(
          await readPublicCollection(source, {
            ...base,
            anchorPhotoId: 'missing',
          }),
          error('not_found'),
        );

        const union = fixture.expected.filter(
          (p) =>
            p.tagIds.includes(fixture.tags[1].id) ||
            p.tagIds.includes(fixture.tags[2].id),
        );
        assert.deepEqual(
          ids(
            await readPublicCollection(source, {
              ...base,
              collection: { kind: 'group', id: 'overlap' },
              limit: 50,
            }),
          ),
          union.slice(0, 50).map((p) => p.id),
        );
        const intersection = fixture.expected.filter(
          (p) =>
            p.tagIds.includes(fixture.tags[1].id) &&
            p.tagIds.includes(fixture.tags[2].id),
        );
        assert.deepEqual(
          ids(
            await readPublicCollection(source, {
              ...base,
              filters: { tagIds: [fixture.tags[1].id, fixture.tags[2].id] },
            }),
          ),
          intersection.slice(0, 24).map((p) => p.id),
        );
        assert.equal(
          fixture.collections.find((c) => c.id === 'city-a').name,
          fixture.collections.find((c) => c.id === 'city-b').name,
        );
        for (const place of ['region', 'city-a', 'city-b', 'empty']) {
          const expected = new Set(
            fixture.places
              .filter((p) => p.placeId === place)
              .map((p) => p.photoId),
          );
          const page = await readPublicCollection(source, {
            ...base,
            collection: { kind: 'place', id: place },
          });
          assert.deepEqual(
            ids(page),
            fixture.expected
              .filter((p) => expected.has(p.id))
              .slice(0, 24)
              .map((p) => p.id),
          );
          assert.deepEqual(
            ids(
              await readPublicCollection(source, {
                ...base,
                filters: { placeId: place },
              }),
            ),
            ids(page),
          );
          assert(
            source.measurements.at(-1).rowsRead <= 1200,
            `${place} filtering exceeded the fixture query budget`,
          );
        }
        assert.deepEqual(
          await readPublicCollection(source, {
            ...base,
            collection: { kind: 'place', id: 'missing' },
          }),
          error('not_found'),
        );

        // Traverse ties fully at normal scale to expose skips and duplicates.
        if (size === 1000) {
          const collected = [];
          let page = first;
          do {
            collected.push(...ids(page));
            if (!page.nextCursor) break;
            page = await readPublicCollection(source, {
              ...base,
              cursor: page.nextCursor,
            });
          } while (true);
          assert.deepEqual(
            collected,
            fixture.expected.map((p) => p.id),
          );
        }

        // Published revision stays stable when owner metadata changes.
        const catalogue = new CatalogueRepository(db);
        const photoId = first.items[0].photoId;
        await catalogue.savePhotoMetadataDraft(photoId, 1, {
          title: 'private-draft-marker',
          privateLocation: { point: { latitude: 42, longitude: -70 } },
        });
        const publicPage = await readPublicCollection(source, base);
        assert.equal(publicPage.items[0].revision, 1);
        assert.equal(publicPage.items[0].title, null);
        assert(!JSON.stringify(publicPage).includes('private-draft-marker'));
        await db.batch([
          db
            .prepare('DELETE FROM published_photo_tags WHERE photo_id = ?')
            .bind(photoId),
          db
            .prepare('DELETE FROM published_photos WHERE photo_id = ?')
            .bind(photoId),
          db.prepare(
            'UPDATE discovery_test_version SET version = 2 WHERE id = 1',
          ),
        ]);
        assert.deepEqual(
          await readPublicCollection(source, {
            ...base,
            cursor: first.nextCursor,
          }),
          error('refresh_required', 2),
        );
        assert.deepEqual(
          await readPublicCollection(source, {
            ...base,
            version: 2,
            anchorPhotoId: photoId,
          }),
          error('not_found'),
        );
        assert(
          !ids(
            await readPublicCollection(source, { ...base, version: 2 }),
          ).includes(photoId),
        );

        for (const variant of [
          base,
          { ...base, collection: { kind: 'place', id: 'city-b' } },
          { ...base, collection: { kind: 'group', id: 'overlap' } },
          {
            ...base,
            filters: { placeId: 'city-b', tagIds: [fixture.tags[1].id] },
          },
        ]) {
          for (const seek of [
            { kind: 'start' },
            {
              kind: 'keyset',
              direction: 'older',
              position: first.items.at(-1),
            },
            { kind: 'keyset', direction: 'newer', position: second.items[0] },
            { kind: 'anchor', photoId: fixture.expected[anchorIndex].id },
          ]) {
            const query = source.build({
              version: 2,
              query: normalizeCollectionQuery(variant),
              limit: 24,
              seek,
            });
            const plan = (
              await db
                .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
                .bind(...query.values)
                .all()
            ).results
              .map((r) => r.detail)
              .join('\n');
            assert.match(
              plan,
              /USING (?:COVERING )?INDEX discovery_test_members_order/,
            );
            assert.doesNotMatch(
              plan,
              /SCAN (?:m|discovery_test_members|published_photos)\b/,
            );
            assert.doesNotMatch(query.sql, /\bOFFSET\b|COUNT\(/i);
          }
        }
        const timings = [];
        for (let i = 0; i < 12; i++) {
          const start = performance.now();
          await readPublicCollection(source, {
            ...base,
            version: 2,
            anchorPhotoId: fixture.expected[anchorIndex].id,
          });
          timings.push(performance.now() - start);
        }
        const samples = source.measurements.slice(-12);
        assert(
          samples.every((sample) => sample.rowsRead <= 500),
          JSON.stringify(samples),
        );
        const jsonBytes = Buffer.byteLength(JSON.stringify(first));
        const gzipBytes = gzipSync(JSON.stringify(first)).length;
        assert(jsonBytes < 20_000);
        assert(gzipBytes < 5000);
        timings.sort((a, b) => a - b);
        context.diagnostic(
          JSON.stringify({
            fixture: size,
            profile:
              'Windows Node 24; disposable local D1; warm 12 sequential anchor requests; no network/device simulation',
            firstRequestMs: source.measurements[0].ms,
            warmAnchorP95Ms: timings.at(-1),
            anchorRowsRead: samples[0].rowsRead,
            pageItems: first.items.length,
            jsonBytes,
            gzipBytes,
          }),
        );
        assert.deepEqual(
          (await db.prepare('PRAGMA foreign_key_check').all()).results,
          [],
        );
      } finally {
        await local.close();
      }
    });
  });
}
