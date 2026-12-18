import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Window } from "happy-dom";
import { useState } from "react";
import type { AgentCreationAction } from "@influence/engine/agent-creation-assistant";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import {
  AgentCreationChat,
  type CharacterChatProfile,
  type CharacterSection,
  type CreationTurnOutcome,
} from "../app/dashboard/agents/agent-creation-chat";

const originalFetch = globalThis.fetch;
const globalKeys = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "InputEvent", "localStorage"] as const;
const saved = new Map(globalKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;
let nextAction: AgentCreationAction;
let nextReply: string;
let nextVisualDesign: string;
let fetchCalls: number;
let turnCalls: Array<{ message: string; sections: CharacterSection[]; creationTraitIds: AgentCreationTraitId[] }>;
let appearances: Array<{ description: string; operation: "create" | "edit"; precomputedVisualDesign?: string }>;
let revealCalls: Array<{ creationTraitIds: AgentCreationTraitId[]; visualNote: string; precomputedVisualDesign?: string }>;

const profile: CharacterChatProfile = {
  name: "Mira Vale",
  personaKey: "diplomat",
  gender: "female",
  personality: "A warm diplomat who keeps receipts.",
  backstory: "An exiled ambassador.",
  strategyStyle: "Build trust.",
  werewolfStrategyStyle: "Compare claims.",
  performanceInstructions: "Quiet gestures.",
  visualDesign: "Blue coat.",
};

beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const key of globalKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
  nextAction = "update_character";
  nextReply = "Updated Mira. Tell me what else to tweak or press ↑ to bring her to life.";
  nextVisualDesign = "A tailored cobalt coat over silver trim.";
  turnCalls = [];
  appearances = [];
  revealCalls = [];
  fetchCalls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      fetchCalls++;
      return Response.json({
        action: nextAction,
        reply: nextReply,
        profile:
          nextAction === "clarify" || nextAction === "end_abuse" || nextAction === "end_fatigue"
            ? null
            : { ...profile, visualDesign: nextVisualDesign },
        updatedFields: nextAction === "clarify" ? [] : ["personality"],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
  dom.close();
  globalThis.fetch = originalFetch;
  for (const key of globalKeys) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function mount(options: {
  withIngredients?: boolean;
  hasImage?: boolean;
  headRequired?: boolean;
  withReveal?: boolean;
  editing?: boolean;
  onCreationTurn?: (input: {
    message: string;
    creationTraitIds: AgentCreationTraitId[];
    history: string[];
    draft: CharacterChatProfile;
    sections: CharacterSection[];
    hasImage: boolean;
    editing: boolean;
    continuationToken?: string;
  }) => Promise<CreationTurnOutcome>;
} = {}) {
  const {
    withIngredients = false,
    hasImage = false,
    headRequired = false,
    withReveal = true,
    editing = false,
    onCreationTurn,
  } = options;
  function Harness() {
    const [ids, setIds] = useState<AgentCreationTraitId[]>([]);
    const [draft, setDraft] = useState(
      withIngredients ? { ...profile, personality: "", name: "" } : profile,
    );
    return (
      <AgentCreationChat
        editing={editing}
        creationTraitIds={ids}
        onCreationTraitIdsChange={withIngredients ? setIds : undefined}
        profile={draft}
        onCreationTurn={
          onCreationTurn ??
          (async (input) => {
            turnCalls.push({
              message: input.message,
              sections: input.sections,
              creationTraitIds: [...input.creationTraitIds],
            });
            const res = await fetch("/api/agent-profiles/creation-turn", {
              method: "POST",
              body: JSON.stringify(input),
            });
            const data = (await res.json()) as {
              action: AgentCreationAction;
              reply: string;
              profile: CharacterChatProfile | null;
            };
            if (data.profile) {
              setDraft((current) => ({ ...current, ...data.profile }));
            }
            return {
              action: data.action,
              reply: data.reply,
              hasCharacter: Boolean(data.profile),
              visualDesign: data.profile?.visualDesign,
            };
          })
        }
        onPrepareVisualReveal={
          withReveal
            ? async (input) => {
                revealCalls.push({
                  creationTraitIds: [...input.creationTraitIds],
                  visualNote: input.visualNote,
                  precomputedVisualDesign: input.precomputedVisualDesign,
                });
              }
            : undefined
        }
        onAppearance={async (description, operation, precomputedVisualDesign) => {
          appearances.push({ description, operation, precomputedVisualDesign });
          return true;
        }}
        busy={false}
        blocked={false}
        headRequired={headRequired}
        hasImage={hasImage}
        onHeadshot={() => {}}
      />
    );
  }
  return render(<Harness />);
}

test("empty creator shows House mark, minimalist composer without redundant eyebrow, and opens zero-reflow ideas popover", () => {
  const view = mount({ withIngredients: true });
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect(view.getByText(/separate strategy notes for each game/)).toBeTruthy();
  expect(view.container.querySelector('img[src="/logo.png"]')).toBeTruthy();
  expect(view.queryByText("Your response")).toBeNull();
  expect(view.getByLabelText("Message the character assistant").classList.contains("agent-creation-composer")).toBe(true);
  // Popover starts closed (zero visual clutter)
  expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  expect(view.getByRole("dialog", { name: "Character ideas" })).toBeTruthy();
  expect(view.getByRole("group", { name: "Background suggestions" })).toBeTruthy();
});

test("empty ↑ CTA is enabled once character exists and launches direct visual reveal with 0 LLM turns", async () => {
  const view = mount({ withReveal: true });
  const bringToLifeButton = view.getByRole("button", { name: "Bring Mira Vale to life" });
  expect(bringToLifeButton.hasAttribute("disabled")).toBe(false);
  expect(bringToLifeButton.getAttribute("data-ready-reveal")).toBe("true");
  await act(async () => fireEvent.click(bringToLifeButton));
  await waitFor(() => expect(revealCalls).toHaveLength(1));
  expect(revealCalls[0]).toEqual({
    creationTraitIds: [],
    visualNote: "",
    precomputedVisualDesign: undefined,
  });
  expect(fetchCalls).toBe(0);
});

test("opening Look & style popover preserves typed composer text without overwriting it", () => {
  function Harness() {
    const [ids, setIds] = useState<AgentCreationTraitId[]>([]);
    return (
      <AgentCreationChat
        creationTraitIds={ids}
        onCreationTraitIdsChange={setIds}
        profile={profile}
        onPrepareVisualReveal={async () => {}}
        onAppearance={async () => true}
        busy={false}
        blocked={false}
        headRequired={false}
        hasImage={false}
        onHeadshot={() => {}}
      />
    );
  }
  const activeView = render(<Harness />);
  const textarea = activeView.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: "Velvet coat with glowing silver seams" } });
  fireEvent.click(activeView.getByRole("button", { name: "Look & style" }));
  const popover = activeView.getByRole("dialog", { name: "Look & style ingredients" });
  const formButton = within(popover).getAllByRole("button", { name: /^Add / })[0]!;
  fireEvent.click(formButton);
  expect(textarea.value).toBe("Velvet coat with glowing silver seams");
  // Pressing Escape closes the popover cleanly without wiping text
  fireEvent.keyDown(document, { key: "Escape" });
  expect(activeView.queryByRole("dialog", { name: "Look & style ingredients" })).toBeNull();
  expect(textarea.value).toBe("Velvet coat with glowing silver seams");
});

