import { expect, test } from "bun:test";
import OpenAI from "openai-agents-sdk";
import { maxPackageBytes } from "../portable-package";
import { codexCharge } from "./codex-build";
import {
  implementationRequest, normalizeCodexEvent, normalizeCodexItem, openWorkspace, runImplementation, salvageWipSnapshot,
  type CodexWorkspace, type LiveCodexProgress,
} from "./codex-client";

const session = {
  id: "session", status: "idle", agent: { model: "author" },
  spend_control: { consumed: 275 }, usage: {},
};
const turn = {
  id: "current", session_id: session.id, status: "completed",
  usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 10 } },
};
const workspace: CodexWorkspace = { id: session.id, accounted: 2, tokenEstimate: 2, deadline: Date.now() + 60_000, pending: "reserved-turn" };
const submission = { id: "fresh", turn_id: turn.id, path: "/workspace/outputs/draft.json", size_bytes: 500 };
const previous = { ...submission, id: "stale", turn_id: "prior" };
const unrelated = { ...submission, id: "elsewhere", path: "/workspace/tests/draft.json" };
const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
const draft = { entries, sourceFiles: Object.values(entries).map(path => ({ path, content: "// " + path })) };
const page = (...data: unknown[]) => ({ object: "list", has_more: false, data });

// Preserve the production SDK's URL, cursor, body, retry and binary content handling.
// Each test gets its own transport and there is no real request fallback.
function transport(...replies: unknown[]) {
  const requests: Request[] = [];
  const sdk = new OpenAI({
    baseURL: "https://offline.invalid", apiKey: "test", maxRetries: 0,
    fetch: async (url, init) => {
      requests.push(url instanceof Request ? new Request(url, init) : new Request(String(url), init));
      if (!replies.length) throw new Error("Unexpected SDK request");
      const response = replies.shift();
      return response instanceof Response ? response : Response.json(response);
    },
  });
  const client = sdk.beta.agents.sessions;
  return {
    client, requests,
    paths: () => requests.map(request => request.method + " " + new URL(request.url).pathname),
    run: (state = workspace, request = "build") => runImplementation(client, state, request, new AbortController().signal),
  };
}

test("reconnects after the last committed turn without sending another paid event", async () => {
  const api = transport(page(turn), session, page(previous, unrelated, submission), Response.json(draft));
  const result = await api.run({ ...workspace, lastTurn: "prior" });
  expect(result).toHaveProperty("draft", draft);
  expect(result.receipt.turn?.id).toBe(turn.id);
  expect(api.paths()).toEqual([
    "GET /agents/sessions/session/turns", "GET /agents/sessions/session",
    "GET /agents/sessions/session/artifacts", "GET /agents/sessions/session/artifacts/fresh/content",
  ]);
  expect(Object.fromEntries(new URL(api.requests[0]!.url).searchParams)).toEqual({ order: "asc", after: "prior", limit: "2" });
  expect(codexCharge(result.receipt, workspace)).toMatchObject({ delta: 0.75, unpriced: false });
  const estimate = codexCharge(result.receipt, { accounted: 2.75, tokenEstimate: 2.75 });
  expect(estimate.delta).toBeGreaterThan(0);
  expect(estimate.delta).toBeLessThan(0.01);
});

test("an in-progress turn resumes by ID and still accounts for usage when spend is absent", async () => {
  const api = transport(page({ ...turn, status: "in_progress" }), turn,
    { ...session, spend_control: { consumed: null } }, page(submission), Response.json(draft));
  const result = await api.run({ ...workspace, lastTurn: "prior" });
  expect(result).toHaveProperty("draft", draft);
  expect(api.paths()[1]).toBe("GET /agents/sessions/session/turns/current");
  expect(api.requests.every(request => request.method === "GET")).toBe(true);
  const charge = codexCharge(result.receipt, workspace);
  expect(charge.unpriced).toBe(false);
  expect(charge.delta).toBeGreaterThan(0);
});

