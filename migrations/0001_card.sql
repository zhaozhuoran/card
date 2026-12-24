PRAGMA foreign_keys=ON;
CREATE TABLE owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL UNIQUE);
CREATE TABLE cards (
 id TEXT PRIMARY KEY NOT NULL,
 subject TEXT NOT NULL CHECK(subject IN ('CHN','MAT','ENG','PHY','CHE','BIO')),
 type TEXT NOT NULL CHECK(type IN ('mistake','knowledge','example','note')),
 title TEXT, question TEXT, answers TEXT NOT NULL CHECK(json_type(answers)='array'),
 annotate_ai TEXT, annotate_human TEXT,
 keywords TEXT NOT NULL CHECK(json_type(keywords)='array'),
 error_types TEXT NOT NULL CHECK(json_type(error_types)='array'),
 source TEXT, source_group_id TEXT, question_number TEXT,
 score REAL CHECK(score>=0 AND score<=max_score), max_score REAL CHECK(max_score>=0),
 occurred_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 last_read_at TEXT, read_count INTEGER NOT NULL DEFAULT 0 CHECK(read_count>=0),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), content_hash TEXT,
 embedding_status TEXT NOT NULL DEFAULT 'pending' CHECK(embedding_status IN ('pending','processing','ready','failed')),
 embedding_revision INTEGER, embedding_version TEXT, truncated INTEGER DEFAULT 0,
 is_deleted INTEGER NOT NULL DEFAULT 0 CHECK(is_deleted IN (0,1)), deleted_at TEXT,
 CHECK(is_deleted=(deleted_at IS NOT NULL))
) STRICT;
CREATE TABLE card_revisions (
 id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id), revision INTEGER NOT NULL,
 snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), operation TEXT NOT NULL,
 actor_id TEXT NOT NULL, actor_type TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE TABLE onedrive_connections (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owner(id), microsoft_account_id TEXT NOT NULL,
 drive_id TEXT NOT NULL, encrypted_tokens TEXT, token_expires_at TEXT, status TEXT NOT NULL
 CHECK(status IN ('connected','disconnected','reauthorization_required')),
 refresh_lease TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX active_drive ON onedrive_connections(owner_id) WHERE status='connected';
CREATE TABLE oauth_sessions (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owner(id), state_hash TEXT NOT NULL UNIQUE,
 encrypted_pkce_verifier TEXT, encrypted_pending_tokens TEXT, expires_at TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('authorizing','exchanging','pending_confirmation','confirmed','expired')),
 created_at TEXT NOT NULL, microsoft_account_id TEXT, drive_id TEXT, token_expires_at TEXT
) STRICT;
CREATE TABLE attachments (
 id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes>0),
 sha256 TEXT CHECK(length(sha256)=64), r2_key TEXT NOT NULL UNIQUE,
 canonical_id TEXT REFERENCES attachments(id), onedrive_connection_id TEXT REFERENCES onedrive_connections(id),
 onedrive_drive_id TEXT, onedrive_item_id TEXT, onedrive_path TEXT,
 upload_status TEXT NOT NULL CHECK(upload_status IN ('pending_upload','staged','queued','uploading','archived','failed','blocked')),
 integrity_status TEXT NOT NULL DEFAULT 'unknown' CHECK(integrity_status IN ('unknown','verified','missing','modified')),
 created_at TEXT NOT NULL, archived_at TEXT, last_verified_at TEXT,
 is_deleted INTEGER NOT NULL DEFAULT 0 CHECK(is_deleted IN (0,1)), deleted_at TEXT,
 CHECK(is_deleted=(deleted_at IS NOT NULL)),
 CHECK(upload_status!='archived' OR (sha256 IS NOT NULL AND onedrive_item_id IS NOT NULL AND archived_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX unique_content ON attachments(sha256) WHERE canonical_id IS NULL;
CREATE TABLE card_attachments (
 id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id), attachment_id TEXT NOT NULL REFERENCES attachments(id),
 role TEXT NOT NULL CHECK(role IN ('question','reference_answer','original_answer','notes','other')),
 description TEXT, sort_order INTEGER NOT NULL, created_at TEXT NOT NULL,
 is_deleted INTEGER NOT NULL DEFAULT 0 CHECK(is_deleted IN (0,1)), deleted_at TEXT,
 CHECK(is_deleted=(deleted_at IS NOT NULL))
) STRICT;
CREATE TABLE card_reads (
 id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id), read_at TEXT NOT NULL,
 read_type TEXT NOT NULL, request_id TEXT NOT NULL, UNIQUE(card_id,request_id)
) STRICT;
CREATE TRIGGER count_read AFTER INSERT ON card_reads BEGIN
 UPDATE cards SET read_count=read_count+1,last_read_at=max(coalesce(last_read_at,''),NEW.read_at) WHERE id=NEW.card_id;
