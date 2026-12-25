import { runShellCommand, type SandboxOptions } from "./shell";
import type { CommandResult } from "./verifier";

export type { SandboxOptions };

/**
 * The only production path that starts a verifier shell.
 * Wraps commands with OS-level sandboxing (macOS seatbelt) and environment
 * sanitization by default. Callers pass through workspace.exec, which allows
 * a command only when the current contract names it.
 */
export function executeCommand(
  command: string,
  options?: {
    cwd?: string;
    timeoutMs?: number;
    sandbox?: boolean | SandboxOptions;
    signal?: AbortSignal;
  },
): Promise<CommandResult> {
  return runShellCommand(command, options);
}
