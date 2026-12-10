CREATE TABLE photo_private_originals (
  photo_id TEXT PRIMARY KEY NOT NULL REFERENCES photo_ready_sets(photo_id),
  attachment_id TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 41943040)
) STRICT;
