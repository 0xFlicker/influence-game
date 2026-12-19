import { and, asc, eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { readJson, type StoredPayload } from "../payload-storage";
import { assertConcreteSchema, canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { packageDigest } from "@influence/engine/competitions/package-integrity";
import type { BuiltCompetitionPackage, CompetitionManifest, ScenePresentationManifest, CompetitionGameConfiguration } from "@influence/engine/competitions/manifest";
import type { PackageAudience, PackageCommand, PackageContextInput, PackageInput, PackageLookupResult, PackageNext, PackageObservation, PackageTool, PackageTransition } from "@influence/engine/competitions/package-contract";
import { acceptContribution, assertCommunicationPhaseMatchesPolicy, assertDirectorState, CommunicationError, communicationOpportunityContract, createDirector, nextOpportunity, observeCommunication, pendingCommunicationWindow, type CommunicationDecision, type CommunicationDirectorState, type CommunicationPhase, type ContributionSubmission } from "@influence/engine/competitions/communication";
import type { CompetitionContext } from "@influence/engine/competitions/context";
import { CompetitionRuntimeError, type Operation } from "@influence/engine/competitions/protocol";
import { resultFromRanking, validateCommission, type CompetitionResult, type HouseCommission } from "@influence/engine/competitions/result";
import { runCompetitionOperation } from "../competitions/sandbox";
import { captureDecision, commit, fence, openDirectorWindow, persistNewPuzzlerMatch, PuzzlerError, puzzlerGenesis, verifiedJson, type PuzzlerSeat } from "./journal";
import { freezePackageBoardImage } from "./board-image";
import { puzzlerCharacterContext, type PuzzlerCharacter } from "./character";

type DB = Pick<DrizzleDB, "select">;
export type SceneManifest = CompetitionManifest & { game: CompetitionGameConfiguration; presentation: ScenePresentationManifest };
export type PuzzlerReasoningEffort = "low" | "medium" | "high";
export interface PackageMatchInput {
  sdk: 3;
  purpose: "play" | "qualification";
  initialize: PackageInput;
  seats: PuzzlerSeat[];
  maxProviderCostUsd?: number;
  reasoningEffort?: PuzzlerReasoningEffort;
  fallbackModel?: string;
  checkDigest?: string;
}
/** One installed artifact per owner lease. Every call still runs in a new sandbox. */
export interface PackageRun {
  db: DrizzleDB;
  gameId: string;
  epoch: string;
  input: PackageMatchInput;
  artifact: BuiltCompetitionPackage;
  signal: AbortSignal;
  deadline: number;
}
export interface PackageCheckpoint {
  rule: { packageState: unknown; commission: HouseCommission; roster: string[]; revision: number };
  director: CommunicationDirectorState;
  phase: CommunicationPhase | null;
  startedPhases: { phaseId: string; policyId: string }[];
}
export interface PackageResult { orderedPlayerIds: string[]; outcome: CompetitionResult }
export type PackageRootEvent =
  | { kind: "initialized" | "domain"; events: unknown[]; completedPhaseId?: string }
  | { kind: "communication"; operation: "phase"; phase: CommunicationPhase }
  | { kind: "communication"; operation: "open"; policy: CommunicationPhase["windows"][number]["window"]; allocation: CommunicationPhase["windows"][number]["allocation"] }
  | { kind: "communication"; operation: "contribute"; input: ContributionSubmission }
  | { kind: "result"; result: PackageResult; commission: HouseCommission };

export interface PackageDecisionPlan {
  sdk: 3; slot: string; kind: "speech" | "action"; actorId: string; opportunityId: string;
  schema: object; actionSchema: object; tools: PackageTool[]; queryCount: number; context: CompetitionContext;
  input: PackageContextInput; boardImage?: StoredPayload<Buffer>;
  character?: PuzzlerCharacter;
}
interface LookupDecision { kind: "lookup"; toolId: string; input: unknown }
export interface PackageReadReceipt { inputHash: string; candidate: LookupDecision; result: unknown; previewImage?: StoredPayload<Buffer> }
const maxReads = 2;

export function sceneManifest(manifest: CompetitionManifest): SceneManifest {
  if (manifest.sdkVersion !== "3") throw new PuzzlerError("Puzzler version retired", 404);
  if (!manifest.game || manifest.presentation?.version !== 3) throw new Error("Invalid Puzzler scene manifest");
  return { ...manifest, game: manifest.game, presentation: manifest.presentation };
}

export async function readMatchSceneManifest(db: DB, gameId: string): Promise<SceneManifest> {
  const [record] = await db.select({ digest: schema.competitionVersions.digest, manifest: schema.competitionVersions.manifest }).from(schema.puzzlerMatches)
    .innerJoin(schema.competitionVersions, eq(schema.competitionVersions.digest, schema.puzzlerMatches.versionDigest)).where(eq(schema.puzzlerMatches.gameId, gameId));
  if (!record) throw new PuzzlerError("Puzzler match not found", 404);
  const manifest = sceneManifest(await readJson(record.manifest) as CompetitionManifest);
  if (packageDigest(manifest) !== record.digest) throw new Error("Puzzler manifest identity mismatch");
  return manifest;
}

export async function callPackage<T>(artifact: BuiltCompetitionPackage, operation: Operation, body: unknown): Promise<T> {
  const { output } = await runCompetitionOperation({ package: artifact, operation, body });
  if (operation !== "present") {
    if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error(`Invalid ${operation} package response envelope`);
    const fields = output as Record<string, unknown>;
    const allowed = operation === "initialize" || operation === "propose" ? ["state", "events"]
      : operation === "replay" ? ["state"] : operation === "observe" ? ["observation", "visibleEvents", "board"]
        : operation === "result" ? ["orderedPlayerIds"] : operation === "compose_context" ? ["kind", "value"]
          : fields.kind === "decision" ? ["kind", "actorId", "opportunityId", "actionSchema", "instructions", "tools"]
            : fields.kind === "communication" ? ["kind", "phaseId", "policyId", "windows"]
              : fields.kind === "automatic" ? ["kind", "trigger"] : ["kind"];
    if (Object.keys(fields).some(key => !allowed.includes(key))) throw new Error(`Unexpected field in ${operation} package response`);
    if ((operation === "initialize" || operation === "propose") && (!Object.hasOwn(fields, "state") || !Array.isArray(fields.events) || fields.events.length === 0)) throw new Error("Package transitions must supply state and accepted events");
    if (operation === "replay" && !Object.hasOwn(fields, "state") || operation === "observe" && !Object.hasOwn(fields, "observation")
      || operation === "compose_context" && !Object.hasOwn(fields, "value")) throw new Error(`Incomplete ${operation} package response`);
  } else if (!Array.isArray(output)) throw new Error("A package must present an ordered list of scenes");
  return output as T;
}

export async function loadPackageAdmission(db: DB, gameId: string, frozen?: PackageMatchInput) {
  const [row] = await db.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId));
  if (!row) throw new PuzzlerError("Puzzler match not found", 404);
  const input = frozen ?? await readJson(row.input) as PackageMatchInput;
  if (input.sdk !== 3) throw new PuzzlerError("Puzzler version retired", 404);
  if (canonicalDigest({ versionDigest: row.versionDigest, input }) !== row.requestHash
    || canonicalDigest(input.initialize.commission) !== row.commissionHash) throw new Error("Frozen Puzzler input identity mismatch");
  if (row.head === 0 && (row.status === "completed" || row.headHash !== puzzlerGenesis || canonicalDigest(row.checkpoint) !== canonicalDigest(row.input))) {
    throw new Error("Invalid Puzzler admission checkpoint");
  }
  return { row, input };
}

