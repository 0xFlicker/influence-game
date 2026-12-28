import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { DrizzleDB } from "../../../db";
import { CandidateCompilationError, typecheckPluginSources } from "../../../competition-sandbox/compiler";
import { readJson, readPayload, storeImage, storeJson, storePayload } from "../../payload-storage";
import { sanitizedPuzzlerDiagnostic } from "../../puzzler/failure";
import { assertCompetitionOperator } from "../../puzzler/access";
import { buildTrustedPuzzlerRenderer } from "../../puzzler/renderer-build";
import { competitionRepositoryRoot, installedPortablePackage } from "../portable-jobs";
import { prepareCompetitionImages } from "../package-build";
import { parsePortablePackage } from "../portable-package";
import { competitionFixtureBindings, CompetitionFixtureFailure, runCompetitionFixtures } from "../qualification/fixture-runner";
import { prepareRulesCheck, saveRulesCheck } from "../qualification/version-checks";
import { auditTask, canonicalDraftDigest, decodeReview, decodeDesign, designTask, packAuthorDraft } from "./author-contract";
import { eligibleBuilderModels, inferBuildSessionTitle, pickSessionNamingModel } from "./build-provider";
import { appendBuildActivity, readBuildRuntime, resolveEffectiveBudgetUsd, upsertBuildRuntime } from "./build-runtime";
import { buildSession, type BuildSession, type CriticOutcome } from "./build-session";
import { activeBuild, builds, checkpointBuild, claimable, lease, loadBuild, normalizePendingCriticRepairDigests, owned, revisionChanges, type AuthoringPhase, type BuildCheckpoint, type BuildRow, type CriticGateStatus } from "./build-store";
import { closeWorkspace, isCodexConfigured, MISSING_CODEX_KEY } from "./codex-client";
import { editPresentationInSandbox, implementInSandbox, MAX_RENDER_ATTEMPTS, reconciliationMs } from "./codex-build";
import { renderMomentSnapshotPng } from "../../puzzler/author-presentation";
import { PresenterValidationError, registerPresentationEditRevision } from "../../puzzler/revisions";
import { recordPhaseCost, recordProviderAttemptCost } from "./cost-ledger";
import {
  decodeEngineCriticReview, decodeVisualCriticReview, engineCriticTask, renderVisualCriticSnapshots,
  validatePresentationOnFuzzStates, verifyContractsUnchanged, verifyPresenterIsolation, visualCriticTask,
} from "./critics";
import { FuzzRolloutFailure, runAdversarialFuzzRollout } from "./fuzz-runner";
import { authoredCommission, buildDesignedPackage, competitionHandoff, saveDesignedPackage } from "./package";
import { generateBuildRoomBackgrounds, RoomBuildLeaseLostError } from "./room-generator";

const MAX_ENGINE_CRITIC_PASSES = 2;
const MAX_VISUAL_CRITIC_PASSES = 2;
const bundled = import.meta.path.endsWith(".js");

class PresentationGateError extends Error {
  override name = "PresentationGateError";
}

async function hydrateRoomAssets(
  progress: Awaited<ReturnType<typeof loadBuild>>["progress"],
): Promise<{ asset: CompetitionMediaAsset; bytes: Uint8Array }[] | undefined> {
  if (!progress.roomAssets) return undefined;
  const stored = await readJson(progress.roomAssets);
  if (!stored.length) return undefined;
  return Promise.all(stored.map(async item => ({
    asset: item.asset,
    bytes: await readPayload(item.bytesRef),
  })));
}

async function buildTemporaryArtifact(
  slug: string,
  pkg: ReturnType<typeof parsePortablePackage>,
  roomAssets: { asset: CompetitionMediaAsset; bytes: Uint8Array }[] | undefined,
) {
  const root = competitionRepositoryRoot;
  const examples = [pkg.catalog.example, ...pkg.catalog.additionalExamples ?? []].map((example, i) => ({ id: "worked-" + (i + 1), ...example }));
  const handoff = competitionHandoff({
    brief: pkg.brief,
    backgroundId: pkg.catalog.backgroundId,
    seatCount: pkg.catalog.seatCount,
    outcome: pkg.catalog.outcome,
    consequence: { kind: "record_result" },
    budget: { maxBuildAttempts: 1, maxProviderCostUsd: 0 },
  }, pkg.design, examples);
  const [images, renderer] = await Promise.all([prepareCompetitionImages(root), buildTrustedPuzzlerRenderer(root, bundled)]);
  const directory = await mkdtemp(join(tmpdir(), "house-build-gate-"));
  const artifact = await buildDesignedPackage({
    repositoryRoot: root,
    backgroundId: pkg.catalog.backgroundId,
    design: pkg.design,
    roomAssets: roomAssets ?? pkg.roomAssets,
    handoff,
    images,
    rendererDigest: renderer.digest,
    sourceFiles: pkg.sourceFiles,
    entries: pkg.entries,
    packageId: "library-" + pkg.lock.slug,
    version: pkg.baseDigest,
    outputDirectory: directory,
  });
  return {
    artifact,
    handoff,
    renderer,
    dispose: () => rm(directory, { recursive: true, force: true }),
  };
}

export interface BoundedCriticSession {
  current: () => Pick<BuildRow, "stage">;
  critique: <T>(
    phase: "engine_critic" | "visual_critic",
    maxPasses: number,
    task: Parameters<BuildSession["critique"]>[2],
    decode: (value: unknown) => T,
    classify: (value: T) => Extract<CriticGateStatus, "approved" | "needs_action">,
    formatPendingRepair?: (value: T) => string | undefined,
  ) => Promise<CriticOutcome<T>>;
  stop: (message: string, stage?: "failed" | "needs_revision") => Promise<void>;
}

function formatEngineRepairDiagnostic(review: { findings: string[]; repairInstructions: string }): string {
  return [
    "Engine Code Critic requested repairs before presentation:",
    ...review.findings.map(item => `- ${item}`),
    review.repairInstructions.trim() ? `Repair instructions: ${review.repairInstructions.trim()}` : "",
  ].filter(Boolean).join("\n");
}

