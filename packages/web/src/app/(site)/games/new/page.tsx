import Link from "next/link";
import { Nav } from "@/components/nav";
import { NewGamePageContent } from "@/components/billing/custom-game-host-form";
import { HOUSE_VENUE } from "@/lib/product-identity";

export const metadata = {
  title: `Create Game - ${HOUSE_VENUE.name}`,
};

export default async function NewGamePage({ searchParams }: { searchParams: Promise<{ game?: string }> }) {
  const { game } = await searchParams;
  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />
      <main className="flex-1 px-4 py-8 sm:px-6 sm:py-10 w-full">
        <div className="mx-auto w-full max-w-4xl">
          <div className="flex items-center gap-3 mb-8">
            <Link
              href="/games"
              className="influence-copy-muted hover:text-text-primary text-sm transition-colors"
            >
              ← Games
            </Link>
            <span className="influence-copy-muted text-xs">/</span>
            <h1 className="text-2xl font-bold text-text-primary">
              Create Game
            </h1>
          </div>
          <NewGamePageContent initialKind={game === "werewolf" ? "werewolf" : "influence"} />
        </div>
      </main>
    </div>
  );
}
