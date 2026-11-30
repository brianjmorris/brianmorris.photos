import {
  writeCatalogueBatch,
  type CatalogueDatabase,
  type CatalogueStatement,
} from './d1.ts';
import { CatalogueError, invalid } from './model.ts';
import {
  releaseArtifactKey,
  verifyStoredArtifact,
  type ReleaseArtifactReader,
} from './release-artifacts.ts';
import { validId, validRevision, validTime } from './validation.ts';

export const MAX_RELEASE_ARTIFACT_BYTES = 1024 * 1024;
export const MAX_RELEASE_ARTIFACT_ITEMS = 10_000;
export const MAX_RELEASE_PROJECTION_STATEMENTS = 24;
const maxRequirements = 12;

export interface ReleaseArtifactRequirement {
  name: string;
  schemaVersion: number;
  maxBytes: number;
  maxItems: number;
}

export interface ReleasePlan {
  requestId: string;
  baseVersion: number;
  projectionSha256: string;
  restoresVersion?: number;
  steps: readonly string[];
  artifacts: readonly ReleaseArtifactRequirement[];
}

interface ReleaseArtifactRecord {
  name: string;
  schemaVersion: number;
  sha256: string;
  bytes: number;
  items: number;
}

export interface ReleaseArtifact extends ReleaseArtifactRecord {
  key: string;
}

export interface ReleaseCheckpoint {
  sequence: number;
  cursor: string | null;
  complete: boolean;
}

export interface ActiveRelease {
  version: number;
  baseVersion: number | null;
  restoresVersion: number | null;
  activatedAt: number;
  artifacts: ReleaseArtifact[];
}

interface ReleaseRow {
  version: number;
  request_id: string;
  base_version: number | null;
  restores_version: number | null;
  projection_sha256: string;
  steps_json: string;
  artifacts_json: string;
  created_at: number;
  sealed_at: number | null;
  activated_at: number | null;
  manifest_json: string;
}

interface CheckpointRow {
  sequence: number;
  cursor: string | null;
  complete: 0 | 1;
}

const releaseColumns = `r.*, activation.activated_at,
  (SELECT json_group_array(json_object('name', name, 'schemaVersion', schema_version,
      'sha256', sha256, 'bytes', byte_length, 'items', item_count))
    FROM (SELECT name, schema_version, sha256, byte_length, item_count
      FROM catalogue_release_artifacts WHERE release_version=r.version ORDER BY name)
  ) AS manifest_json`;

const openRelease = `FROM catalogue_releases r JOIN catalogue_active_release active
  ON active.singleton=1 AND active.version=r.base_version WHERE r.version=?1 AND r.sealed_at IS NULL`;

function conflict(message: string): never {
  throw new CatalogueError('conflict', message);
}

function versionNumber(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    invalid('Invalid release version.');
}

function named(value: string) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(value))
    invalid('Invalid release step or artifact name.');
}

function fingerprint(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    invalid('A SHA-256 fingerprint is required.');
}

function requirements(plan: ReleasePlan) {
  if (
    !Array.isArray(plan.steps) ||
    !Array.isArray(plan.artifacts) ||
    plan.steps.length > maxRequirements ||
    plan.artifacts.length > maxRequirements
  )
    invalid('Too many release steps or artifacts.');
  const steps = [...plan.steps].sort();
  const artifacts = plan.artifacts
    .map(({ name, schemaVersion, maxBytes, maxItems }) => {
      named(name);
      validRevision(schemaVersion);
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > MAX_RELEASE_ARTIFACT_BYTES ||
        !Number.isSafeInteger(maxItems) ||
        maxItems < 0 ||
        maxItems > MAX_RELEASE_ARTIFACT_ITEMS
      )
        invalid('Invalid release artifact limits.');
      return { name, schemaVersion, maxBytes, maxItems };
    })
    .sort((left, right) =>
      left.name < right.name ? -1 : Number(left.name > right.name),
    );
  steps.forEach(named);
  if (
    new Set(steps).size !== steps.length ||
    new Set(artifacts.map(({ name }) => name)).size !== artifacts.length
  )
    invalid('Release step and artifact names must be unique.');
  return { steps, artifacts };
}

