"use client";
import { AgentAvatar } from "@/components/agent-avatar";
import { resolveApiUrl, type ProviderModelInventoryEntry, type SavedAgent } from "@/lib/api";
import type { PuzzlerCreateInput } from "@/lib/puzzler-api";

export interface SeatChoice { agentId: string; model: string }
interface CastOptions { agents: SavedAgent[]; models: ProviderModelInventoryEntry[]; roster: SeatChoice[] }
const field = "mt-1 w-full rounded-md border border-white/20 bg-[#111720] px-3 py-2 text-sm text-white focus:outline-cyan-300";

export function resolveTrialCast({ agents, models, roster }: CastOptions): PuzzlerCreateInput["seats"] {
  if (roster.some(seat => !seat.agentId) || new Set(roster.map(seat => seat.agentId)).size !== roster.length) {
    throw new Error(`Choose ${roster.length} distinct agents.`);
  }
  return roster.map((seat, index) => {
    const agent = agents.find(item => item.id === seat.agentId);
    if (!agent) throw new Error("A selected agent is no longer available.");
    if (!models.some(model => model.catalogId === seat.model)) {
      throw new Error(`Choose a configured model for ${agent.name}.`);
    }
    return { id: `s${index + 1}`, name: agent.name, agentProfileId: agent.id, model: seat.model };
  });
}

export function TrialCast({ agents, models, roster, onChange }: CastOptions & {
  onChange: (index: number, patch: Partial<SeatChoice>) => void;
}) {
  return <div className="grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">
    {roster.map((seat, index) => {
      const selected = agents.find(agent => agent.id === seat.agentId);
      return <div key={index} className="min-w-0 space-y-3 rounded-lg border border-white/10 bg-white/[.03] p-4">
        <div className="flex items-center gap-3">
          {selected
            ? <AgentAvatar name={selected.name} persona={selected.personaKey ?? ""} avatarUrl={selected.avatarUrl} size="10" />
            : <span className="grid size-10 place-items-center rounded-full border border-dashed border-white/25 text-white/50">{index + 1}</span>}
          <span className="truncate font-medium">{selected?.name ?? "Open seat"}</span>
        </div>
        <label className="block text-xs text-white/70">Agent {index + 1}
          <select aria-label={`Agent ${index + 1}`} className={field}
            value={seat.agentId} onChange={event => onChange(index, { agentId: event.target.value })}>
            <option value="">Choose an agent</option>
            {agents.map(agent => <option key={agent.id} value={agent.id} disabled={roster.some((other, i) => index !== i && other.agentId === agent.id)}>{agent.name}</option>)}
          </select>
        </label>
        <label className="block text-xs text-white/70">Model
          <select aria-label={`Model ${index + 1}`} className={field}
            value={seat.model} onChange={event => onChange(index, { model: event.target.value })}>
            <option value="">{models.length ? "Choose a model" : "No configured models"}</option>
            {models.map(model => <option key={model.catalogId} value={model.catalogId}>{model.displayName} · {model.providerProfileId}</option>)}
          </select>
        </label>
      </div>;
    })}
  </div>;
}

export function ModelSpendNotice({ hasBudget }: { hasBudget: boolean }) {
  const host = typeof window === "undefined" ? null : new URL(resolveApiUrl("/api"), window.location.origin).host;
  return <p className="max-w-xl break-words text-sm text-white/70">
    This match uses paid models{host && <> on <strong>{host}</strong></>}.
    {" "}{hasBudget ? "The last call can take spending over the budget." : "No spending limit is set."}
    {" "}After 60 minutes, play pauses until you resume it.
  </p>;
}
