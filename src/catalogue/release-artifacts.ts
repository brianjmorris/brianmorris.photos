import { CatalogueError, invalid } from './model.ts';
import type { ReleaseArtifact, ReleaseRepository } from './releases.ts';
import { validRevision } from './validation.ts';

interface StoredArtifact {
  size: number;
  checksums: { sha256?: ArrayBuffer };
}

export interface ReleaseArtifactReader {
  head(key: string): Promise<StoredArtifact | null>;
}

export interface ReleaseArtifactStore extends ReleaseArtifactReader {
  put(
    key: string,
    value: ArrayBuffer,
    options: {
      onlyIf: { etagDoesNotMatch: '*' };
      sha256: string;
      httpMetadata: { contentType: 'application/json' };
    },
  ): Promise<StoredArtifact | null>;
}

export function releaseArtifactKey(
  version: number,
  name: string,
  sha256: string,
) {
  return `catalogue-releases/${version}/${name}/${sha256}.json`;
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function checkStoredArtifact(
  object: StoredArtifact | null,
  artifact: ReleaseArtifact,
) {
  if (
    object?.size !== artifact.bytes ||
    !object.checksums.sha256 ||
    hex(object.checksums.sha256) !== artifact.sha256
  )
    throw new CatalogueError(
      'conflict',
      `The prepared ${artifact.name} artifact is missing or did not match its fingerprint.`,
    );
}

export async function verifyStoredArtifact(
  storage: ReleaseArtifactReader,
  artifact: ReleaseArtifact,
) {
  checkStoredArtifact(await storage.head(artifact.key), artifact);
}

function describePayload(
  bytes: ArrayBuffer,
  version: number,
  schemaVersion: number,
  maxItems: number,
) {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    invalid('The release artifact must be valid UTF-8 JSON.');
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 3 ||
    !('version' in value) ||
    value.version !== version ||
    !('schema' in value) ||
    value.schema !== schemaVersion ||
    !('items' in value) ||
    !Array.isArray(value.items) ||
    value.items.length > maxItems
  )
    invalid(
      'The release artifact does not match its version, schema, or item limit.',
    );
  return value.items.length;
}

// Generators supply an allowlisted public payload for the candidate's schema.
// The envelope is checked here before any bytes reach object storage.
export async function stageReleaseArtifact(
  releases: ReleaseRepository,
  storage: ReleaseArtifactStore,
  version: number,
  name: string,
  body: ArrayBuffer,
): Promise<ReleaseArtifact> {
  validRevision(version);
  const candidate = await releases.getCandidate(version);
  const requirement = candidate.requirements.find(
    (entry) => entry.name === name,
  );
  if (
    !requirement ||
    body.byteLength < 1 ||
    body.byteLength > requirement.maxBytes
  )
    invalid('The artifact is outside the release plan or byte limit.');
  // Freeze the bytes across hashing, storage, verification, and recording.
  const bytes = body.slice(0);
  const { schemaVersion } = requirement;
  const items = describePayload(
    bytes,
    version,
    schemaVersion,
    requirement.maxItems,
  );
  const sha256 = hex(await crypto.subtle.digest('SHA-256', bytes));
  const key = releaseArtifactKey(version, name, sha256);
  const previous = candidate.artifacts.find(
    (artifact) => artifact.name === name,
  );
  if (previous ? previous.sha256 !== sha256 : candidate.sealedAt !== null)
    throw new CatalogueError(
      'conflict',
      'The artifact is already recorded differently or the release is sealed.',
    );
  const artifact = {
    name,
    schemaVersion,
    sha256,
    bytes: bytes.byteLength,
    items,
    key,
  };
  const stored = await storage.put(key, bytes, {
    onlyIf: { etagDoesNotMatch: '*' },
    sha256,
    httpMetadata: { contentType: 'application/json' },
  });
  checkStoredArtifact(stored ?? (await storage.head(key)), artifact);
  return releases.recordArtifact(version, artifact);
}
