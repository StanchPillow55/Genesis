import assert from "node:assert/strict";
import test from "node:test";
import { runShellCommand, sanitizeEnvironment } from "./shell";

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
});

test("runShellCommand does not leak sensitive environment variables to verifier child process", async () => {
  const originalGemini = process.env.GEMINI_API_KEY;
  const originalToken = process.env.PROOFLOOP_TOKEN;
  try {
    process.env.GEMINI_API_KEY = "test-sensitive-gemini-key";
    process.env.PROOFLOOP_TOKEN = "test-sensitive-token";

    const res = await runShellCommand("echo GEMINI=$GEMINI_API_KEY TOKEN=$PROOFLOOP_TOKEN");
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), "GEMINI= TOKEN=");
  } finally {
    process.env.GEMINI_API_KEY = originalGemini;
    process.env.PROOFLOOP_TOKEN = originalToken;
  }
});
