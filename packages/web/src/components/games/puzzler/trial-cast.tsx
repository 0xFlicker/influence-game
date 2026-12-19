"use client";

import { useState } from "react";
import { housePortraitUrl } from "@influence/engine/house-character-art";
import { HOUSE_CAST } from "@influence/engine/house-personas";
import { AgentAvatar } from "@/components/agent-avatar";
import { CastPicker, type PickerAgent } from "@/components/casting/agent-picker";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import { resolveApiUrl, type ProviderModelInventoryEntry, type SavedAgent } from "@/lib/api";
import type { HouseCastPersona, PuzzlerCreateInput } from "@/lib/puzzler-api";

export const HOUSE_SEAT_PREFIX = "house:";

export function houseSeatId(persona: HouseCastPersona): string {
  return `${HOUSE_SEAT_PREFIX}${persona}`;
}

export function parseHouseSeatId(id: string): HouseCastPersona | null {
  if (!id.startsWith(HOUSE_SEAT_PREFIX)) return null;
  const persona = id.slice(HOUSE_SEAT_PREFIX.length);
  const member = HOUSE_CAST.find(candidate => candidate.personality === persona);
  return member ? member.personality : null;
}

export const HOUSE_CAST_AGENTS: PickerAgent[] = HOUSE_CAST.map(member => ({
  id: houseSeatId(member.personality),
  name: member.name,
  personaKey: member.personality,
  avatarUrl: housePortraitUrl(member.name, member.personality),
  modelPreference: "default",
  source: "house",
}));

export interface CastSelection {
  seats: { agentId: string; override?: string }[];
  defaultModel?: string;
  usePreferences: boolean;
}

interface CastOptions {
  agents: SavedAgent[];
  models: ProviderModelInventoryEntry[];
  houseDefault?: string;
  selection: CastSelection;
}

// Keep the operator's choices separate from the resolved models. A change to the
// match default should only move the seats that actually follow it.
function resolveSeat({ agents, models, houseDefault, selection }: CastOptions, { agentId, override }: CastSelection["seats"][number]) {
  const savedAgent = agents.find(item => item.id === agentId);
  const agent: PickerAgent | undefined = savedAgent
    ? { ...savedAgent, source: "saved" }
    : HOUSE_CAST_AGENTS.find(item => item.id === agentId);
  const preference = agent?.source === "house" ? "default" : agent?.modelPreference;
  const preferredId = selection.usePreferences && preference && preference !== "default" ? preference.catalogId : undefined;
  const preferred = models.find(item => item.catalogId === preferredId);
  const matchDefault = models.find(item => item.catalogId === (selection.defaultModel ?? houseDefault));
  if (override) {
    const model = override === "default" ? matchDefault : models.find(item => item.catalogId === override);
    return { agent, preferred, model, source: override === "default" ? "Match default" : "Override" };
  }
  if (preferred) return { agent, preferred, model: preferred, source: "Agent preference" };
  return { agent, preferred, model: matchDefault, source: preferredId ? "Preference unavailable · using default" : "Match default" };
}

export function resolveTrialCast(options: CastOptions): PuzzlerCreateInput["seats"] {
  const { seats } = options.selection;
  if (seats.some(seat => !seat.agentId) || new Set(seats.map(seat => seat.agentId)).size !== seats.length) {
    throw new Error(`Choose ${seats.length} distinct agents.`);
  }
  return seats.map(seat => {
    const { agent, model } = resolveSeat(options, seat);
    if (!agent) throw new Error("A selected agent is no longer available. Edit the cast to replace them.");
    if (!model) throw new Error(seat.override && seat.override !== "default"
      ? `Choose an available model for ${agent.name} or reset their override.`
      : "Choose a default model for agents without an available preference.");
    const housePersona = parseHouseSeatId(agent.id);
    if (housePersona) return { housePersona, model: model.catalogId };
    return { agentProfileId: agent.id, model: model.catalogId };
  });
}

