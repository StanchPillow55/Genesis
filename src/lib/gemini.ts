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
            contents: user,
            config: {
              systemInstruction: system,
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
            msg.includes("UNAVAILABLE") ||
            msg.includes("AbortError") ||
            msg.includes("timeout");
          if (!isTransient) throw err;
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    },
  };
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
