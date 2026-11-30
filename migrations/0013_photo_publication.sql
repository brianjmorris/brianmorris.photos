CREATE TABLE catalogue_photo_release_jobs (
  version INTEGER PRIMARY KEY REFERENCES catalogue_releases(version),
  photo_id TEXT NOT NULL REFERENCES photos(id),
  operation TEXT NOT NULL CHECK (operation IN ('publish','withdraw')),
  input_sha256 TEXT NOT NULL CHECK (length(input_sha256)=64 AND input_sha256 NOT GLOB '*[^0-9a-f]*'),
  plan_json TEXT NOT NULL CHECK (json_type(plan_json)='object')
) STRICT;
-- statement
CREATE INDEX catalogue_photo_release_jobs_by_photo ON catalogue_photo_release_jobs(photo_id,version DESC);
-- statement
CREATE INDEX tag_public_by_name ON tag_public(normalized_name);
-- statement
CREATE INDEX tag_public_aliases_by_name ON tag_public_aliases(normalized_alias);
-- statement
CREATE TABLE catalogue_live_photos (
  photo_id TEXT PRIMARY KEY REFERENCES published_photos(photo_id),
  version INTEGER NOT NULL UNIQUE REFERENCES catalogue_photo_release_jobs(version)
) STRICT;
-- statement
CREATE TABLE catalogue_photo_release_guard (
  valid INTEGER NOT NULL CONSTRAINT catalogue_photo_publication_conflict CHECK (valid=1)
) STRICT;
-- statement
CREATE TRIGGER catalogue_photo_release_job_immutable
  BEFORE UPDATE ON catalogue_photo_release_jobs
  BEGIN SELECT RAISE(ABORT,'catalogue_photo_publication_conflict'); END;