test("a fresh submission posts one event using the durable reservation and accepts its binary artifact", async () => {
  const api = transport(page(), {}, page(turn), session, page(submission), new Response(JSON.stringify(draft)));
  const result = await api.run();
  expect(result).toHaveProperty("draft", draft);
  const posts = api.requests.filter(r => r.method === "POST");
  expect(posts).toHaveLength(1);
  expect(new URL(posts[0]!.url).pathname).toEqual("/agents/sessions/session/events");
  expect(posts[0]!.headers.get("Idempotency-Key")).toBe(workspace.pending!);
  expect(await posts[0]!.json()).toEqual({ events: [{
    type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "build" }] }],
  }] });
  expect(new URL(api.requests[0]!.url).searchParams.has("after")).toBe(false);
});

test("a repair requires a fresh draft from its own turn and exact output path", async () => {
  const api = transport(page(), {}, page(turn), session, page(previous, unrelated));
  const result = await api.run({ ...workspace, lastTurn: "prior", pending: "repair" }, implementationRequest(true, "Fix scoring"));
  expect(result).not.toHaveProperty("draft");
  expect(result).toHaveProperty("diagnostic", expect.stringContaining("No fresh outputs/draft.json"));
  expect(api.requests[1]!.headers.get("Idempotency-Key")).toBe("repair");
  expect(await api.requests[1]!.text()).toContain("Fix scoring");
  expect(new URL(api.requests[2]!.url).searchParams.get("after")).toBe("prior");
  expect(api.requests).toHaveLength(5);
});

test("malformed or expanded source drafts cannot fall back to a prior submission", async () => {
  for (const invalid of ["{", "{}", JSON.stringify({ ...draft, fixtures: [] }), JSON.stringify({ ...draft, sourceFiles: [] })]) {
    const api = transport(page(turn), session, page(submission, previous), new Response(invalid));
    const result = await api.run();
    expect(result).not.toHaveProperty("draft");
    expect(result).toHaveProperty("diagnostic", expect.stringContaining("Invalid draft"));
    expect(api.paths().at(-1)).toBe("GET /agents/sessions/session/artifacts/fresh/content");
  }
  const api = transport(page(turn), session, page({ ...submission, size_bytes: maxPackageBytes + 1 }));
  expect(await api.run()).toHaveProperty("diagnostic", expect.stringContaining("exceeds the package limit"));
  expect(api.requests).toHaveLength(3);
});

test("session or turn budget exhaustion stops before artifact retrieval", async () => {
  const exhausted = { ...session, status: "budget_reached" };
  const waiting = transport(page(), {}, page(), exhausted, exhausted);
  const result = await waiting.run();
  expect(result.stop).toContain("budget");
  expect(result).not.toHaveProperty("draft");
  // When spend_control.consumed reports real billed spend ($2.75 vs $2.00 prior accounted -> $0.75 delta) even with no turn usage, it is priced via reported spend.
  expect(codexCharge(result.receipt, workspace)).toMatchObject({ delta: 0.75, effectiveCostUsd: 0.75, unpriced: false });
  // Only when BOTH token usage AND reported spend are absent is a turn marked unpriced.
  expect(codexCharge({ ...result.receipt, spend: { consumed: null, limit: null } }, workspace)).toMatchObject({ delta: 0, unpriced: true });
  const failed = transport(page({ ...turn, status: "failed", error: { code: "session_budget_exceeded" } }), session);
  expect((await failed.run()).stop).toContain("budget");
  expect(failed.requests).toHaveLength(2);
  const completed = transport(page(turn), exhausted, page(submission), Response.json(draft));
  expect(await completed.run()).toHaveProperty("draft", draft);
});

test("a reservation and one unambiguous parent turn are mandatory", async () => {
  const missing = transport();
  await expect(missing.run({ ...workspace, pending: undefined })).rejects.toThrow("reservation");
  expect(missing.requests).toHaveLength(0);
  for (const turns of [page(turn, { ...turn, id: "another" }), page({ ...turn, subagent_id: "other" })]) {
    const api = transport(turns);
    await expect(api.run()).rejects.toThrow("concurrent Codex turns");
    expect(api.requests).toHaveLength(1);
  }
});