test("pure visual turn returning bring_to_life hands precomputed visualDesign straight to reveal without extra visual pre-pass", async () => {
  nextAction = "bring_to_life";
  nextReply = "Mira steps onto the stage in midnight velvet.";
  nextVisualDesign = "Full-body portrait of Mira in a tailored midnight velvet trench coat and silver cuffs.";
  const view = mount({ withReveal: true });
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Midnight velvet trench coat and silver cuffs" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(revealCalls).toHaveLength(1));
  expect(revealCalls[0]).toEqual({
    creationTraitIds: [],
    visualNote: "Midnight velvet trench coat and silver cuffs",
    precomputedVisualDesign:
      "Full-body portrait of Mira in a tailored midnight velvet trench coat and silver cuffs.",
  });
  expect(view.getByText("Mira steps onto the stage in midnight velvet.")).toBeTruthy();
});

test("mixed personality + visual update stays in chat and keeps Bring to life ready", async () => {
  nextAction = "update_character";
  nextReply = "Made Mira colder and noted the brass monocle for her look.";
  const view = mount({ withReveal: true });
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Make her colder and give her a cracked brass monocle" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByText("Made Mira colder and noted the brass monocle for her look.")).toBeTruthy(),
  );
  expect(revealCalls).toHaveLength(0);
  expect(view.getByRole("button", { name: "Bring Mira Vale to life" })).toBeTruthy();
});

