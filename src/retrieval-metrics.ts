import { bounds } from "./observe.ts";
import { count, type Counts } from "./meter.ts";
import type { Env } from "./core.ts";
const buckets = [
  10, 25, 50, 100, 200, 300, 500, 750, 1000, 1250, 1500, 1750, 2000, 2500, 3000,
  4000, 6000, 10000, 15000, 30000,
];
export function latency(e: Env, stage: string, ms: number) {
  const upper = buckets.find((b) => b >= ms) ?? "overflow";
  count(e, "search_" + stage + "_bucket_" + upper);
}
export function retrievalMetrics(values: Counts) {
  const stages: Record<string, Record<string, number>> = {};
  for (const [k, n] of Object.entries(values)) {
    const m = /^search_(\w+)_bucket_(\w+)$/.exec(k);
    if (m) (stages[m[1]] ??= {})[m[2]] = n;
  }
  const requests = values.search_requests ?? 0;
  return {
    error_rate: requests ? (values.search_errors ?? 0) / requests : null,
    degraded_rate: requests ? (values.search_degraded ?? 0) / requests : null,
    reported_nano_usd: Object.fromEntries(
      Object.entries(values).filter(
        ([k]) => !k.includes(":") && k.endsWith("_nano_usd"),
      ),
    ),
    latency_upper_ms: Object.fromEntries(
      Object.entries(stages).map(([stage, counts]) => {
        const n = Object.values(counts).reduce((a, b) => a + b, 0);
        function percentile(p: number) {
          let target = Math.ceil(p * n);
          for (const b of buckets)
            if ((target -= counts[b] ?? 0) <= 0) return b;
          return null;
        }
        return [
          stage,
          {
            n,
            p50: percentile(0.5),
            p95: percentile(0.95),
            p99: percentile(0.99),
            overflow: counts.overflow ?? 0,
          },
        ];
      }),
    ),
  };
}

