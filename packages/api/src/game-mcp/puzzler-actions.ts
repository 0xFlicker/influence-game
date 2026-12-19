import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import { puzzlerInputs, puzzlerOutputs, type PuzzlerToolName } from "./puzzler-contracts";
import type { DrizzleDB } from "../db";
import { assertCompetitionOperator } from "../services/puzzler/access";
import { PuzzlerError } from "../services/puzzler/journal";
import {
  decodePuzzlerRequest,
  createOperatorPuzzlerMatch,
  startOperatorPuzzlerMatch,
} from "../services/puzzler/operations";
import { readSceneAcceptedResult, readFrozenSource, readPuzzlerScenePage } from "../services/puzzler/scene-source";
import { listPresentationRevisions, updatePresentation } from "../services/puzzler/revisions";
import {
  listBuildCheckpoints,
  readBuildDraft,
  resumeBuild,
} from "../services/competitions/authoring/build-checkpoints";
import {
  createBuild,
  createPresentationEditBuild,
  listBuilds,
  cancelBuild,
  readBuildBrief,
} from "../services/competitions/authoring/build-store";
import {
  qualifyPortablePackage,
  releasePortablePackage,
  readPortablePackageJob,
} from "../services/competitions/portable-jobs";
import {
  castChoices,
  editorDiagnostics,
  editorLibrary,
  editorPreview,
  editorRecording,
  editorRecordings,
  editorVersion,
  modelChoices,
  resolveRef,
  reviewKey,
  shortRef,
} from "./puzzler-editor";
import { assertMcpOutputSchema } from "./output-validation";

function buildView(b: Awaited<ReturnType<typeof createBuild>>) {
  return {
    buildRef: shortRef("b", b.id),
    stage: b.stage,
    brief: b.brief,
    attempt: b.attempt,
    estimatedCostUsd: b.estimatedCostUsd,
    unpricedAttempts: b.unpricedAttempts,
    diagnostic: b.diagnostic ?? null,
    versionRef: b.versionDigest ? shortRef("v", b.versionDigest) : null,
  };
}
function feedbackView(b: Awaited<ReturnType<typeof createPresentationEditBuild>>) {
  const status = b.stage === "review_ready"
    ? "ready"
    : b.stage === "cancelled"
      ? "cancelled"
      : b.stage === "failed" || b.stage === "needs_revision"
        ? "failed"
        : "running";
  return {
    jobRef: shortRef("f", b.id),
    status,
    revisionId: b.presentationEdit?.revisionId ?? null,
    failure: b.stage === "cancelled" ? null : (b.diagnostic ?? null),
    momentId: b.presentationEdit?.annotations[0]?.momentId ?? "",
    cancelling: b.stage === "interrupted",
    estimatedCostUsd: b.estimatedCostUsd,
    unpricedAttempts: b.unpricedAttempts,
  };
}
function editionView(index: Awaited<ReturnType<typeof listPresentationRevisions>>) {
  return {
    active: index.active,
    generation: index.generation,
    revisions: index.revisions.map(({ id, label, published, everPublished }) => ({
      id,
      label,
      published,
      everPublished,
    })),
  };
}

interface Arguments {
  attempt: number;
  versionRef: string;
  recordingRef: string;
  jobId: string;
  jobRef: string;
  buildRef: string;
  requestId: string;
  momentId: string;
  feedback: string;
  baseRevision: string;
  revisionId: string;
  expectedGeneration: number;
  review: string;
  audience?: "combined" | "public";
  maxBuildCostUsd?: number;
  baseVersionRef?: string;
  referenceVersionRef?: string;
  seed: string;
  outcome: OutcomeRequirement;
  maxProviderCostUsd?: number;
  reasoningEffort?: "low" | "medium" | "high";
  seats: { profileRef: string; model: string }[];
}

