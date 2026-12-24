import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import { id, type Context } from "../src/core.ts";
export async function local(t, overrides = {}) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "card",
          modules: true,
          script: "export default {fetch(){return new Response()}}",
          d1Databases: ["DB"],
          r2Buckets: ["STAGING"],
          compatibilityDate: "2026-12-08",
          ...overrides,
        },
      ],
    }),
  );
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database("DB");
  const statements = readFileSync("migrations/0001_card.sql", "utf8")
    .trim()
    .split(/;\n(?=CREATE |$)/);
  await DB.batch(statements.map((s) => DB.prepare(s)));
  await DB.exec(
    readFileSync("migrations/0002_reconciliation.sql", "utf8").trim(),
  );
  await DB.exec(readFileSync("migrations/0003_retention.sql", "utf8").trim());
  await DB.prepare("insert into owner values(1,'me')").run();
  return {
    mf,
    owner: "me",
    actor: "mcp",
    request: id(),
    env: { DB, STAGING: await mf.getR2Bucket("STAGING") },
  } as Context;
}
