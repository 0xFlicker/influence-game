import { gamePathSegment } from "../game-links";
import type { PublicAgentPreview } from "./profiles";
import { apiFetch } from "./transport";
import type { GameStatus } from "./watch-state";

export type HouseHighlightsState = "main_cut" | "mini_highlight_pack" | "no_cut" | "unsupported_ineligible";

export type HouseHighlightCategory =
  | "betrayal"
  | "suspense"
  | "irony"
  | "revenge"
  | "loyalty"
  | "chaos"
  | "collapse"
  | "triumph"
  | "humiliation"
  | "jury_judgment"
  | "unlikely_survival";

export type HouseHighlightReceiptTier =
  | "vote_record"
  | "alliance_receipt"
  | "derived_signal"
  | "public_quote"
  | "presentation_direction";

export type HouseHighlightConfidence = "low" | "medium" | "high";

export interface HouseHighlightPlayerRef {
  id: string;
  name: string;
  avatarUrl?: string | null;
  persona?: string;
  personaKey?: string;
  currentAgent?: PublicAgentPreview | null;
}

export interface HouseHighlightEvidenceRef {
  eventType: string;
  round: number | null;
  sequence: number;
  players: HouseHighlightPlayerRef[];
}

export interface HouseHighlightReceipt {
  id: string;
  tier: HouseHighlightReceiptTier;
  label: string;
  description: string;
  factRefs: string[];
}

export interface AdminHouseHighlightReceipt extends HouseHighlightReceipt {
  eventRefs?: HouseHighlightEvidenceRef[];
}

export interface HouseHighlightDeepLink {
  surface: "results" | "replay";
  label: string;
  round: number | null;
  anchor: string;
}

export type HouseHighlightVisualType =
  | "alliance_formation"
  | "alliance_rupture"
  | "betrayal_vote"
  | "vote_flip"
  | "unlikely_survival"
  | "shield_survival"
  | "power_streak"
  | "council_slate"
  | "revenge_vote"
  | "jury_judgment"
  | "endgame_collapse";

export type HouseHighlightVisualSlotKey =
  | "primary_agent"
  | "exposed_agent"
  | "targeted_agent"
  | "eliminated_agent"
  | "surviving_agent"
  | "protected_agent"
  | "voters"
  | "alliance_members"
  | "finalists"
  | "jurors"
  | "round"
  | "vote_outcome"
  | "receipt_types";

export type HouseHighlightVisualSlotSource = "receipt" | "canonical_fact" | "scene_context";

export interface HouseHighlightVisualSlot {
  key: HouseHighlightVisualSlotKey;
  label: string;
  status: "filled" | "missing";
  source: HouseHighlightVisualSlotSource;
  agents?: HouseHighlightPlayerRef[];
  value?: string;
  receiptIds: string[];
}

export type HouseHighlightTruthOverlay =
  | "agent_identity"
  | "round_label"
  | "vote_marker"
  | "alliance_line"
  | "receipt_badge"
  | "outcome_caption"
  | "proof_link"
  | "shield_marker"
  | "jury_tally"
  | "power_tally";

export type HouseHighlightBackdropCategory =
  | "none"
  | "empty_council_chamber"
  | "jury_wall"
  | "abstract_vote_board"
  | "fractured_alliance_table"
  | "spotlight_stage"
  | "surveillance_board_texture";

export interface HouseHighlightVisualBackdrop {
  category: HouseHighlightBackdropCategory;
  generatedAllowed: boolean;
  description: string;
}

export type HouseHighlightShareFraming = "page_native" | "square" | "vertical" | "wide";

export interface HouseHighlightVisualBriefDiagnostics {
  forbiddenInventions: string[];
  warnings: string[];
  rejectedBackdropCategories: HouseHighlightBackdropCategory[];
}

export interface HouseHighlightVisualBrief {
  visualType: HouseHighlightVisualType;
  templateLabel: string;
  primaryAgents: HouseHighlightPlayerRef[];
  secondaryAgents: HouseHighlightPlayerRef[];
  backdrop: HouseHighlightVisualBackdrop;
  shareFraming: HouseHighlightShareFraming[];
}

export type HouseHighlightVisualCardTemplate = "hero_vote_action" | "generic_scene";

export type HouseHighlightVisualCardFactKind =
  | "vote_action"
  | "alliance_membership"
  | "elimination"
  | "protection"
  | "survival"
  | "jury_outcome"
  | "round_context"
  | "outcome";

