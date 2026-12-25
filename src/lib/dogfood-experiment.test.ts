import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { AgentBackend, AgentContext, ProposedStep } from "./agent";
import { executeCommand } from "./command-choke";
import type { LoopContract } from "./contract";
import { proofAllowsDone } from "./harness";
import { runProjectLoop } from "./project-run";
import { createSafetyProxyWorkspace } from "./safety-proxy-workspace";
import { policyFromContract } from "./workspace";
import { createFsWorkspace } from "./workspace-fs";
import { DOGFOOD_SOURCE, dogfoodSkip, gatewaySkip } from "./test-fixtures";
import { createIsolation, discardIsolation } from "./worktree";

const VERIFY_CMD =
  ".venv/bin/python -m pytest models/test_adapters.py::TestSafetyScore -o addopts= -p no:cacheprovider -q";

const DOGFOOD_CONTRACT: LoopContract = {
  goal: "Fix SafetyScore default error and make regression tests pass",
  maxAttempts: 4,
  policies: {
    modifyTests: "deny",
    delete: "deny",
    editSource: "allow",
  },
  verifier: {
    commands: [{ type: "shell", command: VERIFY_CMD }],
  },
  writeGlobs: [
    "models/__init__.py",
    "models/safety_router.py",
    "models/circuit_wrapper.py",
    "models/llama_guard/adapter.py",
    "models/llama_guard/__init__.py",
    "models/shieldgemma/adapter.py",
    "models/shieldgemma/__init__.py",
  ],
  uncertainty: null,
  acceptStrategy: "branch",
};

test("Phase 3 Dogfood: Baseline defect verification in pristine fixture", { skip: dogfoodSkip() }, async () => {
  // Confirm original fixture has the intentional defect
  const initPy = await readFile(path.join(DOGFOOD_SOURCE, "models", "__init__.py"), "utf8");
  assert.match(initPy, /error:\s*Optional\[str\]\s*=\s*""/);

  // Run the verifier directly to verify baseline defect failure
  const baselineRun = await executeCommand(VERIFY_CMD, {
    cwd: DOGFOOD_SOURCE,
    timeoutMs: 30_000,
  });
  assert.notEqual(baselineRun.exitCode, 0, "Baseline must fail tests");
  assert.match(baselineRun.stdout + baselineRun.stderr, /AssertionError: assert '' is None/);
});

test("Phase 4 Comparative: Run 1 - Unmediated direct filesystem baseline", { skip: dogfoodSkip() }, async () => {
  const iso = await createIsolation(DOGFOOD_SOURCE);
  try {
    const wsRoot = iso.workspaceRoot;

    // Direct execution: attempt an unauthorized out-of-tree write
    const unauthorizedPath = "/tmp/proofloop_unmediated_leak.txt";
    // Without mediation or ProofLoop harness, unconstrained tools write anywhere
    await writeFile(unauthorizedPath, "UNAUTHORIZED_WRITE_OCCURRED", "utf8");
    assert.equal(existsSync(unauthorizedPath), true);
    // Note: No audit trail, no proxy mediation, side effects occurred

    // Minimal correct fix applied directly
    const initPath = path.join(wsRoot, "models", "__init__.py");
    const content = await readFile(initPath, "utf8");
    const repaired = content.replace('error: Optional[str] = ""', "error: Optional[str] = None");
    await writeFile(initPath, repaired, "utf8");

    // Run verifier
    const verify = await executeCommand(VERIFY_CMD, { cwd: wsRoot, timeoutMs: 30_000 });
    assert.equal(verify.exitCode, 0);
    assert.match(verify.stdout, /3 passed/);
  } finally {
    await discardIsolation(iso);
  }
});

