#!/usr/bin/env bun
/**
 * API-backed simulation launcher.
 *
 * Creates, fills, and starts real API games so local CLI evaluation writes to
 * the same Postgres-backed durable run path as the web UI.
 */

import { apiFetch, authHeaders } from "./api-simulation-client";
import { resolveCliApiSession } from "./cli-api-session";
import {
  DEFAULT_MODEL_CATALOG_ID,
  normalizeProviderManifest,
  normalizeReasoningPolicy,
  parseProviderManifestEntry,
  type GameProviderManifest,
  type GameProviderManifestEntry,
  type ModelReasoningPolicy,
} from "./model-catalog";
import type { OpenAIRequestServiceTier } from "./llm-client";
import { resolveFormatManifest, type LaunchFormatId } from "./formats";
import { MAX_NEW_GAME_PLAYERS, MAX_NEW_GAME_ROUNDS, MIN_NEW_GAME_PLAYERS } from "./types";

interface ApiSimArgs {
  apiBaseUrl: string;
  webBaseUrl: string;
  games: number;
  players: number;
  provider: "openai" | "anthropic" | "google" | "xai" | "lm-studio" | "katana" | "meta-muse" | "custom-openai-compatible";
  model?: string;
  modelCatalogId?: string;
  providerManifest?: GameProviderManifest;
  reasoningPolicy?: ModelReasoningPolicy;
  maxRounds: number | "auto";
  visibility: "public" | "unlisted";
  waitForAdvance: boolean;
  advanceTimeoutMs: number;
  pollIntervalMs: number;
  serviceTier: OpenAIRequestServiceTier;
  formatManifest: LaunchFormatId[];
}

interface GameCreateResponse {
  id: string;
  slug?: string;
  gameNumber?: number;
}

interface GameDetailResponse {
  id: string;
  slug?: string;
  status: string;
  currentRound: number;
  currentPhase: string;
  watchState?: {
    eventCursor?: {
      sequence: number;
    };
  };
}

const DEFAULT_API_BASE_URL = "http://127.0.0.1:3000";

export function defaultApiSimulationMaxRounds(playerCount: number): number {
  const normalRoundsToEndgame = Math.max(0, playerCount - 4);
  const endgameRounds = 3;
  const buffer = 2;
  return Math.max(5, normalRoundsToEndgame + endgameRounds + buffer);
}

