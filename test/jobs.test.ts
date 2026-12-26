import { probeSignature } from "../src/search.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import { create, change, read } from "../src/cards.ts";
import { schemas } from "../src/schema.ts";
import { consume, dispatch, maintenance, retry } from "../src/jobs.ts";
import { start } from "../src/attachments.ts";
import { exportData } from "../src/backup.ts";
import { restore } from "../scripts/restore.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("expired dispatch, duplicate delivery, DLQ, blocked archival, reconciliation and backup restore", async (t) => {
  const c = await local(t),
    db = c.env.DB;
  const sent = [],
    dead = [];
  c.env.EMBEDDINGS = c.env.ATTACHMENTS = { send: async (id) => sent.push(id) };
  c.env.EMBEDDINGS_DLQ = { send: async (id) => dead.push(id) };
  const a = await create(
    c,
    schemas.create_card.parse({ subject: "MAT", question: "integral" }),
  );
  await dispatch(c);
  assert.equal(sent.length, 0);
  await db
    .prepare(
      "INSERT INTO embedding_probe(signature,checked_at,status) VALUES(?,0,'ready')",
    )
    .bind(probeSignature(c.env))
    .run();
  await dispatch(c);
  await dispatch(c);
  assert.equal(sent.length, 1);
  await db.prepare("UPDATE jobs SET lease_until='2000',attempts=7").run();
  await dispatch(c);
  assert.equal(sent.length, 2);
  await Promise.all(sent.map((k) => consume(c, k)));
  assert.deepEqual(dead, [sent[0]]);
  assert.equal((await retry(c)).retried, 1);
  const file = await start(c, {
    filename: "proof.txt",
    size_bytes: 3,
    mime_type: "text/plain",
  });
  await c.env.STAGING.put("staging/" + file.id, "abc");
  await maintenance(c, Date.now());
  const row = await db
    .prepare("SELECT id FROM jobs WHERE type='archive'")
    .first();
  await consume(c, row.id);
  assert.equal(
    await db
      .prepare("SELECT attempts FROM jobs WHERE status='blocked'")
      .first("attempts"),
    0,
  );
  assert.ok(await c.env.STAGING.head("staging/" + file.id));
  await read(c, [a.id], false, "get");
  await change(c, "delete_card", { id: a.id });
  const dir = mkdtempSync(join(tmpdir(), "card-test-"));
  const m = await exportData(c, async (name, data) =>
    writeFileSync(join(dir, name), new Uint8Array(data)),
  );
  assert.equal(new Set(m.parts.map((p) => p.file)).size, 1);
  const sql = await restore(dir);
  assert.match(sql, /INSERT INTO card_revisions/);
  assert.match(sql, /INSERT INTO card_fts/);
  assert.doesNotMatch(sql, /oauth_sessions|encrypted_tokens/);
  writeFileSync(join(dir, m.parts[0].file), "bad");
  await assert.rejects(restore(dir), /checksum/);
  const split = await exportData(
    c,
    async (name, data) => writeFileSync(join(dir, name), new Uint8Array(data)),
    1,
  );
  assert.equal(
    new Set(split.parts.map((p) => p.file)).size,
    split.parts.length,
  );
  assert.equal(await restore(dir), sql);
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      ...split,
      schema_version: 1,
      parts: split.parts.map(({ bytes, ...p }) => p),
    }),
  );
  assert.equal(await restore(dir), sql);
});
