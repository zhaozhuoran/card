import {
  auditVisual,
  indexVisual,
  visualVersion,
  liveImage,
} from "./visual.ts";
import { count } from "./meter.ts";
import { all, audit, Fault, id, job, now, sql, type Context } from "./core.ts";
import { archive, complete, verify, cleanup } from "./attachments.ts";
import { backup } from "./backup.ts";
import { indexCard, providerReady, version } from "./search.ts";
type Job = {
  id: string;
  type: "archive" | "embed" | "verify" | "backup";
  entity_id: string;
  revision: number;
  attempts: number;
};
const due =
  "(status='pending' AND next_attempt_at<=? OR status IN ('running','sent') AND lease_until<=?)";
export async function dispatch(c: Context) {
  const time = now();
  const rows = await all<Job>(
    sql(
      c,
      `UPDATE jobs SET status='sent',lease_until=?,lease_id=NULL,updated_at=? WHERE id IN (SELECT id FROM jobs WHERE (${due}) AND (type!='embed' OR ?) ORDER BY next_attempt_at LIMIT 20) RETURNING id,type,entity_id`,
      now(300),
      time,
      time,
      time,
      +(await providerReady(c.env)),
    ),
  );
  for (const row of rows) {
    try {
      if (row.type === "archive")
        await sql(
          c,
          "UPDATE attachments SET upload_status='queued' WHERE id=? AND upload_status IN ('staged','failed','blocked')",
          row.entity_id,
        ).run();
      count(c.env, "queues_sends");
      await (row.type === "embed" ? c.env.EMBEDDINGS : c.env.ATTACHMENTS).send(
        row.id,
      );
    } catch {
      console.warn(JSON.stringify({ event: "dispatch_deferred", id: row.id }));
    }
  }
}
export async function consume(c: Context, key: string) {
  const lease = id(),
    time = now();
  const row = await sql(
    c,
    `UPDATE jobs SET status='running',lease_id=?,lease_until=?,updated_at=? WHERE id=? AND (status='sent' OR ${due}) RETURNING *`,
    lease,
    now(960),
    time,
    key,
    time,
    time,
  ).first<Job>();
  if (!row) return;
  let error: string | null = null,
    status = "done",
    attempts = row.attempts;
  try {
    switch (row.type) {
      case "archive":
        await archive(c, row.entity_id);
        break;
      case "verify":
        await verify(c, row.entity_id);
        break;
      case "embed":
        // Give each delivery its own retry flag. Keep counters and D1 wrappers shared.
        if (c.env.meter)
          c = {
            ...c,
            env: {
              ...c.env,
              meter: { ...c.env.meter, retry: row.attempts > 0 },
            },
          };
        if (row.entity_id.startsWith("visual:")) {
          const run = () =>
            indexVisual(c, row.entity_id.slice(7), row.revision);
          await (c.env.imageSlot ? c.env.imageSlot(run) : run());
        } else await indexCard(c, row.entity_id, row.revision);
        break;
      case "backup":
        await backup(c);
        count(c.env, "onedrive_backups");
        break;
    }
  } catch (e) {
    error = e instanceof Fault ? e.message : "SERVICE_FAILURE";
    if (error === "ONEDRIVE_AUTH_REQUIRED" || error === "WAIT_CANONICAL")
      status = "blocked";
    else
      status =
        ++attempts >= 8 ||
        ["MODIFIED", "MISSING", "IMAGE_TOO_LARGE"].includes(error)
          ? "failed"
          : "pending";
  }
  if (error) {
    count(c.env, "queues_job_errors");
    if (row.type === "backup") count(c.env, "onedrive_backup_errors");
  }
  if (status === "pending") count(c.env, "queues_retries");
  const waiting = error === "VECTOR_PENDING" && status === "pending";
  const delay = Math.min(120, 2 ** attempts);
  const retryAt = waiting
    ? now(delay)
    : now(Math.min(21600, 30 * 2 ** attempts) * (1 + Math.random()));
  const steps = [
    sql(
      c,
      `SELECT CASE WHEN EXISTS(SELECT 1 FROM jobs WHERE id=? AND lease_id=?) THEN 1 ELSE json('STALE_LEASE') END`,
      key,
      lease,
    ),
  ];
  if (error && row.type === "archive")
    steps.push(
      sql(
        c,
        "UPDATE attachments SET upload_status=? WHERE id=? AND upload_status!='archived'",
        status === "blocked" ? "blocked" : "failed",
        row.entity_id,
      ),
    );
  if (
    status === "failed" &&
    error === "VECTOR_PENDING" &&
    row.entity_id.startsWith("visual:")
  )
    steps.push(
      sql(
        c,
        "UPDATE visual_vectors SET status='pending' WHERE card_id=? AND revision=? AND status='submitted'",
        row.entity_id.slice(7),
        row.revision,
      ),
    );
  if (
    error &&
    !waiting &&
    row.type === "embed" &&
    !row.entity_id.startsWith("visual:")
  )
    steps.push(
      sql(
        c,
        "UPDATE cards SET embedding_status='failed',vector_submitted_at=CASE WHEN ? THEN NULL ELSE vector_submitted_at END WHERE id=? AND revision=?",
        +(status === "failed"),
        row.entity_id,
        row.revision,
      ),
    );
  steps.push(
    sql(
      c,
      `UPDATE jobs SET status=?,lease_id=NULL,lease_until=NULL,last_error=?,attempts=?,next_attempt_at=?,updated_at=? WHERE id=? AND lease_id=?`,
      status,
      error,
      attempts,
      retryAt,
      now(),
      key,
      lease,
    ),
    audit(c, "job_" + status, "job", key, { error, attempts }),
  );
  await c.env.DB.batch(steps);
  // D1 remains the recovery path if delayed delivery fails.
  if (waiting || status === "failed") count(c.env, "queues_sends");
  if (waiting) await c.env.EMBEDDINGS.send(key, { delaySeconds: delay });
  if (status === "failed") {
    console.error(JSON.stringify({ event: "job_failed", key, error }));
    await (
      row.type === "embed" ? c.env.EMBEDDINGS_DLQ : c.env.ATTACHMENTS_DLQ
    ).send(key);
  }
}
export async function retry(c: Context, key?: string) {
  const [result] = await c.env.DB.batch([
    sql(
      c,
      "UPDATE jobs SET status='pending',attempts=0,next_attempt_at=?,updated_at=? WHERE status='failed' AND (? IS NULL OR id=?)",
      now(),
      now(),
      key ?? null,
      key ?? null,
    ),
    audit(c, "retry", "job", key ?? "all"),
  ]);
  return { retried: result.meta.changes };
}
async function periodic(
  c: Context,
  type: "verify" | "backup",
  entity: string,
  period: number,
) {
  try {
    await job(c, type, entity, period).run();
  } catch (e) {
    if (!String(e).includes("DUPLICATE_jobs")) throw e;
  }
}
// Only fixed UTC times on five-minute boundaries, daily or on a named weekday.
export function dueAt(schedule: string, timestamp: number) {
  const date = new Date(timestamp);
  const prefix = date.getUTCMinutes() + " " + date.getUTCHours() + " * * ";
  const weekday = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"][
    date.getUTCDay()
  ];
  return schedule === prefix + "*" || schedule === prefix + weekday;
}
export async function maintenance(c: Context, timestamp: number) {
  const period = Math.floor(timestamp / 60000);
  if (dueAt(c.env.BACKUP_CRON, timestamp))
    await periodic(c, "backup", "database", period);
  if (dueAt(c.env.VERIFY_CRON, timestamp)) {
    let cursor = "";
    for (;;) {
      const rows = await all<{ id: string }>(
        sql(
          c,
          "SELECT id FROM attachments WHERE upload_status='archived' AND canonical_id IS NULL AND id>? ORDER BY id LIMIT 100",
          cursor,
        ),
      );
      if (!rows.length) break;
      for (const r of rows) await periodic(c, "verify", r.id, period);
      cursor = rows[rows.length - 1].id;
    }
  }
  await sql(
    c,
    "UPDATE oauth_sessions SET status='expired',encrypted_pkce_verifier=NULL,encrypted_pending_tokens=NULL WHERE expires_at<=? AND status NOT IN ('expired','confirmed')",
    now(),
  ).run();
  // A confirmation can race the final write of a previously blocked job.
  await sql(
    c,
    `UPDATE jobs SET status='pending',next_attempt_at=? WHERE status='blocked'
    AND (last_error!='WAIT_CANONICAL' OR EXISTS(SELECT 1 FROM attachments a JOIN attachments base ON base.id=a.canonical_id WHERE a.id=jobs.entity_id AND base.upload_status='archived'))
    AND EXISTS(SELECT 1 FROM onedrive_connections d WHERE d.status='connected'
    AND NOT EXISTS(SELECT 1 FROM attachments a WHERE a.id=jobs.entity_id AND a.onedrive_drive_id!=d.drive_id))`,
    now(),
  ).run();
  // Rotate the scan even if a session never uploads.
  const pending = await all<{ id: string; upload_status: string }>(
    sql(
      c,
      `SELECT id,upload_status FROM attachments WHERE upload_status='pending_upload' OR (upload_status='archived' AND integrity_status='verified' AND staging_clean=0) ORDER BY checked_at,id LIMIT 12`,
    ),
  );
  for (const a of pending) {
    await sql(
      c,
      "UPDATE attachments SET checked_at=? WHERE id=?",
      now(),
      a.id,
    ).run();
    try {
      if (a.upload_status === "archived") await cleanup(c, a.id);
      else await complete(c, a.id);
    } catch (e) {
      if (!(e instanceof Fault && e.message === "UPLOAD_MISSING"))
        console.warn(JSON.stringify({ event: "reconcile_failed", id: a.id }));
    }
  }
  await sql(
    c,
    `UPDATE jobs SET status='pending',next_attempt_at=? WHERE status='done' AND type='embed' AND EXISTS(SELECT 1 FROM cards WHERE cards.id=jobs.entity_id AND cards.revision=jobs.revision AND is_deleted=0 AND coalesce(embedding_version,'')!=?)`,
    now(),
    version(c),
  ).run();
  if (c.env.VISUAL_ENABLED === "true")
    await auditVisual(c).catch(() => count(c.env, "vectorize_audit_errors"));
  // A card may have been linked before its upload completed. Only revisit
  // cards already admitted to the visual outbox, never enroll history here.
  if (c.env.VISUAL_ENABLED === "true")
    await sql(
      c,
      `UPDATE jobs SET status='pending',attempts=0,next_attempt_at=?,updated_at=? WHERE id IN (
    SELECT j.id FROM jobs j JOIN cards c ON j.entity_id='visual:'||c.id AND c.revision=j.revision
    JOIN card_attachments l ON l.card_id=c.id JOIN attachments a ON l.attachment_id=a.id
    WHERE j.type='embed' AND j.status='done' AND c.is_deleted=0 AND ${liveImage}
    AND NOT EXISTS(SELECT 1 FROM visual_vectors v WHERE v.card_id=c.id AND v.revision=c.revision AND v.link_id=l.id AND v.version=? AND v.digest=a.sha256 AND v.status='ready') LIMIT 20)`,
      now(),
      now(),
      visualVersion(c),
    ).run();
  await sql(c, "DELETE FROM search_pages WHERE expires_at<=?", now()).run();
  await dispatch(c);
}
