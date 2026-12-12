import { and, asc, desc, eq, gt, lte } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { readJson } from "../payload-storage";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import type { PackageObservation } from "@influence/engine/competitions/package-contract";
import { resultFromRanking } from "@influence/engine/competitions/result";
import { validateSceneMoment, type SceneMoment, type SceneRecipe, type SceneSpeech } from "@influence/engine/competitions/scene";
import { restoreCompetitionPackage } from "../competitions/package-storage";
import { callPackage, loadPackageMatch, packageAudience, readMatchSceneManifest, readPackageEvent, type PackageCheckpoint, type PackageRootEvent } from "./package-runtime";
import { puzzlerSourceAssets, resolveSceneBackground, type PuzzlerSourceAsset } from "./presentation-assets";
import { assertPresentationSuffix } from "./presentation-integrity";
import { PuzzlerError, puzzlerGenesis, verifiedJson, type PuzzlerSeat, type PuzzlerAudience } from "./journal";

type DB = Pick<DrizzleDB, "select">;
type Loaded = Awaited<ReturnType<typeof loadPackageMatch>>;
type CastMember = Pick<PuzzlerSeat, "id" | "name" | "avatarUrl" | "fullBodyReferenceUrl" | "portraitCrop" | "headPosition">;
export interface PuzzlerSceneSource {
  gameId: string; versionDigest: string; rendererDigest: string; sourceDigest: string; status: string;
  audience: PuzzlerAudience; seats: CastMember[]; moments: SceneMoment[]; assets: PuzzlerSourceAsset[];
}
const inFlight = new Map<string, Promise<PuzzlerSceneSource | undefined>>();

export async function verifySceneResultReceipt(db: DB, loaded: Loaded, event: typeof schema.puzzlerEvents.$inferSelect, body: Extract<PackageRootEvent, { kind: "result" }>) {
  const { row, input } = loaded;
  const [receipt] = await db.select().from(schema.puzzlerResults).where(eq(schema.puzzlerResults.gameId, row.gameId));
  const expected = resultFromRanking(input.initialize.roster, body.result.orderedPlayerIds, input.initialize.commission.outcome);
  if (row.status !== "completed" || event.sequence !== row.head || event.eventHash !== row.headHash || receipt?.sourceHead !== row.head
    || receipt.commissionHash !== row.commissionHash || canonicalDigest(receipt.body) !== canonicalDigest(event.body)
    || canonicalDigest(body.commission) !== row.commissionHash || canonicalDigest(expected) !== canonicalDigest(body.result.outcome)) throw new Error("Puzzler result is not bound to its accepted receipt");
  return body;
}

export async function readPuzzlerAcceptedResultReceipt(db: DB, gameId: string, qualification?: { versionDigest: string; requestId: string }) {
  const loaded = await loadPackageMatch(db, gameId);
  if (qualification && (loaded.input.purpose !== "qualification" || loaded.row.versionDigest !== qualification.versionDigest ||
    loaded.row.requestId !== qualification.requestId)) throw new Error("Qualification recording does not match the package and job");
  if (loaded.row.status !== "completed") throw new PuzzlerError("Results are not accepted yet");
  const [event] = await db.select().from(schema.puzzlerEvents).where(and(eq(schema.puzzlerEvents.gameId, gameId), eq(schema.puzzlerEvents.sequence, loaded.row.head)));
  if (!event) throw new Error("Accepted result event missing");
  const { body } = await readPackageEvent(event);
  if (body.kind !== "result") throw new Error("Accepted head lacks a result receipt");
  const result = await verifySceneResultReceipt(db, loaded, event, body);
  return { gameId, result: result.result, commission: result.commission };
}

/** The worker verifies a qualification replay before sealing the result receipt. */
export const readSceneAcceptedResult = readPuzzlerAcceptedResultReceipt;

