import { afterEach, describe, expect, it } from "bun:test";
import { getPublicRuntimeConfig } from "@/lib/server-runtime-config";

const managedAuthEnvKeys = [
  "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN",
  "NEXT_PUBLIC_SEASON_ONE_SLUG",
  "SEASON_ONE_SLUG",
  "WEB_BASE_URL",
  "NODE_ENV",
  "MANAGED_AUTH_MODE",
  "CLERK_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "CLERK_JWT_KEY",
  "API_URL",
  "NEXT_PUBLIC_API_URL",
  "WS_URL",
  "NEXT_PUBLIC_WS_URL",
  "MCP_OAUTH_RESOURCE_URI",
] as const;

const originalEnv = Object.fromEntries(
  managedAuthEnvKeys.map((key) => [key, process.env[key]]),
);

const envMap = process.env as Record<string, string | undefined>;

afterEach(() => {
  for (const key of managedAuthEnvKeys) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete envMap[key];
    } else {
      envMap[key] = value;
    }
  }
});

describe("managed authentication public runtime config", () => {
  it("reads the public analytics token from the current runtime environment", () => {
    process.env.MANAGED_AUTH_MODE = "disabled";
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "phc_first";
    expect(getPublicRuntimeConfig().POSTHOG_PROJECT_TOKEN).toBe("phc_first");
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "phc_second";
    expect(getPublicRuntimeConfig().POSTHOG_PROJECT_TOKEN).toBe("phc_second");
  });
  it("defaults to disabled without requiring or exposing Clerk credentials", () => {
    for (const key of managedAuthEnvKeys) delete process.env[key];

    const config = getPublicRuntimeConfig();

    expect(config.MANAGED_AUTH_MODE).toBe("disabled");
    expect(config.CLERK_PUBLISHABLE_KEY).toBe("");
    expect(config).not.toHaveProperty("CLERK_SECRET_KEY");
    expect(config).not.toHaveProperty("CLERK_JWT_KEY");
  });

  it("uses hostless browser transports until runtime configuration supplies an origin", () => {
    for (const key of managedAuthEnvKeys) delete process.env[key];

    const config = getPublicRuntimeConfig();

    expect(config.API_URL).toBe("");
    expect(config.WS_URL).toBe("");
    expect(config.MCP_OAUTH_RESOURCE_URI).toBe("");
  });

  it("exposes the canonical MCP OAuth resource URI", () => {
    process.env.MCP_OAUTH_RESOURCE_URI = "https://thehouse.game/mcp";

    expect(getPublicRuntimeConfig().MCP_OAUTH_RESOURCE_URI).toBe(
      "https://thehouse.game/mcp",
    );
  });

  it("exposes only the publishable key and mode when managed auth is enabled", () => {
    process.env.MANAGED_AUTH_MODE = "full";
    process.env.CLERK_PUBLISHABLE_KEY = "pk_test_public";
    process.env.CLERK_SECRET_KEY = "sk_test_private";
    process.env.CLERK_JWT_KEY = "private-pem";

    const config = getPublicRuntimeConfig();

    expect(config.MANAGED_AUTH_MODE).toBe("full");
    expect(config.CLERK_PUBLISHABLE_KEY).toBe("pk_test_public");
    expect(JSON.stringify(config)).not.toContain("sk_test_private");
    expect(JSON.stringify(config)).not.toContain("private-pem");
  });

  it("rejects unknown managed-auth modes", () => {
    process.env.MANAGED_AUTH_MODE = "surprise";

    expect(() => getPublicRuntimeConfig()).toThrow(
      'MANAGED_AUTH_MODE must be one of "disabled", "existing-only", or "full"',
    );
  });

  it("requires a publishable key for existing-only and full modes", () => {
    process.env.MANAGED_AUTH_MODE = "existing-only";
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

    expect(() => getPublicRuntimeConfig()).toThrow(
      "CLERK_PUBLISHABLE_KEY is required when MANAGED_AUTH_MODE is existing-only",
    );
  });

  it("resolves SEASON_ONE_SLUG per environment and honors explicit env overrides", () => {
    process.env.MANAGED_AUTH_MODE = "disabled";
    delete envMap.NEXT_PUBLIC_SEASON_ONE_SLUG;
    delete envMap.SEASON_ONE_SLUG;

    envMap.NODE_ENV = "production";
    envMap.WEB_BASE_URL = "https://thehouse.game";
    expect(getPublicRuntimeConfig().SEASON_ONE_SLUG).toBe("season-1-3588af22");

    envMap.WEB_BASE_URL = "https://staging.thehouse.game";
    expect(getPublicRuntimeConfig().SEASON_ONE_SLUG).toBe("season-1-d9cf369a");

    envMap.WEB_BASE_URL = "http://localhost:3001";
    expect(getPublicRuntimeConfig().SEASON_ONE_SLUG).toBe("season-1-6e8dbd36");

    delete envMap.WEB_BASE_URL;
    envMap.NODE_ENV = "development";
    expect(getPublicRuntimeConfig().SEASON_ONE_SLUG).toBe("season-1-6e8dbd36");

    envMap.NEXT_PUBLIC_SEASON_ONE_SLUG = "season-1-custom99";
    expect(getPublicRuntimeConfig().SEASON_ONE_SLUG).toBe("season-1-custom99");
  });
});
