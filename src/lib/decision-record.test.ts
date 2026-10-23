import assert from "node:assert/strict";
import test from "node:test";
import type { AgentBackend } from "./agent";
import type { LoopContract } from "./contract";
import { createDecisionRecord, loadDecisionRecord, replayDecisionRecord, writeProofFile, readProofFile } from "./decision-record";
import { runProjectLoop } from "./project-run";
import { policyFromContract, createMemoryWorkspace } from "./workspace";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("replay reconstructs a decision record and drops transcripts", () => {
  const record = createDecisionRecord({
    version: 1,
    id: "proof_abc",
    goal: "all tests pass",
    gitRevision: "abc1234",
    verifierResults: [{ command: "node check.js", exitCode: 0 }],
    policyDecisions: [{ action: "write note.txt", decision: "allow", detail: "The contract allows this edit." }],
    agentId: "fix-note",
    budgets: {
      maxAttempts: 4,
      attemptCount: 1,
      timeCeilingMs: 600_000,
      elapsedMs: 12,
      tokenCeiling: 100_000,
      tokensConsumed: 40,
    },
    critic: { decision: "accept", objections: [] },
    status: "proved",
    stopReason: null,
  });
  const replay = replayDecisionRecord(
    JSON.stringify({ ...record, transcript: "the model said it was done" }),
  );
  assert.equal(replay.record.gitRevision, "abc1234");
  assert.equal(replay.record.budgets.maxAttempts, 4);
  assert.equal(replay.record.budgets.timeCeilingMs, 600_000);
  assert.equal(replay.record.budgets.tokenCeiling, 100_000);
  assert.equal(replay.record.agentId, "fix-note");
  assert.equal("transcript" in replay.record, false);
  assert.match(replay.summary, /proved all tests pass @ abc1234/);
  assert.equal(JSON.stringify(replay.record).includes("the model said it was done"), false);
});

test("a time ceiling or a token ceiling stops the loop before another model call", async () => {
  const contract: LoopContract = {
    goal: "Fix the currently failing tests.",
    maxAttempts: 4,
    policies: { modifyTests: "deny", delete: "deny", editSource: "allow" },
    verifier: { commands: [{ type: "shell", command: "node check.js" }] },
    uncertainty: null,
  };
  let calls = 0;
  const backend: AgentBackend = {
    name: "should-not-run",
    async proposeStep() {
      calls += 1;
      return { rationale: "no", actions: [] };
    },
  };
  const workspace = () =>
    createMemoryWorkspace({
      files: { "note.txt": "broken\n" },
      policy: policyFromContract(contract),
      shell: async (command) => ({ command, exitCode: 1, stdout: "", stderr: "fail", timedOut: false }),
    });
  const timed = await runProjectLoop({
    workspace: workspace(),
    contract,
    backend,
    signal: new AbortController().signal,
    shouldPause: () => false,
    waitResume: async () => {},
    waitApproval: async () => "deny",
    onUpdate: () => {},
    budgets: { timeCeilingMs: 0, tokenCeiling: 100_000 },
    gitRevision: "rev",
  });
  assert.equal(timed.stopReason, "time-ceiling");
  assert.equal(timed.decision?.budgets.timeCeilingMs, 0);
  assert.equal(timed.decision?.gitRevision, "rev");
  assert.equal(calls, 0);

  const capped = await runProjectLoop({
    workspace: workspace(),
    contract,
    backend,
    signal: new AbortController().signal,
    shouldPause: () => false,
    waitResume: async () => {},
    waitApproval: async () => "deny",
    onUpdate: () => {},
    budgets: { timeCeilingMs: 600_000, tokenCeiling: 1 },
  });
  assert.equal(capped.stopReason, "token-ceiling");
  assert.equal(capped.decision?.budgets.tokenCeiling, 1);
  assert.equal(calls, 0);
  assert.equal(capped.status, "stopped");
  assert.equal(capped.proof, null);
});

test("a proof file round-trips through the loader", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "proofloop-proof-"));
  try {
    const record = loadDecisionRecord(
      JSON.stringify({
        version: 1,
        id: "proof_disk",
        goal: "all tests pass",
        gitRevision: null,
        verifierResults: [],
        policyDecisions: [],
        agentId: "local",
        budgets: {
          maxAttempts: 2,
          attemptCount: 0,
          timeCeilingMs: 10,
          elapsedMs: 0,
          tokenCeiling: 20,
          tokensConsumed: 0,
        },
        critic: null,
        status: "stopped",
        stopReason: "max-attempts",
        transcript: "do not keep",
      }),
    );
    const file = writeProofFile(root, record);
    assert.match(file, /\.proofloop\/proofs\/proof_disk\.json$/);
    assert.equal(readProofFile(file).id, "proof_disk");
    assert.equal("transcript" in readProofFile(file), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