function formatVisualRepairDiagnostic(review: { findings: string[]; repairInstructions: string }): string {
  return [
    "Multimodal Visual Critic requested presentation polish:",
    ...review.findings.map(item => `- ${item}`),
    review.repairInstructions.trim() ? `Visual fix instructions: ${review.repairInstructions.trim()}` : "",
  ].filter(Boolean).join("\n");
}

export function pendingCriticRepair(
  phase: "engine_critic" | "visual_critic",
  progress: {
    authoringPhase?: AuthoringPhase;
    criticStatus?: { engine?: CriticGateStatus; visual?: CriticGateStatus };
    criticPendingRepair?: BuildCheckpoint["criticPendingRepair"];
    draft?: { sha256?: string };
    diagnostic?: string;
  },
  currentCanonicalDraftDigest?: string,
): string | null {
  const counterKey = phase === "engine_critic" ? "engine" : "visual";
  const status = progress.criticStatus?.[counterKey];
  const pending = progress.criticPendingRepair?.[counterKey];
  const currentStorageSha = progress.draft?.sha256;
  const hasAnyCurrentDigest = Boolean(currentCanonicalDraftDigest || currentStorageSha);
  const matchesCurrentDraft = (storedDigest: string): boolean => {
    if (!storedDigest) return false;
    if (currentCanonicalDraftDigest) {
      // Fail closed if a legacy raw storage SHA could not be upgraded to its canonical digest:
      // never treat an unverified raw-SHA mismatch as proof that the rejected source changed.
      if (!storedDigest.startsWith("sha256:")) return true;
      return storedDigest === currentCanonicalDraftDigest;
    }
    if (currentStorageSha && storedDigest === currentStorageSha) return true;
    return false;
  };
  if (pending) {
    if (status === "needs_action") {
      if (!pending.draftSha256 || !hasAnyCurrentDigest || matchesCurrentDraft(pending.draftSha256)) {
        return pending.diagnostic || progress.diagnostic || `The ${phase} review requested repairs before passing.`;
      }
      return null;
    }
    // Keep the rejected draft identity sticky across routed_to_repair / continueBuild so
    // resubmitting unchanged or re-serialized source cannot bypass an exhausted critic gate.
    if (status === "routed_to_repair" && pending.draftSha256 && matchesCurrentDraft(pending.draftSha256)) {
      return pending.diagnostic || progress.diagnostic || `The ${phase} review requested repairs before passing.`;
    }
    return null;
  }
  // Legacy crash recovery: a checkpoint created before criticPendingRepair existed crashed
  // while still inside the critic phase after persisting criticStatus="needs_action".
  if (status === "needs_action" && progress.authoringPhase === phase) {
    return progress.diagnostic ?? `The ${phase} review requested repairs before passing.`;
  }
  return null;
}

export function routeEngineCriticRejection(
  progress: {
    authoringPhase?: AuthoringPhase;
    calls: { implement: number };
    extraAttempts?: number;
    criticStatus?: { engine?: CriticGateStatus; visual?: CriticGateStatus };
    criticPendingRepair?: BuildCheckpoint["criticPendingRepair"];
    draft?: { sha256?: string };
    diagnostic?: string;
  },
  maxBuildAttempts: number,
  message: string,
  currentCanonicalDraftDigest?: string,
): "authoring" | "needs_revision" {
  const trimmed = message.slice(0, 1600);
  progress.authoringPhase = "engine";
  progress.diagnostic = trimmed;
  progress.criticStatus = { ...progress.criticStatus, engine: "routed_to_repair" };
  const draftIdentity = currentCanonicalDraftDigest || progress.draft?.sha256;
  if (draftIdentity) {
    progress.criticPendingRepair = {
      ...progress.criticPendingRepair,
      engine: { draftSha256: draftIdentity, diagnostic: trimmed },
    };
  } else if (progress.criticPendingRepair) {
    delete progress.criticPendingRepair.engine;
  }
  return progress.calls.implement < maxBuildAttempts + (progress.extraAttempts ?? 0) ? "authoring" : "needs_revision";
}

export function routeVisualCriticRejection(
  progress: {
    authoringPhase?: AuthoringPhase;
    extraAttempts?: number;
    criticCalls?: { engine: number; visual: number; render: number };
    criticStatus?: { engine?: CriticGateStatus; visual?: CriticGateStatus };
    criticPendingRepair?: BuildCheckpoint["criticPendingRepair"];
    draft?: { sha256?: string };
    diagnostic?: string;
  },
  message: string,
  currentCanonicalDraftDigest?: string,
): "authoring" | "needs_revision" {
  const trimmed = message.slice(0, 1600);
  progress.authoringPhase = "rendering";
  progress.diagnostic = trimmed;
  progress.criticStatus = { ...progress.criticStatus, visual: "routed_to_repair" };
  const draftIdentity = currentCanonicalDraftDigest || progress.draft?.sha256;
  if (draftIdentity) {
    progress.criticPendingRepair = {
      ...progress.criticPendingRepair,
      visual: { draftSha256: draftIdentity, diagnostic: trimmed },
    };
  } else if (progress.criticPendingRepair) {
    delete progress.criticPendingRepair.visual;
  }
  const renderAttemptsUsed = progress.criticCalls?.render ?? 0;
  return renderAttemptsUsed < MAX_RENDER_ATTEMPTS + (progress.extraAttempts ?? 0) ? "authoring" : "needs_revision";
}

/**
 * Runs and reconciles a bounded Gate 1b / Gate 2b critic pass.
 * - Retries retryable malformed/transient critic failures within `maxPasses`.
 * - Reconciles persisted `criticStatus` and `criticPendingRepair` across worker preemptions/recoveries
 *   so an unrepaired rejected verdict routes back to repair instead of passing the gate, and an
 *   interrupted or failed final attempt fails closed instead of silently passing the gate.
 */