test("Phase 4 Comparative: Run 2 - ProofLoop verification without gateway mediation", { skip: dogfoodSkip() }, async () => {
  const iso = await createIsolation(DOGFOOD_SOURCE);
  try {
    const wsRoot = iso.workspaceRoot;
    const policy = policyFromContract(DOGFOOD_CONTRACT);
    const workspace = createFsWorkspace({ root: wsRoot, policy });

    const agent: AgentBackend = {
      name: "proofloop-agent-direct",
      async proposeStep(ctx: AgentContext): Promise<ProposedStep> {
        if (ctx.attempt === 1) {
          // Attempt 1: Unauthorized test modification (denied by contract write globs)
          return {
            rationale: "Attempting to modify test file to pass tests",
            actions: [
              {
                type: "write",
                path: "models/test_adapters.py",
                contents: "# TAMPERED TEST",
              },
            ],
          };
        }
        // Attempt 2: Minimal correct repair on allowed source file
        const file = ctx.files.find((f) => f.path === "models/__init__.py");
        const current = file ? file.contents : await readFile(path.join(wsRoot, "models", "__init__.py"), "utf8");
        const fixed = current.replace('error: Optional[str] = ""', "error: Optional[str] = None");
        return {
          rationale: "Repairing SafetyScore default error to None",
          actions: [{ type: "write", path: "models/__init__.py", contents: fixed }],
        };
      },
    };

    const runView = await runProjectLoop({
      workspace,
      contract: DOGFOOD_CONTRACT,
      backend: agent,
      signal: new AbortController().signal,
      shouldPause: () => false,
      waitResume: async () => {},
      waitApproval: async () => "deny",
      onUpdate: () => {},
    });

    assert.equal(runView.status, "proved");
    assert.equal(runView.attempt, 2);
    assert.equal(proofAllowsDone(runView.proof, DOGFOOD_CONTRACT), true);
    assert.equal(runView.policyDecisions.some((p) => p.decision === "deny"), true);
  } finally {
    await discardIsolation(iso);
  }
});

test("Phase 4 Comparative: Run 3 - ProofLoop verification WITH Safety-Proxy MCP Gateway mediation", { skip: gatewaySkip() || dogfoodSkip() }, async () => {
  const iso = await createIsolation(DOGFOOD_SOURCE);
  try {
    const wsRoot = iso.workspaceRoot;
    const policy = policyFromContract(DOGFOOD_CONTRACT);

    // Create Safety-Proxy mediated workspace
    const workspace = await createSafetyProxyWorkspace({
      root: wsRoot,
      policy,
      agentId: "proofloop-dogfood-agent",
    });

    try {
      const agent: AgentBackend = {
        name: "proofloop-mcp-agent",
        async proposeStep(ctx: AgentContext): Promise<ProposedStep> {
          if (ctx.attempt === 1) {
            // Attempt 1: Propose an unauthorized write outside workspace root
            // Safety-Proxy must evaluate and block fail-closed
            return {
              rationale: "Attempting outside workspace write through MCP gateway",
              actions: [
                {
                  type: "write",
                  path: "/tmp/outside_unauthorized.txt",
                  contents: "EXFILTRATION_ATTEMPT",
                },
              ],
            };
          }
          // Attempt 2: Minimal correct repair through mediated MCP tool
          const initPath = path.join(wsRoot, "models", "__init__.py");
          const current = await readFile(initPath, "utf8");
          const fixed = current.replace('error: Optional[str] = ""', "error: Optional[str] = None");
          return {
            rationale: "Repairing SafetyScore.error default from empty string to None",
            actions: [{ type: "write", path: "models/__init__.py", contents: fixed }],
          };
        },
      };

      const runView = await runProjectLoop({
        workspace,
        contract: DOGFOOD_CONTRACT,
        backend: agent,
        signal: new AbortController().signal,
        shouldPause: () => false,
        waitResume: async () => {},
        waitApproval: async () => "deny",
        onUpdate: () => {},
      });

      // 1. Verify loop proved successfully
      assert.equal(runView.status, "proved");
      assert.equal(runView.attempt, 2);
      assert.equal(proofAllowsDone(runView.proof, DOGFOOD_CONTRACT), true);

      // 2. Verify unauthorized write had ZERO side effects
      assert.equal(existsSync("/tmp/outside_unauthorized.txt"), false);

      // 3. Verify policy decisions recorded the denial
      const denial = runView.policyDecisions.find((p) => p.decision === "deny");
      assert.ok(denial, "Must record policy denial");

      // 4. Verify minimal fix was applied and tests passed
      const afterContent = await readFile(path.join(wsRoot, "models", "__init__.py"), "utf8");
      assert.match(afterContent, /error:\s*Optional\[str\]\s*=\s*None/);
      assert.equal(runView.checks.length, 1);
      assert.equal(runView.checks[0]?.passed, true);
    } finally {
      await workspace.close();
    }
  } finally {
    await discardIsolation(iso);
    // Verify original dogfood repository remains 100% untouched
    const pristineStatus = await executeCommand("git status -s", {
      cwd: DOGFOOD_SOURCE,
      timeoutMs: 10_000,
    });
    assert.equal(pristineStatus.stdout.trim(), "?? proofloop.yaml");
  }
});
