import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { Window } from "happy-dom";
import { useState } from "react";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import { AgentCreationChat, type CharacterChatProfile } from "../app/dashboard/agents/agent-creation-chat";

const originalFetch = globalThis.fetch;
const globalKeys = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "InputEvent", "localStorage"] as const;
const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;
let command: string;
let clarification: string;
let fetchCalls: number;
let generated: string[];
let appearances: string[];
const profile: CharacterChatProfile = { name: "Mira Vale", personaKey: "diplomat", gender: "female", personality: "A warm diplomat who keeps receipts.", backstory: "An exiled ambassador.", strategyStyle: "Build trust.", werewolfStrategyStyle: "Compare claims.", performanceInstructions: "Quiet gestures.", visualDesign: "Blue coat." };
beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const key of globalKeys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  command = "accept_character"; clarification = "Which direction would you like to try?"; generated = []; appearances = []; fetchCalls = 0;
  globalThis.fetch = Object.assign(async (input:RequestInfo|URL) => { fetchCalls++; return Response.json(String(input).includes("/edit-assistant") ? {tool:"update_character",fields:["personality"],generateImages:false} : { command, reply: command === "clarify" ? clarification : "" }); }, { preconnect: originalFetch.preconnect });
});
afterEach(() => {
  cleanup(); dom.close(); globalThis.fetch = originalFetch;
  for (const key of globalKeys) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});
