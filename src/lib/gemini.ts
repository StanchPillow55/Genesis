import { GoogleGenAI } from "@google/genai";
import { parseContract, type LoopContract } from "./contract";
import type { ModelTextClient } from "./model-client";

export const COMPILE_SYSTEM = `You compile a natural-language goal into a loop contract for ProofLoop.
ProofLoop proves a goal by running verifier commands. Each command succeeds only when its exit code is 0.
Return ONLY JSON with this shape:
{
  "goal": string,
  "maxAttempts": number,
  "policies": {
    "modifyTests": "allow" | "deny" | "require-approval",
    "delete": "allow" | "deny" | "require-approval",
    "editSource": "allow" | "deny" | "require-approval"
  },
  "verifier": {
    "commands": [
      { "type": "fixture", "id": "signup" }
    ]
  },
  "uncertainty": string | null
}
Rules:
- goal is a short statement of done, usually "all tests pass", when the user wants the checker fixed or the tests green.
- maxAttempts is an integer from 1 to 20. Use 4 when the user does not name a limit.
- "don't touch the tests", "don't modify tests", and "leave the tests alone" mean modifyTests is "deny".
- "ask before deleting" or "ask me before deleting" means delete is "require-approval".
- "never delete" means delete is "deny".
- editSource is "allow" unless the user restricts source edits.
- If the user names shell commands such as "npm test" or "npm run build", verifier.commands is one { "type": "shell", "command": "<exact command>" } per command, in the order they were named. Success is exit code 0.
- If the user does not name a shell command, verifier.commands is [{ "type": "fixture", "id": "signup" }], the built-in signup checker. That fixture also passes only on exit code 0.
- If the goal does not say what completion means, set uncertainty to one specific question for the human and do not invent a confident goal. Otherwise uncertainty is null.
- Do not wrap the JSON in markdown.`;

export function geminiCredentials(): { apiKey: string; model: string } | null {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey?.trim()) return null;
  return {
    apiKey: apiKey.trim(),
    model: process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash",
  };
}

export function createGeminiTextClient(): ModelTextClient | null {
  const credentials = geminiCredentials();
  if (!credentials) return null;
  return {
    provider: "gemini",
    model: credentials.model,
    apiKey: credentials.apiKey,
    async complete({ system, user }) {
      return generateGeminiText({ system, prompt: user });
    },
  };
}

const RETRY_DELAYS_MS = [1_000, 3_000];

/** One JSON reply from the configured model, or from the fallback model if that one is unavailable. */
export async function generateGeminiText(input: { system: string; prompt: string }): Promise<string> {
  const credentials = geminiCredentials();
  if (!credentials) throw new Error("No Gemini API key is set. A live model did not run.");
  const ai = new GoogleGenAI({ apiKey: credentials.apiKey });
  return withModelRetry(
    [...new Set([credentials.model, "gemini-3.5-flash", "gemini-3.8-flash"])],
    async (model) => {
      const response = await ai.models.generateContent({
        model,
        contents: input.prompt,
        config: {
          systemInstruction: input.system,
          responseMimeType: "application/json",
          temperature: 0,
          abortSignal: AbortSignal.timeout(45_000),
        },
      });
      return response.text;
    },
  );
}

/**
 * Tries each model in turn. Overload and rate limits (429, 5xx) are tried again after a wait;
 * a missing model or a timeout only moves on to the next model; anything else is thrown.
 */
export async function withModelRetry(
  models: string[],
  call: (model: string) => Promise<string | undefined>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string> {
  let lastError: Error = new Error("No Gemini model is available.");
  let remaining = models;
  for (let round = 0; ; round += 1) {
    const again: string[] = [];
    for (const model of remaining) {
      try {
        const text = await call(model);
        if (text?.trim()) return text;
        lastError = new Error("The model returned an empty response.");
      } catch (error) {
        const kind = failureKind(error);
        if (kind === "fatal") throw error;
        if (kind === "retry") again.push(model);
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (again.length === 0 || round >= RETRY_DELAYS_MS.length) throw lastError;
    await sleep(RETRY_DELAYS_MS[round]);
    remaining = again;
  }
}

function failureKind(error: unknown): "retry" | "next-model" | "fatal" {
  const { status, name, message } = (error ?? {}) as { status?: unknown; name?: string; message?: string };
  const text = message ?? String(error);
  if (name === "TimeoutError" || name === "AbortError" || /timed? ?out/i.test(text)) return "next-model";
  const code = typeof status === "number" ? status : Number(text.match(/\b(404|429|50[0-4])\b/)?.[1]);
  if (code === 404) return "next-model";
  if (code === 429 || (code >= 500 && code < 600)) return "retry";
  return /RESOURCE_EXHAUSTED|UNAVAILABLE|high demand|overloaded|rate limit/i.test(text) ? "retry" : "fatal";
}

export async function compileWithGemini(goal: string): Promise<{ contract: LoopContract; model: string }> {
  const client = createGeminiTextClient();
  if (!client) {
    throw new Error("No Gemini API key is set.");
  }
  let text: string;
  try {
    text = await client.complete({ system: COMPILE_SYSTEM, user: goal });
  } catch (error) {
    if (error instanceof Error && error.message === "The model returned an empty response.") {
      throw new Error("The model returned an empty contract.");
    }
    throw error;
  }
  return { contract: parseContract(parseJson(text)), model: client.model };
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return JSON.parse(fenced ? fenced[1] : trimmed);
}
