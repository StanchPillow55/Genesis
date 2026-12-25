import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { executeCommand } from "./command-choke";
import { mcpText } from "./mcp-text";
import { sanitizeEnvironment } from "./shell";
import {
  createMemoryWorkspace,
  normalizeWorkspacePath,
  unifiedDiff,
  WorkspaceFault,
  type Grant,
  type PolicyEngine,
  type Workspace,
  type WorkspaceAction,
  type WorkspaceFile,
  type WorkspaceDenied,
} from "./workspace";

export type SafetyProxyWorkspaceOptions = {
  root: string;
  policy: PolicyEngine;
  timeoutMs?: number;
  agentId?: string;
  disallowWrite?: boolean;
  disallowDelete?: boolean;
  pythonPath?: string;
  safetyProxyDir?: string;
};

export interface SafetyProxyWorkspace extends Workspace {
  client: Client;
  transport: StdioClientTransport;
  close(): Promise<void>;
}

/**
 * Where the Safety-Proxy checkout and its Python are: PROOFLOOP_SAFETY_PROXY_DIR, and
 * PROOFLOOP_SAFETY_PROXY_PYTHON if it is not the checkout's own .venv.
 */
export function safetyProxyPaths(
  options: Pick<SafetyProxyWorkspaceOptions, "pythonPath" | "safetyProxyDir"> = {},
): { dir: string; python: string } {
  const dir = options.safetyProxyDir ?? process.env.PROOFLOOP_SAFETY_PROXY_DIR;
  if (!dir) {
    throw new WorkspaceFault(
      "The safety-proxy gateway is on, but PROOFLOOP_SAFETY_PROXY_DIR does not name a Safety-Proxy checkout.",
    );
  }
  const root = path.resolve(dir);
  const python =
    options.pythonPath ?? process.env.PROOFLOOP_SAFETY_PROXY_PYTHON ?? path.join(root, ".venv/bin/python");
  for (const needed of [path.join(root, "proxy/mcp_gateway.py"), python]) {
    if (!existsSync(needed)) throw new WorkspaceFault(`The safety-proxy gateway needs ${needed}, which does not exist.`);
  }
  return { dir: root, python };
}

/**
 * Workspace mediated by the Safety-Proxy MCP Gateway.
 * Agent reads, writes, and deletes are routed through MCP tools and evaluated
 * fail-closed by Safety-Proxy. Verifier execution runs directly in the isolated root.
 */