function mount(withIngredients = false, hasImage = false, headRequired = false) {
  const generationCalls = generated;
  const appearanceCalls = appearances;
  function Harness() {
    const [ids, setIds] = useState<AgentCreationTraitId[]>([]);
    const [draft, setDraft] = useState(withIngredients ? { ...profile, personality: "" } : profile);
    return <AgentCreationChat creationTraitIds={ids} onCreationTraitIdsChange={withIngredients ? setIds : undefined} profile={draft} onGenerate={async message => { generationCalls.push(message); setDraft(current => ({ ...current, personality: profile.personality })); return true; }} onAppearance={async message => { appearanceCalls.push(message); return true; }} busy={false} blocked={false} headRequired={headRequired} hasImage={hasImage} onHeadshot={() => {}} />;
  }
  return render(<Harness />);
}
test.each(["update_character","clarify"] as const)("unscoped revisions use exact edit fields or clarification (%s)",async tool=>{
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  globalThis.fetch=Object.assign(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const path=String(input);calls.push({path,body:JSON.parse(String(init?.body))});
    return Response.json(path.includes("/edit-assistant") ? tool === "clarify" ? {tool,message:"Which field do you want to change?"} : {tool,fields:["gender"],generateImages:false} : {command:"revise_character",reply:""});
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
  const changes: string[][]=[];
  const view=render(<AgentCreationChat profile={profile} editing onGenerate={async(_message,fields)=>{changes.push(fields);return true;}} onAppearance={async()=>{throw Error("Unexpected image generation");}} busy={false} blocked={false} headRequired={false} hasImage onHeadshot={()=>{}} />);
  fireEvent.input(view.getByLabelText("Message the character assistant"),{target:{value:"Change only gender to male."}});
  await act(async()=>fireEvent.click(view.getByRole("button",{name:"Send"})));
  await waitFor(()=>expect(calls).toHaveLength(2));
  if(tool === "clarify") {
    await waitFor(()=>expect(view.getByText("Which field do you want to change?")).toBeTruthy());
    expect(changes).toEqual([]);
  } else await waitFor(()=>expect(changes).toEqual([["gender"]]));
  expect(calls[1]!.body.context).toEqual({...profile,hasFullBody:true});
});
test("the empty creator gives a visual starting point and a labeled composer", () => {
  const view = mount(true);
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect(view.getByText(/separate strategy notes for each game/)).toBeTruthy();
  expect(view.container.querySelector('img[src="/logo.png"]')).toBeTruthy();
  expect(view.getByText("Your response").getAttribute("for")).toBe("agent-creation-message");
  expect(view.getByLabelText("Message the character assistant").classList.contains("agent-creation-composer")).toBe(true);
  expect(view.getByRole("region", { name: "Character fixtures" }).textContent).not.toContain("Character ingredients");
  expect(view.container.querySelector("footer")?.textContent).toContain("Character ingredients");
  const conversation = view.getByRole("log", { hidden: true });
  const ingredients = view.getByText("Character ingredients");
  const composer = view.getByLabelText("Message the character assistant");
  expect(Boolean(conversation.compareDocumentPosition(ingredients) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(Boolean(ingredients.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});
test("the House mark and composer stay in place through a clarification", async () => {
  const response = Promise.withResolvers<Response>();
  let sentDraft: Record<string, string> | undefined;
  globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
    sentDraft = (JSON.parse(String(init?.body)) as { draft: Record<string, string> }).draft;
    return response.promise;
  }, { preconnect: originalFetch.preconnect });
  const view = mount(true);
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "What is empowerment?" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  expect(view.queryByText("Your name, archetype, and character prompt will take shape here.")).toBeNull();
  expect(view.getByText("Character ingredients")).toBeTruthy();
  expect(view.getByLabelText("Message the character assistant").hasAttribute("hidden")).toBe(false);
  expect(view.getByLabelText("Message the character assistant").getAttribute("data-updating")).toBe("true");
  expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(true);
  expect(view.getByLabelText("Message the character assistant").getAttribute("placeholder")).toBe("Generating…");
  await waitFor(() => expect(sentDraft?.strategyStyle).toBe("Build trust."));
  await act(async () => response.resolve(Response.json({ command: "clarify", reply: "Empowerment can choose the format and break a tie, but gives no immunity. Would your character seek it?" })));
  await waitFor(() => expect(view.getByText(/Empowerment can choose the format/)).toBeTruthy());
  expect(view.getByLabelText("Message the character assistant").hasAttribute("data-updating")).toBe(false);
  expect(view.getByLabelText("Message the character assistant").hasAttribute("disabled")).toBe(false);
  expect(view.getByLabelText("Message the character assistant").getAttribute("placeholder")).toBe("Tell me about your character…");
  expect(view.getByText("Your character starts here.")).toBeTruthy();
  const log = view.getByRole("log", { name: "Character creation conversation" });
  expect(log.textContent).not.toContain("Your character can play Influence and Werewolf");
  expect(log.textContent?.indexOf("What is empowerment?")).toBeLessThan(log.textContent?.indexOf("Empowerment can choose") ?? 0);
  expect(generated).toHaveLength(0);
  expect(appearances).toHaveLength(0);
});
test("approval advances immediately without a model call or image generation", async () => {
  const view = mount();
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Continue" })));
  await waitFor(() => expect(view.getByText(/What do they look like/)).toBeTruthy());
  expect(generated).toHaveLength(0); expect(appearances).toHaveLength(0);
  expect(fetchCalls).toBe(0);
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
  command = "generate_appearance";
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "A blue dragon in a gold coat" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(appearances).toEqual(["A blue dragon in a gold coat"]));
});
test("negative feedback revises the profile and asks for approval again", async () => {
  command = "revise_character";
  const view = mount();
  fireEvent.click(view.getByRole("button", { name: "Revise Character prompt" }));
  expect(view.getByRole("button", { name: "Remove change Character prompt" })).toBeTruthy();
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "No, make her more suspicious" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(generated).toEqual(["No, make her more suspicious"]));
  expect(appearances).toHaveLength(0);
  expect(view.getByRole("button", { name: "Continue" })).toBeTruthy();
});
test("an illegal command cannot generate images or advance review", async () => {
  command = "generate_appearance";
  const view = mount();
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Please change this character" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Couldn’t update character."));
  expect(generated).toHaveLength(0); expect(appearances).toHaveLength(0);
});
test.each([
  ["end_abuse", /I’m ending this conversation here/],
  ["end_fatigue", /We seem to be going in circles/],
])("%s ends chat while preserving the character", async (end, reply) => {
  command = end;
  const view = mount();
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Please change this character" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await view.findByText(reply);
  expect(view.queryByLabelText("Message the character assistant") === null).toBe(true);
  expect(view.getByRole("button", { name: "Revise Character prompt" })).toBeTruthy();
  expect(fetchCalls).toBe(1);
  expect(generated).toHaveLength(0);
});