END;
CREATE VIRTUAL TABLE card_fts USING fts5(card_id UNINDEXED, body, tokenize='trigram');
CREATE TABLE jobs (
 id TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('archive','embed','backup','verify')),
 entity_id TEXT NOT NULL, revision INTEGER NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','running','blocked','failed','done')),
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, lease_until TEXT, lease_id TEXT,
 last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(type,entity_id,revision)
) STRICT;
CREATE TABLE idempotency_keys (
 actor_id TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
 response_json TEXT NOT NULL CHECK(json_valid(response_json)), created_at TEXT NOT NULL, PRIMARY KEY(actor_id,key)
) STRICT;
CREATE TABLE audit_events (
 id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, actor_type TEXT NOT NULL, operation TEXT NOT NULL,
 entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)), created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_cards_subject_occurred ON cards(subject, occurred_at DESC) WHERE is_deleted=0;
CREATE INDEX idx_cards_occurred ON cards(occurred_at DESC) WHERE is_deleted=0;
CREATE INDEX idx_cards_created ON cards(created_at DESC) WHERE is_deleted=0;
CREATE INDEX idx_cards_updated ON cards(updated_at DESC) WHERE is_deleted=0;
CREATE INDEX idx_cards_type ON cards(type, occurred_at DESC) WHERE is_deleted=0;
CREATE INDEX idx_cards_source_group ON cards(source_group_id, question_number) WHERE is_deleted=0;
CREATE INDEX idx_cards_content_hash ON cards(content_hash);
CREATE INDEX idx_cards_embedding ON cards(embedding_status) WHERE is_deleted=0;
CREATE INDEX idx_cards_deleted ON cards(deleted_at DESC) WHERE is_deleted=1;
CREATE UNIQUE INDEX idx_card_revisions_version ON card_revisions(card_id, revision);
CREATE INDEX idx_attachments_sha256 ON attachments(sha256);
CREATE INDEX idx_attachments_upload ON attachments(upload_status);
CREATE INDEX idx_card_attachments_card ON card_attachments(card_id,is_deleted,sort_order);
CREATE INDEX idx_card_attachments_attachment ON card_attachments(attachment_id,is_deleted);
CREATE INDEX idx_card_reads_card_time ON card_reads(card_id,read_at DESC);
CREATE INDEX idx_card_reads_time ON card_reads(read_at DESC);
CREATE INDEX idx_jobs_dispatch ON jobs(status,next_attempt_at);
CREATE INDEX idx_audit_events_entity ON audit_events(entity_type,entity_id,created_at DESC);
CREATE TRIGGER retain_owner BEFORE DELETE ON owner BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER freeze_owner BEFORE UPDATE ON owner BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END;
CREATE TRIGGER no_replace_insert_owner BEFORE INSERT ON owner
 WHEN EXISTS(SELECT 1 FROM owner WHERE ((singleton=NEW.singleton) OR (id=NEW.id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_owner'); END;
CREATE TRIGGER retain_cards BEFORE DELETE ON cards BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER no_replace_insert_cards BEFORE INSERT ON cards
 WHEN EXISTS(SELECT 1 FROM cards WHERE ((id=NEW.id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_cards'); END;
CREATE TRIGGER no_replace_update_cards BEFORE UPDATE ON cards
 WHEN EXISTS(SELECT 1 FROM cards WHERE rowid!=OLD.rowid AND ((id=NEW.id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_cards'); END;
CREATE TRIGGER retain_card_revisions BEFORE DELETE ON card_revisions BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER freeze_card_revisions BEFORE UPDATE ON card_revisions BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END;
CREATE TRIGGER no_replace_insert_card_revisions BEFORE INSERT ON card_revisions
 WHEN EXISTS(SELECT 1 FROM card_revisions WHERE ((id=NEW.id) OR (card_id=NEW.card_id AND revision=NEW.revision)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_card_revisions'); END;
CREATE TRIGGER retain_attachments BEFORE DELETE ON attachments BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER no_replace_insert_attachments BEFORE INSERT ON attachments
 WHEN EXISTS(SELECT 1 FROM attachments WHERE ((id=NEW.id) OR (r2_key=NEW.r2_key) OR (sha256=NEW.sha256 AND canonical_id IS NULL AND NEW.canonical_id IS NULL)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_attachments'); END;
CREATE TRIGGER no_replace_update_attachments BEFORE UPDATE ON attachments
 WHEN EXISTS(SELECT 1 FROM attachments WHERE rowid!=OLD.rowid AND ((id=NEW.id) OR (r2_key=NEW.r2_key) OR (sha256=NEW.sha256 AND canonical_id IS NULL AND NEW.canonical_id IS NULL)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_attachments'); END;
CREATE TRIGGER retain_card_attachments BEFORE DELETE ON card_attachments BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER no_replace_insert_card_attachments BEFORE INSERT ON card_attachments
 WHEN EXISTS(SELECT 1 FROM card_attachments WHERE ((id=NEW.id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_card_attachments'); END;
CREATE TRIGGER no_replace_update_card_attachments BEFORE UPDATE ON card_attachments
 WHEN EXISTS(SELECT 1 FROM card_attachments WHERE rowid!=OLD.rowid AND ((id=NEW.id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_card_attachments'); END;
CREATE TRIGGER retain_card_reads BEFORE DELETE ON card_reads BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER freeze_card_reads BEFORE UPDATE ON card_reads BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END;
CREATE TRIGGER no_replace_insert_card_reads BEFORE INSERT ON card_reads
 WHEN EXISTS(SELECT 1 FROM card_reads WHERE ((id=NEW.id) OR (card_id=NEW.card_id AND request_id=NEW.request_id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_card_reads'); END;
CREATE TRIGGER retain_audit_events BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER freeze_audit_events BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END;
CREATE TRIGGER no_replace_insert_audit_events BEFORE INSERT ON audit_events
 WHEN EXISTS(SELECT 1 FROM audit_events WHERE ((id=NEW.id)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_audit_events'); END;
CREATE TRIGGER retain_jobs BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER no_replace_insert_jobs BEFORE INSERT ON jobs
 WHEN EXISTS(SELECT 1 FROM jobs WHERE ((id=NEW.id) OR (type=NEW.type AND entity_id=NEW.entity_id AND revision=NEW.revision)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_jobs'); END;
CREATE TRIGGER no_replace_update_jobs BEFORE UPDATE ON jobs
 WHEN EXISTS(SELECT 1 FROM jobs WHERE rowid!=OLD.rowid AND ((id=NEW.id) OR (type=NEW.type AND entity_id=NEW.entity_id AND revision=NEW.revision)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_jobs'); END;
CREATE TRIGGER retain_idempotency_keys BEFORE DELETE ON idempotency_keys BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER freeze_idempotency_keys BEFORE UPDATE ON idempotency_keys BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END;
CREATE TRIGGER no_replace_insert_idempotency_keys BEFORE INSERT ON idempotency_keys
 WHEN EXISTS(SELECT 1 FROM idempotency_keys WHERE ((actor_id=NEW.actor_id AND key=NEW.key)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_idempotency_keys'); END;
CREATE TRIGGER retain_onedrive_connections BEFORE DELETE ON onedrive_connections BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER no_replace_insert_onedrive_connections BEFORE INSERT ON onedrive_connections
 WHEN EXISTS(SELECT 1 FROM onedrive_connections WHERE ((id=NEW.id) OR (owner_id=NEW.owner_id AND status='connected' AND NEW.status='connected')))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_onedrive_connections'); END;
CREATE TRIGGER no_replace_update_onedrive_connections BEFORE UPDATE ON onedrive_connections
 WHEN EXISTS(SELECT 1 FROM onedrive_connections WHERE rowid!=OLD.rowid AND ((id=NEW.id) OR (owner_id=NEW.owner_id AND status='connected' AND NEW.status='connected')))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_onedrive_connections'); END;
CREATE TRIGGER retain_oauth_sessions BEFORE DELETE ON oauth_sessions BEGIN SELECT RAISE(ABORT,'HARD_DELETE_FORBIDDEN'); END;
CREATE TRIGGER no_replace_insert_oauth_sessions BEFORE INSERT ON oauth_sessions
 WHEN EXISTS(SELECT 1 FROM oauth_sessions WHERE ((id=NEW.id) OR (state_hash=NEW.state_hash)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_oauth_sessions'); END;
CREATE TRIGGER no_replace_update_oauth_sessions BEFORE UPDATE ON oauth_sessions
 WHEN EXISTS(SELECT 1 FROM oauth_sessions WHERE rowid!=OLD.rowid AND ((id=NEW.id) OR (state_hash=NEW.state_hash)))
 BEGIN SELECT RAISE(ABORT,'DUPLICATE_oauth_sessions'); END;
