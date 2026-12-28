import { dueAt } from "../src/jobs.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { release } from "../scripts/deploy.ts";
import { compatible, migrations } from "../src/migrations.ts";
import worker from "../src/index.ts";
import { local } from "./local.ts";
import { unstable_readConfig } from "wrangler";
import {
  embeddingDimensions,
  embeddingModel,
} from "../src/embedding-config.ts";

test("production bindings require runtime secrets and match provider and queues", () => {
  const config = unstable_readConfig({ config: "wrangler.example.toml" });
  assert.equal(config.name, "knowledge-card");
  assert.equal(config.routes[0].pattern, "card.example.com");
  assert.equal(config.vars.EMBEDDING_MODEL, embeddingModel);
  assert.equal(Number(config.vars.EMBEDDING_DIMENSIONS), embeddingDimensions);
  for (const secret of [
    "OWNER_ALLOWLIST",
    "MICROSOFT_CLIENT_ID",
    "MICROSOFT_CLIENT_SECRET",
    "ONEDRIVE_TOKEN_ENCRYPTION_KEY",
    "EMBEDDING_API_KEY",
    "API_TOKEN",
    "SITES_TOKEN",
  ]) {
    assert.ok(config.secrets.required.includes(secret));
    assert.ok(!(secret in config.vars));
  }
  assert.deepEqual(config.triggers.crons, ["*/5 * * * *"]);
  const sunday = Date.UTC(2026, 11, 27, 19);
  assert.ok(dueAt(config.vars.VERIFY_CRON, sunday));
  assert.ok(!dueAt(config.vars.VERIFY_CRON, sunday + 300000));
  assert.ok(!dueAt(config.vars.VERIFY_CRON, sunday + 86400000));
  assert.ok(dueAt(config.vars.BACKUP_CRON, sunday - 3600000));
  assert.ok(dueAt(config.vars.BACKUP_CRON, sunday - 3600000 + 86400000));
  assert.ok(!dueAt(config.vars.BACKUP_CRON, sunday));
  assert.equal(config.queues.consumers.length, 3);
  for (const consumer of config.queues.consumers) {
    if (consumer.queue === config.vars.TELEMETRY_QUEUE) {
      assert.equal(consumer.max_batch_size, 100);
      assert.equal(consumer.max_retries, 3);
      continue;
    }
    assert.equal(consumer.max_retries, 5);
    assert.ok(
      config.queues.producers.some(
        (p) => p.queue === consumer.dead_letter_queue,
      ),
    );
  }
});

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const query = (sql) => db.prepare(sql).all();
  function apply(end = migrations.length, fail = -1) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY,name TEXT UNIQUE)",
    );
    for (let i = query("SELECT * FROM d1_migrations").length; i < end; i++) {
      db.exec("BEGIN");
      try {
        db.exec(readFileSync("migrations/" + migrations[i], "utf8"));
        if (i === fail) throw Error("injected");
        db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").run(
          migrations[i],
        );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  }
  return { db, query, apply };
}
test("fresh install and every upgrade retain data and serialize migration and publish", (t) => {
  for (let n = 0; n <= migrations.length; n++) {
    const { query, apply, db } = fixture(t);
    if (n) {
      apply(n);
      db.exec("INSERT INTO owner VALUES(1,'fixture')");
    }
    const race = () =>
      assert.throws(() => release(query, assert.fail, assert.fail), /holds/);
    release(
      query,
      () => {
        race();
        apply();
      },
      race,
    );
    release(query, assert.fail, () => {});
    if (n) assert.equal(query("SELECT id FROM owner")[0].id, "fixture");
  }
});
test("partial success resumes, failure or drift never publishes", (t) => {
  const { query, apply, db } = fixture(t);
  assert.throws(
    () => release(query, () => apply(4, 1), assert.fail),
    /injected/,
  );
  assert.equal(query("SELECT * FROM d1_migrations").length, 1);
  assert.throws(() => release(query, () => {}, assert.fail), /Incomplete/);
  release(query, apply, () => {});
  db.exec("DROP TABLE embedding_probe");
  assert.throws(
    () => release(query, assert.fail, assert.fail),
    /Schema mismatch/,
  );
  db.exec("UPDATE d1_migrations SET name='unknown' WHERE id=1");
  assert.throws(() => release(query, assert.fail, assert.fail), /Unexpected/);
});
test("HTTP, scheduled and queue handlers fail closed with an incompatible ledger", async (t) => {
  assert.ok(compatible([...migrations, "0011_example_expand.sql"]));
  assert.ok(!compatible([...migrations, "0011_breaking.sql"]));
  const { env } = await local(t);
  env.OWNER_ALLOWLIST = "other";
  env.LIMITER = { limit: async () => ({ success: true }) };
  await assert.rejects(worker.queue({ messages: [] }, env), /OWNER_MISMATCH/);
  await env.DB.prepare(
    "UPDATE d1_migrations SET name='unknown' WHERE id=1",
  ).run();
  const health = () =>
    worker.fetch(new Request("https://example.org/health"), env, {});
  assert.equal((await health()).status, 503);
  await assert.rejects(worker.scheduled({}, env), /SCHEMA_MIGRATION_REQUIRED/);
  await assert.rejects(
    worker.queue({ messages: [] }, env),
    /SCHEMA_MIGRATION_REQUIRED/,
  );
  await env.DB.prepare("DROP TABLE d1_migrations").run();
  assert.equal(
    (await (await health()).json()).error.code,
    "SCHEMA_MAINTENANCE_REQUIRED",
  );
});

