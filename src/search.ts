import { vectorIndex } from "./vector-metrics.ts";
import {
  attempt,
  clock,
  finishAttempt,
  mark,
  outcome,
  observed,
  classify,
  duration,
} from "./observe.ts";
import { latency } from "./retrieval-metrics.ts";
import { count } from "./meter.ts";
import { conditions, document, read, snapshot, summary } from "./cards.ts";
import { Fault, all, check, now, sql, sha, id, type Context } from "./core.ts";
import { storedSubjects, subject, type Inputs } from "./schema.ts";
import { version, requestEmbedding } from "./embedding.ts";
export {
  probeSignature,
  probeProvider,
  providerReady,
  version,
} from "./embedding.ts";
import { visualVersion, imagePart, liveImage } from "./visual.ts";
import { defaults, rerank } from "./rerank.ts";
export async function indexCard(c: Context, key: string, revision: number) {
  const row = await snapshot(c, key);
  const vector = key + ":" + revision;
  const index = vectorIndex(c.env, c.env.INDEX, "document");
  if (row.revision !== revision) {
    // An edit can supersede an accepted mutation between delayed probes.
    count(c.env, "vectorize_deletes");
    await index.deleteByIds([vector]);
    return;
  }
  if (row.embedding_revision && row.embedding_revision !== revision) {
    count(c.env, "vectorize_deletes");
    await index.deleteByIds([key + ":" + row.embedding_revision]);
  }
  if (row.is_deleted) {
    count(c.env, "vectorize_deletes");
    await index.deleteByIds([vector]);
    await sql(
      c,
      "UPDATE cards SET embedding_status='ready',embedding_revision=NULL,embedding_version=NULL WHERE id=? AND revision=?",
      key,
      revision,
    ).run();
    return;
  }
  const signature = version(c);
  let submittedAt = row.vector_submitted_at;
  const submitted =
    row.vector_submitted_at && row.embedding_version === signature;
  if (!submitted) {
    const claim = await sql(
      c,
      "UPDATE cards SET embedding_status='processing',embedding_revision=NULL,embedding_version=NULL,embedding_generated_at=NULL,vector_submitted_at=NULL,vector_visible_at=NULL WHERE id=? AND revision=?",
      key,
      revision,
    ).run();
    if (!claim.meta.changes) return;
    const { values, truncated } = await requestEmbedding(
      c.env,
      document(row, row.attachments),
      undefined,
      "index",
    );
    const generated = now();
    count(c.env, "vectorize_upserts");
    count(c.env, "vectorize_upsert_dimensions", values.length);
    await index.upsert([
      { id: vector, values, metadata: { subject: row.subject, revision } },
    ]);
    submittedAt = now();
    const saved = await sql(
      c,
      "UPDATE cards SET embedding_generated_at=?,vector_submitted_at=?,embedding_version=?,truncated=? WHERE id=? AND revision=?",
      generated,
      submittedAt,
      signature,
      +truncated,
      key,
      revision,
    ).run();
    if (!saved.meta.changes) {
      count(c.env, "vectorize_deletes");
      await index.deleteByIds([vector]);
      return;
    }
  }
  // Require the same subject-filtered query path as public search.
  return observed(c.env, "vectorize_document_verify", async () => {
    count(c.env, "vectorize_gets");
    const [stored] = await index.getByIds([vector]);
    if (stored) {
      count(c.env, "vectorize_verify_queries");
      count(c.env, "vectorize_query_dimensions", stored.values.length);
      const result = await index.query(stored.values, {
        topK: 50,
        returnMetadata: "none",
        filter: { subject: row.subject },
      });
      if (result.matches.some((m) => m.id === vector)) {
        if (submittedAt && Number.isFinite(Date.parse(submittedAt)))
          duration(
            c.env,
            "vectorize_document_verify",
            Math.max(0, Date.now() - Date.parse(submittedAt)),
            "visibility_ms",
          );
        const saved = await sql(
          c,
          "UPDATE cards SET embedding_status='ready',embedding_revision=?,vector_visible_at=? WHERE id=? AND revision=? AND embedding_version=?",
          revision,
          now(),
          key,
          revision,
          signature,
        ).run();
        if (
          !saved.meta.changes &&
          (await snapshot(c, key)).revision !== revision
        ) {
          count(c.env, "vectorize_deletes");
          await index.deleteByIds([vector]);
        }
        return;
      }
    }
    check(false, "VECTOR_PENDING", 503);
  });
}
type Hit = { id: string; subject: string; revision: number; rank: number };
type Scores = { score: number; sources: Record<string, number>; row: Hit };
export async function searchCards(c: Context, x: Inputs["search_cards"]) {
  const start = clock();
  const groups = ["search", "search_" + x.depth, "search_mode_" + x.mode];
  const times: Times = {};
  count(c.env, "search_requests");
  try {
    const result = await performSearch(c, x, times);
    for (const group of groups) {
      outcome(c.env, group, start);
      if (result.degraded) mark(c.env, group, "degraded");
      if (!result.items.length) mark(c.env, group, "empty");
    }
    count(c.env, "search_degraded", +result.degraded);
    for (const [stage, ms] of Object.entries(result.timings_ms))
      latency(c.env, stage, ms);
    return result;
  } catch (err) {
    for (const group of groups) outcome(c.env, group, start, classify(err));
    count(c.env, "search_errors");
    throw err;
  } finally {
    for (const [key, ms] of Object.entries(times))
      if (key !== "lexical" && key !== "rerank")
        duration(c.env, "stage_" + key, ms);
    count(c.env, "search_ms", clock() - start);
    latency(c.env, x.depth, clock() - start);
  }
}
type Search = Inputs["search_cards"];
type State = {
  ranked: Scores[];
  semantic_status?: string;
  visual_status?: string;
  rerank_status: "skipped" | "fallback" | "stale" | "applied";
  rerank_error?: string;
  degraded: boolean;
  tier?: string;
  provider?: string;
};
type Times = Record<string, number>;
async function timed<T>(times: Times, key: string, task: () => Promise<T>) {
  const start = clock();
  try {
    return await task();
  } finally {
    times[key] = clock() - start;
  }
}
async function current(c: Context, x: Search, hits: Scores[]) {
  if (!hits.length) return hits;
  const { where, args } = conditions(x);
  const rows = await all<Hit>(
    sql(
      c,
      `SELECT ${summary} FROM cards c WHERE ${where} AND c.id IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM owner WHERE id=?) AND NOT EXISTS(SELECT 1 FROM card_attachments l JOIN attachments a ON l.attachment_id=a.id LEFT JOIN attachments b ON a.canonical_id=b.id WHERE l.card_id=c.id AND l.is_deleted=0 AND (a.is_deleted=1 OR a.integrity_status IN ('modified','missing') OR b.integrity_status IN ('modified','missing')))`,
      ...args,
      JSON.stringify(hits.map((h) => h.row.id)),
      c.owner,
    ),
  );
  return hits.flatMap((h) => {
    const row = rows.find(
      (r) => r.id === h.row.id && r.revision === h.row.revision,
    );
    return row ? [{ ...h, row }] : [];
  });
}
async function recall(c: Context, x: Search, times: Times) {
  const { where, args } = conditions(x),
    q = (x.query ?? "").normalize("NFKC").toLowerCase();
  const e = c.env;
  const state: State = {
    ranked: [],
    degraded: false,
    rerank_status: "skipped",
  };
  const vector = x.mode === "semantic" || x.mode === "hybrid";
  const visual = e.VISUAL_ENABLED === "true";
  let image: Awaited<ReturnType<typeof imagePart>> | undefined;
  if (x.image_attachment_id) {
    check(vector && visual, "IMAGE_SEARCH_DISABLED");
    check(
      await sql(
        c,
        `SELECT 1 FROM card_attachments l JOIN cards c ON c.id=l.card_id JOIN attachments a ON a.id=l.attachment_id WHERE l.attachment_id=? AND c.is_deleted=0 AND ${liveImage} AND EXISTS(SELECT 1 FROM owner WHERE id=?)`,
        x.image_attachment_id,
        c.owner,
      ).first(),
      "INVALID_IMAGE",
    );
    image = await imagePart(c, x.image_attachment_id);
  }
  const sources: Record<string, Hit[]> = {};
  async function lexical() {
    if (!q) return;
    const base = `FROM card_fts JOIN cards c ON c.id=card_fts.card_id WHERE ${where}`;
    const short = Array.from(q).length < 3;
    const reads: Record<string, D1PreparedStatement> = {};
    if (x.mode !== "fulltext" || short)
      reads.keyword = sql(
        c,
        `SELECT c.id,c.revision,c.subject,1.0/instr(body,?) AS rank ${base} AND instr(body,?)>0 ORDER BY rank DESC,c.id DESC LIMIT ?`,
        q,
        ...args,
        q,
        x.top_k,
      );
    if (x.mode !== "keyword" && !short)
      reads.fulltext = sql(
        c,
        `SELECT c.id,c.revision,c.subject,-bm25(card_fts) AS rank ${base} AND card_fts MATCH ? ORDER BY rank DESC,c.id DESC LIMIT ?`,
        ...args,
        '"' + q.replaceAll('"', '""') + '"',
        x.top_k,
      );
    const rows = await e.DB.batch<Hit>(Object.values(reads));
    Object.keys(reads).forEach((k, i) => (sources[k] = rows[i].results));
  }
  async function vectors() {
    if (!vector) return;
    const input = image
      ? { content: [...(q ? [{ type: "text", text: x.query }] : []), image] }
      : x.query!;
    const [embedding, status] = await Promise.all([
      timed(times, "embedding", () =>
        requestEmbedding(e, input, undefined, "search"),
      ).catch(() => null),
      sql(
        c,
        `SELECT embedding_status FROM cards c WHERE c.is_deleted=0 AND c.embedding_status!='ready' AND ${where} ORDER BY embedding_status='failed' DESC LIMIT 1`,
        ...args,
      ).first<string>("embedding_status"),
    ]);
    state.semantic_status =
      status === "failed" ? "incomplete" : status ? "indexing" : "ready";
    if (!embedding) {
      mark(e, "search", "degradation:embedding_failure");
      state.semantic_status = "unavailable";
      if (visual) state.visual_status = "unavailable";
      state.degraded = true;
      return;
    }
    async function lookup(isVisual: boolean) {
      const key = isVisual ? "visual" : "semantic";
      const binding = isVisual ? e.VISUAL_INDEX : e.INDEX;
      check(binding);
      const index = vectorIndex(e, binding, isVisual ? "visual" : "document");
      count(e, "vectorize_search_queries");
      count(e, "search_query_dimensions", embedding!.values.length);
      count(e, "vectorize_query_dimensions", embedding!.values.length);
      const { matches } = await index
        .query(embedding!.values, {
          topK: 50,
          returnMetadata: "none",
          filter: x.subject
            ? { subject: { $in: storedSubjects(x.subject) } }
            : undefined,
        })
        .catch((err) => {
          mark(e, "search", "degradation:vectorize_failure");
          throw err;
        });
      const ids = JSON.stringify(matches.map((m) => m.id));
      const rows = await all<Hit & { vector_id: string }>(
        isVisual
          ? sql(
              c,
              `SELECT c.id,c.subject,c.revision,v.id AS vector_id FROM visual_vectors v JOIN cards c ON v.card_id=c.id JOIN card_attachments l ON l.id=v.link_id AND l.card_id=c.id JOIN attachments a ON l.attachment_id=a.id WHERE ${where} AND c.is_deleted=0 AND ${liveImage} AND v.status='ready' AND v.digest=a.sha256 AND v.version=? AND v.revision=c.revision AND v.id IN (SELECT value FROM json_each(?))`,
              ...args,
              visualVersion(c),
              ids,
            )
          : sql(
              c,
              `SELECT c.id,c.subject,c.revision,c.id||':'||c.revision AS vector_id FROM cards c WHERE ${where} AND c.is_deleted=0 AND c.embedding_revision=c.revision AND c.embedding_status='ready' AND c.embedding_version=? AND c.id IN (SELECT substr(value,1,36) FROM json_each(?))`,
              ...args,
              version(c),
              ids,
            ),
      );
      const seen = new Set<string>();
      sources[key] = matches.flatMap((m) => {
        const r = rows.find((r) => r.vector_id === m.id);
        if (!r || seen.has(r.id) || !Number.isFinite(m.score)) return [];
        seen.add(r.id);
        return [{ ...r, rank: m.score }];
      });
      if (isVisual) state.visual_status = "available";
    }
    await Promise.all(
      (visual ? [false, true] : [false]).map((v) =>
        timed(times, v ? "visual" : "semantic", () => lookup(v)).catch(() => {
          mark(
            e,
            "search",
            "degradation:" + (v ? "visual" : "document") + "_retrieval_failure",
          );
          state.degraded = true;
          if (v) state.visual_status = "unavailable";
          else state.semantic_status = "unavailable";
        }),
      ),
    );
    if (
      state.degraded &&
      Object.keys(sources).some((k) => ["visual", "semantic"].includes(k))
    )
      mark(e, "search", "degradation:partial_retrieval_failure");
  }
  await Promise.all([
    vectors(),
    x.mode !== "semantic"
      ? timed(times, "lexical", () => observed(e, "stage_lexical", lexical))
      : null,
  ]);
  if (x.mode === "semantic" && state.semantic_status === "unavailable")
    await timed(times, "lexical", () => observed(e, "stage_lexical", lexical));
  const mergeStart = clock();
  const scores = new Map<string, Scores>();
  for (const name of ["keyword", "fulltext", "semantic", "visual"]) {
    sources[name]?.forEach((row, i) => {
      const h = scores.get(row.id) ?? {
        row,
        score: 0,
        sources: {} as Record<string, number>,
      };
      if (h.row.revision !== row.revision) return;
      h.sources[name] = row.rank;
      h.score =
        x.mode === "hybrid"
          ? h.score + 1 / (61 + i)
          : Math.max(...Object.values(h.sources));
      scores.set(row.id, h);
    });
  }
  const sorted = [...scores.values()]
    .filter((h) => x.min_score == null || h.score >= x.min_score)
    .sort((a, b) => b.score - a.score || b.row.id.localeCompare(a.row.id));
  times.merge = clock() - mergeStart;
  const ranked = (
    await timed(times, "validate", () => current(c, x, sorted))
  ).slice(0, x.top_k);
  state.ranked = ranked;
  const cfg = { ...defaults, ...e.RERANK };
  const head = ranked.slice(0, Math.min(5, cfg.window));
  if (x.depth === "deep" && head.length > 1 && !x.include_deleted)
    mark(e, "rerank", "eligible_requests");
  if (
    x.depth === "deep" &&
    head.length > 1 &&
    !x.include_deleted &&
    !(cfg.selective && head[0].score > head[1].score * 2)
  ) {
    mark(e, "rerank", "candidates_before", head.length);
    const a = attempt("rerank");
    a.groups.push(
      "by_model_" +
        (cfg.model === defaults.model ? "gemini_3_5_flash" : "other"),
      "by_requested_" +
        (cfg.tier === "priority"
          ? "priority"
          : cfg.tier === "default"
            ? "default"
            : "other"),
      "by_mode_" + x.mode,
    );
    const started = clock();
    let result: Awaited<ReturnType<typeof rerank>> | undefined;
    try {
      result = await timed(times, "rerank", async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            rerank(
              c,
              x,
              head.map((h) => h.row),
              a,
              image,
            ),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error("timeout")), cfg.timeout);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      });
    } catch (err) {
      const reason = finishAttempt(e, a, err) ?? "unknown";
      const invalid = [
        "schema_error",
        "empty_output",
        "invalid_ranking",
        "invalid_json",
        "output_truncated",
      ].includes(reason);
      mark(
        e,
        "search",
        "degradation:" +
          (reason === "timeout"
            ? "rerank_timeout"
            : invalid
              ? "rerank_invalid_output"
              : "rerank_api_failure"),
      );
      state.rerank_error =
        err instanceof Fault
          ? err.message
          : err instanceof Error &&
              (err.name === "TimeoutError" || err.message === "timeout")
            ? "TIMEOUT"
            : "INVALID_OR_UNAVAILABLE";
      if (state.rerank_error === "TIMEOUT") count(e, "rerank_timeouts");
      count(e, "rerank_errors");
    }
    finishAttempt(e, a);
    if (a.usage?.reported_nano_usd != null)
      count(e, "rerank_nano_usd", a.usage.reported_nano_usd);
    for (const group of a.groups) outcome(e, group, started, a.reason);
    const valid = await timed(times, "revalidate", () => current(c, x, ranked));
    if (result && valid.length === ranked.length) {
      state.ranked = [
        ...result.order.map((i) => valid[i]),
        ...valid.slice(head.length),
      ];
      mark(e, "rerank", "applied");
      mark(e, "rerank", "top1_changed", +(result.order[0] !== 0));
      state.rerank_status = "applied";
      state.tier = result.tier;
      state.provider = result.provider;
    } else {
      state.ranked = valid;
      state.degraded = true;
      state.rerank_status = result ? "stale" : "fallback";
      if (result) {
        mark(e, "rerank", "stale");
        mark(e, "search", "degradation:stale");
      } else mark(e, "rerank", "fallback");
      count(e, "rerank_fallbacks");
    }
    mark(
      e,
      "rerank",
      "candidates_after",
      state.ranked.slice(0, head.length).length,
    );
  } else mark(e, "rerank", "skipped");
  return state;
}
async function performSearch(c: Context, x: Search, times: Times) {
  const validation = clock();
  check(x.query || x.image_attachment_id);

  const fingerprint = await sha(
    JSON.stringify([
      c.owner,
      c.actor,
      { ...x, cursor: undefined, limit: undefined },
    ]),
  );
  const parts = x.cursor?.split(".") ?? ["0"];
  let token = parts.length === 2 ? parts[0] : undefined;
  const offset = Number(parts.at(-1));
  check(
    parts.length <= 2 &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < 100000 &&
      (parts.length === 1 || token),
  );
  times.validation = clock() - validation;
  let state: State;
  if (token) {
    const cached = await sql(
      c,
      "SELECT payload FROM search_pages WHERE id=? AND fingerprint=? AND expires_at>?",
      token,
      fingerprint,
      now(),
    ).first<string>("payload");
    check(cached, "INVALID_SEARCH_CURSOR", 409);
    state = JSON.parse(cached);
    mark(c.env, "search", "cursor_pages");
    if (state.degraded) mark(c.env, "search", "degradation:cached_page");
  } else state = await recall(c, x, times);
  const preparation = clock();
  const { ranked, ...info } = state;
  let end = offset;
  const page: Scores[] = [];
  const valid = token ? await current(c, x, ranked.slice(offset)) : ranked;
  while (end < ranked.length && page.length < x.limit) {
    const h = ranked[end++];
    const hit = valid.find((r) => r.row.id === h.row.id);
    if (hit) page.push(hit);
  }
  if (!token && end < ranked.length) {
    token = id();
    const minimal = ranked.map(({ row, ...h }) => ({
      ...h,
      row: { id: row.id, revision: row.revision },
    }));
    await sql(
      c,
      "INSERT INTO search_pages VALUES(?,?,?,?)",
      token,
      fingerprint,
      JSON.stringify({ ...info, ranked: minimal }),
      now(600),
    ).run();
  }
  const full =
    x.full && page.length
      ? await read(
          c,
          page.map((h) => h.row.id),
          x.include_deleted,
          "search",
          new Map(page.map(({ row }) => [row.id, row.revision])),
        )
      : [];
  const items = page.flatMap(({ row, sources, score }) => {
    const card = x.full
      ? full.find((a) => a.id === row.id && a.revision === row.revision)
      : { ...row, subject: subject(row.subject) };
    return card ? [{ card, sources, score }] : [];
  });
  times.response = clock() - preparation;
  return {
    ...info,
    items,
    depth: x.depth,
    timings_ms: Object.fromEntries(
      Object.entries(times)
        .filter(([key]) => !["response", "validation", "merge"].includes(key))
        .map(([key, ms]) => [key, Math.round(ms)]),
    ),
    cursor: end < ranked.length ? token + "." + end : null,
  };
}
