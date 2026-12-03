-- Allocate stable sitemap positions only from public browsing records. Keep
-- positions through withdrawal so deleting a photo never shifts later shards.
CREATE TABLE catalogue_sitemap_addresses (
  seq INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('home','photo','tag','place','collection')),
  entity_id TEXT NOT NULL,
  UNIQUE (kind,entity_id)
) STRICT;
-- statement
INSERT INTO catalogue_sitemap_addresses (kind,entity_id) VALUES ('home','home');
-- statement
INSERT INTO catalogue_sitemap_addresses (kind,entity_id)
SELECT 'photo',photo_id FROM catalogue_live_photos ORDER BY photo_id;
-- statement
INSERT INTO catalogue_sitemap_addresses (kind,entity_id)
SELECT kind,view_id FROM catalogue_browse_counts WHERE kind IN ('tag','place') ORDER BY kind,view_id;
-- statement
INSERT INTO catalogue_sitemap_addresses (kind,entity_id)
SELECT 'collection',collection_id FROM published_collections ORDER BY collection_id;
-- statement
CREATE TRIGGER catalogue_sitemap_store_member AFTER INSERT ON catalogue_browse_members BEGIN
  INSERT INTO catalogue_sitemap_addresses (kind,entity_id)
  VALUES (CASE NEW.kind WHEN 'all' THEN 'photo' ELSE NEW.kind END,
    CASE NEW.kind WHEN 'all' THEN NEW.photo_id ELSE NEW.view_id END)
  ON CONFLICT(kind,entity_id) DO NOTHING;
END;
-- statement
CREATE TRIGGER catalogue_sitemap_store_collection AFTER INSERT ON published_collections BEGIN
  INSERT INTO catalogue_sitemap_addresses (kind,entity_id) VALUES ('collection',NEW.collection_id)
  ON CONFLICT(kind,entity_id) DO NOTHING;
END;
