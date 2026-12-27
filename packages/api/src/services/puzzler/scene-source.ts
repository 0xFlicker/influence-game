import { and, asc, desc, eq, gte, gt, inArray, lt, lte } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { readJson } from "../payload-storage";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import type { PackageObservation } from "@influence/engine/competitions/package-contract";
import { resultFromRanking } from "@influence/engine/competitions/result";
import {
  mingleMovementScene,
  validateSceneMoment,
  type SceneMoment,
  type SceneRecipe,
  type SceneSpeech,
  type SceneThinking,
} from "@influence/engine/competitions/scene";
import { restoreCompetitionPackage } from "../competitions/package-storage";
import {
  callPackage,
  loadPackageAdmission,
  loadPackageMatch,
  packageAudience,
  readMatchSceneManifest,
  readPackageEvent,
  type PackageCheckpoint,
  type PackageDecisionPlan,
  type PackageRootEvent,
} from "./package-runtime";
import {
  puzzlerSourceAssets,
  resolvePuzzlerAssetsForCutoff,
  resolveSceneBackground,
  type PuzzlerSourceAsset,
} from "./presentation-assets";
import { assertPresentationSuffix } from "./presentation-integrity";
import { PuzzlerError, puzzlerGenesis, verifiedJson, type PuzzlerSeat, type PuzzlerAudience } from "./journal";

import { runPresenter } from "../competitions/sandbox";
import {
  validatePresenter,
  latestPublication,
  loadPresenter,
  requirePresenter,
  revisionNumber,
  type Presenter,
} from "./presentation-index";
import { queueReplay, type ReplayRequest } from "./replay-jobs";

type DB = Pick<DrizzleDB, "select">;
type Loaded = Awaited<ReturnType<typeof loadPackageMatch>>;
type CastMember = Pick<
  PuzzlerSeat,
  "id" | "name" | "avatarUrl" | "fullBodyReferenceUrl" | "portraitCrop" | "headPosition"
>;
export interface PuzzlerSceneSource {
  gameId: string;
  versionDigest: string;
  rendererDigest: string;
  sourceDigest: string;
  status: string;
  audience: PuzzlerAudience;
  seats: CastMember[];
  moments: SceneMoment[];
  assets: PuzzlerSourceAsset[];
}
const originals = schema.puzzlerPresentationSources;
const revisions = schema.puzzlerPresenterSources;
type EventRow = typeof schema.puzzlerEvents.$inferSelect;
type SceneInput = { kind: SceneRecipe["kind"]; observation: unknown; events: unknown[] };

export async function verifySceneResultReceipt(
  db: DB,
  loaded: Loaded,
  event: typeof schema.puzzlerEvents.$inferSelect,
  body: Extract<PackageRootEvent, { kind: "result" }>,
) {
  const { row, input } = loaded;
  const [receipt] = await db.select().from(schema.puzzlerResults).where(eq(schema.puzzlerResults.gameId, row.gameId));
  const expected = resultFromRanking(
    input.initialize.roster,
    body.result.orderedPlayerIds,
    input.initialize.commission.outcome,
  );
  if (
    row.status !== "completed" ||
    event.sequence !== row.head ||
    event.eventHash !== row.headHash ||
    receipt?.sourceHead !== row.head ||
    receipt.commissionHash !== row.commissionHash ||
    canonicalDigest(receipt.body) !== canonicalDigest(event.body) ||
    canonicalDigest(body.commission) !== row.commissionHash ||
    canonicalDigest(expected) !== canonicalDigest(body.result.outcome)
  )
    throw new Error("Puzzler result is not bound to its accepted receipt");
  return body;
}

export async function readPuzzlerAcceptedResultReceipt(
  db: DB,
  gameId: string,
  qualification?: { versionDigest: string; requestId: string },
) {
  const loaded = await loadPackageMatch(db, gameId);
  if (
    qualification &&
    (loaded.input.purpose !== "qualification" ||
      loaded.row.versionDigest !== qualification.versionDigest ||
      loaded.row.requestId !== qualification.requestId)
  )
    throw new Error("Qualification recording does not match the package and job");
  if (loaded.row.status !== "completed") throw new PuzzlerError("Results are not accepted yet");
  const [event] = await db
    .select()
    .from(schema.puzzlerEvents)
    .where(and(eq(schema.puzzlerEvents.gameId, gameId), eq(schema.puzzlerEvents.sequence, loaded.row.head)));
  if (!event) throw new Error("Accepted result event missing");
  const { body } = await readPackageEvent(event);
  if (body.kind !== "result") throw new Error("Accepted head lacks a result receipt");
  const result = await verifySceneResultReceipt(db, loaded, event, body);
  return { gameId, result: result.result, commission: result.commission };
}

