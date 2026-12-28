import { merge } from "./rollup.ts";
import {
  details,
  retrievalMetrics,
  summaryGroups,
} from "./retrieval-metrics.ts";
import { check, now, sql, type Context } from "./core.ts";
import { subject, type Inputs } from "./schema.ts";
import { stats } from "./cards.ts";
import { add, count, type Counts } from "./meter.ts";
import { estimate, pricingVersion, storage } from "./pricing.ts";
import { embeddingModel } from "./embedding-config.ts";

type Query = Partial<Inputs["get_statistics"]> & Inputs["get_usage"];
type Day = {
  day: string;
  counters: string;
  activity: string;
  snapshot: string | null;
  r2: string | null;
  updated_at: string;
};
const pending = new WeakMap<D1Database, Map<string, Promise<object>>>();
const cache = new WeakMap<
  D1Database,
  Map<string, { expires: number; data: object }>
>();
export async function insights(
  c: Context,
  kind: "usage" | "statistics" | "cost",
  x: Query,
) {
  const db = c.env.meter?.db ?? c.env.DB;
  if (c.env.meter) c.env.meter.reporting = true;
  count(c.env, "insights_queries");
  const key = JSON.stringify([kind, c.owner, now().slice(0, 10), x]);
  const entries = cache.get(db) ?? new Map();
  cache.set(db, entries);
  const hit = entries.get(key);
  if (hit && hit.expires > Date.now()) {
    count(c.env, "insights_hits");
    return hit.data;
  }
  const running = pending.get(db) ?? new Map<string, Promise<object>>();
  const current = running.get(key);
  if (current) {
    count(c.env, "insights_coalesced");
    return current;
  }
  check(running.size < 16, "INSIGHTS_BUSY", 503);
  const task = report(c, kind, x);
  running.set(key, task);
  pending.set(db, running);
  try {
    const data = await task;
    if (JSON.stringify(data).length <= 512000) {
      if (entries.size >= 16) entries.delete(entries.keys().next().value!);
      entries.set(key, { expires: Date.now() + 600000, data });
    }
    return data;
  } finally {
    running.delete(key);
  }
}
function select(values: Counts, prefix?: string) {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([k]) => !k.includes(":") && (!prefix || k.startsWith(prefix + "_")),
    ),
  );
}
function streak(days: string[], to: string) {
  let best = 0,
    run = 0,
    last = 0;
  for (const day of days) {
    const n = Date.parse(day);
    run = n - last === 86400000 ? run + 1 : 1;
    last = n;
    best = Math.max(best, run);
  }
  return { longest_streak: best, ending_streak: days.at(-1) === to ? run : 0 };
}
async function report(c: Context, kind: string, x: Query) {
  const today = now().slice(0, 10),
    to = x.to ?? today,
    grain = x.granularity ?? "day";
  const from =
    x.from ??
    (grain === "total"
      ? "0001-01-01"
      : new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10));
  check(
    from <= to &&
      to <= today &&
      (grain !== "day" || Date.parse(to) - Date.parse(from) < 366 * 86400000),
  );
  const states =
    kind !== "statistics"
      ? { results: [] }
      : await sql(
          c,
          "SELECT name,value FROM insight_state WHERE name='activity'",
        ).all<{ name: string; value: string }>();
  const state = Object.fromEntries(
    states.results.map((r) => [r.name, JSON.parse(r.value)]),
  );
  const full = x.detail === "full";
  const storageForPeriod = new Map<string, Counts>();
  const groups = new Map<string, Counts>();
  const heatmap: Counts = {};
  const alerts: string[] = [];
  const snapshots: Record<string, Counts> = {};
  const residents: Record<string, { bytes: number }> = {};
  const threshold = Number(c.env.INSIGHTS_DAILY_USD);
  let updated: string | null = null,
    days = 0,
    cursor = from;
  const category = x.subject ? subject(x.subject).code : null;
  for (let page = 0; page < 32; page++) {
    const rows = await sql(
      c,
      `SELECT day,activity,snapshot,updated_at,${kind === "statistics" ? "'{}' counters,NULL r2" : "counters,r2"} FROM insight_days WHERE day>=? AND day<=? ORDER BY day LIMIT 128`,
      cursor,
      to,
    ).all<Day>();
    for (const row of rows.results) {
      const key =
        grain === "day"
          ? row.day
          : grain === "month"
            ? row.day.slice(0, 7)
            : "total";
      const values = groups.get(key) ?? {};
      const usage: Counts = JSON.parse(row.counters);
      const snapshot = row.snapshot ? JSON.parse(row.snapshot) : undefined;
      const resident = row.r2 ? JSON.parse(row.r2) : undefined;
      if (resident) residents[key] = resident;
      const units = storage(row.day, snapshot, resident);
      if (kind === "cost") Object.assign(usage, units);
      if (kind === "usage") {
        const sample = storageForPeriod.get(key) ?? {};
        for (const [k, n] of Object.entries(units)) add(sample, k, n);
        storageForPeriod.set(key, sample);
      }
      const events: Counts = {};
      for (const [k, n] of Object.entries(JSON.parse(row.activity) as Counts)) {
        const [code, type, event] = k.split(".");
        if ((!category || category === code) && (!x.type || type === x.type))
          add(events, event, n);
      }
      const total = Object.values(events).reduce((a, b) => a + b, 0);
      if (total) heatmap[row.day] = total;
      if (
        kind === "cost" &&
        (estimate(usage).known_subtotal_usd ?? 0) > threshold
      )
        alerts.push(row.day);
      if (snapshot) snapshots[key] = snapshot;
      if (kind === "statistics" || Object.keys(usage).length) {
        if (!full) {
          for (const k of Object.keys(usage)) {
            if (k.startsWith("r:") && !summaryGroups.has(k.split(":", 2)[1]))
              delete usage[k];
          }
        }
        if (kind !== "statistics") merge(values, usage);
        merge(values, events);
        groups.set(key, values);
        check(!full || groups.size <= 31, "RANGE_TOO_LARGE");
        days++;
      }
      if (!updated || row.updated_at > updated) updated = row.updated_at;
    }
    if (rows.results.length < 128) break;
    cursor = rows.results.at(-1)!.day + "!";
    check(page < 31, "RANGE_TOO_LARGE");
  }

  const include =
    !x.service || ["search", "embedding", "vectorize"].includes(x.service);
  const meta = {
    current_window: to === today,
    from,
    to,
    granularity: grain,
    source: "D1 insight_days",
    updated_at: updated,
    generated_at: now(),
    observed_days: days,
    completeness: "partial",
    estimated: kind === "cost",
    usage_basis: "observed_attempts",
    billing_status: "unavailable",
    snapshot_status: "rolling_estimate",
    missing_metrics: "unknown",
    collection: c.env.INSIGHTS_ENABLED === "true",
    cache_seconds: 600,
  };
  if (kind === "statistics") {
    const legacy = await stats(c, { include_deleted: false, ...x });
    const active = Object.keys(heatmap);
    const streaks = streak(active, to);
    const created = [...groups.values()].reduce(
      (a, b) => a + (b.created ?? 0),
      0,
    );
    return {
      ...legacy,
      meta: {
        ...meta,
        activity: state.activity ?? null,
        source: "D1 cards, revisions, reads, insight_days",
      },
      heatmap,
      ...streaks,
      active_days: active.length,
      busiest_day: active.sort((a, b) => heatmap[b] - heatmap[a])[0] ?? null,
      achievements: [
        ...(active.length ? ["first_active_day"] : []),
        ...(streaks.longest_streak >= 7 ? ["seven_consecutive_days"] : []),
      ],
      milestones: [1, 10, 50, 100, 500, 1000].filter((n) => created >= n),
      inventory: Object.values(snapshots).at(-1) ?? null,
      series: [...groups].map(([period, events]) => ({ period, events })),
    };
  }
  if (kind === "cost")
    return {
      meta: {
        ...meta,
        cost_basis: "theoretical_list_rates_before_rounding",
        pricing_version: pricingVersion,
        allowance: "shared_unknown",
        currency: "USD",
      },
      alerts,
      series: [...groups].map(([period, v]) => ({
        period,
        ...estimate(v, x.service),
        retrieval: include ? details(v, full, x.service, true) : undefined,
      })),
    };
  return {
    meta: {
      ...meta,
      model: embeddingModel,
      embedding_cache_hit_rate: cacheRate(groups),
      workers_cpu_ms: null,
    },
    r2:
      !x.service || x.service === "r2"
        ? (Object.values(residents).at(-1) ?? null)
        : undefined,
    r2_history: !x.service || x.service === "r2" ? residents : undefined,
    snapshots: Object.entries(snapshots).map(([period, s]) => ({
      period,
      at: s.at,
      ...select(s, x.service),
    })),
    series: [...groups].map(([period, v]) => ({
      period,
      measured: select(v, x.service),
      retrieval: include
        ? {
            ...(!x.service || x.service === "search"
              ? retrievalMetrics(v)
              : {}),
            ...details(v, full, x.service),
          }
        : undefined,
      estimated_usage: select(storageForPeriod.get(period) ?? {}, x.service),
    })),
  };
}

function cacheRate(groups: Map<string, Counts>) {
  let lookups = 0,
    hits = 0;
  for (const v of groups.values()) {
    lookups += v["r:embedding_search:cache_lookups"] ?? 0;
    hits += v["r:embedding_search:cache_hits"] ?? 0;
  }
  return lookups ? hits / lookups : null;
}
