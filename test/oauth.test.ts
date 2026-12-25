import { test } from "node:test";
import assert from "node:assert/strict";
import { local } from "./local.ts";
import {
  connect,
  callback,
  confirm,
  access,
  disconnect,
  status,
} from "../src/oauth.ts";
export async function authorize(t, c) {
  Object.assign(c.env, {
    ONEDRIVE_TOKEN_ENCRYPTION_KEY: btoa("x".repeat(32)),
    MICROSOFT_CLIENT_ID: "client",
    MICROSOFT_REDIRECT_URI: "https://example.com",
    MICROSOFT_CLIENT_SECRET: "example",
  });
  let refresh = 0;
  let challenge;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/token")) {
      if (init.body.has("refresh_token")) refresh++;
      if (init.body.get("code") === "code") {
        const verifier = init.body.get("code_verifier");
        assert.match(verifier, /^[a-zA-Z0-9_-]{43}$/);
        challenge = Buffer.from(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(verifier),
          ),
        ).toString("base64url");
        assert.equal(
          init.body.get("redirect_uri"),
          c.env.MICROSOFT_REDIRECT_URI,
        );
      }
      return Response.json({
        scope: "Files.ReadWrite",
        access_token: "secret-token",
        refresh_token: "refresh" + refresh,
        expires_in: refresh ? 3600 : 60,
      });
    }
    return Response.json({ id: url.includes("drive") ? "drive" : "account" });
  });
  const link = await connect(c);
  const params = new URL(link.authorization_url).searchParams;
  params.set("code", "code");
  await callback(c, params);
  assert.equal(challenge, params.get("code_challenge"));
  return { params, count: () => refresh };
}
test("PKCE, pending isolation, replay, account binding, refresh lease and disconnect", async (t) => {
  const c = await local(t),
    { params, count } = await authorize(t, c);
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal((await status(c)).status, "pending_confirmation");
  await assert.rejects(access(c), /AUTH_REQUIRED/);
  await assert.rejects(callback(c, params), /INVALID_STATE/);
  await assert.rejects(confirm({ ...c, owner: "other" }), /INVALID_STATE/);
  await assert.rejects(confirm({ ...c, actor: "api" }), /MCP/);
  await confirm(c);
  await assert.rejects(confirm(c), /INVALID_STATE/);
  const calls = await Promise.allSettled([access(c), access(c)]);
  assert.ok(calls.some((a) => a.status === "fulfilled"));
  assert.equal(count(), 1);
  assert.doesNotMatch(
    JSON.stringify(
      await c.env.DB.prepare("select * from onedrive_connections").all(),
    ),
    /secret-token|refresh1/,
  );
  await disconnect(c);
  await assert.rejects(access(c), /AUTH_REQUIRED/);
  const p = new URL((await connect(c)).authorization_url).searchParams;
  p.set("code", "expired");
  await c.env.DB.prepare("UPDATE oauth_sessions SET expires_at='2000'").run();
  await assert.rejects(callback(c, p), /INVALID_STATE/);
});
import {
  start,
  stage,
  archive,
  attachment,
  cleanup,
  verify,
} from "../src/attachments.ts";
import { create, change, read } from "../src/cards.ts";
import { schemas } from "../src/schema.ts";
test("R2 is immutable through conflicts, authorization loss, Graph failures and dedup", async (t) => {
  const c = await local(t);
  c.env.ONEDRIVE_ROOT_PATH = "/示例/Card";
  const data = new TextEncoder().encode("evidence").buffer;
  const file = {
    filename: "proof.txt",
    mime_type: "text/plain",
    size_bytes: 8,
  };
  await assert.rejects(start(c, { ...file, filename: "../proof.txt" }));
  const a = await start(c, file),
    b = await start(c, { ...file, filename: "other.txt" });
  await Promise.all([stage(c, a.id, data), stage(c, b.id, data)]);
  const rows = await Promise.all([attachment(c, a.id), attachment(c, b.id)]);
  const canonical = rows.find((r) => !r.canonical_id),
    alias = rows.find((r) => r.canonical_id);
  assert.equal(alias.canonical_id, canonical.id);
  const jobId = await c.env.DB.prepare("SELECT id FROM jobs WHERE entity_id=?")
    .bind(alias.id)
    .first("id");
  await consume(c, jobId);
  assert.equal(
    await c.env.DB.prepare("SELECT status FROM jobs WHERE id=?")
      .bind(jobId)
      .first("status"),
    "blocked",
  );
  await assert.rejects(stage(c, a.id, new ArrayBuffer(8)));
  await assert.rejects(archive(c, canonical.id), /AUTH_REQUIRED/);
  await cleanup(c, canonical.id);
  const exists = () => c.env.STAGING.head(canonical.r2_key);
  assert.ok(await exists());
  await authorize(t, c);
  await confirm(c);
  await access(c);
  let corrupted = true,
    uploaded = false;
  const item = {
    id: "item",
    size: 8,
    name: "moved.txt",
    parentReference: { path: "/drive/root:/moved" },
  };
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    if (init.method === "PUT") {
      assert.ok(!init.headers.Authorization);
      uploaded = true;
      return Response.json(item);
    }
    if (url.endsWith("/content"))
      return new Response(corrupted ? "modified" : data);
    if (url.endsWith("createUploadSession"))
      return Response.json({ uploadUrl: "https://a.1drv.com/upload" });
    if (url.includes(canonical.filename) || url.endsWith("/items/item"))
      return uploaded
        ? Response.json(item)
        : new Response(null, { status: 404 });
    return Response.json({ id: "folder", name: "folder", folder: {} });
  });
  await assert.rejects(archive(c, canonical.id), /MODIFIED/);
  assert.ok(await exists());
  corrupted = false;
  await archive(c, canonical.id);
  await archive(c, canonical.id);
  await archive(c, alias.id);
  assert.equal(await exists(), null);
  assert.equal((await attachment(c, a.id)).onedrive_path, "/moved/moved.txt");
  corrupted = true;
  await assert.rejects(verify(c, a.id), /MODIFIED/);
  assert.equal((await attachment(c, b.id)).integrity_status, "modified");
  const input = schemas.create_card.parse({
    subject: "bio",
    attachments: [{ attachment_id: a.id }],
  });
  const card = await create(c, input),
    other = await create(c, input);
  const get = async (key) =>
    (await read(c, [key], false, "get"))[0].attachments;
  const link = (await get(card.id))[0];
  await change(c, "delete_attachment", { id: link.id });
  await change(c, "delete_card", { id: card.id });
  await change(c, "restore_card", { id: card.id });
  assert.equal((await get(card.id)).length, 0);
  assert.equal((await get(other.id)).length, 1);
  await change(c, "restore_attachment", { id: link.id });
  assert.equal((await get(card.id)).length, 1);
  for (const table of [
    "attachments",
    "card_attachments",
    "onedrive_connections",
    "oauth_sessions",
  ])
    await assert.rejects(
      c.env.DB.prepare("delete from " + table).run(),
      /FORBIDDEN/,
    );
});
test("multiple pending sessions require selection and revoked refresh grants block archival", async (t) => {
  const c = await local(t);
  await authorize(t, c);
  const second = await connect(c);
  const params = new URL(second.authorization_url).searchParams;
  params.set("code", "another");
  await callback(c, params);
  await assert.rejects(confirm(c), /SELECT_SESSION/);
  await confirm(c, second.session_id);
  globalThis.fetch.mock.mockImplementation(
    async () => new Response(null, { status: 400 }),
  );
  await assert.rejects(access(c), /AUTH_REQUIRED/);
  assert.equal((await status(c)).connection.status, "reauthorization_required");
  await disconnect(c);
  await assert.rejects(confirm(c), /INVALID_STATE/);
});

