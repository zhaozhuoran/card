import { estimate, storage } from "./pricing.ts";
import { now, sql, type Context } from "./core.ts";
import { add, count, type Counts } from "./meter.ts";
import { subject } from "./schema.ts";
import { version } from "./search.ts";
import { tables } from "./backup.ts";

type State<T> = { generation: number; value: T };
async function load<T>(
  c: Context,
  name: string,
  initial: T,
): Promise<State<T>> {
  const row = await sql(
    c,
    "SELECT * FROM insight_state WHERE name=?",
    name,
  ).first<{ generation: number; value: string }>();
  return row
    ? { generation: row.generation, value: JSON.parse(row.value) }
    : { generation: 0, value: initial };
}
// A competing collector must roll back its entire batch, including the increments.
function advance<T>(c: Context, name: string, state: State<T>) {
  return sql(
    c,
    `INSERT INTO insight_state(name,generation,value) VALUES(?,?,?)
 ON CONFLICT(name) DO UPDATE SET generation=excluded.generation,
 value=CASE WHEN generation=excluded.generation-1 THEN excluded.value ELSE json('STALE_CURSOR') END`,
    name,
    state.generation + 1,
    JSON.stringify(state.value),
  );
}
const sources = {
  cards: "c.created_at at,'created' kind,c.subject,c.type FROM cards c",
  card_reads:
    "c.read_at at,'reads' kind,b.subject,b.type FROM card_reads c JOIN cards b ON b.id=c.card_id",
  card_revisions:
    "c.created_at at,CASE c.operation WHEN 'delete_card' THEN 'deleted' WHEN 'restore_card' THEN 'restored' ELSE 'modified' END kind,b.subject,b.type FROM card_revisions c JOIN cards b ON b.id=c.card_id",
};
export async function activity(c: Context) {
  const state = await load(c, "activity", {
    cards: 0,
    card_reads: 0,
    card_revisions: 0,
    through: "",
    catching_up: true,
  });
  const days = new Map<string, Counts>();
  let changed = false,
    more = false;
  for (const name of Object.keys(sources) as (keyof typeof sources)[]) {
    const rows = await sql(
      c,
      `SELECT c.rowid seq,${sources[name]} WHERE c.rowid>? ORDER BY c.rowid LIMIT 64`,
      state.value[name],
    ).all<{
      seq: number;
      at: string;
      kind: string;
      subject: string;
      type: string;
    }>();
    if (rows.results.length === 64) more = true;
    for (const row of rows.results) {
      const day = row.at.slice(0, 10);
      // Keep each transactional batch small even when importing sparse history.
      if (!days.has(day) && days.size >= 24) {
        more = true;
        break;
      }
      const counts = days.get(day) ?? {};
      add(counts, [subject(row.subject).code, row.type, row.kind].join("."));
      days.set(day, counts);
      state.value[name] = row.seq;
      changed = true;
    }
  }
  if (!changed && !state.value.catching_up && state.generation) return;
  state.value.catching_up = more;
  state.value.through = now();
  const batch = [advance(c, "activity", state)];
  for (const [day, counts] of days) {
    batch.push(
      sql(
        c,
        `INSERT INTO insight_days(day,activity,updated_at) VALUES(?,?,?)
 ON CONFLICT(day) DO UPDATE SET updated_at=max(updated_at,excluded.updated_at),
 activity=(SELECT json_group_object(key,n) FROM (SELECT key,sum(value) n FROM (
 SELECT key,value FROM json_each(insight_days.activity)
 UNION ALL SELECT key,value FROM json_each(excluded.activity)) GROUP BY key))`,
        day,
        JSON.stringify(counts),
        now(),
      ),
    );
  }
  await c.env.DB.batch(batch);
}
type Page = {
  seq: number;
  bytes: number;
  subject: string;
  type: string;
  is_deleted: number;
  chars: number;
  ready: number;
  size_bytes: number;
  archived: number;
  uploaded: number;
};
const textColumns = [
  "title",
  "nullif(question,'[题干缺失]')",
  "annotate_ai",
  "annotate_human",
  "source",
];
const chars =
  textColumns.map((k) => "coalesce(length(" + k + "),0)").join("+") +
  "+coalesce((SELECT sum(" +
  ["answer", "original_answer", "explanation", "part"]
    .map((k) => "coalesce(length(json_extract(value,'$." + k + "')),0)")
    .join("+") +
  ") FROM json_each(answers)),0)";
