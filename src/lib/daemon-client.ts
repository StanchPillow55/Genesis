import type { DecisionRecord } from "./decision-record";
import { localApiHeaders } from "./local-api";

export type DaemonRun = {
  runId: string;
  projectId: string;
  view: {
    status: string;
    stopReason: string | null;
    error: string | null;
    decision: DecisionRecord | null;
    approval: { id: string; title: string; detail: string } | null;
  };
  accepted: { strategy: string; branch: string | null } | null;
  discarded: boolean;
};

export type DaemonStartInput = {
  goal?: string;
  contract?: unknown;
  accept?: "branch" | "apply-uncommitted";
};

export const DAEMON_UNAVAILABLE =
  "Start proofloopd before a project run. proofloop open starts it. PROOFLOOP_DAEMON_URL attaches to one that is already up.";

/** Where this process should send run, lock, approval, and decision calls. */
export function daemonEndpointFromEnv(env: NodeJS.ProcessEnv = process.env): {
  baseUrl: string;
  token: string;
  projectId: string;
} | null {
  const baseUrl = env.PROOFLOOP_DAEMON_URL?.trim() ?? "";
  const token = env.PROOFLOOP_TOKEN?.trim() ?? "";
  const projectId = env.PROOFLOOP_PROJECT_ID?.trim() ?? "";
  if (!baseUrl || !token || !projectId) return null;
  return { baseUrl, token, projectId };
}

/** HTTP client for proofloopd. It does not run a loop of its own. */
export function createDaemonClient(options: { baseUrl: string; token: string; projectId: string }) {
  const base = options.baseUrl.replace(/\/+$/, "");
  return {
    startRun(input: string | DaemonStartInput) {
      const payload = typeof input === "string" ? { goal: input } : input;
      return request<DaemonRun>(base, options, "/v1/runs", {
        method: "POST",
        body: JSON.stringify({ ...payload, projectId: options.projectId }),
      });
    },
    getRun(runId: string) {
      return request<DaemonRun>(base, options, `/v1/runs/${encodeURIComponent(runId)}`, { method: "GET" });
    },
    decision(runId: string) {
      return request<DecisionRecord>(base, options, `/v1/runs/${encodeURIComponent(runId)}/decision`, {
        method: "GET",
      });
    },
    approve(runId: string, decision: "allow" | "deny") {
      return request<DaemonRun>(base, options, `/v1/runs/${encodeURIComponent(runId)}/approval`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
    },
    pause(runId: string) {
      return postRun(base, options, runId, "pause");
    },
    resume(runId: string) {
      return postRun(base, options, runId, "resume");
    },
    stop(runId: string) {
      return postRun(base, options, runId, "stop");
    },
    accept(runId: string) {
      return postRun(base, options, runId, "accept");
    },
    discard(runId: string) {
      return postRun(base, options, runId, "discard");
    },
  };
}

function postRun(
  base: string,
  options: { token: string; projectId: string },
  runId: string,
  action: string,
) {
  return request<DaemonRun>(base, options, `/v1/runs/${encodeURIComponent(runId)}/${action}`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

async function request<T>(
  base: string,
  options: { token: string; projectId: string },
  pathname: string,
  init: { method: string; body?: string },
): Promise<{ status: number; body: T & { error?: string } }> {
  const response = await fetch(`${base}${pathname}`, {
    method: init.method,
    headers: {
      ...localApiHeaders(options.token, options.projectId),
      Origin: base,
    },
    body: init.body,
  });
  const body = (await response.json()) as T & { error?: string };
  return { status: response.status, body };
}
