import { z } from "zod";
import { bytes, Fault, type Env } from "./core.ts";
import { count } from "./meter.ts";

export const bounds = [
  10, 25, 50, 100, 200, 300, 500, 750, 1000, 1250, 1500, 1750, 2000, 2250, 2500,
  3000, 4000, 5000, 7500, 10000, 15000, 30000,
];
export const clock = () => performance.now();
export function mark(e: Env, group: string, key: string, n = 1) {
  count(e, "r:" + group + ":" + key, n);
}
export function duration(e: Env, group: string, ms: number, path = "ms") {
  if (!e.meter) return;
  const prefix = "r:" + group + ":" + path + ":";
  const v = e.meter.counts;
  count(e, prefix + "sum", ms);
  count(e, prefix + "count");
  count(e, prefix + (bounds.find((b) => ms <= b) ?? "overflow"));
  v[prefix + "min"] = Math.min(v[prefix + "min"] ?? ms, ms);
  v[prefix + "max"] = Math.max(v[prefix + "max"] ?? ms, ms);
}
export function classify(
  error: unknown,
  status?: number,
  code?: unknown,
  finish?: unknown,
): string {
  const message = error instanceof Error ? error.message : "";
  const key = typeof code === "string" ? code.toLowerCase() : "";
  const numeric = typeof code === "number" ? code : Number(key);
  const http = numeric >= 400 && numeric < 600 ? numeric : status;
  if (message === "VECTOR_PENDING") return "not_visible";
  if (message === "STALE_CANDIDATE") return "stale_candidate";
  if (message === "EMBEDDING_CHECK_REQUIRED") return "provider_unavailable";
  if (
    (error instanceof Error && error.name === "TimeoutError") ||
    message === "timeout" ||
    http === 408 ||
    http === 504 ||
    key === "timeout"
  )
    return "timeout";
  if (
    (error instanceof Error && error.name === "AbortError") ||
    key === "cancelled"
  )
    return "cancelled";
  if (
    ["context_length_exceeded", "context_overflow", "input_too_long"].includes(
      key,
    ) ||
    http === 413
  )
    return "context_overflow";
  if (
    ["length", "max_tokens", "MAX_TOKENS"].includes(
      typeof finish === "string" ? finish : "",
    ) ||
    key === "output_truncated"
  )
    return "output_truncated";
  if (
    http === 402 ||
    ["quota_exceeded", "insufficient_quota", "insufficient_credits"].includes(
      key,
    )
  )
    return "quota_exceeded";
  if (http === 429 || key === "rate_limit_exceeded") return "rate_limit";
  if (http === 401 || http === 403 || key === "invalid_api_key")
    return "authentication_error";
  if (
    http === 503 ||
    ["provider_unavailable", "no_available_provider"].includes(key)
  )
    return "provider_unavailable";
  if (http && http >= 500 && http < 600) return "api_5xx";
  if (http && http >= 400 && http < 500) return "api_4xx";
  if (error instanceof SyntaxError) return "invalid_json";
  if (
    error instanceof z.ZodError ||
    ["INVALID_BATCH", "ROUTING_MISMATCH", "SCHEMA_ERROR"].includes(message)
  )
    return "schema_error";
  if (["EMPTY_OUTPUT", "EMPTY_VECTOR"].includes(message)) return "empty_output";
  if (message === "INVALID_ORDER") return "invalid_ranking";
  if (
    error instanceof TypeError ||
    (error instanceof Error && error.name === "NetworkError")
  )
    return "network_error";
  return "unknown";
}
export function outcome(
  e: Env,
  group: string,
  start: number,
  reason?: string,
  attempt = false,
) {
  const ms = clock() - start;
  mark(e, group, attempt ? "attempts" : "requests");
  const prefix = attempt ? "attempt_" : "";
  mark(e, group, prefix + (reason ? "failure" : "success"));
  if (reason) mark(e, group, prefix + "error:" + reason);
  duration(e, group, ms, prefix + "ms");
  if (!attempt && group === "rerank") {
    duration(e, group, ms, reason ? "failure_ms" : "success_ms");
    if (reason === "timeout") duration(e, group, ms, "timeout_ms");
  }
}
export async function observed<T>(
  e: Env,
  group: string,
  task: () => Promise<T>,
) {
  const start = clock();
  try {
    const result = await task();
    outcome(e, group, start);
    return result;
  } catch (err) {
    outcome(e, group, start, classify(err));
    throw err;
  }
}
const reasons = new WeakMap<Error, string>();
export function reasonFor(err: unknown) {
  return err instanceof Error
    ? (reasons.get(err) ?? classify(err))
    : classify(err);
}
function label(v: unknown, known: string[]) {
  return v == null
    ? "unknown"
    : typeof v === "string" && known.includes(v)
      ? v.toLowerCase().replace(/[^a-z0-9]/g, "_")
      : "other";
}
// A deadline may win the race even when a fetch implementation ignores abort.
export type Attempt = {
  start?: number;
  received?: number;
  parse?: number;
  done?: boolean;
  reason?: string;
  groups: string[];
  usage?: Record<string, number>;
  status?: number;
};
export function attempt(group: string): Attempt {
  return { groups: [group] };
}
export async function responseData(a: Attempt, res: Response, limit: number) {
  const rerank = a.groups[0] === "rerank";
  a.status = res.status;
  let data;
  try {
    const raw = res.body
      ? new TextDecoder().decode(await bytes(res.body, res.ok ? limit : 8192))
      : "";
    a.received = clock();
    a.parse = a.received;
    if (!raw.trim()) throw new Fault("EMPTY_OUTPUT");
    data = JSON.parse(raw);
  } catch (err) {
    if (res.ok) throw err;
  }
  if (!data || typeof data !== "object") data = {};
  const choice = data.choices?.[0];
  const upstream = data.error ?? choice?.error;
  const finish = choice?.finish_reason ?? choice?.native_finish_reason;
  const u = data.usage;
  const usage: Record<string, number> = {};
  for (const [key, value] of Object.entries({
    input_tokens: u?.prompt_tokens ?? u?.input_tokens,
    output_tokens: u?.completion_tokens ?? u?.output_tokens,
    total_tokens: u?.total_tokens,
    reasoning_tokens: u?.completion_tokens_details?.reasoning_tokens,
  })) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      usage[key] = value;
  }
  if (
    Number.isFinite(u?.cost) &&
    u.cost >= 0 &&
    Number.isSafeInteger(Math.round(u.cost * 1e9))
  )
    usage.reported_nano_usd = Math.round(u.cost * 1e9);
  if (rerank) {
    a.groups.push(
      "by_provider_" + label(data.provider, ["Google", "Google AI Studio"]),
      "by_actual_" + label(data.service_tier, ["priority", "default", "flex"]),
    );
    if (
      data.model === "google/gemini-3.5-flash" &&
      ["priority", "default"].includes(data.service_tier) &&
      usage.input_tokens != null &&
      usage.output_tokens != null
    )
      usage.estimated_nano_usd = Math.round(
        (usage.input_tokens * 1500 + usage.output_tokens * 9000) *
          (data.service_tier === "priority" ? 1.8 : 1),
      );
  } else if (usage.input_tokens != null)
    usage.estimated_nano_usd = usage.input_tokens * 200;
  a.usage = usage;
  if (!res.ok || upstream || (rerank && finish !== "stop")) {
    a.reason = classify(
      null,
      res.status,
      upstream?.code ?? upstream?.type,
      finish,
    );
    if (
      upstream?.type &&
      ["unknown", "api_4xx", "api_5xx", "rate_limit"].includes(a.reason)
    ) {
      const specific = classify(null, undefined, upstream.type);
      if (specific !== "unknown") a.reason = specific;
    }
    if (
      a.reason === "api_4xx" &&
      typeof upstream?.message === "string" &&
      /maximum context length|context length exceeded/i.test(
        upstream.message.slice(0, 256),
      )
    )
      a.reason = "context_overflow";
    if (a.reason === "unknown" && !upstream)
      a.reason = choice ? "schema_error" : "empty_output";
    if (!res.ok || upstream)
      throw new Fault(
        rerank
          ? res.status === 429
            ? "RATE_LIMIT"
            : "RERANK_HTTP"
          : "EMBEDDING_UNAVAILABLE",
        rerank ? 400 : 503,
      );
  }
  return data;
}
export function finishAttempt(e: Env, a: Attempt, err?: unknown) {
  if (a.done) return a.reason;
  a.done = true;
  if (err !== undefined) a.reason ??= classify(err, a.status);
  const reason = a.reason;
  if (reason && err instanceof Error) reasons.set(err, reason);
  if (a.start === undefined) return reason;
  if (
    a.groups[0] === "rerank" &&
    !a.groups.some((k) => k.startsWith("by_actual_"))
  )
    a.groups.push("by_actual_unknown", "by_provider_unknown");
  for (const group of a.groups) {
    outcome(e, group, a.start, reason, true);
    if (group === a.groups[0])
      duration(e, group, (a.received ?? clock()) - a.start, "api_ms");
    if (group === a.groups[0] && a.parse !== undefined)
      duration(e, group, clock() - a.parse, "parse_ms");
    for (const [key, value] of Object.entries(a.usage ?? {})) {
      mark(e, group, key, value);
      mark(e, group, key + "_samples");
      if (reason && key.endsWith("nano_usd")) {
        mark(e, group, "failed_" + key, value);
        mark(e, group, "failed_" + key + "_samples");
      }
    }
  }
  return reason;
}
