"use client";

import { analyticsTelemetryActive, captureProductEvent, subscribeAnalyticsActivity } from "@/lib/product-analytics";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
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
  onSelect: (agent: SavedAgent, options?: { acceptedMaxFrontierCredits?: number }) => Promise<void> | void;
  excludedIds?: string[];
  gameKind?: "influence" | "werewolf";
  playerCount?: number;
  submitLabel: string;
  pendingLabel: string;
  intent: AgentEntryIntent;
}

export function AgentSelector({ description, createHref, onClose, onSelect, excludedIds = [], gameKind = "influence", playerCount, submitLabel, pendingLabel, intent }: AgentSelectorProps) {
  const router = useRouter();
  const analyticsEnabled = useSyncExternalStore(subscribeAnalyticsActivity, analyticsTelemetryActive, () => false);
  const capturedOpening = useRef<string | null>(null);
  useEffect(() => {
    if (!analyticsEnabled || capturedOpening.current === gameKind) return;
    captureProductEvent("join_opened", { game_kind: gameKind });
    capturedOpening.current = gameKind;
  }, [analyticsEnabled, gameKind]);
  const submitPending = useRef(false);
  const joinStartedAt = useRef<string | null>(null);
  const [agents, setAgents] = useState<SavedAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelInventory, setModelInventory] = useState<ProviderModelInventoryEntry[] | null>(null);
  const availableAgents = agents.filter(agent => !excludedIds.includes(agent.id));
  const selectedAgent = availableAgents.find(agent => agent.id === selectedAgentId)
    ?? (availableAgents.length === 1 ? availableAgents[0] : undefined);

  const hasCustomModelAgent = availableAgents.some(
    (agent) => agent.modelPreference && agent.modelPreference !== "default",
  );
  useEffect(() => {
    if (!hasCustomModelAgent) return;
    let active = true;
    void import("@/lib/api")
      .then((apiModule) =>
        typeof apiModule.getProviderModels === "function"
          ? apiModule.getProviderModels()
          : null,
      )
      .then((res) => {
        if (active && res && Array.isArray(res.models)) {
          setModelInventory(res.models);
        }
      })
      .catch(() => {
        // Non-blocking: static pricing fallback applies if inventory fails to load.
      });
    return () => {
      active = false;
    };
  }, [hasCustomModelAgent]);

  function frontierSeatQuoteForAgent(agent: SavedAgent | undefined): number | null {
    if (!agent?.modelPreference || agent.modelPreference === "default") return null;
    const catalogId = agent.modelPreference.catalogId;
    const invEntry = modelInventory?.find((m) => m.catalogId === catalogId);
    const tier = invEntry?.pricingTier ?? modelPricingTier(catalogId);
    if (tier !== "frontier") return null;
    const effectivePlayers = playerCount ?? (gameKind === "werewolf" ? 8 : 10);
    if (invEntry?.frontierSeatCredits) {
      const anchor = invEntry.frontierSeatCredits.influence10p;
      return quoteFrontierSeatCredits({
        catalogId,
        gameKind,
        playerCount: effectivePlayers,
        overrides: { [catalogId]: { tier: "frontier", frontierAnchorCredits: anchor } },
      });
    }
    return quoteFrontierSeatCredits({
      catalogId,
      gameKind,
      playerCount: effectivePlayers,
    });
  }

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
    if (!submitPending.current) onClose();
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedAgent || submitPending.current) return;
    captureProductEvent("join_agent_selected", { game_kind: gameKind });
    if (!hasEntryReadyAgentArt(selectedAgent)) {
      router.push(agentPreparationHref(selectedAgent.id, intent));
      return;
    }
    submitPending.current = true;
    joinStartedAt.current = new Date().toISOString();
    setSubmitting(true);
    setError(null);
    try {
      await onSelect(
        selectedAgent,
        selectedFrontierCredits !== null
          ? { acceptedMaxFrontierCredits: selectedFrontierCredits }
          : undefined,
      );
    } catch (joinError) {
      setError(joinError instanceof Error ? joinError.message : "Could not select this agent.");
    } finally {
      submitPending.current = false;
      setSubmitting(false);
    }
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
      onChoose={id => { setSelectedAgentId(id); setError(null); }}
      record={record}
      toolbar={<button type="button" disabled={submitting} onClick={() => router.push(createHref)} className="agent-selector-create"><span aria-hidden="true">＋</span> Create new agent <span aria-hidden="true">↗</span></button>}
      empty={fetchError
        ? <div className="agent-selector-message" role="alert"><p>We couldn’t load your agents.</p><p>{fetchError}</p><button type="button" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Try again ↗</button></div>
        : <p className="agent-selector-message" role="status">Opening the agent creator…</p>}
    >
      {error && <p role="alert" className="agent-selector-error">{error}</p>}
      <div className="agent-selector-submit-row">
        <p aria-live="polite">
          {submitting ? <AgentOperationActivity stage="join_game" startedAt={joinStartedAt.current} />
            : selectedAgent && !hasFullBodyAgentArt(selectedAgent) ? "Full-body artwork is required to join."
              : selectedAgent && agentNeedsPortraitCrop(selectedAgent) ? "Confirm this agent’s headshot crop before joining."
                : !selectedAgent ? "Choose an agent to take the next seat."
                  : selectedFrontierCredits !== null && selectedFrontierCredits > 0
                    ? `Frontier seat: up to ${selectedFrontierCredits} cr reserved at game start (50% early-exit rebate, 100% refund if incomplete).`
                    : null}
        </p>
        <button type="submit" className="agent-selector-submit" disabled={loading || !!fetchError || submitting || !selectedAgent}>
          {submitting ? pendingLabel : selectedAgent
            ? hasEntryReadyAgentArt(selectedAgent) ? `Join with ${selectedAgent.name}` : `Prepare ${selectedAgent.name} & join`
            : submitLabel}
          <span aria-hidden="true">↗</span>
        </button>
      </div>
    </AgentPicker>
  );
}