test("fresh openings sample each character row and keep the draw while typing", () => {
  const random = spyOn(Math, "random").mockReturnValue(0);
  try {
    const first = mount(true);
    const labels = (row: HTMLElement) => within(row).getAllByRole("button").map(button => button.textContent);
    const background = first.getByRole("group", { name: "Background suggestions" });
    const opening = labels(background);
    expect(new Set(opening).size).toBe(8);
    expect(labels(first.getByRole("group", { name: "Game strategy suggestions" }))).toHaveLength(4);
    expect(labels(first.getByRole("group", { name: "Gender suggestions" }))).toHaveLength(3);
    random.mockReturnValue(0.99);
    fireEvent.input(first.getByLabelText("Message the character assistant"), { target: { value: "Quiet" } });
    expect(labels(background)).toEqual(opening);
    first.unmount();
    const next = mount(true);
    expect(labels(next.getByRole("group", { name: "Background suggestions" }))).not.toEqual(opening);
  } finally {
    random.mockRestore();
  }
});

test("starter pills can be removed and sent without typing a prompt", async () => {
  command = "revise_character";
  const view = mount(true);
  const [first, second] = within(view.getByRole("group", { name: "Background suggestions" })).getAllByRole("button").map(button => button.textContent!);
  fireEvent.click(view.getByRole("button", { name: `Add ${first} ingredient` }));
  fireEvent.click(view.getByRole("button", { name: `Add ${second} ingredient` }));
  fireEvent.click(view.getByRole("button", { name: `Remove ${second} ingredient` }));
  expect(view.queryByRole("button", { name: `Remove ${second} ingredient` })).toBeNull();
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await view.findByRole("button", { name: "Continue" });
  expect(fetchCalls).toBe(1);
  expect(generated).toHaveLength(1);
  expect(generated[0]).toContain(first);
  expect(generated[0]).not.toContain(second);
  expect(view.queryByText("Character ingredients")).toBeNull();
  expect(view.queryByRole("button", { name: `Add ${second} ingredient` })).toBeNull();
  expect(view.queryByText("Your character starts here.")).toBeNull();
  expect(view.getByRole("button", { name: "Revise Character prompt" })).toBeTruthy();
});
test("a browser timeout gives a useful error and preserves the text and ingredient tags", async () => {
  globalThis.fetch = Object.assign(async () => { throw new DOMException("signal timed out", "TimeoutError"); }, { preconnect: originalFetch.preconnect });
  const view = mount(true);
  const [first, second] = within(view.getByRole("group", { name: "Background suggestions" })).getAllByRole("button").map(button => button.textContent!);
  fireEvent.click(view.getByRole("button", { name: `Add ${first} ingredient` }));
  fireEvent.click(view.getByRole("button", { name: `Add ${second} ingredient` }));
  fireEvent.click(view.getByRole("button", { name: `Remove ${second} ingredient` }));
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "A suspicious dragon" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Character update timed out."));
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("A suspicious dragon");
  expect(view.getByRole("button", { name: `Remove ${first} ingredient` })).toBeTruthy();
  expect(view.queryByRole("button", { name: `Add ${second} ingredient` })).toBeNull();
  expect(generated).toHaveLength(0);
  expect(view.getByText("Your character starts here.")).toBeTruthy();
});

