import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { unzipSync } from "fflate";
import OpenAI from "openai-agents-sdk";
import sharp from "sharp";
import { createExactStructuredOutputArtifact } from "@influence/engine";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { profiledWindow } from "@influence/engine/competitions/communication";
import type { BuiltCompetitionPackage, CompetitionMediaAsset, ScenePresentationManifest } from "@influence/engine/competitions/manifest";
import { packageOperations } from "@influence/engine/competitions/package-contract";
import { CompetitionRuntimeError, makeRequest, operations, roleForOperation, type OperationContracts } from "@influence/engine/competitions/protocol";
import { byteDigest } from "@influence/engine/competitions/package-integrity";
import { assertConcreteSchema, canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { CandidateCompilationError, compilePlugin, typecheckPluginSources } from "../../../competition-sandbox/compiler";
import { sdkTypesJson } from "../../../competition-sandbox/sdk-types";
import type { SdkTypeBundle } from "../../../competition-sandbox/build-sdk-types";
import { counterDraft } from "../../../competition-authoring/workbench/test-counter";
import { previewSource } from "../../../competition-authoring/preview/cli";
import { resolveSceneBackground } from "../../puzzler/presentation-assets";
import { parsePortablePackage, verifyPortableDependencies } from "../portable-package";
import { canonicalDraftDigest, packAuthorDraft, type AuthorBrief, type SourceDraft } from "./author-contract";
import { defaultBuilderModels, isEligibleOpenAiSixPlusModelId } from "./build-provider";
import type { CriticOutcome } from "./build-session";
import { setPayloadObjectStoreForTests, storeJson } from "../../payload-storage";
import { MemoryPayloadStore, testPayloadStore } from "../../../__tests__/payload-test-store";
import { normalizePendingCriticRepairDigests, type BuildCheckpoint } from "./build-store";
import {
  pendingCriticRepair,
  routeEngineCriticRejection,
  routeVisualCriticRejection,
  runBoundedCritic,
  type BoundedCriticSession,
} from "./build-worker";
import { codexCharge, MAX_RENDER_ATTEMPTS } from "./codex-build";
import { updateWorkspaceModel } from "./codex-client";
import { workspaceFiles } from "./codex-workspace";
import {
  decodeEngineCriticReview, decodeVisualCriticReview, engineCriticTask, preparePreviewAssetsAndScenes,
  verifyPresenterIsolation, visualCriticTask,
} from "./critics";
import { runAdversarialFuzzRollout, synthesizeFromSchema } from "./fuzz-runner";
import { competitionHandoff } from "./package";
import { buildRoomPrompt, planBuildRooms } from "./room-generator";
import { fixtureAudit, fixtureDesign } from "./test-fixtures";

const root = resolve(import.meta.dir, "../../../../../..");
const brief: AuthorBrief = {
  brief: "A test of visible tokens",
  outcome: { kind: "ranking" },
  seatCount: 4,
  backgroundId: defaultCompetitionBackgroundId,
};

test("OpenAI 6+ tier regex accepts gpt-6+ models and rejects gpt-5, gpt-4, and non-OpenAI names", () => {
  for (const ok of ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-7-nova", "gpt-10-pro"]) {
    expect(isEligibleOpenAiSixPlusModelId(ok)).toBe(true);
  }
  for (const bad of ["gpt-5-mini", "gpt-5.4-nano", "gpt-5.6-luna", "gpt-4o", "claude-sonnet-4-6", "gemini-3.5-flash", "grok-4-6"]) {
    expect(isEligibleOpenAiSixPlusModelId(bad)).toBe(false);
  }
  const defaults = defaultBuilderModels([
    { catalogId: "openai:gpt-6-luna", modelId: "gpt-6-luna", displayName: "OpenAI gpt-6-luna", providerProfileId: "openai", rateCard: { version: "1", catalogId: "openai:gpt-6-luna", serviceTier: "flex", source: "test", rates: { inputPer1M: 0.1, cachedInputPer1M: 0.05, outputPer1M: 0.2 } }, supportsImageInput: true },
    { catalogId: "openai:gpt-6.1-terra", modelId: "gpt-6.1-terra", displayName: "OpenAI gpt-6.1-terra", providerProfileId: "openai", rateCard: { version: "1", catalogId: "openai:gpt-6.1-terra", serviceTier: "default", source: "test", rates: { inputPer1M: 1, cachedInputPer1M: 0.5, outputPer1M: 2 } }, supportsImageInput: true },
    { catalogId: "openai:gpt-6.2-sol", modelId: "gpt-6.2-sol", displayName: "OpenAI gpt-6.2-sol", providerProfileId: "openai", rateCard: { version: "1", catalogId: "openai:gpt-6.2-sol", serviceTier: "default", source: "test", rates: { inputPer1M: 2, cachedInputPer1M: 1, outputPer1M: 4 } }, supportsImageInput: true },
    { catalogId: "openai:gpt-6.3-astra", modelId: "gpt-6.3-astra", displayName: "OpenAI gpt-6.3-astra", providerProfileId: "openai", rateCard: { version: "1", catalogId: "openai:gpt-6.3-astra", serviceTier: "default", source: "test", rates: { inputPer1M: 3, cachedInputPer1M: 1.5, outputPer1M: 6 } }, supportsImageInput: true },
  ]);
  expect(defaults).toEqual({
    planning: "openai:gpt-6.1-terra",
    engine: "openai:gpt-6.1-terra",
    rendering: "openai:gpt-6.3-astra",
    validator: "openai:gpt-6.2-sol",
  });
});

function typedCounterSource(increasing = true) {
  const initial = increasing ? "0" : "config.tokenValue";
  const final = increasing ? "2" : "0";
  return `
import { packageOperations } from "./competitions/package-contract";
import { CompetitionRuntimeError } from "./competitions/protocol";
import { objectSchema } from "./competitions/schemas";
const number = { type: "integer" };
const state = objectSchema({ tokens: number });
const action = objectSchema({ kind: { const: "take" } });
const empty = objectSchema({});
export const modules = packageOperations<
  { tokenValue: number },
  { tokens: number },
  { tokens: number },
  { kind: "take" },
  null,
  { tokens: number },
  { tokens: number },
  Record<string, never>,
  { tokens: number }
>({
  configSchema: objectSchema({ tokenValue: number }), stateSchema: state, observationSchema: state,
  eventSchema: state, actionSchema: action, automaticSchema: { type: "null" },
  lookupInputSchema: empty, lookupResultSchema: state,
  implement: {
    initialize: ({ config }) => ({ state: { tokens: ${initial} }, events: [{ tokens: ${initial} }] }),
    next: ({ state }) => ${increasing ? "!" : ""}state.tokens ? { kind: "decision", actorId: "p1", opportunityId: "turn", instructions: "Take", actionSchema: action,
      tools: [{ id: "peek", label: "Peek", inputSchema: empty }] } : { kind: "terminal" },
    propose: ({ command }) => {
      if (command.kind !== "action" || command.actorId !== "p1") throw new CompetitionRuntimeError("invalid_action", "Wrong actor");
      return { state: { tokens: ${final} }, events: [{ tokens: ${final} }] };
    },
    replay: ({ events }) => ({ state: events.at(-1)! }),
    observe: ({ state, audience }) => ({ observation: audience.kind === "seat" && audience.playerId === "p2" ? { tokens: -1 } : state }),
    context: ({ actorId }) => ({ system: "Take", user: actorId, compactableHistory: [] }),
    lookup: ({ observation }) => ({ data: observation }),
    present: ({ kind }) => {
      if (kind === "play") return [{ kind: "play", title: "Count", action: "Take" }];
      if (kind === "rules") return [{ kind: "rules", title: "Count", rules: ["Take"] }];
      if (kind === "conversation") return [{ kind: "conversation", title: "Count" }];
      return [{ kind: "results", title: "Count" }];
    },
    result: () => ({ orderedPlayerIds: ${increasing ? '["p1","p2","p3","p4"]' : '["p1","p2"]'} }),
  },
});
`;
}

test("compilePlugin runs real ts.createProgram semantic typechecking against SDK definitions", async () => {
  const valid = counterDraft(typedCounterSource(true));
  expect(typecheckPluginSources(valid.sourceFiles, valid.entries)).toEqual([]);
  await expect(compilePlugin(valid.sourceFiles, valid.entries, { typecheck: true })).resolves.toBeDefined();

  const semanticBugSource = typedCounterSource(true).replace(
    "return { state: { tokens: 2 }, events: [{ tokens: 2 }] };",
    "const broken: number = 'not-a-number'; return { state: { tokens: broken }, events: [{ tokens: broken }] };",
  );
  const brokenDraft = counterDraft(semanticBugSource);
  const diagnostics = typecheckPluginSources(brokenDraft.sourceFiles, brokenDraft.entries);
  expect(diagnostics.length).toBeGreaterThan(0);
  expect(diagnostics[0]).toContain("TS2322");

  await expect(compilePlugin(brokenDraft.sourceFiles, brokenDraft.entries, { typecheck: true })).rejects.toThrow(CandidateCompilationError);
});

test("updateWorkspaceModel issues Option B sessions.update with model and reasoning effort", async () => {
  const requests: Request[] = [];
  const sdk = new OpenAI({
    baseURL: "https://offline.invalid",
    apiKey: "test",
    maxRetries: 0,
    fetch: async (url, init) => {
      requests.push(url instanceof Request ? new Request(url, init) : new Request(String(url), init));
      return Response.json({ id: "sess_1", status: "idle", agent: { model: "gpt-6.3-astra" } });
    },
  });
  await updateWorkspaceModel(sdk.beta.agents.sessions, "sess_1", "openai:gpt-6.3-astra", new AbortController().signal, "medium");
  expect(requests).toHaveLength(1);
  expect(requests[0]!.method).toBe("POST");
  expect(new URL(requests[0]!.url).pathname).toBe("/agents/sessions/sess_1");
  expect(await requests[0]!.json()).toEqual({
    agent: { model: "gpt-6.3-astra", reasoning: { effort: "medium" } },
  });
});

const mingle = {
  kind: "mingle" as const, start: "shared" as const, id: "negotiate", maxOccurrences: 2,
  maxActions: 12, messageBytes: 320, totalBytes: 1280,
};

function makeRuntimePackage(options: {
  infinite?: boolean;
  corruptReplay?: boolean;
  badSchema?: boolean;
  communication?: "valid" | "exceed";
  mingle?: "valid" | "repeat" | "exceed" | "unknown" | "underfunded";
  referencedActionSchema?: boolean;
  allOfActionSchema?: boolean;
} = {}) {
  const completedPhaseIds: string[] = [];
  const state = objectSchema({ step: { type: "integer" } });
  const action = options.allOfActionSchema
    ? {
        ...objectSchema({
          kind: { const: "move" },
          amount: { type: "integer", minimum: 1, maximum: 8 },
          note: { type: "string", minLength: 10, anyOf: [{ type: "string" }] },
          fraction: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 0.01 },
          negativeCap: { type: "number", maximum: -5 },
          steppedNum: { type: "number", minimum: 1, multipleOf: 100 },
          steppedInt: { type: "integer", maximum: -1, multipleOf: 100 },
        }),
        allOf: [
          objectSchema({
            kind: { type: "string" },
            amount: { type: "integer", minimum: 3, maximum: 5 },
            note: { type: "string" },
            fraction: { type: "number" },
            negativeCap: { type: "number" },
            steppedNum: { type: "number" },
            steppedInt: { type: "integer" },
          }),
        ],
      }
    : options.referencedActionSchema
    ? {
        $ref: "#/$defs/rootAction",
        $defs: {
          moveAction: objectSchema({ kind: { const: "move" }, amount: { type: "integer", minimum: 1, maximum: 5 } }),
          passAction: objectSchema({ kind: { const: "pass" } }),
          rootAction: {
            oneOf: [{ $ref: "#/$defs/moveAction" }, { $ref: "#/$defs/passAction" }],
          },
        },
      }
    : objectSchema({ kind: { enum: ["move", "pass"] } });
  const runtime = packageOperations<Record<string, unknown>, { step: number }, { step: number }, { kind: "move" | "pass" }, never, { step: number }>({
    configSchema: objectSchema({}),
    stateSchema: state,
    eventSchema: state,
    actionSchema: action,
    automaticSchema: { type: "null" },
    observationSchema: state,
    implement: {
      initialize: () => ({ state: { step: 0 }, events: [{ step: 0 }] }),
      next: ({ state }) => {
        if (!options.infinite && state.step >= 2) return { kind: "terminal" };
        if (options.mingle) return {
          kind: "mingle", policyId: mingle.id, phaseId: options.mingle === "repeat" ? "meeting" : `meeting-${state.step}`,
          eligible: ["p1", "p2", "p3", options.mingle === "unknown" ? "p8" : "p4"],
        };
        if (options.communication === "valid" && state.step === 0) {
          return {
            kind: "communication",
            phaseId: "lobby-phase-0",
            policyId: "opening_lobby",
            windows: [profiledWindow("lobby-phase-0", "lobby", "short", ["p1", "p2", "p3", "p4"])],
          };
        }
        if (options.communication === "exceed" && state.step < 2) {
          return {
            kind: "communication",
            phaseId: `lobby-phase-${state.step}`,
            policyId: "opening_lobby",
            windows: [profiledWindow(`lobby-phase-${state.step}`, "lobby", "short", ["p1", "p2", "p3", "p4"])],
          };
        }
        if (options.badSchema) {
          return {
            kind: "decision",
            actorId: "p1",
            opportunityId: "turn-" + state.step,
            actionSchema: "not-an-object-schema" as unknown as object,
            instructions: "Move",
          };
        }
        return {
          kind: "decision",
          actorId: "p1",
          opportunityId: "turn-" + state.step,
          actionSchema: action,
          instructions: "Choose move or pass",
        };
      },
      propose: ({ state, command }) => {
        if (command.kind === "communication_completed") {
          completedPhaseIds.push(command.phaseId);
          const nextState = { step: state.step + 1 };
          return { state: nextState, events: [nextState] };
        }
        if (command.kind !== "action") throw new CompetitionRuntimeError("invalid_action", "Action required");
        const nextState = { step: state.step + 1 };
        return { state: nextState, events: [nextState] };
      },
      replay: ({ events }) => ({
        state: options.corruptReplay ? { step: 999 } : events.at(-1)!,
      }),
      observe: ({ state }) => ({ observation: state }),
      context: () => ({ system: "sys", user: "usr", compactableHistory: [] }),
      present: ({ kind }) => {
        if (kind === "play") return [{ kind: "play", title: "Demo", action: "Move" }];
        if (kind === "rules") return [{ kind: "rules", title: "Demo", rules: ["Move twice"] }];
        if (kind === "conversation") return [{ kind: "conversation", title: "Demo" }];
        return [{ kind: "results", title: "Demo" }];
      },
      result: () => ({ orderedPlayerIds: ["p1", "p2", "p3", "p4"] }),
    },
  });
  const id = canonicalDigest("fuzz-fixture");
  const contracts = {} as OperationContracts;
  for (const op of operations) contracts[op] = runtime[roleForOperation(op)].operations[op]!;
  const artifact: BuiltCompetitionPackage = {
    directory: "/ignored",
    packageDigest: id,
    manifest: {
      protocolVersion: 1, sdkVersion: "3", packageId: "fuzz-fixture", title: "Fuzz Fixture", version: "1",
      handoffDigest: id, buildImage: id, runtimeImage: id, rendererDigest: id, platform: "wasm32",
      presentation: { version: 3, viewContract: "scene.v1", backgroundAssetId: "main_arena", assets: [] },
      files: [], entries: { rules: "rules.js", context: "context.js", presentation: "presentation.js" },
      contracts,
      game: {
        seatCount: 4,
        criteriaId: "score",
        tiePolicyId: "roster",
        config: {},
        communication: options.mingle
          ? [{ ...mingle, maxOccurrences: options.mingle === "exceed" ? 1 : 2, totalBytes: options.mingle === "underfunded" ? 1279 : 1280 }]
          : options.communication
          ? [{ id: "opening_lobby", maxOccurrences: 1, windows: [{ kind: "lobby" as const, profile: "short" as const }] }]
          : [],
      },
    },
  };
  const invoke = async ({ operation, body }: { package: BuiltCompetitionPackage; operation: typeof operations[number]; body: unknown }) => {
    const handler = runtime[roleForOperation(operation)].operations[operation]!;
    const output = validateValue(handler.outputSchema, await handler.run(body));
    const request = makeRequest(id, operation, body, "fuzz");
    return {
      output,
      request,
      stderr: "",
      response: {
        protocolVersion: 1 as const,
        requestId: request.requestId,
        packageDigest: id,
        inputDigest: request.inputDigest,
        ok: true as const,
        output,
        outputDigest: canonicalDigest(output),
      },
    };
  };
  return { artifact, invoke, completedPhaseIds };
}

