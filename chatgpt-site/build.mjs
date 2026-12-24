import { stripTypeScriptTypes } from "node:module";
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
for (const dir of ["dist/server", "dist/.openai"])
  mkdirSync(dir, { recursive: true });
copyFileSync(".openai/hosting.json", "dist/.openai/hosting.json");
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
