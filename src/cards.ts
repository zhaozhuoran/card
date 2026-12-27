import { z } from "zod";
import {
  all,
  audit,
  check,
  commit,
  found,
  id,
  job,
  now,
  sha,
  sql,
  type Context,
} from "./core.ts";
import {
  storedSubjects,
  subjects,
  content,
  instant,
  subject,
  type Inputs,
} from "./schema.ts";
type Content = z.infer<typeof content>;
type Card = Content & {
  id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  is_deleted: number;
  deleted_at: string | null;
  content_hash: string | null;
  embedding_status: string;
  embedding_revision: number | null;
  embedding_version: string | null;
  vector_submitted_at: string | null;
  read_count: number;
  last_read_at: string | null;
};
type Link = Inputs["create_card"]["attachments"][number] & {
  id: string;
  card_id: string;
  created_at: string;
  is_deleted: number;
  deleted_at: string | null;
};
type Snapshot = Card & { attachments: Link[] };
const columns = Object.keys(content.shape) as (keyof Content)[];
function values(row: Content) {
  return columns.map((k) =>
    Array.isArray(row[k]) ? JSON.stringify(row[k]) : (row[k] ?? null),
  );
}
function normalize(raw: Content) {
  const canonical = subject(raw.subject).code;
  const data = content.parse(
    Object.fromEntries(columns.map((k) => [k, raw[k]])),
  );
  data.subject = canonical;
  if (data.occurred_at) data.occurred_at = instant(data.occurred_at);
  if (data.type === "mistake" && !data.question?.trim())
    data.question = "[题干缺失]";
  check(new TextEncoder().encode(JSON.stringify(data)).length < 200000);
  return data;
}
async function hash(q: Content["question"]) {
  return q && q !== "[题干缺失]"
    ? sha(q.normalize("NFKC").trim().replace(/\s+/gu, " "))
    : null;
}
function decode(row: Card) {
  for (const k of ["answers", "keywords", "error_types"] as const)
    row[k] = JSON.parse(String(row[k]));
  return row;
}
export function document(
  row: Content,
  links: Pick<Link, "is_deleted" | "description">[],
) {
  const s = subject(row.subject);
  return [
    s.code,
    s.name_zh,
    s.name_en,
    row.type,
    row.title,
    row.question,
    ...row.answers.flatMap((a) => [
      a.part,
      a.answer,
      a.original_answer,
      a.explanation,
    ]),
    ...row.keywords,
    ...row.error_types,
    row.annotate_ai,
    row.annotate_human,
    row.source,
    ...links
      .filter((l) => !l.is_deleted && l.description)
      .map((l) => "[derived] " + l.description),
  ]
    .filter(Boolean)
    .join("\n")
    .normalize("NFKC")
    .toLowerCase();
}
function derived(
  c: Context,
  key: string,
  revision: number,
  data: Content,
  links: Link[],
) {
  const refs = JSON.stringify(data).matchAll(/attachment:\/\/([\w-]*)/g);
  for (const [, ref] of refs)
    check(
      links.some((l) => l.attachment_id === ref),
      "INVALID_ATTACHMENT",
    );
  return [
    sql(c, "DELETE FROM card_fts WHERE card_id=?", key),
    sql(
      c,
      "INSERT INTO card_fts(card_id,body) VALUES(?,?)",
      key,
      document(data, links),
    ),
    job(c, "embed", key, revision),
    ...(links.length && c.env.VISUAL_ENABLED === "true"
      ? [job(c, "embed", "visual:" + key, revision)]
      : []),
  ];
}
function insertLink(c: Context, l: Link) {
  return sql(
    c,
    "INSERT INTO card_attachments(id,card_id,attachment_id,role,description,sort_order,created_at) VALUES(?,?,?,?,?,?,?)",
    l.id,
    l.card_id,
    l.attachment_id,
    l.role,
    l.description ?? null,
    l.sort_order,
    l.created_at,
  );
}
export async function create(c: Context, input: Inputs["create_card"]) {
  const data = normalize(input),
    key = id(),
    time = now(),
    digest = await hash(data.question);
  const links = input.attachments.map((l) => ({
    ...l,
    id: id(),
    card_id: key,
    created_at: time,
    is_deleted: 0,
    deleted_at: null,
  }));
  const duplicates = digest
    ? await all(
        sql(
          c,
          "SELECT id FROM cards WHERE is_deleted=0 AND content_hash=? LIMIT 10",
          digest,
        ),
      )
    : [];
  const states = await Promise.all(
    links.map(async (l) =>
      found(
        await sql(
          c,
          "SELECT id,upload_status FROM attachments WHERE id=? AND is_deleted=0",
          l.attachment_id,
        ).first(),
      ),
    ),
  );
  return commit(
    c,
    [
      sql(
        c,
        `INSERT INTO cards(id,created_at,updated_at,content_hash,${columns.join()}) VALUES(?,?,?,?,${columns.map(() => "?").join()})`,
        key,
        time,
        time,
        digest,
        ...values(data),
      ),
      ...links.map((l) => insertLink(c, l)),
      ...derived(c, key, 1, data, links),
      audit(c, "create_card", "card", key),
    ],
    {
      id: key,
      revision: 1,
      embedding_status: "pending",
      attachments: states,
      duplicates,
      missing_question: data.question === "[题干缺失]",
    },
  );
}
export async function snapshot(c: Context, key: string) {
  const [rows, links] = await c.env.DB.batch([
    sql(c, "SELECT * FROM cards WHERE id=?", key),
    sql(
      c,
      "SELECT * FROM card_attachments WHERE card_id=? ORDER BY sort_order,id",
      key,
    ),
  ]);
  return {
    ...decode(found(rows.results[0]) as Card),
    attachments: links.results as Link[],
  };
}
type Operation =
  | "update_card"
  | "delete_card"
  | "restore_card"
  | "restore_revision"
  | "add_attachment"
  | "delete_attachment"
  | "restore_attachment";
