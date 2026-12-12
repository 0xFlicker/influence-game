import { describe, expect, it } from "bun:test";
import { ProviderExecutionCoordinator, providerSemanticCoordinateHash, type ProviderCapturedResponse, type ProviderPendingValidation,
  type ProviderCandidateValidation, type ProviderAttemptRecord, type ProviderExecutionHooks } from "../provider-execution";

const coordinate = { gameId: "game", ownerEpoch: "owner", actor: { id: "seat", name: "Seat", role: "player" as const },
  action: "puzzler.action", semantic: { version: 1 as const, kind: "puzzler_action" as const,
    packageDigest: "sha256:" + "a".repeat(64), inputHash: "sha256:" + "c".repeat(64), slot: "round1/action1", subcallOrdinal: 0 } };

function harness() {
  let pending: ProviderPendingValidation | undefined;
  const events: string[] = [], records: ProviderAttemptRecord[] = [];
  let dispatches = 0, attempts = 0;
  const hooks: ProviderExecutionHooks = {
    onAllocateAttemptOrdinal: async () => ++attempts,
    onCaptureResponse: async (capture: ProviderCapturedResponse) => {
      events.push("capture"); pending = { capture: JSON.parse(JSON.stringify(capture)), claimId: "claim", ownerEpoch: "owner" };
    },
    onReadPending: async () => pending,
    onCaptureCandidate: async (_claim, candidate) => {
      events.push("candidate"); if (!pending) throw new Error("Missing capture"); pending.candidate = JSON.parse(JSON.stringify(candidate));
    },
    onTerminal: async record => { events.push("terminal"); records.push(record); pending = undefined; },
  };
  const decode = (value: unknown): ProviderCandidateValidation<{ target: string }> => {
    events.push("decode");
    if (typeof value !== "object" || value === null || !("target" in value) || typeof value.target !== "string") return { status: "unusable", kind: "malformed_output", message: "Missing target" };
    return { status: "usable", value: { target: value.target } };
  };
  const entry = {
    catalogId: "openai:fixture", maxAttempts: 3,
    preparedRequest: { transport: "fixture", providerProfileId: "openai" as const, catalogId: "openai:fixture", model: "fixture", body: {} },
    dispatch: async () => { dispatches++; return { target: "B" }; }, captureResponse: (value: unknown) => value,
    validate: decode, validateCapturedResponse: decode,
  };
  const run = (validateSemantic: (value: { target: string }) => Promise<ProviderCandidateValidation<{ target: string }>>) =>
    new ProviderExecutionCoordinator({ hooks, wait: async () => {} }).startCall(coordinate).executeManifest({ entries: [{ ...entry, validateSemantic }] });
  return { hooks, entry, events, records, run, get pending() { return pending; }, get dispatches() { return dispatches; } };
}

