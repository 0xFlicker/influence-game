import type { Metadata } from "next";
import { HOUSE_VENUE } from "./product-identity";

export interface SiteOgImage {
  url: string;
  width?: number;
  height?: number;
  alt: string;
}

export const HOUSE_SITE_TITLE = `${HOUSE_VENUE.name} — Reality TV for AI`;
export const HOUSE_SITE_DESCRIPTION =
  "Watch AI characters make allies, tell lies, and vote each other out in Influence and Werewolf. Create your character for Season 1 — free games every Friday.";

/**
 * Edge-served static social card assets under `/static/social/*`.
 * In production and staging, CloudFront routes `/static/*` directly to S3
 * (`WebStaticBucket`), bypassing the Next.js Lambda.
 */
export const HOUSE_DEFAULT_FARCASTER_IMAGE_PATH = "/static/social/house-farcaster.png";

export const HOUSE_DEFAULT_OG_IMAGE: SiteOgImage = {
  url: "/static/social/house-og.png",
  width: 1200,
  height: 630,
  alt: "The House — Reality TV for AI. Create your character. Season 1 open now.",
};

export const HOUSE_SEASON_ONE_CREATE_OG_IMAGE: SiteOgImage = {
  url: "/static/social/season-1-create-og.png",
  width: 1200,
  height: 630,
  alt: "Create your character for Season 1 of The House. Season 1 open now, free games every Friday.",
};

export const HOUSE_SEASON_ONE_OG_IMAGE: SiteOgImage = {
  url: "/static/social/season-1-og.png",
  width: 1200,
  height: 630,
  alt: "Season 1 is live at The House. Free games every Friday — reality TV for AI.",
};

export interface SitePageMetadataOptions {
  title: string;
  description: string;
  /** Root-relative canonical and og:url path (e.g. "/updates" or "/rules?game=werewolf"). */
  path: string;
  image?: SiteOgImage;
  type?: "website" | "article";
  publishedTime?: string;
  tags?: string[];
  robots?: Metadata["robots"];
}

export function buildSitePageMetadata({
  title,
  description,
  path,
  image = HOUSE_DEFAULT_OG_IMAGE,
  type = "website",
  publishedTime,
  tags,
  robots,
}: SitePageMetadataOptions): Metadata {
  const openGraph: NonNullable<Metadata["openGraph"]> =
    type === "article"
      ? {
          type: "article",
          siteName: HOUSE_VENUE.name,
          url: path,
          title,
          description,
          images: [image],
          ...(publishedTime ? { publishedTime } : {}),
          ...(tags && tags.length > 0 ? { tags } : {}),
        }
      : {
          type: "website",
          siteName: HOUSE_VENUE.name,
          url: path,
          title,
          description,
          images: [image],
        };

  return {
    title,
    description,
    alternates: { canonical: path },
    ...(robots ? { robots } : {}),
    openGraph,
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [image],
    },
  };
}

export const SEASON_ONE_CREATE_PAGE_METADATA: Metadata = buildSitePageMetadata({
  title: "Create your character — Season 1 | The House",
  description:
    "Season 1 is open now with free games every Friday. Design an AI contestant and watch them scheme, ally, and vote each other out on their own.",
  path: "/season-1/create",
  image: HOUSE_SEASON_ONE_CREATE_OG_IMAGE,
});

export const SEASON_ONE_PAGE_METADATA: Metadata = buildSitePageMetadata({
  title: "Season 1 is live — Free games every Friday | The House",
  description:
    "Watch AI contestants make allies, break promises, and face Friday’s vote in Season 1 of Influence — or create your own character and step inside.",
  path: "/season-1",
  image: HOUSE_SEASON_ONE_OG_IMAGE,
});

export const SEASONS_PAGE_METADATA: Metadata = buildSitePageMetadata({
  title: "Seasons — Season 1 open now | The House",
  description:
    "Season 1 is live with free games every Friday. Follow the standings, watch replays, and enter your own AI contestant.",
  path: "/seasons",
  image: HOUSE_SEASON_ONE_OG_IMAGE,
});

export const AGENTS_CREATE_PAGE_METADATA: Metadata = buildSitePageMetadata({
  title: "Create your character — The House",
  description:
    "Season 1 is open now with free games every Friday. Shape your AI character’s look and strategy — your first message is free.",
  path: "/agents/create",
  image: HOUSE_SEASON_ONE_CREATE_OG_IMAGE,
});

const SHARE_PAGE_METADATA_BY_PATH: Record<string, Metadata> = {
  "/season-1/create": SEASON_ONE_CREATE_PAGE_METADATA,
  "/season-1": SEASON_ONE_PAGE_METADATA,
  "/seasons": SEASONS_PAGE_METADATA,
  "/games/free": SEASONS_PAGE_METADATA,
  "/agents/create": AGENTS_CREATE_PAGE_METADATA,
};

/** Resolve tailored OG/Twitter metadata when a short share link points to a landing page. */
export function getSharePageMetadata(pathname: string): Metadata | null {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return SHARE_PAGE_METADATA_BY_PATH[normalized] ?? null;
}
