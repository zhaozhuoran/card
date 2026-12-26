import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { local } from "./local.ts";
test("workerd authenticates an upload grant, persists the bytes, and serves the evidence", async (t) => {
  const bundle = await build({
    entryPoints: ["src/index.ts"],
    write: false,
    bundle: true,
    format: "esm",
  });
  const token = "a".repeat(42);
  const { mf } = await local(t, {
    script: bundle.outputFiles[0].text,
    bindings: {
      OWNER_ALLOWLIST: "me",
      INSIGHTS_ENABLED: "true",
      API_TOKEN: token,
      MICROSOFT_REDIRECT_URI: "https://example.org/oauth/onedrive/callback",
    },
    ratelimits: {
      LIMITER: { namespace_id: "123", simple: { limit: 100, period: 60 } },
    },
    queueProducers: { ATTACHMENTS: "attachments" },
  });
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
  };
  const res = await mf.dispatchFetch("https://example.org/v1/uploads", {
    method: "POST",
    headers,
    body: JSON.stringify({
      filename: "file.txt",
      size_bytes: 5,
      mime_type: "text/plain",
    }),
  });
  const { data } = await res.json();
  assert.ok(data?.upload_url);
  const grant = new URL(data.upload_url).hash.slice(1);
  const send = () =>
    mf.dispatchFetch("https://example.org/v1/uploads/" + data.id, {
      method: "PUT",
      headers: { "X-Card-Upload": grant },
      body: "hello",
    });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 409);
  const download = await mf.dispatchFetch(
    "https://example.org/v1/attachments/" + data.id + "/content",
    { headers },
  );
  assert.equal(await download.text(), "hello");
});
