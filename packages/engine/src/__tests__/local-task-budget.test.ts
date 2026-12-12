import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reserveLocalTaskAudio, reserveLocalTaskEmbedding, settleLocalTaskEmbedding, withLocalTaskBudget, updateLocalTaskLedger, type LocalTaskLedger } from "../local-task-budget";
import { GeminiMemoryEmbedder } from "../seat-memory-index";
import type { ProviderAttemptIntent } from "../provider-execution";
import { ProviderCircuitOpenError, ProviderCallBudgetExhaustedError, ProviderJournalEntryExhaustedError, ProviderExecutionCoordinator, createProviderEvidenceFetch } from "../provider-execution";
import { createProviderAdapter, executeModelInvocation } from "../provider-adapters";
import { modelCatalogEntryById } from "../model-catalog";
import OpenAI from "openai";

async function fixture(run: (path: string, env: NodeJS.ProcessEnv) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "local-task-budget-")), path = join(dir, "ledger.json");
  const ledger: LocalTaskLedger = { version: 1, limits: { openaiUsd: 15, katanaCredits: 10000, xaiUsd: 15, metaUsd: 0, anthropicUsd: 0, googleUsd: 0 }, prior: { openaiUsd: 0, katanaCredits: 0, xaiUsd: 0, metaUsd: 0, anthropicUsd: 0, googleUsd: 0 }, allowedGameIds: ["g"], entries: [] };
  await writeFile(path, JSON.stringify(ledger));
  try { await run(path, { INFLUENCE_LOCAL_TASK_BUDGET: path }); } finally { await rm(dir, { recursive: true, force: true }); }
}
function intent(id: string, catalogId = "openai:gpt-6.1-sol"): ProviderAttemptIntent {
  return { attemptId: id, attemptOrdinal: 1, startedAt: new Date().toISOString(),
    coordinate: { gameId: "g", ownerEpoch: "e", actor: { id: "p", name: "P", role: "player" }, action: "werewolf.discuss", round: 1,
      semantic: { version: 1, kind: "werewolf_action", eventSequence: 1 } },
    preparedRequest: { transport: "openai.responses", providerProfileId: "openai", catalogId, model: catalogId.split(":")[1]!, body: { input: "hello", max_output_tokens: 8192 } } };
}
test("all eight cast models reserve into one ledger with separate currencies", () => fixture(async (path,env) => {
  const hooks = withLocalTaskBudget({},env);
  for(const [i,id] of ["openai:gpt-6.1-sol","katana:claude-sonnet-4-6","katana:claude-haiku-4-5","katana:gemini-3-1-pro-preview","katana:glm-5-3-flash-private","katana:kimi-k3","katana:deepseek-v4-flash","katana:grok-4-6"].entries()) await hooks.onReserve!(intent(String(i),id));
  const ledger = JSON.parse(await readFile(path,"utf8")) as LocalTaskLedger;
  expect(ledger.entries).toHaveLength(8);
  expect(ledger.entries.filter(e=>e.currency === "katanaCredits")).toHaveLength(7);
}));
test("shutdown during admission releases only the local hold created for that reservation", () => fixture(async (path, env) => {
  const hooks = withLocalTaskBudget({ onReleaseUndispatched: () => {} }, env);
  const fresh = intent("fresh");
  await hooks.onReserve!(fresh);
  await hooks.onReleaseUndispatched!(fresh);
  await hooks.onReserve!(intent("previous"));
  const duplicate = intent("previous");
  await hooks.onReserve!(duplicate);
  await hooks.onReleaseUndispatched!(duplicate);
  const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries[0]).toMatchObject({ state: "not_dispatched", charged: 0 });
  expect(ledger.entries[1]!.state).toBe("reserved");
}));
test("blocks unapproved games and unknown models before underlying journal", () => fixture(async (_path,env) => {
  let calls = 0; const hooks = withLocalTaskBudget({onReserve:()=>{calls++;}},env);
  const other = intent("other"); other.coordinate.gameId = "outside";
  await expect(hooks.onReserve!(other)).rejects.toThrow("outside");
  await expect(hooks.onReserve!(intent("unknown","openai:unknown"))).rejects.toThrow("unpriced");
  await expect(hooks.onReserve!(intent("xai","xai:grok-4.3"))).rejects.toThrow("total reasoning-token spending bound");
  await expect(hooks.onReserve!(intent("meta","meta-muse:muse-spark-1.3-contributor"))).rejects.toThrow("allowance exhausted");
  await expect(hooks.onReserve!(intent("other-meta","meta-muse:muse-wonder-1.0"))).rejects.toThrow("rejects provider");
  expect(calls).toBe(0);
}));
test("authorized Meta contributor spends only its separate bounded allocation", () => fixture(async(path,env)=>{
  const ledger=JSON.parse(await readFile(path,"utf8")) as LocalTaskLedger;
  ledger.limits.metaUsd=0.02;
  await writeFile(path,JSON.stringify(ledger));
  const hooks=withLocalTaskBudget({},env);
  await hooks.onReserve!(intent("meta","meta-muse:muse-spark-1.3-contributor"));
  const updated=JSON.parse(await readFile(path,"utf8")) as LocalTaskLedger;
  expect(updated.entries[0]!.currency).toBe("metaUsd");
  expect(updated.entries[0]!.charged).toBeLessThan(0.02);
  const large=intent("large","meta-muse:muse-spark-1.3-contributor");
  (large.preparedRequest.body as Record<string,unknown>).max_output_tokens=100_000;
  await expect(hooks.onReserve!(large)).rejects.toThrow("metaUsd allowance exhausted");
}));
test("audio retries and parallel reservations cannot exceed shared allowance", () => fixture(async(path,env)=>{
  const results=await Promise.allSettled([reserveLocalTaskAudio("a","a".repeat(300000),"g",env),reserveLocalTaskAudio("b","a".repeat(300000),"g",env)]);
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  const ledger=JSON.parse(await readFile(path,"utf8")) as LocalTaskLedger;
  expect(ledger.entries[0]!.charged).toBe(9);
}));