test("qualification checks Mingle admission and completion, leaving ballots and speech to the shared suite", async () => {
  const commission = { outcome: { kind: "ranking" as const }, consequence: { kind: "record_result" as const }, criteriaId: "score", tiePolicyId: "roster" };
  const sample = makeRuntimePackage({ mingle: "valid" });
  const report = await runAdversarialFuzzRollout(sample.artifact, commission, { gameCount: 5, invoke: sample.invoke });
  expect(report.gamesCompleted).toBe(5);
  expect(report.totalSteps).toBe(10);
  expect(report.capturedStates.filter(item => item.kind === "conversation")).toHaveLength(1);
  expect(sample.completedPhaseIds).toEqual(Array(5).fill(["meeting-0", "meeting-1"]).flat());
  for (const [kind, message] of [
    ["repeat", "Repeated communication phase"], ["exceed", "exceeded maxOccurrences"],
    ["unknown", "eligible seats"], ["underfunded", "1280 bytes"],
  ] as const) {
    const bad = makeRuntimePackage({ mingle: kind });
    const failure = await runAdversarialFuzzRollout(bad.artifact, commission, { gameCount: 5, invoke: bad.invoke });
    expect(failure.gamesCompleted).toBe(0);
    expect(failure.failures[0]).toContain(message);
  }
});

test("deterministic adversarial fuzz rollout verifies termination, replay parity, privacy, and detects defects", async () => {
  const commission = { outcome: { kind: "ranking" as const }, consequence: { kind: "record_result" as const }, criteriaId: "score", tiePolicyId: "roster" };
  const good = makeRuntimePackage();
  const report = await runAdversarialFuzzRollout(good.artifact, commission, { gameCount: 6, maxStepsPerGame: 15, invoke: good.invoke });
  expect(report.gamesAttempted).toBe(6);

  // SDK communication phases return policyId + phaseId (distinct from id) and must be matched and completed accurately.
  const social = makeRuntimePackage({ communication: "valid" });
  const socialReport = await runAdversarialFuzzRollout(social.artifact, commission, { gameCount: 5, maxStepsPerGame: 15, invoke: social.invoke });
  expect(socialReport.gamesCompleted).toBe(5);
  expect(socialReport.capturedStates.some(item => item.kind === "conversation")).toBe(true);
  expect(social.completedPhaseIds).toEqual(["lobby-phase-0", "lobby-phase-0", "lobby-phase-0", "lobby-phase-0", "lobby-phase-0"]);

  const excessSocial = makeRuntimePackage({ communication: "exceed" });
  const excessReport = await runAdversarialFuzzRollout(excessSocial.artifact, commission, { gameCount: 5, maxStepsPerGame: 15, invoke: excessSocial.invoke });
  expect(excessReport.gamesCompleted).toBe(0);
  expect(excessReport.failures[0]).toContain('Communication policy "opening_lobby" exceeded maxOccurrences');
  expect(report.gamesCompleted).toBe(6);
  expect(report.failures).toEqual([]);
  expect(report.replayChecks).toBeGreaterThanOrEqual(6);
  expect(report.privacyChecks).toBeGreaterThanOrEqual(6);
  expect(report.schemaChecks).toBeGreaterThanOrEqual(6);
  expect(report.capturedStates.map(s => s.kind)).toEqual(["rules", "play", "results"]);

  const nonTerminating = makeRuntimePackage({ infinite: true });
  const infReport = await runAdversarialFuzzRollout(nonTerminating.artifact, commission, { gameCount: 5, maxStepsPerGame: 6, invoke: nonTerminating.invoke });
  expect(infReport.gamesCompleted).toBe(0);
  expect(infReport.failures[0]).toContain("did not terminate");

  const badReplay = makeRuntimePackage({ corruptReplay: true });
  const replayReport = await runAdversarialFuzzRollout(badReplay.artifact, commission, { gameCount: 5, maxStepsPerGame: 10, invoke: badReplay.invoke });
  expect(replayReport.gamesCompleted).toBe(0);
  expect(replayReport.failures[0]).toContain("replay");

  // Action schemas using root/nested $ref + $defs must synthesize schema-valid actions across all strategies.
  const refPkg = makeRuntimePackage({ referencedActionSchema: true });
  const refReport = await runAdversarialFuzzRollout(refPkg.artifact, commission, { gameCount: 6, maxStepsPerGame: 15, invoke: refPkg.invoke });
  expect(refReport.gamesCompleted).toBe(6);
  expect(refReport.failures).toEqual([]);

  // Enclosing object constraints combined with allOf must intersect overlapping property constraints rather than discarding siblings.
  const allOfPkg = makeRuntimePackage({ allOfActionSchema: true });
  const allOfReport = await runAdversarialFuzzRollout(allOfPkg.artifact, commission, { gameCount: 6, maxStepsPerGame: 15, invoke: allOfPkg.invoke });
  expect(allOfReport.gamesCompleted).toBe(6);
  expect(allOfReport.failures).toEqual([]);

  // Multi-round games exceeding 80 steps must pass under the default seat-scaled fuzz ceiling (500+ steps).
  const longPkg = makeRuntimePackage({ infinite: true });
  const longInvoke: typeof longPkg.invoke = async call => {
    if (call.operation === "next") {
      const s = (call.body as { state?: { step: number } })?.state;
      if (s && s.step >= 120) return { output: { kind: "terminal" } } as never;
    }
    return longPkg.invoke(call);
  };
  const longReport = await runAdversarialFuzzRollout(longPkg.artifact, commission, { gameCount: 5, invoke: longInvoke });
  expect(longReport.gamesCompleted).toBe(5);
  expect(longReport.totalSteps).toBe(600);
  expect(longReport.failures).toEqual([]);
});

