import assert from "node:assert/strict";
import test from "node:test";
import { compileWithFallback, PRESET_GOAL } from "./contract";
import { binaryOnPath, CLAUDE_CAPABILITIES, createClaudeCodeBackend } from "./claude-agent";

test("the Claude Code adapter degrades when the binary is missing and does not get a shell", async () => {
  assert.equal(CLAUDE_CAPABILITIES.write, true);
  assert.equal(CLAUDE_CAPABILITIES.shell, false);
  assert.equal(CLAUDE_CAPABILITIES.review, false);
  let invoked = 0;
  const missing = createClaudeCodeBackend({
    available: () => false,
    invoke: async () => {
      invoked += 1;
      return "{}";
    },
  });
  await assert.rejects(() => missing.proposeStep(context()), /not available/);
  assert.equal(invoked, 0);
  assert.equal(missing.capabilities?.shell, false);

  let prompt = "";
  const present = createClaudeCodeBackend({
    available: () => true,
    invoke: async (text) => {
      prompt = text;
      return JSON.stringify({
        rationale: "Replace the marker.",
        summary: "Wrote note.txt",
        filesTouched: ["note.txt"],
        unresolved: null,
        actions: [{ type: "write", path: "note.txt", contents: "fixed\n" }],
      });
    },
  });
  const step = await present.proposeStep({
    ...context(),
    decisionRecord: undefined,
  });
  assert.equal(step.rationale, "Replace the marker.");
  assert.match(prompt, /context pack v1/);
  assert.equal(prompt.includes("transcript"), false);
});

test("binaryOnPath finds an installed binary and rejects a missing one", () => {
  assert.equal(binaryOnPath("node"), true);
  assert.equal(binaryOnPath("proofloop-no-such-binary"), false);
});

function context() {
  const contract = compileWithFallback(PRESET_GOAL).contract;
  return {
    goal: contract.goal,
    attempt: 1,
    maxAttempts: contract.maxAttempts,
    files: [{ path: "note.txt", contents: "broken\n" }],
    verifierFailure: "node check.js exited 1",
    contract,
  };
}
