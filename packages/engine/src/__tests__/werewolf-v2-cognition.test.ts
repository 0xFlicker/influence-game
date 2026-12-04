import { describe, expect, it } from "bun:test";
import type OpenAI from "openai";
import type { PrivateDecisionTrace } from "../game-runner.types";
import type { LlmProviderRuntime } from "../llm-client";
import { modelCatalogEntryById } from "../model-catalog";
import { createProviderAdapter } from "../provider-adapters";
import { exactStructuredOutputRegistry } from "../structured-output";
import {
  applyWerewolfCognitionUpdate,
  compileCompletedWerewolfDayDigests,
  createInitialWerewolfSeatContinuity,
  createWerewolfSeatToolBridge,
  observeWerewolf,
  renderCompletedWerewolfDayDigestsSection,
  renderWerewolfBeliefLedgerSection,
  renderWerewolfRoleSetupSection,
  replayWerewolf,
  startWerewolf,
  werewolfConfig,
  werewolfDecisionArtifact,
  werewolfEvent,
  werewolfGameplayDecision,
  WerewolfModelAgent,
  type WerewolfEvent,
  type WerewolfPlayer,
  type WerewolfRequest,
} from "../werewolf";

const CAST: WerewolfPlayer[] = [
  { id: "p0", name: "Atlas", gender: "male", personality: "Methodical", backstory: "", strategy: "Track votes", avatarUrl: null },
  { id: "p1", name: "Mira", gender: "female", personality: "Warm", backstory: "", strategy: "Build trust", avatarUrl: null },
  { id: "p2", name: "Vera", gender: "female", personality: "Sharp", backstory: "", strategy: "Press claims", avatarUrl: null },
  { id: "p3", name: "Sage", gender: "non-binary", personality: "Calm", backstory: "", strategy: "Count majorities", avatarUrl: null },
  { id: "p4", name: "Kael", gender: "male", personality: "Direct", backstory: "", strategy: "Challenge contradictions", avatarUrl: null },
  { id: "p5", name: "Lyra", gender: "female", personality: "Observant", backstory: "", strategy: "Watch wagons", avatarUrl: null },
  { id: "p6", name: "Jace", gender: "male", personality: "Bold", backstory: "", strategy: "Lead discussion", avatarUrl: null },
  { id: "p7", name: "Wren", gender: null, personality: "Quiet", backstory: "", strategy: "Speak with evidence", avatarUrl: null },
];

