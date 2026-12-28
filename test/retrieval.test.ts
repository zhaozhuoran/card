import { test } from "node:test";
import assert from "node:assert/strict";
import { measured } from "../src/meter.ts";
import { details } from "../src/retrieval-metrics.ts";
import { local } from "./local.ts";
import { schemas } from "../src/schema.ts";
import { create, change } from "../src/cards.ts";
import { stage, start } from "../src/attachments.ts";
import { searchCards, probeProvider } from "../src/search.ts";
import { batcher } from "../src/embedding.ts";
import { permutation } from "../src/rerank.ts";
import { indexVisual } from "../src/visual.ts";
import { consume } from "../src/jobs.ts";
const vec = (n = 1) => Array(1536).fill(n);
const config = {
  EMBEDDING_MODEL: "google/gemini-embedding-2",
  EMBEDDING_BASE_URL: "https://local.invalid",
  EMBEDDING_DIMENSIONS: "1536",
  EMBEDDING_MAX_BYTES: "8000",
  INDEX_VERSION: "v1",
};
const reply = (order, tier = "priority") =>
  Response.json({
    model: "google/gemini-3.5-flash",
    service_tier: tier,
    provider: "Google",
    choices: [
      {
        finish_reason: "stop",
        message: { content: JSON.stringify({ order }) },
      },
    ],
  });
