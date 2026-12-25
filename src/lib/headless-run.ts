import type { AgentBackend } from "./agent";
import { createDaemonClient, type DaemonRun } from "./daemon-client";
import { startDaemon, type DaemonHandle } from "./daemon";
import { proofFilePath, type DecisionRecord } from "./decision-record";
import type { ApprovalRequest } from "./harness";
import type { AcceptStrategy } from "./project-config";
import { loadProjectConfig, DEFAULT_TIME_CEILING_MS } from "./project-config";
import type { RunView } from "./project-run";
import { canonicalizeRoot } from "./session";
import type { Critic } from "./critic";

export type HeadlessResult = {
  code: number;
  proofFile: string | null;
  record: DecisionRecord | null;
  branch: string | null;
  status: RunView["status"] | "refused";
  error: string | null;
};

/**
 * Client of proofloopd. Starts a daemon only when one was not supplied,
 * then speaks HTTP. The loop, lock, approval, and proof file stay in the daemon.
 */
export async function runHeadless(options: {
  root: string;
  goal: string;
  backend?: AgentBackend;
  accept?: AcceptStrategy;
  approve?: (request: ApprovalRequest) => Promise<"allow" | "deny">;
  critic?: Critic;
  daemon?: { baseUrl: string; token: string; projectId: string };
}): Promise<HeadlessResult> {
  const root = canonicalizeRoot(options.root);
  const config = loadProjectConfig(root);
  let owned = null as DaemonHandle | null;
  try {
    const endpoint = options.daemon ?? (await ownDaemon());
    const client = createDaemonClient(endpoint);
    const started = await client.startRun({
      goal: options.goal,
      ...(options.accept ? { accept: options.accept } : {}),
    });
    if (started.status !== 200 || !started.body.runId) {
      return refused(started.body.error ?? "The daemon refused the run.");
    }
    const runId = started.body.runId;
    let settled = false;
    try {
      const finished = await waitUntilSettled(client, runId, options.approve, config?.budgets?.timeCeilingMs);
      const proved = finished.view.status === "proved";
      const acted = proved ? await client.accept(runId) : await client.discard(runId);
      if (acted.status !== 200) {
        return {
          code: 1,
          proofFile: proofPath(root, finished.view.decision),
          record: finished.view.decision,
          branch: null,
          status: finished.view.status as HeadlessResult["status"],
          error: acted.body.error ?? "The daemon could not finish the run.",
        };
      }
      settled = true;
      const record = acted.body.view?.decision ?? finished.view.decision;
      return {
        code: proved ? 0 : 1,
        proofFile: proofPath(root, record),
        record,
        branch: proved ? (acted.body.accepted?.branch ?? null) : null,
        status: (finished.view.status as HeadlessResult["status"]) ?? "stopped",
        error: finished.view.error,
      };
    } finally {
      if (!settled) await client.discard(runId).catch(() => {});
    }
  } finally {
    if (owned) await owned.close();
  }

  async function ownDaemon(): Promise<{ baseUrl: string; token: string; projectId: string }> {
    owned = await startDaemon({
      root,
      port: 0,
      backend: options.backend,
      critic: options.critic,
    });
    return { baseUrl: owned.url, token: owned.token, projectId: owned.projectId };
  }
}

function refused(error: string): HeadlessResult {
  return { code: 1, proofFile: null, record: null, branch: null, status: "refused", error };
}

function proofPath(root: string, record: DecisionRecord | null): string | null {
  if (!record) return null;
  return proofFilePath(root, record.id);
}

async function waitUntilSettled(
  client: ReturnType<typeof createDaemonClient>,
  runId: string,
  approve: ((request: ApprovalRequest) => Promise<"allow" | "deny">) | undefined,
  timeCeilingMs: number | undefined,
): Promise<DaemonRun> {
  const deadline = Date.now() + (timeCeilingMs ?? DEFAULT_TIME_CEILING_MS) + 60_000;
  let answered = "";
  while (Date.now() < deadline) {
    const current = await client.getRun(runId);
    if (current.status !== 200) {
      throw new Error(current.body.error ?? "The daemon lost the run.");
    }
    const status = current.body.view.status;
    if (status === "waiting-for-approval") {
      const approval = current.body.view.approval;
      const id = approval?.id ?? "pending";
      if (id !== answered) {
        const decision = approve
          ? await approve({
              id: approval?.id ?? id,
              title: approval?.title ?? "Approval",
              detail: approval?.detail ?? "",
            })
          : "deny";
        answered = id;
        const decided = await client.approve(runId, decision === "allow" ? "allow" : "deny");
        if (decided.status !== 200) {
          throw new Error(decided.body.error ?? "The daemon rejected the approval.");
        }
      }
      await delay(30);
      continue;
    }
    if (status !== "running") return current.body;
    await delay(30);
  }
  throw new Error("The daemon run did not finish.");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
