CREATE TABLE photo_gallery_drafts (
  photo_id TEXT PRIMARY KEY NOT NULL REFERENCES photo_drafts(photo_id) ON DELETE CASCADE,
  caption TEXT CHECK (length(caption) <= 10000),
  location TEXT CHECK (length(location) <= 200),
  CHECK (caption IS NOT NULL OR location IS NOT NULL)
) STRICT;