test("the House mark and disabled Generating… composer stay in place through a clarification", async () => {
  const response = Promise.withResolvers<Response>();
  let sentDraft: Record<string, string> | undefined;
  globalThis.fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      sentDraft = (JSON.parse(String(init?.body)) as { draft: Record<string, string> }).draft;
      return response.promise;
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = mount({ withIngredients: true });
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "What is empowerment?" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  const textarea = view.getByLabelText("Message the character assistant");
  expect(textarea.getAttribute("data-updating")).toBe("true");
  expect(textarea.hasAttribute("disabled")).toBe(true);
  expect(textarea.getAttribute("placeholder")).toBe("Generating…");
  await waitFor(() => expect(sentDraft?.strategyStyle).toBe("Build trust."));
  await act(async () =>
    response.resolve(
      Response.json({
        action: "clarify",
        reply: "Empowerment can choose the format and break a tie, but gives no immunity. Would your character seek it?",
        profile: null,
        updatedFields: [],
      }),
    ),
  );
  await waitFor(() => expect(view.getByText(/Empowerment can choose the format/)).toBeTruthy());
  expect(textarea.hasAttribute("data-updating")).toBe(false);
  expect(textarea.hasAttribute("disabled")).toBe(false);
  expect(textarea.getAttribute("placeholder")).toBe("Tell me about your character…");
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect(appearances).toHaveLength(0);
});

test.each([
  ["end_abuse" as const, "I’m ending this conversation here. Your draft is still available in Advanced create."],
  ["end_fatigue" as const, "We seem to be going in circles, so I’m going to stop here. Your draft is still available in Advanced create."],
])("%s ends chat while preserving the character", async (endAction, reply) => {
  nextAction = endAction;
  nextReply = reply;
  const view = mount();
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Please change this character" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await view.findByText(reply);
  expect(view.queryByLabelText("Message the character assistant")).toBeNull();
  expect(view.getByRole("button", { name: "Revise Character prompt" })).toBeTruthy();
  expect(fetchCalls).toBe(1);
});

test("starter pills sample each row, show as composer chips, and can be sent without typing", async () => {
  const random = spyOn(Math, "random").mockReturnValue(0);
  try {
    const view = mount({ withIngredients: true });
    fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
    const background = view.getByRole("group", { name: "Background suggestions" });
    const [first, second] = within(background)
      .getAllByRole("button")
      .map((button) => button.textContent!);
    expect(within(background).getAllByRole("button")).toHaveLength(8);
    expect(within(view.getByRole("group", { name: "Game strategy suggestions" })).getAllByRole("button")).toHaveLength(4);
    expect(within(view.getByRole("group", { name: "Gender suggestions" })).getAllByRole("button")).toHaveLength(3);

    fireEvent.click(view.getByRole("button", { name: `Add ${first} ingredient` }));
    fireEvent.click(view.getByRole("button", { name: `Add ${second} ingredient` }));
    fireEvent.click(view.getByRole("button", { name: `Remove ${second} ingredient` }));
    expect(view.queryByRole("button", { name: `Remove ${second} ingredient` })).toBeNull();
    expect(view.getByRole("button", { name: `Remove ${first} ingredient` })).toBeTruthy();

    await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
    await waitFor(() => expect(turnCalls).toHaveLength(1));
    expect(view.container.querySelector(`[data-message-tag="${first}"]`)).toBeTruthy();
    expect(view.queryByText("Your character starts here.")).toBeNull();
    expect(view.getByRole("button", { name: "Revise Character prompt" })).toBeTruthy();
  } finally {
    random.mockRestore();
  }
});

