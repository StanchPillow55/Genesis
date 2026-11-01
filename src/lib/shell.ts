import { spawn } from "node:child_process";
import type { CommandResult } from "./verifier";

const OUTPUT_CAP = 16_000;

export const REDACTED_ENV_VARS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "PROOFLOOP_TOKEN",
  "SIGN_PRIVATE_KEY",
  "DATABASE_URL",
]);

export function sanitizeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (REDACTED_ENV_VARS.has(key)) continue;
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

export async function runShellCommand(
  command: string,
  options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<CommandResult> {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      command,
      exitCode: 1,
      stdout: "",
      stderr: "Verifier command is empty.",
      timedOut: false,
    };
  }

  const timeoutMs = options?.timeoutMs ?? 60_000;
  const cwd = options?.cwd ?? process.cwd();
  const cleanEnv = sanitizeEnvironment(options?.env ?? process.env);

  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", trimmed], {
      cwd,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = clip(stdout + chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = clip(stderr + chunk.toString("utf8"));
    });

    child.on("error", (error) => {
      finish({
        command: trimmed,
        exitCode: 1,
        stdout,
        stderr: clip(error.message),
        timedOut: false,
      });
    });

    child.on("close", (code) => {
      finish({
        command: trimmed,
        exitCode: timedOut ? 124 : code ?? 1,
        stdout,
        stderr: timedOut ? clip(`${stderr}\nTimed out after ${timeoutMs}ms.`) : stderr,
        timedOut,
      });
    });
  });
}

function clip(value: string): string {
  if (value.length <= OUTPUT_CAP) return value;
  return value.slice(-OUTPUT_CAP);
}
