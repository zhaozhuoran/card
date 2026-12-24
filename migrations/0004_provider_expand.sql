CREATE TABLE embedding_probe (
  signature TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ready','unavailable','invalid'))
) STRICT;