test("Anthropic reserves the higher prompt tier and cannot exceed its separate $5 ceiling", () => fixture(async (path, env) => {
  await updateLocalTaskLedger(path, ledger => { ledger.limits.anthropicUsd = 5; ledger.limits.openaiUsd = 0; });
  const hooks = withLocalTaskBudget({}, env);
  const request = intent("haiku", "anthropic:claude-haiku-5-5");
  request.preparedRequest.body = { messages: [{ role: "user", content: "hi" }], max_tokens: 8192 };
  await hooks.onReserve!(request);
  let ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries[0]).toMatchObject({ currency: "anthropicUsd", inputRate: 1.25, outputRate: 5 });
  await hooks.onTerminal!({ ...request, completedAt: new Date().toISOString(), latencyMs: 1, outcome: {kind: "usable"}, disposition: "accepted",
    accounting: {usage: {promptTokens: 1000, completionTokens: 100, reasoningTokens: 90}} });
  ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries[0]!.charged).toBeCloseTo(0.00175);
  const huge = intent("huge", "anthropic:claude-haiku-5-5");
  huge.preparedRequest.body = { max_tokens: 1_000_000 };
  await expect(hooks.onReserve!(huge)).rejects.toThrow("anthropicUsd allowance exhausted");
  await expect(hooks.onReserve!(intent("openai"))).rejects.toThrow("openaiUsd allowance exhausted");
}));

