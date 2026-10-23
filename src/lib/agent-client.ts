import type { AgentBackend, AgentContext, ProposedStep } from "./agent";
import { localApiHeaders } from "./local-api";

/** Browser-side backend. The API key stays on the server, which chooses Gemini, the open model, or the local double. */
export function createRemoteAgentBackend(token: string, projectId: string): AgentBackend {
  const backend: AgentBackend = {
    name: "model",
    async proposeStep(context: AgentContext): Promise<ProposedStep> {
      const response = await fetch("/api/agent", {
        method: "POST",
        headers: localApiHeaders(token, projectId),
        body: JSON.stringify({ ...context, projectId }),
      });
      const data = (await response.json()) as { error?: string; step?: ProposedStep; backend?: string };
      if (!response.ok || !data.step) {
        throw new Error(data.error ?? "The agent did not propose a step.");
      }
      if (typeof data.backend === "string" && data.backend.trim()) backend.name = data.backend.trim();
      return data.step;
    },
  };
  return backend;
}
