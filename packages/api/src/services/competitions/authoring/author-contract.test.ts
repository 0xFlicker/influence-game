import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createExactStructuredOutputArtifact } from "@influence/engine";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { validateValue } from "@influence/engine/competitions/schemas";
import { parsePortablePackage, verifyPortableDependencies } from "../portable-package";
import {
  auditTask, decodeAudit, decodeDesign, decodeDraft, decodeReview, designTask, packAuthorDraft,
  type AuthorBrief, type SourceDraft,
} from "./author-contract";
import { fixtureAudit as audit, fixtureDesign as design } from "./test-fixtures";

const root = resolve(import.meta.dir, "../../../../../..");
const brief: AuthorBrief = {
  brief: "A test of visible tokens", outcome: { kind: "selection", direction: "top", count: 2 },
  seatCount: 4, backgroundId: defaultCompetitionBackgroundId,
};
const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
const draft: SourceDraft = {
  entries, sourceFiles: Object.values(entries).sort().map(path => ({ path, content: `// Placeholder module for ${path}` })),
};

function assertNativeShape(node: Record<string, unknown>) {
  for (const key of ["const", "oneOf", "uniqueItems"]) expect(node).not.toHaveProperty(key);
  if (node.type === "object") {
    const properties = node.properties as Record<string, Record<string, unknown>>;
    expect(node.additionalProperties).toBe(false);
    expect(node.required).toEqual(Object.keys(properties));
    Object.values(properties).forEach(assertNativeShape);
  }
  if (node.enum) expect(node.type).toBeDefined();
  if (node.items) assertNativeShape(node.items as Record<string, unknown>);
  if (node.anyOf) {
    const variants = node.anyOf as { properties: Record<string, { enum?: unknown[] }> }[];
    const kinds = variants.map(variant => {
      if ("windows" in variant.properties) {
        // A fixed schedule has a distinct leading field and no kind discriminator.
        expect(Object.keys(variant.properties)).toEqual(["id", "maxOccurrences", "windows"]);
        return "windows";
      }
      expect(Object.keys(variant.properties)[0]).toBe("kind");
      expect(variant.properties.kind!.enum).toHaveLength(1);
      return variant.properties.kind!.enum![0];
    });
    expect(new Set(kinds).size).toBe(kinds.length);
    variants.forEach(assertNativeShape);
  }
}

test("each scoped response compiles as a native exact model decision and rejects malformed or expanded payloads", () => {
  for (const [task, decode, candidate] of [
    [designTask(brief), decodeDesign, design],
    [auditTask(brief, design), (v: unknown) => decodeAudit(design, v), audit],
  ] as const) {
    const check = (value: unknown) => ({ status: "valid" as const, value: decode(value) });
    const artifact = createExactStructuredOutputArtifact<unknown, unknown>({
      action: task.phase, name: task.phase, schema: task.schema, decodeProviderPayload: check, decodeAcceptedValue: check,
    });
    assertNativeShape(artifact.providerSchema);
    expect(validateValue<typeof candidate>(artifact.providerSchema, candidate)).toEqual(candidate);
    expect(decode(candidate)).toEqual(candidate);
    for (const value of [null, {}, "I made a game", "{", "{} {}", { ...candidate, extra: true }]) {
      expect(() => decode(value)).toThrow();
    }
  }
});

