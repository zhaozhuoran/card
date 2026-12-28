import { test } from "node:test";
import assert from "node:assert/strict";
import adapter from "../chatgpt-site/index.ts";
test("private adapter discovery and authenticated forwarding", async (t) => {
  const invoke = async (
    method = "tools/call",
    owner = "trusted",
    env = {
      SITES_TOKEN: "private",
      CARD_API_ORIGIN: "https://api.example.org",
    },
  ) => {
    const res = await adapter.fetch(
      new Request("https://site/mcp", {
        method: "POST",
        headers: { "oai-authenticated-user-id": owner },
        body: JSON.stringify({
          method,
          id: 1,
          params: { name: "get_subjects", arguments: { request_id: "retry" } },
        }),
      }),
      env,
    );
    return (await res.json()).result;
  };
  assert.equal((await invoke("tools/list")).tools.length, 26);
  assert.ok((await invoke("tools/call", "")).isError);
  assert.ok((await invoke("tools/call", "trusted", {})).isError);
  for (const CARD_API_ORIGIN of [
    undefined,
    "http://api.example.org",
    "https://example.org/path",
    "https://user@example.org",
  ]) {
    assert.ok(
      (
        await invoke("tools/call", "trusted", {
          SITES_TOKEN: "private",
          CARD_API_ORIGIN,
        })
      ).isError,
    );
  }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.example.org/v1/mcp");
    assert.equal(init.headers["X-Card-Owner"], "trusted");
    assert.equal(init.headers["Idempotency-Key"], "retry");
    assert.equal(init.headers.Authorization, "Bearer private");
    assert.equal(init.redirect, "error");
    return Response.json({ data: ["PHY"] });
  });
  const result = await invoke();
  assert.match(result.content[0].text, /PHY/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("Site advertises a top-level ChatGPT file parameter", async () => {
  const res = await adapter.fetch(
    new Request("https://site/mcp", {
      method: "POST",
      body: JSON.stringify({ method: "tools/list" }),
    }),
    {},
  );
  const tool = (await res.json()).result.tools.find(
    (t) => t.name === "start_upload",
  );
  assert.deepEqual(tool._meta["openai/fileParams"], ["file"]);
  const file = tool.inputSchema.properties.file;
  assert.deepEqual(file.required.sort(), ["download_url"]);
  assert.deepEqual(Object.keys(file.properties).sort(), [
    "download_url",
    "file_id",
    "file_name",
    "mime_type",
  ]);
});
