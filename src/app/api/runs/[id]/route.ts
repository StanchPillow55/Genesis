import { authorizeRequest, projectIdFrom } from "@/lib/api-guard";
import { createDaemonClient, daemonEndpointFromEnv, DAEMON_UNAVAILABLE } from "@/lib/daemon-client";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const auth = authorizeRequest(request, projectIdFrom(request));
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const client = clientFor(auth.session.projectId);
  if (client instanceof Response) return client;
  const result = await client.getRun(id);
  return Response.json(result.body, { status: result.status });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const auth = authorizeRequest(request, projectIdFrom(request, body));
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const action = body && typeof body === "object" && "action" in body ? (body as { action?: unknown }).action : "";
  const decision = body && typeof body === "object" && "decision" in body ? (body as { decision?: unknown }).decision : "";
  const client = clientFor(auth.session.projectId);
  if (client instanceof Response) return client;
  try {
    const result = await applyAction(client, id, action, decision);
    return Response.json(result.body, { status: result.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The run could not be updated.";
    return Response.json({ error: message }, { status: 400 });
  }
}

function clientFor(projectId: string) {
  const endpoint = daemonEndpointFromEnv();
  if (!endpoint || endpoint.projectId !== projectId) {
    return Response.json(
      { error: endpoint ? "Unknown project." : DAEMON_UNAVAILABLE },
      { status: endpoint ? 403 : 503 },
    );
  }
  return createDaemonClient(endpoint);
}

async function applyAction(
  client: ReturnType<typeof createDaemonClient>,
  runId: string,
  action: unknown,
  decision: unknown,
) {
  if (action === "pause") return client.pause(runId);
  if (action === "resume") return client.resume(runId);
  if (action === "stop") return client.stop(runId);
  if (action === "accept") return client.accept(runId);
  if (action === "discard") return client.discard(runId);
  if (action === "approval") {
    if (decision !== "allow" && decision !== "deny") {
      throw new Error("Approval needs allow or deny.");
    }
    return client.approve(runId, decision);
  }
  throw new Error("Unknown run action.");
}
