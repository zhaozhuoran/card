import { all, check, id, now, sha, sql, type Context } from "./core.ts";
import { access } from "./oauth.ts";
import { putVerified, root } from "./drive.ts";
export const tables = [
  "owner",
  "cards",
  "card_revisions",
  "onedrive_connections",
  "attachments",
  "card_attachments",
  "card_reads",
  "jobs",
  "idempotency_keys",
  "audit_events",
] as const;
type Save = (name: string, data: ArrayBuffer) => Promise<void>;
export async function exportData(
  c: Context,
  save: Save,
  bundleLimit = 4 * 1024 * 1024,
) {
  const started = now(),
    parts: {
      bytes: number;
      file: string;
      table: string;
      count: number;
      sha256: string;
    }[] = [];
  // Keep D1 pages small while sharing one verified Graph upload across pages.
  let index = 1,
    size = 0;
  const pages: ArrayBuffer[] = [];
  const filename = () => "data-" + index + ".jsonl";
  async function flush() {
    if (!size) return;
    const bundle = new Uint8Array(size);
    let offset = 0;
    for (const page of pages) {
      bundle.set(new Uint8Array(page), offset);
      offset += page.byteLength;
    }
    pages.length = 0;
    await save(filename(), bundle.buffer);
    index++;
    size = 0;
  }
  const watermark = async () =>
    sql(
      c,
      `SELECT (SELECT max(rowid) FROM audit_events) AS events,(SELECT max(rowid) FROM card_reads) AS reads`,
    ).first();
  const before = await watermark();
  for (const table of tables) {
    let last = 0;
    const columns =
      table === "onedrive_connections"
        ? "id,owner_id,microsoft_account_id,drive_id,'disconnected' AS status,created_at,updated_at"
        : "*";
    const ceiling =
      (await sql(c, "SELECT max(rowid) AS n FROM " + table).first<number>(
        "n",
      )) ?? 0;
    while (last < ceiling) {
      const rows = await all<{ sequence: number }>(
        sql(
          c,
          `SELECT rowid AS sequence,${columns} FROM ${table} WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`,
          last,
          ceiling,
          ["cards", "card_revisions", "idempotency_keys"].includes(table)
            ? 8
            : 250,
        ),
      );
      check(rows.length, "BACKUP_GAP", 500);
      last = rows[rows.length - 1].sequence;
      const data = new TextEncoder().encode(
        rows.map(({ sequence, ...r }) => JSON.stringify(r)).join("\n") + "\n",
      ).buffer;
      if (size + data.byteLength > bundleLimit) await flush();
      pages.push(data);
      size += data.byteLength;
      parts.push({
        file: filename(),
        bytes: data.byteLength,
        table,
        count: rows.length,
        sha256: await sha(data),
      });
    }
  }
  check(
    JSON.stringify(before) === JSON.stringify(await watermark()),
    "BACKUP_CHANGED",
    503,
  );
  await flush();
  const manifest = {
    schema_version: 2,
    started,
    finished: now(),
    count: parts.reduce((n, p) => n + p.count, 0),
    parts,
  };
  await save(
    "manifest.json",
    new TextEncoder().encode(JSON.stringify(manifest)).buffer,
  );
  return manifest;
}
export async function backup(c: Context) {
  const d = await access(c);
  const folder =
    root(c) + "/Backups/" + now().replaceAll(":", "-") + "-" + id();
  await exportData(c, async (name, data) => {
    await putVerified(d, folder, name, data);
  });
}
