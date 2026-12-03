import type { CatalogueDatabase } from '../catalogue/d1.ts';
import { CatalogueError, invalid } from '../catalogue/model.ts';
import { ReleaseRepository } from '../catalogue/releases.ts';
import { validId, validRevision } from '../catalogue/validation.ts';

export async function changeCollectionPublication(
  db: CatalogueDatabase,
  form: Record<string, string>,
) {
  const {
    collectionId,
    expectedRevision,
    baseVersion,
    requestId,
    publication,
  } = form;
  if (
    Object.keys(form).some(
      (key) =>
        ![
          'collectionId',
          'expectedRevision',
          'baseVersion',
          'requestId',
          'publication',
        ].includes(key),
    )
  )
    invalid('Unexpected collection publication field.');
  if (publication !== 'publish' && publication !== 'withdraw')
    invalid('Choose a collection publication action.');
  validId(collectionId);
  validId(requestId);
  const revision = Number(expectedRevision);
  const base = Number(baseVersion);
  validRevision(revision);
  validRevision(base);
  const payload = new TextEncoder().encode(
    JSON.stringify(['collection', publication, collectionId, revision]),
  );
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', payload));
  const sha256 = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  const releases = new ReleaseRepository(db);
  const release = await releases.begin({
    requestId,
    baseVersion: base,
    projectionSha256: sha256,
    steps: [],
    artifacts: [],
  });
  if (release.activatedAt !== null) return;

  const publish = publication === 'publish';
  const revisionExists = publish
    ? 'collection_drafts'
    : 'published_collections';
  const revisionColumn = publish ? 'revision' : 'collection_revision';
  const current = await db
    .prepare(
      `SELECT 1 FROM ${revisionExists} WHERE collection_id=? AND ${revisionColumn}=?`,
    )
    .bind(collectionId, revision)
    .first();
  if (!current)
    throw new CatalogueError(
      'conflict',
      'The collection changed. Reload it before publishing or withdrawing.',
    );
  if (release.sealedAt === null) await releases.seal(release.version);
  const statement = publish
    ? db.prepare(`INSERT INTO published_collections (collection_id,collection_revision)
      VALUES (?1,(SELECT revision FROM collection_drafts WHERE collection_id=?1 AND revision=?2))
      ON CONFLICT(collection_id) DO UPDATE SET collection_revision=excluded.collection_revision`)
    : db.prepare(
        'DELETE FROM published_collections WHERE collection_id=? AND collection_revision=?',
      );
  try {
    await releases.activate(release.version, {
      sha256,
      statements: [statement.bind(collectionId, revision)],
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('invalid_published_collection')
    )
      invalid(
        'Add a name or notes and make sure the defining tags and selected cover are published.',
      );
    throw error;
  }
}
