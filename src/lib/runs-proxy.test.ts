import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { POST as startRoute } from "../app/api/runs/route";
import { GET as getRoute, POST as controlRoute } from "../app/api/runs/[id]/route";
import type { AgentBackend } from "./agent";
import type { LoopContract } from "./contract";
import { startDaemon } from "./daemon";
import { getSessionRegistry } from "./session-store";

describe("Next project runs proxy to proofloopd", { concurrency: false }, () => {
  test("a project run reports that the daemon is down when no URL is configured", async () => {
    const previous = snapshotEnv();
    const root = await mkdtemp(path.join(tmpdir(), "proofloop-proxy-off-"));
    try {
      clearDaemonEnv();
      const token = "proxy-off-token";
      const projectId = "prj_proxy_off";
      process.env.PROOFLOOP_TOKEN = token;
      process.env.PROOFLOOP_PROJECT_ID = projectId;
      getSessionRegistry().registerProject(root, projectId);
      const response = await startRoute(jsonRequest({ token, projectId, body: { projectId, contract: contract() } }));
      assert.equal(response.status, 503);
      const body = (await response.json()) as { error?: string };
      assert.match(body.error ?? "", /proofloopd/);
    } finally {
      restoreEnv(previous);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("start, pause, and discard go through the daemon and ignore a body root", async () => {
    const previous = snapshotEnv();
    const root = await mkdtemp(path.join(tmpdir(), "proofloop-proxy-on-"));
    const other = await mkdtemp(path.join(tmpdir(), "proofloop-proxy-other-"));
    clearDaemonEnv();
    await writeFile(path.join(root, "marker-a.txt"), "from-a\n");
    await writeFile(path.join(other, "marker-b.txt"), "from-b\n");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    const backend: AgentBackend = {
      name: "proxied",
      async proposeStep(context) {
        seen.push(...context.files.map((file) => file.path));
        await gate;
        return { rationale: "Leave it.", actions: [] };
      },
    };
    const token = "proxy-on-token";
    const daemon = await startDaemon({ root, port: 0, token, backend });
    process.env.PROOFLOOP_TOKEN = token;
    process.env.PROOFLOOP_PROJECT_ID = daemon.projectId;
    process.env.PROOFLOOP_DAEMON_URL = daemon.url;
    try {
      const started = await startRoute(
        jsonRequest({
          token,
          projectId: daemon.projectId,
          body: {
            projectId: daemon.projectId,
            contract: contract(),
            root: other,
            path: other,
            cwd: other,
          },
        }),
      );
      assert.equal(started.status, 200);
      const startedBody = (await started.json()) as { runId?: string };
      assert.ok(startedBody.runId);
      const runId = startedBody.runId;

      const again = await startRoute(
        jsonRequest({
          token,
          projectId: daemon.projectId,
          body: { projectId: daemon.projectId, contract: contract(), root: other },
        }),
      );
      assert.equal(again.status, 409);

      await waitFor(seen, "marker-a.txt");
      assert.equal(seen.includes("marker-b.txt"), false);

      const paused = await controlRoute(
        jsonRequest({
          token,
          projectId: daemon.projectId,
          body: { projectId: daemon.projectId, action: "pause" },
        }),
        { params: Promise.resolve({ id: runId }) },
      );
      assert.equal(paused.status, 200);

      release();
      const finished = await waitUntilStopped(token, daemon.projectId, runId);
      assert.equal(finished.view.status, "stopped");
      assert.equal(finished.view.decision?.agentId, "proxied");
      assert.equal(finished.view.decision && "transcript" in finished.view.decision, false);

      const discarded = await controlRoute(
        jsonRequest({
          token,
          projectId: daemon.projectId,
          body: { projectId: daemon.projectId, action: "discard" },
        }),
        { params: Promise.resolve({ id: runId }) },
      );
      const discardedBody = (await discarded.json()) as { discarded?: boolean };
      assert.equal(discarded.status, 200);
      assert.equal(discardedBody.discarded, true);
    } finally {
      release();
      await daemon.close();
      restoreEnv(previous);
      await rm(root, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });
});

function contract(): LoopContract {
  return {
    goal: "Fix the currently failing tests.",
    maxAttempts: 1,
    policies: { modifyTests: "deny", delete: "deny", editSource: "allow" },
    verifier: { commands: [{ type: "shell", command: "node -e \"process.exit(1)\"" }] },
    uncertainty: null,
  };
}

function jsonRequest(options: { token: string; projectId: string; body: unknown }): Request {
  const headers = new Headers();
  headers.set("host", "127.0.0.1:38471");
  headers.set("origin", "http://127.0.0.1:38471");
  headers.set("content-type", "application/json");
  headers.set("x-proofloop-token", options.token);
  headers.set("x-proofloop-project", options.projectId);
  return new Request("http://127.0.0.1:38471/api/runs", {
    method: "POST",
    headers,
    body: JSON.stringify(options.body),
  });
}

function snapshotEnv() {
  return {
    url: process.env.PROOFLOOP_DAEMON_URL,
    token: process.env.PROOFLOOP_TOKEN,
    project: process.env.PROOFLOOP_PROJECT_ID,
    root: process.env.PROOFLOOP_ROOT,
  };
}

function clearDaemonEnv() {
  delete process.env.PROOFLOOP_DAEMON_URL;
  delete process.env.PROOFLOOP_TOKEN;
  delete process.env.PROOFLOOP_PROJECT_ID;
  delete process.env.PROOFLOOP_ROOT;
}

function restoreEnv(previous: ReturnType<typeof snapshotEnv>) {
  assign("PROOFLOOP_DAEMON_URL", previous.url);
  assign("PROOFLOOP_TOKEN", previous.token);
  assign("PROOFLOOP_PROJECT_ID", previous.project);
  assign("PROOFLOOP_ROOT", previous.root);
}

function assign(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function waitFor(seen: string[], pathName: string) {
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    if (seen.includes(pathName)) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`The daemon did not read ${pathName}.`);
}

async function waitUntilStopped(token: string, projectId: string, runId: string) {
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    const headers = new Headers();
    headers.set("host", "127.0.0.1:38471");
    headers.set("origin", "http://127.0.0.1:38471");
    headers.set("x-proofloop-token", token);
    headers.set("x-proofloop-project", projectId);
    const response = await getRoute(
      new Request(`http://127.0.0.1:38471/api/runs/${runId}`, { headers }),
      { params: Promise.resolve({ id: runId }) },
    );
    if (response.status === 200) {
      const body = (await response.json()) as {
        view: { status: string; decision: { agentId: string } | null };
      };
      if (body.view.status !== "running" && body.view.status !== "waiting-for-approval") return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("The proxied run did not finish.");
}