export async function change(c: Context, op: Operation, x: Inputs[Operation]) {
  const relation = op === "delete_attachment" || op === "restore_attachment";
  const key = relation
    ? found(
        await sql(
          c,
          "SELECT card_id FROM card_attachments WHERE id=?",
          x.id,
        ).first<string>("card_id"),
      )
    : x.id;
  const old = await snapshot(c, key);
  check(
    x.expected_revision == null || old.revision === x.expected_revision,
    "REVISION_CONFLICT",
    409,
  );
  check(!old.is_deleted || op === "restore_card", "NOT_FOUND", 404);
  const steps = [
    sql(
      c,
      "INSERT INTO card_revisions VALUES(?,?,?,?,?,?,?,?)",
      id(),
      key,
      old.revision,
      JSON.stringify(old),
      op,
      c.owner,
      c.actor,
      now(),
    ),
  ];
  let raw: Content = old;
  const links = old.attachments.map((l) => ({ ...l }));
  if ("patch" in x) raw = { ...old, ...x.patch };
  if ("attachment_id" in x) {
    found(
      await sql(
        c,
        "SELECT id FROM attachments WHERE id=? AND is_deleted=0",
        x.attachment_id,
      ).first(),
    );
    const link = {
      id: id(),
      card_id: key,
      attachment_id: x.attachment_id,
      role: x.role,
      description: x.description,
      sort_order: x.sort_order,
      created_at: now(),
      is_deleted: 0,
      deleted_at: null,
    };
    links.push(link);
    steps.push(insertLink(c, link));
  }
  const historic =
    "revision" in x
      ? (JSON.parse(
          found(
            await sql(
              c,
              "SELECT snapshot_json FROM card_revisions WHERE card_id=? AND revision=?",
              key,
              x.revision,
            ).first<string>("snapshot_json"),
          ),
        ) as Snapshot)
      : null;
  if (historic) raw = historic;
  for (const l of links) {
    const deleted = historic
      ? Number(
          !historic.attachments.some((a) => a.id === l.id && !a.is_deleted),
        )
      : relation && l.id === x.id
        ? Number(op === "delete_attachment")
        : l.is_deleted;
    if (l.is_deleted !== deleted) {
      l.is_deleted = deleted;
      l.deleted_at = deleted ? now() : null;
      steps.push(
        sql(
          c,
          "UPDATE card_attachments SET is_deleted=?,deleted_at=? WHERE id=?",
          deleted,
          l.deleted_at,
          l.id,
        ),
      );
    }
  }
  const data = normalize(raw),
    rev = old.revision + 1,
    deleted = Number(op === "delete_card");
  if (!("patch" in x && x.patch.subject !== undefined))
    data.subject = raw.subject;
  steps.push(
    sql(
      c,
      `UPDATE cards SET ${columns.map((k) => k + "=?").join()},updated_at=?,content_hash=?,revision=?,embedding_status='pending',embedding_generated_at=NULL,vector_submitted_at=NULL,vector_visible_at=NULL,is_deleted=?,deleted_at=? WHERE id=? AND revision=?`,
      ...values(data),
      now(),
      await hash(data.question),
      rev,
      deleted,
      deleted ? now() : null,
      key,
      old.revision,
    ),
    ...derived(c, key, rev, data, links),
    audit(c, op, "card", key, { revision: rev }),
  );
  return commit(c, steps, {
    id: key,
    revision: rev,
    is_deleted: deleted,
    embedding_status: "pending",
    links: links.filter((l) => !l.is_deleted && !deleted),
  });
}
const indexing = `CASE WHEN is_deleted=1 THEN 'deleted'
  WHEN embedding_status='processing' AND vector_submitted_at IS NOT NULL THEN 'indexing'
  WHEN embedding_status='processing' THEN 'generating'
  ELSE embedding_status END AS indexing_status`;
