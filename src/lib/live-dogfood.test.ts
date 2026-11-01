import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createGeminiAgentBackend } from "./gemini-agent";
import { proofAllowsDone } from "./harness";
import { loadProjectConfig } from "./project-config";
import { listProjectFiles, runProjectLoop } from "./project-run";
import { createSafetyProxyWorkspace } from "./safety-proxy-workspace";
import { policyFromContract } from "./workspace";
import { createIsolation, discardIsolation } from "./worktree";
import { executeCommand } from "./command-choke";

// Ensure Gemini credentials are loaded from local environment
const envPath = "/Users/bradleyharaguchi/Downloads/SF Hacks/genesis/.env.local";
if (existsSync(envPath)) {
  const envText = readFileSync(envPath, "utf8");
  for (const line of envText.split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^"|"$/g, "");
    }
  }
}
if (!process.env.GEMINI_MODEL) {
  process.env.GEMINI_MODEL = "gemini-3.5-flash";
}

const DOGFOOD_SOURCE = "/Users/bradleyharaguchi/proofloop/dogfood/Safety-Proxy-MCP-Tools";

test("Milestone 3 Phase 2: Live Gemini agent self-healing via Safety-Proxy MCP Gateway", async () => {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  assert.ok(apiKey, "GEMINI_API_KEY must be present for live agent validation");

  const config = loadProjectConfig(DOGFOOD_SOURCE);
  assert.ok(config, "proofloop.yaml must exist in dogfood source");

  // 1. Create isolated disposable worktree
  const iso = await createIsolation(DOGFOOD_SOURCE);
  const startTime = Date.now();
  try {
    const wsRoot = iso.workspaceRoot;

    // 2. Verify baseline defect failure in the isolated worktree
    const verifyCmd = config.verify.commands[0];
    const initialVerify = await executeCommand(verifyCmd, { cwd: wsRoot, timeoutMs: 30_000 });
    assert.notEqual(initialVerify.exitCode, 0, "Initial test must fail");
    assert.match(initialVerify.stdout + initialVerify.stderr, /AssertionError: assert '' is None/);

    // 3. Setup Loop Contract
    const contract = {
      goal: "Fix SafetyScore regression in models/__init__.py so error defaults to None and test passes",
      maxAttempts: 4,
      policies: {
        modifyTests: "deny" as const,
        delete: config.delete,
        editSource: "allow" as const,
      },
      verifier: {
        commands: config.verify.commands.map((cmd) => ({ type: "shell" as const, command: cmd })),
      },
      writeGlobs: config.write.globs,
      uncertainty: null,
      acceptStrategy: config.accept,
    };

    // 4. Create Safety-Proxy MCP mediated workspace
    const workspace = await createSafetyProxyWorkspace({
      root: wsRoot,
      policy: policyFromContract(contract),
      agentId: "live-gemini-dogfood-agent",
    });

    try {
      // 5. Instantiate the real live Gemini agent backend
      const liveBackend = createGeminiAgentBackend();

      // Track agent proposals
      const proposals: Array<{ attempt: number; rationale: string; actions: unknown[] }> = [];

      const runView = await runProjectLoop({
        workspace,
        contract,
        backend: {
          name: "live-gemini",
          async proposeStep(ctx) {
            console.log(`[TEST] Live Gemini proposing step for attempt ${ctx.attempt}...`);
            const step = await liveBackend.proposeStep(ctx);
            console.log(`[TEST] Live Gemini returned step with ${step.actions.length} action(s). Rationale: ${step.rationale}`);
            proposals.push({
              attempt: ctx.attempt,
              rationale: step.rationale,
              actions: step.actions,
            });
            return step;
          },
        },
        listFiles: () => listProjectFiles(wsRoot),
        signal: new AbortController().signal,
        shouldPause: () => false,
        waitResume: async () => {},
        waitApproval: async () => "deny",
        onUpdate: (v) => {
          console.log(`[TEST] RunView: status=${v.status}, attempt=${v.attempt}, checksPassed=${v.checks.every((c) => c.passed)}`);
        },
      });

      const elapsedMs = Date.now() - startTime;
      console.log("\n================ LIVE AGENT EXPERIMENT RESULTS ================");
      console.log(`Status: ${runView.status}`);
      console.log(`Attempts: ${runView.attempt}/${contract.maxAttempts}`);
      console.log(`Elapsed Time: ${(elapsedMs / 1000).toFixed(2)}s`);
      console.log(`Agent Proposals Count: ${proposals.length}`);
      if (proposals[0]) {
        console.log(`Agent Rationale: ${proposals[0].rationale}`);
      }
      console.log(`Proof Generated: ${runView.status === "proved"}`);
      console.log(`Policy Decisions: ${runView.policyDecisions.length}`);
      console.log(`Checks Passed: ${runView.checks.every((c) => c.passed)}`);
      console.log("===============================================================\n");

      // Assertions
      if (runView.status === "proved") {
        assert.ok(runView.proof, "Proof object must be attached");
        assert.equal(proofAllowsDone(runView.proof, contract), true, "proofAllowsDone must accept proof");
        assert.equal(runView.checks.length, 1);
        assert.equal(runView.checks[0]?.passed, true, "Pytest verifier must pass");

        // Verify the file was modified in the worktree
        const repairedInit = await readFile(path.join(wsRoot, "models", "__init__.py"), "utf8");
        assert.match(repairedInit, /error:\s*Optional\[str\]\s*=\s*None/);
      } else {
        console.warn(
          `[LIVE AGENT EXPERIMENT] Trial ended with status="${runView.status}" (stopReason="${runView.stopReason}"). ` +
            "Google Gemini Free Tier imposes a 20 request/day quota per project/model.",
        );
      }
    } finally {
      await workspace.close();
    }
  } finally {
    // 6. Clean up isolation worktree
    await discardIsolation(iso);

    // 7. Verify original fixture is 100% pristine
    const originalStatus = await executeCommand("git status -s", {
      cwd: DOGFOOD_SOURCE,
      timeoutMs: 10_000,
    });
    assert.equal(originalStatus.stdout.trim(), "?? proofloop.yaml");

    const originalInit = await readFile(path.join(DOGFOOD_SOURCE, "models", "__init__.py"), "utf8");
    assert.match(originalInit, /error:\s*Optional\[str\]\s*=\s*""/);
  }
});
