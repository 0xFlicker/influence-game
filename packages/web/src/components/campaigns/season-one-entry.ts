import type { SeasonIdentity } from "@/lib/api";
import { AGENT_EDITOR_DRAFT_VERSION } from "@/app/dashboard/agents/agent-editor-storage";

// The advertised season, never the ambient accepting season.
export const SEASON_ONE_SLUG = "season-1-3588af22";
export const STAGING_SEASON_ONE_SLUG = "season-1-d9cf369a";
export const LOCAL_SEASON_ONE_SLUG = "season-1-6e8dbd36";
export function seasonOneHref(slug?: string | null): string {
  const resolved = slug?.trim() || SEASON_ONE_SLUG;
  return `/seasons?season=${encodeURIComponent(resolved)}`;
}
export const SEASON_ONE_HREF = seasonOneHref(SEASON_ONE_SLUG);
export const campaignIdeaKey = (id: string) => `influence:campaign-idea:${id}`;

export interface ExistingCreationDraftSummary {
  name: string;
  preview: string;
  scope: string;
  savedAt: string;
}

function trimPreview(raw: string, maxLength = 96): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export function extractCreationDraftSummary(
  candidate: unknown,
  scope: string,
): ExistingCreationDraftSummary | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const draft = candidate as {
    version?: unknown;
    savedAt?: unknown;
    current?: {
      name?: unknown;
      personality?: unknown;
      backstory?: unknown;
      fullBodyReferenceUrl?: unknown;
    };
    conversation?: {
      input?: unknown;
      messages?: Array<{ role?: unknown; text?: unknown; tags?: unknown }>;
    };
  };
  if (draft.version !== AGENT_EDITOR_DRAFT_VERSION) return null;
  const current = draft.current;
  if (!current || typeof current !== "object") return null;
  const name = typeof current.name === "string" ? current.name.trim() : "";
  const personality = typeof current.personality === "string" ? current.personality.trim() : "";
  const backstory = typeof current.backstory === "string" ? current.backstory.trim() : "";
  const firstUserEntry = Array.isArray(draft.conversation?.messages)
    ? draft.conversation.messages.find(
        (m) =>
          m &&
          m.role === "user" &&
          ((typeof m.text === "string" && m.text.trim().length > 0) ||
            (Array.isArray(m.tags) && m.tags.some((t) => typeof t === "string" && t.trim().length > 0))),
      )
    : undefined;
  const firstUserMsg = firstUserEntry
    ? [
        typeof firstUserEntry.text === "string" ? firstUserEntry.text.trim() : "",
        Array.isArray(firstUserEntry.tags)
          ? firstUserEntry.tags
              .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
              .join(", ")
          : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const hasArtwork =
    typeof current.fullBodyReferenceUrl === "string" && current.fullBodyReferenceUrl.trim().length > 0;
  const hasContent = Boolean(name || personality || backstory || firstUserMsg || hasArtwork);
  if (!hasContent) return null;
  const preview = trimPreview(
    personality || backstory || firstUserMsg,
  );
  return {
    name: name || "Untitled contestant",
    preview,
    scope,
    savedAt: typeof draft.savedAt === "string" ? draft.savedAt : "",
  };
}

const MAX_REMOTE_DRAFT_PROBES = 5;

export async function findLatestRemoteCreationDraft(
  drafts: ReadonlyArray<{ scope?: unknown; updatedAt?: unknown }>,
  fetchDetail: (scope: string) => Promise<{ version: string; document: unknown } | null>,
): Promise<ExistingCreationDraftSummary | null> {
  const creationDrafts = drafts
    .filter(
      (item): item is { scope: string; updatedAt?: unknown } =>
        typeof item?.scope === "string" && item.scope.startsWith("create"),
    )
    .sort(
      (a, b) =>
        Date.parse(typeof b.updatedAt === "string" ? b.updatedAt : "0") -
        Date.parse(typeof a.updatedAt === "string" ? a.updatedAt : "0"),
    )
    .slice(0, MAX_REMOTE_DRAFT_PROBES);

  for (const item of creationDrafts) {
    const detail = await fetchDetail(item.scope);
    if (!detail) continue;
    const summary = extractCreationDraftSummary(detail.document, item.scope);
    if (summary) return summary;
  }
  return null;
}