export async function loadPackageMatch(db: DB, gameId: string, frozen?: PackageMatchInput) {
  const { row, input } = await loadPackageAdmission(db, gameId, frozen);
  if (row.head === 0) throw new PuzzlerError("The worker has not initialized this match yet");
  const [head] = await db.select().from(schema.puzzlerEvents).where(and(eq(schema.puzzlerEvents.gameId, gameId), eq(schema.puzzlerEvents.sequence, row.head)));
  if (!head || head.eventHash !== row.headHash || canonicalDigest(head.checkpoint) !== canonicalDigest(row.checkpoint)) throw new Error("Puzzler checkpoint is not bound to the accepted head");
  const { checkpoint } = await readPackageEvent(head);
  if (canonicalDigest(checkpoint.rule.commission) !== row.commissionHash
    || canonicalDigest(checkpoint.rule.roster) !== canonicalDigest(input.initialize.roster)) throw new Error("Frozen Puzzler input identity mismatch");
  assertDirectorState(checkpoint.director);
  return { row, input, checkpoint };
}

export async function readPackageEvent(event: typeof schema.puzzlerEvents.$inferSelect) {
  const [body, checkpoint] = await Promise.all([readJson(event.body) as Promise<PackageRootEvent>, readJson(event.checkpoint) as Promise<PackageCheckpoint>]);
  if (event.kind !== body.kind || event.eventHash !== canonicalDigest({ sequence: event.sequence, priorHash: event.priorHash, body, checkpointHash: canonicalDigest(checkpoint) })) throw new Error("Puzzler accepted event integrity failure");
  return { body, checkpoint };
}

