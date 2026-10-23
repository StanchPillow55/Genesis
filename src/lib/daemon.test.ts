import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentBackend } from "./agent";
import { createDaemonClient } from "./daemon-client";
import { startDaemon } from "./daemon";
import { serializeProjectConfig, type ProjectConfig } from "./project-config";

test("proofloopd refuses a non-loopback bind", async () => {
  const root = await scratch();
  await assert.rejects(() => startDaemon({ root, host: "0.0.0.0", port: 0 }), /127\.0\.0\.1/);
  await rm(root, { recursive: true, force: true });
});

test("the daemon ignores a body root, locks a second run, and serves the decision record", async () => {
  const root = await scratch();
  const other = await scratch();
  await writeFile(path.join(root, "marker-a.txt"), "from-a\n");
  await writeFile(path.join(other, "marker-b.txt"), "from-b\n");
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  const backend: AgentBackend = {
    name: "held",
    async proposeStep(context) {
      seen.push(...context.files.map((file) => file.path));
      await gate;
      return { rationale: "Leave it.", actions: [] };
    },
  };
  const daemon = await startDaemon({ root, port: 0, token: "daemon-token", backend });
  const client = createDaemonClient({ baseUrl: daemon.url, token: daemon.token, projectId: daemon.projectId });
  try {
    const missing = await fetch(`${daemon.url}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: daemon.url },
      body: JSON.stringify({ goal: "Fix the currently failing tests." }),
    });
    assert.equal(missing.status, 401);

    const evil = await fetch(`${daemon.url}/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-proofloop-token": daemon.token,
        "x-proofloop-project": daemon.projectId,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ goal: "Fix the currently failing tests." }),
    });
    assert.equal(evil.status, 403);

    const started = await client.startRun("Fix the currently failing tests.");
    assert.equal(started.status, 200);
    const runId = started.body.runId;
    const again = await fetch(`${daemon.url}/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-proofloop-token": daemon.token,
        "x-proofloop-project": daemon.projectId,
        origin: daemon.url,
      },
      body: JSON.stringify({
        goal: "Fix the currently failing tests.",
        root: other,
        path: other,
        cwd: other,
      }),
    });
    assert.equal(again.status, 409);

    release();
    const finished = await waitFor(client, runId);
    assert.equal(finished.view.status, "stopped");
    assert.ok(seen.includes("marker-a.txt"));
    assert.equal(seen.includes("marker-b.txt"), false);
    const decision = await client.decision(runId);
    assert.equal(decision.status, 200);
    assert.equal(decision.body.goal.length > 0, true);
    assert.equal(decision.body.agentId, "held");
    assert.equal(typeof decision.body.budgets.maxAttempts, "number");
    assert.equal(typeof decision.body.budgets.timeCeilingMs, "number");
    assert.equal(typeof decision.body.budgets.tokenCeiling, "number");
    assert.equal("transcript" in decision.body, false);
  } finally {
    release();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("the page API and proofloop run call the daemon instead of hosting a loop", async () => {
  const files = [
    "src/app/api/runs/route.ts",
    "src/app/api/runs/[id]/route.ts",
    "src/lib/headless-run.ts",
    "src/lib/cli.ts",
    "extensions/vscode/extension.js",
    "extensions/vscode/client.js",
  ];
  for (const file of files) {
    const source = await readFile(path.join(process.cwd(), file), "utf8");
    assert.equal(/runProjectLoop|startLocalRun|createIsolation|node:vm/.test(source), false, file);
  }
  const runs = await readFile(path.join(process.cwd(), "src/app/api/runs/route.ts"), "utf8");
  const run = await readFile(path.join(process.cwd(), "src/lib/headless-run.ts"), "utf8");
  assert.match(runs, /createDaemonClient/);
  assert.match(run, /createDaemonClient/);
  assert.match(run, /startDaemon/);
});

test("the VS Code extension is only a client of the daemon", async () => {
  const extension = await readFile(path.join(process.cwd(), "extensions/vscode/extension.js"), "utf8");
  const client = await readFile(path.join(process.cwd(), "extensions/vscode/client.js"), "utf8");
  const manifest = JSON.parse(await readFile(path.join(process.cwd(), "extensions/vscode/package.json"), "utf8"));
  assert.equal(manifest.contributes.views.proofloop[0].id, "proofloop.runs");
  assert.match(extension, /createDaemonClient/);
  assert.match(client, /\/v1\/runs/);
  assert.equal(/runProjectLoop|proposeStep|createIsolation|node:vm/.test(extension), false);
  assert.equal(/runProjectLoop|proposeStep|createIsolation/.test(client), false);
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "proofloop-daemon-"));
  await writeFile(
    path.join(root, "check.js"),
    "process.exit(1);\n",
  );
  const config: ProjectConfig = {
    version: 1,
    agent: { provider: "local", fallback: "local" },
    verify: { commands: ["node check.js"] },
    write: { globs: ["**/*"] },
    delete: "deny",
    attempts: 1,
    accept: "branch",
    budgets: { timeCeilingMs: 600_000, tokenCeiling: 100_000 },
    workflow: null,
  };
  await writeFile(path.join(root, "proofloop.yaml"), serializeProjectConfig(config));
  return root;
}

async function waitFor(
  client: ReturnType<typeof createDaemonClient>,
  runId: string,
): Promise<{ view: { status: string } }> {
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    const run = await client.getRun(runId);
    if (run.status === 200 && run.body.view.status !== "running" && run.body.view.status !== "waiting-for-approval") {
      return run.body;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("The daemon run did not finish.");
}
