"use client";

import Image from "next/image";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useAgentAvatarUrl } from "@/components/agent-avatar";
import { AgentModelLabel, agentModelLabel } from "@/components/agent-model-label";
import type { SavedAgent } from "@/lib/api";
import { agentNeedsPortraitCrop } from "@/lib/agent-entry";
import { getPersonaLabel } from "@/lib/personas";
import "./agent-selector.css";

export interface PickerAgent {
  id: string;
  name: string;
  personaKey: string | null;
  avatarUrl: string | null;
  transparentAvatarUrl?: string | null;
  modelPreference?: SavedAgent["modelPreference"];
  source?: "saved" | "house";
}

function pickerPersonaLabel(personaKey: string | null | undefined): string {
  if (!personaKey) return "Agent";
  if (personaKey === "broker") return "Broker";
  return getPersonaLabel(personaKey);
}

interface PickerProps<TAgent extends PickerAgent = SavedAgent> {
  agents: TAgent[];
  title: ReactNode;
  description: string;
  selectedIds: string[];
  onChoose: (id: string) => void;
  onClose: () => void;
  children: ReactNode;
  empty: ReactNode;
  toolbar?: ReactNode;
  countNoun?: { singular: string; plural: string };
  multiple?: boolean;
  loading?: boolean;
  disabled?: boolean;
  excludedIds?: string[];
  record?: (agent: TAgent) => string;
  onSubmit?: (event: FormEvent) => void;
}

/** One searchable portrait grid. Callers own eligibility, submission and any side effects. */
export function AgentPicker<TAgent extends PickerAgent = SavedAgent>({
  agents, title, description, selectedIds, onChoose, onClose, children, empty, toolbar,
  countNoun = { singular: "saved agent", plural: "saved agents" },
  multiple = false, loading = false, disabled = false, excludedIds = [], record, onSubmit,
}: PickerProps<TAgent>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const resolveAgentAvatarUrl = useAgentAvatarUrl();
  const [search, setSearch] = useState("");
  const query = search.trim().toLocaleLowerCase();
  const visibleAgents = query ? agents.filter(agent =>
    `${agent.name} ${agent.source === "house" ? "house baseline" : ""} ${pickerPersonaLabel(agent.personaKey)} ${agentModelLabel(agent.modelPreference) ?? ""}`.toLocaleLowerCase().includes(query)
  ) : agents;
  const full = multiple && !selectedIds.includes("");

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

  const Container = onSubmit ? "form" : "div";
  return (
    <dialog ref={dialogRef} className="agent-selector" aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <Container className="agent-selector-form" data-multiple={multiple} onSubmit={onSubmit}>
        <header className="agent-selector-header">
          <div>
            <p className="agent-selector-eyebrow">Your cast of characters</p>
            <h2 id={titleId} className="agent-selector-title">{title}</h2>
            <p id={descriptionId} className="agent-selector-description">{description}</p>
          </div>
          <button type="button" onClick={onClose} disabled={disabled} className="agent-selector-close" aria-label="Close agent selector">×</button>
        </header>

        <div className="agent-selector-toolbar">
          {toolbar}
          {agents.length > 0 && <div className="agent-selector-search">
            <input ref={searchRef} type="search" aria-label="Search your agents" placeholder="Search by name, role or model…" value={search}
              disabled={disabled} onInput={event => setSearch(event.currentTarget.value)}
              onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
            {search && <button type="button" aria-label="Clear search" disabled={disabled} onClick={() => {
              setSearch("");
              searchRef.current?.focus();
            }}>×</button>}
          </div>}
        </div>

        <div className="agent-selector-body" aria-busy={loading}>
          {loading ? <div className="agent-selector-loading" role="status">Loading your agents…<div aria-hidden="true">{Array.from({ length: 4 }, (_, i) => <span key={i} />)}</div></div>
            : agents.length === 0 ? empty
            : <fieldset disabled={disabled}>
              <legend className="agent-selector-count">
                {query ? `${visibleAgents.length} of ${agents.length}` : agents.length} {agents.length === 1 ? countNoun.singular : countNoun.plural}
                {!multiple && <span>Choose one for this game</span>}
              </legend>
              {visibleAgents.length === 0
                ? <p role="status" className="agent-selector-message">No agents match “{search}”.</p>
                : <div className="agent-selector-grid">
                  {visibleAgents.map(agent => {
                    const seat = selectedIds.indexOf(agent.id);
                    const selected = seat >= 0;
                    const roleLabel = pickerPersonaLabel(agent.personaKey);
                    return (
                      <label key={agent.id} className="agent-selector-card" data-selected={selected}>
                        <input type={multiple ? "checkbox" : "radio"} name={multiple ? undefined : "agent"} value={agent.id}
                          checked={selected} aria-label={agent.name} disabled={excludedIds.includes(agent.id) || (full && !selected)}
                          onChange={() => onChoose(agent.id)} />
                        <span className="agent-selector-portrait" data-uncropped={agentNeedsPortraitCrop(agent) || undefined}>
                          <Image src={resolveAgentAvatarUrl(agent.transparentAvatarUrl ?? agent.avatarUrl, agent.personaKey ?? "", agent.name, agent.personaKey)} alt="" fill sizes="(max-width: 639px) 42vw, 190px" unoptimized />
                          <span className="agent-selector-check" aria-hidden="true">{selected ? multiple ? seat + 1 : "✓" : "＋"}</span>
                        </span>
                        <span className="agent-selector-card-copy">
                          <span className="agent-selector-role">{agent.source === "house" ? `House · ${roleLabel}` : roleLabel}</span>
                          <strong>{agent.name}</strong>
                          {agent.source === "house"
                            ? <span className="block text-xs text-text-secondary">House baseline · uses default model</span>
                            : <AgentModelLabel preference={agent.modelPreference} className="text-xs text-text-secondary break-all" />}
                          {record && <span className="agent-selector-record">{record(agent)}</span>}
                        </span>
                      </label>
                    );
                  })}
                </div>}
            </fieldset>}
        </div>
        <footer className="agent-selector-footer">{children}</footer>
      </Container>
    </dialog>
  );
}