function validatePackageSetup(manifest: CompetitionManifest, input: PackageMatchInput) {
  const { game } = sceneManifest(manifest);
  const { roster, commission, config } = input.initialize;
  validateCommission(commission, roster);
  if (roster.length !== game.seatCount || canonicalDigest(input.seats.map(seat => seat.id)) !== canonicalDigest(roster)
    || commission.criteriaId !== game.criteriaId || commission.tiePolicyId !== game.tiePolicyId
    || canonicalDigest(config) !== canonicalDigest(game.config)) throw new PuzzlerError("Match inputs differ from the frozen competition", 400);
}

/** Gateway admission needs only the pinned manifest. No executable files or VM. */
export async function createPackageMatch(db: DrizzleDB, ownerId: string, requestId: string,
  artifact: Pick<BuiltCompetitionPackage, "packageDigest" | "manifest">, input: PackageMatchInput) {
  if (packageDigest(artifact.manifest) !== artifact.packageDigest) throw new Error("Stored competition manifest identity mismatch");
  validatePackageSetup(artifact.manifest, input);
  return persistNewPuzzlerMatch(db, ownerId, requestId, artifact.packageDigest, input);
}

/** No contestant can act before the first worker has replay-checked setup and
 * committed it under the same ownership fence as every later transition. */
export async function initializePackageMatch(run: PackageRun) {
  const { db, gameId, input, epoch, artifact, signal } = run;
  signal.throwIfAborted();
  const match = await db.transaction(tx => fence(tx, gameId, epoch, 0));
  if (match.versionDigest !== artifact.packageDigest || canonicalDigest({ versionDigest: match.versionDigest, input }) !== match.requestHash) {
    throw new Error("Game initialization input changed");
  }
  validatePackageSetup(artifact.manifest, input);
  const { roster, commission } = input.initialize;
  const proposed = await callPackage<PackageTransition>(artifact, "initialize", input.initialize);
  const replay = await callPackage<{ state: unknown }>(artifact, "replay", { events: proposed.events });
  if (canonicalDigest(replay.state) !== canonicalDigest(proposed.state)) throw new Error("Package initialization does not replay");
  signal.throwIfAborted();
  await commit(db, gameId, epoch, 0, {
    rule: { packageState: proposed.state, commission, roster, revision: 1 }, director: createDirector(roster), phase: null, startedPhases: [],
  }, { kind: "initialized", events: proposed.events }, undefined, frozen => {
    if (canonicalDigest(frozen) !== canonicalDigest(input)) throw new Error("Game initialization input changed");
  });
}

type WireNext = Exclude<PackageNext, { kind: "decision" }> | { kind: "decision"; actorId: string; opportunityId: string; actionSchema: string; instructions: string; tools?: { id: string; label: string; inputSchema: string }[] };
function parseSchema(text: string): object {
  const value = JSON.parse(text) as object;
  assertConcreteSchema(value);
  if (hasSchemaReference(value)) throw new Error("Dynamic decision and tool schemas must use inline definitions");
  return value;
}
function hasSchemaReference(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.hasOwn(value, "$ref") || Object.values(value).some(hasSchemaReference);
}
function lookupSchema(action: object, tools: PackageTool[], queryCount: number): object {
  return !tools.length || queryCount >= maxReads ? action : { anyOf: [action, ...tools.map(tool => objectSchema({
    kind: { const: "lookup" }, toolId: { const: tool.id }, input: tool.inputSchema,
  }))] };
}
export function packagePlanAtReadCount(plan: PackageDecisionPlan, queryCount: number): PackageDecisionPlan {
  return { ...plan, queryCount, schema: lookupSchema(plan.actionSchema, plan.tools, queryCount) };
}

