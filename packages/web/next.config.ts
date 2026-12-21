import type { NextConfig } from "next";
import { join } from "node:path";
import { createRequire } from "node:module";
import { withPostHogConfig } from "@posthog/nextjs-config";
import {
  buildEmbedReplayFrameAncestorsCsp,
  buildLegacyPlayerCardFrameAncestorsCsp,
  buildMcpEmbedFrameAncestorsCsp,
} from "./src/lib/embed-origins";

const nextConfig: NextConfig = {
  // Social clients must see launch metadata in the initial head, including unknown
  // Mini App crawlers. Use the same delivery for browsers to avoid UA cache splits.
  htmlLimitedBots: /.*/,
  // Keep the authenticated browser harness from taking the local dev server's lock.
  distDir: process.env.NEXT_PUBLIC_E2E_AUTH === "true" ? ".next/e2e" : ".next",
  // The dev-tools badge covers native replay controls in small browser fixtures.
  ...(process.env.NEXT_PUBLIC_E2E_AUTH === "true" ? { devIndicators: false as const } : {}),
  // Transpile Privy + wagmi packages as needed
  transpilePackages: [],
  outputFileTracingIncludes: {
    "/rules": ["../../docs/rules-page-content.md", "../../docs/werewolf-rules-page-content.md"],
    "/sitemap.xml": ["./content/updates/*.md"],
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "assets.thehouse.game" },
      { protocol: "https", hostname: "assets-staging.thehouse.game" },
      {
        protocol: "https",
        hostname: "**.linodeobjects.com",
      },
    ],
  },
  // Standalone output for Docker deployments only
  ...(process.env.DOCKER_BUILD === "1" ? { output: "standalone" as const } : {}),
  async redirects() {
    return [{ source: "/favicon.ico", destination: "/logo.png", permanent: true }];
  },
  async headers() {
    const extraOrigins = process.env.EMBED_FRAME_ANCESTORS;
    const replayEmbedHeaders = [
      { key: "Content-Security-Policy", value: buildEmbedReplayFrameAncestorsCsp(extraOrigins) },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    ];
    const legacyEmbedHeaders = [
      { key: "Content-Security-Policy", value: buildLegacyPlayerCardFrameAncestorsCsp(extraOrigins) },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    ];
    const mcpEmbedHeaders = [
      { key: "Content-Security-Policy", value: buildMcpEmbedFrameAncestorsCsp() },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    ];
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
        ],
      },
      {
        source: "/static/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
        ],
      },
      {
        source: "/onboarding/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
        ],
      },
      {
        // Protect all non-embed pages against clickjacking. Exclude /embed/*,
        // static Next/edge assets, proxied API paths, and /discord/callback (which
        // sets its own strict script-hash CSP + X-Frame-Options).
        source: "/((?!embed(?:/|$)|discord/callback(?:/|$)|_next(?:/|$)|static(?:/|$)|api(?:/|$)).*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
      {
        source: "/embed/:path*",
        headers: legacyEmbedHeaders,
      },
      {
        source: "/embed",
        headers: replayEmbedHeaders,
      },
      {
        source: "/embed/games/:slug/replay",
        headers: replayEmbedHeaders,
      },
      {
        source: "/embed/featured",
        headers: replayEmbedHeaders,
      },
      {
        source: "/embed/mcp",
        headers: mcpEmbedHeaders,
      },
      {
        source: "/embed/mcp/:path*",
        headers: mcpEmbedHeaders,
      },
    ];
  },
  // Proxy /api/* to the API server in dev/test (in production Caddy handles this).
  // Uses API_BACKEND_URL (not NEXT_PUBLIC_API_URL) to avoid self-referencing loops.
  async rewrites() {
    const backendUrl =
      process.env.API_BACKEND_URL ?? "http://127.0.0.1:3000";
    return [
      {
        source: "/api/:path*",
        destination: `${backendUrl}/api/:path*`,
      },
      {
        source: "/health",
        destination: `${backendUrl}/health`,
      },
    ];
  },
};

// Main release images upload maps for the exact compiled chunks they ship.
// Local/PR builds never need upload credentials or publish source maps.
const uploadSourceMaps = process.env.POSTHOG_UPLOAD_SOURCEMAPS === "1";
if (uploadSourceMaps && !/^[a-f0-9]{40}$/.test(process.env.NEXT_PUBLIC_GIT_SHA ?? "")) {
  throw new Error("PostHog release requires a full NEXT_PUBLIC_GIT_SHA");
}
const posthogConfig = uploadSourceMaps ? withPostHogConfig(nextConfig, {
  // The plugin otherwise resolves webpack-plugin's older transitive CLI.
  cliBinaryPath: createRequire(import.meta.url).resolve("@posthog/cli/run-posthog-cli.js"),
  personalApiKey: process.env.POSTHOG_PERSONAL_API_KEY ?? "",
  projectId: "671431",
  host: "https://us.posthog.com",
  sourcemaps: {
    enabled: true,
    releaseName: "the-house-web",
    releaseVersion: process.env.NEXT_PUBLIC_GIT_SHA,
    deleteAfterUpload: true,
  },
}) : nextConfig;

// The plugin scans the entire distDir by default, including Turbopack build-tool
// chunks without debug IDs. Our error tracking collects browser frames only.
// v1.11.2 returns an async config factory despite declaring NextConfig.
type ConfigFactory = (phase: string, context: { defaultConfig: NextConfig }) => Promise<NextConfig>;
export default uploadSourceMaps ? async (phase: string, context: { defaultConfig: NextConfig }) => {
  const config = await (posthogConfig as unknown as ConfigFactory)(phase, context);
  const upload = config.compiler?.runAfterProductionCompile;
  if (!upload) throw new Error("PostHog source-map compiler hook is missing");
  config.compiler = {
    ...config.compiler,
    runAfterProductionCompile: build => upload({ ...build, distDir: join(build.distDir, "static") }),
  };
  return config;
} : nextConfig;
