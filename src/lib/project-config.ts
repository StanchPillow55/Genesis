import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import type { Policy } from "./contract";
import { parseWorkflow, type Workflow } from "./workflow";

export type AcceptStrategy = "branch" | "apply-uncommitted";

export const DEFAULT_TIME_CEILING_MS = 600_000;
export const DEFAULT_TOKEN_CEILING = 100_000;

export type RunBudgets = {
  timeCeilingMs: number;
  tokenCeiling: number;
};

export const AGENT_PROVIDERS = ["gemini", "open", "local"] as const;
export type AgentProviderName = (typeof AGENT_PROVIDERS)[number];

export type ProjectConfig = {
  version: 1;
  agent: { provider: AgentProviderName; fallback: AgentProviderName };
  verify: { commands: string[] };
  write: { globs: string[] };
  delete: Policy;
  attempts: number;
  accept: AcceptStrategy;
  budgets: RunBudgets;
  workflow: Workflow | null;
  gateway?: "safety-proxy" | "none";
  /** Used by the MCP server when a request names no goal. */
  goal?: string;
};

const FILE_NAME = "proofloop.yaml";

export function configPath(root: string): string {
  return path.join(root, FILE_NAME);
}

export function loadProjectConfig(root: string): ProjectConfig | null {
  const file = configPath(root);
  if (!existsSync(file)) return null;
  return parseProjectConfig(readFileSync(file, "utf8"), FILE_NAME);
}

export function parseProjectConfig(text: string, filename = FILE_NAME): ProjectConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid YAML";
    throw new Error(`${filename} is not valid YAML. ${message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${filename} must be a mapping.`);
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error(`${filename}: version must be 1.`);
  }
  const agent = mapping(record.agent, `${filename}: agent`);
  const provider = parseAgentProvider(agent.provider, `${filename}: agent.provider`);
  const fallback =
    agent.fallback == null
      ? defaultAgentFallback(provider)
      : parseAgentProvider(agent.fallback, `${filename}: agent.fallback`);
  const verify = mapping(record.verify, `${filename}: verify`);
  const commands = stringList(verify.commands, `${filename}: verify.commands`);
  if (commands.length === 0) {
    throw new Error(`${filename}: verify.commands must list at least one command.`);
  }
  const write = mapping(record.write, `${filename}: write`);
  const globs = stringList(write.globs, `${filename}: write.globs`);
  if (globs.length === 0) {
    throw new Error(`${filename}: write.globs must list at least one glob.`);
  }
  return {
    version: 1,
    agent: { provider, fallback },
    verify: { commands },
    write: { globs },
    delete: parseDelete(record.delete, filename),
    attempts: parseAttempts(record.attempts, filename),
    accept: parseAccept(record.accept, filename),
    budgets: parseBudgets(record.budgets, filename),
    workflow: record.workflow == null ? null : parseWorkflow(record.workflow, `${filename}: workflow`),
    ...(record.gateway === "safety-proxy" || record.gateway === "none"
      ? { gateway: record.gateway as "safety-proxy" | "none" }
      : {}),
    ...(typeof record.goal === "string" && record.goal.trim() ? { goal: record.goal.trim() } : {}),
  };
}

export function serializeProjectConfig(config: ProjectConfig): string {
  return stringify({
    version: config.version,
    agent: config.agent,
    verify: config.verify,
    write: config.write,
    delete: config.delete,
    attempts: config.attempts,
    accept: config.accept,
    ...(config.budgets ? { budgets: config.budgets } : {}),
    ...(config.workflow ? { workflow: config.workflow } : {}),
    ...(config.gateway ? { gateway: config.gateway } : {}),
    ...(config.goal ? { goal: config.goal } : {}),
  });
}

