import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execute } from "../src/api.ts";
import { attachment } from "../src/attachments.ts";
import { local } from "./local.ts";
import site from "../chatgpt-site/index.ts";

const file = {
  file_id: "secret-id",
  download_url:
    "https://FILES.oaiusercontent.com/secret-path?sig=secret-signature",
  file_name: "IMG_9381(1).jpeg",
  mime_type: "image/jpeg",
};
const input = {
  filename: file.file_name,
  mime_type: file.mime_type,
  size_bytes: 4,
  file,
};

test("Site forwards a resolved file object intact and keeps signed URLs out of errors", async (t) => {
  t.mock.method(globalThis, "fetch", async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), {
      name: "start_upload",
      arguments: input,
    });
    assert.equal(init.headers["X-Request-ID"], "probe");
    return Response.json(
      { error: { code: "UNTRUSTED_SOURCE", message: file.download_url } },
      { status: 400 },
    );
  });
  const response = await site.fetch(
    new Request("https://site/mcp", {
      method: "POST",
      headers: { "oai-authenticated-user-id": "owner" },
      body: JSON.stringify({
        method: "tools/call",
        params: {
          name: "start_upload",
          arguments: { ...input, request_id: "probe" },
        },
      }),
    }),
    { SITES_TOKEN: "secret", CARD_API_ORIGIN: "https://api.example.org" },
  );
  const result = await response.text();
  assert.match(result, /UNTRUSTED_SOURCE.*probe/);
  assert.doesNotMatch(result, /secret/);
});

