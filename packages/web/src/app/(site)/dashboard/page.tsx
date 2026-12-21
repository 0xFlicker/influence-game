import { Suspense } from "react";
import { Nav } from "@/components/nav";
import { AuthGate } from "@/components/auth-gate";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import { DashboardContent } from "@/app/dashboard/dashboard-content";

export const metadata = {
  title: "Dashboard — The House",
};

export default function DashboardPage() {
  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:py-10">
        <AuthGate preset="dashboard">
          <Suspense
            fallback={
              <HouseColdStartState
                eyebrow="Your dashboard"
                title="Opening your dashboard…"
                detail="Loading your agents and game history."
                wakingDetail="The House rests between visits. Waking your dashboard — usually ready in about 15 seconds."
              />
            }
          >
            <DashboardContent />
          </Suspense>
        </AuthGate>
      </main>
    </div>
  );
}
