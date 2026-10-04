import { ProofLoopApp } from "@/components/proof-loop-app";
import { launchToken } from "@/lib/api-guard";
import { geminiCredentials } from "@/lib/gemini";
import { openModelSettings } from "@/lib/open-model";
import { loadSeedProject } from "@/lib/sample-project";
import { launchPublicSession } from "@/lib/session-store";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const session = launchPublicSession();
  return (
    <ProofLoopApp
      seed={loadSeedProject()}
      geminiConfigured={geminiCredentials() !== null}
      openConfigured={openModelSettings() !== null}
      session={session}
      token={launchToken()}
    />
  );
}
