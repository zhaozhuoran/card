import { aggregate, envelope, diagnostic } from "./rollup.ts";
import { now, type Env } from "./core.ts";
export type Counts = Record<string, number>;
export type Meter = {
  counts: Counts;
  db: D1Database;
  flushed?: boolean;
  reporting?: boolean;
  retry?: boolean;
  pending: Promise<unknown>[];
};
export function add(counts: Counts, key: string, n = 1) {
  counts[key] = (counts[key] ?? 0) + n;
}
export function count(e: Env, key: string, n = 1) {
  if (e.meter) add(e.meter.counts, key, n);
}

// Keep native statements for D1.batch. Only result metadata crosses this boundary.
function measuredDB(m: Meter): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function record(r: D1Result) {
    if (!r?.meta) return;
    const prefix = m.reporting ? "insights" : "d1";
    add(m.counts, prefix + "_rows_read", r.meta.rows_read);
    add(m.counts, prefix + "_rows_written", r.meta.rows_written);
  }
  function wrap(stmt: D1PreparedStatement): D1PreparedStatement {
    const proxy = new Proxy(stmt, {
      get(target, k) {
        if (k === "bind")
          return (...args: unknown[]) => wrap(target.bind(...args));
        if (k === "first")
          return async (column?: string) => {
            const result = await target.all();
            record(result);
            const row = result.results[0];
            if (!row) return null;
            if (column === undefined) return row;
            if (!Object.hasOwn(row, column)) throw Error("D1_COLUMN_NOTFOUND");
            return row[column];
          };
        if (k === "all" || k === "run")
          return async () => {
            const result = await target[k]();
            record(result);
            return result;
          };
        const value = Reflect.get(target, k);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    originals.set(proxy, stmt);
    return proxy;
  }
  return new Proxy(m.db, {
    get(target, k) {
      if (k === "prepare")
        return (query: string) => wrap(target.prepare(query));
      if (k === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(
            statements.map((s) => originals.get(s) ?? s),
          );
          results.forEach(record);
          return results;
        };
      const value = Reflect.get(target, k);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
export function measured(env: Env): Env {
  if (env.INSIGHTS_ENABLED !== "true") return env;
  const meter: Meter = { counts: {}, db: env.DB, pending: [] };
  return { ...env, meter, DB: measuredDB(meter) };
}
export async function flush(env: Env) {
  const m = env.meter;
  if (!m || m.flushed) return;
  m.flushed = true;
  try {
    await Promise.allSettled(m.pending);
    if (!Object.keys(m.counts).length) return;
    if (env.TELEMETRY) {
      await env.TELEMETRY.send(envelope(m.counts));
      return;
    }
    if (Object.keys(m.counts).some((k) => k.includes(":"))) {
      await aggregate(m.db, [envelope(m.counts)], Date.now(), false);
      return;
    }
    const at = now();
    add(m.counts, "insights_updates");
    const fields = Object.keys(m.counts).map((key) => {
      if (!/^[a-z_0-9]+$/.test(key)) throw Error("Invalid metric");
      const path = "'$." + key + "'";
      return (
        path +
        ",coalesce(json_extract(counters," +
        path +
        "),0)+json_extract(excluded.counters," +
        path +
        ")"
      );
    });
    const result = await m.db
      .prepare(
        `INSERT INTO insight_days(day,counters,updated_at) VALUES(?,?,?)
 ON CONFLICT(day) DO UPDATE SET updated_at=max(updated_at,excluded.updated_at),
 counters=json_set(counters,${fields.join()})`,
      )
      .bind(at.slice(0, 10), JSON.stringify(m.counts), at)
      .run();
    return result.meta;
  } catch {
    diagnostic("insights_flush_failed", 1);
  }
}
