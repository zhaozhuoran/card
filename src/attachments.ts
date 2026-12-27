import { count } from "./meter.ts";
import { external, reject, type Ingestion } from "./ingestion.ts";
import {
  audit,
  bytes,
  check,
  commit,
  Fault,
  found,
  id,
  job,
  now,
  sha,
  sql,
  type Context,
} from "./core.ts";
import { download, lookup, putVerified, root, safeName } from "./drive.ts";
import { access } from "./oauth.ts";
import type { Inputs } from "./schema.ts";
type Attachment = Inputs["start_upload"] & {
  id: string;
  r2_key: string;
  sha256: string | null;
  upload_status: string;
  canonical_id: string | null;
  onedrive_item_id: string | null;
  onedrive_drive_id: string | null;
  onedrive_path: string | null;
  integrity_status: string;
};
const formats: Record<string, [string[], number[]]> = {
  "application/pdf": [["pdf"], [37, 80, 68, 70, 45]],
  "image/png": [["png"], [137, 80, 78, 71, 13, 10, 26, 10]],
  "image/jpeg": [
    ["jpg", "jpeg"],
    [255, 216, 255],
  ],
  "image/webp": [["webp"], [82, 73, 70, 70]],
  "text/plain": [["txt", "md"], []],
};
function validate(
  x: Inputs["start_upload"],
  data?: ArrayBuffer,
  trace?: Ingestion,
) {
  const ext = safeName(x.filename).split(".").pop()!.toLowerCase();
  const format = formats[x.mime_type];
  check(Array.isArray(format) && format[0].includes(ext), "UNSUPPORTED_FILE");
  if (data) {
    const b = new Uint8Array(data);
    const detected =
      Object.entries(formats).find(
        ([type, [, signature]]) =>
          signature.length &&
          signature.every((v, i) => b[i] === v) &&
          (type !== "image/webp" ||
            new TextDecoder().decode(b.slice(8, 12)) === "WEBP"),
      )?.[0] ??
      (x.mime_type === "text/plain" &&
      !b.includes(0) &&
      !new TextDecoder().decode(b).includes("\uFFFD")
        ? "text/plain"
        : "unknown");
    if (trace) {
      trace.actual_size = data.byteLength;
      trace.detected_mime = detected;
      if (data.byteLength !== x.size_bytes)
        reject(trace, "size_mismatch", "INVALID_FILE");
      if (detected !== x.mime_type)
        reject(trace, "mime_mismatch", "INVALID_FILE");
    }
    check(
      data.byteLength === x.size_bytes && detected === x.mime_type,
      "INVALID_FILE",
    );
  }
}
export async function attachment(c: Context, key: string, include = false) {
  return found(
    await sql(
      c,
      "SELECT * FROM attachments WHERE id=? AND (? OR is_deleted=0)",
      key,
      +include,
    ).first<Attachment>(),
  );
}
export async function start(c: Context, x: Inputs["start_upload"]) {
  const trace: Ingestion = c.ingestion ?? { stage: "metadata", redirects: 0 };
  trace.stage = "metadata";
  validate(x);
  check([x.drive_item_id, x.download_url, x.file].filter(Boolean).length <= 1);
  trace.stage = "onedrive";
  const drive = x.drive_item_id ? await access(c) : null;
  const data = drive
    ? await download(drive, x.drive_item_id!, x.size_bytes)
    : x.file
      ? await external(c, x.file.download_url, x.size_bytes, true, trace)
      : x.download_url
        ? await external(c, x.download_url, x.size_bytes, false, trace)
        : null;
  if (data) {
    trace.stage = "validate_bytes";
    validate(x, data, trace);
  }
  trace.stage = "create_attachment";
  const key = id();
  const row = await commit(
    c,
    [
      sql(
        c,
        `INSERT INTO attachments(id,filename,mime_type,size_bytes,r2_key,upload_status,created_at,onedrive_drive_id) VALUES(?,?,?,?,?,'pending_upload',?,?)`,
        key,
        x.filename,
        x.mime_type,
        x.size_bytes,
        "staging/" + key,
        now(),
        drive?.drive ?? null,
      ),
      audit(c, "start", "attachment", key),
    ],
    { id: key, upload_status: "pending_upload" },
  );
  trace.upload_id = row.id;
  trace.stage = "stage";
  if (data) return stage(c, row.id, data);
  return row;
}
export async function stage(c: Context, key: string, data: ArrayBuffer) {
  const a = await attachment(c, key);
  validate(a, data);
  if (a.upload_status !== "pending_upload") {
    check(a.sha256 === (await sha(data)), "CONTENT_CONFLICT", 409);
    return { id: key, upload_status: a.upload_status };
  }
  count(c.env, "r2_put");
  const saved = await c.env.STAGING.put(a.r2_key, data, {
    onlyIf: { etagDoesNotMatch: "*" },
    sha256: await crypto.subtle.digest("SHA-256", data),
    httpMetadata: { contentType: a.mime_type },
  });
  if (!saved) {
    count(c.env, "r2_get");
    const prior = await c.env.STAGING.get(a.r2_key);
    check(
      prior && (await sha(await prior.arrayBuffer())) === (await sha(data)),
      "CONTENT_CONFLICT",
      409,
    );
  }
  return complete(c, key);
}
export async function complete(c: Context, key: string) {
  const a = await attachment(c, key);
  if (a.upload_status !== "pending_upload")
    return { id: key, upload_status: a.upload_status };
  count(c.env, "r2_get");
  const obj = await c.env.STAGING.get(a.r2_key);
  check(obj, "UPLOAD_MISSING", 409);
  const data = await obj.arrayBuffer();
  validate(a, data);
  const digest = await sha(data);
  try {
    await c.env.DB.batch([
      sql(
        c,
        `UPDATE attachments SET sha256=?,canonical_id=(SELECT id FROM attachments WHERE sha256=? AND canonical_id IS NULL),upload_status='staged' WHERE id=? AND upload_status='pending_upload'`,
        digest,
        digest,
        key,
      ),
      job(c, "archive", key, 1),
      audit(c, "stage", "attachment", key, { sha256: digest }),
    ]);
  } catch (e) {
    if (!String(e).includes("DUPLICATE_jobs")) throw e;
  }
  return { id: key, upload_status: "staged" };
}
export async function original(c: Context, a: Attachment) {
  count(c.env, "r2_get");
  const obj = await c.env.STAGING.get(a.r2_key);
  const data = obj
    ? await obj.arrayBuffer()
    : await download(
        await access(c, a.onedrive_drive_id!),
        found(a.onedrive_item_id),
        a.size_bytes,
      );
  check(a.sha256 && (await sha(data)) === a.sha256, "MODIFIED", 409);
  return data;
}
export async function cleanup(c: Context, key: string) {
  const a = await attachment(c, key, true);
  if (
    a.upload_status === "archived" &&
    a.integrity_status === "verified" &&
    a.sha256 &&
    a.onedrive_item_id &&
    a.onedrive_drive_id
  ) {
    // Delayed retries cannot rely on an old successful verification.
    count(c.env, "r2_head");
    const resident = await c.env.STAGING.head(a.r2_key);
    if (resident) {
      await verify(c, key);
      count(c.env, "r2_delete");
      await c.env.STAGING.delete(a.r2_key);
      count(
        c.env,
        "r2_completed_byte_seconds",
        resident.size *
          Math.max(0, (Date.now() - resident.uploaded.getTime()) / 1000),
      );
    }
    await sql(
      c,
      "UPDATE attachments SET staging_clean=1 WHERE id=?",
      key,
    ).run();
  }
}
export async function verify(c: Context, key: string) {
  const a = await attachment(c, key, true);
  const d = await access(c, found(a.onedrive_drive_id));
  const item = await lookup(d, found(a.onedrive_item_id));
  const state = !item
    ? "missing"
    : item.size !== a.size_bytes ||
        (await sha(await download(d, item.id, a.size_bytes))) !== a.sha256
      ? "modified"
      : "verified";
  const path = item?.parentReference?.path?.split("root:")[1];
  await c.env.DB.batch([
    sql(
      c,
      "UPDATE attachments SET integrity_status=?,last_verified_at=?,onedrive_path=? WHERE onedrive_drive_id=? AND onedrive_item_id=?",
      state,
      now(),
      path != null ? path + "/" + item!.name : a.onedrive_path,
      a.onedrive_drive_id,
      a.onedrive_item_id,
    ),
    audit(c, "integrity", "attachment", key, { state }),
  ]);
  if (state !== "verified") {
    console.error(JSON.stringify({ event: "integrity", key, state }));
    throw new Fault(state.toUpperCase(), 409);
  }
}
export async function archive(c: Context, key: string) {
  const a = await attachment(c, key, true);
  if (a.upload_status === "archived") return cleanup(c, key);
  const base = a.canonical_id ? await attachment(c, a.canonical_id, true) : a;
  if (a.canonical_id && base.upload_status !== "archived")
    throw new Fault("WAIT_CANONICAL", 503);
  const d = await access(
    c,
    a.onedrive_drive_id ?? base.onedrive_drive_id ?? undefined,
  );
  check(
    !base.onedrive_drive_id || base.onedrive_drive_id === d.drive,
    "ONEDRIVE_AUTH_REQUIRED",
    403,
  );
  const claimed = await sql(
    c,
    "UPDATE attachments SET onedrive_drive_id=?,upload_status='uploading' WHERE id=? AND upload_status!='archived' AND (onedrive_drive_id IS NULL OR onedrive_drive_id=?)",
    d.drive,
    key,
    d.drive,
  ).run();
  check(claimed.meta.changes, "DRIVE_CHANGED", 409);
  let result;
  if (a.canonical_id) {
    await verify(c, base.id);
    result = {
      item: found(base.onedrive_item_id),
      path: found((await attachment(c, base.id, true)).onedrive_path),
    };
  } else
    result = await putVerified(
      d,
      root(c) + "/Attachments/" + key,
      a.filename,
      await original(c, a),
    );
  const saved = await c.env.DB.batch([
    sql(
      c,
      `UPDATE attachments SET upload_status='archived',integrity_status='verified',onedrive_connection_id=?,onedrive_item_id=?,onedrive_path=?,archived_at=?,last_verified_at=? WHERE id=? AND sha256=? AND onedrive_drive_id=? AND upload_status='uploading'`,
      d.id,
      result.item,
      result.path,
      now(),
      now(),
      key,
      a.sha256,
      d.drive,
    ),
    audit(c, "archive", "attachment", key),
  ]);
  if (saved[0].meta.changes) await cleanup(c, key);
}
