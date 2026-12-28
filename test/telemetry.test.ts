import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import {
  classify,
  duration,
  attempt,
  finishAttempt,
  responseData,
  clock,
} from "../src/observe.ts";
import { aggregate, envelope, merge } from "../src/rollup.ts";
import { details } from "../src/retrieval-metrics.ts";
import { measured, flush } from "../src/meter.ts";
import { execute } from "../src/api.ts";
import { probeProvider, requestEmbedding, batcher } from "../src/embedding.ts";
import { vectorIndex } from "../src/vector-metrics.ts";
import worker from "../src/index.ts";

test("exclusive failure taxonomy and a single terminal attempt even after a timeout race", async () => {
  for (const [reason, ...args] of [
    ["timeout", new DOMException("", "TimeoutError")],
    ["rate_limit", null, 429],
    ["context_overflow", null, 400, "context_length_exceeded"],
    ["output_truncated", null, 200, null, "length"],
    ["authentication_error", null, 401],
    ["quota_exceeded", null, 429, "insufficient_quota"],
    ["api_4xx", null, 422],
    ["api_5xx", null, 502],
    ["network_error", new TypeError("secret")],
    ["provider_unavailable", null, 503],
    ["invalid_json", new SyntaxError()],
    ["schema_error", Error("SCHEMA_ERROR")],
    ["empty_output", Error("EMPTY_OUTPUT")],
    ["invalid_ranking", Error("INVALID_ORDER")],
    ["cancelled", new DOMException("", "AbortError")],
    ["unknown", Error("other")],
  ])
    assert.equal(classify(...args), reason);
  const e = { meter: { counts: {} } };
  const a = attempt("rerank");
  a.start = clock();
  finishAttempt(e, a, Error("timeout"));
  finishAttempt(e, a);
  const r = details(e.meter.counts, true);
  assert.equal(r.stages.rerank.counters.attempts, 1);
  assert.equal(r.stages.rerank.success_rate, null);
  assert.equal(r.breakdown.by_actual_unknown.attempt_errors.timeout, 1);
  assert.equal(r.stages.rerank.usage.input_tokens, null);
  assert.equal(r.stages.rerank.cost.reported.usd, null);
  const b = attempt("rerank");
  await assert.rejects(
    responseData(
      b,
      Response.json({ error: { code: "context_length_exceeded" } }),
      1000,
    ),
  );
  assert.equal(b.reason, "context_overflow");
});
test("merge extrema and cumulative ranks from unequal windows, preserve missing history", () => {
  const a = { meter: { counts: {} } },
    b = { meter: { counts: {} } };
  for (const n of [10, 2000, 2000.5, 30000, 30001]) duration(a, "search", n);
  duration(b, "search", 5);
  merge(a.meter.counts, b.meter.counts);
  const d = details(a.meter.counts, true).search.latency;
  assert.equal(d.min, 5);
  assert.equal(d.max, 30001);
  assert.equal(d.p50, 2000);
  assert.equal(d.p99, null);
  assert.equal(d.histogram[2250], 1);
  assert.equal(d.histogram[30000], 1);
  assert.equal(d.overflow, 1);
  assert.equal(d.average, d.sum / 6);
  assert.equal(details({ search_requests: 2 }).search, null);
  assert.equal(details({}).telemetry.completeness, "unavailable");
});
test("D1 replay, concurrent CAS, late UTC rollover, partial commit and migration compatibility", async (t) => {
  const c = await local(t);
  const db = c.env.DB;
  const at = Date.parse("2026-02-01T00:00:05Z");
  const first = envelope(
    { search_requests: 1, "r:search:requests": 1, "r:search:failure": 1 },
    at - 8000,
  );
  const second = envelope(
    { search_requests: 3, "r:search:requests": 3, "r:search:success": 3 },
    at,
  );
  await db
    .prepare(
      "INSERT INTO insight_days(day,updated_at,counters) VALUES('2026-01-31','x','{\"search_requests\":4}')",
    )
    .run();
  await db
    .prepare(
      "CREATE TRIGGER stop_insert BEFORE INSERT ON insight_days WHEN NEW.day='2026-02-01' BEGIN SELECT RAISE(ABORT,'injected'); END",
    )
    .run();
  await assert.rejects(aggregate(db, [first, second], at));
  await db.prepare("DROP TRIGGER stop_insert").run();
  await Promise.all([
    aggregate(db, [first, second], at),
    aggregate(db, [second, second], at),
  ]);
  const late = envelope({ workers_requests: 1 }, at - 9000);
  assert.equal((await aggregate(db, [late, first], at + 1000)).events, 1);
  assert.equal(
    (await aggregate(db, [late, first, second], at + 2000)).rows_written,
    0,
  );
  assert.equal((await aggregate(db, [first], at + 610000)).events, 0);
  const report = await execute(c, "get_usage", {
    granularity: "total",
    detail: "full",
  });
  const row = report.series[0];
  assert.equal(row.measured.search_requests, 8);
  assert.equal(row.retrieval.search.success_rate, 0.75);
  assert.equal(row.retrieval.telemetry.sample_count, 3);
  assert.equal(row.retrieval.telemetry.aggregation_lag_ms, 10000);
  assert.equal(row.retrieval.telemetry.observed_to, new Date(at).toISOString());
  assert.equal(
    Object.keys(row.measured).some((k) => k.includes(":")),
    false,
  );
  assert.equal(
    (await execute(c, "get_cost", { granularity: "total" })).series[0]
      .telemetry_infrastructure_usd,
    (3 * 1.2) / 1e6,
  );
});
const config = {
  INSIGHTS_ENABLED: "true",
  EMBEDDING_BASE_URL: "https://invalid.local",
  EMBEDDING_DIMENSIONS: "1536",
  EMBEDDING_MODEL: "google/gemini-embedding-2",
  INDEX_VERSION: "v1",
  EMBEDDING_MAX_BYTES: "8000",
};
const embedding = () =>
  Response.json({
    data: [{ embedding: Array(1536).fill(1) }],
    usage: { prompt_tokens: 3 },
  });
