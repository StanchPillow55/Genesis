import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AgentBackend } from "./agent";
import { authorizeRequest, createLaunchToken } from "./api-guard";
import { createClaudeCodeBackend } from "./claude-agent";
import { parseContract, type LoopContract } from "./contract";
import type { Critic } from "./critic";
import { hideProofArtifacts, writeProofFile } from "./decision-record";
import { PROJECT_HEADER } from "./local-api";
import { createRoutedAgentBackend } from "./model-route";
import { compileForProject } from "./project-compile";
import {
  agentRoute,
  loadProjectConfig,
  DEFAULT_TIME_CEILING_MS,
  DEFAULT_TOKEN_CEILING,
  type ProjectConfig,
} from "./project-config";
import {
  acceptLocalRun,
  decideLocalRun,
  discardLocalRun,
  getLocalRun,
  pauseLocalRun,
  resumeLocalRun,
  startLocalRun,
  stopLocalRun,
  type RunRecord,
} from "./run-registry";
import { createProjectId, canonicalizeRoot } from "./session";
import { getSessionRegistry } from "./session-store";

export type DaemonHandle = {
  url: string;
  port: number;
  token: string;
  projectId: string;
  close: () => Promise<void>;
};

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export async function startDaemon(options: {
  root: string;
  host?: string;
  port?: number;
  token?: string;
  projectId?: string;
  backend?: AgentBackend;
  critic?: Critic;
}): Promise<DaemonHandle> {
  const host = options.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) {
    throw new Error("proofloopd only binds to 127.0.0.1.");
  }
  const bindHost = host === "localhost" || host === "::1" ? "127.0.0.1" : host;
  const root = canonicalizeRoot(options.root);
  const token = options.token ?? createLaunchToken();
  const projectId = options.projectId ?? createProjectId();
  getSessionRegistry().registerProject(root, projectId);
  const locks = new Map<string, string>();
  const timers = new Set<ReturnType<typeof setInterval>>();

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "The daemon request failed.";
      send(res, 500, { error: message });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("proofloopd did not bind a port.");
  }
  const port = address.port;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const hostHeader = req.headers.host ?? `${bindHost}:${port}`;
    const url = new URL(req.url ?? "/", `http://${hostHeader}`);
    const body = req.method === "GET" || req.method === "HEAD" ? {} : await readBody(req);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const request = new Request(url, { method: req.method, headers });
    const requestedProject = headerProject(req) ?? (typeof body.projectId === "string" ? body.projectId : null);
    const auth = authorizeRequest(request, requestedProject, token);
    if (!auth.ok) {
      send(res, auth.status, { error: auth.error });
      return;
    }
    if (auth.session.projectId !== projectId) {
      send(res, 403, { error: "Unknown project." });
      return;
    }
    const sessionRoot = auth.session.root;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1" || parts[1] !== "runs") {
      send(res, 404, { error: "Unknown daemon route." });
      return;
    }
    if (req.method === "POST" && parts.length === 2) {
      await start(res, body, sessionRoot);
      return;
    }
    const runId = typeof parts[2] === "string" ? decodeURIComponent(parts[2]) : "";
    if (!runId) {
      send(res, 404, { error: "Unknown daemon route." });
      return;
    }
    const action = parts[3];
    if (req.method === "GET" && parts.length === 3) {
      const run = getLocalRun(projectId, runId);
      if (!run) {
        send(res, 404, { error: "Unknown run." });
        return;
      }
      remember(sessionRoot, runId);
      send(res, 200, run);
      return;
    }
    if (req.method === "GET" && action === "decision") {
      const run = getLocalRun(projectId, runId);
      if (!run?.view.decision) {
        send(res, 404, { error: "This run has no decision record yet." });
        return;
      }
      remember(sessionRoot, runId);
      send(res, 200, run.view.decision);
      return;
    }
    if (req.method !== "POST" || parts.length !== 4) {
      send(res, 404, { error: "Unknown daemon route." });
      return;
    }
    if (action === "approval") {
      const decision = body.decision;
      if (decision !== "allow" && decision !== "deny") {
        send(res, 400, { error: "Approval needs allow or deny." });
        return;
      }
      const run = decideLocalRun(projectId, runId, decision);
      if (!run) {
        send(res, 404, { error: "Unknown run." });
        return;
      }
      send(res, 200, run);
      return;
    }
    if (action === "pause" || action === "resume" || action === "stop") {
      const run =
        action === "pause"
          ? pauseLocalRun(projectId, runId)
          : action === "resume"
            ? resumeLocalRun(projectId, runId)
            : stopLocalRun(projectId, runId);
      if (!run) {
        send(res, 404, { error: "Unknown run." });
        return;
      }
      remember(sessionRoot, runId);
      send(res, 200, run);
      return;
    }
    if (action === "accept" || action === "discard") {
      try {
        const run =
          action === "accept" ? await acceptLocalRun(projectId, runId) : await discardLocalRun(projectId, runId);
        if (!run) {
          send(res, 404, { error: "Unknown run." });
          return;
        }
        remember(sessionRoot, runId);
        send(res, 200, run);
      } catch (error) {
        const message = error instanceof Error ? error.message : "The run could not be updated.";
        send(res, 400, { error: message });
      }
      return;
    }
    send(res, 404, { error: "Unknown daemon route." });
  }

  async function start(res: ServerResponse, body: Record<string, unknown>, sessionRoot: string) {
    if (busy()) {
      send(res, 409, { error: "A run is already active for this project." });
      return;
    }
    const config = loadProjectConfig(sessionRoot);
    let contract: LoopContract;
    try {
      contract = contractFrom(body, config);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The run could not read that contract.";
      send(res, 400, { error: message });
      return;
    }
    if (contract.uncertainty) {
      send(res, 400, { error: contract.uncertainty });
      return;
    }
    const session = getSessionRegistry().resolve(projectId);
    if (!session) {
      send(res, 403, { error: "Unknown project." });
      return;
    }
    const run = await startLocalRun({
      session,
      contract,
      backend: options.backend ?? backendFor(config),
      critic: options.critic,
      budgets: {
        timeCeilingMs: config?.budgets?.timeCeilingMs ?? DEFAULT_TIME_CEILING_MS,
        tokenCeiling: config?.budgets?.tokenCeiling ?? DEFAULT_TOKEN_CEILING,
      },
    });
    locks.set(projectId, run.runId);
    watch(sessionRoot, run.runId);
    send(res, 200, publicRun(run));
  }

  function busy(): boolean {
    const runId = locks.get(projectId);
    if (!runId) return false;
    const run = getLocalRun(projectId, runId);
    if (!run) {
      locks.delete(projectId);
      return false;
    }
    if (run.view.status === "running" || run.view.status === "waiting-for-approval") return true;
    locks.delete(projectId);
    return false;
  }

  function release(runId: string) {
    if (locks.get(projectId) === runId) locks.delete(projectId);
  }

  function remember(sessionRoot: string, runId: string) {
    const run = getLocalRun(projectId, runId);
    if (!run) return;
    const settled = run.view.status !== "running" && run.view.status !== "waiting-for-approval";
    if (!settled) return;
    release(runId);
    if (!run.view.decision) return;
    try {
      hideProofArtifacts(sessionRoot);
      writeProofFile(sessionRoot, run.view.decision);
    } catch {
      // The HTTP client can still read the record from the daemon.
    }
  }

  function watch(sessionRoot: string, runId: string) {
    const started = Date.now();
    const timer = setInterval(() => {
      const run = getLocalRun(projectId, runId);
      if (!run) {
        clearInterval(timer);
        timers.delete(timer);
        return;
      }
      const settled = run.view.status !== "running" && run.view.status !== "waiting-for-approval";
      if (!settled && Date.now() - started < 30 * 60_000) return;
      clearInterval(timer);
      timers.delete(timer);
      release(runId);
      if (run.view.decision) {
        try {
          hideProofArtifacts(sessionRoot);
          writeProofFile(sessionRoot, run.view.decision);
        } catch {
          // The HTTP client can still read the record from the daemon.
        }
      }
    }, 50);
    timers.add(timer);
    timer.unref?.();
  }

  return {
    url: `http://${bindHost}:${port}`,
    port,
    token,
    projectId,
    close: () => {
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function contractFrom(body: Record<string, unknown>, config: ProjectConfig | null): LoopContract {
  let contract: LoopContract;
  if (body.contract !== undefined) {
    contract = parseContract(body.contract);
  } else {
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (!goal) throw new Error("Write a goal before starting a run.");
    contract = compileForProject({ goal, kind: "project", config, model: null }).contract;
  }
  if (body.accept === "branch" || body.accept === "apply-uncommitted") {
    contract = { ...contract, acceptStrategy: body.accept };
  }
  return contract;
}

function backendFor(config: ProjectConfig | null): AgentBackend {
  if (config?.workflow?.implementer === "claude") return createClaudeCodeBackend();
  return createRoutedAgentBackend({
    order: agentRoute(config?.agent ?? { provider: "gemini", fallback: "open" }),
  });
}

function publicRun(run: RunRecord): RunRecord {
  return {
    runId: run.runId,
    projectId: run.projectId,
    view: run.view,
    accepted: run.accepted,
    discarded: run.discarded,
    gateway: run.gateway,
  };
}

function headerProject(req: IncomingMessage): string | null {
  const value = req.headers[PROJECT_HEADER];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > 1_000_000) throw new Error("The daemon body is too large.");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = { ...(parsed as Record<string, unknown>) };
  delete record.root;
  delete record.path;
  delete record.cwd;
  delete record.filesystem;
  return record;
}
