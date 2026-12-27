import { count } from "./meter.ts";
import { embeddingModel, embeddingDimensions } from "./embedding-config.ts";
import { z } from "zod";

import { bytes, check, type Context, type Env } from "./core.ts";

export function version(c: Context) {
  const e = c.env;
  return JSON.stringify([
    e.INDEX_VERSION,
    e.EMBEDDING_MODEL,
    e.EMBEDDING_DIMENSIONS,
    e.EMBEDDING_MAX_BYTES,
  ]);
}
// The proxy routes by the qualified name but returns the native Google ID.
const nativeModel = "gemini-embedding-2";
const responseModels = [embeddingModel, nativeModel] as const;
export function probeSignature(e: Env) {
  return JSON.stringify([
    e.EMBEDDING_BASE_URL,
    e.EMBEDDING_MODEL,
    e.EMBEDDING_DIMENSIONS,
    e.INDEX_VERSION,
    responseModels,
  ]);
}
function probe(e: Env) {
  return e.DB.prepare(
    "SELECT status,checked_at,diagnostic FROM embedding_probe WHERE signature=?",
  )
    .bind(probeSignature(e))
    .first<{ status: string; checked_at: number; diagnostic: string | null }>();
}
export async function providerReady(e: Env) {
  return (await probe(e))?.status === "ready";
}
export async function probeProvider(e: Env) {
  const last = await probe(e);
  if (
    last &&
    (last.status === "ready" ||
      (last.diagnostic && Date.now() - last.checked_at < 3600000))
  )
    return;
  let status = "ready";
  const report = { diagnostic: "transport" };
  try {
    await requestEmbedding(e, "Knowledge Card dimension check", report);
  } catch (err) {
    status = err instanceof z.ZodError ? "invalid" : "unavailable";
  }
  await e.DB.prepare(
    "INSERT INTO embedding_probe(signature,status,checked_at,diagnostic) VALUES(?,?,?,?) ON CONFLICT(signature) DO UPDATE SET status=excluded.status,checked_at=excluded.checked_at,diagnostic=excluded.diagnostic",
  )
    .bind(probeSignature(e), status, Date.now(), report.diagnostic)
    .run();
}

