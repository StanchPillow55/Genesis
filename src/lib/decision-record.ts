import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

export type DecisionBudgets = {
  maxAttempts: number;
  attemptCount: number;
  timeCeilingMs: number;
  elapsedMs: number;
  tokenCeiling: number;
  tokensConsumed: number;
};

export type DecisionStatus = "proved" | "stopped" | "running";

export type DecisionVerdict = {
  decision: "accept" | "object";
  objections: { code: string; message: string }[];
};

/** Typed proof file. Agents share this record. It has no transcript. */
export type DecisionRecord = {
  version: 1;
  id: string;
  goal: string;
  gitRevision: string | null;
  verifierResults: { command: string; exitCode: number }[];
  policyDecisions: { action: string; decision: string; detail: string }[];
  agentId: string;
  budgets: DecisionBudgets;
  critic: DecisionVerdict | null;
  status: DecisionStatus;
  stopReason: string | null;
};

export function createDecisionRecord(input: DecisionRecord): DecisionRecord {
  return loadDecisionRecord(JSON.stringify(input));
}

export function proofFilePath(root: string, id: string): string {
  return path.join(root, ".proofloop", "proofs", `${safeId(id)}.json`);
}

export function writeProofFile(root: string, record: DecisionRecord): string {
  const file = proofFilePath(root, record.id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return file;
}

export function readProofFile(file: string): DecisionRecord {
  return loadDecisionRecord(readFileSync(file, "utf8"));
}

/** Reconstruct a run from its proof file. This does not re-execute the run. */
export function replayDecisionRecord(text: string): { record: DecisionRecord; summary: string } {
  const record = loadDecisionRecord(text);
  const revision = record.gitRevision ?? "no-revision";
  const summary = `${record.status} ${record.goal} @ ${revision} attempts ${record.budgets.attemptCount}/${record.budgets.maxAttempts}`;
  return { record, summary };
}

export function loadDecisionRecord(text: string): DecisionRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("decision record is not JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("decision record must be an object.");
  }
  const source = { ...(raw as Record<string, unknown>) };
  delete source.transcript;
  if (source.version !== 1) throw new Error("decision record version must be 1.");
  if (typeof source.id !== "string" || !source.id.trim()) throw new Error("decision record id is missing.");
  if (typeof source.goal !== "string") throw new Error("decision record goal is missing.");
  if (source.gitRevision !== null && typeof source.gitRevision !== "string") {
    throw new Error("decision record gitRevision must be a string or null.");
  }
  const verifierResults = commandList(source.verifierResults, "verifierResults");
  const policyDecisions = policyList(source.policyDecisions);
  if (typeof source.agentId !== "string" || !source.agentId.trim()) {
    throw new Error("decision record agentId is missing.");
  }
  const budgets = parseBudgets(source.budgets);
  const critic = parseVerdict(source.critic);
  if (source.status !== "proved" && source.status !== "stopped" && source.status !== "running") {
    throw new Error("decision record status must be proved, stopped, or running.");
  }
  if (source.stopReason !== null && typeof source.stopReason !== "string") {
    throw new Error("decision record stopReason must be a string or null.");
  }
  return {
    version: 1,
    id: source.id.trim(),
    goal: source.goal,
    gitRevision: source.gitRevision,
    verifierResults,
    policyDecisions,
    agentId: source.agentId.trim(),
    budgets,
    critic,
    status: source.status,
    stopReason: source.stopReason,
  };
}

/** Keep `.proofloop/` out of git status so the source tree stays clean. */
export function hideProofArtifacts(root: string): void {
  const info = path.join(root, ".git", "info");
  if (!existsSync(info)) return;
  const exclude = path.join(info, "exclude");
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (current.split("\n").some((line) => line.trim() === ".proofloop/")) return;
  const next = current.length === 0 || current.endsWith("\n") ? `${current}.proofloop/\n` : `${current}\n.proofloop/\n`;
  writeFileSync(exclude, next, "utf8");
}

function safeId(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!clean) throw new Error("decision record id is missing.");
  return clean;
}

function commandList(value: unknown, label: string): { command: string; exitCode: number }[] {
  if (!Array.isArray(value)) throw new Error(`decision record ${label} must be a list.`);
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error(`decision record ${label} has a bad entry.`);
    const record = entry as { command?: unknown; exitCode?: unknown };
    if (typeof record.command !== "string" || !record.command.trim()) {
      throw new Error(`decision record ${label} needs a command.`);
    }
    if (typeof record.exitCode !== "number" || !Number.isInteger(record.exitCode)) {
      throw new Error(`decision record ${label} needs an exit code.`);
    }
    return { command: record.command, exitCode: record.exitCode };
  });
}

function policyList(value: unknown): { action: string; decision: string; detail: string }[] {
  if (!Array.isArray(value)) throw new Error("decision record policyDecisions must be a list.");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("decision record policyDecisions has a bad entry.");
    const record = entry as { action?: unknown; decision?: unknown; detail?: unknown };
    if (typeof record.action !== "string" || typeof record.decision !== "string" || typeof record.detail !== "string") {
      throw new Error("decision record policyDecisions needs action, decision, and detail.");
    }
    return { action: record.action, decision: record.decision, detail: record.detail };
  });
}

function parseBudgets(value: unknown): DecisionBudgets {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("decision record budgets are missing.");
  }
  const record = value as Record<string, unknown>;
  return {
    maxAttempts: whole(record.maxAttempts, "budgets.maxAttempts"),
    attemptCount: nonNegative(record.attemptCount, "budgets.attemptCount"),
    timeCeilingMs: nonNegative(record.timeCeilingMs, "budgets.timeCeilingMs"),
    elapsedMs: nonNegative(record.elapsedMs, "budgets.elapsedMs"),
    tokenCeiling: nonNegative(record.tokenCeiling, "budgets.tokenCeiling"),
    tokensConsumed: nonNegative(record.tokensConsumed, "budgets.tokensConsumed"),
  };
}

function parseVerdict(value: unknown): DecisionVerdict | null {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("decision record critic must be an object or null.");
  }
  const record = value as { decision?: unknown; objections?: unknown };
  if (record.decision !== "accept" && record.decision !== "object") {
    throw new Error("decision record critic.decision must be accept or object.");
  }
  if (!Array.isArray(record.objections)) throw new Error("decision record critic.objections must be a list.");
  const objections = record.objections.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("decision record critic.objections has a bad entry.");
    const objection = entry as { code?: unknown; message?: unknown };
    if (typeof objection.code !== "string" || typeof objection.message !== "string") {
      throw new Error("decision record critic.objections needs code and message.");
    }
    return { code: objection.code, message: objection.message };
  });
  return { decision: record.decision, objections };
}

function whole(value: unknown, label: string): number {
  const number = nonNegative(value, label);
  if (number < 1) throw new Error(`decision record ${label} must be at least 1.`);
  return number;
}

function nonNegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`decision record ${label} must be a non-negative integer.`);
  }
  return value;
}