test("appearance offers visual tags and sends them while showing a user bubble and typing indicator", async () => {
  const view = mount(true);
  const [first] = within(view.getByRole("group", { name: "Background suggestions" })).getAllByRole("button").map(button => button.textContent!);
  command = "revise_character";
  fireEvent.click(view.getByRole("button", { name: `Add ${first} ingredient` }));
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => {
    expect(generated[0]).toContain(first);
    expect(view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false);
  });
  command = "accept_character";
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Continue" })));
  expect(view.queryByRole("button", { name: `Add ${first} ingredient` })).toBeNull();
  const forms = within(view.getByRole("group", { name: "Character form suggestions" })).getAllByRole("button");
  expect(forms).toHaveLength(7);
  expect(within(view.getByRole("group", { name: "Visual flavor suggestions" })).getAllByRole("button")).toHaveLength(4);
  const form = forms[0].textContent!;
  fireEvent.click(forms[0]);
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(() => response.promise, { preconnect: originalFetch.preconnect });
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Gold coat" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("");
  expect(view.getByText("Gold coat")).toBeTruthy();
  expect(view.container.querySelector(`[data-message-tag="${form}"]`)).toBeTruthy();
  expect(view.getByRole("status", { name: "Assistant typing" })).toBeTruthy();
  await act(async () => response.resolve(Response.json({ command: "generate_appearance", reply: "" })));
  await waitFor(() => expect(appearances).toHaveLength(1));
  expect(appearances[0]).toContain(form);
  expect(appearances[0]).toContain("Gold coat");
  expect(view.queryByRole("status", { name: "Assistant typing" })).toBeNull();
  expect(view.queryByRole("button", { name: `Remove ${form} ingredient` })).toBeNull();
});