export function TrialCast({ onChange, disabled, ...options }: CastOptions & {
  onChange: (selection: CastSelection) => void;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const { agents, models, houseDefault, selection } = options;
  const { seats, usePreferences } = selection;
  const filled = seats.some(seat => seat.agentId);
  const hasOpenSeats = seats.some(seat => !seat.agentId);
  const defaultModel = models.find(model => model.catalogId === (selection.defaultModel ?? houseDefault));
  const choices = models.map(model => ({
    value: model.catalogId, label: model.displayName,
    detail: model.metadata?.rateCard ? modelRateLabel(model.metadata.rateCard) : undefined,
  }));

  function setOverride(index: number, override?: string) {
    onChange({ ...selection, seats: seats.map((seat, i) => i === index ? { ...seat, override } : seat) });
  }

  function fillOpenSeatsWithHouse() {
    const used = new Set(seats.map(seat => seat.agentId).filter(Boolean));
    const available = HOUSE_CAST_AGENTS.filter(agent => !used.has(agent.id));
    let nextIndex = 0;
    onChange({
      ...selection,
      seats: seats.map(seat => {
        if (seat.agentId) return seat;
        const pick = available[nextIndex++];
        return pick ? { agentId: pick.id } : seat;
      }),
    });
  }

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h3 className="font-medium">Cast <span className="ml-2 text-sm font-normal text-white/65">{seats.length} agents</span></h3>
      <div className="flex flex-wrap items-center gap-2">
        {hasOpenSeats && (
          <button type="button" className="influence-button-secondary rounded-md px-3.5 py-2.5 text-sm" disabled={disabled} onClick={fillOpenSeatsWithHouse}>
            Fill with House
          </button>
        )}
        <button type="button" className="influence-button-secondary rounded-md px-4 py-2.5 text-sm" disabled={disabled} onClick={() => setEditing(true)}>
          {filled ? "Edit cast" : "Choose agents"}
        </button>
      </div>
    </div>
    {editing && <CastPicker agents={agents} houseAgents={HOUSE_CAST_AGENTS} selectedIds={seats.map(seat => seat.agentId)} onClose={() => setEditing(false)}
      onApply={ids => {
        if (ids.some((id, i) => id !== seats[i]?.agentId)) {
          onChange({ ...selection, seats: ids.map(agentId => seats.find(seat => seat.agentId === agentId) ?? { agentId }) });
        }
        setEditing(false);
      }} />}
    <div className="grid items-center gap-4 md:grid-cols-2 md:gap-8">
      <div className="min-w-0">
        <ModelCombobox label="Default model" options={choices} value={defaultModel?.catalogId ?? ""} disabled={disabled}
          onChange={defaultModel => onChange({ ...selection, defaultModel })} />
        <p className="mt-1.5 text-xs text-white/65">{defaultModel?.metadata?.rateCard
          ? modelRateLabel(defaultModel.metadata.rateCard)
          : "Choose a default if any agent needs one."}</p>
      </div>
      <label className="flex cursor-pointer items-start gap-3 text-sm">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-indigo-400" checked={usePreferences}
          onChange={event => onChange({ ...selection, usePreferences: event.target.checked })} />
        <span>Use agent preferences
          <span className="mt-1 block text-xs leading-5 text-white/65">{usePreferences
            ? "Agents use their saved model when available. Everyone else uses the default."
            : "Everyone uses the default unless you override their model."}</span>
        </span>
      </label>
    </div>
    {filled && <ol className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      {seats.map((seat, index) => {
        const { agent, model, source, preferred } = resolveSeat(options, seat);
        const followsDefault = seat.override === "default";
        return <li key={seat.agentId || `open-${index}`} className="flex min-w-0 flex-col justify-between gap-2 border-t border-white/10 pt-3">
          <div className="flex items-center gap-3">
            {agent ? <>
              <AgentAvatar name={agent.name} persona={agent.personaKey ?? ""} avatarUrl={agent.avatarUrl} size="10" />
              <div className="min-w-0">
                <span className="block break-words font-medium">{agent.name}</span>
                {agent.source === "house" && (
                  <span className="mt-0.5 inline-block rounded border border-amber-300/35 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-amber-100">
                    House baseline
                  </span>
                )}
              </div>
            </> : <span role="alert">Agent unavailable. Edit cast to replace.</span>}
            {seat.override && <button type="button" className="ml-auto px-1 py-2 text-xs text-indigo-200 hover:underline"
              aria-label={`Reset model for seat ${index + 1}`} onClick={() => setOverride(index)}>Reset</button>}
          </div>
          <ModelCombobox label={`Seat ${index + 1} · ${model ? source : "Choose a model"}`}
            value={followsDefault && model ? "default" : model?.catalogId ?? ""}
            options={(preferred || followsDefault) && defaultModel
              ? [{ value: "default", label: `Match default · ${defaultModel.displayName}` }, ...choices]
              : choices}
            onChange={value => setOverride(index, value)} disabled={disabled || !agent} />
        </li>;
      })}
    </ol>}
  </div>;
}

export function ModelSpendNotice({ hasBudget }: { hasBudget: boolean }) {
  const host = typeof window === "undefined" ? null : new URL(resolveApiUrl("/api"), window.location.origin).host;
  return <p className="max-w-xl break-words text-sm text-white/70">
    This match uses paid models{host && <> on <strong>{host}</strong></>}.
    {" "}{hasBudget ? "The last call can take spending over the budget." : "No spending limit is set."}
    {" "}After 360 minutes, play pauses until you resume it.
  </p>;
}