test("verifyPresenterIsolation enforces presentation-only edits and critic schemas decode strictly", () => {
  const engineDraft = counterDraft();
  const presentationEdited: SourceDraft = {
    entries: engineDraft.entries,
    sourceFiles: engineDraft.sourceFiles.map(file =>
      file.path === engineDraft.entries.presentation
        ? { ...file, content: file.content + "\n// polished" }
        : file,
    ),
  };
  expect(verifyPresenterIsolation(engineDraft, presentationEdited).path).toBe(engineDraft.entries.presentation);

  const rulesTampered: SourceDraft = {
    entries: engineDraft.entries,
    sourceFiles: engineDraft.sourceFiles.map(file =>
      file.path === engineDraft.entries.rules
        ? { ...file, content: file.content + "\n// tampered" }
        : file,
    ),
  };
  expect(() => verifyPresenterIsolation(engineDraft, rulesTampered)).toThrow("non-presentation file");

  const emptyFuzz = { gamesAttempted: 6, gamesCompleted: 6, totalSteps: 12, replayChecks: 6, privacyChecks: 6, schemaChecks: 12, failures: [], games: [], capturedStates: [] };
  const eTask = engineCriticTask(brief, fixtureDesign, engineDraft, emptyFuzz);
  expect(eTask.system).toContain("omittedPresentationFile");
  const ePayload = JSON.parse(eTask.user) as {
    allPackageFiles: string[];
    omittedPresentationFile: string;
    engineFiles: Array<{ path: string }>;
  };
  expect(ePayload.allPackageFiles).toContain(engineDraft.entries.presentation);
  expect(ePayload.omittedPresentationFile).toBe(engineDraft.entries.presentation);
  expect(ePayload.engineFiles.map(f => f.path)).not.toContain(engineDraft.entries.presentation);
  const eArtifact = createExactStructuredOutputArtifact({
    action: "engine_critic",
    name: "engine_critic",
    schema: eTask.schema,
    decodeProviderPayload: value => ({ status: "valid" as const, value: decodeEngineCriticReview(value) }),
    decodeAcceptedValue: value => ({ status: "valid" as const, value: decodeEngineCriticReview(value) }),
  });
  expect(validateValue<Record<string, unknown>>(eArtifact.providerSchema, { verdict: "approved", findings: [], repairInstructions: "" })).toEqual({
    verdict: "approved", findings: [], repairInstructions: "",
  });
  expect(() => decodeEngineCriticReview({ verdict: "needs_repair", findings: [], repairInstructions: "" })).toThrow("concrete findings");

  const vTask = visualCriticTask(brief, fixtureDesign, { path: "presentation.ts", content: "// presenter" }, [], []);
  expect(decodeVisualCriticReview({ verdict: "approved", findings: [], repairInstructions: "" })).toEqual({
    verdict: "approved", findings: [], repairInstructions: "",
  });
  expect(() => decodeVisualCriticReview({ verdict: "needs_polish", findings: [], repairInstructions: "  " })).toThrow("concrete findings");
  expect(vTask.imageTextContext).toContain("unavailable");
});

test("Milestone 3 room planning, handoff maxImageRequests, portable lock packing, and multi-room background resolution", async () => {
  const multiRoomDesign = {
    ...fixtureDesign,
    communication: [
      { id: "lobby", maxOccurrences: 2, windows: [{ kind: "lobby" as const, profile: "short" as const }] },
      { id: "alliance", maxOccurrences: 3, windows: [{ kind: "group" as const, profile: "short" as const }, { kind: "whisper" as const, profile: "single" as const }] },
    ],
  };
  const planned = planBuildRooms(multiRoomDesign);
  expect(planned.map(r => r.id)).toEqual(["main_arena", "side_lounge", "whisper_alcove"]);
  expect(planBuildRooms({ communication: [mingle, { ...mingle, start: "solo", id: "other" }] })).toEqual(planned);
  expect(buildRoomPrompt(multiRoomDesign, planned[0]!, "Influence · Lobby")).toContain("empty wide room, zero people");

  const handoff = competitionHandoff(
    { brief: brief.brief, seatCount: 4, outcome: brief.outcome, consequence: { kind: "record_result" }, backgroundId: brief.backgroundId, budget: { maxBuildAttempts: 2, maxProviderCostUsd: 5 } },
    multiRoomDesign,
    fixtureAudit.examples,
  );
  expect(handoff.inputManifest.budget.maxImageRequests).toBe(3);

  const pngBytes = await sharp({ create: { width: 32, height: 18, channels: 3, background: { r: 20, g: 30, b: 40 } } }).png().toBuffer();
  const mainAsset: CompetitionMediaAsset = {
    id: "main_arena",
    role: "background",
    path: "assets/rooms/main_arena.png",
    sha256: byteDigest(pngBytes),
    byteLength: pngBytes.byteLength,
    mimeType: "image/png",
    width: 32,
    height: 18,
    audience: "all",
    provenance: { kind: "generated", jobId: "op-1", requestDigest: canonicalDigest("room-1") },
  };
  const sideAsset: CompetitionMediaAsset = {
    ...mainAsset,
    id: "side_lounge",
    path: "assets/rooms/side_lounge.png",
    provenance: { kind: "generated", jobId: "op-2", requestDigest: canonicalDigest("room-2") },
  };
  const whisperAsset: CompetitionMediaAsset = {
    ...mainAsset,
    id: "whisper_alcove",
    path: "assets/rooms/whisper_alcove.png",
    provenance: { kind: "generated", jobId: "op-3", requestDigest: canonicalDigest("room-3") },
  };
  const zipBytes = await packAuthorDraft(root, "multi-room", brief, multiRoomDesign, fixtureAudit, counterDraft(), [
    { asset: mainAsset, bytes: pngBytes },
    { asset: sideAsset, bytes: pngBytes },
    { asset: whisperAsset, bytes: pngBytes },
  ]);
  const parsed = parsePortablePackage(zipBytes);
  await verifyPortableDependencies(root, parsed);
  expect(parsed.roomAssets?.map(r => r.asset.id)).toEqual(["main_arena", "side_lounge", "whisper_alcove"]);
  expect(parsed.lock.files.some(f => f.path === "assets/rooms/main_arena.png" && f.sha256 === mainAsset.sha256)).toBe(true);
  expect(parsed.lock.files.some(f => f.path === "assets/rooms.json")).toBe(true);

  const manifest: ScenePresentationManifest = {
    version: 3,
    viewContract: "scene.v1",
    backgroundAssetId: "main_arena",
    assets: [mainAsset, sideAsset, whisperAsset],
  };
  expect(resolveSceneBackground(manifest, undefined)).toBe("main_arena");
  expect(resolveSceneBackground(manifest, "spatial_background")).toBe("main_arena");
  expect(resolveSceneBackground(manifest, undefined, "group")).toBe("side_lounge");
  expect(resolveSceneBackground(manifest, undefined, "whisper")).toBe("whisper_alcove");
  expect(resolveSceneBackground(manifest, "side_lounge")).toBe("side_lounge");
});

