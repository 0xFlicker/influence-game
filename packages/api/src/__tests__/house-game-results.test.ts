import { storeFields } from "../services/payload-storage.js";
import {beforeEach,expect,test} from "bun:test";
import {eq, gt} from "drizzle-orm";
import {completedWerewolfResultsFixture as werewolfResultsFixture} from "@influence/engine/fixtures/werewolf-results";
import {schema,type DrizzleDB} from "../db/index.js";
import {setupTestDB} from "./test-utils.js";
import {createGameRoutes} from "../routes/games.js";
import {createWerewolfRoutes} from "../routes/werewolf.js";
import {
  hasHouseGameResults,
  readHouseGameResults,
  readHouseGameResultsRound,
  readHouseGameResultsSummary,
} from "../services/house-game-results.js";
import { discordRead } from "../game-mcp/discord-reads.js";
import type { DiscordGrant } from "../game-mcp/discord-turn.js";
import {createCompletedCanonicalEventFixture,createCanonicalEventFixture,withJuryWinner,insertCanonicalEventRows,insertOwner} from "./durable-run-test-utils.js";
import { Phase } from "@influence/engine";
import { readHouseGameRetrospective } from "../services/house-game-retrospective.js";
import { readInfluenceProductionSource } from "../services/influence-production-source.js";
import { getGameWatchState } from "../services/game-watch-state.js";
import { werewolfResultsFixture as outcomeOnlyWerewolfFixture } from "@influence/engine/fixtures/werewolf-results";
import { readWerewolfProductionSource } from "../services/werewolf-production-source.js";
import { loadWerewolfTrailerSnapshot } from "../services/werewolf-trailer-snapshot.js";
type WolfResponse = Extract<Awaited<ReturnType<typeof readHouseGameResults>>, {gameKind:"werewolf"}>;
let db:DrizzleDB;
beforeEach(async()=>{db=await setupTestDB();});
async function fixture(){
 const id="results-id",slug="results-slug",events=await werewolfResultsFixture("village",id);
 await db.insert(schema.games).values({id,slug,gameKind:"werewolf",status:"completed",config:'{"visibility":"public"}'});
 await db.insert(schema.werewolfEvents).values(events.map(event=>({gameId:id,sequence:event.sequence,event})));
 return {id,slug,events};
}
test("shared results route dispatches before Influence guard; anonymous Public and Unlisted work",async()=>{
 const {id,slug,events}=await fixture(),app=createGameRoutes(db);
 for(const visibility of ["public","unlisted"]){
  await db.update(schema.games).set({config:JSON.stringify({visibility})}).where(eq(schema.games.id,id));
  for(const key of [id,slug]){
   const response=await app.request(`/api/games/${key}/results`);expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("private, no-store");
   const body=await response.json() as WolfResponse;expect(body.gameKind).toBe("werewolf");expect(body.results.outcome.faction).toBe("village");expect(body.results.players).toHaveLength(6);
   const encoded=JSON.stringify(body);for(const secret of ["SECRET_SEED","SECRET_THINKING","SECRET_STRATEGY","SECRET_PACK"])expect(encoded).not.toContain(secret);
  }
 }
 expect((await db.select().from(schema.werewolfEvents)).map(r=>r.event)).toHaveLength(events.length);
 expect(await db.select().from(schema.gameResults)).toHaveLength(0);
 // Other Influence APIs keep their own kind guard.
 expect((await app.request(`/api/games/${id}/transcript`)).status).toBe(409);
 const body=await (await app.request(`/api/games/${id}/results`)).json() as WolfResponse;
 await db.update(schema.games).set({hiddenAt:new Date().toISOString()}).where(eq(schema.games.id,id));
 expect((await app.request(`/api/games/${id}/results`)).status).toBe(404);
 expect((await createWerewolfRoutes(db).request(body.results.players[0]!.avatarUrl)).status).toBe(404);
 await db.update(schema.games).set({hiddenAt:null,config:'{"visibility":"invalid"}'}).where(eq(schema.games.id,id));
 expect((await app.request(`/api/games/${id}/results`)).status).toBe(404);
});
test("results lifecycle never converts active, stopped or corrupt games into an outcome",async()=>{
 const {id,events}=await fixture(),app=createGameRoutes(db);
 const outcome=events.find(event=>event.type === "werewolf.completed")!;
 await db.delete(schema.werewolfEvents).where(gt(schema.werewolfEvents.sequence,outcome.sequence - 1));
 for(const status of ["waiting","in_progress","cancelled","suspended"] as const){
  await db.update(schema.games).set({status}).where(eq(schema.games.id,id));
  const res=await app.request(`/api/games/${id}/results`);expect(res.status).toBe(409);const body=await res.json();expect(body).toMatchObject({status:"not_completed",gameStatus:status});expect(body).not.toHaveProperty("results");
 }
 await db.update(schema.games).set({status:"completed"}).where(eq(schema.games.id,id));
 await db.insert(schema.werewolfEvents).values(events.filter(event=>event.sequence>=outcome.sequence).map(event=>({gameId:id,sequence:event.sequence,event})));
 await db.delete(schema.werewolfEvents).where(eq(schema.werewolfEvents.sequence,events.length));
 const res=await app.request(`/api/games/${id}/results`);expect(res.status).toBe(409);expect(await res.json()).toMatchObject({status:"unavailable"});
 expect((await app.request('/api/games/missing/results')).status).toBe(404);
});
test("Influence keeps its existing results payload with a House kind discriminator",async()=>{
 await db.insert(schema.games).values({id:"influence",slug:"influence",status:"completed",config:'{"visibility":"unlisted"}'});
 await db.insert(schema.gameResults).values({id:"influence-result",gameId:"influence",winnerId:null,roundsPlayed:1,finishedAt:new Date().toISOString(),tokenUsage:JSON.stringify({promptTokens:0,completionTokens:0,totalTokens:0,estimatedCost:0})});
 const owner=await insertOwner(db,"influence");
 await insertCanonicalEventRows(db,"influence",owner,createCompletedCanonicalEventFixture("influence"));
 const response=await createGameRoutes(db).request('/api/games/influence/results');
 expect(response.status).toBe(200);const body=await response.json();expect(body).toMatchObject({gameKind:"influence"});expect(body).toHaveProperty("results.availability");
});

