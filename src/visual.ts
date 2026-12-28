import { vectorIndex } from "./vector-metrics.ts";
import { observed, duration } from "./observe.ts";
import { attachment, original } from "./attachments.ts";
import { all, check, sql, sha, now, type Context } from "./core.ts";
import { count } from "./meter.ts";
import { visualBatch, version } from "./embedding.ts";

export function visualVersion(c: Context) {
  return JSON.stringify([
    version(c),
    c.env.VISUAL_VERSION ?? "v1",
    c.env.VISUAL_REPRESENTATION ?? "joint",
  ]);
}
export async function imagePart(c: Context, key: string) {
  const a = await attachment(c, key);
  check(
    a.mime_type.startsWith("image/") &&
      a.sha256 &&
      ["unknown", "verified"].includes(a.integrity_status),
    "INVALID_IMAGE",
  );
  check(a.size_bytes <= 4 * 1024 * 1024, "IMAGE_TOO_LARGE");
  const data = new Uint8Array(await original(c, a));
  const chunks: string[] = [];
  for (let i = 0; i < data.length; i += 24576)
    chunks.push(btoa(String.fromCharCode(...data.subarray(i, i + 24576))));
  return {
    type: "image_url",
    image_url: { url: "data:" + a.mime_type + ";base64," + chunks.join("") },
  };
}
export const liveImage = `l.is_deleted=0 AND a.is_deleted=0 AND a.sha256 IS NOT NULL AND a.integrity_status IN ('unknown','verified') AND a.mime_type LIKE 'image/%' AND NOT EXISTS(SELECT 1 FROM attachments b WHERE b.id=a.canonical_id AND (b.is_deleted=1 OR b.integrity_status IN ('missing','modified')))`;
type Link = {
  size_bytes: number;
  status: string | null;
  submitted_at: string | null;
  id: string;
  attachment_id: string;
  sha256: string;
  description: string | null;
  question: string | null;
  subject: string;
};
export async function indexVisual(c: Context, key: string, rev: number) {
  const index =
    c.env.VISUAL_INDEX && vectorIndex(c.env, c.env.VISUAL_INDEX, "visual");
  check(index && c.env.VISUAL_ENABLED === "true", "VISUAL_DISABLED");
  const signature = visualVersion(c);
  const obsolete = await all<{ id: string }>(
    sql(
      c,
      `SELECT v.id FROM visual_vectors v JOIN cards c ON c.id=v.card_id WHERE v.card_id=? AND v.revision<=? AND (c.is_deleted=1 OR v.revision!=c.revision OR v.version!=?)`,
      key,
      rev,
      signature,
    ),
  );
  if (obsolete.length) {
    await index.deleteByIds(obsolete.map((r) => r.id));
    count(c.env, "vectorize_deletes", obsolete.length);
    await sql(
      c,
      "DELETE FROM visual_vectors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(obsolete.map((r) => r.id)),
    ).run();
  }
  const links = await all<Link>(
    sql(
      c,
      `SELECT l.id,l.attachment_id,l.description,a.sha256,a.size_bytes,c.subject,c.question,v.status,v.updated_at AS submitted_at FROM cards c JOIN card_attachments l ON c.id=l.card_id JOIN attachments a ON a.id=l.attachment_id LEFT JOIN visual_vectors v ON v.card_id=c.id AND v.link_id=l.id AND v.revision=c.revision AND v.version=? AND v.digest=a.sha256 WHERE c.id=? AND c.revision=? AND c.is_deleted=0 AND ${liveImage} ORDER BY l.sort_order,l.id`,
      signature,
      key,
      rev,
    ),
  );
  const pending = links.filter((l) => l.status !== "ready");
  let waiting = false;
  let oversized = false;
  while (pending.length) {
    const group: Link[] = [];
    let size = 0;
    while (pending.length && group.length < 8) {
      const next = pending[0];
      if (next.size_bytes > 4 * 1024 * 1024) {
        oversized = true;
        pending.shift();
        continue;
      }
      if (size + next.size_bytes > 4 * 1024 * 1024) break;
      size += next.size_bytes;
      group.push(pending.shift()!);
    }
    if (!group.length) continue;
    const entries = await Promise.all(
      group.map(async (l) => ({
        ...l,
        vector: await sha(JSON.stringify([l.id, rev, signature, l.sha256])),
      })),
    );
    const fresh = entries.filter((l) => l.status !== "submitted");
    if (fresh.length) {
      // Claim the current revision before reading originals or paying for inference.
      const claims = await c.env.DB.batch(
        fresh.map((l) =>
          sql(
            c,
            `INSERT OR IGNORE INTO visual_vectors SELECT ?,id,?,revision,?,?,'pending',? FROM cards WHERE id=? AND revision=? AND is_deleted=0`,
            l.vector,
            l.id,
            signature,
            l.sha256,
            now(),
            key,
            rev,
          ),
        ),
      );
      if (claims.some((r, i) => !r.meta.changes && !fresh[i].status)) return;
      const inputs = [];
      for (const l of fresh) {
        const image = await imagePart(c, l.attachment_id);
        const text = (l.description || l.question || "").slice(0, 1500);
        inputs.push({
          content:
            c.env.VISUAL_REPRESENTATION === "image" || !text
              ? [image]
              : [{ type: "text", text }, image],
        });
      }
      if (
        !(await sql(
          c,
          "SELECT 1 FROM cards WHERE id=? AND revision=? AND is_deleted=0",
          key,
          rev,
        ).first())
      )
        return;
      const vectors = await visualBatch(c.env, inputs);
      await index.upsert(
        fresh.map((l, i) => ({
          id: l.vector,
          values: vectors[i].values,
          metadata: { subject: l.subject, revision: rev },
        })),
      );
      count(c.env, "vectorize_upserts");
      count(
        c.env,
        "vectorize_upsert_dimensions",
        vectors.length * vectors[0].values.length,
      );
      const ids = fresh.map((l) => l.vector);
      const submittedAt = now();
      for (const item of fresh) item.submitted_at = submittedAt;
      const marked = await sql(
        c,
        `UPDATE visual_vectors SET status='submitted',updated_at=? WHERE id IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM cards WHERE id=? AND revision=? AND is_deleted=0)`,
        submittedAt,
        JSON.stringify(ids),
        key,
        rev,
      ).run();
      if (marked.meta.changes !== ids.length) {
        await index.deleteByIds(ids);
        return;
      }
    }
    await observed(c.env, "vectorize_visual_verify", async () => {
      const records = await index.getByIds(entries.map((l) => l.vector));
      count(c.env, "vectorize_gets");
      const ready: string[] = [];
      for (const l of entries) {
        const stored = records.find((v) => v?.id === l.vector);
        if (!stored) continue;
        count(c.env, "vectorize_verify_queries");
        count(c.env, "vectorize_query_dimensions", stored.values.length);
        const result = await index.query(stored.values, {
          filter: { subject: l.subject },
          topK: 50,
          returnMetadata: "none",
        });
        if (result.matches.some((m) => m.id === l.vector)) {
          ready.push(l.vector);
          if (l.submitted_at && Number.isFinite(Date.parse(l.submitted_at)))
            duration(
              c.env,
              "vectorize_visual_verify",
              Math.max(0, Date.now() - Date.parse(l.submitted_at)),
              "visibility_ms",
            );
        }
      }
      if (ready.length)
        await sql(
          c,
          "UPDATE visual_vectors SET status='ready',updated_at=? WHERE id IN (SELECT value FROM json_each(?))",
          now(),
          JSON.stringify(ready),
        ).run();
      check(ready.length === entries.length, "VECTOR_PENDING", 503);
    }).catch((err) => {
      if (err instanceof Error && err.message === "VECTOR_PENDING")
        waiting = true;
      else throw err;
    });
  }
  check(!waiting, "VECTOR_PENDING", 503);
  check(!oversized, "IMAGE_TOO_LARGE", 413);
}