test("Google reads nested generation_config.max_output_tokens and spends only its separate googleUsd allocation", () => fixture(async (path, env) => {
  await updateLocalTaskLedger(path, ledger => { ledger.limits.googleUsd = 5; ledger.limits.openaiUsd = 0; });
  const hooks = withLocalTaskBudget({}, env);
  const request = intent("gemini", "google:gemini-3.5-flash-lite");
  request.preparedRequest.transport = "google.interactions";
  request.preparedRequest.providerProfileId = "google";
  request.preparedRequest.body = { input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }], generation_config: { max_output_tokens: 4096 } };
  await hooks.onReserve!(request);
  let ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries[0]).toMatchObject({ currency: "googleUsd", inputRate: 0.6, outputRate: 5 });
  await hooks.onTerminal!({ ...request, completedAt: new Date().toISOString(), latencyMs: 1, outcome: { kind: "usable" }, disposition: "accepted",
    accounting: { usage: { promptTokens: 1000, completionTokens: 200, reasoningTokens: 120 } } });
  ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries[0]!.charged).toBeCloseTo(0.0016);
  const huge = intent("huge-gemini", "google:gemini-3.5-flash-lite");
  huge.preparedRequest.body = { generation_config: { max_output_tokens: 2_000_000 } };
  await expect(hooks.onReserve!(huge)).rejects.toThrow("googleUsd allowance exhausted");
}));
test("audio cannot spend for unrelated queued games", () => fixture(async(_path,env)=>{
  await expect(reserveLocalTaskAudio("old-track", "hello", "unrelated", env)).rejects.toThrow("outside");
}));
test("per-game audio allocations preserve the other game's budget", () => fixture(async(path,env)=>{
  await updateLocalTaskLedger(path,ledger=>{ledger.perGameLimits={g:{xaiUsd:0.001}};});
  await expect(reserveLocalTaskAudio("too-large","hello ".repeat(20),"g",env)).rejects.toThrow("Local game xaiUsd allowance exhausted");
  expect(JSON.parse(await readFile(path,"utf8")).entries).toHaveLength(0);
}));
test("failed evidence persistence retains the entire reservation", () => fixture(async(path,env)=>{
  const hooks=withLocalTaskBudget({onTerminal:()=>{throw Error("storage failed");}},env), request=intent("a");
  await hooks.onReserve!(request);
  await expect(hooks.onTerminal!({...request,completedAt:new Date().toISOString(),latencyMs:1,outcome:{kind:"usable"},disposition:"accepted",accounting:{usage:{promptTokens:5,completionTokens:10}}})).rejects.toThrow("storage failed");
  expect(JSON.parse(await readFile(path,"utf8")).entries[0].state).toBe("reserved");
}));
test("incomplete usage retains larger native charges", () => fixture(async(path,env)=>{
  const hooks=withLocalTaskBudget({},env),request=intent("native","katana:deepseek-v4-flash");
  await hooks.onReserve!(request);
  await hooks.onTerminal!({...request,completedAt:new Date().toISOString(),latencyMs:1,outcome:{kind:"usable"},disposition:"accepted",accounting:{usage:{},actualCostMicrousd:520000,providerNativeUnit:"katana_credit",providerNativeAmount:"100"}});
  const entry=JSON.parse(await readFile(path,"utf8")).entries[0];
  expect(entry.charged).toBeGreaterThanOrEqual(100);
  expect(entry.state).toBe("reserved");
}));

test("definitively rejected journal admissions retain zero-charge receipts", () => fixture(async (path, env) => {
  for (const [index, error] of [
    new ProviderCircuitOpenError("openai:gpt-6-luna", "entry:openai:gpt-6-luna", 1, false),
    new ProviderCallBudgetExhaustedError("openai:gpt-6-luna", 2, 2),
    new ProviderJournalEntryExhaustedError("openai:gpt-6-luna"),
  ].entries()) {
    const hooks = withLocalTaskBudget({ onReserve: () => { throw error; } }, env);
    await expect(hooks.onReserve!(intent(`rejected-${index}`))).rejects.toBe(error);
  }
  const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries).toHaveLength(3);
  expect(ledger.entries.every(entry => entry.state === "not_dispatched" && entry.charged === 0 && entry.reserved > 0)).toBe(true);
  // A retry must receive a new reservation; the zero-charge receipt cannot be reused.
  await expect(withLocalTaskBudget({}, env).onReserve!(intent("rejected-0"))).rejects.toThrow("new attempt ID");
}));

test("a rejected duplicate admission never refunds an uncertain prior dispatch", () => fixture(async (path, env) => {
  const request = intent("uncertain");
  await withLocalTaskBudget({}, env).onReserve!(request);
  const before = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  const hooks = withLocalTaskBudget({ onReserve: () => { throw new Error("owner changed"); } }, env);
  await expect(hooks.onReserve!(request)).rejects.toThrow("owner changed");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(before);
}));

