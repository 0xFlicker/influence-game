import {
  formatManifestFromCanonicalEvents,
  LEGACY_FORMAT_MANIFEST,
  resolveFormatManifest,
  resolveGameKernel,
  type CanonicalGameEvent,
  type GameKernel,
  type LaunchFormatId,
} from "@influence/engine";
import type { PersistedGameEventsRead } from "./game-event-read-model.js";

export interface ResolvedInfluenceKernelAndManifest {
  gameKernel: GameKernel;
  formatManifest: LaunchFormatId[] | null;
}

/**
 * Shared canonical authority for Influence game kernel and round format manifest
 * used by both catalog discovery (`list_games`) and producer dataset export
 * (`export_producer_eval_dataset`).
 *
 * Rules:
 * 1. When a complete validated canonical event log exists:
 *    - Resolve kernel via `resolveGameKernel({ stored, events })` (handles unstamped `null`).
 *    - Classic kernel always has `formatManifest: null`.
 *    - Format kernel reads frozen `formatManifestFromCanonicalEvents(events)` (which preserves
 *      `LEGACY_FORMAT_MANIFEST` when `game.roster_initialized` omits `formatManifest`).
 * 2. When a persisted canonical event log is invalid/corrupt:
 *    - Never fall through to mutable `games.config`; return `formatManifest: null`.
 * 3. When canonical events are genuinely absent (`status === "empty"`, e.g. waiting lobbies
 *    or pre-event historical games):
 *    - Resolve kernel via `resolveGameKernel({ stored, events: [] })`.
 *    - Format kernel reads `config.formatManifest` when present, else `LEGACY_FORMAT_MANIFEST`.
 *    - Classic / unstamped-without-format-events returns `formatManifest: null`.
 */
export function resolveInfluenceKernelAndFormatManifest(input: {
  storedGameKernel: "classic" | "format" | null;
  parsedConfig: Record<string, unknown> | null;
  persistedEvents: PersistedGameEventsRead | undefined;
}): ResolvedInfluenceKernelAndManifest {
  const { storedGameKernel, parsedConfig, persistedEvents } = input;

  if (persistedEvents?.status === "invalid") {
    return {
      gameKernel: resolveGameKernel({ stored: storedGameKernel, events: [] }).kernel,
      formatManifest: null,
    };
  }

  if (persistedEvents && persistedEvents.status === "complete") {
    const events: CanonicalGameEvent[] = persistedEvents.events.map((entry) => entry.envelope);
    const gameKernel = resolveGameKernel({ stored: storedGameKernel, events }).kernel;
    if (gameKernel !== "format") {
      return { gameKernel, formatManifest: null };
    }
    try {
      return {
        gameKernel,
        formatManifest: formatManifestFromCanonicalEvents(events),
      };
    } catch {
      return { gameKernel, formatManifest: null };
    }
  }

  const gameKernel = resolveGameKernel({ stored: storedGameKernel, events: [] }).kernel;
  if (gameKernel !== "format") {
    return { gameKernel, formatManifest: null };
  }
  if (parsedConfig && parsedConfig.formatManifest !== undefined) {
    try {
      return {
        gameKernel,
        formatManifest: resolveFormatManifest(parsedConfig.formatManifest),
      };
    } catch {
      return { gameKernel, formatManifest: null };
    }
  }
  return {
    gameKernel,
    formatManifest: resolveFormatManifest(LEGACY_FORMAT_MANIFEST),
  };
}