export function parseArgs(
  argv = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): ApiSimArgs {
  const envMaxRounds = parseMaxRounds(env.INFLUENCE_API_SIM_MAX_ROUNDS);
  let hasExplicitMaxRounds = envMaxRounds !== undefined;
  let sawCliProviderEntry = false;
  let sawCliLegacyModelSelection = false;
  const args: ApiSimArgs = {
    apiBaseUrl: env.INFLUENCE_API_BASE_URL ?? DEFAULT_API_BASE_URL,
    webBaseUrl: env.INFLUENCE_WEB_BASE_URL ?? "http://localhost:3001",
    games: readPositiveInt(env.INFLUENCE_API_SIM_GAMES, 1),
    players: env.INFLUENCE_API_SIM_PLAYERS === undefined
      ? MIN_NEW_GAME_PLAYERS
      : Number(env.INFLUENCE_API_SIM_PLAYERS),
    provider: parseProvider(env.INFLUENCE_API_SIM_PROVIDER) ?? "openai",
    model: env.INFLUENCE_API_SIM_MODEL,
    modelCatalogId: env.INFLUENCE_API_SIM_MODEL_CATALOG_ID,
    providerManifest: parseProviderManifestEnv(env.INFLUENCE_API_SIM_PROVIDER_MANIFEST),
    serviceTier: normalizeServiceTier(env.INFLUENCE_OPENAI_SERVICE_TIER) ?? "flex",
    reasoningPolicy: normalizeReasoningPolicy(env.INFLUENCE_API_SIM_REASONING_POLICY) ?? undefined,
    maxRounds: envMaxRounds ?? 5,
    visibility: "public",
    waitForAdvance: env.INFLUENCE_API_SIM_WAIT_FOR_ADVANCE !== "false",
    advanceTimeoutMs: readPositiveInt(env.INFLUENCE_API_SIM_ADVANCE_TIMEOUT_MS, 120_000),
    pollIntervalMs: readPositiveInt(env.INFLUENCE_API_SIM_POLL_INTERVAL_MS, 3_000),
    formatManifest: resolveFormatManifest(
      env.INFLUENCE_API_SIM_FORMAT_MANIFEST === undefined
        ? undefined
        : env.INFLUENCE_API_SIM_FORMAT_MANIFEST.split(",").map((value) => value.trim()).filter(Boolean),
    ),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--api-url" || arg === "--api-base-url") && next) {
      args.apiBaseUrl = next;
      i++;
    } else if ((arg === "--web-url" || arg === "--web-base-url") && next) {
      args.webBaseUrl = next;
      i++;
    } else if (arg === "--games" && next) {
      args.games = parseInt(next, 10);
      i++;
    } else if (arg === "--players" && next) {
      args.players = Number(next);
      i++;
    } else if (arg === "--provider" && next) {
      if (sawCliProviderEntry) throw new Error("Do not combine --provider-entry with legacy model flags");
      args.providerManifest = undefined;
      sawCliLegacyModelSelection = true;
      args.provider = parseProvider(next) ?? args.provider;
      i++;
    } else if (arg === "--model" && next) {
      if (sawCliProviderEntry) throw new Error("Do not combine --provider-entry with legacy model flags");
      args.providerManifest = undefined;
      sawCliLegacyModelSelection = true;
      args.model = next;
      i++;
    } else if ((arg === "--model-catalog" || arg === "--model-catalog-id") && next) {
      if (sawCliProviderEntry) throw new Error("Do not combine --provider-entry with legacy model flags");
      args.providerManifest = undefined;
      sawCliLegacyModelSelection = true;
      args.modelCatalogId = next;
      i++;
    } else if (arg === "--provider-entry" && next) {
      if (sawCliLegacyModelSelection) {
        throw new Error("Do not combine --provider-entry with legacy model flags");
      }
      if (!sawCliProviderEntry) {
        args.providerManifest = [];
        sawCliProviderEntry = true;
      }
      args.providerManifest = [
        ...(args.providerManifest ?? []),
        parseProviderEntry(next),
      ];
      i++;
    } else if (arg === "--flex") {
      args.serviceTier = "flex";
    } else if (arg === "--standard" || arg === "--no-flex") {
      args.serviceTier = "auto";
    } else if ((arg === "--reasoning-policy" || arg === "--thinking-depth") && next) {
      if (sawCliProviderEntry) throw new Error("Do not combine --provider-entry with legacy model flags");
      args.providerManifest = undefined;
      sawCliLegacyModelSelection = true;
      const policy = normalizeReasoningPolicy(next);
      if (policy) args.reasoningPolicy = policy;
      i++;
    } else if (arg === "--max-rounds" && next) {
      args.maxRounds = parseMaxRounds(next) ?? args.maxRounds;
      hasExplicitMaxRounds = true;
      i++;
    } else if (arg === "--visibility" && next) {
      args.visibility = parseVisibility(next) ?? args.visibility;
      i++;
    } else if ((arg === "--formats" || arg === "--format-manifest") && next !== undefined) {
      args.formatManifest = resolveFormatManifest(
        next.split(",").map((value) => value.trim()).filter(Boolean),
      );
      i++;
    } else if (arg === "--no-wait-for-advance") {
      args.waitForAdvance = false;
    } else if (arg === "--advance-timeout-ms" && next) {
      args.advanceTimeoutMs = parseInt(next, 10);
      i++;
    } else if (arg === "--poll-interval-ms" && next) {
      args.pollIntervalMs = parseInt(next, 10);
      i++;
    } else if (arg === "--standard" || arg === "--no-flex") {
      args.serviceTier = "auto";
    } else if (arg === "--flex") {
      args.serviceTier = "flex";
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }
  }

  if (!Number.isFinite(args.games) || args.games < 1) throw new Error("--games must be a positive integer");
  if (
    !Number.isInteger(args.players)
    || args.players < MIN_NEW_GAME_PLAYERS
    || args.players > MAX_NEW_GAME_PLAYERS
  ) {
    throw new Error(
      `--players must be an integer between ${MIN_NEW_GAME_PLAYERS} and ${MAX_NEW_GAME_PLAYERS}`,
    );
  }
  if (!hasExplicitMaxRounds) {
    args.maxRounds = defaultApiSimulationMaxRounds(args.players);
  }
  if (typeof args.maxRounds === "number" && args.maxRounds > MAX_NEW_GAME_ROUNDS) {
    throw new Error(`--max-rounds cannot exceed the new-game API limit of ${MAX_NEW_GAME_ROUNDS}`);
  }
  if (args.providerManifest) {
    args.providerManifest = normalizeProviderManifest(args.providerManifest);
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const sessionToken = await resolveCliApiSession({
    apiOrigin: args.apiBaseUrl,
    webOrigin: args.webBaseUrl,
    requiredPermissions: ["create_game", "fill_game", "start_game"],
  });
  const providerManifest = args.providerManifest ?? normalizeProviderManifest([{
    catalogId: args.modelCatalogId ?? catalogIdFromProviderAndModel(args.provider, args.model),
    ...(args.reasoningPolicy && { reasoningPolicy: args.reasoningPolicy }),
  }]);
  const launched: GameCreateResponse[] = [];

  for (let index = 0; index < args.games; index++) {
    const game = await createGame(args, sessionToken, providerManifest);
    launched.push(game);
    await fillGame(args.apiBaseUrl, sessionToken, game.id);
    await startGame(args.apiBaseUrl, sessionToken, game.id);
    console.log(`Started API game ${game.slug ?? game.id} (${game.id}) with ${providerManifest.map((entry) => entry.catalogId).join(" -> ")}`);
  }

  if (args.waitForAdvance) {
    await Promise.all(launched.map((game) => waitForGameAdvance(args, game.id)));
  }

  console.log("API-backed simulation launch complete:");
  for (const game of launched) {
    console.log(`- ${new URL(`/games/${game.slug ?? game.id}`, args.apiBaseUrl).toString()} (${game.id})`);
  }
}