test("strict permutation rejects invalid types, extras, omissions, ranges and duplicates", () => {
  for (const order of [[true, 0], [0], [2, 0], [0, 0], ["1", 0], [0.5, 1]])
    assert.throws(() => permutation(JSON.stringify({ order }), 2));
  assert.throws(() => permutation('{"order":[0,1],"add":0}', 2));
});
test("priority changes only five, preserves cursor order and fails closed on races", async (t) => {
  const c = await local(t);
  Object.assign(c.env, config);
  for (let n = 0; n < 8; n++)
    await create(
      c,
      schemas.create_card.parse({
        subject: "MAT",
        question: "keyword " + n,
        annotate_human: "hidden",
      }),
    );
  const run = (args = {}) =>
    searchCards(
      c,
      schemas.search_cards.parse({
        mode: "keyword",
        query: "keyword",
        ...args,
      }),
    );
  const ids = (r) => r.items.map((i) => i.card.id);
  const base = ids(await run({ depth: "fast" }));
  assert.equal(base.length, 8);
  const stub = t.mock.method(globalThis, "fetch", async (_, init) => {
    const p = JSON.parse(init.body);
    assert.deepEqual(p.provider, {
      only: ["google-vertex/global/priority"],
      allow_fallbacks: false,
    });
    assert.equal(p.service_tier, "priority");
    assert.equal(p.reasoning.effort, "minimal");
    assert.equal(p.max_tokens, 64);
    assert.equal(p.temperature, 0);
    assert.equal(p.response_format.json_schema.strict, true);
    assert.doesNotMatch(init.body, /hidden/);
    return reply([4, 3, 2, 1, 0]);
  });
  let page = await run({ limit: 2 });
  assert.equal(page.rerank_status, "applied");
  await assert.rejects(run({ cursor: page.cursor, depth: "fast" }), /CURSOR/);
  const result = ids(page);
  while (page.cursor) {
    page = await run({ limit: 2, cursor: page.cursor });
    result.push(...ids(page));
  }
  assert.deepEqual(result, [...base.slice(0, 5).reverse(), ...base.slice(5)]);
  assert.equal(stub.mock.callCount(), 1);
  for (const fail of [
    () => reply([1, 1, 2, 3, 4]),
    () => reply([0, 1, 2, 3, 4], "default"),
    () => new Response(null, { status: 429 }),
    () => new Promise(() => {}),
  ]) {
    // Leave room for Miniflare D1 preparation before the hung fetch.
    c.env.RERANK = { timeout: 1000 };
    stub.mock.mockImplementation(fail);
    const r = await run();
    assert.equal(r.rerank_status, "fallback");
    assert.deepEqual(ids(r), base);
  }
  assert.equal(stub.mock.callCount(), 5);
  c.env.RERANK = {};
  stub.mock.mockImplementation(async () => {
    await change(c, "delete_card", { id: base[1] });
    return reply([4, 3, 2, 1, 0]);
  });
  const stale = await run();
  assert.equal(stale.rerank_status, "stale");
  assert.deepEqual(
    ids(stale),
    base.filter((_, i) => i !== 1),
  );
  assert.deepEqual(
    ids(
      await searchCards(
        { ...c, owner: "other" },
        schemas.search_cards.parse({ query: "keyword", mode: "keyword" }),
      ),
    ),
    [],
  );
});
test("visual queue visibility, image query reuse, deduplication, cleanup and restore", async (t) => {
  const c = await local(t);
  const store = new Map();
  let visible = false;
  const index = {
    upsert: async (rows) => rows.forEach((r) => store.set(r.id, r)),
    getByIds: async (ids) =>
      visible ? ids.map((id) => store.get(id)).filter(Boolean) : [],
    deleteByIds: async (ids) => ids.forEach((id) => store.delete(id)),
    query: async () => ({
      matches: [...store.keys()].map((id) => ({ id, score: 0.93 })),
    }),
  };
  Object.assign(c.env, config, {
    VISUAL_ENABLED: "true",
    VISUAL_INDEX: index,
    INDEX: { query: async () => ({ matches: [] }) },
    EMBEDDINGS: { send: async () => {} },
  });
  c.env = measured({ ...c.env, INSIGHTS_ENABLED: "true" });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    requests.push(JSON.parse(init.body));
    const p = requests.at(-1);
    if (p.messages) return reply([1, 0]);
    return Response.json({
      data: (Array.isArray(p.input) ? p.input : [p.input]).map((_, index) => ({
        index,
        embedding: vec(),
      })),
    });
  });
  await probeProvider(c.env);
  const attachments = [];
  for (const n of [1, 2]) {
    const { id } = await start(c, {
      mime_type: "image/jpeg",
      filename: "crop.jpg",
      size_bytes: 4,
    });
    await stage(c, id, new Uint8Array([255, 216, 255, n]).buffer);
    attachments.push({
      attachment_id: id,
      role: "question",
      description: "diagram",
    });
  }
  const { id } = await create(
    c,
    schemas.create_card.parse({
      subject: "PHY",
      question: "diagram",
      attachments,
    }),
  );
  const job = await c.env.DB.prepare("select id from jobs where entity_id=?")
    .bind("visual:" + id)
    .first("id");
  assert.ok(job);
  await consume(c, job);
  assert.equal(store.size, 2);
  assert.equal(requests[1].input[0].content[1].type, "image_url");
  visible = true;
  await indexVisual(c, id, 1);
  await indexVisual(c, id, 1);
  assert.equal(requests.length, 2);
  const telemetry = details(c.env.meter.counts, true);
  assert.equal(
    telemetry.stages.vectorize_visual_upsert.counters.mutation_accepted,
    1,
  );
  assert.equal(telemetry.stages.vectorize_visual_verify.errors.not_visible, 1);
  assert.equal(telemetry.stages.vectorize_visual_verify.counters.success, 1);
  assert.equal(
    telemetry.stages.vectorize_visual_verify.latencies.visibility_ms.count,
    2,
  );
  const run = () =>
    searchCards(
      c,
      schemas.search_cards.parse({
        image_attachment_id: attachments[0].attachment_id,
        depth: "fast",
      }),
    );
  const result = await run();
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].sources.visual, 0.93);
  assert.equal(requests.length, 3);
  assert.equal(requests.at(-1).provider.sort, "latency");
  await change(c, "delete_card", { id });
  await assert.rejects(run(), /INVALID_IMAGE/);
  await indexVisual(c, id, 2);
  assert.equal(store.size, 0);
  await change(c, "restore_card", { id });
  await indexVisual(c, id, 3);
  await indexVisual(c, id, 1);
  assert.equal(store.size, 2);
  assert.equal((await run()).items[0].card.revision, 3);
  store.delete([...store.keys()][0]);
  await c.env.DB.prepare("UPDATE visual_vectors SET updated_at='2000'").run();
  const { auditVisual } = await import("../src/visual.ts");
  await auditVisual(c);
  await indexVisual(c, id, 3);
  assert.equal(requests.at(-1).input.length, 1);
  assert.equal(store.size, 2);
  await create(
    c,
    schemas.create_card.parse({
      subject: "PHY",
      question: "diagram alternate",
      attachments: [attachments[1]],
    }),
  );
  const deep = await searchCards(
    c,
    schemas.search_cards.parse({ mode: "keyword", query: "diagram" }),
  );
  assert.equal(deep.rerank_status, "applied");
  assert.equal(
    requests.at(-1).messages[0].content.filter((p) => p.type === "image_url")
      .length,
    2,
  );
  c.env.VISUAL_INDEX = {
    query: async () => {
      throw Error("down");
    },
  };
  const fallback = await searchCards(
    c,
    schemas.search_cards.parse({ query: "diagram", depth: "fast" }),
  );
  assert.equal(fallback.degraded, true);
  assert.equal(fallback.items.length, 2);
});
test("batch maps by response index and rejects duplicate indices", async (t) => {
  const c = await local(t);
  Object.assign(c.env, config);
  let bad = false;
  const stub = t.mock.method(globalThis, "fetch", async (_, init) => {
    const p = JSON.parse(init.body);
    assert.equal(p.provider, undefined);
    return Response.json({
      data: (Array.isArray(p.input) ? p.input : [p.input])
        .map((_, index) => ({
          index: bad ? 0 : index,
          embedding: vec(index + 1),
        }))
        .reverse(),
    });
  });
  await probeProvider(c.env);
  const batch = batcher(c.env);
  const run = () =>
    Promise.all(Array.from({ length: 8 }, (_, i) => batch("text" + i)));
  assert.deepEqual(
    (await run()).map((r) => r.values[0]),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(stub.mock.callCount(), 2);
  bad = true;
  await assert.rejects(run(), /INVALID_BATCH/);
});

test("historical enrollment is bounded and idempotent without a text rebuild", async (t) => {
  const { backfillSQL } = await import("../scripts/backfill-visual.ts");
  const c = await local(t);
  const file = await start(c, {
    filename: "old.jpg",
    size_bytes: 4,
    mime_type: "image/jpeg",
  });
  await stage(c, file.id, new Uint8Array([255, 216, 255, 8]).buffer);
  for (let i = 0; i < 2; i++)
    await create(
      c,
      schemas.create_card.parse({
        subject: "MAT",
        question: "old " + i,
        attachments: [{ attachment_id: file.id }],
      }),
    );
  const db = c.env.DB;
  assert.equal(await db.prepare(backfillSQL(10)).first("next_batch"), 2);
  for (const n of [1, 1, 0])
    assert.equal(
      (await db.prepare(backfillSQL(1, true)).run()).meta.changes,
      n,
    );
  assert.equal(
    await db
      .prepare("select count(*) n from jobs where type='embed'")
      .first("n"),
    4,
  );
  assert.throws(() => backfillSQL(1000));
});
test("stage latency and inference charges aggregate once", async () => {
  const { latency, retrievalMetrics } =
    await import("../src/retrieval-metrics.ts");
  const { estimate } = await import("../src/pricing.ts");
  const counts = {
    search_requests: 2,
    search_degraded: 1,
    rerank_nano_usd: 900000,
  };
  for (const n of [11, 1400]) latency({ meter: { counts } }, "deep", n);
  const m = retrievalMetrics(counts);
  assert.equal(m.degraded_rate, 0.5);
  assert.equal(m.latency_upper_ms.deep.p95, 1500);
  assert.equal(estimate(counts).known_subtotal_usd, 0.0009);
  assert.equal(estimate(counts).per_search_usd, 0.00045);
});
