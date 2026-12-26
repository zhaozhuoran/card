import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { local } from "./local.ts";
import { catalog, subject, storedSubjects, schemas } from "../src/schema.ts";
import { execute, error } from "../src/api.ts";
import { indexCard, probeProvider } from "../src/search.ts";
import { stage } from "../src/attachments.ts";
import { exportData } from "../src/backup.ts";
import { restore } from "../scripts/restore.ts";
import contract from "../chatgpt-site/contract.json" with { type: "json" };
const codes = ["CNX", "ENX", "MAT", "PHY", "PYX", "CEM", "BIO"];
test("canonical registry, aliases, generated contract and D1 agree", async (t) => {
  const c = await local(t);
  assert.deepEqual(
    catalog.map((s) => s.code),
    codes,
  );
  for (const [alias, code] of [
    ["CHN", "CNX"],
    ["CHE", "CEM"],
    ["ENG", "ENX"],
    [" Geography ", "PYX"],
  ])
    assert.equal(subject(alias).code, code);
  const table = await c.env.DB.prepare(
    "SELECT sql FROM sqlite_master WHERE name='cards'",
  ).first("sql");
  assert.deepEqual(
    table
      .match(/subject IN \(([^)]+)\)/)[1]
      .replaceAll("'", "")
      .split(",")
      .sort(),
    codes.flatMap(storedSubjects).sort(),
  );
  for (const item of contract.tools.filter((x) =>
    [
      "create_card",
      "create_cards",
      "update_card",
      "list_cards",
      "get_statistics",
      "search_cards",
      "get_subjects",
    ].includes(x.name),
  )) {
    for (const s of catalog)
      assert.ok(item.description.includes(s.code + " " + s.name_en));
    if (item.name === "get_subjects") continue;
    const p = item.inputSchema.properties;
    assert.deepEqual(
      (
        p.subject ??
        p.cards?.items.properties.subject ??
        p.patch.properties.subject
      ).examples,
      codes,
    );
  }
  for (const bad of [null, "CHEM", "GEO", "???"]) {
    await assert.rejects(
      c.env.DB.prepare(
        "INSERT INTO cards(id,subject,type,answers,keywords,error_types,created_at,updated_at) VALUES('bad',?,'note','[]','[]','[]','x','x')",
      )
        .bind(bad)
        .run(),
    );
    if (bad !== null)
      for (const schema of [
        schemas.create_card,
        schemas.list_cards,
        schemas.update_card.shape.patch,
      ]) {
        const parsed = schema.safeParse({ subject: bad });
        assert.equal(parsed.success, false);
        const fault = error(parsed.error);
        assert.equal(fault.message, "INVALID_SUBJECT");
        assert.deepEqual(fault.details.supported_codes, codes);
        assert.equal(fault.details.rejected_subject, bad);
      }
  }
});
test("all seven subjects support images, full lifecycle, indexed retrieval and backup", async (t) => {
  const c = await local(t),
    vectors = new Map();
  Object.assign(c.env, {
    EMBEDDING_MODEL: "google/gemini-embedding-2",
    EMBEDDING_DIMENSIONS: "1536",
    EMBEDDING_BASE_URL: "https://example.org",
    EMBEDDING_MAX_BYTES: "8000",
    INDEX_VERSION: "v1",
    INDEX: {
      upsert: async ([r]) => vectors.set(r.id, r),
      deleteByIds: async (ids) => ids.forEach((id) => vectors.delete(id)),
      getByIds: async ([id]) => [vectors.get(id)],
      query: async (_, opts) => {
        const f = opts.filter.subject;
        return {
          matches: [...vectors.values()]
            .filter((v) => (f.$in ?? [f]).includes(v.metadata.subject))
            .map((v) => ({ id: v.id, score: 1 })),
        };
      },
    },
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ embedding: Array(1536).fill(1) }] }),
  );
  await probeProvider(c.env);
  const call = (name, data) => execute(c, name, data);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const a = await call("start_upload", {
    filename: "fixture.png",
    mime_type: "image/png",
    size_bytes: png.length,
  });
  await stage(c, a.id, Uint8Array.from(png).buffer);
  for (const code of codes) {
    const question =
      code === "CEM"
        ? "Balance H2 + O2 → H2O and give the mole ratio."
        : "fixture " + code;
    const answers =
      code === "CEM"
        ? [
            {
              part: "a",
              original_answer: "H2 + O2 → H2O",
              answer: "2H2 + O2 → 2H2O",
              explanation:
                "Oxygen is diatomic. Use two water molecules for two oxygen atoms, then two hydrogen molecules to supply four hydrogen atoms.",
            },
            {
              part: "b",
              original_answer: "1:1",
              answer: "2:1",
              explanation:
                "The coefficients give the reacting mole ratio of hydrogen to oxygen.",
            },
          ]
        : [];
    const a1 = await call("create_card", {
      subject: code,
      question,
      answers,
      error_types: ["coefficient"],
      keywords: ["fixture", "conservation"],
      attachments: [{ attachment_id: a.id }],
    });
    const id = a1.id,
      card = await call("get_card", { id });
    assert.equal(card.subject.code, code);
    assert.equal(card.attachments[0].attachment_id, a.id);
    assert.equal(card.answers.length, answers.length);
    await call("update_card", {
      id,
      patch: { title: "fixture", subject: code },
    });
    await indexCard(c, id, 2);
    assert.deepEqual(
      (await call("list_cards", { subject: code })).items.map((r) => r.id),
      [id],
    );
    for (const mode of ["keyword", "fulltext", "semantic", "hybrid"]) {
      const r = await call("search_cards", {
        mode,
        query: "fixture",
        subject: code,
      });
      assert.deepEqual(
        r.items.map((x) => x.card.id),
        [id],
      );
      assert.equal(r.degraded, false);
      if (mode === "hybrid")
        assert.deepEqual(Object.keys(r.items[0].sources).sort(), [
          "fulltext",
          "keyword",
          "semantic",
        ]);
    }
    assert.equal(
      (await call("get_revisions", { id })).items[0].snapshot.subject,
      code,
    );
    await call("restore_revision", { id, revision: 1 });
    await call("delete_card", { id });
    await indexCard(c, id, 4);
    assert.equal((await call("list_cards", { subject: code })).items.length, 0);
    await call("restore_card", { id });
    await indexCard(c, id, 5);
    assert.equal((await call("get_card", { id })).attachments.length, 1);
  }
  const dir = mkdtempSync(join(tmpdir(), "kc-subjects-"));
  await exportData(c, async (name, data) =>
    writeFileSync(join(dir, name), new Uint8Array(data)),
  );
  const plan = (await restore(dir))
    .split("\n")
    .map((x) => JSON.parse(x))
    .filter((x) => x.sql.startsWith("INSERT INTO cards("));
  assert.deepEqual(
    plan
      .map(
        (x) =>
          x.params[
            x.sql.split("(")[1].split(")")[0].split(",").indexOf("subject")
          ],
      )
      .sort(),
    [...codes].sort(),
  );
});
