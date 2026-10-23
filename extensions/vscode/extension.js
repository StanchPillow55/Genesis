"use strict";

const vscode = require("vscode");
const { createDaemonClient } = require("./client");

/**
 * Activity-bar view. Every fact comes from proofloopd over localhost HTTP.
 * This extension does not propose steps, run verifiers, or own a worktree.
 */
class ProofLoopProvider {
  constructor() {
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    this.lines = ["Start proofloopd, then refresh."];
  }

  refresh() {
    const config = vscode.workspace.getConfiguration("proofloop");
    const client = createDaemonClient({
      baseUrl: config.get("daemonUrl") || "http://127.0.0.1:38473",
      token: config.get("token") || "",
      projectId: config.get("projectId") || "",
    });
    const runId = config.get("runId");
    const load = runId ? client.getRun(runId) : Promise.resolve(null);
    return load
      .then((result) => {
        if (!result) {
          this.lines = ["No run id yet. proofloopd owns the loop."];
        } else if (result.status !== 200) {
          this.lines = [result.body.error || "The daemon rejected the request."];
        } else {
          const view = result.body.view || {};
          const decision = view.decision;
          this.lines = [
            `Status: ${view.status}`,
            decision ? `Goal: ${decision.goal}` : "Goal: waiting",
            decision ? `Agent: ${decision.agentId}` : "Agent: none",
            decision ? `Attempts: ${decision.budgets.attemptCount}/${decision.budgets.maxAttempts}` : "Attempts: 0",
          ];
        }
        this._onDidChange.fire();
      })
      .catch((error) => {
        this.lines = [error instanceof Error ? error.message : "proofloopd is not reachable."];
        this._onDidChange.fire();
      });
  }

  getTreeItem(element) {
    return element;
  }

  getChildren() {
    return Promise.resolve(
      this.lines.map((line) => {
        const item = new vscode.TreeItem(line);
        item.contextValue = "proofloop-line";
        return item;
      }),
    );
  }
}

function activate(context) {
  const provider = new ProofLoopProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("proofloop.runs", provider),
    vscode.commands.registerCommand("proofloop.refresh", () => provider.refresh()),
  );
  void provider.refresh();
}

function deactivate() {}

module.exports = { activate, deactivate };
