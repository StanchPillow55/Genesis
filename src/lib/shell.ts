import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult } from "./verifier";

const OUTPUT_CAP = 16_000;

export const REDACTED_ENV_VARS = new Set([
  // Model API keys & developer secrets
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "PROOFLOOP_TOKEN",
  "SIGN_PRIVATE_KEY",
  "DATABASE_URL",
  // Dynamic linker / library hijacking
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
]);

export function sanitizeEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (REDACTED_ENV_VARS.has(key)) continue;
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

export type SandboxOptions = {
  enabled?: boolean;
  allowNetwork?: boolean;
  writablePaths?: string[];
};

export function isSandboxAvailable(): boolean {
  if (process.env.PROOFLOOP_SANDBOX === "none" || process.env.PROOFLOOP_SANDBOX === "false") {
    return false;
  }
  return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
}

export function buildSeatbeltProfile(options: {
  cwd: string;
  allowNetwork?: boolean;
  writablePaths?: string[];
}): string {
  const allowNetwork = options.allowNetwork ?? false;
  let canonicalCwd: string;
  try {
    canonicalCwd = realpathSync(options.cwd);
  } catch {
    canonicalCwd = path.resolve(options.cwd);
  }

  const homeDir = os.homedir();
  let canonicalHome: string;
  try {
    canonicalHome = realpathSync(homeDir);
  } catch {
    canonicalHome = homeDir;
  }

  const extraSubpaths = (options.writablePaths ?? [])
    .map((p) => {
      try {
        return realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    })
    .map((p) => `(subpath "${p}")`)
    .join("\n  ");

  return `(version 1)
(allow default)
${allowNetwork ? "" : "(deny network*)"}
(deny file-write* (subpath "${canonicalHome}"))
(allow file-write*
  (subpath "${canonicalCwd}")
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (subpath "/dev")
  ${extraSubpaths}
)
`;
}

export async function runShellCommand(
  command: string,
  options?: {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    sandbox?: boolean | SandboxOptions;
  },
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

  // Determine sandboxing
  let useSandbox = false;
  let allowNetwork = false;
  let writablePaths: string[] = [];

  if (options?.sandbox !== false) {
    if (typeof options?.sandbox === "object") {
      useSandbox = options.sandbox.enabled ?? isSandboxAvailable();
      allowNetwork = options.sandbox.allowNetwork ?? false;
      writablePaths = options.sandbox.writablePaths ?? [];
    } else {
      useSandbox = isSandboxAvailable();
    }
  }

  let executable = "sh";
  let args = ["-c", trimmed];

  if (useSandbox && process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = buildSeatbeltProfile({ cwd, allowNetwork, writablePaths });
    executable = "/usr/bin/sandbox-exec";
    args = ["-p", profile, "sh", "-c", trimmed];
  }

  return new Promise((resolve) => {
    const isPosix = process.platform !== "win32";
    const child = spawn(executable, args, {
      cwd,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: isPosix,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const killProcessGroup = () => {
      if (!child.pid) return;
      try {
        if (isPosix) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore if already dead
        }
      }
    };

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessGroup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = clip(stdout + chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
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