test("gender tags allow multiple selections and suggestions return only on shuffle", () => {
  const view = mount(true);
  for (const gender of ["Male", "Female", "Non-binary"]) {
    fireEvent.click(view.getByRole("button", { name: `Add ${gender} ingredient` }));
    expect(view.getByRole("button", { name: `Remove ${gender} ingredient` })).toBeTruthy();
    expect(view.queryByRole("button", { name: `Add ${gender} ingredient` })).toBeNull();
  }
  fireEvent.click(view.getByRole("button", { name: "Remove Male ingredient" }));
  expect(view.queryByRole("button", { name: "Add Male ingredient" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: /Surprise me/ }));
  expect(view.getByRole("button", { name: "Add Male ingredient" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Add Female ingredient" })).toBeNull();
  expect(view.queryByRole("button", { name: "Add Non-binary ingredient" })).toBeNull();
});

for (const typed of [false, true]) test(`approval after text refinement preserves completed images (${typed ? "typed" : "button"})`, async () => {
  const view = mount(false, true);
  command = "revise_character";
  fireEvent.click(view.getByRole("button", { name: "Revise Influence strategy" }));
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Make them more patient" } });
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  await waitFor(() => {
    expect(generated).toHaveLength(1);
    expect(view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false);
  });
  command = "accept_character";
  if (typed) {
    fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Yes, looks right" } });
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Send" })));
  } else {
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Continue" })));
  }
  await waitFor(() => expect(view.getByText(/Your character and images are ready/)).toBeTruthy());
  expect(view.queryByRole("button", { name: "Create Agent" })).toBeNull();
  expect(view.queryByText(/What do they look like/)).toBeNull();
  expect(appearances).toHaveLength(0);
  expect(fetchCalls).toBe(typed ? 2 : 1);
});
test("approval with an unconfirmed existing image asks for headshot confirmation without regeneration", async () => {
  const view = mount(false, true, true);
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Continue" })));
  expect(view.getByRole("button", { name: "Confirm" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "Create Agent" })).toBeNull();
  expect(appearances).toHaveLength(0);
  expect(fetchCalls).toBe(0);
});


test("Refine focuses a scoped composer directly, including a repeated request for the same field", () => {
  const props = { profile, onGenerate: async () => true, onAppearance: async () => true, busy: false, blocked: false, headRequired: false, hasImage: true, onHeadshot() {} };
  const view = render(<AgentCreationChat {...props} scope={{ section: "personality" }} />);
  expect(view.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(view.getByLabelText("Message the character assistant"));
  expect(view.getByLabelText("Selected sections").textContent).toContain(profile.personality);
  expect(view.getByText("Describe the change")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Remove change Character prompt" }));
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  view.rerender(<AgentCreationChat {...props} scope={{ section: "personality" }} />);
  expect(view.getByRole("button", { name: "Remove change Character prompt" })).toBeTruthy();
  expect(document.activeElement).toBe(view.getByLabelText("Message the character assistant"));
});

test("Guided gender changes immediately without inference or artwork generation", () => {
  function Harness() {
    const [gender, setGender] = useState(profile.gender);
    return <AgentCreationChat profile={{ ...profile, gender }} onGenderChange={setGender} onGenerate={async () => true} onAppearance={async () => true} busy={false} blocked={false} headRequired={false} hasImage onHeadshot={() => {}} />;
  }
  const view = render(<Harness />);
  expect((view.getByRole("radio", { name: "Female" }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(view.getByRole("radio", { name: "Male" }));
  expect((view.getByRole("radio", { name: "Male" }) as HTMLInputElement).checked).toBe(true);
  expect((view.getByRole("radio", { name: "Female" }) as HTMLInputElement).checked).toBe(false);
  expect(fetchCalls).toBe(0);
  expect(appearances).toHaveLength(0);
});

test("fixture arrows show full text without queuing a change", async () => {
  const view = mount();
  fireEvent.click(view.getByRole("button", { name: "View full Backstory" }));
  const dialog = await view.findByRole("dialog", { name: "Backstory" });
  expect(dialog.textContent).toContain(profile.backstory);
  expect(view.queryByLabelText("Selected sections")).toBeNull();
  expect(fetchCalls).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Revise Backstory" }));
  expect(view.getByLabelText("Selected sections").textContent).toContain(profile.backstory);
  expect(view.queryByRole("dialog")).toBeNull();
});

function mountIdentityEditor() {
  function Harness() {
    const [draft, setDraft] = useState(profile);
    return <AgentCreationChat profile={draft}
      onIdentityChange={(section, value) => setDraft(current => ({ ...current, [section]: value }))}
      onGenerate={async () => true} onAppearance={async () => true}
      busy={false} blocked={false} headRequired={false} hasImage onHeadshot={() => {}} />;
  }
  return render(<Harness />);
}

test("Guided name changes apply only on OK and Cancel discards the local edit", async () => {
  const view = mountIdentityEditor();
  fireEvent.click(view.getByRole("button", { name: "Edit Name" }));
  const field = await view.findByRole("textbox", { name: "Name" }) as HTMLInputElement;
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
  fireEvent.input(view.getByLabelText("Message the character assistant"), { target: { value: "Keep the lighthouse backstory." } });
  fireEvent.click(view.getByRole("button", { name: "Edit Name" }));
  fireEvent.input(view.getByRole("textbox", { name: "Name" }), { target: { value: "Unsaved idea" } });
  fireEvent.click(view.getByRole("button", { name: "Change Name with AI" }));
  await waitFor(() => expect(view.getByLabelText("Selected sections").textContent).toContain(profile.name));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("button", { name: "Revise Name" }).textContent).toContain(profile.name);
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("Keep the lighthouse backstory.");
  expect(document.activeElement).toBe(view.getByLabelText("Message the character assistant"));
  expect(fetchCalls).toBe(0);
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
      onGenerate={async () => true}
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
  fireEvent.click(view.getByRole("button", { name: "View full Backstory" }));
  const dialog = await view.findByRole("dialog", { name: "Backstory" });
  expect(dialog.querySelector("[data-analytics-mask]")?.textContent).toContain(profile.backstory);
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  fireEvent.click(backstoryButton);
  const selected = view.getByLabelText("Selected sections");
  expect(selected.querySelector("[data-analytics-mask]")?.textContent).toContain(profile.backstory);
});
