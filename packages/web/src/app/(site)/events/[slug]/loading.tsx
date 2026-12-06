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
        />
      </main>
    </div>
  );
}
