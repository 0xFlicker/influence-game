"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CUSTOM_GAME_RECOVERY_GRACE_HOURS,
  quoteCustomGameHostCredits,
} from "@influence/engine/game-model-routing";
import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import { CreateGameForm } from "@/app/admin/games/new/create-game-form";
import {
  createCustomGame,
  getCustomGameQuote,
} from "@/lib/billing-api";

export function NewGamePageContent({
  initialKind,
}: {
  initialKind: "influence" | "werewolf";
}) {
  const { ready, authenticated, openSignIn } = useAuth();
  const { loading: permsLoading, hasPermission } = usePermissions();

  if (!ready || (authenticated && permsLoading)) {
    return (
      <div className="influence-panel rounded-xl p-8 text-center">
        <p className="influence-copy-muted text-sm">Loading game host controls…</p>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="influence-panel rounded-xl p-8 text-center space-y-4">
        <h2 className="text-xl font-semibold text-text-primary">
          Sign in to host a custom game
        </h2>
        <p className="influence-copy-muted text-sm max-w-md mx-auto">
          Host private, unlisted, or public Influence and Werewolf games using House Credits. Friends join free.
        </p>
        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => openSignIn()}
            className="influence-button-primary rounded-lg px-5 py-2.5 text-sm font-medium"
          >
            Sign in
          </button>
          <Link
            href="/pricing"
            className="influence-button-quiet rounded-lg px-5 py-2.5 text-sm font-medium"
          >
            View Pricing
          </Link>
        </div>
      </div>
    );
  }

  if (hasPermission("create_game")) {
    return <CreateGameForm initialKind={initialKind} />;
  }

  return <CustomGameHostForm initialKind={initialKind} />;
}

