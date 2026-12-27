import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  classifyProviderError,
  createLlmProviderRuntimesFromEnv,
  DEFAULT_MODEL_CATALOG_ID,
  MEMORY_EMBEDDING_CATALOG_ID,
  MEMORY_EMBEDDING_DIMENSIONS,
  modelCatalogEntryById,
  resolveProviderManifest,
  type GeminiMemoryEmbedderOptions,
  type LlmProviderRuntime,
  type ModelInvocation,
  type PrivateDecisionTrace,
  type ProviderModelOutcome,
} from "@influence/engine";
import { audioDeliveryGuidance } from "@influence/engine/audio-delivery";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import {
  acceptContribution,
  createDirector,
  nextOpportunity,
  openWindow,
  profiledWindow,
  registerAllocation,
} from "@influence/engine/competitions/communication";
import { schema } from "../db";
import { packAuthorDraft } from "../services/competitions/authoring/author-contract";
import { authoredCommission } from "../services/competitions/authoring/package";
import { fixtureAudit, fixtureDesign } from "../services/competitions/authoring/test-fixtures";
import { restoreCompetitionPackage } from "../services/competitions/package-storage";
import { compileAndInstall, competitionRepositoryRoot } from "../services/competitions/portable-jobs";
import { parsePortablePackage } from "../services/competitions/portable-package";
import { storePayload } from "../services/payload-storage";
import { readEvidenceManifest } from "../services/evidence-access";
import { readHouseGameThinking } from "../services/house-game-inspection";
import { houseContent } from "../game-mcp/house-contracts";
import { ProductionGameMcpReadModel } from "../game-mcp/read-model";
import { ProductionGameMcpJsonRpcServer } from "../game-mcp/server";
import type { GameMcpAuthContext } from "../game-mcp/auth";
import type { GameMcpEligibilitySnapshot } from "../game-mcp/tool-authorization";
import { PrivateTraceReadModel } from "../services/private-trace-read-model";
import type { PrivateTracePutObjectInput, PrivateTraceStorageAdapter } from "../services/private-trace-storage";
import { gameVoiceRoster } from "../services/audio-voices";
import { PUZZLER_CAST_GENDER_GUIDANCE, PUZZLER_THINKING_CONTENT_GUIDANCE, puzzlerCommissionGuidance } from "../services/puzzler/character";
import { PuzzlerBudgetError } from "../services/puzzler/failure";
import { claimPuzzler } from "../services/puzzler/journal";
import { createOperatorPuzzlerMatch } from "../services/puzzler/operations";
import {
  buildPuzzlerSeatMemoryRecords,
  clearPuzzlerMemoryEmbeddingCache,
  createPuzzlerToolExecutor,
  executePackageProviderDecision,
  puzzlerPromptCacheKey,
  resolvePuzzlerReasoningEffort,
} from "../services/puzzler/package-provider";
import {
  createPackageMatch,
  initializePackageMatch,
  loadPackageAdmission,
  preparePackageDecision,
  preparePackageStep,
  submitPackageDecision,
} from "../services/puzzler/package-runtime";
import { readPuzzlerSceneSource } from "../services/puzzler/scene-source";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";
import { startMingleTest } from "./puzzler-mingle-fixture";
import { readMingleReport } from "../services/puzzler/mingle-report";

const originalEnv = {
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  LINODE_PRIVATE_CONTENT_BUCKET: process.env.LINODE_PRIVATE_CONTENT_BUCKET,
};

class MemoryTraceStorage implements PrivateTraceStorageAdapter {
  private readonly objects = new Map<string, { body: Uint8Array; contentType?: string }>();
  traces(): PrivateDecisionTrace[] {
    return [...this.objects.values()].map(({ body }) => JSON.parse(new TextDecoder().decode(body)));
  }
  async putObject(input: PrivateTracePutObjectInput): Promise<{ etag?: string }> {
    this.objects.set(`${input.bucket}/${input.key}`, {
      body: new TextEncoder().encode(input.body),
      contentType: input.contentType,
    });
    return { etag: "memory-etag" };
  }
  async headObject(input: { bucket: string; key: string }): Promise<{ contentLength?: number; contentType?: string }> {
    const obj = this.objects.get(`${input.bucket}/${input.key}`);
    if (!obj) throw new Error("NotFound");
    return { contentLength: obj.body.byteLength, contentType: obj.contentType };
  }
  async getObject(input: { bucket: string; key: string; offsetBytes?: number; maxBytes?: number }): Promise<{ bodyBytes: Uint8Array; contentLength?: number; contentType?: string }> {
    const obj = this.objects.get(`${input.bucket}/${input.key}`);
    if (!obj) throw new Error("NotFound");
    const start = input.offsetBytes ?? 0;
    const end = input.maxBytes === undefined ? obj.body.byteLength : Math.min(obj.body.byteLength, start + input.maxBytes);
    return { bodyBytes: obj.body.subarray(start, end), contentLength: obj.body.byteLength, contentType: obj.contentType };
  }
  async deleteObject(input: { bucket: string; key: string }): Promise<void> {
    this.objects.delete(`${input.bucket}/${input.key}`);
  }
}

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const agenticFixtureSource = `
import { profiledWindow } from "./competitions/communication";
import { packageOperations } from "./competitions/package-contract";
import { CompetitionRuntimeError } from "./competitions/protocol";
import { objectSchema } from "./competitions/schemas";

const integer = { type: "integer" };
const state = objectSchema({ stage: { enum: ["comm", "play1", "play2", "done"] }, score: integer });
const action = objectSchema({ kind: { const: "advance" }, note: { type: "string", minLength: 1 } });
const empty = objectSchema({});

export const modules = packageOperations({
  configSchema: objectSchema({ tokenValue: integer }),
  stateSchema: state,
  observationSchema: state,
  eventSchema: objectSchema({ stage: { enum: ["comm", "play1", "play2", "done"] }, score: integer, secretTag: { type: "string" } }, ["secretTag"]),
  actionSchema: action,
  automaticSchema: { type: "null" },
  lookupInputSchema: empty,
  lookupResultSchema: objectSchema({ hint: { type: "string" }, score: integer }),
  implement: {
    initialize: ({ config }) => ({
      state: { stage: "comm", score: config.tokenValue },
      events: [{ stage: "comm", score: config.tokenValue }],
    }),
    next: ({ state }) => {
      if (state.stage === "comm") {
        const lobby = profiledWindow("w-lobby", "lobby", "single", ["p1", "p2", "p3", "p4"]);
        return {
          kind: "communication",
          phaseId: "salon-1",
          policyId: "lobby-chat",
          windows: [
            {
              purpose: "Negotiate openly before taking actions.",
              window: lobby.window,
              allocation: lobby.allocation,
            },
          ],
        };
      }
      if (state.stage === "play1") {
        return {
          kind: "decision",
          actorId: "p1",
          opportunityId: "act-1",
          instructions: "Inspect board or advance step 1.",
          actionSchema: action,
          tools: [{ id: "peek", label: "Peek vault", inputSchema: empty }],
        };
      }
      if (state.stage === "play2") {
        return {
          kind: "decision",
          actorId: "p1",
          opportunityId: "act-2",
          instructions: "Finish step 2.",
          actionSchema: action,
          tools: [{ id: "peek", label: "Peek vault", inputSchema: empty }],
        };
      }
      return { kind: "terminal" };
    },
    propose: ({ state, command }) => {
      if (command.kind === "communication_completed") {
        return { state: { stage: "play1", score: state.score }, events: [{ stage: "play1", score: state.score }] };
      }
      if (command.kind === "action") {
        if (command.actorId !== "p1") throw new CompetitionRuntimeError("invalid_action", "Only p1 acts");
        if (state.stage === "play1") {
          return {
            state: { stage: "play2", score: state.score + 5 },
            events: [{ stage: "play2", score: state.score + 5, secretTag: "vault-opened-by-p1" }],
          };
        }
        if (state.stage === "play2") {
          return {
            state: { stage: "done", score: state.score + 10 },
            events: [{ stage: "done", score: state.score + 10 }],
          };
        }
      }
      throw new CompetitionRuntimeError("invalid_action", "Unsupported command");
    },
    replay: ({ events }) => {
      const last = events.at(-1);
      return { state: { stage: last.stage, score: last.score } };
    },
    observe: ({ state, events }) => ({
      observation: state,
      visibleEvents: events,
    }),
    context: ({ actorId, opportunity }) => ({
      system: "Agentic Fixture Rules",
      user: JSON.stringify({ actorId, opportunity: opportunity.instructions }),
      compactableHistory: [],
    }),
    lookup: ({ observation }) => ({ data: { hint: "vault-code-77", score: observation.score } }),
    present: ({ kind, observation }) => {
      if (kind === "rules") return [{ kind: "rules", title: "Vault Rules", rules: ["Negotiate and advance."] }];
      if (kind === "conversation") return [{ kind: "conversation", title: "Vault Salon" }];
      if (kind === "results") return [{ kind: "results", title: "Final Standings" }];
      if (observation.stage === "play2" || observation.stage === "done") {
        return [{ kind: "play", title: "Vault Move", action: "Advance", actorId: "p1", text: "p1 advanced." }];
      }
      return [];
    },
    result: () => ({ orderedPlayerIds: ["p1", "p2", "p3", "p4"] }),
  },
});
`;

