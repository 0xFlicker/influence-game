import { eq } from "drizzle-orm";
import { resolveProviderManifest, DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { resultFromRanking } from "@influence/engine/competitions/result";
import { schema, type DrizzleDB } from "../db";
import { counter } from "../competition-authoring/workbench/test-counter";
import { packAuthorDraft, type SourceDraft } from "../services/competitions/authoring/author-contract";
import { fixtureDesign, fixtureAudit } from "../services/competitions/authoring/test-fixtures";
import { competitionRepositoryRoot, compileAndInstall } from "../services/competitions/portable-jobs";
import { parsePortablePackage } from "../services/competitions/portable-package";
import { restoreCompetitionPackage } from "../services/competitions/package-storage";
import { storePayload } from "../services/payload-storage";
import { claimPuzzler, commit } from "../services/puzzler/journal";
import {
  createPackageMatch,
  initializePackageMatch,
  loadPackageAdmission,
  loadPackageMatch,
} from "../services/puzzler/package-runtime";
import { readPuzzlerSceneSource } from "../services/puzzler/scene-source";
import { authoredCommission } from "../services/competitions/authoring/package";
import { presentationOverlay } from "../services/puzzler/author-presentation";

export function updatedDraft(draft: SourceDraft, label: string) {
  const updated = presentationOverlay(draft);
  const entry = updated.sourceFiles.at(-1)!;
  entry.content = entry.content.replace(
    "return scenes;",
    "return scenes.map(scene => ({...scene, title:" + JSON.stringify(label) + "}));",
  );
  return updated;
}

/** Synthetic contract and two retained events, confined to the disposable test DB. */
export async function createRecordedGame(db: DrizzleDB, actorId: string, slug = "counter") {
  const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
  const draft = {
    entries,
    sourceFiles: [
      { path: "game.ts", content: counter },
      ...Object.entries(entries).map(([role, path]) => ({
        path,
        content: `import { modules } from "./game"; export default modules.${role};`,
      })),
    ],
  };
  const outcome = { kind: "ranking" } as const;
  const bytes = await packAuthorDraft(
    competitionRepositoryRoot,
    slug,
    { seatCount: 4, backgroundId: defaultCompetitionBackgroundId, brief: "Test counting", outcome },
    fixtureDesign,
    fixtureAudit,
    draft,
  );
  const versionDigest = await compileAndInstall(
    db,
    actorId,
    parsePortablePackage(bytes),
    await storePayload<Buffer>(bytes, "binary"),
  );
  const commission = authoredCommission({ outcome, consequence: { kind: "record_result" } }, fixtureDesign);
  const roster = ["p1", "p2", "p3", "p4"];
  const model = DEFAULT_MODEL_CATALOG_ID;
  const providerRoute = resolveProviderManifest([{ catalogId: model }])[0]!;
  const seats = roster.map((id) => ({
    id,
    model,
    providerRoute,
    name: id,
    agentProfileId: null,
    ownerId: actorId,
    avatarUrl: null,
    fullBodyReferenceUrl: null,
    headPosition: null,
    portraitCrop: null,
  }));
  const artifact = await restoreCompetitionPackage(db, versionDigest, "qualification");
  try {
    const gameId = await createPackageMatch(db, actorId, crypto.randomUUID(), artifact, {
      sdk: 3,
      purpose: "qualification",
      seats,
      initialize: { roster, seed: "fixture", commission, config: { tokenValue: 2 } },
    });
    const { input } = await loadPackageAdmission(db, gameId);
    const deadline = Date.now() + 60_000;
    const [game] = await db
      .select({ config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, gameId));
    await db
      .update(schema.games)
      .set({
        status: "in_progress",
        config: JSON.stringify({ ...JSON.parse(game!.config), executionDeadlineMs: deadline }),
      })
      .where(eq(schema.games.id, gameId));
    await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId));
    const epoch = await claimPuzzler(db, gameId, {});
    await initializePackageMatch({
      db,
      gameId,
      epoch,
      input,
      artifact,
      deadline,
      signal: new AbortController().signal,
    });
    const { row, checkpoint } = await loadPackageMatch(db, gameId);
    const result = { orderedPlayerIds: roster, outcome: resultFromRanking(roster, roster, outcome) };
    await commit(db, gameId, epoch, row.head, checkpoint, { kind: "result", result, commission });
    const source = await readPuzzlerSceneSource(db, gameId, { kind: "combined" }, artifact);
    return { gameId, versionDigest, source, draft };
  } finally {
    await artifact.dispose();
  }
}
