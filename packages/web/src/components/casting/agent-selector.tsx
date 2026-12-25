"use client";

import { analyticsTelemetryActive, captureProductEvent, subscribeAnalyticsActivity } from "@/lib/product-analytics";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  modelPricingTier,
  quoteFrontierSeatCredits,
} from "@influence/engine/game-model-routing";
import { getAuthToken, listAgents, type ProviderModelInventoryEntry, type SavedAgent } from "@/lib/api";
import { agentNeedsPortraitCrop, agentPreparationHref, hasEntryReadyAgentArt, hasFullBodyAgentArt, type AgentEntryIntent } from "@/lib/agent-entry";
import { AgentOperationActivity } from "@/app/dashboard/agents/agent-operation-activity";
import { AgentPicker } from "./agent-picker";

interface AgentSelectorProps {
  description: string;
  createHref: string;
  onClose: () => void;
  onSelect: (
    agent: SavedAgent,
    options?: { acceptedMaxFrontierCredits?: number; useDefaultModel?: boolean },
  ) => Promise<void> | void;
  excludedIds?: string[];
  gameKind?: "influence" | "werewolf";
  playerCount?: number;
  submitLabel: string;
  pendingLabel: string;
  intent: AgentEntryIntent;
}

export function AgentSelector({ description, createHref, onClose, onSelect, excludedIds = [], gameKind = "influence", playerCount, submitLabel, pendingLabel, intent }: AgentSelectorProps) {
  const router = useRouter();
  const [isOperatorExempt, setIsOperatorExempt] = useState(false);
  const analyticsEnabled = useSyncExternalStore(subscribeAnalyticsActivity, analyticsTelemetryActive, () => false);
  const capturedOpening = useRef<string | null>(null);
  useEffect(() => {
    if (!analyticsEnabled || capturedOpening.current === gameKind) return;
    captureProductEvent("join_opened", { game_kind: gameKind });
    capturedOpening.current = gameKind;
  }, [analyticsEnabled, gameKind]);
  const submitPending = useRef(false);
  const joinStartedAt = useRef<string | null>(null);
  const walletEpochRef = useRef(0);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const insufficientDefaultBtnRef = useRef<HTMLButtonElement | null>(null);
  const [agents, setAgents] = useState<SavedAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelInventory, setModelInventory] = useState<ProviderModelInventoryEntry[] | null>(null);
  const [inventoryStatus, setInventoryStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [walletCredits, setWalletCredits] = useState<number | null>(null);
  const [insufficientCreditsPrompt, setInsufficientCreditsPrompt] = useState<{
    agent: SavedAgent;
    requiredCredits: number;
    availableCredits: number;
  } | null>(null);
  const [preferDefaultModelForAgentId, setPreferDefaultModelForAgentId] = useState<string | null>(null);
  const availableAgents = agents.filter(agent => !excludedIds.includes(agent.id));
  const selectedAgent = availableAgents.find(agent => agent.id === selectedAgentId)
    ?? (availableAgents.length === 1 ? availableAgents[0] : undefined);
  const selectedUsesRoomDefault = Boolean(
    selectedAgent && preferDefaultModelForAgentId === selectedAgent.id,
  );

  const hasCustomModelAgent = availableAgents.some(
    (agent) => agent.modelPreference && agent.modelPreference !== "default",
  );
  const selectedHasCustomModel = Boolean(
    selectedAgent?.modelPreference && selectedAgent.modelPreference !== "default",
  );

  useEffect(() => {
    if (!hasCustomModelAgent) {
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
          setIsOperatorExempt(Boolean(res.entitlements?.privileged));
          setInventoryStatus("ready");
        } else {
          setInventoryStatus("error");
        }
      })
      .catch(() => {
        if (active) setInventoryStatus("error");
      });
    const initialWalletEpoch = ++walletEpochRef.current;
    void import("@/lib/billing-api")
      .then((billingModule) =>
        typeof billingModule.getUserBillingWallet === "function"
          ? billingModule.getUserBillingWallet()
          : null,
      )
      .then((summary) => {
        if (
          active &&
          walletEpochRef.current === initialWalletEpoch &&
          summary &&
          typeof summary.wallet?.totalCredits === "number"
        ) {
          setWalletCredits(summary.wallet.totalCredits);
        }
      })
      .catch(() => {
        // Wallet preflight is best-effort; server enforces balance atomically on join.
      });
    return () => {
      active = false;
    };
  }, [hasCustomModelAgent]);

  useEffect(() => {
    if (insufficientCreditsPrompt) {
      insufficientDefaultBtnRef.current?.focus();
    }
  }, [insufficientCreditsPrompt]);

  function dismissInsufficientPrompt() {
    setInsufficientCreditsPrompt(null);
    const restoreFocus = () => submitButtonRef.current?.focus();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(restoreFocus);
    } else {
      queueMicrotask(restoreFocus);
    }
  }

  function frontierSeatQuoteForAgent(agent: SavedAgent | undefined): number | null {
    if (!agent?.modelPreference || agent.modelPreference === "default") return null;
    if (inventoryStatus !== "ready" || !modelInventory) return null;
    const catalogId = agent.modelPreference.catalogId;
    const invEntry = modelInventory.find((m) => m.catalogId === catalogId);
    const tier = invEntry?.pricingTier ?? modelPricingTier(catalogId);
    if (tier !== "frontier") return null;
    const effectivePlayers = playerCount ?? (gameKind === "werewolf" ? 8 : 10);
    if (typeof invEntry?.frontierAnchorCredits === "number") {
      return quoteFrontierSeatCredits({
        catalogId,
        gameKind,
        playerCount: effectivePlayers,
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
      playerCount: effectivePlayers,
    });
  }

  const checkingPricing =
    selectedHasCustomModel && (inventoryStatus === "idle" || inventoryStatus === "loading");
  const selectedFrontierCredits = frontierSeatQuoteForAgent(selectedAgent);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setFetchError(null);
      try {
        if (!getAuthToken()) {
          router.push(createHref);
          return;
        }
        const next = await listAgents();
        if (!active) return;
        if (next.length === 0) {
          router.push(createHref);
          return;
        }
        setAgents(next);
      } catch (loadError) {
        if (active) setFetchError(loadError instanceof Error ? loadError.message : "Your agents could not be loaded.");
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [createHref, loadAttempt, router]);

  function close() {
    if (submitPending.current) return;
    if (insufficientCreditsPrompt) {
      dismissInsufficientPrompt();
      return;
    }
    onClose();
  }

  async function executeJoin(
    agent: SavedAgent,
    options?: { acceptedMaxFrontierCredits?: number; useDefaultModel?: boolean },
  ) {
    if (submitPending.current) return;
    submitPending.current = true;
    joinStartedAt.current = new Date().toISOString();
    setSubmitting(true);
    setError(null);
    setInsufficientCreditsPrompt(null);
    try {
      await onSelect(agent, options);
    } catch (joinError) {
      const apiErr =
        joinError && typeof joinError === "object"
          ? (joinError as { status?: unknown; code?: unknown; payload?: unknown })
          : null;
      if (apiErr && (apiErr.status === 402 || apiErr.code === "insufficient_credits")) {
        const payload =
          apiErr.payload && typeof apiErr.payload === "object"
            ? (apiErr.payload as Record<string, unknown>)
            : null;
        const requiredCredits =
          typeof payload?.requiredCredits === "number"
            ? payload.requiredCredits
            : (selectedFrontierCredits ?? 0);
        const availableCredits =
          typeof payload?.availableCredits === "number"
            ? payload.availableCredits
            : (walletCredits ?? 0);
        // Bump epoch so any slower initial wallet fetch cannot overwrite this authoritative 402 balance.
        walletEpochRef.current += 1;
        setWalletCredits(availableCredits);
        setInsufficientCreditsPrompt({
          agent,
          requiredCredits,
          availableCredits,
        });
      } else {
        setError(joinError instanceof Error ? joinError.message : "Could not select this agent.");
      }
    } finally {
      submitPending.current = false;
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedAgent || submitPending.current || checkingPricing) return;
    captureProductEvent("join_agent_selected", { game_kind: gameKind });
    if (!hasEntryReadyAgentArt(selectedAgent)) {
      router.push(agentPreparationHref(selectedAgent.id, intent));
      return;
    }
    if (selectedUsesRoomDefault) {
      await executeJoin(selectedAgent, {
        acceptedMaxFrontierCredits: 0,
        useDefaultModel: true,
      });
      return;
    }
    if (
      !isOperatorExempt &&
      selectedFrontierCredits !== null &&
      selectedFrontierCredits > 0 &&
      walletCredits !== null &&
      walletCredits < selectedFrontierCredits
    ) {
      // Re-fetch live wallet balance before blocking so a top-up or refund in another tab
      // immediately unblocks retries without requiring a remount (F-005). If the refresh
      // fails, proceed to the authoritative server join endpoint.
      submitPending.current = true;
      setSubmitting(true);
      const refreshEpoch = ++walletEpochRef.current;
      let freshBalance: number | null = null;
      try {
        const billingModule = await import("@/lib/billing-api");
        if (typeof billingModule.getUserBillingWallet === "function") {
          const summary = await billingModule.getUserBillingWallet();
          if (summary && typeof summary.wallet?.totalCredits === "number") {
            freshBalance = summary.wallet.totalCredits;
            if (walletEpochRef.current === refreshEpoch) {
              setWalletCredits(freshBalance);
            }
          }
        }
      } catch {
        freshBalance = null;
      } finally {
        submitPending.current = false;
        setSubmitting(false);
      }
      if (freshBalance !== null && freshBalance < selectedFrontierCredits) {
        setError(null);
        setInsufficientCreditsPrompt({
          agent: selectedAgent,
          requiredCredits: selectedFrontierCredits,
          availableCredits: freshBalance,
        });
        return;
      }
    }
    const acceptedMaxFrontierCredits = selectedHasCustomModel
      ? (selectedFrontierCredits ?? 0)
      : undefined;
    await executeJoin(
      selectedAgent,
      acceptedMaxFrontierCredits !== undefined
        ? { acceptedMaxFrontierCredits }
        : undefined,
    );
  }

  function record(agent: SavedAgent) {
    if (excludedIds.includes(agent.id)) return "Already in your cast";
    if (!hasFullBodyAgentArt(agent)) return "Full-body image needed";
    if (agentNeedsPortraitCrop(agent)) return "Headshot crop needed";
    if (gameKind === "werewolf") return agent.werewolfStrategyStyle?.trim() ? "Werewolf strategy ready" : "Werewolf archetype strategy";
    if (!agent.gamesPlayed) return "First appearance";
    return `${agent.gamesWon} ${agent.gamesWon === 1 ? "win" : "wins"} / ${agent.gamesPlayed} ${agent.gamesPlayed === 1 ? "game" : "games"}`;
  }

  return (
    <AgentPicker
      agents={agents}
      title={<>Who will you <em>send in?</em></>}
      description={description}
      onClose={close}
      onSubmit={handleSubmit}
      loading={loading}
      disabled={submitting}
      selectedIds={selectedAgent ? [selectedAgent.id] : []}
      excludedIds={excludedIds}
      onChoose={id => {
        setSelectedAgentId(id);
        setError(null);
        setInsufficientCreditsPrompt(null);
        if (preferDefaultModelForAgentId && preferDefaultModelForAgentId !== id) {
          setPreferDefaultModelForAgentId(null);
        }
      }}
      record={record}
      toolbar={<button type="button" disabled={submitting} onClick={() => router.push(createHref)} className="agent-selector-create"><span aria-hidden="true">＋</span> Create new agent <span aria-hidden="true">↗</span></button>}
      empty={fetchError
        ? <div className="agent-selector-message" role="alert"><p>We couldn’t load your agents.</p><p>{fetchError}</p><button type="button" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Try again ↗</button></div>
        : <p className="agent-selector-message" role="status">Opening the agent creator…</p>}
    >
      {error && <p role="alert" className="agent-selector-error">{error}</p>}
      {insufficientCreditsPrompt && (
        <div
          role="alertdialog"
          aria-labelledby="insufficient-credits-title"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !submitting) {
              e.preventDefault();
              e.stopPropagation();
              dismissInsufficientPrompt();
            }
          }}
          className="mb-4 rounded-xl border border-amber-400/40 bg-amber-950/30 p-4 space-y-3 text-left"
        >
          <div className="space-y-1">
            <h3 id="insufficient-credits-title" className="text-sm font-semibold text-amber-100">
              Not enough credits for this Frontier model
            </h3>
            <p className="text-xs text-amber-200/90 leading-relaxed">
              Joining with <strong>{insufficientCreditsPrompt.agent.name}</strong>’s Frontier model reserves{" "}
              <strong className="font-mono">{insufficientCreditsPrompt.requiredCredits.toLocaleString()} cr</strong>{" "}
              now, and you currently have{" "}
              <strong className="font-mono">{insufficientCreditsPrompt.availableCredits.toLocaleString()} cr</strong>.
              You can top up credits or join right now using the room default model for 0 cr.
            </p>
          </div>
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
              disabled={submitting}
              onClick={() => {
                setPreferDefaultModelForAgentId(insufficientCreditsPrompt.agent.id);
                void executeJoin(insufficientCreditsPrompt.agent, {
                  acceptedMaxFrontierCredits: 0,
                  useDefaultModel: true,
                });
              }}
              className="influence-button-secondary rounded-lg px-3.5 py-2 text-xs font-medium disabled:opacity-50"
            >
              Join with room default (0 cr)
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={dismissInsufficientPrompt}
              className="influence-button-quiet rounded-lg px-3 py-2 text-xs"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <div className="agent-selector-submit-row">
        <p aria-live="polite">
          {submitting ? <AgentOperationActivity stage="join_game" startedAt={joinStartedAt.current} />
            : selectedAgent && !hasFullBodyAgentArt(selectedAgent) ? "Full-body artwork is required to join."
              : selectedAgent && agentNeedsPortraitCrop(selectedAgent) ? "Confirm this agent’s headshot crop before joining."
                : !selectedAgent ? "Choose an agent to take the next seat."
                  : checkingPricing ? "Checking live model pricing…"
                    : selectedUsesRoomDefault
                      ? "Joining with the room default model for 0 cr."
                      : selectedHasCustomModel && inventoryStatus === "error"
                        ? "Live model pricing unavailable — joining will use the room default if a paid model is required."
                        : selectedFrontierCredits !== null && selectedFrontierCredits > 0
                          ? !isOperatorExempt && walletCredits !== null && walletCredits < selectedFrontierCredits
                            ? `Frontier seat requires ${selectedFrontierCredits} cr (you have ${walletCredits} cr).`
                            : `Frontier seat: ${selectedFrontierCredits} cr reserved on join (100% refund if you leave or the game doesn’t finish · 50% early-exit rebate).`
                          : null}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {selectedUsesRoomDefault && selectedFrontierCredits !== null && selectedFrontierCredits > 0 && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => setPreferDefaultModelForAgentId(null)}
              className="influence-button-quiet rounded-lg px-3 py-2 text-xs"
            >
              Use Frontier ({selectedFrontierCredits} cr)
            </button>
          )}
          <button ref={submitButtonRef} type="submit" className="agent-selector-submit" disabled={loading || !!fetchError || submitting || !selectedAgent || checkingPricing}>
            {submitting ? pendingLabel : checkingPricing ? "Checking pricing…" : selectedAgent
              ? hasEntryReadyAgentArt(selectedAgent)
                ? selectedUsesRoomDefault
                  ? `Join with room default (0 cr)`
                  : `Join with ${selectedAgent.name}`
                : `Prepare ${selectedAgent.name} & join`
              : submitLabel}
            <span aria-hidden="true">↗</span>
          </button>
        </div>
      </div>
    </AgentPicker>
  );
}
