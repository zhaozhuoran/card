ALTER TABLE attachments ADD COLUMN checked_at TEXT;
ALTER TABLE attachments ADD COLUMN staging_clean INTEGER NOT NULL DEFAULT 0 CHECK(staging_clean IN (0,1));
CREATE INDEX idx_reconcile ON attachments(staging_clean,checked_at,id);
CREATE INDEX idx_jobs_lease ON jobs(status,lease_until);
