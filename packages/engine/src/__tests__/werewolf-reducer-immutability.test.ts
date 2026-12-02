import { describe, expect, it } from "bun:test";
import { fixtureRetrospectiveCapacity, fixtureWerewolfRetrospective } from "../fixtures/retrospective-agent";
import { completedCurrentWerewolfFixture, completedWerewolfResultsFixture } from "../fixtures/werewolf-results";
import { canonicalSame } from "../werewolf/clone";
import { projectWerewolfPresentation } from "../werewolf/presentation";
import { applyWerewolfEvent, replayWerewolf, startWerewolf, werewolfConfig } from "../werewolf/rules";
import { runWerewolf, type WerewolfAgent } from "../werewolf/runner";
import { mapWerewolfWatchCue, projectWerewolfWatch } from "../werewolf/watch";
import type { WerewolfEvent, WerewolfState } from "../werewolf/types";

async function buildCompletedV14HunterGame(): Promise<WerewolfEvent[]> {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: `v14-p${index}`,
    name: `Player ${index}`,
    personality: "Observant",
    backstory: "House contestant",
    strategy: "Track votes",
    avatarUrl: null,
  }));
  const config = werewolfConfig("two_wolves", 4, {
    playerCount: 8,
    wolves: 2,
    seer: true,
    doctor: true,
    hunter: true,
  });
  const events: WerewolfEvent[] = [startWerewolf("immutability-v14", players, config, "immutability-v14-seed")];
  let convCount = 0;
  let packCount = 0;
  const agent: WerewolfAgent = {
    prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
    getRetrospectiveStatement: fixtureWerewolfRetrospective,
    async decide({ request, observation }) {
      if (request.action === "introduce") return { kind: "speech", text: `Hello from ${request.actorId}.`, cue: null };
      if (request.action === "speaking_priority") return { kind: "speaking_priority", priority: 40 + Number(request.actorId.slice(-1)) * 5 };
      if (request.action === "pack_propose") {
        packCount++;
        const targetId = request.packTurn?.lockedTargetId ?? request.legalTargetIds[0]!;
        if ("solo" in request && request.solo) return { kind: "solo_target", targetId, text: "Solo strike.", cue: null };
        return { kind: "spoken_target", targetId, text: packCount % 3 === 0 ? null : `Target ${targetId}.`, cue: null, thinking: "Pack plan." };
      }
      if (request.action === "protect" || request.action === "investigate") {
        return { kind: "solo_target", targetId: request.legalTargetIds[0]!, text: `Choosing ${request.legalTargetIds[0]}.`, cue: null };
      }
      if (request.action === "snipe") {
        const fire = observation.board.day >= 2;
        return { kind: "item_use", itemId: fire ? "snipe" : null, targetId: fire ? request.legalTargetIds[0]! : null, text: fire ? "Firing now." : "Holding fire.", cue: null };
      }
      if (request.action === "conversation") {
        convCount++;
        const spokenToday = observation.board.entries.filter((entry) => entry.kind === "conversation" && entry.day === observation.board.day);
        if (spokenToday.length >= 4) return { kind: "conversation", text: null, cue: null, recipientId: null, replyToContributionId: null };
        return {
          kind: "conversation",
          text: `Turn ${convCount}: testing claims.`,
          cue: null,
          recipientId: spokenToday.length % 2 === 0 ? request.legalRecipientIds[0] ?? null : null,
          replyToContributionId: request.legalReplyIds.at(-1) ?? null,
        };
      }
      return { kind: "spoken_target", targetId: request.legalTargetIds[0]!, text: `Voting ${request.legalTargetIds[0]}.`, cue: null, thinking: "Majority pressure." };
    },
  };
  await runWerewolf(
    {
      read: async () => structuredClone(events),
      append: async (event) => {
        applyWerewolfEvent(replayWerewolf(events), event);
        events.push(event);
      },
    },
    agent,
  );
  return events;
}