test("completed Influence without retrospectives retains results, retrospective reads and Studio source", async () => {
 const id = "no-retrospective";
 await db.insert(schema.games).values({id,slug:id,status:"completed",config:'{"visibility":"public"}'});
 await db.insert(schema.gamePlayers).values(["atlas","echo","mira","nyx"].map(playerId => ({id:playerId,gameId:id,persona:JSON.stringify({name:playerId,personality:"Fixture"}),agentConfig:"{}"})));
 const events = withJuryWinner(createCanonicalEventFixture(id), "atlas");
 await insertCanonicalEventRows(db,id,await insertOwner(db,id),events);
 const response = await createGameRoutes(db).request(`/api/games/${id}/results`);
 expect(response.status).toBe(200);
 const body = await response.json();
 expect(body).toMatchObject({gameKind:"influence",retrospective:{status:"unavailable",requiredStatements:0}});
 expect(body).toMatchObject({results:{summary:{winner:{id:"atlas"}}}});
 const page = await readHouseGameRetrospective(db,{gameIdOrSlug:id});
 expect(page.progress).toMatchObject({status:"unavailable",requiredStatements:0});
 expect(page.statements).toEqual([]);
 expect(page.recovery).toBeNull();
 expect(page.pollCursor).toBeNull();
 const source = await readInfluenceProductionSource(db,id);
 expect(source.catalog.moments.some(moment => moment.purpose === "retrospective")).toBe(false);
 expect((await getGameWatchState(db,id))?.retrospective).toMatchObject({status:"unavailable",requiredStatements:0});
});

