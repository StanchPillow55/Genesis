import { randomBytes } from "node:crypto";
import type { AgentBackend } from "./agent";
import { createClaudeCodeBackend } from "./claude-agent";
import { compileForProject } from "./project-compile";
import {
  agentRoute,
  loadProjectConfig,
  type AcceptStrategy,
  DEFAULT_TIME_CEILING_MS,
  DEFAULT_TOKEN_CEILING,
} from "./project-config";
import { runProjectLoop, type RunView } from "./project-run";
import { createRoutedAgentBackend } from "./model-route";
import { proofAllowsDone, type ApprovalRequest } from "./harness";
import type { LoopContract } from "./contract";
import { hideProofArtifacts, writeProofFile, type DecisionRecord } from "./decision-record";
import { canonicalizeRoot } from "./session";
import { policyFromContract } from "./workspace";
import { createFsWorkspace } from "./workspace-fs";
import { acceptIsolation, createIsolation, discardIsolation, type Isolation } from "./worktree";
import { createDeterministicCritic, type Critic } from "./critic";

export type HeadlessResult = {
  code: number;
  proofFile: string | null;
  record: DecisionRecord | null;
  branch: string | null;
  status: RunView["status"] | "refused";
  error: string | null;
};

export async function runHeadless(options: {
  root: string;
  goal: string;
  backend?: AgentBackend;
  accept?: AcceptStrategy;
  approve?: (request: ApprovalRequest) => Promise<"allow" | "deny">;
  critic?: Critic;
}): Promise<HeadlessResult> {
  const root = canonicalizeRoot(options.root);
  const config = loadProjectConfig(root);
  const compiled = compileForProject({
    goal: options.goal,
    kind: "project",
    config,
    model: null,
  });
  if (compiled.contract.uncertainty) {
    return {
      code: 1,
      proofFile: null,
      record: null,
      branch: null,
      status: "refused",
      error: compiled.contract.uncertainty,
    };
  }
  const contract = compiled.contract;
  const accept = options.accept ?? contract.acceptStrategy ?? config?.accept ?? "branch";
  const backend = options.backend ?? backendFor(config);
  const critic = options.critic ?? createDeterministicCritic();
  const isolation = await createIsolation(root);
  let settled = false;
  try {
    const workspace = createFsWorkspace({
      root: isolation.workspaceRoot,
      policy: policyFromContract(contract),
    });
    const view = await runProjectLoop({
      workspace,
      contract,
      backend,
      signal: new AbortController().signal,
      shouldPause: () => false,
      waitResume: async () => {},
      waitApproval: options.approve ?? (async () => "deny"),
      onUpdate: () => {},
      gitRevision: isolation.baseRevision,
      recordId: `proof_${randomBytes(8).toString("hex")}`,
      budgets: {
        timeCeilingMs: config?.budgets?.timeCeilingMs ?? DEFAULT_TIME_CEILING_MS,
        tokenCeiling: config?.budgets?.tokenCeiling ?? DEFAULT_TOKEN_CEILING,
      },
      critic,
    });
    hideProofArtifacts(root);
    const proofFile = view.decision ? writeProofFile(root, view.decision) : null;
    const proved = view.status === "proved" && proofAllowsDone(view.proof, contract);
    const branch = proved ? await acceptWork(isolation, accept, contract) : null;
    if (!proved) await discardIsolation(isolation);
    settled = true;
    return {
      code: proved ? 0 : 1,
      proofFile,
      record: view.decision,
      branch,
      status: view.status,
      error: view.error,
    };
  } finally {
    if (!settled) await discardIsolation(isolation).catch(() => {});
  }
}

async function acceptWork(isolation: Isolation, strategy: AcceptStrategy, contract: LoopContract): Promise<string | null> {
  const accepted = await acceptIsolation(isolation, { strategy, slug: contract.goal });
  return accepted.branch;
}

function backendFor(config: ReturnType<typeof loadProjectConfig>): AgentBackend {
  if (config?.workflow?.implementer === "claude") return createClaudeCodeBackend();
  return createRoutedAgentBackend({
    order: config ? agentRoute(config.agent) : undefined,
  });
}
