import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createProofLoopMcpServer } from "./lib/ide-mcp-server";

// Auto-load Gemini API key from known local environment files if not already set
if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
  const candidateEnvPaths = [
    "/Users/bradleyharaguchi/Downloads/SF Hacks/genesis/.env.local",
    path.resolve(process.cwd(), ".env.local"),
    path.resolve(process.cwd(), ".env"),
  ];

  for (const envPath of candidateEnvPaths) {
    if (existsSync(envPath)) {
      try {
        const envText = readFileSync(envPath, "utf8");
        for (const line of envText.split("\n")) {
          const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
          if (match && !process.env[match[1]]) {
            process.env[match[1]] = match[2].trim().replace(/^"|"$/g, "");
          }
        }
        if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
          break;
        }
      } catch {
        // Ignore read errors
      }
    }
  }
}

if (!process.env.GEMINI_MODEL) {
  process.env.GEMINI_MODEL = "gemini-3.5-flash";
}

if (!process.env.PROOFLOOP_GATEWAY) {
  process.env.PROOFLOOP_GATEWAY = "safety-proxy";
}

async function main() {
  const { server } = createProofLoopMcpServer();
  const transport = new StdioServerTransport();

  process.on("SIGINT", async () => {
    await server.close();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    await server.close();
    process.exit(0);
  });

  await server.connect(transport);
  process.stderr.write("[proofloop-mcp] Server running on stdio\n");
}

main().catch((error) => {
  process.stderr.write(`[proofloop-mcp] Fatal error: ${error instanceof Error ? error.stack : error}\n`);
  process.exit(1);
});