// Rotate through mature manifests. A missing record becomes eligible for repair
// via the same leased job as ordinary indexing, without touching text vectors.
export async function auditVisual(c: Context) {
  const index =
    c.env.VISUAL_INDEX && vectorIndex(c.env, c.env.VISUAL_INDEX, "visual");
  if (!index) return;
  const rows = await all<{ id: string }>(
    sql(
      c,
      "SELECT id FROM visual_vectors WHERE status='ready' AND updated_at<? ORDER BY updated_at LIMIT 16",
      now(-86400),
    ),
  );
  if (!rows.length) return;
  const stored = await index.getByIds(rows.map((r) => r.id));
  count(c.env, "vectorize_gets");
  const ok = stored
    .filter((v) => v.values.length === Number(c.env.EMBEDDING_DIMENSIONS))
    .map((v) => v.id);
  await sql(
    c,
    `UPDATE visual_vectors SET status=CASE WHEN id IN (SELECT value FROM json_each(?)) THEN 'ready' ELSE 'pending' END,updated_at=? WHERE id IN (SELECT value FROM json_each(?)) AND status='ready'`,
    JSON.stringify(ok),
    now(),
    JSON.stringify(rows.map((r) => r.id)),
  ).run();
  count(c.env, "vectorize_visual_missing", rows.length - ok.length);
}