test("rules-v7 Werewolf without retrospectives retains results, Studio and trailer reads", async () => {
 const id = "no-retrospective-v7", events = await outcomeOnlyWerewolfFixture("saved",id);
 const first = events[0]!;
 if (first.type !== "werewolf.started") throw new Error("Expected start event");
 first.payload.config.rulesVersion = 7;
 await db.insert(schema.games).values({id,slug:id,gameKind:"werewolf",status:"completed",startedAt:"2026-10-01T00:00:00.000Z",config:'{"visibility":"public"}'});
 await db.insert(schema.werewolfEvents).values(events.map(event=>({gameId:id,sequence:event.sequence,event})));
 const response = await createGameRoutes(db).request(`/api/games/${id}/results`);
 expect(response.status).toBe(200);
 expect(await response.json()).toMatchObject({gameKind:"werewolf",retrospective:{status:"unavailable",requiredStatements:0}});
 const page = await readHouseGameRetrospective(db,{gameIdOrSlug:id});
 expect(page.progress).toMatchObject({status:"unavailable",requiredStatements:0});
 expect(page.statements).toEqual([]);
 expect((await readWerewolfProductionSource(db,id,{audience:"mystery",thinking:false})).catalog.moments.length).toBeGreaterThan(0);
 await db.insert(schema.houseCutJobs).values(await storeFields({gameId:id,audience:"mystery",status:"ready",publication:{version:"v1",audience:"mystery",cuts:[]}}, {"source":"json-gzip","journal":"json-gzip","publication":"json-gzip"}));
 expect(await loadWerewolfTrailerSnapshot(db,id)).toBeDefined();
});

test.each(["phase", "started", "statements"] as const)("completed Influence with an unfinished retrospective (%s) is still invalid", async stage => {
 const id = `unfinished-${stage}`, events = createCompletedCanonicalEventFixture(id);
 const boundary = stage === "phase" ? events.find(event => event.phase === Phase.RETROSPECTIVE)!
  : stage === "started" ? events.find(event => event.type === "retrospective.started")!
  : events.filter(event => event.type === "retrospective.statement_recorded").at(-1)!;
 await db.insert(schema.games).values({id,slug:id,status:"completed",config:'{}'});
 await insertCanonicalEventRows(db,id,await insertOwner(db,id),events.filter(event => event.sequence <= boundary.sequence));
 const response = await createGameRoutes(db).request(`/api/games/${id}/results`);
 expect(response.status).toBe(409);
 expect(await response.json()).toMatchObject({status:"unavailable"});
 await expect(readHouseGameRetrospective(db,{gameIdOrSlug:id})).rejects.toThrow("unavailable or invalid");
});

