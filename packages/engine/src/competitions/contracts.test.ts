import { describe, expect, test } from "bun:test";
import { canonicalDigest, assertConcreteSchema, digestSchema } from "./schemas";
import { makeRequest, parseResponse, validateRequest, type OperationContract } from "./protocol";
import { competitionOutcomeText, resultFromRanking, assertCompetitionResult, validateCommission } from "./result";
import { assertArtifactPath, validateInventory } from "./package-integrity";

const contract = { inputSchema: { type: "integer" }, outputSchema: { type: "integer" } };
const digest = canonicalDigest("fixture");
describe("competition protocol", () => {
  test("correlation, closed envelopes and whole-output integrity", () => {
    const request = makeRequest(digest, "next", 7, "r1");
    expect(validateRequest(request, "next", contract)).toEqual(request);
    const response = { protocolVersion: 1 as const, requestId: "r1", packageDigest: digest, inputDigest: request.inputDigest, ok: true as const, output: 8, outputDigest: canonicalDigest(8) };
    expect(parseResponse(JSON.stringify(response), request, contract)).toEqual(response);
    for (const bad of ["", "{", "{}", "narration", JSON.stringify(response) + "\n{}", JSON.stringify({ ...response, extra: true }), JSON.stringify({ ...response, requestId: "other" }), JSON.stringify({ ...response, output: 9 })]) {
      expect(() => parseResponse(bad, request, contract)).toThrow();
    }
    expect(() => validateRequest({ ...request, body: 9 }, "next", contract)).toThrow("digest mismatch");
    expect(() => validateRequest({ ...request, operation: "eval" }, "next", contract)).toThrow();
  });
  test("package schemas cannot accept unrestricted objects or external references", () => {
    for (const schema of [{}, { type: "object" }, { type: "object", additionalProperties: true }, { $ref: "https://example.com/schema" }, { type: "array", items: {} }]) expect(() => assertConcreteSchema(schema)).toThrow();
    expect(() => assertConcreteSchema({ type: "object", properties: { flag: { const: false }, none: { const: null } }, required: ["flag", "none"], additionalProperties: false })).not.toThrow();
    expect(() => assertConcreteSchema({ $ref: "#/$defs/loose", $defs: { loose: {} } })).toThrow("Unconstrained");
    expect(() => assertConcreteSchema({ $ref: "#/$defs/missing", $defs: { exact: { type: "integer" } } })).toThrow("Missing");
    expect(() => assertConcreteSchema({ $ref: "#/$defs/loop", $defs: { loop: { $ref: "#/$defs/loop" } } })).toThrow("cycle");
    expect(() => assertConcreteSchema({ $ref: "#/$defs/exact", $defs: { exact: { type: "integer" }, loose: {} } })).toThrow("Unconstrained");
    expect(() => assertConcreteSchema({ $ref: "#/$defs/node", $defs: { node: { type: "object", properties: { next: { anyOf: [{ type: "null" }, { $ref: "#/$defs/node" }] } }, required: ["next"], additionalProperties: false } } })).not.toThrow();
    expect(() => assertConcreteSchema({ type: "string", pattern: "(a+)+$" })).toThrow("fixed SHA-256");
    expect(() => assertConcreteSchema({ type: "object", properties: {}, additionalProperties: false, patternProperties: { ".*": { type: "string" } } })).toThrow("Unsupported");
    expect(() => assertConcreteSchema(digestSchema)).not.toThrow();
    expect(() => assertConcreteSchema({ type: "string", description: "x".repeat(512 * 1024) })).toThrow("complexity");
    let nested: object = { type: "string" }; for (let i = 0; i < 66; i++) nested = { type: "array", items: nested };
    expect(() => assertConcreteSchema(nested)).toThrow("complexity");
  });
  test("warmed envelope validation observes nested schema changes, replacement and operation identity", () => {
    const input = { type: "object", properties: { value: { type: "integer", minimum: 0 } }, required: ["value"], additionalProperties: false };
    const output = structuredClone(input);
    const mutable: OperationContract = { inputSchema: input, outputSchema: output };
    const request = makeRequest(digest, "next", { value: 1 }, "mutable");
    const response = { protocolVersion: 1 as const, requestId: request.requestId, packageDigest: digest, inputDigest: request.inputDigest, ok: true as const, output: { value: 1 }, outputDigest: canonicalDigest({ value: 1 }) };
    for (let call = 0; call < 3; call++) {
      expect(validateRequest(request, "next", mutable)).toEqual(request);
      expect(parseResponse(JSON.stringify(response), request, mutable)).toEqual(response);
    }
    const propose = makeRequest(digest, "propose", { value: 1 }, "another-operation");
    expect(validateRequest(propose, "propose", mutable)).toEqual(propose);
    expect(() => validateRequest(request, "propose", mutable)).toThrow();
    input.properties.value.minimum = 2;
    output.properties.value.minimum = 2;
    expect(() => validateRequest(request, "next", mutable)).toThrow();
    expect(() => parseResponse(JSON.stringify(response), request, mutable)).toThrow();
    const valid = makeRequest(digest, "next", { value: 3 }, "current-definition");
    expect(validateRequest(valid, "next", mutable)).toEqual(valid);
    mutable.inputSchema = { type: "string" };
    mutable.outputSchema = { type: "string" };
    expect(() => validateRequest(valid, "next", mutable)).toThrow();
    expect(() => parseResponse(JSON.stringify(response), request, mutable)).toThrow();
    const textRequest = makeRequest(digest, "next", "new schema", "new-definition");
    expect(validateRequest(textRequest, "next", mutable)).toEqual(textRequest);
    const textResponse = { ...response, requestId: textRequest.requestId, inputDigest: textRequest.inputDigest, output: "new output", outputDigest: canonicalDigest("new output") };
    expect(parseResponse(JSON.stringify(textResponse), textRequest, mutable)).toEqual(textResponse);
    expect(() => parseResponse(JSON.stringify({ ...textResponse, extra: true }), textRequest, mutable)).toThrow();
    expect(() => parseResponse(JSON.stringify({ ...textResponse, outputDigest: digest }), textRequest, mutable)).toThrow("digest mismatch");
  });
  test("inventory rejects unsafe, duplicate and undeclared path forms", () => {
    for (const path of ["/x", "../x", "a/../x", "a//x", "a/./x", "C:x", "a\\x", "a\0x", ""]) expect(() => assertArtifactPath(path)).toThrow();
    const file = { path: "rules.js", role: "rules" as const, sha256: digest, byteLength: 5 };
    expect(() => validateInventory([file, file])).toThrow("Duplicate");
    expect(() => validateInventory([{ ...file, byteLength: -1 }])).toThrow();
  });
});
describe("House selection authority", () => {
  const roster = ["a", "b", "c", "d", "e", "f"];
  const ranking = ["f", "d", "b", "a", "e", "c"];
  test("all K and directions preserve exact set membership in roster order", () => {
    for (let count = 1; count <= 6; count++) for (const direction of ["top", "bottom"] as const) {
      const requirement = { kind: "selection" as const, direction, count };
      const chosen = direction === "top" ? ranking.slice(0, count) : ranking.slice(6 - count);
      const expected = { kind: "selection" as const, playerIds: roster.filter(id => chosen.includes(id)) };
      expect(resultFromRanking(roster, ranking, requirement)).toEqual(expected);
      expect(assertCompetitionResult(expected, roster, ranking, requirement)).toEqual(expected);
    }
    expect(resultFromRanking(roster, ranking, { kind: "ranking" })).toEqual({ kind: "ranking", orderedPlayerIds: ranking });
  });
  test("rules announce the commissioned ranking or the exact selected group", () => {
    expect(competitionOutcomeText({ kind: "ranking" })).toBe("The House records the full ranking.");
    expect(competitionOutcomeText({ kind: "selection", direction: "top", count: 1 })).toBe("The House selects the top 1 player in the final ranking.");
    expect(competitionOutcomeText({ kind: "selection", direction: "bottom", count: 2 })).toBe("The House selects the bottom 2 players in the final ranking.");
  });
  test("invalid counts, rankings, consequences and result substitutions fail", () => {
    for (const count of [0, -1, 1.5, 7]) expect(() => resultFromRanking(roster, ranking, { kind: "selection", direction: "top", count })).toThrow();
    expect(() => resultFromRanking(roster, ["a", "a", "c", "d", "e", "f"], { kind: "ranking" })).toThrow();
    expect(() => assertCompetitionResult({ kind: "selection", playerIds: ["c"] }, roster, ranking, { kind: "selection", direction: "top", count: 1 })).toThrow();
    expect(() => validateCommission({ outcome: { kind: "ranking" }, consequence: { kind: "eliminate" }, criteriaId: "score", tiePolicyId: "seed" }, roster)).toThrow();
  });
});
