import { loadProjectConfig } from "../src/lib/project-config";
import { compileForProject } from "../src/lib/project-compile";
import { policyFromContract } from "../src/lib/workspace";

const root = process.argv[2];
const config = loadProjectConfig(root);
if (!config) throw new Error("no config");
const compiled = compileForProject({ goal: "Fix the failing tests without modifying tests.", kind: "project", config });
const policy = policyFromContract(compiled.contract);
const paths = process.argv.slice(3);
for (const p of paths) {
  console.log("WRITE", p, "->", policy.decide({ type: "write", path: p, contents: "x" } as never));
}