test("compact summary, selected-round/day, link availability and paginated Discord reads match full results for Influence and Werewolf", async () => {
  const grant: DiscordGrant = {
    discordId: "123456789012345678",
    guildId: "123456789012345679",
    channelId: "123456789012345680",
    messageId: "123456789012345681",
    kind: "room",
    connectionId: "conn-1",
    userId: "user-1",
    publicId: "pub-1",
    lane: "room",
    expires: Date.now() + 60_000,
  };
  const secret = "test-discord-secret-key-at-least-32-bytes";

  // 1. Influence completed game
  const infId = "inf-w18-parity";
  await db.insert(schema.games).values({ id: infId, slug: infId, status: "completed", config: '{"visibility":"public"}' });
  const owner = await insertOwner(db, infId);
  await insertCanonicalEventRows(db, infId, owner, createCompletedCanonicalEventFixture(infId));

  const infFull = await readHouseGameResults(db, infId);
  const infSummary = await readHouseGameResultsSummary(db, infId);
  expect(infFull.ok && infFull.gameKind === "influence").toBe(true);
  expect(infSummary.ok && infSummary.gameKind === "influence").toBe(true);
  expect(await hasHouseGameResults(db, infId)).toBe(true);
  if (!infFull.ok || infFull.gameKind !== "influence" || !infSummary.ok || infSummary.gameKind !== "influence") throw new Error("Expected Influence results");

  expect(infSummary.results.summary).toEqual(infFull.results.summary);
  expect(infSummary.results.players).toEqual(infFull.results.players);
  expect(infSummary.results.eliminationOrder).toEqual(infFull.results.eliminationOrder);
  expect(infSummary.results.rounds).toEqual(
    infFull.results.rounds.map((r) => ({
      round: r.round,
      empowered: r.canonicalFacts.roundFacts.standardVote.empowered,
      format: r.formatRecap?.selectedFormatId ?? null,
      eliminations: infFull.results.eliminationOrder.filter((e) => e.round === r.round),
    })),
  );
  for (const expectedRound of infFull.results.rounds) {
    const roundRead = await readHouseGameResultsRound(db, infId, expectedRound.round);
    expect(roundRead.ok && roundRead.gameKind === "influence" && roundRead.round).toEqual(expectedRound);
    const discordRound = await discordRead(db, grant, secret, "read_results", { game: infId, round: expectedRound.round }) as { round: unknown };
    expect(discordRound.round).toEqual(expectedRound);
  }
  const discordInfSummary = await discordRead(db, grant, secret, "read_results", { game: infId }) as { rounds: unknown; summary: unknown };
  expect(discordInfSummary.summary).toEqual(infFull.results.summary);
  expect(discordInfSummary.rounds).toEqual(infSummary.results.rounds);
  expect(await discordRead(db, grant, secret, "resolve_house_link", { url: `https://thehouse.game/games/${infId}/results` })).toMatchObject({
    status: "found",
    kind: "game",
    reference: infId,
  });

  // 2. Werewolf multi-entry day (disagreement has 1 night + 8 vote checkpoints on day 1 -> tests pagination across 2 pages)
  const wwId = "ww-w18-parity";
  const wwEvents = await werewolfResultsFixture("disagreement", wwId, 1);
  await db.insert(schema.games).values({ id: wwId, slug: wwId, gameKind: "werewolf", status: "completed", config: '{"visibility":"public"}' });
  await db.insert(schema.werewolfEvents).values(wwEvents.map((event) => ({ gameId: wwId, sequence: event.sequence, event })));

  const wwFull = await readHouseGameResults(db, wwId);
  const wwSummary = await readHouseGameResultsSummary(db, wwId);
  expect(wwFull.ok && wwFull.gameKind === "werewolf").toBe(true);
  expect(wwSummary.ok && wwSummary.gameKind === "werewolf").toBe(true);
  expect(await hasHouseGameResults(db, wwId)).toBe(true);
  if (!wwFull.ok || wwFull.gameKind !== "werewolf" || !wwSummary.ok || wwSummary.gameKind !== "werewolf") throw new Error("Expected Werewolf results");

  expect(wwSummary.results.outcome).toEqual(wwFull.results.outcome);
  expect(wwSummary.results.players).toEqual(wwFull.results.players);
  expect(wwSummary.results.rounds).toEqual(
    wwFull.results.recap.map((entry) => ({
      day: entry.day,
      kind: entry.kind,
      source: entry.source,
      eliminatedId: entry.kind === "night" ? entry.result.killedId : entry.result.eliminatedId,
      ...(entry.kind === "night" && entry.result.snipe?.killedId ? { snipeKilledId: entry.result.snipe.killedId } : {}),
    })),
  );

  // Paginate through all day-1 entries via Discord read_results and prove zero lost entries
  const collected: unknown[] = [];
  let nextAfter: number | null = 0;
  let pages = 0;
  while (nextAfter !== null) {
    const page = await discordRead(db, grant, secret, "read_results", {
      game: wwId,
      round: 1,
      ...(nextAfter > 0 ? { after: nextAfter } : {}),
    }) as { entries: unknown[]; nextAfter: number | null };
    collected.push(...page.entries);
    nextAfter = page.nextAfter;
    pages += 1;
  }
  expect(pages).toBeGreaterThanOrEqual(2);
  expect(collected).toEqual(wwFull.results.recap.filter((entry) => entry.day === 1));

  // Hidden games remain denied across summary, round, and availability checks
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, wwId));
  expect(await hasHouseGameResults(db, wwId)).toBe(false);
  expect(await readHouseGameResultsSummary(db, wwId)).toMatchObject({ ok: false, status: "not_found" });
  expect(await readHouseGameResultsRound(db, wwId, 1)).toMatchObject({ ok: false, status: "not_found" });
}, 30_000);
