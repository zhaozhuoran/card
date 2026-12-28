import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { schemas, subjectHelp } from "../src/schema.ts";
const instructions = readFileSync("scripts/instructions.txt", "utf8").trimEnd();
const descriptions: Record<string, string> = {
  onedrive_confirm:
    "Only after the user explicitly approves the pending Microsoft account in ChatGPT. Check onedrive_status first. Select session_id when multiple.",
  start_upload:
    "Pass original or AI-created files (including crops, conversions and compressed images) as file. Refresh expired references and reuse request_id for identical retries. Alternatively use drive_item_id or an allowlisted HTTPS download_url. Never put a sandbox path in download_url. Without a source, return a pending PUT session. Pending means no bytes saved.",
  add_attachment: "Link a saved attachment_id to card id.",
  delete_attachment: "Soft-delete a link using its relationship id.",
  restore_attachment: "Restore a link by relationship id.",
  get_statistics:
    "Card Insights. Reads are deliveries, not reviews. Follow next_before_rowid for all legacy score and keyword pages.",
  get_usage:
    "Measured operations and latest resource snapshots. Use detail=full for retrieval histograms, errors and routing breakdowns. Missing metrics are unknown.",
  get_cost:
    "Partial theoretical USD estimates. Use detail=full for retrieval receipts and routing costs. Shared allowances are unknown.",
  create_card:
    "Save one complete question including every part. Preserve original evidence and human provenance.",
  create_cards:
    "Save complete cards with optional shared attachments. Inspect per-item errors.",
  search_cards:
    "Use query or a linked image_attachment_id (semantic or hybrid). Default hybrid deep reranks up to five. fast skips reranking. Reuse the returned cursor with the same filters. Check semantic_status for indexing, incomplete coverage or outages. Inspect sources for actual contributions. Use list_cards for exhaustive pagination.",
  delete_card: "Soft-delete a card while retaining its history and evidence.",
};
const tools = Object.entries(schemas).map(([name, schema]) => {
  const inputSchema = z.toJSONSchema(schema, {
    io: "input",
    target: "draft-7",
  });
  delete inputSchema.$schema;
  if (!inputSchema.properties) throw Error("Expected object schema");
  if (
    name === "create_cards" &&
    typeof inputSchema.properties.cards === "object"
  )
    inputSchema.properties.cards.items = z.toJSONSchema(schemas.create_card, {
      io: "input",
      target: "draft-7",
    });
  inputSchema.properties.request_id = {
    type: "string",
    description:
      "Unique operation ID. Reuse only for retries of the same request.",
    maxLength: 128,
  };
  return {
    name,
    description:
      (descriptions[name] ?? name.replaceAll("_", " ")) +
      ([
        "create_card",
        "create_cards",
        "update_card",
        "get_subjects",
        "list_cards",
        "search_cards",
        "get_statistics",
      ].includes(name)
        ? " Subjects: " + subjectHelp + "."
        : ""),
    inputSchema,
    ...(name === "start_upload"
      ? { _meta: { "openai/fileParams": ["file"] } }
      : {}),
    annotations: {
      readOnlyHint: /^(get_|list_|search_|onedrive_status)/.test(name),
      destructiveHint: /^(delete_|onedrive_disconnect)/.test(name),
    },
  };
});
const json = JSON.stringify({ instructions, tools }, null, 2) + "\n";
const path = "chatgpt-site/contract.json";
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== json) throw Error("Stale MCP contract");
} else writeFileSync(path, json);
