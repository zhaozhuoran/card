import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import { measured, count, flush } from "../src/meter.ts";
import { activity, inventory, reconcile } from "../src/collect.ts";
import { execute } from "../src/api.ts";
import { now, sql } from "../src/core.ts";
import { estimate, storage } from "../src/pricing.ts";
import { embeddingDimensions } from "../src/embedding-config.ts";

test("parallel atomic metering, one update per invocation and isolation", async (t) => {
  const c = await local(t);
  assert.equal(measured(c.env), c.env);
  c.env.INSIGHTS_ENABLED = "true";
  const metas = await Promise.all(
    Array.from({ length: 12 }, async () => {
      const e = measured(c.env);
      count(e, "workers_requests");
      const [result, again] = await Promise.all([flush(e), flush(e)]);
      assert.equal(again, undefined);
      return result;
    }),
  );
  t.diagnostic(JSON.stringify(metas.map((m) => [m.rows_read, m.rows_written])));
  assert.equal(metas.filter((m) => m.changes === 1).length, 12);
  const counters = JSON.parse(
    await sql(c, "SELECT counters FROM insight_days").first("counters"),
  );
  assert.deepEqual(counters, { workers_requests: 12, insights_updates: 12 });
  await sql(c, "DROP TABLE insight_days").run();
  c.env = measured(c.env);
  const card = await execute(c, "create_card", {
    subject: "math",
    title: "atomic",
  });
  assert.equal(await flush(c.env), undefined);
  assert.equal((await execute(c, "get_card", { id: card.id })).title, "atomic");
});
test("activity replay, rolling inventory, orphan reconciliation, read cache and cost", async (t) => {
  const c = await local(t);
  c.env = measured({
    ...c.env,
    INSIGHTS_ENABLED: "true",
    EMBEDDING_DIMENSIONS: String(embeddingDimensions),
    INSIGHTS_DAILY_USD: "0.00000001",
  });
  const a = await execute(c, "create_card", {
    subject: "math",
    title: "测试🙂",
  });
  const b = await execute(c, "create_card", {
    subject: "biology",
    title: "old",
  });
  await execute(c, "delete_card", { id: b.id });
  await execute(c, "update_card", { id: a.id, patch: { title: "测试🙂a" } });
  for (let i = 0; i < 2; i++) await execute(c, "get_card", { id: a.id });
  await Promise.allSettled([activity(c), activity(c)]);
  await activity(c);
  await inventory(c, now());
  await c.env.STAGING.put("staging/orphan", "abc");
  await reconcile(c, now());
  await reconcile(c, now());
  assert.equal(c.env.meter.counts.r2_list, 1);
  await flush(c.env);
  const report = await execute(c, "get_statistics", {});
  assert.deepEqual(report.series[0].events, {
    created: 2,
    deleted: 1,
    modified: 1,
    reads: 1,
  });
  assert.deepEqual(report.milestones, [1]);
  assert.deepEqual(report.achievements, ["first_active_day"]);
  assert.equal(report.inventory.active_cards, 1);
  assert.equal(report.inventory.historical_cards, 2);
  assert.equal(report.inventory.characters, 4);
  assert.equal(report.inventory.vectorize_dimensions, embeddingDimensions);
  assert.ok(report.inventory.d1_logical_bytes > 0);
  assert.equal(report.heatmap[now().slice(0, 10)], 5);
  assert.equal(
    (await execute(c, "get_statistics", { subject: "BIO" })).series[0].events
      .created,
    1,
  );
  const usage = await execute(c, "get_usage", { service: "r2" });
  assert.equal(usage.r2.orphan_objects, 1);
  assert.equal(usage.r2.bytes, 3);
  assert.equal(usage.series[0].measured.r2_list, 1);
  assert.equal(await execute(c, "get_usage", { service: "r2" }), usage);
  assert.equal(c.env.meter.counts.insights_hits, 1);
  const cost = await execute(c, "get_cost", { granularity: "total" });
  assert.equal(cost.series[0].actual_bill_usd, null);
  assert.ok(cost.series[0].known_subtotal_usd > 0);
  assert.equal(cost.alerts.length, 1);
  assert.equal(
    estimate({
      embedding_search_tokens: 1e6,
      search_requests: 2,
      workers_requests: 1e6,
    }).per_search_usd,
    0.1,
  );
  assert.equal(estimate({ embedding_index_calls: 1 }).known_subtotal_usd, null);
  assert.equal(
    estimate({ embedding_index_calls: 1, embedding_index_tokens: 1e6 })
      .per_embedding_usd,
    0.2,
  );
  await assert.rejects(execute(c, "get_usage", { from: "2026-02-30" }));
});
test("backfill resumes across pages without duplicates", async (t) => {
  const c = await local(t);
  const a = await execute(c, "create_card", { subject: "math", title: "x" });
  await c.env.DB.batch(
    Array.from({ length: 70 }, (_, i) =>
      sql(
        c,
        "INSERT INTO card_reads VALUES(?,?,?,?,?)",
        String(i),
        a.id,
        now(),
        "get_card",
        String(i),
      ),
    ),
  );
  await activity(c);
  assert.equal(
    JSON.parse(
      await sql(
        c,
        "SELECT value FROM insight_state WHERE name='activity'",
      ).first("value"),
    ).card_reads,
    64,
  );
  await activity(c);
  await activity(c);
  assert.equal(
    (await execute(c, "get_statistics", {})).series[0].events.reads,
    70,
  );
});

