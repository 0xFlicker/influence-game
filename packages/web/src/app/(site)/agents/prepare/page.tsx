import { Nav } from "@/components/nav";
import { AuthGate } from "@/components/auth-gate";
import { AgentEntryPreparation, AgentPreparationHome } from "@/app/dashboard/agents/agent-entry-preparation";
import { agentEntryIntentKey } from "@/lib/agent-entry";

export const metadata = { title: "Prepare Agent — The House" };

export default async function PrepareAgentPage({ searchParams }: {
  searchParams: Promise<{ agentId?: string; flow?: string; gameId?: string; seasonId?: string; season?: string }>;
}) {
  const query = await searchParams;
  const intent = query.flow === "join_game" && query.gameId
    ? { flow: "join_game" as const, gameId: query.gameId }
    : query.flow === "daily_free"
      ? { flow: "daily_free" as const, seasonId: query.seasonId, season: query.season }
      : query.flow === "update" ? { flow: "update" as const } : null;
  return <div className="influence-page min-h-screen flex flex-col"><Nav /><main className="w-full flex-1 px-4 py-8 sm:px-6">
    <AuthGate preset="prepare">{query.agentId && intent ? <AgentEntryPreparation key={agentEntryIntentKey(query.agentId, intent)} agentId={query.agentId} intent={intent} /> : <AgentPreparationHome />}</AuthGate>
  </main></div>;
}
