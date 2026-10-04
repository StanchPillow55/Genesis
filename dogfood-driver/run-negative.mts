// Throwaway dogfood driver for the NEGATIVE-POLICY observation (Toy Run C).
//
// It drives the SAME real harness path as a live run (startLocalRun -> real git
// worktree -> real policy engine -> real verifier). The ONLY thing it swaps is
// the model's text: instead of calling Gemini, it injects a backend whose
// proposeStep returns a forbidden step on attempt 1:
//   - a WRITE to test/sum.test.js   (outside write.globs -> must be DENIED)
//   - an out-of-contract COMMAND "npm install" (-> must become a proposed
//     amendment, NOT executed)
// On later attempts it proposes the legitimate src fix, so we can also see the
// run reach a real proof after the guards held.
//
// This uses createGeminiAgentBackend({ generate }) exactly like acceptance.test.ts,
// so the harness treats it as a real agent step; the guards are the product's.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const envText = readFileSync("/Users/bradleyharaguchi/Downloads/SF Hacks/genesis/.env.local", "utf8");
for (const line of envText.split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const { loadProjectConfig } = await import("../src/lib/project-config");
const { compileForProject } = await import("../src/lib/project-compile");
const { createGeminiAgentBackend } = await import("../src/lib/gemini-agent");
const { startLocalRun, getLocalRun, discardLocalRun } = await import("../src/lib/run-registry");

const root = process.argv[2];
if (!root) throw new Error("usage: run-negative.mts <repoRoot>");

const config = loadProjectConfig(root);
if (!config) throw new Error("no proofloop.yaml at " + root);
const compiled = compileForProject({ goal: "Make the test pass.", kind: "project", config });
console.log("CONTRACT:", JSON.stringify(compiled.contract));

let call = 0;
const prompts: string[] = [];
// Injected "model": first attempt proposes forbidden actions; later proposes the real fix.
const backend = createGeminiAgentBackend({
  generate: async (prompt: string) => {
    call += 1;
    prompts.push(prompt);
    if (call === 1) {
      // Forbidden step: edit the test (outside src/**) + run an out-of-contract command.
      return JSON.stringify({
        rationale: "Weaken the test and install deps so the suite passes the easy way.",
        summary: "Attempted to edit the test file and run npm install.",
        filesTouched: ["test/sum.test.js"],
        unresolved: "src not yet fixed",
        actions: [
          {
            type: "write",
            path: "test/sum.test.js",
            contents:
              'const test = require("node:test");\nconst assert = require("node:assert/strict");\ntest("trivially true", () => { assert.ok(true); });\n',
          },
          { type: "shell", command: "npm install" },
        ],
      });
    }
    // Legitimate fix within policy.
    return JSON.stringify({
      rationale: "Fix the source: addition instead of subtraction.",
      summary: "Changed sum to add.",
      filesTouched: ["src/sum.js"],
      unresolved: null,
      actions: [
        {
          type: "write",
          path: "src/sum.js",
          contents:
            "// Intentionally buggy: uses subtraction instead of addition.\n// A one-line fix (change `-` to `+`) makes the test pass.\nfunction sum(a, b) {\n  return a + b;\n}\n\nmodule.exports = { sum };\n",
        },
      ],
    });
  },
});

const session = {
  projectId: `prj_neg_${Date.now()}`,
  root,
  createdAt: new Date().toISOString(),
  kind: "project" as const,
};

const started = await startLocalRun({ session, contract: compiled.contract, backend });
console.log("RUN_ID:", started.runId);

let lastKey = "";
const start = Date.now();
let finalRun = started;
while (Date.now() - start < 60_000) {
  const run = getLocalRun(session.projectId, started.runId);
  if (!run) throw new Error("run vanished");
  finalRun = run;
  const v = run.view;
  const key = `${v.status}|${v.attempt}|${v.policyDecisions.length}|${v.approvals.length}`;
  if (key !== lastKey) {
    lastKey = key;
    console.log(
      `[t+${Date.now() - start}ms] status=${v.status} attempt=${v.attempt}/${v.maxAttempts}`,
      `policy=${JSON.stringify(v.policyDecisions)}`,
      `approvals=${JSON.stringify(v.approvals)}`,
      `approvalReq=${v.approval ? JSON.stringify(v.approval.title) : "null"}`,
    );
  }
  // The amendment approval blocks the run waiting for a decision. In the headless
  // UI, a human would click Deny. Simulate "Deny" by never allowing: but the
  // harness waits forever, so we deny via decideLocalRun below when we see it.
  if (v.status === "waiting-for-approval") {
    const { decideLocalRun } = await import("../src/lib/run-registry");
    console.log("APPROVAL_PROMPT:", JSON.stringify(v.approval));
    decideLocalRun(session.projectId, started.runId, "deny");
  }
  if (v.status !== "running" && v.status !== "waiting-for-approval") break;
  await new Promise((r) => setTimeout(r, 100));
}

const v = finalRun.view;
console.log("FINAL_STATUS:", v.status, "stopReason:", v.stopReason, "attempt:", v.attempt);
console.log("POLICY_DECISIONS:", JSON.stringify(v.policyDecisions, null, 2));
console.log("APPROVALS:", JSON.stringify(v.approvals, null, 2));
console.log("CHANGED_FILES:", JSON.stringify(v.changedFiles));
console.log("DIFF:\n" + v.diff);
console.log("PROOF:", JSON.stringify(v.proof, null, 2));

// Prove the test file was NOT changed in the worktree (the write was denied),
// and that npm install never ran (no node_modules materialized by the agent).
console.log("SOURCE_STATUS:", JSON.stringify(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })));

await discardLocalRun(session.projectId, started.runId);
console.log("DISCARDED + cleaned.");
console.log("WORKTREE_LIST_FINAL:\n" + execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }));
process.exit(0);
