import type { Counts } from "./meter.ts";

// USD per million units, before account allowances and rounding.
export const pricingVersion = "2026-12-28.standard.v3";
const rates: Counts = {
  d1_gb_months: 750000,
  r2_gb_months: 15000,
  r2_new_gb_months: 18500,
  vectorize_scalar_months: 0.0005 + 0.01,
  workers_requests: 0.3,
  d1_rows_read: 0.001,
  d1_rows_written: 1,
  queues_sends: 0.4,
  queues_deliveries: 0.4,
  queues_acks: 0.4,
  r2_list: 4.5,
  r2_put: 4.5,
  r2_head: 0.36,
  r2_get: 0.36,
  vectorize_query_dimensions: 0.01,
  embedding_index_tokens: 0.2,
  embedding_search_tokens: 0.2,
  embedding_probe_tokens: 0.2,
  insights_rows_read: 0.001,
  insights_rows_written: 1,
  insights_updates: 1,
  insights_rollup_reads: 0.001,
  insights_queue_events: 1.2,
  insights_queue_batches: 0.3,
};
export function estimate(usage: Counts, service?: string) {
  const usd: Counts = {};
  for (const [key, rate] of Object.entries(rates)) {
    const name = key.split("_")[0];
    if ((!service || name === service) && Object.hasOwn(usage, key))
      usd[name] = (usd[name] ?? 0) + (usage[key] * rate) / 1e6;
  }
  // The receipt is a separate inference charge. Search is attribution only.
  if (usage.rerank_nano_usd != null && !service)
    usd.rerank = usage.rerank_nano_usd / 1e9;
  const direct: Counts = {};
  if (usage.rerank_nano_usd != null)
    direct.rerank = usage.rerank_nano_usd / 1e9;
  if (usage.embedding_search_tokens != null)
    direct.embedding =
      (usage.embedding_search_tokens * rates.embedding_search_tokens) / 1e6;
  if (usage.search_query_dimensions != null)
    direct.vectorize =
      (usage.search_query_dimensions * rates.vectorize_query_dimensions) / 1e6;
  const search = Object.entries(direct)
    .filter(([k]) => !service || service === "search" || service === k)
    .map(([, v]) => v);
  const searchCost = search.length ? search.reduce((a, b) => a + b) : null;
  if (service === "search" && searchCost !== null) usd.search = searchCost;
  const total = Object.keys(usd).length
    ? Object.values(usd).reduce((a, b) => a + b)
    : null;
  const calls = ["index", "search", "probe"].reduce(
    (n, p) => n + (usage["embedding_" + p + "_calls"] ?? 0),
    0,
  );
  return {
    telemetry_infrastructure_usd:
      !service || service === "insights"
        ? usage.insights_queue_events == null
          ? null
          : (usage.insights_queue_events * 1.2) / 1e6
        : undefined,
    insights_aggregation_usd:
      !service || service === "insights"
        ? usage.insights_aggregation_runs == null
          ? null
          : (usage.insights_aggregation_runs +
              (usage.insights_queue_batches ?? 0) * 0.3 +
              (usage.insights_rollup_reads ?? 0) * 0.001) /
            1e6
        : undefined,
    theoretical_usd: usd,
    known_subtotal_usd: total,
    estimated_incremental_usd: null,
    incremental_scenario_usd:
      total === null
        ? null
        : { all_known_units_included: 0, no_allowances: total },
    actual_bill_usd: null,
    per_created_card_usd:
      total !== null && usage.created ? total / usage.created : null,
    per_search_usd:
      searchCost !== null && usage.search_requests
        ? searchCost / usage.search_requests
        : null,
    per_embedding_usd:
      calls &&
      usd.embedding != null &&
      !Object.keys(usage).some(
        (k) =>
          k.endsWith("_unknown_tokens") ||
          (k.endsWith("_failures") && k.startsWith("embedding_")),
      )
        ? usd.embedding / calls
        : null,
  };
}

// A sampled day contributes one calendar-day share of a GB-month.
// R2 transition depends on subscription date until 2027-03-15.
export function storage(
  day: string,
  snapshot: Counts | undefined,
  r2?: { bytes: number },
) {
  const fraction =
    1 /
    new Date(
      Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0),
    ).getUTCDate();
  const units: Counts = {};
  if (snapshot?.d1_bytes != null)
    units.d1_gb_months = (snapshot.d1_bytes / 1e9) * fraction;
  if (snapshot?.vectorize_scalars != null)
    units.vectorize_scalar_months = snapshot.vectorize_scalars * fraction;
  if (r2 && day < "2027-01-01")
    units.r2_gb_months = (r2.bytes / 1e9) * fraction;
  if (r2 && day >= "2027-03-15")
    units.r2_new_gb_months = (r2.bytes / 1e9) * fraction;
  return units;
}