test("codexCharge tracks reportedSpendUsd deltas independently of tokenEstimate without double-counting", () => {
  expect(MAX_RENDER_ATTEMPTS).toBe(3);
  const receipt = (consumedCents: number | null, inputTokens: number, outputTokens: number) => ({
    turn: {
      id: "turn_1",
      session_id: "sess_1",
      status: "completed" as const,
      usage: {
        input_tokens: inputTokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: outputTokens,
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
    spend: { consumed: consumedCents },
    status: "idle" as const,
    usage: {},
    model: "gpt-6.3-astra",
  }) as Parameters<typeof codexCharge>[0];

  // Turn 1: tokenEstimate (~$0.50+) exceeds reported spend ($0.10)
  const turn1 = codexCharge(receipt(10, 50_000, 50_000), { accounted: 0, tokenEstimate: 0 }, "openai:gpt-6.3-astra");
  expect(turn1.reportedDelta).toBe(0.10);
  expect(turn1.nextReportedSpendUsd).toBe(0.10);
  expect(turn1.delta).toBeGreaterThan(0.10);

  // Turn 2: cumulative spend_control.consumed stays at 10 cents while tokenEstimate climbs further.
  // reportedDelta must be 0 (not turn2.delta!), so summing reportedSpendUsd across turns equals $0.10.
  const turn2 = codexCharge(
    receipt(10, 50_000, 50_000),
    { accounted: turn1.accounted, tokenEstimate: turn1.tokenEstimate, reportedSpendUsd: turn1.nextReportedSpendUsd },
    "openai:gpt-6.3-astra",
  );
  expect(turn2.delta).toBeGreaterThan(0);
  expect(turn2.reportedDelta).toBe(0);
  expect(turn2.nextReportedSpendUsd).toBe(0.10);

  // Turn 3: spend_control.consumed rises to 25 cents -> reportedDelta is exactly $0.15
  const turn3 = codexCharge(
    receipt(25, 10_000, 10_000),
    { accounted: turn2.accounted, tokenEstimate: turn2.tokenEstimate, reportedSpendUsd: turn2.nextReportedSpendUsd },
    "openai:gpt-6.3-astra",
  );
  expect(turn3.reportedDelta).toBeCloseTo(0.15, 6);
  expect((turn1.reportedDelta ?? 0) + (turn2.reportedDelta ?? 0) + (turn3.reportedDelta ?? 0)).toBeCloseTo(0.25, 6);
});

test("preparePreviewAssetsAndScenes and workspaceFiles normalize custom room MIME formats and backgroundAssetId for preview", async () => {
  const mainPng = await sharp({ create: { width: 32, height: 18, channels: 3, background: { r: 220, g: 40, b: 40 } } }).png().toBuffer();
  const sidePng = await sharp({ create: { width: 32, height: 18, channels: 3, background: { r: 40, g: 40, b: 220 } } }).png().toBuffer();
  const sideAsset: CompetitionMediaAsset = {
    id: "side_lounge",
    role: "background",
    path: "assets/rooms/side_lounge.png",
    sha256: byteDigest(sidePng),
    byteLength: sidePng.byteLength,
    mimeType: "image/png",
    width: 32,
    height: 18,
    audience: "all",
    provenance: { kind: "generated", jobId: "op-side", requestDigest: canonicalDigest("side") },
  };
  const mainAsset: CompetitionMediaAsset = {
    ...sideAsset,
    id: "main_arena",
    path: "assets/rooms/main_arena.png",
    sha256: byteDigest(mainPng),
    byteLength: mainPng.byteLength,
    provenance: { kind: "generated", jobId: "op-main", requestDigest: canonicalDigest("main") },
  };

  // Put side_lounge before main_arena + use a .webp House room brief to test preference + PNG->WebP conversion + backgroundAssetId normalization
  const webpBrief: AuthorBrief = { ...brief, backgroundId: "werewolf/rooms-v1/village-hall" };
  const prepared = await preparePreviewAssetsAndScenes(
    root,
    webpBrief,
    { label: "midgame_play", kind: "play", scenes: [{ kind: "play", title: "Move", action: "Take", backgroundAssetId: "main_arena" }] },
    [{ asset: sideAsset, bytes: sidePng }, { asset: mainAsset, bytes: mainPng }],
  );
  expect(prepared.backgroundFileName).toBe("background.webp");
  expect((await sharp(prepared.backgroundBytes).metadata()).format).toBe("webp");
  // Verify pixel color comes from main_arena (red) rather than side_lounge (blue)
  const { data } = await sharp(prepared.backgroundBytes).raw().toBuffer({ resolveWithObject: true });
  expect(data[0]!).toBeGreaterThan(data[2]!);
  // Verify previewSource accepts normalized scene payload without throwing
  const preview = previewSource(
    prepared.scenePayload,
    { seatCount: webpBrief.seatCount, backgroundId: webpBrief.backgroundId, outcome: webpBrief.outcome },
    "data:image/webp;base64," + prepared.backgroundBytes.toString("base64"),
  );
  expect(preview.moments[0]!.scene.backgroundAssetId).toBe("spatial_background");

  // Verify workspaceFiles converts PNG backgroundOverride into real JPEG for influence/rooms-v1/lobby
  const files = await workspaceFiles(root, brief, fixtureDesign, fixtureAudit, undefined, {
    backgroundOverride: { bytes: mainPng, extension: "png" },
    rooms: [{ id: "main_arena", label: "Main Arena", purpose: "main board" }],
  });
  const authorZip = unzipSync(Buffer.from(files[0]!.data, "base64"));
  expect(authorZip["bin/puzzler/sdk-types.json"]).toBeDefined();
  const gameZip = unzipSync(Buffer.from(files[1]!.data, "base64"));
  expect(gameZip["bin/puzzler/background.jpg"]).toBeDefined();
  expect(gameZip["bin/puzzler/background.png"]).toBeUndefined();
  expect((await sharp(Buffer.from(gameZip["bin/puzzler/background.jpg"]!)).metadata()).format).toBe("jpeg");
});

test("runtime typecheckPluginSources validates named SDK imports and ES2022 stdlib from the serialized sdk-types bundle alone", () => {
  const deserialized = JSON.parse(sdkTypesJson) as SdkTypeBundle;
  expect(Object.keys(deserialized.sdkFiles)).toContain("competitions/schemas.ts");
  expect(Object.keys(deserialized.sdkFiles)).toContain("competitions/package-contract.ts");
  expect(Object.keys(deserialized.tsLibs)).toContain("lib.es2022.d.ts");

  const validErrors = typecheckPluginSources(
    [
      {
        path: "src/rules.ts",
        content: [
          'import { objectSchema, canonicalDigest } from "../competitions/schemas";',
          'import type { PackageInput } from "../competitions/package-contract";',
          'import type { SceneRecipe } from "../competitions/scene";',
          'export const schema = objectSchema({ move: { type: "string" } });',
          'export function digestInput(input: PackageInput, scene: SceneRecipe): string {',
          '  const items = new Map<string, number>([["a", 1]]);',
          '  return canonicalDigest({ kind: scene.kind, count: items.size, hasInput: Boolean(input) });',
          '}',
        ].join("\n"),
      },
    ],
    undefined,
    deserialized,
  );
  expect(validErrors).toEqual([]);

  const invalidErrors = typecheckPluginSources(
    [
      {
        path: "broken.ts",
        content: 'import { nonexistentExport } from "./competitions/schemas";\nexport const x = nonexistentExport();\n',
      },
    ],
    undefined,
    deserialized,
  );
  expect(invalidErrors.length).toBeGreaterThan(0);
  expect(invalidErrors[0]).toContain("nonexistentExport");
});

test("runBoundedCritic retries malformed responses, reconciles interrupted recovery, and fails closed instead of silently passing gates", async () => {
  const dummyTask = {
    phase: "engine_critic",
    system: "sys",
    user: "prompt",
    schema: objectSchema({ verdict: { const: "approved" } }) as Record<string, unknown>,
  };
  const decode = (value: unknown) => value as { verdict: "approved" | "needs_repair" };
  const classify = (value: { verdict: "approved" | "needs_repair" }) =>
    value.verdict === "approved" ? ("approved" as const) : ("needs_action" as const);
  const signal = new AbortController().signal;

  // 1) Retryable malformed output followed by valid approval succeeds on retry
  {
    const progress = { criticCalls: { engine: 0, visual: 0, render: 0 }, criticStatus: {} };
    const stopped: string[] = [];
    let attempt = 0;
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async <T,>(_phase: "engine_critic" | "visual_critic", _max: number, _task: unknown, fn: (v: unknown) => T): Promise<CriticOutcome<T>> => {
        progress.criticCalls.engine++;
        attempt++;
        if (attempt === 1) return { status: "unusable", retryable: true, message: "Malformed JSON output" };
        return { status: "usable", value: fn({ verdict: "approved" }) };
      },
      stop: async (msg) => { stopped.push(msg); },
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "usable", value: { verdict: "approved" } });
    expect(progress.criticCalls.engine).toBe(2);
    expect(stopped).toEqual([]);
  }

  // 2) Exhausted malformed outputs fail closed via session.stop() rather than silently passing
  {
    const progress = { criticCalls: { engine: 0, visual: 0, render: 0 }, criticStatus: {} };
    const stopped: Array<{ msg: string; stage?: string }> = [];
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => {
        progress.criticCalls.engine++;
        return { status: "unusable", retryable: true, message: "Still malformed structured output" };
      },
      stop: async (msg, stage) => { stopped.push({ msg, stage }); },
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "stopped" });
    expect(progress.criticCalls.engine).toBe(2);
    expect(stopped).toEqual([{ msg: "Still malformed structured output", stage: "failed" }]);
  }

  // 3) Non-retryable critic failure (e.g. validator model unavailable) stops immediately without bypassing Gate 2
  {
    const progress = { criticCalls: { engine: 0, visual: 0, render: 0 }, criticStatus: {} };
    const stopped: string[] = [];
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "unusable", retryable: false, message: "The validator model is unavailable." }),
      stop: async (msg) => { stopped.push(msg); },
    };
    const result = await runBoundedCritic(session, "visual_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "stopped" });
    expect(stopped).toEqual(["The validator model is unavailable."]);
  }

  // 4) Intentional budget skip returns skipped_budget cleanly without stopping the build
  {
    const progress = { criticCalls: { engine: 0, visual: 0, render: 0 }, criticStatus: {} };
    const stopped: string[] = [];
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "skipped_budget" }),
      stop: async (msg) => { stopped.push(msg); },
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "skipped_budget" });
    expect(stopped).toEqual([]);
  }

  // 5) Worker preempted on final critic pass (criticCalls=2, criticStatus="interrupted") MUST fail closed on recovery
  {
    const progress = {
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "interrupted" as const },
      diagnostic: "The previous request was interrupted before a receipt was saved.",
    };
    const stopped: Array<{ msg: string; stage?: string }> = [];
    let dispatched = 0;
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => { dispatched++; return { status: "skipped_budget" }; },
      stop: async (msg, stage) => { stopped.push({ msg, stage }); },
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "stopped" });
    expect(dispatched).toBe(0);
    expect(stopped).toEqual([{ msg: "The previous request was interrupted before a receipt was saved.", stage: "failed" }]);
  }

  // 6) Exhausted bounded repair passes that genuinely completed with usable verdicts (criticStatus="needs_action") pass after repair
  {
    const progress = {
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "needs_action" as const },
    };
    const stopped: string[] = [];
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "skipped_budget" }),
      stop: async (msg) => { stopped.push(msg); },
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "passed_prior" });
    expect(stopped).toEqual([]);
  }

  // 7) Worker crashed after final critic pass returned needs_repair (criticPendingRepair matches current draft):
  // MUST return pending_repair so Gate 1 routes back to repair/needs_revision instead of passing the rejected draft!
  {
    const progress = {
      authoringPhase: "engine_critic" as const,
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "needs_action" as const },
      criticPendingRepair: {
        engine: { draftSha256: "sha-rejected-v2", diagnostic: "Engine Code Critic requested repairs: fix tiebreak" },
      },
      draft: { sha256: "sha-rejected-v2" },
    };
    let dispatched = 0;
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => { dispatched++; return { status: "skipped_budget" }; },
      stop: async () => {},
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "pending_repair", diagnostic: "Engine Code Critic requested repairs: fix tiebreak" });
    expect(dispatched).toBe(0);
  }

  // 8) Worker crashed after pass 1 (priorCalls < maxPasses) returned needs_repair before routing to authoring:
  // MUST return pending_repair instead of burning pass 2 on the same unrepaired draft!
  {
    const progress = {
      authoringPhase: "engine_critic" as const,
      criticCalls: { engine: 1, visual: 0, render: 0 },
      criticStatus: { engine: "needs_action" as const },
      criticPendingRepair: {
        engine: { draftSha256: "sha-rejected-v1", diagnostic: "Fix pass 1 defect" },
      },
      draft: { sha256: "sha-rejected-v1" },
    };
    let dispatched = 0;
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => { dispatched++; return { status: "skipped_budget" }; },
      stop: async () => {},
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "pending_repair", diagnostic: "Fix pass 1 defect" });
    expect(dispatched).toBe(0);
  }

  // 9) Once routed to repair and a new repaired draft is submitted (routed_to_repair OR different draft sha),
  // exhausted critic passes proceed cleanly as passed_prior and clear stale criticPendingRepair.
  {
    const progress: {
      authoringPhase: "engine";
      criticCalls: { engine: number; visual: number; render: number };
      criticStatus: { engine: "routed_to_repair" };
      criticPendingRepair: { engine?: { draftSha256: string; diagnostic: string } };
      draft: { sha256: string };
    } = {
      authoringPhase: "engine",
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "routed_to_repair" },
      criticPendingRepair: { engine: { draftSha256: "sha-old", diagnostic: "Old diagnostic" } },
      draft: { sha256: "sha-repaired-v3" },
    };
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "skipped_budget" }),
      stop: async () => {},
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "passed_prior" });
    expect(progress.criticPendingRepair.engine).toBeUndefined();
  }

  // 10) Legacy checkpoint crash recovery: no criticPendingRepair field, but still stuck in authoringPhase="engine_critic"
  // with criticStatus="needs_action" -> MUST recover as pending_repair instead of passing.
  {
    const progress = {
      authoringPhase: "engine_critic" as const,
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "needs_action" as const },
      diagnostic: "Legacy diagnostic from engine critic",
    };
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "skipped_budget" }),
      stop: async () => {},
    };
    const result = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "pending_repair", diagnostic: "Legacy diagnostic from engine critic" });
  }

  // 11) Visual critic crash after needs_polish returns pending_repair for the unrepaired presentation draft.
  {
    const progress = {
      authoringPhase: "visual_critic" as const,
      criticCalls: { engine: 0, visual: 2, render: 1 },
      criticStatus: { visual: "needs_action" as const },
      criticPendingRepair: {
        visual: { draftSha256: "sha-presenter-v1", diagnostic: "Fix overlapping seat badges" },
      },
      draft: { sha256: "sha-presenter-v1" },
    };
    let dispatched = 0;
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => { dispatched++; return { status: "skipped_budget" }; },
      stop: async () => {},
    };
    const result = await runBoundedCritic(session, "visual_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(result).toEqual({ kind: "pending_repair", diagnostic: "Fix overlapping seat badges" });
    expect(dispatched).toBe(0);
  }

  // 12) F-001: Resubmitting the EXACT SAME rejected draft after routeEngineCriticRejection (routed_to_repair)
  // or operator continuation MUST still return pending_repair instead of passing an exhausted gate.
  {
    const progress: {
      authoringPhase: "engine" | "engine_critic";
      calls: { implement: number };
      extraAttempts?: number;
      criticCalls: { engine: number; visual: number; render: number };
      criticStatus: { engine?: "needs_action" | "routed_to_repair" };
      criticPendingRepair?: { engine?: { draftSha256: string; diagnostic: string } };
      draft: { sha256: string };
      diagnostic?: string;
    } = {
      authoringPhase: "engine_critic",
      calls: { implement: 2 },
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "needs_action" },
      criticPendingRepair: { engine: { draftSha256: "sha-same-bad", diagnostic: "Still broken tiebreak" } },
      draft: { sha256: "sha-same-bad" },
    };
    const firstNextStage = routeEngineCriticRejection(progress, 3, "Still broken tiebreak");
    expect(firstNextStage).toBe("authoring");
    expect(progress.criticStatus.engine).toBe("routed_to_repair");
    expect(progress.criticPendingRepair?.engine?.draftSha256).toBe("sha-same-bad");

    // Author resubmits the IDENTICAL draft (even after operator grants extraAttempts via continueBuild):
    progress.calls.implement = 3;
    progress.extraAttempts = 1;
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "skipped_budget" }),
      stop: async () => {},
    };
    const identicalResult = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(identicalResult).toEqual({ kind: "pending_repair", diagnostic: "Still broken tiebreak" });

    // Once implement allowance is exhausted, identical resubmission stops at needs_revision:
    progress.calls.implement = 4;
    expect(routeEngineCriticRejection(progress, 3, "Still broken tiebreak")).toBe("needs_revision");

    // Only submitting a genuinely modified draft clears criticPendingRepair and passes:
    progress.draft = { sha256: "sha-genuinely-repaired" };
    const modifiedResult = await runBoundedCritic(session, "engine_critic", 2, progress, dummyTask, decode, classify, signal);
    expect(modifiedResult).toEqual({ kind: "passed_prior" });
    expect(progress.criticPendingRepair?.engine).toBeUndefined();
  }

  // 13) F-001 & F-002: Visual critic rejections honor extraAttempts, stop at needs_revision when exhausted
  // (never falling through), and reject identical presenter resubmissions across routed_to_repair.
  {
    const progress: {
      authoringPhase: "rendering" | "visual_critic";
      extraAttempts?: number;
      criticCalls: { engine: number; visual: number; render: number };
      criticStatus: { visual?: "needs_action" | "routed_to_repair" };
      criticPendingRepair?: { visual?: { draftSha256: string; diagnostic: string } };
      draft: { sha256: string };
      diagnostic?: string;
    } = {
      authoringPhase: "visual_critic",
      criticCalls: { engine: 0, visual: 2, render: MAX_RENDER_ATTEMPTS },
      criticStatus: { visual: "needs_action" },
      criticPendingRepair: { visual: { draftSha256: "sha-bad-presenter", diagnostic: "Clipped table header" } },
      draft: { sha256: "sha-bad-presenter" },
    };

    // Without extraAttempts at render limit: must stop at needs_revision (NOT install package).
    expect(routeVisualCriticRejection(progress, "Clipped table header")).toBe("needs_revision");
    expect(progress.authoringPhase).toBe("rendering");
    expect(progress.criticStatus.visual).toBe("routed_to_repair");
    expect(progress.criticPendingRepair?.visual?.draftSha256).toBe("sha-bad-presenter");

    // With extraAttempts granted by operator continuation: routes back to authoring AND still blocks identical draft!
    progress.extraAttempts = 1;
    expect(pendingCriticRepair("visual_critic", progress)).toBe("Clipped table header");
    expect(routeVisualCriticRejection(progress, "Clipped table header")).toBe("authoring");

    // Modified presenter draft clears the pending rejection.
    progress.draft = { sha256: "sha-fixed-presenter" };
    expect(pendingCriticRepair("visual_critic", progress)).toBeNull();
  }

  // 14) F-001: Resubmitting an equivalent SourceDraft with reordered entries keys and reordered sourceFiles
  // produces a different raw JSON hash, yet MUST share canonicalDraftDigest and stay blocked on both Gate 1 and Gate 2.
  {
    const draftA: SourceDraft = {
      entries: { rules: "source/rules.ts", context: "source/context.ts", presentation: "source/presentation.ts" },
      sourceFiles: [
        { path: "source/rules.ts", content: "export const rules = 1;" },
        { path: "source/context.ts", content: "export const context = 1;" },
        { path: "source/presentation.ts", content: "export const view = 1;" },
      ],
    };
    const draftBReordered: SourceDraft = {
      entries: { presentation: "source/presentation.ts", rules: "source/rules.ts", context: "source/context.ts" },
      sourceFiles: [
        { path: "source/presentation.ts", content: "export const view = 1;" },
        { path: "source/context.ts", content: "export const context = 1;" },
        { path: "source/rules.ts", content: "export const rules = 1;" },
      ],
    };
    const draftCModified: SourceDraft = {
      ...draftBReordered,
      sourceFiles: draftBReordered.sourceFiles.map(file =>
        file.path === "source/rules.ts" ? { ...file, content: "export const rules = 2;" } : file,
      ),
    };
    expect(JSON.stringify(draftA)).not.toBe(JSON.stringify(draftBReordered));
    const canonicalA = canonicalDraftDigest(draftA);
    const canonicalB = canonicalDraftDigest(draftBReordered);
    const canonicalC = canonicalDraftDigest(draftCModified);
    expect(canonicalA).toBe(canonicalB);
    expect(canonicalC).not.toBe(canonicalA);

    const engineProgress = {
      authoringPhase: "engine_critic" as const,
      calls: { implement: 2 },
      criticCalls: { engine: 2, visual: 0, render: 0 },
      criticStatus: { engine: "needs_action" as const },
      draft: { sha256: "storage-sha-a" },
    };
    routeEngineCriticRejection(engineProgress, 3, "Fix engine bug", canonicalA);
    // Reordered equivalent draft has a different storage sha256, but same canonical digest -> MUST stay blocked!
    engineProgress.draft = { sha256: "storage-sha-b-reordered" };
    const session: BoundedCriticSession = {
      current: () => ({ stage: "checking" }),
      critique: async () => ({ status: "skipped_budget" }),
      stop: async () => {},
    };
    expect(
      await runBoundedCritic(session, "engine_critic", 2, engineProgress, dummyTask, decode, classify, signal, undefined, canonicalB),
    ).toEqual({ kind: "pending_repair", diagnostic: "Fix engine bug" });
    // Genuinely modified draft clears the pending repair and passes!
    engineProgress.draft = { sha256: "storage-sha-c-modified" };
    expect(
      await runBoundedCritic(session, "engine_critic", 2, engineProgress, dummyTask, decode, classify, signal, undefined, canonicalC),
    ).toEqual({ kind: "passed_prior" });

    const visualProgress = {
      authoringPhase: "visual_critic" as const,
      criticCalls: { engine: 0, visual: 2, render: MAX_RENDER_ATTEMPTS },
      criticStatus: { visual: "needs_action" as const },
      draft: { sha256: "storage-sha-a" },
    };
    expect(routeVisualCriticRejection(visualProgress, "Fix layout bug", canonicalA)).toBe("needs_revision");
    visualProgress.draft = { sha256: "storage-sha-b-reordered" };
    expect(pendingCriticRepair("visual_critic", visualProgress, canonicalB)).toBe("Fix layout bug");
    visualProgress.draft = { sha256: "storage-sha-c-modified" };
    expect(pendingCriticRepair("visual_critic", visualProgress, canonicalC)).toBeNull();

    // 15) F-001 (Round 3): Legacy persisted raw storage-SHA pending repair record (from before canonicalDraftDigest)
    // MUST be upgraded by normalizePendingCriticRepairDigests before progress.draft is replaced by reordered draftB,
    // keeping BOTH Gate 1 and Gate 2 blocked on draftB and clearing only on modified draftC.
    const memoryStore = new MemoryPayloadStore();
    setPayloadObjectStoreForTests(memoryStore);
    try {
      const storedA = await storeJson(draftA);
      const storedB = await storeJson(draftBReordered);
      const storedC = await storeJson(draftCModified);
      expect(storedA.sha256).not.toBe(storedB.sha256);
      expect(storedA.sha256.startsWith("sha256:")).toBe(false);

      const legacyPersisted: Pick<BuildCheckpoint, "draft" | "criticPendingRepair" | "criticStatus" | "criticCalls" | "authoringPhase"> = {
        authoringPhase: "engine",
        criticCalls: { engine: 2, visual: 2, render: MAX_RENDER_ATTEMPTS },
        criticStatus: { engine: "routed_to_repair", visual: "routed_to_repair" },
        draft: storedA,
        criticPendingRepair: {
          engine: { draftSha256: storedA.sha256, diagnostic: "Legacy raw-SHA engine repair" },
          visual: { draftSha256: storedA.sha256, diagnostic: "Legacy raw-SHA visual repair" },
        },
      };

      // Normalize before codex-build replaces progress.draft (or during continueBuild).
      await normalizePendingCriticRepairDigests(legacyPersisted);
      expect(legacyPersisted.criticPendingRepair?.engine?.draftSha256).toBe(canonicalA);
      expect(legacyPersisted.criticPendingRepair?.visual?.draftSha256).toBe(canonicalA);

      // Replace progress.draft with reordered equivalent draftB -> BOTH gates MUST still reject!
      legacyPersisted.draft = storedB;
      expect(
        await runBoundedCritic(session, "engine_critic", 2, legacyPersisted, dummyTask, decode, classify, signal, undefined, canonicalB),
      ).toEqual({ kind: "pending_repair", diagnostic: "Legacy raw-SHA engine repair" });
      expect(pendingCriticRepair("visual_critic", legacyPersisted, canonicalB)).toBe("Legacy raw-SHA visual repair");

      // Replace progress.draft with genuinely modified draftC -> BOTH gates clear cleanly!
      legacyPersisted.draft = storedC;
      expect(
        await runBoundedCritic(session, "engine_critic", 2, legacyPersisted, dummyTask, decode, classify, signal, undefined, canonicalC),
      ).toEqual({ kind: "passed_prior" });
      expect(pendingCriticRepair("visual_critic", legacyPersisted, canonicalC)).toBeNull();

      // 16) F-001 (Round 4): Post-replacement legacy checkpoint where progress.draft was ALREADY overwritten
      // with reordered draftB before critic reconciliation.
      // (a) When historical checkpoint recovery finds storedA, normalizePendingCriticRepairDigests upgrades
      //     the raw SHA to canonicalA so reordered draftB stays blocked and modified draftC clears cleanly.
      const postReplacementRecoverable: Pick<BuildCheckpoint, "draft" | "criticPendingRepair" | "criticStatus" | "criticCalls" | "authoringPhase"> = {
        authoringPhase: "engine",
        criticCalls: { engine: 2, visual: 2, render: MAX_RENDER_ATTEMPTS },
        criticStatus: { engine: "routed_to_repair", visual: "routed_to_repair" },
        draft: storedB,
        criticPendingRepair: {
          engine: { draftSha256: storedA.sha256, diagnostic: "Post-replacement engine repair" },
          visual: { draftSha256: storedA.sha256, diagnostic: "Post-replacement visual repair" },
        },
      };
      await normalizePendingCriticRepairDigests(postReplacementRecoverable, {
        resolveLegacyDraft: async sha => (sha === storedA.sha256 ? storedA : null),
      });
      expect(postReplacementRecoverable.criticPendingRepair?.engine?.draftSha256).toBe(canonicalA);
      expect(postReplacementRecoverable.criticPendingRepair?.visual?.draftSha256).toBe(canonicalA);
      expect(
        await runBoundedCritic(session, "engine_critic", 2, postReplacementRecoverable, dummyTask, decode, classify, signal, undefined, canonicalB),
      ).toEqual({ kind: "pending_repair", diagnostic: "Post-replacement engine repair" });
      expect(pendingCriticRepair("visual_critic", postReplacementRecoverable, canonicalB)).toBe("Post-replacement visual repair");

      postReplacementRecoverable.draft = storedC;
      expect(
        await runBoundedCritic(session, "engine_critic", 2, postReplacementRecoverable, dummyTask, decode, classify, signal, undefined, canonicalC),
      ).toEqual({ kind: "passed_prior" });
      expect(pendingCriticRepair("visual_critic", postReplacementRecoverable, canonicalC)).toBeNull();

      // (b) When historical draftA cannot be recovered, BOTH gates fail closed (retain the repair requirement)
      //     instead of treating an unverified raw-SHA mismatch as changed source!
      const postReplacementUnrecoverable: Pick<BuildCheckpoint, "draft" | "criticPendingRepair" | "criticStatus" | "criticCalls" | "authoringPhase"> = {
        authoringPhase: "engine",
        criticCalls: { engine: 2, visual: 2, render: MAX_RENDER_ATTEMPTS },
        criticStatus: { engine: "routed_to_repair", visual: "routed_to_repair" },
        draft: storedB,
        criticPendingRepair: {
          engine: { draftSha256: storedA.sha256, diagnostic: "Unrecoverable legacy engine repair" },
          visual: { draftSha256: storedA.sha256, diagnostic: "Unrecoverable legacy visual repair" },
        },
      };
      await normalizePendingCriticRepairDigests(postReplacementUnrecoverable, {
        resolveLegacyDraft: async () => null,
      });
      expect(
        await runBoundedCritic(session, "engine_critic", 2, postReplacementUnrecoverable, dummyTask, decode, classify, signal, undefined, canonicalB),
      ).toEqual({ kind: "pending_repair", diagnostic: "Unrecoverable legacy engine repair" });
      expect(pendingCriticRepair("visual_critic", postReplacementUnrecoverable, canonicalB)).toBe("Unrecoverable legacy visual repair");
    } finally {
      setPayloadObjectStoreForTests(testPayloadStore);
    }
  }
});

