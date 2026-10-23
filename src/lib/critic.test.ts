import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createDeterministicCritic, createOpenCritic } from "./critic";
import type { ModelTextClient } from "./model-client";

test("the deterministic critic accepts a passing diff and objects otherwise", async () => {
  const critic = createDeterministicCritic();
  assert.equal(critic.capabilities.write, false);
  assert.equal(critic.capabilities.shell, false);
  assert.equal(critic.capabilities.review, true);
  const root = await mkdtemp(path.join(tmpdir(), "proofloop-critic-"));
  await writeFile(path.join(root, "keep.txt"), "same\n");
  const before = await readdir(root);

  const accepted = await critic.review({
    goal: "all tests pass",
    diff: "diff --git a/note.txt b/note.txt\n+fixed\n",
    verifierResults: [{ command: "node check.js", exitCode: 0 }],
  });
  assert.equal(accepted.decision, "accept");
  assert.deepEqual(accepted.objections, []);

  const failed = await critic.review({
    goal: "all tests pass",
    diff: "diff --git a/note.txt b/note.txt\n+fixed\n",
    verifierResults: [{ command: "node check.js", exitCode: 1 }],
  });
  assert.equal(failed.decision, "object");
  assert.equal(failed.objections[0]?.code, "verifier-failed");

  const empty = await critic.review({
    goal: "all tests pass",
    diff: "   ",
    verifierResults: [{ command: "node check.js", exitCode: 0 }],
  });
  assert.equal(empty.decision, "object");
  assert.ok(empty.objections.some((entry) => entry.code === "empty-diff"));
  assert.deepEqual(await readdir(root), before);
});

test("a failed open reviewer objects and does not count as accept", async () => {
  const calls: string[] = [];
  const down: ModelTextClient = {
    provider: "open",
    model: "llama3.1",
    apiKey: "open-local-token",
    async complete() {
      calls.push("open");
      throw new Error("open down");
    },
  };
  const critic = createOpenCritic(down);
  const verdict = await critic.review({
    goal: "all tests pass",
    diff: "+fixed\n",
    verifierResults: [{ command: "npm test", exitCode: 0 }],
  });
  assert.deepEqual(calls, ["open"]);
  assert.equal(verdict.decision, "object");
  assert.equal(verdict.objections[0]?.code, "model-failed");
  assert.equal(critic.capabilities.write, false);

  const blank = createOpenCritic({
    provider: "open",
    model: "llama3.1",
    apiKey: null,
    async complete() {
      return "   ";
    },
  });
  const empty = await blank.review({
    goal: "all tests pass",
    diff: "+fixed\n",
    verifierResults: [{ command: "npm test", exitCode: 0 }],
  });
  assert.equal(empty.decision, "object");
});
