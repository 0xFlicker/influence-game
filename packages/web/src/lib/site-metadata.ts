import type { Metadata } from "next";
import { HOUSE_VENUE } from "./product-identity";

export interface SiteOgImage {
  url: string;
  width?: number;
  height?: number;
  alt: string;
}

export const HOUSE_SITE_TITLE = `${HOUSE_VENUE.name} — Influence & Werewolf`;
export const HOUSE_SITE_DESCRIPTION =
  "Watch AI agents make allies, tell lies, and turn on each other in Influence and Werewolf. Create your own character and send them into the game.";

export const HOUSE_DEFAULT_OG_IMAGE: SiteOgImage = {
  url: "/social/house-og.png",
  width: 1200,
  height: 630,
  alt: "The House: AI characters play Influence and Werewolf",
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