describe("durable provider semantic validation", () => {
  it("captures before decode, retains a decoded candidate on sandbox outage, and recovers without dispatch", async () => {
    const h = harness();
    await expect(h.run(async () => { h.events.push("sandbox"); throw new Error("sandbox unavailable"); })).rejects.toThrow("sandbox unavailable");
    expect(h.events).toEqual(["capture", "decode", "candidate", "sandbox"]);
    expect(h.pending?.candidate).toEqual({ status: "usable", value: { target: "B" } });
    expect(h.records).toHaveLength(0);
    const recovered = await h.run(async value => ({ status: "usable", value }));
    expect(recovered.value).toEqual({ target: "B" });
    expect(h.dispatches).toBe(1);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]?.validationClaim).toMatchObject({ id: "claim", ownerEpoch: "owner" });
  });

  it("recovers a raw capture when the process fails before saving the decoded candidate", async () => {
    const h = harness(), hooks = { ...h.hooks, onCaptureCandidate: async () => { throw new Error("storage unavailable"); } };
    await expect(new ProviderExecutionCoordinator({ hooks }).startCall(coordinate).execute(h.entry)).rejects.toThrow("storage unavailable");
    expect(h.pending?.candidate).toBeUndefined();
    expect((await h.run(async value => ({ status: "usable", value }))).value).toEqual({ target: "B" });
    expect(h.dispatches).toBe(1);
  });

  it("rejects a changed decoder candidate without accepting or paying for a replacement", async () => {
    const h = harness();
    await expect(h.run(async () => { throw new Error("interrupted"); })).rejects.toThrow();
    await expect(new ProviderExecutionCoordinator({ hooks: h.hooks }).startCall(coordinate).execute({ ...h.entry,
      validateCapturedResponse: () => ({ status: "usable", value: { target: "C" } }),
    })).rejects.toThrow("changed under the frozen decoder");
    expect(h.records).toHaveLength(0);
    expect(h.dispatches).toBe(1);
  });

  it("charges a recovered invalid decision once and retries under the normal finite policy", async () => {
    const h = harness();
    await expect(h.run(async () => { throw new Error("interrupted"); })).rejects.toThrow();
    let validationCalls = 0;
    await h.run(async value => ++validationCalls === 1 ? { status: "unusable", kind: "malformed_output", message: "Target is not eligible" } : { status: "usable", value });
    expect(h.dispatches).toBe(2);
    expect(h.records.map(record => [record.attemptOrdinal, record.disposition])).toEqual([[1, "retry_scheduled"], [2, "accepted"]]);
  });

  it("awaits semantic validation during accepted replay", async () => {
    let finished = false;
    const call = new ProviderExecutionCoordinator({ hooks: { onReadAccepted: async () => ({ value: { target: "B" }, attemptOrdinal: 1 }) } }).startCall(coordinate);
    await expect(call.execute({ ...harness().entry, dispatch: async () => { throw new Error("Must not dispatch"); },
      validateAcceptedValue: async () => { await Promise.resolve(); finished = true; return { status: "invalid", message: "stale frozen input" }; },
    })).rejects.toThrow("stale frozen input");
    expect(finished).toBe(true);
  });

  it("resumes the captured fallback entry and advances to the next sealed route after rejection", async () => {
    const h = harness();
    await expect(h.run(async () => { throw new Error("interrupted"); })).rejects.toThrow();
    h.pending!.capture.remainingAttempts = 0;
    h.pending!.capture.record.attemptOrdinal = 7;
    let admitted = 0;
    const result = await new ProviderExecutionCoordinator({ hooks: h.hooks }).startCall(coordinate).executeManifest({
      beforeDispatch: async () => { admitted++; },
      entries: [
        { ...h.entry, catalogId: "already-failed", dispatch: async () => { throw new Error("Must not redispatch an earlier route"); } },
        { ...h.entry, validateSemantic: async () => ({ status: "unusable" as const, kind: "malformed_output" as const, message: "illegal" }) },
        { ...h.entry, catalogId: "later-route", preparedRequest: { ...h.entry.preparedRequest, catalogId: "later-route" } },
      ],
    });
    expect(result.catalogId).toBe("later-route");
    expect(admitted).toBe(1);
    expect(h.dispatches).toBe(2);
    expect(h.records[0]?.disposition).toBe("exhausted");
  });

  it("uses remaining entry attempts rather than the global ordinal after recovery", async () => {
    const h = harness();
    await expect(h.run(async () => { throw new Error("interrupted"); })).rejects.toThrow();
    h.pending!.capture.record.attemptOrdinal = 7;
    let semanticCalls = 0;
    await h.run(async value => ++semanticCalls === 1 ? { status: "unusable", kind: "malformed_output", message: "illegal" } : { status: "usable", value });
    expect(h.dispatches).toBe(2);
    expect(h.records[0]?.disposition).toBe("retry_scheduled");
  });

  it("identifies package, slot and read subcall independently", () => {
    const original = providerSemanticCoordinateHash(coordinate.semantic);
    expect(providerSemanticCoordinateHash({ ...coordinate.semantic, subcallOrdinal: 1 })).not.toBe(original);
    expect(providerSemanticCoordinateHash({ ...coordinate.semantic, slot: "round1/action2" })).not.toBe(original);
    expect(providerSemanticCoordinateHash({ ...coordinate.semantic, packageDigest: "sha256:" + "b".repeat(64) })).not.toBe(original);
  });
});
