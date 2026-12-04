import { fixtureWerewolfRetrospective, fixtureRetrospectiveCapacity } from "../fixtures/retrospective-agent";
import { describe, expect, test } from "bun:test";
import OpenAI from "openai";
import { createProviderAdapter } from "../provider-adapters";
import { modelCatalogEntryById } from "../model-catalog";
import type { LlmProviderRuntime } from "../llm-client";
import { exactStructuredOutputRegistry } from "../structured-output";
import { werewolfDecisionArtifact, WerewolfModelAgent } from "../werewolf/agent";
import { nextWerewolfStep, replayWerewolf, startWerewolf, legacyWerewolfConfig as werewolfConfig, werewolfEvent } from "../werewolf/rules";
import { advanceWerewolf, type WerewolfAgent } from "../werewolf/runner";

const miraId = "7c731c26-a298-4987-b015-07ab4bae27ce";
const leakedSpeech = `I propose attacking Mira (${miraId}). Her careful framing could make her a credible village anchor.`;
const cleanSpeech = "I propose attacking Mira. Her careful framing could make her a credible village anchor.";

describe("Werewolf names-only dialogue", () => {
  test.each(["introduce", "pack_talk", "discuss"] as const)("%s rejects spoken UUIDs in both fresh and journaled model values", action => {
    const artifact = werewolfDecisionArtifact({ actorId: "speaker", action, legalTargetIds: [] });
    for (const text of [leakedSpeech, `Ask ${miraId.toUpperCase()}.`, `Mira: {${miraId}}`]) {
      expect(exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify({ cue: null, text, thinking: "Consider this contribution." })).status).toBe("invalid");
      expect(exactStructuredOutputRegistry.decodeAcceptedValue(artifact, { kind: "speech", text }).status).toBe("invalid");
    }
    for (const text of [cleanSpeech, null]) {
      expect(exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify({ cue: null, text, thinking: "Consider this contribution." })).status).toBe("valid");
    }
  });

  test("UUIDs remain legal structured targets", () => {
    const artifact = werewolfDecisionArtifact({ actorId: "speaker", action: "attack", legalTargetIds: [miraId] });
    expect(exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify({ targetId: miraId, thinking: "Attack Mira." })).status).toBe("valid");
  });

  test("legacy UTF-16 feedback reports exact thinking overage for astral characters", () => {
    const artifact = werewolfDecisionArtifact({ actorId: "speaker", action: "discuss", legalTargetIds: [] });
    const result = exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify({
      text: null, cue: null, thinking: "😀".repeat(1001),
    }));
    expect(result).toMatchObject({ status: "invalid", feedback: {
      field: "thinking", measured: 2002, allowed: 2000, overage: 2, unit: "utf16_code_units",
    } });
  });

  test("already committed speech stays readable without a transcript rewrite", () => {
    const players = Array.from({ length: 6 }, (_, index) => ({ id: `p${index}`, name: `Player ${index}`,
      personality: "Careful", backstory: "", strategy: "", avatarUrl: null }));
    const initial = startWerewolf("historical-speech", players, werewolfConfig("one_wolf"), "history-seed");
    const state = replayWerewolf([initial]);
    const step = nextWerewolfStep(state);
    if (step.kind !== "action") throw new Error("Expected introduction");
    const committed = werewolfEvent(state, { type: "werewolf.action_accepted", payload: {
      ...step.request, decision: { kind: "speech", cue: null, text: leakedSpeech }, fallback: null,
    } });
    expect(replayWerewolf([initial, committed]).history.at(-1)).toMatchObject({ kind: "speech", text: leakedSpeech });
  });

  test.each(["repair", "exhaust", "missing_thinking"] as const)("pack dialogue retries UUID leakage before accepting speech (%s)", async mode => {
    const exhausted = mode !== "repair";
    const players = Array.from({ length: 8 }, (_, index) => ({
      id: index === 0 ? miraId : `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
      name: index === 0 ? "Mira" : `Player ${index}`, personality: "Careful", backstory: "", strategy: "", avatarUrl: null,
    }));
    const events = [startWerewolf("speech-game", players, werewolfConfig("two_wolves"), "speech-seed")];
    const store = { read: async () => events, append: async (event: (typeof events)[number]) => { events.push(event); } };
    const quiet: WerewolfAgent = { prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity, getRetrospectiveStatement: fixtureWerewolfRetrospective, decide: async () => ({ kind: "speech", cue: null, text: null }) };
    let state = replayWerewolf(events);
    while (state.phase !== "pack") state = await advanceWerewolf(store, quiet);
    const step = nextWerewolfStep(state);
    if (step.kind !== "action" || step.request.action !== "pack_talk") throw new Error("Expected pack proposal");
    const before = structuredClone(events);
    let dispatches = 0;
    const client = new OpenAI({ apiKey: "fixture", baseURL: "http://fixture.invalid/v1", maxRetries: 0,
      fetch: async (_url, init) => {
        dispatches++;
        expect(events).toEqual(before);
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
        expect(body.messages.find(message => message.role === "system")?.content).toContain("refer to players only by their character names");
        return Response.json({ id: `speech-${dispatches}`, object: "chat.completion", created: 0, model: "glm-5-2",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
              ...(mode === "missing_thinking" ? {} : { thinking: "Remove the anchor." }), cue: null, text: mode === "missing_thinking" ? cleanSpeech : exhausted || dispatches === 1 ? leakedSpeech : cleanSpeech,
            }) } }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } });
      },
    });
    const model = modelCatalogEntryById("katana:glm-5-2")!;
    const runtime: LlmProviderRuntime = { adapter: createProviderAdapter("katana", client), catalogId: model.id,
      providerProfileId: "katana", modelId: model.modelId, modelCapabilities: model.capabilities,
      reasoningPolicy: "medium",  position: 0, role: "primary" };
    const accepted = await advanceWerewolf(store, new WerewolfModelAgent({ runtimes: [runtime] }));
    expect(dispatches).toBe(exhausted ? 3 : 2);
    expect(accepted.actions[0]).toMatchObject({ fallback: exhausted ? "provider_unavailable" : null,
      decision: { kind: "speech", cue: null, text: exhausted ? null : cleanSpeech } });
    const speech = accepted.history.filter(entry => entry.kind === "speech");
    expect(speech).toHaveLength(exhausted ? 0 : 1);
    expect(speech.some(entry => entry.text?.includes(miraId))).toBe(false);
  });
});

test("all conversation surfaces require exact non-empty thinking, including passes and recovery", () => {
  for (const action of ["introduce", "pack_talk", "discuss", "open_thread"] as const) {
    const artifact = werewolfDecisionArtifact(action === "open_thread"
      ? { actorId: "p0", action, legalTargetIds: [], legalRecipientIds: ["p1"] }
      : { actorId: "p0", action, legalTargetIds: [] });
    const base = { text: null, cue: null, ...(action === "open_thread" ? { recipientIds: [] } : {}) };
    const valid = { ...base, thinking: "Wait for a useful opening." };
    expect(exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify(valid)).status).toBe("valid");
    for (const invalid of [base, { ...valid, thinking: "" }, { ...valid, thinking: " " }, { ...valid, thinking: null },
      { ...valid, thinking: "x".repeat(2001) }, { ...valid, extra: true }, {}]) {
      expect(exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify(invalid)).status).toBe("invalid");
      expect(exactStructuredOutputRegistry.decodeAcceptedValue(artifact, { ...invalid, kind: action === "open_thread" ? "opening" : "speech" }).status).toBe("invalid");
    }
    for (const invalid of ["hello", `prefix ${JSON.stringify({ ...valid, extra: true })}`, `\`\`\`json\n${JSON.stringify({ ...valid, extra: true })}\n\`\`\``]) {
      expect(exactStructuredOutputRegistry.decodeJsonDocument(artifact, invalid).status).toBe("invalid");
    }
  }
});

