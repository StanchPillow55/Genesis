import assert from "node:assert/strict";
import test from "node:test";
import type { AgentBackend, AgentContext } from "./agent";
import { compileWithFallback, PRESET_GOAL } from "./contract";
import { createDeterministicCritic } from "./critic";
import { createDecisionRecord } from "./decision-record";
import { parseProjectConfig } from "./project-config";
import { parseWorkflowYaml, runWorkflow } from "./workflow";

test("the yaml workflow runs implement, then verify, then review", async () => {
  const workflow = parseWorkflowYaml(`steps:
  - implement
  - verify
  - review
implementer: claude
`);
  assert.deepEqual(workflow.steps, ["implement", "verify", "review"]);
  const seen: AgentContext[] = [];
  const order: string[] = [];
  const implementer: AgentBackend = {
    name: "claude-code",
    capabilities: { write: true, shell: false, review: false },
    async proposeStep(context) {
      seen.push(context);
      order.push("implement");
      return {
        rationale: "Write the fix.",
        actions: [{ type: "write", path: "note.txt", contents: "fixed\n" }],
      };
    },
  };
  const contract = compileWithFallback(PRESET_GOAL).contract;
  const record = createDecisionRecord({
    version: 1,
    id: "proof_flow",
    goal: contract.goal,
    gitRevision: "abc",
    verifierResults: [{ command: "npm test", exitCode: 1 }],
    policyDecisions: [],
    agentId: "none",
    budgets: {
      maxAttempts: contract.maxAttempts,
      attemptCount: 0,
      timeCeilingMs: 1_000,
      elapsedMs: 0,
      tokenCeiling: 1_000,
      tokensConsumed: 0,
    },
    critic: null,
    status: "running",
    stopReason: null,
  });
  const result = await runWorkflow({
    workflow,
    record,
    contract,
    files: [{ path: "note.txt", contents: "broken\n" }],
    diff: "+fixed\n",
    implementer,
    apply: async () => {
      order.push("apply");
    },
    verify: async (current) => {
      order.push("verify");
      assert.equal(current.agentId, "claude-code");
      assert.equal("transcript" in current, false);
      return [{ command: "npm test", exitCode: 0 }];
    },
    reviewer: createDeterministicCritic(),
  });
  order.push("review");
  assert.deepEqual(order, ["implement", "apply", "verify", "review"]);
  assert.equal(result.order.join(","), "implement,verify,review");
  assert.equal(result.record.critic?.decision, "accept");
  assert.equal(result.record.verifierResults[0]?.exitCode, 0);
  assert.equal(seen[0]?.decisionRecord?.id, "proof_flow");
  assert.equal(seen[0] && "transcript" in seen[0], false);
  assert.equal(implementer.capabilities?.shell, false);
});

test("parallel or reordered workflow steps are rejected", () => {
  assert.throws(() => parseWorkflowYaml("steps:\n  - implement\n  - implement\n"), /Parallel/);
  assert.throws(
    () => parseWorkflowYaml("steps:\n  - review\n  - verify\n  - implement\n"),
    /implement, verify, review/,
  );
  const parsed = parseProjectConfig(`version: 1
agent:
  provider: local
  fallback: local
verify:
  commands:
    - npm test
write:
  globs:
    - "**/*"
delete: deny
attempts: 2
accept: branch
workflow:
  steps:
    - implement
    - verify
    - review
  implementer: claude
budgets:
  timeCeilingMs: 1000
  tokenCeiling: 50
`);
  assert.equal(parsed.workflow?.implementer, "claude");
  assert.equal(parsed.budgets.timeCeilingMs, 1000);
  assert.equal(parsed.budgets.tokenCeiling, 50);
});
