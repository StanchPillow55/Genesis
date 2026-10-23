import { localApiHeaders } from "./local-api";
import type { DecisionRecord } from "./decision-record";

export type DaemonRun = {
  runId: string;
  projectId: string;
  view: {
    status: string;
    stopReason: string | null;
    decision: DecisionRecord | null;
    approval: { id: string; title: string; detail: string } | null;
  };
  accepted: { strategy: string; branch: string | null } | null;
  discarded: boolean;
};

/** HTTP client for proofloopd. It does not run a loop of its own. */
export function createDaemonClient(options: { baseUrl: string; token: string; projectId: string }) {
  const base = options.baseUrl.replace(/\/+$/, "");
  return {
    startRun(goal: string) {
      return request<DaemonRun>(base, options, "/v1/runs", {
        method: "POST",
        body: JSON.stringify({ goal, projectId: options.projectId }),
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
    discard(runId: string) {
      return request<DaemonRun>(base, options, `/v1/runs/${encodeURIComponent(runId)}/discard`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    },
  };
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