test("default tag guidance produces clean canonical history and next-player context", async () => {
  const players = Array.from({ length: 6 }, (_, index) => ({ id: `p${index}`, name: `Player ${index}`,
    personality: "Careful", backstory: "", strategy: "", avatarUrl: null }));
  const events = [startWerewolf("tag-game", players, werewolfConfig("one_wolf"), "tag-seed")];
  const store = { read: async () => events, append: async (event: (typeof events)[number]) => { events.push(event); } };
  const records: import("../provider-execution").ProviderAttemptRecord[] = [];
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const client = new OpenAI({ apiKey: "fixture", baseURL: "http://fixture.invalid/v1", maxRetries: 0,
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ id: `tag-${requests.length}`, object: "chat.completion", created: 0, model: "glm-5-2",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
          text: "<emphasis>Watch the votes.</emphasis>", cue: null, thinking: "<soft>Stay alert.</soft>",
        }) } }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } });
    },
  });
  const model = modelCatalogEntryById("katana:glm-5-2")!;
  const runtime: LlmProviderRuntime = { adapter: createProviderAdapter("katana", client), catalogId: model.id,
    providerProfileId: "katana", modelId: model.modelId, modelCapabilities: model.capabilities,
    reasoningPolicy: "medium", position: 0, role: "primary" };
  const agent = new WerewolfModelAgent({ runtimes: [runtime], hooks: { onTerminal: record => { records.push(record); } } });
  await advanceWerewolf(store, agent);
  const state = await advanceWerewolf(store, agent);
  expect(state.history.filter(entry => entry.kind === "speech").map(entry => entry.text)).toEqual(["Watch the votes.", "Watch the votes."]);
  expect(JSON.stringify(events)).not.toContain("<emphasis>");
  expect(records).toHaveLength(2);
  expect(records[0]!.audioDelivery?.fields.find(field => field.path[0] === "thinking")?.delivery.synthesisText)
    .toBe("<higher-pitch><soft>Stay alert.</soft></higher-pitch>");
  const nextContext = requests[1]!.messages.filter(message => message.role !== "system").map(message => message.content).join("\n");
  expect(nextContext).toContain("Watch the votes.");
  expect(nextContext).not.toContain("<emphasis>");
  expect(requests[0]!.messages.find(message => message.role === "system")?.content).toContain("Delivery tags are optional production notes");
});