export async function read(
  c: Context,
  ids: string[],
  include: boolean,
  kind: string,
  revisions?: Map<string, number>,
) {
  if (!ids.length) return [];
  const keys = [...new Set(ids)],
    params = keys.map(() => "?").join(),
    where = `id IN (${params}) AND (? OR is_deleted=0)`;
  const steps = keys.map((key) =>
    sql(
      c,
      `INSERT INTO card_reads SELECT ?,id,?,?,? FROM cards WHERE id=? AND (? OR is_deleted=0) AND revision=coalesce(?,revision) AND NOT EXISTS(SELECT 1 FROM card_reads WHERE card_id=? AND request_id=?)`,
      id(),
      now(),
      kind,
      c.request,
      key,
      +include,
      revisions?.get(key) ?? null,
      key,
      c.request,
    ),
  );
  const result = await c.env.DB.batch([
    ...steps,
    sql(c, `SELECT *,${indexing} FROM cards WHERE ${where}`, ...keys, +include),
    sql(
      c,
      `SELECT l.*,a.filename,a.mime_type,a.size_bytes,a.sha256,a.upload_status,a.integrity_status,a.onedrive_path,a.onedrive_item_id,a.onedrive_drive_id,a.archived_at,a.last_verified_at FROM card_attachments l JOIN attachments a ON l.attachment_id=a.id JOIN cards c ON c.id=l.card_id WHERE l.card_id IN (${params}) AND c.is_deleted=0 AND a.is_deleted=0 AND l.is_deleted=0 ORDER BY l.sort_order`,
      ...keys,
    ),
  ]);
  const rows = result[keys.length].results as Card[];
  return keys.flatMap((key) => {
    const row = rows.find(
      (r) => r.id === key && (!revisions || r.revision === revisions.get(key)),
    );
    return row
      ? [
          {
            ...decode(row),
            subject: subject(row.subject),
            attachments: (result[keys.length + 1].results as Link[]).filter(
              (l) => l.card_id === key,
            ),
          },
        ]
      : [];
  });
}
export function conditions(x: Inputs["get_statistics"]) {
  const parts = ["1=1"],
    args: string[] = [];
  if (!x.include_deleted) parts.push("c.is_deleted=0");
  for (const k of ["subject", "type", "source_group_id"] as const) {
    const value = x[k];
    if (value) {
      const values = k === "subject" ? storedSubjects(value) : [value];
      parts.push("c." + k + " IN (" + values.map(() => "?").join() + ")");
      args.push(...values);
    }
  }
  for (const name of ["occurred", "created"] as const)
    for (const side of ["from", "to"] as const) {
      const value = x[`${name}_${side}` as const];
      if (value) {
        parts.push("c." + name + "_at" + (side === "from" ? ">=" : "<=") + "?");
        args.push(instant(value, side === "to"));
      }
    }
  return { where: parts.join(" AND "), args };
}
export const summary = `c.id,c.subject,c.type,c.title,c.revision,c.created_at,c.occurred_at,c.is_deleted,c.embedding_status,c.embedding_revision,c.embedding_generated_at,c.vector_submitted_at,c.vector_visible_at,c.score,c.max_score,${indexing}`;
export async function list(c: Context, x: Inputs["list_cards"]) {
  const { where, args } = conditions(x);
  const rows = await all<{ id: string; subject: string }>(
    sql(
      c,
      `SELECT ${summary} FROM cards c WHERE ${where} AND c.id<? ORDER BY c.id DESC LIMIT ?`,
      ...args,
      x.cursor ?? "~",
      x.limit + 1,
    ),
  );
  return {
    items: rows
      .slice(0, x.limit)
      .map((r) => ({ ...r, subject: subject(r.subject) })),
    cursor: rows.length > x.limit ? rows[x.limit - 1].id : null,
  };
}
const canonicalSql =
  "CASE c.subject " +
  subjects
    .flatMap(([code, , , legacy]) =>
      legacy ? ["WHEN '" + legacy + "' THEN '" + code + "'"] : [],
    )
    .join(" ") +
  " ELSE c.subject END";