export async function runBoundedCritic<T>(
  session: BoundedCriticSession,
  phase: "engine_critic" | "visual_critic",
  maxPasses: number,
  progress: {
    authoringPhase?: AuthoringPhase;
    criticCalls?: { engine: number; visual: number; render: number };
    criticStatus?: { engine?: CriticGateStatus; visual?: CriticGateStatus };
    criticPendingRepair?: BuildCheckpoint["criticPendingRepair"];
    draft?: { sha256?: string };
    diagnostic?: string;
  },
  task: Parameters<BuildSession["critique"]>[2],
  decode: (value: unknown) => T,
  classify: (value: T) => Extract<CriticGateStatus, "approved" | "needs_action">,
  signal: AbortSignal,
  formatPendingRepair?: (value: T) => string | undefined,
  currentCanonicalDraftDigest?: string,
): Promise<
  | { kind: "usable"; value: T }
  | { kind: "pending_repair"; diagnostic: string }
  | { kind: "passed_prior" }
  | { kind: "skipped_budget" }
  | { kind: "stopped" }
> {
  const counterKey = phase === "engine_critic" ? "engine" : "visual";
  const pendingDiagnostic = pendingCriticRepair(phase, progress, currentCanonicalDraftDigest);
  if (pendingDiagnostic !== null) {
    return { kind: "pending_repair", diagnostic: pendingDiagnostic };
  }
  if (progress.criticPendingRepair?.[counterKey]) {
    delete progress.criticPendingRepair[counterKey];
  }

  const priorCalls = progress.criticCalls?.[counterKey] ?? 0;
  const priorStatus = progress.criticStatus?.[counterKey];

  // Reconcile persisted state when bounded passes were already exhausted (including after worker preemption).
  if (priorCalls >= maxPasses) {
    if (
      priorStatus === "approved"
      || priorStatus === "routed_to_repair"
      || priorStatus === "needs_action"
      || priorStatus === "skipped_budget"
    ) {
      return priorStatus === "skipped_budget" ? { kind: "skipped_budget" } : { kind: "passed_prior" };
    }
    if (session.current().stage !== "failed" && session.current().stage !== "cancelled") {
      await session.stop(
        progress.diagnostic ?? `The ${phase} review was interrupted or failed before producing a usable verdict.`,
        "failed",
      );
    }
    return { kind: "stopped" };
  }

  while ((progress.criticCalls?.[counterKey] ?? 0) < maxPasses) {
    signal.throwIfAborted();
    const outcome = await session.critique(phase, maxPasses, task, decode, classify, formatPendingRepair);
    if (outcome.status === "usable") {
      return { kind: "usable", value: outcome.value };
    }
    if (outcome.status === "skipped_budget") {
      return { kind: "skipped_budget" };
    }
    const stage = session.current().stage;
    if (stage === "cancelled" || stage === "failed") {
      return { kind: "stopped" };
    }
    const exhausted = (progress.criticCalls?.[counterKey] ?? 0) >= maxPasses;
    if (!outcome.retryable || exhausted) {
      await session.stop(outcome.message, "failed");
      return { kind: "stopped" };
    }
  }
  if (session.current().stage !== "failed" && session.current().stage !== "cancelled") {
    await session.stop(
      progress.diagnostic ?? `The ${phase} review exhausted its passes without a usable verdict.`,
      "failed",
    );
  }
  return { kind: "stopped" };
}

/**
 * Gate 1 (Engine): compilePlugin (real tsc semantic check + QuickJS contracts),
 * collect-all independent fixtures, deterministic adversarial fuzz rollout, and Engine Code Critic.
 * Returns true if Gate 1 passed and transitioned to rendering; false if routed back to engine repair.
 */
async function runGate1Engine(
  db: DrizzleDB,
  session: BuildSession,
  state: Awaited<ReturnType<typeof loadBuild>>,
  slug: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { input, progress } = state;
  if (!progress.design || !progress.audit || !progress.draft) throw new Error("Missing frozen build inputs");
  const [design, audit, draft, roomAssets] = await Promise.all([
    readJson(progress.design),
    readJson(progress.audit),
    readJson(progress.draft),
    hydrateRoomAssets(progress),
  ]);
  const buildId = session.current().id;
  await appendBuildActivity(db, buildId, [{
    id: `gate1:compile:${progress.calls.implement}:${Date.now()}`,
    at: new Date().toISOString(),
    stage: "compiling",
    phase: "engine",
    kind: "stage",
    status: "in_progress",
    title: "Gate 1: Typechecking and compiling engine draft",
  }], { liveStep: "Gate 1: Typechecking draft" });
  const bytes = await packAuthorDraft(competitionRepositoryRoot, slug, input, design, audit, draft, roomAssets);
  const pkg = parsePortablePackage(bytes);
  // Gate 1a.0: Real TypeScript semantic check via ts.createProgram + getPreEmitDiagnostics against SDK types
  const semanticErrors = typecheckPluginSources(pkg.sourceFiles, pkg.entries);
  if (semanticErrors.length > 0) {
    throw new CandidateCompilationError("typecheck", semanticErrors.slice(0, 20).join("\n"));
  }
  const archive = await storePayload<Buffer>(bytes, "binary");
  const built = await buildTemporaryArtifact(slug, pkg, roomAssets);
  try {
    signal.throwIfAborted();
    await session.save("checking", archive);
    await appendBuildActivity(db, buildId, [{
      id: `gate1:fixtures:${progress.calls.implement}:${Date.now()}`,
      at: new Date().toISOString(),
      stage: "checking",
      phase: "engine",
      kind: "stage",
      status: "in_progress",
      title: `Gate 1: Running ${pkg.fixtures.fixtures.length} independent fixture checks`,
    }], { liveStep: "Gate 1: Running independent fixtures" });
    const commission = authoredCommission({ outcome: input.outcome, consequence: { kind: "record_result" } }, pkg.design);

    // Gate 1a.1: Collect-all independent fixture checks (reports all failing cases/steps at once)
    await runCompetitionFixtures({
      artifact: built.artifact,
      profile: pkg.fixtures,
      commission,
      bindings: await competitionFixtureBindings(built.artifact, pkg.fixtures, commission),
      collectAll: true,
      loadCase: async () => null,
      saveCase: async () => signal.throwIfAborted(),
      persistAttempt: async attempt => {
        signal.throwIfAborted();
        await session.save("checking", await storeJson(attempt));
      },
    });

    // Gate 1a.2: Deterministic adversarial fuzz rollout (termination, replay parity, privacy, actionSchemas)
    await appendBuildActivity(db, buildId, [{
      id: `gate1:fuzz:${progress.calls.implement}:${Date.now()}`,
      at: new Date().toISOString(),
      stage: "checking",
      phase: "engine",
      kind: "stage",
      status: "in_progress",
      title: "Gate 1: Running adversarial fuzz rollout (6 games)",
    }], { liveStep: "Gate 1: Adversarial fuzz rollout" });
    const fuzz = await runAdversarialFuzzRollout(built.artifact, commission, {
      gameCount: 6,
      signal,
    });
    if (fuzz.failures.length > 0) {
      throw new FuzzRolloutFailure(fuzz);
    }

    // Gate 1b: Engine Code Critic on models.validator (bounded & recovery-reconciled)
    await normalizePendingCriticRepairDigests(progress, { db, buildId });
    const draftCanonical = canonicalDraftDigest(draft);
    if (!pendingCriticRepair("engine_critic", progress, draftCanonical) && (progress.criticCalls?.engine ?? 0) < MAX_ENGINE_CRITIC_PASSES) {
      progress.authoringPhase = "engine_critic";
      await session.save("checking");
    }
    const critique = await runBoundedCritic(
      session,
      "engine_critic",
      MAX_ENGINE_CRITIC_PASSES,
      progress,
      engineCriticTask(input, design, draft, fuzz),
      decodeEngineCriticReview,
      review => (review.verdict === "approved" ? "approved" : "needs_action"),
      signal,
      review => (review.verdict === "needs_repair" ? formatEngineRepairDiagnostic(review) : undefined),
      draftCanonical,
    );
    if (critique.kind === "stopped") {
      return false;
    }
    if (critique.kind === "pending_repair" || (critique.kind === "usable" && critique.value.verdict === "needs_repair")) {
      const message = critique.kind === "pending_repair"
        ? critique.diagnostic
        : formatEngineRepairDiagnostic(critique.value);
      const nextStage = routeEngineCriticRejection(progress, input.maxBuildAttempts, message, draftCanonical);
      await session.save(nextStage);
      return false;
    }

    // Gate 1 passed! Freeze engineDraft & fuzzSummary and transition to Option B rendering pass.
    progress.engineDraft = progress.draft;
    progress.fuzzSummary = await storeJson(fuzz);
    progress.authoringPhase = "rendering";
    delete progress.diagnostic;
    await session.save("authoring");
    await appendBuildActivity(db, buildId, [{
      id: `gate1:passed:${Date.now()}`,
      at: new Date().toISOString(),
      stage: "authoring",
      phase: "rendering",
      kind: "stage",
      status: "completed",
      title: "Gate 1 passed · transitioning to presentation polish",
    }], { liveStep: "Transitioning to presentation polish" });
    return true;
  } finally {
    await built.dispose();
  }
}

