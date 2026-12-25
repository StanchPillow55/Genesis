import { parseJsonObject, parseProposedStep, type AgentBackend, type AgentContext, type ProposedStep } from "./agent";
import { compileWithFallback, parseContract, type LoopContract } from "./contract";
import { COMPILE_SYSTEM, createGeminiTextClient } from "./gemini";
import { AGENT_SYSTEM, renderAgentPrompt } from "./gemini-agent";
import type { ModelTextClient } from "./model-client";
import { createOpenTextClient } from "./open-model";
import { agentRoute, type AgentProviderName } from "./project-config";
import { createSignupDouble } from "./signup-double";

export type ModelClients = {
  gemini?: ModelTextClient | null;
  open?: ModelTextClient | null;
};

export type CompileRouteResult = {
  compiler: "gemini" | "open" | "fallback";
  model: string | null;
  contract: LoopContract;
  notes: string[];
  attemptedModel: boolean;
};

const DEFAULT_ORDER = agentRoute({ provider: "gemini", fallback: "open" });

export function clientsFromEnvironment(): { gemini: ModelTextClient | null; open: ModelTextClient | null } {
  return {
    gemini: createGeminiTextClient(),
    open: createOpenTextClient(),
  };
}

export async function compileGoal(input: {
  goal: string;
  order?: readonly AgentProviderName[];
  clients?: ModelClients;
}): Promise<CompileRouteResult> {
  const tried = await firstModel({
    order: input.order ?? DEFAULT_ORDER,
    clients: resolveClients(input.clients),
    system: COMPILE_SYSTEM,
    user: input.goal,
    accept: (text) => parseContract(parseJsonObject(text)),
  });
  if (tried.hit) {
    return {
      compiler: tried.hit.provider,
      model: tried.hit.model,
      contract: tried.hit.value,
      notes: [
        `${tried.hit.model} compiled this contract from the sentence. The local parser was not used. The model does not decide when the loop stops.`,
      ],
      attemptedModel: true,
    };
  }
  const local = compileWithFallback(input.goal);
  return {
    compiler: "fallback",
    model: null,
    contract: local.contract,
    notes: local.notes,
    attemptedModel: tried.attempted,
  };
}

export async function proposeThroughRoute(input: {
  context: AgentContext;
  order?: readonly AgentProviderName[];
  clients?: ModelClients;
  local?: AgentBackend;
}): Promise<{
  step: ProposedStep;
  provider: "gemini" | "open" | "local";
  model: string | null;
  backendName: string;
}> {
  const local = input.local ?? createSignupDouble();
  const tried = await firstModel({
    order: input.order ?? DEFAULT_ORDER,
    clients: resolveClients(input.clients),
    system: AGENT_SYSTEM,
    user: renderAgentPrompt(input.context),
    accept: (text) => parseProposedStep(parseJsonObject(text)),
  });
  if (tried.hit) {
    return {
      step: tried.hit.value,
      provider: tried.hit.provider,
      model: tried.hit.model,
      backendName: tried.hit.provider,
    };
  }
  return {
    step: await local.proposeStep(input.context),
    provider: "local",
    model: null,
    backendName: local.name,
  };
}

export function createRoutedAgentBackend(input?: {
  order?: readonly AgentProviderName[];
  clients?: ModelClients;
  local?: AgentBackend;
}): AgentBackend {
  const backend: AgentBackend = {
    name: "deterministic-double",
    async proposeStep(context) {
      const outcome = await proposeThroughRoute({
        context,
        order: input?.order,
        clients: input?.clients,
        local: input?.local,
      });
      backend.name = outcome.backendName;
      return outcome.step;
    },
  };
  return backend;
}

function resolveClients(clients: ModelClients | undefined): {
  gemini: ModelTextClient | null;
  open: ModelTextClient | null;
} {
  if (clients) {
    return { gemini: clients.gemini ?? null, open: clients.open ?? null };
  }
  return clientsFromEnvironment();
}

async function firstModel<T>(input: {
  order: readonly AgentProviderName[];
  clients: { gemini: ModelTextClient | null; open: ModelTextClient | null };
  system: string;
  user: string;
  accept: (text: string) => T;
}): Promise<{ hit: { provider: "gemini" | "open"; model: string; value: T } | null; attempted: boolean }> {
  let attempted = false;
  for (const name of input.order) {
    if (name !== "gemini" && name !== "open") continue;
    const client = name === "gemini" ? input.clients.gemini : input.clients.open;
    if (!client) continue;
    attempted = true;
    try {
      const text = await client.complete({ system: input.system, user: input.user });
      if (!text.trim()) throw new Error("The model returned an empty response.");
      return { hit: { provider: name, model: client.model, value: input.accept(text) }, attempted };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${name} model call failed`, message);
    }
  }
  return { hit: null, attempted };
}