describe("Werewolf V2 Belief Ledger, Digests, Seat Tools & Cache-Aligned Prompts", () => {
  it("tracks role-aware beliefs, partitions living vs flipped dead players, and prunes stale tactical notes", () => {
    let state = createInitialWerewolfSeatContinuity();
    state = applyWerewolfCognitionUpdate({
      current: state,
      candidate: {
        posture: "Hold N1 check on Mira in reserve while pressing Kael's early push.",
        tacticalNote: "Night 1 note: watch how Kael frames the dawn outcome.",
        beliefUpdates: [
          {
            player: "Mira",
            suspectedAlignment: "confirmed_village",
            claimedRole: "none",
            trust: 2,
            claimSummary: null,
            evidenceRead: "Verified N1 Seer check: NOT A WOLF.",
          },
          {
            player: "Kael",
            suspectedAlignment: "lean_wolf",
            claimedRole: "villager",
            trust: -2,
            claimSummary: "Claimed ordinary villager while pushing Lyra without evidence.",
            evidenceRead: "Led a fast wagon before hearing replies.",
          },
          {
            player: "Vera",
            suspectedAlignment: "lean_wolf",
            claimedRole: "seer",
            trust: -1,
            claimSummary: "Counterclaimed Seer on Day 1.",
            evidenceRead: "Fake claim since I am the real Seer.",
          },
        ],
      },
      selfId: "p0",
      roster: CAST,
      day: 1,
      phase: "day",
      action: "conversation",
      eventSequence: 12,
    });

    expect(state.beliefLedger.revision).toBe(1);
    expect(state.tacticalNotes).toHaveLength(1);

    // Advance to Day 3 after Vera was eliminated and flipped confirmed wolves:
    state = applyWerewolfCognitionUpdate({
      current: state,
      candidate: {
        posture: null,
        tacticalNote: "Day 3 note: check parity math before voting.",
        beliefUpdates: [],
      },
      selfId: "p0",
      roster: CAST,
      day: 3,
      phase: "vote",
      action: "public_vote",
      eventSequence: 40,
    });

    // Day 1 note is pruned at Day 3 (keeps currentDay and currentDay - 1); posture is preserved
    expect(state.beliefLedger.posture).toContain("Hold N1 check on Mira");
    expect(state.tacticalNotes.map((n) => n.day)).toEqual([3]);

    const rendered = renderWerewolfBeliefLedgerSection({
      continuity: state,
      currentDay: 3,
      players: CAST.map((p) => ({
        id: p.id,
        name: p.name,
        alive: p.id !== "p2",
        ...(p.id === "p2" ? { alignment: "wolves" as const } : {}),
      })),
    });

    // Living reads sort most suspicious (-2 Kael) ahead of +2 Mira; eliminated Vera moves to Eliminated section with confirmed flip
    const kaelIdx = rendered.indexOf("Kael [read: lean_wolf");
    const miraIdx = rendered.indexOf("Mira [read: confirmed_village");
    const elimIdx = rendered.indexOf("Eliminated player reads");
    const veraIdx = rendered.indexOf("Vera [read: lean_wolf, claimed: seer, trust: -1, D1] | confirmed flip: wolves");
    expect(kaelIdx).toBeGreaterThan(0);
    expect(miraIdx).toBeGreaterThan(kaelIdx);
    expect(elimIdx).toBeGreaterThan(miraIdx);
    expect(veraIdx).toBeGreaterThan(elimIdx);
  });

  it("enforces strict cognition validation on V2 provider payloads while keeping historical decodeAcceptedValue compatible", () => {
    const request: WerewolfRequest = {
      actorId: "p0",
      action: "public_vote",
      legalTargetIds: ["p1", "p2"],
      messageBytes: 320,
    };
    const peerNames = ["Mira", "Vera"];
    const v2Artifact = werewolfDecisionArtifact(request, undefined, {
      includeCognition: true,
      peerNames,
    });

    const validPayload = {
      targetId: "p1",
      text: "I am voting Mira today.",
      cue: null,
      thinking: "Testing the reaction to a Mira vote.",
      posture: "Pressure Mira's defenders.",
      tacticalNote: "Watch Vera's ballot.",
      beliefUpdates: [
        {
          player: "Mira",
          suspectedAlignment: "lean_wolf",
          claimedRole: "none",
          trust: -1,
          claimSummary: null,
          evidenceRead: "Defended Vera.",
        },
      ],
    };

    // Valid raw & fenced JSON unwrap cleanly
    const decoded = exactStructuredOutputRegistry.decodeJsonDocument(
      v2Artifact,
      `\`\`\`json\n${JSON.stringify(validPayload)}\n\`\`\``,
    );
    expect(decoded.status).toBe("valid");
    if (decoded.status !== "valid") throw new Error("Expected valid V2 decision");

    // werewolfGameplayDecision strips cognition fields so werewolf_events retains exact canonical keys
    expect(werewolfGameplayDecision(decoded.value)).toEqual({
      kind: "spoken_target",
      targetId: "p1",
      text: "I am voting Mira today.",
      cue: null,
      thinking: "Testing the reaction to a Mira vote.",
    });

    // Historical viewer/learning callers calling werewolfDecisionArtifact(request) without options
    // still decode BOTH V2 accepted values AND historical pre-V2 accepted values!
    const readerArtifact = werewolfDecisionArtifact(request);
    expect(exactStructuredOutputRegistry.decodeAcceptedValue(readerArtifact, decoded.value).status).toBe("valid");
    expect(
      exactStructuredOutputRegistry.decodeAcceptedValue(readerArtifact, {
        kind: "spoken_target",
        targetId: "p1",
        text: "Historical vote.",
        cue: null,
        thinking: "Historical thought.",
      }).status,
    ).toBe("valid");
    // Corrupt extra fields remain rejected on accepted values
    expect(
      exactStructuredOutputRegistry.decodeAcceptedValue(readerArtifact, {
        ...decoded.value,
        extra: true,
      }).status,
    ).toBe("invalid");

    // Malformed outputs fail strictly inside the provider attempt boundary
    const malformedCases = [
      "plain prose decision",
      "{}",
      "{broken json",
      JSON.stringify({ targetId: "p1", text: null, cue: null, thinking: "Missing cognition fields" }),
      JSON.stringify({ ...validPayload, extraField: 123 }),
      JSON.stringify({
        ...validPayload,
        beliefUpdates: [{ ...validPayload.beliefUpdates[0]!, player: "UnknownStranger" }],
      }),
      JSON.stringify({
        ...validPayload,
        beliefUpdates: [{ ...validPayload.beliefUpdates[0]!, trust: 9 }],
      }),
    ];
    for (const raw of malformedCases) {
      expect(exactStructuredOutputRegistry.decodeJsonDocument(v2Artifact, raw).status).toBe("invalid");
    }
  });

  it("compiles byte-stable Day/Night digests and enforces strict role boundaries across digests and seat tools", async () => {
    const start = startWerewolf("ww-v2-privacy", CAST, werewolfConfig("two_wolves"), "privacy-seed");
    const baseState = replayWerewolf([start]);
    const roles = baseState.roles;
    const wolfIds = CAST.filter((p) => roles[p.id] === "werewolf").map((p) => p.id);
    const seerId = CAST.find((p) => roles[p.id] === "seer")!.id;
    const doctorId = CAST.find((p) => roles[p.id] === "doctor")!.id;
    const villagerId = CAST.find((p) => roles[p.id] === "villager")!.id;
    const victimId = CAST.find((p) => p.id !== seerId && p.id !== doctorId && p.id !== villagerId && !wolfIds.includes(p.id))!.id;

    // Build a realistic multi-day observation fixture via canonical events through Night 1 -> Day 1 -> Vote 1 -> Day 2
    const events: WerewolfEvent[] = [start];
    let s = replayWerewolf(events);
    const pushEvent = (data: Parameters<typeof werewolfEvent>[1]) => {
      const ev = werewolfEvent(s, data);
      events.push(ev);
      s = replayWerewolf(events);
    };

    // Step through canonical nextWerewolfStep transitions through Day 1 -> Night 2
    const { nextWerewolfStep } = await import("../werewolf/rules");
    while (!(s.phase === "pack" && s.day === 2)) {
      const step = nextWerewolfStep(s);
      if (step.kind === "complete") throw new Error("Unexpected early completion");
      if (step.kind === "event") {
        pushEvent(step.event);
        continue;
      }
      const req = step.request;
      if (req.action === "introduce") {
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: { kind: "speech", text: `Hello from ${CAST.find((p) => p.id === req.actorId)!.name}.`, cue: null },
            fallback: null,
          },
        });
      } else if (req.action === "pack_propose") {
        const beatCount = s.actions.length;
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: {
              kind: "spoken_target",
              targetId: victimId,
              text: beatCount === 0 ? `SECRET_PACK_PLAN: bus nobody and push ${CAST.find((p) => p.id === villagerId)!.name} tomorrow.` : null,
              cue: null,
              thinking: "Pack coordination.",
            },
            fallback: null,
          },
        });
      } else if (req.action === "protect") {
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: { kind: "solo_target", targetId: seerId, text: "SECRET_DOCTOR_ASIDE", cue: null },
            fallback: null,
          },
        });
      } else if (req.action === "investigate") {
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: { kind: "solo_target", targetId: wolfIds[0]!, text: "SECRET_SEER_ASIDE", cue: null },
            fallback: null,
          },
        });
      } else if (req.action === "speaking_priority") {
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: { kind: "speaking_priority", priority: req.actorId === seerId ? 95 : 40 },
            fallback: null,
          },
        });
      } else if (req.action === "conversation") {
        const spokeAlready = s.history.some((h) => h.kind === "conversation" && h.text !== null);
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: {
              kind: "conversation",
              text: !spokeAlready
                ? `I checked ${CAST.find((p) => p.id === wolfIds[0]!)!.name} last night and found a WEREWOLF!`
                : null,
              cue: null,
              recipientId: null,
              replyToContributionId: null,
            },
            fallback: null,
          },
        });
      } else if (req.action === "public_vote") {
        const target = req.actorId === wolfIds[0]! ? villagerId : wolfIds[0]!;
        pushEvent({
          type: "werewolf.action_accepted",
          payload: {
            ...req,
            decision: {
              kind: "spoken_target",
              targetId: target,
              text: `Voting ${CAST.find((p) => p.id === target)!.name}.`,
              cue: null,
              thinking: "Day 1 vote.",
            },
            fallback: null,
          },
        });
      } else {
        throw new Error(`Unexpected action in test fixture: ${req.action}`);
      }
    }

    const survivingWolfId = wolfIds[1]!;
    const wolfObs = observeWerewolf(s, survivingWolfId);
    const seerObs = observeWerewolf(s, seerId);
    const villagerObs = observeWerewolf(s, villagerId);

    const seerDigestsD2 = compileCompletedWerewolfDayDigests(seerObs);
    const villagerDigestsD2 = compileCompletedWerewolfDayDigests(villagerObs);
    const renderedSeerD2 = renderCompletedWerewolfDayDigestsSection(seerDigestsD2);
    const renderedVillagerD2 = renderCompletedWerewolfDayDigestsSection(villagerDigestsD2);

    // Seer sees verified check in Day 1 digest; Villager NEVER sees Seer's private ledger, Doctor's save, or Wolf pack chat
    expect(renderedSeerD2).toContain("Your verified Night 1 Seer check");
    expect(renderedVillagerD2).not.toContain("Your verified Night 1 Seer check");
    expect(renderedVillagerD2).not.toContain("SECRET_PACK_PLAN");
    expect(renderedVillagerD2).not.toContain("SECRET_DOCTOR_ASIDE");
    expect(renderedVillagerD2).not.toContain("SECRET_SEER_ASIDE");
    expect(renderedVillagerD2).toContain("[wolves]"); // v14 confirmed flip on Day 1 eliminated wolf
    expect(renderedVillagerD2).toContain('("Voting '); // Spoken ballot rationales embedded in Block B digest!

    // SeatToolBridge privacy & accuracy checks:
    const villagerBridge = createWerewolfSeatToolBridge({
      observation: villagerObs,
      beliefLedger: createInitialWerewolfSeatContinuity().beliefLedger,
    });
    const wolfBridge = createWerewolfSeatToolBridge({
      observation: wolfObs,
      beliefLedger: createInitialWerewolfSeatContinuity().beliefLedger,
    });

    // 0. Blank-query fishing without speakerName/mentionsName is rejected cleanly,
    // while targeted speaker lookup with query="" remains supported!
    const blankSearch = JSON.parse(
      await villagerBridge.execute("search_memory", JSON.stringify({
        query: "   ",
        speakerName: null,
        mentionsName: null,
        day: 1,
        scope: "public",
      })),
    );
    expect(blankSearch.ok).toBe(false);
    expect(blankSearch.error).toContain("non-empty topic");

    const speakerOnlySearch = JSON.parse(
      await villagerBridge.execute("search_memory", JSON.stringify({
        query: "",
        speakerName: CAST.find((p) => p.id === seerId)!.name,
        mentionsName: null,
        day: 1,
        scope: "public",
      })),
    );
    expect(speakerOnlySearch.ok).toBe(true);
    expect(speakerOnlySearch.matchCount).toBeGreaterThanOrEqual(1);

    // 1. Villager searching pack scope gets 0 results
    const villagerPackSearch = JSON.parse(
      await villagerBridge.execute("search_memory", JSON.stringify({
        query: "SECRET_PACK_PLAN push",
        speakerName: null,
        mentionsName: null,
        day: null,
        scope: "pack",
      })),
    );
    expect(villagerPackSearch.matchCount).toBe(0);

    // 2. Villager searching public scope finds Seer's public claim on Day 1
    const villagerPublicSearch = JSON.parse(
      await villagerBridge.execute("search_memory", JSON.stringify({
        query: "checked WEREWOLF",
        speakerName: null,
        mentionsName: null,
        day: 1,
        scope: "public",
      })),
    );
    expect(villagerPublicSearch.matchCount).toBeGreaterThanOrEqual(1);

    // 3. lookup_player_dossier shows confirmed dead alignment and full voting record without leaking hidden living roles
    const deadWolfName = CAST.find((p) => p.id === wolfIds[0]!)!.name;
    const dossier = JSON.parse(
      await villagerBridge.execute("lookup_player_dossier", JSON.stringify({ playerName: deadWolfName })),
    );
    expect(dossier.ok).toBe(true);
    expect(dossier.player.alive).toBe(false);
    expect(dossier.player.confirmedEliminatedAlignment).toBe("wolves");
    expect(dossier.votesCastAgainstPlayer[0].voters.length).toBeGreaterThanOrEqual(5);
    expect(dossier.verifiedRoleFacts).toEqual([]);

    // Wolf looking up dead partner sees verified packmate fact
    const wolfDossier = JSON.parse(
      await wolfBridge.execute("lookup_player_dossier", JSON.stringify({ playerName: deadWolfName })),
    );
    expect(wolfDossier.verifiedRoleFacts[0]).toContain("packmate");

    // 4. simulate_vote_majority computes exact majority & parity warnings
    const livingNames = villagerObs.board.players.filter((p) => p.alive).map((p) => p.name);
    // 6 players alive (8 - 1 night death - 1 day vote) -> majority is floor(6/2)+1 = 4
    const simMajority = JSON.parse(
      await villagerBridge.execute("simulate_vote_majority", JSON.stringify({
        hypotheticalVotes: [
          { voterName: livingNames[0]!, targetName: livingNames[1]! },
          { voterName: livingNames[2]!, targetName: livingNames[1]! },
          { voterName: livingNames[3]!, targetName: livingNames[1]! },
          { voterName: livingNames[4]!, targetName: livingNames[1]! },
        ],
      })),
    );
    expect(simMajority.livingCount).toBe(6);
    expect(simMajority.requiredMajority).toBe(4);
    expect(simMajority.projectedOutcome).toEqual({
      eliminated: livingNames[1]!,
      votes: 4,
    });
  });

  it("executes WerewolfModelAgent V2 with invariant Block A system prompt, multi-round tool calls, and encrypted reasoning passback", async () => {
    const sixCast = CAST.slice(0, 6);
    const start = startWerewolf("ww-v2-agent", sixCast, werewolfConfig("one_wolf"), "agent-seed");
    const state0 = replayWerewolf([start]);
    const actorId = state0.aliveIds[0]!;
    const targetPlayer = sixCast.find((p) => p.id !== actorId)!;

    const traces: PrivateDecisionTrace[] = [];
    const seenRequests: Array<Record<string, unknown>> = [];
    let callOrdinal = 0;

    const fakeOpenAI = {
      responses: {
        create: async (body: Record<string, unknown>) => {
          seenRequests.push(body);
          callOrdinal += 1;
          const formatName = (body.text as { format?: { name?: string } } | undefined)?.format?.name;

          // On the conversation call (callOrdinal === 3), invoke search_memory (maxToolRounds = 1)
          // so Round 2 must keep `tools` attached and send `tool_choice: "none"`!
          if (formatName === "werewolf_conversation" && callOrdinal === 3) {
            return {
              id: "resp-conv-tool-1",
              object: "response",
              status: "completed",
              output_text: "",
              output: [
                {
                  type: "function_call",
                  id: "fc_conv_1",
                  call_id: "call_conv_mem_1",
                  name: "search_memory",
                  arguments: JSON.stringify({
                    query: "suspect",
                    speakerName: null,
                    mentionsName: null,
                    day: 0,
                    scope: "public",
                  }),
                },
              ],
              usage: {
                input_tokens: 1100,
                output_tokens: 40,
                total_tokens: 1140,
                input_tokens_details: { cached_tokens: 900 },
                output_tokens_details: { reasoning_tokens: 15 },
              },
            };
          }

          // On the public_vote call (callOrdinal === 5), first invoke simulate_vote_majority with encrypted reasoning!
          if (formatName === "werewolf_public_vote" && callOrdinal === 5) {
            return {
              id: "resp-tool-1",
              object: "response",
              status: "completed",
              output_text: "",
              output: [
                {
                  type: "reasoning",
                  id: "rs_ww_1",
                  encrypted_content: "enc_ww_blob_v2",
                  summary: [{ type: "summary_text", text: "Checking majority math before voting." }],
                },
                {
                  type: "function_call",
                  id: "fc_ww_1",
                  call_id: "call_ww_sim_1",
                  name: "simulate_vote_majority",
                  arguments: JSON.stringify({
                    hypotheticalVotes: [{ voterName: CAST[0]!.name, targetName: targetPlayer.name }],
                  }),
                },
              ],
              usage: {
                input_tokens: 1200,
                output_tokens: 60,
                total_tokens: 1260,
                input_tokens_details: { cached_tokens: 960 },
                output_tokens_details: { reasoning_tokens: 30 },
              },
            };
          }

          let payload: Record<string, unknown>;
          if (formatName === "werewolf_speaking_priority") {
            payload = { priority: 82 };
          } else if (formatName === "werewolf_public_vote") {
            payload = {
              targetId: targetPlayer.id,
              text: `I am voting against ${targetPlayer.name}.`,
              cue: null,
              thinking: "Majority math checked; committing my ballot.",
              posture: "Consolidate village votes onto top suspect.",
              tacticalNote: "Track who refuses to join the wagon.",
              beliefUpdates: [
                {
                  player: targetPlayer.name,
                  suspectedAlignment: "lean_wolf",
                  claimedRole: "none",
                  trust: -1,
                  claimSummary: null,
                  evidenceRead: "Avoided answering direct questions.",
                },
              ],
            };
          } else {
            payload = {
              text: "Let us compare votes carefully.",
              cue: null,
              thinking: "Open the discussion calmly.",
              ...(formatName === "werewolf_conversation" && {
                recipientId: null,
                replyToContributionId: null,
              }),
              posture: "Gather early reads before committing.",
              tacticalNote: "See how Mira responds.",
              beliefUpdates: [],
            };
          }
          const jsonText = JSON.stringify(payload);
          return {
            id: `resp-${callOrdinal}`,
            object: "response",
            status: "completed",
            output_text: jsonText,
            output: [
              {
                type: "message",
                id: `msg-${callOrdinal}`,
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: jsonText, annotations: [] }],
              },
            ],
            usage: {
              input_tokens: 1300,
              output_tokens: 90,
              total_tokens: 1390,
              input_tokens_details: { cached_tokens: 1024 },
              output_tokens_details: { reasoning_tokens: 25 },
            },
          };
        },
      },
    } as unknown as OpenAI;

    const catalogEntry = modelCatalogEntryById("openai:gpt-5-nano")!;
    const runtime: LlmProviderRuntime = {
      adapter: createProviderAdapter("openai", fakeOpenAI),
      catalogId: catalogEntry.id,
      providerProfileId: "openai",
      modelId: catalogEntry.modelId,
      modelCapabilities: catalogEntry.capabilities,
      reasoningPolicy: "low",
      position: 0,
      role: "primary",
    };

    const agent = new WerewolfModelAgent({
      runtimes: [runtime],
      ownerEpoch: "epoch-v2",
      v2Engine: {
        enabled: true,
        privateTraceSink: async (trace) => {
          traces.push(trace);
        },
      },
    });

    // 1. Day 0 introduce (has thinking field)
    const obs0 = observeWerewolf(state0, actorId);
    await agent.decide({
      gameId: state0.gameId,
      actionSlot: 2,
      request: { actorId, action: "introduce", legalTargetIds: [] },
      observation: obs0,
    });

    // 2. Day 1 speaking_priority (NO thinking field — must still keep 100% identical m0:system!)
    const obsDay1 = structuredClone(obs0);
    obsDay1.board.day = 1;
    obsDay1.board.phase = "day";
    obsDay1.board.conversation = {
      totalBytes: 2400,
      remainingBytes: 2400,
      messageBytes: 320,
      mustRedirect: false,
      finalRecipientMustRedirect: false,
      voterIds: CAST.slice(0, 6).map((p) => p.id),
    };
    const prio = await agent.decide({
      gameId: state0.gameId,
      actionSlot: 10,
      request: { actorId, action: "speaking_priority", legalTargetIds: [] },
      observation: obsDay1,
    });
    expect(prio).toEqual({ kind: "speaking_priority", priority: 82 });

    // 2.5 Day 1 conversation (`maxToolRounds = 1` -> Round 2 keeps `tools` + `tool_choice: "none"`)
    const convDecision = await agent.decide({
      gameId: state0.gameId,
      actionSlot: 15,
      request: {
        actorId,
        action: "conversation",
        legalTargetIds: [],
        legalRecipientIds: [targetPlayer.id],
        legalReplyIds: [],
        messageBytes: 320,
      },
      observation: obsDay1,
    });
    expect(convDecision.kind).toBe("conversation");

    // 3. Day 1 public_vote (triggers simulate_vote_majority tool call + encrypted reasoning passback!)
    const obsVote1 = structuredClone(obsDay1);
    obsVote1.board.phase = "vote";
    const voteDecision = await agent.decide({
      gameId: state0.gameId,
      actionSlot: 20,
      request: {
        actorId,
        action: "public_vote",
        legalTargetIds: [targetPlayer.id],
        messageBytes: 320,
      },
      observation: obsVote1,
    });
    expect(voteDecision).toEqual({
      kind: "spoken_target",
      targetId: targetPlayer.id,
      text: `I am voting against ${targetPlayer.name}.`,
      cue: null,
      thinking: "Majority math checked; committing my ballot.",
    });

    // Block A instructions AND tool definitions are 100% identical across ALL 6 OpenAI requests
    // (including `introduce` [0], `speaking_priority` [1], `conversation` Round 1 [2] & Round 2 [3], and `public_vote` [4, 5])!
    expect(seenRequests).toHaveLength(6);
    const baseInstructions = seenRequests[0]!.instructions as string;
    const baseToolsJson = JSON.stringify(seenRequests[0]!.tools);
    const baseCacheKey = seenRequests[0]!.prompt_cache_key as string;
    expect(baseCacheKey).toStartWith("werewolf:");
    expect((seenRequests[0]!.tools as unknown[]).length).toBe(4);
    expect(seenRequests[0]!.tool_choice).toBe("none"); // introduce single-shot
    expect(seenRequests[1]!.tool_choice).toBe("none"); // speaking_priority single-shot
    expect(seenRequests[2]!.tool_choice).toBeUndefined(); // conversation Round 1 allows tools
    expect(seenRequests[3]!.tool_choice).toBe("none"); // conversation Round 2 (maxToolRounds=1) keeps tools with tool_choice: "none"!
    // Block A explicitly lists the frozen starting role counts and disabled roles for `one_wolf`:
    expect(baseInstructions).toContain("## Frozen Match Role Setup (Public Rules Fact)");
    expect(baseInstructions).toContain("Starting cast (6 players): 1 Werewolf, 1 Seer, 4 ordinary Villagers.");
    expect(baseInstructions).toContain("Disabled roles in this match (count = 0): Doctor, Hunter.");
    for (const req of seenRequests) {
      expect(req.instructions).toBe(baseInstructions);
      expect(JSON.stringify(req.tools)).toBe(baseToolsJson);
      expect(req.prompt_cache_key).toBe(baseCacheKey);
    }
    // Zero `m0:system` breaks across every recorded PrivateDecisionTrace!
    expect(traces.every((t) => t.promptReuse?.firstBreak !== "m0:system")).toBe(true);

    // Custom Hunter + Doctor setup with Seer disabled renders exact absent/enabled breakdown:
    const customStart = startWerewolf(
      "ww-custom-setup",
      CAST,
      werewolfConfig("two_wolves", 10, { playerCount: 8, wolves: 2, seer: false, doctor: true, hunter: true }),
      "custom-seed",
    );
    const customState = replayWerewolf([customStart]);
    const customRendered = renderWerewolfRoleSetupSection(observeWerewolf(customState, CAST[0]!.id));
    expect(customRendered).toContain("Starting cast (8 players): 2 Werewolves, 1 Doctor, 1 Hunter, 4 ordinary Villagers.");
    expect(customRendered).toContain("Disabled roles in this match (count = 0): Seer.");
    expect(customRendered).toContain('Snipe (item id "snipe"');

    // Follow-up request after public_vote tool call passed back encrypted reasoning item + function_call_output!
    const followUpInput = seenRequests[5]!.input as Array<Record<string, unknown>>;
    expect(followUpInput.some((item) => item.type === "reasoning" && item.encrypted_content === "enc_ww_blob_v2")).toBe(true);
    expect(followUpInput.some((item) => item.type === "function_call_output" && item.call_id === "call_ww_sim_1")).toBe(true);

    // Continuity & PrivateDecisionTrace recorded the updated belief ledger and tool exchange!
    const snapshot = agent.getSeatContinuitySnapshot(actorId);
    expect(snapshot.beliefLedger.posture).toBe("Consolidate village votes onto top suspect.");
    expect(snapshot.beliefLedger.entries).toHaveLength(1);
    expect(snapshot.beliefLedger.entries[0]?.targetPlayerName).toBe(targetPlayer.name);

    const voteTrace = traces.find((t) => t.action === "werewolf.public_vote");
    expect(voteTrace?.toolExchangeHistory).toHaveLength(1);
    expect(voteTrace?.toolExchangeHistory?.[0]?.toolName).toBe("simulate_vote_majority");
    expect(voteTrace?.cognitionCandidate?.posture).toBe("Consolidate village votes onto top suspect.");

    // V2 system prompt places shared rules/cast/contract BEFORE `## Your Frozen Contestant Identity`
    const seatIdentityIdx = baseInstructions.indexOf("## Your Frozen Contestant Identity & Assigned Role");
    expect(seatIdentityIdx).toBeGreaterThan(2_000);
  });

  it("replaces 36-char player UUIDs with p1..pN short IDs in Werewolf V2 prompts and resolves short IDs back to canonical UUIDs", async () => {
    const uuidCast: WerewolfPlayer[] = [
      { id: "c4bcb29e-3394-41c6-be29-ce9d6aae585f", name: "Atlas", gender: "male", personality: "Methodical", backstory: "", strategy: "", avatarUrl: null },
      { id: "e0c89ba1-dad0-4b8f-829e-29f8effcd689", name: "Mira", gender: "female", personality: "Warm", backstory: "", strategy: "", avatarUrl: null },
      { id: "257a0ed1-7458-4cc8-8bbe-34ba5911e670", name: "Vera", gender: "female", personality: "Sharp", backstory: "", strategy: "", avatarUrl: null },
      { id: "0c5d9304-241c-4567-870d-b0c889bf8dc2", name: "Sage", gender: "non-binary", personality: "Calm", backstory: "", strategy: "", avatarUrl: null },
      { id: "e80f9be6-d389-4c1f-8018-44b8e706e1e8", name: "Kael", gender: "male", personality: "Direct", backstory: "", strategy: "", avatarUrl: null },
      { id: "54ec1d59-ea27-44b8-9720-8f126d587070", name: "Lyra", gender: "female", personality: "Observant", backstory: "", strategy: "", avatarUrl: null },
    ];
    const started = startWerewolf("ww-uuid-short-ids", uuidCast, werewolfConfig("one_wolf"), "uuid-seed");
    const state = replayWerewolf([started]);
    const actorId = state.aliveIds[0]!;
    const legalRecipientCanonical = state.aliveIds.find((id) => id !== actorId)!;
    const recipientOrdinal = uuidCast.findIndex((p) => p.id === legalRecipientCanonical) + 1;
    const recipientShortId = `p${recipientOrdinal}`;
    const obsDay1 = structuredClone(observeWerewolf(state, actorId));
    obsDay1.board.day = 1;
    obsDay1.board.phase = "day";
    obsDay1.board.conversation = {
      totalBytes: 2400,
      remainingBytes: 2400,
      messageBytes: 320,
      mustRedirect: false,
      finalRecipientMustRedirect: false,
      voterIds: uuidCast.map((p) => p.id),
    };

    const seenRequests: Array<Record<string, unknown>> = [];
    const fakeOpenAI = {
      responses: {
        create: async (params: Record<string, unknown>) => {
          seenRequests.push(params);
          const jsonText = JSON.stringify({
            text: "Let us hear from you next.",
            cue: null,
            thinking: "Direct a question using short player ID.",
            recipientId: recipientShortId,
            replyToContributionId: null,
            posture: "Test reactions.",
            tacticalNote: null,
            beliefUpdates: [],
          });
          return {
            id: "resp-short-id",
            object: "response",
            status: "completed",
            output_text: jsonText,
            output: [
              {
                type: "message",
                id: "msg-short-id",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: jsonText, annotations: [] }],
              },
            ],
            usage: { input_tokens: 800, output_tokens: 40, total_tokens: 840 },
          };
        },
      },
    } as unknown as OpenAI;

    const catalogEntry = modelCatalogEntryById("openai:gpt-5-nano")!;
    const runtime: LlmProviderRuntime = {
      adapter: createProviderAdapter("openai", fakeOpenAI),
      catalogId: catalogEntry.id,
      providerProfileId: "openai",
      modelId: catalogEntry.modelId,
      modelCapabilities: catalogEntry.capabilities,
      reasoningPolicy: "low",
      position: 0,
      role: "primary",
    };

    const agent = new WerewolfModelAgent({
      runtimes: [runtime],
      ownerEpoch: "epoch-short-id",
      v2Engine: { enabled: true },
    });

    const decision = await agent.decide({
      gameId: state.gameId,
      actionSlot: 15,
      observation: obsDay1,
      request: {
        action: "conversation",
        actorId,
        legalTargetIds: [],
        legalRecipientIds: state.aliveIds.filter((id) => id !== actorId),
        legalReplyIds: [],
        messageBytes: 320,
      },
    });

    expect(decision.kind).toBe("conversation");
    if (decision.kind === "conversation") {
      expect(decision.recipientId).toBe(legalRecipientCanonical);
    }

    const serializedPrompt = JSON.stringify({
      instructions: seenRequests[0]?.instructions,
      input: seenRequests[0]?.input,
    });
    expect(serializedPrompt).toContain("[p1] Atlas: gender male");
    expect(serializedPrompt).toContain(recipientShortId);
    for (const player of uuidCast) {
      expect(serializedPrompt).not.toContain(player.id);
    }
  });
});
