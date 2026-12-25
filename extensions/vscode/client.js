"use strict";

/**
 * Minimal HTTP client for proofloopd.
 * The VS Code view uses this. It does not run a loop, compile a contract, or touch a worktree.
 */
function createDaemonClient(options) {
  const base = String(options.baseUrl || "").replace(/\/+$/, "");
  async function call(pathname, method, body) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-proofloop-token": options.token,
        "x-proofloop-project": options.projectId,
        origin: base,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  return {
    startRun(goal) {
      return call("/v1/runs", "POST", { goal, projectId: options.projectId });
    },
    getRun(runId) {
      return call(`/v1/runs/${encodeURIComponent(runId)}`, "GET");
    },
    decision(runId) {
      return call(`/v1/runs/${encodeURIComponent(runId)}/decision`, "GET");
    },
  };
}

module.exports = { createDaemonClient };
