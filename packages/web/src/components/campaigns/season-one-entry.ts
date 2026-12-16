import type { SeasonIdentity } from "@/lib/api";

// The advertised season, never the ambient accepting season.
export const SEASON_ONE_SLUG = "season-1-3588af22";
export const SEASON_ONE_HREF = `/seasons?season=${SEASON_ONE_SLUG}`;
export const campaignIdeaKey = (id: string) => `influence:campaign-idea:${id}`;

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
) {
  const season = seasons.find((item) => item.slug === SEASON_ONE_SLUG);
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