async function perform(db: DrizzleDB, userId: string, name: PuzzlerToolName, args: Arguments) {
  switch (name) {
    case "list_competition_library":
      return editorLibrary(db);
    case "list_competition_builds": {
      const { builds, available } = await listBuilds(db, userId);
      return { builds: builds.map(buildView), available };
    }
    case "create_competition_build": {
      const { baseVersionRef, referenceVersionRef, ...request } = args;
      return buildView(
        await createBuild(db, userId, {
          ...request,
          ...(baseVersionRef && { baseVersionDigest: (await editorVersion(db, baseVersionRef)).digest }),
          ...(referenceVersionRef && { referenceVersionDigest: (await editorVersion(db, referenceVersionRef)).digest }),
        }),
      );
    }
    case "list_competition_submissions":
    case "read_competition_submission":
    case "resume_competition_build":
    case "cancel_competition_build": {
      const { buildRef, attempt, ...request } = args;
      const target = resolveRef((await listBuilds(db, userId)).builds, (b) => shortRef("b", b.id), buildRef);
      if (name === "list_competition_submissions") {
        const listed = await listBuildCheckpoints(db, userId, target.id);
        return {
          checkpoints: listed.checkpoints
            .filter(item => item.kind !== "wip")
            .map(({ attempt, createdAt, files, changes }) => ({ attempt, createdAt, files, changes })),
        };
      }
      if (name === "read_competition_submission") return readBuildDraft(db, userId, target.id, String(attempt));
      if (name === "resume_competition_build")
        return buildView(await resumeBuild(db, userId, target.id, String(attempt), request));
      return buildView(await cancelBuild(db, userId, target.id));
    }
    case "read_competition_package_job": {
      const j = await readPortablePackageJob(db, args.jobId);
      return { jobId: j.id, stage: j.stage, error: j.error };
    }
    case "list_puzzler_cast":
      return {
        agents: (await castChoices(db, userId)).map((a) => ({ profileRef: shortRef("a", a.id), name: a.name })),
        models: await modelChoices(db),
      };
  }
  const v = await editorVersion(db, args.versionRef);
  switch (name) {
    case "list_puzzler_recordings":
      return editorRecordings(db, v.digest);
    case "read_competition_rules":
      return readBuildBrief(db, v.digest);
    case "qualify_competition_version": {
      const j = await qualifyPortablePackage(db, userId, v.digest);
      return { jobId: j.id, stage: j.stage, error: j.error };
    }
    case "list_puzzler_feedback": {
      const { builds } = await listBuilds(db, userId);
      const jobs = builds.filter(b => b.kind === "presentation_edit" && b.versionDigest === v.digest);
      return { jobs: jobs.map(feedbackView) };
    }
    case "cancel_puzzler_feedback": {
      const { builds } = await listBuilds(db, userId);
      const jobs = builds.filter(b => b.kind === "presentation_edit" && b.versionDigest === v.digest);
      const j = resolveRef(jobs, (item) => shortRef("f", item.id), args.jobRef);
      return feedbackView(await cancelBuild(db, userId, j.id));
    }
    case "create_puzzler_match": {
      const profiles = await castChoices(db, userId);
      const seats = args.seats.map((s) => ({
        model: s.model,
        agentProfileId: resolveRef(profiles, (a) => shortRef("a", a.id), s.profileRef).id,
      }));
      const match = await createOperatorPuzzlerMatch(db, userId, {
        requestId: args.requestId,
        seed: args.seed,
        seats,
        versionDigest: v.digest,
        qualification: v.status === "candidate",
        commission: {
          criteriaId: v.criteriaId,
          tiePolicyId: v.tiePolicyId,
          outcome: args.outcome,
          consequence: { kind: "record_result" },
        },
        ...(args.maxProviderCostUsd !== undefined && { maxProviderCostUsd: args.maxProviderCostUsd }),
        ...(args.reasoningEffort !== undefined && { reasoningEffort: args.reasoningEffort }),
      });
      return { recordingRef: shortRef("g", match.gameId) };
    }
  }
  const { gameId } = await editorRecording(db, v.digest, args.recordingRef);
  switch (name) {
    case "run_puzzler_match":
      return { status: (await startOperatorPuzzlerMatch(db, gameId, "models", userId)).status };
    case "read_puzzler_results":
      return (await readSceneAcceptedResult(db, gameId)).result;
    case "read_puzzler_diagnostics":
      return editorDiagnostics(db, gameId);
    case "release_competition_version":
      return { status: (await releasePortablePackage(db, userId, v.digest, gameId)).status };
    case "list_puzzler_presentation_revisions":
      return editionView(await listPresentationRevisions(db, gameId));
    case "preview_puzzler_presentation_revision":
      return editorPreview(db, gameId, args.revisionId, args.momentId, args.audience);
    case "submit_puzzler_feedback": {
      const source = await readPuzzlerScenePage(db, gameId, { kind: args.audience ?? "combined" }, args.baseRevision);
      if (!source) throw new PuzzlerError("Preview this revision first. The picture is still preparing.");
      return feedbackView(
        await createPresentationEditBuild(db, userId, {
          requestId: args.requestId,
          gameId,
          versionDigest: v.digest,
          baseRevision: args.baseRevision,
          sourceDigest: source.sourceDigest,
          audience: args.audience ?? "combined",
          annotations: [{ momentId: args.momentId, note: args.feedback }],
          ...(args.maxBuildCostUsd !== undefined ? { maxBuildCostUsd: args.maxBuildCostUsd } : {}),
        }),
      );
    }
    case "publish_puzzler_presentation_revision":
    case "discard_puzzler_presentation_revision": {
      const source = await readFrozenSource(db, gameId, { kind: "combined" }, args.revisionId);
      if (args.review !== reviewKey(gameId, args.revisionId, args.expectedGeneration, source.sourceDigest))
        throw new PuzzlerError("Preview the exact revision and use its review reference.");
      return editionView(
        await updatePresentation(db, userId, gameId, name.startsWith("publish") ? "publish" : "discard", {
          revisionId: args.revisionId,
          expectedGeneration: args.expectedGeneration,
          expectedVersionDigest: v.digest,
          sourceDigest: source.sourceDigest,
        }),
      );
    }
  }
}

export async function executePuzzlerTool(db: DrizzleDB, userId: string, name: PuzzlerToolName, raw: unknown) {
  try {
    await assertCompetitionOperator(db, userId);
    const args = decodePuzzlerRequest<Arguments>(puzzlerInputs[name], raw ?? {}, name);
    const output = await perform(db, userId, name, args);
    await assertCompetitionOperator(db, userId);
    assertMcpOutputSchema(name, puzzlerOutputs[name], output);
    return { structuredContent: output, content: [{ type: "text" as const, text: JSON.stringify(output) }] };
  } catch (error) {
    if (error instanceof PuzzlerError)
      return { isError: true, content: [{ type: "text" as const, text: error.message }] };
    throw error;
  }
}
