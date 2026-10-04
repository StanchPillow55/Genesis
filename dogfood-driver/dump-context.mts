// Throwaway: show the bounded context pack ProofLoop would send for a run,
// using the SAME selectContext + listProjectFiles used by project-run.ts.
import { readFileSync } from "node:fs";
const envText = readFileSync("/Users/bradleyharaguchi/Downloads/SF Hacks/genesis/.env.local", "utf8");
for (const line of envText.split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}
const { loadProjectConfig } = await import("../src/lib/project-config");
const { compileForProject } = await import("../src/lib/project-compile");
const { selectContext } = await import("../src/lib/context-select");
const { listProjectFiles } = await import("../src/lib/project-run");

const root = process.argv[2];
const verifierOutput = process.argv[3] ?? "";
const config = loadProjectConfig(root);
if (!config) throw new Error("no config");
const compiled = compileForProject({ goal: "Fix the failing tests without modifying tests.", kind: "project", config });

const listed = await listProjectFiles(root);
console.log("TOTAL_FILES_LISTED (walk, capped 40):", listed.length);
const selected = selectContext({
  goal: compiled.contract.goal,
  verifierOutput,
  changedPaths: [],
  files: listed,
});
let bytes = 0;
for (const f of selected) bytes += f.contents.length;
console.log("SELECTED_FILES:", selected.length, "TOTAL_BYTES:", bytes);
for (const f of selected) console.log("  -", f.path, `(${f.contents.length}b)`);