function manifest(row: ReleaseRow): ReleaseArtifact[] {
  return (JSON.parse(row.manifest_json) as ReleaseArtifactRecord[]).map(
    (artifact) => ({
      ...artifact,
      key: releaseArtifactKey(row.version, artifact.name, artifact.sha256),
    }),
  );
}

function candidate(row: ReleaseRow) {
  return {
    version: row.version,
    baseVersion: row.base_version!,
    restoresVersion: row.restores_version,
    projectionSha256: row.projection_sha256,
    steps: JSON.parse(row.steps_json) as string[],
    requirements: JSON.parse(
      row.artifacts_json,
    ) as ReleaseArtifactRequirement[],
    artifacts: manifest(row),
    sealedAt: row.sealed_at,
    activatedAt: row.activated_at,
  };
}

function activated(row: ReleaseRow): ActiveRelease {
  if (row.activated_at === null) conflict('The release is not active.');
  return {
    version: row.version,
    baseVersion: row.base_version,
    restoresVersion: row.restores_version,
    activatedAt: row.activated_at,
    artifacts: manifest(row),
  };
}

export class ReleaseRepository {
  private readonly db: CatalogueDatabase;

  constructor(db: CatalogueDatabase) {
    this.db = db;
  }

  private statement(sql: string, ...values: (string | number | null)[]) {
    return this.db.prepare(sql).bind(...values);
  }

  private read(predicate: 'r.version' | 'r.request_id', key: number | string) {
    return this.statement(
      `SELECT ${releaseColumns} FROM catalogue_releases r
      LEFT JOIN catalogue_release_activations activation ON activation.release_version=r.version
      WHERE ${predicate}=?`,
      key,
    );
  }

  private async requireCandidate(version: number) {
    validRevision(version);
    const row = await this.read('r.version', version).first<ReleaseRow>();
    if (!row || row.base_version === null)
      throw new CatalogueError('not_found', 'Release candidate unavailable.');
    return row;
  }

  async active(): Promise<ActiveRelease> {
    const row = await this.db
      .prepare(
        `SELECT ${releaseColumns}
      FROM catalogue_active_release active
      JOIN catalogue_releases r ON r.version=active.version
      JOIN catalogue_release_activations activation ON activation.release_version=r.version
      WHERE active.singleton=1`,
      )
      .first<ReleaseRow>();
    if (!row) throw new Error('Active catalogue release is unavailable.');
    return activated(row);
  }

  async getCandidate(version: number) {
    return candidate(await this.requireCandidate(version));
  }

  async getActivated(version: number): Promise<ActiveRelease | null> {
    validRevision(version);
    const row = await this.read('r.version', version).first<ReleaseRow>();
    return row && row.activated_at !== null ? activated(row) : null;
  }

  async begin(plan: ReleasePlan, now = Date.now()) {
    validId(plan.requestId);
    if (plan.requestId === 'baseline')
      invalid('Choose a new release request ID.');
    validRevision(plan.baseVersion);
    validTime(now);
    fingerprint(plan.projectionSha256);
    const restores = plan.restoresVersion ?? null;
    if (restores !== null) {
      validRevision(restores);
      if (restores >= plan.baseVersion)
        invalid('Choose an earlier activated release to restore.');
    }
    const { steps, artifacts } = requirements(plan);
    const stepsJson = JSON.stringify(steps);
    const artifactsJson = JSON.stringify(artifacts);
    const [, result] = await writeCatalogueBatch(this.db, [
      this.statement(
        `INSERT INTO catalogue_releases
        (request_id,base_version,restores_version,projection_sha256,steps_json,artifacts_json,created_at)
        SELECT ?1,active.version,?3,?4,?5,?6,?7 FROM catalogue_active_release active
        WHERE active.singleton=1 AND active.version=?2
          AND (?3 IS NULL OR EXISTS (SELECT 1 FROM catalogue_release_activations WHERE release_version=?3))
        ON CONFLICT(request_id) DO NOTHING`,
        plan.requestId,
        plan.baseVersion,
        restores,
        plan.projectionSha256,
        stepsJson,
        artifactsJson,
        now,
      ),
      this.read('r.request_id', plan.requestId),
    ]);
    const row = result.results[0] as unknown as ReleaseRow | undefined;
    if (!row)
      conflict(
        'The base release changed or the rollback target is unavailable.',
      );
    if (
      row.base_version !== plan.baseVersion ||
      row.restores_version !== restores ||
      row.projection_sha256 !== plan.projectionSha256 ||
      row.steps_json !== stepsJson ||
      row.artifacts_json !== artifactsJson
    )
      conflict('This request ID already belongs to a different release plan.');
    return candidate(row);
  }

