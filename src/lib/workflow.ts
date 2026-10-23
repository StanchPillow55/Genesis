import { parse } from "yaml";
import type { AgentBackend, AgentContext, AgentFile, ProposedStep } from "./agent";
import type { LoopContract } from "./contract";
import type { Critic } from "./critic";
import type { DecisionRecord } from "./decision-record";

export const WORKFLOW_SEQUENCE = ["implement", "verify", "review"] as const;
export type WorkflowStep = (typeof WORKFLOW_SEQUENCE)[number];
export type WorkflowImplementer = "claude" | "routed";

export type Workflow = {
  steps: ["implement", "verify", "review"];
  implementer: WorkflowImplementer;
};

export function parseWorkflow(value: unknown, label = "workflow"): Workflow {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a mapping.`);
  }
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.steps)) throw new Error(`${label}.steps must be a list.`);
  const steps = record.steps.map((entry) => {
    if (typeof entry !== "string") throw new Error(`${label}.steps must be strings.`);
    return entry.trim();
  });
  const expected = WORKFLOW_SEQUENCE.join(", ");
  if (steps.length !== WORKFLOW_SEQUENCE.length || steps.some((step, index) => step !== WORKFLOW_SEQUENCE[index])) {
    throw new Error(`${label}.steps must be ${expected}. Parallel editors are not supported.`);
  }
  const implementer = record.implementer == null ? "routed" : record.implementer;
  if (implementer !== "claude" && implementer !== "routed") {
    throw new Error(`${label}.implementer must be claude or routed.`);
  }
  return { steps: ["implement", "verify", "review"], implementer };
}

export function parseWorkflowYaml(text: string): Workflow {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid YAML";
    throw new Error(`workflow is not valid YAML. ${message}`);
  }
  return parseWorkflow(raw);
}

export async function runWorkflow(input: {
  workflow: Workflow;
  record: DecisionRecord;
  contract: LoopContract;
  files: AgentFile[];
  diff: string;
  implementer: AgentBackend;
  apply: (step: ProposedStep) => Promise<void>;
  verify: (record: DecisionRecord) => Promise<{ command: string; exitCode: number }[]>;
  reviewer: Critic;
}): Promise<{ record: DecisionRecord; order: WorkflowStep[]; proposal: ProposedStep }> {
  const order: WorkflowStep[] = [];
  let record = input.record;
  let proposal: ProposedStep | null = null;
  for (const step of input.workflow.steps) {
    if (step === "implement") {
      order.push("implement");
      const context: AgentContext = {
        goal: record.goal,
        attempt: Math.max(1, record.budgets.attemptCount + 1),
        maxAttempts: record.budgets.maxAttempts,
        files: input.files,
        verifierFailure: failureText(record),
        contract: input.contract,
        decisionRecord: record,
      };
      proposal = await input.implementer.proposeStep(context);
      await input.apply(proposal);
      record = { ...record, agentId: input.implementer.name };
      continue;
    }
    if (step === "verify") {
      order.push("verify");
      const verifierResults = await input.verify(record);
      record = { ...record, verifierResults };
      continue;
    }
    order.push("review");
    const critic = await input.reviewer.review({
      goal: record.goal,
      diff: input.diff,
      verifierResults: record.verifierResults,
    });
    record = { ...record, critic };
  }
  if (!proposal) throw new Error("workflow did not run an implementer.");
  return { record, order, proposal };
}

function failureText(record: DecisionRecord): string | null {
  const failed = record.verifierResults.filter((entry) => entry.exitCode !== 0);
  if (failed.length === 0) return null;
  return failed.map((entry) => `${entry.command} exited ${entry.exitCode}`).join("; ");
}
