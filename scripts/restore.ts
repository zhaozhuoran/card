import { migrations } from "../src/migrations.ts";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tables } from "../src/backup.ts";
import { sha } from "../src/core.ts";
import { content } from "../src/schema.ts";
import { document } from "../src/cards.ts";
import { z } from "zod";
const manifest = z.object({
  schema_version: z.union([z.literal(1), z.literal(2)]),
  count: z.int(),
  parts: z.array(
    z.object({
      file: z.string().regex(/^[a-z_]+-\d+\.jsonl$/),
      table: z.enum(tables),
      bytes: z.int().positive().optional(),
      sha256: z.string(),
      count: z.int(),
    }),
  ),
});
export async function restore(dir: string) {
  const db = new DatabaseSync(":memory:");
  for (const name of migrations)
    db.exec(readFileSync("migrations/" + name, "utf8"));
  const m = manifest.parse(
    JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
  );
  const output: string[] = [];
  // Use bound values even for large snapshots. D1 limits SQL statement length.
  function emit(table: string, row: Record<string, string | number | null>) {
    const keys = Object.keys(row);
    if (!keys.every((k) => /^[a-z_0-9]+$/.test(k)))
      throw Error("invalid column");
    const sql = `INSERT INTO ${table}(${keys.join()}) VALUES(${keys.map(() => "?").join()})`;
    const params = Object.values(row);
    db.prepare(sql).run(...params);
    output.push(JSON.stringify({ sql, params }));
  }
  let count = 0;
  let file = "",
    offset = 0,
    bundle: Buffer = Buffer.alloc(0);
  const seen = new Set<string>();
  for (const p of m.parts) {
    if (file !== p.file) {
      if (offset !== bundle.length || seen.has(p.file))
        throw Error("invalid bundle");
      seen.add(p.file);
      file = p.file;
      bundle = readFileSync(join(dir, file));
      offset = 0;
    }
    const length = m.schema_version === 1 ? bundle.length : p.bytes;
    if (!length || offset + length > bundle.length)
      throw Error("checksum length mismatch");
    const page = bundle.subarray(offset, offset + length);
    offset += length;
    if ((await sha(new Uint8Array(page).buffer)) !== p.sha256)
      throw Error("checksum mismatch");
    const data = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(page);
    const lines = data.trimEnd().split("\n");
    if (lines.length !== p.count) throw Error("count mismatch");
    for (const line of lines) {
      const row = z
        .record(z.string(), z.union([z.string(), z.number(), z.null()]))
        .parse(JSON.parse(line));
      if (p.table === "cards")
        Object.assign(row, {
          read_count: 0,
          last_read_at: null,
          embedding_status: "pending",
          embedding_revision: null,
          embedding_version: null,
          embedding_generated_at: null,
          vector_submitted_at: null,
          vector_visible_at: null,
        });
      if (
        p.table === "jobs" &&
        (row.type === "embed" ||
          ["running", "sent"].includes(String(row.status)))
      )
        Object.assign(row, {
          status: "pending",
          lease_id: null,
          lease_until: null,
        });
      emit(p.table, row);
      count++;
    }
  }
  if (
    offset !== bundle.length ||
    count !== m.count ||
    db.prepare("PRAGMA foreign_key_check").get() ||
    !db.prepare("SELECT id FROM owner").get()
  )
    throw Error("invalid backup");
  for (const row of db.prepare("SELECT * FROM cards").all()) {
    for (const k of ["answers", "keywords", "error_types"])
      row[k] = JSON.parse(String(row[k]));
    const links = db
      .prepare(
        "select * from card_attachments where card_id=? order by sort_order,id",
      )
      .all(row.id);
    emit("card_fts", {
      card_id: String(row.id),
      body: document(
        content.parse(
          Object.fromEntries(
            Object.keys(content.shape).map((k) => [k, row[k]]),
          ),
        ),
        links.map((l) => ({
          is_deleted: Number(l.is_deleted),
          description: l.description == null ? null : String(l.description),
        })),
      ),
    });
  }
  db.close();
  return output.join("\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  writeFileSync(process.argv[3], await restore(process.argv[2]), {
    flag: "wx",
    mode: 0o600,
  });