export function acceptedSpeech(checkpoint: PackageCheckpoint, body: PackageRootEvent, audience: PuzzlerAudience, roster: readonly string[]): SceneSpeech | undefined {
  if (body.kind !== "communication" || body.operation !== "contribute" || body.input.decision.kind !== "speech") return;
  const speech = checkpoint.director.contributions.find(item => item.opportunityId === body.input.opportunityId);
  if (!speech) throw new Error("Accepted speech lacks a contribution");
  if (audience.kind === "seat" && !speech.audience.includes(audience.playerId) || audience.kind === "public" && !roster.every(seat => speech.audience.includes(seat))) return;
  const channel = checkpoint.director.windows.find(item => item.policy.id === speech.windowId)?.policy.channels.find(item => item.id === speech.channelId);
  if (!channel) throw new Error("Accepted speech lacks its channel");
  const earlier = checkpoint.director.contributions.slice(0, checkpoint.director.contributions.indexOf(speech));
  const previous = earlier.findLast(item => item.windowId === speech.windowId && item.channelId === speech.channelId);
  const reply = earlier.find(item => item.id === speech.replyToContributionId);
  return { speakerId: speech.actorId, previousSpeakerId: previous?.actorId ?? null, channelKind: channel.kind,
    participants: speech.audience, text: speech.text, addressedPlayerId: speech.addressedPlayerId,
    replyToPlayerId: reply?.actorId !== speech.actorId ? reply?.actorId ?? null : null };
}

/** Package presentation receives scoped facts. Accepted speech and results come from the journal. */
export async function projectSceneEvent(db: DrizzleDB, loaded: Loaded, artifact: BuiltCompetitionPackage,
  manifest: Awaited<ReturnType<typeof readMatchSceneManifest>>, audience: PuzzlerAudience,
  event: typeof schema.puzzlerEvents.$inferSelect) {
  const { body, checkpoint } = await readPackageEvent(event);
  const speech = acceptedSpeech(checkpoint, body, audience, loaded.input.initialize.roster);
  if (body.kind === "communication" && !speech) return [];
  const result = body.kind === "result" ? (await verifySceneResultReceipt(db, loaded, event, body)).result : undefined;
  const kind = result ? "results" : speech ? "conversation" : body.kind === "initialized" ? "rules" : "play";
  const observation = await callPackage<PackageObservation>(artifact, "observe", { state: checkpoint.rule.packageState,
    audience: packageAudience(audience), events: body.kind === "domain" ? body.events : [] });
  const request = { observation: observation.observation, kind, events: observation.visibleEvents ?? [] };
  const recipes = await callPackage<SceneRecipe[]>(artifact, "present", request);
  if (kind !== "play" && recipes.length !== 1) throw new Error(`Package ${kind} moment requires exactly one scene`);
  return recipes.map(recipe => {
    if (recipe.kind !== kind) throw new Error("Package scene does not match its accepted moment");
    const scene = recipe.kind === "conversation" && speech ? {
      ...recipe,
      ...(recipe.inventory && { inventory: { ...recipe.inventory, owners: recipe.inventory.owners.filter(owner => speech.participants.includes(owner.playerId)) } }),
      ...(recipe.playerLabels && { playerLabels: recipe.playerLabels.filter(({ playerId }) => speech.participants.includes(playerId)) }),
    } : recipe;
    const backgroundAssetId = resolveSceneBackground(manifest.presentation, scene.backgroundAssetId);
    return { scene: { ...scene, backgroundAssetId }, ...(speech && { speech }), ...(result && { result }) };
  });
}

/** Gateway calls complete one bounded page before returning 202. No work is left running after response. */
export function readPuzzlerScenePage(db: DrizzleDB, gameId: string, audience: PuzzlerAudience, at?: Loaded) {
  return readProjection(db, gameId, audience, true, at);
}

