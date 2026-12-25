import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalizeRoot } from "./session";
import { getSessionRegistry } from "./session-store";
import { loadProjectConfig } from "./project-config";
import type { LoopContract } from "./contract";
import type { AgentBackend } from "./agent";
import {
  startLocalRun,
  getLocalRun,
  stopLocalRun,
  acceptLocalRun,
  discardLocalRun,
} from "./run-registry";

export type TrackedTask = {
  taskId: string;
  projectId: string;
  projectPath: string;
  goal: string;
  acceptStrategy: string;
  startedAt: number;
  settledPromise?: Promise<void>;
};

export type ProofLoopMcpServerOptions = {
  allowedRoots?: string[];
  allowedProjects?: string[];
  mockBackend?: AgentBackend;
  autoAccept?: boolean;
};

export function getAllowedProjects(): string[] {
  const explicitProjects = process.env.PROOFLOOP_ALLOWED_PROJECTS;
  if (explicitProjects) {
    return explicitProjects
      .split(/[:,]/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        try {
          return realpathSync(path.resolve(p));
        } catch {
          return path.resolve(p);
        }
      });
  }

  const configured = process.env.PROOFLOOP_ALLOWED_ROOTS;
  if (configured) {
    return configured
      .split(":")
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        try {
          return realpathSync(path.resolve(r));
        } catch {
          return path.resolve(r);
        }
      });
  }

  // Least-privilege default: only the current working directory
  try {
    return [realpathSync(process.cwd())];
  } catch {
    return [path.resolve(process.cwd())];
  }
}

export function getAllowedRoots(): string[] {
  return getAllowedProjects();
}

export function validateProjectPath(
  projectPath: string,
  allowedRoots: string[] = getAllowedRoots(),
  options?: { requireConfig?: boolean },
): string {
  if (!projectPath || typeof projectPath !== "string") {
    throw new McpError(
      ErrorCode.InvalidParams,
      "projectPath is required and must be a non-empty string.",
    );
  }

  // Explicitly prevent directory traversal patterns before resolving
  if (projectPath.includes("..")) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Directory traversal detected in projectPath: "${projectPath}". Access denied.`,
    );
  }

  let resolved: string;
  try {
    resolved = canonicalizeRoot(projectPath);
  } catch (err) {
    throw new McpError(
      ErrorCode.InvalidParams,
      err instanceof Error ? err.message : String(err),
    );
  }

  // Check against sensitive system locations and credential directories
  const sensitivePrefixes = [
    "/etc",
    "/private/etc",
    "/System",
    "/Library",
    "/usr",
    "/bin",
    "/sbin",
    path.join(os.homedir(), ".ssh"),
    path.join(os.homedir(), ".aws"),
    path.join(os.homedir(), ".gemini"),
  ];

  if (sensitivePrefixes.some((s) => resolved === s || resolved.startsWith(s + path.sep))) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Access to sensitive system or credential path "${resolved}" is strictly prohibited.`,
    );
  }

  const canonicalRoots = allowedRoots.map((r) => {
    try {
      return realpathSync(path.resolve(r));
    } catch {
      return path.resolve(r);
    }
  });

  const isAllowed = canonicalRoots.some(
    (root) =>
      resolved === root ||
      resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
  );

  if (!isAllowed) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unauthorized project path: "${resolved}" is not within authorized workspace roots (${allowedRoots.join(", ")}). Access denied.`,
    );
  }

  if (options?.requireConfig !== false) {
    const configPath = path.join(resolved, "proofloop.yaml");
    if (!existsSync(configPath)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Project path "${resolved}" lacks a proofloop.yaml contract. Only configured ProofLoop projects are authorized.`,
      );
    }
  }

  return resolved;
}