export interface PreparedPackageStep {
  readonly plan: PackageDecisionPlan;
  readonly baseHead: number;
}

export async function preparePackageStep(run: PackageRun): Promise<PreparedPackageStep | null> {
  const { db, gameId, epoch, artifact } = run;
  let loaded = await loadPackageMatch(db, gameId, run.input);
  if (loaded.row.status === "completed") return null;
  const manifest = sceneManifest(artifact.manifest);
  for (let transitions = 0; transitions < 128; transitions++) {
    run.signal.throwIfAborted();
    if (transitions) loaded = await loadPackageMatch(db, gameId, run.input);
    const { row, input, checkpoint } = loaded;
    const state = checkpoint.rule.packageState;
    const apply = async (command: PackageCommand, completedPhaseId?: string) => {
      const proposed = await callPackage<PackageTransition>(artifact, "propose", { state, command });
      if (canonicalDigest(proposed.state) === canonicalDigest(state)) throw new Error("Package automatic transition did not advance");
      await commit(db, gameId, epoch, row.head, { ...checkpoint, phase: null, rule: { ...checkpoint.rule, packageState: proposed.state, revision: checkpoint.rule.revision + 1 } },
        { kind: "domain", events: proposed.events, ...(completedPhaseId && { completedPhaseId }) });
    };
    let actorId: string, opportunityId: string, role: "speech" | "action", instructions: string, actionSchema: object;
    const tools: PackageTool[] = [];
    if (checkpoint.phase) {
      const phase = checkpoint.phase;
      const pending = pendingCommunicationWindow(checkpoint.director, phase);
      if (!pending) { await apply({ kind: "communication_completed", phaseId: phase.phaseId }, phase.phaseId); continue; }
      if (!checkpoint.director.windows.some(saved => saved.policy.id === pending.window.id)) {
        const director = openDirectorWindow(checkpoint.director, pending.window, pending.allocation);
        await commit(db, gameId, epoch, row.head, { ...checkpoint, director }, { kind: "communication", operation: "open", policy: pending.window, allocation: pending.allocation });
        continue;
      }
      const opportunity = nextOpportunity(checkpoint.director, pending.window.id);
      if (!opportunity) throw new Error("An open communication window has no next opportunity");
      const contract = communicationOpportunityContract(checkpoint.director, opportunity);
      actionSchema = contract.schema;
      ({ actorId, id: opportunityId } = opportunity);
      role = "speech";
      instructions = `${pending.purpose ?? "Speak briefly or pass."} Participants: ${contract.addressedPlayerIds.join(", ")}. Reply choices: ${contract.replyIds.join(", ") || "none"}.`;
    } else {
      const next = await callPackage<WireNext>(artifact, "next", { state });
      if (next.kind === "terminal") {
        // A playtest proves that the entire game replays before it can count for release.
        if (input.purpose === "qualification") await verifyPackageHistory(run);
        const { orderedPlayerIds } = await callPackage<{ orderedPlayerIds: string[] }>(artifact, "result", { state });
        const outcome = resultFromRanking(input.initialize.roster, orderedPlayerIds, input.initialize.commission.outcome);
        await commit(db, gameId, epoch, row.head, checkpoint, { kind: "result", result: { orderedPlayerIds, outcome }, commission: input.initialize.commission });
        return null;
      }
      if (next.kind === "automatic") { await apply(next); continue; }
      if (next.kind === "communication") {
        const policy = manifest.game.communication.find(item => item.id === next.policyId);
        if (!policy || checkpoint.startedPhases.some(item => item.phaseId === next.phaseId)
          || checkpoint.startedPhases.filter(item => item.policyId === policy.id).length >= policy.maxOccurrences
          || next.windows.some(planned => checkpoint.director.windows.some(saved => saved.policy.id === planned.window.id))) throw new Error("Undeclared or repeated communication phase");
        assertCommunicationPhaseMatchesPolicy(next, policy, input.initialize.roster);
        const phase: CommunicationPhase = next;
        await commit(db, gameId, epoch, row.head, { ...checkpoint, phase, startedPhases: [...checkpoint.startedPhases, { phaseId: next.phaseId, policyId: next.policyId }] },
          { kind: "communication", operation: "phase", phase });
        continue;
      }
      ({ actorId, opportunityId, instructions } = next);
      if (!input.initialize.roster.includes(actorId)) throw new Error("Package selected an unknown actor");
      role = "action";
      actionSchema = parseSchema(next.actionSchema);
      for (const tool of next.tools ?? []) tools.push({ ...tool, inputSchema: parseSchema(tool.inputSchema) });
      if (new Set(tools.map(tool => tool.id)).size !== tools.length) throw new Error("Duplicate package tool ID");
      if (tools.length) instructions += ` You may make up to ${maxReads} read-only checks before committing an action. Available tools: ${tools.map(tool => `${tool.label} (${tool.id})`).join(", ")}.`;
    }
    const slot = `${row.head}:${opportunityId}`;
    const [saved] = await db.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, slot)));
    if (saved) {
      const plan = await readJson(saved.plan) as PackageDecisionPlan;
      if (canonicalDigest(plan) !== saved.inputHash) throw new Error("Stored decision plan lost its binding");
      return { plan, baseHead: saved.baseHead };
    }
    const audience = { kind: "seat" as const, playerId: actorId };
    const observed = await callPackage<PackageObservation>(artifact, "observe", { state, audience, events: [] });
    const contextInput: PackageContextInput = { actorId, observation: observed.observation, opportunity: { id: "turn", kind: role, instructions },
      dialogue: observeCommunication(checkpoint.director, audience).map(item => ({ id: item.id, actorId: item.speakerId, text: item.text })) };
    const authored = await callPackage<{ kind: "context"; value: CompetitionContext }>(artifact, "compose_context", { kind: "context", ...contextInput });
    if (authored.kind !== "context") throw new Error("Package context operation returned a different variant");
    const boardImage = role === "action" && observed.board && await freezePackageBoardImage(observed.board, input.initialize.roster);
    const { context, character } = puzzlerCharacterContext(authored.value, actorId, input.seats, input.initialize.commission);
    const plan: PackageDecisionPlan = { sdk: 3, slot, actorId, opportunityId, kind: role, input: contextInput, context,
      tools, actionSchema, schema: lookupSchema(actionSchema, tools, 0), queryCount: 0, ...(boardImage && { boardImage }), ...(character && { character }) };
    const inputHash = canonicalDigest(plan);
    const stored = await verifiedJson(plan);
    const accepted = await db.transaction(async tx => {
      await fence(tx, gameId, epoch, row.head);
      await tx.insert(schema.puzzlerTurns).values({ gameId, slot, baseHead: row.head, inputHash, plan: stored, status: "prepared" }).onConflictDoNothing();
      const [turn] = await tx.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, slot)));
      if (turn?.inputHash !== inputHash) throw new Error("A prepared turn changed before dispatch");
      return { plan, baseHead: turn.baseHead };
    });
    return accepted;
  }
  throw new Error("Package advanced too many automatic steps without a decision");
}

