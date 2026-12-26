ALTER TABLE cards ADD COLUMN embedding_generated_at TEXT;
ALTER TABLE cards ADD COLUMN vector_submitted_at TEXT;
ALTER TABLE cards ADD COLUMN vector_visible_at TEXT;
CREATE INDEX idx_cards_incomplete ON cards(source_group_id,subject,embedding_status) WHERE is_deleted=0 AND embedding_status!='ready';
