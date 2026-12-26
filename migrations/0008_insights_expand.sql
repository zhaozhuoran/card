CREATE TABLE insight_days (
 day TEXT PRIMARY KEY,
 counters TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(counters)),
 activity TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(activity)),
 snapshot TEXT CHECK(json_valid(snapshot)),
 r2 TEXT CHECK(json_valid(r2)),
 updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE insight_state (
 name TEXT PRIMARY KEY,
 generation INTEGER NOT NULL,
 value TEXT NOT NULL CHECK(json_valid(value))
) STRICT;