test("a browser timeout gives a useful error and preserves the text and ingredient chips", async () => {
  globalThis.fetch = Object.assign(
    async () => {
      throw new DOMException("signal timed out", "TimeoutError");
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = mount({ withIngredients: true });
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  const [first, second] = within(view.getByRole("group", { name: "Background suggestions" }))
    .getAllByRole("button")
    .map((button) => button.textContent!);
  fireEvent.click(view.getByRole("button", { name: `Add ${first} ingredient` }));
  fireEvent.click(view.getByRole("button", { name: `Add ${second} ingredient` }));
  fireEvent.click(view.getByRole("button", { name: `Remove ${second} ingredient` }));
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "A suspicious dragon" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain("Character update timed out."),
  );
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("A suspicious dragon");
  expect(view.getByRole("button", { name: `Remove ${first} ingredient` })).toBeTruthy();
  expect(view.getByText("Your character starts here.")).toBeTruthy();
});

test("gender tags allow multiple selections and suggestions return only on shuffle", () => {
  const view = mount({ withIngredients: true });
  fireEvent.click(view.getByRole("button", { name: "Character ideas" }));
  for (const gender of ["Male", "Female", "Non-binary"]) {
    fireEvent.click(view.getByRole("button", { name: `Add ${gender} ingredient` }));
    expect(view.getByRole("button", { name: `Remove ${gender} ingredient` })).toBeTruthy();
    expect(view.queryByRole("button", { name: `Add ${gender} ingredient` })).toBeNull();
  }
  fireEvent.click(view.getByRole("button", { name: "Remove Male ingredient" }));
  expect(view.queryByRole("button", { name: "Add Male ingredient" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: /Shuffle/ }));
  expect(view.getByRole("button", { name: "Add Male ingredient" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Add Female ingredient" })).toBeNull();
  expect(view.queryByRole("button", { name: "Add Non-binary ingredient" })).toBeNull();
});

test("editing mode routes revise_image to targeted appearance edit without losing soul", async () => {
  nextAction = "revise_image";
  nextReply = "Adding gold spectacles to Mira's portrait.";
  nextVisualDesign = "Blue coat with thin gold spectacles.";
  const view = mount({ editing: true, hasImage: true, withReveal: false });
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Give her thin gold spectacles" },
  });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(appearances).toHaveLength(1));
  expect(appearances[0]).toEqual({
    description: "Give her thin gold spectacles",
    operation: "edit",
    precomputedVisualDesign: "Blue coat with thin gold spectacles.",
  });
});

test("Refine focuses a scoped composer directly, including a repeated request for the same field", () => {
  const props = {
    profile,
    onAppearance: async () => true,
    busy: false,
    blocked: false,
    headRequired: false,
    hasImage: true,
    onHeadshot() {},
  };
  const view = render(<AgentCreationChat {...props} scope={{ section: "personality" }} />);
  expect(view.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(view.getByLabelText("Message the character assistant"));
  expect(view.getByLabelText("Selected sections").textContent).toContain(profile.personality);
  fireEvent.click(view.getByRole("button", { name: "Remove change Character prompt" }));
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  view.rerender(<AgentCreationChat {...props} scope={{ section: "personality" }} />);
  expect(view.getByRole("button", { name: "Remove change Character prompt" })).toBeTruthy();
  expect(document.activeElement).toBe(view.getByLabelText("Message the character assistant"));
});

test("Guided gender changes immediately without inference or artwork generation", () => {
  function Harness() {
    const [gender, setGender] = useState(profile.gender);
    return (
      <AgentCreationChat
        profile={{ ...profile, gender }}
        onGenderChange={setGender}
        onAppearance={async () => true}
        busy={false}
        blocked={false}
        headRequired={false}
        hasImage
        onHeadshot={() => {}}
      />
    );
  }
  const view = render(<Harness />);
  expect((view.getByRole("radio", { name: "Female" }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(view.getByRole("radio", { name: "Male" }));
  expect((view.getByRole("radio", { name: "Male" }) as HTMLInputElement).checked).toBe(true);
  expect((view.getByRole("radio", { name: "Female" }) as HTMLInputElement).checked).toBe(false);
  expect(fetchCalls).toBe(0);
  expect(appearances).toHaveLength(0);
});

test("clicking a section opens it first and Refine inside the panel queues it for chat", async () => {
  const view = mount();
  fireEvent.click(view.getByRole("button", { name: "Revise Backstory" }));
  const dialog = await view.findByRole("dialog", { name: "Backstory" });
  expect(dialog.textContent).toContain(profile.backstory);
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  expect(fetchCalls).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Revise Backstory" }));
  const reopened = await view.findByRole("dialog", { name: "Backstory" });
  fireEvent.click(within(reopened).getByRole("button", { name: "Refine" }));
  await waitFor(() =>
    expect(view.getByLabelText("Selected sections").textContent).toContain(profile.backstory),
  );
  expect(view.queryByRole("dialog")).toBeNull();
});

function mountIdentityEditor() {
  function Harness() {
    const [draft, setDraft] = useState(profile);
    return (
      <AgentCreationChat
        profile={draft}
        onIdentityChange={(section, value) =>
          setDraft((current) => ({ ...current, [section]: value }))
        }
        onAppearance={async () => true}
        busy={false}
        blocked={false}
        headRequired={false}
        hasImage
        onHeadshot={() => {}}
      />
    );
  }
  return render(<Harness />);
}

test("Guided name changes apply only on OK and Cancel discards the local edit", async () => {
  const view = mountIdentityEditor();
  fireEvent.click(view.getByRole("button", { name: "Revise Name" }));
  const field = (await view.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
  expect(field.maxLength).toBe(32);
  fireEvent.input(field, { target: { value: "Unsaved name" } });
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain(profile.name);
  fireEvent.click(view.getByRole("button", { name: "Revise Name" }));
  fireEvent.input(view.getByRole("textbox", { name: "Name" }), { target: { value: "   " } });
  expect(view.getByRole("button", { name: "OK" }).hasAttribute("disabled")).toBe(true);
  fireEvent.input(view.getByRole("textbox", { name: "Name" }), { target: { value: "  Nori Lantern  " } });
  fireEvent.click(view.getByRole("button", { name: "OK" }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain("Nori Lantern");
  expect(fetchCalls).toBe(0);
});

test("identity sparkle queues the existing field without applying or sending the local edit", async () => {
  const view = mountIdentityEditor();
  fireEvent.input(view.getByLabelText("Message the character assistant"), {
    target: { value: "Keep the lighthouse backstory." },
  });
  fireEvent.click(view.getByRole("button", { name: "Revise Name" }));
  fireEvent.input(view.getByRole("textbox", { name: "Name" }), { target: { value: "Unsaved idea" } });
  fireEvent.click(view.getByRole("button", { name: "Change Name with AI" }));
  await waitFor(() => expect(view.getByLabelText("Selected sections").textContent).toContain(profile.name));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain(profile.name);
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("Keep the lighthouse backstory.");
  expect(document.activeElement).toBe(view.getByLabelText("Message the character assistant"));
  expect(fetchCalls).toBe(0);
});

test("failed visual handoff restores composer input and preserves selected ingredients for retry", async () => {
  nextAction = "revise_image";
  nextReply = "Adding glasses to Mira.";
  nextVisualDesign = "Blue coat with thin glasses.";
  function Harness() {
    const [ids, setIds] = useState<AgentCreationTraitId[]>(["cat"]);
    return (
      <AgentCreationChat
        editing
        hasImage
        creationTraitIds={ids}
        onCreationTraitIdsChange={setIds}
        profile={profile}
        onCreationTurn={async () => ({
          action: "revise_image",
          reply: "Adding glasses to Mira.",
          hasCharacter: true,
          visualDesign: "Blue coat with thin glasses.",
        })}
        onAppearance={async () => false}
        busy={false}
        blocked={false}
        headRequired={false}
        onHeadshot={() => {}}
      />
    );
  }
  const view = render(<Harness />);
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(textarea, { target: { value: "Give her thin glasses" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(textarea.value).toBe("Give her thin glasses"));
  expect(view.getByRole("button", { name: "Remove Cat ingredient" })).toBeTruthy();
  expect(view.queryByText("Adding glasses to Mira.")).toBeNull();
});

test("exhausted anonymous users preserve typed non-visual requests for signup while empty ↑ still launches Bring to life", async () => {
  let requireAccountCalls = 0;
  const view = render(
    <AgentCreationChat
      anonymous
      anonymousUsed
      anonymousRemaining={0}
      profile={profile}
      onRequireAccount={() => {
        requireAccountCalls += 1;
      }}
      onPrepareVisualReveal={async (input) => {
        revealCalls.push({
          creationTraitIds: [...input.creationTraitIds],
          visualNote: input.visualNote,
          precomputedVisualDesign: input.precomputedVisualDesign,
        });
      }}
      onAppearance={async () => true}
      busy={false}
      blocked={false}
      headRequired={false}
      hasImage={false}
      onHeadshot={() => {}}
    />,
  );
  const textarea = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  // Typed edit request -> opens account prompt and preserves text (does NOT treat as visual consent!)
  fireEvent.input(textarea, { target: { value: "Rename her Alice" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  expect(requireAccountCalls).toBe(1);
  expect(revealCalls).toHaveLength(0);
  expect(textarea.value).toBe("Rename her Alice");

  // Clearing text and clicking empty ↑ still launches direct Bring to life!
  fireEvent.input(textarea, { target: { value: "" } });
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "Bring Mira Vale to life" })),
  );
  await waitFor(() => expect(revealCalls).toHaveLength(1));
  expect(revealCalls[0]?.visualNote).toBe("");
});

test("session replay masks creation conversation and private prompt/strategy previews", async () => {
  const view = render(
    <AgentCreationChat
      profile={profile}
      conversation={{
        stage: "review",
        messages: [{ role: "user", text: "Private user character prompt" }],
        input: "",
        sections: [],
        ended: false,
      }}
      onIdentityChange={() => {}}
      onAppearance={async () => true}
      busy={false}
      blocked={false}
      headRequired={false}
      hasImage
      onHeadshot={() => {}}
    />,
  );
  const chatLog = view.getByRole("log", { name: "Character creation conversation" });
  const maskedStack = chatLog.querySelector("[data-analytics-mask]");
  expect(maskedStack?.textContent).toContain("Private user character prompt");
  expect(maskedStack?.classList.contains("ph-no-capture")).toBe(true);
  const backstoryButton = view.getByRole("button", { name: "Revise Backstory" });
  expect(backstoryButton.classList.contains("ph-no-capture")).toBe(true);
  expect(backstoryButton.querySelector("[data-analytics-mask]")?.textContent).toContain(profile.backstory);
  const nameButton = view.getByRole("button", { name: "Revise Name" });
  expect(nameButton.classList.contains("ph-no-capture")).toBe(false);
  expect(nameButton.querySelector("[data-analytics-mask]")).toBeNull();
  fireEvent.click(backstoryButton);
  const dialog = await view.findByRole("dialog", { name: "Backstory" });
  expect(dialog.querySelector("[data-analytics-mask]")?.textContent).toContain(profile.backstory);
  fireEvent.click(within(dialog).getByRole("button", { name: "Refine" }));
  const selected = await view.findByLabelText("Selected sections");
  expect(selected.querySelector("[data-analytics-mask]")?.textContent).toContain(profile.backstory);
});

test("clicking outside an open section popup or pressing its × close button dismisses it", async () => {
  const view = mountIdentityEditor();
  fireEvent.click(view.getByRole("button", { name: "Revise Backstory" }));
  const dialog = await view.findByRole("dialog", { name: "Backstory" });
  const closeButton = within(dialog).getByRole("button", { name: "Close" });
  expect(closeButton.textContent?.trim()).toBe("×");

  // Backdrop click (direct hit on dialog outside bounds) dismisses the popover.
  fireEvent.pointerDown(dialog);
  fireEvent.click(dialog);
  expect(view.queryByRole("dialog", { name: "Backstory" })).toBeNull();

  // Re-open and dismiss via the × button.
  fireEvent.click(view.getByRole("button", { name: "Revise Backstory" }));
  const reopened = await view.findByRole("dialog", { name: "Backstory" });
  fireEvent.click(within(reopened).getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog", { name: "Backstory" })).toBeNull();
});