test("synthesizeFromSchema generates distinct strings and digests for uniqueItems arrays across all strategies", () => {
  const uniqueSingleCharSchema = {
    type: "array",
    minItems: 2,
    maxItems: 4,
    uniqueItems: true,
    items: { type: "string", minLength: 1, maxLength: 1 },
  };
  let seed = 0x12345678;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(uniqueSingleCharSchema, strategy, rng) as string[];
    expect(Array.isArray(value)).toBe(true);
    expect(value.length).toBeGreaterThanOrEqual(2);
    expect(value.length).toBeLessThanOrEqual(4);
    expect(new Set(value).size).toBe(value.length);
    for (const item of value) {
      expect(typeof item).toBe("string");
      expect(item.length).toBe(1);
    }
    expect(() => validateValue(uniqueSingleCharSchema, value)).not.toThrow();
  }

  // F-003: maxLength: 0 without minLength must produce "" across all strategies.
  const emptyStringSchema = { type: "string", maxLength: 0 };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(emptyStringSchema, strategy, rng);
    expect(value).toBe("");
    expect(() => validateValue(emptyStringSchema, value)).not.toThrow();
  }

  // F-003: 37 distinct 1-char strings must succeed deterministically even under a constant RNG.
  const unique37Schema = {
    type: "array",
    minItems: 37,
    maxItems: 37,
    uniqueItems: true,
    items: { type: "string", minLength: 1, maxLength: 1 },
  };
  const constantRng = () => 0;
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const values = synthesizeFromSchema(unique37Schema, strategy, constantRng) as string[];
    expect(values).toHaveLength(37);
    expect(new Set(values).size).toBe(37);
    expect(() => validateValue(unique37Schema, values)).not.toThrow();
  }

  // F-003: Unsatisfiable uniqueItems schema must throw explicitly rather than returning a short invalid array.
  expect(() =>
    synthesizeFromSchema(
      { type: "array", minItems: 3, uniqueItems: true, items: { type: "boolean" } },
      "random",
      constantRng,
    ),
  ).toThrow(/Cannot satisfy uniqueItems/);

  const uniqueDigestSchema = {
    type: "array",
    minItems: 3,
    maxItems: 3,
    uniqueItems: true,
    items: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const digests = synthesizeFromSchema(uniqueDigestSchema, strategy, constantRng) as string[];
    expect(digests).toHaveLength(3);
    expect(new Set(digests).size).toBe(3);
    expect(() => validateValue(uniqueDigestSchema, digests)).not.toThrow();
  }
});

