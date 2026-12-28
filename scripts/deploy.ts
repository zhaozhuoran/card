import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { migrations } from "../src/migrations.ts";

type Query = (sql: string) => Record<string, unknown>[];
const schema =
  "SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name";
export function validateFiles() {
  const files = readdirSync("migrations").sort();
  if (JSON.stringify(files) !== JSON.stringify(migrations))
    throw Error("Migration manifest mismatch");
  const db = new DatabaseSync(":memory:");
  for (const [i, file] of files.entries()) {
    const sql = readFileSync("migrations/" + file, "utf8");
    // One reviewed, transactional column replacement. All other releases remain additive.
    const subjectUpgrade =
      file === "0007_subjects_expand.sql" &&
      createHash("sha256").update(sql).digest("hex") ===
        "f936a49fcfa0f0256783bb120cece736215e96b0ebc6b497593a92c4e82149fe";
    if (
      !file.startsWith(String(i + 1).padStart(4, "0") + "_") ||
      (i >= 3 &&
        !subjectUpgrade &&
        (!/^\d{4}_[a-z0-9_]+_expand\.sql$/.test(file) ||
          /\b(drop|delete|truncate|rename|replace|update|insert|pragma|attach|detach|begin|commit|rollback|vacuum)\b/i.test(
            sql,
          )))
    )
      throw Error("Only reviewed additive migrations are allowed");
    db.exec(sql);
  }
  const expected = db.prepare(schema).all();
  db.close();
  return expected;
}

export function release(query: Query, apply: () => void, publish: () => void) {
  const expected = validateFiles();
  const run = crypto.randomUUID();
  query(
    "CREATE TABLE IF NOT EXISTS card_release_lock(id INTEGER PRIMARY KEY CHECK(id=1), holder TEXT, started_at TEXT)",
  );
  const lock = query(
    `INSERT INTO card_release_lock VALUES(1,'${run}',CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET holder=excluded.holder,started_at=excluded.started_at WHERE holder IS NULL RETURNING holder`,
  );
  if (lock[0]?.holder !== run) throw Error("Another release holds the D1 lock");
  try {
    const history = () =>
      query("SELECT name FROM d1_migrations ORDER BY id").map(
        (row) => row.name,
      );
    const applied = query(
      "SELECT name FROM sqlite_master WHERE name='d1_migrations'",
    ).length
      ? history()
      : [];
    if (applied.some((name, i) => name !== migrations[i]))
      throw Error("Unexpected D1 migration history");
    if (applied.length < migrations.length) apply();
    if (JSON.stringify(history()) !== JSON.stringify(migrations))
      throw Error("Incomplete D1 migration history");
    const actual = new Map(query(schema).map((row) => [row.name, row.sql]));
    for (const row of expected)
      if (actual.get(row.name) !== row.sql)
        throw Error("Schema mismatch for " + row.name);
    console.log("Verified D1 schema", migrations.length);
    publish();
  } finally {
    if (
      !query(
        `UPDATE card_release_lock SET holder=NULL WHERE holder='${run}' RETURNING id`,
      ).length
    )
      throw Error("Check release lock");
  }
}
if (import.meta.main) {
  const { unstable_readConfig } = await import("wrangler");
  const config = unstable_readConfig({ config: "wrangler.toml" });
  const route = config.routes?.[0];
  if (
    !route ||
    typeof route === "string" ||
    !route.custom_domain ||
    route.pattern.endsWith(".example.com") ||
    config.d1_databases[0]?.database_id ===
      "00000000-0000-0000-0000-000000000000" ||
    config.vars?.MICROSOFT_REDIRECT_URI !==
      "https://" + route.pattern + "/oauth/onedrive/callback" ||
    String(config.vars?.EMBEDDING_BASE_URL).includes("provider.example.com")
  )
    throw Error(
      "Configure the domain, D1, OAuth callback and provider in wrangler.toml",
    );
  if (existsSync(".cloudflare/output"))
    throw Error(
      "Move legacy cf output outside .cloudflare/output before deployment",
    );
  const cli = (args: string[], json = false) =>
    execFileSync(
      process.execPath,
      [
        "node_modules/wrangler/bin/wrangler.js",
        ...args,
        "--config",
        "wrangler.toml",
      ],
      {
        stdio: json ? ["ignore", "pipe", "inherit"] : "inherit",
        encoding: "utf8",
      },
    );
  const query: Query = (sql) => {
    const [result] = JSON.parse(
      cli(
        ["d1", "execute", "DB", "--remote", "--json", "--command", sql],
        true,
      ),
    );
    if (!result.success) throw Error("D1 query failed");
    return result.results;
  };
  release(
    query,
    () => cli(["d1", "migrations", "apply", "DB", "--remote", "--force"]),
    () => cli(["deploy", "--keep-vars"]),
  );
  for (let attempt = 0; ; attempt++) {
    const res = await fetch("https://" + route.pattern + "/health", {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (
      res?.ok &&
      ((await res.json()) as { schema: number }).schema === migrations.length
    )
      break;
    if (attempt === 11) throw Error("Published Worker failed health check");
    await sleep(5000);
  }
}
