import { GoogleGenAI } from "@google/genai";
import { parseJsonObject, parseProposedStep, type AgentBackend, type AgentContext } from "./agent";
import { geminiCredentials } from "./gemini";
import { compileContextPack, DEFAULT_PACK_BUDGET_TOKENS, renderContextPack } from "./run-state";

export const AGENT_SYSTEM = `You are a coding agent inside ProofLoop. You propose one workspace step. You do not decide when the task is done.
Return ONLY JSON:
{
  "rationale": string,
  "summary": string,
  "filesTouched": string[],
  "unresolved": string | null,
  "actions": [
    { "type": "write", "path": "relative/path", "contents": "full new file contents" },
    { "type": "delete", "path": "relative/path" }
  ]
}
Rules:
- summary is one or two sentences of what this step did. filesTouched lists the paths you changed. unresolved is what is still failing, or null.
- actions may only write a whole file or delete a file. No shell commands.
- Do not paste raw command logs into the summary.
- paths stay inside the workspace. No absolute paths and no "..".
- Make minimal, surgical edits to existing files. DO NOT rewrite unaffected files or change public APIs and signatures. Usually only 1 file needs modification.
- Prefer the smallest change that could make the verifier commands exit 0.
- Do not claim the task is finished.
- Do not wrap the JSON in markdown.`;

export function createGeminiAgentBackend(options?: {
  generate?: (prompt: string) => Promise<string>;
}): AgentBackend {
  return {
    name: "gemini",
    async proposeStep(context) {
      if (!options?.generate && !geminiCredentials()) {
        throw new Error("No Gemini API key is set. A live model did not run.");
      }
      const generate = options?.generate ?? generateWithGemini;
      const text = await generate(renderAgentPrompt(context));
      return parseProposedStep(parseJsonObject(text));
    },
  };
}

async function generateWithGemini(prompt: string): Promise<string> {
  const credentials = geminiCredentials();
  if (!credentials) {
    throw new Error("No Gemini API key is set. A live model did not run.");
  }
  const ai = new GoogleGenAI({ apiKey: credentials.apiKey });
  const modelsToTry = [
    credentials.model,
    ...(credentials.model !== "gemini-3.5-flash" ? ["gemini-3.5-flash"] : []),
    ...(credentials.model !== "gemini-3.8-flash" ? ["gemini-3.8-flash"] : []),
  ];
  let lastError: unknown;
  for (const model of modelsToTry) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction: AGENT_SYSTEM,
          responseMimeType: "application/json",
          temperature: 0,
          abortSignal: AbortSignal.timeout(45_000),
        },
      });
      if (response.text?.trim()) {
        return response.text;
      }
    } catch (err) {
      lastError = err;
      const msg = err && typeof err === "object" && "message" in err ? String((err as { message?: string }).message) : "";
      const isTransient =
        msg.includes("503") ||
        msg.includes("404") ||
        msg.includes("429") ||
        msg.includes("RESOURCE_EXHAUSTED") ||
        msg.includes("quota") ||
        msg.includes("rate") ||
        msg.includes("high demand") ||
        msg.includes("UNAVAILABLE");
      if (!isTransient) throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function renderAgentPrompt(context: AgentContext): string {
  const compiled = context.pack;
  const pack = compileContextPack({
    contract: context.contract,
    failure: compiled?.failure ?? context.verifierFailure,
    changedFiles: compiled?.changedFiles ?? context.changedFiles ?? [],
    constraints: compiled?.constraints ?? context.constraints ?? [],
    files: compiled?.sourceFiles ?? context.files,
    summaries: compiled?.prerequisiteSummaries,
    omittedArtifactIds: compiled?.truncation?.omittedArtifactIds ?? context.omittedArtifactIds ?? [],
    budgetTokens: compiled?.truncation?.budgetTokens ?? context.packBudgetTokens ?? DEFAULT_PACK_BUDGET_TOKENS,
  });
  return renderContextPack(pack);
}
