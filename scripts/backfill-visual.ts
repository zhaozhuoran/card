import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { liveImage } from "../src/visual.ts";

// Every committed outbox row is a durable checkpoint. The cron dispatches it.
export function backfillSQL(limit: number, apply = false) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw Error("Expected 1..100 cards");
  const candidates = `SELECT c.id,c.revision FROM cards c WHERE c.is_deleted=0 AND EXISTS (SELECT 1 FROM card_attachments l JOIN attachments a ON a.id=l.attachment_id WHERE l.card_id=c.id AND ${liveImage}) AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.type='embed' AND j.entity_id='visual:'||c.id AND j.revision=c.revision) ORDER BY c.id LIMIT ${limit}`;
  if (!apply) return `SELECT count(*) AS next_batch FROM (${candidates})`;
  const time = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  return `INSERT INTO jobs(id,type,entity_id,revision,payload_json,next_attempt_at,created_at,updated_at) SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-7'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),'embed','visual:'||id,revision,'{}',${time},${time},${time} FROM (${candidates})`;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { values } = parseArgs({
    options: {
      remote: { type: "boolean" },
      apply: { type: "boolean" },
      limit: { type: "string", default: "20" },
    },
  });
  execFileSync(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      "d1",
      "execute",
      "DB",
      values.remote ? "--remote" : "--local",
      "--command",
      backfillSQL(Number(values.limit), values.apply),
    ],
    { stdio: "inherit" },
  );
}
