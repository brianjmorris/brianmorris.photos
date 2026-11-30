CREATE TABLE catalogue_releases (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  base_version INTEGER REFERENCES catalogue_releases(version),
  restores_version INTEGER REFERENCES catalogue_releases(version),
  projection_sha256 TEXT NOT NULL CHECK (length(projection_sha256)=64 AND projection_sha256 NOT GLOB '*[^0-9a-f]*'),
  steps_json TEXT NOT NULL CHECK (json_type(steps_json)='array' AND json_array_length(steps_json)<=12),
  artifacts_json TEXT NOT NULL CHECK (json_type(artifacts_json)='array' AND json_array_length(artifacts_json)<=12),
  created_at INTEGER NOT NULL CHECK (created_at>=0),
  sealed_at INTEGER CHECK (sealed_at>=created_at),
  CHECK ((version=1 AND base_version IS NULL) OR (version>1 AND base_version IS NOT NULL AND base_version<version)),
  CHECK (restores_version IS NULL OR (base_version IS NOT NULL AND restores_version<base_version))
) STRICT;
-- statement
CREATE TABLE catalogue_release_checkpoints (
  release_version INTEGER NOT NULL REFERENCES catalogue_releases(version),
  step TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence>=1),
  cursor TEXT CHECK (length(cursor)<=2048),
  complete INTEGER NOT NULL CHECK (complete IN (0,1) AND (complete=0 OR cursor IS NULL)),
  PRIMARY KEY (release_version,step)
) STRICT;
-- statement
CREATE TABLE catalogue_release_artifacts (
  release_version INTEGER NOT NULL REFERENCES catalogue_releases(version),
  name TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version>=1),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 1048576),
  item_count INTEGER NOT NULL CHECK (item_count BETWEEN 0 AND 10000),
  PRIMARY KEY (release_version,name)
) STRICT;
-- statement
CREATE TABLE catalogue_release_activations (
  release_version INTEGER PRIMARY KEY NOT NULL REFERENCES catalogue_releases(version),
  activated_at INTEGER NOT NULL CHECK (activated_at>=0)
) STRICT;
-- statement
CREATE TABLE catalogue_active_release (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton=1),
  version INTEGER NOT NULL REFERENCES catalogue_release_activations(release_version)
) STRICT;
-- statement
INSERT INTO catalogue_releases
  (version,request_id,base_version,restores_version,projection_sha256,steps_json,artifacts_json,created_at,sealed_at)
  VALUES (1,'baseline',NULL,NULL,printf('%064d',0),'[]','[]',0,0);
-- statement
INSERT INTO catalogue_release_activations (release_version,activated_at) VALUES (1,0);
-- statement
INSERT INTO catalogue_active_release (singleton,version) VALUES (1,1);
-- statement
CREATE TRIGGER catalogue_release_plan_immutable
  BEFORE UPDATE OF version,request_id,base_version,restores_version,projection_sha256,steps_json,artifacts_json,created_at ON catalogue_releases
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_seal
  BEFORE UPDATE OF sealed_at ON catalogue_releases
  WHEN OLD.sealed_at IS NOT NULL OR NEW.sealed_at IS NULL
    OR NOT EXISTS (SELECT 1 FROM catalogue_active_release WHERE singleton=1 AND version=OLD.base_version)
    OR EXISTS (
      SELECT 1 FROM json_each(OLD.steps_json) step
      WHERE NOT EXISTS (
        SELECT 1 FROM catalogue_release_checkpoints c
        WHERE c.release_version=OLD.version AND c.step=step.value AND c.complete=1
      )
    )
    OR EXISTS (
      SELECT 1 FROM json_each(OLD.artifacts_json) required
      WHERE NOT EXISTS (
        SELECT 1 FROM catalogue_release_artifacts a WHERE a.release_version=OLD.version
          AND a.name=json_extract(required.value,'$.name')
          AND a.schema_version=json_extract(required.value,'$.schemaVersion')
          AND a.byte_length<=json_extract(required.value,'$.maxBytes')
          AND a.item_count<=json_extract(required.value,'$.maxItems')
      )
    )
  BEGIN SELECT RAISE(ABORT,'catalogue_release_not_ready'); END;
-- statement
CREATE TRIGGER catalogue_release_checkpoint_insert
  BEFORE INSERT ON catalogue_release_checkpoints
  WHEN NOT EXISTS (
    SELECT 1 FROM catalogue_releases r
    JOIN catalogue_active_release active ON active.singleton=1 AND active.version=r.base_version
    JOIN json_each(r.steps_json) step ON step.value=NEW.step
    WHERE r.version=NEW.release_version AND r.sealed_at IS NULL
  )
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_checkpoint_update
  BEFORE UPDATE ON catalogue_release_checkpoints
  WHEN OLD.complete=1 OR NEW.sequence<>OLD.sequence+1 OR NEW.step<>OLD.step OR NEW.release_version<>OLD.release_version
    OR NOT EXISTS (
      SELECT 1 FROM catalogue_releases r
      JOIN catalogue_active_release active ON active.singleton=1 AND active.version=r.base_version
      WHERE r.version=OLD.release_version AND r.sealed_at IS NULL
    )
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_checkpoint_delete
  BEFORE DELETE ON catalogue_release_checkpoints
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_artifact_insert
  BEFORE INSERT ON catalogue_release_artifacts
  WHEN NOT EXISTS (
    SELECT 1 FROM catalogue_releases r
    JOIN catalogue_active_release active ON active.singleton=1 AND active.version=r.base_version
    JOIN json_each(r.artifacts_json) required ON json_extract(required.value,'$.name')=NEW.name
    WHERE r.version=NEW.release_version AND r.sealed_at IS NULL
      AND json_extract(required.value,'$.schemaVersion')=NEW.schema_version
      AND NEW.byte_length<=json_extract(required.value,'$.maxBytes')
      AND NEW.item_count<=json_extract(required.value,'$.maxItems')
  )
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_artifact_immutable_update
  BEFORE UPDATE ON catalogue_release_artifacts
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_artifact_immutable_delete
  BEFORE DELETE ON catalogue_release_artifacts
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_release_activation_guard
  BEFORE INSERT ON catalogue_release_activations
  WHEN NOT EXISTS (
    SELECT 1 FROM catalogue_releases candidate
    JOIN catalogue_active_release active ON active.singleton=1 AND active.version=candidate.base_version
    WHERE candidate.version=NEW.release_version AND candidate.sealed_at<=NEW.activated_at
  )
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
-- statement
CREATE TRIGGER catalogue_active_release_guard
  BEFORE UPDATE OF version ON catalogue_active_release
  WHEN NOT EXISTS (
    SELECT 1 FROM catalogue_release_activations activation
    JOIN catalogue_releases candidate ON candidate.version=activation.release_version
    WHERE candidate.version=NEW.version AND candidate.base_version=OLD.version
  )
  BEGIN SELECT RAISE(ABORT,'catalogue_release_conflict'); END;
