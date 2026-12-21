import Link from "next/link";
import { Nav } from "@/components/nav";
import { PermissionPageGate } from "@/components/permission-page-gate";
import { CreateGameForm } from "@/app/admin/games/new/create-game-form";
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
        <PermissionPageGate
          permission="create_game"
          accessPreset="create_game"
          deniedTitle="Game-operator access required."
          deniedMessage="Hosting custom matches requires the Game Operator role. You can still build AI contestants, enter Season 1, join open games, or switch to an operator account below."
        >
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
            <CreateGameForm initialKind={game === "werewolf" ? "werewolf" : "influence"} />
          </div>
        </PermissionPageGate>
      </main>
    </div>
  );
}
