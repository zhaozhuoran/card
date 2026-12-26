import { count } from "./meter.ts";
import { embeddingModel, embeddingDimensions } from "./embedding-config.ts";
import { z } from "zod";
import { conditions, document, read, snapshot, summary } from "./cards.ts";
import { all, bytes, check, now, sql, type Context, type Env } from "./core.ts";
import { storedSubjects, subject, type Inputs } from "./schema.ts";
export function version(c: Context) {
  const e = c.env;
  return JSON.stringify([
    e.INDEX_VERSION,
    e.EMBEDDING_MODEL,
    e.EMBEDDING_DIMENSIONS,
    e.EMBEDDING_MAX_BYTES,
  ]);
}
// The proxy routes by the qualified name but returns the native Google ID.
const nativeModel = "gemini-embedding-2";
const responseModels = [embeddingModel, nativeModel] as const;
export function probeSignature(e: Env) {
  return JSON.stringify([
    e.EMBEDDING_BASE_URL,
    e.EMBEDDING_MODEL,
    e.EMBEDDING_DIMENSIONS,
    e.INDEX_VERSION,
    responseModels,
  ]);
}
function probe(e: Env) {
  return e.DB.prepare(
    "SELECT status,checked_at,diagnostic FROM embedding_probe WHERE signature=?",
  )
    .bind(probeSignature(e))
    .first<{ status: string; checked_at: number; diagnostic: string | null }>();
}
export async function providerReady(e: Env) {
  return (await probe(e))?.status === "ready";
}
export async function probeProvider(e: Env) {
  const last = await probe(e);
  if (
    last &&
    (last.status === "ready" ||
      (last.diagnostic && Date.now() - last.checked_at < 3600000))
  )
    return;
  let status = "ready";
  const report = { diagnostic: "transport" };
  try {
    await requestEmbedding(e, "Knowledge Card dimension check", report);
  } catch (err) {
    status = err instanceof z.ZodError ? "invalid" : "unavailable";
  }
  await e.DB.prepare(
    "INSERT INTO embedding_probe(signature,status,checked_at,diagnostic) VALUES(?,?,?,?) ON CONFLICT(signature) DO UPDATE SET status=excluded.status,checked_at=excluded.checked_at,diagnostic=excluded.diagnostic",
  )
    .bind(probeSignature(e), status, Date.now(), report.diagnostic)
    .run();
}

