"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  createElement,
} from "react";
import { captureProductException } from "./product-analytics";
import { setApiBase } from "@/lib/api";
import { setWsBase } from "@/app/games/[slug]/components/use-game-websocket";
import { PublicMediaDeliveryContext } from "./public-media-delivery-context";
import type { PublicMediaDelivery } from "./public-media-delivery";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ManagedAuthMode = "disabled" | "existing-only" | "full";

export interface RuntimeConfig {
  PUBLIC_MEDIA_DELIVERY?: PublicMediaDelivery | null;
  VAPID_PUBLIC_KEY?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  TURNSTILE_SITE_KEY?: string;
  SEASON_ONE_SLUG?: string;
  PRIVY_APP_ID: string;
  CLERK_PUBLISHABLE_KEY: string;
  MANAGED_AUTH_MODE: ManagedAuthMode;
  API_URL: string;
  WS_URL: string;
  MCP_OAUTH_RESOURCE_URI: string;
  ADMIN_ADDRESS: string;
  EPHEMERAL: boolean;
  EPHEMERAL_PR: string;
  ready: boolean;
}

export type PublicRuntimeConfig = Omit<RuntimeConfig, "ready">;

// ---------------------------------------------------------------------------
// Defaults — keep browser transport hostless until runtime config is available.
// ---------------------------------------------------------------------------

const hasLocalDefaults = !!process.env.NEXT_PUBLIC_PRIVY_APP_ID;

const defaults: RuntimeConfig = {
  PUBLIC_MEDIA_DELIVERY: null,
  VAPID_PUBLIC_KEY: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "",
  SEASON_ONE_SLUG: process.env.NEXT_PUBLIC_SEASON_ONE_SLUG ?? "",
  PRIVY_APP_ID: process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "",
  CLERK_PUBLISHABLE_KEY: "",
  MANAGED_AUTH_MODE: "disabled",
  API_URL: process.env.NEXT_PUBLIC_API_URL ?? "",
  WS_URL: process.env.NEXT_PUBLIC_WS_URL ?? "",
  MCP_OAUTH_RESOURCE_URI: process.env.MCP_OAUTH_RESOURCE_URI ?? "",
  ADMIN_ADDRESS: process.env.NEXT_PUBLIC_ADMIN_ADDRESS ?? "",
  EPHEMERAL: false,
  EPHEMERAL_PR: "",
  ready: hasLocalDefaults, // ready immediately in local dev, wait for fetch in Docker
};

function applyRuntimeConfig(config: RuntimeConfig): void {
  if (config.API_URL) setApiBase(config.API_URL);
  if (config.WS_URL) setWsBase(config.WS_URL);
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const RuntimeConfigContext = createContext<RuntimeConfig>(defaults);

export function useRuntimeConfig(): RuntimeConfig {
  return useContext(RuntimeConfigContext);
}

// ---------------------------------------------------------------------------
// Provider — fetches /runtime-config once on mount
// ---------------------------------------------------------------------------

export function RuntimeConfigProvider({
  children,
  initialConfig,
}: {
  children: React.ReactNode;
  initialConfig?: PublicRuntimeConfig;
}) {
  const [config, setConfig] = useState<RuntimeConfig>(() => {
    if (!initialConfig) return defaults;
    return { ...defaults, ...initialConfig, ready: true };
  });

  applyRuntimeConfig(config);

  useEffect(() => {
    let cancelled = false;

    fetch("/runtime-config")
      .then((res) => {
        if (!res.ok) throw new Error(`Config fetch failed: ${res.status}`);
        return res.json() as Promise<RuntimeConfig>;
      })
      .then((data) => {
        if (cancelled) return;
        const nextConfig = { ...data, ready: true };
        setConfig(nextConfig);
        // Push runtime values into imperative modules
        applyRuntimeConfig(nextConfig);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn("[RuntimeConfig] runtime_config_failed");
        captureProductException(err, "runtime_config");
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return createElement(
    RuntimeConfigContext.Provider,
    { value: config },
    createElement(PublicMediaDeliveryContext.Provider, { value: config.PUBLIC_MEDIA_DELIVERY ?? null }, children),
  );
}
