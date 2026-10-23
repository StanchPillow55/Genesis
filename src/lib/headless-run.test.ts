import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentBackend } from "./agent";
import { readProofFile, replayDecisionRecord } from "./decision-record";
import { runHeadless } from "./headless-run";
import { serializeProjectConfig, type ProjectConfig } from "./project-config";

test("proofloop run proves in a worktree, writes a proof file, and leaves the checkout clean", async () => {
  const root = await initRepo("broken\n");
  try {
    const backend: AgentBackend = {
      name: "fix-note",
      async proposeStep() {
        return {
          rationale: "Clear the broken marker.",
          actions: [{ type: "write", path: "note.txt", contents: "fixed\n" }],
        };
      },
    };
    const outcome = await runHeadless({
      root,
      goal: "Fix the currently failing tests.",
      backend,
    });
    assert.equal(outcome.code, 0);
    assert.equal(outcome.status, "proved");
    assert.match(outcome.branch ?? "", /^proofloop\/.+-all-tests-pass$/);
    assert.ok(outcome.proofFile);
    const record = readProofFile(outcome.proofFile ?? "");
    assert.equal(record.status, "proved");
    assert.equal(record.agentId, "fix-note");
    assert.equal(record.verifierResults.at(-1)?.exitCode, 0);
    assert.equal(record.budgets.maxAttempts, 2);
    assert.ok(record.budgets.timeCeilingMs > 0);
    assert.ok(record.budgets.tokenCeiling > 0);
    assert.equal(
      record.gitRevision,
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    );
    const replay = replayDecisionRecord(JSON.stringify(record));
    assert.equal(replay.record.id, record.id);
    assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "broken\n");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }), "");
    assert.equal(
      execFileSync("git", ["show", `${outcome.branch}:note.txt`], { cwd: root, encoding: "utf8" }),
      "fixed\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed headless run discards the worktree and still writes the proof file", async () => {
  const root = await initRepo("broken\n");
  try {
    const backend: AgentBackend = {
      name: "idle",
      async proposeStep() {
        return { rationale: "Leave it.", actions: [] };
      },
    };
    const outcome = await runHeadless({
      root,
      goal: "Fix the currently failing tests.",
      backend,
    });
    assert.equal(outcome.code, 1);
    assert.equal(outcome.status, "stopped");
    assert.equal(outcome.branch, null);
    assert.equal(outcome.record?.status, "stopped");
    assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "broken\n");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }), "");
    assert.equal(execFileSync("git", ["branch", "--list", "proofloop/*"], { cwd: root, encoding: "utf8" }).trim(), "");
    assert.ok(outcome.proofFile);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("apply-uncommitted is the opt-in that changes the current checkout", async () => {
  const root = await initRepo("broken\n");
  try {
    const backend: AgentBackend = {
      name: "fix-note",
      async proposeStep() {
        return {
          rationale: "Clear the broken marker.",
          actions: [{ type: "write", path: "note.txt", contents: "fixed\n" }],
        };
      },
    };
    const outcome = await runHeadless({
      root,
      goal: "Fix the currently failing tests.",
      backend,
      accept: "apply-uncommitted",
    });
    assert.equal(outcome.code, 0);
    assert.equal(outcome.branch, null);
    assert.equal(await readFile(path.join(root, "note.txt"), "utf8"), "fixed\n");
    assert.match(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }), /note\.txt/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function initRepo(note: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "proofloop-headless-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: root });
  git(["init", "-b", "main"]);
  git(["config", "user.email", "proofloop@example.com"]);
  git(["config", "user.name", "ProofLoop"]);
  await writeFile(
    path.join(root, "check.js"),
    "const fs = require('fs');\nconst text = fs.readFileSync('note.txt', 'utf8');\nif (text.includes('broken')) process.exit(1);\n",
  );
  await writeFile(path.join(root, "note.txt"), note);
  const config: ProjectConfig = {
    version: 1,
    agent: { provider: "local", fallback: "local" },
    verify: { commands: ["node check.js"] },
    write: { globs: ["**/*"] },
    delete: "deny",
    attempts: 2,
    accept: "branch",
    budgets: { timeCeilingMs: 600_000, tokenCeiling: 100_000 },
    workflow: null,
  };
  await writeFile(path.join(root, "proofloop.yaml"), serializeProjectConfig(config));
  git(["add", "check.js", "note.txt", "proofloop.yaml"]);
  git(["commit", "-m", "init"]);
  return root;
}
