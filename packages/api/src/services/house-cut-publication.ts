import { loadPayloads } from "./payload-storage.js";
import { and, eq, or } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame } from "./game-visibility.js";
import { readHouseGameTitles } from "./house-game-access.js";
import { hydrateInfluencePublicationReplayHrefs, type HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import type { CutSource } from "@influence/engine/house-cuts/source";
import { loadHouseCutSource } from "./house-cut-source.js";

/** Read-only. Never starts generation or returns candidate/provider diagnostics. */
export async function readHouseCuts(db: DrizzleDB, idOrSlug: string, audience?: string): Promise<HouseCutsResponse | null> {
  const [game] = await db.select().from(schema.games).where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)));
  if (!game || !isViewerGame(game)) return null;
  const chosen = audience ?? (game.gameKind === "werewolf" ? "mystery" : "public");
  if (game.gameKind === "werewolf" ? chosen !== "mystery" && chosen !== "omniscient" : chosen !== "public") return null;
  const [[job], title] = await Promise.all([
    loadPayloads(db.select({ status: schema.houseCutJobs.status, publication: schema.houseCutJobs.publication }).from(schema.houseCutJobs)
      .where(and(eq(schema.houseCutJobs.gameId, game.id), eq(schema.houseCutJobs.audience, chosen as CutSource["audience"])))),
    readHouseGameTitles(db, [game.id]).then(titles => titles.get(game.id)),
  ]);
  let publication = job?.publication ?? null;
  if (
    game.gameKind === "influence"
    && game.status === "completed"
    && chosen === "public"
    && publication
    && publication.cuts.some(cut => cut.replayHref === null && cut.sourceRefs.length > 0)
  ) {
    try {
      const source = await loadHouseCutSource(db, game.id, "public");
      publication = hydrateInfluencePublicationReplayHrefs(publication, source);
    } catch {
      // Preserve previously published cuts as-is when canonical anchor verification is unavailable.
    }
  }
  return { game: { id: game.id, slug: game.slug, ...(title ? { title } : {}), kind: game.gameKind as "werewolf" | "influence" },
    audience: chosen as CutSource["audience"], status: publication ? "ready" : job?.status === "failed" ? "failed" : job ? "pending" : "not_prepared",
    publication };
}
