// Throwaway probe: confirm the Gemini key + model actually respond.
import { readFileSync } from "node:fs";
import { GoogleGenAI } from "@google/genai";

const envText = readFileSync("/Users/bradleyharaguchi/Downloads/SF Hacks/genesis/.env.local", "utf8");
for (const line of envText.split("\n")) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const model = (process.env.GEMINI_MODEL || "gemini-3.8-flash").trim();
console.log("apiKey prefix:", apiKey.slice(0, 6), "len:", apiKey.length);
console.log("model:", model);

const ai = new GoogleGenAI({ apiKey });
try {
  const res = await ai.models.generateContent({
    model,
    contents: "Reply with the single word: PONG",
    config: { temperature: 0 },
  });
  console.log("RESPONSE_OK:", JSON.stringify(res.text));
} catch (err) {
  console.log("RESPONSE_ERR:", err instanceof Error ? err.message : String(err));
  // Try a couple of common fallback model names to see if only the model id is wrong.
  for (const m of ["gemini-2.0-flash", "gemini-1.5-flash", "gemini-2.5-flash"]) {
    try {
      const r = await ai.models.generateContent({ model: m, contents: "Say PONG", config: { temperature: 0 } });
      console.log(`FALLBACK_OK ${m}:`, JSON.stringify(r.text));
    } catch (e) {
      console.log(`FALLBACK_ERR ${m}:`, e instanceof Error ? e.message.slice(0, 160) : String(e));
    }
  }
}
