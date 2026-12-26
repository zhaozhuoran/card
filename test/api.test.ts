import { test } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { local } from "./local.ts";
import worker from "../src/index.ts";
test("REST and MCP authenticate separately, enforce ownership and preserve batch progress", async (t) => {
  Object.assign(crypto.subtle, { timingSafeEqual });
  const c = await local(t);
  const pending = [];
  const env = Object.assign(c.env, {
    API_TOKEN: "a".repeat(40),
    SITES_TOKEN: "b".repeat(40),
    OWNER_ALLOWLIST: "me",
    LIMITER: { limit: async () => ({ success: true }) },
    EMBEDDINGS: { send: async () => {} },
  });
  async function call(
    path,
    body,
    token = env.API_TOKEN,
    owner = "me",
    method = "POST",
  ) {
    const res = await worker.fetch(
      new Request("https://test/v1/" + path, {
        method,
        headers: {
          Authorization: "Bearer " + token,
          "X-Card-Owner": owner,
          "Content-Type": "application/json",
          "Idempotency-Key": path === "cards/batch" ? "save" : "other",
        },
        body: JSON.stringify(body),
      }),
      env,
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending);
    return res.json();
  }
  assert.equal((await call("mcp", {})).error.code, "UNAUTHORIZED");
  assert.equal(
    (await call("mcp", {}, env.SITES_TOKEN, "bad")).error.code,
    "FORBIDDEN",
  );
  assert.equal(
    (
      await call(
        "mcp",
        { name: "get_subjects", arguments: {} },
        env.SITES_TOKEN,
      )
    ).data.length,
    6,
  );
  const batch = { cards: [{ subject: "English" }, { subject: "unknown" }] };
  const result = await call("cards/batch", batch);
  assert.equal(result.data.items[1].error, "INVALID_SUBJECT");
  assert.equal(
    (await call("cards/batch", { cards: [{ subject: "math" }] })).error.code,
    "IDEMPOTENCY_CONFLICT",
  );
  const key = result.data.items[0].result.id;
  assert.equal((await call("cards/batch", batch)).data.items[0].result.id, key);
  assert.equal(
    (
      await call(
        "cards/" + key + "?force=true",
        undefined,
        env.API_TOKEN,
        "me",
        "DELETE",
      )
    ).error.code,
    "HARD_DELETE_FORBIDDEN",
  );
  assert.equal(
    (await call("cards/" + key, undefined, env.API_TOKEN, "me", "GET")).data.id,
    key,
  );
});
import { uploadLink, validateUpload } from "../src/upload-page.ts";
import { id, sha } from "../src/core.ts";
test("upload grants bind owner, operation, id and expiry", async (t) => {
  Object.assign(crypto.subtle, { timingSafeEqual });
  const env = {
    API_TOKEN: "x".repeat(32),
    MICROSOFT_REDIRECT_URI: "https://example.org/callback",
    OWNER_ALLOWLIST: "user",
  };
  const key = id(),
    url = new URL(await uploadLink(env, key)),
    token = url.hash.slice(1);
  assert.equal(url.search, "");
  await validateUpload(env, key, token);
  await assert.rejects(validateUpload(env, id(), token));
  await assert.rejects(
    validateUpload({ ...env, OWNER_ALLOWLIST: "other" }, key, token),
  );
  t.mock.method(Date, "now", () => Number.MAX_SAFE_INTEGER);
  await assert.rejects(validateUpload(env, key, token));
});

test("temporary credential only grants the HTTPS catalog without query parameters", async (t) => {
  Object.assign(crypto.subtle, { timingSafeEqual });
  const { env } = await local(t);
  env.LIMITER = { limit: async () => ({ success: true }) };
  const value = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString(
    "hex",
  );
  const pending = [];
  const call = async (
    key = value,
    path = "https://test/v1/subjects",
    method = "GET",
  ) =>
    (
      await worker.fetch(
        new Request(path, {
          method,
          headers: key ? { Authorization: "CardTest " + key } : {},
        }),
        env,
        { waitUntil: (p) => pending.push(p) },
      )
    ).status;
  for (const invalid of [undefined, "", "invalid", "0".repeat(64)]) {
    env.CARD_E2E_TEST_SECRET = invalid;
    assert.equal(await call(invalid), 401);
  }
  env.CARD_E2E_TEST_SECRET = await sha(value);
  assert.equal(await call(env.CARD_E2E_TEST_SECRET), 401);
  assert.equal(await call(""), 401);
  assert.equal(await call(value.split("").reverse().join("")), 401);
  assert.equal(await call(value, "http://test/v1/subjects"), 401);
  assert.equal(await call(), 200);
  for (const path of [
    "subjects?x=1",
    "cards",
    "attachments",
    "onedrive/status",
  ])
    assert.equal(await call(value, "https://test/v1/" + path), 403);
  assert.equal(await call(value, "https://test/v1/mcp", "POST"), 403);
  const digest = await sha("GET /v1/cards?limit=1 " + (await sha("")));
  env.CARD_E2E_TEST_SECRET = [
    await sha(value),
    Date.now() + 60000,
    digest,
  ].join(":");
  env.OWNER_ALLOWLIST = "me";
  assert.equal(await call(value, "https://test/v1/cards?limit=2"), 403);
  assert.equal(await call(value, "https://test/v1/cards?limit=1"), 200);
  env.CARD_E2E_TEST_SECRET = [await sha(value), 1, digest].join(":");
  assert.equal(await call(value, "https://test/v1/cards?limit=1"), 403);
  await Promise.all(pending);
  delete env.CARD_E2E_TEST_SECRET;
  assert.equal(await call(), 401);
});
