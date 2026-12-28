import { check, Fault } from "./core.ts";
export const migrations = [
  "0001_card.sql",
  "0002_reconciliation.sql",
  "0003_retention.sql",
  "0004_provider_expand.sql",
  "0005_probe_diagnostics_expand.sql",
  "0006_visibility_expand.sql",
  "0007_subjects_expand.sql",
  "0008_insights_expand.sql",
  "0009_retrieval_expand.sql",
  "0010_telemetry_expand.sql",
];

// Older Workers can keep serving while a reviewed additive release rolls out.
export function compatible(names: string[], expected = migrations) {
  return (
    names.length >= expected.length &&
    names.every((name, i) =>
      i < expected.length
        ? name === expected[i]
        : typeof name === "string" &&
          name.startsWith(String(i + 1).padStart(4, "0") + "_") &&
          /^\d{4}_[a-z0-9_]+_expand\.sql$/.test(name),
    )
  );
}
export async function requireSchema(db: D1Database) {
  try {
    const names = await db
      .prepare("SELECT name FROM d1_migrations ORDER BY id")
      .raw<[string]>();
    check(
      compatible(names.map(([name]) => name)),
      "SCHEMA_MIGRATION_REQUIRED",
      503,
    );
    await db
      .prepare(
        "SELECT signature,status,checked_at,diagnostic FROM embedding_probe LIMIT 0",
      )
      .all();
  } catch (e) {
    if (e instanceof Fault) throw e;
    throw new Fault("SCHEMA_MAINTENANCE_REQUIRED", 503);
  }
}