const fixtureDesignWithComm = {
  ...fixtureDesign,
  communication: [
    {
      id: "lobby-chat",
      maxOccurrences: 2,
      windows: [{ kind: "lobby" as const, profile: "single" as const }],
    },
  ],
};

function makeMockRuntime(
  modelCatalogId: string,
  handler: (invocation: ModelInvocation) => Promise<ProviderModelOutcome>,
  overrides?: { supportsTools?: boolean; allowedReasoningEfforts?: readonly ("low" | "medium" | "high")[] },
): LlmProviderRuntime {
  const entry = modelCatalogEntryById(modelCatalogId)!;
  const pendingInvocations = new Map<string, ModelInvocation>();
  let compileSeq = 0;
  return {
    catalogId: entry.id,
    providerProfileId: entry.providerProfileId,
    modelId: entry.modelId,
    modelCapabilities: {
      ...entry.capabilities,
      ...(overrides?.supportsTools !== undefined && { supportsTools: overrides.supportsTools }),
    },
    reasoningPolicy: "medium",
    allowedReasoningEfforts: overrides?.allowedReasoningEfforts ?? ["low", "medium", "high"],
    position: 0,
    role: "primary",
    adapter: {
      id: "mock-puzzler-adapter",
      validate: () => ({ compatible: true }),
      classifyError: classifyProviderError,
      compile: (invocation) => {
        const key = `req_${++compileSeq}`;
        pendingInvocations.set(key, invocation);
        return {
          transport: "openai.responses",
          body: {
            key,
            messages: invocation.messages,
            ...(invocation.promptCache && { promptCache: invocation.promptCache }),
            ...(invocation.reasoning && { reasoning: invocation.reasoning }),
            ...(invocation.tools && { tools: invocation.tools }),
          },
        };
      },
      dispatch: async (request) => {
        const { key } = request.body as { key: string };
        const invocation = pendingInvocations.get(key)!;
        return handler(invocation);
      },
    },
  };
}