test("the designer freezes Mingle budgets and read-only queries independently of fixed conversations", () => {
  const { schema } = designTask(brief);
  const tool = { id: "score", label: "Preview score", inputSchema: '{"type":"object","properties":{},"required":[],"additionalProperties":false}' };
  const mingle = { kind: "mingle" as const, id: "negotiate", maxOccurrences: 2, start: "shared" as const, maxActions: 12, totalBytes: 2560, messageBytes: 320, tools: [tool] };
  const fixed = { id: "opening", maxOccurrences: 1, windows: [{ kind: "lobby" as const, profile: "short" as const }] };
  const candidate: typeof design = { ...design, communication: [fixed, mingle] };
  expect(validateValue<typeof design>(schema, candidate)).toEqual(candidate);
  expect(decodeDesign(candidate)).toEqual(candidate);
  for (const replacement of [
    { start: "random" }, { maxActions: 0 }, { totalBytes: 1.5 }, { messageBytes: -1 }, { maxOccurrences: 0 },
    { windows: fixed.windows }, { tools: [tool, tool] }, { tools: [{ ...tool, id: "search_memory" }] },
    ...["{", "{}", '{"type":"object"}', '{"$ref":"#/anything"}',
      '{"type":"object","properties":{"id":{"type":"string"}},"additionalProperties":false}'].map(inputSchema => ({ tools: [{ ...tool, inputSchema }] })),
  ]) expect(() => decodeDesign({ ...design, communication: [{ ...mingle, ...replacement }] })).toThrow();
});

test("the authoring and provider schemas allow repeated discussions up to positive safe integer counts", () => {
  const { schema } = designTask(brief);
  const plan = (maxOccurrences: number): typeof design => ({ ...design, communication: [
    { id: "before-round", maxOccurrences: 12, windows: [{ kind: "lobby", profile: "short" }] },
    { id: "between-bids", maxOccurrences, windows: [{ kind: "lobby", profile: "single" }] },
  ] });
  for (const count of [1, 192, Number.MAX_SAFE_INTEGER]) {
    const candidate = plan(count);
    expect(validateValue<typeof design>(schema, candidate)).toEqual(candidate);
    expect(decodeDesign(candidate)).toEqual(candidate);
  }
  for (const count of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => validateValue(schema, plan(count))).toThrow("maxOccurrences");
    expect(() => decodeDesign(plan(count))).toThrow("maxOccurrences");
  }
});

test("design, independent audit and draft semantics are checked before accepting a candidate", () => {
  const proposal = decodeDesign({ ...design, issues: ["unresolved"] });
  expect(() => decodeReview(audit, proposal)).toThrow("unresolved");
  expect(() => decodeDesign({ ...design, rationale: "All fixed" }, proposal)).toThrow("unchanged");
  expect(() => decodeDesign({ ...design, configJson: "[]" })).toThrow("one JSON object");
  expect(() => decodeDesign({ ...design, rules: [...design.rules, design.rules[0]] })).toThrow("unique identity");
  expect(() => decodeAudit(design, { ...audit, verdict: "needs_revision", findings: ["bad math"] })).toThrow("bad math");
  expect(() => decodeAudit(design, { ...audit, fixtures: [] })).toThrow("fixtures");
  expect(() => decodeAudit(design, { ...audit, ruleIds: audit.ruleIds.slice(1) })).toThrow("each frozen rule");
  expect(() => decodeDraft({ ...draft, entries: { ...entries, rules: entries.context } })).toThrow("own source entry");
  expect(() => decodeDraft({ ...draft, entries: { ...entries, rules: "missing.ts" } })).toThrow("Entry absent");
  for (const path of ["../outside.ts", "package.json", entries.rules, "rules.ts/nested.ts", "node_modules/foo.ts", ".hidden.ts"]) {
    expect(() => decodeDraft({ ...draft, sourceFiles: [...draft.sourceFiles, { path, content: "bad" }] })).toThrow();
  }
});

test("an auction correction preserves the brief and fixes the discussion limit and shared award before review", () => {
  const auction = { ...brief, brief: "Twelve blind auctions. Raise by 30 until release. Each player starts with 500." };
  const proposal = decodeDesign({ ...design, communication: [
    { id: "round", maxOccurrences: 12, windows: [{ kind: "lobby", profile: "short" }] },
    { id: "beat", maxOccurrences: 12, windows: [{ kind: "lobby", profile: "single" }] },
  ], interfaceNotes: "Two tied winners of one point each score 1.", issues: ["Too few discussions.", "Wrong point totals."] });
  const task = designTask(auction, undefined, "Fix the proposal", proposal);
  expect(JSON.parse(task.user)).toMatchObject({ brief: auction.brief, proposal });
  expect(task.system).toContain("split the round's points equally");
  const corrected = decodeDesign({ ...proposal, issues: [],
    communication: [proposal.communication[0], { ...proposal.communication[1], maxOccurrences: 192 }],
    interfaceNotes: "Two tied winners of one point each score 0.5." }, proposal);
  const independent = JSON.parse(auditTask(auction, corrected).user);
  expect(independent.design).toEqual(corrected);
  expect(independent).not.toHaveProperty("proposal");
});

