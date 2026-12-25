import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withModelRetry } from "./gemini";
import { loadModelSettings } from "./model-env";

/** Answers from a script: a string is a reply, anything else is thrown. */
function scripted(replies: unknown[]) {
  const calls: string[] = [];
  const waits: number[] = [];
  const run = withModelRetry(
    ["a", "b"],
    async (model) => {
      calls.push(model);
      const reply = replies.shift();
      if (typeof reply === "string") return reply;
      throw reply;
    },
    async (ms) => void waits.push(ms),
  );
  return { run, calls, waits };
}

const overloaded = () => Object.assign(new Error("The model is overloaded"), { status: 503 });

test("an overloaded model is tried again after a wait", async () => {
  const { run, calls, waits } = scripted([overloaded(), overloaded(), "ok"]);
  assert.equal(await run, "ok");
  assert.deepEqual(calls, ["a", "b", "a"]);
  assert.deepEqual(waits, [1_000]);
});

test("retries stop, and the last error is reported", async () => {
  const { run, calls, waits } = scripted(Array.from({ length: 6 }, overloaded));
  await assert.rejects(run, /overloaded/);
  assert.equal(calls.length, 6);
  assert.deepEqual(waits, [1_000, 3_000]);
});

test("a bad request is not retried, even when it mentions generateContent", async () => {
  const { run, calls } = scripted([Object.assign(new Error("generateContent: API key not valid"), { status: 400 })]);
  await assert.rejects(run, /API key not valid/);
  assert.deepEqual(calls, ["a"]);
});

test("a missing model, a timeout and an empty reply move on without waiting", async () => {
  const missing = scripted([Object.assign(new Error("not found"), { status: 404 }), "ok"]);
  assert.equal(await missing.run, "ok");
  const slow = scripted([Object.assign(new Error("aborted"), { name: "TimeoutError" }), ""]);
  await assert.rejects(slow.run, /empty response/);
  assert.deepEqual([...missing.waits, ...slow.waits], []);
});

test("only model settings are read from .env.local, and set values win", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "model-env-"));
  const before = { ...process.env };
  try {
    const file = path.join(dir, ".env.local");
    await writeFile(file, 'GEMINI_MODEL="from-file"\nPROOFLOOP_OPEN_MODEL=from-file\nUNRELATED_SECRET=x\n');
    delete process.env.GEMINI_MODEL;
    process.env.PROOFLOOP_OPEN_MODEL = "already-set";
    loadModelSettings(file);
    assert.equal(process.env.GEMINI_MODEL, "from-file");
    assert.equal(process.env.PROOFLOOP_OPEN_MODEL, "already-set");
    assert.equal(process.env.UNRELATED_SECRET, undefined);
  } finally {
    process.env = before;
    await rm(dir, { recursive: true, force: true });
  }
});
