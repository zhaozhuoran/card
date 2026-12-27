CREATE TABLE visual_vectors (
 id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id),
 link_id TEXT NOT NULL REFERENCES card_attachments(id), revision INTEGER NOT NULL,
 version TEXT NOT NULL, digest TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','submitted','ready')), updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX visual_card ON visual_vectors(card_id,revision,link_id);
CREATE TABLE search_pages (
 id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX search_expiry ON search_pages(expires_at);
CREATE INDEX visual_review ON visual_vectors(status,updated_at);