export async function preparePackageDecision(run: PackageRun): Promise<PackageDecisionPlan | null> {
  const step = await preparePackageStep(run);
  return step ? step.plan : null;
}

export function isPackageLookup(value: unknown): value is LookupDecision {
  return !!value && typeof value === "object" && "kind" in value && value.kind === "lookup";
}

async function evaluatePackageDecision(artifact: BuiltCompetitionPackage, checkpoint: PackageCheckpoint, plan: PackageDecisionPlan, candidate: unknown) {
  validateValue(plan.schema, candidate, "Puzzler decision");
  if (isPackageLookup(candidate)) {
    const tool = plan.tools.find(item => item.id === candidate.toolId);
    if (!tool || plan.queryCount >= maxReads) throw new CompetitionRuntimeError("invalid_query", "Choose an available tool");
    const answer = await callPackage<{ kind: "lookup"; value: PackageLookupResult }>(artifact, "compose_context", {
      kind: "lookup", observation: plan.input.observation, actorId: plan.actorId, toolId: tool.id, input: candidate.input,
    });
    if (answer.kind !== "lookup") throw new Error("Package lookup operation returned a different variant");
    return { kind: "lookup" as const, answer: answer.value };
  }
  if (plan.kind === "speech") {
    const submission: ContributionSubmission = { actorId: plan.actorId, opportunityId: plan.opportunityId, submissionId: plan.slot,
      decision: candidate as CommunicationDecision };
    try { return { kind: "speech" as const, submission, director: acceptContribution(checkpoint.director, submission) }; }
    catch (error) {
      if (error instanceof CommunicationError && error.code === "invalid_action") throw new CompetitionRuntimeError("invalid_action", error.message);
      throw error;
    }
  }
  const command: PackageCommand = { kind: "action", actorId: plan.actorId, opportunityId: plan.opportunityId, action: candidate };
  const proposal = await callPackage<PackageTransition>(artifact, "propose", { state: checkpoint.rule.packageState, command });
  return { kind: "action" as const, proposal };
}