import { job } from "../src/core.ts";
import { consume, dispatch } from "../src/jobs.ts";
test("URL-safe keys, malformed keys and confirmation releasing two blocked backups once", async (t) => {
  const c = await local(t);
  await authorize(t, c);
  const sent: string[] = [];
  c.env.ATTACHMENTS = { send: async (key) => sent.push(key) };
  for (const period of [1, 2]) {
    await job(c, "backup", "database", period).run();
  }
  await dispatch(c);
  for (const key of sent) await consume(c, key);
  await dispatch(c);
  assert.equal(sent.length, 2);
  assert.equal((await status(c)).attention.length, 2);
  await confirm(c);
  await dispatch(c);
  await dispatch(c);
  assert.deepEqual(sent.slice(2).sort(), sent.slice(0, 2).sort());
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 255).toString(
    "base64url",
  );
  const link = await connect(c);
  const u = new URL(link.authorization_url);
  assert.equal(u.pathname, "/consumers/oauth2/v2.0/authorize");
  assert.equal(
    u.searchParams.get("redirect_uri"),
    c.env.MICROSOFT_REDIRECT_URI,
  );
  assert.equal(u.searchParams.get("code_challenge")?.length, 43);
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 255).toString("hex");
  u.searchParams.set("code", "again");
  await callback(c, u.searchParams);
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY =
    "base64:" + Buffer.alloc(32, 255).toString("base64");
  await confirm(c, link.session_id);
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY = "invalid!";
  await assert.rejects(connect(c), /ONEDRIVE_KEY_STRENGTH/);
});
test("opaque random binding uses a separate envelope through exchange and refresh", async (t) => {
  const c = await local(t);
  await authorize(t, c);
  await disconnect(c);
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY = "x".repeat(40);
  await assert.rejects(connect(c), /KEY_STRENGTH/);
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY = Buffer.from(
    Array.from({ length: 30 }, (_, i) => i),
  ).toString("base64url");
  const link = await connect(c);
  const params = new URL(link.authorization_url).searchParams;
  assert.equal(
    await c.env.DB.prepare(
      "select substr(encrypted_pkce_verifier,1,3) v from oauth_sessions where id=?",
    )
      .bind(link.session_id)
      .first("v"),
    "v2.",
  );
  params.set("code", "ok");
  await callback(c, params);
  await confirm(c);
  assert.equal((await access(c)).drive, "drive");
});

test("legacy material requires independent client secret and binds ciphertext to both inputs", async (t) => {
  const c = await local(t);
  await authorize(t, c);
  await disconnect(c);
  c.env.ONEDRIVE_TOKEN_ENCRYPTION_KEY = "0123456789".repeat(4);
  await assert.rejects(connect(c), /KEY_MATERIAL/);
  c.env.MICROSOFT_CLIENT_SECRET = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64");
  const link = await connect(c);
  const params = new URL(link.authorization_url).searchParams;
  params.set("code", "legacy");
  await callback(c, params);
  await confirm(c);
  assert.equal((await access(c)).drive, "drive");
  c.env.MICROSOFT_CLIENT_SECRET += "changed";
  await assert.rejects(access(c));
});
