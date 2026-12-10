CREATE TABLE photo_import_batches (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  request_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
-- statement
CREATE TABLE photo_import_items (
  batch_id TEXT NOT NULL REFERENCES photo_import_batches(id),
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 29),
  photo_id TEXT NOT NULL UNIQUE,
  source_sha256 TEXT NOT NULL,
  title TEXT NOT NULL,
  duplicate_photo_id TEXT REFERENCES photos(id),
  visual_hash TEXT,
  possible_photo_id TEXT,
  possible_title TEXT,
  duplicate_decision TEXT CHECK (duplicate_decision IN ('keep', 'skip')),
  PRIMARY KEY (batch_id, position)
) STRICT;
-- statement
CREATE INDEX catalogue_photo_jobs_by_source
  ON catalogue_photo_release_jobs (json_extract(plan_json,'$.sourceSha256'), version DESC)
  WHERE operation='publish';
