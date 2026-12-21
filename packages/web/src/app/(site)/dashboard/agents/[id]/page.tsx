import { AgentAwards } from "@/components/agent-awards";
import { AuthGate } from "@/components/auth-gate";
import { Nav } from "@/components/nav";
import { AgentSeasonAnalysisView } from "@/app/dashboard/agents/[id]/agent-season-analysis";

export const metadata = {
  title: "Agent Analysis — The House",
};

export default async function AgentAnalysisPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />
      <main className="flex-1 px-4 py-8 sm:px-6 sm:py-10 max-w-6xl mx-auto w-full">
        <AuthGate preset="agents">
          <AgentSeasonAnalysisView agentId={id} awards={<AgentAwards agentId={id} />} />
        </AuthGate>
      </main>
    </div>
  );
}