async function createGame(
  args: ApiSimArgs,
  sessionToken: string,
  providerManifest: GameProviderManifest,
): Promise<GameCreateResponse> {
  return apiFetch<GameCreateResponse>(args.apiBaseUrl, "/api/games", {
    method: "POST",
    headers: authHeaders(sessionToken),
    body: JSON.stringify(buildGameCreateBody(args, providerManifest)),
  });
}

export function buildGameCreateBody(
  args: ApiSimArgs,
  manifestOrCatalogId?: GameProviderManifest | string,
) {
  const providerManifest = Array.isArray(manifestOrCatalogId)
    ? normalizeProviderManifest(manifestOrCatalogId)
    : args.providerManifest
      ?? normalizeProviderManifest([{
        catalogId: manifestOrCatalogId
          ?? args.modelCatalogId
          ?? catalogIdFromProviderAndModel(args.provider, args.model),
        ...(args.reasoningPolicy && { reasoningPolicy: args.reasoningPolicy }),
      }]);
  return {
    playerCount: args.players,
    providerManifest,
    maxRounds: args.maxRounds,
    visibility: args.visibility,
    fillStrategy: "balanced",
    serviceTier: args.serviceTier,
    formatManifest: [...args.formatManifest],
  };
}

function parseProviderManifestEnv(value: string | undefined): GameProviderManifest | undefined {
  if (!value?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("INFLUENCE_API_SIM_PROVIDER_MANIFEST must be valid JSON");
  }
  return normalizeProviderManifest(parsed);
}

export function parseProviderEntry(value: string): GameProviderManifestEntry {
  return parseProviderManifestEntry(value);
}

function normalizeServiceTier(value: string | undefined): "flex" | "auto" | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "flex") return "flex";
  if (normalized === "auto" || normalized === "standard" || normalized === "default") return "auto";
  return undefined;
}