interface CastPickerProps {
  agents: SavedAgent[];
  houseAgents?: PickerAgent[];
  selectedIds: string[];
  onClose: () => void;
  onApply: (ids: string[]) => void;
}

export function CastPicker({ agents, houseAgents = [], selectedIds, onClose, onApply }: CastPickerProps) {
  const [draft, setDraft] = useState(selectedIds);
  const [filter, setFilter] = useState<"all" | "saved" | "house">("all");
  const allAgents: PickerAgent[] = [
    ...agents.map(agent => ({ ...agent, source: "saved" as const })),
    ...houseAgents.map(agent => ({ ...agent, source: "house" as const })),
  ];
  const visiblePool = filter === "saved"
    ? allAgents.filter(agent => agent.source === "saved")
    : filter === "house"
      ? allAgents.filter(agent => agent.source === "house")
      : allAgents;
  const names = new Map(allAgents.map(agent => [agent.id, agent.name]));
  const seats = draft.map((id, index) => names.has(id) && draft.indexOf(id) === index ? id : "");
  const count = seats.filter(Boolean).length;
  const full = count > 0 && count === seats.length;

  function toggle(id: string) {
    const current = seats.indexOf(id);
    const target = current < 0 ? seats.indexOf("") : current;
    setDraft(seats.map((value, index) => index === target ? current < 0 ? id : "" : value));
  }

  function fillWithHouse() {
    const used = new Set(seats.filter(Boolean));
    const available = houseAgents.filter(agent => !used.has(agent.id));
    let nextIndex = 0;
    setDraft(seats.map(value => {
      if (value) return value;
      const pick = available[nextIndex++];
      return pick ? pick.id : "";
    }));
  }

  const hasHouse = houseAgents.length > 0;
  return (
    <AgentPicker<PickerAgent>
      multiple
      agents={visiblePool}
      title={<>Choose your <em>cast</em></>}
      description={hasHouse
        ? "Select your agents or baseline House characters in seat order. Assign or override each seat's model after applying."
        : "Select agents in seat order. Remove one to open their seat for another agent."}
      countNoun={filter === "house"
        ? { singular: "House baseline character", plural: "House baseline characters" }
        : filter === "saved"
          ? { singular: "saved agent", plural: "saved agents" }
          : hasHouse
            ? { singular: "character", plural: "characters" }
            : { singular: "saved agent", plural: "saved agents" }}
      toolbar={hasHouse ? (
        <div className="agent-selector-filters" role="group" aria-label="Filter cast source">
          <button type="button" className="agent-selector-filter" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            All ({allAgents.length})
          </button>
          <button type="button" className="agent-selector-filter" aria-pressed={filter === "saved"} onClick={() => setFilter("saved")}>
            Your agents ({agents.length})
          </button>
          <button type="button" className="agent-selector-filter" aria-pressed={filter === "house"} onClick={() => setFilter("house")}>
            House baseline ({houseAgents.length})
          </button>
        </div>
      ) : undefined}
      onClose={onClose}
      selectedIds={seats}
      onChoose={toggle}
      empty={<p className="agent-selector-message" role="status">
        {filter === "saved" ? "You have no saved agents yet. Switch to House baseline or All to seat House characters." : "No agents available."}
      </p>}
    >
      <ol className="agent-selector-seats" aria-label="Cast in seat order">
        {seats.map((id, index) => <li key={index}>
          {id ? <button type="button" onClick={() => toggle(id)} aria-label={`Remove ${names.get(id)} from seat ${index + 1}`}>
            {index + 1} <span>{names.get(id)}</span> ×
          </button> : <span>Seat {index + 1}</span>}
        </li>)}
      </ol>
      <div className="agent-selector-submit-row">
        <p aria-live="polite">{count} of {seats.length} selected</p>
        {hasHouse && !full && (
          <button type="button" className="agent-selector-fill" onClick={fillWithHouse}>
            Fill with House
          </button>
        )}
        <button type="button" className="agent-selector-clear" disabled={!count} onClick={() => setDraft(seats.map(() => ""))}>Clear cast</button>
        <button type="button" className="agent-selector-submit" disabled={!full} onClick={() => onApply(seats)}>Apply cast</button>
      </div>
    </AgentPicker>
  );
}
