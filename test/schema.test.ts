import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
const sql = readdirSync("migrations")
  .sort()
  .map((name) => readFileSync("migrations/" + name, "utf8"))
  .join("\n");
test("retention, append only history, trigram and query plans", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  assert.doesNotMatch(
    sql,
    /\b(DROP TABLE (?!subject_copy_guard)|TRUNCATE|DELETE FROM|CASCADE)\b/i,
  );
  for (const table of [
    "owner",
    "cards",
    "card_reads",
    "card_revisions",
    "jobs",
    "attachments",
    "card_attachments",
    "audit_events",
    "idempotency_keys",
    "oauth_sessions",
    "onedrive_connections",
  ]) {
    assert.ok(
      db
        .prepare("select 1 from sqlite_schema where name=?")
        .get("retain_" + table),
    );
  }
  db.exec(
    "insert into cards(id,subject,type,answers,keywords,error_types,created_at,updated_at) values('a','PHY','note','[]','[]','[]','x','x')",
  );
  db.exec("insert into card_reads values('b','a','x','get','r')");
  for (const s of [
    "delete from cards",
    "delete from card_reads",
    "update card_reads set read_at=1",
    "insert or replace into cards select * from cards",
  ])
    assert.throws(() => db.exec(s), /FORBIDDEN|IMMUTABLE|DUPLICATE/);
  db.exec("insert into card_fts values('a','动量守恒定律')");
  assert.ok(
    db.prepare("select * from card_fts where card_fts match '守恒定'").get(),
  );
  assert.match(
    JSON.stringify(
      db
        .prepare(
          "explain query plan select * from cards where subject='PHY' and is_deleted=0 order by occurred_at desc",
        )
        .all(),
    ),
    /idx_cards_subject/,
  );
});
test("explicit rowid replacement and in-place evidence edits fail", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  db.exec(
    "insert into attachments(id,filename,mime_type,size_bytes,r2_key,upload_status,created_at) values('a','a','text/plain',1,'a','pending_upload','x')",
  );
  assert.throws(
    () =>
      db.exec(
        "insert or replace into attachments(rowid,id,filename,mime_type,size_bytes,r2_key,upload_status,created_at) values(1,'b','b','text/plain',1,'b','pending_upload','x')",
      ),
    /FORBIDDEN/,
  );
  assert.throws(
    () => db.exec("update attachments set filename='different'"),
    /IMMUTABLE/,
  );
  assert.throws(
    () => db.exec("update attachments set id='different'"),
    /IMMUTABLE/,
  );
});
