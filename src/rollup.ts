import type { Counts } from "./meter.ts";

const horizon = 600000;
const cap = 32000;
export function diagnostic(event: string, n: number) {
  console.warn(JSON.stringify({ event, count: n }));
}
export function envelope(counts: Counts, at = Date.now()) {
  const body = JSON.stringify({ v: 1, id: crypto.randomUUID(), at, counts });
  if (body.length > cap) throw Error("oversize");
  return body;
}
type Delta = { v: number; id: string; at: number; counts: Counts };
export function merge(target: Counts, delta: Counts) {
  for (const [k, v] of Object.entries(delta)) {
    const old = target[k];
    target[k] =
      old === undefined
        ? v
        : k.endsWith(":min")
          ? Math.min(old, v)
          : k.endsWith(":max")
            ? Math.max(old, v)
            : old + v;
  }
}
function decode(body: string, time: number) {
  if (typeof body !== "string" || body.length > cap) return;
  const d: Delta = JSON.parse(body);
  if (
    d?.v !== 1 ||
    typeof d.id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(d.id) ||
    !Number.isSafeInteger(d.at) ||
    d.at < time - horizon ||
    d.at > time + 30000 ||
    !d.counts ||
    typeof d.counts !== "object"
  )
    return;
  const entries = Object.entries(d.counts);
  if (
    entries.length &&
    entries.every(
      ([k, v]) =>
        /^[a-z][a-z0-9_:]{0,119}$/.test(k) &&
        /^(?:r:|workers_|search_|embedding_|rerank_|vectorize_|r2_|d1_|queues_|onedrive_|insights_)/.test(
          k,
        ) &&
        Number.isFinite(v) &&
        v >= 0,
    )
  )
    return d;
}
// One compare-and-swap covers the aggregate and every delivery receipt. Older
// Workers may still increment counters without touching the receipt column.
export async function aggregate(
  db: D1Database,
  bodies: string[],
  time = Date.now(),
  queued = true,
) {
  const days = new Map<string, Delta[]>();
  let dropped = 0;
  for (const body of bodies) {
    let d;
    try {
      d = decode(body, time);
    } catch {}
    if (!d) {
      dropped++;
      continue;
    }
    const day = new Date(d.at).toISOString().slice(0, 10);
    const group = days.get(day) ?? [];
    group.push(d);
    days.set(day, group);
  }
  if (dropped) diagnostic("telemetry_dropped", dropped);
  const stats = { rows_read: 0, rows_written: 0, statements: 0, events: 0 };
  for (const [day, group] of days) {
    for (let trial = 0; ; trial++) {
      const read = await db
        .prepare("SELECT counters,receipts FROM insight_days WHERE day=?")
        .bind(day)
        .all<{ counters: string; receipts: string | null }>();
      stats.rows_read += read.meta.rows_read;
      stats.statements++;
      const row = read.results[0];
      const totals: Counts = JSON.parse(row?.counters ?? "{}");
      const receipts: Counts = JSON.parse(row?.receipts ?? "{}");
      const floor = Math.max(time - horizon, totals["t:floor:max"] ?? 0);
      for (const [id, at] of Object.entries(receipts))
        if (at < floor) delete receipts[id];
      let accepted = 0;
      for (const d of group) {
        if (d.at < floor || Object.hasOwn(receipts, d.id)) continue;
        receipts[d.id] = d.at;
        accepted++;
        merge(totals, d.counts);
        merge(totals, {
          "t:observed:min": d.at,
          "t:observed:max": d.at,
          "t:lag:max": Math.max(0, time - d.at),
        });
      }
      if (!accepted) break;
      if (Object.keys(receipts).length > 12000)
        throw Error("telemetry_capacity");
      merge(totals, {
        insights_updates: 1,
        insights_aggregation_runs: 1,
        ...(queued
          ? { insights_queue_events: accepted, insights_queue_batches: 1 }
          : {}),
        insights_telemetry_events: accepted,
        insights_telemetry_flushes: accepted,
        insights_rollup_reads: read.meta.rows_read,
        insights_rollup_rows_written: 1,
        "t:floor:max": floor,
        "t:updated:max": time,
      });
      const json = JSON.stringify(totals);
      if (json.length > 500000) throw Error("telemetry_capacity");
      const write = await db
        .prepare(
          `INSERT INTO insight_days(day,counters,receipts,updated_at) VALUES(?,?,?,?)
 ON CONFLICT(day) DO UPDATE SET counters=excluded.counters,receipts=excluded.receipts,updated_at=max(updated_at,excluded.updated_at)
 WHERE counters=? AND receipts IS ?`,
        )
        .bind(
          day,
          json,
          JSON.stringify(receipts),
          new Date(time).toISOString(),
          row?.counters ?? "{}",
          row?.receipts ?? null,
        )
        .run();
      stats.rows_read += write.meta.rows_read;
      stats.rows_written += write.meta.rows_written;
      stats.statements++;
      if (write.meta.changes) {
        stats.events += accepted;
        break;
      }
      if (trial >= 2) throw Error("telemetry_contention");
    }
  }
  return stats;
}
