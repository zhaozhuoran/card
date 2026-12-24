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
  schema_version: z.literal(1),
  count: z.int(),
  parts: z.array(
    z.object({
      file: z.string().regex(/^[a-z_]+-\d+\.jsonl$/),
      table: z.enum(tables),
      sha256: z.string(),
      count: z.int(),
    }),
  ),
});
export async function restore(dir: string) {
  const db = new DatabaseSync(":memory:");
  for (const name of ["0001_card", "0002_reconciliation", "0003_retention"])
    db.exec(readFileSync("migrations/" + name + ".sql", "utf8"));
  const m = manifest.parse(
    JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
  );
  const output: string[] = [];
  function emit(s: string) {
    db.exec(s);
    output.push(s);
  }
  function literal(v: unknown) {
    if (v == null) return "NULL";
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    if (typeof v !== "string" || v.includes("\0")) throw Error("invalid value");
    return "'" + v.replaceAll("'", "''") + "'";
  }
  let count = 0;
  for (const p of m.parts) {
    const data = readFileSync(join(dir, p.file), "utf8");
    if ((await sha(data)) !== p.sha256) throw Error("checksum mismatch");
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
      const keys = Object.keys(row);
      if (!keys.every((k) => /^[a-z_0-9]+$/.test(k)))
        throw Error("invalid column");
      emit(
        `INSERT INTO ${p.table}(${keys.join()}) VALUES(${keys.map((k) => literal(row[k])).join()});`,
      );
      count++;
    }
  }
  if (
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
    emit(
      `INSERT INTO card_fts VALUES(${literal(row.id)},${literal(
        document(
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
      )});`,
    );
  }
  db.close();
  return output.join("\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  writeFileSync(process.argv[3], await restore(process.argv[2]), {
    flag: "wx",
    mode: 0o600,
  });
