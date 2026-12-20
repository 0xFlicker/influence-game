import { describe, expect, test } from "bun:test";
import {
  DurableExecutionWindowError,
  DurableLeaseLostError,
  DurableShutdownError,
  DurableSoftBudgetError,
  assertExecutionWindowRemaining,
  assertSoftBudgetAdmitted,
  createDurablePreemptionFence,
  decodeStrictSingleJsonValue,
  evaluateContextAdaptation,
  evaluateSoftBudgetThreshold,
  evaluateStructuredDecision,
  runDurableKernelLoop,
  validateExecutionDeadline,
  type DurableGameKernelAdapter,
  type DurableStepPlan,
  type StrictStructuredDecisionContract,
} from "./index";

describe("@influence/engine/durable-kernel", () => {
  test("execution window validates positive integer deadlines and throws on expiry", () => {
    const deadline = Date.now() + 60_000;
    expect(validateExecutionDeadline(deadline)).toBe(deadline);
    expect(assertExecutionWindowRemaining(deadline, deadline - 5_000)).toBe(5_000);

    expect(() => validateExecutionDeadline(0)).toThrow();
    expect(() => validateExecutionDeadline(-1)).toThrow();
    expect(() => validateExecutionDeadline("12345")).toThrow();
    expect(() => assertExecutionWindowRemaining(deadline, deadline)).toThrow(
      DurableExecutionWindowError,
    );
    expect(() => assertExecutionWindowRemaining(deadline, deadline + 1)).toThrow(
      DurableExecutionWindowError,
    );
  });

  test("soft budget compares actual + estimated charges pre-request and preserves missing cost evidence", () => {
    const under = evaluateSoftBudgetThreshold({
      maxProviderCostUsd: 1.5,
      recordedActualMicrousd: 900_000,
      recordedEstimatedMicrousd: 300_000,
      missingCostEvidenceCount: 2,
    });
    expect(under.admitted).toBe(true);
    expect(under.recordedUsd).toBeCloseTo(1.2, 6);
    expect(under.remainingUsd).toBeCloseTo(0.3, 6);
    expect(under.missingCostEvidenceCount).toBe(2);

    expect(() =>
      assertSoftBudgetAdmitted({
        maxProviderCostUsd: 1.5,
        recordedActualMicrousd: 1_200_000,
        recordedEstimatedMicrousd: 300_000,
        missingCostEvidenceCount: 1,
      }),
    ).toThrow(DurableSoftBudgetError);
  });

  test("context adaptation compacts, summarizes, or routes larger models instead of failing on size", () => {
    expect(
      evaluateContextAdaptation({ estimatedTokens: 4_000, maxInputTokens: 8_000 }),
    ).toBeNull();

    const routed = evaluateContextAdaptation({
      estimatedTokens: 12_000,
      maxInputTokens: 8_000,
      hasLargerContextRoute: true,
    });
    expect(routed).toMatchObject({
      strategy: "route_larger_context",
      reason: "input_size_budget",
      preserveCanonicalAuthority: true,
      neverFailOnSizeAlone: true,
    });

    const summarized = evaluateContextAdaptation({
      estimatedTokens: 6_000,
      maxInputTokens: 8_000,
      providerContextLimitHit: true,
      allowSummarization: true,
    });
    expect(summarized).toMatchObject({
      strategy: "summarize",
      reason: "provider_context_limit",
      preserveCanonicalAuthority: true,
      neverFailOnSizeAlone: true,
    });

    const compacted = evaluateContextAdaptation({
      estimatedTokens: 10_000,
      maxInputTokens: 8_000,
    });
    expect(compacted).toMatchObject({
      strategy: "compact",
      reason: "input_size_budget",
      preserveCanonicalAuthority: true,
      neverFailOnSizeAlone: true,
    });
  });

  test("strict structured decision contract rejects prose, broken/ambiguous JSON, empty {}, extra fields, and falls back only when exhausted", () => {
    const contract: StrictStructuredDecisionContract<{ targetId: string }, { defaultTargetId: string }> = {
      schemaName: "vote_decision",
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["targetId"],
        properties: { targetId: { type: "string" } },
      },
      onMalformed: "retry_then_fallback",
      validate(candidate) {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
          return { ok: false, code: "schema_mismatch", reason: "Expected object", retryable: true };
        }
        const record = candidate as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length !== 1 || typeof record.targetId !== "string" || !record.targetId) {
          return {
            ok: false,
            code: "schema_mismatch",
            reason: "Must contain only non-empty targetId",
            retryable: true,
          };
        }
        if (!["p1", "p2"].includes(record.targetId)) {
          return {
            ok: false,
            code: "rules_illegal",
            reason: "Target not eligible",
            retryable: true,
          };
        }
        return { ok: true, value: { targetId: record.targetId } };
      },
      legalFallback: (ctx) => ({ targetId: ctx.defaultTargetId }),
    };

    // Valid raw & fenced single JSON accepted
    expect(evaluateStructuredDecision(contract, '{"targetId":"p2"}', 1, 3)).toEqual({
      status: "accepted",
      value: { targetId: "p2" },
    });
    expect(
      evaluateStructuredDecision(contract, 'Sure!\n```json\n{"targetId":"p1"}\n```', 1, 3),
    ).toEqual({
      status: "accepted",
      value: { targetId: "p1" },
    });

    // Plain prose never reinterpreted as decision
    expect(evaluateStructuredDecision(contract, "I vote for p2!", 1, 3)).toMatchObject({
      status: "retry",
      code: "non_json",
    });

    // Broken JSON never repaired
    expect(evaluateStructuredDecision(contract, '{"targetId": "p2"', 1, 3)).toMatchObject({
      status: "retry",
      code: "malformed_json",
    });

    // Ambiguous multiple JSON objects rejected (including mixed fenced + unfenced in both orders)
    expect(
      evaluateStructuredDecision(contract, '{"targetId":"p1"} {"targetId":"p2"}', 1, 3),
    ).toMatchObject({
      status: "retry",
      code: "ambiguous_json",
    });
    expect(decodeStrictSingleJsonValue('```json\n{"a":1}\n```\n```json\n{"b":2}\n```')).toMatchObject({
      ok: false,
      code: "ambiguous_json",
    });
    expect(decodeStrictSingleJsonValue('{"a":1}\n```json\n{"a":2}\n```')).toMatchObject({
      ok: false,
      code: "ambiguous_json",
    });
    expect(decodeStrictSingleJsonValue('```json\n{"a":1}\n```\n{"a":2}')).toMatchObject({
      ok: false,
      code: "ambiguous_json",
    });

    // Malformed trailing/leading/mismatched structural delimiters rejected (never silently discarded)
    expect(decodeStrictSingleJsonValue('{"a":1}}')).toMatchObject({
      ok: false,
      code: "malformed_json",
    });
    expect(decodeStrictSingleJsonValue('[1,2]]')).toMatchObject({
      ok: false,
      code: "malformed_json",
    });
    expect(decodeStrictSingleJsonValue(']{"a":1}')).toMatchObject({
      ok: false,
      code: "malformed_json",
    });
    expect(decodeStrictSingleJsonValue('{"a":1]')).toMatchObject({
      ok: false,
      code: "malformed_json",
    });
    expect(decodeStrictSingleJsonValue('```json\n{"a":1}\n``` }')).toMatchObject({
      ok: false,
      code: "malformed_json",
    });

    // Nested strings with escaped quotes and structural delimiters parse cleanly
    expect(
      decodeStrictSingleJsonValue(
        'Here\'s my "final" choice:\n```json\n{"msg":"say \\"hi } [ ]\\" {ok}","arr":[1,2]}\n```',
      ),
    ).toEqual({
      ok: true,
      value: { msg: 'say "hi } [ ]" {ok}', arr: [1, 2] },
    });

    // Valid JSON scalars (including quoted arrays/objects like `"[1,2]"`) and prose-wrapped / fenced / unterminated
    // quoted strings MUST be rejected without extracting candidates from inside quotes (B-11)
    expect(decodeStrictSingleJsonValue(JSON.stringify("[1,2]"))).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue(JSON.stringify("{}"))).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue(JSON.stringify('{"targetId":"p1"}'))).toMatchObject({
      ok: false,
      code: "non_json",
    });
    expect(decodeStrictSingleJsonValue('"plain string"')).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue("42")).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue("true")).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue("null")).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue('```json\n"[1,2]"\n```')).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue('```json\n"{}"\n```')).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue('Answer: "[1,2]"')).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue('Answer: "{}"')).toMatchObject({ ok: false, code: "non_json" });
    expect(decodeStrictSingleJsonValue('Answer: "{\\"targetId\\":\\"p1\\"}"')).toMatchObject({
      ok: false,
      code: "non_json",
    });
    expect(decodeStrictSingleJsonValue('Answer: "[1,2]')).toMatchObject({ ok: false, code: "malformed_json" });
    expect(decodeStrictSingleJsonValue('```json\nAnswer: "[1,2]"\n```')).toMatchObject({
      ok: false,
      code: "non_json",
    });
    expect(decodeStrictSingleJsonValue('```json\nAnswer: "{}"\n```')).toMatchObject({
      ok: false,
      code: "non_json",
    });
    expect(decodeStrictSingleJsonValue('```json\nAnswer: "[1,2]\n```')).toMatchObject({
      ok: false,
      code: "malformed_json",
    });
    // Legitimate prose with balanced quoted words before a real top-level JSON object still unwraps cleanly
    expect(decodeStrictSingleJsonValue('Here is the "final" decision: {"targetId":"p1"}')).toEqual({
      ok: true,
      value: { targetId: "p1" },
    });

    // Empty {} rejected distinctly
    expect(evaluateStructuredDecision(contract, "{}", 1, 3)).toMatchObject({
      status: "retry",
      code: "empty_object",
    });

    // Extra field rejected
    expect(
      evaluateStructuredDecision(contract, '{"targetId":"p1","extra":true}', 1, 3),
    ).toMatchObject({
      status: "retry",
      code: "schema_mismatch",
    });

    // Rules-illegal target triggers explicit legal fallback once retries exhaust
    expect(
      evaluateStructuredDecision(contract, '{"targetId":"p99"}', 3, 3, { defaultTargetId: "p1" }),
    ).toMatchObject({
      status: "fallback",
      value: { targetId: "p1" },
      code: "rules_illegal",
    });

    // Fail-closed contract fails cleanly when retries exhaust
    const failClosed: StrictStructuredDecisionContract<{ targetId: string }, { defaultTargetId: string }> = {
      ...contract,
      onMalformed: "retry_then_fail",
    };
    expect(evaluateStructuredDecision(failClosed, "not json", 2, 2)).toMatchObject({
      status: "failed",
      code: "non_json",
    });
  });

  test("runDurableKernelLoop executes steps, respects idempotent already_committed, invokes onCompleted & dispose", async () => {
    const controller = new AbortController();
    const fence = createDurablePreemptionFence({
      signal: controller.signal,
      getLeaseError: () => undefined,
    });
    const trace: string[] = [];
    let disposed = false;

    const adapter: DurableGameKernelAdapter<{ step: number }, DurableStepPlan, string> = {
      gameKind: "puzzler",
      gameId: "game-1",
      ownerEpoch: "epoch-1",
      async bootstrap() {
        trace.push("bootstrap");
        return { step: 0 };
      },
      async nextStep(state) {
        if (state.step >= 2) return null;
        return {
          slot: state.step + 1,
          action: "act",
          actorId: "p1",
          baseEventSequence: state.step,
          payload: null,
        };
      },
      async executeStep(_state, plan) {
        trace.push(`exec:${plan.slot}`);
        return `decision-${plan.slot}`;
      },
      async commitStep(state, plan, decision) {
        trace.push(`commit:${plan.slot}:${decision}`);
        state.step += 1;
        return state.step === 1
          ? { kind: "already_committed", nextEventSequence: 1 }
          : { kind: "committed", nextEventSequence: 2 };
      },
      async onCompleted() {
        trace.push("completed");
      },
      async dispose() {
        disposed = true;
      },
    };

    const outcome = await runDurableKernelLoop(adapter, { fence });
    expect(outcome).toEqual({ status: "completed", stepsExecuted: 2 });
    expect(trace).toEqual([
      "bootstrap",
      "exec:1",
      "commit:1:decision-1",
      "exec:2",
      "commit:2:decision-2",
      "completed",
    ]);
    expect(disposed).toBe(true);
  });

  test("runDurableKernelLoop aborts before commit on lease loss or SIGTERM shutdown and always calls dispose", async () => {
    let leaseErr: unknown;
    const controller = new AbortController();
    const fence = createDurablePreemptionFence({
      signal: controller.signal,
      getLeaseError: () => leaseErr,
    });
    let committed = false;
    let disposed = false;

    const adapter: DurableGameKernelAdapter<{ ready: boolean }, DurableStepPlan, string> = {
      gameKind: "werewolf",
      gameId: "game-lease",
      ownerEpoch: "epoch-1",
      async bootstrap() {
        return { ready: true };
      },
      async nextStep() {
        return { slot: 1, action: "vote", actorId: "p1", baseEventSequence: 0, payload: null };
      },
      async executeStep() {
        leaseErr = new DurableLeaseLostError("Heartbeat rejected");
        return "vote-p2";
      },
      async commitStep() {
        committed = true;
        return { kind: "committed" };
      },
      async dispose() {
        disposed = true;
      },
    };

    await expect(runDurableKernelLoop(adapter, { fence })).rejects.toThrow(DurableLeaseLostError);
    expect(committed).toBe(false);
    expect(disposed).toBe(true);

    // Shutdown abort before step execution
    const shutdownController = new AbortController();
    const shutdownFence = createDurablePreemptionFence({
      signal: shutdownController.signal,
      getLeaseError: () => undefined,
    });
    shutdownController.abort(new DurableShutdownError());
    expect(shutdownFence.isShutdown()).toBe(true);
    await expect(runDurableKernelLoop(adapter, { fence: shutdownFence })).rejects.toThrow(
      DurableShutdownError,
    );
  });
});
