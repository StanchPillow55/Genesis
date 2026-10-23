import type { ModelTextClient } from "./model-client";
import { parseJsonObject } from "./agent";

export type CriticObjection = {
  code: "verifier-failed" | "empty-diff" | "model-failed" | "model-objected";
  message: string;
};

export type CriticVerdict = {
  decision: "accept" | "object";
  objections: CriticObjection[];
};

export type CriticInput = {
  goal: string;
  diff: string;
  verifierResults: { command: string; exitCode: number }[];
};

/** A checker that cannot write files and does not receive a shell. */
export type Critic = {
  name: string;
  capabilities: { write: false; shell: false; review: true };
  review(input: CriticInput): Promise<CriticVerdict>;
};

const REVIEWER_CAPABILITIES = { write: false, shell: false, review: true } as const;

export function createDeterministicCritic(): Critic {
  return {
    name: "deterministic-critic",
    capabilities: REVIEWER_CAPABILITIES,
    async review(input) {
      const objections: CriticObjection[] = [];
      const failed = input.verifierResults.filter((entry) => entry.exitCode !== 0);
      if (input.verifierResults.length === 0 || failed.length > 0) {
        objections.push({
          code: "verifier-failed",
          message: failed.length
            ? failed.map((entry) => `${entry.command} exited ${entry.exitCode}`).join("; ")
            : "The verifier has not reported a passing command.",
        });
      }
      if (!input.diff.trim()) {
        objections.push({
          code: "empty-diff",
          message: "The diff is empty. A passing command with no change is not done.",
        });
      }
      if (objections.length > 0) return { decision: "object", objections };
      return { decision: "accept", objections: [] };
    },
  };
}

const CRITIC_SYSTEM = `You are a reviewer inside ProofLoop. You cannot write files and you cannot run commands.
Return ONLY JSON: {"decision":"accept"|"object","objections":[{"code":"model-objected","message":string}]}
Accept only when every verifier exit code is 0 and the diff is non-empty.
Your confidence is not completion. Do not wrap the JSON in markdown.`;

/** Optional open model behind the same non-writing interface. A failed call objects. */
export function createOpenCritic(client: ModelTextClient): Critic {
  return {
    name: "open-critic",
    capabilities: REVIEWER_CAPABILITIES,
    async review(input) {
      try {
        const text = await client.complete({
          system: CRITIC_SYSTEM,
          user: JSON.stringify({
            goal: input.goal,
            diff: input.diff,
            verifierResults: input.verifierResults,
          }),
        });
        if (!text.trim()) {
          return {
            decision: "object",
            objections: [{ code: "model-failed", message: "The reviewer model returned an empty response." }],
          };
        }
        return parseVerdict(parseJsonObject(text));
      } catch (error) {
        return {
          decision: "object",
          objections: [
            {
              code: "model-failed",
              message: error instanceof Error ? error.message : "The reviewer model failed.",
            },
          ],
        };
      }
    },
  };
}

function parseVerdict(value: unknown): CriticVerdict {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      decision: "object",
      objections: [{ code: "model-failed", message: "The reviewer model did not return a verdict object." }],
    };
  }
  const record = value as { decision?: unknown; objections?: unknown };
  if (record.decision !== "accept" && record.decision !== "object") {
    return {
      decision: "object",
      objections: [{ code: "model-failed", message: "The reviewer model omitted a decision." }],
    };
  }
  const objections: CriticObjection[] = [];
  if (Array.isArray(record.objections)) {
    for (const entry of record.objections) {
      if (!entry || typeof entry !== "object") continue;
      const message = (entry as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) {
        objections.push({ code: "model-objected", message: message.trim() });
      }
    }
  }
  if (record.decision === "object" && objections.length === 0) {
    objections.push({ code: "model-objected", message: "The reviewer objected." });
  }
  if (record.decision === "accept") return { decision: "accept", objections: [] };
  return { decision: "object", objections };
}