export async function createSafetyProxyWorkspace(
  options: SafetyProxyWorkspaceOptions,
): Promise<SafetyProxyWorkspace> {
  const root = path.resolve(options.root);
  const { dir: safetyProxyDir, python: pythonPath } = safetyProxyPaths(options);
  const agentId = options.agentId ?? "proofloop-agent";

  // Safety-Proxy denies an agent every tool its allowlist does not name. This run gets
  // exactly the three it uses. JSON is valid YAML.
  const allowlistDir = await mkdtemp(path.join(os.tmpdir(), "proofloop-allowlist-"));
  const allowlistPath = path.join(allowlistDir, "allowlist.yaml");
  const allowlist = { agents: [{ agent_id: agentId, allowed_tools: ["read_file", "write_file", "delete_file"] }] };
  await writeFile(allowlistPath, JSON.stringify(allowlist), "utf8");
  const touched = new Map<string, { before: string | null }>();

  const transport = new StdioClientTransport({
    command: pythonPath,
    args: [
      "-m",
      "proxy.mcp_gateway",
      "--upstream-cmd",
      pythonPath,
      "--upstream-args",
      "-m tests.fixtures.mock_fs_mcp_server",
      "--workspace-root",
      root,
      "--agent-id",
      agentId,
      ...(options.disallowWrite ? ["--disallow-write"] : []),
      ...(options.disallowDelete ? ["--disallow-delete"] : []),
    ],
    env: {
      ...definedValues(sanitizeEnvironment()),
      PYTHONPATH: safetyProxyDir,
      OPA_ENABLED: "false",
      // No safety model runs here, so Safety-Proxy's rules decide alone. Set it to true to deny instead.
      FAIL_SAFE_DENY: process.env.FAIL_SAFE_DENY ?? "false",
      AGENT_ALLOWLIST_PATH: allowlistPath,
      DATABASE_URL: `sqlite:///${path.join(safetyProxyDir, "decisions.db")}`,
    },
    cwd: safetyProxyDir,
  });

  const client = new Client(
    { name: "proofloop-runtime", version: "1.0.0" },
    { capabilities: {} },
  );

  try {
    await client.connect(transport);
  } catch (error) {
    await rm(allowlistDir, { recursive: true, force: true });
    throw error;
  }

  const memory = createMemoryWorkspace({
    files: {},
    policy: options.policy,
    shell: (command) =>
      executeCommand(command, { cwd: root, timeoutMs: options.timeoutMs ?? 60_000 }),
  });

  return {
    client,
    transport,
    decide: (action) => memory.decide(action),
    async read(target, grant) {
      const action: WorkspaceAction = { type: "read", path: target };
      const gate = gatePath(options.policy, action, grant);
      if (!gate.ok) return gate;
      const full = resolveInside(root, gate.path);
      try {
        const res = await client.callTool({
          name: "read_file",
          arguments: { path: full },
        });
        if (res.isError) {
          const text = mcpText(res, "\n");
          if (text.includes("blocked by Safety-Proxy policy")) {
            return { ok: false, decision: "deny", action };
          }
          if (text.includes("FileNotFoundError") || text.includes("File not found")) {
            throw new WorkspaceFault(`${gate.path} is not in the workspace.`);
          }
          throw new WorkspaceFault(`Gateway error reading ${gate.path}: ${text}`);
        }
        return { ok: true, decision: "allow", value: mcpText(res) };
      } catch (err) {
        if (err instanceof WorkspaceFault) throw err;
        throw new WorkspaceFault(`Failed to read ${gate.path} via MCP Gateway: ${String(err)}`);
      }
    },
    async write(target, contents, grant) {
      const action: WorkspaceAction = { type: "write", path: target, contents };
      const gate = gatePath(options.policy, action, grant);
      if (!gate.ok) return gate;
      const full = resolveInside(root, gate.path);
      const before = await readOptional(full);
      if (!touched.has(gate.path)) touched.set(gate.path, { before });
      if (before === contents) {
        return { ok: true, decision: "allow", value: { changed: false } };
      }
      try {
        const res = await client.callTool({
          name: "write_file",
          arguments: { path: full, content: contents },
        });
        if (res.isError) {
          return { ok: false, decision: "deny", action };
        }
        return { ok: true, decision: "allow", value: { changed: true } };
      } catch {
        return { ok: false, decision: "deny", action };
      }
    },
    async delete(target, grant) {
      const action: WorkspaceAction = { type: "delete", path: target };
      const gate = gatePath(options.policy, action, grant);
      if (!gate.ok) return gate;
      const full = resolveInside(root, gate.path);
      const before = await readOptional(full);
      if (!touched.has(gate.path)) touched.set(gate.path, { before });
      try {
        const res = await client.callTool({
          name: "delete_file",
          arguments: { path: full },
        });
        if (res.isError) {
          return { ok: false, decision: "deny", action };
        }
        return { ok: true, decision: "allow", value: { deleted: true } };
      } catch {
        return { ok: false, decision: "deny", action };
      }
    },
    async diff(target, grant) {
      const action: WorkspaceAction = target ? { type: "diff", path: target } : { type: "diff" };
      const decision = options.policy.decide(action);
      if (decision === "deny" || (decision === "ask" && !grant?.approved)) {
        return { ok: false, decision: decision === "ask" ? "ask" : "deny", action };
      }
      const paths = target ? [normalizeWorkspacePath(target)] : [...touched.keys()].sort();
      const parts: string[] = [];
      for (const rel of paths) {
        const record = touched.get(rel);
        const before = record?.before ?? null;
        const after = await readOptional(resolveInside(root, rel));
        const text = unifiedDiff(rel, before, after);
        if (text) parts.push(text);
      }
      return { ok: true, decision: "allow", value: parts.join("") };
    },
    async status(grant) {
      const action: WorkspaceAction = { type: "status" };
      const decision = options.policy.decide(action);
      if (decision === "deny" || (decision === "ask" && !grant?.approved)) {
        return { ok: false, decision: decision === "ask" ? "ask" : "deny", action };
      }
      const files: WorkspaceFile[] = [];
      for (const [rel, record] of [...touched.entries()].sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        const after = await readOptional(resolveInside(root, rel));
        let state: "unchanged" | "modified" | "added" | "deleted" = "unchanged";
        if (record.before === null && after !== null) state = "added";
        else if (after === null) state = "deleted";
        else if (after !== record.before) state = "modified";
        files.push({ path: rel, state });
      }
      return { ok: true, decision: "allow", value: { files } };
    },
    exec(command, grant) {
      return memory.exec(command, grant);
    },
    async close() {
      try {
        await transport.close();
      } catch {
        // ignore close errors
      }
      await rm(allowlistDir, { recursive: true, force: true });
    },
  };
}

function gatePath(
  policy: PolicyEngine,
  action: WorkspaceAction & { path: string },
  grant?: Grant,
): { ok: true; path: string } | WorkspaceDenied {
  let rel: string;
  try {
    rel = normalizeWorkspacePath(action.path);
  } catch {
    return { ok: false, decision: "deny", action };
  }
  const normalized = { ...action, path: rel } as WorkspaceAction;
  const decision = policy.decide(normalized);
  if (decision === "allow" || (decision === "ask" && grant?.approved)) {
    return { ok: true, path: rel };
  }
  return { ok: false, decision, action: normalized };
}

function definedValues(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function resolveInside(root: string, rel: string): string {
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new WorkspaceFault(`Path is outside the workspace: ${rel}`);
  }
  return full;
}

async function readOptional(full: string): Promise<string | null> {
  try {
    return await readFile(full, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : "";
    if (code === "ENOENT") return null;
    throw error;
  }
}
