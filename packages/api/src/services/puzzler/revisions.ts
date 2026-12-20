import { and, asc, eq, isNull } from "drizzle-orm";
import { canonicalDigest, digestSchema, objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../db";
import type { SourceDraft } from "../competitions/authoring/author-contract";
import { assertCompetitionOperator } from "./access";
import { PuzzlerError } from "./journal";
import { decodePuzzlerRequest } from "./operations";
import { previewPresenter, readFrozenSource, storeProjection } from "./scene-source";
import {
  PresenterValidationError,
  latestPublication,
  presenters,
  publications,
  requirePresenter,
  revisionId,
  revisionNumber,
} from "./presentation-index";
import {
  insertPresenter,
  lockVersion,
  preparePresenter,
  presenterDraft,
  presenterFile,
  storePresenter,
  versionSource,
} from "./presenters";
export { readFeedbackExample } from "./scene-source";

const games = schema.puzzlerMatches;
const originals = schema.puzzlerPresentationSources;
const pictures = schema.puzzlerPresenterSources;
const combined = { kind: "combined" } as const;
type DB = Pick<DrizzleDB, "select">;

export { PresenterValidationError } from "./presentation-index";

async function completed(db: DB, gameId: string) {
  const [match] = await db.select().from(games).where(eq(games.gameId, gameId));
  if (!match) throw new PuzzlerError("Recording unavailable", 404);
  if (match.status !== "completed") throw new PuzzlerError("Choose a completed recording to edit its presentation");
  return match;
}

export async function readPresenterDraft(db: DB, version: string, ref: string) {
  const { pkg } = await versionSource(db, version);
  const revision = revisionNumber(ref);
  return presenterDraft(pkg, revision === null ? undefined : await presenterFile(db, version, revision));
}

export async function readFeedbackSource(
  db: DB,
  gameId: string,
  ref: string,
  sourceDigest: string,
  audience: "combined" | "public",
) {
  revisionNumber(ref);
  const source = await readFrozenSource(db, gameId, { kind: audience }, ref);
  if (source.status !== "completed" || source.sourceDigest !== sourceDigest)
    throw new PuzzlerError("Reload the selected presentation to review the current source");
  return source;
}

/**
 * Validates and registers a new presenter revision produced by a unified
 * `presentation_edit` build session (`competition_builds`).
 */
export async function registerPresentationEditRevision(
  db: DrizzleDB,
  input: {
    actorId: string;
    buildId: string;
    attemptNumber: number;
    versionDigest: string;
    gameId: string;
    baseRevision: string;
    sourceDigest: string;
    audience: "combined" | "public";
    momentIds?: readonly string[];
    draft: SourceDraft;
  },
) {
  const { actorId, gameId, versionDigest, baseRevision, buildId, attemptNumber } = input;
  const source = await readFeedbackSource(db, gameId, baseRevision, input.sourceDigest, input.audience);
  if (source.versionDigest !== versionDigest) {
    throw new PuzzlerError("Presentation edit target version changed");
  }
  for (const momentId of input.momentIds ?? []) {
    if (!source.moments.some((m) => m.id === momentId)) {
      throw new PuzzlerError("Presentation edit target moment changed");
    }
  }
  const compiled = await preparePresenter(db, versionDigest, input.draft);
  const preview = await previewPresenter(db, gameId, source.audience, compiled);
  if (
    canonicalDigest(preview.source.moments.map((m) => m.scene)) === canonicalDigest(source.moments.map((m) => m.scene))
  ) {
    throw new PresenterValidationError(
      "This draft leaves every scene in the selected recording unchanged. Make a visible correction.",
    );
  }
  const alternate = await previewPresenter(
    db,
    gameId,
    { kind: input.audience === "combined" ? "public" : "combined" },
    compiled,
  );
  const data = await storePresenter(compiled, baseRevision);
  const prepared = await Promise.all([preview, alternate].map(storeProjection));
  const feedbackKey = attemptNumber <= 1 ? buildId : `${buildId}:r${attemptNumber}`;
  const registeredId = await db.transaction(async (tx) => {
    await assertCompetitionOperator(tx, actorId);
    const parent = revisionNumber(baseRevision);
    if (parent !== null) await requirePresenter(tx, versionDigest, parent);
    // Recover an already-registered proposal for this exact build attempt if the worker
    // was preempted after committing `puzzler_version_presenters` but before saving `review_ready`.
    await lockVersion(tx, versionDigest);
    const [existing] = await tx
      .select({
        revision: presenters.revision,
        presenterDigest: presenters.presenterDigest,
        discardedAt: presenters.discardedAt,
      })
      .from(presenters)
      .where(and(eq(presenters.versionDigest, versionDigest), eq(presenters.feedbackJobId, feedbackKey)))
      .limit(1);
    if (existing) {
      if (existing.discardedAt !== null) {
        throw new PuzzlerError("Presentation proposal was already discarded", 409);
      }
      if (existing.presenterDigest !== data.presenterDigest) {
        throw new PuzzlerError("Presentation proposal already registered with different presenter code", 409);
      }
      await tx
        .insert(pictures)
        .values(prepared.map((picture) => ({ ...picture, revision: existing.revision })))
        .onConflictDoNothing();
      return revisionId(existing.revision);
    }
    const revision = await insertPresenter(tx, {
      ...data,
      versionDigest,
      actorId,
      label: "Presentation edit",
      feedbackJobId: feedbackKey,
    });
    await tx.insert(pictures).values(prepared.map((picture) => ({ ...picture, revision }))).onConflictDoNothing();
    return revisionId(revision);
  });
  return { revisionId: registeredId, previewSource: preview.source };
}

export async function listPresentationRevisions(db: DB, gameId: string) {
  const { versionDigest, head, headHash } = await completed(db, gameId);
  const audienceKey = canonicalDigest(combined);
  const exact = (t: typeof originals | typeof pictures) =>
    and(
      eq(t.gameId, gameId),
      eq(t.versionDigest, versionDigest),
      eq(t.audienceKey, audienceKey),
      eq(t.sourceHead, head),
      eq(t.sourceHeadHash, headHash),
    );
  const [history, base, rows] = await Promise.all([
    db
      .select({ generation: publications.generation, revision: publications.revision })
      .from(publications)
      .where(eq(publications.versionDigest, versionDigest))
      .orderBy(asc(publications.generation)),
    db.select({ sourceDigest: originals.sourceDigest }).from(originals).where(exact(originals)),
    db
      .select({
        revision: presenters.revision,
        label: presenters.label,
        feedbackJobId: presenters.feedbackJobId,
        sourceDigest: pictures.sourceDigest,
      })
      .from(presenters)
      .leftJoin(pictures, and(exact(pictures), eq(pictures.revision, presenters.revision)))
      .where(and(eq(presenters.versionDigest, versionDigest), isNull(presenters.discardedAt)))
      .orderBy(asc(presenters.revision)),
  ]);
  const current = history.at(-1);
  const active = revisionId(current?.revision ?? null);
  const published = new Set([null, ...history.map((row) => row.revision)]);
  const all = [
    { revision: null, label: "Original", feedbackJobId: null as string | null, sourceDigest: base[0]?.sourceDigest ?? null },
    ...rows,
  ];
  return {
    versionDigest,
    active,
    generation: current?.generation ?? 0,
    revisions: all.map(({ revision, sourceDigest, label, feedbackJobId }) => {
      const buildId = feedbackJobId ? feedbackJobId.split(":")[0] : undefined;
      return {
        id: revisionId(revision),
        label: revision === null ? label : label + " " + revision,
        sourceDigest,
        published: revisionId(revision) === active,
        everPublished: published.has(revision),
        ...(buildId ? { buildId } : {}),
      };
    }),
  };
}

export const publicationSchema = objectSchema({
  revisionId: { type: "string", maxLength: 12, minLength: 1 },
  expectedGeneration: { type: "integer", minimum: 0 },
  expectedVersionDigest: digestSchema,
  sourceDigest: digestSchema,
});
export interface PresentationReview {
  revisionId: string;
  expectedGeneration: number;
  expectedVersionDigest: string;
  sourceDigest: string;
}

/** A review names one immutable example. The publication pointer belongs to its entire game version. */
export async function updatePresentation(
  db: DrizzleDB,
  actorId: string,
  gameId: string,
  action: "publish" | "discard",
  raw: unknown,
) {
  const input = decodePuzzlerRequest<PresentationReview>(publicationSchema, raw, "presentation review");
  const revision = revisionNumber(input.revisionId);
  const { versionDigest, head, headHash } = await completed(db, gameId);
  if (versionDigest !== input.expectedVersionDigest)
    throw new PuzzlerError("This review belongs to a different game version");
  await db.transaction(async (tx) => {
    await assertCompetitionOperator(tx, actorId);
    await lockVersion(tx, versionDigest);
    const current = await latestPublication(tx, versionDigest);
    if (current.generation !== input.expectedGeneration)
      throw new PuzzlerError("A newer presentation was published. Review it before continuing.");
    if (revision !== null) await requirePresenter(tx, versionDigest, revision);
    const t = revision === null ? originals : pictures;
    const [preview] = await tx
      .select({ digest: t.sourceDigest })
      .from(t)
      .where(
        and(
          eq(t.gameId, gameId),
          eq(t.versionDigest, versionDigest),
          eq(t.audienceKey, canonicalDigest(combined)),
          eq(t.sourceHead, head),
          eq(t.sourceHeadHash, headHash),
          revision !== null ? eq(pictures.revision, revision) : undefined,
        ),
      );
    if (!preview || preview.digest !== input.sourceDigest)
      throw new PuzzlerError("Review the exact presentation on this completed recording first");
    if (action === "discard") {
      if (revision === null) throw new PuzzlerError("Cannot discard the original presentation");
      const [prior] = await tx
        .select({ generation: publications.generation })
        .from(publications)
        .where(and(eq(publications.versionDigest, versionDigest), eq(publications.revision, revision)))
        .limit(1);
      if (prior) throw new PuzzlerError("Published presentations stay available for restore");
      await tx
        .update(presenters)
        .set({ discardedAt: new Date() })
        .where(and(eq(presenters.versionDigest, versionDigest), eq(presenters.revision, revision)));
    } else if (revision !== current.revision) {
      await tx.insert(publications).values({ versionDigest, revision, generation: current.generation + 1, actorId });
    }
  });
  return listPresentationRevisions(db, gameId);
}