/** The worker verifies a qualification replay before sealing the result receipt. */
export const readSceneAcceptedResult = readPuzzlerAcceptedResultReceipt;

export function acceptedSpeech(
  checkpoint: PackageCheckpoint,
  body: PackageRootEvent,
  audience: PuzzlerAudience,
  roster: readonly string[],
): SceneSpeech | undefined {
  if (body.kind !== "communication" || (body.operation !== "contribute" && body.operation !== "mingle")
    || body.input.decision.kind !== "speech") return;
  const speech = checkpoint.director.contributions.find((item) => item.opportunityId === body.input.opportunityId);
  if (!speech) throw new Error("Accepted speech lacks a contribution");
  if (
    (audience.kind === "seat" && !speech.audience.includes(audience.playerId)) ||
    (audience.kind === "public" && (speech.mingleKind === "whisper" || !roster.every((seat) => speech.audience.includes(seat))))
  )
    return;
  const channelKind = speech.mingleKind ?? checkpoint.director.windows
    .find((item) => item.policy.id === speech.windowId)
    ?.policy.channels.find((item) => item.id === speech.channelId)?.kind;
  if (!channelKind) throw new Error("Accepted speech lacks its channel");
  const earlier = checkpoint.director.contributions.slice(0, checkpoint.director.contributions.indexOf(speech));
  const sameRoom = earlier.filter((item) => item.windowId === speech.windowId && item.channelId === speech.channelId
    && item.mingleKind === speech.mingleKind);
  // A cut must stand alone. Do not point the camera at someone who left, or reveal a
  // speaker a new member could not hear, even when no intervening speech was selected.
  const visibleSpeaker = (item: typeof speech | undefined) => item && speech.audience.includes(item.actorId)
    && speech.audience.every(id => item.audience.includes(id)) ? item.actorId : null;
  const reply = visibleSpeaker(sameRoom.find((item) => item.id === speech.replyToContributionId));
  return {
    speakerId: speech.actorId,
    previousSpeakerId: visibleSpeaker(sameRoom.at(-1)),
    channelKind,
    participants: speech.audience,
    text: speech.text,
    addressedPlayerId: speech.addressedPlayerId,
    replyToPlayerId: reply === speech.actorId ? null : reply,
  };
}

/** Package presentation receives scoped facts. Accepted speech and results come from the journal. */
async function projectionInput(
  db: DrizzleDB,
  loaded: Loaded,
  artifact: BuiltCompetitionPackage,
  audience: PuzzlerAudience,
  event: typeof schema.puzzlerEvents.$inferSelect,
) {
  const { body, checkpoint } = await readPackageEvent(event);
  const key = sceneKey(artifact.manifest, audience, event.sequence, body, checkpoint);
  if (!key) return;
  if (body.kind === "communication" && body.operation === "mingle" && body.movement) {
    const mingle = checkpoint.director.mingle;
    if (!mingle) throw new Error("Accepted movement has no Mingle directory");
    const { eligible } = mingle.phase;
    if ((audience.kind === "seat" && !eligible.includes(audience.playerId))
      || (audience.kind === "public" && eligible.length !== loaded.input.initialize.roster.length)) return;
    const movement = mingleMovementScene(mingle.groups, body.movement, loaded.input.seats,
      resolveSceneBackground(artifact.manifest.presentation, undefined, "group"));
    const request: SceneInput = { kind: "play", observation: { groups: mingle.groups }, events: [body.movement] };
    return { key, request, movement };
  }
  const speech = acceptedSpeech(checkpoint, body, audience, loaded.input.initialize.roster);
  if (body.kind === "communication" && !speech) return;
  const result = body.kind === "result" ? (await verifySceneResultReceipt(db, loaded, event, body)).result : undefined;
  const kind = result ? "results" : speech ? "conversation" : body.kind === "initialized" ? "rules" : "play";
  const observation = await callPackage<PackageObservation>(artifact, "observe", {
    state: checkpoint.rule.packageState,
    audience: packageAudience(audience),
    events: body.kind === "domain" ? body.events : [],
  });
  const request: SceneInput = { observation: observation.observation, kind, events: observation.visibleEvents ?? [] };
  return { key, request, speech, result, room: body.kind === "communication" && body.operation === "mingle" ? speech?.channelKind : undefined };
}

