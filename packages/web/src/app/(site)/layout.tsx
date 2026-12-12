import { GenerationContactModal } from "@/components/generation-contact-modal";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";

import { Providers } from "../providers";
import { SiteFooter } from "@/components/site-footer";
import { getPublicRuntimeConfig } from "@/lib/server-runtime-config";
import {
  FARCASTER_PRODUCTION_ORIGIN,
  serializeMiniAppEmbedMeta,
} from "@/lib/farcaster-miniapp";
import { HOUSE_VENUE } from "@/lib/product-identity";
import {
  HOUSE_DEFAULT_OG_IMAGE,
  HOUSE_SITE_DESCRIPTION,
  HOUSE_SITE_TITLE,
} from "@/lib/site-metadata";

async function resolveWebBaseUrl(): Promise<string> {
  const configured = process.env.WEB_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");

  try {
    const requestHeaders = await headers();
    const host =
      requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
    const proto = requestHeaders.get("x-forwarded-proto") ?? "https";
    if (host) return `${proto}://${host}`;
  } catch {
    // Fall back when called outside a request scope (e.g. static generation or unit tests).
  }

  return process.env.NODE_ENV === "production"
    ? FARCASTER_PRODUCTION_ORIGIN
    : "http://localhost:3001";
}

export const viewport: Viewport = {
  themeColor: "#0a0a0c",
};

export async function generateMetadata(): Promise<Metadata> {
  const metadataBase = new URL(await resolveWebBaseUrl());
  // Embed launch URLs use production origin so feed cards always open the live Mini App.
  const embedBase = process.env.NODE_ENV === "production"
    ? FARCASTER_PRODUCTION_ORIGIN
    : metadataBase.origin;

  return {
    metadataBase,
    title: HOUSE_SITE_TITLE,
    description: HOUSE_SITE_DESCRIPTION,
    icons: {
      icon: "/icons/icon-192.png",
      apple: "/icons/icon-192.png",
    },
    appleWebApp: {
      capable: true,
      title: HOUSE_VENUE.name,
      statusBarStyle: "black-translucent",
    },
    openGraph: {
      title: HOUSE_SITE_TITLE,
      description: HOUSE_SITE_DESCRIPTION,
      type: "website",
      siteName: HOUSE_VENUE.name,
      images: [HOUSE_DEFAULT_OG_IMAGE],
    },
    twitter: {
      card: "summary_large_image",
      title: HOUSE_SITE_TITLE,
      description: HOUSE_SITE_DESCRIPTION,
      images: [HOUSE_DEFAULT_OG_IMAGE],
    },
    other: {
      "facebook-domain-verification": "vnvu1np49wyusdaisz25v39757c623",
      "fc:miniapp": serializeMiniAppEmbedMeta(embedBase),
    },
  };
}

export default function SiteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Providers initialRuntimeConfig={getPublicRuntimeConfig()}>
      {children}
      <GenerationContactModal />
      <SiteFooter />
    </Providers>
  );
}
