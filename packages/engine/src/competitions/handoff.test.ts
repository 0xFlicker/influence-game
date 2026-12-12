import { expect, test } from "bun:test";
import { canonicalDigest } from "./schemas";
import { validateDesignInput, validateHouseHandoff, type DesignInputManifest, type HouseHandoff } from "./handoff";

const input: DesignInputManifest = { version: 1, mode: "blind", seatCount: 6, brief: "A negotiation game", commission: { outcome: { kind: "selection", direction: "top", count: 2 }, consequence: { kind: "record_result" }, criteriaId: "exchange_score_v1", tiePolicyId: "coins_then_priority_v1" }, budget: { maxBuildAttempts: 2, maxImageRequests: 0, maxProviderCostUsd: 50 }, sources: [], capabilities: [{ id: "sdk", version: 1, digest: canonicalDigest("sdk") }] };
const spec = "Frozen rules";
const handoff: HouseHandoff = { version: 1, inputDigest: canonicalDigest(input), specificationDigest: canonicalDigest(spec), rules: [{ id: "EX01", text: spec }], communicationPolicyDigest: canonicalDigest("finite"), presentation: ["rules", "progression", "assets", "visual_mode", "results"].map(kind => ({ kind: kind as HouseHandoff["presentation"][number]["kind"], requirements: "Required" })), independentExamples: [{ id: "Q01", description: "Known state", expected: "Known score" }], issues: [] };
test("binds implementer and independent test author to the same frozen inputs", () => {
  expect(validateHouseHandoff(handoff, input, spec)).toEqual(handoff);
  expect(() => validateHouseHandoff(handoff, { ...input, mode: "informed" }, spec)).toThrow("mismatch");
  expect(() => validateHouseHandoff(handoff, input, "Changed rules")).toThrow("mismatch");
  expect(() => validateHouseHandoff({ ...handoff, extra: true }, input, spec)).toThrow();
  expect(() => validateHouseHandoff({ ...handoff, presentation: handoff.presentation.slice(1) }, input, spec)).toThrow();
});
test("blind design excludes identifiable sources and unresolved rules stop implementation", () => {
  expect(() => validateDesignInput({ ...input, sources: [{ id: "players", digest: canonicalDigest("players"), kind: "players", use: "design" }] })).toThrow("Blind");
  expect(() => validateHouseHandoff({ ...handoff, issues: [{ kind: "underspecified_case", ruleIds: ["EX01"], description: "Unresolved tie" }] }, input, spec)).toThrow("unresolved");
});
