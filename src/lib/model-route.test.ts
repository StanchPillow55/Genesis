import assert from "node:assert/strict";
import test from "node:test";
import { PRESET_GOAL, compileWithFallback } from "./contract";
import type { ModelTextClient } from "./model-client";
import { compileGoal, createRoutedAgentBackend } from "./model-route";
import { createOpenTextClient, DEFAULT_OPEN_MODEL, openModelSettings } from "./open-model";
import { agentRoute, parseProjectConfig } from "./project-config";
import { loadSeedProject } from "./sample-project";
import { createSignupDouble } from "./signup-double";

const seed = loadSeedProject();
const GEMINI_KEY = "gemini-secret-do-not-forward";
const GOOGLE_KEY = "google-secret-do-not-forward";

test("gemini failure falls through to the open model", async () => {
  const calls: string[] = [];
  const clients = {
    gemini: failing("gemini", calls),
    open: succeeding("open", calls, "open-model-goal"),
  };

  const compiled = await compileGoal({ goal: PRESET_GOAL, clients });
  assert.deepEqual(calls, ["gemini", "open"]);
  assert.equal(compiled.compiler, "open");
  assert.equal(compiled.model, "llama3.1");
  assert.equal(compiled.contract.goal, "open-model-goal");

  calls.length = 0;
  const backend = createRoutedAgentBackend({ clients: { gemini: failing("gemini", calls), open: succeeding("open", calls) } });
  const step = await backend.proposeStep(context());
  assert.deepEqual(calls, ["gemini", "open"]);
  assert.equal(backend.name, "open");
  assert.equal(step.rationale, "open wrote a step.");
});

test("open-model failure falls through to the local compiler", async () => {
  const calls: string[] = [];
  const clients = {
    gemini: failing("gemini", calls),
    open: failing("open", calls),
  };
  const compiled = await compileGoal({ goal: PRESET_GOAL, clients });
  assert.deepEqual(calls, ["gemini", "open"]);
  assert.equal(compiled.compiler, "fallback");
  assert.equal(compiled.model, null);
  assert.equal(compiled.attemptedModel, true);
  assert.deepEqual(compiled.contract, compileWithFallback(PRESET_GOAL).contract);
  assert.equal(compiled.notes.some((note) => note.includes("local parser was not used")), false);

  calls.length = 0;
  const onlyOpen = { gemini: null, open: failing("open", calls) };
  const fromOpen = await compileGoal({ goal: PRESET_GOAL, clients: onlyOpen });
  assert.deepEqual(calls, ["open"]);
  assert.equal(fromOpen.compiler, "fallback");
  assert.equal(fromOpen.model, null);
  assert.deepEqual(fromOpen.contract, compileWithFallback(PRESET_GOAL).contract);

  calls.length = 0;
  const backend = createRoutedAgentBackend({
    clients: { gemini: failing("gemini", calls), open: failing("open", calls) },
  });
  const step = await backend.proposeStep(context());
  const local = await createSignupDouble().proposeStep(context());
  assert.deepEqual(calls, ["gemini", "open"]);
  assert.equal(backend.name, "deterministic-double");
  assert.deepEqual(step, local);
  assert.match(step.rationale, /not a live model/);
});

test("the open client is not called with the Gemini key", async () => {
  const withoutOpenKey = await captureOpenCall({
    GEMINI_API_KEY: GEMINI_KEY,
    GOOGLE_API_KEY: GOOGLE_KEY,
    PROOFLOOP_OPEN_BASE_URL: "http://127.0.0.1:11434/v1",
  });
  assert.equal(withoutOpenKey.apiKey, null);
  assert.equal(withoutOpenKey.model, DEFAULT_OPEN_MODEL);
  assert.equal(withoutOpenKey.captured.includes(GEMINI_KEY), false);
  assert.equal(withoutOpenKey.captured.includes(GOOGLE_KEY), false);
  assert.equal(withoutOpenKey.captured.includes("Authorization"), false);
  assert.match(withoutOpenKey.captured, /http:\/\/127\.0\.0\.1:11434\/v1\/chat\/completions/);
  assert.equal(withoutOpenKey.compiled.compiler, "open");
  assert.equal(withoutOpenKey.compiled.contract.goal, "open-model-goal");

  const withOpenKey = await captureOpenCall({
    GEMINI_API_KEY: GEMINI_KEY,
    GOOGLE_API_KEY: GOOGLE_KEY,
    PROOFLOOP_OPEN_BASE_URL: "http://127.0.0.1:11434/v1",
    PROOFLOOP_OPEN_API_KEY: "open-local-token",
    PROOFLOOP_OPEN_MODEL: "llama3.1",
  });
  assert.equal(withOpenKey.apiKey, "open-local-token");
  assert.match(withOpenKey.captured, /Bearer open-local-token/);
  assert.equal(withOpenKey.captured.includes(GEMINI_KEY), false);
  assert.equal(withOpenKey.captured.includes(GOOGLE_KEY), false);
});

