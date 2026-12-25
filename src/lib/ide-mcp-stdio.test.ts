import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mcpText } from "./mcp-text";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("ProofLoop IDE MCP Server: Stdio protocol communication matching Cursor configuration", async () => {
  const mcpScriptPath = path.resolve(process.cwd(), "src/mcp-server.ts");
  const parent = await mkdtemp(path.join(os.tmpdir(), "mcp-stdio-"));
  const allowedProject = path.join(parent, "allowed");
  const siblingProject = path.join(parent, "sibling");
  await mkdir(allowedProject);
  await mkdir(siblingProject);

  const transport = new StdioClientTransport({
    command: "node",
    args: ["--import", "tsx", mcpScriptPath],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PROOFLOOP_GATEWAY: "safety-proxy",
      PROOFLOOP_ALLOWED_PROJECTS: allowedProject,
    },
  });

  const client = new Client({ name: "cursor-client-simulation", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  try {
    // 1. Tool discovery
    const tools = await client.listTools();
    assert.ok(tools.tools.length >= 7, "Must discover all 7 ProofLoop IDE tools");

    const toolNames = tools.tools.map((t) => t.name);
    assert.ok(toolNames.includes("proofloop_start_verification"));
    assert.ok(toolNames.includes("proofloop_get_task_status"));
    assert.ok(toolNames.includes("proofloop_get_verifier_results"));
    assert.ok(toolNames.includes("proofloop_get_policy_decisions"));
    assert.ok(toolNames.includes("proofloop_cancel_task"));
    assert.ok(toolNames.includes("proofloop_get_proof_artifact"));
    assert.ok(toolNames.includes("proofloop_list_tasks"));

    // 2. Call list tasks
    const listRes = await client.callTool({
      name: "proofloop_list_tasks",
      arguments: {},
    });
    const listData = JSON.parse(mcpText(listRes));
    assert.ok(Array.isArray(listData.tasks));

    // 3. Test that unauthorized sibling project is rejected by stdio server
    await assert.rejects(
      async () => {
        await client.callTool({
          name: "proofloop_start_verification",
          arguments: {
            projectPath: siblingProject,
          },
        });
      },
      /Unauthorized project path|Access denied/,
      "Must reject unauthorized project outside PROOFLOOP_ALLOWED_PROJECTS",
    );
  } finally {
    await client.close();
    await rm(parent, { recursive: true, force: true });
  }
});