type Input = string | { content: unknown[] };
type Embedded = { values: number[]; truncated: boolean };
export type Batch = (input: string, retry?: boolean) => Promise<Embedded>;
// One coalescer per queue invocation. No credentials or promises cross requests.
export function batcher(e: Env): Batch {
  type Entry = {
    input: string;
    retry: boolean;
    resolve: (result: Embedded) => void;
    reject: (reason: unknown) => void;
  };
  const pending: Entry[] = [];
  async function send() {
    const entries = pending.splice(0, 8);
    if (!entries.length) return;
    try {
      const results = await embed(
        e,
        entries.map((r) => r.input),
        undefined,
        "index",
        entries.some((r) => r.retry),
      );
      entries.forEach((r, i) => r.resolve(results[i]));
    } catch (err) {
      entries.forEach((r) => r.reject(err));
    }
  }
  return (input, retry = false) =>
    new Promise((resolve, reject) => {
      pending.push({ input, resolve, reject, retry });
      if (pending.length === 1) setTimeout(() => void send(), 15);
      if (pending.length === 8) void send();
    });
}
export async function requestEmbedding(
  e: Env,
  input: Input,
  report?: { diagnostic: string },
  purpose: "probe" | "index" | "search" = "probe",
) {
  if (typeof input === "string" && purpose === "index" && e.embedBatch)
    return e.embedBatch(input, e.meter?.retry);
  return (await embed(e, [input], report, purpose))[0];
}
export function visualBatch(e: Env, inputs: { content: unknown[] }[]) {
  check(inputs.length > 0 && inputs.length <= 8);
  return embed(e, inputs, undefined, "index");
}
async function embed(
  e: Env,
  inputs: Input[],
  report?: { diagnostic: string },
  purpose: "probe" | "index" | "search" = "probe",
  retry = !!e.meter?.retry,
) {
  const max = Number(e.EMBEDDING_MAX_BYTES);
  const url = new URL(e.EMBEDDING_BASE_URL.replace(/\/$/, "") + "/embeddings");
  check(
    url.protocol === "https:" &&
      e.EMBEDDING_MODEL === embeddingModel &&
      e.EMBEDDING_DIMENSIONS === String(embeddingDimensions) &&
      Number.isSafeInteger(max) &&
      max >= 4,
    "EMBEDDING_CONFIG",
    500,
  );
  if (!report) check(await providerReady(e), "EMBEDDING_CHECK_REQUIRED", 503);
  const truncated: boolean[] = [];
  const clipped = inputs.map((input) => {
    if (typeof input !== "string") {
      truncated.push(false);
      return input;
    }
    const data = new TextEncoder().encode(input);
    truncated.push(data.length > max);
    return new TextDecoder().decode(data.slice(0, max)).replace(/\uFFFD$/, "");
  });
  const prefix = "embedding_" + purpose + "_";
  count(e, prefix + "calls");
  count(e, prefix + "retries", +(purpose === "index" && retry));
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(Number(e.EMBEDDING_TIMEOUT_MS ?? 15000)),
      headers: {
        Authorization: "Bearer " + e.EMBEDDING_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: e.EMBEDDING_MODEL,
        input:
          purpose !== "search" &&
          clipped.length === 1 &&
          typeof clipped[0] === "string"
            ? clipped[0]
            : clipped,
        ...(purpose === "search"
          ? { provider: { sort: e.EMBEDDING_ROUTE ?? "latency" } }
          : {}),
        dimensions: embeddingDimensions,
        encoding_format: "float",
      }),
    });
    if (report) report.diagnostic = "http_" + res.status;
    check(res.ok, "EMBEDDING_UNAVAILABLE", 503);
    const payload = JSON.parse(
      new TextDecoder().decode(await bytes(res.body, 256000 * inputs.length)),
    );
    if (report) {
      // Only fixed labels and numeric metadata may cross the provider boundary.
      const vector = payload?.data?.[0]?.embedding;
      const model = payload?.model;
      const label =
        model === embeddingModel
          ? "exact"
          : model === undefined
            ? "unspecified"
            : model === nativeModel
              ? "native"
              : "other";
      const code = payload?.error?.code;
      report.diagnostic = payload?.error
        ? "provider_error_" + (Number.isInteger(code) ? code : "unknown")
        : label + "_" + (Array.isArray(vector) ? vector.length : "no_array");
    }
    const result = z
      .object({
        model: z.enum(responseModels).optional(),
        data: z
          .array(
            z.object({
              index: z.int().optional(),
              embedding: z.array(z.number()).length(embeddingDimensions),
            }),
          )
          .length(inputs.length),
      })
      .parse(payload);
    if (Number.isFinite(payload.usage?.cost))
      count(e, prefix + "nano_usd", Math.round(payload.usage.cost * 1e9));
    check(
      result.data.every((v) => v.embedding.some((value) => value !== 0)),
      "EMPTY_VECTOR",
    );
    if (inputs.length > 1) {
      result.data.sort((a, b) => a.index! - b.index!);
      check(
        result.data.every((v, i) => v.index === i),
        "INVALID_BATCH",
      );
    }
    const tokens =
      payload?.usage?.prompt_tokens ?? payload?.usage?.input_tokens;
    if (Number.isSafeInteger(tokens) && tokens >= 0)
      count(e, prefix + "tokens", tokens);
    else count(e, prefix + "unknown_tokens");
    count(e, prefix + "success");
    count(e, prefix + "vectors", result.data.length);
    return result.data.map((v, i) => ({
      values: v.embedding,
      truncated: truncated[i],
    }));
  } catch (err) {
    count(e, prefix + "failures");
    throw err;
  }
}
