import type { SceneMoment } from "../competitions/scene";

function ensureSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function joinNaturalList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function ordinalLabel(rank: number): string {
  const mod100 = rank % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
  const mod10 = rank % 10;
  if (mod10 === 1) return `${rank}st`;
  if (mod10 === 2) return `${rank}nd`;
  if (mod10 === 3) return `${rank}rd`;
  return `${rank}th`;
}

/** Deterministic House narrator speech for non-conversation Puzzler scenes. */
export function puzzlerNarratorText(
  moment: SceneMoment,
  seatNames: ReadonlyMap<string, string>,
): string | null {
  const { scene } = moment;
  if (scene.kind === "conversation") return null;

  if (scene.kind === "rules") {
    const parts = [scene.title, ...scene.rules]
      .map((line) => ensureSentence(line))
      .filter(Boolean);
    return parts.length ? parts.join(" ") : null;
  }

  if (scene.kind === "play") {
    const explicit = scene.text?.trim();
    if (explicit) return explicit;
    const action = scene.action.trim();
    if (!action) return null;
    const actorName = scene.actorId ? seatNames.get(scene.actorId) : undefined;
    return actorName ? `${actorName}: ${action}` : action;
  }

  // results
  const title = ensureSentence(scene.title);
  const nameOf = (playerId: string) => seatNames.get(playerId) ?? playerId;
  if (moment.result) {
    const { outcome, orderedPlayerIds } = moment.result;
    if (outcome.kind === "selection") {
      const winners = outcome.playerIds.map(nameOf);
      if (winners.length === 1) {
        return [title, `${winners[0]} wins.`].filter(Boolean).join(" ");
      }
      if (winners.length > 1) {
        return [title, `Winners: ${joinNaturalList(winners)}.`].filter(Boolean).join(" ");
      }
    }
    const ordered = outcome.kind === "ranking" ? outcome.orderedPlayerIds : orderedPlayerIds;
    if (ordered.length === 1) {
      return [title, `${nameOf(ordered[0]!)} finishes first.`].filter(Boolean).join(" ");
    }
    if (ordered.length > 1) {
      const standings = ordered
        .map((playerId, index) => `${ordinalLabel(index + 1)}, ${nameOf(playerId)}`)
        .join("; ");
      return [title, `Final standings: ${standings}.`].filter(Boolean).join(" ");
    }
  }
  return title || null;
}
