import { and, desc, eq, isNull } from "drizzle-orm";
import { byteDigest } from "@influence/engine/competitions/package-integrity";
import { schema, type DrizzleDB } from "../../db";
import { SandboxOperationalError } from "../../competition-sandbox/vm";
import { readPayload } from "../payload-storage";
import { PuzzlerError } from "./journal";

export const presenters = schema.puzzlerVersionPresenters;
export const publications = schema.puzzlerVersionPublications;
export const versions = schema.competitionVersions;
type DB = Pick<DrizzleDB, "select">;

export const revisionId = (revision: number | null) => (revision === null ? "original" : "r" + revision);
export function revisionNumber(id: string) {
  if (id === "original") return null;
  const n = Number(id.slice(1));
  if (!Number.isInteger(n) || n < 1 || n > 2147483647 || id !== "r" + n)
    throw new PuzzlerError("Unknown presentation revision", 404);
  return n;
}

export async function latestPublication(db: DB, digest: string) {
  const [current] = await db
    .select({ revision: publications.revision, generation: publications.generation })
    .from(publications)
    .where(eq(publications.versionDigest, digest))
    .orderBy(desc(publications.generation))
    .limit(1);
  return current ?? { revision: null, generation: 0 };
}

export async function requirePresenter(db: DB, digest: string, revision: number) {
  const [row] = await db
    .select()
    .from(presenters)
    .where(
      and(eq(presenters.versionDigest, digest), eq(presenters.revision, revision), isNull(presenters.discardedAt)),
    );
  if (!row) throw new PuzzlerError("Presentation revision unavailable for this version", 404);
  return row;
}

export async function loadPresenter(db: DB, digest: string, revision: number) {
  const row = await requirePresenter(db, digest, revision);
  const bytes = await readPayload(row.presenter);
  if (byteDigest(bytes) !== row.presenterDigest) throw new Error("Invalid retained presenter");
  return { program: bytes.toString("utf8"), digest: row.presenterDigest, rendererDigest: row.rendererDigest };
}
export type Presenter = Awaited<ReturnType<typeof loadPresenter>>;

/** Only deterministic code errors should consume a paid correction attempt.
 * Keep storage, lease checks and work on the original package outside. */
export class PresenterValidationError extends Error {}

export async function validatePresenter<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SandboxOperationalError) throw error;
    throw new PresenterValidationError(error instanceof Error ? error.message : "Invalid presentation");
  }
}
