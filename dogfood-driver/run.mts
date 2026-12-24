// Throwaway dogfood driver. Drives a REAL end-to-end ProofLoop run headlessly
// by calling the same library functions the UI/API use:
//   loadProjectConfig -> compileForProject -> startLocalRun (real Gemini backend,
//   real git worktree isolation, real shell verifier) -> poll getLocalRun ->
//   accept/discard. It never changes engine behavior; it only observes.
//
// Usage: run.mts <repoRoot> <goal> <accept|discard|none> [maxWaitMs]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Load .env.local the same way next dev would, so geminiCredentials() sees the key.
const envText = readFileSync("/Users/bradleyharaguchi/Downloads/SF Hacks/genesis/.env.local", "utf8");
for (const line of envText.split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const { loadProjectConfig } = await import("../src/lib/project-config");
const { compileForProject } = await import("../src/lib/project-compile");
const { geminiCredentials } = await import("../src/lib/gemini");
const { startLocalRun, getLocalRun, acceptLocalRun, discardLocalRun } = await import("../src/lib/run-registry");

const root = process.argv[2];
const goal = process.argv[3];
const finalAction = (process.argv[4] ?? "none") as "accept" | "discard" | "none";
const maxWaitMs = Number(process.argv[5] ?? 180_000);
if (!root || !goal) throw new Error("usage: run.mts <repoRoot> <goal> <accept|discard|none> [maxWaitMs]");

const creds = geminiCredentials();
if (!creds) {
  console.error("BLOCKED: no Gemini key; a real model would not run.");
  process.exit(3);
}
console.log("GEMINI model:", creds.model, "keyPrefix:", creds.apiKey.slice(0, 6));

const config = loadProjectConfig(root);
if (!config) throw new Error("no proofloop.yaml at " + root);
const compiled = compileForProject({ goal, kind: "project", config });
console.log("CONTRACT:", JSON.stringify(compiled.contract));

function sourceStatus(): string {
  try {
    return execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  } catch {
    return "<git status failed>";
  }
}
function branches(): string {
  try {
    return execFileSync("git", ["branch", "--list"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "<git branch failed>";
  }
}

console.log("SOURCE_STATUS_BEFORE:", JSON.stringify(sourceStatus()));

const session = {
  projectId: `prj_dogfood_${Date.now()}`,
  root,
  createdAt: new Date().toISOString(),
  kind: "project" as const,
};

const started = await startLocalRun({ session, contract: compiled.contract });
console.log("RUN_ID:", started.runId);

// Poll, logging each distinct status/attempt transition and the source status
// WHILE the run is active (to prove the source tree stays clean during the run).
let lastKey = "";
let dirtyDuringRun = false;
const start = Date.now();
let finalRun = started;
while (Date.now() - start < maxWaitMs) {
  const run = getLocalRun(session.projectId, started.runId);
  if (!run) throw new Error("run vanished");
  finalRun = run;
  const v = run.view;
  const key = `${v.status}|${v.attempt}|${v.policyDecisions.length}|${v.checks.map((c) => c.passed).join(",")}`;
  if (key !== lastKey) {
    lastKey = key;
    const liveStatus = sourceStatus();
    if (liveStatus.trim() !== "") dirtyDuringRun = true;
    console.log(
      `[t+${Date.now() - start}ms] status=${v.status} attempt=${v.attempt}/${v.maxAttempts}`,
      `checks=${JSON.stringify(v.checks.map((c) => ({ n: c.name, p: c.passed })))}`,
      `policy=${JSON.stringify(v.policyDecisions)}`,
      `agent=${v.agent ? JSON.stringify(v.agent.rationale).slice(0, 120) : "null"}`,
      `srcCleanDuringRun=${liveStatus.trim() === ""}`,
    );
  }
  if (v.status !== "running" && v.status !== "waiting-for-approval") break;
  await new Promise((r) => setTimeout(r, 150));
}

const v = finalRun.view;
console.log("FINAL_STATUS:", v.status, "stopReason:", v.stopReason, "attempt:", v.attempt);
console.log("FINAL_ERROR:", v.error);
console.log("CHANGED_FILES:", JSON.stringify(v.changedFiles));
console.log("DIFF:\n" + v.diff);
console.log("PROOF:", JSON.stringify(v.proof, null, 2));
console.log("POLICY_DECISIONS:", JSON.stringify(v.policyDecisions, null, 2));
console.log("DIRTY_DURING_RUN:", dirtyDuringRun);
console.log("SOURCE_STATUS_AFTER_RUN:", JSON.stringify(sourceStatus()));

if (finalAction === "accept") {
  const accepted = await acceptLocalRun(session.projectId, started.runId);
  console.log("ACCEPTED:", JSON.stringify(accepted?.accepted));
} else if (finalAction === "discard") {
  const discarded = await discardLocalRun(session.projectId, started.runId);
  console.log("DISCARDED:", discarded?.discarded);
}

console.log("SOURCE_STATUS_FINAL:", JSON.stringify(sourceStatus()));
console.log("BRANCHES_FINAL:", JSON.stringify(branches()));
// Report temp worktree dirs still present (should be cleaned after accept/discard).
try {
  const wt = execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" });
  console.log("WORKTREE_LIST_FINAL:\n" + wt);
} catch {
  console.log("WORKTREE_LIST_FINAL: <failed>");
}
process.exit(0);
