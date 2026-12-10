import { writeCatalogueBatch, type CatalogueDatabase } from './d1.ts';
import { CatalogueError, invalid } from './model.ts';
import { requiredText, validId } from './validation.ts';
import { visualDistance } from '../photo-review/visual-duplicate.ts';

export const importLimit = 30;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const visualDigest = /^[0-9a-f]{16}$/;
const maxVisualDistance = 5;

interface ImportInput {
  id: string;
  title: string;
  hash: string;
  visualHash: string | null;
}

export interface ImportItem extends ImportInput {
  duplicateId: string | null;
  possibleId: string | null;
  possibleTitle: string | null;
  state: 'waiting' | 'attached' | 'cleanup' | 'ready' | 'skipped' | 'review';
}

export interface ImportBatch {
  id: string;
  items: ImportItem[];
}

export const latestImport =
  'SELECT id FROM photo_import_batches ORDER BY sequence DESC LIMIT 1';

async function readItems(db: CatalogueDatabase, id: string) {
  const { results } = await db
    .prepare(
      `SELECT item.photo_id AS id,item.title,item.source_sha256 AS hash,item.visual_hash AS visualHash,
      item.duplicate_photo_id AS duplicateId,item.possible_photo_id AS possibleId,item.possible_title AS possibleTitle,
      CASE
        WHEN item.duplicate_photo_id IS NOT NULL OR item.duplicate_decision='skip' THEN 'skipped'
        WHEN pub.photo_id IS NOT NULL THEN 'ready'
        WHEN ready.photo_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM photo_draft_attachments WHERE photo_id=item.photo_id AND state='retired'
        ) THEN 'cleanup'
        WHEN ready.photo_id IS NOT NULL AND p.draft_revision IS NOT NULL THEN 'ready'
        WHEN p.discarded_draft_revision IS NOT NULL THEN 'skipped'
        WHEN item.possible_photo_id IS NOT NULL AND item.duplicate_decision IS NULL THEN 'review'
        WHEN EXISTS (SELECT 1 FROM photo_draft_attachments WHERE photo_id=item.photo_id AND state='attached') THEN 'attached'
        ELSE 'waiting'
      END AS state
      FROM photo_import_items item
      LEFT JOIN photos p ON p.id=item.photo_id
      LEFT JOIN photo_ready_sets ready ON ready.photo_id=item.photo_id
      LEFT JOIN published_photos pub ON pub.photo_id=item.photo_id
      WHERE item.batch_id=? ORDER BY item.position`,
    )
    .bind(id)
    .all<ImportItem>();
  return { id, items: results };
}

export async function readLatestPhotoImport(db: CatalogueDatabase) {
  const batch = await db.prepare(latestImport).first<{ id: string }>();
  return batch ? readItems(db, batch.id) : null;
}

async function possibleMatches(db: CatalogueDatabase, entries: ImportInput[]) {
  if (!entries.some((entry) => entry.visualHash))
    return entries.map(() => null);
  const { results: recent } = await db
    .prepare(
      `WITH recent AS MATERIALIZED (SELECT id,sequence FROM photo_import_batches ORDER BY sequence DESC LIMIT 12)
    SELECT item.photo_id AS id,item.title,item.source_sha256 AS hash,item.visual_hash AS visualHash
    FROM recent JOIN photo_import_items item ON item.batch_id=recent.id
    JOIN photos p ON p.id=item.photo_id
    WHERE item.visual_hash IS NOT NULL AND
      (EXISTS (SELECT 1 FROM photo_ready_sets ready WHERE ready.photo_id=p.id AND p.draft_revision IS NOT NULL)
        OR EXISTS (SELECT 1 FROM catalogue_live_photos live WHERE live.photo_id=p.id))
    ORDER BY recent.sequence DESC,item.position`,
    )
    .all<ImportInput>();
  return entries.map((entry, index) => {
    if (!entry.visualHash) return null;
    let distance = maxVisualDistance + 1;
    let match: { id: string; title: string } | null = null;
    for (const candidate of [...entries.slice(0, index), ...recent]) {
      if (!candidate.visualHash || candidate.hash === entry.hash) continue;
      const difference = visualDistance(entry.visualHash, candidate.visualHash);
      if (difference < distance) {
        distance = difference;
        match = { id: candidate.id, title: candidate.title };
      }
    }
    return match;
  });
}