test("subject upgrade is atomic, preserves existing cards, references and constraints", (t) => {
  const { query, apply, db } = fixture(t);
  apply(6);
  db.exec(`PRAGMA foreign_keys=ON;
 INSERT INTO cards(id,subject,type,answers,keywords,error_types,created_at,updated_at) VALUES('old','CHE','note','[]','[]','[]','x','x');
 INSERT INTO card_reads VALUES('read','old','x','get','r');
 INSERT INTO attachments(id,filename,mime_type,size_bytes,r2_key,upload_status,created_at) VALUES('a','a.png','image/png',8,'a','pending_upload','x');
 INSERT INTO card_attachments(id,card_id,attachment_id,role,sort_order,created_at) VALUES('link','old','a','other',0,'x');
 INSERT INTO card_revisions VALUES('r','old',1,'{}','delete_card','me','api','x');
 UPDATE cards SET revision=2,is_deleted=1,deleted_at='x' WHERE id='old';`);
  const state = () =>
    [
      "cards",
      "card_reads",
      "card_attachments",
      "card_revisions",
      "attachments",
    ].map((table) => query("select rowid,* from " + table));
  const before = state();
  assert.throws(() => apply(7, 6), /injected/);
  assert.deepEqual(state(), before);
  release(query, apply, () => {});
  release(query, assert.fail, () => {});
  assert.deepEqual(state(), before);
  assert.deepEqual(query("pragma foreign_key_check"), []);
  assert.throws(
    () => db.exec("UPDATE cards SET subject='CEM'"),
    /REVISION_CONFLICT/,
  );
  db.exec(
    "INSERT INTO card_revisions VALUES('r2','old',2,'{}','restore_card','me','api','y');UPDATE cards SET revision=3,is_deleted=0,deleted_at=NULL,subject='CEM'",
  );
  assert.equal(query("select subject from cards")[0].subject, "CEM");
});

test("telemetry upgrade retains old daily counters and learning history on release replay", (t) => {
  const { apply, db, query } = fixture(t);
  apply(9);
  db.exec(
    `INSERT INTO insight_days(day,counters,activity,updated_at) VALUES('2026-12-01','{"search_requests":9}','{"MAT.note.created":2}','2026-12-01')`,
  );
  release(query, apply, () => {});
  release(query, assert.fail, () => {});
  const [row] = query("SELECT * FROM insight_days");
  assert.deepEqual(JSON.parse(row.counters), { search_requests: 9 });
  assert.deepEqual(JSON.parse(row.activity), { "MAT.note.created": 2 });
  assert.equal(row.receipts, null);
});
