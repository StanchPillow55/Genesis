import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const MODEL_SETTINGS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_MODEL",
  "PROOFLOOP_OPEN_BASE_URL",
  "PROOFLOOP_OPEN_MODEL",
  "PROOFLOOP_OPEN_API_KEY",
];

/**
 * Reads the model settings from ProofLoop's own .env.local, for programs that Next does not
 * start. Nothing else in the file is loaded, and a value that is already set wins.
 */
export function loadModelSettings(
  file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.env.local"),
): void {
  if (!existsSync(file)) return;
  const values = parseEnv(readFileSync(file, "utf8"));
  for (const name of MODEL_SETTINGS) {
    if (!process.env[name] && values[name]) process.env[name] = values[name];
  }
}
