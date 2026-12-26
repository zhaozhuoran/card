import { measured } from "../src/meter.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import { change, create, snapshot } from "../src/cards.ts";
import { schemas } from "../src/schema.ts";
import {
  probeProvider,
  providerReady,
  indexCard,
  searchCards,
} from "../src/search.ts";
test("keyword, trigram, RRF, truncation, stale vectors, soft deletes and fallback", async (t) => {
  const c = await local(t);
  c.env = measured({ ...c.env, INSIGHTS_ENABLED: "true" });
  let vectors = [];
  Object.assign(c.env, {
    INDEX_VERSION: "v1",
    EMBEDDING_MODEL: "google/gemini-embedding-2",
    EMBEDDING_BASE_URL: "https://openrouter.ai/api/v1",
    EMBEDDING_MAX_BYTES: "16",
    EMBEDDING_DIMENSIONS: "1536",
    INDEX: {
      upsert: async (rows) => vectors.push(...rows),
      getByIds: async ([id]) => vectors.filter((r) => r.id === id),
      deleteByIds: async () => {},
      query: async () => ({
        matches: vectors.map((r) => ({ ...r, score: 0.9 })),
      }),
    },
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, "https://openrouter.ai/api/v1/embeddings");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "google/gemini-embedding-2");
    assert.equal(body.dimensions, 1536);
    return Response.json({
      model: "google/gemini-embedding-2",
      usage: { prompt_tokens: 42 },
      data: [{ embedding: Array(1536).fill(0.01) }],
    });
  });
  await probeProvider(c.env);
  assert.ok(await providerReady(c.env));
  const a = await create(
    c,
    schemas.create_card.parse({
      subject: " Physics ",
      question: "动量守恒公式 F=ma",
    }),
  );
  await indexCard(c, a.id, 1);
  assert.equal(vectors[0].values.length, 1536);
  assert.equal(c.env.meter.counts.vectorize_deletes, undefined);
  assert.equal(c.env.meter.counts.embedding_probe_calls, 1);
  assert.equal(c.env.meter.counts.embedding_index_tokens, 42);
  assert.equal(
    c.env.meter.counts.vectorize_upsert_dimensions,
    vectors[0].values.length,
  );
  const search = (mode, query = "动量守恒", args = {}) =>
    searchCards(c, schemas.search_cards.parse({ query, mode, ...args }));
  for (const mode of ["fulltext", "keyword", "semantic", "hybrid"])
    assert.equal((await search(mode)).items.length, 1);
  assert.equal(
    (await search("hybrid", "守恒", { full: true })).items[0].card.read_count,
    1,
  );
  assert.equal((await search("keyword", "F=ma")).items.length, 1);
  assert.equal(
    (await search("semantic", "query", { subject: "bio" })).items.length,
    0,
  );
  assert.equal((await snapshot(c, a.id)).truncated, 1);
  await change(c, "update_card", { id: a.id, patch: { title: "new" } });
  await indexCard(c, a.id, 1);
  assert.equal((await search("semantic")).items.length, 0);
  await indexCard(c, a.id, 2);
  assert.equal((await search("semantic")).items.length, 1);
  globalThis.fetch.mock.mockImplementation(
    async () => new Response(null, { status: 503 }),
  );
  assert.equal((await search("semantic")).degraded, true);
  assert.equal(c.env.meter.counts.embedding_search_failures, 1);
  await change(c, "delete_card", { id: a.id });
  assert.equal((await search("hybrid")).items.length, 0);
  assert.equal(
    (await search("fulltext", "动量守恒", { include_deleted: true })).items
      .length,
    1,
  );
});