function audienceIncludesThinking(audience: PuzzlerAudience): boolean {
  return audience.kind === "combined" || audience.kind === "operator";
}

/** Public recording keys must also identify exactly the same lines in the combined
 * cut. Only count domain changes and publicly observable speech and movement.
 * Private scenes have their own namespace, and seat views count only attended events. */
function sceneKey(manifest: BuiltCompetitionPackage["manifest"], audience: PuzzlerAudience,
  sequence: number, body: PackageRootEvent, checkpoint: PackageCheckpoint): string | undefined {
  if (!manifest.game.communication.some(policy => "kind" in policy)) return `event-${sequence}`;
  const { director, rule } = checkpoint;
  const visible = (members: string[], whisper = false) => audience.kind === "seat"
    ? members.includes(audience.playerId) : !whisper && members.length === director.roster.length;
  if (body.kind === "communication") {
    if (body.operation === "mingle" && body.movement) {
      if (!visible(director.mingle!.phase.eligible)) return audienceIncludesThinking(audience) ? `private-${sequence}` : undefined;
    } else if ((body.operation === "mingle" || body.operation === "contribute") && body.input.decision.kind === "speech") {
      const line = director.contributions.at(-1)!;
      if (!visible(line.audience, line.mingleKind === "whisper")) return audienceIncludesThinking(audience) ? `private-${sequence}` : undefined;
    } else return;
  }
  const speech = director.contributions.filter(line => visible(line.audience, line.mingleKind === "whisper")).length;
  const moves = director.mingle?.notices.filter(n => n.kind === "movement" && visible(n.audience)).length ?? 0;
  const index = rule.revision + speech + moves + Number(body.kind === "result");
  return `${audience.kind === "seat" ? "seat" : "shared"}-${index}`;
}

async function loadAcceptedThinkingByEventSequence(
  db: DB,
  gameId: string,
  fromSequenceExclusive: number,
  throughSequenceInclusive: number,
): Promise<Map<number, SceneThinking>> {
  const map = new Map<number, SceneThinking>();
  if (throughSequenceInclusive <= fromSequenceExclusive) return map;
  const turns = await db
    .select({
      baseHead: schema.puzzlerTurns.baseHead,
      plan: schema.puzzlerTurns.plan,
      evidence: schema.puzzlerTurns.evidence,
    })
    .from(schema.puzzlerTurns)
    .where(
      and(
        eq(schema.puzzlerTurns.gameId, gameId),
        eq(schema.puzzlerTurns.status, "accepted"),
        gte(schema.puzzlerTurns.baseHead, fromSequenceExclusive),
        lt(schema.puzzlerTurns.baseHead, throughSequenceInclusive),
      ),
    )
    .orderBy(asc(schema.puzzlerTurns.baseHead));

  for (const turn of turns) {
    if (!turn.evidence) continue;
    const [plan, evidence] = await Promise.all([
      readJson(turn.plan) as Promise<PackageDecisionPlan>,
      readJson(turn.evidence) as Promise<{ candidate: unknown; inputHash: string; thinking?: unknown } | null>,
    ]);
    const text = typeof evidence?.thinking === "string" ? evidence.thinking.trim() : "";
    if (text && plan?.actorId) {
      map.set(turn.baseHead + 1, { actorId: plan.actorId, text });
    }
  }
  return map;
}