  async checkpoint(
    version: number,
    step: string,
    expectedSequence: number,
    progress: Omit<ReleaseCheckpoint, 'sequence'>,
  ): Promise<ReleaseCheckpoint> {
    validRevision(version);
    named(step);
    versionNumber(expectedSequence);
    if (
      expectedSequence === Number.MAX_SAFE_INTEGER ||
      typeof progress.complete !== 'boolean' ||
      !(
        progress.cursor === null ||
        (typeof progress.cursor === 'string' && progress.cursor.length <= 2048)
      ) ||
      (progress.complete && progress.cursor !== null)
    )
      invalid('Invalid release checkpoint.');
    const sequence = expectedSequence + 1;
    const complete = progress.complete ? 1 : 0;
    const [, result] = await writeCatalogueBatch(this.db, [
      this.statement(
        `INSERT INTO catalogue_release_checkpoints (release_version,step,sequence,cursor,complete)
        SELECT ?1,?2,?3,?4,?5 ${openRelease}
          AND EXISTS (SELECT 1 FROM json_each(r.steps_json) WHERE value=?2)
          AND (?6=0 OR EXISTS (SELECT 1 FROM catalogue_release_checkpoints
            WHERE release_version=?1 AND step=?2 AND sequence=?6 AND complete=0))
        ON CONFLICT(release_version,step) DO UPDATE SET sequence=excluded.sequence,cursor=excluded.cursor,complete=excluded.complete
        WHERE catalogue_release_checkpoints.sequence=?6 AND catalogue_release_checkpoints.complete=0`,
        version,
        step,
        sequence,
        progress.cursor,
        complete,
        expectedSequence,
      ),
      this.statement(
        `SELECT sequence,cursor,complete FROM catalogue_release_checkpoints WHERE release_version=? AND step=?`,
        version,
        step,
      ),
    ]);
    const row = result.results[0] as unknown as CheckpointRow | undefined;
    if (
      row?.sequence !== sequence ||
      row.cursor !== progress.cursor ||
      row.complete !== complete
    )
      conflict('The release step is unavailable or its checkpoint changed.');
    return { sequence, cursor: row.cursor, complete: row.complete === 1 };
  }

  async getCheckpoint(
    version: number,
    step: string,
  ): Promise<ReleaseCheckpoint | null> {
    validRevision(version);
    named(step);
    const row = await this.statement(
      `SELECT sequence,cursor,complete FROM catalogue_release_checkpoints
      WHERE release_version=? AND step=?`,
      version,
      step,
    ).first<CheckpointRow>();
    return row
      ? {
          sequence: row.sequence,
          cursor: row.cursor,
          complete: row.complete === 1,
        }
      : null;
  }