export interface HouseHighlightVisualCardFact {
  id: string;
  kind: HouseHighlightVisualCardFactKind;
  text: string;
  agentIds: string[];
  receiptIds: string[];
}

export interface HouseHighlightVisualCard {
  template: HouseHighlightVisualCardTemplate;
  title: string;
  eyebrow: string;
  altText: string;
  primaryAgents: HouseHighlightPlayerRef[];
  secondaryAgents: HouseHighlightPlayerRef[];
  roundLabel: string | null;
  outcome: string;
  factLines: HouseHighlightVisualCardFact[];
  backdrop: HouseHighlightVisualBackdrop;
  shareFraming: HouseHighlightShareFraming[];
}

export interface AdminHouseHighlightVisualBrief extends HouseHighlightVisualBrief {
  factualSlots: HouseHighlightVisualSlot[];
  truthOverlays: HouseHighlightTruthOverlay[];
  diagnostics: HouseHighlightVisualBriefDiagnostics;
}

export interface HouseHighlightSceneCard {
  id: string;
  title: string;
  category: HouseHighlightCategory;
  involvedAgents: HouseHighlightPlayerRef[];
  houseHook: string;
  setup: string;
  conflict: string;
  payoff: string;
  receipts: HouseHighlightReceipt[];
  deepLink: HouseHighlightDeepLink;
  visualBrief: HouseHighlightVisualBrief;
  visualCard: HouseHighlightVisualCard;
}

export interface HouseHighlightsCut {
  kind: "main" | "mini_pack";
  title: string;
  thesis: string | null;
  shareCaption: string;
  scenes: HouseHighlightSceneCard[];
}

export interface PublicHouseHighlightsProjection {
  schemaVersion: 3;
  state: HouseHighlightsState;
  eligibility: {
    status: "eligible" | "unsupported";
    reason: string | null;
    allianceReceiptCount: number;
  };
  thesis: string | null;
  cut: HouseHighlightsCut | null;
  scenes: HouseHighlightSceneCard[];
  noCutReason: string | null;
  fallbackLinks: HouseHighlightDeepLink[];
}

export interface HouseHighlightsResponse {
  ok: true;
  schemaVersion: 3;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    trackType: string;
    startedAt?: string;
    endedAt?: string;
    playerCount: number;
    roundCount: number;
  };
  highlights: PublicHouseHighlightsProjection;
}

export async function getPostgameHighlights(gameIdOrSlug: string): Promise<HouseHighlightsResponse> {
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/postgame/highlights`);
}

export interface AdminHouseHighlightSceneCard extends Omit<
  HouseHighlightSceneCard,
  "receipts" | "visualBrief" | "visualCard"
> {
  confidence: HouseHighlightConfidence;
  receipts: AdminHouseHighlightReceipt[];
  visualBrief: AdminHouseHighlightVisualBrief;
}

export interface AdminHouseHighlightsCut extends Omit<HouseHighlightsCut, "scenes"> {
  scenes: AdminHouseHighlightSceneCard[];
}

export interface HouseHighlightsCandidateDiagnostic {
  id: string;
  title: string;
  category: HouseHighlightCategory;
  source: string;
  confidence: HouseHighlightConfidence;
  selected: boolean;
  score: number;
  receiptCount: number;
  reasons: string[];
  visualBrief: Pick<
    AdminHouseHighlightVisualBrief,
    "visualType" | "templateLabel" | "factualSlots" | "backdrop" | "diagnostics"
  >;
}

export interface AdminHouseHighlightsProjection extends Omit<
  PublicHouseHighlightsProjection,
  "schemaVersion" | "cut" | "scenes"
> {
  schemaVersion: 2;
  cut: AdminHouseHighlightsCut | null;
  scenes: AdminHouseHighlightSceneCard[];
  diagnostics: {
    selectedSceneIds: string[];
    selectedCandidates: HouseHighlightsCandidateDiagnostic[];
    rejectedCandidates: HouseHighlightsCandidateDiagnostic[];
    notes: Array<{ code: string; severity: "info" | "warning"; message: string }>;
  };
}

export interface AdminHouseHighlightsDiagnosticsResponse {
  ok: true;
  schemaVersion: 2;
  game: HouseHighlightsResponse["game"];
  highlights: AdminHouseHighlightsProjection;
}

export async function getAdminPostgameHighlightsDiagnostics(
  gameIdOrSlug: string,
): Promise<AdminHouseHighlightsDiagnosticsResponse> {
  return apiFetch(`/api/admin/games/${gamePathSegment(gameIdOrSlug)}/postgame/highlights/diagnostics`);
}
