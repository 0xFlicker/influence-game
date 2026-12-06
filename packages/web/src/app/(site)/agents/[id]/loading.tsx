import { Nav } from "@/components/nav";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";

export default function PublicAgentProfileLoading() {
  return (
    <div className="flex min-h-dvh min-w-0 flex-col overflow-x-hidden">
      <Nav />
      <main
        className="mx-auto w-full min-w-0 max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10"
        aria-busy="true"
        aria-label="Loading agent profile"
      >
        <HouseColdStartState
          eyebrow="The House · Agent Archive"
          title="Opening agent profile…"
          detail="Loading the character record and game history."
          wakingDetail="The House rests between visits. Bringing the agent archive online — usually ready in about 15 seconds."
        >
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" aria-hidden="true">
            <div className="influence-panel h-48 rounded-xl motion-safe:animate-pulse" />
            <div className="influence-panel h-48 rounded-xl motion-safe:animate-pulse" />
          </div>
        </HouseColdStartState>
      </main>
    </div>
  );
}
