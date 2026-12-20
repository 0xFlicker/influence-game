export type UnknownRecord = Record<string, unknown>;

export function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function formatShortDate(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso.slice(0, 10);
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(new Date(parsed));
  } catch {
    return iso.slice(0, 10);
  }
}

export function formatGameKind(kind: unknown): string {
  if (kind === "werewolf") return "Werewolf";
  if (kind === "influence") return "Influence";
  return typeof kind === "string" ? kind : "House";
}

export function statusPillClass(status: unknown): string {
  switch (status) {
    case "completed":
    case "ready":
    case "succeeded":
    case "active":
    case "available":
    case "published":
      return "pill pill-success";
    case "in_progress":
    case "running":
    case "queued":
    case "rendering":
    case "verifying":
      return "pill pill-info";
    case "suspended":
    case "paused":
    case "waiting":
    case "missing":
    case "unpublished":
    case "needs_reconciliation":
      return "pill pill-warning";
    case "cancelled":
    case "failed":
    case "error":
      return "pill pill-danger";
    default:
      return "pill";
  }
}

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export function resolveSafeImageUrl(url: unknown, webOrigin = "https://thehouse.game"): string | undefined {
  if (typeof url !== "string" || !url.trim()) return undefined;
  const trimmed = url.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) return trimmed;
  if (trimmed.startsWith("/")) return `${webOrigin.replace(/\/+$/, "")}${trimmed}`;
  if (SAFE_RASTER_DATA_URL_RE.test(trimmed)) return trimmed;
  return undefined;
}

export function extractErrorMessage(structured: unknown, fallbackText?: string): string | null {
  const rec = asRecord(structured);
  if (!rec) return null;
  if (rec.ok === false) {
    return asString(rec.error) ?? asString(rec.message) ?? fallbackText ?? "Request failed.";
  }
  const status = asString(rec.status);
  if (
    status
    && [
      "not_accessible",
      "invalid_input",
      "invalid_cursor",
      "unsupported_game_kind",
      "not_started",
      "not_completed",
      "unavailable",
      "entry_too_large",
      "conflict",
      "admission_closed",
      "rejected",
    ].includes(status)
  ) {
    return asString(rec.message) ?? `Status: ${status}`;
  }
  return null;
}

export type ExplorerViewKind =
  | "catalog"
  | "replay"
  | "game_overview"
  | "round_facts"
  | "jury_breakdown"
  | "turning_points"
  | "player_profile"
  | "alliances"
  | "timeline"
  | "season_standings"
  | "agents_roster"
  | "agent_detail"
  | "agent_artwork"
  | "learning_review"
  | "producer_scenes"
  | "producer_moments"
  | "producer_render"
  | "unknown";

/**
 * Deterministically detects which Explorer view matches a tool's `structuredContent`.
 */
export function detectExplorerView(structured: unknown): ExplorerViewKind {
  const rec = asRecord(structured);
  if (!rec) return "unknown";

  if (Array.isArray(rec.games) && "collection" in rec) return "catalog";
  if ("embedUrl" in rec && "canonicalUrl" in rec && (rec.mode === "game" || rec.mode === "featured" || rec.mode === "unavailable")) {
    return "replay";
  }
  const canonicalFacts = asRecord(rec.canonicalGameFacts);
  if (canonicalFacts?.roundFacts) return "round_facts";
  if (canonicalFacts && Array.isArray(canonicalFacts.events)) return "timeline";
  if (
    ("finalists" in rec && ("jurorVotes" in rec || "jurors" in rec || "votes" in rec))
    || (asRecord(rec.jury) && Array.isArray(asRecord(rec.jury)?.perJurorVotes))
  ) {
    return "jury_breakdown";
  }
  if ("turningPoints" in rec && !("bootOrder" in rec) && !("postgame" in rec)) return "turning_points";
  if ("postgame" in rec || "bootOrder" in rec || "executiveSummary" in rec) return "game_overview";
  const resultRec = asRecord(rec.result);
  if (resultRec && ("gameKind" in rec || "game" in resultRec || "results" in resultRec)) {
    return "game_overview";
  }
  if (
    "outcome" in rec
    || "retrospective" in rec
    || (
      "game" in rec
      && (
        "entries" in rec
        || "winner" in rec
        || "players" in rec
        || "snapshot" in rec
        || "facts" in rec
        || "dialogue" in rec
        || "casting" in rec
      )
    )
  ) {
    return "game_overview";
  }
  if ("profile" in rec || ("participation" in rec && "agents" in rec)) return "player_profile";
  if (
    "allianceFacts" in rec
    || "alliances" in rec
    || "proposals" in rec
    || (asRecord(rec.availability) && "game" in rec && ("selectablePlayers" in rec || "player" in rec))
  ) {
    return "alliances";
  }
  if ("events" in rec && ("player" in rec || "playerName" in rec)) return "timeline";
  if ("agentStandings" in rec || "architectStandings" in rec || ("season" in rec && "standings" in rec) || Array.isArray(rec.seasons)) {
    return "season_standings";
  }
  if ("review" in rec || "proposedChanges" in rec || "before" in rec) return "learning_review";
  if (
    Array.isArray(rec.scenes)
    || (asRecord(rec.scene) && Array.isArray(rec.versions))
    || (Array.isArray(rec.items) && "gameId" in rec && "total" in rec)
    || ("gameId" in rec && asRecord(rec.receipt) !== null)
  ) {
    return "producer_scenes";
  }
  if (Array.isArray(rec.moments) && ("snapshot" in rec || "sourceSnapshot" in rec || "studioPath" in rec)) {
    return "producer_moments";
  }
  const jobRec = asRecord(rec.job);
  if (
    "render" in rec
    || (jobRec && "state" in jobRec)
    || ("jobId" in rec && "downloadUrl" in rec)
    || ("url" in rec && "expiresAt" in rec && "sha256" in rec)
  ) {
    return "producer_render";
  }
  const artworkResult = asRecord(rec.result);
  if (
    ("id" in rec && "stage" in rec && "retryable" in rec)
    || ("requestId" in rec && ("candidates" in rec || "fullBodyReferenceUrl" in rec || "artworkStatus" in rec))
    || (artworkResult && ("fullBodyReferenceUrl" in artworkResult || "cropWarning" in artworkResult || "headSuggestion" in artworkResult))
  ) {
    return "agent_artwork";
  }
  if (Array.isArray(rec.agents)) return "agents_roster";
  if ("agent" in rec && asRecord(rec.agent)) return "agent_detail";

  return "unknown";
}
