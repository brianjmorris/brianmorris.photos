-- The public place key contains the normalized names of its ancestors.
-- Match the nearest present parent, even when a level is missing.
CREATE VIEW catalogue_graph_place_parents AS
SELECT child.id AS child_id,parent.id AS parent_id
FROM catalogue_browse_places child
JOIN catalogue_browse_places parent
  ON parent.place_key=CASE
    WHEN child.place_key->>'$[0]' < 1 AND child.place_key->>'$[2]' <> '' THEN
      json_array(1,'',child.place_key->>'$[2]',child.place_key->>'$[3]',child.place_key->>'$[4]')
    WHEN child.place_key->>'$[0]' < 2 AND child.place_key->>'$[3]' <> '' THEN
      json_array(2,'','',child.place_key->>'$[3]',child.place_key->>'$[4]')
    WHEN child.place_key->>'$[0]' < 3 AND child.place_key->>'$[4]' <> '' THEN
      json_array(3,'','','',child.place_key->>'$[4]')
  END;
-- statement
CREATE TRIGGER catalogue_graph_add_place AFTER INSERT ON catalogue_browse_members WHEN NEW.kind='place' BEGIN
  INSERT INTO catalogue_graph_members (photo_id,node_id) VALUES (NEW.photo_id,'place:'||NEW.view_id);
END;
-- statement
CREATE TRIGGER catalogue_graph_remove_place AFTER DELETE ON catalogue_browse_members WHEN OLD.kind='place' BEGIN
  DELETE FROM catalogue_graph_members WHERE photo_id=OLD.photo_id AND node_id='place:'||OLD.view_id;
END;
-- statement
INSERT INTO catalogue_graph_members (photo_id,node_id)
SELECT photo_id,'place:'||view_id FROM catalogue_browse_members WHERE kind='place'
ORDER BY photo_id,view_id;