test("creates an idle, network-disabled workspace with an optional remaining spending limit", async () => {
  for (const budget of [undefined, 1.231]) {
    const api = transport(session);
    expect(await openWorkspace(api.client, "job", [], budget, new AbortController().signal)).toBe(session.id);
    expect(api.paths()).toEqual(["POST /agents/sessions"]);
    const body = await api.requests[0]!.json();
    expect(body).toMatchObject({
      environment: { type: "openai_hosted", network: { access: "disabled" } },
      agent: { multi_agent: { enabled: false } }, metadata: { puzzler_build: "job" },
    });
    expect(body).not.toHaveProperty("input");
    expect(body).not.toHaveProperty("events");
    if (budget === undefined) expect(body).not.toHaveProperty("spend_control");
    else expect(body).toHaveProperty("spend_control.limit", 124);
  }
});

test("an interrupted owner cancels the turn even if the session is idle and retains the final usage", async () => {
  const api = transport(page({ ...turn, status: "in_progress" }), {}, { ...turn, status: "cancelled" }, session);
  const result = await runImplementation(api.client, workspace, "never send", new AbortController().signal, true);
  expect(result.receipt.turn).toMatchObject({ status: "cancelled", usage: turn.usage });
  expect(result.stop).toContain("cancelled");
  expect(await api.requests[1]!.json()).toEqual({ events: [{type: "agent.session.input.cancel"}] });
  expect(api.requests.filter(r => r.method === "POST")).toHaveLength(1);
});

test("a late recovery accepts an on-time draft but cannot start another turn", async () => {
  const expired = { ...workspace, deadline: Date.now() - 2000 };
  const api = transport(page({ ...turn, completed_at: Math.floor(expired.deadline / 1000) - 1 }), session,
    page(submission), Response.json(draft));
  expect(await api.run(expired)).toHaveProperty("draft", draft);
  const none = transport(page(), session);
  expect((await none.run(expired)).stop).toContain("workspace time limit");
  expect(none.requests.every(r => r.method === "GET")).toBe(true);
});

test("cancelled turn with missing turn.usage and reportedSpendUsd ($0.89) reconciles without unpriced flag", () => {
  const cancelledReceipt: Parameters<typeof codexCharge>[0] = {
    turn: undefined,
    spend: { consumed: 89, limit: null },
    status: "idle",
    usage: null,
    model: "gpt-6.1-terra",
  };
  const charge = codexCharge(cancelledReceipt, { accounted: 0, tokenEstimate: 0 });
  expect(charge.delta).toBeCloseTo(0.89, 6);
  expect(charge.reportedDelta).toBeCloseTo(0.89, 6);
  expect(charge.effectiveCostUsd).toBeCloseTo(0.89, 6);
  expect(charge.unpriced).toBe(false);
});

test("openWorkspace sends configurable reasoning effort with summary=auto and 60m idle expiry", async () => {
  const api = transport(session);
  await openWorkspace(api.client, "job-high", [], 5, new AbortController().signal, "game", "openai:gpt-6.2-sol", "high");
  const body = await api.requests[0]!.json();
  expect(body).toMatchObject({
    agent: { model: "gpt-6.2-sol", reasoning: { effort: "high", summary: "auto" } },
    expires_after: { anchor: "last_active_at", minutes: 60 },
    spend_control: { limit: 500 },
  });
});