test("hybrid fast/deep, timeout, invalid 200 and fallback remain observable through private contract", async (t) => {
  const c = await local(t);
  const bodies = [];
  Object.assign(c.env, config, {
    TELEMETRY: { send: async (b) => bodies.push(b) },
    INDEX: { query: async () => ({ matches: [] }) },
  });
  for (let i = 0; i < 2; i++)
    await execute({ ...c, request: crypto.randomUUID() }, "create_card", {
      subject: "MAT",
      question: "secretword " + i,
    });
  let mode = "ok";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("embeddings"))
      return mode === "offline"
        ? new Response(null, { status: 503 })
        : embedding();
    if (mode === "timeout") return new Promise(() => {});
    if (mode === "rate") return new Response(null, { status: 429 });
    return Response.json({
      model: "google/gemini-3.5-flash",
      provider: "Google",
      service_tier: "priority",
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        cost: 0.001,
        total_tokens: 110,
        completion_tokens_details: { reasoning_tokens: 1 },
      },
      choices: [
        {
          finish_reason: mode === "short" ? "length" : "stop",
          message: {
            content:
              mode === "invalid"
                ? "{"
                : mode === "bad"
                  ? '{"order":[1,1]}'
                  : '{"order":[1,0]}',
          },
        },
      ],
    });
  });
  await probeProvider(c.env);
  for (mode of [
    "fast",
    "ok",
    "bad",
    "invalid",
    "short",
    "rate",
    "timeout",
    "offline",
  ]) {
    const e = measured({
      ...c.env,
      RERANK: { timeout: mode === "timeout" ? 500 : 2000 },
    });
    const result = await execute({ ...c, env: e }, "search_cards", {
      query: "secretword",
      depth: mode === "fast" ? "fast" : "deep",
    });
    assert.equal(result.items.length, 2);
    assert.equal(result.degraded, !["fast", "ok"].includes(mode));
    await Promise.all([flush(e), flush(e)]);
  }
  assert.equal(bodies.length, 8);
  assert.doesNotMatch(
    JSON.stringify(bodies),
    /secretword|Bearer|invalid.local/,
  );
  await aggregate(c.env.DB, bodies);
  const r = (
    await execute(c, "get_usage", { detail: "full", granularity: "total" })
  ).series[0].retrieval;
  assert.equal(r.search.counters.success, 8);
  assert.equal(r.search.counters.degraded, 6);
  assert.equal(r.stages.lexical.counters.requests, 8);
  assert.equal(r.stages.vectorize_document_query.counters.requests, 7);
  assert.equal(r.stages.embedding_search.errors.provider_unavailable, 1);
  assert.equal(r.embedding_cache.status, "disabled");
  const rr = r.stages.rerank;
  assert.deepEqual(rr.errors, {
    invalid_ranking: 1,
    invalid_json: 1,
    output_truncated: 1,
    rate_limit: 1,
    timeout: 1,
  });
  assert.deepEqual(rr.attempt_errors, rr.errors);
  assert.equal(rr.counters.skipped, 1);
  assert.equal(rr.counters.attempts, 7);
  assert.equal(rr.counters.fallback, 5);
  assert.equal(rr.top1_changed_rate, 1);
  assert.equal(rr.cost.reported.failed_attempt_usd, 0.003);
  assert.equal(rr.cost.reported.per_request_usd, null);
  assert.equal(r.breakdown.by_actual_unknown.counters.failure, 2);
  assert.equal(rr.latencies.timeout_ms.count, 1);
  const e = measured({
    ...c.env,
    TELEMETRY: {
      send: async () => {
        throw Error("queue");
      },
    },
  });
  const result = await execute({ ...c, env: e }, "search_cards", {
    query: "secretword",
    mode: "keyword",
    depth: "fast",
  });
  await flush(e);
  assert.equal(result.items.length, 2);
});
test("request cache, retry, error and batched input accounting", async (t) => {
  const c = await local(t);
  const e = measured({ ...c.env, ...config, embeddingCache: new Map() });
  const stub = t.mock.method(globalThis, "fetch", async () => embedding());
  await probeProvider(e);
  for (const _ of [1, 2])
    await requestEmbedding(e, "text", undefined, "search");
  e.meter.retry = true;
  stub.mock.mockImplementation(async () => new Response(null, { status: 429 }));
  await assert.rejects(requestEmbedding(e, "index", undefined, "index"));
  stub.mock.mockImplementation(async () => embedding());
  await requestEmbedding(e, "index", undefined, "index");
  e.meter.retry = false;
  e.embedBatch = batcher(e);
  stub.mock.mockImplementation(async () =>
    Response.json({
      data: [0, 1].map((index) => ({ index, embedding: Array(1536).fill(1) })),
    }),
  );
  await Promise.all(
    ["a", "b"].map((x) => requestEmbedding(e, x, undefined, "index")),
  );
  const r = details(e.meter.counts, true);
  assert.equal(r.embedding_cache.hit_rate, 0.5);
  assert.equal(r.embedding_cache.hit_latency.count, 1);
  assert.equal(r.embedding_cache.miss_latency.count, 1);
  assert.equal(r.stages.embedding_search.counters.attempts, 1);
  const i = r.stages.embedding_index;
  assert.equal(i.counters.requests, 4);
  assert.equal(i.counters.attempts, 3);
  assert.equal(i.counters.retry_success, 1);
  assert.equal(i.counters.retries, 2);
  assert.equal(i.counters.vectors, 3);
  assert.equal(i.errors.rate_limit, 1);
});
test("mutation acceptance is independent of visibility and failed consumers are bounded", async () => {
  const e = { meter: { counts: {} } };
  const v = vectorIndex(
    e,
    {
      upsert: async () => ({ mutationId: "x" }),
      getByIds: async () => [],
      query: async () => {
        throw new TypeError("network");
      },
    },
    "visual",
  );
  await v.upsert([{}]);
  await v.getByIds(["x"]);
  await assert.rejects(v.query([1], {}));
  const r = details(e.meter.counts, true);
  assert.equal(r.stages.vectorize_visual_upsert.counters.mutation_accepted, 1);
  assert.equal(r.stages.vectorize_visual_verify, undefined);
  assert.equal(r.stages.vectorize_visual_query.errors.network_error, 1);
  let retries = 0,
    acks = 0;
  await worker.queue(
    {
      queue: "card-telemetry",
      messages: [1, 4].map((attempts) => ({
        attempts,
        body: envelope({ workers_requests: 1 }),
        retry: () => retries++,
        ack: () => acks++,
      })),
    },
    {},
  );
  assert.equal(retries, 1);
  assert.equal(acks, 1);
  assert.throws(() => envelope({ ["a".repeat(33000)]: 1 }));
});

