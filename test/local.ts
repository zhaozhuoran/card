import { migrations } from "../src/migrations.ts";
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
  await DB.exec(
    "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE)",
  );
  for (const name of migrations) {
    const statements = readFileSync("migrations/" + name, "utf8")
      .trim()
      .split(/;\n(?=CREATE |ALTER |DROP |UPDATE |INSERT |$)/);
    await DB.batch([
      ...statements.map((s) => DB.prepare(s)),
      DB.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name),
    ]);
  }
  await DB.prepare("insert into owner values(1,'me')").run();
  return {
    mf,
    owner: "me",
    actor: "mcp",
    request: id(),
    env: { DB, STAGING: await mf.getR2Bucket("STAGING") },
  } as Context;
}
