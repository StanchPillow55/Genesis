import type { ModelTextClient } from "./model-client";

/**
 * Instruct model Ollama serves under this tag.
 * Used only when PROOFLOOP_OPEN_BASE_URL is set and PROOFLOOP_OPEN_MODEL is omitted.
 */
export const DEFAULT_OPEN_MODEL = "llama3.1";

const OPEN_TIMEOUT_MS = 60_000;

export type OpenModelSettings = {
  baseUrl: string;
  model: string;
  apiKey: string | null;
};

type EnvBag = { [key: string]: string | undefined };

/** Reads the open-model endpoint. Does not read GEMINI_API_KEY or GOOGLE_API_KEY. */
export function openModelSettings(env: EnvBag = process.env): OpenModelSettings | null {
  const baseUrl = env.PROOFLOOP_OPEN_BASE_URL?.trim();
  if (!baseUrl) return null;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model: env.PROOFLOOP_OPEN_MODEL?.trim() || DEFAULT_OPEN_MODEL,
    apiKey: env.PROOFLOOP_OPEN_API_KEY?.trim() || null,
  };
}

export function openChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function openChatRequest(
  settings: OpenModelSettings,
  system: string,
  user: string,
): { url: string; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  return {
    url: openChatUrl(settings.baseUrl),
    headers,
    body: JSON.stringify({
      model: settings.model,
      temperature: 0,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  };
}

export function createOpenTextClient(options?: {
  env?: EnvBag;
  settings?: OpenModelSettings | null;
  fetch?: typeof fetch;
}): ModelTextClient | null {
  const settings =
    options && "settings" in options ? (options.settings ?? null) : openModelSettings(options?.env ?? process.env);
  if (!settings) return null;
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  return {
    provider: "open",
    model: settings.model,
    apiKey: settings.apiKey,
    complete({ system, user }) {
      return completeOpenChat(settings, system, user, fetchImpl);
    },
  };
}

export async function completeOpenChat(
  settings: OpenModelSettings,
  system: string,
  user: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string> {
  const request = openChatRequest(settings, system, user);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPEN_TIMEOUT_MS);
  try {
    const response = await fetchImpl(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`The open model returned HTTP ${response.status}.`);
    }
    return readChatContent(await response.json());
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("The open model timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readChatContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    throw new Error("The open model returned an empty response.");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") {
    throw new Error("The open model returned no choices.");
  }
  const message = (choices[0] as { message?: { content?: unknown } }).message;
  const content = message?.content;
  if (typeof content === "string" && content.trim()) return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
    if (text.trim()) return text;
  }
  throw new Error("The open model returned an empty response.");
}
