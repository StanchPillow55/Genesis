import { existsSync } from "node:fs";
import path from "node:path";
import { safetyProxyPaths } from "./safety-proxy-workspace";

/**
 * The broken Safety-Proxy checkout that the dogfood tests repair. docs/DOGFOODING.md says how
 * to make one. Name it with PROOFLOOP_DOGFOOD_DIR.
 */
export const DOGFOOD_SOURCE = path.resolve(process.env.PROOFLOOP_DOGFOOD_DIR ?? "dogfood-not-set");

/** Why gateway tests cannot run here, or false when they can. */
export function gatewaySkip(): string | false {
  try {
    safetyProxyPaths();
    return false;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Why dogfood tests cannot run here, or false when they can. */
export function dogfoodSkip(): string | false {
  return existsSync(path.join(DOGFOOD_SOURCE, "proofloop.yaml"))
    ? false
    : "PROOFLOOP_DOGFOOD_DIR does not name the dogfood checkout.";
}

/** Why live model tests cannot run here, or false when they can. They cost model requests. */
export function liveSkip(): string | false {
  return process.env.PROOFLOOP_LIVE_TESTS === "1" && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
    ? false
    : "Live model tests need PROOFLOOP_LIVE_TESTS=1 and a Gemini key.";
}
