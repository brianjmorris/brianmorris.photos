import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { CatalogueRepository } from '../src/catalogue/repository.ts';
import { stageReleaseArtifact } from '../src/catalogue/release-artifacts.ts';
import {
  MAX_RELEASE_PROJECTION_STATEMENTS,
  ReleaseRepository,
} from '../src/catalogue/releases.ts';
import { readPublicCollection } from '../src/discovery/reader.ts';
import {
  applyLocalMigrations,
  createLocalCatalogue,
} from './helpers/catalogue.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const encode = (value) =>
  new TextEncoder().encode(JSON.stringify(value)).buffer;
const json = (version, items, schema = 2) => encode({ version, schema, items });
const code = (expected) => (error) => error.code === expected;
const artifact = (name) => ({
  name,
  schemaVersion: 2,
  maxBytes: 1024,
  maxItems: 3,
});

describe('versioned publication on disposable D1 and R2', () => {
  let local, releases, catalogue, photoId;
  const baseline = {
    version: 1,
    baseVersion: null,
    restoresVersion: null,
    activatedAt: 0,
    artifacts: [],
  };
  const statement = (sql, ...bindings) =>
    local.db.prepare(sql).bind(...bindings);
  const caption = (value, id = 1) =>
    statement(
      'UPDATE release_test_documents SET caption=? WHERE id=?',
      value,
      id,
    );
  const search = async (value) =>
    (
      await statement(
        'SELECT rowid FROM release_test_search WHERE release_test_search MATCH ?',
        value,
      ).all()
    ).results.map(({ rowid }) => rowid);
  const visible = () =>
    statement(`SELECT a.version,d.caption
    FROM catalogue_active_release a CROSS JOIN release_test_documents d WHERE a.singleton=1 AND d.id=1`).first();
  const begin = async (requestId, options = {}) =>
    releases.begin({
      requestId,
      baseVersion: (await releases.active()).version,
      projectionSha256: sha(requestId),
      steps: [],
      artifacts: [],
      ...options,
    });
  const ready = async (requestId, options = {}) =>
    releases.seal((await begin(requestId, options)).version);
  const activate = (candidate, statements, repository = releases) =>
    repository.activate(
      candidate.version,
      {
        sha256: candidate.projectionSha256,
        statements,
      },
      local.artifacts,
    );

  before(async () => {
    local = await createLocalCatalogue({ releaseArtifacts: true });
    await applyLocalMigrations(local.db, '0011_draft_photo_cleanup_runs.sql');
    catalogue = new CatalogueRepository(local.db);
    const photo = await catalogue.createPhoto();
    photoId = photo.photoId;
    await catalogue.savePhotoMetadataDraft(photoId, 1, {
      title: 'Existing public photo',
    });
    await statement(
      'INSERT INTO published_photos (photo_id,photo_revision,first_published_at) VALUES (?,2,100)',
      photoId,
    ).run();
    await applyLocalMigrations(local.db);
    releases = new ReleaseRepository(local.db);
    await local.db.batch([
      statement(
        'CREATE TABLE release_test_documents (id INTEGER PRIMARY KEY, caption TEXT NOT NULL CHECK (length(caption)>0)) STRICT',
      ),
      statement('CREATE VIRTUAL TABLE release_test_search USING fts5(caption)'),
      statement(`CREATE TRIGGER release_test_insert AFTER INSERT ON release_test_documents
        BEGIN INSERT INTO release_test_search (rowid,caption) VALUES (NEW.id,NEW.caption); END`),
      statement(`CREATE TRIGGER release_test_update AFTER UPDATE ON release_test_documents BEGIN
        DELETE FROM release_test_search WHERE rowid=OLD.id;
        INSERT INTO release_test_search (rowid,caption) VALUES (NEW.id,NEW.caption);
      END`),
      ...Array.from({ length: MAX_RELEASE_PROJECTION_STATEMENTS }, (_, index) =>
        statement(
          'INSERT INTO release_test_documents VALUES (?,?)',
          index + 1,
          'Initial caption',
        ),
      ),
    ]);
  });

  after(async () => local?.close());

  it('initializes a positive version on a populated upgrade without changing existing publication', async () => {
    assert.deepEqual(await releases.active(), baseline);
    assert.deepEqual(await releases.getActivated(1), baseline);
    const response = await local.fetch('https://example.test/active-release');
    assert.deepEqual(await response.json(), baseline);
    assert.equal(
      (await catalogue.getPublishedPhotoMetadata(photoId)).title,
      'Existing public photo',
    );
    assert.deepEqual(
      (await statement('PRAGMA foreign_key_check').all()).results,
      [],
    );
    const output = await readPublicCollection(
      {
        readWindow: async () => ({
          status: 'not_found',
          version: baseline.version,
        }),
      },
      {
        collection: { kind: 'tag', id: 'baseline' },
        version: baseline.version,
      },
    );
    assert.deepEqual(output, { ok: false, error: { code: 'not_found' } });
  });

  it('resumes checkpoints and immutable uploads and seals only a complete release', async () => {
    const plan = {
      requestId: 'prepared-artifacts',
      baseVersion: (await releases.active()).version,
      projectionSha256: sha('candidate-projection'),
      steps: ['index', 'validate'],
      artifacts: [artifact('graph')],
    };
    const candidate = await releases.begin(plan);
    assert.equal(
      (await releases.begin({ ...plan, steps: ['validate', 'index'] })).version,
      candidate.version,
    );
    await assert.rejects(
      releases.begin({ ...plan, projectionSha256: sha('different') }),
      code('conflict'),
    );
    await assert.rejects(releases.seal(candidate.version), code('conflict'));
    await assert.rejects(
      activate(candidate, [caption('would leak')]),
      code('conflict'),
    );
    assert.equal(
      await releases.getCheckpoint(candidate.version, 'index'),
      null,
    );
    const first = await releases.checkpoint(candidate.version, 'index', 0, {
      cursor: 'next-page',
      complete: false,
    });
    assert.deepEqual(
      await new ReleaseRepository(local.db).getCheckpoint(
        candidate.version,
        'index',
      ),
      first,
    );
    assert.deepEqual(
      await releases.checkpoint(candidate.version, 'index', 0, {
        cursor: 'next-page',
        complete: false,
      }),
      first,
    );
    await assert.rejects(
      releases.checkpoint(candidate.version, 'index', 0, {
        cursor: 'other-page',
        complete: false,
      }),
      code('conflict'),
    );
    await assert.rejects(
      releases.checkpoint(candidate.version, 'omitted', 0, {
        cursor: null,
        complete: true,
      }),
      code('conflict'),
    );
    await releases.checkpoint(candidate.version, 'index', 1, {
      cursor: null,
      complete: true,
    });
    await releases.checkpoint(candidate.version, 'validate', 0, {
      cursor: null,
      complete: true,
    });
    await assert.rejects(releases.seal(candidate.version), code('conflict'));
    for (const payload of [
      json(candidate.version + 1, []),
      json(candidate.version, [], 9),
      json(candidate.version, [1, 2, 3, 4]),
      new Uint8Array([0xff]).buffer,
      encode({
        version: candidate.version,
        schema: 2,
        items: [],
        private: true,
      }),
      new ArrayBuffer(1025),
    ]) {
      await assert.rejects(
        stageReleaseArtifact(
          releases,
          local.artifacts,
          candidate.version,
          'graph',
          payload,
        ),
        code('invalid_input'),
      );
    }
    assert.equal((await local.artifacts.list()).objects.length, 0);
    const payload = json(candidate.version, [{ label: 'Public graph' }]);
    const stage = () =>
      stageReleaseArtifact(
        releases,
        local.artifacts,
        candidate.version,
        'graph',
        payload,
      );
    const failRecord = {
      getCandidate: releases.getCandidate.bind(releases),
      recordArtifact() {
        throw new Error('Interrupted before manifest write');
      },
    };
    await assert.rejects(
      stageReleaseArtifact(
        failRecord,
        local.artifacts,
        candidate.version,
        'graph',
        payload,
      ),
      /interrupted/i,
    );
    assert.equal(
      (await releases.getCandidate(candidate.version)).artifacts.length,
      0,
    );
    assert.equal((await local.artifacts.list()).objects.length, 1);
    const graph = await stage();
    assert.deepEqual(await stage(), graph);
    assert.equal(graph.sha256, sha(Buffer.from(payload)));
    assert.deepEqual(
      await (await local.artifacts.get(graph.key)).arrayBuffer(),
      payload,
    );
    await assert.rejects(
      stageReleaseArtifact(
        releases,
        local.artifacts,
        candidate.version,
        'graph',
        json(candidate.version, []),
      ),
      code('conflict'),
    );
    const sealed = await releases.seal(candidate.version);
    assert.deepEqual(await releases.seal(candidate.version), sealed);
    await assert.rejects(
      releases.checkpoint(candidate.version, 'index', 2, {
        cursor: 'cannot reopen',
        complete: false,
      }),
      code('conflict'),
    );
    await assert.rejects(
      statement(
        'UPDATE catalogue_release_artifacts SET item_count=2 WHERE release_version=?',
        candidate.version,
      ).run(),
      /catalogue_release_conflict/,
    );
    assert.equal(await releases.getActivated(candidate.version), null);
    await local.artifacts.delete(graph.key);
    await assert.rejects(
      activate(sealed, [caption('missing artifact')]),
      code('conflict'),
    );
    assert.deepEqual(await visible(), {
      version: baseline.version,
      caption: 'Initial caption',
    });
    assert.equal((await stage()).key, graph.key);
    const live = await activate(sealed, [caption('Verified candidate')]);
    assert.deepEqual(await releases.active(), live);
    assert.deepEqual(live.artifacts, [graph]);
    assert.deepEqual(await visible(), {
      version: candidate.version,
      caption: 'Verified candidate',
    });
    assert.deepEqual(await search('verified'), [1]);
  });

  it('rolls back a late failing batch across public photo rows, search and activation', async () => {
    const previous = await releases.active();
    const beforeFailure = await visible();
    const draft = await catalogue.savePhotoMetadataDraft(photoId, 2, {
      title: 'Approved later photo',
    });
    const candidate = await ready('late-write-failure');
    const changePhoto = statement(
      'UPDATE published_photos SET photo_revision=? WHERE photo_id=?',
      draft.revision,
      photoId,
    );
    await assert.rejects(
      activate(candidate, [
        changePhoto,
        caption('Transient caption'),
        caption(''),
      ]),
      /CHECK constraint failed/,
    );
    assert.deepEqual(await releases.active(), previous);
    assert.deepEqual(await visible(), beforeFailure);
    assert.equal(await releases.getActivated(candidate.version), null);
    assert.deepEqual(await search('transient'), []);
    assert.equal(
      (await catalogue.getPublishedPhotoMetadata(photoId)).title,
      'Existing public photo',
    );
    const applied = await activate(candidate, [
      changePhoto,
      caption('Approved atomic caption'),
    ]);
    assert.equal(
      (await catalogue.getPublishedPhotoMetadata(photoId)).title,
      'Approved later photo',
    );
    assert.deepEqual(await visible(), {
      version: applied.version,
      caption: 'Approved atomic caption',
    });
    assert.deepEqual(await search('atomic'), [1]);
  });

  it('rejects a prepared photo revision replaced by a newer draft', async () => {
    const previous = await visible();
    const current = await catalogue.getPhotoDraft(photoId);
    const obsolete = await catalogue.savePhotoMetadataDraft(
      photoId,
      current.revision,
      { title: 'Obsolete draft' },
    );
    const candidate = await ready('draft-advanced');
    await catalogue.savePhotoMetadataDraft(photoId, obsolete.revision, {
      title: 'Replacement draft',
    });
    await assert.rejects(
      activate(candidate, [
        caption('Stale draft should not leak'),
        statement(
          'UPDATE published_photos SET photo_revision=? WHERE photo_id=?',
          obsolete.revision,
          photoId,
        ),
      ]),
      code('conflict'),
    );
    assert.deepEqual(await visible(), previous);
    assert.equal(await releases.getActivated(candidate.version), null);
    assert.deepEqual(await search('leak'), []);
    assert.equal(
      (await catalogue.getPublishedPhotoMetadata(photoId)).title,
      'Approved later photo',
    );
  });

  it('allows one competing release and safely replays an acknowledged or interrupted activation', async () => {
    const [alpha, beta] = await Promise.all([
      ready('concurrent-alpha'),
      ready('concurrent-beta'),
    ]);
    const attempts = await Promise.allSettled([
      activate(alpha, [caption('horizon')]),
      activate(beta, [caption('glacier')]),
    ]);
    assert.equal(
      attempts.filter(({ status }) => status === 'fulfilled').length,
      1,
    );
    const won = attempts[0].status === 'fulfilled';
    const winner = won ? alpha : beta;
    const loser = won ? beta : alpha;
    const live = await releases.active();
    assert.equal(live.version, winner.version);
    assert.deepEqual(await visible(), {
      version: winner.version,
      caption: won ? 'horizon' : 'glacier',
    });
    await assert.rejects(activate(loser, [caption('stale')]), code('conflict'));
    await assert.rejects(
      releases.begin({
        requestId: 'stale-base',
        baseVersion: loser.baseVersion,
        projectionSha256: sha('stale'),
        steps: [],
        artifacts: [],
      }),
      code('conflict'),
    );
    assert.deepEqual(
      await activate(winner, [caption('must never replay')]),
      live,
    );

    const candidate = await ready('lost-reply');
    const proxy = new ReleaseRepository({
      prepare: local.db.prepare.bind(local.db),
      async batch(statements) {
        await local.db.batch(statements);
        throw new Error('Activation reply was dropped');
      },
    });
    await assert.rejects(
      activate(candidate, [caption('Committed exactly once')], proxy),
      /reply was dropped/i,
    );
    assert.equal(
      (await activate(candidate, [caption('incorrect replay')])).version,
      candidate.version,
    );
    assert.deepEqual(await visible(), {
      version: candidate.version,
      caption: 'Committed exactly once',
    });
  });

  it('prepares a rollback from a retained artifact and activates it as a new version', async () => {
    const preserved = await begin('rollback-source', {
      artifacts: [artifact('snapshot')],
    });
    const snapshot = await stageReleaseArtifact(
      releases,
      local.artifacts,
      preserved.version,
      'snapshot',
      json(preserved.version, [{ caption: 'Retained north' }]),
    );
    await activate(await releases.seal(preserved.version), [
      caption('Retained north'),
    ]);
    const newer = await ready('rollback-base');
    await activate(newer, [caption('Changed south')]);
    assert.deepEqual(
      (await releases.getActivated(preserved.version)).artifacts,
      [snapshot],
    );
    const { items } = await (await local.artifacts.get(snapshot.key)).json();
    const restored = await begin('rollback-request', {
      restoresVersion: preserved.version,
      artifacts: [artifact('snapshot')],
    });
    const restoredArtifact = await stageReleaseArtifact(
      releases,
      local.artifacts,
      restored.version,
      'snapshot',
      json(restored.version, items),
    );
    await assert.rejects(
      activate(await releases.seal(restored.version), [
        caption(items[0].caption),
        caption(''),
      ]),
      /CHECK constraint failed/,
    );
    assert.deepEqual(await visible(), {
      version: newer.version,
      caption: 'Changed south',
    });
    const live = await activate(restored, [caption(items[0].caption)]);
    assert(live.version > newer.version);
    assert.equal(live.restoresVersion, preserved.version);
    assert.equal(live.baseVersion, newer.version);
    assert.deepEqual(live.artifacts, [restoredArtifact]);
    assert.deepEqual(await visible(), {
      version: live.version,
      caption: 'Retained north',
    });
    assert.deepEqual(await search('north'), [1]);
    assert.deepEqual(await search('south'), []);
  });

  it('bounds the activation batch and applies the supported number of synthetic changes', async (t) => {
    const candidate = await ready('bounded-projection');
    const statements = Array.from(
      { length: MAX_RELEASE_PROJECTION_STATEMENTS },
      (_, index) => caption('Bounded release', index + 1),
    );
    await assert.rejects(
      activate(candidate, [...statements, caption('too many')]),
      code('invalid_input'),
    );
    assert.equal(await releases.getActivated(candidate.version), null);
    const started = performance.now();
    const live = await activate(candidate, statements);
    t.diagnostic(
      `${statements.length} one-row projection changes plus FTS and pointer, disposable runtime ${(performance.now() - started).toFixed(1)} ms`,
    );
    assert.equal(
      (await search('bounded')).length,
      MAX_RELEASE_PROJECTION_STATEMENTS,
    );
    assert.equal((await releases.active()).version, live.version);
  });
});
