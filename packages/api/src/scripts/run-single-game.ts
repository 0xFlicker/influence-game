import { and, asc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { closeDB, createDB, resolveDatabaseUrl, schema, waitForDatabaseReady, type DrizzleDB } from "../db/index.js";
import {
  hasCloudWsConnections,
  isCloudWsPushActive,
  pushToGameWsConnections,
} from "../lib/aws-dynamodb-ws.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import type { AudioProvider } from "../services/audio-provider.js";
import { runAudioTrack } from "../services/audio-tracks.js";
import { enqueueAsyncJobIfConfigured } from "../services/cloud-job-dispatcher.js";
import { launchExactGameLocally } from "../services/game-launch.js";
import { abortAllGames, waitForGameCompletion } from "../services/game-lifecycle.js";
import {
  getDueGamePublicationHead,
  readDueGamePublications,
} from "../services/game-publications.js";
import { viewerGameAvailable } from "../services/game-visibility.js";
import { getGameWatchState } from "../services/game-watch-state.js";

export interface SingleGameRunOutcome {
  gameId: string;
  finalStatus: string | null;
  providerRetryReadyAt: string | null;
}

function parseGameId(argv: string[], env: NodeJS.ProcessEnv): string {
  const flagIdx = argv.indexOf("--game-id");
  const fromFlag = flagIdx >= 0 ? argv[flagIdx + 1] : undefined;
  const inline = argv.find((arg) => arg.startsWith("--game-id="))?.slice("--game-id=".length);
  const candidate = (fromFlag ?? inline ?? env.GAME_ID ?? "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)) {
    throw new Error("A valid UUID GAME_ID or --game-id=<uuid> is required");
  }
  return candidate.toLowerCase();
}

export async function startSingleGamePublicationPusher(db: DrizzleDB, gameId: string) {
  if (!isCloudWsPushActive()) {
    return {
      async drainRemainingAndStop(_aborted: boolean) {},
    };
  }

  let cursor = await getDueGamePublicationHead(db, gameId);
  let lastWatchStateSequence = -1;
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const pushWatchStateSnapshot = async (force = false) => {
    if (!force && lastWatchStateSequence === cursor) return;
    if (!(await hasCloudWsConnections(gameId))) return;
    if (!(await viewerGameAvailable(db, gameId))) return;
    const state = await getGameWatchState(db, gameId);
    if (!state) return;
    await pushToGameWsConnections(
      gameId,
      JSON.stringify({
        type: "watch_state",
        state,
        throughPublicationSequence: cursor,
      }),
    );
    lastWatchStateSequence = cursor;
  };

  const flushOnce = async () => {
    if (!(await viewerGameAvailable(db, gameId))) return;
    let pushedPublications = false;
    while (!stopped) {
      const batch = await readDueGamePublications(db, gameId, {
        afterPublicationSequence: cursor,
        limit: 100,
      });
      if (batch.length === 0) break;
      for (const publication of batch) {
        const delivery = await pushToGameWsConnections(gameId, JSON.stringify(publication));
        if (delivery.failed > 0) {
          throw new Error(
            `Undelivered WebSocket publication ${publication.publicationSequence} for ${gameId} (${delivery.failed} unrecovered connection(s))`,
          );
        }
        cursor = publication.publicationSequence;
        pushedPublications = true;
      }
      if (batch.length < 100) break;
    }
    if (pushedPublications) {
      await pushWatchStateSnapshot();
    }
  };

  const triggerFlush = () => {
    if (stopped || inFlight) return inFlight ?? Promise.resolve();
    inFlight = flushOnce()
      .catch((error) => {
        console.warn("[run-single-game] Live publication push failed", {
          gameId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const timer = setInterval(() => {
    void triggerFlush();
  }, 250);
  timer.unref();

  return {
    async drainRemainingAndStop(aborted: boolean) {
      clearInterval(timer);
      await inFlight;
      if (!aborted) {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          await flushOnce();
          const [upcoming] = await db
            .select({ availableAt: schema.gamePublications.availableAt })
            .from(schema.gamePublications)
            .where(
              and(
                eq(schema.gamePublications.gameId, gameId),
                gt(schema.gamePublications.publicationSequence, cursor),
                isNotNull(schema.gamePublications.availableAt),
              ),
            )
            .orderBy(asc(schema.gamePublications.publicationSequence))
            .limit(1);
          if (!upcoming?.availableAt) break;
          const waitMs = Math.min(2_000, Math.max(50, Date.parse(upcoming.availableAt) - Date.now()));
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        await pushWatchStateSnapshot(true);
      }
      stopped = true;
    },
  };
}

export function startSingleGameAudioWorker(
  db: DrizzleDB,
  gameId: string,
  options: { pollMs?: number; provider?: AudioProvider } = {},
) {
  const controller = new AbortController();
  let pending: Promise<void> | null = null;
  const tick = () => {
    if (controller.signal.aborted || pending) return;
    pending = (async () => {
      while (!controller.signal.aborted) {
        const [track] = await db
          .select({ id: schema.gameAudioTracks.id })
          .from(schema.gameAudioTracks)
          .where(
            and(
              eq(schema.gameAudioTracks.gameId, gameId),
              eq(schema.gameAudioTracks.mode, "live"),
              eq(schema.gameAudioTracks.active, true),
              sql`(${schema.gameAudioTracks.status} = 'queued' OR (${schema.gameAudioTracks.status} = 'running' AND ${schema.gameAudioTracks.leaseExpiresAt} < now()))`,
            ),
          )
          .limit(1);
        if (!track) break;
        const claimed = await runAudioTrack(db, options.provider, controller.signal, track.id);
        if (!claimed) break;
      }
    })()
      .catch((error) => {
        if (!controller.signal.aborted) {
          console.warn("[run-single-game] Live audio worker iteration failed", {
            gameId,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      })
      .finally(() => {
        pending = null;
      });
  };
  const timer = setInterval(tick, options.pollMs ?? 500);
  timer.unref();
  tick();
  return {
    async stop() {
      clearInterval(timer);
      controller.abort();
      await pending;
    },
  };
}

export async function runSingleGameWorker(gameId: string): Promise<SingleGameRunOutcome> {
  await loadSsmEnvironmentIfConfigured();
  const databaseUrl = resolveDatabaseUrl();
  const db = createDB(databaseUrl);

  let stopping = false;
  const handleSignal = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(`[run-single-game] Received ${signal} for ${gameId}; relinquishing lease cleanly`);
    void abortAllGames();
  };
  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  process.once("SIGINT", () => handleSignal("SIGINT"));

  let publicationPusher: Awaited<ReturnType<typeof startSingleGamePublicationPusher>> | null = null;
  let audioWorker: ReturnType<typeof startSingleGameAudioWorker> | null = null;
  try {
    await waitForDatabaseReady(db);
    publicationPusher = await startSingleGamePublicationPusher(db, gameId);
    audioWorker = startSingleGameAudioWorker(db, gameId);
    await launchExactGameLocally(db, gameId);
    await waitForGameCompletion(gameId);
    await audioWorker.stop();
    audioWorker = null;
    await publicationPusher.drainRemainingAndStop(stopping);
    publicationPusher = null;

    const [finalRow] = await db
      .select({ status: schema.games.status, config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, gameId));

    let providerRetryReadyAt: string | null = null;
    if (finalRow?.config) {
      try {
        const parsed = JSON.parse(finalRow.config) as {
          providerRetry?: { readyAt?: unknown } | null;
        };
        if (typeof parsed.providerRetry?.readyAt === "string") {
          providerRetryReadyAt = parsed.providerRetry.readyAt;
        }
      } catch {
        providerRetryReadyAt = null;
      }
    }

    if (finalRow?.status === "completed") {
      await enqueueAsyncJobIfConfigured("house_cut", gameId).catch(() => false);
      await enqueueAsyncJobIfConfigured("discord_announcement", gameId).catch(() => false);
    }

    return {
      gameId,
      finalStatus: finalRow?.status ?? null,
      providerRetryReadyAt,
    };
  } finally {
    await audioWorker?.stop().catch(() => {});
    await publicationPusher?.drainRemainingAndStop(true).catch(() => {});
    await closeDB(databaseUrl);
  }
}

if (import.meta.main) {
  let gameId = "unknown";
  try {
    gameId = parseGameId(process.argv.slice(2), process.env);
    const outcome = await runSingleGameWorker(gameId);
    console.info(JSON.stringify({ ok: true, component: "single-game-worker", ...outcome }));
    process.exit(0);
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        component: "single-game-worker",
        gameId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  }
}
