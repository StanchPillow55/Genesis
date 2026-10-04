import { authorizeRequest, projectIdFrom } from "@/lib/api-guard";
import { compileGoal, type CompileRouteResult } from "@/lib/model-route";
import { compileForProject } from "@/lib/project-compile";
import { agentRoute, loadProjectConfig } from "@/lib/project-config";
import { launchPublicSession } from "@/lib/session-store";

export const runtime = "nodejs";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: "The compiler expected a JSON body with a goal." },
      { status: 400 },
    );
  }

  const goal =
    body && typeof body === "object" && "goal" in body && typeof body.goal === "string"
      ? body.goal
      : "";

  if (!goal.trim()) {
    return Response.json(
      { error: "Write a goal before compiling. An empty sentence is not a contract." },
      { status: 400 },
    );
  }

  const auth = authorizeRequest(
    request,
    projectIdFrom(request, body) ?? launchPublicSession().projectId,
  );
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }

  const config = auth.session.kind === "project" ? loadProjectConfig(auth.session.root) : null;
  const routed = await compileGoal({
    goal: goal.trim(),
    order: config ? agentRoute(config.agent) : undefined,
  });

  if (auth.session.kind === "sample") {
    return Response.json(sampleBody(routed));
  }

  const compiled = compileForProject({
    goal: goal.trim(),
    kind: "project",
    config,
    model: routed.compiler === "fallback" ? null : routed.contract,
  });
  return Response.json({
    contract: compiled.contract,
    compiler: routed.compiler,
    ...(routed.model ? { model: routed.model } : {}),
    notes: compiled.notes,
    ...(routed.compiler === "fallback" && routed.attemptedModel
      ? {
          warning:
            "The model call failed. The goal came from the local parser. Verifier and policy still come from proofloop.yaml when it exists.",
        }
      : {}),
  });
}

function sampleBody(routed: CompileRouteResult) {
  return {
    contract: routed.contract,
    compiler: routed.compiler,
    ...(routed.model ? { model: routed.model } : {}),
    notes: routed.notes,
    ...(routed.compiler === "fallback" && routed.attemptedModel
      ? {
          warning:
            "The model call failed. This contract came from the local compiler instead. The loop still will not be marked done without a proof object.",
        }
      : {}),
  };
}