function ratio(n: number, d: number) {
  return d ? (n ?? 0) / d : null;
}
function subset(v: Counts, prefix: string) {
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, n]) => [k.slice(prefix.length), n]),
  );
}
export function distribution(v: Counts, full = true) {
  if (!v.count) return null;
  function percentile(p: number) {
    let rank = Math.ceil(v.count * p);
    for (const bound of bounds) if ((rank -= v[bound] ?? 0) <= 0) return bound;
    return null;
  }
  return {
    count: v.count,
    sum: v.sum,
    average: v.sum / v.count,
    min: v.min,
    max: v.max,
    p50: percentile(0.5),
    p90: percentile(0.9),
    p95: percentile(0.95),
    p99: percentile(0.99),
    overflow: v.overflow ?? 0,
    histogram: full
      ? Object.fromEntries(bounds.map((b) => [b, v[b] ?? 0]))
      : undefined,
  };
}
function cost(v: Counts) {
  function usd(key: string) {
    return v[key] == null ? null : v[key] / 1e9;
  }
  function source(name: string) {
    const key = name + "_nano_usd";
    const total = usd(key);
    const samples = v[key + "_samples"] ?? 0;
    const per =
      total != null && samples === v.attempts ? ratio(total, v.requests) : null;
    return {
      usd: total,
      samples,
      failed_attempt_usd: usd("failed_" + key),
      failed_samples: v["failed_" + key + "_samples"] ?? 0,
      per_request_usd: per,
      per_success_usd: per != null ? ratio(total!, v.success) : null,
      per_1000_usd: per != null ? per * 1000 : null,
    };
  }
  return { reported: source("reported"), estimated: source("estimated") };
}
function stage(group: string, v: Counts, full: boolean) {
  const vector = group.startsWith("vectorize_");
  const embedding = group.startsWith("embedding_");
  const search = group.startsWith("search");
  const rerank = group === "rerank";
  const inference = rerank || embedding || group.startsWith("by_");
  const counters: Counts = {};
  for (const k of Object.keys(v))
    if (!k.includes(":") && !k.includes("nano_usd") && !k.includes("tokens"))
      counters[k] = v[k];
  if (!group.startsWith("stage_") || v.requests) {
    for (const key of [
      "requests",
      "success",
      "failure",
      ...(inference
        ? [
            "attempts",
            "attempt_success",
            "attempt_failure",
            "retries",
            "retry_success",
          ]
        : []),
      ...(rerank
        ? [
            "eligible_requests",
            "fallback",
            "skipped",
            "applied",
            "top1_changed",
          ]
        : []),
      ...(search ? ["degraded", "empty"] : []),
    ])
      counters[key] ??= 0;
    if (vector) counters.attempts = v.requests;
    if (group.endsWith("_verify"))
      counters.verification_failures = v.failure ?? 0;
    counters.timeouts = v["error:timeout"] ?? 0;
  }
  const usage: Record<string, number | null> = {};
  if (inference)
    for (const k of [
      "input_tokens",
      "output_tokens",
      "total_tokens",
      "reasoning_tokens",
    ]) {
      usage[k] = v[k] ?? null;
      usage[k + "_samples"] = v[k + "_samples"] ?? 0;
    }
  const path = (k: string) => distribution(subset(v, k + ":"), full);
  return {
    counters,
    success_rate: ratio(v.success, v.requests),
    error_rate: ratio(v.failure, v.requests),
    ...(inference
      ? {
          attempt_error_rate: ratio(v.attempt_failure, v.attempts),
          usage,
          cost: cost(v),
        }
      : {}),
    ...(rerank
      ? {
          fallback_rate: ratio(v.fallback, v.requests),
          applied_rate: ratio(v.applied, v.requests),
          top1_changed_rate: ratio(v.top1_changed, v.applied),
          retry_latency: null,
        }
      : {}),
    ...(search
      ? {
          degradation_rate: ratio(v.degraded, v.success),
          empty_result_rate: ratio(v.empty, v.success),
          degradation_reasons: subset(v, "degradation:"),
        }
      : {}),
    errors: subset(v, "error:"),
    attempt_errors: inference ? subset(v, "attempt_error:") : undefined,
    latency: path("ms"),
    latencies: full
      ? Object.fromEntries(
          [
            "attempt_ms",
            "api_ms",
            "parse_ms",
            "success_ms",
            "failure_ms",
            "timeout_ms",
            "visibility_ms",
          ]
            .filter((k) => v[k + ":count"])
            .map((k) => [k, path(k)]),
        )
      : undefined,
    completeness: "partial",
  };
}
export const summaryGroups = new Set([
  "search",
  "rerank",
  "embedding_search",
  "embedding_index",
  "vectorize_document_query",
  "vectorize_visual_query",
  "stage_lexical",
]);
export function details(
  values: Counts,
  full = false,
  service?: string,
  costOnly = false,
) {
  const groups: Record<string, Counts> = Object.create(null);
  for (const [k, n] of Object.entries(values)) {
    if (!k.startsWith("r:")) continue;
    const [, group, ...rest] = k.split(":");
    if (service && service !== "search" && !group.startsWith(service + "_"))
      continue;
    if (!full && !summaryGroups.has(group)) continue;
    (groups[group] ??= {})[rest.join(":")] = n;
  }
  const at = (key: string) =>
    values[key] != null ? new Date(values[key]).toISOString() : null;
  const telemetry = {
    schema_version: 2,
    aggregation_runs: values.insights_aggregation_runs ?? null,
    rollup_rows_written: values.insights_rollup_rows_written ?? null,
    watermark: at("t:floor:max"),
    observed_from: at("t:observed:min"),
    observed_to: at("t:observed:max"),
    updated_at: at("t:updated:max"),
    sample_count: values.insights_telemetry_events ?? null,
    completeness: values.insights_telemetry_events ? "partial" : "unavailable",
    estimated: false,
    sampling: "none",
    aggregation_lag_ms: values["t:lag:max"] ?? null,
    missing_metrics: [
      "worker_cpu",
      "telemetry_dropped",
      "aggregation_failures",
    ],
    dropped: null,
    aggregation_failures: null,
  };
  const stages: Record<string, unknown> = {},
    breakdown: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(groups)) {
    if (key === "search") continue;
    if (costOnly && !/^(rerank|by_|embedding_)/.test(key)) continue;
    const target = /^(by_|search_)/.test(key) ? breakdown : stages;
    target[key.replace(/^stage_/, "")] = costOnly
      ? cost(v)
      : stage(key, v, full);
  }
  if (costOnly) return { telemetry, stages, breakdown };
  const cache = groups.embedding_search ?? {};
  const lookup = cache.cache_lookups;
  const latencyFor = (key: string) =>
    distribution(subset(cache, key + ":"), full);
  return {
    telemetry,
    percentiles: "bucket_upper_ms",
    search: groups.search ? stage("search", groups.search, full) : null,
    stages,
    breakdown,
    embedding_cache: {
      status: lookup
        ? cache.cache_disabled
          ? "mixed"
          : "enabled"
        : cache.cache_disabled
          ? "disabled"
          : cache.cache_bypassed
            ? "bypassed"
            : "unavailable",
      lookups: lookup ?? null,
      hits: lookup ? (cache.cache_hits ?? 0) : null,
      misses: lookup ? (cache.cache_misses ?? 0) : null,
      errors: lookup ? (cache.cache_errors ?? 0) : null,
      hit_rate: ratio(cache.cache_hits, lookup),
      lookup_latency: latencyFor("lookup_ms"),
      hit_latency: latencyFor("hit_ms"),
      miss_latency: latencyFor("miss_ms"),
    },
  };
}
