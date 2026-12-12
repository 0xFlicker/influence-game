import { afterEach, expect, test } from "bun:test";
import { asc } from "drizzle-orm";
import { Hono } from "hono";
import { schema } from "../db";
import { createSessionToken, type AuthEnv } from "../middleware/auth";
import { createPuzzlerRoutes } from "../routes/puzzler";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library";
import {
  downloadPortablePackage,
  importPortablePackage,
  runNextPortablePackageJob,
  readPortablePackageJob,
} from "../services/competitions/portable-jobs";
import { archiveWithPresenter, parsePortablePackage } from "../services/competitions/portable-package";
import { insertPresenter, preparePresenter, storePresenter } from "../services/puzzler/presenters";
import { runReplayJob } from "../services/puzzler/replay-jobs";
import { listPresentationRevisions, type PresentationReview } from "../services/puzzler/revisions";
import type { PuzzlerSceneSource } from "../services/puzzler/scene-source";
import { createRecordedGame, updatedDraft } from "./puzzler-presenter-fixture";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const original = process.env.JWT_SECRET;
afterEach(() => {
  if (original === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = original;
});

async function setup() {
  const db = await setupTestDB();
  process.env.JWT_SECRET = "puzzler-test-session";
  const actor = crypto.randomUUID(),
    guest = crypto.randomUUID();
  await db.insert(schema.users).values([{ id: actor }, { id: guest }]);
  await grantTestAuthority(db, actor, ["manage_competitions"]);
  await grantTestAuthority(db, guest, ["manage_games"]);
  const app = new Hono<AuthEnv>().route("/", createPuzzlerLibraryRoutes(db)).route("/", createPuzzlerRoutes(db));
  const headers = { Authorization: "Bearer " + (await createSessionToken(actor)) };
  const guestHeaders = { Authorization: "Bearer " + (await createSessionToken(guest)) };
  const target = (id: string) => "/api/admin/puzzler/matches/" + id + "/presentation-revisions";
  const change = (id: string, input: PresentationReview, action = "publish") =>
    app.request(target(id) + "/" + action, { method: "POST", body: JSON.stringify(input), headers });
  const read = async (id: string, ref = "published", audience = "combined") => {
    const url = "/api/puzzler/" + id + "/source?" + new URLSearchParams({ audience, revision: ref });
    const response = await app.request(url, { headers });
    return response;
  };
  const picture = async (id: string, ref?: string, audience?: string) => {
    const response = await read(id, ref, audience);
    expect(response.status).toBe(200);
    return (await response.json()) as PuzzlerSceneSource;
  };
  const events = () =>
    db
      .select()
      .from(schema.puzzlerEvents)
      .orderBy(asc(schema.puzzlerEvents.gameId), asc(schema.puzzlerEvents.sequence));
  return { db, actor, app, guestHeaders, target, change, read, picture, events };
}

test("a reviewed publication applies across the version, survives a cold read and preserves prior cuts, other versions and the journal", async () => {
  const { db, actor, app, guestHeaders, target, change, read, picture, events } = await setup();
  const { gameId, versionDigest, source, draft } = await createRecordedGame(db, actor);
  const second = await createRecordedGame(db, actor);
  const other = await createRecordedGame(db, actor, "other");
  expect(second.versionDigest).toBe(versionDigest);
  expect(other.versionDigest).not.toBe(versionDigest);
  const accepted = await events();
  expect((await app.request(target(gameId))).status).toBe(401);
  expect((await app.request(target(gameId), { headers: guestHeaders })).status).toBe(403);
  const write = async (label: string) => {
    const compiled = await preparePresenter(db, versionDigest, updatedDraft(draft, label));
    const data = await storePresenter(compiled, "original");
    return db.transaction((tx) => insertPresenter(tx, { ...data, actorId: actor, versionDigest, label }));
  };
  expect(await write("Token count")).toBe(1);
  expect(await write("Other edit")).toBe(2);
  const cold = async (id: string, ref: string, audience?: string) => {
    expect((await read(id, ref, audience)).status).toBe(202);
    expect((await read(id, ref, audience)).status).toBe(202);
    expect(await runReplayJob(db)).toBe(true);
    expect(await runReplayJob(db)).toBe(false);
    return picture(id, ref, audience);
  };
  const proposal = await cold(gameId, "r1");
  const alternate = await cold(gameId, "r2");
  const narrow = await cold(gameId, "r1", "public");
  expect(narrow.sourceDigest).not.toBe(proposal.sourceDigest);
  expect((await read(gameId, narrow.sourceDigest)).status).toBe(404);
  expect((await picture(gameId)).sourceDigest).toBe(source.sourceDigest);
  const review = {
    expectedVersionDigest: versionDigest,
    revisionId: "r1",
    expectedGeneration: 0,
    sourceDigest: proposal.sourceDigest,
  };
  expect((await change(other.gameId, review)).status).toBe(409);
  expect((await change(second.gameId, review)).status).toBe(409);
  expect((await change(gameId, { ...review, sourceDigest: narrow.sourceDigest })).status).toBe(409);
  expect((await change(gameId, review)).status).toBe(200);
  const newer = { ...review, revisionId: "r2", sourceDigest: alternate.sourceDigest };
  expect((await change(gameId, newer)).status).toBe(409);
  expect((await picture(gameId)).sourceDigest).toBe(proposal.sourceDigest);
  expect(await picture(gameId, source.sourceDigest)).toEqual(source);
  expect(await picture(other.gameId)).toEqual(other.source);
  const next = await cold(second.gameId, "published");
  expect(next.moments[0]!.scene.title).toBe("Token count");
  expect(next.moments.at(-1)?.result).toEqual(second.source.moments.at(-1)?.result);
  expect((await change(gameId, { ...newer, expectedGeneration: 1 }, "discard")).status).toBe(200);
  expect((await read(gameId, "r2")).status).toBe(404);
  expect(await picture(gameId, alternate.sourceDigest)).toEqual(alternate);
  const restore = {
    ...review,
    expectedGeneration: 1,
    sourceDigest: second.source.sourceDigest,
    revisionId: "original",
  };
  const race = await Promise.all([change(second.gameId, restore), change(second.gameId, restore)]);
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await picture(gameId)).toEqual(source);
  expect(await picture(second.gameId)).toEqual(second.source);
  expect((await change(gameId, { ...review, expectedGeneration: 2 }, "discard")).status).toBe(409);
  expect(await events()).toEqual(accepted);
  expect(await db.select().from(schema.puzzlerTurns)).toHaveLength(0);
}, 30_000);