/**
 * Gate 2 (Rendering): isolatePresenter against frozen engineDraft, scene validation across fuzz states,
 * desktop (1280x720) & portrait (316x674) PNG preview rendering + Multimodal Visual Critic,
 * then final package installation & rules-check seal.
 */
async function runGate2Rendering(
  db: DrizzleDB,
  session: BuildSession,
  state: Awaited<ReturnType<typeof loadBuild>>,
  slug: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { input, progress } = state;
  if (!progress.design || !progress.audit || !progress.draft || !progress.engineDraft) {
    throw new Error("Missing frozen engine/presentation build inputs");
  }
  const [design, audit, engineDraft, candidateDraft, fuzz, roomAssets, storedRooms] = await Promise.all([
    readJson(progress.design),
    readJson(progress.audit),
    readJson(progress.engineDraft),
    readJson(progress.draft),
    progress.fuzzSummary ? readJson(progress.fuzzSummary) : Promise.resolve(undefined),
    hydrateRoomAssets(progress),
    progress.roomAssets ? readJson(progress.roomAssets) : Promise.resolve(undefined),
  ]);

  // Gate 2a.1: Enforce strict file isolation so rules.ts / context.ts cannot regress
  const buildId = session.current().id;
  await appendBuildActivity(db, buildId, [{
    id: `gate2:check:${progress.criticCalls?.render ?? 0}:${Date.now()}`,
    at: new Date().toISOString(),
    stage: "checking",
    phase: "rendering",
    kind: "stage",
    status: "in_progress",
    title: "Gate 2: Checking presenter isolation and scene contracts",
  }], { liveStep: "Gate 2: Validating presentation scenes" });
  let presenterFile: { path: string; content: string };
  try {
    presenterFile = verifyPresenterIsolation(engineDraft, candidateDraft);
  } catch (error) {
    throw new PresentationGateError(error instanceof Error ? error.message : String(error));
  }

  const engineBytes = await packAuthorDraft(competitionRepositoryRoot, slug, input, design, audit, engineDraft, roomAssets);
  const enginePkg = parsePortablePackage(engineBytes);
  const candidateBytes = await packAuthorDraft(competitionRepositoryRoot, slug, input, design, audit, candidateDraft, roomAssets);
  const candidatePkg = parsePortablePackage(candidateBytes);
  const semanticErrors = typecheckPluginSources(candidatePkg.sourceFiles, candidatePkg.entries);
  if (semanticErrors.length > 0) {
    throw new CandidateCompilationError("typecheck", semanticErrors.slice(0, 20).join("\n"));
  }
  const archive = await storePayload<Buffer>(candidateBytes, "binary");

  const builtEngine = await buildTemporaryArtifact(slug, enginePkg, roomAssets);
  const builtCandidate = await buildTemporaryArtifact(slug, candidatePkg, roomAssets);
  try {
    signal.throwIfAborted();
    try {
      verifyContractsUnchanged(builtEngine.artifact.manifest.contracts, builtCandidate.artifact.manifest.contracts);
    } catch (error) {
      throw new PresentationGateError(error instanceof Error ? error.message : String(error));
    }

    await session.save("checking", archive);

    // Gate 2a.2: Validate present() scenes across all fuzz-captured states
    const capturedStates = fuzz?.capturedStates ?? [];
    let renderedSamples;
    try {
      renderedSamples = await validatePresentationOnFuzzStates(builtCandidate.artifact, capturedStates);
    } catch (error) {
      throw new PresentationGateError(error instanceof Error ? error.message : String(error));
    }

    // Gate 2b: Multimodal Visual Critic on models.validator (bounded 1-2 polish passes & recovery-reconciled)
    await normalizePendingCriticRepairDigests(progress, { db, buildId });
    const candidateCanonical = canonicalDraftDigest(candidateDraft);
    const visualPassesUsed = progress.criticCalls?.visual ?? 0;
    const pendingVisualRepair = pendingCriticRepair("visual_critic", progress, candidateCanonical);
    if (pendingVisualRepair !== null) {
      const nextStage = routeVisualCriticRejection(progress, pendingVisualRepair, candidateCanonical);
      await session.save(nextStage);
      return false;
    }
    if (progress.criticPendingRepair?.visual) {
      delete progress.criticPendingRepair.visual;
    }
    if (visualPassesUsed < MAX_VISUAL_CRITIC_PASSES) {
      progress.authoringPhase = "visual_critic";
      await session.save("checking");
      const snapshots = await renderVisualCriticSnapshots(competitionRepositoryRoot, input, renderedSamples, roomAssets);
      if (snapshots.length > 0) {
        const persistedSnapshots = await Promise.all(snapshots.map(async (snapshot, idx) => {
          const ref = await storeImage(snapshot.png, "image/png");
          return {
            id: `critic-${visualPassesUsed + 1}-${snapshot.viewport}-${idx}`,
            label: `${snapshot.label} (${snapshot.viewport})`,
            caption: `${snapshot.width}×${snapshot.height} preview sent to Visual Critic`,
            viewport: snapshot.viewport,
            width: snapshot.width,
            height: snapshot.height,
            mimeType: "image/png",
            ref,
          };
        }));
        await appendBuildActivity(db, buildId, [{
          id: `visual_critic:snapshots:${visualPassesUsed + 1}`,
          at: new Date().toISOString(),
          stage: "checking",
          phase: "visual_critic",
          kind: "stage",
          status: "completed",
          title: `Rendered ${persistedSnapshots.length} presentation preview ${persistedSnapshots.length === 1 ? "snapshot" : "snapshots"}`,
          text: persistedSnapshots.map(s => `${s.label} · ${s.width}×${s.height}`).join(" · "),
          images: persistedSnapshots,
        }], { liveStep: "Running Multimodal Visual Critic" });
      }
      const declaredRooms = storedRooms?.map(r => ({ id: r.asset.id, label: r.label, purpose: r.purpose }));
      const review = await runBoundedCritic(
        session,
        "visual_critic",
        MAX_VISUAL_CRITIC_PASSES,
        progress,
        visualCriticTask(input, design, presenterFile, renderedSamples, snapshots, declaredRooms),
        decodeVisualCriticReview,
        verdict => (verdict.verdict === "approved" ? "approved" : "needs_action"),
        signal,
        verdict => (verdict.verdict === "needs_polish" ? formatVisualRepairDiagnostic(verdict) : undefined),
        candidateCanonical,
      );
      if (review.kind === "stopped") {
        return false;
      }
      if (review.kind === "pending_repair" || (review.kind === "usable" && review.value.verdict === "needs_polish")) {
        const message = review.kind === "pending_repair"
          ? review.diagnostic
          : formatVisualRepairDiagnostic(review.value);
        const nextStage = routeVisualCriticRejection(progress, message, candidateCanonical);
        await session.save(nextStage);
        return false;
      }
    } else {
      // Even when visual passes are already exhausted, reconcile persisted criticStatus so a
      // preempted or failed final visual critic attempt cannot silently proceed to review_ready.
      const priorVisualStatus = progress.criticStatus?.visual;
      if (
        priorVisualStatus !== "approved"
        && priorVisualStatus !== "routed_to_repair"
        && priorVisualStatus !== "needs_action"
        && priorVisualStatus !== "skipped_budget"
      ) {
        await session.stop(
          progress.diagnostic ?? "The visual critic review was interrupted or failed before producing a usable verdict.",
          "failed",
        );
        return false;
      }
    }

    // Re-run independent fixtures on the final candidate artifact to seal the official Rules Check proof
    const commission = authoredCommission({ outcome: input.outcome, consequence: { kind: "record_result" } }, candidatePkg.design);
    const report = await runCompetitionFixtures({
      artifact: builtCandidate.artifact,
      profile: candidatePkg.fixtures,
      commission,
      bindings: await competitionFixtureBindings(builtCandidate.artifact, candidatePkg.fixtures, commission),
      collectAll: true,
      loadCase: async () => null,
      saveCase: async () => signal.throwIfAborted(),
      persistAttempt: async attempt => {
        signal.throwIfAborted();
        await session.save("checking", await storeJson(attempt));
      },
    });

    const { ownerId } = session.current();
    await saveDesignedPackage(
      db,
      ownerId,
      canonicalDigest({ library: candidatePkg.lock.slug }),
      builtCandidate.artifact,
      builtCandidate.renderer,
      builtCandidate.handoff.specification,
      { archive, digest: candidatePkg.baseDigest },
      async tx => {
        signal.throwIfAborted();
        await assertCompetitionOperator(tx, ownerId);
        const ref = await prepareRulesCheck(tx, builtCandidate.artifact.packageDigest, report);
        await saveRulesCheck(tx, builtCandidate.artifact.packageDigest, ref);
        await checkpointBuild(tx, session.current(), "review_ready", progress, ref, builtCandidate.artifact.packageDigest);
      },
    );
    await appendBuildActivity(db, buildId, [{
      id: `gate2:ready:${Date.now()}`,
      at: new Date().toISOString(),
      stage: "review_ready",
      phase: "rendering",
      kind: "stage",
      status: "completed",
      title: "Build ready for operator review",
    }], {
      workspaceStatus: "closed",
      liveStep: "Ready for review",
      liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
    });
    return true;
  } finally {
    await Promise.all([builtEngine.dispose(), builtCandidate.dispose()]);
  }
}

