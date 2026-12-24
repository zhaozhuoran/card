import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import { change, create, snapshot } from "../src/cards.ts";
import { schemas } from "../src/schema.ts";
import { indexCard, searchCards } from "../src/search.ts";
test("keyword, trigram, RRF, truncation, stale vectors, soft deletes and fallback", async (t) => {
  const c = await local(t);
  let vectors = [];
  Object.assign(c.env, {
    INDEX_VERSION: "v1",
    EMBEDDING_MODEL: "model",
    EMBEDDING_BASE_URL: "https://example.org",
    EMBEDDING_MAX_BYTES: "16",
    EMBEDDING_DIMENSIONS: "2",
    INDEX: {
      upsert: async (rows) => vectors.push(...rows),
      deleteByIds: async () => {},
      query: async () => ({
        matches: vectors.map((r) => ({ ...r, score: 0.9 })),
      }),
    },
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ embedding: [1, 0] }] }),
  );
  const a = await create(
    c,
    schemas.create_card.parse({
      subject: " Physics ",
      question: "动量守恒公式 F=ma",
    }),
  );
  await indexCard(c, a.id, 1);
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
  await change(c, "delete_card", { id: a.id });
  assert.equal((await search("hybrid")).items.length, 0);
  assert.equal(
    (await search("fulltext", "动量守恒", { include_deleted: true })).items
      .length,
    1,
  );
});