/** The game worker warms the complete projection. Any stored prefix survives interruption. */
export async function readPuzzlerSceneSource(db: DrizzleDB, gameId: string, audience: PuzzlerAudience, installed?: BuiltCompetitionPackage): Promise<PuzzlerSceneSource> {
  const source = await readProjection(db, gameId, audience, false, undefined, installed);
  if (!source) throw new Error("Incomplete worker projection");
  return source;
}

async function readProjection(db: DrizzleDB, gameId: string, audience: PuzzlerAudience, paged: boolean, at?: Loaded, installed?: BuiltCompetitionPackage) {
  const deadline = performance.now() + 5_000;
  const manifest = await readMatchSceneManifest(db, gameId);
  const initial = at ?? await loadPackageMatch(db, gameId);
  const key = canonicalDigest({ gameId, versionDigest: initial.row.versionDigest, head: initial.row.headHash, status: initial.row.status, audience, paged });
  const existing = inFlight.get(key);
  if (existing) return existing;
  const pending = (async () => {
    const loaded = initial;
    const { row, input } = loaded;
    const audienceKey = canonicalDigest(audience);
    const [cache] = await db.select().from(schema.puzzlerPresentationSources).where(and(eq(schema.puzzlerPresentationSources.gameId, gameId),
      eq(schema.puzzlerPresentationSources.audienceKey, audienceKey), eq(schema.puzzlerPresentationSources.versionDigest, row.versionDigest),
      lte(schema.puzzlerPresentationSources.sourceHead, row.head))).orderBy(desc(schema.puzzlerPresentationSources.sourceHead)).limit(1);
    const moments: SceneMoment[] = [];
    if (cache) {
      const [event] = await db.select().from(schema.puzzlerEvents).where(and(eq(schema.puzzlerEvents.gameId, gameId), eq(schema.puzzlerEvents.sequence, cache.sourceHead)));
      if (!event || event.eventHash !== cache.sourceHeadHash) throw new Error("Puzzler scene prefix is not bound to accepted history");
      const { body } = await readPackageEvent(event);
      if (body.kind === "result") await verifySceneResultReceipt(db, loaded, event, body);
      const stored = await readJson(cache.body) as PuzzlerSceneSource;
      const { status: _status, sourceDigest, ...identity } = stored;
      if (stored.gameId !== gameId || stored.versionDigest !== row.versionDigest || stored.rendererDigest !== manifest.rendererDigest || canonicalDigest(stored.audience) !== audienceKey) throw new Error("Puzzler scene prefix identity mismatch");
      if (canonicalDigest(identity) !== sourceDigest || (cache.sourceDigest !== null && cache.sourceDigest !== sourceDigest)) throw new Error("Puzzler scene prefix content digest mismatch");
      if (cache.sourceHead === row.head) {
        assertPresentationSuffix([], gameId, { sequence: cache.sourceHead, hash: cache.sourceHeadHash }, { sequence: row.head, hash: row.headHash });
        return { ...stored, status: row.status };
      }
      moments.push(...stored.moments);
    }
    const rows = await db.select().from(schema.puzzlerEvents).where(and(eq(schema.puzzlerEvents.gameId, gameId), gt(schema.puzzlerEvents.sequence, cache?.sourceHead ?? 0), lte(schema.puzzlerEvents.sequence, row.head))).orderBy(asc(schema.puzzlerEvents.sequence));
    assertPresentationSuffix(rows, gameId, { sequence: cache?.sourceHead ?? 0, hash: cache?.sourceHeadHash ?? puzzlerGenesis }, { sequence: row.head, hash: row.headHash });
    const seats = input.seats.map(({ id, name, avatarUrl, fullBodyReferenceUrl, portraitCrop, headPosition }) => ({ id, name, avatarUrl, fullBodyReferenceUrl, portraitCrop, headPosition }));
    const assets = puzzlerSourceAssets(manifest, gameId, audience);
    const assetIds = assets.map(asset => asset.id);
    const roster = input.initialize.roster;
    const retain = async (sourceHead: number, sourceHeadHash: string): Promise<PuzzlerSceneSource> => {
      const identity = { gameId, versionDigest: row.versionDigest, rendererDigest: manifest.rendererDigest, audience, seats, moments: [...moments], assets };
      const source = { ...identity, status: row.status, sourceDigest: canonicalDigest(identity) };
      const body = await verifiedJson(source);
      const retained = await db.insert(schema.puzzlerPresentationSources).values({ gameId, audienceKey, versionDigest: row.versionDigest, sourceHead, sourceHeadHash, body, sourceDigest: source.sourceDigest })
        .onConflictDoUpdate({ target: [schema.puzzlerPresentationSources.gameId, schema.puzzlerPresentationSources.audienceKey, schema.puzzlerPresentationSources.sourceHead],
          set: { body, sourceDigest: source.sourceDigest }, setWhere: and(eq(schema.puzzlerPresentationSources.versionDigest, row.versionDigest), eq(schema.puzzlerPresentationSources.sourceHeadHash, sourceHeadHash)) }).returning();
      if (retained.length !== 1) throw new Error("Puzzler scene prefix binding changed");
      return source;
    };
    const acquired = installed ? undefined : await restoreCompetitionPackage(db, row.versionDigest, input.purpose);
    const artifact = installed ?? acquired!;
    try {
      if (artifact.packageDigest !== row.versionDigest) throw new Error("Puzzler projection package mismatch");
      for (const [index, event] of rows.entries()) {
        const projection = await projectSceneEvent(db, loaded, artifact, manifest, audience, event);
        for (const moment of projection) {
          const ordinal = moments.length + 1;
          moments.push(validateSceneMoment({ ...moment, ordinal, id: `moment-${ordinal}` }, roster, assetIds));
        }
        if (event.sequence === row.head) break;
        if ((index + 1) % 8 === 0 || (paged && performance.now() >= deadline)) {
          await retain(event.sequence, event.eventHash);
          if (paged) return undefined;
        }
      }
    } finally { await acquired?.dispose(); }
    return retain(row.head, row.headHash);
  })();
  inFlight.set(key, pending);
  try { return await pending; } finally { if (inFlight.get(key) === pending) inFlight.delete(key); }
}

