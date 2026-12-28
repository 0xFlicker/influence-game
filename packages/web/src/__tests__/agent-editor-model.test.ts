import { describe, expect, test } from "bun:test";
import { AGENT_EDITOR_DRAFT_VERSION } from "../app/dashboard/agents/agent-editor-storage";
import {
  canonicalDraft,
  createRequestId,
  isStoredDraft,
  mergeAgentDraft,
  parseReferenceRequest,
  parseStoredDraft,
  type ReferenceRequest,
  type StoredEditorDraft,
} from "../app/dashboard/agents/agent-editor/draft-model";
import { initialValues, validateProfile } from "../app/dashboard/agents/agent-editor/profile-model";

const scope = "create:manage:none";
const reference: ReferenceRequest = {
  draftScope: scope,
  operation: "create",
  requestId: createRequestId(),
  name: "Inez",
  personaKey: "diplomat",
  avatarUrl: null,
  fullBodyReferenceUrl: null,
  performanceInstructions: "Smile.",
  visualDesign: "Green coat.",
};
const draft: StoredEditorDraft = {
  version: AGENT_EDITOR_DRAFT_VERSION,
  savedAt: "2026-12-10T00:00:00Z",
  creationRequestId: createRequestId(),
  base: initialValues(),
  current: { ...initialValues(), name: "Inez" },
  referenceRequest: reference,
};

describe("agent editor recovery", () => {
  test("local and account documents enforce the same editor ownership on image commands", () => {
    expect(parseStoredDraft(JSON.stringify(draft), scope)).toEqual(
      JSON.parse(JSON.stringify(draft)),
    );
    expect(isStoredDraft(draft, scope)).toBe(true);
    expect(isStoredDraft(draft, "create:daily_free:different")).toBe(false);
    expect(isStoredDraft(draft, scope, "other-agent")).toBe(false);
    expect(parseReferenceRequest(JSON.stringify(reference), scope)).toEqual(reference);
    expect(parseReferenceRequest(JSON.stringify(reference), scope, "other-agent")).toBeNull();
    expect(
      parseReferenceRequest(JSON.stringify({ ...reference, operation: "bad" }), scope),
    ).toBeNull();
    expect(parseReferenceRequest("{", scope)).toBeNull();
  });

  test("malformed continuations remain unreadable instead of mounting a broken chat", () => {
    const conversation = {
      stage: "character",
      messages: [{ role: "user", text: "Hello" }],
      input: "",
      ended: false,
      sections: ["name"],
    };
    expect(isStoredDraft({ ...draft, conversation }, scope)).toBe(true);
    for (const partial of [
      { messages: {} },
      { messages: [{ role: "user" }] },
      { sections: ["unknown"] },
      { input: 1 },
      { continuationToken: {} },
    ]) {
      expect(
        isStoredDraft({ ...draft, conversation: { ...conversation, ...partial } }, scope),
      ).toBe(false);
    }
    expect(isStoredDraft({ ...draft, candidateImage: {} }, scope)).toBe(false);
    const candidateImage = {
      requestId: reference.requestId,
      fullBodyReferenceUrl: "/body.webp",
      avatarUrl: "/head.webp",
      headSuggestion: { sourceUrl: "/body.webp" },
      portraitCrop: { sourceUrl: "/body.webp", x: 0, y: 0, width: 1, height: 1 },
    };
    expect(isStoredDraft({ ...draft, candidateImage }, scope)).toBe(false);
    for (const patch of [
      { visualDesign: [] },
      { explicitAvatarUrl: {} },
      { portraitCrop: { width: 0 } },
    ]) {
      expect(isStoredDraft({ ...draft, current: { ...draft.current, ...patch } }, scope)).toBe(
        false,
      );
    }
    expect(isStoredDraft({ ...draft, submission: { id: "orphan" } }, scope)).toBe(false);
    expect(parseStoredDraft("{", scope)).toBeNull();
  });

  test("order and timestamp differences alone do not prompt a two-draft choice", () => {
    const { name, ...rest } = draft.current;
    const equivalent = { ...draft, savedAt: "2026-12-11T00:00:00Z", current: { name, ...rest } };
    expect(canonicalDraft(equivalent)).toEqual(canonicalDraft(draft));
    expect(canonicalDraft({ ...draft, current: { ...draft.current, name: "New" } })).not.toEqual(
      canonicalDraft(draft),
    );
  });

  test("rebase uses only declared profile fields, preserving independent edits", () => {
    const local = { ...draft.current, strategyStyle: "Trust one player.", extra: "unrecognized" };
    const remote = { ...draft.base, werewolfStrategyStyle: "Ask what changed." };
    const result = mergeAgentDraft(draft.base, local, remote);
    expect(result.conflicts).toEqual([]);
    expect(result.merged).toEqual({ ...remote, name: "Inez", strategyStyle: "Trust one player." });
  });
});

test.each(["strategyStyle", "werewolfStrategyStyle"] as const)(
  "a %s proposal cannot be saved unchanged or satisfied by editing the other game",
  (field) => {
    const comparison = {
      field,
      baseline: "Original",
      initialWorking: "Proposal",
      baselineLabel: "Current",
      requireChange: true,
    };
    const current = {
      ...initialValues(undefined, comparison),
      name: "Inez",
      personality: "Observant",
      gender: "female" as const,
    };
    const other = field === "strategyStyle" ? "werewolfStrategyStyle" : "strategyStyle";
    expect(current[field]).toBe("Proposal");
    expect(current[other]).toBe("");
    expect(validateProfile({ ...current, [other]: "Different" }, comparison)[field]).toBeTruthy();
    expect(
      validateProfile({ ...current, [field]: "  Original  " }, comparison)[field],
    ).toBeTruthy();
    expect(
      validateProfile({ ...current, [field]: "  Proposal  " }, comparison)[field],
    ).toBeTruthy();
    expect(validateProfile({ ...current, [field]: "New approach" }, comparison)).toEqual({});
  },
);