async function projectSceneEvent(
  db: DrizzleDB,
  loaded: Loaded,
  artifact: BuiltCompetitionPackage,
  manifest: Awaited<ReturnType<typeof readMatchSceneManifest>>,
  audience: PuzzlerAudience,
  event: EventRow,
  presenter?: Presenter,
  eventThinking?: SceneThinking,
) {
  const input = await projectionInput(db, loaded, artifact, audience, event);
  if (!input) return [];
  if (input.movement) {
    // The package cannot rewrite who moved or attach the deciding voter's thoughts.
    return [{ id: input.key + "-1", ...input.movement }];
  }
  const { key, request, speech, result, room } = input;
  const { kind } = request;
  const allowThinking = audienceIncludesThinking(audience) && Boolean(eventThinking);
  const original = await callPackage<SceneRecipe[]>(artifact, "present", request);
  async function render() {
    const recipes = presenter
      ? ((await runPresenter(artifact, presenter.program, request)) as SceneRecipe[])
      : original;
    if (
      presenter &&
      (original.length !== recipes.length ||
        recipes.some((scene, i) => {
          const prior = original[i]!;
          return (
            prior.kind !== scene.kind ||
            (prior.kind === "play" && scene.kind === "play" && prior.actorId !== scene.actorId)
          );
        }))
    )
      throw new Error("A presentation must preserve each accepted scene and its actor");
    if (kind !== "play" && recipes.length !== 1) throw new Error(`Package ${kind} moment requires exactly one scene`);
    let attachedPlayThinking = false;
    return recipes.map((recipe, index) => {
      if (recipe.kind !== kind) throw new Error("Package scene does not match its accepted moment");
      const scene =
        recipe.kind === "conversation" && speech
          ? {
              ...recipe,
              ...(recipe.inventory && {
                inventory: {
                  ...recipe.inventory,
                  owners: recipe.inventory.owners.filter((owner) => speech.participants.includes(owner.playerId)),
                },
              }),
              ...(recipe.playerLabels && {
                playerLabels: recipe.playerLabels.filter(({ playerId }) => speech.participants.includes(playerId)),
              }),
            }
          : recipe;
      const backgroundAssetId = resolveSceneBackground(manifest.presentation, scene.backgroundAssetId, room);
      let thinking: SceneThinking | undefined;
      if (allowThinking && eventThinking) {
        if (scene.kind === "conversation" && speech && eventThinking.actorId === speech.speakerId) {
          thinking = eventThinking;
        } else if (
          scene.kind === "play" &&
          !attachedPlayThinking &&
          scene.actorId !== undefined &&
          eventThinking.actorId === scene.actorId
        ) {
          thinking = eventThinking;
          attachedPlayThinking = true;
        }
      }
      return {
        id: `${key}-${index + 1}`,
        scene: { ...scene, backgroundAssetId },
        ...(speech && { speech }),
        ...(thinking && { thinking }),
        ...(result && { result }),
      };
    });
  }
  return presenter ? validatePresenter(render) : render();
}

async function snapshotAt(db: DB, loaded: Loaded, head: number, hash?: string): Promise<Loaded> {
  if (head === loaded.row.head && (!hash || hash === loaded.row.headHash)) return loaded;
  if (head >= loaded.row.head || head < 1) throw new PuzzlerError("Unknown replay position", 404);
  const [event] = await db
    .select()
    .from(schema.puzzlerEvents)
    .where(and(eq(schema.puzzlerEvents.gameId, loaded.row.gameId), eq(schema.puzzlerEvents.sequence, head)));
  if (!event || (hash && event.eventHash !== hash)) throw new PuzzlerError("Replay position changed", 409);
  const { checkpoint } = await readPackageEvent(event);
  return {
    input: loaded.input,
    checkpoint,
    row: { ...loaded.row, head, headHash: event.eventHash, status: "running", checkpoint: event.checkpoint },
  };
}