test("live item polling normalizes commands/reasoning/messages and supports live deadline extension & pause", async () => {
  const runningCmd = {
    id: "item_1", type: "command_execution", turn_id: turn.id, status: "in_progress",
    command: "./house test", cwd: "/workspace", duration_ms: null, exit_code: null, output: null,
  };
  const doneCmd = { ...runningCmd, status: "completed", duration_ms: 1200, exit_code: 0, output: "all passed" };
  const reasonItem = {
    id: "item_2", type: "reasoning", turn_id: turn.id, status: "completed",
    summary: [{ text: "Verifying tie-break invariant." }],
  };
  const noteItem = {
    id: "item_3", type: "message", turn_id: turn.id, role: "assistant", phase: "commentary", status: "completed",
    content: [{ type: "output_text", text: "Tests passed, running submit." }],
  };
  expect(normalizeCodexItem(doneCmd as never, "authoring", "engine").entry).toMatchObject({
    kind: "command", status: "completed", exitCode: 0, output: "all passed",
  });
  expect(normalizeCodexItem(reasonItem as never, "authoring", "engine").entry).toMatchObject({
    kind: "reasoning", text: "Verifying tie-break invariant.",
  });
  expect(normalizeCodexItem(noteItem as never, "authoring", "engine").entry).toMatchObject({
    kind: "message", text: "Tests passed, running submit.",
  });

  // Live deadline extension: workspace starts with an already-expired deadline, but checkControls returns an extended deadline!
  const progressCalls: LiveCodexProgress[] = [];
  const extendedDeadline = Date.now() + 120_000;
  const api = transport(
    page({ ...turn, status: "in_progress" }),
    { ...turn, status: "in_progress" },
    session,
    page(runningCmd),
    turn,
    session,
    page(doneCmd, reasonItem, noteItem),
    page(submission),
    Response.json(draft),
  );
  const res = await runImplementation(
    api.client,
    { ...workspace, deadline: Date.now() - 5_000 },
    "build",
    new AbortController().signal,
    false,
    {
      stage: "authoring",
      phase: "engine",
      checkControls: async () => ({ deadlineMs: extendedDeadline }),
      onProgress: async update => { progressCalls.push(update); },
    },
  );
  expect(res).toHaveProperty("draft", draft);
  expect(progressCalls.length).toBeGreaterThanOrEqual(2);
  // First poll saw in_progress item so cursor did not advance past it; second poll settled all 3 items.
  expect(progressCalls[0]!.lastCodexItemId).toBeUndefined();
  expect(progressCalls.at(-1)!.lastCodexItemId).toBe("item_3");

  // Operator pause cancels cleanly and flags paused: true
  const pauseApi = transport(
    page({ ...turn, status: "in_progress" }),
    {}, // POST cancel
    { ...turn, status: "cancelled" },
    session,
    page(),
  );
  const paused = await runImplementation(
    pauseApi.client,
    workspace,
    "build",
    new AbortController().signal,
    false,
    {
      checkControls: async () => ({ deadlineMs: Date.now() + 60_000, pauseRequested: true }),
      onProgress: async () => {},
    },
  );
  expect(paused).toMatchObject({ paused: true });
  expect(paused.stop).toContain("paused");
});

test("salvageWipSnapshot dispatches a bounded snapshot turn and harvests outputs/wip-snapshot.json", async () => {
  const salvageTurn = { id: "turn_salvage", session_id: session.id, status: "completed" };
  const wipArtifact = { id: "wip_1", turn_id: salvageTurn.id, path: "/workspace/outputs/wip-snapshot.json", size_bytes: 500 };
  const api = transport(
    session,
    {}, // POST snapshot message
    page(salvageTurn),
    { ...session, spend_control: { consumed: 280 } },
    page(wipArtifact),
    Response.json(draft),
  );
  const out = await salvageWipSnapshot(api.client, session.id, "prior_turn", "salvage-key", new AbortController().signal);
  expect(out.draft).toEqual(draft);
  expect(out.turnId).toBe("turn_salvage");
  expect(out.spendConsumedCents).toBe(280);
});