const budgetModule = new URL("../local-task-budget.ts", import.meta.url).pathname;

test("independent processes serialize reservations without losing updates or exceeding the allowance", () => fixture(async (path) => {
  await updateLocalTaskLedger(path, ledger => { ledger.limits.xaiUsd = 1; });
  const script = `
    import { reserveLocalTaskAudio, updateLocalTaskLedger } from ${JSON.stringify(budgetModule)};
    const [path, id] = process.argv.slice(1);
    await updateLocalTaskLedger(path, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); });
    try { await reserveLocalTaskAudio(id, 'a'.repeat(10000), 'g', { INFLUENCE_LOCAL_TASK_BUDGET: path }); console.log('reserved'); }
    catch (error) { if (!error.message.includes('allowance exhausted')) throw error; console.log('exhausted'); }
  `;
  const children = Array.from({ length: 5 }, (_, i) => Bun.spawn([process.execPath, "-e", script, path, `process-${i}`], { stdout: "pipe", stderr: "pipe" }));
  try {
    const results = await Promise.all(children.map(async child => ({
      output: (await new Response(child.stdout).text()).trim(), stderr: await new Response(child.stderr).text(), exit: await child.exited,
    })));
    expect(results.every(result => result.exit === 0 && result.stderr === "")).toBe(true);
    expect(results.filter(result => result.output === "reserved")).toHaveLength(3);
    expect(results.filter(result => result.output === "exhausted")).toHaveLength(2);
    const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
    expect(ledger.entries).toHaveLength(3);
    expect(ledger.entries.reduce((total, entry) => total + entry.charged, 0)).toBeCloseTo(0.9);
  } finally { for (const child of children) child.kill(); await Promise.all(children.map(child => child.exited)); }
}), 15_000);

test("crashed lock owners recover without releasing uncertain charge reservations", () => fixture(async (path, env) => {
  await reserveLocalTaskAudio("uncertain-audio", "hello", "g", env);
  const before = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  const script = `
    import { writeSync } from 'node:fs';
    import { updateLocalTaskLedger } from ${JSON.stringify(budgetModule)};
    await updateLocalTaskLedger(process.argv[1], () => { writeSync(1, 'locked'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000); });
  `;
  const child = Bun.spawn([process.execPath, "-e", script, path], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader();
    const message = await reader.read();
    expect(new TextDecoder().decode(message.value)).toBe("locked");
    reader.releaseLock();
    child.kill("SIGKILL");
    await child.exited;
    // Advance only the dead lock's age, avoiding a ten-second test sleep.
    const expired = new Date(Date.now() - 11_000);
    await utimes(`${path}.lock`, expired, expired);
    await reserveLocalTaskAudio("after-crash", "hello", "g", env);
    const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
    expect(ledger.entries).toHaveLength(2);
    expect(ledger.entries[0]).toEqual(before.entries[0]);
    expect(ledger.entries.every(entry => entry.state === "reserved" && entry.charged > 0)).toBe(true);
  } finally { child.kill(); await child.exited; }
}), 15_000);