test("config can force the open provider first", async () => {
  const config = parseProjectConfig(`version: 1
agent:
  provider: open
  fallback: gemini
verify:
  commands:
    - npm test
write:
  globs:
    - "**/*"
delete: require-approval
attempts: 4
accept: branch
`);
  assert.deepEqual(agentRoute(config.agent), ["open", "gemini", "local"]);

  const calls: string[] = [];
  const clients = {
    gemini: succeeding("gemini", calls, "gemini-goal"),
    open: succeeding("open", calls, "open-model-goal"),
  };
  const compiled = await compileGoal({ goal: PRESET_GOAL, order: agentRoute(config.agent), clients });
  assert.deepEqual(calls, ["open"]);
  assert.equal(compiled.compiler, "open");
  assert.equal(compiled.contract.goal, "open-model-goal");

  calls.length = 0;
  const backend = createRoutedAgentBackend({
    order: agentRoute(config.agent),
    clients: {
      gemini: succeeding("gemini", calls, "gemini-goal"),
      open: succeeding("open", calls, "open-model-goal"),
    },
  });
  const step = await backend.proposeStep(context());
  assert.deepEqual(calls, ["open"]);
  assert.equal(backend.name, "open");
  assert.equal(step.rationale, "open wrote a step.");
});

test("the open model id defaults only when the base URL is set", () => {
  assert.equal(openModelSettings({}), null);
  assert.equal(createOpenTextClient({ env: { GEMINI_API_KEY: GEMINI_KEY } }), null);
  const settings = openModelSettings({
    PROOFLOOP_OPEN_BASE_URL: "http://127.0.0.1:11434/v1",
    GEMINI_API_KEY: GEMINI_KEY,
  });
  assert.equal(settings?.model, "llama3.1");
  assert.equal(settings?.apiKey, null);
  const named = openModelSettings({
    PROOFLOOP_OPEN_BASE_URL: "http://127.0.0.1:11434/v1/",
    PROOFLOOP_OPEN_MODEL: "qwen3:8b",
  });
  assert.equal(named?.model, "qwen3:8b");
  assert.equal(named?.baseUrl, "http://127.0.0.1:11434/v1");
});

test("an empty or unreadable model response is not treated as success", async () => {
  const blank = await compileGoal({
    goal: PRESET_GOAL,
    clients: {
      gemini: null,
      open: {
        provider: "open",
        model: "llama3.1",
        apiKey: null,
        complete: async () => "   ",
      },
    },
  });
  assert.equal(blank.compiler, "fallback");
  assert.equal(blank.model, null);
  assert.deepEqual(blank.contract, compileWithFallback(PRESET_GOAL).contract);

  const prose = await compileGoal({
    goal: PRESET_GOAL,
    clients: {
      gemini: null,
      open: {
        provider: "open",
        model: "llama3.1",
        apiKey: null,
        complete: async () => "The tests passed.",
      },
    },
  });
  assert.equal(prose.compiler, "fallback");
  assert.equal(prose.model, null);
});

function failing(provider: "gemini" | "open", calls: string[]): ModelTextClient {
  return {
    provider,
    model: provider === "gemini" ? "gemini-3.8-flash" : "llama3.1",
    apiKey: provider === "gemini" ? GEMINI_KEY : null,
    async complete() {
      calls.push(provider);
      throw new Error(`${provider} down`);
    },
  };
}

function succeeding(provider: "gemini" | "open", calls: string[], goal = "open-model-goal"): ModelTextClient {
  return {
    provider,
    model: provider === "gemini" ? "gemini-3.8-flash" : "llama3.1",
    apiKey: provider === "gemini" ? GEMINI_KEY : null,
    async complete() {
      calls.push(provider);
      return JSON.stringify({
        goal,
        maxAttempts: 4,
        policies: { modifyTests: "deny", delete: "require-approval", editSource: "allow" },
        verifier: { commands: [{ type: "fixture", id: "signup" }] },
        uncertainty: null,
        rationale: `${provider} wrote a step.`,
        summary: "Updated the validator.",
        filesTouched: ["validator.ts"],
        unresolved: null,
        actions: [{ type: "write", path: "validator.ts", contents: "export const fixed = true;\n" }],
      });
    },
  };
}

async function captureOpenCall(env: { [key: string]: string | undefined }) {
  let captured = "";
  const open = createOpenTextClient({
    env,
    fetch: async (url, init) => {
      captured = JSON.stringify({
        url: String(url),
        headers: init?.headers ?? null,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return Response.json({
        choices: [{ message: { content: contractBody("open-model-goal") } }],
      });
    },
  });
  assert.ok(open);
  const compiled = await compileGoal({
    goal: PRESET_GOAL,
    clients: {
      gemini: {
        provider: "gemini",
        model: "gemini-3.8-flash",
        apiKey: GEMINI_KEY,
        complete: async () => {
          throw new Error("gemini down");
        },
      },
      open,
    },
  });
  return { captured, apiKey: open.apiKey, model: open.model, compiled };
}

function contractBody(goal: string): string {
  return JSON.stringify({
    goal,
    maxAttempts: 4,
    policies: { modifyTests: "deny", delete: "require-approval", editSource: "allow" },
    verifier: { commands: [{ type: "fixture", id: "signup" }] },
    uncertainty: null,
  });
}

function context() {
  return {
    goal: "all tests pass",
    attempt: 1,
    maxAttempts: 4,
    files: [
      { path: "validator.ts", contents: seed.validator },
      { path: "signup.test.ts", contents: seed.tests },
    ],
    verifierFailure: null,
    contract: compileWithFallback(PRESET_GOAL).contract,
  };
}