test("synthesizeFromSchema preserves required values beyond depth 8 and terminates recursive schemas cleanly", () => {
  let seed = 0x51a7beef;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const buildNestedIntSchema = (levels: number): Record<string, unknown> => {
    let current: Record<string, unknown> = { type: "integer", minimum: 1, maximum: 1 };
    for (let i = 0; i < levels; i++) {
      current = {
        type: "object",
        properties: { inner: current },
        required: ["inner"],
        additionalProperties: false,
      };
    }
    return current;
  };

  for (const depth of [9, 24, 50]) {
    const deepSchema = buildNestedIntSchema(depth);
    expect(() => assertConcreteSchema(deepSchema)).not.toThrow();
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      const value = synthesizeFromSchema(deepSchema, strategy, rng);
      expect(() => validateValue(deepSchema, value)).not.toThrow();
      let cursor: unknown = value;
      for (let i = 0; i < depth; i++) {
        expect(cursor).toBeObject();
        cursor = (cursor as Record<string, unknown>).inner;
      }
      expect(cursor).toBe(1);
    }
  }

  const deepAllOfSchema = {
    allOf: [
      buildNestedIntSchema(10),
      buildNestedIntSchema(10),
    ],
  };
  expect(() => assertConcreteSchema(deepAllOfSchema)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(deepAllOfSchema, strategy, rng);
    expect(() => validateValue(deepAllOfSchema, value)).not.toThrow();
  }

  // Recursive linked-list with non-null base case listed AFTER recursive variant.
  const recursiveListSchema = {
    $ref: "#/$defs/node",
    $defs: {
      node: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 1, maximum: 1 },
          next: { anyOf: [{ $ref: "#/$defs/node" }, { const: "leaf" }] },
        },
        required: ["id", "next"],
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(recursiveListSchema)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(recursiveListSchema, strategy, rng);
    expect(() => validateValue(recursiveListSchema, value)).not.toThrow();
  }

  // Recursive tree with array children and optional recursive sibling.
  const recursiveTreeSchema = {
    $ref: "#/$defs/tree",
    $defs: {
      tree: {
        type: "object",
        properties: {
          label: { type: "string", minLength: 1, maxLength: 8 },
          children: { type: "array", minItems: 0, maxItems: 3, items: { $ref: "#/$defs/tree" } },
          sibling: { $ref: "#/$defs/tree" },
        },
        required: ["label", "children"],
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(recursiveTreeSchema)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(recursiveTreeSchema, strategy, rng);
    expect(() => validateValue(recursiveTreeSchema, value)).not.toThrow();
  }

  // Mutual recursion across two $defs nodes.
  const mutualRecursionSchema = {
    $ref: "#/$defs/a",
    $defs: {
      a: {
        type: "object",
        properties: {
          kind: { const: "a" },
          b: { $ref: "#/$defs/b" },
        },
        required: ["kind", "b"],
        additionalProperties: false,
      },
      b: {
        type: "object",
        properties: {
          kind: { const: "b" },
          next: { oneOf: [{ $ref: "#/$defs/a" }, { const: "done" }] },
        },
        required: ["kind", "next"],
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(mutualRecursionSchema)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(mutualRecursionSchema, strategy, rng);
    expect(() => validateValue(mutualRecursionSchema, value)).not.toThrow();
  }

  // Overlapping recursive allOf tree definitions (same ref and distinct mutually overlapping trees) must terminate without exponential blowup.
  const sameRefRecursiveTrees = {
    allOf: [{ $ref: "#/$defs/tree" }, { $ref: "#/$defs/tree" }],
    $defs: {
      tree: {
        type: "object",
        properties: {
          left: { $ref: "#/$defs/tree" },
          right: { $ref: "#/$defs/tree" },
        },
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(sameRefRecursiveTrees)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const started = performance.now();
    const value = synthesizeFromSchema(sameRefRecursiveTrees, strategy, rng);
    expect(performance.now() - started).toBeLessThan(250);
    expect(() => validateValue(sameRefRecursiveTrees, value)).not.toThrow();
  }

  const overlappingRecursiveTrees = {
    allOf: [{ $ref: "#/$defs/treeA" }, { $ref: "#/$defs/treeB" }],
    $defs: {
      treeA: {
        type: "object",
        properties: {
          tag: { const: "ok" },
          left: { $ref: "#/$defs/treeA" },
          right: { $ref: "#/$defs/treeA" },
        },
        required: ["tag"],
        additionalProperties: false,
      },
      treeB: {
        type: "object",
        properties: {
          tag: { type: "string" },
          left: { $ref: "#/$defs/treeB" },
          right: { $ref: "#/$defs/treeB" },
        },
        required: ["tag"],
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(overlappingRecursiveTrees)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const started = performance.now();
    const value = synthesizeFromSchema(overlappingRecursiveTrees, strategy, rng);
    expect(performance.now() - started).toBeLessThan(250);
    expect(() => validateValue(overlappingRecursiveTrees, value)).not.toThrow();
  }

  // Recursive anyOf/oneOf with enclosing description metadata or enclosing type constraint must preserve variant $ref termination.
  const describedRecursiveUnion = {
    $ref: "#/$defs/node",
    $defs: {
      node: {
        type: "object",
        properties: {
          next: {
            description: "Next linked node or terminal leaf",
            anyOf: [{ const: "leaf" }, { $ref: "#/$defs/node" }],
          },
        },
        required: ["next"],
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(describedRecursiveUnion)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(describedRecursiveUnion, strategy, rng);
    expect(() => validateValue(describedRecursiveUnion, value)).not.toThrow();
  }

  const constrainedRecursiveUnion = {
    $ref: "#/$defs/node",
    $defs: {
      node: {
        type: "object",
        properties: {
          kind: { const: "branch" },
          next: {
            required: ["kind"],
            anyOf: [
              {
                type: "object",
                properties: { kind: { const: "leaf" } },
                required: ["kind"],
                additionalProperties: false,
              },
              { $ref: "#/$defs/node" },
            ],
          },
        },
        required: ["kind", "next"],
        additionalProperties: false,
      },
    },
  };
  expect(() => assertConcreteSchema(constrainedRecursiveUnion)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const started = performance.now();
    const value = synthesizeFromSchema(constrainedRecursiveUnion, strategy, rng);
    expect(performance.now() - started).toBeLessThan(250);
    expect(() => validateValue(constrainedRecursiveUnion, value)).not.toThrow();
  }

  // Duplicate parallel allOf references must not falsely trigger recursion blocking on non-recursive uniqueItems object/null unions.
  const duplicateAllOfUniqueList = {
    allOf: [{ $ref: "#/$defs/list" }, { $ref: "#/$defs/list" }],
    $defs: {
      list: {
        type: "array",
        minItems: 3,
        maxItems: 3,
        uniqueItems: true,
        items: {
          type: ["object", "null"],
          properties: {
            flag: { type: "boolean" },
          },
          required: ["flag"],
          additionalProperties: false,
        },
      },
    },
  };
  expect(() => assertConcreteSchema(duplicateAllOfUniqueList)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(duplicateAllOfUniqueList, strategy, rng);
    expect(() => validateValue(duplicateAllOfUniqueList, value)).not.toThrow();
    expect(Array.isArray(value)).toBe(true);
    expect((value as unknown[]).length).toBe(3);
  }

  // F-001: Overlapping recursive allOf trees where child $ref entries carry sibling constraints
  // (both required: [] and required: ["tag"]) must terminate in O(1) lookups without materializing fresh-object cycles.
  for (const siblingRequired of [[], ["tag"]] as const) {
    let constrainedTreeLookups = 0;
    const rawConstrainedTreeDefs: Record<string, unknown> = {
      treeA: {
        type: "object",
        properties: {
          tag: { const: "ok" },
          left: { $ref: "#/$defs/treeA", required: [...siblingRequired] },
          right: { $ref: "#/$defs/treeA", required: [...siblingRequired] },
        },
        additionalProperties: false,
      },
      treeB: {
        type: "object",
        properties: {
          tag: { type: "string" },
          left: { $ref: "#/$defs/treeB", required: [...siblingRequired] },
          right: { $ref: "#/$defs/treeB", required: [...siblingRequired] },
        },
        additionalProperties: false,
      },
    };
    const constrainedRecursiveTreesRaw = {
      allOf: [
        { $ref: "#/$defs/treeA", required: [...siblingRequired] },
        { $ref: "#/$defs/treeB", required: [...siblingRequired] },
      ],
      $defs: rawConstrainedTreeDefs,
    };
    expect(() => assertConcreteSchema(constrainedRecursiveTreesRaw)).not.toThrow();
    const constrainedRecursiveTrees = {
      ...constrainedRecursiveTreesRaw,
      $defs: new Proxy(rawConstrainedTreeDefs, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && Object.hasOwn(target, prop)) constrainedTreeLookups++;
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      constrainedTreeLookups = 0;
      const value = synthesizeFromSchema(constrainedRecursiveTrees, strategy, rng);
      expect(constrainedTreeLookups).toBeLessThan(100);
      expect(() => validateValue(constrainedRecursiveTreesRaw, value)).not.toThrow();
    }
  }

  // F-015: Shared acyclic DAG definitions inside an enclosing-constraint union must stay strictly
  // linear in depth (never 2^15 lookups) both when min_boundary picks const:{} and when all branches are scored.
  let dagLookups = 0;
  const rawDagDefs: Record<string, unknown> = {
    d15: {
      type: "object",
      properties: { v: { const: 1 } },
      required: ["v"],
      additionalProperties: false,
    },
  };
  for (let level = 14; level >= 0; level--) {
    rawDagDefs[`d${level}`] = {
      type: "object",
      properties: {
        a: { $ref: `#/$defs/d${level + 1}` },
        b: { $ref: `#/$defs/d${level + 1}` },
      },
      required: ["a", "b"],
      additionalProperties: false,
    };
  }
  const countedDagDefs = new Proxy(rawDagDefs, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && Object.hasOwn(target, prop)) dagLookups++;
      return Reflect.get(target, prop, receiver);
    },
  });
  const sharedDagConcreteRaw = {
    required: [] as string[],
    anyOf: [{ const: {} }, { $ref: "#/$defs/d0" }],
    $defs: rawDagDefs,
  };
  expect(() => assertConcreteSchema(sharedDagConcreteRaw)).not.toThrow();
  const sharedDagConcrete = { ...sharedDagConcreteRaw, $defs: countedDagDefs };
  dagLookups = 0;
  expect(synthesizeFromSchema(sharedDagConcrete, "min_boundary", rng)).toEqual({});
  expect(dagLookups).toBeLessThan(20);

  // Even when a blocked ref or incompatible first variant forces scoring the entire depth-15 DAG,
  // memoization keeps total definition lookups linear (< 100 vs 65,536 unmemoized).
  dagLookups = 0;
  expect(
    synthesizeFromSchema(sharedDagConcrete, "min_boundary", rng, 0, sharedDagConcrete, new Map([["#/$defs/other", 2]])),
  ).toEqual({});
  expect(dagLookups).toBeLessThan(100);

  const sharedDagForcedScore = {
    type: "object",
    properties: {},
    additionalProperties: false,
    anyOf: [{ const: "not-an-object" }, { $ref: "#/$defs/d0" }, { const: {} }],
    $defs: countedDagDefs,
  };
  dagLookups = 0;
  expect(synthesizeFromSchema(sharedDagForcedScore, "min_boundary", rng)).toEqual({});
  expect(dagLookups).toBeLessThan(100);

  // F-015: 30-level linear chain of repeated acyclic anyOf references (2^30 unmemoized leaves)
  // must stay strictly linear in lookups and terminate in milliseconds.
  let unionChainLookups = 0;
  const rawUnionChainDefs: Record<string, unknown> = {
    u0: {
      type: "object",
      properties: { leaf: { type: "string" } },
      required: ["leaf"],
      additionalProperties: false,
    },
  };
  for (let level = 1; level <= 30; level++) {
    rawUnionChainDefs[`u${level}`] = {
      anyOf: [
        { $ref: `#/$defs/u${level - 1}` },
        { $ref: `#/$defs/u${level - 1}` },
      ],
    };
  }
  const unionChainRaw = {
    required: ["leaf"],
    anyOf: [
      { const: "not-an-object" },
      { $ref: "#/$defs/u30" },
    ],
    $defs: rawUnionChainDefs,
  };
  expect(() => assertConcreteSchema(unionChainRaw)).not.toThrow();
  const unionChain = {
    ...unionChainRaw,
    $defs: new Proxy(rawUnionChainDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) unionChainLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    unionChainLookups = 0;
    const started = performance.now();
    const value = synthesizeFromSchema(unionChain, strategy, rng);
    expect(performance.now() - started).toBeLessThan(150);
    expect(unionChainLookups).toBeLessThan(200);
    expect(() => validateValue(unionChainRaw, value)).not.toThrow();
  }

  // F-016: Mixed-type enums intersected with an enclosing type must filter out incompatible enum
  // values across every strategy and both enum orders, and reject all-incompatible enum branches.
  for (const mixedEnum of [[null, "ok"], ["ok", null], [null, 42, "ok", false]]) {
    const mixedEnumSchema = {
      type: "string",
      anyOf: [{ enum: mixedEnum }, { const: 1 }],
    };
    expect(() => assertConcreteSchema(mixedEnumSchema)).not.toThrow();
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      const value = synthesizeFromSchema(mixedEnumSchema, strategy, rng);
      expect(value).toBe("ok");
      expect(() => validateValue(mixedEnumSchema, value)).not.toThrow();
    }
  }
  const unsatisfiableEnumBranchSchema = {
    type: "string",
    anyOf: [{ enum: [null, 1] }, { enum: [false, "valid"] }],
  };
  expect(() => assertConcreteSchema(unsatisfiableEnumBranchSchema)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(unsatisfiableEnumBranchSchema, strategy, rng);
    expect(value).toBe("valid");
    expect(() => validateValue(unsatisfiableEnumBranchSchema, value)).not.toThrow();
  }

  // F-001 (Round 3): Overlapping acyclic allOf object DAGs with optional l/r sibling references
  // must memoize completed intersection pairs instead of re-intersecting 2^depth times.
  let dualDagLookups = 0;
  const rawDualDagDefs: Record<string, unknown> = {
    a12: { type: "object", properties: { tag: { const: "leaf" } }, additionalProperties: false },
    b12: { type: "object", properties: { tag: { type: "string" } }, additionalProperties: false },
  };
  for (let level = 11; level >= 0; level--) {
    rawDualDagDefs[`a${level}`] = {
      type: "object",
      properties: {
        l: { $ref: `#/$defs/a${level + 1}` },
        r: { $ref: `#/$defs/a${level + 1}` },
      },
      additionalProperties: false,
    };
    rawDualDagDefs[`b${level}`] = {
      type: "object",
      properties: {
        l: { $ref: `#/$defs/b${level + 1}` },
        r: { $ref: `#/$defs/b${level + 1}` },
      },
      additionalProperties: false,
    };
  }
  const dualDagRaw = {
    allOf: [{ $ref: "#/$defs/a0" }, { $ref: "#/$defs/b0" }],
    $defs: rawDualDagDefs,
  };
  expect(() => assertConcreteSchema(dualDagRaw)).not.toThrow();
  const dualDag = {
    ...dualDagRaw,
    $defs: new Proxy(rawDualDagDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) dualDagLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    dualDagLookups = 0;
    const value = synthesizeFromSchema(dualDag, strategy, rng);
    expect(dualDagLookups).toBeLessThan(200);
    expect(() => validateValue(dualDagRaw, value)).not.toThrow();
  }

  // F-015 (Round 3): A repeated acyclic union chain above a leaf union containing BOTH a recursive
  // alternative (which hits the cycle cap) and a finite constant-valued object (cost 1, not 0)
  // must stay strictly linear in lookups instead of disabling memoization across ancestors.
  let recLeafChainLookups = 0;
  const rawRecLeafDefs: Record<string, unknown> = {
    recLeaf: {
      type: "object",
      properties: { next: { $ref: "#/$defs/leaf" } },
      required: ["next"],
      additionalProperties: false,
    },
    leaf: {
      anyOf: [
        { $ref: "#/$defs/recLeaf" },
        {
          type: "object",
          properties: { ok: { const: 1 } },
          required: ["ok"],
          additionalProperties: false,
        },
      ],
    },
  };
  for (let level = 1; level <= 15; level++) {
    const prev = level === 1 ? "#/$defs/leaf" : `#/$defs/c${level - 1}`;
    rawRecLeafDefs[`c${level}`] = {
      anyOf: [{ $ref: prev }, { $ref: prev }],
    };
  }
  const recLeafChainRaw = {
    required: [] as string[],
    anyOf: [{ const: "not-an-object" }, { $ref: "#/$defs/c15" }],
    $defs: rawRecLeafDefs,
  };
  expect(() => assertConcreteSchema(recLeafChainRaw)).not.toThrow();
  const recLeafChain = {
    ...recLeafChainRaw,
    $defs: new Proxy(rawRecLeafDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) recLeafChainLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    recLeafChainLookups = 0;
    const value = synthesizeFromSchema(recLeafChain, strategy, rng);
    expect(recLeafChainLookups).toBeLessThan(200);
    expect(() => validateValue(recLeafChainRaw, value)).not.toThrow();
  }

  // F-016 (Round 3): Nested object property, additionalProperties, and array item constraints must
  // filter incompatible enum candidates across every strategy and candidate ordering.
  for (const objEnum of [
    [null, { x: 42 }, { x: "ok", extra: 1 }, { x: "ok" }],
    [{ x: "ok" }, { x: 42 }, null],
  ]) {
    const nestedObjEnumSchema = {
      type: "object",
      properties: { x: { type: "string" } },
      required: ["x"],
      additionalProperties: false,
      anyOf: [{ enum: objEnum }, { const: 1 }],
    };
    expect(() => assertConcreteSchema(nestedObjEnumSchema)).not.toThrow();
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      const value = synthesizeFromSchema(nestedObjEnumSchema, strategy, rng);
      expect(value).toEqual({ x: "ok" });
      expect(() => validateValue(nestedObjEnumSchema, value)).not.toThrow();
    }
  }
  const nestedArrayEnumSchema = {
    type: "array",
    items: { type: "string" },
    minItems: 1,
    anyOf: [{ enum: [[1], [], ["ok"]] }, { const: "nope" }],
  };
  expect(() => assertConcreteSchema(nestedArrayEnumSchema)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(nestedArrayEnumSchema, strategy, rng);
    expect(value).toEqual(["ok"]);
    expect(() => validateValue(nestedArrayEnumSchema, value)).not.toThrow();
  }

  // F-001 (Round 4): Adding `enum: [{}]` onto the depth-12 overlapping allOf DAG MUST NOT
  // exponentially re-expand the memoized intersection graph during enum candidate validation.
  const dualDagWithEnumRaw = {
    ...dualDagRaw,
    enum: [{}],
  };
  expect(() => assertConcreteSchema(dualDagWithEnumRaw)).not.toThrow();
  const dualDagWithEnum = {
    ...dualDagWithEnumRaw,
    $defs: new Proxy(rawDualDagDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) dualDagLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    dualDagLookups = 0;
    const started = performance.now();
    const value = synthesizeFromSchema(dualDagWithEnum, strategy, rng);
    expect(performance.now() - started).toBeLessThan(100);
    expect(dualDagLookups).toBeLessThan(200);
    expect(value).toEqual({});
    expect(() => validateValue(dualDagWithEnumRaw, value)).not.toThrow();
  }

  // F-015 (Round 4): Repeated union chains AND diamond DAGs whose recursive leaf points all the way
  // back to the outermost union (`c12` / `d12`) must remain linear in definition lookups.
  let outerCycleChainLookups = 0;
  const rawOuterCycleDefs: Record<string, unknown> = {
    leaf: {
      anyOf: [
        {
          type: "object",
          properties: { next: { $ref: "#/$defs/c12" } },
          required: ["next"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { ok: { const: 1 } },
          required: ["ok"],
          additionalProperties: false,
        },
      ],
    },
  };
  for (let level = 1; level <= 12; level++) {
    const prev = level === 1 ? "#/$defs/leaf" : `#/$defs/c${level - 1}`;
    rawOuterCycleDefs[`c${level}`] = {
      anyOf: [{ $ref: prev }, { $ref: prev }],
    };
  }
  const outerCycleChainRaw = {
    required: ["ok"],
    anyOf: [{ const: {} }, { $ref: "#/$defs/c12" }],
    $defs: rawOuterCycleDefs,
  };
  expect(() => assertConcreteSchema(outerCycleChainRaw)).not.toThrow();
  const outerCycleChain = {
    ...outerCycleChainRaw,
    $defs: new Proxy(rawOuterCycleDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) outerCycleChainLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    outerCycleChainLookups = 0;
    const started = performance.now();
    const value = synthesizeFromSchema(outerCycleChain, strategy, rng);
    expect(performance.now() - started).toBeLessThan(150);
    expect(outerCycleChainLookups).toBeLessThan(350);
    expect(() => validateValue(outerCycleChainRaw, value)).not.toThrow();
  }

  // Diamond union DAG with distinct intermediate nodes (`lN`/`rN`) above an outer-cycle leaf (`leaf -> d12`).
  let diamondOuterCycleLookups = 0;
  const rawDiamondOuterDefs: Record<string, unknown> = {
    leaf: {
      anyOf: [
        {
          type: "object",
          properties: { next: { $ref: "#/$defs/d12" } },
          required: ["next"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { ok: { const: 1 } },
          required: ["ok"],
          additionalProperties: false,
        },
      ],
    },
  };
  for (let level = 1; level <= 12; level++) {
    const prev = level === 1 ? "#/$defs/leaf" : `#/$defs/d${level - 1}`;
    rawDiamondOuterDefs[`l${level}`] = { anyOf: [{ $ref: prev }] };
    rawDiamondOuterDefs[`r${level}`] = { anyOf: [{ $ref: prev }] };
    rawDiamondOuterDefs[`d${level}`] = {
      anyOf: [{ $ref: `#/$defs/l${level}` }, { $ref: `#/$defs/r${level}` }],
    };
  }
  const diamondOuterCycleRaw = {
    required: ["ok"],
    anyOf: [{ const: {} }, { $ref: "#/$defs/d12" }],
    $defs: rawDiamondOuterDefs,
  };
  expect(() => assertConcreteSchema(diamondOuterCycleRaw)).not.toThrow();
  const diamondOuterCycle = {
    ...diamondOuterCycleRaw,
    $defs: new Proxy(rawDiamondOuterDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) diamondOuterCycleLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    diamondOuterCycleLookups = 0;
    const started = performance.now();
    const value = synthesizeFromSchema(diamondOuterCycle, strategy, rng);
    expect(performance.now() - started).toBeLessThan(150);
    expect(diamondOuterCycleLookups).toBeLessThan(2000);
    expect(() => validateValue(diamondOuterCycleRaw, value)).not.toThrow();
  }

  // F-016 (Round 4): (a) Nested enum validation must resolve non-$defs root JSON pointers
  // such as `#/properties/base` in the full root scope instead of failing compilation and returning null.
  const rootPointerNestedEnum = {
    type: "object",
    properties: {
      base: { type: "integer" },
      pick: {
        type: "array",
        items: { $ref: "#/properties/base" },
        enum: [["bad"], [1]],
      },
    },
    required: ["pick"],
    additionalProperties: false,
  };
  expect(() => assertConcreteSchema(rootPointerNestedEnum)).not.toThrow();
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    const value = synthesizeFromSchema(rootPointerNestedEnum, strategy, rng) as Record<string, unknown>;
    expect(value.pick).toEqual([1]);
    expect(() => validateValue(rootPointerNestedEnum, value)).not.toThrow();
  }

  // F-016 (Round 4): (b) Intersecting two closed object shapes (`additionalProperties: false`)
  // must reject keys forbidden by EITHER operand across both `allOf` and enclosing+`anyOf` enums.
  const closedIntersectAllOf = {
    allOf: [
      {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { a: { type: "string" }, extra: { type: "number" } },
        required: ["a"],
        additionalProperties: false,
        enum: [{ a: "ok", extra: 1 }, { a: "ok" }],
      },
    ],
  };
  const closedIntersectAnyOf = {
    type: "object",
    properties: { a: { type: "string" } },
    required: ["a"],
    additionalProperties: false,
    anyOf: [
      {
        type: "object",
        properties: { a: { type: "string" }, extra: { type: "number" } },
        required: ["a"],
        additionalProperties: false,
        enum: [{ a: "ok", extra: 1 }, { a: "ok" }],
      },
    ],
  };
  for (const closedSchema of [closedIntersectAllOf, closedIntersectAnyOf]) {
    expect(() => assertConcreteSchema(closedSchema)).not.toThrow();
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      const value = synthesizeFromSchema(closedSchema, strategy, rng);
      expect(value).toEqual({ a: "ok" });
      expect(() => validateValue(closedSchema, value)).not.toThrow();
    }
  }

  // F-015 (Round 5): Closed-object enclosing constraints (with `properties` + `additionalProperties: false`)
  // above a recursive diamond DAG (`leaf -> d11`) must preserve stable structural memo keys across branches.
  let closedDiamondLookups = 0;
  const rawClosedDiamondDefs: Record<string, unknown> = {
    leaf: {
      anyOf: [
        {
          type: "object",
          properties: { next: { $ref: "#/$defs/d11" } },
          required: ["next"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { ok: { const: 1 } },
          required: ["ok"],
          additionalProperties: false,
        },
      ],
    },
  };
  for (let level = 1; level <= 11; level++) {
    const prev = level === 1 ? "#/$defs/leaf" : `#/$defs/d${level - 1}`;
    rawClosedDiamondDefs[`l${level}`] = { anyOf: [{ $ref: prev }] };
    rawClosedDiamondDefs[`r${level}`] = { anyOf: [{ $ref: prev }] };
    rawClosedDiamondDefs[`d${level}`] = {
      anyOf: [{ $ref: `#/$defs/l${level}` }, { $ref: `#/$defs/r${level}` }],
    };
  }
  const closedDiamondRaw = {
    type: "object",
    properties: { ok: { type: "integer" } },
    required: ["ok"],
    additionalProperties: false,
    anyOf: [{ const: {} }, { $ref: "#/$defs/d11" }],
    $defs: rawClosedDiamondDefs,
  };
  expect(() => assertConcreteSchema(closedDiamondRaw)).not.toThrow();
  const closedDiamond = {
    ...closedDiamondRaw,
    $defs: new Proxy(rawClosedDiamondDefs, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) closedDiamondLookups++;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
    closedDiamondLookups = 0;
    const started = performance.now();
    const value = synthesizeFromSchema(closedDiamond, strategy, rng);
    expect(performance.now() - started).toBeLessThan(150);
    expect(closedDiamondLookups).toBeLessThan(350);
    expect(value).toEqual({ ok: 1 });
    expect(() => validateValue(closedDiamondRaw, value)).not.toThrow();
  }

  // F-024: Conflicting object-only constraints in a mixed-type (`["integer", "object"]`) intersection
  // must eliminate only `"object"`, preserving valid non-object enum values and non-enum synthesis.
  const mixedTypeConflictEnum = {
    enum: [1],
    allOf: [
      { type: ["integer", "object"], properties: {}, additionalProperties: false },
      { type: ["integer", "object"], properties: { x: { type: "integer" } }, required: ["x"], additionalProperties: false },
    ],
  };
  const mixedTypeConflictNoEnum = {
    allOf: [
      { type: ["integer", "object"], properties: {}, additionalProperties: false },
      { type: ["integer", "object"], properties: { x: { type: "integer" } }, required: ["x"], additionalProperties: false },
    ],
  };
  const mixedTypePropConflict = {
    enum: [7],
    allOf: [
      { type: ["integer", "object"], properties: { x: { type: "string" } }, required: ["x"], additionalProperties: false },
      { type: ["integer", "object"], properties: { x: { type: "integer" } }, required: ["x"], additionalProperties: false },
    ],
  };
  // F-024 (Round 6): Disjoint required-property enums (`[1]` vs `[2]`) on `["object", "integer"]`
  // must also eliminate `"object"` so synthesis selects a valid integer across all four strategies.
  const mixedTypeDisjointPropEnum = {
    allOf: [
      { type: ["object", "integer"], properties: { x: { enum: [1] } }, required: ["x"], additionalProperties: false },
      { type: ["object", "integer"], properties: { x: { enum: [2] } }, required: ["x"], additionalProperties: false },
    ],
  };
  const mixedTypeNestedDisjointEnum = {
    allOf: [
      {
        type: ["object", "integer"],
        properties: {
          nested: { type: "object", properties: { y: { enum: [1] } }, required: ["y"], additionalProperties: false },
        },
        required: ["nested"],
        additionalProperties: false,
      },
      {
        type: ["object", "integer"],
        properties: {
          nested: { type: "object", properties: { y: { enum: [2] } }, required: ["y"], additionalProperties: false },
        },
        required: ["nested"],
        additionalProperties: false,
      },
    ],
  };
  for (const mixedSchema of [
    mixedTypeConflictEnum,
    mixedTypeConflictNoEnum,
    mixedTypePropConflict,
    mixedTypeDisjointPropEnum,
    mixedTypeNestedDisjointEnum,
  ]) {
    expect(() => assertConcreteSchema(mixedSchema)).not.toThrow();
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      const value = synthesizeFromSchema(mixedSchema, strategy, () => 0.32);
      expect(typeof value).toBe("number");
      expect(() => validateValue(mixedSchema, value)).not.toThrow();
    }
  }

  // F-025: Enum `multipleOf` filtering must match runtime Ajv semantics exactly across large integers
  // and fractional divisors (never admitting invalid endpoints via a 1e-9 quotient tolerance).
  const bigMultipleOfEnum = {
    type: "integer",
    multipleOf: 10000000000,
    enum: [1, 10000000000, 2],
  };
  const tenthMultipleOfEnum = {
    type: "number",
    multipleOf: 0.1,
    enum: [0.3, 0.2, 0.35],
  };
  const quarterMultipleOfEnum = {
    type: "number",
    multipleOf: 0.25,
    enum: [0.1, 0.5, 0.7],
  };
  for (const [schemaCase, expected] of [
    [bigMultipleOfEnum, 10000000000],
    [tenthMultipleOfEnum, 0.2],
    [quarterMultipleOfEnum, 0.5],
  ] as const) {
    expect(() => assertConcreteSchema(schemaCase)).not.toThrow();
    for (const strategy of ["all_pass", "min_boundary", "max_boundary", "random"] as const) {
      const value = synthesizeFromSchema(schemaCase, strategy, rng);
      expect(value).toBe(expected);
      expect(() => validateValue(schemaCase, value)).not.toThrow();
    }
  }
});

test("build checks survive two restarts then pause before another launch", async () => {
  const { resumeBuildCheck } = await import("./build-worker");
  let checkpoint: { checkRestarts?: number } = {};
  const events: string[] = [];
  for (const stage of ["authoring", "compiling", "checking", "checking"] as const) {
    const progress = { ...checkpoint };
    const proceed = await resumeBuildCheck(stage, progress, {
      async save(next) { checkpoint = { ...progress }; events.push(next); },
      async stop(message, next) { expect(message).toContain("interrupted"); events.push(String(next)); },
    });
    expect(proceed).toBe(events.length < 3);
  }
  expect(events).toEqual(["compiling", "checking", "needs_revision"]);
});
