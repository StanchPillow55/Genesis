export type ModelTextClient = {
  provider: "gemini" | "open";
  model: string;
  /** Credential this client sends. Null when the endpoint takes no key. */
  apiKey: string | null;
  complete(input: { system: string; user: string }): Promise<string>;
};