test("reject incompatible vectors and settings before Vectorize access", async (t) => {
  const c = await local(t);
  const card = await create(
    c,
    schemas.create_card.parse({ subject: "Physics", question: "momentum" }),
  );
  const query = t.mock.fn(),
    upsert = t.mock.fn();
  Object.assign(c.env, {
    EMBEDDING_MODEL: "google/gemini-embedding-2",
    EMBEDDING_DIMENSIONS: "1536",
    EMBEDDING_BASE_URL: "https://example.org",
    EMBEDDING_MAX_BYTES: "8000",
    INDEX: { query, upsert },
  });
  let size = 0,
    model;
  const provider = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ model, data: [{ embedding: Array(size).fill(1) }] }),
  );
  await probeProvider(c.env);
  assert.equal(await providerReady(c.env), false);
  assert.equal(
    await c.env.DB.prepare("SELECT diagnostic FROM embedding_probe").first(
      "diagnostic",
    ),
    "unspecified_0",
  );
  await probeProvider(c.env);
  assert.equal(provider.mock.callCount(), 1);
  await assert.rejects(indexCard(c, card.id, 1), /CHECK_REQUIRED/);
  await c.env.DB.prepare("UPDATE embedding_probe SET checked_at=0").run();
  size = 1536;
  model = "gemini-embedding-2-preview";
  await probeProvider(c.env);
  assert.equal(await providerReady(c.env), false);
  await c.env.DB.prepare("UPDATE embedding_probe SET checked_at=0").run();
  model = "gemini-embedding-2";
  await probeProvider(c.env);
  assert.equal(await providerReady(c.env), true);
  assert.equal(
    await c.env.DB.prepare("SELECT diagnostic FROM embedding_probe").first(
      "diagnostic",
    ),
    "native_1536",
  );
  model = "other/gemini-embedding-2";
  await assert.rejects(indexCard(c, card.id, 1));
  model = "gemini-embedding-2";
  provider.mock.resetCalls();
  for (size of [1535, 1537, 3072]) {
    await assert.rejects(indexCard(c, card.id, 1));
    for (const mode of ["semantic", "hybrid"]) {
      const result = await searchCards(
        c,
        schemas.search_cards.parse({ mode, query: "momentum" }),
      );
      assert.equal(result.degraded, true);
    }
  }
  assert.equal(provider.mock.callCount(), 9);
  c.env.EMBEDDING_DIMENSIONS = "3072";
  await assert.rejects(indexCard(c, card.id, 1), /EMBEDDING_CONFIG/);
  c.env.EMBEDDING_DIMENSIONS = "1536";
  c.env.EMBEDDING_MODEL = "other";
  await assert.rejects(indexCard(c, card.id, 1), /EMBEDDING_CONFIG/);
  assert.equal(provider.mock.callCount(), 9);
  assert.equal(query.mock.callCount(), 0);
  assert.equal(upsert.mock.callCount(), 0);
});

test("visibility retries reuse the submitted vector and distinguish empty results", async (t) => {
  const c = await local(t);
  let stored,
    visible = false;
  const sent = [];
  const { dispatch, consume } = await import("../src/jobs.ts");
  Object.assign(c.env, {
    EMBEDDING_MODEL: "google/gemini-embedding-2",
    EMBEDDING_DIMENSIONS: "1536",
    EMBEDDING_BASE_URL: "https://example.org",
    EMBEDDING_MAX_BYTES: "8000",
    INDEX_VERSION: "v1",
    INDEX: {
      upsert: t.mock.fn(async ([row]) => {
        stored = row;
      }),
      getByIds: async () => [stored],
      query: async () => ({
        matches: visible ? [{ id: stored.id, score: 1 }] : [],
      }),
      deleteByIds: t.mock.fn(),
    },
    EMBEDDINGS: { send: async (id, opts) => sent.push([id, opts]) },
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ embedding: Array(1536).fill(1) }] }),
  );
  await probeProvider(c.env);
  const a = await create(
    c,
    schemas.create_card.parse({
      subject: "BIO",
      question: "光合作用",
      source_group_id: "photo",
    }),
  );
  await dispatch(c);
  const key = sent[0][0];
  await consume(c, key);
  assert.deepEqual(sent[1], [key, { delaySeconds: 2 }]);
  const row = await snapshot(c, a.id);
  assert.ok(row.vector_submitted_at);
  assert.equal(row.embedding_revision, null);
  const search = (group) =>
    searchCards(
      c,
      schemas.search_cards.parse({ query: "光合作用", source_group_id: group }),
    );
  const early = await search("photo");
  assert.equal(early.semantic_status, "indexing");
  assert.equal(early.items[0].card.indexing_status, "indexing");
  assert.equal(early.items[0].sources.semantic, undefined);
  const empty = await search("other");
  assert.equal(empty.semantic_status, "ready");
  assert.equal(empty.degraded, false);
  assert.deepEqual(empty.items, []);
  visible = true;
  await c.env.DB.prepare("UPDATE jobs SET next_attempt_at='2000'").run();
  await consume(c, key);
  assert.equal(c.env.INDEX.upsert.mock.callCount(), 1);
  const ready = await search("photo");
  assert.equal(ready.semantic_status, "ready");
  assert.equal(ready.items[0].sources.semantic, 1);
  assert.equal(ready.items[0].card.embedding_revision, 1);
  assert.ok(ready.items[0].card.vector_visible_at);
});