export function readExistingCreationDraftSummary(
  accountId?: string | null,
): ExistingCreationDraftSummary | null {
  if (typeof window === "undefined") return null;
  try {
    const owners = accountId ? [accountId, "anonymous"] : ["anonymous"];
    const matches: ExistingCreationDraftSummary[] = [];
    for (const owner of owners) {
      const prefix = `influence:agent-editor:${AGENT_EDITOR_DRAFT_VERSION}:${owner}:`;
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const key = window.sessionStorage.key(i);
        if (!key || !key.startsWith(prefix)) continue;
        const scope = key.slice(prefix.length);
        if (
          !scope.startsWith("create")
          || scope.endsWith(":visual-reference")
          || scope.endsWith(":interrupted")
        ) {
          continue;
        }
        const raw = window.sessionStorage.getItem(key);
        if (!raw) continue;
        try {
          const parsed = extractCreationDraftSummary(JSON.parse(raw), scope);
          if (parsed) matches.push(parsed);
        } catch {
          // Ignore corrupted draft entries.
        }
      }
      if (matches.length > 0) break;
    }
    if (!matches.length) return null;
    matches.sort((a, b) => Date.parse(b.savedAt || "0") - Date.parse(a.savedAt || "0"));
    return matches[0] ?? null;
  } catch {
    return null;
  }
}

export function existingCreationDraftHref(
  draft: ExistingCreationDraftSummary,
  seasons?: SeasonIdentity[],
): string {
  const dailyMatch = draft.scope.match(/^create:daily_free:(.+)$/);
  if (dailyMatch) {
    const seasonId = dailyMatch[1]!;
    if (seasonId !== "none") {
      const season = seasons?.find((item) => item.id === seasonId);
      const params = new URLSearchParams({
        flow: "daily_free",
        seasonId,
        ...(season?.slug ? { season: season.slug } : {}),
        draft: draft.scope,
      });
      return `/agents/create?${params}`;
    }
    return `/agents/create?${new URLSearchParams({ flow: "daily_free", draft: draft.scope })}`;
  }
  return draft.scope !== "create"
    ? `/agents/create?${new URLSearchParams({ draft: draft.scope })}`
    : "/agents/create";
}

export interface CampaignIdeaPayload {
  text: string;
  autoStart: boolean;
  turnstileToken?: string;
}

export function writeCampaignIdea(
  id: string,
  payload: CampaignIdeaPayload,
): void {
  const normalized: CampaignIdeaPayload = {
    text: payload.text.trim(),
    autoStart: payload.autoStart,
    ...(payload.turnstileToken ? { turnstileToken: payload.turnstileToken } : {}),
  };
  sessionStorage.setItem(campaignIdeaKey(id), JSON.stringify(normalized));
}

export function readCampaignIdea(id: string): CampaignIdeaPayload | null {
  const raw = sessionStorage.getItem(campaignIdeaKey(id));
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Partial<CampaignIdeaPayload>;
      if (typeof parsed.text === "string" && parsed.text.trim()) {
        return {
          text: parsed.text.trim(),
          autoStart: parsed.autoStart !== false,
          ...(typeof parsed.turnstileToken === "string" && parsed.turnstileToken.trim()
            ? { turnstileToken: parsed.turnstileToken.trim() }
            : {}),
        };
      }
      return null;
    } catch {
      // Fall through to plain-string compatibility below.
    }
  }
  const text = raw.trim();
  return text ? { text, autoStart: true } : null;
}

export function clearCampaignIdea(id: string): void {
  sessionStorage.removeItem(campaignIdeaKey(id));
}

export function seasonOneCreationHref(
  seasons: SeasonIdentity[],
  now = Date.now(),
  targetSlug?: string | null,
) {
  const expectedSlug = targetSlug?.trim() || SEASON_ONE_SLUG;
  const season = seasons.find((item) => item.slug === expectedSlug);
  if (
    !season ||
    season.status !== "active" ||
    (season.admissionStartsAt && Date.parse(season.admissionStartsAt) > now) ||
    (season.admissionClosesAt && Date.parse(season.admissionClosesAt) <= now)
  ) {
    throw new Error(
      "Season 1 is not accepting entries right now. Check the season page for details.",
    );
  }
  return `/agents/create?${new URLSearchParams({ flow: "daily_free", seasonId: season.id, season: season.slug })}`;
}
