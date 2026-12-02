CREATE TABLE catalogue_browse_places (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  place_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  parents TEXT NOT NULL CHECK (json_type(parents) = 'array')
) STRICT;
-- statement
CREATE TABLE catalogue_browse_members (
  kind TEXT NOT NULL CHECK (kind IN ('all', 'tag', 'place')),
  view_id TEXT NOT NULL,
  photo_id TEXT NOT NULL REFERENCES catalogue_live_photos(photo_id) ON DELETE CASCADE,
  first_published_at INTEGER NOT NULL,
  PRIMARY KEY (kind, view_id, photo_id)
) STRICT;
-- statement
CREATE INDEX catalogue_browse_by_order ON catalogue_browse_members
  (kind, view_id, first_published_at DESC, photo_id DESC);
-- statement
CREATE INDEX catalogue_browse_by_photo ON catalogue_browse_members (photo_id, kind, view_id);
-- statement
CREATE TABLE catalogue_browse_counts (
  kind TEXT NOT NULL,
  view_id TEXT NOT NULL,
  photo_count INTEGER NOT NULL CHECK (photo_count >= 0),
  PRIMARY KEY (kind, view_id)
) STRICT;
-- statement
CREATE TRIGGER catalogue_browse_count_insert AFTER INSERT ON catalogue_browse_members BEGIN
  INSERT INTO catalogue_browse_counts VALUES (NEW.kind, NEW.view_id, 1)
  ON CONFLICT(kind, view_id) DO UPDATE SET photo_count = photo_count + 1;
END;
-- statement
CREATE TRIGGER catalogue_browse_count_delete AFTER DELETE ON catalogue_browse_members BEGIN
  UPDATE catalogue_browse_counts SET photo_count = photo_count - 1
  WHERE kind = OLD.kind AND view_id = OLD.view_id;
  DELETE FROM catalogue_browse_counts WHERE kind = OLD.kind AND view_id = OLD.view_id AND photo_count = 0;
END;
-- statement
-- Only the approved public export supplies these names. Include the kind and
-- ancestor path in the identity, even if some intermediate fields are absent.
CREATE VIEW catalogue_browse_approved_places AS
WITH approved AS NOT MATERIALIZED (
  SELECT l.photo_id, p.first_published_at,
    coalesce(json_extract(j.plan_json, '$.snapshot.metadata.place'), '') AS place,
    coalesce(json_extract(j.plan_json, '$.snapshot.metadata.city'), '') AS city,
    coalesce(json_extract(j.plan_json, '$.snapshot.metadata.region'), '') AS region,
    coalesce(json_extract(j.plan_json, '$.snapshot.metadata.country'), '') AS country
  FROM catalogue_live_photos l JOIN catalogue_photo_release_jobs j
    ON j.version = l.version AND j.photo_id = l.photo_id
  JOIN published_photos p ON p.photo_id = l.photo_id
    AND p.photo_revision = json_extract(j.plan_json, '$.snapshot.revision')
)
SELECT p.photo_id, p.first_published_at, level.value AS name, level.key AS level,
  json_array(level.key,
    CASE WHEN level.key = 0 THEN lower(p.place) ELSE '' END,
    CASE WHEN level.key <= 1 THEN lower(p.city) ELSE '' END,
    CASE WHEN level.key <= 2 THEN lower(p.region) ELSE '' END,
    lower(p.country)
  ) AS place_key,
  json_array(
    CASE WHEN level.key < 1 THEN p.city ELSE '' END,
    CASE WHEN level.key < 2 THEN p.region ELSE '' END,
    CASE WHEN level.key < 3 THEN p.country ELSE '' END
  ) AS parents
FROM approved p CROSS JOIN json_each(json_array(p.place, p.city, p.region, p.country)) level
WHERE level.value <> '';
-- statement
-- Both publication entry points and the backfill use the same projection.
CREATE VIEW catalogue_browse_index_photo AS SELECT photo_id FROM catalogue_live_photos;
-- statement
CREATE TRIGGER catalogue_browse_index_write INSTEAD OF INSERT ON catalogue_browse_index_photo BEGIN
  DELETE FROM catalogue_browse_members WHERE photo_id = NEW.photo_id;
  INSERT INTO catalogue_browse_members (kind, view_id, photo_id, first_published_at)
  SELECT 'all', 'all', p.photo_id, p.first_published_at FROM published_photos p
  WHERE p.photo_id = NEW.photo_id;
  INSERT INTO catalogue_browse_members (kind, view_id, photo_id, first_published_at)
  SELECT 'tag', t.tag_id, t.photo_id, t.first_published_at
  FROM published_photo_tags t WHERE t.photo_id = NEW.photo_id;
  INSERT INTO catalogue_browse_places (place_key, name, parents)
  SELECT place_key, name, parents FROM catalogue_browse_approved_places
  WHERE photo_id = NEW.photo_id
  ON CONFLICT(place_key) DO NOTHING;
  INSERT INTO catalogue_browse_members (kind, view_id, photo_id, first_published_at)
  SELECT 'place', v.id, p.photo_id, p.first_published_at
  FROM catalogue_browse_approved_places p JOIN catalogue_browse_places v USING (place_key)
  WHERE p.photo_id = NEW.photo_id;
END;
-- statement
CREATE TRIGGER catalogue_browse_publish_insert AFTER INSERT ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_browse_index_photo (photo_id) VALUES (NEW.photo_id);
END;
-- statement
CREATE TRIGGER catalogue_browse_publish_update AFTER UPDATE OF version ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_browse_index_photo (photo_id) VALUES (NEW.photo_id);
END;
-- statement
INSERT INTO catalogue_browse_index_photo (photo_id) SELECT photo_id FROM catalogue_live_photos;
