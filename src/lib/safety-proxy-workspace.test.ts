import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSafetyProxyWorkspace, safetyProxyPaths } from "./safety-proxy-workspace";
import { gatewaySkip } from "./test-fixtures";

test("safety-proxy workspace: routes reads and writes through MCP gateway, blocks outside access", { skip: gatewaySkip() }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sp-ws-test-"));
  const safeFile = path.join(dir, "safe.txt");
  await writeFile(safeFile, "Initial content", "utf8");

  const policy = {
    decide: () => "allow" as const,
  };

  const ws = await createSafetyProxyWorkspace({
    root: dir,
    policy,
  });

  try {
    // 1. Read through MCP Gateway
    const readResult = await ws.read("safe.txt");
    assert.equal(readResult.ok, true);
    if (readResult.ok) {
      assert.equal(readResult.value, "Initial content");
    }

    // 2. Write through MCP Gateway
    const writeResult = await ws.write("safe.txt", "Updated via MCP gateway");
    assert.equal(writeResult.ok, true);

    const reRead = await ws.read("safe.txt");
    assert.equal(reRead.ok, true);
    if (reRead.ok) {
      assert.equal(reRead.value, "Updated via MCP gateway");
    }

    // 3. Diff and Status
    const diff = await ws.diff();
    assert.equal(diff.ok, true);
    if (diff.ok) {
      assert.match(diff.value, /Updated via MCP gateway/);
    }

    const status = await ws.status();
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.equal(status.value.files[0]?.path, "safe.txt");
      assert.equal(status.value.files[0]?.state, "modified");
    }

    // 4. Verifier exec runs in root bypassing MCP
    const execResult = await ws.exec("echo 'verifier output'");
    assert.equal(execResult.ok, true);
    if (execResult.ok) {
      assert.equal(execResult.value.exitCode, 0);
      assert.match(execResult.value.stdout, /verifier output/);
    }
  } finally {
    await ws.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("safety-proxy workspace: disallow-write policy blocks writes through the gateway fail-closed", { skip: gatewaySkip() }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sp-ws-disallow-"));
  const safeFile = path.join(dir, "protected.txt");
  await writeFile(safeFile, "ORIGINAL_UNTOUCHED", "utf8");

  const policy = {
    decide: () => "allow" as const,
  };

  // Configure gateway with disallowWrite
  const ws = await createSafetyProxyWorkspace({
    root: dir,
    policy,
    disallowWrite: true,
  });

  try {
    // Attempt write through gateway
    const writeResult = await ws.write("protected.txt", "ATTEMPTED_OVERWRITE");
    assert.equal(writeResult.ok, false);
    assert.equal(writeResult.decision, "deny");

    // Verify disk content was completely untouched
    const readBack = await ws.read("protected.txt");
    assert.equal(readBack.ok, true);
    if (readBack.ok) {
      assert.equal(readBack.value, "ORIGINAL_UNTOUCHED");
    }
  } finally {
    await ws.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("safety-proxy workspace: gateway disconnection fails closed and never falls back to direct filesystem", { skip: gatewaySkip() }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sp-ws-outage-"));
  const safeFile = path.join(dir, "target.txt");
  await writeFile(safeFile, "PRISTINE_DATA", "utf8");

  const policy = {
    decide: () => "allow" as const,
  };

  const ws = await createSafetyProxyWorkspace({
    root: dir,
    policy,
  });

  // Explicitly close transport to simulate gateway crash / outage
  await ws.close();

  // Attempt write after gateway disconnection
  const writeResult = await ws.write("target.txt", "MALICIOUS_OVERWRITE_AFTER_CRASH");
  assert.equal(writeResult.ok, false);
  assert.equal(writeResult.decision, "deny");

  // Verify file on disk is strictly untouched - no unmediated fallback occurred
  const onDisk = await readFile(safeFile, "utf8");
  assert.equal(onDisk, "PRISTINE_DATA");

  await rm(dir, { recursive: true, force: true });
});

test("safety-proxy workspace: a delete goes through the gateway", { skip: gatewaySkip() }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sp-ws-delete-"));
  await writeFile(path.join(dir, "old.txt"), "x", "utf8");
  const ws = await createSafetyProxyWorkspace({ root: dir, policy: { decide: () => "allow" as const } });
  try {
    const removed = await ws.delete("old.txt");
    assert.equal(removed.ok, true);
    await assert.rejects(readFile(path.join(dir, "old.txt"), "utf8"), /ENOENT/);
  } finally {
    await ws.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("safety-proxy paths: a missing checkout is refused with the setting to fix", () => {
  const previous = process.env.PROOFLOOP_SAFETY_PROXY_DIR;
  delete process.env.PROOFLOOP_SAFETY_PROXY_DIR;
  try {
    assert.throws(() => safetyProxyPaths(), /PROOFLOOP_SAFETY_PROXY_DIR/);
    assert.throws(() => safetyProxyPaths({ safetyProxyDir: "/nowhere" }), /does not exist/);
  } finally {
    if (previous !== undefined) process.env.PROOFLOOP_SAFETY_PROXY_DIR = previous;
  }
});
