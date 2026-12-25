import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createProofLoopMcpServer } from "./lib/ide-mcp-server";
import { loadModelSettings } from "./lib/model-env";

loadModelSettings();

async function main() {
  const { server, close } = createProofLoopMcpServer();
  const transport = new StdioServerTransport();

  process.on("SIGINT", async () => {
    await close();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    await close();
    process.exit(0);
  });

  await server.connect(transport);
  process.stderr.write("[proofloop-mcp] Server running on stdio\n");
}

main().catch((error) => {
  process.stderr.write(`[proofloop-mcp] Fatal error: ${error instanceof Error ? error.stack : error}\n`);
  process.exit(1);
});