export async function readPuzzlerSceneView(db: DrizzleDB, gameId: string, audience: PuzzlerAudience, sequence?: number) {
  const loaded = await loadPackageMatch(db, gameId);
  const { row, input } = loaded;
  if (sequence !== undefined && sequence > row.head) throw new PuzzlerError("Source moment not found", 404);
  const [event] = await db.select().from(schema.puzzlerEvents).where(and(eq(schema.puzzlerEvents.gameId, gameId), eq(schema.puzzlerEvents.sequence, sequence ?? row.head)));
  if (!event) throw new PuzzlerError("Source moment not found", 404);
  const { checkpoint, body } = await readPackageEvent(event);
  const snapshot: Loaded = event.sequence === row.head ? loaded : { input, checkpoint,
    row: { ...row, head: event.sequence, headHash: event.eventHash, status: "running", checkpoint: event.checkpoint } };
  const artifact = await restoreCompetitionPackage(db, row.versionDigest, input.purpose);
  try {
    const source = await readProjection(db, gameId, audience, true, snapshot, artifact);
    if (!source) throw new PuzzlerError("Replay is preparing. Retry this view shortly.", 503);
    const state = checkpoint.rule.packageState;
    if (body.kind === "result") await verifySceneResultReceipt(db, loaded, event, body);
    else if ((await callPackage<{ kind: string }>(artifact, "next", { state })).kind === "terminal") throw new PuzzlerError("Results are not accepted at this source moment");
    const response = await callPackage<PackageObservation>(artifact, "observe", { state, audience: packageAudience(audience), events: [] });
    const { moments, ...header } = source;
    return { ...header, source: snapshot.row.head, head: row.head, observation: response.observation, view: moments.at(-1) };
  } finally { await artifact.dispose(); }
}