export function createProofLoopMcpServer(options?: ProofLoopMcpServerOptions): {
  server: Server;
  tasks: Map<string, TrackedTask>;
  close: () => Promise<void>;
} {
  const allowedRoots =
    options?.allowedProjects ?? options?.allowedRoots ?? getAllowedProjects();
  const tasks = new Map<string, TrackedTask>();

  const server = new Server(
    {
      name: "proofloop-ide-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "proofloop_start_verification",
          description:
            "Start an authorized ProofLoop verification and self-healing task in an isolated worktree.",
          inputSchema: {
            type: "object",
            properties: {
              projectPath: {
                type: "string",
                description:
                  "Filesystem path to the project directory. Must reside within configured workspace roots.",
              },
              goal: {
                type: "string",
                description:
                  "Optional verification goal. If omitted, uses the goal from proofloop.yaml.",
              },
              acceptStrategy: {
                type: "string",
                enum: ["branch", "apply-uncommitted"],
                description:
                  "What to do with a proved run. Defaults to the accept setting in proofloop.yaml.",
              },
              agentBackend: {
                type: "string",
                enum: ["gemini", "mock"],
                description:
                  "'gemini' uses the model order in proofloop.yaml. 'mock' proposes nothing and is for tests.",
              },
              waitForCompletion: {
                type: "boolean",
                description:
                  "If true, waits until the task reaches proved/stopped or timeoutMs before returning. Default false.",
              },
              timeoutMs: {
                type: "number",
                description:
                  "Maximum milliseconds to wait when waitForCompletion is true. Default 60000.",
              },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "proofloop_get_task_status",
          description:
            "Retrieve current status, attempt count, verifier checks, and proof state for a ProofLoop task.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: {
                type: "string",
                description: "Task identifier returned by proofloop_start_verification.",
              },
            },
            required: ["taskId"],
          },
        },
        {
          name: "proofloop_get_verifier_results",
          description:
            "Retrieve detailed verifier results (pytest / test commands, pass/fail status, and diagnostic output) for a task.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: {
                type: "string",
                description: "Task identifier.",
              },
            },
            required: ["taskId"],
          },
        },
        {
          name: "proofloop_get_policy_decisions",
          description:
            "Retrieve the edits the agent proposed, the policy decisions (allow/deny/ask), and audit summaries.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: {
                type: "string",
                description: "Task identifier.",
              },
            },
            required: ["taskId"],
          },
        },
        {
          name: "proofloop_cancel_task",
          description:
            "Cancel a live ProofLoop verification task and cleanly discard its isolated git worktree.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: {
                type: "string",
                description: "Task identifier to cancel.",
              },
            },
            required: ["taskId"],
          },
        },
        {
          name: "proofloop_get_proof_artifact",
          description:
            "Retrieve the proof, DecisionRecord JSON, and accepted git branch upon task completion.",
          inputSchema: {
            type: "object",
            properties: {
              taskId: {
                type: "string",
                description: "Task identifier.",
              },
            },
            required: ["taskId"],
          },
        },
        {
          name: "proofloop_list_tasks",
          description: "List all active and recent ProofLoop tasks tracked by this MCP server.",
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === "proofloop_start_verification") {
      const projectPath = args?.projectPath as string;
      const goal = args?.goal as string | undefined;
      const acceptStrategy = args?.acceptStrategy as string | undefined;
      const agentBackend = args?.agentBackend as "gemini" | "mock" | undefined;
      const waitForCompletion = Boolean(args?.waitForCompletion);
      const timeoutMs = typeof args?.timeoutMs === "number" ? args.timeoutMs : 60_000;

      const validatedRoot = validateProjectPath(projectPath, allowedRoots);
      const config = loadProjectConfig(validatedRoot);
      if (!config) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `No proofloop.yaml found in ${validatedRoot}. Please initialize ProofLoop.`,
        );
      }

      if (acceptStrategy !== undefined && acceptStrategy !== "branch" && acceptStrategy !== "apply-uncommitted") {
        throw new McpError(ErrorCode.InvalidParams, "acceptStrategy must be branch or apply-uncommitted.");
      }

      const sessionRegistry = getSessionRegistry();
      const session = sessionRegistry.registerProject(validatedRoot);

      const contract: LoopContract = {
        goal: goal?.trim() || config.goal || "Fix issues and verify all tests pass",
        maxAttempts: config.attempts ?? 4,
        policies: {
          modifyTests: "deny",
          delete: config.delete ?? "deny",
          editSource: "allow",
        },
        verifier: {
          commands: (config.verify?.commands ?? ["npm test"]).map((cmd) => ({
            type: "shell" as const,
            command: cmd,
          })),
        },
        writeGlobs: config.write?.globs ?? ["**/*"],
        uncertainty: null,
        acceptStrategy: acceptStrategy ?? config.accept,
      };

      let backend: AgentBackend | undefined;
      if (agentBackend === "mock" && options?.mockBackend) {
        backend = options.mockBackend;
      } else if (agentBackend === "mock") {
        backend = {
          name: "mock-backend",
          proposeStep: async () => ({
            rationale: "Mock test step",
            summary: "Mock step",
            actions: [],
          }),
        };
      }

      const runRecord = await startLocalRun({
        session,
        contract,
        backend,
        gateway: config.gateway ?? "safety-proxy",
      });

      const task: TrackedTask = {
        taskId: runRecord.runId,
        projectId: session.projectId,
        projectPath: validatedRoot,
        goal: contract.goal,
        acceptStrategy: contract.acceptStrategy ?? "branch",
        startedAt: Date.now(),
      };
      tasks.set(runRecord.runId, task);

      const autoAccept = options?.autoAccept ?? true;
      const completionPromise = monitorTaskCompletion(
        session.projectId,
        runRecord.runId,
        autoAccept,
      );
      task.settledPromise = completionPromise;

      if (waitForCompletion) {
        await Promise.race([
          completionPromise,
          new Promise((resolve) => setTimeout(resolve, timeoutMs)),
        ]);
      }

      const current = getLocalRun(session.projectId, runRecord.runId) ?? runRecord;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId: runRecord.runId,
                projectId: session.projectId,
                status: current.view.status,
                stopReason: current.view.stopReason,
                error: current.view.error,
                goal: contract.goal,
                acceptStrategy: contract.acceptStrategy,
                workspaceRoot: validatedRoot,
                attempt: current.view.attempt,
                maxAttempts: current.view.maxAttempts,
                checksPassed:
                  current.view.checks.length > 0 &&
                  current.view.checks.every((c) => c.passed),
                proofGenerated: current.view.status === "proved",
                acceptedBranch: current.accepted?.branch ?? null,
                message:
                  current.view.status === "running"
                    ? "Verification task started and running in background."
                    : `Task finished with status: ${current.view.status}`,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "proofloop_get_task_status") {
      const taskId = args?.taskId as string;
      const task = tasks.get(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown taskId: ${taskId}`);
      }
      let run = getLocalRun(task.projectId, taskId);
      if (!run) {
        throw new McpError(
          ErrorCode.InternalError,
          `Run record not found for taskId: ${taskId}`,
        );
      }
      // If task proved and auto-accept is finalizing the branch, give it a moment
      if (run.view.status === "proved" && !run.accepted?.branch && task.settledPromise) {
        await Promise.race([
          task.settledPromise,
          new Promise((r) => setTimeout(r, 1000)),
        ]);
        run = getLocalRun(task.projectId, taskId) ?? run;
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId,
                projectId: task.projectId,
                projectPath: task.projectPath,
                status: run.view.status,
                stopReason: run.view.stopReason,
                attempt: run.view.attempt,
                maxAttempts: run.view.maxAttempts,
                checksCount: run.view.checks.length,
                checksPassed:
                  run.view.checks.length > 0 &&
                  run.view.checks.every((c) => c.passed),
                policyDecisionsCount: run.view.policyDecisions.length,
                changedFiles: run.view.changedFiles,
                proofGenerated: run.view.status === "proved",
                acceptedBranch: run.accepted?.branch ?? null,
                discarded: run.discarded,
                error: run.view.error,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "proofloop_get_verifier_results") {
      const taskId = args?.taskId as string;
      const task = tasks.get(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown taskId: ${taskId}`);
      }
      const run = getLocalRun(task.projectId, taskId);
      if (!run) {
        throw new McpError(
          ErrorCode.InternalError,
          `Run record not found for taskId: ${taskId}`,
        );
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId,
                status: run.view.status,
                attempt: run.view.attempt,
                allPassed:
                  run.view.checks.length > 0 &&
                  run.view.checks.every((c) => c.passed),
                checks: run.view.checks,
                diff: run.view.diff,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "proofloop_get_policy_decisions") {
      const taskId = args?.taskId as string;
      const task = tasks.get(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown taskId: ${taskId}`);
      }
      const run = getLocalRun(task.projectId, taskId);
      if (!run) {
        throw new McpError(
          ErrorCode.InternalError,
          `Run record not found for taskId: ${taskId}`,
        );
      }
      const allowed = run.view.policyDecisions.filter(
        (d) => d.decision === "allow",
      ).length;
      const denied = run.view.policyDecisions.filter(
        (d) => d.decision === "deny",
      ).length;
      const ask = run.view.policyDecisions.filter(
        (d) => d.decision === "ask",
      ).length;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId,
                decisions: run.view.policyDecisions,
                summary: {
                  total: run.view.policyDecisions.length,
                  allowed,
                  denied,
                  ask,
                },
                gateway: run.gateway,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "proofloop_cancel_task") {
      const taskId = args?.taskId as string;
      const task = tasks.get(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown taskId: ${taskId}`);
      }
      stopLocalRun(task.projectId, taskId);
      await discardLocalRun(task.projectId, taskId);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId,
                status: "stopped",
                discarded: true,
                message:
                  "Task successfully cancelled and isolation worktree cleaned up.",
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "proofloop_get_proof_artifact") {
      const taskId = args?.taskId as string;
      const task = tasks.get(taskId);
      if (!task) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown taskId: ${taskId}`);
      }
      const run = getLocalRun(task.projectId, taskId);
      if (!run) {
        throw new McpError(
          ErrorCode.InternalError,
          `Run record not found for taskId: ${taskId}`,
        );
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                taskId,
                status: run.view.status,
                isProved: run.view.status === "proved",
                proof: run.view.proof,
                decisionRecord: run.view.decision,
                diff: run.view.diff,
                acceptedBranch: run.accepted?.branch ?? null,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    if (name === "proofloop_list_tasks") {
      const list = Array.from(tasks.values()).map((task) => {
        const run = getLocalRun(task.projectId, task.taskId);
        return {
          taskId: task.taskId,
          projectId: task.projectId,
          projectPath: task.projectPath,
          goal: task.goal,
          status: run ? run.view.status : "unknown",
          startedAt: new Date(task.startedAt).toISOString(),
          acceptedBranch: run?.accepted?.branch ?? null,
        };
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ tasks: list }, null, 2),
          },
        ],
      };
    }

    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
  });

  const close = async () => {
    for (const [taskId, task] of tasks.entries()) {
      try {
        stopLocalRun(task.projectId, taskId);
        await discardLocalRun(task.projectId, taskId);
      } catch {}
    }
    await server.close();
  };

  return { server, tasks, close };
}

async function monitorTaskCompletion(
  projectId: string,
  runId: string,
  autoAccept: boolean,
): Promise<void> {
  const checkInterval = 250;
  while (true) {
    const run = getLocalRun(projectId, runId);
    if (!run) break;
    if (
      run.view.status !== "running" &&
      run.view.status !== "waiting-for-approval"
    ) {
      if (run.view.status === "proved" && autoAccept && !run.accepted) {
        try {
          await acceptLocalRun(projectId, runId);
        } catch (e) {
          console.error(`[MCP] Failed to auto-accept run ${runId}:`, e);
        }
      }
      break;
    }
    await new Promise((r) => setTimeout(r, checkInterval));
  }
}