describe("Puzzler host-owned agentic reasoning, thinking capture, and producer trace unlock", () => {
  test("resolves reasoning effort defaulting to medium with clean fallback and operator overrides", () => {
    expect(resolvePuzzlerReasoningEffort([{ allowedReasoningEfforts: ["low", "medium", "high"] }])).toEqual({ effort: "medium" });
    expect(resolvePuzzlerReasoningEffort([{ allowedReasoningEfforts: ["low", "medium", "high"] }], "high")).toEqual({ effort: "high" });
    expect(resolvePuzzlerReasoningEffort([{ allowedReasoningEfforts: ["low", "medium", "high"] }], "low")).toEqual({ effort: "low" });
    expect(resolvePuzzlerReasoningEffort([{ allowedReasoningEfforts: ["low"] }])).toEqual({ effort: "low" });
    expect(resolvePuzzlerReasoningEffort([{ allowedReasoningEfforts: ["low"] }], "high")).toEqual({ effort: "low" });
    expect(resolvePuzzlerReasoningEffort([{ allowedReasoningEfforts: undefined }])).toBeUndefined();
    expect(puzzlerPromptCacheKey("game-42", "p3")).toBe("puzzler:game-42:p3");
  });

  test("seat-memory search_memory enforces hard seat isolation and never leaks foreign whispers", async () => {
    const roster = ["p1", "p2", "p3", "p4"];
    const seats = [
      { id: "p1", name: "Aster" },
      { id: "p2", name: "Briar" },
      { id: "p3", name: "Cinder" },
      { id: "p4", name: "Dusk" },
    ];
    const lobby = profiledWindow("lobby-1", "lobby", "single", roster);
    const whisper = profiledWindow("whisper-1", "whisper", "single", ["p1", "p2"]);
    let director = createDirector(roster);
    director = openWindow(registerAllocation(director, lobby.allocation), lobby.window);
    const lobbyOpp = nextOpportunity(director, lobby.window.id)!;
    director = acceptContribution(director, {
      actorId: lobbyOpp.actorId,
      opportunityId: lobbyOpp.id,
      submissionId: "sub-lobby-1",
      decision: { kind: "speech", addressedPlayerId: "p2", replyTo: null, text: "Everyone agreed to protect the northern bridge." },
    });
    for (let idx = 2; ; idx++) {
      const next = nextOpportunity(director, lobby.window.id);
      if (!next) break;
      director = acceptContribution(director, {
        actorId: next.actorId,
        opportunityId: next.id,
        submissionId: `sub-lobby-${idx}`,
        decision: { kind: "pass" },
      });
    }
    director = openWindow(registerAllocation(director, whisper.allocation), whisper.window);
    const whisperOpp = nextOpportunity(director, whisper.window.id)!;
    director = acceptContribution(director, {
      actorId: whisperOpp.actorId,
      opportunityId: whisperOpp.id,
      submissionId: "sub-whisper-1",
      decision: { kind: "speech", addressedPlayerId: "p2", replyTo: null, text: "Secret obsidian pact: we betray Cinder on turn two." },
    });

    const p1Records = buildPuzzlerSeatMemoryRecords({
      actorId: "p1",
      roster,
      seats,
      director,
      visibleEvents: [{ kind: "vault_key", holder: "p1", secret: "emerald-cipher" }],
    });
    const p3Records = buildPuzzlerSeatMemoryRecords({
      actorId: "p3",
      roster,
      seats,
      director,
      visibleEvents: [],
    });
    expect(p1Records.some(r => r.dialogueText.includes("obsidian pact"))).toBe(true);
    expect(p1Records.some(r => r.dialogueText.includes("emerald-cipher"))).toBe(true);
    expect(p3Records.some(r => r.dialogueText.includes("obsidian pact"))).toBe(false);

    const p1Executor = createPuzzlerToolExecutor({
      actorId: "p1",
      roster,
      seats,
      director,
      tools: [{ id: "check_board", label: "Check board", inputSchema: { type: "object", properties: { tile: { type: "string" } }, required: ["tile"], additionalProperties: false } }],
      remainingPluginLookups: 1,
      loadVisibleEvents: async () => [{ kind: "vault_key", holder: "p1", secret: "emerald-cipher" }],
      executePluginLookup: async (_tool, input) => ({ data: { seen: input } }),
    });
    const p3Executor = createPuzzlerToolExecutor({
      actorId: "p3",
      roster,
      seats,
      director,
      tools: [],
      remainingPluginLookups: 0,
    });

    // Authorized p1 recalls both private whisper and visible events
    const p1WhisperSearch = JSON.parse(await p1Executor.executeTool("search_memory", JSON.stringify({
      query: "obsidian betrayal pact", speaker: null, mentions: "Cinder", scope: "private",
    }))) as { ok: boolean; matchCount: number; matches: Array<{ text: string }> };
    expect(p1WhisperSearch.ok).toBe(true);
    expect(p1WhisperSearch.matchCount).toBeGreaterThan(0);
    expect(p1WhisperSearch.matches[0]!.text).toContain("obsidian pact");

    // Unauthorized p3 searching the exact whisper secret gets zero results
    const p3LeakProbe = JSON.parse(await p3Executor.executeTool("search_memory", JSON.stringify({
      query: "obsidian pact", speaker: "Aster", mentions: null, scope: "all",
    }))) as { ok: boolean; matchCount: number; matches: Array<{ text: string }> };
    expect(p3LeakProbe.ok).toBe(true);
    expect(p3LeakProbe.matches.some(m => m.text.includes("obsidian"))).toBe(false);

    // p3 still recalls public lobby dialogue
    const p3PublicSearch = JSON.parse(await p3Executor.executeTool("search_memory", JSON.stringify({
      query: "northern bridge", speaker: null, mentions: null, scope: "public",
    }))) as { ok: boolean; matchCount: number; matches: Array<{ text: string }> };
    expect(p3PublicSearch.ok).toBe(true);
    expect(p3PublicSearch.matchCount).toBe(1);
    expect(p3PublicSearch.matches[0]!.text).toContain("northern bridge");

    // Neither tool may accept an injected actor or an undeclared query.
    expect(JSON.parse(await p1Executor.executeTool("search_memory", JSON.stringify({
      query: "vault", speaker: null, mentions: null, scope: "all", actorId: "p3",
    })))).toMatchObject({ ok: false });
    expect(JSON.parse(await p1Executor.executeTool("lookup_check_board", JSON.stringify({
      tile: "A1", actorId: "p3",
    })))).toMatchObject({ ok: false });
    expect(JSON.parse(await p1Executor.executeTool("lookup_hidden_inventory", "{}"))).toMatchObject({ ok: false });
    expect(JSON.parse(await p1Executor.executeTool("lookup_check_board", "{"))).toMatchObject({ ok: false });
    // Plugin lookup enforces budget
    const lookup1 = JSON.parse(await p1Executor.executeTool("lookup_check_board", JSON.stringify({ tile: "A1" }))) as { ok: boolean; remainingLookups: number };
    expect(lookup1).toMatchObject({ ok: true, remainingLookups: 0 });
    const lookup2 = JSON.parse(await p1Executor.executeTool("lookup_check_board", JSON.stringify({ tile: "B2" }))) as { ok: boolean; error: string };
    expect(lookup2.ok).toBe(false);
    expect(lookup2.error).toContain("limit reached");
  });


  test("Mingle retains a negotiation through votes, bounded checks, retries, recovery and context adaptation", async () => {
    const db = await setupTestDB();
    process.env.LINODE_PRIVATE_CONTENT_BUCKET = "test-puzzler-private-bucket";
    const traceStorage = new MemoryTraceStorage();
    const { run, dispose } = await startMingleTest(db);
    try {
      const actorId = (await preparePackageDecision(run))!.actorId;
      const [partner, outsider] = run.input.initialize.roster.filter(id => id !== actorId);
      const route = createLlmProviderRuntimesFromEnv(resolveProviderManifest([{ catalogId: DEFAULT_MODEL_CATALOG_ID }]),
        { OPENAI_API_KEY: "fixture" })![0]!;
      const options = {
        traceStorage,
        embedder: { embedBatch: async (texts: readonly string[]) => ({
          model: "test", vectors: texts.map(() => null),
          usage: { promptTokens: 0, tokenCountSource: "provider_reported" as const, latencyMs: 0 },
        }) },
      };
      type Request = { instructions: string; input: unknown[]; tools: unknown[]; text: unknown; prompt_cache_key: string };
      const initial: Request[] = [];
      const capture = (decision: unknown): ProviderModelOutcome => ({
        transport: "openai.responses", toolCalls: [], text: JSON.stringify({ decision, thinking: "I want a good deal." }),
        nativeResponse: { output: [] }, accounting: { usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 50 } },
      });
      let paired = false, proposed = false, voted = false, compacted = false, checkedFallback = false;
      let summaries = 0;
      const promise = "I will give you the key at midnight.";
      for (let step = 0; step < 40; step++) {
        const plan = await preparePackageDecision(run);
        if (!plan) break;
        const current = JSON.parse(plan.input.opportunity.instructions);
        const { chooseOne } = current;
        const say = (text: string, to: string) => ({ kind: "speech", text, whisperTo: to, addressedPlayerId: to, replyTo: null });
        if (plan.actorId !== actorId) {
          if (plan.actorId === partner) {
            const answer = chooseOne.reply ? { kind: "reply", accept: true }
              : chooseOne.vote ? { kind: "vote", approve: false }
              : !paired ? { kind: "breakaway", playerId: actorId }
              : say("Negotiate with me. " + "More time. ".repeat(20) + step, actorId);
            await submitPackageDecision(run, plan, answer);
          } else if (!checkedFallback) {
            // The mixed-route path can check game facts without native tools.
            const fallback = (answer: unknown) => makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async invocation => {
              expect(invocation.tools).toBeUndefined();
              expect(JSON.stringify(invocation.messages)).not.toContain(promise);
              return capture(answer);
            }, { supportsTools: false });
            const ask = fallback({ kind: "lookup", toolId: "peek", input: {} });
            const read = await executePackageProviderDecision(run, plan, { ...options, runtimes: [ask] });
            await submitPackageDecision(run, plan, read.decision, read.thinking);
            const resumed = (await preparePackageDecision(run))!;
            expect(resumed.slot).toBe(plan.slot);
            expect(resumed.queryCount).toBe(1);
            const pass = await executePackageProviderDecision(run, resumed, { ...options, runtimes: [fallback({ kind: "pass" })] });
            await submitPackageDecision(run, resumed, pass.decision, pass.thinking);
            checkedFallback = true;
          } else {
            expect(JSON.stringify(plan.input)).not.toContain(promise);
            await submitPackageDecision(run, plan, { kind: "pass" });
          }
          continue;
        }
        const answer = chooseOne.reply ? { kind: "reply", accept: true }
          : chooseOne.vote ? { kind: "vote", approve: false }
          : !current.whisperPartners.length ? { kind: "whisper", playerId: partner }
          : !paired ? say(promise, partner!)
          : !proposed ? { kind: "invite", playerId: outsider }
          : say("What about the second key? " + step, partner!);
        if (answer.kind === "reply") {
          paired = true;
          // Lose the worker after a game check, before its final answer.
          const interruption = new AbortController();
          const interrupted = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async invocation => {
            if (invocation.messages.at(-1)?.role === "tool") {
              interruption.abort();
              interruption.signal.throwIfAborted();
            }
            return { ...capture(null), text: "", toolCalls: [{ id: "first", name: "lookup_peek", arguments: "{}" }] };
          });
          await expect(executePackageProviderDecision({ ...run, signal: interruption.signal }, plan,
            { ...options, runtimes: [interrupted] })).rejects.toThrow();
          expect(interruption.signal.aborted).toBe(true);
          expect(await preparePackageDecision(run)).toEqual(plan);
        }
        if (answer.kind === "invite") proposed = true;
        let dispatch = 0;
        const runtime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async invocation => {
          if (invocation.result.kind === "structured" && invocation.result.artifact.name === "context_summary") {
            summaries++;
            return { ...capture(null), text: JSON.stringify({ summary: "Remember the key." }) };
          }
          // Compile with the actual Responses adapter, leaving dispatch local.
          const request = route.adapter.compile(invocation, route).body as Request;
          if (++dispatch === 1) initial.push(request);
          if (chooseOne.reply) {
            expect(invocation.messages.at(-1)?.content).toContain('"remainingReads":1');
          }
          if (initial.length === 11 && !compacted) {
            compacted = true;
            throw Object.assign(new Error("maximum context length exceeded"), { status: 400, code: "context_length_exceeded" });
          }
          if (chooseOne.vote) {
            voted = true;
            if (dispatch === 1) return {
              ...capture(null), text: "",
              toolCalls: [
                { id: "recall", name: "search_memory", arguments: JSON.stringify({ query: "key", speaker: actorId, mentions: null, scope: "private" }) },
                { id: "inspect", name: "lookup_peek", arguments: "{}" },
              ],
            };
            if (dispatch === 2) {
              const results = invocation.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content!));
              expect(results[0].matches[0]).toMatchObject({ channel: "whisper", text: promise, audience: [actorId, partner] });
              expect(results[1]).toMatchObject({ data: { seat: actorId }, remainingLookups: 1 });
              return capture({ kind: "pass" }); // A ballot must be answered.
            }
            if (dispatch === 3) return {
              ...capture(null), text: "",
              toolCalls: [
                { id: "inspect-again", name: "lookup_peek", arguments: "{}" },
                { id: "third", name: "lookup_peek", arguments: "{}" },
              ],
            };
            const results = invocation.messages.filter(m => m.role === "tool");
            expect(JSON.parse(results.at(-2)!.content!)).toMatchObject({ ok: true, remainingLookups: 0 });
            expect(JSON.parse(results.at(-1)!.content!).error).toContain("limit reached");
          }
          return capture(answer);
        });
        const result = await executePackageProviderDecision(run, plan, { ...options, runtimes: [runtime] });
        if (chooseOne.vote) {
          const receipts = await db.select().from(schema.puzzlerQueries)
            .where(and(eq(schema.puzzlerQueries.gameId, run.gameId), eq(schema.puzzlerQueries.slot, plan.slot)));
          expect(receipts).toHaveLength(2);
          const replay = await executePackageProviderDecision(run, (await preparePackageDecision(run))!, { ...options, runtimes: [runtime] });
          expect(replay).toEqual(result);
          expect(dispatch).toBe(4);
        }
        await submitPackageDecision(run, plan, result.decision, result.thinking);
      }
      expect([paired, proposed, voted, checkedFallback]).toEqual([true, true, true, true]);
      expect(initial.length).toBeGreaterThanOrEqual(12);
      for (const [index, request] of initial.slice(0, 10).entries()) {
        expect(request.prompt_cache_key).toBe(puzzlerPromptCacheKey(run.gameId, actorId));
        expect(request.instructions).toBe(initial[0]!.instructions);
        expect(request.text).toEqual(initial[0]!.text);
        expect(request.tools).toEqual(initial[0]!.tools);
        if (index) {
          const previous = initial[index - 1]!.input;
          expect(request.input.slice(0, previous.length)).toEqual(previous);
        }
      }
      const tenth = JSON.stringify(initial[9]!.input);
      expect(tenth.split(promise)).toHaveLength(2);
      expect(tenth).toContain("function_call_output");
      expect(tenth).toContain("inspect-again");
      expect(summaries).toBeGreaterThan(0);
      expect(JSON.stringify(initial[11]!.input)).toContain("Remember the key.");
      expect(JSON.stringify(initial[11]!.input.at(-1))).toContain("chooseOne");
      const traces = traceStorage.traces().filter(trace => trace.actor.id === actorId);
      expect(traces.filter(trace => trace.action === "puzzler.mingle.vote")).toHaveLength(1);
      expect(traces[0]!.promptReuse?.comparable).toBe(false);
      expect(traces[9]!.promptReuse?.reusableCharacters).toBeGreaterThan(0);
      expect(traces[9]!.promptReuse?.usage).toEqual({ promptTokens: 100, cachedTokens: 50 });
      expect(JSON.stringify(traces[9]!.promptReuse)).not.toContain(promise);
      const report = await readMingleReport(db, run.gameId);
      const attempts = report.phases[0]!.decisions.flatMap(d => d.attempts);
      expect(attempts.length).toBeGreaterThanOrEqual(12);
      expect(attempts[0]).toMatchObject({ promptTokens: 100, cachedTokens: 50, cacheWriteTokens: null, uncachedTokens: null });
      expect(JSON.stringify(report)).not.toContain(promise);
    } finally {
      await dispose();
    }
  }, 120_000);

  test("end-to-end Postgres match: reasoningEffort, promptCache, tool loop, cross-turn passback, thinking projection, private traces, and producer access boundaries", async () => {
    const db = await setupTestDB();
    process.env.OPENAI_API_KEY = "test-only-key";
    process.env.LINODE_PRIVATE_CONTENT_BUCKET = "test-puzzler-private-bucket";
    const traceStorage = new MemoryTraceStorage();

    const operatorId = randomUUID();
    const regularUserId = randomUUID();
    await db.insert(schema.users).values([{ id: operatorId }, { id: regularUserId }]);
    await grantTestAuthority(db, operatorId, ["manage_competitions"]);

    const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
    const draft = {
      entries,
      sourceFiles: [
        { path: "game.ts", content: agenticFixtureSource },
        ...Object.entries(entries).map(([role, path]) => ({
          path,
          content: `import { modules } from "./game"; export default modules.${role};`,
        })),
      ],
    };
    const outcome = { kind: "ranking" } as const;
    const bytes = await packAuthorDraft(
      competitionRepositoryRoot,
      "agentic-vault",
      { seatCount: 4, backgroundId: defaultCompetitionBackgroundId, brief: "Agentic vault test", outcome },
      fixtureDesignWithComm,
      fixtureAudit,
      draft,
    );
    const versionDigest = await compileAndInstall(
      db,
      operatorId,
      parsePortablePackage(bytes),
      await storePayload<Buffer>(bytes, "binary"),
    );
    const commission = authoredCommission({ outcome, consequence: { kind: "record_result" } }, fixtureDesignWithComm);

    // Verify createOperatorPuzzlerMatch freezes reasoningEffort and enforces idempotency conflict on mismatch
    const seatProfiles = Array.from({ length: 4 }, (_, i) => ({
      id: randomUUID(),
      userId: operatorId,
      name: ["Aster", "Briar", "Cinder", "Dusk"][i]!,
      personality: "Analytical strategist",
      backstory: "Veteran of The House",
    }));
    await db.insert(schema.agentProfiles).values(seatProfiles);
    await db.update(schema.competitionVersions).set({
      status: "qualified",
      qualification: await storePayload(Buffer.from("{}"), "json-gzip"),
    }).where(eq(schema.competitionVersions.digest, versionDigest));

    const fallbackCatalogId = "openai:gpt-6.2-sol";
    const createReq = {
      requestId: "effort-check-1",
      versionDigest,
      seed: "seed-1",
      commission,
      reasoningEffort: "high" as const,
      fallbackModel: fallbackCatalogId,
      seats: seatProfiles.map(p => ({ model: DEFAULT_MODEL_CATALOG_ID, agentProfileId: p.id })),
    };
    const created = await createOperatorPuzzlerMatch(db, operatorId, createReq);
    const admission = await loadPackageAdmission(db, created.gameId);
    expect(admission.input.reasoningEffort).toBe("high");
    expect(admission.input.fallbackModel).toBe(fallbackCatalogId);
    expect(admission.input.seats[0]?.providerRoutes?.map(r => r.catalogId)).toEqual([DEFAULT_MODEL_CATALOG_ID, fallbackCatalogId]);
    await expect(createOperatorPuzzlerMatch(db, operatorId, { ...createReq, reasoningEffort: "low" })).rejects.toThrow("different frozen inputs");
    await expect(createOperatorPuzzlerMatch(db, operatorId, { ...createReq, fallbackModel: "openai:gpt-6.2-terra" })).rejects.toThrow("different frozen inputs");

    // Verify mixed owned + baseline House seats freeze cleanly, enforce idempotency & uniqueness, and supply voice gender
    const houseCreateReq = {
      requestId: "house-cast-check-1",
      versionDigest,
      seed: "seed-house-1",
      commission,
      seats: [
        { model: DEFAULT_MODEL_CATALOG_ID, agentProfileId: seatProfiles[0]!.id },
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "strategic" as const },
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "deceptive" as const },
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "honest" as const },
      ],
    };
    const houseCreated = await createOperatorPuzzlerMatch(db, operatorId, houseCreateReq);
    expect(await createOperatorPuzzlerMatch(db, operatorId, houseCreateReq)).toEqual(houseCreated);
    await expect(createOperatorPuzzlerMatch(db, operatorId, {
      ...houseCreateReq,
      requestId: "house-cast-dup",
      seats: [
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "strategic" as const },
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "strategic" as const },
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "deceptive" as const },
        { model: DEFAULT_MODEL_CATALOG_ID, housePersona: "honest" as const },
      ],
    })).rejects.toThrow("Pick a different agent for each seat");
    const houseAdmission = await loadPackageAdmission(db, houseCreated.gameId);
    expect(houseAdmission.input.seats[0]?.agentProfileId).toBe(seatProfiles[0]!.id);
    expect(houseAdmission.input.seats[1]).toMatchObject({
      id: "p2",
      name: "Atlas",
      agentProfileId: null,
      ownerId: null,
      housePersona: "strategic",
      avatarUrl: "/avatars/personas/strategic.png",
      fullBodyReferenceUrl: "/avatars/personas/full-body-v1/strategic.webp",
      character: {
        name: "Atlas",
        performanceInstructions: null,
        gender: "male",
      },
    });
    expect(houseAdmission.input.seats[2]?.character?.gender).toBe("female");
    const voiceRoster = await gameVoiceRoster(db, houseCreated.gameId);
    expect(voiceRoster.find(v => v.id === "p2")?.gender).toBe("male");
    expect(voiceRoster.find(v => v.id === "p3")?.gender).toBe("female");

    // Now drive a full match with speech, pass, native tool loop (search_memory + lookup_peek),
    // cross-turn reasoning passback, fallback failover, and a non-tool fallback lookup subcall.
    const roster = ["p1", "p2", "p3", "p4"];
    const seatRoutes = resolveProviderManifest([
      { catalogId: DEFAULT_MODEL_CATALOG_ID },
      { catalogId: fallbackCatalogId, maxCallsPerGame: 1000 },
    ]);
    const p4Routes = resolveProviderManifest([
      { catalogId: fallbackCatalogId },
      { catalogId: DEFAULT_MODEL_CATALOG_ID, maxCallsPerGame: 1000 },
    ]);
    const seats = roster.map((id, idx) => {
      const routes = id === "p4" ? p4Routes : seatRoutes;
      return {
        id,
        model: routes[0]!.catalogId,
        fallbackModel: routes[1]!.catalogId,
        providerRoute: routes[0]!,
        providerRoutes: routes,
        name: ["Aster", "Briar", "Cinder", "Dusk"][idx]!,
        agentProfileId: seatProfiles[idx]!.id,
        ownerId: operatorId,
        avatarUrl: null,
        fullBodyReferenceUrl: null,
        headPosition: null,
        portraitCrop: null,
        character: {
          name: ["Aster", "Briar", "Cinder", "Dusk"][idx]!,
          personality: "Calm tactician",
          backstory: "House veteran",
          performanceInstructions: "Speak crisp lines",
          gender: (["female", "male", "non-binary", null] as const)[idx]!,
        },
      };
    });

    const artifact = await restoreCompetitionPackage(db, versionDigest, "play");
    try {
      const gameId = await createPackageMatch(db, operatorId, randomUUID(), artifact, {
        sdk: 3,
        purpose: "play",
        seats,
        reasoningEffort: "high",
        initialize: { roster, seed: "agentic-run", commission, config: { tokenValue: 2 } },
      });
      const { input } = await loadPackageAdmission(db, gameId);
      const deadline = Date.now() + 60_000;
      const [gameRow] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
      await db.update(schema.games).set({
        status: "in_progress",
        config: JSON.stringify({ ...JSON.parse(gameRow!.config), executionDeadlineMs: deadline }),
      }).where(eq(schema.games.id, gameId));
      await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId));
      const epoch = await claimPuzzler(db, gameId, {});
      const run = { db, gameId, epoch, input, artifact, deadline, signal: new AbortController().signal };
      await initializePackageMatch(run);

      const seenInvocations: ModelInvocation[] = [];
      let callCount = 0;

      // Turn 1: p1 speech in lobby
      const plan1 = (await preparePackageDecision(run))!;
      expect(plan1.kind).toBe("speech");
      expect(plan1.actorId).toBe("p1");
      const speechRuntime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async (inv) => {
        seenInvocations.push(inv);
        callCount++;
        const payload = JSON.stringify({
          decision: { kind: "speech", addressedPlayerId: "p2", replyTo: null, text: "Let us open the northern vault together." },
          thinking: "PRIVATE_SPEECH_THOUGHT_P1: Probing Briar before making the vault move.",
        });
        return {
          transport: "openai.responses",
          text: payload,
          toolCalls: [],
          reasoning: { content: "NATIVE_REASONING_SPEECH_P1" },
          nativeResponse: {
            id: `resp_${callCount}`,
            output: [
              { type: "reasoning", summary: [{ text: "Checking alliance" }], encrypted_content: "enc_reasoning_turn_1" },
              { type: "message", role: "assistant", content: [{ type: "output_text", text: payload }] },
            ],
          },
          accounting: { usage: { promptTokens: 200, completionTokens: 60, cachedTokens: 0, totalTokens: 260 } },
        };
      });
      const speechRes = await executePackageProviderDecision(run, plan1, { runtimes: [speechRuntime], traceStorage });
      expect(speechRes.thinking).toContain("PRIVATE_SPEECH_THOUGHT_P1");
      await submitPackageDecision(run, plan1, speechRes.decision, speechRes.thinking);

      // Verify promptCache key, reasoning effort override, match stakes, cast gender, and guidance injection on Turn 1
      expect(seenInvocations[0]!.promptCache?.key).toBe(`puzzler:${gameId}:p1`);
      expect(seenInvocations[0]!.reasoning).toEqual({ effort: "high" });
      expect(seenInvocations[0]!.messages[0]!.content).toContain(PUZZLER_THINKING_CONTENT_GUIDANCE);
      expect(seenInvocations[0]!.messages[0]!.content).toContain(PUZZLER_CAST_GENDER_GUIDANCE);
      expect(seenInvocations[0]!.messages[0]!.content).toContain(puzzlerCommissionGuidance(commission));
      expect(seenInvocations[0]!.messages[1]!.content).toContain('{"id":"p2","name":"Briar","gender":"male"}');
      expect(seenInvocations[0]!.messages[1]!.content).toContain('{"id":"p3","name":"Cinder","gender":"non-binary"}');
      expect(seenInvocations[0]!.messages[1]!.content).toContain('{"id":"p4","name":"Dusk","gender":null}');
      expect(seenInvocations[0]!.messages[0]!.content).toContain(audioDeliveryGuidance());

      // Turns 2-4: p2, p3, p4 pass in lobby (p4 verifies automatic primary-503 -> fallback failover)
      let p4PrimaryCalls = 0;
      let p4FallbackCalls = 0;
      for (const seatId of ["p2", "p3", "p4"]) {
        const passPlan = (await preparePackageDecision(run))!;
        expect(passPlan.kind).toBe("speech");
        expect(passPlan.actorId).toBe(seatId);
        const passRuntime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async () => {
          if (seatId === "p4") p4FallbackCalls++;
          const payload = JSON.stringify({
            decision: { kind: "pass" },
            thinking: `PRIVATE_PASS_THOUGHT_${seatId.toUpperCase()}: Listening quietly before responding.`,
          });
          return {
            transport: "openai.responses",
            text: payload,
            toolCalls: [],
            nativeResponse: { id: `resp_pass_${seatId}`, output: [] },
          };
        });
        const runtimesForSeat = seatId === "p4"
          ? [
              makeMockRuntime(fallbackCatalogId, async () => {
                p4PrimaryCalls++;
                const overload = Object.assign(new Error("Our servers are currently overloaded. Please try again later."), {
                  status: 503,
                  code: "server_is_overloaded",
                  headers: new Headers({ "retry-after": "6" }),
                });
                throw overload;
              }),
              passRuntime,
            ]
          : [passRuntime];
        const passRes = await executePackageProviderDecision(run, passPlan, { runtimes: runtimesForSeat, traceStorage });
        await submitPackageDecision(run, passPlan, passRes.decision, passRes.thinking);
      }
      expect(p4PrimaryCalls).toBe(1);
      expect(p4FallbackCalls).toBe(1);

      // Turn 3: p1 action #1 — executes search_memory + lookup_peek via native ModelToolExecutor AND receives Turn 1 cross-turn continuation!
      const plan3 = (await preparePackageDecision(run))!;
      expect(plan3.kind).toBe("action");
      expect(plan3.actorId).toBe("p1");
      let action1Dispatch = 0;
      let action1Invocations: ModelInvocation[] = [];
      const action1Runtime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async (inv) => {
        action1Invocations.push(inv);
        action1Dispatch++;
        if (action1Dispatch === 1) {
          return {
            transport: "openai.responses",
            text: "",
            toolCalls: [
              { id: "tc_mem", name: "search_memory", arguments: JSON.stringify({ query: "northern vault", speaker: null, mentions: null, scope: "all" }) },
              { id: "tc_peek", name: "lookup_peek", arguments: JSON.stringify({}) },
            ],
            nativeResponse: { id: "resp_tool_round", output: [] },
          };
        }
        const payload = JSON.stringify({
          decision: { kind: "advance", note: "vault-code-77" },
          thinking: "PRIVATE_PLAY1_THOUGHT_P1: Using the peeked vault code to advance.",
        });
        return {
          transport: "openai.responses",
          text: payload,
          toolCalls: [],
          reasoning: { content: "NATIVE_REASONING_PLAY1_P1" },
          nativeResponse: {
            id: "resp_play1_final",
            output: [
              { type: "reasoning", summary: [{ text: "Decoded vault" }], encrypted_content: "enc_reasoning_turn_2" },
              { type: "message", role: "assistant", content: [{ type: "output_text", text: payload }] },
            ],
          },
          accounting: { usage: { promptTokens: 450, completionTokens: 90, cachedTokens: 180, totalTokens: 540 } },
        };
      });
      const action1Res = await executePackageProviderDecision(run, plan3, { runtimes: [action1Runtime], traceStorage });
      expect(action1Res.thinking).toContain("PRIVATE_PLAY1_THOUGHT_P1");
      await submitPackageDecision(run, plan3, action1Res.decision, action1Res.thinking);

      // Assert cross-turn reasoning passback on Turn 3 (p1's 2nd turn):
      // messages = [system, turn1_user, turn1_assistant(with encrypted_content continuation), turn3_user]
      expect(action1Invocations[0]!.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "user"]);
      expect(action1Invocations[0]!.messages[0]!.content).toBe(seenInvocations[0]!.messages[0]!.content);
      expect(action1Invocations[0]!.messages[2]!.continuation).toBeDefined();
      expect(JSON.stringify(action1Invocations[0]!.messages[2]!.continuation)).toContain("enc_reasoning_turn_1");
      // Assert native tool loop ran both search_memory and lookup_peek and fed results back on dispatch 2
      expect(action1Dispatch).toBe(2);
      const toolMessages = action1Invocations[1]!.messages.filter(m => m.role === "tool");
      expect(toolMessages).toHaveLength(2);
      expect(toolMessages[0]!.content).toContain("northern vault");
      expect(toolMessages[1]!.content).toContain("vault-code-77");

      // Turn 4: p1 action #2 — test fallback non-tool route (`supportsTools: false`) performing a legacy lookup subcall + final action
      const step4Lookup = (await preparePackageStep(run))!;
      const plan4Lookup = step4Lookup.plan;
      expect(plan4Lookup.kind).toBe("action");
      expect(step4Lookup.baseHead).toBeGreaterThan(0);
      expect(plan4Lookup.queryCount).toBe(0);
      const fallbackLookupRuntime = makeMockRuntime(
        DEFAULT_MODEL_CATALOG_ID,
        async () => {
          const payload = JSON.stringify({
            decision: { kind: "lookup", toolId: "peek", input: {} },
            thinking: "PRIVATE_FALLBACK_LOOKUP_P1: Peeking via fallback schema.",
          });
          return { transport: "openai.responses", text: payload, toolCalls: [], nativeResponse: { id: "resp_fb_lookup", output: [] } };
        },
        { supportsTools: false },
      );
      const lookupRes = await executePackageProviderDecision(run, plan4Lookup, { runtimes: [fallbackLookupRuntime], traceStorage });
      await submitPackageDecision(run, plan4Lookup, lookupRes.decision, lookupRes.thinking);

      const step4Final = (await preparePackageStep(run))!;
      const plan4Final = step4Final.plan;
      expect(plan4Final.queryCount).toBe(1);
      // Tool read increments queryCount without advancing accepted event head: baseHead stays identical.
      expect(step4Final.baseHead).toBe(step4Lookup.baseHead);
      const fallbackFinalRuntime = makeMockRuntime(
        DEFAULT_MODEL_CATALOG_ID,
        async () => {
          const payload = JSON.stringify({
            decision: { kind: "advance", note: "final-step" },
            thinking: "PRIVATE_PLAY2_THOUGHT_P1: Closing out the vault run.",
          });
          return { transport: "openai.responses", text: payload, toolCalls: [], nativeResponse: { id: "resp_fb_final", output: [] } };
        },
        { supportsTools: false },
      );
      const finalRes = await executePackageProviderDecision(run, plan4Final, { runtimes: [fallbackFinalRuntime], traceStorage });
      await submitPackageDecision(run, plan4Final, finalRes.decision, finalRes.thinking);

      // Complete the game (reaches terminal and commits result)
      expect(await preparePackageDecision(run)).toBeNull();

      // Verify scene-source thinking projection: combined & operator include thinking; public STRICTLY omits thinking!
      const combinedSource = await readPuzzlerSceneSource(db, gameId, { kind: "combined" }, artifact);
      const operatorSource = await readPuzzlerSceneSource(db, gameId, { kind: "operator" }, artifact);
      const publicSource = await readPuzzlerSceneSource(db, gameId, { kind: "public" }, artifact);

      const combinedSpeech = combinedSource.moments.find(m => m.scene.kind === "conversation");
      const combinedPlays = combinedSource.moments.filter(m => m.scene.kind === "play");
      expect(combinedSpeech?.thinking).toEqual({
        actorId: "p1",
        text: "PRIVATE_SPEECH_THOUGHT_P1: Probing Briar before making the vault move.",
      });
      expect(combinedPlays.some(m => m.thinking?.text.includes("PRIVATE_PLAY1_THOUGHT_P1"))).toBe(true);
      expect(combinedPlays.some(m => m.thinking?.text.includes("PRIVATE_PLAY2_THOUGHT_P1"))).toBe(true);
      expect(operatorSource.moments.some(m => m.thinking?.text.includes("PRIVATE_SPEECH_THOUGHT_P1"))).toBe(true);

      // Passes stay out of viewer playback
      expect(JSON.stringify(combinedSource.moments)).not.toContain("PRIVATE_PASS_THOUGHT_P2");
      // Public audience strictly omits ALL thinking!
      expect(publicSource.moments.every(m => m.thinking === undefined)).toBe(true);
      expect(JSON.stringify(publicSource)).not.toContain("PRIVATE_SPEECH_THOUGHT_P1");
      expect(JSON.stringify(publicSource)).not.toContain("PRIVATE_PLAY1_THOUGHT_P1");

      // Verify private_decision_trace manifests were written for speech, pass, action, and lookup!
      const traceModel = new PrivateTraceReadModel(db, () => traceStorage);
      const mcp = new ProductionGameMcpReadModel(db, traceModel);
      const producerAccess = { authProfile: "producer" as const, userId: operatorId };
      const subjectAccess = { authProfile: "subject" as const, userId: regularUserId };

      const manifestsRes = await mcp.listTraceManifests(gameId, producerAccess);
      const devEvidence = manifestsRes.developerEvidence as {
        ok: true;
        totalCount: number;
        manifests: Array<{ id: string; action: string }>;
      };
      expect(devEvidence.ok).toBe(true);
      const actions = devEvidence.manifests.map(m => m.action).sort();
      expect(actions).toEqual([
        "puzzler.action",
        "puzzler.action",
        "puzzler.lookup",
        "puzzler.pass",
        "puzzler.pass",
        "puzzler.pass",
        "puzzler.speech",
      ]);

      // Producer reads trace content & searches across speech/pass/action/tool calls
      const firstManifest = devEvidence.manifests.find(m => m.action === "puzzler.action")!;
      const traceContent = await mcp.readTraceContent({ manifestId: firstManifest.id, gameId }, producerAccess);
      expect(traceContent.privateReasoning).toMatchObject({ ok: true });

      const searchPass = await mcp.searchReasoningTraces({ gameIdOrSlug: gameId, query: "PRIVATE_PASS_THOUGHT_P2" }, producerAccess);
      expect((searchPass.privateReasoning as { matches: unknown[] }).matches.length).toBeGreaterThan(0);

      const searchTool = await mcp.searchReasoningTraces({ gameIdOrSlug: gameId, query: "vault-code-77" }, producerAccess);
      expect((searchTool.privateReasoning as { matches: unknown[] }).matches.length).toBeGreaterThan(0);

      // Verify searchReasoningTraces records accessorUserId in game_evidence_manifest_reads audit rows
      const auditRows = await db
        .select({
          purpose: schema.gameEvidenceManifestReads.purpose,
          accessorUserId: schema.gameEvidenceManifestReads.accessorUserId,
          outcome: schema.gameEvidenceManifestReads.outcome,
        })
        .from(schema.gameEvidenceManifestReads)
        .where(eq(schema.gameEvidenceManifestReads.gameId, gameId));
      const searchAudits = auditRows.filter(row => row.purpose === "local_trace_mcp_search_reasoning_traces");
      expect(searchAudits.length).toBeGreaterThan(0);
      expect(searchAudits.every(row => row.accessorUserId === operatorId && row.outcome === "allowed")).toBe(true);

      // Subject / unauthorized callers FAIL CLOSED on trace tools and evidence-access
      await expect(mcp.listTraceManifests(gameId, subjectAccess)).rejects.toThrow();
      await expect(mcp.readTraceContent({ manifestId: firstManifest.id, gameId }, subjectAccess)).rejects.toThrow();
      await expect(mcp.searchReasoningTraces({ gameIdOrSlug: gameId, query: "vault" }, subjectAccess)).rejects.toThrow();

      const deniedManifest = await readEvidenceManifest(db, {
        manifestId: firstManifest.id,
        gameId,
        accessor: { userId: regularUserId, roles: ["player"], permissions: [] },
        purpose: "unauthorized_test",
      });
      expect(deniedManifest).toMatchObject({ ok: false, status: "denied" });

      // Public / player / producer ordinary game lists STILL strictly exclude Puzzler!
      for (const collection of ["public", "mine", "producer"] as const) {
        const listed = await mcp.listGames(producerAccess, 50, collection);
        expect(listed.games.some(g => g.id === gameId)).toBe(false);
      }

      // Verify read_game_thinking unlocks Puzzler strictly for manage_competitions operators,
      // passes House MCP output schema validation, and fails closed for producer-only, public audience, or unauthorized callers!
      const finalMatch = await loadPackageAdmission(db, gameId);
      const operatorThinking = await readHouseGameThinking(
        db,
        { gameIdOrSlug: gameId, audience: "omniscient", position: [finalMatch.row.head] },
        { userId: operatorId, producer: false },
      );
      expect(operatorThinking.gameKind).toBe("puzzler");
      expect(operatorThinking.entries.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(operatorThinking.entries)).toContain("PRIVATE_SPEECH_THOUGHT_P1");
      expect(JSON.stringify(operatorThinking.entries)).toContain("PRIVATE_PLAY1_THOUGHT_P1");
      // Must pass strict House MCP output schema validation!
      houseContent("read_game_thinking", operatorThinking);

      // manage_competitions permission with actorId filter also succeeds
      const filteredThinking = await readHouseGameThinking(
        db,
        { gameIdOrSlug: gameId, audience: "omniscient", position: [finalMatch.row.head], actorId: "p2" },
        { permissions: ["manage_competitions"] },
      );
      expect(filteredThinking.entries).toHaveLength(1);
      expect(filteredThinking.entries[0]).toMatchObject({ actorId: "p2" });

      // Producer without manage_competitions and unauthorized users fail closed
      await expect(
        readHouseGameThinking(db, { gameIdOrSlug: gameId, audience: "omniscient", position: [finalMatch.row.head] }, { producer: true }),
      ).rejects.toMatchObject({ code: "not_accessible" });
      await expect(
        readHouseGameThinking(db, { gameIdOrSlug: gameId, audience: "omniscient", position: [finalMatch.row.head] }, { userId: regularUserId, producer: false }),
      ).rejects.toMatchObject({ code: "not_accessible" });
      await expect(
        readHouseGameThinking(db, { gameIdOrSlug: gameId, audience: "omniscient", position: [finalMatch.row.head] }),
      ).rejects.toMatchObject({ code: "not_accessible" });
      // Public audience fails closed even for manage_competitions operator
      await expect(
        readHouseGameThinking(db, { gameIdOrSlug: gameId, audience: "public", position: [finalMatch.row.head] }, { permissions: ["manage_competitions"] }),
      ).rejects.toMatchObject({ code: "invalid_input" });

      // PrivateTraceReadModel with manage_competitions permission works directly; Producer without manage_competitions fails closed
      const compManifests = await traceModel.listManifests(gameId, { accessor: { permissions: ["manage_competitions"] } });
      expect(compManifests).toMatchObject({ ok: true, totalCount: 7 });
      const producerOnlyManifests = await traceModel.listManifests(gameId, { accessor: { roles: ["producer"] } });
      expect(producerOnlyManifests).toMatchObject({ totalCount: 0, manifests: [] });

      // Regression: MCP JSON-RPC read_game_thinking enforces OAuth scope + live DB manage_competitions authority
      const producerOnlyUserId = randomUUID();
      await db.insert(schema.users).values({ id: producerOnlyUserId });
      await db.insert(schema.roles).values({ id: "role-producer", name: "producer", description: "Producer" }).onConflictDoNothing();
      await db.insert(schema.userRoles).values({ userId: producerOnlyUserId, roleId: "role-producer" });
      await db.insert(schema.userRoles).values({ userId: operatorId, roleId: "role-producer" }).onConflictDoNothing();

      const makeAuth = (
        userId: string,
        scopes: GameMcpAuthContext["scopes"],
        authProfile: GameMcpAuthContext["authProfile"],
      ): GameMcpAuthContext => ({
        userId,
        clientId: "test-client",
        resource: "https://influence.test/mcp",
        scope: scopes.join(" "),
        scopes,
        authProfile,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
      const baseEligibility: GameMcpEligibilitySnapshot = {
        clientScopes: ["games:read", "producer", "competitions:read"],
        hasProducerRole: true,
        hasModerationRole: false,
        hasCompetitionAccess: true,
      };
      const mcpServer = new ProductionGameMcpJsonRpcServer(mcp, db, async () => baseEligibility);
      const callThinking = async (auth: GameMcpAuthContext) => {
        const res = await mcpServer.handle(
          {
            jsonrpc: "2.0",
            id: "thinking-check",
            method: "tools/call",
            params: {
              name: "read_game_thinking",
              arguments: { gameIdOrSlug: gameId, audience: "omniscient", position: [finalMatch.row.head] },
            },
          },
          auth,
        );
        return (res?.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
      };

      // 1. games:read-only OAuth token belonging to an operator with DB producer + manage_competitions MUST fail closed!
      const gamesOnlyRes = await callThinking(makeAuth(operatorId, ["games:read"], "subject"));
      expect(gamesOnlyRes).toMatchObject({ status: "not_accessible" });

      // 2. Producer-only user WITHOUT manage_competitions MUST fail closed on Puzzler!
      const producerOnlyRes = await callThinking(makeAuth(producerOnlyUserId, ["games:read", "producer"], "producer"));
      expect(producerOnlyRes).toMatchObject({ status: "not_accessible" });

      // 3. Producer WITH live DB manage_competitions succeeds
      const producerWithCompRes = await callThinking(makeAuth(operatorId, ["games:read", "producer"], "producer"));
      expect(producerWithCompRes).toMatchObject({ gameKind: "puzzler", audience: "omniscient" });

      // 4. competitions:read OAuth token succeeds when DB manage_competitions is active
      const compScopeRes = await callThinking(makeAuth(operatorId, ["games:read", "competitions:read"], "subject"));
      expect(compScopeRes).toMatchObject({ gameKind: "puzzler", audience: "omniscient" });

      // 5. Revoking DB manage_competitions immediately denies existing tokens!
      await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operatorId));
      const revokedCompRes = await callThinking(makeAuth(operatorId, ["games:read", "competitions:read"], "subject"));
      expect(revokedCompRes).toMatchObject({ status: "not_accessible" });
    } finally {
      await artifact.dispose();
    }
  }, 60_000);

  test("PR #583 Finding 5: Puzzler search_memory accounts embedding spend in game_provider_spend_entries, reuses cached corpus embeddings across turns, and enforces maxProviderCostUsd before dispatch", async () => {
    const db = await setupTestDB();
    clearPuzzlerMemoryEmbeddingCache();
    process.env.OPENAI_API_KEY = "test-only-key";
    process.env.LINODE_PRIVATE_CONTENT_BUCKET = "test-puzzler-private-bucket";
    const traceStorage = new MemoryTraceStorage();

    const operatorId = randomUUID();
    await db.insert(schema.users).values({ id: operatorId });
    await grantTestAuthority(db, operatorId, ["manage_competitions"]);

    const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
    const draft = {
      entries,
      sourceFiles: [
        { path: "game.ts", content: agenticFixtureSource },
        ...Object.entries(entries).map(([role, path]) => ({
          path,
          content: `import { modules } from "./game"; export default modules.${role};`,
        })),
      ],
    };
    const outcome = { kind: "ranking" } as const;
    const bytes = await packAuthorDraft(
      competitionRepositoryRoot,
      "agentic-vault-embed-budget",
      { seatCount: 4, backgroundId: defaultCompetitionBackgroundId, brief: "Embedding budget accounting test", outcome },
      fixtureDesignWithComm,
      fixtureAudit,
      draft,
    );
    const versionDigest = await compileAndInstall(
      db,
      operatorId,
      parsePortablePackage(bytes),
      await storePayload<Buffer>(bytes, "binary"),
    );
    await db.update(schema.competitionVersions).set({
      status: "qualified",
      qualification: await storePayload(Buffer.from("{}"), "json-gzip"),
    }).where(eq(schema.competitionVersions.digest, versionDigest));
    const commission = authoredCommission({ outcome, consequence: { kind: "record_result" } }, fixtureDesignWithComm);

    const roster = ["p1", "p2", "p3", "p4"];
    const seatRoutes = resolveProviderManifest([{ catalogId: DEFAULT_MODEL_CATALOG_ID }]);
    const seats = roster.map((id, idx) => ({
      id,
      model: seatRoutes[0]!.catalogId,
      providerRoute: seatRoutes[0]!,
      providerRoutes: seatRoutes,
      name: ["Aster", "Briar", "Cinder", "Dusk"][idx]!,
      agentProfileId: null,
      ownerId: operatorId,
      avatarUrl: null,
      fullBodyReferenceUrl: null,
      headPosition: null,
      portraitCrop: null,
      character: {
        name: ["Aster", "Briar", "Cinder", "Dusk"][idx]!,
        personality: "Analyst",
        backstory: "House veteran",
        performanceInstructions: null,
        gender: null,
      },
    }));

    const artifact = await restoreCompetitionPackage(db, versionDigest, "play");
    try {
      const gameId = await createPackageMatch(db, operatorId, randomUUID(), artifact, {
        sdk: 3,
        purpose: "play",
        seats,
        maxProviderCostUsd: 0.09,
        initialize: { roster, seed: "embed-budget-seed", commission, config: { tokenValue: 2 } },
      });
      const { input } = await loadPackageAdmission(db, gameId);
      const deadline = Date.now() + 60_000;
      const [gameRow] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
      await db.update(schema.games).set({
        status: "in_progress",
        config: JSON.stringify({ ...JSON.parse(gameRow!.config), executionDeadlineMs: deadline }),
      }).where(eq(schema.games.id, gameId));
      await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId));
      const epoch = await claimPuzzler(db, gameId, {});
      const run = { db, gameId, epoch, input, artifact, deadline, signal: new AbortController().signal };
      await initializePackageMatch(run);

      // Turn 1: p1 speaks in lobby so the memory corpus is non-empty.
      const plan1 = (await preparePackageDecision(run))!;
      const speechRuntime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async () => ({
        transport: "openai.responses",
        text: JSON.stringify({
          decision: { kind: "speech", addressedPlayerId: "p2", replyTo: null, text: "Guard the northern vault key." },
          thinking: "Establish a memorable public statement for search_memory.",
        }),
        toolCalls: [],
        nativeResponse: { id: "resp_embed_speech_1", output: [] },
        accounting: { usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, totalTokens: 70 } },
      }));
      const res1 = await executePackageProviderDecision(run, plan1, { runtimes: [speechRuntime], traceStorage });
      await submitPackageDecision(run, plan1, res1.decision, res1.thinking);

      // Mock Gemini embedding client recording every embedContent call.
      const embedCalls: Array<{ taskType: string; contents: string[] }> = [];
      const unitVector = Array.from({ length: MEMORY_EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
      const fakeEmbeddingClient = {
        models: {
          embedContent: async (args: {
            model: string;
            contents: string[];
            config?: { taskType?: string };
          }) => {
            embedCalls.push({
              taskType: args.config?.taskType ?? "unknown",
              contents: [...args.contents],
            });
            return {
              embeddings: args.contents.map(() => ({
                values: unitVector,
                statistics: { tokenCount: 100_000 },
              })),
            };
          },
        },
      } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

      // Turn 2: p2 calls search_memory (should dispatch 1 document batch + 1 query call and write spend entries).
      const plan2 = (await preparePackageDecision(run))!;
      let p2Round = 0;
      const p2Runtime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async () => {
        p2Round++;
        if (p2Round === 1) {
          return {
            transport: "openai.responses",
            text: "",
            toolCalls: [{ id: "tc_mem_1", name: "search_memory", arguments: JSON.stringify({ query: "northern vault", speaker: null, mentions: null, scope: "all" }) }],
            nativeResponse: { id: "resp_embed_p2_r1", output: [] },
            accounting: { usage: { promptTokens: 60, completionTokens: 20, cachedTokens: 0, totalTokens: 80 } },
          };
        }
        return {
          transport: "openai.responses",
          text: JSON.stringify({
            decision: { kind: "pass" },
            thinking: "Checked vault statement via search_memory.",
          }),
          toolCalls: [],
          nativeResponse: { id: "resp_embed_p2_r2", output: [] },
          accounting: { usage: { promptTokens: 80, completionTokens: 20, cachedTokens: 0, totalTokens: 100 } },
        };
      });
      const res2 = await executePackageProviderDecision(run, plan2, {
        runtimes: [p2Runtime],
        embeddingClient: fakeEmbeddingClient,
        traceStorage,
      });
      await submitPackageDecision(run, plan2, res2.decision, res2.thinking);

      expect(embedCalls.map(c => c.taskType)).toEqual(["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"]);

      const spendEntriesAfterP2 = await db
        .select()
        .from(schema.gameProviderSpendEntries)
        .where(
          and(
            eq(schema.gameProviderSpendEntries.gameId, gameId),
            eq(schema.gameProviderSpendEntries.catalogId, MEMORY_EMBEDDING_CATALOG_ID),
          ),
        );
      expect(spendEntriesAfterP2).toHaveLength(2);
      expect(spendEntriesAfterP2.map(entry => entry.action).sort()).toEqual([
        "memory-embedding-document",
        "memory-embedding-query",
      ]);
      for (const entry of spendEntriesAfterP2) {
        expect(entry.actualCostMicrousd ?? entry.estimatedCostMicrousd ?? 0).toBeGreaterThan(0);
      }

      const [rollupAfterP2] = await db
        .select()
        .from(schema.gameCostRollups)
        .where(
          and(
            eq(schema.gameCostRollups.gameId, gameId),
            eq(schema.gameCostRollups.rollupScope, "game"),
          ),
        );
      const totalEmbeddingMicrousd = spendEntriesAfterP2.reduce(
        (sum, entry) => sum + (entry.actualCostMicrousd ?? entry.estimatedCostMicrousd ?? 0),
        0,
      );
      expect((rollupAfterP2?.actualCostMicrousd ?? 0) + (rollupAfterP2?.estimatedCostMicrousd ?? 0)).toBeGreaterThanOrEqual(
        totalEmbeddingMicrousd,
      );

      // Turn 3: p3 calls search_memory on the SAME unchanged public corpus -> document embedding MUST be reused
      // from cache (only 1 RETRIEVAL_QUERY call, ZERO duplicate RETRIEVAL_DOCUMENT call!).
      const plan3 = (await preparePackageDecision(run))!;
      let p3Round = 0;
      const p3Runtime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async () => {
        p3Round++;
        if (p3Round === 1) {
          return {
            transport: "openai.responses",
            text: "",
            toolCalls: [{ id: "tc_mem_2", name: "search_memory", arguments: JSON.stringify({ query: "vault key", speaker: null, mentions: null, scope: "all" }) }],
            nativeResponse: { id: "resp_embed_p3_r1", output: [] },
            accounting: { usage: { promptTokens: 60, completionTokens: 20, cachedTokens: 0, totalTokens: 80 } },
          };
        }
        return {
          transport: "openai.responses",
          text: JSON.stringify({
            decision: { kind: "pass" },
            thinking: "Verified cached document embedding search.",
          }),
          toolCalls: [],
          nativeResponse: { id: "resp_embed_p3_r2", output: [] },
          accounting: { usage: { promptTokens: 80, completionTokens: 20, cachedTokens: 0, totalTokens: 100 } },
        };
      });
      const res3 = await executePackageProviderDecision(run, plan3, {
        runtimes: [p3Runtime],
        embeddingClient: fakeEmbeddingClient,
        traceStorage,
      });
      await submitPackageDecision(run, plan3, res3.decision, res3.thinking);
      expect(embedCalls.map(c => c.taskType)).toEqual([
        "RETRIEVAL_DOCUMENT",
        "RETRIEVAL_QUERY",
        "RETRIEVAL_QUERY",
      ]);

      // Turn 4: after 3 embedding calls (~$0.08) + small LLM turns (~$0.001), recorded spend is below
      // the frozen $0.09 soft budget. Clearing the cache lets Turn 4's admitted RETRIEVAL_DOCUMENT
      // call (+$0.04 -> ~$0.121) cross $0.09, blocking the subsequent RETRIEVAL_QUERY call BEFORE
      // dispatch and stopping the intra-turn continuation with PuzzlerBudgetError.
      clearPuzzlerMemoryEmbeddingCache();
      const plan4 = (await preparePackageDecision(run))!;
      const embedCallsBeforeP4 = embedCalls.length;
      let p4Rounds = 0;
      const p4Runtime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async () => {
        p4Rounds++;
        return {
          transport: "openai.responses",
          text: "",
          toolCalls: [{ id: "tc_mem_budget", name: "search_memory", arguments: JSON.stringify({ query: "vault", speaker: null, mentions: null, scope: "all" }) }],
          nativeResponse: { id: "resp_embed_p4_r1", output: [] },
          accounting: { usage: { promptTokens: 60, completionTokens: 20, cachedTokens: 0, totalTokens: 80 } },
        };
      });
      await expect(
        executePackageProviderDecision(run, plan4, {
          runtimes: [p4Runtime],
          embeddingClient: fakeEmbeddingClient,
          traceStorage,
        }),
      ).rejects.toThrow(PuzzlerBudgetError);
      // Only 1 LLM round ran (continuation blocked by onReserveContinuation), and only the single admitted
      // RETRIEVAL_DOCUMENT call ran (the subsequent RETRIEVAL_QUERY call was blocked before dispatch!).
      expect(p4Rounds).toBe(1);
      expect(embedCalls.slice(embedCallsBeforeP4).map(c => c.taskType)).toEqual(["RETRIEVAL_DOCUMENT"]);

      // F-001 regression: if the FIRST tool-calling LLM response alone crosses maxProviderCostUsd,
      // checkpointed in-flight spend blocks BOTH document and query embeddings (0 embed calls) AND
      // continuation before dispatch, while onTerminal settles the LLM spend exactly once.
      clearPuzzlerMemoryEmbeddingCache();
      const gameId2 = await createPackageMatch(db, operatorId, randomUUID(), artifact, {
        sdk: 3,
        purpose: "play",
        seats,
        maxProviderCostUsd: 0.0005,
        initialize: { roster, seed: "embed-checkpoint-seed", commission, config: { tokenValue: 2 } },
      });
      const { input: input2 } = await loadPackageAdmission(db, gameId2);
      const [gameRow2] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId2));
      await db.update(schema.games).set({
        status: "in_progress",
        config: JSON.stringify({ ...JSON.parse(gameRow2!.config), executionDeadlineMs: deadline }),
      }).where(eq(schema.games.id, gameId2));
      await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId2));
      const epoch2 = await claimPuzzler(db, gameId2, {});
      const run2 = { db, gameId: gameId2, epoch: epoch2, input: input2, artifact, deadline, signal: new AbortController().signal };
      await initializePackageMatch(run2);
      const planCheckpoint = (await preparePackageDecision(run2))!;
      const embedCallsBeforeCheckpoint = embedCalls.length;
      let checkpointRounds = 0;
      const expensiveFirstRoundRuntime = makeMockRuntime(DEFAULT_MODEL_CATALOG_ID, async () => {
        checkpointRounds++;
        return {
          transport: "openai.responses",
          text: "",
          toolCalls: [{ id: "tc_mem_over", name: "search_memory", arguments: JSON.stringify({ query: "vault", speaker: null, mentions: null, scope: "all" }) }],
          nativeResponse: { id: "resp_expensive_r1", output: [] },
          // Explicit actualCostMicrousd of 1_000 ($0.001 > $0.0005 maxProviderCostUsd) on round 1 alone!
          accounting: {
            usage: { promptTokens: 500, completionTokens: 200, cachedTokens: 0, totalTokens: 700 },
            actualCostMicrousd: 1_000,
          },
        };
      });
      await expect(
        executePackageProviderDecision(run2, planCheckpoint, {
          runtimes: [expensiveFirstRoundRuntime],
          embeddingClient: fakeEmbeddingClient,
          traceStorage,
        }),
      ).rejects.toThrow(PuzzlerBudgetError);
      expect(checkpointRounds).toBe(1);
      expect(embedCalls.slice(embedCallsBeforeCheckpoint)).toHaveLength(0);
      const llmSpendEntries = await db
        .select()
        .from(schema.gameProviderSpendEntries)
        .where(eq(schema.gameProviderSpendEntries.gameId, gameId2));
      expect(llmSpendEntries).toHaveLength(1);
      expect(llmSpendEntries[0]?.actualCostMicrousd).toBe(1_000);
    } finally {
      clearPuzzlerMemoryEmbeddingCache();
      await artifact.dispose();
    }
  }, 60_000);
});
