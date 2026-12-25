import { authorizeRequest, projectIdFrom } from "@/lib/api-guard";
import { parseContract } from "@/lib/contract";
import { createDaemonClient, daemonEndpointFromEnv, DAEMON_UNAVAILABLE } from "@/lib/daemon-client";

export const runtime = "nodejs";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "The run expected JSON." }, { status: 400 });
  }
  const auth = authorizeRequest(request, projectIdFrom(request, body));
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  const record = body && typeof body === "object" ? (body as { contract?: unknown }) : {};
  let contract;
  try {
    contract = parseContract(record.contract);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The run could not read that contract.";
    return Response.json({ error: message }, { status: 400 });
  }
  if (contract.uncertainty) {
    return Response.json({ error: contract.uncertainty }, { status: 400 });
  }
  const endpoint = daemonEndpointFromEnv();
  if (!endpoint || endpoint.projectId !== auth.session.projectId) {
    return Response.json(
      { error: endpoint ? "Unknown project." : DAEMON_UNAVAILABLE },
      { status: endpoint ? 403 : 503 },
    );
  }
  const client = createDaemonClient(endpoint);
  const result = await client.startRun({ contract });
  return Response.json(result.body, { status: result.status });
}
