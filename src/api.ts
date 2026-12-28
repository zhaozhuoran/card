import { clock, outcome } from "./observe.ts";
import { insights } from "./insights.ts";
import { count } from "./meter.ts";
import { external, report, type Ingestion } from "./ingestion.ts";
import { z } from "zod";
import {
  all,
  check,
  commit,
  Fault,
  found,
  replay,
  sha,
  sql,
  type Context,
} from "./core.ts";
import { InvalidSubject, catalog, schemas, type Inputs } from "./schema.ts";
import { change, create, list, read } from "./cards.ts";
import { searchCards } from "./search.ts";
import { attachment, complete, start, stage } from "./attachments.ts";
import { confirm, connect, disconnect, status } from "./oauth.ts";
import { retry } from "./jobs.ts";
export type Tool = keyof Inputs;
export function error(e: unknown): Fault {
  if (e instanceof z.ZodError) {
    const issue = e.issues.find(
      (i) => i.code === "custom" && i.message === "INVALID_SUBJECT",
    );
    if (issue?.code === "custom")
      return new InvalidSubject(issue.params?.value);
  }
  if (e instanceof Fault) return e;
  if (e instanceof z.ZodError) return new Fault("VALIDATION_ERROR");
  return new Fault("INTERNAL_ERROR", 500);
}
export function forbid(value: unknown) {
  if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      check(
        !/purge|force|harddelete|permanent|destroy/i.test(
          k.replace(/[^a-z]/gi, ""),
        ),
        "HARD_DELETE_FORBIDDEN",
        403,
      );
      forbid(v);
    }
}
async function save(c: Context, x: Inputs["create_card"]) {
  const result = await create(c, x);
  if (!x.question || result.duplicates.length) return result;
  try {
    const similar = await searchCards(
      c,
      schemas.search_cards.parse({
        mode: "semantic",
        depth: "fast",
        query: x.question.slice(0, 500),
        min_score: 0.92,
        top_k: 3,
      }),
    );
    return {
      ...result,
      similar: similar.items
        .map((r) => r.card.id)
        .filter((k) => k !== result.id),
      similarity_unavailable: similar.degraded,
    };
  } catch {
    return { ...result, similarity_unavailable: true };
  }
}
const operations: {
  [K in Tool]: (c: Context, input: Inputs[K]) => Promise<unknown>;
} = {
  create_card: save,
  async create_cards(c, x) {
    // Reserve the whole request before independent child transactions.
    if (c.key && !(await replay(c))) await commit(c, [], { batch: true });
    const items = [];
    for (const [i, raw] of x.cards.entries()) {
      try {
        const data = schemas.create_card.parse(raw);
        data.attachments.push(...x.attachments);
        const child = {
          ...c,
          key: c.key
            ? "batch:" + (await sha(JSON.stringify([c.key, i])))
            : undefined,
        };
        items.push({
          index: i,
          result:
            (await replay(child)) ??
            (await save(child, schemas.create_card.parse(data))),
        });
      } catch (e) {
        const f = error(e);
        items.push({
          index: i,
          error: f.message,
          ...(f instanceof InvalidSubject ? f.details : {}),
        });
      }
    }
    return { items, partial: items.some((a) => "error" in a) };
  },
  update_card: (c, x) => change(c, "update_card", x),
  delete_card: (c, x) => change(c, "delete_card", x),
  restore_card: (c, x) => change(c, "restore_card", x),
  restore_revision: (c, x) => change(c, "restore_revision", x),
  get_card: async (c, x) =>
    found((await read(c, [x.id], x.include_deleted, "get_card"))[0]),
  get_cards: async (c, x) => ({
    items: await read(c, x.ids, x.include_deleted, "get_cards"),
  }),
  async get_revisions(c, x) {
    const rows = await all<{ revision: number; snapshot_json: string }>(
      sql(
        c,
        "SELECT * FROM card_revisions WHERE card_id=? AND revision<? ORDER BY revision DESC LIMIT ?",
        x.id,
        Number(x.cursor ?? Number.MAX_SAFE_INTEGER),
        x.limit + 1,
      ),
    );
    return {
      items: rows.slice(0, x.limit).map(({ snapshot_json, ...r }) => ({
        ...r,
        snapshot: JSON.parse(snapshot_json),
      })),
      cursor: rows.length > x.limit ? String(rows[x.limit - 1].revision) : null,
    };
  },
  list_cards: list,
  search_cards: searchCards,
  get_statistics: (c, x) => insights(c, "statistics", x),
  get_usage: (c, x) => insights(c, "usage", x),
  get_cost: (c, x) => insights(c, "cost", x),
  get_subjects: async () => catalog,
  add_attachment: (c, x) => change(c, "add_attachment", x),
  delete_attachment: (c, x) => change(c, "delete_attachment", x),
  restore_attachment: (c, x) => change(c, "restore_attachment", x),
  get_attachment: async (c, x) => {
    const { r2_key, ...row } = await attachment(c, x.id, x.include_deleted);
    return { ...row, download: "/v1/attachments/" + x.id + "/content" };
  },
  start_upload: start,
  complete_upload: (c, x) => complete(c, x.id),
  retry_failed_jobs: (c, x) => retry(c, x.id),
  onedrive_connect: connect,
  onedrive_confirm: (c, x) => confirm(c, x.session_id),
  onedrive_status: status,
  onedrive_disconnect: disconnect,
};
export async function execute<K extends Tool>(
  c: Context,
  name: K,
  raw: unknown,
) {
  if (name !== "start_upload") return invoke(c, name, raw);
  const trace: Ingestion = { stage: "schema", redirects: 0 };
  try {
    const result = await invoke({ ...c, ingestion: trace }, name, raw);
    if (result && typeof result === "object" && "id" in result)
      trace.upload_id = String(result.id);
    report(c, raw, trace);
    return result;
  } catch (e) {
    if (e instanceof z.ZodError) {
      const issue = e.issues[0];
      const field = issue?.path.at(-1);
      trace.category =
        (typeof field === "string" &&
        [
          "file",
          "file_id",
          "download_url",
          "filename",
          "mime_type",
          "size_bytes",
          "file_name",
          "drive_item_id",
        ].includes(field)
          ? field
          : "input") +
        "_" +
        issue?.code;
    }
    report(c, raw, trace, error(e));
    throw e;
  }
}
async function invoke<K extends Tool>(c: Context, name: K, raw: unknown) {
  forbid(raw);
  check(Object.hasOwn(schemas, name), "NOT_FOUND", 404);
  const fingerprint = (raw: unknown) =>
    sha(
      JSON.stringify([name, raw], (_k, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    );
  const validationStart = name === "search_cards" ? clock() : undefined;
  let input: Inputs[K];
  try {
    input = schemas[name].parse(raw) as Inputs[K];
  } catch (err) {
    if (validationStart !== undefined)
      outcome(
        c.env,
        "stage_request_validation",
        validationStart,
        "schema_error",
      );
    throw err;
  }
  if (validationStart !== undefined)
    outcome(c.env, "stage_request_validation", validationStart);
  c.hash = await fingerprint(raw);
  if (name === "start_upload" && c.actor === "mcp" && c.key) {
    const upload = input as Inputs["start_upload"];
    // A renewed signed URL is transport, not file identity. Keep exact legacy replays.
    if (upload.file?.file_id && !upload.download_url && !upload.drive_item_id) {
      c.legacyHash = c.hash;
      c.hash = await fingerprint({
        ...upload,
        file: { ...upload.file, download_url: undefined },
      });
    }
  }
  if (name === "onedrive_confirm")
    check(c.actor === "mcp", "MCP_CONFIRMATION_REQUIRED", 403);
  if (c.ingestion) c.ingestion.stage = "replay";
  const previous = await replay(c).catch(async (err) => {
    // A connector can mint a new file ID for the same bytes on every invocation.
    const x = input as Inputs["start_upload"];
    if (
      !(err instanceof Fault) ||
      err.message !== "IDEMPOTENCY_CONFLICT" ||
      name !== "start_upload" ||
      c.actor !== "mcp" ||
      !x.file ||
      x.download_url ||
      x.drive_item_id ||
      !c.ingestion ||
      !c.key
    )
      throw err;
    const prior = await sql(
      c,
      `SELECT a.id,a.sha256 FROM idempotency_keys k JOIN attachments a ON a.id=json_extract(k.response_json,'$.id') WHERE k.actor_id=? AND k.key=? AND json_extract(k.response_json,'$.upload_status')='pending_upload' AND a.filename=? AND a.mime_type=? AND a.size_bytes=? AND a.is_deleted=0`,
      c.owner,
      c.key,
      x.filename,
      x.mime_type,
      x.size_bytes,
    ).first<{ id: string; sha256: string | null }>();
    if (!prior?.sha256) throw err;
    c.ingestion.upload_id = prior.id;
    const data = await external(
      c,
      x.file.download_url,
      x.size_bytes,
      true,
      c.ingestion,
    );
    c.ingestion.stage = "replay_digest";
    if ((await sha(data)) !== prior.sha256) throw err;
    return { id: prior.id };
  });
  if (name === "create_cards") return operations[name](c, input);
  if (previous && name === "start_upload" && "id" in previous) {
    const row = await attachment(c, String(previous.id));
    if (row.upload_status !== "pending_upload")
      return { id: row.id, upload_status: row.upload_status };
    count(c.env, "r2_head");
    if (await c.env.STAGING.head(row.r2_key)) return complete(c, row.id);
    const x = input as Inputs["start_upload"];
    if (x.drive_item_id || x.download_url || x.file) return start(c, x);
  }
  return previous ?? operations[name](c, input);
}
export const routes: Record<string, Tool> = {
  "POST cards": "create_card",
  "POST cards/batch": "create_cards",
  "GET cards/:id": "get_card",
  "POST cards/read": "get_cards",
  "PATCH cards/:id": "update_card",
  "DELETE cards/:id": "delete_card",
  "POST cards/:id/restore": "restore_card",
  "GET cards": "list_cards",
  "POST search": "search_cards",
  "POST attachments": "add_attachment",
  "GET attachments/:id": "get_attachment",
  "DELETE card-attachments/:id": "delete_attachment",
  "POST card-attachments/:id/restore": "restore_attachment",
  "GET statistics": "get_statistics",
  "GET usage": "get_usage",
  "GET cost": "get_cost",
  "GET subjects": "get_subjects",
  "POST jobs/retry": "retry_failed_jobs",
  "POST onedrive/connect": "onedrive_connect",
  "GET onedrive/status": "onedrive_status",
  "POST onedrive/confirm": "onedrive_confirm",
  "POST onedrive/disconnect": "onedrive_disconnect",
  "POST uploads": "start_upload",
  "POST uploads/:id/complete": "complete_upload",
  "GET cards/:id/revisions": "get_revisions",
  "POST cards/:id/revisions/restore": "restore_revision",
};
