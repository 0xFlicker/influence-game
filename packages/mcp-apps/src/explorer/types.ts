import type { HostFeatureFlags } from "../shared/mcp-client.js";
import type { HouseVisualsMeta } from "../shared/visual-helpers.js";

export interface ReplayHandoffOptions {
  slug: string;
  title?: string;
  gameKind?: string;
  sequence?: number;
  cursor?: number;
  cutId?: string;
  audience?: string;
  canonicalUrl?: string;
}

export interface ExplorerNav {
  webOrigin: string;
  features: HostFeatureFlags;
  visuals?: HouseVisualsMeta;
  toolArgs?: Record<string, unknown>;
  contentImages?: string[];
  openCatalog: (collection?: "public" | "mine", gameKind?: "influence" | "werewolf") => Promise<void>;
  openGame: (gameIdOrSlug: string, gameKind?: string) => Promise<void>;
  openRoundFacts: (gameIdOrSlug: string, round?: number) => Promise<void>;
  openJuryBreakdown: (gameIdOrSlug: string) => Promise<void>;
  openTurningPoints: (gameIdOrSlug: string) => Promise<void>;
  openPlayerProfile: (identifier: string) => Promise<void>;
  openAlliances: (gameIdOrSlug: string, player?: string) => Promise<void>;
  openTimeline: (gameIdOrSlug: string, player: string) => Promise<void>;
  openSeasons: (seasonIdOrSlug?: string) => Promise<void>;
  openAgents: () => Promise<void>;
  openAgentDetail: (agentId: string) => Promise<void>;
  openProductionScene?: (args: {
    gameIdOrSlug: string;
    audience: string;
    sceneKey: string;
    versionId?: string;
  }) => Promise<void>;
  refreshCurrentTool?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ status: "ok" | "stale" | "rejected" | "transient_error"; message?: string }>;
  openReplay: (opts: ReplayHandoffOptions) => Promise<void>;
  attachContext: (
    label: string,
    text: string,
    structuredContent?: Record<string, unknown>,
  ) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
}