export async function validatePackageDecision(run: PackageRun, plan: PackageDecisionPlan, candidate: unknown) {
  const { db, gameId, epoch, artifact } = run;
  const { row, checkpoint } = await loadPackageMatch(db, gameId, run.input);
  const [turn] = await db.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, plan.slot)));
  if (!turn || turn.baseHead !== row.head || turn.inputHash !== canonicalDigest(plan)) throw new PuzzlerError("Frozen decision identity changed");
  await db.transaction(async tx => { await fence(tx, gameId, epoch, row.head); });
  await evaluatePackageDecision(artifact, checkpoint, plan, candidate);
}

export async function submitPackageDecision(run: PackageRun, original: PackageDecisionPlan, candidate: unknown, thinking?: string) {
  const { db, gameId, epoch, artifact } = run;
  const { row, input, checkpoint } = await loadPackageMatch(db, gameId, run.input);
  const slot = original.slot, inputHash = canonicalDigest(original);
  const [turn] = await db.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, slot)));
  if (!turn) throw new PuzzlerError("Decision is not prepared");
  if (turn.inputHash !== inputHash) {
    const [prior] = await db.select().from(schema.puzzlerQueries).where(and(eq(schema.puzzlerQueries.gameId, gameId), eq(schema.puzzlerQueries.slot, slot), eq(schema.puzzlerQueries.inputHash, inputHash)));
    if (prior && canonicalDigest((await readJson(prior.receipt) as PackageReadReceipt).candidate) === canonicalDigest(candidate)) return;
    throw new PuzzlerError("Submission does not match the frozen decision input");
  }
  const candidateHash = canonicalDigest(candidate);
  if (turn.status === "captured" || turn.status === "accepted") {
    const saved = turn.evidence && await readJson(turn.evidence) as { candidate: unknown; inputHash: string } | null;
    if (!saved || saved.inputHash !== inputHash || canonicalDigest(saved.candidate) !== candidateHash) throw new PuzzlerError("Decision retry changed the captured candidate");
    if (turn.status === "accepted") return;
  }
  if (turn.baseHead !== row.head) throw new PuzzlerError("Frozen decision identity changed");
  const accepted = await evaluatePackageDecision(artifact, checkpoint, original, candidate);
  if (accepted.kind === "lookup") {
    if (!isPackageLookup(candidate)) throw new Error("Lookup decision variant changed");
    const previewImage = accepted.answer.board && await freezePackageBoardImage(accepted.answer.board, input.initialize.roster);
    const receipt = await verifiedJson<PackageReadReceipt>({ inputHash, candidate, result: accepted.answer.data, ...(previewImage && { previewImage }) });
    const queryCount = original.queryCount + 1;
    const nextPlan = packagePlanAtReadCount(original, queryCount);
    const plan = await verifiedJson(nextPlan);
    await db.transaction(async tx => {
      await fence(tx, gameId, epoch, row.head);
      const [locked] = await tx.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, slot))).for("update");
      if (locked?.inputHash !== inputHash || locked.status !== "prepared") throw new PuzzlerError("Query input changed");
      await tx.insert(schema.puzzlerQueries).values({ gameId, slot, ordinal: queryCount, inputHash, receipt });
      await tx.update(schema.puzzlerTurns).set({ plan, inputHash: canonicalDigest(nextPlan) }).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, slot)));
    });
    return;
  }
  const identity = { slot, inputHash, candidateHash };
  const trimmedThinking = typeof thinking === "string" && thinking.trim().length > 0 ? thinking.trim() : undefined;
  if (await captureDecision(db, gameId, epoch, row.head, identity, await verifiedJson({
    candidate,
    inputHash,
    ...(trimmedThinking && { thinking: trimmedThinking }),
  }))) return;
  if (accepted.kind === "speech") {
    await commit(db, gameId, epoch, row.head, { ...checkpoint, director: accepted.director }, { kind: "communication", operation: "contribute", input: accepted.submission }, identity);
  } else {
    await commit(db, gameId, epoch, row.head, { ...checkpoint, rule: { ...checkpoint.rule, packageState: accepted.proposal.state, revision: checkpoint.rule.revision + 1 } },
      { kind: "domain", events: accepted.proposal.events }, identity);
  }
}