async function requestEmbedding(
  e: Env,
  input: string,
  report?: { diagnostic: string },
  purpose: "probe" | "index" | "search" = "probe",
) {
  const max = Number(e.EMBEDDING_MAX_BYTES);
  const url = new URL(e.EMBEDDING_BASE_URL.replace(/\/$/, "") + "/embeddings");
  check(
    url.protocol === "https:" &&
      e.EMBEDDING_MODEL === embeddingModel &&
      e.EMBEDDING_DIMENSIONS === String(embeddingDimensions) &&
      Number.isSafeInteger(max) &&
      max >= 4,
    "EMBEDDING_CONFIG",
    500,
  );
  if (!report) check(await providerReady(e), "EMBEDDING_CHECK_REQUIRED", 503);
  const data = new TextEncoder().encode(input);
  const clipped = new TextDecoder()
    .decode(data.slice(0, max))
    .replace(/\uFFFD$/, "");
  const prefix = "embedding_" + purpose + "_";
  count(e, prefix + "calls");
  count(e, prefix + "retries", +(purpose === "index" && !!e.meter?.retry));
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + e.EMBEDDING_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: e.EMBEDDING_MODEL,
        input: clipped,
        dimensions: embeddingDimensions,
        encoding_format: "float",
      }),
    });
    if (report) report.diagnostic = "http_" + res.status;
    check(res.ok, "EMBEDDING_UNAVAILABLE", 503);
    const payload = JSON.parse(
      new TextDecoder().decode(await bytes(res.body, 256000)),
    );
    if (report) {
      // Only fixed labels and numeric metadata may cross the provider boundary.
      const vector = payload?.data?.[0]?.embedding;
      const model = payload?.model;
      const label =
        model === embeddingModel
          ? "exact"
          : model === undefined
            ? "unspecified"
            : model === nativeModel
              ? "native"
              : "other";
      const code = payload?.error?.code;
      report.diagnostic = payload?.error
        ? "provider_error_" + (Number.isInteger(code) ? code : "unknown")
        : label + "_" + (Array.isArray(vector) ? vector.length : "no_array");
    }
    const result = z
      .object({
        model: z.enum(responseModels).optional(),
        data: z
          .array(
            z.object({
              embedding: z.array(z.number()).length(embeddingDimensions),
            }),
          )
          .length(1),
      })
      .parse(payload);
    const tokens =
      payload?.usage?.prompt_tokens ?? payload?.usage?.input_tokens;
    if (Number.isSafeInteger(tokens) && tokens >= 0)
      count(e, prefix + "tokens", tokens);
    else count(e, prefix + "unknown_tokens");
    count(e, prefix + "success");
    count(e, prefix + "vectors", result.data.length);
    return { values: result.data[0].embedding, truncated: data.length > max };
  } catch (err) {
    count(e, prefix + "failures");
    throw err;
  }
}
export async function indexCard(c: Context, key: string, revision: number) {
  const row = await snapshot(c, key);
  const vector = key + ":" + revision;
  const index = c.env.INDEX;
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
    const saved = await sql(
      c,
      "UPDATE cards SET embedding_generated_at=?,vector_submitted_at=?,embedding_version=?,truncated=? WHERE id=? AND revision=?",
      generated,
      now(),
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
}
type Hit = { id: string; subject: string; revision: number; rank: number };
type Scores = { score: number; sources: Record<string, number>; row: Hit };
export async function searchCards(c: Context, x: Inputs["search_cards"]) {
  const start = Date.now();
  count(c.env, "search_requests");
  try {
    const result = await performSearch(c, x);
    count(c.env, "search_degraded", +result.degraded);
    return result;
  } catch (err) {
    count(c.env, "search_errors");
    throw err;
  } finally {
    count(c.env, "search_ms", Date.now() - start);
  }
}
async function performSearch(c: Context, x: Inputs["search_cards"]) {
  const { args, where } = conditions(x),
    q = x.query.normalize("NFKC").toLowerCase();
  const scores = new Map<string, Scores>();
  const offset = Number(x.cursor ?? 0);
  check(Number.isSafeInteger(offset) && offset >= 0 && offset < 100000);
  function add(source: string, rows: Hit[]) {
    rows.forEach((row, i) => {
      const entry = scores.get(row.id) ?? { score: 0, sources: {}, row };
      if (entry.row.revision !== row.revision) return;
      entry.sources[source] = row.rank;
      entry.score += x.mode === "hybrid" ? 1 / (61 + i) : row.rank;
      scores.set(row.id, entry);
    });
  }
  let degraded = false;
  let semantic_status:
    "ready" | "indexing" | "incomplete" | "unavailable" | undefined;
  if (x.mode === "semantic" || x.mode === "hybrid") {
    try {
      const pending = await sql(
        c,
        `SELECT embedding_status FROM cards c WHERE c.is_deleted=0 AND c.embedding_status!='ready' AND ${where} LIMIT 1`,
        ...args,
      ).first<string>("embedding_status");
      semantic_status =
        pending === "failed" ? "incomplete" : pending ? "indexing" : "ready";
      const { values } = await requestEmbedding(
        c.env,
        x.query,
        undefined,
        "search",
      );
      count(c.env, "vectorize_search_queries");
      count(c.env, "search_query_dimensions", values.length);
      count(c.env, "vectorize_query_dimensions", values.length);
      const matches = await c.env.INDEX.query(values, {
        topK: 50,
        returnMetadata: "none",
        filter: x.subject
          ? { subject: { $in: storedSubjects(x.subject) } }
          : undefined,
      });
      const valid = matches.matches.filter((m) =>
        /^[a-f0-9-]{36}:\d+$/.test(m.id),
      );
      if (valid.length) {
        const rows = await all<Hit>(
          sql(
            c,
            `SELECT ${summary} FROM cards c WHERE ${where} AND c.is_deleted=0 AND c.embedding_revision=c.revision AND c.embedding_status='ready' AND c.embedding_version=? AND c.id IN (${valid.map(() => "?").join()})`,
            ...args,
            version(c),
            ...valid.map((m) => m.id.split(":")[0]),
          ),
        );
        add(
          "semantic",
          valid.flatMap((m) => {
            const row = rows.find((r) => r.id + ":" + r.revision === m.id);
            return row ? [{ ...row, rank: m.score }] : [];
          }),
        );
      }
    } catch {
      semantic_status = "unavailable";
      degraded = true;
    }
  }
  if (x.mode !== "semantic" || degraded) {
    const base = `FROM card_fts JOIN cards c ON c.id=card_fts.card_id WHERE ${where}`;
    if (x.mode !== "fulltext" || Array.from(q).length < 3) {
      add(
        "keyword",
        await all<Hit>(
          sql(
            c,
            `SELECT ${summary},1.0/instr(body,?) AS rank ${base} AND instr(body,?)>0 ORDER BY rank DESC,c.id DESC LIMIT ?`,
            q,
            ...args,
            q,
            x.top_k,
          ),
        ),
      );
    }
    if (x.mode !== "keyword" && Array.from(q).length >= 3) {
      add(
        "fulltext",
        await all<Hit>(
          sql(
            c,
            `SELECT ${summary},-bm25(card_fts) AS rank ${base} AND card_fts MATCH ? ORDER BY rank DESC,c.id DESC LIMIT ?`,
            ...args,
            '"' + q.replaceAll('"', '""') + '"',
            x.top_k,
          ),
        ),
      );
    }
  }
  // Recheck all sources together after external calls and text queries.
  const candidates = [...scores.values()];
  const eligible = new Set<string>();
  for (let i = 0; i < candidates.length; i += 75) {
    const block = candidates.slice(i, i + 75);
    const rows = await all<Hit>(
      sql(
        c,
        `SELECT id,revision FROM cards c WHERE ${where} AND id IN (${block.map(() => "?").join()})`,
        ...args,
        ...block.map((h) => h.row.id),
      ),
    );
    for (const r of rows) eligible.add(r.id + ":" + r.revision);
  }
  const ranked = candidates
    .filter((h) => eligible.has(h.row.id + ":" + h.row.revision))
    .filter((r) => x.min_score == null || r.score >= x.min_score)
    .sort((a, b) => b.score - a.score || b.row.id.localeCompare(a.row.id))
    .slice(0, x.top_k);
  const page = ranked.slice(offset, offset + x.limit);
  const full = x.full
    ? await read(
        c,
        page.map((r) => r.row.id),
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
  return {
    items,
    degraded,
    semantic_status,
    cursor: offset + x.limit < ranked.length ? String(offset + x.limit) : null,
  };
}
