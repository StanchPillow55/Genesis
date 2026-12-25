import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentBackend, ProposedAction } from "./agent";
import { createDeterministicCritic, type Critic, type CriticVerdict } from "./critic";
import { rankPaths, selectContext, type ContextHints } from "./context-select";
import { createDecisionRecord, type DecisionRecord } from "./decision-record";
import { DEFAULT_TIME_CEILING_MS, DEFAULT_TOKEN_CEILING } from "./project-config";
import {
  attachProof,
  buildContextPack,
  createRunState,
  markPhase,
  publicRunState,
  recordChanges,
  recordPolicy,
  recordVerifier,
  recordWorkerSummary,
  type PublicRunState,
  type RunState,
} from "./run-state";
import { applyAmendment, formatVerifier, type LoopContract } from "./contract";
import {
  proofAllowsDone,
  type ApprovalRecord,
  type ApprovalRequest,
  type PolicyBlock,
  type Proof,
  type RunStatus,
  type StopReason,
} from "./harness";
import type { CheckResult, VerifierReport } from "./verifier";
import { verifySignup } from "./verifier";
import { verifyWithWorkspace } from "./verify-run";
import { editControl, type Workspace } from "./workspace";

const SKIP = new Set(["node_modules", ".git", ".next", ".venv", "venv", "coverage", "dist", ".github", "docs"]);

const MAX_PATHS = 20_000;
const MAX_READ = 500;
const MAX_FILE_BYTES = 50_000;

export type PolicyDecisionRecord = {
  action: string;
  decision: "allow" | "deny" | "ask" | "amend";
  detail: string;
};

export type RunView = {
  status: RunStatus;
  stopReason: StopReason;
  attempt: number;
  maxAttempts: number;
  agent: { name: string; rationale: string } | null;
  approval: ApprovalRequest | null;
  approvals: ApprovalRecord[];
  changedFiles: { path: string; state: string }[];
  diff: string;
  checks: CheckResult[];
  policyDecisions: PolicyDecisionRecord[];
  proof: Proof | null;
  error: string | null;
  structured: PublicRunState | null;
  decision: DecisionRecord | null;
};

export function emptyRunView(contract: LoopContract): RunView {
  return {
    status: "idle",
    stopReason: null,
    attempt: 0,
    maxAttempts: contract.maxAttempts,
    agent: null,
    approval: null,
    approvals: [],
    changedFiles: [],
    diff: "",
    checks: [],
    policyDecisions: [],
    proof: null,
    error: null,
    structured: null,
    decision: null,
  };
}

/**
 * Reads up to MAX_READ text files. With hints, the files most likely to matter are read
 * first, so a large repo cannot push the file that needs the fix past the cap.
 */
export async function listProjectFiles(
  root: string,
  hints?: ContextHints,
): Promise<{ path: string; contents: string }[]> {
  const paths: string[] = [];
  await walk(root, "", paths);
  const files: { path: string; contents: string }[] = [];
  for (const file of hints ? rankPaths(paths, hints) : paths) {
    if (files.length >= MAX_READ) break;
    const full = path.join(root, file);
    const size = await stat(full).then((info) => info.size, () => Infinity);
    if (size > MAX_FILE_BYTES) continue;
    const contents = await readFile(full, "utf8").catch(() => null);
    if (contents === null || contents.includes("\u0000")) continue;
    files.push({ path: file, contents });
  }
  return files;
}