test("sampled storage uses calendar months and unknown R2 transition prices stay absent", () => {
  const sample = storage(
    "2026-12-26",
    { d1_bytes: 31e9, vectorize_scalars: 31e8 },
    { bytes: 31e9 },
  );
  const cost = estimate(sample);
  assert.deepEqual(cost.theoretical_usd, {
    d1: 0.75,
    vectorize: 1.05,
    r2: 0.015,
  });
  assert.deepEqual(storage("2027-02-01", undefined, { bytes: 1 }), {});
});

test("bounded legacy pages, cold and warm reads and no provider calls", async (t) => {
  const c = await local(t);
  await sql(
    c,
    `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<130)
 INSERT INTO cards(id,subject,type,answers,keywords,error_types,created_at,updated_at)
 SELECT printf('c%d',i),'MAT','note','[]','[]','[]',?,? FROM seq`,
    now(),
    now(),
  ).run();
  const fetch = t.mock.method(globalThis, "fetch", assert.fail);
  c.env = measured({ ...c.env, INSIGHTS_ENABLED: "true" });
  const pages = await Promise.all(
    Array.from({ length: 8 }, () => execute({ ...c }, "get_statistics", {})),
  );
  const page = pages[0];
  assert.ok(pages.every((p) => p === page));
  assert.equal(c.env.meter.counts.insights_coalesced, 7);
  assert.equal(c.env.meter.counts.insights_rows_written, 0);
  assert.equal(page.details_complete, false);
  const reads = c.env.meter.counts.insights_rows_read;
  assert.equal(page.groups[0].cards, 128);
  assert.equal(
    (await execute(c, "get_statistics", {})).next_before_rowid,
    page.next_before_rowid,
  );
  assert.equal(c.env.meter.counts.insights_rows_read, reads);
  t.diagnostic("cold report rows read " + reads + ", cached additional rows 0");
  assert.equal(
    (
      await execute(c, "get_statistics", {
        before_rowid: page.next_before_rowid,
      })
    ).groups[0].cards,
    2,
  );
  const small = await execute(c, "get_statistics", { page_size: 3 });
  assert.equal(small.groups[0].cards, 3);
  assert.equal(small.next_before_rowid, 128);
  assert.equal(fetch.mock.callCount(), 0);
});

test("failed single-flight queries release their slot and telemetry never meters its own flush", async (t) => {
  const c = await local(t);
  c.env = measured({ ...c.env, INSIGHTS_ENABLED: "true" });
  await sql(c, "ALTER TABLE insight_days RENAME TO unavailable").run();
  const calls = await Promise.allSettled(
    Array.from({ length: 3 }, () => execute({ ...c }, "get_usage", {})),
  );
  assert.ok(calls.every((r) => r.status === "rejected"));
  await sql(c, "ALTER TABLE unavailable RENAME TO insight_days").run();
  const usage = await execute(c, "get_usage", {});
  assert.deepEqual(usage.series, []);
  const prior = { ...c.env.meter.counts };
  await flush(c.env);
  assert.deepEqual(c.env.meter.counts, { ...prior, insights_updates: 1 });
  assert.equal(
    JSON.parse(
      await sql(c, "SELECT counters FROM insight_days").first("counters"),
    ).insights_updates,
    1,
  );
});

test("inventory caps a long metadata tail and resumes at the fixed ceiling", async (t) => {
  const c = await local(t);
  await sql(
    c,
    `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<300)
 INSERT INTO audit_events SELECT printf('a%d',i),'me','system','sample','job','j','{}',? FROM seq`,
    now(),
  ).run();
  await inventory(c, now());
  const state = async () =>
    JSON.parse(
      await sql(
        c,
        "SELECT value FROM insight_state WHERE name='inventory'",
      ).first("value"),
    );
  assert.equal((await state()).cursor, 128);
  await sql(
    c,
    "INSERT INTO audit_events VALUES('later','me','system','sample','job','j','{}',?)",
    now(),
  ).run();
  await inventory(c, now());
  const final = await state();
  assert.ok(final.finished);
  assert.equal(final.counts.d1_rows, 301);
});
