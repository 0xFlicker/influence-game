"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  modelPricingTier,
  quoteFrontierSeatCredits,
} from "@influence/engine/game-model-routing";
import {
  ApiError,
  clearAgentEntryIntent,
  getAgent,
  getGame,
  joinFreeQueue,
  joinGame,
  listAgents,
  listSeasons,
  updateAgent,
  type AgentProfileWriteParams,
  type ProviderModelInventoryEntry,
  type SavedAgent,
} from "@/lib/api";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { getPersonaLabel } from "@/lib/personas";
import { getGameEntry } from "@/lib/game-entry";
import { gameDisplayName, gameHref } from "@/lib/game-identity";
import { getWerewolfLobby, joinWerewolfLobby } from "@/lib/werewolf-api";
import {
  agentEditForEntryHref,
  agentEntryIntentKey,
  agentNeedsPortraitCrop,
  hasEntryReadyAgentArt,
  hasFullBodyAgentArt,
  type AgentEntryIntent,
} from "@/lib/agent-entry";
import { AgentIssueNotice, useAgentIssue } from "./agent-issue";
import { AgentForm } from "./agent-form";
import { AgentOperationActivity } from "./agent-operation-activity";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import styles from "./agent-workspace.module.css";

/** Missing artwork opens the same workspace used by creation and ordinary edits. */
export function AgentPreparationHome() {
  const [agents, setAgents] = useState<SavedAgent[] | null>(null);
  const [error, setError] = useAgentIssue("load");
  useEffect(() => {
    let active = true;
    void listAgents()
      .then((value) => {
        if (active) setAgents(value);
      })
      .catch((cause) => {
        if (active) setError(cause);
      });
    return () => {
      active = false;
    };
  }, [setError]);
  return (
    <section className={styles.collection}>
      <Link href="/dashboard/agents">← Agents</Link>
      <header className={styles.heading}>
        <h1>Choose an agent</h1>
      </header>
      {error && (
        <AgentIssueNotice
          issue={error}
          onAction={() => window.location.reload()}
        />
      )}
      {!agents && !error && (
        <HouseColdStartState
          compact
          eyebrow="Agent preparation"
          title="Loading agents…"
          detail="Checking your roster and artwork readiness."
          wakingDetail="The House rests between visits. Waking your roster — usually ready in about 15 seconds."
        />
      )}
      {agents?.length === 0 && <Link href="/agents/create">Create</Link>}
      <div className={styles.gallery}>
        {agents?.map((agent) => (
          <article className={styles.card} key={agent.id}>
            {(agent.transparentBodyUrl ||
              agent.fullBodyReferenceUrl ||
              agent.transparentAvatarUrl ||
              agent.avatarUrl) && (
              <OwnedCharacterImage
                src={
                  agent.transparentBodyUrl ??
                  agent.fullBodyReferenceUrl ??
                  agent.transparentAvatarUrl ??
                  agent.avatarUrl!
                }
                alt={agent.name}
              />
            )}
            <h2>{agent.name}</h2>
            <p className={styles.meta}>
              {!hasFullBodyAgentArt(agent)
                ? "Full-body image missing"
                : agentNeedsPortraitCrop(agent)
                  ? "Headshot crop needed"
                  : "Full-body image available"}
            </p>
            <Link
              className="action"
              href={`/dashboard/agents/${encodeURIComponent(agent.id)}/edit`}
            >
              Edit
            </Link>
          </article>
        ))}
      </div>
    </section>
  );
}

type EntryLobby = Awaited<ReturnType<typeof readLobby>>;

async function readLobby(gameId: string, agentId: string) {
  const identity = await getGameEntry(gameId);
  const game = identity.gameKind === "werewolf"
    ? await getWerewolfLobby(identity.id)
    : await getGame(identity.id);
  const profileHref = `/agents/${encodeURIComponent(agentId)}`;
  const alreadySeated = game.players.some(player =>
    "agentProfileId" in player ? player.agentProfileId === agentId
      : player.currentAgent?.profileHref === profileHref,
  );
  const closed = game.status !== "waiting" || ("castLocked" in game && game.castLocked);
  return {
    ...identity,
    name: gameDisplayName(game),
    playerCount: game.playerCount,
    status: game.status,
    closed,
    full: game.players.length >= game.playerCount,
    alreadySeated,
  };
}

function entryMessage(cause: unknown): string {
  if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500)
    return cause.message;
  return "We couldn’t confirm entry. Check the result again using the same agent and destination.";
}

