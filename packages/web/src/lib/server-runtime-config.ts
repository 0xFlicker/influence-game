import type {
  ManagedAuthMode,
  PublicRuntimeConfig,
} from "@/lib/runtime-config";
import {
  LOCAL_SEASON_ONE_SLUG,
  SEASON_ONE_SLUG,
  STAGING_SEASON_ONE_SLUG,
} from "@/components/campaigns/season-one-entry";
import { configuredPublicMediaDelivery } from "./public-media-delivery";

function getSeasonOneSlug(env: NodeJS.ProcessEnv): string {
  const explicit = (
    env.NEXT_PUBLIC_SEASON_ONE_SLUG ??
    env.SEASON_ONE_SLUG ??
    ""
  ).trim();
  if (explicit) return explicit;
  const webBase = (env.WEB_BASE_URL ?? "").trim().toLowerCase();
  if (webBase.includes("staging.thehouse.game")) {
    return STAGING_SEASON_ONE_SLUG;
  }
  if (
    webBase.includes("localhost") ||
    webBase.includes("127.0.0.1") ||
    (env.NODE_ENV !== "production" && !webBase)
  ) {
    return LOCAL_SEASON_ONE_SLUG;
  }
  return SEASON_ONE_SLUG;
}

const MANAGED_AUTH_MODES = new Set<ManagedAuthMode>([
  "disabled",
  "existing-only",
  "full",
]);

function getManagedAuthMode(): ManagedAuthMode {
  const configured = (process.env.MANAGED_AUTH_MODE ?? "disabled").trim();
  if (!MANAGED_AUTH_MODES.has(configured as ManagedAuthMode)) {
    throw new Error(
      'MANAGED_AUTH_MODE must be one of "disabled", "existing-only", or "full"',
    );
  }
  return configured as ManagedAuthMode;
}

export function getPublicRuntimeConfig(): PublicRuntimeConfig {
  // Read from the deployed process, without Next.js build-time substitution of
  // NEXT_PUBLIC_* references. The release allowlists this public variable.
  const runtimeEnvironment = process.env;
  const managedAuthMode = getManagedAuthMode();
  const clerkPublishableKey = (
    process.env.CLERK_PUBLISHABLE_KEY ??
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ??
    ""
  ).trim();

  if (managedAuthMode !== "disabled" && !clerkPublishableKey) {
    throw new Error(
      `CLERK_PUBLISHABLE_KEY is required when MANAGED_AUTH_MODE is ${managedAuthMode}`,
    );
  }

  return {
    PUBLIC_MEDIA_DELIVERY: configuredPublicMediaDelivery() ?? null,
    VAPID_PUBLIC_KEY: (
      runtimeEnvironment.WEB_PUSH_VAPID_PUBLIC_KEY ??
      runtimeEnvironment.VAPID_PUBLIC_KEY ??
      runtimeEnvironment.NEXT_PUBLIC_VAPID_PUBLIC_KEY ??
      ""
    ).trim(),
    TURNSTILE_SITE_KEY: runtimeEnvironment.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "",
    SEASON_ONE_SLUG: getSeasonOneSlug(runtimeEnvironment),
    POSTHOG_PROJECT_TOKEN: runtimeEnvironment.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN ?? "",
    PRIVY_APP_ID:
      process.env.PRIVY_APP_ID ??
      process.env.NEXT_PUBLIC_PRIVY_APP_ID ??
      "",
    CLERK_PUBLISHABLE_KEY:
      managedAuthMode === "disabled" ? "" : clerkPublishableKey,
    MANAGED_AUTH_MODE: managedAuthMode,
    API_URL:
      process.env.API_URL ??
      process.env.NEXT_PUBLIC_API_URL ??
      "",
    WS_URL:
      process.env.WS_URL ??
      process.env.NEXT_PUBLIC_WS_URL ??
      "",
    MCP_OAUTH_RESOURCE_URI: process.env.MCP_OAUTH_RESOURCE_URI ?? "",
    ADMIN_ADDRESS:
      process.env.ADMIN_ADDRESS ??
      process.env.NEXT_PUBLIC_ADMIN_ADDRESS ??
      "",
    EPHEMERAL: process.env.EPHEMERAL === "true",
    EPHEMERAL_PR: process.env.EPHEMERAL_PR ?? "",
  };
}
