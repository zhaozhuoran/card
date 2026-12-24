import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import { create, change, read, stats, snapshot } from "../src/cards.ts";
import { schemas } from "../src/schema.ts";
import { id, replay } from "../src/core.ts";
test("D1 revisions, reads, retries and atomic outbox", async (t) => {
  const c = await local(t);
  const input = schemas.create_card.parse({
    subject: "物理学",
    question: "动量守恒定律",
    answers: [{ answer: "a", score: 1, max_score: 2 }],
    keywords: ["守恒"],
  });
  await assert.rejects(
    create(c, { ...input, subject: "other" }),
    /INVALID_SUBJECT/,
  );
  await assert.rejects(create(c, { ...input, score: 2, max_score: 1 }));
  const k = { ...c, key: "save", hash: "same" };
  const a = await create(k, input);
  assert.deepEqual(await create(k, input), a);
  await assert.rejects(replay({ ...k, hash: "different" }), /CONFLICT/);
  const db = c.env.DB;
  assert.ok(
    await db
      .prepare("SELECT * FROM card_fts WHERE card_fts MATCH '动量守'")
      .first(),
  );
  for (let i = 0; i < 2; i++)
    assert.equal((await read(c, [a.id], false, "get"))[0].read_count, 1);
  const update = () =>
    change(
      c,
      "update_card",
      schemas.update_card.parse({
        id: a.id,
        patch: { title: "new" },
        expected_revision: 1,
      }),
    );
  const writes = await Promise.allSettled([update(), update()]);
  assert.equal(writes.filter((w) => w.status === "fulfilled").length, 1);
  assert.equal((await snapshot(c, a.id)).answers.length, 1);
  await change(c, "delete_card", { id: a.id });
  assert.deepEqual(await read(c, [a.id], false, "get"), []);
  await change(c, "restore_card", { id: a.id });
  await change(c, "restore_revision", { id: a.id, revision: 1 });
  assert.equal((await snapshot(c, a.id)).title, null);
  assert.equal(
    (await stats(c, { include_deleted: false })).lost_parts.length,
    1,
  );
  assert.equal(await db.prepare("select count(*) n from jobs").first("n"), 5);
  for (const table of [
    "cards",
    "jobs",
    "card_reads",
    "card_revisions",
    "audit_events",
    "idempotency_keys",
    "owner",
  ])
    await assert.rejects(db.prepare("delete from " + table).run(), /FORBIDDEN/);
});
import { list } from "../src/cards.ts";
test("date ranges use Shanghai boundaries and statistics ignore page limits and unknown scores", async (t) => {
  const c = await local(t);
  for (const occurred_at of [
    "2026-12-23T15:59:59Z",
    "2026-12-23T16:00:00Z",
    "2026-12-24T15:59:59Z",
    "2026-12-24T16:00:00Z",
  ]) {
    await create(
      c,
      schemas.create_card.parse({
        subject: "Maths",
        occurred_at,
        annotate_human: "human",
        annotate_ai: "inference",
        answers: [{ answer: "a", answer_source: "teacher" }],
      }),
    );
  }
  const range = schemas.list_cards.parse({
    occurred_from: "2026-12-24",
    occurred_to: "2026-12-24",
    limit: 1,
  });
  const page = await list(c, range);
  assert.ok(page.cursor);
  assert.equal((await list(c, { ...range, cursor: page.cursor })).cursor, null);
  const group = (await stats(c, range)).groups[0];
  assert.equal(group.cards, 2);
  assert.equal(group.points, null);
  assert.equal(group.known, 0);
  const row = await snapshot(c, page.items[0].id);
  assert.equal(row.annotate_ai, "inference");
  assert.equal(row.annotate_human, "human");
  assert.equal(row.answers[0].answer_source, "teacher");
  assert.equal(row.read_count, 0);
});