test("weighted bucket counts merge by frequency and complete cost uses total attempts", () => {
  // An offline weighted distribution. The live queue never samples.
  const v = {};
  for (const [ms, weight] of [
    [1500, 99],
    [30000, 1],
  ]) {
    const e = { meter: { counts: {} } };
    duration(e, "rerank", ms);
    const weighted = Object.fromEntries(
      Object.entries(e.meter.counts).map(([k, n]) => [
        k,
        /:(min|max)$/.test(k) ? n : n * weight,
      ]),
    );
    merge(v, weighted);
  }
  merge(v, {
    "r:rerank:requests": 100,
    "r:rerank:attempts": 100,
    "r:rerank:success": 99,
    "r:rerank:failure": 1,
    "r:rerank:reported_nano_usd": 100000000,
    "r:rerank:reported_nano_usd_samples": 100,
  });
  const r = details(v, true).stages.rerank;
  assert.equal(r.latency.p99, 1500);
  assert.equal(r.latency.max, 30000);
  assert.equal(r.latency.average, 1785);
  assert.equal(r.cost.reported.per_request_usd, 0.001);
  assert.equal(r.cost.reported.per_success_usd, 0.1 / 99);
  assert.equal(r.cost.reported.per_1000_usd, 1);
});
test("consumer retry after committed but unacknowledged batch does not recurse or duplicate", async (t) => {
  const c = await local(t);
  const body = envelope({ insights_queries: 1, insights_hits: 1 });
  const messages = [
    {
      body,
      attempts: 1,
      retry() {},
      ack() {
        assert.fail();
      },
    },
  ];
  let acks = 0;
  const e = {
    ...c.env,
    INSIGHTS_ENABLED: "true",
    TELEMETRY: { send: assert.fail },
  };
  const batch = {
    queue: "card-telemetry",
    messages,
    ackAll() {
      acks++;
    },
  };
  await worker.queue(batch, e);
  await worker.queue(batch, e);
  assert.equal(acks, 2);
  const report = await execute(c, "get_usage", {
    service: "insights",
    granularity: "total",
  });
  const v = report.series[0].measured;
  assert.equal(v.insights_queries, 1);
  assert.equal(v.insights_hits, 1);
  assert.equal(v.insights_updates, 1);
  assert.equal(v.insights_telemetry_events, 1);
});
