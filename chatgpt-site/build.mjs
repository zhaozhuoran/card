import { stripTypeScriptTypes } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
for (const dir of ["dist/server", "dist/.openai"])
  mkdirSync(dir, { recursive: true });
const hosting = JSON.parse(readFileSync(".openai/hosting.json", "utf8"));
if (process.env.CARD_SITE_PROJECT_ID)
  hosting.project_id = process.env.CARD_SITE_PROJECT_ID;
writeFileSync("dist/.openai/hosting.json", JSON.stringify(hosting));
const contract = JSON.parse(readFileSync("contract.json", "utf8"));
const source = stripTypeScriptTypes(readFileSync("index.ts", "utf8")).replace(
  /^import contract .*$/m,
  () => "const contract=" + JSON.stringify(contract) + ";",
);
writeFileSync("dist/server/index.js", source);
const worker = (await import("./dist/server/index.js")).default;
const res = await worker.fetch(
  new Request("https://site/mcp", {
    method: "POST",
    body: JSON.stringify({ id: 1, method: "tools/list" }),
  }),
  {},
);
if ((await res.json()).result.tools.length !== contract.tools.length)
  throw Error("Invalid tool list");