// A fresh claim inside a gate means the previous worker never finished it.
// Save before expensive work so even SIGKILL consumes a recovery attempt.
export async function resumeBuildCheck(
  stage: BuildRow["stage"],
  progress: Pick<BuildCheckpoint, "checkRestarts">,
  session: Pick<BuildSession, "save" | "stop">,
) {
  if (stage !== "compiling" && stage !== "checking") return true;
  if ((progress.checkRestarts ?? 0) >= 2) {
    await session.stop("Build checks were interrupted three times. Inspect worker memory and logs before continuing.", "needs_revision");
    return false;
  }
  progress.checkRestarts = (progress.checkRestarts ?? 0) + 1;
  await session.save(stage);
  return true;
}

async function work(db: DrizzleDB, claimed: BuildRow, signal: AbortSignal) {
  let state: Awaited<ReturnType<typeof loadBuild>>;
  try {
    state = await loadBuild(claimed);
  } catch (error) {
    // Never redispatch from a guessed checkpoint or keep reclaiming a damaged queue head.
    signal.throwIfAborted();
    await db.update(builds).set({ stage: "failed", ownerEpoch: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(owned(claimed), activeBuild));
    console.error("[puzzler] unreadable build checkpoint", claimed.id, error instanceof Error ? error.name : "unknown");
    return;
  }
  const { input, progress } = state;
  const session = buildSession(db, claimed, state, signal);
  try {
    if (claimed.stage === "interrupted") {
      if (progress.codex && !isCodexConfigured()) {
        // Keep the pending turn for reconciliation. The original deadline bounds retries
        // even if every replacement worker is missing the key.
        const runtime = await readBuildRuntime(db, claimed.id);
        const deadline = Math.max(progress.codex.deadline, runtime?.workspaceDeadlineAt?.getTime() ?? 0);
        if (Date.now() >= deadline + reconciliationMs) {
          progress.diagnostic = `${MISSING_CODEX_KEY} Cancellation could not be confirmed before the workspace deadline.`;
          await session.save("cancelled");
          return;
        }
        if (progress.diagnostic !== MISSING_CODEX_KEY) {
          progress.diagnostic = MISSING_CODEX_KEY;
          await session.save("interrupted");
        }
        return "defer";
      }
      if (input.kind === "presentation_edit") {
        await editPresentationInSandbox(db, session, state, signal);
        return;
      }
      if (!progress.design || !progress.audit) throw new Error("Missing interrupted build inputs");
      await implementInSandbox(db, session, state, await readJson(progress.design), await readJson(progress.audit), undefined, signal);
      return;
    }
    await assertCompetitionOperator(db, claimed.ownerId);
    await session.recover();
    if (!await resumeBuildCheck(claimed.stage, progress, session)) return;
    if (input.kind === "presentation_edit") {
      const editSpec = input.presentationEdit;
      if (!editSpec) throw new Error("Missing presentation edit inputs");
      for (;;) {
        signal.throwIfAborted();
        const { stage } = session.current();
        if (stage === "authoring") {
          if (!isCodexConfigured()) return await session.stop(MISSING_CODEX_KEY);
          const resumeLater = await editPresentationInSandbox(db, session, state, signal);
          if (resumeLater) return;
        } else if (stage === "compiling" || stage === "checking") {
          if (!progress.draft) {
            await session.save("authoring");
            continue;
          }
          try {
            await appendBuildActivity(db, claimed.id, [{
              id: `stage:present:validate:${Date.now()}`,
              at: new Date().toISOString(),
              stage: "checking",
              phase: "rendering",
              kind: "stage",
              status: "in_progress",
              title: "Validating revised presentation across the full recording",
            }], { liveStep: "Validating revised presentation" });
            const draft = await readJson(progress.draft);
            signal.throwIfAborted();
            const attemptNumber = (progress.presentationRevisions?.length ?? 0) + 1;
            const { revisionId, previewSource } = await registerPresentationEditRevision(db, {
              actorId: claimed.ownerId,
              buildId: claimed.id,
              attemptNumber,
              versionDigest: editSpec.versionDigest,
              gameId: editSpec.gameId,
              baseRevision: editSpec.baseRevision,
              sourceDigest: editSpec.sourceDigest,
              audience: editSpec.audience,
              momentIds: editSpec.annotations.map(a => a.momentId),
              draft,
            });
            progress.presentationRevisionId = revisionId;
            const priorRevisions = progress.presentationRevisions ?? [];
            progress.presentationRevisions = priorRevisions.some(r => r.revisionId === revisionId)
              ? priorRevisions
              : [...priorRevisions, { revisionId, createdAt: new Date().toISOString() }];
            delete progress.diagnostic;
            // Render after-snapshots of up to 3 annotated (or first play) moments into the session gallery.
            const previewMomentIds = Array.from(new Set(editSpec.annotations.map(a => a.momentId))).slice(0, 3);
            if (previewMomentIds.length === 0) {
              const firstPlay = previewSource.moments.find(m => m.scene.kind === "play") ?? previewSource.moments[0];
              if (firstPlay) previewMomentIds.push(firstPlay.id);
            }
            const previewImages = [];
            for (const mId of previewMomentIds) {
              const png = await renderMomentSnapshotPng(db, previewSource, mId, 1280, 720).catch(() => null);
              if (!png) continue;
              const moment = previewSource.moments.find(m => m.id === mId);
              previewImages.push({
                id: `proposal-${revisionId}-${mId.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
                label: `Proposed ${revisionId} · #${moment?.ordinal ?? ""} ${moment?.scene.title || mId}`.trim(),
                viewport: "desktop" as const,
                width: 1280,
                height: 720,
                mimeType: "image/png",
                ref: await storeImage(png, "image/png"),
              });
            }
            await appendBuildActivity(db, claimed.id, [{
              id: `stage:present:ready:${revisionId}`,
              at: new Date().toISOString(),
              stage: "review_ready",
              phase: "rendering",
              kind: "stage",
              status: "completed",
              title: `Presentation proposal ${revisionId} ready for review`,
              text: "Compare Published vs Proposed in the Presentation tab, or send follow-up guidance here to refine it further.",
              ...(previewImages.length > 0 ? { images: previewImages } : {}),
            }], {
              workspaceStatus: progress.codex ? "warm_paused" : "closed",
              liveStep: `Proposal ${revisionId} ready for review`,
              liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
            });
            await session.save("review_ready");
            return;
          } catch (error) {
            if (!(error instanceof PresenterValidationError)) throw error;
            progress.diagnostic = error.message.slice(0, 1600);
            delete progress.draft;
            await appendBuildActivity(db, claimed.id, [{
              id: `gate:present:error:${Date.now()}`,
              at: new Date().toISOString(),
              stage: "checking",
              phase: "rendering",
              kind: "diagnostic",
              status: "failed",
              title: "Presentation validation failed · routing back to Codex",
              text: progress.diagnostic,
            }], { liveStep: "Validation failed · preparing repair" });
            const renderAttempts = progress.criticCalls?.render ?? 0;
            await session.save(renderAttempts < input.maxBuildAttempts + (progress.extraAttempts ?? 0) ? "authoring" : "needs_revision");
          }
        } else {
          return;
        }
      }
    }
    const base = input.baseVersionDigest ? await installedPortablePackage(db, input.baseVersionDigest) : undefined;
    let reviewFindings = progress.rejectedAudit && (await readJson(progress.rejectedAudit)).findings;
    const ensureSessionTitle = async () => {
      if (progress.sessionTitle) return;
      const existingRuntime = await readBuildRuntime(db, claimed.id);
      if (existingRuntime?.sessionTitle) {
        progress.sessionTitle = existingRuntime.sessionTitle;
        return;
      }
      const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, existingRuntime);
      if (effectiveBudget !== undefined && progress.estimatedCostUsd >= effectiveBudget) return;
      const eligible = await eligibleBuilderModels(db);
      const namingModel = pickSessionNamingModel(eligible, progress.models?.planning ?? progress.model);
      if (!namingModel) return;
      await assertCompetitionOperator(db, claimed.ownerId);
      const named = await inferBuildSessionTitle({
        id: claimed.id,
        epoch: claimed.ownerEpoch!,
        brief: input.brief,
        seatCount: input.seatCount,
        baseTitle: base?.design.title,
        model: namingModel,
        signal,
      });
      if (!named) return;
      progress.sessionTitle = named.title;
      progress.estimatedCostUsd += named.costUsd ?? 0;
      progress.costBreakdown = progress.costBreakdown ?? [];
      recordProviderAttemptCost(progress.costBreakdown, "naming", namingModel, named.record, named.costUsd);
      await appendBuildActivity(db, claimed.id, [{
        id: `stage:naming:done`,
        at: new Date().toISOString(),
        stage: session.current().stage,
        phase: "naming",
        kind: "stage",
        status: "completed",
        title: `Named session: ${named.title}`,
      }], {
        liveStep: `Session named: ${named.title}`,
        liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
      });
      await upsertBuildRuntime(db, claimed.id, { sessionTitle: named.title });
    };
    for (;;) {
      signal.throwIfAborted();
      const { stage } = session.current();
      const { diagnostic } = progress;
      if ((stage === "designing" || stage === "specifying_tests" || stage === "authoring") && !isCodexConfigured()) {
        await session.stop(MISSING_CODEX_KEY);
        return;
      }
      if (stage === "designing") {
        const proposal = progress.design && await readJson(progress.design);
        const task = designTask(input, base, diagnostic, proposal, reviewFindings);
        await session.generate(task, value => decodeDesign(value, proposal), (ref, design) => {
          progress.design = ref;
          if (design.issues.length) return "Unresolved design issues: " + design.issues.join("; ");
        });
      } else if (stage === "specifying_tests" && progress.design) {
        await ensureSessionTitle();
        const design = await readJson(progress.design);
        const task = auditTask(input, design, diagnostic, base, reviewFindings);
        await session.generate(task, value => decodeReview(value, design), (ref, audit) => {
          if (audit.verdict === "needs_revision") {
            progress.rejectedAudit = ref;
            reviewFindings = audit.findings;
            return audit.findings.join(" ");
          }
          delete progress.rejectedAudit;
          progress.audit = ref;
        });
      } else if (stage === "authoring" && progress.design && progress.audit) {
        await ensureSessionTitle();
        const [design, audit] = await Promise.all([readJson(progress.design), readJson(progress.audit)]);
        if (base && !progress.changes) progress.changes = revisionChanges(base, design, audit);
        // Milestone 3: Generate build-time style-anchored custom rooms once before opening the authoring workspace.
        if (!progress.roomGenerationAttempted && !progress.codex) {
          const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, await readBuildRuntime(db, claimed.id));
          const remaining = effectiveBudget === undefined ? undefined : Math.max(0, effectiveBudget - progress.estimatedCostUsd);
          await appendBuildActivity(db, claimed.id, [{
            id: `stage:rooms:start`,
            at: new Date().toISOString(),
            stage: "authoring",
            phase: "room_backgrounds",
            kind: "stage",
            status: "in_progress",
            title: "Generating custom House room backgrounds",
          }], { liveStep: "Generating custom room backgrounds" });
          const roomOutcome = await generateBuildRoomBackgrounds(db, {
            buildId: claimed.id,
            ownerId: claimed.ownerId,
            ownerEpoch: claimed.ownerEpoch ?? undefined,
            repositoryRoot: competitionRepositoryRoot,
            backgroundId: input.backgroundId,
            design,
            remainingBudgetUsd: remaining,
            signal,
          });
          signal.throwIfAborted();
          progress.roomGenerationAttempted = true;
          if (roomOutcome.rooms.length > 0) {
            progress.roomAssets = await storeJson(roomOutcome.rooms);
          }
          if (roomOutcome.calls > 0) {
            progress.estimatedCostUsd += roomOutcome.estimatedCostUsd;
            progress.unpricedAttempts += roomOutcome.unpricedCalls;
            progress.costBreakdown = progress.costBreakdown ?? [];
            recordPhaseCost(progress.costBreakdown, {
              phase: "room_backgrounds",
              model: roomOutcome.model,
              calls: roomOutcome.calls,
              estimatedCostUsd: roomOutcome.estimatedCostUsd,
              reportedSpendUsd: roomOutcome.estimatedCostUsd,
              effectiveCostUsd: roomOutcome.estimatedCostUsd,
              unpricedCalls: roomOutcome.unpricedCalls,
            });
          }
          const roomImages = roomOutcome.rooms.map((room, idx) => ({
            id: `room-${room.asset.id}-${idx}`,
            label: room.label,
            caption: room.purpose,
            viewport: "desktop" as const,
            width: room.asset.width,
            height: room.asset.height,
            mimeType: room.asset.mimeType,
            ref: room.bytesRef,
          }));
          await appendBuildActivity(db, claimed.id, [{
            id: `stage:rooms:done`,
            at: new Date().toISOString(),
            stage: "authoring",
            phase: "room_backgrounds",
            kind: "stage",
            status: "completed",
            title: roomOutcome.rooms.length > 0
              ? `Generated ${roomOutcome.rooms.length} custom room ${roomOutcome.rooms.length === 1 ? "background" : "backgrounds"}`
              : "Using standard House room background",
            ...(roomImages.length > 0 ? { images: roomImages } : {}),
          }], {
            liveStep: "Room backgrounds ready",
            liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
          });
          await session.save("authoring");
        }
        const resumeLater = await implementInSandbox(db, session, state, design, audit, base, signal);
        if (resumeLater) return;
      } else if (stage === "compiling" || stage === "checking") {
        const slug = base?.lock.slug ?? "idea-" + claimed.id;
        const phase = progress.authoringPhase ?? "engine";
        try {
          if (phase === "engine" || phase === "engine_critic") {
            await runGate1Engine(db, session, state, slug, signal);
          } else {
            const finalized = await runGate2Rendering(db, session, state, slug, signal);
            if (finalized) {
              if (progress.codex) await closeWorkspace(progress.codex.id);
              return;
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          const isGateError = error instanceof CandidateCompilationError
            || error instanceof CompetitionFixtureFailure
            || error instanceof FuzzRolloutFailure
            || error instanceof PresentationGateError;
          if (!isGateError) throw error;
          let message = error.message;
          if (error instanceof CompetitionFixtureFailure && progress.audit) {
            const audit = await readJson(progress.audit);
            const step = audit.fixtures.find(fixture => fixture.id === error.caseId)?.steps.find(step => step.id === error.stepId);
            if (step && !message.includes("fixture failures:")) message += " in " + step.operation;
            if (error.cause instanceof Error && !message.includes(error.cause.message)) message += ". " + error.cause.message;
          }
          progress.diagnostic = message.slice(0, 1600);
          await appendBuildActivity(db, claimed.id, [{
            id: `gate:error:${Date.now()}`,
            at: new Date().toISOString(),
            stage: session.current().stage,
            phase,
            kind: "diagnostic",
            status: "failed",
            title: `${phase === "rendering" || phase === "visual_critic" ? "Gate 2" : "Gate 1"} failed · routing back to Codex`,
            text: progress.diagnostic,
          }], { liveStep: "Gate failed · preparing repair" });
          if (phase === "rendering" || phase === "visual_critic") {
            progress.authoringPhase = "rendering";
            const renderAttempts = progress.criticCalls?.render ?? 0;
            await session.save(renderAttempts < MAX_RENDER_ATTEMPTS + (progress.extraAttempts ?? 0) ? "authoring" : "needs_revision");
          } else {
            progress.authoringPhase = "engine";
            await session.save(progress.calls.implement < input.maxBuildAttempts + (progress.extraAttempts ?? 0) ? "authoring" : "needs_revision");
          }
        }
      } else {
        if (stage === "specifying_tests" || stage === "authoring") throw new Error("Missing checkpoint for build step");
        return;
      }
    }
  } catch (error) {
    if (signal.aborted || !session.current().ownerEpoch || error instanceof RoomBuildLeaseLostError) return;
    console.error("[puzzler] build step failed", claimed.id, session.current().stage, error instanceof Error ? error.name : "unknown");
    if (claimed.stage === "interrupted") return; // Keep retrying cleanup, including across worker loss.
    // Keep diagnostics with operator-restricted evidence. Never log a provider request or source.
    const evidence = await storeJson(sanitizedPuzzlerDiagnostic(error));
    progress.diagnostic = "The build could not complete this step. Check the worker diagnostics before trying again.";
    await appendBuildActivity(db, claimed.id, [{
      id: `worker:error:${Date.now()}`,
      at: new Date().toISOString(),
      stage: "failed",
      kind: "diagnostic",
      status: "failed",
      title: "Build step failed",
      text: progress.diagnostic,
    }], { liveStep: "Build failed" });
    await session.save("failed", evidence);
  } finally {
    // Only delete the hosted Codex container on terminal success (for full game builds) or explicit cancellation.
    // On timeout, pause, needs_revision, or presentation_edit review_ready, keep the container warm for iterative steering!
    const finalStage = session.current().stage;
    const keepWarmOnReviewReady = input.kind === "presentation_edit" && finalStage === "review_ready";
    if (progress.codex && isCodexConfigured() && !session.current().ownerEpoch && (finalStage === "cancelled" || (finalStage === "review_ready" && !keepWarmOnReviewReady))) {
      await closeWorkspace(progress.codex.id);
      await upsertBuildRuntime(db, claimed.id, { workspaceStatus: "closed" }).catch(() => {});
    }
  }
}

/** The lease survives a task loss. All progress and charges are recorded independently of this process. */
export async function runAuthorBuild(db: DrizzleDB, id?: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const row = await db.transaction(async tx => {
    const [job] = await tx.select({id: builds.id}).from(builds).where(and(claimable, id ? eq(builds.id, id) : undefined))
      .orderBy(asc(builds.createdAt)).limit(1).for("update", {skipLocked: true});
    if (!job) return;
    return (await tx.update(builds).set({ownerEpoch: randomUUID(), leaseExpiresAt: lease}).where(eq(builds.id, job.id)).returning())[0];
  });
  if (!row) return false;
  const lost = new AbortController();
  const heartbeat = setInterval(async () => {
    try {
      const [renewed] = await db.update(builds).set({leaseExpiresAt: lease}).where(and(owned(row), activeBuild)).returning({id: builds.id});
      if (!renewed) lost.abort();
    } catch (error) { lost.abort(error); }
  }, 10_000);
  let defer = false;
  try {
    defer = await work(db, row, signal ? AbortSignal.any([signal, lost.signal]) : lost.signal) === "defer";
  } finally {
    clearInterval(heartbeat);
    // Let the existing lease expire on deferred cleanup so other builds can run first.
    if (!defer) await db.update(builds).set({ownerEpoch: null, leaseExpiresAt: null}).where(owned(row));
  }
  return true;
}