test("an explained review veto is a valid decision while only a fully checked design can pass", () => {
  const veto = { verdict: "needs_revision" as const, findings: ["Two rules disagree about ties."], ruleIds: [], examples: [], fixtures: [] };
  expect(decodeReview(veto, design)).toEqual(veto);
  expect(() => decodeAudit(design, veto)).toThrow("Two rules disagree about ties.");
  for (const findings of [[], ["  "]]) {
    expect(() => decodeReview({ ...veto, findings }, design)).toThrow("concrete finding");
  }
  for (const invalid of [null, {}, "needs_revision", { ...veto, extra: true }, { ...veto, fixtures: undefined }]) {
    expect(() => decodeReview(invalid, design)).toThrow("Invalid competition design review");
  }
  expect(decodeReview(audit, design)).toEqual(audit);
  expect(() => decodeReview({ ...audit, fixtures: [] }, design)).toThrow("fixtures");
  expect(() => decodeReview({ ...audit, findings: veto.findings }, design)).toThrow("unresolved findings");
});

test("the worker packs the independent checks, human examples and source into an ordinary locked portable archive", async () => {
  const extra = { id: "tie", description: "Same number of tokens", expected: "Roster order wins." };
  const bytes = await packAuthorDraft(root, "sample", brief, design, { ...audit, examples: [...audit.examples, extra] }, draft);
  const pkg = parsePortablePackage(bytes);
  await verifyPortableDependencies(root, pkg);
  expect(pkg.lock.slug).toBe("sample");
  expect(pkg.brief).toBe(brief.brief);
  expect(pkg.catalog).toEqual({
    seatCount: 4, outcome: brief.outcome, backgroundId: brief.backgroundId,
    example: { description: audit.examples[0]!.description, expected: audit.examples[0]!.expected },
    additionalExamples: [{ description: extra.description, expected: extra.expected }],
  });
  expect(pkg.design).toEqual(design);
  expect(pkg.fixtures.fixtures).toEqual(audit.fixtures);
  expect(pkg.entries).toEqual(entries);
  expect(pkg.sourceFiles).toEqual(draft.sourceFiles);
});

test("revision scopes omit operator metadata and sealed tests, when preparing a new design", async () => {
  const base = parsePortablePackage(await packAuthorDraft(root, "sample", brief, design, audit, draft));
  const request = { ...brief, brief: "Break ties by seat in reverse.", requestId: "operator-id", maxBuildCostUsd: 25 };
  const revision = designTask(request, base);
  const independent = auditTask(request, design);
  for (const task of [revision, independent]) {
    expect(task.user).toContain(request.brief);
    expect(task.user).not.toContain("operator-id");
    expect(task.user).not.toContain("maxBuildCostUsd");
    expect(task.user).not.toContain(base.sourceDigest);
    expect(task.user).not.toContain("cannot-steal-turn");
    expect(task.system).toContain("packageOperations");
    expect(task.system).toContain("playerLabels");
  }
  expect(JSON.parse(revision.user).previous).toEqual({ brief: base.brief, design });
  expect(independent.user).not.toContain(brief.brief);
  expect(independent.user).not.toContain("sourceFiles");
  expect(independent.system).toContain("inputJson");
  const review = auditTask(request, design, "Recheck tie rules", base);
  expect(JSON.parse(review.user).previous).toEqual({
    design: base.design, examples: [base.catalog.example], fixtures: base.fixtures.fixtures,
  });
  expect(review.user).not.toContain("Placeholder module");
  expect(review.user).not.toContain(base.sourceDigest);
});
