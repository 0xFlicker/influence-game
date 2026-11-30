import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { ContextBuilder, GameState, Phase, TranscriptLogger, contextSourceHash } from "@influence/engine";
import { setupTestDB } from "./test-utils.js";

test("PostgreSQL JSONB recovery preserves tied tally context identity", async () => {
  const db = await setupTestDB();
  const game = new GameState([
    { id: "z", name: "Zoe" }, { id: "a", name: "Ada" },
    { id: "m", name: "Mira" }, { id: "b", name: "Bea" },
  ]);
  game.startRound();
  for (const player of game.getAlivePlayers()) game.recordVote(player.id, "m");
  game.tallyEmpowerVotes();
  const events = game.getCanonicalEvents();
  const [row] = await db.execute<{ events: typeof events }>(sql`SELECT ${JSON.stringify(events)}::jsonb AS events`);
  const restored = GameState.fromCanonicalEvents(row!.events);
  const context = (state: GameState) => new ContextBuilder(state, new TranscriptLogger(state), new Map(), 4)
    .buildPhaseContext("z", Phase.DIARY_ROOM).gameEventRecord!;
  const sourceHash = (state: GameState) => contextSourceHash({
    messages: [{ role: "user", content: JSON.stringify(context(state)) }],
    result: { kind: "text" },
    outputTokenLimit: 100,
  });
  expect(context(restored)).toEqual(context(game));
  expect(context(restored).find((line) => line.includes("Empower tally resolved")))
    .toContain("Mira=4, Zoe=0, Ada=0, Bea=0");
  expect(sourceHash(restored)).toBe(sourceHash(game));
});