async function cachedProjection(
  db: DB,
  loaded: Loaded,
  audience: PuzzlerAudience,
  revision: number | null,
  prefix = false,
) {
  const { row } = loaded;
  const t = revision === null ? originals : revisions;
  const audienceKey = canonicalDigest(audience);
  const [cache] = await db
    .select({ body: t.body, sourceDigest: t.sourceDigest, sourceHead: t.sourceHead, sourceHeadHash: t.sourceHeadHash })
    .from(t)
    .where(
      and(
        eq(t.gameId, row.gameId),
        eq(t.versionDigest, row.versionDigest),
        eq(t.audienceKey, audienceKey),
        revision === null ? undefined : eq(revisions.revision, revision),
        prefix ? lte(t.sourceHead, row.head) : eq(t.sourceHead, row.head),
      ),
    )
    .orderBy(desc(t.sourceHead))
    .limit(1);
  if (!cache) return;
  await snapshotAt(db, loaded, cache.sourceHead, cache.sourceHeadHash);
  const stored = (await readJson(cache.body)) as PuzzlerSceneSource & { viewObservation?: unknown };
  const { status: _status, sourceDigest, viewObservation, ...identity } = stored;
  if (
    identity.gameId !== row.gameId ||
    identity.versionDigest !== row.versionDigest ||
    canonicalDigest(identity.audience) !== audienceKey ||
    sourceDigest !== canonicalDigest(identity) ||
    (cache.sourceDigest && cache.sourceDigest !== sourceDigest)
  )
    throw new Error("Retained replay identity mismatch");
  const source: PuzzlerSceneSource = { ...identity, sourceDigest, status: row.status };
  if (row.status === "completed" && cache.sourceHead === row.head && !source.moments.at(-1)?.result) {
    throw new Error("Completed replay lacks an accepted result");
  }
  return { source, viewObservation, head: cache.sourceHead, headHash: cache.sourceHeadHash };
}

/** A saved cut names the exact picture, including its game, audience and accepted head. */
async function resolveRevision(db: DB, loaded: Loaded, audience: PuzzlerAudience, ref?: string) {
  const { gameId, versionDigest, head } = loaded.row;
  if (!ref || ref === "published") return (await latestPublication(db, versionDigest)).revision;
  if (ref.startsWith("sha256:")) {
    const pin = (t: typeof originals | typeof revisions) =>
      and(
        eq(t.gameId, gameId),
        eq(t.versionDigest, versionDigest),
        eq(t.sourceHead, head),
        eq(t.audienceKey, canonicalDigest(audience)),
        eq(t.sourceDigest, ref),
      );
    const [base] = await db.select({ digest: originals.sourceDigest }).from(originals).where(pin(originals)).limit(1);
    if (base) return null;
    const [saved] = await db.select({ revision: revisions.revision }).from(revisions).where(pin(revisions)).limit(1);
    if (!saved) throw new PuzzlerError("Saved picture is unavailable for this recording and audience", 404);
    // An accepted cut may outlive a draft. Only this exact, already frozen picture can be retrieved.
    return saved.revision;
  }
  const revision = revisionNumber(ref);
  if (revision !== null) await requirePresenter(db, versionDigest, revision);
  return revision;
}

async function withResolvedRegeneratedAssets(db: DB, source: PuzzlerSceneSource): Promise<PuzzlerSceneSource> {
  if (!source.assets.length) return source;
  const assets = await resolvePuzzlerAssetsForCutoff(db, source.versionDigest, source.assets);
  return { ...source, assets };
}

export async function readFrozenSource(db: DB, gameId: string, audience: PuzzlerAudience, ref: string) {
  const loaded = await loadPackageMatch(db, gameId);
  const revision = await resolveRevision(db, loaded, audience, ref);
  const result = await cachedProjection(db, loaded, audience, revision);
  if (!result || (ref.startsWith("sha256:") && result.source.sourceDigest !== ref))
    throw new PuzzlerError("Preview this presentation before continuing");
  return withResolvedRegeneratedAssets(db, result.source);
}

/** The API only reads verified private objects or admits an exact worker task. */
async function requestSource(db: DrizzleDB, loaded: Loaded, audience: PuzzlerAudience, ref?: string) {
  const revision = await resolveRevision(db, loaded, audience, ref);
  const cached = await cachedProjection(db, loaded, audience, revision);
  if (cached) {
    if (ref?.startsWith("sha256:") && ref !== cached.source.sourceDigest) throw new PuzzlerError("Source pin changed");
    return cached;
  }
  const { gameId, versionDigest, head, headHash } = loaded.row;
  await queueReplay(db, { gameId, versionDigest, head, headHash, audience, revision });
}

async function acceptedState(db: DrizzleDB, gameId: string) {
  const { row, input } = await loadPackageAdmission(db, gameId);
  if (row.head > 0) return loadPackageMatch(db, gameId, input);
  if (row.status === "interrupted")
    throw new PuzzlerError("Match interrupted before the first event. Resume from the library.");
  if (row.status === "ready") throw new PuzzlerError("Start this match from the library first.");
}

