import { createPuzzlerLibraryRoutes } from "./routes/puzzler-library";
import { startPuzzlerLibraryWorker } from "./services/puzzler/library-worker";
import { createPuzzlerRoutes } from "./routes/puzzler";
import { randomUUID } from "node:crypto";
import { FAILURE_HEADER, REQUEST_ID_HEADER, operationalError } from "@influence/engine/operational-errors";
import { requestDiagnostics } from "./middleware/request-diagnostics.js";
import { HTTPException } from "hono/http-exception";
import { pruneSignupCredentials } from "./services/signup-admission.js";
import { pruneExpiredWebRefreshTokens } from "./services/web-session-refresh.js";
import { processAccountDeletionTask } from "./services/account-deletion-worker.js";
import {
  conversionDeliveryEnvFromProcess,
  reconcileSignupConversions,
  deliverPendingConversions,
} from "./services/campaign-conversions.js";
import { createDiscordAgentRoutes } from "./routes/discord-agent.js";
import { createDiscordRoutes } from "./routes/discord.js";
import { createNotificationRoutes } from "./routes/notifications.js";
import { createWatchRoutes } from "./routes/watch.js";
import { isCloudWatchStateActive } from "./lib/aws-dynamodb-watch-state.js";
import { fireAndForgetAsyncJob } from "./services/cloud-job-dispatcher.js";
import {
  createEdgeOriginGuardMiddleware,
  createLambdaSqsEventRoutes,
  shouldEnableLambdaSqsEventsRoute,
  validateLambdaGatewayEdgeSecretConfig,
} from "./routes/lambda-sqs-events.js";
import {
  createCloudWsRoutes,
} from "./routes/ws-cloud.js";
import { startCharacterReferenceWorker } from "./services/character-reference-jobs.js";
import { restoreLocalChampionshipSchedules, stopLocalChampionshipTimers } from "./services/championship-scheduling.js";
import { createGameRetryRoutes } from "./routes/game-retry.js";
import { processChampionshipArtwork } from "./services/championship-artwork.js";
import { createChampionshipRoutes } from "./routes/championships.js";
import { createAudioRoutes } from "./routes/audio.js";
import { startAudioWorker } from "./services/audio-tracks.js";
import { createHouseShareRoutes } from "./routes/house-share-links.js";
import { localTaskBudgetPath, localTaskBudgetIdentity } from "@influence/engine";
import { createCharacterCutoutRoutes } from "./routes/character-cutouts.js";
import { startCharacterCutoutDispatcher } from "./services/character-cutout-dispatcher.js";
import { renderExecutionConfig } from "@influence/engine/render-execution-config";
import { startRenderWakeDispatcher } from "./services/postgame-media-execution.js";
import { startHouseCutWorker } from "./services/house-cut-worker.js";
import { startAgentScreeningWorker } from "./services/agent-screening-worker.js";
import { checkLocalAwsOidcProfileOnStartup, isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";
import { createAgentScreeningProvider } from "./services/agent-screening-provider.js";
import { isViewerGame, viewerGameAvailable } from "./services/game-visibility.js";
import { createWerewolfAdminRoutes } from "./routes/werewolf-admin.js";
import { createGameEntryRoutes } from "./routes/game-entries.js";
import { createWerewolfRoutes } from "./routes/werewolf.js";
import { createGameAssetRoutes } from "./routes/game-assets.js";
import { createAccountInferenceRoutes } from "./routes/account-inference.js";
import { createBillingRoutes } from "./routes/billing.js";
import { createCustomGameRoutes } from "./routes/custom-games.js";
import { createAgentMemoryRoutes } from "./routes/agent-memory.js";
import {
  createOpenAIAgentMemoryCompactionProvider,
  startAgentMemoryCompactionWorker,
} from "./services/agent-memory.js";
import { createModelPolicyRoutes } from "./routes/model-policy.js";
import { createProductionUpgradeRoutes } from "./routes/production-upgrade.js";
import { createModerationRoutes } from "./routes/moderation.js";
import { startEpisodeWorker } from "./services/episode-presentation.js";
import { startVisualMediaWorker } from "./services/visual-media-worker.js";
import { startLocalRenderPrepareDispatcher } from "./services/production-render-order.js";
import { configuredAsyncJobsQueueUrl } from "./services/cloud-job-dispatcher.js";
/**
 * Influence Game — HTTP API Server
 *
 * Bun + Hono server with WebSocket support for live game observation.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { eq, or } from "drizzle-orm";
import { createDB, isTransientDatabaseWakeError, schema } from "./db/index.js";
import { isAwsDbSecretConfigured } from "./lib/aws-db-credentials.js";
import {
  DATABASE_STATE_HEADER,
  authStateUnavailableResponse,
  createDatabaseWakeController,
  databaseWakingResponse,
} from "./middleware/database-wake.js";
import { isDynamoAuthUnavailableError } from "./lib/aws-dynamodb-auth-state.js";
import { calculateMigrationSet, runMigrations } from "./db/migrate.js";
import { seedRBAC } from "./db/rbac-seed.js";
import { createGameRoutes } from "./routes/games.js";
import { createPublicGamesPageRoutes } from "./routes/public-games-page.js";
import { PROJECTION_HEADER } from "./lib/public-projection-http.js";
import { flushPendingPublicProjectionRefreshes } from "./services/public-read-projections.js";
import { flushPendingCardPortraitWarms } from "./services/game-card-portraits.js";
import { createProviderModelRoutes } from "./routes/provider-models.js";
import {
  createAuthRoutes,
  readManagedAuthMode,
  readPrivyCompatibilityBridgeEnabled,
  type ManagedAuthMode,
} from "./routes/auth.js";
import { createMcpOAuthRoutes } from "./routes/mcp-oauth.js";
import { createMcpRoutes } from "./routes/mcp.js";
import { createAnonymousAgentCreationRoutes } from "./routes/anonymous-agent-creation.js";
import { createVisualReplayProductionRoutes } from "./routes/visual-replay-production.js";
import {createProductionStudioRoutes} from "./routes/production-studio.js";
import {createRenderJobRoutes} from "./routes/render-jobs.js";
import {configureLocalRenderJobs} from "./services/render-jobs.js";
import { createAgentProfileRoutes } from "./routes/agent-profiles.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createFreeQueueRoutes } from "./routes/free-queue.js";
import { createCampaignAttributionRoutes } from "./routes/campaign-attribution.js";
import { createUploadRoutes } from "./routes/upload.js";
import { createProfileRoutes } from "./routes/profile.js";
import { createCognitiveArtifactRoutes } from "./routes/cognitive-artifacts.js";
import { createWatchIntelligenceRoutes } from "./routes/watch-intelligence.js";
import { createOwnerLearningRoutes } from "./routes/owner-learning.js";
import { createPostgameMediaWorkerRoutes } from "./routes/postgame-media-worker.js";
import { createSeasonRoutes } from "./routes/seasons.js";
import { createPublicPlayerRoutes } from "./routes/public-players.js";
import { createDeploymentControlRoutes } from "./routes/deployment-control.js";
import { getStorageStatus } from "./lib/storage.js";
import { getGameWatchState } from "./services/game-watch-state.js";
import { createSharedGameWorkerLifecycleCoordinator } from "./services/durable-kernel/worker-shutdown.js";
import { abortAllGames, isGameRunning, startGame } from "./services/game-lifecycle.js";
import { adoptInProgressDurableGamesOnStartup } from "./services/startup-durable-games.js";
import { preparePendingCompletionSettlementsOnStartup } from "./services/game-completion-settlement.js";
import { reconcileCompletedPostgameMedia } from "./services/postgame-media-coordinator.js";
import { assertRuntimeDeploymentSha } from "./services/legal-acceptance.js";
import {
  broadcastGamePublication,
  flushPendingCloudWsPushes,
  setServer,
  handleOpen,
  handleClose,
  parseAfterPublicationSequence,
  sendGamePublication,
  sendWatchState,
  type WsConnectionData,
} from "./services/ws-manager.js";
import {
  getDueGamePublicationHead,
  readDueGamePublicationSuffix,
  startDueGamePublicationRuntime,
} from "./services/game-publications.js";
import { createOwnerLearningOpenAIProvider } from "./services/owner-learning-provider.js";
import {
  startOwnerLearningFailureReconciliationLoop,
  startOwnerLearningWorkerLoop,
} from "./services/owner-learning-worker.js";
import {
  ownerLearningDeploymentEnabled,
  ownerLearningGenerationEnabled,
} from "./services/owner-learning-public.js";
import {
  getDeploymentAdmissionStatus,
  validateDeploymentAdmissionActivationFence,
} from "./services/deployment-admission.js";
import { runPendingDeploymentRecoveryReconciliation } from "./services/deployment-recovery-reconciliation.js";
import {
  finishRuntimeStartupWithProviderAttemptReconciliation,
  startProviderAttemptReconciliationRuntime,
} from "./services/provider-call-journal.js";
import { startProviderHealthProbeRuntime } from "./services/provider-health-probe.js";
import {
  createRuntimeActivationController,
  readRuntimeStartupMode,
  type AcceptedRuntimeIdentity,
  type RuntimeStartupMode,
} from "./services/runtime-activation.js";
import {
  acknowledgeGameWorkerDrain,
  getApiRuntimeRoleCapabilities,
  readApiRuntimeRole,
  startGameExecutionWorkerRuntime,
  type ApiRuntimeRole,
  type GameExecutionWorkerRuntime,
} from "./services/game-execution-worker.js";
import { listenBeforeRuntimeInitialization } from "./services/listening-runtime.js";
import {
  createServerShutdownController,
  installServerShutdownSignalHandlers,
} from "./server-shutdown.js";
import { loadSsmEnvironmentIfConfigured } from "./lib/ssm-env-bootstrap.js";
import { flushPendingCloudDispatches } from "./services/cloud-job-dispatcher.js";

await loadSsmEnvironmentIfConfigured();
const isLambdaPlatform = process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda";

// ---------------------------------------------------------------------------
// Version — read from package.json so it stays in sync with releases
// ---------------------------------------------------------------------------

const apiVersion = (
  JSON.parse(
    readFileSync(path.resolve(process.cwd(), "package.json"), "utf-8"),
  ) as { version: string }
).version;

// ---------------------------------------------------------------------------
// Startup env validation — crash immediately if required vars are missing
// ---------------------------------------------------------------------------

process.on("uncaughtExceptionMonitor", error => {
  const role = process.env.INFLUENCE_API_ROLE;
  const component =
    role === "game-worker"
      ? "game-worker"
      : role === "job-worker"
        ? "job-worker"
        : "api";
  console.error("[process-error]", operationalError(component, "uncaught_exception", "An uncaught exception interrupted the API process.", error));
});

const REQUIRED_ENV = [
  "PRIVY_APP_ID",
  "PRIVY_APP_SECRET",
  "JWT_SECRET",
  "ADMIN_ADDRESS",
] as const;

let managedAuthMode: ManagedAuthMode;
let runtimeStartupMode: RuntimeStartupMode;
let apiRuntimeRole: ApiRuntimeRole;
let activeGameExecutionWorker: GameExecutionWorkerRuntime | null = null;
try {
  managedAuthMode = readManagedAuthMode();
} catch (error) {
  console.error(
    `\n  Managed authentication configuration error:\n\n    ${(error as Error).message}\n`,
  );
  process.exit(1);
}

try {
  runtimeStartupMode = readRuntimeStartupMode();
} catch (error) {
  console.error(
    `\n  Runtime startup configuration error:\n\n    ${(error as Error).message}\n`,
  );
  process.exit(1);
}

try {
  apiRuntimeRole = readApiRuntimeRole();
} catch (error) {
  console.error(
    `\n  API runtime role configuration error:\n\n    ${(error as Error).message}\n`,
  );
  process.exit(1);
}

const edgeSecretValidation = validateLambdaGatewayEdgeSecretConfig({
  isLambdaPlatform,
  apiRuntimeRole,
});
if (!edgeSecretValidation.ok) {
  console.error(
    `\n  Edge origin authentication configuration error:\n\n    ${edgeSecretValidation.error}\n`,
  );
  process.exit(1);
}

try {
  readPrivyCompatibilityBridgeEnabled();
} catch (error) {
  console.error(
    `\n  Privy compatibility bridge configuration error:\n\n    ${(error as Error).message}\n`,
  );
  process.exit(1);
}

try {
  assertRuntimeDeploymentSha();
} catch (error) {
  console.error(
    `\n  Deployment provenance configuration error:\n\n    ${(error as Error).message}\n`,
  );
  process.exit(1);
}

const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error(
    `\n  Missing required environment variables:\n\n${missing.map((k) => `    - ${k}`).join("\n")}\n\n  Set these in Doppler or your .env file and restart.\n`,
  );
  process.exit(1);
}

if (managedAuthMode !== "disabled") {
  const requiredClerkEnv = [
    "CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "CLERK_JWT_KEY",
    "CLERK_AUTHORIZED_PARTIES",
  ] as const;
  const missingClerkEnv = requiredClerkEnv.filter(
    (key) => !process.env[key]?.trim(),
  );
  if (missingClerkEnv.length > 0) {
    console.error(
      `\n  Managed authentication configuration error:\n\n${missingClerkEnv.map((key) => `    - ${key} is required when MANAGED_AUTH_MODE is ${managedAuthMode}`).join("\n")}\n\n  Set these in Doppler or your environment and restart.\n`,
    );
    process.exit(1);
  }

  const authorizedParties = process.env.CLERK_AUTHORIZED_PARTIES!
    .split(",")
    .map((party) => party.trim())
    .filter(Boolean);
  const invalidAuthorizedParties = authorizedParties.filter((party) => {
    try {
      const url = new URL(party);
      return (
        !["http:", "https:"].includes(url.protocol) ||
        url.origin !== party
      );
    } catch {
      return true;
    }
  });
  if (invalidAuthorizedParties.length > 0) {
    console.error(
      "\n  Managed authentication configuration error:\n\n    CLERK_AUTHORIZED_PARTIES must be a comma-separated list of exact http(s) origins.\n",
    );
    process.exit(1);
  }
}

// Optional: object storage for PFP uploads.
const storageStatus = getStorageStatus();
if (storageStatus.backend === "s3") {
  console.info("[startup] PFP uploads using Linode Object Storage");
} else if (storageStatus.backend === "local") {
  console.warn(`[startup] PFP uploads using local filesystem: ${storageStatus.localDir}`);
} else {
  console.warn(
    `[startup] PFP upload disabled — missing env vars: ${storageStatus.missingS3Env.join(", ")}`,
  );
}

function getAllowedCorsOrigins(): string[] {
  const origins = (process.env.CORS_ORIGINS ?? process.env.CORS_ORIGIN ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins;
}

// ---------------------------------------------------------------------------
// Database — run migrations on startup, then connect
// ---------------------------------------------------------------------------

const databaseUrl = isAwsDbSecretConfigured() ? undefined : process.env.DATABASE_URL;
if (!isLambdaPlatform) {
  await runMigrations(databaseUrl);
}
const db = createDB(databaseUrl);
const releaseMigrationSet = calculateMigrationSet();
const runtimeActivation = createRuntimeActivationController({
  mode: runtimeStartupMode,
  validateFence: (fence) => validateDeploymentAdmissionActivationFence(db, fence),
  validateIdentity: validateAcceptedRuntimeIdentity,
  startRuntime: startBackgroundRuntime,
});

function validateAcceptedRuntimeIdentity(identity: AcceptedRuntimeIdentity) {
  const expected = {
    candidateSha: process.env.GIT_SHA ?? "",
    apiDigest: process.env.INFLUENCE_API_IMAGE_DIGEST ?? "",
    migrationSet: releaseMigrationSet,
  };
  return identity.candidateSha === expected.candidateSha
    && identity.apiDigest === expected.apiDigest
    && identity.migrationSet === expected.migrationSet
    ? { ok: true as const }
    : {
        ok: false as const,
        code: "accepted_runtime_identity_mismatch",
        error: "Accepted runtime identity does not match this API process",
        retryable: false,
      };
}

async function startBackgroundRuntime(context: {
  fence?: { leaseId: string; fencingToken: number };
  signal: AbortSignal;
}) {
  if (isLambdaPlatform || !getApiRuntimeRoleCapabilities(apiRuntimeRole).backgroundLoops) {
    // AWS Lambda instances and dedicated job-worker runtimes are stateless request
    // handlers; migrations, RBAC seeding, game execution, and async job queues run out-of-band.
    return {
      async stop() {},
    };
  }
  const activationFence = context.fence;
  const assertNotAborted = () => context.signal.throwIfAborted();
  assertNotAborted();
  const gameExecutionWorker = apiRuntimeRole === "game-worker"
    ? startGameExecutionWorkerRuntime()
    : null;
  activeGameExecutionWorker = gameExecutionWorker;
  if (gameExecutionWorker) {
    console.info(`[game-worker] Started durable execution worker ${gameExecutionWorker.workerId}`);
  }
  await seedRBAC(db);
  assertNotAborted();
  // startBackgroundRuntime is invoked only for the active process or after a
  // validation candidate passes durable acceptance. Merely activating a
  // private candidate never starts this shared-state sweep.
  try {
    const providerAttemptReconciliation =
      await startProviderAttemptReconciliationRuntime(db, {
        signal: context.signal,
      });
    return await finishRuntimeStartupWithProviderAttemptReconciliation(
      providerAttemptReconciliation,
      () => finishBackgroundRuntimeStartup(
        context,
        activationFence,
        providerAttemptReconciliation,
        gameExecutionWorker,
      ),
    );
  } catch (error) {
    if (activeGameExecutionWorker === gameExecutionWorker) activeGameExecutionWorker = null;
    throw error;
  }
}

async function finishBackgroundRuntimeStartup(
  context: {
    fence?: { leaseId: string; fencingToken: number };
    signal: AbortSignal;
  },
  activationFence: { leaseId: string; fencingToken: number } | undefined,
  providerAttemptReconciliation: Awaited<
    ReturnType<typeof startProviderAttemptReconciliationRuntime>
  >,
  gameExecutionWorker: GameExecutionWorkerRuntime | null,
) {
  const assertNotAborted = () => context.signal.throwIfAborted();
  assertNotAborted();
  try {
    const reconciliation = await reconcileCompletedPostgameMedia(db);
    if (reconciliation.queued > 0 || reconciliation.waitingInputs > 0) {
      console.info(`[postgame-media] Reconciled ${reconciliation.examined} completed games; queued ${reconciliation.queued}, waiting inputs ${reconciliation.waitingInputs}`);
    }
  } catch {
    console.warn("[postgame-media] Startup reconciliation deferred");
  }

  // A fenced candidate is still reversible until the host completes the
  // accepting lease. It may initialize background services, but it must not
  // classify, claim, or recover durable game ownership. Lease completion
  // atomically enqueues the same DB-backed recovery reconciliation consumed
  // below after admission reopens.
  const workerLifecycle = createSharedGameWorkerLifecycleCoordinator(context.signal);
  const isStopping = () => workerLifecycle.isStopping();
  const scanDurableGames = async (scanSignal: AbortSignal) => {
    if (isStopping()) return { attempted: 0, recovered: 0, skipped: [] };
    scanSignal.throwIfAborted();
    if (!gameExecutionWorker) {
      throw new Error("Durable game adoption requires INFLUENCE_API_ROLE=game-worker");
    }
    let admission;
    try {
      admission = await getDeploymentAdmissionStatus(db);
    } catch {
      console.warn("[game-worker] Deployment admission check unavailable; durable adoption paused");
      return { attempted: 0, recovered: 0, skipped: [] };
    }
    if (!admission.lease && !gameExecutionWorker.canClaimGames()) {
      gameExecutionWorker.resumeClaimingAfterAdmissionReopens();
      console.info("[game-worker] Deployment admission reopened; durable claims resumed");
    }
    if (admission.lease) {
      const drainStatus = await acknowledgeGameWorkerDrain(
        db,
        gameExecutionWorker,
        {
          id: admission.lease.id,
          fencingToken: admission.lease.fencingToken,
          phase: admission.lease.phase,
        },
      );
      console.info(
        `[game-worker] Drain ${drainStatus.state}; local active leases ${drainStatus.ownedGameCount ?? "unknown"}`,
      );
      return { attempted: 0, recovered: 0, skipped: [] };
    }
    // A draining worker must keep reconciling its own durable owner rows
    // until the acknowledgement can truthfully become drained. It remains
    // non-claiming throughout; this is not a recovery scan.
    if (!gameExecutionWorker.canClaimGames()) {
      return { attempted: 0, recovered: 0, skipped: [] };
    }
    if (admission.admissionBlocked) return { attempted: 0, recovered: 0, skipped: [] };
    const result = await adoptInProgressDurableGamesOnStartup(db, {
      signal: scanSignal,
      processId: gameExecutionWorker.workerId,
      isAlreadyRunning: isGameRunning,
      canAttemptStart: gameExecutionWorker.canAttemptGameStart,
      onStartSucceeded: gameExecutionWorker.recordGameStartSucceeded,
      onStartFailed: gameExecutionWorker.recordGameStartFailed,
      start: async ({ gameId, ownerEpoch, upgradeFrom }) => {
        scanSignal.throwIfAborted();
        if (isStopping()) throw new Error("Game worker is stopping");
        const started = await startGame(db, gameId, ownerEpoch, {
          signal: scanSignal,
          ...(upgradeFrom && { durableUpgradeFrom: upgradeFrom }),
        });
        if (started.error) throw new Error(started.error);
      },
    });
    return {
      attempted: result.scanned,
      recovered: result.adopted.length,
      skipped: result.skipped.map((entry) => ({
        gameId: entry.gameId,
        reason: entry.detail ? `${entry.reason}: ${entry.detail}` : entry.reason,
      })),
    };
  };
  // Both timers and terminal reconciliation share one scan. Shutdown signals
  // cancellation synchronously across both active games and any in-flight adoption.
  const adoptDurableGames = async () => {
    const res = await workerLifecycle.runAdoptionScan(scanDurableGames);
    return res ?? { attempted: 0, recovered: 0, skipped: [] };
  };
  if (!activationFence && gameExecutionWorker) {
    assertNotAborted();
    const pendingSettlements = await preparePendingCompletionSettlementsOnStartup(db);
    assertNotAborted();
    if (pendingSettlements.readyGameIds.length > 0) {
      console.warn(
        `[startup] Marked ${pendingSettlements.readyGameIds.length} sealed completion settlement(s) ready for operator retry`,
      );
    }

    const recovery = await adoptDurableGames();
    assertNotAborted();
    if (recovery.attempted > 0) {
      console.info(
        `[startup] Durable restart scanned ${recovery.attempted} in-progress game(s); adopted ${recovery.recovered}; skipped ${recovery.skipped.length}`,
      );
      for (const skipped of recovery.skipped) {
        console.warn(`[startup] Durable restart skipped ${skipped.gameId}: ${skipped.reason}`);
      }
    }
  }

  const localEvaluation = Boolean(localTaskBudgetPath());
  const providerHealthProbeRuntime = activationFence || localEvaluation
    ? null
    : await startProviderHealthProbeRuntime(db);
  const houseCutWorker = gameExecutionWorker && !localEvaluation ? startHouseCutWorker(db, () => runtimeActivation.canClaimWork()) : null;
  const characterReferenceWorker = gameExecutionWorker && process.env.INFLUENCE_API_TEST_MOCK_RUNNER !== "true" ? startCharacterReferenceWorker(db, () => runtimeActivation.canClaimWork()) : null;
  const characterCutoutDispatcher = gameExecutionWorker ? startCharacterCutoutDispatcher(db, () => runtimeActivation.canClaimWork()) : null;
  const audioWorker = gameExecutionWorker ? startAudioWorker(db, () => runtimeActivation.canClaimWork()) : null;
  const episodeWorker = gameExecutionWorker ? startEpisodeWorker(db, () => runtimeActivation.canClaimWork()) : null;
  const visualMediaWorker = gameExecutionWorker && !localEvaluation ? startVisualMediaWorker(db, () => runtimeActivation.canClaimWork()) : null;
  const localRenderPrepareDispatcher = !configuredAsyncJobsQueueUrl() && !localEvaluation && process.env.HOUSE_RUNTIME_PLATFORM !== "aws-lambda"
    ? startLocalRenderPrepareDispatcher(db)
    : null;
  const openAIAuthConfigured = isOpenAIAuthConfigured();
  // The existing mock-runner lane must never dispatch real screening requests.
  const agentScreeningWorker = gameExecutionWorker && !localEvaluation && openAIAuthConfigured && process.env.INFLUENCE_API_TEST_MOCK_RUNNER !== "true"
    ? startAgentScreeningWorker(db, createAgentScreeningProvider(), () => runtimeActivation.canClaimWork()) : null;
  if (gameExecutionWorker && !openAIAuthConfigured) console.warn("[agent-screening] OpenAI credentials missing; shadow work remains pending");
  // Local/non-SQS compaction poller on game-worker (AWS uses SQS -> async-job-runner with zero idle Aurora polling).
  const agentMemoryCompactionWorker =
    gameExecutionWorker
    && !configuredAsyncJobsQueueUrl()
    && !localEvaluation
    && openAIAuthConfigured
    && process.env.INFLUENCE_API_TEST_MOCK_RUNNER !== "true"
      ? startAgentMemoryCompactionWorker(
          db,
          createOpenAIAgentMemoryCompactionProvider(),
          () => !isStopping() && runtimeActivation.canClaimWork() && gameExecutionWorker.canClaimGames(),
        )
      : null;
  assertNotAborted();
  const ownerLearningFailureReconciliation = startOwnerLearningFailureReconciliationLoop(db, {
    canClaimWork: () => runtimeActivation.canClaimWork(),
  });
  const ownerLearningWorker = !localEvaluation && openAIAuthConfigured && ownerLearningGenerationEnabled()
    ? startOwnerLearningWorkerLoop(db, {
        provider: createOwnerLearningOpenAIProvider(),
        cursorSecret: process.env.JWT_SECRET,
        canClaimWork: () => runtimeActivation.canClaimWork(),
      })
    : null;
  if (!ownerLearningDeploymentEnabled()) {
    console.info("[owner-learning] Live review generation disabled by deployment configuration");
  } else if (activationFence) {
    console.info("[owner-learning] Worker claims paused until deployment activation completes");
  } else if (!ownerLearningWorker) {
    console.warn("[owner-learning] Review generation unavailable because OpenAI credentials are not configured");
  }
  const reconcilePendingRecovery = async () => {
    try {
      const result = await runPendingDeploymentRecoveryReconciliation(
        db,
        adoptDurableGames,
        context.signal,
      );
      if (result.outcome === "succeeded") {
        console.info(
          `[startup] Reconciled terminal deployment ${result.leaseId}; recovered ${result.recovery.recovered}/${result.recovery.attempted} suspended game(s)`,
        );
      } else if (result.outcome === "retry") {
        console.warn(`[startup] Terminal deployment ${result.leaseId} recovery will retry: ${result.error}`);
      }
    } catch (error) {
      if (!context.signal.aborted) console.warn("[startup] Deployment recovery reconciliation deferred", error);
    }
  };
  if (gameExecutionWorker) await reconcilePendingRecovery();
  assertNotAborted();
  const gamePublicationRuntime = apiRuntimeRole === "gateway"
    ? await startDueGamePublicationRuntime(db, { broadcast: broadcastGamePublication })
    : null;
  const puzzlerLibraryWorker = gameExecutionWorker ? startPuzzlerLibraryWorker(db, () => !isStopping() && runtimeActivation.canClaimWork() && gameExecutionWorker.canClaimGames(), workerLifecycle.signal) : null;
  const reconciliationTimer = gameExecutionWorker
    ? setInterval(() => { void reconcilePendingRecovery(); }, 5_000)
    : null;
  reconciliationTimer?.unref();
  const executionScanTimer = gameExecutionWorker
    ? setInterval(() => {
      void adoptDurableGames().catch((error) => {
        if (!workerLifecycle.signal.aborted) console.warn("[worker-error]", operationalError("game-worker", "game_scan_failed", "The durable game scan will retry.", error));
      });
    }, 2_000)
    : null;
  executionScanTimer?.unref();
  // Conversion delivery is post-commit and best-effort: pending rows retry
  // here, never inside a product mutation. Unconfigured destinations are
  // recorded on the row instead of being reported as delivered.
  let conversionDeliveryWork: Promise<unknown> | null = null;
  const conversionDeliveryTimer = gameExecutionWorker
    ? setInterval(() => {
      if (isStopping() || conversionDeliveryWork || !gameExecutionWorker.canClaimGames()) return;
      conversionDeliveryWork = reconcileSignupConversions(db)
        .then(() => deliverPendingConversions(db, conversionDeliveryEnvFromProcess()))
        .catch(error => console.warn("[worker-error]", operationalError("game-worker", "conversion_delivery_failed", "Conversion delivery will retry.", error)))
        .finally(() => { conversionDeliveryWork = null; });
    }, 60_000)
    : null;
  conversionDeliveryTimer?.unref();
  let accountDeletionWork: Promise<unknown> | null = null;
  const accountDeletionTimer = gameExecutionWorker && !localEvaluation && process.env.INFLUENCE_API_TEST_MOCK_RUNNER !== "true" ? setInterval(() => {
    if (isStopping() || accountDeletionWork || !runtimeActivation.canClaimWork()) return;
    accountDeletionWork = Promise.all([
      processAccountDeletionTask(db),
      pruneSignupCredentials(db),
      pruneExpiredWebRefreshTokens(db),
    ])
      .catch(error => console.warn("[worker-error]", operationalError("game-worker", "account_cleanup_failed", "Account cleanup will retry.", error)))
      .finally(() => { accountDeletionWork = null; });
  }, 10_000) : null;
  accountDeletionTimer?.unref();
  // Restore explicit development schedules once. Production authority is EventBridge.
  if (!gameExecutionWorker) await restoreLocalChampionshipSchedules(db);
  let championshipArtworkWork: Promise<unknown> | null = null;
  const championshipArtworkTimer = gameExecutionWorker ? setInterval(() => {
    if (isStopping() || championshipArtworkWork || !gameExecutionWorker.canClaimGames()) return;
    championshipArtworkWork = processChampionshipArtwork(db).then(results => { if (results.some(result => result.error)) console.warn("[championship-artwork] Retry diagnostics", results); }).catch(error => console.warn("[championship-artwork] Preparation deferred", error))
      .finally(() => { championshipArtworkWork = null; });
  }, 30_000) : null;
  championshipArtworkTimer?.unref();



  const renderWakeDispatcher = gameExecutionWorker
    ? startRenderWakeDispatcher(db, () => !isStopping() && runtimeActivation.canClaimWork())
    : null;

  return {
    async stop() {
      // Initiate game cancellation synchronously on tick 0 via workerLifecycle.stop(...)
      // while draining the adoption scan and ancillary workers concurrently.
      await workerLifecycle.stop({
        abortAllGames,
        stopSyncTimers: () => {
          if (reconciliationTimer) clearInterval(reconciliationTimer);
          if (executionScanTimer) clearInterval(executionScanTimer);
          if (accountDeletionTimer) clearInterval(accountDeletionTimer);
          if (conversionDeliveryTimer) clearInterval(conversionDeliveryTimer);
          stopLocalChampionshipTimers();
          if (championshipArtworkTimer) clearInterval(championshipArtworkTimer);
        },
        onScanError: (error) => {
          console.warn("[game-worker] Scan ended during shutdown", error);
        },
        stopAncillaryWorkers: async () => {
          await Promise.all([
            renderWakeDispatcher?.stop(),
            audioWorker?.stop(),
            houseCutWorker?.stop(),
            characterReferenceWorker?.stop(),
            characterCutoutDispatcher?.stop(),
            episodeWorker?.stop(),
            visualMediaWorker?.stop(),
            localRenderPrepareDispatcher?.stop(),
            agentScreeningWorker?.stop(),
            agentMemoryCompactionWorker?.stop(),
            puzzlerLibraryWorker?.stop(),
            accountDeletionWork ?? Promise.resolve(),
            conversionDeliveryWork ?? Promise.resolve(),
            championshipArtworkWork ?? Promise.resolve(),
          ]);
        },
      });
      providerHealthProbeRuntime?.stop();
      await gamePublicationRuntime?.stop();
      await providerAttemptReconciliation.stop();
      await ownerLearningFailureReconciliation.stop();
      await ownerLearningWorker?.stop();
      if (activeGameExecutionWorker === gameExecutionWorker) activeGameExecutionWorker = null;
    },
  };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const WATCH_FLUSH_ON_WAKE_MIN_INTERVAL_MS = 10 * 60 * 1000;
let lastWatchFlushOnWakeAt = 0;

const app = new Hono();
const databaseWake = createDatabaseWakeController(db, {
  onDatabaseWoken: () => {
    if (!isCloudWatchStateActive()) return;
    const nowMs = Date.now();
    if (nowMs - lastWatchFlushOnWakeAt < WATCH_FLUSH_ON_WAKE_MIN_INTERVAL_MS) return;
    lastWatchFlushOnWakeAt = nowMs;
    fireAndForgetAsyncJob("watch_state_flush", "dirty", { delaySeconds: 2 });
  },
});
app.use("*", async (_c, next) => {
  try {
    await next();
  } finally {
    await Promise.all([
      flushPendingCloudDispatches(),
      flushPendingCloudWsPushes(),
      flushPendingPublicProjectionRefreshes(),
      ...(isLambdaPlatform ? [flushPendingCardPortraitWarms()] : []),
    ]);
    // Projection refresh failures enqueue durable SQS retries from their catch
    // handler; drain any newly registered cloud dispatches before Lambda freezes.
    await flushPendingCloudDispatches();
  }
});
app.use("*", requestDiagnostics);
app.use(
  "*",
  createEdgeOriginGuardMiddleware({
    isLambdaPlatform,
    apiRuntimeRole,
  }),
);
app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  if (isTransientDatabaseWakeError(error)) {
    databaseWake.invalidate();
    return databaseWakingResponse(c, error);
  }
  if (isDynamoAuthUnavailableError(error)) {
    return authStateUnavailableResponse(c, error);
  }
  return c.json({ error: "The House API could not complete the request." }, 500);
});
const allowedCorsOrigins = new Set(getAllowedCorsOrigins());

// CORS — allow frontend origin
app.use(
  "/api/*",
  cors({
    origin: (origin) => {
      if (!origin) return origin;
      return allowedCorsOrigins.has(origin) ? origin : null;
    },
    credentials: true,
    exposeHeaders: [
      REQUEST_ID_HEADER,
      FAILURE_HEADER,
      DATABASE_STATE_HEADER,
      PROJECTION_HEADER,
      "ETag",
      "Retry-After",
      "CF-Ray",
      "CF-Mitigated",
    ],
  }),
);
const compressApiResponse = compress();
app.use("/api/*", async (c, next) => {
  await compressApiResponse(c, next);
  if (c.res.headers.has("Content-Encoding")) {
    const vary = c.res.headers.get("Vary");
    if (!vary || !/\baccept-encoding\b/i.test(vary)) {
      c.res.headers.append("Vary", "Accept-Encoding");
    }
  }
});
app.use("*", databaseWake.middleware);

// Health check (both paths: /health for direct access, /api/health for reverse-proxy)
const releaseRenderExecution = renderExecutionConfig();
configureLocalRenderJobs(releaseRenderExecution);
const healthResponse = () => ({
  renderExecution: releaseRenderExecution,
  status: "ok" as const,
  service: "influence-api",
  version: apiVersion,
  commit: process.env.GIT_SHA ?? "unknown",
  releaseControl: {
    ...runtimeActivation.getStatus(),
    migrationSet: releaseMigrationSet,
    imageDigest: process.env.INFLUENCE_API_IMAGE_DIGEST ?? null,
  },
  runtimeRole: apiRuntimeRole,
  localTaskBudgetId: localTaskBudgetIdentity(),
  timestamp: new Date().toISOString(),
});
app.get("/health", (c) => c.json(healthResponse()));
app.get("/api/health", (c) => c.json(healthResponse()));

// Public config — exposes feature flags for the frontend
app.get("/api/config", (c) => {
  return c.json({});
});

// Zero-DB database wake status for cold-start detection on the web client.
app.get("/api/wake-status", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ status: "ok" as const, ...databaseWake.status() });
});

// Root
app.get("/", (c) => {
  return c.json({
    name: "Influence Game API",
    version: apiVersion,
    commit: process.env.GIT_SHA ?? "unknown",
    releaseControl: {
      ...runtimeActivation.getStatus(),
      migrationSet: releaseMigrationSet,
      imageDigest: process.env.INFLUENCE_API_IMAGE_DIGEST ?? null,
    },
    endpoints: {
      health: "/api/health",
      config: "/api/config",
      auth: "/api/auth",
      games: "/api/games",
      admin: "/api/admin",
      freeQueue: "/api/free-queue",
      ws: "/ws/games/:id",
      wsReleaseProbe: "/ws/health",
    },
  });
});

// Public S3-backed read projections (zero-DB on hit; deferred wake on miss)
const wakeRouteOptions = {
  ensureDatabaseReady: databaseWake.ensureReady,
  onDatabaseWakeFailure: databaseWake.invalidate,
  getDatabaseWakeStatus: databaseWake.status,
};

// Auth routes
const authRoutes = createAuthRoutes(db, wakeRouteOptions);
app.route("/", authRoutes);

// MCP OAuth routes
const mcpOAuthRoutes = createMcpOAuthRoutes(db, undefined, wakeRouteOptions);
app.route("/", mcpOAuthRoutes);

// Production Game MCP route
const mcpRoutes = createMcpRoutes(db, wakeRouteOptions);
app.route("/", mcpRoutes);

// Game routes
app.route("/", createPublicGamesPageRoutes(db, wakeRouteOptions));
app.route("/", createHouseShareRoutes(db, wakeRouteOptions));
app.route("/", createGameEntryRoutes(db, wakeRouteOptions));
app.route("/", createWerewolfRoutes(db, wakeRouteOptions));
app.route("/", createWerewolfAdminRoutes(db));
// Shared assets enforce their own access policy before the Influence-only game guard.
app.route("/", createGameAssetRoutes(db, undefined, wakeRouteOptions));
app.route("/", createCharacterCutoutRoutes(db));
// Cross-format audio and post-game production upgrades handle their own game visibility and kind checks.
app.route("/", createAudioRoutes(db, wakeRouteOptions));
app.route("/", createProductionUpgradeRoutes(db, wakeRouteOptions));
const gameRoutes = createGameRoutes(db, wakeRouteOptions);
app.route("/", gameRoutes);

const providerModelRoutes = createProviderModelRoutes(db);
app.route("/", providerModelRoutes);

const postgameMediaWorkerRoutes = createPostgameMediaWorkerRoutes(db, {
  canClaimWork: () => runtimeActivation.canClaimWork(),
});
app.route("/", postgameMediaWorkerRoutes);

const deploymentControlRoutes = createDeploymentControlRoutes(db, {
  runtimeActivation,
  gameWorkerDrainStatus: () => activeGameExecutionWorker?.getDrainStatus() ?? null,
});
app.route("/", deploymentControlRoutes);

// Public watch intelligence routes
const watchIntelligenceRoutes = createWatchIntelligenceRoutes(db, wakeRouteOptions);
app.route("/", watchIntelligenceRoutes);

// Cognitive artifact routes
const cognitiveArtifactRoutes = createCognitiveArtifactRoutes(db);
app.route("/", cognitiveArtifactRoutes);

// Agent profile routes — mount public anonymous preview routes BEFORE
// `/api/agent-profiles/:id` so `GET /api/agent-profiles/anonymous` does not
// match `:id = "anonymous"` behind `requireAuth`.
app.route("/", createAnonymousAgentCreationRoutes(db, undefined, wakeRouteOptions));
const agentProfileRoutes = createAgentProfileRoutes(db, wakeRouteOptions);
app.route("/", agentProfileRoutes);
app.route("/", createVisualReplayProductionRoutes(db));
app.route("/",createProductionStudioRoutes(db));
app.route("/",createRenderJobRoutes(db));
app.route("/", createModerationRoutes(db, wakeRouteOptions));
app.route("/", createAccountInferenceRoutes(db));
app.route("/", createBillingRoutes(db, wakeRouteOptions));
app.route("/", createCustomGameRoutes(db));
app.route("/", createAgentMemoryRoutes(db));
app.route("/", createModelPolicyRoutes(db));

const ownerLearningRoutes = createOwnerLearningRoutes(db, wakeRouteOptions);
app.route("/", ownerLearningRoutes);

// Admin RBAC routes
const adminRoutes = createAdminRoutes(db, wakeRouteOptions);
app.route("/", adminRoutes);

// Free game queue routes
app.route("/", createCampaignAttributionRoutes(db, wakeRouteOptions));

const freeQueueRoutes = createFreeQueueRoutes(db, wakeRouteOptions);
app.route("/", freeQueueRoutes);

// Dual Crown seasons and competition data
app.route("/", createChampionshipRoutes(db, wakeRouteOptions));
app.route("/", createPuzzlerLibraryRoutes(db));
app.route("/", createPuzzlerRoutes(db));
app.route("/", createGameRetryRoutes(db));
const seasonRoutes = createSeasonRoutes(db, wakeRouteOptions);
app.route("/", seasonRoutes);

// Anonymous public player identities, résumés, and agent rosters
const publicPlayerRoutes = createPublicPlayerRoutes(db, wakeRouteOptions);
app.route("/", publicPlayerRoutes);

// Upload routes (presigned URL generation for PFPs)
const uploadRoutes = createUploadRoutes();
app.route("/", uploadRoutes);

// Profile & leaderboard routes

const profileRoutes = createProfileRoutes(db, wakeRouteOptions);
app.route("/", profileRoutes);
app.route("/", createDiscordRoutes(db));
app.route("/", createDiscordAgentRoutes(db));
app.route("/", createNotificationRoutes(db, wakeRouteOptions));
app.route(
  "/",
  createWatchRoutes(db, {
    ensureDatabaseReady: databaseWake.ensureReady,
    isDatabaseWarm: () => databaseWake.status().db === "warm",
    allowedOrigins: allowedCorsOrigins,
  }),
);
if (shouldEnableLambdaSqsEventsRoute({ isLambdaPlatform, apiRuntimeRole })) {
  app.route("/", createLambdaSqsEventRoutes(db, { apiRuntimeRole }));
}
app.route("/", createCloudWsRoutes(db));

// ---------------------------------------------------------------------------
// Start server with WebSocket support
// ---------------------------------------------------------------------------

const port = parseInt(process.env.PORT ?? "3000", 10);
const hostname = process.env.HOST ?? "127.0.0.1";
let acceptingRequests = false;
let unavailableMessage = "Server starting";

const server = await listenBeforeRuntimeInitialization({
  listen: () => Bun.serve<WsConnectionData>({
    port,
    hostname,
    // Bun's default 10s idleTimeout cuts off 0-ACU Aurora wakes (12-30s);
    // align with CloudFront and Lambda's 60s HTTP timeout.
    idleTimeout: 60,
    async fetch(req, server) {
      if (!acceptingRequests) {
        return new Response(unavailableMessage, {
          status: 503,
          headers: { Connection: "close", [FAILURE_HEADER]: "app_unavailable" },
        });
      }

      const url = new URL(req.url);

      if (!isLambdaPlatform) {
        // Canonical release probes need a real WebSocket upgrade that does not
        // depend on mutable game data or subscribe to a game stream.
        if (url.pathname === "/ws/health") {
          const upgraded = server.upgrade(req, {
            data: { gameId: "", releaseProbe: true },
          });
          if (upgraded) {
            return undefined as unknown as Response;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }

        // WebSocket upgrade for /ws/games/:id (accepts UUID or slug)
        if (url.pathname.startsWith("/ws/games/")) {
          const slugOrId = url.pathname.split("/ws/games/")[1]?.split("/")[0];
          if (!slugOrId) {
            return new Response("Missing game ID", { status: 400 });
          }

          // Resolve slug to canonical UUID so WS topics match broadcastGameEvent
          const gameRow = (await db
            .select({ id: schema.games.id, config: schema.games.config, hiddenAt: schema.games.hiddenAt, status: schema.games.status, gameKind: schema.games.gameKind })
            .from(schema.games)
            .where(or(eq(schema.games.id, slugOrId), eq(schema.games.slug, slugOrId))))[0];

          if (!gameRow || !isViewerGame(gameRow)) {
            return new Response("Game not found", { status: 404 });
          }
          if (gameRow.gameKind !== "influence") {
            return new Response("This game uses its audience-scoped HTTP viewer", { status: 409 });
          }

          const gameId = gameRow.id;

          let afterPublicationSequence: number;
          try {
            afterPublicationSequence = parseAfterPublicationSequence(
              url.searchParams.get("afterPublicationSequence"),
            );
          } catch {
            return new Response(
              "afterPublicationSequence must be a non-negative safe integer",
              { status: 400 },
            );
          }

          const upgraded = server.upgrade(req, {
            data: { gameId, afterPublicationSequence },
          });
          if (upgraded) {
            return undefined as unknown as Response; // Bun handles the rest
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
      }

      // Delegate everything else to Hono
      return app.fetch(req, {
        clientAddress: server.requestIP(req)?.address,
        // Audio preparation sends one JSON response after it verifies the private objects.
        allowAudioPreparation: () => server.timeout(req, 90),
        // HouseJobWorker SQS events via Lambda Web Adapter can run up to Lambda's 15m limit.
        allowLongAsyncJob: () => server.timeout(req, 0),
      });
    },
    error(error) {
      const requestId = randomUUID();
      console.error("[request-error]", operationalError(apiRuntimeRole, "server_request_failed",
        "The API listener could not complete the request.", error, { request_id: requestId, status: 500 }));
      return new Response("The House API could not complete the request.", {
        status: 500, headers: { [REQUEST_ID_HEADER]: requestId, [FAILURE_HEADER]: "app_error" },
      });
    },
    websocket: {
      open(ws) {
        if (ws.data.releaseProbe) {
          ws.send("ok");
          ws.close(1000, "Release probe complete");
          return;
        }
        handleOpen(ws);

        // Subscribe first, then send the durable suffix. Live/catch-up overlap is
        // intentional and the client publication cursor removes duplicates.
        const { gameId, afterPublicationSequence = 0 } = ws.data;
        void Promise.all([
          getGameWatchState(db, gameId),
          readDueGamePublicationSuffix(db, gameId, {
            afterPublicationSequence,
          }),
          getDueGamePublicationHead(db, gameId),
        ])
          .then(([state, publications, dueHead]) => {
            if (afterPublicationSequence > dueHead) {
              throw new Error("Publication cursor is ahead of the durable feed");
            }
            for (const publication of publications) {
              sendGamePublication(ws, publication);
            }
            if (state) sendWatchState(ws, state, dueHead);
          })
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[ws] Failed to send publication catch-up for ${gameId}:`, message);
            ws.close(1011, "Game publications are unavailable");
          });
      },
      close(ws) {
        if (ws.data.releaseProbe) return;
        handleClose(ws);
      },
      message(_ws, _message) {
        // Observers are read-only — no inbound messages expected
      },
    },
  }),
  onListening: (listeningServer) => setServer(listeningServer, id => viewerGameAvailable(db, id)),
  initializeRuntime: () => runtimeActivation.initialize(),
  onReady: () => {
    acceptingRequests = true;
  },
}).catch(error => {
  console.error("[startup-error]", operationalError(apiRuntimeRole, "startup_failed", "The API process failed to start.", error));
  process.exit(1);
});

const shutdown = createServerShutdownController({
  server,
  worker: { stop: () => runtimeActivation.stop() },
  stopAcceptingRequests: () => {
    unavailableMessage = "Server shutting down";
    acceptingRequests = false;
  },
  exit: (code) => process.exit(code),
});
installServerShutdownSignalHandlers(process, shutdown);

console.log(`Influence API listening on http://${server.hostname}:${server.port}`);
void checkLocalAwsOidcProfileOnStartup(process.env);

export default server;