export async function runProjectLoop(options: {
  workspace: Workspace;
  contract: LoopContract;
  backend: AgentBackend;
  signal: AbortSignal;
  shouldPause: () => boolean;
  waitResume: () => Promise<void>;
  waitApproval: (request: ApprovalRequest) => Promise<"allow" | "deny">;
  onUpdate: (view: RunView) => void;
  listFiles?: (hints: ContextHints) => Promise<{ path: string; contents: string }[]>;
  critic?: Critic;
  gitRevision?: string | null;
  recordId?: string;
  budgets?: { timeCeilingMs?: number; tokenCeiling?: number };
  now?: () => number;
}): Promise<RunView> {
  const { workspace, contract, backend, signal, shouldPause, waitResume, waitApproval, onUpdate } = options;
  const critic = options.critic ?? createDeterministicCritic();
  const clock = options.now ?? Date.now;
  const startedAt = clock();
  const timeCeilingMs = options.budgets?.timeCeilingMs ?? DEFAULT_TIME_CEILING_MS;
  const tokenCeiling = options.budgets?.tokenCeiling ?? DEFAULT_TOKEN_CEILING;
  const recordId = options.recordId ?? `proof_${randomBytes(8).toString("hex")}`;
  let tokensConsumed = 0;
  let lastVerdict: CriticVerdict | null = null;
  const view = emptyRunView(contract);
  const at = () => new Date().toISOString();
  let state: RunState = createRunState(contract, at(), [
    `modifyTests=${contract.policies.modifyTests}`,
    `delete=${contract.policies.delete}`,
    `editSource=${contract.policies.editSource}`,
  ]);
  const blocked: PolicyBlock[] = [];
  const filesChanged = new Set<string>();
  let verifierFailure: string | null = null;
  view.status = "running";
  view.structured = publicRunState(state);
  publish();

  for (let attempt = 1; attempt <= contract.maxAttempts; attempt += 1) {
    if (signal.aborted) throw abortError();
    await holdForPause();
    const timedOut = stopForBudget("time");
    if (timedOut) return timedOut;
    view.attempt = attempt;
    publish();

    const before = await verify();
    if (!before) return view;
    const early = await maybeProve(attempt, before);
    if (early) return early;
    verifierFailure = state.failures.at(-1)?.value ?? failureText(checksFromReport(before));
    view.checks = checksFromReport(before);
    state = markPhase(state, "use");
    view.structured = publicRunState(state);
    publish();

    const hints: ContextHints = {
      goal: contract.goal,
      verifierOutput: [verifierFailure ?? "", ...contract.verifier.commands.map((entry) => (entry.type === "shell" ? entry.command : ""))].join("\n"),
      changedPaths: [...filesChanged],
      writeGlobs: contract.writeGlobs,
    };
    const listed = options.listFiles ? await options.listFiles(hints) : await filesFromWorkspace(workspace);
    const selected = selectContext({ ...hints, files: listed });
    const pack = buildContextPack(state, selected, 8_000);
    tokensConsumed += pack.estimatedTokens;
    const overTokens = stopForBudget("token");
    if (overTokens) return overTokens;
    const files = pack.sourceFiles;
    let proposal;
    try {
      proposal = await backend.proposeStep({
        goal: contract.goal,
        attempt,
        maxAttempts: contract.maxAttempts,
        files,
        verifierFailure: pack.failure,
        contract,
        changedFiles: pack.changedFiles,
        constraints: pack.constraints,
        omittedArtifactIds: pack.truncation.omittedArtifactIds,
        pack,
        decisionRecord: view.decision ?? undefined,
      });
    } catch (error) {
      view.error = error instanceof Error ? error.message : String(error);
      view.status = "stopped";
      view.stopReason = "crash";
      publish();
      return view;
    }
    view.agent = { name: backend.name, rationale: proposal.rationale };
    state = recordWorkerSummary(state, proposal.result?.summary ?? proposal.rationale, at());
    view.structured = publicRunState(state);
    publish();

    for (const action of proposal.actions) {
      await applyAction(action);
      await holdForPause();
    }

    const after = await verify();
    if (!after) return view;
    const late = await maybeProve(attempt, after);
    if (late) return late;
    verifierFailure = failureText(view.checks);
    if (attempt === contract.maxAttempts) {
      view.status = "stopped";
      view.stopReason = "max-attempts";
      publish();
      return view;
    }
  }

  view.status = "stopped";
  view.stopReason = "max-attempts";
  publish();
  return view;

  function publish() {
    view.decision = createDecisionRecord({
      version: 1,
      id: recordId,
      goal: contract.goal,
      gitRevision: options.gitRevision ?? null,
      verifierResults: state.verifierResults.at(-1)?.value ?? [],
      policyDecisions: view.policyDecisions.map((entry) => ({ ...entry })),
      agentId: view.agent?.name ?? backend.name,
      budgets: {
        maxAttempts: contract.maxAttempts,
        attemptCount: view.attempt,
        timeCeilingMs,
        elapsedMs: Math.max(0, clock() - startedAt),
        tokenCeiling,
        tokensConsumed,
      },
      critic: lastVerdict,
      status: view.status === "proved" ? "proved" : view.status === "running" || view.status === "waiting-for-approval" ? "running" : "stopped",
      stopReason: view.stopReason,
    });
    onUpdate(cloneView(view));
  }

  function stopForBudget(kind: "time" | "token"): RunView | null {
    const elapsed = Math.max(0, clock() - startedAt);
    if (kind === "time" && elapsed >= timeCeilingMs) {
      view.status = "stopped";
      view.stopReason = "time-ceiling";
      publish();
      return view;
    }
    if (kind === "token" && tokensConsumed >= tokenCeiling) {
      view.status = "stopped";
      view.stopReason = "token-ceiling";
      publish();
      return view;
    }
    return null;
  }

  async function maybeProve(attempt: number, report: VerifierReport): Promise<RunView | null> {
    lastVerdict = await critic.review({
      goal: contract.goal,
      diff: view.diff,
      verifierResults: report.commands.map((entry) => ({ command: entry.command, exitCode: entry.exitCode })),
    });
    if (lastVerdict.decision === "accept" && commandsPassed(report) && filesChanged.size > 0) {
      return finishProof(attempt, report);
    }
    publish();
    return null;
  }

  async function verify(): Promise<VerifierReport | null> {
    try {
      const report = await verifyWithWorkspace(workspace, contract.verifier.commands, verifySignup);
      view.checks = checksFromReport(report);
      await refreshDiff();
      const raw = report.commands
        .map((entry) => `${entry.command}\n${entry.stdout}\n${entry.stderr}`)
        .join("\n");
      state = recordVerifier(
        state,
        report.commands.map((entry) => ({ command: entry.command, exitCode: entry.exitCode })),
        raw,
        at(),
      );
      state = recordChanges(state, view.changedFiles, at());
      view.structured = publicRunState(state);
      if (report.crash) {
        view.error = report.crash;
        view.status = "stopped";
        view.stopReason = "crash";
        publish();
        return null;
      }
      publish();
      return report;
    } catch (error) {
      view.error = error instanceof Error ? error.message : String(error);
      view.status = "stopped";
      view.stopReason = "crash";
      publish();
      return null;
    }
  }

  function commandsPassed(report: VerifierReport): boolean {
    return report.commands.length > 0 && report.commands.every((entry) => entry.exitCode === 0);
  }

  function failureText(checks: CheckResult[]): string {
    return checks
      .filter((check) => !check.passed)
      .map((check) => `${check.name}: ${check.detail}`)
      .join(" ");
  }

  function finishProof(attempt: number, report: VerifierReport): RunView {
    const proof: Proof = {
      commands: report.commands.map((entry) => ({ command: entry.command, exitCode: entry.exitCode })),
      testTotals: report.totals,
      filesChanged: [...filesChanged],
      policyResult: {
        blocked: blocked.map((entry) => ({ ...entry })),
        approvals: view.approvals.map((entry) => ({ ...entry })),
      },
      attemptCount: attempt,
      maxAttempts: contract.maxAttempts,
      verifier: formatVerifier(contract.verifier),
    };
    if (!proofAllowsDone(proof, contract)) {
      view.error = "The verifier commands exited 0, but the proof record does not satisfy the contract.";
      view.status = "stopped";
      view.stopReason = "crash";
      view.proof = null;
      view.structured = publicRunState(state);
      publish();
      return view;
    }
    state = attachProof(state, `proof-${attempt}`, at());
    state = markPhase(state, "fold");
    state = markPhase(state, "discard");
    view.proof = proof;
    view.status = "proved";
    view.stopReason = null;
    view.structured = publicRunState(state);
    publish();
    return view;
  }

  async function holdForPause() {
    if (!shouldPause()) return;
    view.status = "stopped";
    view.stopReason = "paused";
    publish();
    await waitResume();
    if (signal.aborted) throw abortError();
    view.status = "running";
    view.stopReason = null;
    publish();
  }

  async function applyAction(action: ProposedAction) {
    if (action.type === "amendment") {
      const answer = await ask({
        id: `amend-${action.command}`,
        title: `Add ${action.command} to the contract?`,
        detail:
          "This command is outside the contract. Adding it does not run it. The verifier can run it only after the contract names it.",
      });
      view.approvals.push({ action: `amend verifier ${action.command}`, decision: answer });
      view.policyDecisions.push({
        action: action.command,
        decision: "amend",
        detail: answer === "allow" ? "Added to the contract. Not executed by the approval." : "Left out of the contract.",
      });
      if (answer === "allow") {
        contract.verifier = applyAmendment(contract, {
          type: "add-verifier-command",
          command: action.command,
        }).verifier;
      }
      publish();
      return;
    }

    const workspaceAction =
      action.type === "delete"
        ? { type: "delete" as const, path: action.path }
        : { type: "write" as const, path: action.path, contents: action.contents };
    const decision = workspace.decide(workspaceAction);
    if (decision === "deny") {
      blocked.push({
        file: action.path,
        policy: editControl(contract, action),
        reason: `${action.type} ${action.path} was denied.`,
      });
      const denied = {
        action: `${action.type} ${action.path}`,
        decision: "deny" as const,
        detail: "The contract denied this edit. The file was not changed.",
      };
      view.policyDecisions.push(denied);
      state = recordPolicy(state, denied, at());
      view.structured = publicRunState(state);
      publish();
      return;
    }
    let grant: { approved: true } | undefined;
    if (decision === "ask") {
      const answer = await ask({
        id: `${action.type}-${action.path}`,
        title: action.type === "delete" ? `Delete ${action.path}?` : `Allow a change to ${action.path}?`,
        detail: "The contract requires approval. Deny leaves the file alone.",
      });
      view.approvals.push({ action: `${action.type} ${action.path}`, decision: answer });
      view.policyDecisions.push({
        action: `${action.type} ${action.path}`,
        decision: "ask",
        detail: answer === "allow" ? "Allowed once." : "Denied.",
      });
      if (answer !== "allow") {
        publish();
        return;
      }
      grant = { approved: true };
    } else {
      view.policyDecisions.push({
        action: `${action.type} ${action.path}`,
        decision: "allow",
        detail: "The contract allows this edit.",
      });
    }

    if (action.type === "delete") {
      const removed = await workspace.delete(action.path, grant);
      if (removed.ok && removed.value.deleted) {
        filesChanged.add(action.path);
      } else if (!removed.ok) {
        view.policyDecisions.pop();
        const denied = {
          action: `${action.type} ${action.path}`,
          decision: "deny" as const,
          detail: "The gateway policy denied this delete. The file was not changed.",
        };
        view.policyDecisions.push(denied);
        blocked.push({
          file: action.path,
          policy: "gateway",
          reason: `delete ${action.path} was blocked by gateway policy.`,
        });
        state = recordPolicy(state, denied, at());
        view.structured = publicRunState(state);
      }
    } else {
      const written = await workspace.write(action.path, action.contents, grant);
      if (written.ok && written.value.changed) {
        filesChanged.add(action.path);
      } else if (!written.ok) {
        view.policyDecisions.pop();
        const denied = {
          action: `${action.type} ${action.path}`,
          decision: "deny" as const,
          detail: "The gateway policy denied this edit. The file was not changed.",
        };
        view.policyDecisions.push(denied);
        blocked.push({
          file: action.path,
          policy: "gateway",
          reason: `write ${action.path} was blocked by gateway policy.`,
        });
        state = recordPolicy(state, denied, at());
        view.structured = publicRunState(state);
      }
    }
    await refreshDiff();
    publish();
  }

  async function ask(request: ApprovalRequest): Promise<"allow" | "deny"> {
    view.approval = request;
    view.status = "waiting-for-approval";
    publish();
    const answer = await waitApproval(request);
    if (signal.aborted) throw abortError();
    view.approval = null;
    view.status = "running";
    publish();
    return answer;
  }

  async function refreshDiff() {
    const diff = await workspace.diff();
    view.diff = diff.ok ? diff.value : "";
    const status = await workspace.status();
    view.changedFiles = status.ok ? status.value.files.filter((file) => file.state !== "unchanged") : [];
  }
}