test("native images follow two trusted redirects, stage unchanged and deduplicate", async (t) => {
  const c = await local(t);
  let data: Buffer;
  t.mock.method(globalThis, "fetch", async (u, init) => {
    assert.equal(init.headers, undefined);
    assert.equal(init.redirect, "manual");
    if (u.hostname === "files.oaiusercontent.com")
      return Response.redirect("https://sdmnttest.oaiusercontent.com/a");
    assert.equal(u.search, "");
    if (u.pathname === "/a")
      return new Response(null, { status: 307, headers: { location: "/b" } });
    return new Response(data);
  });
  const ids = [];
  for (const [ext, hex] of [
    ["jpeg", "ffd8ff01"],
    ["png", "89504e470d0a1a0a"],
    ["webp", "524946460000000057454250"],
    ["jpeg", "ffd8ff01"],
  ]) {
    data = Buffer.from(hex, "hex");
    const filename = "IMG_9381(1)." + ext,
      mime_type = "image/" + ext;
    const r = await execute(c, "start_upload", {
      filename,
      mime_type,
      size_bytes: data.length,
      file: { ...file, file_name: filename, mime_type },
    });
    assert.equal(r.upload_status, "staged");
    const row = await attachment(c, r.id);
    assert.equal(row.sha256, createHash("sha256").update(data).digest("hex"));
    assert.deepEqual(
      Buffer.from(await (await c.env.STAGING.get(row.r2_key)).arrayBuffer()),
      data,
    );
    if (ids.length === 3) assert.equal(row.canonical_id, ids[0]);
    ids.push(r.id);
  }
});
test("ingestion failures identify the exact check without raw input or upstream messages", async (t) => {
  const c = await local(t);
  c.env.FILE_HOSTS = "";
  const events = [];
  t.mock.method(console, "warn", (s) => {
    assert.doesNotMatch(s, /secret|https:\/\//);
    events.push(JSON.parse(s));
  });
  let reply;
  const stub = t.mock.method(globalThis, "fetch", async () => reply());
  async function fails(x, category) {
    await assert.rejects(execute(c, "start_upload", x));
    const e = events.pop();
    assert.equal(e.request_id, c.request);
    assert.match(e.category, category);
    return e;
  }
  for (const bad of [
    JSON.stringify(file),
    [],
    null,
    { file_id: "secret" },
    { ...file, download_url: "file:///secret" },
  ])
    await fails({ ...input, file: bad }, /file|download_url/);
  for (const host of [
    "files.oaiusercontent.com.example.org",
    "10.0.0.1",
    "[::1]",
    "169.254.169.254",
    "internal.local",
    "localhost",
    "evilfiles.oaiusercontent.com",
    "files.oaiusercontent.com:8888",
    "secret@files.oaiusercontent.com",
  ])
    await fails(
      { ...input, file: { ...file, download_url: "https://" + host } },
      /host|port|userinfo/,
    );
  assert.equal(stub.mock.callCount(), 0);
  reply = () => Response.redirect("https://bad.example/secret?sig=secret");
  const e = await fails(input, /host_not_allowed/);
  assert.deepEqual(
    [
      e.stage,
      e.source_host,
      e.redirect_host,
      e.redirects,
      e.upstream_status,
      e.status,
    ],
    ["redirect", "files.oaiusercontent.com", "bad.example", 1, 302, 400],
  );
  reply = () => new Response(null, { status: 302 });
  await fails(input, /missing_location/);
  reply = () =>
    new Response(null, { status: 302, headers: { location: "https://[" } });
  await fails(input, /invalid_url/);
  reply = () => new Response(null, { status: 403 });
  assert.equal((await fails(input, /upstream_status/)).upstream_status, 403);
  reply = () => {
    throw Error(file.download_url);
  };
  await fails(input, /transport/);
  reply = () => new Response("x", { headers: { "content-length": "1" } });
  await fails(input, /content_length/);
  reply = () => new Response("x");
  assert.equal((await fails(input, /size_mismatch/)).actual_size, 1);
  reply = () => new Response("xxxxx");
  await fails(input, /TOO_LARGE/);
  reply = () => new Response(Buffer.from("89504e470d0a1a0a", "hex"));
  assert.equal(
    (await fails({ ...input, size_bytes: 8 }, /mime_mismatch/)).detected_mime,
    "image/png",
  );
});

test("consumer Azure storage is limited to the observed account and authenticated MCP file path", async (t) => {
  const c = await local(t);
  c.env.FILE_HOSTS = "";
  const host = "oaisdmntprkoreacentral.blob.core.windows.net";
  const url = "https://" + host + "/secret-path?sig=secret-signature";
  const native = {
    ...input,
    filename: "IMG_9377(1).jpeg",
    size_bytes: 471629,
    file: { ...file, file_name: "IMG_9377(1).jpeg", download_url: url },
  };
  const data = Buffer.alloc(native.size_bytes);
  data.set([255, 216, 255]);
  const stub = t.mock.method(globalThis, "fetch", async (u, init) => {
    assert.equal(u.href, url);
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers, undefined);
    return new Response(data);
  });
  t.mock.method(console, "warn", (s) =>
    assert.doesNotMatch(s, /secret|https:\/\//),
  );
  for (const other of [
    "other.blob.core.windows.net",
    "oaisdmntprother.blob.core.windows.net",
    "evil" + host,
    "sub." + host,
    host + ".example.org",
    host + ":8443",
    "secret@" + host,
  ]) {
    await assert.rejects(
      execute(c, "start_upload", {
        ...native,
        file: { ...native.file, download_url: "https://" + other },
      }),
      /UNTRUSTED_SOURCE/,
    );
  }
  await assert.rejects(
    execute({ ...c, actor: "api" }, "start_upload", native),
    /UNTRUSTED_SOURCE/,
  );
  await assert.rejects(
    execute(c, "start_upload", {
      ...input,
      file: undefined,
      download_url: url,
    }),
    /UNTRUSTED_SOURCE/,
  );
  assert.equal(stub.mock.callCount(), 0);
  const result = await execute(c, "start_upload", native);
  assert.equal(result.upload_status, "staged");
  const row = await attachment(c, result.id);
  assert.equal(row.sha256, createHash("sha256").update(data).digest("hex"));
  assert.deepEqual(
    Buffer.from(await (await c.env.STAGING.get(row.r2_key)).arrayBuffer()),
    data,
  );
  stub.mock.mockImplementation(async () =>
    Response.redirect("https://other.blob.core.windows.net/secret"),
  );
  await assert.rejects(execute(c, "start_upload", native), /UNTRUSTED_SOURCE/);
  assert.equal(stub.mock.callCount(), 2);
});

test("regional native JPG without provenance retries transient GET once and stages once", async (t) => {
  const c = await local(t);
  c.key = "crop";
  const x = {
    ...input,
    filename: "crop.jpg",
    file: {
      download_url:
        "https://oaisdmntprindiasocentral.blob.core.windows.net/crop?sig=private",
    },
  };
  let attempts = 0;
  const stub = t.mock.method(globalThis, "fetch", async () =>
    ++attempts === 1
      ? new Response(null, { status: 503 })
      : new Response(Buffer.from("ffd8ff03", "hex")),
  );
  const a = await execute(c, "start_upload", x);
  assert.equal(a.upload_status, "staged");
  assert.deepEqual(await execute(c, "start_upload", x), a);
  assert.equal(attempts, 2);
  stub.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  await assert.rejects(
    execute({ ...c, key: "expired" }, "start_upload", x),
    /SOURCE_AUTH_EXPIRED_OR_DENIED/,
  );
  assert.equal(stub.mock.callCount(), 3);
});

test("renewed MCP signatures reuse the logical file but cannot swap identity", async (t) => {
  const c = await local(t);
  c.key = "renew";
  const fetcher = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(Buffer.from("ffd8ff03", "hex")),
  );
  const first = await execute(c, "start_upload", input);
  assert.deepEqual(
    await execute(c, "start_upload", {
      ...input,
      file: { ...file, download_url: file.download_url + "2" },
    }),
    first,
  );
  const renewed = { ...input, file: { ...file, file_id: "different" } };
  assert.deepEqual(await execute(c, "start_upload", renewed), first);
  fetcher.mock.mockImplementation(
    async () => new Response(Buffer.from("ffd8ff04", "hex")),
  );
  await assert.rejects(
    execute(c, "start_upload", renewed),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.equal(fetcher.mock.callCount(), 3);
});