export function suggestProjectConfig(root: string): { config: ProjectConfig; reasons: string[] } {
  const reasons: string[] = [];
  const packageTest = readPackageTest(root);
  const python = readPythonTest(root);
  let commands: string[];
  if (packageTest) {
    commands = [packageTest];
    reasons.push(`package.json has a test script, so verify.commands suggests ${packageTest}.`);
  } else if (python) {
    commands = [python];
    reasons.push(`Python metadata mentions pytest, so verify.commands suggests ${python}.`);
  } else {
    commands = ["npm test"];
    reasons.push("No test script was found. verify.commands suggests npm test for you to edit.");
  }
  reasons.push("This suggestion is written into proofloop.yaml. Runtime does not detect commands on its own.");
  return {
    config: {
      version: 1,
      agent: { provider: "gemini", fallback: "open" },
      verify: { commands },
      write: { globs: ["**/*"] },
      delete: "require-approval",
      attempts: 4,
      accept: "branch",
      budgets: { timeCeilingMs: DEFAULT_TIME_CEILING_MS, tokenCeiling: DEFAULT_TOKEN_CEILING },
      workflow: null,
    },
    reasons,
  };
}

export function initProject(root: string): { file: string; reasons: string[]; config: ProjectConfig } {
  const file = configPath(root);
  if (existsSync(file)) {
    throw new Error(`${FILE_NAME} already exists. Edit it, or remove it before running proofloop init again.`);
  }
  const suggested = suggestProjectConfig(root);
  writeFileSync(file, serializeProjectConfig(suggested.config), "utf8");
  return { file, reasons: suggested.reasons, config: suggested.config };
}

function readPackageTest(root: string): string | null {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { scripts?: { test?: unknown } };
    const test = parsed.scripts?.test;
    if (typeof test !== "string" || !test.trim() || test.trim() === 'echo "Error: no test specified" && exit 1') {
      return null;
    }
    return "npm test";
  } catch {
    return null;
  }
}

function readPythonTest(root: string): string | null {
  const pyproject = path.join(root, "pyproject.toml");
  if (existsSync(pyproject) && /pytest/i.test(readFileSync(pyproject, "utf8"))) return "pytest";
  if (existsSync(path.join(root, "pytest.ini"))) return "pytest";
  const requirements = path.join(root, "requirements.txt");
  if (existsSync(requirements) && /^pytest([=<>\s]|$)/im.test(readFileSync(requirements, "utf8"))) return "pytest";
  return null;
}

export function defaultAgentFallback(provider: AgentProviderName): AgentProviderName {
  if (provider === "gemini") return "open";
  if (provider === "open") return "gemini";
  return "local";
}

/** Provider, then fallback, then the local compiler. Duplicates are dropped. */
export function agentRoute(agent: { provider: AgentProviderName; fallback?: AgentProviderName }): AgentProviderName[] {
  const fallback = agent.fallback ?? defaultAgentFallback(agent.provider);
  const order: AgentProviderName[] = [];
  for (const name of [agent.provider, fallback, "local" as const]) {
    if (!order.includes(name)) order.push(name);
  }
  return order;
}

function parseAgentProvider(value: unknown, label: string): AgentProviderName {
  if (value === "gemini" || value === "open" || value === "local") return value;
  throw new Error(`${label} must be gemini, open, or local.`);
}

function mapping(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a mapping.`);
  }
  return value as Record<string, unknown>;
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be a list of strings.`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`${label}[${index}] must be a non-empty string.`);
    }
    return entry.trim();
  });
}

function parseDelete(value: unknown, filename: string): Policy {
  if (value === "allow" || value === "deny" || value === "require-approval") return value;
  throw new Error(`${filename}: delete must be allow, deny, or require-approval.`);
}

function parseAttempts(value: unknown, filename: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 20) {
    throw new Error(`${filename}: attempts must be a whole number from 1 to 20.`);
  }
  return value;
}

function parseBudgets(value: unknown, filename: string): RunBudgets {
  if (value == null) {
    return { timeCeilingMs: DEFAULT_TIME_CEILING_MS, tokenCeiling: DEFAULT_TOKEN_CEILING };
  }
  const record = mapping(value, `${filename}: budgets`);
  return {
    timeCeilingMs: parseCeiling(record.timeCeilingMs, `${filename}: budgets.timeCeilingMs`, DEFAULT_TIME_CEILING_MS),
    tokenCeiling: parseCeiling(record.tokenCeiling, `${filename}: budgets.tokenCeiling`, DEFAULT_TOKEN_CEILING),
  };
}

function parseCeiling(value: unknown, label: string, fallback: number): number {
  if (value == null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

function parseAccept(value: unknown, filename: string): AcceptStrategy {
  if (value === "branch" || value === "apply-uncommitted") return value;
  throw new Error(`${filename}: accept must be branch or apply-uncommitted.`);
}