test("memory embeddings respect googleUsd: 0 before dispatch and settle promptTokens when funded", () => fixture(async (path, env) => {
  let embedDispatches = 0;
  const stubClient = {
    models: {
      embedContent: async () => {
        embedDispatches += 1;
        return {
          embeddings: [{ values: new Array(256).fill(0.0625), statistics: { tokenCount: 250 } }],
        };
      },
    },
  } as never;

  const makeEmbedder = () =>
    new GeminiMemoryEmbedder({
      apiKey: "stub",
      client: stubClient,
      beforeDispatch: async (req) => {
        await reserveLocalTaskEmbedding({
          id: `emb-${req.ordinal}`,
          gameId: "g",
          catalogId: req.catalogId,
          texts: req.texts,
          env,
        });
      },
      onReceipt: async (receipt) => {
        await settleLocalTaskEmbedding({
          id: `emb-${receipt.ordinal}`,
          promptTokens: receipt.outcome === "usable" ? receipt.usage.promptTokens : undefined,
          env,
        });
      },
    });

  // 1. Default fixture has googleUsd: 0 -> blocks BEFORE calling embedContent and degrades cleanly!
  const blocked = await makeEmbedder().embedBatch(["alliance shield promise"], "query");
  expect(embedDispatches).toBe(0);
  expect(blocked.vectors).toEqual([null]);
  expect(blocked.degradedReason).toContain("googleUsd allowance exhausted");

  // 2. Grant googleUsd: 1 -> reserves before dispatch and settles exact 250 tokens * (2 * $0.20 / 1M) = $0.0001
  await updateLocalTaskLedger(path, (ledger) => {
    ledger.limits.googleUsd = 1;
  });
  const allowed = await makeEmbedder().embedBatch(["alliance shield promise"], "query");
  expect(embedDispatches).toBe(1);
  expect(allowed.vectors[0]).toHaveLength(256);
  const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries).toHaveLength(1);
  expect(ledger.entries[0]).toMatchObject({
    id: "emb-1",
    currency: "googleUsd",
    state: "settled",
    inputRate: 0.4,
    outputRate: 0,
  });
  expect(ledger.entries[0]!.charged).toBeCloseTo(250 * 0.4 / 1_000_000, 10);
}));

