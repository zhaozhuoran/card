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
      Object.entries(values).filter(([k]) => k.endsWith("_nano_usd")),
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
