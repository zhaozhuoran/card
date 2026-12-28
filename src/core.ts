export interface Env {
  INSIGHTS_ENABLED?: string;
  TELEMETRY?: Queue<string>;
  TELEMETRY_QUEUE?: string;
  INSIGHTS_DAILY_USD?: string;
  meter?: import("./meter.ts").Meter;
  DB: D1Database;
  STAGING: R2Bucket;
  ATTACHMENTS: Queue<string>;
  ATTACHMENTS_DLQ: Queue<string>;
  EMBEDDINGS_DLQ: Queue<string>;
  EMBEDDINGS: Queue<string>;
  INDEX: VectorizeIndex;
  VISUAL_INDEX?: VectorizeIndex;
  VISUAL_ENABLED?: string;
  VISUAL_VERSION?: string;
  VISUAL_REPRESENTATION?: string;
  RERANK?: Partial<typeof import("./rerank.ts").defaults>;
  EMBEDDING_REQUEST_CACHE?: string;
  embeddingCache?: Map<string, { values: number[]; truncated: boolean }>;
  EMBEDDING_ROUTE?: string;
  EMBEDDING_TIMEOUT_MS?: string;
  embedBatch?: import("./embedding.ts").Batch;
  imageSlot?: <T>(run: () => Promise<T>) => Promise<T>;
  OWNER_ALLOWLIST: string;
  CARD_E2E_TEST_SECRET?: string;
  API_TOKEN: string;
  SITES_TOKEN: string;
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
  MICROSOFT_REDIRECT_URI: string;
  ONEDRIVE_ROOT_PATH: string;
  ONEDRIVE_TOKEN_ENCRYPTION_KEY: string;
  EMBEDDING_BASE_URL: string;
  EMBEDDING_MODEL: string;
  EMBEDDING_DIMENSIONS: string;
  EMBEDDING_API_KEY: string;
  INDEX_VERSION: string;
  EMBEDDING_MAX_BYTES: string;
  FILE_HOSTS: string;
  LIMITER: RateLimit;
  BACKUP_CRON: string;
  VERIFY_CRON: string;
}
export type Context = {
  env: Env;
  owner: string;
  request: string;
  actor: "mcp" | "api" | "system";
  key?: string;
  hash?: string;
  legacyHash?: string;
  ingestion?: import("./ingestion.ts").Ingestion;
};
export const now = (seconds = 0) =>
  new Date(Date.now() + seconds * 1000).toISOString();
export function id() {
  const hex = Date.now().toString(16).padStart(12, "0");
  return (
    hex.slice(0, 8) + "-" + hex.slice(8) + "-7" + crypto.randomUUID().slice(15)
  );
}
export function base64(bytes: Uint8Array) {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}
export const unbase64 = (s: string) =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const random = () =>
  base64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
export async function sha(value: string | ArrayBuffer) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        typeof value === "string" ? new TextEncoder().encode(value) : value,
      ),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export class Fault extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
export function check(
  value: unknown,
  code = "VALIDATION_ERROR",
  status = 400,
): asserts value {
  if (!value) throw new Fault(code, status);
}
export function found<T>(value: T | null | undefined) {
  check(value != null, "NOT_FOUND", 404);
  return value;
}
export const sql = (
  c: Context,
  s: string,
  ...args: (string | number | null)[]
) => c.env.DB.prepare(s).bind(...args);
export const all = async <T>(s: D1PreparedStatement) =>
  (await s.all<T>()).results;
export function audit(
  c: Context,
  op: string,
  type: string,
  entity: string,
  meta: object = {},
) {
  return sql(
    c,
    "INSERT INTO audit_events VALUES(?,?,?,?,?,?,?,?)",
    id(),
    c.owner,
    c.actor,
    op,
    type,
    entity,
    JSON.stringify(meta),
    now(),
  );
}
export function job(
  c: Context,
  type: "embed" | "archive" | "backup" | "verify",
  entity: string,
  rev: number,
  payload: object = {},
) {
  return sql(
    c,
    "INSERT INTO jobs(id,type,entity_id,revision,payload_json,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
    id(),
    type,
    entity,
    rev,
    JSON.stringify(payload),
    now(),
    now(),
    now(),
  );
}
export async function replay(c: Context) {
  if (!c.key) return;
  const row = await sql(
    c,
    "SELECT request_hash,response_json FROM idempotency_keys WHERE actor_id=? AND key=?",
    c.owner,
    c.key,
  ).first<{ request_hash: string; response_json: string }>();
  if (row) {
    check(
      c.hash === row.request_hash || c.legacyHash === row.request_hash,
      "IDEMPOTENCY_CONFLICT",
      409,
    );
    return JSON.parse(row.response_json) as object;
  }
}
export async function commit<T extends object>(
  c: Context,
  steps: D1PreparedStatement[],
  result: T,
) {
  if (c.key)
    steps.push(
      sql(
        c,
        "INSERT INTO idempotency_keys VALUES(?,?,?,?,?)",
        c.owner,
        c.key,
        c.hash!,
        JSON.stringify(result),
        now(),
      ),
    );
  try {
    await c.env.DB.batch(steps);
    return result;
  } catch (e) {
    const previous = await replay(c);
    if (previous) return previous as T;
    if (/DUPLICATE_card_revisions|REVISION_CONFLICT/.test(String(e)))
      throw new Fault("REVISION_CONFLICT", 409);
    throw e;
  }
}
export async function bytes(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
) {
  check(body);
  const reader = body.getReader(),
    chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) {
      await reader.cancel();
      throw new Fault("TOO_LARGE", 413);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out.buffer;
}