export async function decidePossibleDuplicate(
  db: CatalogueDatabase,
  body: object,
) {
  if (
    !('id' in body) ||
    typeof body.id !== 'string' ||
    !('photoId' in body) ||
    typeof body.photoId !== 'string' ||
    !('decision' in body) ||
    (body.decision !== 'keep' && body.decision !== 'skip')
  )
    invalid('Choose whether to keep or skip the possible duplicate.');
  validId(body.id);
  validId(body.photoId);
  const chosen = await db
    .prepare(
      `UPDATE photo_import_items SET duplicate_decision=?3
    WHERE batch_id=?1 AND photo_id=?2 AND possible_photo_id IS NOT NULL AND duplicate_photo_id IS NULL
      AND (duplicate_decision IS NULL OR duplicate_decision=?3)
    RETURNING photo_id`,
    )
    .bind(body.id, body.photoId, body.decision)
    .first();
  if (!chosen)
    throw new CatalogueError(
      'conflict',
      'That possible duplicate changed. Reopen the import.',
    );
  return readItems(db, body.id);
}

export async function startPhotoImport(db: CatalogueDatabase, body: unknown) {
  if (
    !body ||
    typeof body !== 'object' ||
    !('id' in body) ||
    !('items' in body)
  )
    invalid('Supply a photo import batch.');
  const { id, items } = body;
  if (
    typeof id !== 'string' ||
    !uuid.test(id) ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > importLimit
  )
    invalid('Choose between 1 and 30 photos for a new import.');
  const entries: ImportInput[] = items.map((item: ImportInput) => {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !uuid.test(item.id) ||
      typeof item.hash !== 'string' ||
      !digest.test(item.hash)
    )
      invalid('Invalid photo import entry.');
    if (
      item.visualHash != null &&
      (typeof item.visualHash !== 'string' ||
        !visualDigest.test(item.visualHash))
    )
      invalid('Invalid visual fingerprint.');
    return {
      id: item.id,
      title: requiredText(item.title, 300),
      hash: item.hash,
      visualHash: item.visualHash ?? null,
    };
  });
  if (
    new Set(entries.map((item) => item.id)).size !== entries.length ||
    new Set(entries.map((item) => item.hash)).size !== entries.length
  )
    invalid('Choose each photo only once.');
  const json = JSON.stringify(entries);
  const hashBytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json)),
  );
  const fingerprint = Array.from(hashBytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  const current = await db
    .prepare(
      'SELECT request_sha256 AS hash FROM photo_import_batches WHERE id=?',
    )
    .bind(id)
    .first<{ hash: string }>();
  if (current?.hash === fingerprint) return readItems(db, id);
  if (current)
    throw new CatalogueError(
      'conflict',
      'This import already has a different photo selection.',
    );
  const matches = await possibleMatches(db, entries);
  await writeCatalogueBatch(db, [
    db
      .prepare(
        `INSERT INTO photo_import_batches (id,request_sha256,created_at)
      SELECT ?1,?2,?3
      WHERE NOT EXISTS (SELECT 1 FROM json_each(?4) entry JOIN photos p ON p.id=json_extract(entry.value,'$.id'))
      ON CONFLICT(id) DO NOTHING`,
      )
      .bind(id, fingerprint, Date.now(), json),
    db
      .prepare(
        `INSERT INTO photo_import_items (batch_id,position,photo_id,source_sha256,title,duplicate_photo_id,visual_hash,possible_photo_id,possible_title)
      SELECT ?1,entry.key,json_extract(entry.value,'$.id'),json_extract(entry.value,'$.hash'),json_extract(entry.value,'$.title'),
        (SELECT job.photo_id FROM catalogue_photo_release_jobs job
          WHERE job.operation='publish' AND json_extract(job.plan_json,'$.sourceSha256')=json_extract(entry.value,'$.hash')
            AND (EXISTS (SELECT 1 FROM photo_ready_sets ready JOIN photos p ON p.id=ready.photo_id WHERE ready.version=job.version AND p.draft_revision IS NOT NULL)
              OR EXISTS (SELECT 1 FROM catalogue_live_photos live WHERE live.version=job.version AND live.photo_id=job.photo_id))
          ORDER BY job.version DESC LIMIT 1),
        json_extract(entry.value,'$.visualHash'),
        json_extract(?4,'$[' || entry.key || '].id'),
        json_extract(?4,'$[' || entry.key || '].title')
      FROM json_each(?3) entry
      WHERE EXISTS (SELECT 1 FROM photo_import_batches b WHERE b.id=?1 AND b.request_sha256=?2)
        AND NOT EXISTS (SELECT 1 FROM photo_import_items WHERE batch_id=?1)`,
      )
      .bind(id, fingerprint, json, JSON.stringify(matches)),
  ]);
  const batch = await db
    .prepare(
      'SELECT request_sha256 AS hash FROM photo_import_batches WHERE id=?',
    )
    .bind(id)
    .first<{ hash: string }>();
  if (batch?.hash !== fingerprint)
    throw new CatalogueError(
      'conflict',
      'This import ID or photo selection is already in use. Reopen the import and try again.',
    );
  return readItems(db, id);
}