/** Pin polling to a single accepted position. New decisions should never
 * create a second Fargate task just because a viewer is awaiting the first. */
export async function requestScenePage(
  db: DrizzleDB,
  gameId: string,
  audience: PuzzlerAudience,
  ref?: string,
  sequence?: number,
) {
  const loaded = await acceptedState(db, gameId);
  if (!loaded) return { source: undefined, sequence: undefined };
  const snapshot = await snapshotAt(db, loaded, sequence ?? loaded.row.head);
  const projection = await requestSource(db, snapshot, audience, ref);
  return {
    source: projection ? await withResolvedRegeneratedAssets(db, projection.source) : undefined,
    sequence: snapshot.row.head,
  };
}

export async function readPuzzlerScenePage(db: DrizzleDB, gameId: string, audience: PuzzlerAudience, ref?: string) {
  return (await requestScenePage(db, gameId, audience, ref)).source;
}

type Projection = { source: PuzzlerSceneSource; viewObservation?: unknown; head: number; headHash: string };
type Writer = Pick<DrizzleDB, "insert">;
export async function storeProjection(projection: Projection) {
  const { source, head, headHash, viewObservation } = projection;
  const { gameId, versionDigest, sourceDigest, audience } = source;
  return {
    gameId,
    versionDigest,
    sourceDigest,
    audienceKey: canonicalDigest(audience),
    sourceHead: head,
    sourceHeadHash: headHash,
    body: await verifiedJson({ ...source, ...(viewObservation !== undefined && { viewObservation }) }),
  };
}
async function retain(db: Writer, revision: number | null, projection: Projection) {
  const values = await storeProjection(projection);
  if (revision === null) await db.insert(originals).values(values).onConflictDoNothing();
  else
    await db
      .insert(revisions)
      .values({ ...values, revision })
      .onConflictDoNothing();
}

async function derive(
  db: DrizzleDB,
  loaded: Loaded,
  audience: PuzzlerAudience,
  artifact: BuiltCompetitionPackage,
  presenter?: Presenter,
  revision?: number | null,
  signal?: AbortSignal,
): Promise<Projection> {
  const { row, input } = loaded;
  const { gameId, versionDigest } = row;
  if (artifact.packageDigest !== versionDigest) throw new Error("Replay version mismatch");
  const manifest = await readMatchSceneManifest(db, gameId);
  if (presenter && presenter.rendererDigest !== manifest.rendererDigest)
    throw new Error("Unrecognized presentation renderer");
  const cache = revision === undefined ? undefined : await cachedProjection(db, loaded, audience, revision, true);
  if (cache?.head === row.head) return cache;
  const moments = cache ? [...cache.source.moments] : [];
  const rows = await db
    .select()
    .from(schema.puzzlerEvents)
    .where(
      and(
        eq(schema.puzzlerEvents.gameId, gameId),
        gt(schema.puzzlerEvents.sequence, cache?.head ?? 0),
        lte(schema.puzzlerEvents.sequence, row.head),
      ),
    )
    .orderBy(asc(schema.puzzlerEvents.sequence));
  assertPresentationSuffix(
    rows,
    gameId,
    { sequence: cache?.head ?? 0, hash: cache?.headHash ?? puzzlerGenesis },
    { sequence: row.head, hash: row.headHash },
  );
  const seats = input.seats.map(({ id, name, avatarUrl, fullBodyReferenceUrl, portraitCrop, headPosition }) => ({
    id,
    name,
    avatarUrl,
    fullBodyReferenceUrl,
    portraitCrop,
    headPosition,
  }));
  const assets = puzzlerSourceAssets(manifest, gameId, audience);
  const assetIds = assets.map((asset) => asset.id);
  const picture = (head: number, headHash: string) => {
    const identity = {
      gameId,
      versionDigest,
      rendererDigest: manifest.rendererDigest,
      audience,
      seats,
      moments: [...moments],
      assets,
      ...(presenter && { presenterDigest: presenter.digest }),
    };
    return { source: { ...identity, status: row.status, sourceDigest: canonicalDigest(identity) }, head, headHash };
  };
  async function observationAt(checkpoint: PackageCheckpoint, acceptedResult: boolean) {
    const state = checkpoint.rule.packageState;
    if (!acceptedResult && (await callPackage<{ kind: string }>(artifact, "next", { state })).kind === "terminal")
      return;
    const response = await callPackage<PackageObservation>(artifact, "observe", {
      state,
      audience: packageAudience(audience),
      events: [],
    });
    return response.observation;
  }
  const thinkingBySequence = audienceIncludesThinking(audience)
    ? await loadAcceptedThinkingByEventSequence(db, gameId, cache?.head ?? 0, row.head)
    : new Map<number, SceneThinking>();
  for (const [index, event] of rows.entries()) {
    signal?.throwIfAborted();
    const scenes = await projectSceneEvent(
      db,
      loaded,
      artifact,
      manifest,
      audience,
      event,
      presenter,
      thinkingBySequence.get(event.sequence),
    );
    for (const moment of scenes) {
      const ordinal = moments.length + 1;
      const scene = { ...moment, ordinal };
      const check = () => validateSceneMoment(scene, input.initialize.roster, assetIds);
      moments.push(presenter ? await validatePresenter(async () => check()) : check());
    }
    if (revision !== undefined && event.sequence !== row.head && (index + 1) % 16 === 0) {
      const { checkpoint } = await readPackageEvent(event);
      await retain(db, revision, {
        ...picture(event.sequence, event.eventHash),
        viewObservation: await observationAt(checkpoint, false),
      });
    }
  }
  const projection = {
    ...picture(row.head, row.headHash),
    viewObservation: await observationAt(loaded.checkpoint, row.status === "completed"),
  };
  signal?.throwIfAborted();
  if (revision !== undefined) await retain(db, revision, projection);
  return projection;
}

