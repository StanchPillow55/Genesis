import { spawn, spawnSync } from "node:child_process";
import { parseJsonObject, parseProposedStep, type AgentBackend, type AgentCapabilities } from "./agent";
import { renderAgentPrompt } from "./gemini-agent";

export const CLAUDE_CAPABILITIES: AgentCapabilities = {
  write: true,
  shell: false,
  review: false,
};

/**
 * Headless Claude Code adapter. Tests inject `invoke` and `available`.
 * A missing binary is a failure, not a invented step.
 */
export function createClaudeCodeBackend(options?: {
  bin?: string;
  available?: () => boolean;
  invoke?: (prompt: string) => Promise<string>;
}): AgentBackend {
  const bin = options?.bin ?? "claude";
  return {
    name: "claude-code",
    capabilities: CLAUDE_CAPABILITIES,
    async proposeStep(context) {
      const available = options?.available ?? (() => binaryOnPath(bin));
      if (!available()) {
        throw new Error(`Claude Code CLI (${bin}) is not available. The local agent did not run.`);
      }
      const prompt = renderAgentPrompt(context);
      const text = options?.invoke ? await options.invoke(prompt) : await invokeClaude(bin, prompt);
      return parseProposedStep(parseJsonObject(text));
    },
  };
}

export function binaryOnPath(bin: string): boolean {
  // `command` is a shell builtin. Linux often has no such file, so run it through sh.
  const result =
    process.platform === "win32"
      ? spawnSync("where", [bin], { stdio: "ignore" })
      : spawnSync("sh", ["-c", 'command -v "$1"', "sh", bin], { stdio: "ignore" });
  return result.status === 0;
}

function invokeClaude(bin: string, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["-p", "--output-format", "json"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => {
      reject(new Error(`Claude Code CLI (${bin}) is not available. The local agent did not run.`));
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Claude Code CLI exited ${code ?? "unknown"}.`));
        return;
      }
      const text = readClaudeOutput(stdout);
      if (!text.trim()) {
        reject(new Error("Claude Code returned an empty step."));
        return;
      }
      resolve(text);
    });
    child.stdin.end(prompt);
  });
}

function readClaudeOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { result?: unknown; content?: unknown };
    if (typeof parsed.result === "string") return parsed.result;
    if (typeof parsed.content === "string") return parsed.content;
  } catch {
    return trimmed;
  }
  return trimmed;
}
