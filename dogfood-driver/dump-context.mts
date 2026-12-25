// Throwaway: show the bounded context pack ProofLoop would send for a run,
// using the SAME selectContext + listProjectFiles used by project-run.ts.
const { loadModelSettings } = await import("../src/lib/model-env");
loadModelSettings();
const { loadProjectConfig } = await import("../src/lib/project-config");
const { compileForProject } = await import("../src/lib/project-compile");
const { selectContext } = await import("../src/lib/context-select");
const { listProjectFiles } = await import("../src/lib/project-run");

const root = process.argv[2];
const verifierOutput = process.argv[3] ?? "";
const config = loadProjectConfig(root);
if (!config) throw new Error("no config");
const compiled = compileForProject({ goal: "Fix the failing tests without modifying tests.", kind: "project", config });

const hints = {
  goal: compiled.contract.goal,
  verifierOutput,
  changedPaths: [],
  writeGlobs: compiled.contract.writeGlobs,
};
const listed = await listProjectFiles(root, hints);
console.log("TOTAL_FILES_LISTED:", listed.length);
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