test("an editable export installs the exact rules and an unpublished presenter, including on a clean destination", async () => {
  const { db, actor, change, read, picture } = await setup();
  const { gameId, versionDigest, draft } = await createRecordedGame(db, actor);
  const original = await downloadPortablePackage(db, versionDigest);
  const compiled = await preparePresenter(db, versionDigest, updatedDraft(draft, "Round score"));
  const data = await storePresenter(compiled, "original");
  await db.transaction((tx) => insertPresenter(tx, { ...data, actorId: actor, versionDigest, label: "Score" }));
  expect((await read(gameId, "r1")).status).toBe(202);
  expect(await runReplayJob(db)).toBe(true);
  const { sourceDigest } = await picture(gameId, "r1");
  const review = { expectedVersionDigest: versionDigest, revisionId: "r1", expectedGeneration: 0, sourceDigest };
  expect((await change(gameId, review)).status).toBe(200);
  const { bytes } = await downloadPortablePackage(db, versionDigest);
  const pkg = parsePortablePackage(bytes);
  expect(pkg.baseDigest).toBe(parsePortablePackage(original.bytes).sourceDigest);
  expect(pkg.presenter).toEqual(compiled.file);
  expect(pkg.sourceDigest).not.toBe(pkg.baseDigest);
  const target = await setup();
  const install = async (archive: Uint8Array) => {
    const request = await importPortablePackage(target.db, target.actor, archive);
    await runNextPortablePackageJob(target.db, request.id);
    return readPortablePackageJob(target.db, request.id);
  };
  const invalid = archiveWithPresenter(pkg, { path: compiled.file.path, content: "export default {};" });
  expect((await install(invalid)).stage).toBe("failed");
  expect(await target.db.select().from(schema.competitionVersions)).toHaveLength(0);
  const job = await install(bytes);
  expect(job).toMatchObject({ stage: "ready", versionDigest });
  expect((await install(bytes)).id).toBe(job.id);
  expect((await install(original.bytes)).versionDigest).toBe(versionDigest);
  expect(await target.db.select().from(schema.competitionVersions)).toHaveLength(1);
  expect(await target.db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(1);
  expect(await target.db.select().from(schema.puzzlerVersionPublications)).toHaveLength(0);
  expect(await target.db.select().from(schema.games)).toHaveLength(0);
  expect((await downloadPortablePackage(target.db, versionDigest)).bytes).toEqual(original.bytes);
  const imported = await createRecordedGame(target.db, target.actor);
  expect(await listPresentationRevisions(target.db, imported.gameId)).toMatchObject({
    active: "original",
    generation: 0,
  });
  expect((await target.read(imported.gameId, "r1")).status).toBe(202);
  expect(await runReplayJob(target.db)).toBe(true);
  expect((await target.picture(imported.gameId, "r1")).moments[0]!.scene.title).toBe("Round score");
}, 30_000);