test("withLocalTaskBudget gates tool-loop continuations before Round 2 dispatch and preserves uncertain multi-round holds", () => fixture(async (path, env) => {
  const sol = modelCatalogEntryById("openai:gpt-6-luna")!;
  // 1. Tight openaiUsd ceiling covers Round 1 (~$0.0086), blocks Round 2 (~$0.0173 total) before fetch, and settles Round 1 usage cleanly
  await updateLocalTaskLedger(path, ledger => {
    ledger.limits.openaiUsd = 0.012;
  });
  let round1OnlyFetches = 0;
  const makeRound1Client = () =>
    new OpenAI({
      apiKey: "test-key",
      maxRetries: 0,
      fetch: createProviderEvidenceFetch(async () => {
        round1OnlyFetches += 1;
        return new Response(
          JSON.stringify({
            id: "resp-sol-1",
            object: "response",
            status: "completed",
            output: [
              {
                id: "fc-1",
                type: "function_call",
                call_id: "call_1",
                name: "simulate_tally",
                arguments: JSON.stringify({ target: "Vera" }),
              },
            ],
            usage: { input_tokens: 200, output_tokens: 40, total_tokens: 240 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    });

  const coordinator1 = new ProviderExecutionCoordinator({
    hooks: withLocalTaskBudget({}, env),
  });
  const call1 = coordinator1.startCall({
    gameId: "g",
    ownerEpoch: "e",
    actor: { id: "p", name: "P", role: "player" },
    action: "vote",
    round: 1,
    semantic: { version: 1, kind: "werewolf_action", eventSequence: 1 },
  });
  await expect(
    executeModelInvocation({
      call: call1,
      maxAttempts: 2,
      runtimes: [
        {
          adapter: createProviderAdapter("openai", makeRound1Client()),
          catalogId: sol.id,
          providerProfileId: "openai",
          modelId: sol.modelId,
          modelCapabilities: sol.capabilities,
          reasoningPolicy: "low",
          position: 0,
          role: "primary",
        },
      ],
      invocation: {
        messages: [{ role: "user", content: "Check Vera" }],
        result: { kind: "text" },
        outputTokenLimit: 100,
        toolExecutor: {
          maxToolRounds: 1,
          tools: [
            {
              name: "simulate_tally",
              description: "Simulate",
              parameters: {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
                additionalProperties: false,
              },
            },
          ],
          executeTool: () => '{"ok":true}',
        },
      },
      validate: outcome => ({ status: "usable", value: outcome }),
    }),
  ).rejects.toThrow("Local task openaiUsd allowance exhausted before dispatch");
  expect(round1OnlyFetches).toBe(1);
  let ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries).toHaveLength(1);
  expect(ledger.entries[0]!.state).toBe("settled");
  expect(ledger.entries[0]!.continuationRounds).toBeUndefined();
  // Settled to Round 1's actual 200 input + 40 output tokens (not double-counted and not holding Round 2):
  expect(ledger.entries[0]!.charged).toBeCloseTo(
    (200 * ledger.entries[0]!.inputRate! + 40 * ledger.entries[0]!.outputRate!) / 1_000_000,
    10,
  );

  // 2. Funded ceiling admits Round 2, and if Round 2 fails mid-flight without usage, retains BOTH rounds' reservation!
  await updateLocalTaskLedger(path, l => {
    l.limits.openaiUsd = 2.0;
  });
  let timeoutFetches = 0;
  const timeoutClient = new OpenAI({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: createProviderEvidenceFetch(async () => {
      timeoutFetches += 1;
      if (timeoutFetches === 1) {
        return new Response(
          JSON.stringify({
            id: "resp-sol-t1",
            object: "response",
            status: "completed",
            output: [
              {
                id: "fc-t1",
                type: "function_call",
                call_id: "call_t1",
                name: "simulate_tally",
                arguments: JSON.stringify({ target: "Vera" }),
              },
            ],
            usage: { input_tokens: 200, output_tokens: 40, total_tokens: 240 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("socket hang up during continuation");
    }),
  });
  const coordinator2 = new ProviderExecutionCoordinator({
    hooks: withLocalTaskBudget({}, env),
  });
  const call2 = coordinator2.startCall({
    gameId: "g",
    ownerEpoch: "e",
    actor: { id: "p", name: "P", role: "player" },
    action: "vote",
    round: 1,
    semantic: { version: 1, kind: "werewolf_action", eventSequence: 2 },
  });
  await expect(
    executeModelInvocation({
      call: call2,
      maxAttempts: 1,
      runtimes: [
        {
          adapter: createProviderAdapter("openai", timeoutClient),
          catalogId: sol.id,
          providerProfileId: "openai",
          modelId: sol.modelId,
          modelCapabilities: sol.capabilities,
          reasoningPolicy: "low",
          position: 0,
          role: "primary",
        },
      ],
      invocation: {
        messages: [{ role: "user", content: "Check Vera" }],
        result: { kind: "text" },
        outputTokenLimit: 100,
        toolExecutor: {
          maxToolRounds: 1,
          tools: [
            {
              name: "simulate_tally",
              description: "Simulate",
              parameters: {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
                additionalProperties: false,
              },
            },
          ],
          executeTool: () => '{"ok":true}',
        },
      },
      validate: outcome => ({ status: "usable", value: outcome }),
    }),
  ).rejects.toThrow();
  expect(timeoutFetches).toBe(2);
  ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries).toHaveLength(2);
  const uncertainEntry = ledger.entries[1]!;
  expect(uncertainEntry.state).toBe("reserved");
  expect(uncertainEntry.continuationRounds).toEqual([1]);
  expect(uncertainEntry.charged).toBeCloseTo(uncertainEntry.reserved, 10);
}));

test("reserveLocalTaskAudio routes Gemini TTS reservations to googleUsd with tier-aware bounds", () => fixture(async (path, env) => {
  const sample = "Every promise matters. Let's see who keeps theirs.";
  await expect(
    reserveLocalTaskAudio("gem-blocked", sample, "g", { provider: "google", serviceTier: "flex", env }),
  ).rejects.toThrow("googleUsd allowance exhausted");

  await updateLocalTaskLedger(path, ledger => {
    ledger.limits.googleUsd = 1;
  });
  await reserveLocalTaskAudio("gem-flex", sample, "g", { provider: "google", serviceTier: "flex", env });
  await reserveLocalTaskAudio("gem-std", sample, "g", { provider: "google", serviceTier: "standard", env });
  const ledger = JSON.parse(await readFile(path, "utf8")) as LocalTaskLedger;
  expect(ledger.entries).toHaveLength(2);
  expect(ledger.entries[0]).toMatchObject({ id: "gem-flex", currency: "googleUsd", catalogId: "google:gemini-3.8-flash-tts" });
  expect(ledger.entries[1]).toMatchObject({ id: "gem-std", currency: "googleUsd", catalogId: "google:gemini-3.8-flash-tts" });
  expect(ledger.entries[1]!.reserved).toBeCloseTo(ledger.entries[0]!.reserved * 2, 10);
}));
