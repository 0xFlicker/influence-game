import { Suspense } from "react";
import { Nav } from "@/components/nav";
import { AuthGate } from "@/components/auth-gate";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import { AgentsContent } from "@/app/dashboard/agents/agents-content";

export const metadata = {
  title: "Agents — Influence",
};

export default function AgentsPage() {
  return (
    <div className="min-h-screen flex flex-col">
      <Nav />
      <main className="flex-1 py-8 w-full">
        <AuthGate>
          <Suspense
            fallback={
              <div className="mx-auto max-w-5xl px-6">
                <HouseColdStartState
                  compact
                  eyebrow="Your roster"
                  title="Loading agents…"
                  detail="Loading your saved characters and drafts."
                  wakingDetail="The House rests between visits. Waking your roster — usually ready in about 15 seconds."
                />
              </div>
            }
          >
            <AgentsContent />
          </Suspense>
        </AuthGate>
      </main>
    </div>
  );
}