export async function stats(c: Context, x: Inputs["get_statistics"]) {
  const { where, args } = conditions(x);
  const size = x.page_size ?? 128;
  const ceiling = x.before_rowid ?? Number.MAX_SAFE_INTEGER;
  const ids = await all<{ seq: number }>(
    sql(
      c,
      "SELECT rowid seq FROM cards WHERE rowid<? ORDER BY rowid DESC LIMIT ?",
      ceiling,
      size + 1,
    ),
  );
  const floor = ids[size - 1]?.seq ?? 0;
  const query = (s: string) =>
    sql(
      c,
      s
        .replace("cards c", "cards c NOT INDEXED")
        .replace("@", "c.rowid>=? AND c.rowid<? AND " + where),
      floor,
      ceiling,
      ...args,
    );
  const [groups, parts, errors, keywords] = await c.env.DB.batch([
    query(
      `SELECT ${canonicalSql} AS subject,count(*) AS cards,count(score) AS known,sum(score) AS points,sum(CASE WHEN max_score IS NOT NULL THEN score END) AS paired_points,sum(CASE WHEN score IS NOT NULL THEN max_score END) AS possible FROM cards c WHERE @ GROUP BY ${canonicalSql}`,
    ),
    query(
      "SELECT c.id,json_extract(a.value,'$.part') AS part FROM cards c,json_each(c.answers) a WHERE @ AND json_extract(a.value,'$.score')<json_extract(a.value,'$.max_score')",
    ),
    ...["error_types", "keywords"].map((k) =>
      query(
        `SELECT a.value,count(*) AS frequency FROM cards c,json_each(c.${k}) a WHERE @ GROUP BY a.value ORDER BY frequency DESC`,
      ),
    ),
  ]);
  return {
    details_complete: !x.before_rowid && ids.length <= size,
    next_before_rowid: ids.length > size ? floor : null,
    groups: groups.results,
    lost_parts: parts.results,
    errors: errors.results,
    keywords: keywords.results,
  };
}
