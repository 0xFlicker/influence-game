import { beforeEach, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { werewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { cutInfluenceFixture } from "@influence/engine/house-cuts/fixtures";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { insertCanonicalEventRows, insertGame, insertOwner } from "./durable-run-test-utils";
import { loadHouseCutSource } from "../services/house-cut-source.js";
let db: DrizzleDB;
beforeEach(async () => { db = await setupTestDB(); });
async function fixture() {
  const id = "cut-source-game", slug = "cut-source-slug";
  const events = await werewolfResultsFixture("village", id);
  await db.insert(schema.games).values({ id, slug, gameKind: "werewolf", status: "completed", config: '{"visibility":"public"}' });
  await db.insert(schema.werewolfEvents).values(events.map(event => ({ gameId: id, sequence: event.sequence, event })));
  return { id, slug, events };
}
test("real loader supports direct Public and Unlisted reads, with audience isolation and no writes", async () => {
  const { id, slug, events } = await fixture();
  for (const visibility of ["public", "unlisted"]) {
    await db.update(schema.games).set({ config: JSON.stringify({ visibility }) }).where(eq(schema.games.id, id));
    const mystery = await loadHouseCutSource(db, slug, "mystery");
    const omni = await loadHouseCutSource(db, id, "omniscient");
    expect(mystery.game).toEqual({ id, slug, kind: "werewolf" });
    expect(mystery.hash).not.toBe(omni.hash);
    expect(JSON.stringify(mystery)).not.toMatch(/SECRET_|protectedId|attackTargetId|investigation|winnerIds/);
    expect(mystery.evidence.every(e => e.replayHref?.includes("audience=mystery"))).toBe(true);
  }
  expect((await db.select().from(schema.werewolfEvents).orderBy(asc(schema.werewolfEvents.sequence))).map(row => row.event)).toEqual(events);
  await expect(loadHouseCutSource(db, slug, "public")).rejects.toThrow("Choose mystery");
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, id));
  await expect(loadHouseCutSource(db, slug, "omniscient")).rejects.toThrow("unavailable");
});
test("missing, active and corrupt histories fail before any discovery", async () => {
  await expect(loadHouseCutSource(db, "missing", "mystery")).rejects.toThrow();
  const { id, events } = await fixture();
  await db.update(schema.games).set({ status: "in_progress" }).where(eq(schema.games.id, id));
  await expect(loadHouseCutSource(db, id, "omniscient")).rejects.toThrow("completed");
  await db.update(schema.games).set({ status: "completed" }).where(eq(schema.games.id, id));
  await db.delete(schema.werewolfEvents).where(eq(schema.werewolfEvents.sequence, events.length));
  await expect(loadHouseCutSource(db, id, "omniscient")).rejects.toThrow("complete");
});

test("Influence loader resolves verified durable moment links and keeps unanchored historical entries null", async () => {
  const { events, dialogue } = cutInfluenceFixture();
  const gameId = await insertGame(db, { id: events[0]!.gameId, slug: "cut-influence-anchors", status: "completed" });
  const ownerEpoch = await insertOwner(db, gameId);
  await insertCanonicalEventRows(db, gameId, ownerEpoch, events);
  const roundStart = events.find(event => event.type === "round.started" && event.round === 1)!;
  await db.insert(schema.transcripts).values([
    {
      gameId, round: dialogue[0]!.round, phase: dialogue[0]!.phase, text: dialogue[0]!.text,
      timestamp: dialogue[0]!.timestamp, scope: dialogue[0]!.scope, speakerPlayerId: dialogue[0]!.speakerPlayerId,
      entrySequence: 367, firstDurableEventSequence: roundStart.sequence, dialogueKind: dialogue[0]!.dialogueKind,
    },
    {
      gameId, round: dialogue[1]!.round, phase: dialogue[1]!.phase, text: dialogue[1]!.text,
      timestamp: dialogue[1]!.timestamp, scope: dialogue[1]!.scope, speakerPlayerId: dialogue[1]!.speakerPlayerId,
      entrySequence: 368, firstDurableEventSequence: null, dialogueKind: dialogue[1]!.dialogueKind,
    },
  ]);

  const source = await loadHouseCutSource(db, "cut-influence-anchors", "public");
  expect(source.evidence.find(entry => entry.id === "i:dialogue:367")?.replayHref)
    .toBe(`/games/cut-influence-anchors/replay/${roundStart.sequence}?cue=classic%3A367%3Adone`);
  expect(source.evidence.find(entry => entry.id === "i:dialogue:368")?.replayHref).toBeNull();
});
