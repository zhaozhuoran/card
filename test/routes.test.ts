import { test } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { local } from "./local.ts";
import worker from "../src/index.ts";
import { id, sha } from "../src/core.ts";
import { routes } from "../src/api.ts";

test("REST route matrix with isolated storage, outbox and owner boundaries", async (t) => {
  Object.assign(crypto.subtle, { timingSafeEqual });
  const { env } = await local(t);
  env.INSIGHTS_ENABLED = "true";
  Object.assign(env, {
    OWNER_ALLOWLIST: "me",
    API_TOKEN: "a".repeat(40),
    LIMITER: { limit: async () => ({ success: true }) },
    ATTACHMENTS: { send: async () => {} },
    MICROSOFT_CLIENT_ID: "client",
    MICROSOFT_CLIENT_SECRET: "mock",
    MICROSOFT_REDIRECT_URI: "https://test/oauth/onedrive/callback",
    ONEDRIVE_TOKEN_ENCRYPTION_KEY: btoa("x".repeat(32)),
  });
  const seen = new Set();
  async function call(
    method,
    path,
    body = undefined,
    status = 200,
    authorized = true,
  ) {
    const pending = [];
    const binary = body instanceof Uint8Array;
    const res = await worker.fetch(
      new Request("https://test" + path, {
        method,
        headers: {
          "Content-Type": binary ? "text/plain" : "application/json",
          ...(authorized ? { Authorization: "Bearer " + env.API_TOKEN } : {}),
        },
        body: binary ? body : JSON.stringify(body),
      }),
      env,
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending);
    assert.equal(res.status, status, method + " " + path);
    if (path.startsWith("/v1/") && authorized)
      seen.add(
        method +
          " " +
          path
            .slice(4)
            .split("?")[0]
            .replace(/[a-f0-9-]{36}/, ":id"),
      );
    if (path === "/health") return res.json();
    return res.headers.get("Content-Type")?.includes("application/json")
      ? (await res.json()).data
      : res.text();
  }
  const post = (path, body = {}, status = 200) =>
    call("POST", "/v1/" + path, body, status);
  const get = (path) => call("GET", "/v1/" + path);
  assert.equal((await call("GET", "/health")).schema, 10);
  assert.match(await call("GET", "/upload"), /X-Card-Upload/);
  await call("GET", "/oauth/onedrive/callback?code=x&state=x", undefined, 400);
  assert.equal((await get("subjects")).length, 7);
  const x = {
    subject: "math",
    question: "圆周运动 orbit",
    score: 1,
    max_score: 2,
    answers: [
      { part: "甲", answer_source: "official" },
      { part: "乙", answer_source: "teacher" },
    ],
  };
  await post("cards", { ...x, score: 3 }, 400);
  await post("cards", { ...x, answers: [{ score: -1 }] }, 400);
  const a = await post("cards", x),
    p = "cards/" + a.id;
  const b = (await post("cards/batch", { cards: [x] })).items[0].result;
  assert.equal(b.duplicates[0].id, a.id);
  assert.equal((await get(p)).answers[1].answer_source, "teacher");
  assert.equal(
    (await post("cards/read", { ids: [a.id, b.id] })).items.length,
    2,
  );
  assert.equal((await get("cards?limit=1")).items.length, 1);
  assert.equal((await get("statistics")).groups[0].cards, 2);
  await get("usage");
  await get("cost");
  assert.equal(
    (await post("search", { mode: "fulltext", query: "orbit" })).items.length,
    2,
  );
  assert.equal(
    (await post("search", { mode: "keyword", query: "' OR 1=1 --" })).items
      .length,
    0,
  );
  await call("PATCH", "/v1/" + p, {
    patch: { title: "new" },
    expected_revision: 1,
  });
  await call(
    "PATCH",
    "/v1/" + p,
    { patch: { title: "stale" }, expected_revision: 1 },
    409,
  );
  assert.equal((await get(p + "/revisions")).items.length, 1);
  await post(p + "/revisions/restore", { revision: 1 });
  assert.equal((await get(p)).title, null);
  const file = {
    filename: "proof.txt",
    mime_type: "text/plain",
    size_bytes: 5,
  };
  await post("uploads", { ...file, mime_type: "image/png" }, 400);
  await post("uploads", { ...file, size_bytes: 2 ** 25 }, 400);
  const u = await post("uploads", file),
    put = "/v1/uploads/" + u.id,
    content = "/v1/attachments/" + u.id + "/content";
  await post("uploads/" + u.id + "/complete", {}, 409);
  const bytes = new TextEncoder().encode("hello");
  await call("PUT", put, bytes, 401, false);
  await call("PUT", put, bytes.slice(1), 400);
  await call("PUT", put, bytes);
  await post("uploads/" + u.id + "/complete");
  assert.equal(
    (await get("attachments/" + u.id)).sha256,
    await sha(bytes.buffer),
  );
  await call("GET", content, undefined, 401, false);
  assert.equal(await call("GET", content), "hello");
  const link = (await post("attachments", { id: a.id, attachment_id: u.id }))
    .links[0];
  await call("DELETE", "/v1/card-attachments/" + link.id);
  const restored = await post("card-attachments/" + link.id + "/restore");
  assert.equal(restored.links[0].deleted_at, null);
  assert.equal((await get(p)).attachments.length, 1);
  await call("DELETE", "/v1/" + p, new Uint8Array());
  await call(
    "GET",
    "/v1/" + p + "?include_deleted=true",
    undefined,
    401,
    false,
  );
  await call("GET", "/v1/" + p, undefined, 404);
  await post(p + "/restore");
  assert.equal((await post("jobs/retry", { id: id() })).retried, 0);
  const session = await post("onedrive/connect");
  assert.equal(
    (await get("onedrive/status")).sessions[0].id,
    session.session_id,
  );
  await post(
    "onedrive/confirm",
    { confirmed: true, session_id: session.session_id },
    403,
  );
  await post("onedrive/disconnect");
  assert.equal((await get("onedrive/status")).status, "disconnected");
  assert.deepEqual(
    Object.keys(routes).filter((k) => !seen.has(k)),
    [],
  );
});
