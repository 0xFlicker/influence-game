import { Nav } from "@/components/nav";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";

export default function ChampionshipLoading() {
  return (
    <div className="min-h-screen">
      <Nav />
      <main className="mx-auto max-w-[1600px] px-4 py-8 sm:px-8 lg:px-12">
        <HouseColdStartState
          eyebrow="The House · Championship"
          title="Opening championship…"
          detail="Loading the bracket, standings, and matches."
          wakingDetail="The House rests between visits. Bringing the championship archive online — usually ready in about 15 seconds."
        >
          <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(240px,1fr)]" aria-hidden="true">
            <div className="influence-panel aspect-video rounded-xl motion-safe:animate-pulse" />
            <div className="influence-panel min-h-64 rounded-xl motion-safe:animate-pulse" />
          </div>
        </HouseColdStartState>
      </main>
    </div>
  );
}
