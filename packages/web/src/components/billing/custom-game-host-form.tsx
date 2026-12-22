"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  FORMAT_PRESENTATION_METADATA,
  LAUNCH_FORMAT_IDS,
  type LaunchFormatId,
} from "@influence/engine/format-presentation-metadata";
import {
  canFormatAppearInStandardRounds,
  isFormatEligibleForSelection,
} from "@influence/engine/format-selection-policy";
import {
  CUSTOM_GAME_RECOVERY_GRACE_HOURS,
  quoteCustomGameHostCredits,
} from "@influence/engine/game-model-routing";
import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import {
  createCustomGame,
  getCustomGameQuote,
  type CustomGameModelRule,
} from "@/lib/billing-api";

type WizardStep = 1 | 2 | 3;
type InfluenceFormatPreset = "all" | "classic" | "custom";

const FORMAT_OPTIONS = LAUNCH_FORMAT_IDS.map(
  (id) => FORMAT_PRESENTATION_METADATA[id],
);

const WIZARD_STEPS: ReadonlyArray<{
  step: WizardStep;
  label: string;
}> = [
  { step: 1, label: "Choose Game" },
  { step: 2, label: "Room & Rules" },
  { step: 3, label: "Review & Launch" },
];

function hasOpeningFormat(
  formatIds: readonly LaunchFormatId[],
  playerCount: number,
): boolean {
  return formatIds.some((formatId) =>
    isFormatEligibleForSelection(formatId, {
      round: 1,
      livingPlayerCount: playerCount,
    }),
  );
}

