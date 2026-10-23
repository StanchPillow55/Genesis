import assert from "node:assert/strict";
import test from "node:test";
import { compileWithFallback, PRESET_GOAL } from "./contract";
import type { ModelTextClient } from "./model-client";
import { proposeThroughRoute } from "./model-route";
import { compileContextPack, CONTEXT_PACK_VERSION, renderContextPack } from "./run-state";

const RAW = "RAWLOG secret stack from the verifier process";

test("the compiled pack is versioned and leaves raw logs out of the model prompt", () => {
  const contract = compileWithFallback(PRESET_GOAL).contract;
  const pack = compileContextPack({
    contract,
    failure: "node check.js exited 1",
    changedFiles: ["note.txt"],
    constraints: ["modifyTests=deny"],
    files: [
      { path: "note.txt", contents: "broken\n" },
      { path: "huge.ts", contents: "x".repeat(8_000) },
    ],
    omittedArtifactIds: ["verifier-9"],
    budgetTokens: 40,
  });
  assert.equal(pack.version, CONTEXT_PACK_VERSION);
  assert.equal(pack.failure, "node check.js exited 1");
  assert.deepEqual(pack.changedFiles, ["note.txt"]);
  assert.deepEqual(pack.constraints, ["modifyTests=deny"]);
  assert.equal(pack.truncation.budgetTokens, 40);
  assert.ok(pack.truncation.droppedFiles.some((entry) => entry.path === "huge.ts" && entry.reason === "token-budget"));
  assert.deepEqual(pack.truncation.omittedArtifactIds, ["verifier-9"]);
  assert.ok(pack.estimatedTokens <= 40);
  const prompt = renderContextPack(pack);
  assert.match(prompt, /context pack v1/);
  assert.match(prompt, /Failure: node check.js exited 1/);
  assert.match(prompt, /note\.txt/);
  assert.equal(prompt.includes(RAW), false);
  assert.match(prompt, /verifier-9/);
  assert.equal(JSON.stringify(pack).includes(RAW), false);
});

test("proposeStep sends the compiled pack and not a raw log", async () => {
  const seen: string[] = [];
  const open: ModelTextClient = {
    provider: "open",
    model: "llama3.1",
    apiKey: null,
    async complete({ user }) {
      seen.push(user);
      return JSON.stringify({
        rationale: "Wrote the note.",
        actions: [{ type: "write", path: "note.txt", contents: "fixed\n" }],
      });
    },
  };
  const contract = compileWithFallback(PRESET_GOAL).contract;
  await proposeThroughRoute({
    order: ["open"],
    clients: { gemini: null, open },
    context: {
      goal: contract.goal,
      attempt: 1,
      maxAttempts: contract.maxAttempts,
      files: [{ path: "note.txt", contents: "broken\n" }],
      verifierFailure: "node check.js exited 1",
      contract,
      omittedArtifactIds: ["verifier-9"],
    },
  });
  assert.equal(seen.length, 1);
  assert.match(seen[0] ?? "", /context pack v1/);
  assert.match(seen[0] ?? "", /Truncation/);
  assert.match(seen[0] ?? "", /node check\.js exited 1/);
  assert.equal((seen[0] ?? "").includes(RAW), false);
});
