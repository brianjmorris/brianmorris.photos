CREATE INDEX photo_draft_attachment_retired_by_photo
  ON photo_draft_attachments (photo_id, id) WHERE state='retired';
-- statement
CREATE TABLE photo_draft_attachment_writes (
  attachment_id TEXT NOT NULL REFERENCES photo_draft_attachments(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (attachment_id, id)
) STRICT;
