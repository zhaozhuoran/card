import { test } from "node:test";
import assert from "node:assert/strict";
import { putVerified, download } from "../src/drive.ts";
import { start } from "../src/attachments.ts";

test("Graph sessions send aligned fragments without bearer and verify redirected content", async (t) => {
  const chunk = 320 * 1024 * 10,
    data = new ArrayBuffer(chunk + 19);
  const ranges = [];
  const folders = [];
  const connection = {
    request: async (path, init) => {
      if (path.endsWith("/children")) {
        const entry = JSON.parse(init.body);
        folders.push(entry.name);
        assert.equal(entry["@microsoft.graph.conflictBehavior"], "fail");
        return Response.json({ id: "folder", ...entry }, { status: 201 });
      }
      if (path.endsWith("createUploadSession")) {
        assert.equal(
          JSON.parse(init.body).item["@microsoft.graph.conflictBehavior"],
          "fail",
        );
        return Response.json({ uploadUrl: "https://upload.1drv.com/session" });
      }
      if (path.endsWith("/content"))
        return Response.redirect("https://download.1drv.com/item");
      if (path.endsWith("/file.pdf"))
        return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    },
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers?.Authorization, undefined);
    if (init.method === "PUT") {
      ranges.push(init.headers["Content-Range"]);
      if (ranges.length === 1) return new Response(null, { status: 202 });
      return Response.json(
        { id: "archived", name: "file.pdf", size: data.byteLength },
        { status: 201 },
      );
    }
    return new Response(data);
  });
  const file = await putVerified(connection, "示例/Card", "file.pdf", data);
  assert.deepEqual(folders, ["示例", "Card"]);
  assert.equal(file.item, "archived");
  assert.deepEqual(ranges, [
    `bytes 0-${chunk - 1}/${chunk + 19}`,
    `bytes ${chunk}-${chunk + 18}/${chunk + 19}`,
  ]);
});
test("external imports reject local destinations and do not follow redirects", async (t) => {
  const c = { env: { FILE_HOSTS: "files.example.com" } };
  const file = {
    filename: "file.pdf",
    size_bytes: 5,
    mime_type: "application/pdf",
  };
  const stub = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    throw Error("network interruption");
  });
  for (const download_url of [
    "https://127.0.0.1/data",
    "https://files.example.com@internal.local/file",
    "https://files.example.com:8080/x",
  ]) {
    await assert.rejects(
      start(c, { ...file, download_url }),
      /UNTRUSTED_SOURCE/,
    );
  }
  await assert.rejects(
    download(
      { request: async () => Response.redirect("https://localhost/private") },
      "key",
      5,
    ),
    /GRAPH_HOST/,
  );
  assert.equal(stub.mock.callCount(), 0);
  await assert.rejects(
    start(c, { ...file, download_url: "https://files.example.com/doc" }),
    /network interruption/,
  );
  assert.equal(stub.mock.callCount(), 1);
});