function formatSeasonDisplayName(
  resolvedName: string | null | undefined,
  rawSlug: string | null | undefined,
): string {
  if (resolvedName?.trim()) return resolvedName.trim();
  if (!rawSlug?.trim()) return "Season";
  const numbered = rawSlug.trim().match(/^season-(\d+)(?:-[a-f0-9]{6,})?$/i);
  if (numbered) return `Season ${numbered[1]}`;
  const withoutHash = rawSlug.trim().replace(/-[a-f0-9]{6,}$/i, "");
  const words = withoutHash
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1));
  return words.length ? words.join(" ") : "Season";
}

export function AgentEntryPreparation({
  agentId,
  intent,
}: {
  agentId: string;
  intent: AgentEntryIntent;
}) {
  const router = useRouter();
  const [agent, setAgent] = useState<SavedAgent | null>(null);
  const [lobby, setLobby] = useState<EntryLobby | null>(null);
  const [seasonName, setSeasonName] = useState<string | null>(null);
  const [missingLobby, setMissingLobby] = useState(false);
  const [loadError, setLoadError] = useAgentIssue("load");
  const [entryError, setEntryError] = useState<string | null>(null);
  const [insufficientCredits, setInsufficientCredits] = useState<{
    requiredCredits: number;
    availableCredits: number;
  } | null>(null);
  const [preferDefaultModel, setPreferDefaultModel] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [submittedHere, setSubmittedHere] = useState(false);
  const [modelInventory, setModelInventory] = useState<ProviderModelInventoryEntry[] | null>(null);
  const [inventoryStatus, setInventoryStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const joining = useRef(false);
  const tried = useRef(false);
  const cancelling = useRef(false);
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const insufficientDefaultBtnRef = useRef<HTMLButtonElement | null>(null);
  const intentKey = agentEntryIntentKey(agentId, intent);
  const gameId = intent.flow === "join_game" ? intent.gameId : null;
  const seasonId = intent.flow === "daily_free" ? intent.seasonId : null;
  const season = intent.flow === "daily_free" ? intent.season : null;
  const destination = missingLobby ? "/games" : gameId
    ? gameHref(lobby ?? { slug: gameId })
    : intent.flow === "daily_free"
      ? season ? `/seasons?season=${encodeURIComponent(season)}` : "/seasons"
      : "/dashboard/agents";
  const validTarget = intent.flow !== "daily_free" || Boolean(seasonId);
  const reviewState = agent?.receipt?.publication ?? agent?.ownerContent?.reviewState;
  const reviewing = reviewState === "reviewing";
  const held = reviewState === "held";
  const archived = agent?.ownerContent?.availability === "archived";
  const hasArtwork = Boolean(agent && hasEntryReadyAgentArt(agent));
  const accepted = Boolean(agent && (agent.contentRevisionId || !agent.latestContentRevisionId));
  const savedIntent = agent?.ownerContent?.entryIntent;
  const requested = submittedHere || (savedIntent && agentEntryIntentKey(agentId, savedIntent) === intentKey);
  const ready = Boolean(accepted && hasArtwork && validTarget && (!gameId || lobby) && !archived && !reviewing && !held && !cancelled);

  const load = useCallback(async () => {
    const [profile, game] = await Promise.allSettled([
      getAgent(agentId),
      gameId ? readLobby(gameId, agentId) : null,
    ]);
    if (profile.status === "rejected") {
      setLoadError(profile.reason);
      return;
    }
    setAgent(profile.value);
    if (game.status === "rejected") {
      const missing = game.reason instanceof ApiError && game.reason.status === 404;
      setMissingLobby(missing);
      setLoadError(missing ? null : game.reason, "entry_load_failed");
      return;
    }
    setLobby(game.value);
    setMissingLobby(false);
    setLoadError(null);
  }, [agentId, gameId, setLoadError]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (intent.flow !== "daily_free") return;
    let active = true;
    void listSeasons()
      .then((seasons) => {
        if (!active || !Array.isArray(seasons)) return;
        const match = seasons.find(
          (item) =>
            (seasonId && item.id === seasonId) ||
            (season && item.slug === season),
        );
        if (match?.name) setSeasonName(match.name);
      })
      .catch(() => {
        // Fallback formatter strips internal slug hashes cleanly.
      });
    return () => {
      active = false;
    };
  }, [intent.flow, season, seasonId]);

  useEffect(() => {
    if (!reviewing || cancelled) return;
    let active = true;
    let reading = false;
    async function checkReview() {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const profile = await getAgent(agentId);
        if (active) {
          setAgent(profile);
          setLoadError(null);
        }
      } catch (cause) {
        if (active) setLoadError(cause);
      } finally {
        reading = false;
      }
    }
    const timer = window.setInterval(() => void checkReview(), 2500);
    window.addEventListener("focus", checkReview);
    document.addEventListener("visibilitychange", checkReview);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", checkReview);
      document.removeEventListener("visibilitychange", checkReview);
    };
  }, [agentId, cancelled, reviewing, setLoadError]);

  const hasCustomModel = Boolean(
    agent?.modelPreference && agent.modelPreference !== "default",
  );
  const needsPricingCheck = intent.flow === "join_game" && hasCustomModel && !lobby?.alreadySeated;

  useEffect(() => {
    if (!needsPricingCheck) {
      setInventoryStatus("idle");
      return;
    }
    let active = true;
    setInventoryStatus("loading");
    void import("@/lib/api")
      .then((apiModule) =>
        typeof apiModule.getProviderModels === "function"
          ? apiModule.getProviderModels()
          : null,
      )
      .then((res) => {
        if (!active) return;
        if (res && Array.isArray(res.models)) {
          setModelInventory(res.models);
          setInventoryStatus("ready");
        } else {
          setInventoryStatus("error");
        }
      })
      .catch(() => {
        if (active) setInventoryStatus("error");
      });
    return () => {
      active = false;
    };
  }, [needsPricingCheck]);

  const frontierSeatCredits = (() => {
    if (!needsPricingCheck || !lobby || !agent?.modelPreference || agent.modelPreference === "default") {
      return null;
    }
    if (inventoryStatus !== "ready" || !modelInventory) return null;
    const catalogId = agent.modelPreference.catalogId;
    const invEntry = modelInventory.find((m) => m.catalogId === catalogId);
    const tier = invEntry?.pricingTier ?? modelPricingTier(catalogId);
    if (tier !== "frontier") return null;
    const gameKind: "influence" | "werewolf" =
      lobby.gameKind === "werewolf" ? "werewolf" : "influence";
    if (typeof invEntry?.frontierAnchorCredits === "number") {
      return quoteFrontierSeatCredits({
        catalogId,
        gameKind,
        playerCount: lobby.playerCount,
        overrides: {
          [catalogId]: {
            tier: "frontier",
            frontierAnchorCredits: invEntry.frontierAnchorCredits,
          },
        },
      });
    }
    return quoteFrontierSeatCredits({
      catalogId,
      gameKind,
      playerCount: lobby.playerCount,
    });
  })();

  const pricingPending =
    needsPricingCheck && (inventoryStatus === "idle" || inventoryStatus === "loading");
  const requiresFrontierConfirmation =
    needsPricingCheck && frontierSeatCredits !== null && frontierSeatCredits > 0;

  const enter = useCallback(async (options?: { useDefaultModel?: boolean }) => {
    if (!ready || pricingPending || joining.current || cancelling.current || intent.flow === "update") return;
    const useDefaultModel =
      options?.useDefaultModel !== undefined ? options.useDefaultModel : preferDefaultModel;
    if (options?.useDefaultModel === true) {
      setPreferDefaultModel(true);
    } else if (options?.useDefaultModel === false) {
      setPreferDefaultModel(false);
    }
    joining.current = true;
    tried.current = true;
    setActivity(new Date().toISOString());
    setEntryError(null);
    setInsufficientCredits(null);
    try {
      let nextPath = destination;
      try {
        if (intent.flow === "join_game") {
          if (!lobby) throw new Error("Lobby details are unavailable.");
          if (!lobby.alreadySeated) {
            const acceptedMaxFrontierCredits = useDefaultModel
              ? 0
              : hasCustomModel
                ? (frontierSeatCredits ?? 0)
                : undefined;
            if (lobby.gameKind === "werewolf") {
              await joinWerewolfLobby(
                lobby.id,
                agentId,
                acceptedMaxFrontierCredits !== undefined || useDefaultModel
                  ? {
                      ...(acceptedMaxFrontierCredits !== undefined ? { acceptedMaxFrontierCredits } : {}),
                      ...(useDefaultModel ? { useDefaultModel: true } : {}),
                    }
                  : undefined,
              );
            } else {
              await joinGame(lobby.id, {
                agentProfileId: agentId,
                ...(acceptedMaxFrontierCredits !== undefined
                  ? { acceptedMaxFrontierCredits }
                  : {}),
                ...(useDefaultModel ? { useDefaultModel: true } : {}),
              });
            }
          }
        } else {
          await joinFreeQueue(agentId, intent.seasonId);
          window.dispatchEvent(new Event("free-queue:changed"));
        }
      } catch (cause) {
        if (cause instanceof ApiError && (cause.status === 402 || cause.code === "insufficient_credits")) {
          const payload =
            cause.payload && typeof cause.payload === "object"
              ? (cause.payload as Record<string, unknown>)
              : null;
          setInsufficientCredits({
            requiredCredits:
              typeof payload?.requiredCredits === "number"
                ? payload.requiredCredits
                : (frontierSeatCredits ?? 0),
            availableCredits:
              typeof payload?.availableCredits === "number" ? payload.availableCredits : 0,
          });
          return;
        }
        const current = gameId ? await readLobby(gameId, agentId).catch(error => {
          if (error instanceof ApiError && error.status === 404) {
            setLobby(null);
            setMissingLobby(true);
          } else console.warn("[agent entry] Could not refresh the lobby after a join error", error);
          return null;
        }) : null;
        if (current) setLobby(current);
        if (!current?.alreadySeated) {
          setEntryError(entryMessage(cause));
          return;
        }
        nextPath = gameHref(current);
      }

      // A confirmed admission remains successful if continuation cleanup fails.
      try {
        await clearAgentEntryIntent(agentId, intent);
      } catch (cause) {
        console.warn("[agent entry] Could not clear a completed entry", cause);
      }
      router.replace(nextPath);
    } finally {
      joining.current = false;
      setActivity(null);
    }
  }, [agentId, destination, frontierSeatCredits, gameId, hasCustomModel, intent, lobby, preferDefaultModel, pricingPending, ready, router]);

  useEffect(() => {
    if (insufficientCredits) {
      insufficientDefaultBtnRef.current?.focus();
    }
  }, [insufficientCredits]);

  const dismissInsufficientCredits = useCallback(() => {
    setInsufficientCredits(null);
    const restoreFocus = () => primaryActionRef.current?.focus();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(restoreFocus);
    } else {
      queueMicrotask(restoreFocus);
    }
  }, []);

  useEffect(() => {
    // A URL can be opened without an explicit entry action; never auto-join a paid Frontier seat without owner confirmation.
    if (ready && !pricingPending && !requiresFrontierConfirmation && requested && !tried.current) {
      void enter();
    }
  }, [enter, pricingPending, ready, requested, requiresFrontierConfirmation]);

  async function saveArtwork(params: AgentProfileWriteParams) {
    if (!agent) throw new Error("The agent is no longer loaded.");
    const saved = await updateAgent(agentId, {
      ...params,
      ...(intent.flow !== "update" ? { entryIntent: intent } : {}),
      ...(agent.profileRevisionId ? { expectedRevisionId: agent.profileRevisionId } : {}),
    });
    setSubmittedHere(intent.flow !== "update");
    setAgent(saved);
    return saved;
  }

  async function cancelPendingEntry() {
    if (intent.flow === "update" || cancelling.current) return;
    cancelling.current = true;
    setEntryError(null);
    try {
      await clearAgentEntryIntent(agentId, intent);
      setCancelled(true);
    } catch (cause) {
      setEntryError(entryMessage(cause));
    } finally {
      cancelling.current = false;
    }
  }

  const lobbyUnavailable = lobby && !lobby.alreadySeated && (lobby.closed || lobby.full);
  const watching = lobby?.status === "in_progress" || lobby?.status === "completed";
  const activityStage = gameId ? "join_game" : "join_queue";
  const seasonLabel =
    intent.flow === "daily_free"
      ? formatSeasonDisplayName(seasonName, season)
      : null;
  const target = lobby
    ? `${lobby.gameKind === "werewolf" ? "Werewolf" : "Influence"} · ${lobby.name}`
    : seasonLabel
      ? seasonLabel
      : intent.flow === "update"
        ? "Agent artwork"
        : "Seasons";
  const agentPreviewArt =
    agent?.transparentBodyUrl ??
    agent?.fullBodyReferenceUrl ??
    agent?.transparentAvatarUrl ??
    agent?.avatarUrl ??
    null;
  const archetypeLabel = agent?.personaKey
    ? getPersonaLabel(agent.personaKey)
    : null;
  const showArtwork = agent && !hasArtwork && !reviewing && !held && !archived && validTarget && (!gameId || lobby) && !lobbyUnavailable && !cancelled;

  if (showArtwork) {
    return <AgentForm
      key={agentId}
      initial={agent}
      draftScope={`edit:${agentId}`}
      entryArtwork={{ target, destination: gameId ? "lobby" : intent.flow === "daily_free" ? "season" : "agents" }}
      submitLabel={gameId ? "Save image & join" : intent.flow === "update" ? "Save image" : "Save image & enter"}
      onSubmit={saveArtwork}
      onCancel={() => router.replace(destination)}
    />;
  }

  return (
    <section className={`${styles.workspace} ${styles.entryResult}`} aria-labelledby="prepare-agent-title">
      <nav className={styles.entryBack} aria-label="Entry navigation">
        <Link href={destination}>
          ← {missingLobby ? "Back to games" : gameId ? "Back to lobby" : seasonLabel ? `Back to ${seasonLabel}` : "Back to agents"}
        </Link>
      </nav>
      <div className={styles.entryMasthead}>
        <div className={styles.entryCopy}>
          <p className={styles.entryTarget}>{target}</p>
          <h1 id="prepare-agent-title" className={styles.entryHeading}>
            {cancelled ? "Pending entry canceled"
              : activity ? gameId ? `Joining with ${agent?.name ?? "your agent"}` : `Entering ${seasonLabel ?? "Season"}`
                : missingLobby ? "This game is no longer available"
                : lobbyUnavailable ? lobby.closed ? "This game is no longer accepting players" : "The lobby is full"
                  : reviewing ? "Waiting for approval"
                    : held ? "Your agent needs attention"
                      : archived ? "Agent unavailable"
                        : agent ? agent.name : "Getting your agent ready"}
          </h1>
          {agent && (reviewing || held || cancelled || activity || lobbyUnavailable || missingLobby) && (
            <div className={styles.entryAgentMeta}>
              <span className={styles.entryAgentName}>{agent.name}</span>
              {archetypeLabel && (
                <span className={styles.entryAgentArchetype}>{archetypeLabel}</span>
              )}
            </div>
          )}
          <div className={styles.entryStatusPanel}>
            {!agent && !loadError && <p role="status"><AgentOperationActivity stage="entry_check" startedAt={null} /></p>}
            {activity && <p role="status"><AgentOperationActivity stage={activityStage} startedAt={activity} /></p>}
            {loadError && <AgentIssueNotice issue={loadError} onAction={() => void load()} />}
            {entryError && !missingLobby && !lobbyUnavailable && <p role="alert" className={styles.entryAlert}>{entryError}</p>}
            {missingLobby && <>
              <p className={styles.entryDetail}>{agent?.name} is saved and can join another game.</p>
              <Link className={styles.entryAction} href="/games">Browse games</Link>
            </>}
            {lobbyUnavailable && (
              <>
                <p role="status" className={styles.entryDetail}>{agent?.name ?? "Your agent"} is saved. {lobby.closed ? "You can open the game to see its current status." : "All seats are taken."}</p>
                <Link className={styles.entryAction} href={destination}>{watching ? "Watch game" : "View lobby"}</Link>
              </>
            )}
            {!missingLobby && !lobbyUnavailable && reviewing && !cancelled && (
              <>
                <p role="status" className={styles.entryActivityRow}><AgentOperationActivity stage="entry_review" startedAt={null} /></p>
                <p className={styles.entryDetail}>
                  {intent.flow === "update"
                    ? "Your artwork was submitted and is being checked before going live."
                    : gameId
                      ? `Keep this page open and ${agent?.name ?? "your agent"} will join the lobby automatically once approval finishes (if a seat is still open).`
                      : `Keep this page open and ${agent?.name ?? "your agent"} will enter ${seasonLabel ?? "the season"} automatically as soon as approval finishes.`}
                </p>
                {(intent.flow === "update" || requested) && (
                  <div className={styles.entryPanelActions}>
                    {intent.flow === "update" && (
                      <Link className={styles.entryAction} href={destination}>
                        Back to agents
                      </Link>
                    )}
                    {requested && (
                      <button
                        type="button"
                        className={styles.entrySecondaryButton}
                        onClick={() => void cancelPendingEntry()}
                      >
                        Cancel pending entry
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
            {!lobbyUnavailable && held && (
              <>
                <p className={styles.entryDetail}>{agent?.ownerContent?.reviewMessage ?? "Review the submission and make the requested changes to continue."}</p>
                <Link className={styles.entryAction} href={agentEditForEntryHref(agentId, intent)}>Revise agent</Link>
              </>
            )}
            {!validTarget && <p role="alert" className={styles.entryAlert}>Choose a season before entering. <Link href="/seasons">Choose season</Link></p>}
            {cancelled && <p className={styles.entryDetail}>Your agent is still saved and ready whenever you want to enter.</p>}
            {ready && pricingPending && !lobbyUnavailable && (
              <p role="status" className={styles.entryDetail}>
                Checking live model pricing before joining…
              </p>
            )}
            {ready && requiresFrontierConfirmation && !preferDefaultModel && !activity && !lobbyUnavailable && !insufficientCredits && (
              <p role="status" className={styles.entryDetail}>
                Frontier seat: {frontierSeatCredits} cr reserved on join (100% refund if you leave or the game doesn’t finish · 50% early-exit rebate).
              </p>
            )}
            {ready && preferDefaultModel && !activity && !lobbyUnavailable && !insufficientCredits && (
              <p role="status" className={styles.entryDetail}>
                Joining with the room default model for 0 cr.
              </p>
            )}
            {ready && insufficientCredits && !activity && !lobbyUnavailable && (
              <div
                role="alertdialog"
                aria-labelledby="prepare-insufficient-credits-title"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    dismissInsufficientCredits();
                  }
                }}
                className="rounded-xl border border-amber-400/40 bg-amber-950/30 p-4 space-y-3"
              >
                <h2 id="prepare-insufficient-credits-title" className="text-sm font-semibold text-amber-100">
                  Not enough credits for this Frontier model
                </h2>
                <p className="text-xs text-amber-200/90 leading-relaxed">
                  Reserving this Frontier seat requires{" "}
                  <strong className="font-mono">{insufficientCredits.requiredCredits.toLocaleString()} cr</strong>{" "}
                  and you currently have{" "}
                  <strong className="font-mono">{insufficientCredits.availableCredits.toLocaleString()} cr</strong>.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    href="/pricing#packs"
                    className="influence-button-primary rounded-lg px-3.5 py-2 text-xs font-semibold inline-flex items-center"
                  >
                    Buy Credits
                  </Link>
                  <button
                    ref={insufficientDefaultBtnRef}
                    type="button"
                    className="influence-button-secondary rounded-lg px-3.5 py-2 text-xs font-medium"
                    onClick={() => void enter({ useDefaultModel: true })}
                  >
                    Join with room default (0 cr)
                  </button>
                  <button
                    type="button"
                    className="influence-button-quiet rounded-lg px-3 py-2 text-xs"
                    onClick={dismissInsufficientCredits}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {ready && !activity && !pricingPending && !lobbyUnavailable && !insufficientCredits && intent.flow !== "update" && (!requested || entryError || requiresFrontierConfirmation || preferDefaultModel) && (
              <div className={styles.entryPanelActions}>
                <button ref={primaryActionRef} type="button" className={styles.primary} onClick={() => void enter()}>
                  {preferDefaultModel
                    ? entryError
                      ? "Retry with room default (0 cr)"
                      : `Join with room default (0 cr)`
                    : entryError
                      ? "Check entry again"
                      : requiresFrontierConfirmation
                        ? `Reserve ${frontierSeatCredits} cr & join with ${agent?.name}`
                        : gameId
                          ? `Join with ${agent?.name}`
                          : `Enter with ${agent?.name}`}
                </button>
                {preferDefaultModel && requiresFrontierConfirmation && (
                  <button
                    type="button"
                    className={styles.entrySecondaryButton}
                    onClick={() => setPreferDefaultModel(false)}
                  >
                    Use Frontier model instead ({frontierSeatCredits} cr)
                  </button>
                )}
              </div>
            )}
            {ready && intent.flow === "update" && <p className={styles.entryDetail}>Full-body artwork is saved.</p>}
          </div>
        </div>
        <div
          className={styles.entryShowcase}
          data-loading={!agent && !loadError ? "true" : undefined}
          aria-hidden={!agentPreviewArt || undefined}
        >
          {agentPreviewArt ? (
            <OwnedCharacterImage
              src={agentPreviewArt}
              alt={agent?.name ?? "Contestant preview"}
              className={styles.entryShowcaseImg}
            />
          ) : !agent && !loadError ? (
            <div className={styles.entryShowcasePlaceholder} />
          ) : null}
        </div>
      </div>
    </section>
  );
}