test("live SSE events.stream normalizes in-turn command_execution, reasoning_summary_text.done, and environment.ready events", async () => {
  const cmdAdded = {
    type: "agent.session.turn.item.added",
    event_id: "ev_1",
    session_id: session.id,
    turn_id: turn.id,
    output_index: 0,
    item: {
      id: "cmd_live_1", type: "command_execution", turn_id: turn.id, status: "in_progress",
      command: "./house check", cwd: "/workspace", duration_ms: null, exit_code: null, output: null,
    },
  };
  const cmdDone = {
    type: "agent.session.turn.item.done",
    event_id: "ev_2",
    session_id: session.id,
    turn_id: turn.id,
    output_index: 0,
    item: {
      id: "cmd_live_1", type: "command_execution", turn_id: turn.id, status: "completed",
      command: "./house check", cwd: "/workspace", duration_ms: 850, exit_code: 0, output: "{\"ok\":true}",
    },
  };
  const reasonDone = {
    type: "agent.session.turn.reasoning_summary_text.done",
    event_id: "ev_3",
    session_id: session.id,
    turn_id: turn.id,
    item_id: "rs_live_1",
    summary_index: 0,
    text: "Checking invariant for hidden auction rounds.",
  };
  const envReady = {
    type: "agent.session.environment.ready",
    event_id: "ev_4",
    session_id: session.id,
  };
  expect(normalizeCodexEvent(cmdAdded as never, "authoring", "engine")).toMatchObject({
    id: "codex:cmd_live_1", kind: "command", status: "in_progress", title: "./house check",
  });
  expect(normalizeCodexEvent(cmdDone as never, "authoring", "engine")).toMatchObject({
    id: "codex:cmd_live_1", kind: "command", status: "completed", exitCode: 0, output: "{\"ok\":true}",
  });
  expect(normalizeCodexEvent(reasonDone as never, "authoring", "engine")).toMatchObject({
    id: "codex:rs_live_1", kind: "reasoning", text: "Checking invariant for hidden auction rounds.",
  });
  expect(normalizeCodexEvent(envReady as never, "authoring", "engine")).toMatchObject({
    kind: "stage", title: "Sandbox container ready",
  });

  const sseBody = [cmdAdded, cmdDone, reasonDone]
    .map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join("");
  const streamed: LiveCodexProgress[] = [];
  let turnRetrieves = 0;
  const sdk = new OpenAI({
    baseURL: "https://offline.invalid",
    apiKey: "test",
    maxRetries: 0,
    fetch: async (url, init) => {
      const req = url instanceof Request ? url : new Request(String(url), init);
      const pathname = new URL(req.url).pathname;
      if (pathname.endsWith("/events") && req.method === "GET") {
        return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (pathname.endsWith("/turns")) return Response.json(page({ ...turn, status: "in_progress" }));
      if (pathname.includes("/turns/")) {
        turnRetrieves++;
        return Response.json(turnRetrieves === 1 ? { ...turn, status: "in_progress" } : turn);
      }
      if (pathname.endsWith("/items")) return Response.json(page());
      if (pathname.endsWith("/artifacts")) return Response.json(page(submission));
      if (pathname.endsWith("/content")) return Response.json(draft);
      return Response.json(session);
    },
  });
  const res = await runImplementation(
    sdk.beta.agents.sessions,
    workspace,
    "build",
    new AbortController().signal,
    false,
    {
      stage: "authoring",
      phase: "engine",
      streamEvents: true,
      onProgress: async update => { streamed.push(update); },
    },
  );
  expect(res).toHaveProperty("draft", draft);
  const allEntries = streamed.flatMap(u => u.entries);
  expect(allEntries.some(e => e.id === "codex:cmd_live_1" && e.status === "completed")).toBe(true);
  expect(allEntries.some(e => e.id === "codex:rs_live_1")).toBe(true);
});

test("batch usage does not imply a long-context call or double-count delayed spend", async () => {
  const api = transport(page({ ...turn, usage: { ...turn.usage, input_tokens: 300000 } }), session, page());
  const { receipt } = await api.run();
  const first = codexCharge(receipt, { accounted: 0, tokenEstimate: 0 });
  expect(first.tokenEstimate).toBeLessThan(0.5);
  expect(first.accounted).toBe(2.75);
  const next = codexCharge(receipt, first);
  expect(next.delta).toBe(0);
});
