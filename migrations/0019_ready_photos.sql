CREATE TABLE photo_ready_sets (
  photo_id TEXT PRIMARY KEY REFERENCES photos(id),
  version INTEGER NOT NULL UNIQUE REFERENCES catalogue_photo_release_jobs(version)
) STRICT;