function CustomGameHostForm({
  initialKind,
}: {
  initialKind: "influence" | "werewolf";
}) {
  const router = useRouter();
  const { account } = useAuth();
  const [gameKind, setGameKind] = useState<"influence" | "werewolf">(initialKind);
  const [influencePlayers, setInfluencePlayers] = useState<number>(8);
  const [werewolfPlayers, setWerewolfPlayers] = useState<6 | 7 | 8>(8);
  const [werewolfWolves, setWerewolfWolves] = useState<1 | 2>(2);
  const [seer, setSeer] = useState(true);
  const [doctor, setDoctor] = useState(true);
  const [hunter, setHunter] = useState(false);
  const [visibility, setVisibility] = useState<"unlisted" | "public">("unlisted");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const playerCount = gameKind === "werewolf" ? werewolfPlayers : influencePlayers;
  const fallbackQuote = quoteCustomGameHostCredits({ gameKind, playerCount });

  const quoteQuery = useQuery({
    queryKey: ["custom-game-quote", account?.id, gameKind, playerCount],
    queryFn: ({ signal }) => getCustomGameQuote(gameKind, playerCount, signal),
    enabled: Boolean(account?.id),
    retry: false,
  });

  const quotedCredits = quoteQuery.data?.quotedCredits ?? fallbackQuote;
  const availableCredits = quoteQuery.data?.wallet.totalCredits ?? 0;
  const canAfford = quoteQuery.data?.canAfford ?? false;
  const quoteLoaded = quoteQuery.isSuccess;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await createCustomGame(
        gameKind === "werewolf"
          ? {
              gameKind: "werewolf",
              visibility,
              preset: werewolfWolves === 1 ? "one_wolf" : "two_wolves",
              setup: {
                playerCount: werewolfPlayers,
                wolves: werewolfWolves,
                seer,
                doctor,
                hunter,
              },
            }
          : {
              gameKind: "influence",
              visibility,
              playerCount: influencePlayers,
            },
      );
      router.push(
        created.gameKind === "werewolf"
          ? `/werewolf/${encodeURIComponent(created.slug)}`
          : `/games/${encodeURIComponent(created.slug)}`,
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not create custom game.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-6">
      <div className="influence-panel rounded-xl p-6 space-y-6">
        <div className="space-y-2">
          <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
            Game Format
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setGameKind("influence")}
              className={`rounded-xl border p-4 text-left transition-colors ${
                gameKind === "influence"
                  ? "border-accent-primary bg-accent-primary/10"
                  : "border-white/10 bg-white/[0.02] hover:border-white/20"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-text-primary">Influence</span>
                <span className="font-mono text-xs text-text-secondary">6–12 players</span>
              </div>
              <p className="mt-1 text-xs text-text-secondary">
                Alliances, diary rooms, tribunal votes, and jury finals.
              </p>
            </button>
            <button
              type="button"
              onClick={() => setGameKind("werewolf")}
              className={`rounded-xl border p-4 text-left transition-colors ${
                gameKind === "werewolf"
                  ? "border-accent-primary bg-accent-primary/10"
                  : "border-white/10 bg-white/[0.02] hover:border-white/20"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-text-primary">Werewolf</span>
                <span className="font-mono text-xs text-text-secondary">6–8 players</span>
              </div>
              <p className="mt-1 text-xs text-text-secondary">
                Night hunts, seer investigations, doctor saves, and village trials.
              </p>
            </button>
          </div>
        </div>

        {gameKind === "influence" ? (
          <div className="space-y-2">
            <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
              Player Count
            </label>
            <div className="grid grid-cols-4 sm:grid-cols-7 gap-2">
              {[6, 7, 8, 9, 10, 11, 12].map((count) => {
                const cost = quoteCustomGameHostCredits({
                  gameKind: "influence",
                  playerCount: count,
                });
                return (
                  <button
                    key={count}
                    type="button"
                    onClick={() => setInfluencePlayers(count)}
                    className={`rounded-lg border px-2 py-2.5 text-center transition-colors ${
                      influencePlayers === count
                        ? "border-accent-primary bg-accent-primary/15 text-text-primary"
                        : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/20"
                    }`}
                  >
                    <div className="text-sm font-semibold">{count}p</div>
                    <div className="font-mono text-[11px] opacity-80">{cost} cr</div>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                Village Size
              </label>
              <div className="grid grid-cols-3 gap-2">
                {([6, 7, 8] as const).map((count) => {
                  const cost = quoteCustomGameHostCredits({
                    gameKind: "werewolf",
                    playerCount: count,
                  });
                  return (
                    <button
                      key={count}
                      type="button"
                      onClick={() => {
                        setWerewolfPlayers(count);
                        if (count === 6) setWerewolfWolves(1);
                      }}
                      className={`rounded-lg border px-3 py-2.5 text-center transition-colors ${
                        werewolfPlayers === count
                          ? "border-accent-primary bg-accent-primary/15 text-text-primary"
                          : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/20"
                      }`}
                    >
                      <div className="text-sm font-semibold">{count} players</div>
                      <div className="font-mono text-[11px] opacity-80">{cost} cr</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                  Werewolves
                </label>
                <div className="flex gap-2">
                  {([1, 2] as const).map((wolves) => (
                    <button
                      key={wolves}
                      type="button"
                      onClick={() => setWerewolfWolves(wolves)}
                      className={`flex-1 rounded-lg border px-3 py-2 text-sm transition-colors ${
                        werewolfWolves === wolves
                          ? "border-accent-primary bg-accent-primary/15 text-text-primary"
                          : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/20"
                      }`}
                    >
                      {wolves === 1 ? "1 Wolf" : "2 Wolves"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                  Special Roles
                </label>
                <div className="flex flex-wrap gap-3 pt-1 text-sm text-text-primary">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={seer}
                      onChange={(e) => setSeer(e.target.checked)}
                    />
                    Seer
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={doctor}
                      onChange={(e) => setDoctor(e.target.checked)}
                    />
                    Doctor
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={hunter}
                      onChange={(e) => setHunter(e.target.checked)}
                    />
                    Hunter
                  </label>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="space-y-2">
          <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
            Lobby Visibility
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setVisibility("unlisted")}
              className={`rounded-xl border p-3.5 text-left transition-colors ${
                visibility === "unlisted"
                  ? "border-accent-primary bg-accent-primary/10"
                  : "border-white/10 bg-white/[0.02] hover:border-white/20"
              }`}
            >
              <div className="text-sm font-medium text-text-primary">
                Unlisted (Invite Link)
              </div>
              <p className="mt-0.5 text-xs text-text-secondary">
                Share the link with friends; hidden from the public lobby directory.
              </p>
            </button>
            <button
              type="button"
              onClick={() => setVisibility("public")}
              className={`rounded-xl border p-3.5 text-left transition-colors ${
                visibility === "public"
                  ? "border-accent-primary bg-accent-primary/10"
                  : "border-white/10 bg-white/[0.02] hover:border-white/20"
              }`}
            >
              <div className="text-sm font-medium text-text-primary">Public</div>
              <p className="mt-0.5 text-xs text-text-secondary">
                Listed in the Games directory so anyone can join open seats.
              </p>
            </button>
          </div>
        </div>
      </div>

      <div className="influence-panel rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
              Custom Game Hosting Cost
            </p>
            <p className="mt-1 text-2xl font-bold font-mono text-text-primary">
              {quotedCredits.toLocaleString()} credits{" "}
              <span className="text-sm font-normal text-text-secondary">
                (${(quotedCredits / 100).toFixed(2)} retail · text-only)
              </span>
            </p>
          </div>
          <div className="text-right">
            <p className="text-xs text-text-secondary">Your House Credits</p>
            <p className="font-mono text-lg font-semibold text-text-primary">
              {quoteLoaded ? `${availableCredits.toLocaleString()} cr` : "…"}
            </p>
          </div>
        </div>

        <p className="text-xs text-text-secondary leading-relaxed">
          Credits are reserved only when you start the match — creating a lobby, inviting friends to join, and filling open seats with House Cast are free. If a started match stalls, credits remain held for up to {CUSTOM_GAME_RECOVERY_GRACE_HOURS} hours so The House can recover and finish your game, or refund 100% if unrecoverable.
        </p>

        {quoteLoaded && !canAfford && (
          <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-amber-200">
              You need {(quotedCredits - availableCredits).toLocaleString()} more credits to host this {playerCount}-player {gameKind} game.
            </p>
            <div className="flex gap-2">
              <Link
                href="/billing"
                className="influence-button-primary rounded-lg px-3.5 py-1.5 text-xs font-medium"
              >
                Buy Credits
              </Link>
              <Link
                href="/pricing"
                className="influence-button-quiet rounded-lg px-3.5 py-1.5 text-xs font-medium"
              >
                View Pass
              </Link>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-3 pt-1">
          <Link
            href="/games"
            className="influence-button-quiet rounded-lg px-4 py-2 text-sm"
          >
            Cancel
          </Link>
          <button
            type="submit"
            disabled={submitting || (quoteLoaded && !canAfford)}
            className="influence-button-primary rounded-lg px-5 py-2.5 text-sm font-semibold disabled:opacity-50"
          >
            {submitting ? "Creating Lobby…" : "Create Custom Lobby"}
          </button>
        </div>
      </div>
    </form>
  );
}
