import { expect, test } from "bun:test";
import {
  classifyProviderError, contextSourceHash, executeModelInvocation, modelCatalogEntryById, ProviderExecutionCoordinator,
  type LlmProviderRuntime, type ModelInvocation, type ModelInvocationMessage, type ProviderAttemptRecord,
} from "@influence/engine";
import { frozenTurnContext, retainedLookup, turnMessages, type HistoryEntry } from "./turn-continuation";

const candidate = { kind: "lookup" as const, toolId: "check", input: { at: "B2" } };
const assistant: ModelInvocationMessage = {
  role: "assistant", content: JSON.stringify({ decision: candidate }),
  continuation: { transport: "openai.responses", model: "test", items: [{ type: "reasoning", summary: [], encrypted_content: "opaque" }] },
};
const initial: ModelInvocationMessage[] = [{ role: "system", content: "Choose a move." }, { role: "user", content: "Board: A1 occupied." }];
const repair = { revision: 0, assistant: { role: "assistant", content: "rejected" }, reply: { role: "user", content: "Try a different move." } } satisfies HistoryEntry;

test("an oversized lookup alone triggers compaction and retains one repair across the next retry", async () => {
  const receipt = { candidate, inputHash: "first", result: { moves: "B2 is open. ".repeat(700) } };
  const lookup = retainedLookup(assistant, 0, receipt, 1, { url: "data:image/png;base64,AA==", detail: "low" });
  const source: ModelInvocation = { ...frozenTurnContext(initial, [], [lookup]), result: { kind: "text" }, outputTokenLimit: 100 };
  const sourceHash = contextSourceHash(source);
  const records: ProviderAttemptRecord[] = [], requests: ModelInvocation["messages"][] = [];
  const model = modelCatalogEntryById("openai:gpt-5.6-luna")!;
  const runtime: LlmProviderRuntime = {
    catalogId: model.id, providerProfileId: model.providerProfileId, modelId: model.modelId, modelCapabilities: model.capabilities,
    reasoningPolicy: "low", position: 0, role: "primary",
    adapter: {
      id: "test", validate: () => ({ compatible: true }), classifyError: classifyProviderError,
      compile: input => ({ transport: "test.responses", body: { messages: input.messages, summary: input.result.kind === "structured" } }),
      dispatch: async request => {
        const { messages, summary } = request.body as { messages: ModelInvocation["messages"]; summary: boolean };
        if (summary) {
          const chunk = JSON.parse(messages[1]!.content!);
          expect(chunk.source).toBe(JSON.stringify(receipt.result));
          expect(JSON.stringify(chunk.orientation)).not.toContain(receipt.result.moves);
          expect(JSON.stringify(chunk.orientation)).not.toContain("opaque");
        } else {
          requests.push(messages);
          if (messages.some(message => message.content?.includes(receipt.result.moves))) {
            throw Object.assign(new Error("maximum context length exceeded"), { status: 400, code: "context_length_exceeded" });
          }
        }
        return { transport: "test.responses", nativeResponse: {}, toolCalls: [],
          text: summary ? JSON.stringify({ summary: "B2 is open." }) : requests.length === 2 ? "A1" : "B2" };
      },
    },
  };
  const call = new ProviderExecutionCoordinator({ wait: async () => {}, hooks: {
    onReadContextAttempts: async c => c.semantic.kind === "context_compaction" ? [] : records.flatMap(r => r.context ? [{ ...r.context, catalogId: model.id, outcome: r.outcome.kind }] : []),
    onTerminal: r => { records.push(r); },
  } }).startCall({ gameId: "game", actor: { id: "p1", name: "Ada", role: "player" }, action: "puzzler.action",
    semantic: { version: 1, kind: "puzzler_action", inputHash: "second", packageDigest: "package", slot: "turn", subcallOrdinal: 1 } });
  let repairs: HistoryEntry[] = [];
  const result = await executeModelInvocation({
    call, runtimes: [runtime], invocation: source, maxAttempts: 3,
    attemptRepairs: revision => turnMessages(repairs, revision > 0),
    validate: outcome => {
      if (outcome.text === "B2") return { status: "usable", value: outcome.text };
      repairs = [repair];
      return { status: "unusable", kind: "malformed_output", message: "Occupied." };
    },
  });
  expect(result.value).toBe("B2");
  expect(requests.map(messages => messages.length)).toEqual([4, 4, 6]);
  expect(requests[0]![2]!.continuation).toEqual(assistant.continuation);
  for (const messages of requests.slice(1)) {
    expect(messages[2]!.continuation).toBeUndefined();
    expect(messages[2]!.content).toBe(assistant.content);
    const reply = messages[3]!;
    expect(reply.images).toEqual(lookup.reply.images);
    expect(reply.imageTextContext).toBe(reply.content!);
    expect(JSON.parse(reply.content!.split("\n")[1]!)).toEqual({ request: candidate, result: { derivedContextMemory: "B2 is open." }, remainingReads: 1 });
  }
  expect(requests[2]!.slice(4)).toEqual([repair.assistant, repair.reply]);
  expect(records.filter(r => r.context).map(r => r.context?.sourceHash)).toEqual([sourceHash, sourceHash, sourceHash]);
  expect(contextSourceHash(source)).toBe(sourceHash);
  expect(lookup.reply.content).toContain(receipt.result.moves);
});

test("prior corrections stay with their own lookup, and replay binds both results to their exact messages", () => {
  const receipt = { candidate, inputHash: "first", result: "open" };
  const first = retainedLookup(assistant, 0, receipt, 1);
  const second = retainedLookup(assistant, 1, { ...receipt, inputHash: "second", result: "blocked" }, 0);
  const source = frozenTurnContext(initial, [], [repair, first, second]);
  expect(source.messages.map(m => m.content)).toEqual([...initial, repair.assistant, repair.reply, assistant, first.reply, assistant, second.reply].map(m => m.content));
  expect(source.messages.some(m => m.continuation)).toBe(false);
  expect(source.contextSpans).toEqual([
    { text: '"open"', format: "json", messageIndex: 5 },
    { text: '"blocked"', format: "json", messageIndex: 7 },
  ]);
});

test("carries prior seat turns with native reasoning continuations in stable prefix order and strips on adaptation", () => {
  const priorUser: ModelInvocationMessage = { role: "user", content: "Turn 1 state: " + "x".repeat(600) };
  const priorTurns = [{ user: priorUser, assistant, revision: 0 }];
  const fresh = frozenTurnContext(initial, ['["turn2-history"]'], [], priorTurns);
  expect(fresh.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "user"]);
  expect(fresh.messages[0]).toEqual(initial[0]);
  expect(fresh.messages[1]).toEqual(priorUser);
  expect(fresh.messages[2]!.continuation).toEqual(assistant.continuation);
  expect(fresh.messages[3]).toEqual(initial[1]);
  expect(fresh.contextSpans).toEqual([
    { text: priorUser.content!, format: "text", messageIndex: 1 },
    { text: '["turn2-history"]', format: "json", messageIndex: 3 },
  ]);

  const adapted = frozenTurnContext(initial, [], [], [{ user: priorUser, assistant, revision: 1 }]);
  expect(adapted.messages[2]!.continuation).toBeUndefined();
  expect(adapted.messages[2]!.content).toBe(assistant.content);
});