/** The worker validates a proposal on accepted history before registering it. */
export async function previewPresenter(db: DrizzleDB, gameId: string, audience: PuzzlerAudience, presenter: Presenter) {
  const loaded = await loadPackageMatch(db, gameId);
  const artifact = await restoreCompetitionPackage(db, loaded.row.versionDigest, loaded.input.purpose);
  try {
    return await derive(db, loaded, audience, artifact, presenter);
  } finally {
    await artifact.dispose();
  }
}

async function workerProjection(
  db: DrizzleDB,
  loaded: Loaded,
  audience: PuzzlerAudience,
  revision: number | null,
  installed?: BuiltCompetitionPackage,
  signal?: AbortSignal,
) {
  const presenter = revision === null ? undefined : await loadPresenter(db, loaded.row.versionDigest, revision);
  const acquired = installed
    ? undefined
    : await restoreCompetitionPackage(db, loaded.row.versionDigest, loaded.input.purpose);
  try {
    return (await derive(db, loaded, audience, installed ?? acquired!, presenter, revision, signal)).source;
  } finally {
    await acquired?.dispose();
  }
}

export async function materializeReplay(db: DrizzleDB, request: ReplayRequest, signal?: AbortSignal) {
  const loaded = await loadPackageMatch(db, request.gameId);
  if (loaded.row.versionDigest !== request.versionDigest) throw new Error("Replay job version mismatch");
  const snapshot = await snapshotAt(db, loaded, request.head, request.headHash);
  return workerProjection(db, snapshot, request.audience, request.revision, undefined, signal);
}

export async function readPuzzlerSceneSource(
  db: DrizzleDB,
  gameId: string,
  audience: PuzzlerAudience,
  installed?: BuiltCompetitionPackage,
) {
  const loaded = await loadPackageMatch(db, gameId);
  const { revision } = await latestPublication(db, loaded.row.versionDigest);
  const source = await workerProjection(db, loaded, audience, revision, installed);
  return withResolvedRegeneratedAssets(db, source);
}

export async function readPuzzlerSceneView(
  db: DrizzleDB,
  gameId: string,
  audience: PuzzlerAudience,
  sequence?: number,
) {
  const loaded = await acceptedState(db, gameId);
  if (!loaded) return;
  const snapshot = await snapshotAt(db, loaded, sequence ?? loaded.row.head);
  const projected = await requestSource(db, snapshot, audience);
  if (!projected) return;
  if (projected.viewObservation === undefined) throw new PuzzlerError("Results are not accepted at this source moment");
  const { moments, ...header } = projected.source;
  return {
    ...header,
    source: snapshot.row.head,
    head: loaded.row.head,
    observation: projected.viewObservation,
    view: moments.at(-1),
  };
}

