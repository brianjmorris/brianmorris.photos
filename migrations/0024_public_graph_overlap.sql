CREATE TABLE catalogue_graph_members (
  photo_id TEXT NOT NULL REFERENCES catalogue_live_photos(photo_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  PRIMARY KEY (photo_id, node_id)
) STRICT;
-- statement
CREATE TABLE catalogue_graph_overlap (
  first_node TEXT NOT NULL,
  second_node TEXT NOT NULL,
  shared_count INTEGER NOT NULL CHECK (shared_count > 0),
  PRIMARY KEY (first_node, second_node),
  CHECK (first_node < second_node)
) STRICT;
-- statement
-- One membership contributes one shared photograph to each of its pairs.
CREATE TRIGGER catalogue_graph_member_insert AFTER INSERT ON catalogue_graph_members BEGIN
  INSERT INTO catalogue_graph_overlap (first_node, second_node, shared_count)
  SELECT min(NEW.node_id,other.node_id),max(NEW.node_id,other.node_id),1
  FROM catalogue_graph_members other
  WHERE other.photo_id=NEW.photo_id AND other.node_id<>NEW.node_id
  ON CONFLICT(first_node,second_node) DO UPDATE SET shared_count=shared_count+1;
END;
-- statement
CREATE TRIGGER catalogue_graph_member_delete AFTER DELETE ON catalogue_graph_members BEGIN
  DELETE FROM catalogue_graph_overlap WHERE shared_count=1 AND (first_node,second_node) IN (
    SELECT min(OLD.node_id,node_id),max(OLD.node_id,node_id)
    FROM catalogue_graph_members WHERE photo_id=OLD.photo_id
  );
  UPDATE catalogue_graph_overlap SET shared_count=shared_count-1 WHERE (first_node,second_node) IN (
    SELECT min(OLD.node_id,node_id),max(OLD.node_id,node_id)
    FROM catalogue_graph_members WHERE photo_id=OLD.photo_id
  );
END;
-- statement
CREATE TRIGGER catalogue_graph_add_tag AFTER INSERT ON catalogue_browse_members WHEN NEW.kind='tag' BEGIN
  INSERT INTO catalogue_graph_members (photo_id,node_id) VALUES (NEW.photo_id,'tag:'||NEW.view_id);
END;
-- statement
CREATE TRIGGER catalogue_graph_remove_tag AFTER DELETE ON catalogue_browse_members WHEN OLD.kind='tag' BEGIN
  DELETE FROM catalogue_graph_members WHERE photo_id=OLD.photo_id AND node_id='tag:'||OLD.view_id;
END;
-- statement
CREATE TRIGGER catalogue_graph_add_collection AFTER INSERT ON catalogue_collection_members BEGIN
  INSERT INTO catalogue_graph_members (photo_id,node_id) VALUES (NEW.photo_id,'collection:'||NEW.collection_id);
END;
-- statement
CREATE TRIGGER catalogue_graph_remove_collection AFTER DELETE ON catalogue_collection_members BEGIN
  DELETE FROM catalogue_graph_members WHERE photo_id=OLD.photo_id AND node_id='collection:'||OLD.collection_id;
END;
-- statement
INSERT INTO catalogue_graph_members (photo_id,node_id)
SELECT photo_id,'tag:'||view_id AS node_id FROM catalogue_browse_members WHERE kind='tag'
UNION ALL
SELECT photo_id,'collection:'||collection_id FROM catalogue_collection_members
ORDER BY photo_id,node_id;
