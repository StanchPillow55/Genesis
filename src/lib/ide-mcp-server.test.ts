import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createProofLoopMcpServer,
  validateProjectPath,
} from "./ide-mcp-server";
import type { AgentBackend } from "./agent";
import { mcpText } from "./mcp-text";

test("ProofLoop IDE MCP Server: Tool discovery and schema validation", async () => {
  const { server } = createProofLoopMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const client = new Client({ name: "test-ide-client", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  try {
    const tools = await client.listTools();
    const toolNames = tools.tools.map((t) => t.name).sort();

    assert.deepEqual(toolNames, [
      "proofloop_cancel_task",
      "proofloop_get_policy_decisions",
      "proofloop_get_proof_artifact",
      "proofloop_get_verifier_results",
      "proofloop_get_task_status",
      "proofloop_list_tasks",
      "proofloop_start_verification",
    ].sort());

    const startTool = tools.tools.find((t) => t.name === "proofloop_start_verification");
    assert.ok(startTool);
    assert.ok(startTool.inputSchema);
    assert.deepEqual(startTool.inputSchema.required, ["projectPath"]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("ProofLoop IDE MCP Server: Security boundaries and path authorization", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mcp-roots-")));
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "mcp-outside-")));
  const allowedRoots = [root];

  // 1. Directory traversal rejected
  assert.throws(
    () => validateProjectPath(`${root}/../other`, allowedRoots),
    /Directory traversal detected/,
  );
  assert.throws(
    () => validateProjectPath(`${root}/sub/../../etc/passwd`, allowedRoots),
    /Directory traversal detected/,
  );

  // 2. Paths outside allowed roots rejected
  assert.throws(
    () => validateProjectPath("/tmp", allowedRoots),
    /Unauthorized project path/,
  );
  assert.throws(
    () => validateProjectPath(outside, allowedRoots),
    /Unauthorized project path/,
  );

  // 3. Non-existent path rejected
  assert.throws(
    () => validateProjectPath(path.join(root, "nonexistent"), allowedRoots),
    /Not a directory/,
  );

  // 4. Directory lacking proofloop.yaml rejected by default
  const emptyDir = path.join(tmpdir(), "empty_project_test_" + Date.now());
  await mkdir(emptyDir, { recursive: true });
  try {
    assert.throws(
      () => validateProjectPath(emptyDir, [emptyDir], { requireConfig: true }),
      /lacks a proofloop.yaml contract/,
    );
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }

  // 5. Sensitive system locations rejected
  assert.throws(
    () => validateProjectPath("/etc", ["/etc"]),
    /Access to sensitive system or credential path/,
  );
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

test("ProofLoop IDE MCP Server: Lifecycle management (start, poll, status, cancel)", async () => {
  const baseDir = await realpath(await mkdtemp(path.join(tmpdir(), "mcp-lifecycle-")));

  try {
    // Write minimal proofloop.yaml
    await writeFile(
      path.join(baseDir, "proofloop.yaml"),
      `version: 1
agent:
  provider: gemini
goal: "Sample test goal"
gateway: none
attempts: 2
delete: deny
accept: branch
verify:
  commands:
    - "echo 'verifier check'"
write:
  globs:
    - "**/*"
`,
    );

    // Initialize git
    const { execSync } = await import("node:child_process");
    execSync("git init -b main", { cwd: baseDir });
    execSync("git config user.name 'Test' && git config user.email 'test@example.com'", { cwd: baseDir });
    execSync("git add . && git commit -m 'initial'", { cwd: baseDir });

    const mockBackend: AgentBackend = {
      name: "test-mock-backend",
      async proposeStep() {
        return {
          rationale: "Mock proposal for test",
          summary: "Mock summary",
          actions: [],
        };
      },
    };

    const { server } = createProofLoopMcpServer({
      allowedRoots: [baseDir],
      mockBackend,
      autoAccept: false,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-ide-client", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    try {
      // 1. Start verification task
      const startRes = await client.callTool({
        name: "proofloop_start_verification",
        arguments: {
          projectPath: baseDir,
          agentBackend: "mock",
          waitForCompletion: false,
        },
      });

      const startData = JSON.parse(mcpText(startRes));
      assert.ok(startData.taskId, "taskId must be returned");
      const taskId = startData.taskId;
      assert.equal(startData.goal, "Sample test goal");

      await assert.rejects(
        client.callTool({
          name: "proofloop_start_verification",
          arguments: { projectPath: baseDir, agentBackend: "mock", acceptStrategy: "inplace" },
        }),
        /acceptStrategy must be/,
      );

      // 2. Poll task status
      const statusRes = await client.callTool({
        name: "proofloop_get_task_status",
        arguments: { taskId },
      });
      const statusData = JSON.parse(mcpText(statusRes));
      assert.equal(statusData.taskId, taskId);
      assert.ok(["running", "proved", "stopped"].includes(statusData.status));

      // 3. List tasks
      const listRes = await client.callTool({
        name: "proofloop_list_tasks",
        arguments: {},
      });
      const listData = JSON.parse(mcpText(listRes));
      assert.ok(Array.isArray(listData.tasks));
      assert.ok(listData.tasks.some((t: { taskId: string }) => t.taskId === taskId));

      // 4. Query verifier results
      const verifierRes = await client.callTool({
        name: "proofloop_get_verifier_results",
        arguments: { taskId },
      });
      const verifierData = JSON.parse(mcpText(verifierRes));
      assert.equal(verifierData.taskId, taskId);
      assert.ok(Array.isArray(verifierData.checks));

      // 5. Query policy decisions
      const policyRes = await client.callTool({
        name: "proofloop_get_policy_decisions",
        arguments: { taskId },
      });
      const policyData = JSON.parse(mcpText(policyRes));
      assert.equal(policyData.taskId, taskId);
      assert.ok(typeof policyData.summary.total === "number");
      assert.equal(policyData.gateway, "none");

      // 6. Cancel task
      const cancelRes = await client.callTool({
        name: "proofloop_cancel_task",
        arguments: { taskId },
      });
      const cancelData = JSON.parse(mcpText(cancelRes));
      assert.equal(cancelData.taskId, taskId);
      assert.equal(cancelData.status, "stopped");
      assert.equal(cancelData.discarded, true);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("ProofLoop IDE MCP Server: Invalid parameters and error reporting", async () => {
  const { server } = createProofLoopMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-ide-client", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  try {
    // 1. Missing projectPath
    await assert.rejects(
      async () => client.callTool({ name: "proofloop_start_verification", arguments: {} }),
      /projectPath is required/,
    );

    // 2. Invalid taskId on status query
    await assert.rejects(
      async () => client.callTool({ name: "proofloop_get_task_status", arguments: { taskId: "nonexistent_task_id" } }),
      /Unknown taskId/,
    );

    // 3. Unknown tool call
    await assert.rejects(
      async () => client.callTool({ name: "unknown_tool", arguments: {} }),
      /Unknown tool/,
    );
  } finally {
    await client.close();
    await server.close();
  }
});
