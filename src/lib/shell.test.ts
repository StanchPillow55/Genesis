import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSandboxAvailable, runShellCommand, sanitizeEnvironment } from "./shell";

test("sanitizeEnvironment redacts sensitive credentials and tokens", () => {
  const dirty = {
    PATH: "/bin:/usr/bin",
    GEMINI_API_KEY: "secret-gemini-key",
    GOOGLE_API_KEY: "secret-google-key",
    ANTHROPIC_API_KEY: "secret-anthropic-key",
    OPENAI_API_KEY: "secret-openai-key",
    PROOFLOOP_TOKEN: "secret-launch-token",
    SIGN_PRIVATE_KEY: "secret-sign-key",
    DATABASE_URL: "sqlite:///secret.db",
    LD_PRELOAD: "/tmp/evil.so",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
    DYLD_LIBRARY_PATH: "/tmp/evil-libs",
    OTHER_VAR: "allowed-value",
  };
  const sanitized = sanitizeEnvironment(dirty);
  assert.equal(sanitized.PATH, "/bin:/usr/bin");
  assert.equal(sanitized.OTHER_VAR, "allowed-value");
  assert.equal(sanitized.GEMINI_API_KEY, undefined);
  assert.equal(sanitized.GOOGLE_API_KEY, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.PROOFLOOP_TOKEN, undefined);
  assert.equal(sanitized.SIGN_PRIVATE_KEY, undefined);
  assert.equal(sanitized.DATABASE_URL, undefined);
  assert.equal(sanitized.LD_PRELOAD, undefined);
  assert.equal(sanitized.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(sanitized.DYLD_LIBRARY_PATH, undefined);
});

test("runShellCommand does not leak sensitive environment variables to verifier child process", async () => {
  const originalGemini = process.env.GEMINI_API_KEY;
  const originalToken = process.env.PROOFLOOP_TOKEN;
  try {
    process.env.GEMINI_API_KEY = "test-sensitive-gemini-key";
    process.env.PROOFLOOP_TOKEN = "test-sensitive-token";

    const res = await runShellCommand("echo GEMINI=$GEMINI_API_KEY TOKEN=$PROOFLOOP_TOKEN", {
      sandbox: false,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), "GEMINI= TOKEN=");
  } finally {
    process.env.GEMINI_API_KEY = originalGemini;
    process.env.PROOFLOOP_TOKEN = originalToken;
  }
});

test("runShellCommand under sandbox blocks unauthorized network egress", async () => {
  if (!isSandboxAvailable()) return;

  // Running a network probe in sandbox mode should fail
  const res = await runShellCommand("nc -z -w 1 8.8.8.8 53", {
    sandbox: { allowNetwork: false },
    timeoutMs: 5000,
  });
  assert.notEqual(res.exitCode, 0, "Network call must fail under sandbox");
});

test("runShellCommand under sandbox prevents write escapes outside cwd", async () => {
  if (!isSandboxAvailable()) return;

  const testDir = path.join(os.homedir(), ".proofloop_sandbox_escape_test_" + Date.now());
  const escapeTarget = path.join(testDir, "escape.txt");
  mkdirSync(testDir, { recursive: true });

  try {
    // Attempt to write outside cwd to another directory in $HOME
    const isolatedCwd = path.join(os.tmpdir(), "proofloop_wt_test_" + Date.now());
    mkdirSync(isolatedCwd, { recursive: true });

    try {
      const res = await runShellCommand(`touch "${escapeTarget}"`, {
        cwd: isolatedCwd,
        sandbox: true,
      });
      assert.notEqual(res.exitCode, 0, "Writing outside cwd must fail with permission denied");
      assert.match(res.stderr + res.stdout, /Operation not permitted|Permission denied/);
      assert.equal(existsSync(escapeTarget), false, "File must not be created");
    } finally {
      rmSync(isolatedCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
});

test("runShellCommand terminates entire child process group on timeout", async () => {
  const startTime = Date.now();
  // Spawns a background sleep inside a subshell
  const res = await runShellCommand("sh -c 'sleep 10'", {
    timeoutMs: 500,
    sandbox: false,
  });
  const duration = Date.now() - startTime;
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
  assert.ok(duration < 2500, `Command should terminate near timeout, took ${duration}ms`);
});