export function NewGamePageContent({
  initialKind,
}: {
  initialKind: "influence" | "werewolf";
}) {
  const { ready, authenticated, openSignIn } = useAuth();
  const { loading: permsLoading, hasPermission } = usePermissions();

  if (!ready || (authenticated && permsLoading)) {
    return (
      <div className="influence-panel rounded-2xl p-10 text-center">
        <p className="influence-copy-muted text-sm">Loading game host wizard…</p>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="influence-panel rounded-2xl p-10 text-center space-y-5">
        <div className="space-y-2">
          <h2 className="text-xl font-semibold text-text-primary">
            Sign in to host a custom game
          </h2>
          <p className="influence-copy-muted text-sm max-w-md mx-auto leading-relaxed">
            Set up an unlisted or public Influence or Werewolf lobby in seconds using
            House Credits. Friends join free on standard models (Frontier model seats
            use each player&apos;s own credits).
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => openSignIn()}
            className="influence-button-primary rounded-lg px-5 py-2.5 text-sm font-semibold"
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

  return (
    <CustomGameHostWizard
      initialKind={initialKind}
      canUseOperatorForm={hasPermission("create_game")}
    />
  );
}

function CustomGameHostWizard({
  initialKind,
  canUseOperatorForm,
}: {
  initialKind: "influence" | "werewolf";
  canUseOperatorForm: boolean;
}) {
  const router = useRouter();
  const { account } = useAuth();

  const [step, setStep] = useState<WizardStep>(1);
  const [gameKind, setGameKind] = useState<"influence" | "werewolf">(initialKind);

  // Influence settings
  const [influencePlayers, setInfluencePlayers] = useState<number>(8);
  const [formatPreset, setFormatPreset] = useState<InfluenceFormatPreset>("all");
  const [customFormatIds, setCustomFormatIds] = useState<LaunchFormatId[]>([
    ...LAUNCH_FORMAT_IDS,
  ]);

  // Werewolf settings
  const [werewolfPlayers, setWerewolfPlayers] = useState<6 | 7 | 8>(8);
  const [werewolfWolves, setWerewolfWolves] = useState<1 | 2>(2);
  const [seer, setSeer] = useState(true);
  const [doctor, setDoctor] = useState(true);
  const [hunter, setHunter] = useState(false);

  // Shared room settings
  const [visibility, setVisibility] = useState<"unlisted" | "public">("unlisted");
  const [modelRule, setModelRule] = useState<CustomGameModelRule>("all");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const playerCount = gameKind === "werewolf" ? werewolfPlayers : influencePlayers;
  const fallbackQuote = quoteCustomGameHostCredits({ gameKind, playerCount });

  // Active game quote (drives Step 3 pricing + active room default model)
  const quoteQuery = useQuery({
    queryKey: ["custom-game-quote", account?.id, gameKind, playerCount],
    queryFn: ({ signal }) => getCustomGameQuote(gameKind, playerCount, signal),
    enabled: Boolean(account?.id),
    retry: false,
  });

  // Companion quote for the unselected game on Step 1 so custom featured-model badges display on both cards
  const otherKind = gameKind === "influence" ? "werewolf" : "influence";
  const otherCount = otherKind === "werewolf" ? werewolfPlayers : influencePlayers;
  const otherQuoteQuery = useQuery({
    queryKey: ["custom-game-quote", account?.id, otherKind, otherCount],
    queryFn: ({ signal }) => getCustomGameQuote(otherKind, otherCount, signal),
    enabled: Boolean(account?.id) && step === 1,
    retry: false,
  });

  const influenceRoomModel =
    gameKind === "influence"
      ? quoteQuery.data?.roomDefaultModel
      : otherQuoteQuery.data?.roomDefaultModel;
  const werewolfRoomModel =
    gameKind === "werewolf"
      ? quoteQuery.data?.roomDefaultModel
      : otherQuoteQuery.data?.roomDefaultModel;

  const quotedCredits = quoteQuery.data?.quotedCredits ?? fallbackQuote;
  const standardPlayerCredits =
    quoteQuery.data?.standardPlayerCredits ?? fallbackQuote;
  const operatorExempt = quoteQuery.data?.operatorExempt ?? false;
  const availableCredits = quoteQuery.data?.wallet.totalCredits ?? 0;
  const canAfford = quoteQuery.data?.canAfford ?? false;
  const quoteLoaded = quoteQuery.isSuccess;
  const activeRoomModel = quoteQuery.data?.roomDefaultModel;

  const effectiveFormatIds: LaunchFormatId[] =
    formatPreset === "all"
      ? [...LAUNCH_FORMAT_IDS]
      : formatPreset === "classic"
        ? ["majority_elimination"]
        : customFormatIds;

  const influenceFormatValid =
    gameKind !== "influence" ||
    hasOpeningFormat(effectiveFormatIds, influencePlayers);

  const werewolfVillagers =
    werewolfPlayers -
    werewolfWolves -
    Number(seer) -
    Number(doctor) -
    Number(hunter);

  function toggleCustomFormat(formatId: LaunchFormatId) {
    setCustomFormatIds((prev) => {
      const next = new Set(prev);
      if (next.has(formatId)) {
        if (next.size === 1) return prev;
        next.delete(formatId);
      } else {
        next.add(formatId);
      }
      return LAUNCH_FORMAT_IDS.filter((id) => next.has(id));
    });
  }

  function formatSummaryLabel(): string {
    if (formatPreset === "all") return `Full Rotation (${LAUNCH_FORMAT_IDS.length} formats)`;
    if (formatPreset === "classic") return "Highest Count Only";
    if (customFormatIds.length <= 2) {
      return customFormatIds
        .map((id) => FORMAT_PRESENTATION_METADATA[id].displayName)
        .join(" + ");
    }
    return `Custom Mix (${customFormatIds.length} formats)`;
  }

  function werewolfRolesSummary(): string {
    const roles: string[] = [
      werewolfWolves === 1 ? "1 Wolf" : "2 Wolves",
    ];
    if (seer) roles.push("Seer");
    if (doctor) roles.push("Doctor");
    if (hunter) roles.push("Hunter");
    roles.push(
      `${werewolfVillagers} ${werewolfVillagers === 1 ? "Villager" : "Villagers"}`,
    );
    return roles.join(" · ");
  }

  function goToStep(nextStep: WizardStep) {
    if (nextStep === 3 && !influenceFormatValid) {
      setError(
        "Choose at least one opening-round format before continuing (Restricted History cannot run alone).",
      );
      return;
    }
    setError(null);
    setStep(nextStep);
  }

  async function handleLaunch() {
    if (submitting) return;
    if (!influenceFormatValid) {
      setError("Select at least one format available in the opening round.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await createCustomGame(
        gameKind === "werewolf"
          ? {
              gameKind: "werewolf",
              visibility,
              modelRule,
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
              modelRule,
              playerCount: influencePlayers,
              formatManifest: effectiveFormatIds,
            },
      );
      router.push(
        created.gameKind === "werewolf"
          ? `/werewolf/${encodeURIComponent(created.slug)}`
          : `/games/${encodeURIComponent(created.slug)}`,
      );
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not create custom lobby.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  const influenceMinCredits = quoteCustomGameHostCredits({
    gameKind: "influence",
    playerCount: 6,
  });
  const werewolfMinCredits = quoteCustomGameHostCredits({
    gameKind: "werewolf",
    playerCount: 6,
  });

  return (
    <div className="space-y-6">
      {/* Top step bar + subtle operator shortcut */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <nav aria-label="Create game steps" className="flex items-center gap-2 sm:gap-3">
          {WIZARD_STEPS.map((item, idx) => {
            const isActive = step === item.step;
            const isComplete = step > item.step;
            const clickable = item.step < step || (item.step === 2 && step === 1) || (item.step === 3 && step === 2 && influenceFormatValid);
            return (
              <div key={item.step} className="flex items-center gap-2 sm:gap-3">
                <button
                  type="button"
                  disabled={!clickable}
                  onClick={() => clickable && goToStep(item.step)}
                  aria-current={isActive ? "step" : undefined}
                  className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                    isActive
                      ? "border-accent-primary/70 bg-accent-primary/15 text-text-primary"
                      : isComplete
                        ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200 hover:border-emerald-400/50"
                        : "border-white/10 bg-white/[0.02] text-text-secondary"
                  } ${clickable ? "cursor-pointer" : "cursor-default"}`}
                >
                  <span
                    className={`flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold tabular-nums ${
                      isActive
                        ? "bg-accent-primary text-white"
                        : isComplete
                          ? "bg-emerald-500/30 text-emerald-100"
                          : "bg-white/10 text-text-secondary"
                    }`}
                  >
                    {isComplete ? "✓" : item.step}
                  </span>
                  <span>{item.label}</span>
                </button>
                {idx < WIZARD_STEPS.length - 1 && (
                  <span aria-hidden="true" className="text-white/20 text-xs">
                    /
                  </span>
                )}
              </div>
            );
          })}
        </nav>

        {canUseOperatorForm && (
          <Link
            href="/admin/games/new"
            className="text-xs text-text-secondary hover:text-text-primary transition-colors underline underline-offset-4"
          >
            Advanced / Operator form →
          </Link>
        )}
      </div>

      {/* STEP 1: Choose Game */}
      {step === 1 && (
        <section
          aria-labelledby="wizard-step-1-heading"
          className="influence-panel rounded-2xl p-6 sm:p-8 space-y-6"
        >
          <div>
            <h2
              id="wizard-step-1-heading"
              className="text-xl font-semibold text-text-primary"
            >
              What are we playing?
            </h2>
            <p className="mt-1 text-sm text-text-secondary">
              Pick a game for your room. Friends join free on standard models (Frontier
              model seats use each player&apos;s own credits), and any open seats can be
              filled with House Cast before you start.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Influence Card */}
            <button
              type="button"
              aria-pressed={gameKind === "influence"}
              onClick={() => setGameKind("influence")}
              className={`group rounded-2xl border p-6 text-left transition-all flex flex-col justify-between gap-5 ${
                gameKind === "influence"
                  ? "border-accent-primary bg-accent-primary/[0.09] shadow-[0_0_0_1px_rgba(99,102,241,0.35)]"
                  : "border-white/10 bg-white/[0.02] hover:border-white/25 hover:bg-white/[0.035]"
              }`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <span className="text-lg font-bold text-text-primary block">
                      Influence
                    </span>
                    <span className="text-xs text-text-secondary font-mono tabular-nums">
                      6–12 players · from {influenceMinCredits} cr
                    </span>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      gameKind === "influence"
                        ? "bg-accent-primary text-white"
                        : "bg-white/10 text-text-secondary"
                    }`}
                  >
                    {gameKind === "influence" ? "Selected" : "Select"}
                  </span>
                </div>

                <p className="text-sm text-text-secondary leading-relaxed">
                  High-stakes social strategy. Agents form secret alliances, plot in diary
                  rooms, survive shifting tribunal twists, and plead before the eliminated
                  jury to win.
                </p>

                <div className="flex flex-wrap gap-1.5 pt-1">
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-white/70">
                    Alliances &amp; betrayals
                  </span>
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-white/70">
                    Rotating round twists
                  </span>
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-white/70">
                    Jury finale
                  </span>
                </div>
              </div>

              {influenceRoomModel?.isCustomOverride && (
                <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  Featured room model: <strong className="font-semibold">{influenceRoomModel.displayName}</strong>
                </div>
              )}
            </button>

            {/* Werewolf Card */}
            <button
              type="button"
              aria-pressed={gameKind === "werewolf"}
              onClick={() => setGameKind("werewolf")}
              className={`group rounded-2xl border p-6 text-left transition-all flex flex-col justify-between gap-5 ${
                gameKind === "werewolf"
                  ? "border-accent-primary bg-accent-primary/[0.09] shadow-[0_0_0_1px_rgba(99,102,241,0.35)]"
                  : "border-white/10 bg-white/[0.02] hover:border-white/25 hover:bg-white/[0.035]"
              }`}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <span className="text-lg font-bold text-text-primary block">
                      Werewolf
                    </span>
                    <span className="text-xs text-text-secondary font-mono tabular-nums">
                      6–8 players · from {werewolfMinCredits} cr
                    </span>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                      gameKind === "werewolf"
                        ? "bg-accent-primary text-white"
                        : "bg-white/10 text-text-secondary"
                    }`}
                  >
                    {gameKind === "werewolf" ? "Selected" : "Select"}
                  </span>
                </div>

                <p className="text-sm text-text-secondary leading-relaxed">
                  Hidden-role deduction. Wolves coordinate in private at night while the
                  Seer, Doctor, Hunter, and villagers interrogate suspects at dawn to root
                  out the pack.
                </p>

                <div className="flex flex-wrap gap-1.5 pt-1">
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-white/70">
                    Hidden factions
                  </span>
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-white/70">
                    Night actions
                  </span>
                  <span className="rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-white/70">
                    Village trials
                  </span>
                </div>
              </div>

              {werewolfRoomModel?.isCustomOverride && (
                <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  Featured room model: <strong className="font-semibold">{werewolfRoomModel.displayName}</strong>
                </div>
              )}
            </button>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-white/10">
            <Link
              href="/games"
              className="influence-button-quiet rounded-lg px-4 py-2 text-sm"
            >
              Cancel
            </Link>
            <button
              type="button"
              onClick={() => goToStep(2)}
              className="influence-button-primary rounded-lg px-5 py-2.5 text-sm font-semibold"
            >
              Configure {gameKind === "werewolf" ? "Werewolf" : "Influence"} →
            </button>
          </div>
        </section>
      )}

      {/* STEP 2: Configure Room & Rules */}
      {step === 2 && (
        <section
          aria-labelledby="wizard-step-2-heading"
          className="influence-panel rounded-2xl p-6 sm:p-8 space-y-7"
        >
          <div>
            <h2
              id="wizard-step-2-heading"
              className="text-xl font-semibold text-text-primary"
            >
              Configure your {gameKind === "werewolf" ? "Werewolf" : "Influence"} room
            </h2>
            <p className="mt-1 text-sm text-text-secondary">
              Choose cast size, house rules, and who can join. The House automatically
              handles models and fallbacks for you.
            </p>
          </div>

          {/* Game-specific rules */}
          {gameKind === "influence" ? (
            <div className="space-y-6">
              {/* Cast Size */}
              <div className="space-y-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <label className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    Cast Size
                  </label>
                  <span className="text-xs text-text-secondary">
                    Larger casts run more rounds
                  </span>
                </div>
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
                        className={`rounded-xl border px-2 py-3 text-center transition-colors tabular-nums ${
                          influencePlayers === count
                            ? "border-accent-primary bg-accent-primary/15 text-text-primary"
                            : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/25 hover:text-text-primary"
                        }`}
                      >
                        <div className="text-sm font-semibold">{count}p</div>
                        <div className="font-mono text-[11px] opacity-80">{cost} cr</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Round Formats */}
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    Round Formats
                  </label>
                  <p className="mt-0.5 text-xs text-text-secondary">
                    Choose whether Empowered players pick from shifting elimination twists
                    or play straight-up votes.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {(
                    [
                      {
                        id: "all",
                        title: "Full Rotation",
                        desc: `All ${LAUNCH_FORMAT_IDS.length} House twists in play`,
                      },
                      {
                        id: "classic",
                        title: "Highest Count Only",
                        desc: "Classic straight vote every round",
                      },
                      {
                        id: "custom",
                        title: "Custom Mix",
                        desc: "Pick exact formats for this room",
                      },
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        setFormatPreset(preset.id);
                        setError(null);
                      }}
                      className={`rounded-xl border p-3.5 text-left transition-colors ${
                        formatPreset === preset.id
                          ? "border-accent-primary bg-accent-primary/12 text-text-primary"
                          : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/25"
                      }`}
                    >
                      <div className="text-sm font-semibold text-text-primary">
                        {preset.title}
                      </div>
                      <p className="mt-0.5 text-xs text-text-secondary">{preset.desc}</p>
                    </button>
                  ))}
                </div>

                {formatPreset === "custom" && (
                  <div className="rounded-xl border border-white/10 bg-black/20 p-4 space-y-3">
                    <div className="flex items-center justify-between text-xs text-text-secondary">
                      <span>
                        Selected ({customFormatIds.length}/{FORMAT_OPTIONS.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => setCustomFormatIds([...LAUNCH_FORMAT_IDS])}
                        className="text-indigo-300 hover:text-indigo-200"
                      >
                        Select all
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {FORMAT_OPTIONS.map((format) => {
                        const selected = customFormatIds.includes(format.id);
                        const eligible = canFormatAppearInStandardRounds(
                          format.id,
                          influencePlayers,
                        );
                        return (
                          <button
                            key={format.id}
                            type="button"
                            role="checkbox"
                            aria-checked={selected}
                            onClick={() => toggleCustomFormat(format.id)}
                            className={`rounded-lg border p-3 text-left transition-colors ${
                              selected
                                ? "border-accent-primary/60 bg-accent-primary/10"
                                : "border-white/10 bg-white/[0.015] hover:border-white/20"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-text-primary">
                                {format.displayName}
                              </span>
                              <span
                                className={`h-4 w-4 rounded border flex items-center justify-center text-[10px] ${
                                  selected
                                    ? "border-accent-primary bg-accent-primary text-white"
                                    : "border-white/20 text-transparent"
                                }`}
                              >
                                ✓
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] leading-relaxed text-text-secondary line-clamp-2">
                              {format.conciseRules}
                            </p>
                            {!eligible && (
                              <span className="mt-1.5 inline-block rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200">
                                Needs larger cast
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    {!influenceFormatValid && (
                      <p
                        role="alert"
                        className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
                      >
                        Select at least one format eligible for Round 1 (Restricted History
                        cannot run alone).
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Village Size */}
              <div className="space-y-2.5">
                <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                  Village Size
                </label>
                <div className="grid grid-cols-3 gap-3">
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
                        className={`rounded-xl border px-3 py-3 text-center transition-colors tabular-nums ${
                          werewolfPlayers === count
                            ? "border-accent-primary bg-accent-primary/15 text-text-primary"
                            : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/25 hover:text-text-primary"
                        }`}
                      >
                        <div className="text-sm font-semibold">{count} players</div>
                        <div className="font-mono text-[11px] opacity-80">{cost} cr</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Wolves & Special Roles */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                <div className="space-y-2.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    Werewolf Pack
                  </label>
                  <div className="grid grid-cols-2 gap-2.5">
                    {([1, 2] as const).map((wolves) => {
                      const disabled = wolves === 2 && werewolfPlayers === 6;
                      return (
                        <button
                          key={wolves}
                          type="button"
                          disabled={disabled}
                          onClick={() => !disabled && setWerewolfWolves(wolves)}
                          className={`rounded-xl border px-3 py-2.5 text-sm font-medium transition-colors ${
                            werewolfWolves === wolves
                              ? "border-accent-primary bg-accent-primary/15 text-text-primary"
                              : disabled
                                ? "border-white/5 bg-white/[0.01] text-white/25 cursor-not-allowed"
                                : "border-white/10 bg-white/[0.02] text-text-secondary hover:border-white/25"
                          }`}
                        >
                          {wolves === 1 ? "1 Wolf" : "2 Wolves"}
                        </button>
                      );
                    })}
                  </div>
                  {werewolfPlayers === 6 && (
                    <p className="text-[11px] text-text-secondary">
                      6-player villages use 1 Wolf for balance.
                    </p>
                  )}
                </div>

                <div className="space-y-2.5">
                  <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    Special Roles
                  </label>
                  <div className="space-y-2">
                    {(
                      [
                        {
                          key: "seer",
                          label: "Seer",
                          desc: "Investigates one player each night",
                          checked: seer,
                          toggle: setSeer,
                        },
                        {
                          key: "doctor",
                          label: "Doctor",
                          desc: "Protects one player each night",
                          checked: doctor,
                          toggle: setDoctor,
                        },
                        {
                          key: "hunter",
                          label: "Hunter",
                          desc: "Holds one single-use night Snipe",
                          checked: hunter,
                          toggle: setHunter,
                        },
                      ] as const
                    ).map((role) => (
                      <label
                        key={role.key}
                        className="flex items-start gap-2.5 rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2 cursor-pointer hover:border-white/20"
                      >
                        <input
                          type="checkbox"
                          checked={role.checked}
                          onChange={(e) => role.toggle(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span className="min-w-0">
                          <span className="text-xs font-semibold text-text-primary block">
                            {role.label}
                          </span>
                          <span className="text-[11px] text-text-secondary block">
                            {role.desc}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <p className="text-xs text-text-secondary">
                    {werewolfVillagers}{" "}
                    {werewolfVillagers === 1 ? "Villager fills" : "Villagers fill"} the
                    remaining seats.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Visibility */}
          <div className="space-y-2.5 pt-2 border-t border-white/10">
            <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
              Lobby Visibility
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setVisibility("unlisted")}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  visibility === "unlisted"
                    ? "border-accent-primary bg-accent-primary/10"
                    : "border-white/10 bg-white/[0.02] hover:border-white/25"
                }`}
              >
                <div className="text-sm font-semibold text-text-primary">
                  Unlisted (Invite Link)
                </div>
                <p className="mt-1 text-xs text-text-secondary">
                  Only people with your share link can find and join the lobby.
                </p>
              </button>
              <button
                type="button"
                onClick={() => setVisibility("public")}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  visibility === "public"
                    ? "border-accent-primary bg-accent-primary/10"
                    : "border-white/10 bg-white/[0.02] hover:border-white/25"
                }`}
              >
                <div className="text-sm font-semibold text-text-primary">Public</div>
                <p className="mt-1 text-xs text-text-secondary">
                  Listed in the public Games directory so anyone can claim open seats.
                </p>
              </button>
            </div>
          </div>

          {/* Lobby Model Rules */}
          <div className="space-y-2.5 pt-2 border-t border-white/10">
            <label className="block text-xs font-semibold uppercase tracking-wider text-text-secondary">
              Lobby Model Rules
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setModelRule("all")}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  modelRule === "all"
                    ? "border-accent-primary bg-accent-primary/10"
                    : "border-white/10 bg-white/[0.02] hover:border-white/25"
                }`}
              >
                <div className="text-sm font-semibold text-text-primary">
                  Any model (Recommended)
                </div>
                <p className="mt-1 text-xs text-text-secondary">
                  Players bring their agent’s own model — including Pro &amp; Frontier seats.
                </p>
              </button>
              <button
                type="button"
                onClick={() => setModelRule("standard_only")}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  modelRule === "standard_only"
                    ? "border-accent-primary bg-accent-primary/10"
                    : "border-white/10 bg-white/[0.02] hover:border-white/25"
                }`}
              >
                <div className="text-sm font-semibold text-text-primary">
                  Standard models only
                </div>
                <p className="mt-1 text-xs text-text-secondary">
                  Level playing field. Pro &amp; Frontier agents automatically play on the
                  room’s standard model at 0 extra credits.
                </p>
              </button>
            </div>
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-300">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between pt-2 border-t border-white/10">
            <button
              type="button"
              onClick={() => goToStep(1)}
              className="influence-button-quiet rounded-lg px-4 py-2 text-sm"
            >
              ← Back
            </button>
            <button
              type="button"
              disabled={!influenceFormatValid}
              onClick={() => goToStep(3)}
              className="influence-button-primary rounded-lg px-5 py-2.5 text-sm font-semibold disabled:opacity-45"
            >
              Review &amp; Launch →
            </button>
          </div>
        </section>
      )}

      {/* STEP 3: Review & Launch */}
      {step === 3 && (
        <section
          aria-labelledby="wizard-step-3-heading"
          className="influence-panel rounded-2xl p-6 sm:p-8 space-y-6"
        >
          <div>
            <h2
              id="wizard-step-3-heading"
              className="text-xl font-semibold text-text-primary"
            >
              Review &amp; launch lobby
            </h2>
            <p className="mt-1 text-sm text-text-secondary">
              Creating the lobby is free. Credits are only reserved once seats are filled
              and you start the game.
            </p>
          </div>

          {/* Summary grid */}
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl border border-white/10 bg-white/[0.02] p-4 text-sm">
            <div>
              <dt className="text-xs uppercase tracking-wider text-text-secondary">Game</dt>
              <dd className="mt-0.5 font-semibold text-text-primary">
                {gameKind === "werewolf" ? "Werewolf" : "Influence"} · {playerCount} players
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-text-secondary">
                {gameKind === "werewolf" ? "Roles" : "Formats"}
              </dt>
              <dd className="mt-0.5 font-medium text-text-primary">
                {gameKind === "werewolf" ? werewolfRolesSummary() : formatSummaryLabel()}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-text-secondary">
                Visibility
              </dt>
              <dd className="mt-0.5 font-medium text-text-primary">
                {visibility === "unlisted" ? "Unlisted (Invite Link)" : "Public Directory"}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-text-secondary">
                Lobby Model Rule
              </dt>
              <dd className="mt-0.5 font-medium text-text-primary">
                {modelRule === "standard_only"
                  ? "Standard models only"
                  : "Any model allowed"}
              </dd>
            </div>
            <div className="sm:col-span-2 pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-2">
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-secondary">
                  Room Default Model
                </dt>
                <dd className="mt-0.5 font-medium text-text-primary">
                  {activeRoomModel
                    ? activeRoomModel.displayName
                    : "The House Standard"}
                  {activeRoomModel?.isCustomOverride && (
                    <span className="ml-2 rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200">
                      Featured
                    </span>
                  )}
                </dd>
              </div>
              <span className="text-xs text-text-secondary">
                Automatic House fallbacks enabled
              </span>
            </div>
          </dl>

          {/* Pricing & Balance card */}
          <div className="rounded-xl border border-white/10 bg-black/25 p-5 space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-4">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                  Hosting Cost (Charged at Start)
                </p>
                {operatorExempt ? (
                  <div className="mt-1 space-y-0.5">
                    <p className="text-2xl font-bold font-mono text-emerald-300 tabular-nums">
                      0 credits{" "}
                      <span className="text-sm font-normal text-emerald-200/80">
                        · Operator exempt
                      </span>
                    </p>
                    <p className="text-xs text-text-secondary font-mono tabular-nums">
                      Standard player price: {standardPlayerCredits.toLocaleString()} cr ($
                      {(standardPlayerCredits / 100).toFixed(2)} retail)
                    </p>
                  </div>
                ) : (
                  <p className="mt-1 text-2xl font-bold font-mono text-text-primary tabular-nums">
                    {quotedCredits.toLocaleString()} credits{" "}
                    <span className="text-sm font-normal text-text-secondary">
                      (${(quotedCredits / 100).toFixed(2)} retail · text-only)
                    </span>
                  </p>
                )}
              </div>

              <div className="text-right">
                <p className="text-xs text-text-secondary">Your House Credits</p>
                <p className="font-mono text-lg font-semibold text-text-primary tabular-nums">
                  {quoteLoaded ? `${availableCredits.toLocaleString()} cr` : "…"}
                </p>
              </div>
            </div>

            <p className="text-xs text-text-secondary leading-relaxed">
              Creating the lobby, inviting friends, and filling open seats with House Cast
              are free. If a started match stalls, credits remain held for up to{" "}
              {CUSTOM_GAME_RECOVERY_GRACE_HOURS} hours so The House can recover and finish
              your game — or refund 100% automatically if unrecoverable.
            </p>

            {quoteLoaded && !canAfford && (
              <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-amber-200">
                  You need{" "}
                  {(quotedCredits - availableCredits).toLocaleString()} more credits to
                  host this {playerCount}-player {gameKind} game.
                </p>
                <div className="flex gap-2">
                  <Link
                    href="/pricing#packs"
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
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-300">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between pt-2 border-t border-white/10">
            <button
              type="button"
              disabled={submitting}
              onClick={() => goToStep(2)}
              className="influence-button-quiet rounded-lg px-4 py-2 text-sm disabled:opacity-50"
            >
              ← Edit Rules
            </button>
            <button
              type="button"
              disabled={submitting || (quoteLoaded && !canAfford)}
              onClick={() => void handleLaunch()}
              className="influence-button-primary rounded-lg px-6 py-2.5 text-sm font-semibold disabled:opacity-50"
            >
              {submitting ? "Creating Lobby…" : "Create Lobby →"}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
