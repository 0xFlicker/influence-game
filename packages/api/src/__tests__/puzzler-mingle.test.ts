import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { MingleDecision } from "@influence/engine/competitions/communication";
import { schema } from "../db";
import { readAudioSource } from "../services/audio-source";
import { captureDecision, claimPuzzler, verifiedJson } from "../services/puzzler/journal";
import { readMingleReport } from "../services/puzzler/mingle-report";
import {
  loadPackageMatch, preparePackageDecision, submitPackageDecision, validatePackageDecision, verifyPackageHistory,
} from "../services/puzzler/package-runtime";
import { readFeedbackExample, readPuzzlerSceneSource } from "../services/puzzler/scene-source";
import { startMingleTest } from "./puzzler-mingle-fixture";
import { setupTestDB } from "./test-utils";

test("Mingle survives a worker change mid-vote and replays each cast and scoped transcript from the journal", async () => {
  const db = await setupTestDB();
  const { run, dispose } = await startMingleTest(db);
  const { gameId, artifact } = run;
  try {
    const current = async () => (await loadPackageMatch(db, gameId)).checkpoint.director.mingle!;
    const next = async () => {
      const plan = await preparePackageDecision(run);
      if (!plan?.mingle) throw new Error("Expected a Mingle decision");
      return plan;
    };
    const restart = async () => {
      const pending = await next();
      const before = await current();
      await db.update(schema.gameRunOwners).set({ expiresAt: new Date(0).toISOString() }).where(eq(schema.gameRunOwners.gameId, gameId));
      run.epoch = await claimPuzzler(db, gameId, {});
      await verifyPackageHistory(run);
      expect(await next()).toEqual(pending);
      expect(await current()).toEqual(before);
    };
    const play = async (actor: string, decision: MingleDecision) => {
      const plan = await next();
      expect(plan.actorId).toBe(actor);
      await validatePackageDecision(run, plan, decision);
      await submitPackageDecision(run, plan, decision, decision.kind === "speech" ? "I need that key." : "Private choice");
      return plan;
    };
    const line = (text: string, addressedPlayerId: string | null, whisperTo: string | null = null) =>
      ({ kind: "speech", text, addressedPlayerId, replyTo: null, whisperTo } as const);
    const initial = await next();
    const [a, b, c, d] = (await current()).waiting as [string, string, string, string];
    expect(initial.actorId).toBe(a);
    expect(initial.tools.map(t => t.id)).toEqual(["peek"]);
    for (const bad of [{}, { kind: "reply", accept: true }, { kind: "pass", text: "oops" },
      { kind: "lookup", toolId: "other", input: {} }, { kind: "lookup", toolId: "peek", input: { actorId: b } },
      line("No such whisper", b, b)]) {
      await expect(validatePackageDecision(run, initial, bad)).rejects.toThrow();
    }
    const query = { kind: "lookup", toolId: "peek", input: {} };
    await submitPackageDecision(run, initial, query);
    await submitPackageDecision(run, initial, query);
    const second = await next();
    expect(second.queryCount).toBe(1);
    await submitPackageDecision(run, second, query);
    await expect(validatePackageDecision(run, await next(), query)).rejects.toThrow();
    expect((await current()).actions).toBe(0);
    await play(a, line("Anyone have a key?", b));
    await restart(); // Directed reply has priority over ordinary rotation.
    await play(b, { kind: "whisper", playerId: a });
    await restart(); // The invitation must finish before the next action.
    const answer = await play(a, { kind: "reply", accept: true });
    expect(answer.context).toEqual(initial.context);
    // Deliberately repeat the public line. Identity and audience determine audio visibility.
    await play(b, line("Anyone have a key?", a, a));
    const leave = await play(a, { kind: "breakaway", playerId: b });
    expect(leave.input.dialogue[1]).toMatchObject({ channel: "whisper", text: "Anyone have a key?", audience: [b, a] });
    await play(b, { kind: "reply", accept: true });
    await play(a, line("Only our pair heard this", b));
    const group = (await current()).groups.find(g => g.members.includes(a))!;
    const join = await play(c, { kind: "join", groupId: group.id });
    expect(JSON.stringify(join)).not.toContain("Only our pair heard this");
    expect(join.input.dialogue).toHaveLength(1);
    expect(join.mingle!.notices.map(n => n.kind)).toEqual(["movement"]);

    // Capture the first vote and replace the worker before committing it.
    const vote = { kind: "vote", approve: true } as const;
    const frozen = await next();
    const { row } = await loadPackageMatch(db, gameId);
    const inputHash = canonicalDigest(frozen);
    await captureDecision(db, gameId, run.epoch, row.head, { slot: frozen.slot, inputHash, candidateHash: canonicalDigest(vote) },
      await verifiedJson({ candidate: vote, inputHash }));
    const priorRun = { ...run };
    await restart();
    await expect(submitPackageDecision(priorRun, frozen, vote)).rejects.toThrow("owner lease lost");
    await submitPackageDecision(run, frozen, vote);
    await submitPackageDecision(run, frozen, vote);
    await verifyPackageHistory(run);
    const lastBallot = await play(b, vote);
    expect(lastBallot.input.opportunity.instructions).not.toContain("yes");
    expect((await current()).actions).toBe(6);
    expect((await current()).groups.find(g => g.id === group.id)?.members).toEqual([a, b, c]);
    await play(d, { kind: "pass" });
    await play(b, line("Welcome to the group", c));
    const afterJoin = await play(c, { kind: "pass" });
    expect(afterJoin.input.dialogue.map(item => item.text)).toEqual(["Anyone have a key?", "Welcome to the group"]);
    expect(afterJoin.mingle!.notices).toContainEqual(expect.objectContaining({ kind: "tally", yes: 2, no: 0 }));
    for (let i = 0; i < 4 && !(await current()).endReason; i++) await submitPackageDecision(run, await next(), { kind: "pass" });
    expect((await current()).endReason).toBe("silence");
    expect(await preparePackageDecision(run)).toBeNull();
    await verifyPackageHistory(run);
    const final = await loadPackageMatch(db, gameId);
    expect(final.checkpoint.rule.revision).toBe(2);
    expect(final.checkpoint.phase).toBeNull();
    expect(final.row.status).toBe("completed");

    const { phases } = await readMingleReport(db, gameId);
    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({
      start: "shared", endReason: "silence", breakawayAttempts: 1, whisperAttempts: 1, roomsWithExchanges: 1,
      invitationsAccepted: [
        { kind: "whisper", action: 2, distinctSpeakersAfterAcceptance: 1 },
        { kind: "breakaway", action: 4, distinctSpeakersAfterAcceptance: 2 },
      ],
    });
    expect(phases[0]!.replies[0]).toEqual({ action: 1, interveningActions: 0, spokeInSameRoom: false });
    expect(phases[0]!.openings.find(o => o.playerId === d)?.interveningActions).toBe(6);
    expect(JSON.stringify(phases)).not.toContain("Only our pair heard this");
    expect(JSON.stringify(phases)).not.toContain("approve");

    const combined = await readPuzzlerSceneSource(db, gameId, { kind: "combined" }, artifact);
    const publicView = await readPuzzlerSceneSource(db, gameId, { kind: "public" }, artifact);
    const guest = await readPuzzlerSceneSource(db, gameId, { kind: "seat", playerId: c }, artifact);
    expect(combined.moments.flatMap(m => m.speech ? [m.speech.participants] : [])).toEqual([run.input.initialize.roster, [b, a], [a, b], [a, b, c]]);
    expect(JSON.stringify(combined)).not.toContain("Private choice");
    expect(guest.moments.flatMap(m => m.speech ? [m.speech.previousSpeakerId] : [])).toEqual([null, null]);
    expect(guest.moments.map(m => m.id)).toEqual(["seat-1-1", "seat-2-1", "seat-3-1", "seat-4-1", "seat-5-1", "seat-7-1"]);
    expect(publicView.moments.map(m => m.scene.kind)).toEqual(["rules", "conversation", "play", "play", "results"]);
    expect(publicView.moments[2]!.movement).toEqual({ players: [a, b], members: [a, b] });
    expect(publicView.moments[3]!.movement).toEqual({ players: [c], members: [a, b, c] });
    expect(publicView.moments.some(m => m.thinking)).toBe(false);
    expect(combined.moments.filter(m => m.id.startsWith("shared-")).map(m => m.id)).toEqual(publicView.moments.map(m => m.id));
    const audio = await readAudioSource(db, gameId);
    expect(audio.lines.filter(line => line.text === "Anyone have a key?").map(line => [line.speakerId, line.audiences]))
      .toEqual([[a, ["public", "omniscient"]], [b, ["omniscient"]]]);
    expect((await readFeedbackExample(db, publicView, publicView.moments[1]!.id)).kind).toBe("conversation");
    expect((await readFeedbackExample(db, publicView, publicView.moments[3]!.id)).events).toEqual([{ players: [c], groupId: group.id }]);
    expect(await readPuzzlerSceneSource(db, gameId, { kind: "public" }, artifact)).toEqual(publicView);
  } finally {
    await dispose();
  }
}, 90_000);