export async function verifyPackageHistory(run: PackageRun) {
  const { db, gameId, artifact } = run;
  const { row, input, checkpoint } = await loadPackageMatch(db, gameId, run.input);
  const records = await db.select().from(schema.puzzlerEvents).where(eq(schema.puzzlerEvents.gameId, gameId)).orderBy(asc(schema.puzzlerEvents.sequence));
  const domain: unknown[] = [], startedPhases: PackageCheckpoint["startedPhases"] = [];
  let sequence = 0, hash: string = puzzlerGenesis, director = createDirector(input.initialize.roster), phase: CommunicationPhase | null = null;
  for (const record of records) {
    run.signal.throwIfAborted();
    const { body, checkpoint: saved } = await readPackageEvent(record);
    if (record.sequence !== ++sequence || record.priorHash !== hash) throw new Error("Package history is not contiguous");
    if ((sequence === 1) !== (body.kind === "initialized")) throw new Error("Package history does not start with a single initialization");
    hash = record.eventHash;
    if (body.kind === "initialized" || body.kind === "domain") {
      domain.push(...body.events);
      if (body.completedPhaseId) {
        if (!phase || body.completedPhaseId !== phase.phaseId || pendingCommunicationWindow(director, phase)) throw new Error("Communication completion does not match the accepted phase");
        phase = null;
      }
    }
    if (body.kind === "communication") {
      if (body.operation === "phase") {
        if (phase || startedPhases.some(prior => prior.phaseId === body.phase.phaseId)) throw new Error("Communication phase was repeated");
        phase = body.phase;
        startedPhases.push({ phaseId: phase.phaseId, policyId: phase.policyId });
      } else if (body.operation === "open") {
        const pending = phase && pendingCommunicationWindow(director, phase);
        if (!pending || canonicalDigest(pending.window) !== canonicalDigest(body.policy) || canonicalDigest(pending.allocation) !== canonicalDigest(body.allocation)) throw new Error("Communication opening differs from its phase plan");
        director = openDirectorWindow(director, body.policy, body.allocation);
      } else director = acceptContribution(director, body.input);
    }
    if (canonicalDigest({ director, phase, startedPhases }) !== canonicalDigest({ director: saved.director, phase: saved.phase, startedPhases: saved.startedPhases })) throw new Error("Communication replay diverged");
  }
  if (sequence !== row.head || hash !== row.headHash) throw new Error("Package history does not reach the accepted head");
  const replay = await callPackage<{ state: unknown }>(artifact, "replay", { events: domain });
  if (canonicalDigest(replay.state) !== canonicalDigest(checkpoint.rule.packageState)) throw new Error("Package rule replay diverged");
}

export function packageAudience(audience: { kind: string; playerId?: string }): PackageAudience {
  if (audience.kind === "seat" && audience.playerId) return { kind: "seat", playerId: audience.playerId };
  return { kind: audience.kind === "public" ? "shared" : "combined" };
}