export async function readFeedbackExample(db: DrizzleDB, source: PuzzlerSceneSource, momentId: string) {
  const selected = source.moments.find((moment) => moment.id === momentId);
  if (!selected) throw new PuzzlerError("Choose an accepted moment from this replay", 400);
  const { requestsByMomentId } = await readFeedbackMatchReviewInputs(db, source, [momentId], 1);
  return requestsByMomentId.get(momentId)!;
}

/**
 * Load sanitized SceneInputs for all operator-annotated moments plus representative
 * moments across every distinct phase/action in a completed match so Codex can review
 * the full game arc without accessing real transcripts or cast PII.
 */
export async function readFeedbackMatchReviewInputs(
  db: DrizzleDB,
  source: PuzzlerSceneSource,
  annotatedMomentIds: readonly string[],
  maxExamples = 20,
) {
  const annotatedSet = new Set(annotatedMomentIds);
  const chosenIds = new Set<string>();
  for (const id of annotatedMomentIds) {
    if (!source.moments.some((m) => m.id === id)) {
      throw new PuzzlerError(`Annotated moment ${id} is not in this replay`, 400);
    }
    chosenIds.add(id);
  }
  // Also include representative moments covering every distinct scene kind & play action.
  const seenBuckets = new Set<string>();
  for (const moment of source.moments) {
    if (chosenIds.size >= maxExamples) break;
    const bucket = moment.scene.kind === "play"
      ? `play:${moment.scene.action}`
      : moment.scene.kind === "conversation"
        ? `conversation:${moment.speech?.channelKind ?? "lobby"}`
        : moment.scene.kind;
    if (!seenBuckets.has(bucket)) {
      seenBuckets.add(bucket);
      chosenIds.add(moment.id);
    }
  }
  // Ensure we also include the last play moment before results if space remains.
  if (chosenIds.size < maxExamples) {
    const lastPlay = source.moments.findLast((m) => m.scene.kind === "play");
    if (lastPlay) chosenIds.add(lastPlay.id);
  }
  const keyOf = (id: string) => id.slice(0, id.lastIndexOf("-"));
  const keys = new Set([...chosenIds].map(keyOf));
  const loaded = await loadPackageMatch(db, source.gameId);
  const artifact = await restoreCompetitionPackage(db, source.versionDigest, loaded.input.purpose);
  try {
    const t = schema.puzzlerEvents;
    const scoped = artifact.manifest.game.communication.some(policy => "kind" in policy);
    // Ordinary recordings have direct event coordinates. Audience-local
    // coordinates require resolving the accepted projection instead.
    const sequences = scoped ? undefined : [...keys].map(key => Number(key.slice("event-".length)));
    const allEvents = await db
      .select()
      .from(t)
      .where(and(eq(t.gameId, source.gameId), sequences && inArray(t.sequence, sequences)))
      .orderBy(asc(t.sequence));
    const byKey = new Map<string, EventRow>();
    for (const event of allEvents) {
      let key: string | undefined = `event-${event.sequence}`;
      if (scoped) {
        const { body, checkpoint } = await readPackageEvent(event);
        key = sceneKey(artifact.manifest, source.audience, event.sequence, body, checkpoint);
      }
      if (key && keys.has(key)) byKey.set(key, event);
      if (byKey.size === keys.size) break;
    }
    const requestsByMomentId = new Map<string, SceneInput>();
    for (const moment of source.moments) {
      if (!chosenIds.has(moment.id)) continue;
      const event = byKey.get(keyOf(moment.id));
      const projected = event && (await projectionInput(db, loaded, artifact, source.audience, event));
      if (projected?.request.kind === moment.scene.kind) {
        requestsByMomentId.set(moment.id, projected.request);
      } else if (annotatedSet.has(moment.id)) {
        throw new PuzzlerError("This recording does not contain the selected source event");
      }
    }
    return { requestsByMomentId, chosenIds };
  } finally {
    await artifact.dispose();
  }
}
