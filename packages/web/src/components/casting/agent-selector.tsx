"use client";

import { analyticsTelemetryActive, captureProductEvent, subscribeAnalyticsActivity } from "@/lib/product-analytics";
import Image from "next/image";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { getAuthToken, listAgents, type SavedAgent } from "@/lib/api";
import { useAgentAvatarUrl } from "@/components/agent-avatar";
import { getPersonaLabel } from "@/lib/personas";
import { AgentModelLabel, agentModelLabel } from "@/components/agent-model-label";
import { agentPreparationHref, hasFullBodyAgentArt, type AgentEntryIntent } from "@/lib/agent-entry";
import { AgentOperationActivity } from "@/app/dashboard/agents/agent-operation-activity";
import "./agent-selector.css";

interface AgentSelectorProps {
  description: string;
  createHref: string;
  onClose: () => void;
  onSelect: (agent: SavedAgent) => Promise<void> | void;
  excludedIds?: string[];
  gameKind?: "influence" | "werewolf";
  submitLabel: string;
  pendingLabel: string;
  intent: AgentEntryIntent;
}

export function AgentSelector({ description, createHref, onClose, onSelect, excludedIds = [], gameKind = "influence", submitLabel, pendingLabel, intent }: AgentSelectorProps) {
  const router = useRouter();
  const resolveAgentAvatarUrl = useAgentAvatarUrl();
  const analyticsEnabled = useSyncExternalStore(subscribeAnalyticsActivity, analyticsTelemetryActive, () => false);
  const capturedOpening = useRef<string | null>(null);
  useEffect(() => {
    if (!analyticsEnabled || capturedOpening.current === gameKind) return;
    captureProductEvent("join_opened", { game_kind: gameKind });
    capturedOpening.current = gameKind;
  }, [analyticsEnabled, gameKind]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const submitPending = useRef(false);
  const joinStartedAt = useRef<string | null>(null);
  const [agents, setAgents] = useState<SavedAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [search, setSearch] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const availableAgents = agents.filter(agent => !excludedIds.includes(agent.id));
  const selectedAgent = availableAgents.find(agent => agent.id === selectedAgentId)
    ?? (availableAgents.length === 1 ? availableAgents[0] : undefined);
  const query = search.trim().toLocaleLowerCase();
  const visibleAgents = agents.filter(agent => `${agent.name} ${getPersonaLabel(agent.personaKey)} ${agentModelLabel(agent.modelPreference) ?? ""}`.toLocaleLowerCase().includes(query));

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

  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    dialog?.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      dialog?.close();
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  function close() {
    if (!submitPending.current) onClose();
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedAgent || submitPending.current) return;
    captureProductEvent("join_agent_selected", { game_kind: gameKind });
    if (!hasFullBodyAgentArt(selectedAgent)) {
      router.push(agentPreparationHref(selectedAgent.id, intent));
      return;
    }
    submitPending.current = true;
    joinStartedAt.current = new Date().toISOString();
    setSubmitting(true);
    setError(null);
    try {
      await onSelect(selectedAgent);
    } catch (joinError) {
      setError(joinError instanceof Error ? joinError.message : "Could not select this agent.");
    } finally {
      submitPending.current = false;
      setSubmitting(false);
    }
  }

  return (
    <dialog ref={dialogRef} className="agent-selector" aria-labelledby="join-game-title" aria-describedby="join-game-description"
      onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <form onSubmit={handleSubmit} className="agent-selector-form">
        <header className="agent-selector-header">
          <div>
            <p className="agent-selector-eyebrow">Your cast of characters</p>
            <h2 id="join-game-title" className="agent-selector-title">Who will you <em>send in?</em></h2>
            <p id="join-game-description" className="agent-selector-description">{description}</p>
          </div>
          <button type="button" onClick={close} disabled={submitting} className="agent-selector-close" aria-label="Close agent selector">×</button>
        </header>

        <div className="agent-selector-toolbar">
          <button type="button" disabled={submitting} onClick={() => router.push(createHref)} className="agent-selector-create"><span aria-hidden="true">＋</span> Create new agent <span aria-hidden="true">↗</span></button>
          {agents.length > 0 && <label className="agent-selector-search"><span className="sr-only">Search your agents</span><input type="search" placeholder="Search name or role…" value={search} disabled={submitting} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} /></label>}
        </div>

        <div className="agent-selector-body" aria-busy={loading}>
          {loading ? <div className="agent-selector-loading" role="status">Loading your agents…<div aria-hidden="true">{Array.from({ length: 4 }, (_, i) => <span key={i} />)}</div></div>
            : fetchError ? <div className="agent-selector-message" role="alert"><p>We couldn’t load your agents.</p><p>{fetchError}</p><button type="button" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Try again ↗</button></div>
              : agents.length === 0 ? <p className="agent-selector-message" role="status">Opening the agent creator…</p>
                : <fieldset disabled={submitting}>
                  <legend className="agent-selector-count">{query ? `${visibleAgents.length} of ${agents.length}` : agents.length} {agents.length === 1 ? "saved agent" : "saved agents"} <span>Choose one for this game</span></legend>
                  {visibleAgents.length === 0 ? <div className="agent-selector-message"><p>No agents match “{search}”.</p><button type="button" onClick={() => setSearch("")}>Clear search ↗</button></div>
                    : <div className="agent-selector-grid">
                      {visibleAgents.map(agent => <label key={agent.id} className="agent-selector-card" data-selected={selectedAgent?.id === agent.id}>
                        <input type="radio" name="agent" value={agent.id} checked={selectedAgent?.id === agent.id} aria-label={agent.name} disabled={excludedIds.includes(agent.id)} onChange={() => { setSelectedAgentId(agent.id); setError(null); }} />
                        <span className="agent-selector-portrait"><Image src={resolveAgentAvatarUrl(agent.avatarUrl, agent.personaKey ?? "", agent.name, agent.personaKey)} alt="" fill sizes="(max-width: 639px) 42vw, 190px" unoptimized /><span className="agent-selector-check" aria-hidden="true">{selectedAgentId === agent.id ? "✓" : "＋"}</span></span>
                        <span className="agent-selector-card-copy"><span className="agent-selector-role">{getPersonaLabel(agent.personaKey)}</span><strong>{agent.name}</strong><AgentModelLabel preference={agent.modelPreference} className="text-xs text-text-secondary break-all" /><span className="agent-selector-record">{excludedIds.includes(agent.id) ? "Already in your cast" : !hasFullBodyAgentArt(agent) ? "Full-body image needed" : gameKind === "werewolf" ? (agent.werewolfStrategyStyle?.trim() ? "Werewolf strategy ready" : "Werewolf archetype strategy") : agent.gamesPlayed ? `${agent.gamesWon} ${agent.gamesWon === 1 ? "win" : "wins"} / ${agent.gamesPlayed} ${agent.gamesPlayed === 1 ? "game" : "games"}` : "First appearance"}</span></span>
                      </label>)}
                    </div>}
                </fieldset>}
        </div>

        <footer className="agent-selector-footer">
          {error && <p role="alert" className="agent-selector-error">{error}</p>}
          <div className="agent-selector-submit-row">
            <p aria-live="polite">
              {submitting ? <AgentOperationActivity stage="join_game" startedAt={joinStartedAt.current} />
                : selectedAgent && !hasFullBodyAgentArt(selectedAgent) ? "Full-body artwork is required to join."
                  : !selectedAgent ? "Choose an agent to take the next seat." : null}
            </p>
            <button type="submit" className="agent-selector-submit" disabled={loading || !!fetchError || submitting || !selectedAgent}>
              {submitting ? pendingLabel : selectedAgent
                ? hasFullBodyAgentArt(selectedAgent) ? `Join with ${selectedAgent.name}` : `Prepare ${selectedAgent.name} & join`
                : submitLabel}
              <span aria-hidden="true">↗</span>
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