test("night speech receives deterministic soft outer envelope while thinking gets lower-pitch, and repair context is clean", () => {
  const artifact = werewolfDecisionArtifact({ actorId: "p0", action: "pack_talk", legalTargetIds: [] });
  const result = exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify({
    text: "<emphasis>Choose carefully.</emphasis>", thinking: "<soft>Stay hidden.</soft>", cue: null,
  }));
  expect(result.status).toBe("valid");
  if (result.status !== "valid") throw new Error("Expected valid speech");
  expect(result.audioDelivery?.fields.find(field => field.path[0] === "text")?.delivery.synthesisText).toBe("<soft><emphasis>Choose carefully.</emphasis></soft>");
  expect(result.audioDelivery?.fields.find(field => field.path[0] === "thinking")?.delivery.synthesisText).toBe("<lower-pitch><soft>Stay hidden.</soft></lower-pitch>");
  const oversized = exactStructuredOutputRegistry.decodeJsonDocument(artifact, JSON.stringify({ text: `<soft>${"A".repeat(301)}</soft>`, thinking: "Consider it.", cue: null }));
  expect(oversized).toMatchObject({ status: "invalid", feedback: { measured: 301, rejectedDecision: { text: "A".repeat(301) } } });
});

test("current conversation, ballots, pack proposals and solo nights apply clean UTF-8 limits", () => {
  const cases: Array<{ request: import("../werewolf/types").WerewolfRequest; extra: Record<string, unknown>; night: boolean; thinking: boolean }> = [
    { request: { actorId: "a", action: "conversation", legalTargetIds: [], legalRecipientIds: ["b"], legalReplyIds: [], messageBytes: 4 }, extra: { recipientId: null, replyToContributionId: null }, night: false, thinking: true },
    { request: { actorId: "a", action: "public_vote", legalTargetIds: ["b"], messageBytes: 4 }, extra: { targetId: "b" }, night: false, thinking: true },
    { request: { actorId: "a", action: "pack_propose", legalTargetIds: ["b"], messageBytes: 4, targetRequired: true }, extra: { targetId: "b" }, night: true, thinking: true },
    ...(["protect", "investigate", "pack_propose"] as const).map(action => ({
      request: { actorId: "a", action, solo: true as const, legalTargetIds: ["b"], messageBytes: 4, targetRequired: true },
      extra: { targetId: "b" }, night: true, thinking: false,
    })),
  ];
  for (const { request, extra, night, thinking } of cases) {
    const artifact = werewolfDecisionArtifact(request);
    const body = { text: "<soft>éé</soft>", cue: null, ...extra, ...(thinking && { thinking: "<emphasis>Consider it.</emphasis>" }) };
    const result = exactStructuredOutputRegistry.decodeProviderPayload(artifact, body);
    expect(result).toMatchObject({ status: "valid", value: { text: "éé" } });
    if (result.status !== "valid") throw new Error(`Invalid ${request.action}`);
    expect(result.audioDelivery?.fields.find(field => field.path[0] === "text")?.delivery.context).toBe(night ? "night-speech" : "speech");
    if (thinking) expect(result.audioDelivery?.fields.find(field => field.path[0] === "thinking")?.delivery.fallbackTag).toBe(night ? "lower-pitch" : "higher-pitch");
    expect(exactStructuredOutputRegistry.decodeProviderPayload(artifact, { ...body, text: "<soft>ééa</soft>" })).toMatchObject({ status: "invalid", feedback: { measured: 5, allowed: 4 } });
    expect(exactStructuredOutputRegistry.decodeProviderPayload(artifact, { ...body, extra: true }).status).toBe("invalid");
  }
});
