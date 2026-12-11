CREATE TABLE catalogue_editorial_search_documents (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'collection')),
  entity_id TEXT NOT NULL,
  UNIQUE (kind, entity_id)
) STRICT;
-- statement
CREATE VIRTUAL TABLE catalogue_editorial_search USING fts5(
  body, title UNINDEXED, tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'
);
-- statement
-- Only the active photo and collection editions supply editorial search text.
CREATE VIEW catalogue_editorial_search_sources AS
SELECT 'photo' AS kind, l.photo_id AS entity_id,
  json_extract(j.plan_json, '$.snapshot.metadata.caption') AS body,
  json_extract(j.plan_json, '$.snapshot.metadata.title') AS title
FROM catalogue_live_photos l
JOIN catalogue_photo_release_jobs j ON j.version = l.version AND j.photo_id = l.photo_id
JOIN published_photos p ON p.photo_id = l.photo_id
  AND p.photo_revision = json_extract(j.plan_json, '$.snapshot.revision')
WHERE trim(coalesce(json_extract(j.plan_json, '$.snapshot.metadata.caption'), '')) <> ''
UNION ALL
SELECT 'collection', p.collection_id, c.notes, c.name
FROM published_collections p
JOIN collection_public c ON c.collection_id = p.collection_id AND c.revision = p.collection_revision
WHERE c.name IS NOT NULL AND trim(c.notes) <> '';
-- statement
CREATE VIEW catalogue_refresh_editorial_search AS
  SELECT kind, entity_id FROM catalogue_editorial_search_documents;
-- statement
CREATE TRIGGER catalogue_refresh_editorial_search_write INSTEAD OF INSERT ON catalogue_refresh_editorial_search BEGIN
  DELETE FROM catalogue_editorial_search WHERE rowid = (
    SELECT id FROM catalogue_editorial_search_documents WHERE kind = NEW.kind AND entity_id = NEW.entity_id
  );
  DELETE FROM catalogue_editorial_search_documents WHERE kind = NEW.kind AND entity_id = NEW.entity_id;
  INSERT INTO catalogue_editorial_search_documents (kind, entity_id)
    SELECT kind, entity_id FROM catalogue_editorial_search_sources WHERE kind = NEW.kind AND entity_id = NEW.entity_id;
  INSERT INTO catalogue_editorial_search (rowid, body, title)
    SELECT d.id, s.body, s.title FROM catalogue_editorial_search_documents d
    JOIN catalogue_editorial_search_sources s USING (kind, entity_id)
    WHERE d.kind = NEW.kind AND d.entity_id = NEW.entity_id;
END;
-- statement
CREATE TRIGGER catalogue_editorial_search_publish_photo AFTER INSERT ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_refresh_editorial_search VALUES ('photo', NEW.photo_id);
END;
-- statement
CREATE TRIGGER catalogue_editorial_search_republish_photo AFTER UPDATE OF version ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_refresh_editorial_search VALUES ('photo', NEW.photo_id);
END;
-- statement
CREATE TRIGGER catalogue_editorial_search_withdraw_photo AFTER DELETE ON catalogue_live_photos BEGIN
  INSERT INTO catalogue_refresh_editorial_search VALUES ('photo', OLD.photo_id);
END;
-- statement
CREATE TRIGGER catalogue_editorial_search_publish_collection AFTER INSERT ON published_collections BEGIN
  INSERT INTO catalogue_refresh_editorial_search VALUES ('collection', NEW.collection_id);
END;
-- statement
CREATE TRIGGER catalogue_editorial_search_republish_collection AFTER UPDATE OF collection_revision ON published_collections BEGIN
  INSERT INTO catalogue_refresh_editorial_search VALUES ('collection', NEW.collection_id);
END;
-- statement
CREATE TRIGGER catalogue_editorial_search_withdraw_collection AFTER DELETE ON published_collections BEGIN
  INSERT INTO catalogue_refresh_editorial_search VALUES ('collection', OLD.collection_id);
END;
-- statement
INSERT INTO catalogue_refresh_editorial_search SELECT kind, entity_id FROM catalogue_editorial_search_sources;