  // Only the artifact writer calls this after it has verified the stored object.
  async recordArtifact(
    version: number,
    artifact: ReleaseArtifactRecord,
  ): Promise<ReleaseArtifact> {
    validRevision(version);
    named(artifact.name);
    validRevision(artifact.schemaVersion);
    fingerprint(artifact.sha256);
    validRevision(artifact.bytes);
    versionNumber(artifact.items);
    const [, result] = await writeCatalogueBatch(this.db, [
      this.statement(
        `INSERT INTO catalogue_release_artifacts (release_version,name,schema_version,sha256,byte_length,item_count)
        SELECT ?1,?2,?3,?4,?5,?6 ${openRelease}
          AND EXISTS (SELECT 1 FROM json_each(r.artifacts_json) requirement
            WHERE json_extract(requirement.value,'$.name')=?2 AND json_extract(requirement.value,'$.schemaVersion')=?3
            AND ?5<=json_extract(requirement.value,'$.maxBytes') AND ?6<=json_extract(requirement.value,'$.maxItems'))
        ON CONFLICT(release_version,name) DO NOTHING`,
        version,
        artifact.name,
        artifact.schemaVersion,
        artifact.sha256,
        artifact.bytes,
        artifact.items,
      ),
      this.statement(
        `SELECT schema_version,sha256,byte_length,item_count FROM catalogue_release_artifacts
        WHERE release_version=? AND name=?`,
        version,
        artifact.name,
      ),
    ]);
    const row = result.results[0];
    if (
      !row ||
      row.schema_version !== artifact.schemaVersion ||
      row.sha256 !== artifact.sha256 ||
      row.byte_length !== artifact.bytes ||
      row.item_count !== artifact.items
    )
      conflict(
        'The artifact is outside the plan, already recorded differently, or the release closed.',
      );
    return {
      ...artifact,
      key: releaseArtifactKey(version, artifact.name, artifact.sha256),
    };
  }

  async seal(version: number, now = Date.now()) {
    validRevision(version);
    validTime(now);
    try {
      const [, result] = await writeCatalogueBatch(this.db, [
        this.statement(
          'UPDATE catalogue_releases SET sealed_at=? WHERE version=? AND sealed_at IS NULL AND created_at<=?',
          now,
          version,
          now,
        ),
        this.read('r.version', version),
      ]);
      const row = result.results[0] as unknown as ReleaseRow | undefined;
      if (!row || row.sealed_at === null)
        conflict('The release cannot be sealed.');
      return candidate(row);
    } catch (cause) {
      if (
        cause instanceof Error &&
        cause.message.includes('catalogue_release_not_ready')
      )
        conflict('The release is incomplete or its base version changed.');
      throw cause;
    }
  }

  // This accepts trusted, bounded projection statements prepared by the publication
  // adapter. A failed guard or projection write rolls back the entire D1 batch.
  async activate(
    version: number,
    projection: { sha256: string; statements: readonly CatalogueStatement[] },
    storage?: ReleaseArtifactReader,
    now = Date.now(),
  ): Promise<ActiveRelease> {
    validTime(now);
    fingerprint(projection.sha256);
    if (projection.statements.length > MAX_RELEASE_PROJECTION_STATEMENTS)
      invalid('The release changes exceed the activation batch limit.');
    const row = await this.requireCandidate(version);
    if (row.projection_sha256 !== projection.sha256)
      conflict('The prepared projection fingerprint changed.');
    if (row.activated_at !== null) return activated(row);
    if (row.sealed_at === null || now < row.sealed_at)
      conflict('The release is not ready to activate.');
    for (const artifact of manifest(row)) {
      if (!storage) conflict('Release artifact storage is unavailable.');
      await verifyStoredArtifact(storage, artifact);
    }
    try {
      const results = await writeCatalogueBatch(this.db, [
        this.statement(
          'INSERT INTO catalogue_release_activations (release_version,activated_at) VALUES (?,?)',
          version,
          now,
        ),
        ...projection.statements,
        this.statement(
          'UPDATE catalogue_active_release SET version=? WHERE singleton=1',
          version,
        ),
        this.read('r.version', version),
      ]);
      return activated(results.at(-1)!.results[0] as unknown as ReleaseRow);
    } catch (cause) {
      if (!(cause instanceof CatalogueError) || cause.code !== 'conflict')
        throw cause;
      // A concurrent retry may have committed while this request was preparing.
      const latest = await this.requireCandidate(version);
      if (latest.activated_at !== null) return activated(latest);
      throw cause;
    }
  }
}