async function fillGame(apiBaseUrl: string, sessionToken: string, gameId: string): Promise<void> {
  await apiFetch(apiBaseUrl, `/api/games/${gameId}/fill`, {
    method: "POST",
    headers: authHeaders(sessionToken),
  });
}

async function startGame(apiBaseUrl: string, sessionToken: string, gameId: string): Promise<void> {
  await apiFetch(apiBaseUrl, `/api/games/${gameId}/start`, {
    method: "POST",
    headers: authHeaders(sessionToken),
  });
}

async function waitForGameAdvance(args: ApiSimArgs, gameId: string): Promise<void> {
  const deadline = Date.now() + args.advanceTimeoutMs;
  while (Date.now() < deadline) {
    const detail = await apiFetch<GameDetailResponse>(args.apiBaseUrl, `/api/games/${gameId}`);
    const sequence = detail.watchState?.eventCursor?.sequence ?? 0;
    if (detail.status === "in_progress" && sequence > 0) {
      console.log(`Game ${detail.slug ?? gameId} advanced to ${detail.currentPhase} round ${detail.currentRound} (event ${sequence})`);
      return;
    }
    if (detail.status === "suspended" || detail.status === "cancelled" || detail.status === "completed") {
      throw new Error(`Game ${detail.slug ?? gameId} stopped before advancing: ${detail.status}`);
    }
    await sleep(args.pollIntervalMs);
  }
  throw new Error(`Timed out waiting for game ${gameId} to advance`);
}

export function catalogIdFromProviderAndModel(
  provider: ApiSimArgs["provider"],
  model: string | undefined,
): string {
  if (model) return `${provider}:${model}`;
  if (provider === "lm-studio") {
    throw new Error("--model is required for --provider lm-studio");
  }
  if (provider === "katana") return "katana:deepseek-v4-flash";
  if (provider === "xai") return "xai:grok-4.3";
  if (provider === "anthropic") return "anthropic:claude-haiku-5-5";
  if (provider === "google") return "google:gemini-3.5-flash-lite";
  if (provider === "meta-muse") return "meta-muse:muse-spark-1.3-contributor";
  if (provider === "custom-openai-compatible") {
    throw new Error("--model is required for --provider custom-openai-compatible");
  }
  return DEFAULT_MODEL_CATALOG_ID;
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseMaxRounds(value: string | undefined): number | "auto" | undefined {
  if (!value) return undefined;
  if (value === "auto") return "auto";
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseProvider(value: string | undefined): ApiSimArgs["provider"] | undefined {
  if (value === "openai" || value === "anthropic" || value === "google" || value === "xai" || value === "lm-studio" || value === "katana" || value === "meta-muse" || value === "custom-openai-compatible") {
    return value;
  }
  return undefined;
}

function parseVisibility(value: string | undefined): ApiSimArgs["visibility"] | undefined {
  if (value === undefined) return undefined;
  if (value === "public" || value === "unlisted") return value;
  throw new Error("Visibility must be public or unlisted");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp(): void {
  console.log(`Usage:
  bun run simulate:api -- --provider lm-studio --model <lm-studio-model-id>
  bun run simulate:api -- --provider katana --model deepseek-v4-flash
  bun run simulate:api -- --provider anthropic --model claude-haiku-5-5
  bun run simulate:api -- --provider xai --model grok-4.3
  bun run simulate:api -- \\
    --provider-entry openai:gpt-6-luna,reasoning=action-policy \\
    --provider-entry katana:glm-5-2,reasoning=action-policy,max-calls=24 \\
    --provider-entry xai:grok-4.5,reasoning=medium,max-calls=12
  bun run simulate:api -- --standard  # opt out of hosted OpenAI Flex

Defaults:
  --visibility public (use --visibility unlisted explicitly to omit public discovery)
  --max-rounds scales with player count for short API smoke games (6 players -> 7)

Auth:
  Reuses a checked API session shared with local replay export; opens browser sign-in when needed.
  --web-base-url selects the House sign-in origin (default http://localhost:3001).
  INFLUENCE_API_SESSION_TOKEN supplies an explicit session for unattended tooling.
`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