async function filesFromWorkspace(workspace: Workspace): Promise<{ path: string; contents: string }[]> {
  const status = await workspace.status();
  if (!status.ok) return [];
  const files: { path: string; contents: string }[] = [];
  for (const file of status.value.files) {
    if (file.state === "deleted") continue;
    const read = await workspace.read(file.path);
    if (read.ok) files.push({ path: file.path, contents: read.value });
  }
  return files;
}

async function walk(root: string, prefix: string, paths: string[]): Promise<void> {
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
  for (const entry of entries) {
    if (paths.length >= MAX_PATHS) return;
    if (SKIP.has(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walk(root, relative, paths);
    else if (entry.isFile()) paths.push(relative);
  }
}

function checksFromReport(report: VerifierReport): CheckResult[] {
  if (report.checks) return report.checks;
  return report.commands.map((entry) => ({
    id: entry.command,
    name: entry.command,
    passed: entry.exitCode === 0,
    detail: entry.timedOut
      ? "The command timed out."
      : entry.exitCode === 0
        ? "Exited 0."
        : `Exited ${entry.exitCode}.${entry.stderr ? ` ${entry.stderr}` : ""}`,
  }));
}

function cloneView(view: RunView): RunView {
  return {
    ...view,
    agent: view.agent ? { ...view.agent } : null,
    approval: view.approval ? { ...view.approval } : null,
    approvals: view.approvals.map((entry) => ({ ...entry })),
    changedFiles: view.changedFiles.map((entry) => ({ ...entry })),
    checks: view.checks.map((entry) => ({ ...entry })),
    policyDecisions: view.policyDecisions.map((entry) => ({ ...entry })),
    structured: view.structured ? { ...view.structured, summaries: [...view.structured.summaries], constraints: [...view.structured.constraints] } : null,
    decision: view.decision ? structuredClone(view.decision) : null,
    proof: view.proof
      ? {
          ...view.proof,
          commands: view.proof.commands.map((entry) => ({ ...entry })),
          filesChanged: [...view.proof.filesChanged],
          policyResult: {
            blocked: view.proof.policyResult.blocked.map((entry) => ({ ...entry })),
            approvals: view.proof.policyResult.approvals.map((entry) => ({ ...entry })),
          },
        }
      : null,
  };
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}
