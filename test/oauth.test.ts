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
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/token")) {
      if (init.body.has("refresh_token")) refresh++;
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
