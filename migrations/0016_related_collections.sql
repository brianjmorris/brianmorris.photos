CREATE TABLE catalogue_collection_members (
  collection_id TEXT NOT NULL REFERENCES published_collections(collection_id) ON DELETE CASCADE,
  photo_id TEXT NOT NULL REFERENCES catalogue_live_photos(photo_id) ON DELETE CASCADE,
  first_published_at INTEGER NOT NULL,
  PRIMARY KEY (collection_id, photo_id)
) STRICT;
-- statement
CREATE INDEX catalogue_collection_members_by_photo ON catalogue_collection_members (photo_id, collection_id);
-- statement
CREATE INDEX catalogue_collection_members_by_order ON catalogue_collection_members
  (collection_id, first_published_at DESC, photo_id DESC);
-- statement
CREATE TABLE catalogue_collection_counts (
  collection_id TEXT PRIMARY KEY REFERENCES published_collections(collection_id) ON DELETE CASCADE,
  photo_count INTEGER NOT NULL CHECK (photo_count >= 0)
) STRICT;
-- statement
CREATE TRIGGER catalogue_collection_member_insert AFTER INSERT ON catalogue_collection_members BEGIN
  INSERT INTO catalogue_collection_counts (collection_id,photo_count) VALUES (NEW.collection_id,1)
  ON CONFLICT(collection_id) DO UPDATE SET photo_count=photo_count+1;
END;
-- statement
CREATE TRIGGER catalogue_collection_member_delete AFTER DELETE ON catalogue_collection_members BEGIN
  UPDATE catalogue_collection_counts SET photo_count=photo_count-1 WHERE collection_id=OLD.collection_id;
  DELETE FROM catalogue_collection_counts WHERE collection_id=OLD.collection_id AND photo_count=0;
END;
-- statement
-- Photo releases write published_photo_tags before moving the live pointer.
-- Use that table so trigger order relative to other browsing projections is irrelevant.
CREATE VIEW catalogue_collection_refresh_photo AS SELECT photo_id FROM catalogue_live_photos;
-- statement
CREATE TRIGGER catalogue_collection_write_photo INSTEAD OF INSERT ON catalogue_collection_refresh_photo BEGIN
  DELETE FROM catalogue_collection_members WHERE photo_id=NEW.photo_id;
  INSERT INTO catalogue_collection_members (collection_id,photo_id,first_published_at)
  SELECT DISTINCT p.collection_id,pub.photo_id,pub.first_published_at
  FROM published_photos pub
  JOIN published_photo_tags submitted ON submitted.photo_id=pub.photo_id
  JOIN collection_tags hit ON hit.tag_id=submitted.tag_id
  JOIN published_collections p ON p.collection_id=hit.collection_id
  JOIN collection_public c ON c.collection_id=p.collection_id AND c.revision=p.collection_revision
  WHERE pub.photo_id=NEW.photo_id AND c.name IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM collection_tags wanted WHERE wanted.collection_id=p.collection_id
      AND NOT EXISTS (SELECT 1 FROM published_photo_tags t WHERE t.photo_id=pub.photo_id AND t.tag_id=wanted.tag_id)
    );
END;
-- statement
CREATE TRIGGER catalogue_collection_publish_photo AFTER INSERT ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_collection_refresh_photo (photo_id) VALUES (NEW.photo_id);
END;
-- statement
CREATE TRIGGER catalogue_collection_republish_photo AFTER UPDATE OF version ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_collection_refresh_photo (photo_id) VALUES (NEW.photo_id);
END;
-- statement
-- Editorial releases and the backfill start from the least populated defining tag.
CREATE VIEW catalogue_collection_refresh_collection AS SELECT collection_id FROM published_collections;
-- statement
CREATE TRIGGER catalogue_collection_write_collection INSTEAD OF INSERT ON catalogue_collection_refresh_collection BEGIN
  DELETE FROM catalogue_collection_members WHERE collection_id=NEW.collection_id;
  INSERT INTO catalogue_collection_members (collection_id,photo_id,first_published_at)
  SELECT c.collection_id, m.photo_id, m.first_published_at
  FROM collection_public c
  CROSS JOIN catalogue_browse_members m
  WHERE c.collection_id=NEW.collection_id AND c.name IS NOT NULL AND m.kind='tag'
    AND m.view_id=(
      SELECT t.tag_id FROM collection_tags t
      LEFT JOIN catalogue_browse_counts n ON n.kind='tag' AND n.view_id=t.tag_id
      WHERE t.collection_id=NEW.collection_id ORDER BY coalesce(n.photo_count,0),t.tag_id LIMIT 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM collection_tags wanted WHERE wanted.collection_id=NEW.collection_id
      AND NOT EXISTS (SELECT 1 FROM published_photo_tags x WHERE x.photo_id=m.photo_id AND x.tag_id=wanted.tag_id)
    );
END;
-- statement
CREATE TRIGGER catalogue_collection_publish_edition AFTER INSERT ON published_collections BEGIN
  INSERT INTO catalogue_collection_refresh_collection (collection_id) VALUES (NEW.collection_id);
END;
-- statement
CREATE TRIGGER catalogue_collection_republish_edition AFTER UPDATE OF collection_revision ON published_collections BEGIN
  INSERT INTO catalogue_collection_refresh_collection (collection_id) VALUES (NEW.collection_id);
END;
-- statement
INSERT INTO catalogue_collection_refresh_collection (collection_id) SELECT collection_id FROM published_collections;
