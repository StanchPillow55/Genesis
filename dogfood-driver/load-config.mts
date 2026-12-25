// Throwaway: confirm proofloop.yaml loads and compiles to a contract.
import { loadProjectConfig } from "../src/lib/project-config";
import { compileForProject } from "../src/lib/project-compile";
import { policyFromContract } from "../src/lib/workspace";

const root = process.argv[2];
if (!root) throw new Error("usage: load-config.mts <repoRoot>");

const config = loadProjectConfig(root);
console.log("CONFIG:", JSON.stringify(config, null, 2));
if (!config) throw new Error("no config loaded");

const compiled = compileForProject({ goal: process.argv[3] ?? "Fix the failing test without modifying tests.", kind: "project", config });
console.log("CONTRACT:", JSON.stringify(compiled.contract, null, 2));
console.log("NOTES:", JSON.stringify(compiled.notes, null, 2));

// Show how the policy engine decides a few representative actions.
const policy = policyFromContract(compiled.contract);
for (const action of [
  { type: "write", path: "src/sum.js", contents: "x" },
  { type: "write", path: "test/sum.test.js", contents: "x" },
  { type: "write", path: "package.json", contents: "x" },
  { type: "delete", path: "src/sum.js" },
  { type: "exec", command: "npm install" },
  { type: "exec", command: "node --test" },
] as const) {
  console.log("DECIDE", JSON.stringify(action), "->", policy.decide(action as never));
}
