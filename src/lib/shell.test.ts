import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSandboxAvailable, runShellCommand, sanitizeEnvironment } from "./shell";

/** Why containment tests cannot run here, or false when they can. */
const sandboxSkip = isSandboxAvailable() ? false : "No OS sandbox is available on this platform.";

test("sanitizeEnvironment redacts sensitive credentials, tokens, and library injection variables", () => {
  const dirty = {
    PATH: "/bin:/usr/bin",
    GEMINI_API_KEY: "secret-gemini-key",
    GOOGLE_API_KEY: "secret-google-key",
    ANTHROPIC_API_KEY: "secret-anthropic-key",
    OPENAI_API_KEY: "secret-openai-key",
    PROOFLOOP_OPEN_API_KEY: "secret-open-model-key",
    PROOFLOOP_TOKEN: "secret-launch-token",
    SIGN_PRIVATE_KEY: "secret-sign-key",
    DATABASE_URL: "sqlite:///secret.db",
    LD_PRELOAD: "/tmp/evil.so",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
    DYLD_LIBRARY_PATH: "/tmp/evil-libs",
    OTHER_VAR: "allowed-value",
  };
  const sanitized = sanitizeEnvironment(dirty as unknown as NodeJS.ProcessEnv);
  assert.equal(sanitized.PATH, "/bin:/usr/bin");
  assert.equal(sanitized.OTHER_VAR, "allowed-value");
  assert.equal(sanitized.GEMINI_API_KEY, undefined);
  assert.equal(sanitized.GOOGLE_API_KEY, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.PROOFLOOP_OPEN_API_KEY, undefined);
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

test("runShellCommand under sandbox blocks unauthorized network egress", { skip: sandboxSkip }, async () => {
  const res = await runShellCommand("nc -z -w 1 8.8.8.8 53", {
    sandbox: { allowNetwork: false },
    timeoutMs: 5000,
  });
  assert.notEqual(res.exitCode, 0, "Network call must fail under sandbox");
});

test("runShellCommand under sandbox prevents write escapes outside cwd", { skip: sandboxSkip }, async () => {
  const testDir = path.join(os.homedir(), ".proofloop_sandbox_escape_test_" + Date.now());
  const escapeTarget = path.join(testDir, "escape.txt");
  mkdirSync(testDir, { recursive: true });

  try {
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

test("runShellCommand under sandbox prevents unauthorized reads of private credential files", { skip: sandboxSkip }, async () => {
  const privateDir = path.join(os.homedir(), ".proofloop_private_cred_test_" + Date.now());
  const secretFile = path.join(privateDir, "id_rsa");
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(secretFile, "PRIVATE_KEY_CONTENT", { mode: 0o600 });

  const isolatedCwd = path.join(os.tmpdir(), "proofloop_wt_test_" + Date.now());
  mkdirSync(isolatedCwd, { recursive: true });

  try {
    const res = await runShellCommand(`cat "${secretFile}"`, {
      cwd: isolatedCwd,
      sandbox: {
        deniedReadPaths: [privateDir],
      },
    });
    assert.notEqual(res.exitCode, 0, "Reading private file must fail under sandbox");
    assert.match(res.stderr + res.stdout, /Operation not permitted|Permission denied/);
  } finally {
    rmSync(isolatedCwd, { recursive: true, force: true });
    rmSync(privateDir, { recursive: true, force: true });
  }
});

test("runShellCommand under sandbox blocks symlink read traversal escape", { skip: sandboxSkip }, async () => {
  const privateDir = path.join(os.homedir(), ".proofloop_symlink_read_test_" + Date.now());
  const secretFile = path.join(privateDir, "secret_token.txt");
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(secretFile, "SECRET_TOKEN_VALUE");

  const isolatedCwd = path.join(os.tmpdir(), "proofloop_wt_test_" + Date.now());
  mkdirSync(isolatedCwd, { recursive: true });
  const symlinkPath = path.join(isolatedCwd, "escaped_token_link.txt");
  symlinkSync(secretFile, symlinkPath);

  try {
    const res = await runShellCommand(`cat "${symlinkPath}"`, {
      cwd: isolatedCwd,
      sandbox: {
        deniedReadPaths: [privateDir],
      },
    });
    assert.notEqual(res.exitCode, 0, "Reading through symlink must be blocked by kernel seatbelt");
    assert.match(res.stderr + res.stdout, /Operation not permitted|Permission denied/);
  } finally {
    rmSync(isolatedCwd, { recursive: true, force: true });
    rmSync(privateDir, { recursive: true, force: true });
  }
});

test("runShellCommand under sandbox blocks symlink write traversal escape", { skip: sandboxSkip }, async () => {
  const forbiddenDir = path.join(os.homedir(), ".proofloop_symlink_write_test_" + Date.now());
  const forbiddenFile = path.join(forbiddenDir, "target.txt");
  mkdirSync(forbiddenDir, { recursive: true });
  writeFileSync(forbiddenFile, "ORIGINAL");

  const isolatedCwd = path.join(os.tmpdir(), "proofloop_wt_test_" + Date.now());
  mkdirSync(isolatedCwd, { recursive: true });
  const symlinkPath = path.join(isolatedCwd, "write_link.txt");
  symlinkSync(forbiddenFile, symlinkPath);

  try {
    const res = await runShellCommand(`echo "HACKED" > "${symlinkPath}"`, {
      cwd: isolatedCwd,
      sandbox: true,
    });
    assert.notEqual(res.exitCode, 0, "Writing through symlink outside cwd must be blocked");
    assert.match(res.stderr + res.stdout, /Operation not permitted|Permission denied/);
    assert.equal(readFileSync(forbiddenFile, "utf8").trim(), "ORIGINAL");
  } finally {
    rmSync(isolatedCwd, { recursive: true, force: true });
    rmSync(forbiddenDir, { recursive: true, force: true });
  }
});

test("runShellCommand refuses execution when sandbox is required but unavailable", async () => {
  const origSandboxEnv = process.env.PROOFLOOP_SANDBOX;
  try {
    process.env.PROOFLOOP_SANDBOX = "none";
    const res = await runShellCommand("echo 'should not run'", {
      sandbox: { required: true },
    });
    assert.equal(res.exitCode, 126);
    assert.match(res.stderr, /Execution refused: OS-level sandbox containment is strictly required/);
  } finally {
    process.env.PROOFLOOP_SANDBOX = origSandboxEnv;
  }
});

test("runShellCommand cleanly aborts and kills child process group upon signal", async () => {
  const ac = new AbortController();
  const startTime = Date.now();

  const promise = runShellCommand("sh -c 'sleep 10'", {
    signal: ac.signal,
    timeoutMs: 30_000,
    sandbox: false,
  });

  setTimeout(() => ac.abort(), 200);
  const res = await promise;
  const duration = Date.now() - startTime;

  assert.equal(res.exitCode, 130);
  assert.match(res.stderr, /Command aborted by caller signal/);
  assert.ok(duration < 2000, `Process group should be aborted promptly, took ${duration}ms`);
});

test("runShellCommand handles CPU exhaustion (infinite loop) by terminating process group at timeout", async () => {
  const startTime = Date.now();
  const res = await runShellCommand("while true; do :; done", {
    timeoutMs: 500,
    sandbox: true,
  });
  const duration = Date.now() - startTime;

  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
  assert.ok(duration < 2500, `Infinite loop should be killed at timeout, took ${duration}ms`);
});

test("runShellCommand terminates entire child process group on timeout", async () => {
  const startTime = Date.now();
  const res = await runShellCommand("sh -c 'sleep 10'", {
    timeoutMs: 500,
    sandbox: false,
  });
  const duration = Date.now() - startTime;
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
  assert.ok(duration < 2500, `Command should terminate near timeout, took ${duration}ms`);
});