export async function inventory(c: Context, at: string) {
  const state = await load(c, "inventory", {
    table: 0,
    cursor: 0,
    ceiling: 0,
    started: at,
    counts: {} as Counts,
    finished: "",
  });
  const v = state.value;
  if (v.finished) {
    if (Date.parse(at) - Date.parse(v.finished) < 3600000) return;
    v.started = at;
    v.finished = "";
    v.counts = {};
    v.table = v.cursor = 0;
  }
  const n = v.counts;
  for (const key of [
    "active_cards",
    "historical_cards",
    "characters",
    "attachments",
    "attachment_bytes",
    "historical_attachments",
    "historical_attachment_bytes",
    "onedrive_files",
    "onedrive_bytes",
    "vectorize_document",
  ])
    n[key] ??= 0;
  // Measure payload bytes in SQLite. No tokens, answers or file names leave D1.
  let size: number | undefined;
  for (
    let pages = 0;
    pages < tables.length && v.table < tables.length;
    pages++
  ) {
    const table = tables[v.table];
    if (!v.cursor)
      v.ceiling =
        (await sql(c, `SELECT max(rowid) last FROM ${table}`).first<number>(
          "last",
        )) ?? 0;
    const columns = await sql(c, `PRAGMA table_info(${table})`).all<{
      name: string;
    }>();
    const bytes = columns.results
      .map(({ name }) => 'coalesce(length(cast("' + name + '" as blob)),0)')
      .join("+");
    const fields =
      table === "cards"
        ? `,subject,type,is_deleted,${chars} chars,coalesce(embedding_status='ready' AND embedding_revision=revision AND embedding_version=?,0) ready`
        : table === "attachments"
          ? ",is_deleted,size_bytes,(sha256 IS NOT NULL) uploaded,(upload_status='archived' AND canonical_id IS NULL) archived"
          : "";
    const page = await sql(
      c,
      `SELECT rowid seq,${bytes} bytes${fields} FROM ${table} WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 128`,
      ...(table === "cards" ? [version(c)] : []),
      v.cursor,
      v.ceiling,
    ).all<Page>();
    size = page.meta.size_after;
    add(n, "d1_rows", page.results.length);
    for (const row of page.results) {
      v.cursor = row.seq;
      add(n, "d1_logical_bytes", row.bytes);
      if (table === "cards") {
        add(n, "historical_cards");
        if (!row.is_deleted) {
          add(n, "active_cards");
          add(n, "characters", row.chars);
          add(n, "subject_" + subject(row.subject).code);
          add(n, "vectorize_document", row.ready);
        }
      }
      if (table === "attachments") {
        add(n, "historical_attachments");
        add(n, "historical_attachment_bytes", row.size_bytes);
        if (!row.is_deleted && row.uploaded) {
          add(n, "attachments");
          add(n, "attachment_bytes", row.size_bytes);
        }
        if (row.archived) {
          add(n, "onedrive_files");
          add(n, "onedrive_bytes", row.size_bytes);
        }
      }
    }
    if (page.results.length === 128 && v.cursor < v.ceiling) {
      // Reuse remaining page slots for compact metadata. Keep large text and
      // revision snapshots limited to a single page per table per tick.
      if (table === "jobs" || table === "audit_events") continue;
      break;
    }
    v.table++;
    v.cursor = 0;
  }
  if (v.table < tables.length) {
    await advance(c, "inventory", state).run();
    return;
  }
  v.finished = at;
  if (c.env.VISUAL_ENABLED === "true") {
    const rows = await sql(
      c,
      "SELECT status,count(*) n FROM visual_vectors GROUP BY status",
    ).all<{ status: string; n: number }>();
    for (const row of rows.results) n["vectorize_visual_" + row.status] = row.n;
    n.vectorize_visual_failed =
      (await sql(
        c,
        "SELECT count(*) FROM jobs WHERE type='embed' AND status='failed' AND entity_id LIKE 'visual:%'",
      ).first<number>("count(*)")) ?? 0;
  }
  const dimensions = Number(c.env.EMBEDDING_DIMENSIONS);
  const snapshot = {
    started: v.started,
    at,
    ...n,
    d1_bytes: size ?? null,
    vectorize_dimensions: dimensions || null,
    vectorize_scalars: dimensions
      ? ((n.vectorize_document ?? 0) +
          (n.vectorize_visual_ready ?? 0) +
          (n.vectorize_visual_submitted ?? 0)) *
        dimensions
      : null,
  };
  await c.env.DB.batch([
    advance(c, "inventory", state),
    sql(
      c,
      `INSERT INTO insight_days(day,snapshot,updated_at) VALUES(?,?,?)
 ON CONFLICT(day) DO UPDATE SET snapshot=excluded.snapshot,updated_at=max(updated_at,excluded.updated_at)`,
      at.slice(0, 10),
      JSON.stringify(snapshot),
      at,
    ),
  ]);
}
export async function reconcile(c: Context, at: string) {
  const state = await load(c, "r2", {
    cursor: "",
    last: "",
    objects: 0,
    bytes: 0,
    orphans: 0,
    overdue: 0,
    seconds: 0,
    maximum: 0,
    byte_seconds: 0,
    hist: {} as Counts,
    latest: null as object | null,
  });
  const v = state.value;
  if (v.last && Date.parse(at) - Date.parse(v.last) < 3600000) return;
  if (!v.cursor)
    Object.assign(v, {
      objects: 0,
      bytes: 0,
      orphans: 0,
      overdue: 0,
      seconds: 0,
      maximum: 0,
      byte_seconds: 0,
      hist: {},
    });
  count(c.env, "r2_list");
  count(c.env, "insights_lists");
  const page = await c.env.STAGING.list({
    prefix: "staging/",
    limit: 64,
    cursor: v.cursor || undefined,
  });
  const keys = page.objects.map((o) => o.key);
  if (keys.length) {
    const matches = await sql(
      c,
      `SELECT r2_key FROM attachments WHERE r2_key IN (${keys.map(() => "?").join()})`,
      ...keys,
    ).all();
    v.orphans += keys.length - matches.results.length;
  }
  for (const o of page.objects) {
    const age = Math.max(0, (Date.parse(at) - o.uploaded.getTime()) / 1000);
    v.objects++;
    v.bytes += o.size;
    v.seconds += age;
    v.maximum = Math.max(age, v.maximum);
    v.byte_seconds += age * o.size;
    if (age > 86400) v.overdue++;
    add(v.hist, String(2 ** Math.ceil(Math.log2(Math.max(1, age)))));
  }
  v.last = at;
  v.cursor = page.truncated ? page.cursor : "";
  if (!page.truncated) {
    let rank = Math.ceil(v.objects * 0.95);
    const p95 = Object.keys(v.hist)
      .map(Number)
      .sort((a, b) => a - b)
      .find((k) => (rank -= v.hist[k]) <= 0);
    v.latest = {
      at,
      objects: v.objects,
      bytes: v.bytes,
      orphan_objects: v.orphans,
      overdue: v.overdue,
      live_byte_seconds: v.byte_seconds,
      average_seconds: v.objects ? v.seconds / v.objects : null,
      max_seconds: v.objects ? v.maximum : null,
      p95_seconds_upper: p95 ?? null,
    };
  }
  const batch = [advance(c, "r2", state)];
  if (!page.truncated)
    batch.push(
      sql(
        c,
        `INSERT INTO insight_days(day,r2,updated_at) VALUES(?,?,?)
 ON CONFLICT(day) DO UPDATE SET r2=excluded.r2,updated_at=max(updated_at,excluded.updated_at)`,
        at.slice(0, 10),
        JSON.stringify(v.latest),
        at,
      ),
    );
  await c.env.DB.batch(batch);
}
export async function collect(c: Context, time: number) {
  const at = new Date(time).toISOString();
  for (const run of [activity, inventory, reconcile, warnCost]) {
    try {
      await run(c, at);
    } catch {
      count(c.env, "insights_failures");
      console.warn("insights_failed", run.name);
    }
  }
}

async function warnCost(c: Context, at: string) {
  const threshold = Number(c.env.INSIGHTS_DAILY_USD);
  if (!Number.isFinite(threshold) || at.slice(14, 16) !== "00") return;
  const day = at.slice(0, 10);
  const row = await sql(
    c,
    "SELECT counters,snapshot,r2 FROM insight_days WHERE day=?",
    day,
  ).first<{ counters: string; snapshot: string; r2: string }>();
  if (!row) return;
  const usd = estimate({
    ...JSON.parse(row.counters),
    ...storage(day, JSON.parse(row.snapshot), JSON.parse(row.r2)),
  }).known_subtotal_usd;
  if (usd !== null && usd > threshold)
    console.warn(
      JSON.stringify({ event: "insights_daily_budget", day, usd, threshold }),
    );
}
