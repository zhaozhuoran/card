import { aggregate, diagnostic } from "./rollup.ts";
import { batcher } from "./embedding.ts";
import { count, measured, flush } from "./meter.ts";
import { collect } from "./collect.ts";
import { requireSchema, migrations } from "./migrations.ts";
import { probeProvider, providerReady } from "./search.ts";
import { z } from "zod";
import { bytes, check, id, sha, sql, type Env, type Context } from "./core.ts";
import { attachment, original, stage } from "./attachments.ts";
import { execute, error, forbid, routes, type Tool } from "./api.ts";
import { consume, dispatch, maintenance } from "./jobs.ts";
import { callback } from "./oauth.ts";
import { uploadPage, validateUpload, uploadLink } from "./upload-page.ts";
import { InvalidSubject, catalog, uuid } from "./schema.ts";
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers });
function matches(received: string, expected: string) {
  const encode = new TextEncoder();
  return (
    !!expected &&
    expected.length >= 32 &&
    encode.encode(received).length === encode.encode(expected).length &&
    crypto.subtle.timingSafeEqual(
      encode.encode(received),
      encode.encode(expected),
    )
  );
}
async function context(env: Env, actor: Context["actor"]) {
  await requireSchema(env.DB);
  const owner = env.OWNER_ALLOWLIST;
  check(
    owner && !owner.includes(",") && owner.trim() === owner,
    "OWNER_CONFIG",
    503,
  );
  const c: Context = { env, actor, owner, request: id() };
  const pinned = await sql(c, "SELECT id FROM owner").first<string>("id");
  if (!pinned)
    await sql(
      c,
      "INSERT INTO owner SELECT 1,? WHERE NOT EXISTS(SELECT 1 FROM owner)",
      owner,
    ).run();
  else check(pinned === owner, "OWNER_MISMATCH", 403);
  check(
    (await sql(c, "SELECT id FROM owner").first("id")) === owner,
    "OWNER_MISMATCH",
    403,
  );
  return c;
}
const identifier = z.string().regex(/^[\w.:@-]{1,128}$/);
async function object(req: Request) {
  if (!req.body) return {};
  const data = await bytes(req.body, 256000);
  // Workers can deliver a bodyless DELETE as a zero-length stream.
  if (req.method === "DELETE" && !data.byteLength) return {};
  check(req.headers.get("Content-Type")?.split(";")[0] === "application/json");
  try {
    const raw = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(data);
    return z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
  } catch {
    check(false);
  }
}
async function handle(req: Request, env: Env, ctx: ExecutionContext) {
  let request = id();
  try {
    const url = new URL(req.url),
      path = url.pathname;
    check(
      (
        await env.LIMITER.limit({
          key: req.headers.get("cf-connecting-ip") ?? "local",
        })
      ).success,
      "RATE_LIMIT",
      429,
    );
    if (path === "/health" && req.method === "GET") {
      await requireSchema(env.DB);
      return json({
        schema: migrations.length,
        embeddings: await providerReady(env),
      });
    }
    if (path === "/oauth/onedrive/callback" && req.method === "GET") {
      await callback(await context(env, "system"), url.searchParams);
      return new Response(
        "授权已收到。请返回 ChatGPT 核对账户并明确确认连接。",
        { headers: { ...headers, "Content-Type": "text/plain;charset=utf-8" } },
      );
    }
    if (path === "/upload" && req.method === "GET") return uploadPage();
    const capability = req.headers.get("X-Card-Upload");
    if (capability) {
      const target = /^\/v1\/uploads\/([a-f0-9-]{36})$/.exec(path);
      check(
        target && req.method === "PUT" && !url.search,
        "UPLOAD_DENIED",
        403,
      );
      const key = uuid.parse(target[1]);
      await validateUpload(env, key, capability);
      const c = await context(env, "api");
      const a = await attachment(c, key);
      check(a.upload_status === "pending_upload", "UPLOAD_CLOSED", 409);
      const data = await stage(c, key, await bytes(req.body, a.size_bytes));
      scheduleDispatch(c, ctx);
      return json({ request_id: request, data });
    }
    const mcp = path === "/v1/mcp" && req.method === "POST";
    const token = req.headers.get("Authorization") ?? "";
    const testSecret = env.CARD_E2E_TEST_SECRET;
    if (token.startsWith("CardTest ")) {
      check(
        url.protocol === "https:" &&
          testSecret &&
          /^[0-9a-f]{64}$/.test(testSecret) &&
          /^[0-9a-f]{64}$/.test(token.slice(9)) &&
          new Set(token.slice(9)).size >= 12 &&
          matches(await sha(token.slice(9)), testSecret),
        "UNAUTHORIZED",
        401,
      );
      const allowed =
        req.method === "GET" && path === "/v1/subjects" && !url.search;
      console.info(
        JSON.stringify({ event: "test_auth", request_id: request, allowed }),
      );
      check(allowed, "FORBIDDEN", 403);
      return json({ request_id: request, data: catalog });
    }
    const secret = mcp ? env.SITES_TOKEN : env.API_TOKEN;
    check(
      secret && token.startsWith("Bearer ") && matches(token.slice(7), secret),
      "UNAUTHORIZED",
      401,
    );
    if (mcp)
      check(
        req.headers.get("X-Card-Owner") === env.OWNER_ALLOWLIST,
        "FORBIDDEN",
        403,
      );
    const c = await context(env, mcp ? "mcp" : "api");
    request = c.request = identifier.parse(
      req.headers.get("X-Request-ID") ?? request,
    );
    const key = req.headers.get("Idempotency-Key");
    if (key) c.key = "request:" + identifier.parse(key);
    const params: Record<string, unknown> = Object.create(null);
    for (const [k, v] of url.searchParams) {
      check(!Object.hasOwn(params, k));
      params[k] =
        k === "include_deleted"
          ? z.stringbool().parse(v)
          : [
                "limit",
                "expected_revision",
                "before_rowid",
                "page_size",
              ].includes(k)
            ? Number(v)
            : v;
    }
    forbid(params);
    let data: unknown;
    let report = false;
    const segments = path.split("/");
    const [, prefix, resource, rid, action] = segments;
    check(prefix === "v1", "NOT_FOUND", 404);
    if (mcp) {
      const call = z
        .strictObject({
          name: z.string(),
          arguments: z.record(z.string(), z.unknown()),
        })
        .parse(await object(req));
      report = isInsight(call.name);
      data = await execute(c, call.name as Tool, call.arguments);
    } else if (
      resource === "uploads" &&
      req.method === "PUT" &&
      segments.length === 4
    ) {
      const a = await attachment(c, uuid.parse(rid));
      check(req.headers.get("Content-Type") === a.mime_type);
      data = await stage(c, a.id, await bytes(req.body, a.size_bytes));
    } else if (
      resource === "attachments" &&
      action === "content" &&
      segments.length === 5 &&
      req.method === "GET"
    ) {
      const a = await attachment(c, uuid.parse(rid));
      return new Response(await original(c, a), {
        headers: {
          ...headers,
          "Content-Type": a.mime_type,
          "Content-Disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(a.filename),
        },
      });
    } else {
      const dynamic = uuid.safeParse(rid).success;
      const route =
        req.method +
        " " +
        [
          resource,
          ...(dynamic ? [":id", ...segments.slice(4)] : segments.slice(3)),
        ].join("/");
      const name = routes[route];
      check(name, "NOT_FOUND", 404);
      const body = await object(req);
      check(!dynamic || (!("id" in body) && !("id" in params)));
      report = isInsight(name);
      data = await execute(c, name, {
        ...params,
        ...body,
        ...(dynamic ? { id: rid } : {}),
      });
    }
    if (!report) scheduleDispatch(c, ctx);
    if (
      data &&
      typeof data === "object" &&
      "upload_status" in data &&
      data.upload_status === "pending_upload" &&
      "id" in data
    ) {
      data = { ...data, upload_url: await uploadLink(env, String(data.id)) };
    }
    return json({ request_id: request, data });
  } catch (e) {
    const fault = error(e);
    if (fault.status >= 500)
      console.error(
        JSON.stringify({
          event: "request_failure",
          request_id: request,
          code: fault.message,
          status: fault.status,
          stage: String(e).includes("D1_ERROR")
            ? "database"
            : e instanceof DOMException
              ? "web_api"
              : "handler",
        }),
      );
    return json(
      {
        request_id: request,
        error: {
          code: fault.message,
          ...(fault instanceof InvalidSubject ? fault.details : {}),
        },
      },
      fault.status,
    );
  }
}
function isInsight(name: string) {
  return ["get_statistics", "get_usage", "get_cost"].includes(name);
}
function scheduleDispatch(c: Context, ctx: ExecutionContext) {
  const pending = dispatch(c);
  c.env.meter?.pending.push(pending);
  ctx.waitUntil(pending);
}
export default {
  async fetch(req, env, ctx) {
    const e = measured(
        env.EMBEDDING_REQUEST_CACHE === "true"
          ? { ...env, embeddingCache: new Map() }
          : env,
      ),
      start = Date.now();
    const response = await handle(req, e, ctx);
    if (e.meter && response.status !== 401 && response.status !== 429) {
      count(e, "workers_requests");
      count(e, "workers_errors", +(response.status >= 400));
      count(e, "workers_ms", Date.now() - start);
      ctx.waitUntil(flush(e));
    }
    return response;
  },
  async queue(batch, env) {
    if (batch.queue === (env.TELEMETRY_QUEUE ?? "card-telemetry")) {
      try {
        const stats = await aggregate(
          env.DB,
          batch.messages.map((m) => m.body),
        );
        console.log(
          JSON.stringify({ event: "telemetry_aggregation", ...stats }),
        );
        batch.ackAll();
      } catch {
        diagnostic("telemetry_aggregation_failed", batch.messages.length);
        for (const m of batch.messages) {
          if (m.attempts >= 4) {
            diagnostic("telemetry_unconfirmed", 1);
            m.ack();
          } else m.retry({ delaySeconds: 10 });
        }
      }
      return;
    }
    env = { ...measured(env) };
    const c = await context(env, "system");
    const start = Date.now();
    count(env, "workers_requests");
    env.embedBatch = batcher(env);
    // Bound peak image memory independently of text coalescing.
    let tail = Promise.resolve();
    env.imageSlot = (run) => {
      const next = tail.then(run);
      tail = next.then(
        () => {},
        () => {},
      );
      return next;
    };
    await Promise.all(
      batch.messages.map(async (msg) => {
        try {
          count(env, "queues_deliveries");
          count(env, "queues_redeliveries", +(msg.attempts > 1));
          await consume(c, uuid.parse(msg.body));
          msg.ack();
          count(env, "queues_acks");
        } catch {
          count(env, "queues_errors");
          msg.retry({ delaySeconds: 60 });
        }
      }),
    );
    count(env, "queues_ms", Date.now() - start);
    await flush(env);
  },
  async scheduled(event, env) {
    env = measured(env);
    const c = await context(env, "system");
    count(env, "workers_requests");
    try {
      await probeProvider(env);
      await maintenance(c, event.scheduledTime);
    } finally {
      if (env.meter) {
        env.meter.reporting = true;
        try {
          await collect(c, event.scheduledTime);
          if (
            new Date(event.scheduledTime).toISOString().slice(11, 16) ===
            "00:15"
          )
            await env.DB.prepare(
              "UPDATE insight_days SET receipts=NULL WHERE day<? AND receipts IS NOT NULL AND day>=?",
            )
              .bind(
                new Date(event.scheduledTime).toISOString().slice(0, 10),
                new Date(event.scheduledTime - 7 * 86400000)
                  .toISOString()
                  .slice(0, 10),
              )
              .run();
          const totals = env.meter.counts;
          for (const unit of ["rows_read", "rows_written"]) {
            const rows = totals["insights_" + unit];
            if (rows != null) count(env, "insights_scheduled_" + unit, rows);
          }
        } catch {
          console.warn("insights_collection_failed");
        }
        await flush(env);
      }
    }
  },
} satisfies ExportedHandler<Env, string>;