describe("Werewolf reducer immutability and structural sharing", () => {
  it("never mutates previous snapshots across a full v14 replay with Hunter, two wolves, and retrospective", async () => {
    const events = await buildCompletedV14HunterGame();
    let state: WerewolfState | null = null;
    for (const event of events) {
      const beforeSnapshot = state ? structuredClone(state) : null;
      const next = applyWerewolfEvent(state, event);
      if (state) {
        expect(state).toEqual(beforeSnapshot!);
      }
      state = next;
    }
    expect(state?.phase).toBe("complete");
    expect(events.some((event) => event.type === "werewolf.night_resolved" && event.payload.snipe !== null)).toBe(true);
  });

  it("never mutates previous snapshots across a full legacy v8 replay", async () => {
    const events = await completedWerewolfResultsFixture("wolves", "immutability-v8", 10);
    let state: WerewolfState | null = null;
    for (const event of events) {
      const beforeSnapshot = state ? structuredClone(state) : null;
      const next = applyWerewolfEvent(state, event);
      if (state) {
        expect(state).toEqual(beforeSnapshot!);
      }
      state = next;
    }
    expect(state?.phase).toBe("complete");
  });

  it("isolates reducer state from post-apply caller mutations of event payloads", async () => {
    const events = await completedCurrentWerewolfFixture("isolation-v13", 13);
    const mutableEvents = structuredClone(events);
    let state: WerewolfState | null = null;
    for (const event of mutableEvents) {
      state = applyWerewolfEvent(state, event);
      if (event.type === "werewolf.day_vote_resolved") {
        event.payload.ballots.push({ voterId: "forged", targetId: null, unavailable: false });
        event.payload.totals["forged"] = 99;
      } else if (event.type === "werewolf.completed") {
        event.payload.winnerIds.push("forged");
      } else if (event.type === "werewolf.night_resolved" && event.payload.investigation) {
        event.payload.investigation.isWolf = !event.payload.investigation.isWolf;
      }
    }
    const clean = replayWerewolf(events);
    expect(state).toEqual(clean);
  });

  it("matches canonical JSON equality semantics on edge cases", () => {
    expect(canonicalSame(-0, 0)).toBe(true);
    expect(canonicalSame({ b: 1, a: [2, 3] }, { a: [2, 3], b: 1 })).toBe(true);
    expect(canonicalSame(NaN, NaN)).toBe(false);
    expect(canonicalSame(Infinity, Infinity)).toBe(false);
    expect(canonicalSame({ a: undefined }, { a: undefined })).toBe(false);
    expect(canonicalSame(new Date(0), new Date(0))).toBe(false);
    const sparse = [1, , 3];
    expect(canonicalSame(sparse, sparse)).toBe(false);
    const decorated = Object.assign([1, 2], { extra: true });
    expect(canonicalSame(decorated, [1, 2])).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(canonicalSame(cyclic, cyclic)).toBe(false);
  });

  it("preserves presentation cursor/narration and cross-audience cue mapping parity", async () => {
    const events = await completedCurrentWerewolfFixture("watch-parity-v13", 13);
    const decorated = structuredClone(events);
    const last = decorated.at(-1)!;
    last.houseNarration = {
      mystery: { scene: "Mystery closing line." },
      omniscient: { scene: "Omniscient closing line." },
    };

    const fullPres = projectWerewolfPresentation(decorated, "omniscient");
    expect(fullPres.view.cursor).toBe(fullPres.latestCursor);
    const partialPres = projectWerewolfPresentation(decorated, "omniscient", 3);
    expect(partialPres.view.cursor).toBe(3);
    expect(partialPres.latestCursor).toBe(fullPres.latestCursor);
    expect(partialPres.view.entries).toHaveLength(3);

    const mystWatch = projectWerewolfWatch(events, "mystery", 1, 64);
    const omniWatch = projectWerewolfWatch(events, "omniscient", 1, 64);
    for (const row of mystWatch.playback) {
      const firstKey = row.keys[0]!;
      const sameAudience = mapWerewolfWatchCue(events, "mystery", "mystery", row.cursor, firstKey);
      expect(sameAudience).toEqual({ cursor: row.cursor, key: firstKey, exact: true });
      const mapped = mapWerewolfWatchCue(events, "mystery", "omniscient", row.cursor, firstKey);
      expect(mapped.cursor).not.toBeNull();
      expect(mapped.key).not.toBeNull();
    }
    const boundary = mapWerewolfWatchCue(
      events,
      "omniscient",
      "mystery",
      omniWatch.latestCursor,
      `${omniWatch.gameId}:omniscient:${omniWatch.latestCursor}:boundary`,
    );
    expect(boundary.boundaryCursor).toBe(mystWatch.latestCursor);
  });
});
