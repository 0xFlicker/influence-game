import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within, type RenderResult } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { AgentVoicePicker } from "../app/dashboard/agents/voice-audition-picker";
import { AgentForm, mergeAgentDraft, type EditorSnapshot } from "../app/dashboard/agents/agent-form";
import { editorTiming } from "../app/dashboard/agents/agent-editor/draft-model";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { ApiError, type SavedAgent, type AgentProfileWriteParams } from "../lib/api";

const originalLocalStorage = globalThis.localStorage;
const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;
const originalElement = globalThis.Element;
const originalHTMLElement = globalThis.HTMLElement;
const originalNode = globalThis.Node;
const originalEvent = globalThis.Event;
const originalInputEvent = globalThis.InputEvent;
const floatingGlobals = ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver"] as const;
const floatingDescriptors = new Map(floatingGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const auth = { account: { id: "user-1" } } as InfluenceAuthState;
const draftScope = "review:agent-1:review-1";
const draftKey = `influence:agent-editor:4:user-1:${draftScope}`;
const proposal = "Coordinate one primary vote and one fallback.";
const draftStrategy = "Delay commitment and preserve three incompatible options.";

let domWindow: HappyDOMWindow;

beforeEach(() => {
  domWindow = new HappyDOMWindow({
    url: "http://localhost/dashboard/agents/agent-1/edit?sourceReviewId=review-1",
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: domWindow });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: domWindow.localStorage });
  Object.defineProperty(globalThis, "document", { configurable: true, value: domWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: domWindow.navigator });
  Object.defineProperty(globalThis, "Element", { configurable: true, value: domWindow.Element });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: domWindow.HTMLElement });
  Object.defineProperty(globalThis, "Node", { configurable: true, value: domWindow.Node });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: domWindow.Event });
  Object.defineProperty(globalThis, "InputEvent", { configurable: true, value: domWindow.InputEvent });
  for (const key of floatingGlobals) Object.defineProperty(globalThis, key, {
    configurable: true, value: key === "ResizeObserver" ? domWindow[key] : domWindow[key].bind(domWindow),
  });
  domWindow.sessionStorage.setItem(draftKey, JSON.stringify({
    version: 4,
    savedAt: "2026-08-28T20:00:00.000Z",
    creationRequestId: "11111111-1111-4111-8111-111111111111",
    base: snapshot(proposal),
    current: snapshot(draftStrategy),
  }));
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: originalLocalStorage });
  await act(async()=>{cleanup();await new Promise(resolve=>setTimeout(resolve,0));});
  domWindow.close();
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
  Object.defineProperty(globalThis, "Element", { configurable: true, value: originalElement });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: originalHTMLElement });
  Object.defineProperty(globalThis, "Node", { configurable: true, value: originalNode });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: originalEvent });
  Object.defineProperty(globalThis, "InputEvent", { configurable: true, value: originalInputEvent });
  for (const key of floatingGlobals) {
    const descriptor = floatingDescriptors.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function installEditorFixtures() {
  const fetcher=globalThis.fetch;
  globalThis.fetch=Object.assign(async (input:RequestInfo|URL,init?:RequestInit) => {
    const url = String(input);
    if (url.endsWith("/voice")) {
      return Response.json({assignment:{voiceId:"ara"},voices:[{id:"ara",name:"Ara",gender:"female"}]});
    }
    if (url.endsWith("/api/provider-models")) {
      return Response.json({
        models: [
          {
            catalogId: "katana:deepseek-v4-flash",
            providerProfileId: "katana",
            modelId: "deepseek-v4-flash",
            displayName: "DeepSeek Flash",
            configured: true,
            available: true,
            experimental: false,
            allowedReasoningPolicies: ["medium"],
            pricingTier: "free",
            entitled: true,
            notes: null,
          },
        ],
        cutoffs: {},
      });
    }
    return fetcher(input,init);
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
}

async function renderForm(requireChange: boolean, onSubmit: (params: AgentProfileWriteParams) => Promise<void> = async () => {}, emptyText = false, initialOverrides: Partial<SavedAgent> = {}, scope = draftScope, signedIn = false, imageRequest?: string): Promise<RenderResult> {
  installEditorFixtures();
  let mounted!: RenderResult;
  await act(async () => {
    mounted = render(
      <InfluenceAuthContext.Provider value={signedIn?{...auth,authenticated:true,ready:true}:auth}>
        <AgentForm
          initial={{ ...(emptyText ? { ...agent(), name: "", backstory: "", personality: "", strategyStyle: "" } : agent()), ...initialOverrides }}
          profileRequest={scope === "edit:agent-1"}
          strategyComparison={{
            baseline: "Stay flexible until the ballot.",
            initialWorking: emptyText ? "" : proposal,
            baselineLabel: "Review baseline",
            requireChange,
          }}
          draftScope={scope}
          imageRequest={imageRequest}
          onSubmit={onSubmit}
          onCancel={() => undefined}
        />
      </InfluenceAuthContext.Provider>,
    );
    await Promise.resolve();
  });
  return mounted;
}

function snapshot(strategyStyle: string): EditorSnapshot {
  return {
    name: "Arden",
    backstory: "A careful negotiator.",
    personality: "Calm and precise.",
    strategyStyle,
    werewolfStrategyStyle: "",
    personaKey: "diplomat",
    gender: "non-binary",
    explicitAvatarUrl: "/avatars/arden.png",
    performanceInstructions: "",
    fullBodyReferenceUrl: null,
  };
}

function agent(): SavedAgent {
  return {
    id: "agent-1",
    name: "Arden",
    backstory: "A careful negotiator.",
    personality: "Calm and precise.",
    strategyStyle: "Stay flexible until the ballot.",
    personaKey: "diplomat",
    gender: "non-binary",
    avatarUrl: "/avatars/arden.png",
    gamesPlayed: 2,
    gamesWon: 1,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
}


describe("agent workspace drafts",()=>{
 async function ready(onSubmit?: (params:AgentProfileWriteParams)=>Promise<void>,overrides:Partial<SavedAgent>={}){domWindow.sessionStorage.removeItem(draftKey);return renderForm(false,onSubmit,false,overrides);}
 async function save(view:RenderResult){fireEvent.click(view.getByRole("button",{name:"Review"}));await waitFor(()=>expect(view.getByRole("dialog",{name:"Review changes"})).toBeTruthy());fireEvent.click(within(view.getByRole("dialog",{name:"Review changes"})).getByRole("button",{name:"Save"}));}
 test("model selection stays in the draft and survives a failed submission with the same identity",async()=>{
  const submissions:AgentProfileWriteParams[]=[];
  const view=await ready(async params=>{submissions.push(params);if(submissions.length===1)throw new Error("Save failed");});
  const picker=view.getByRole("combobox",{name:"Preferred model"});fireEvent.focus(picker);fireEvent.input(picker,{target:{value:"DeepSeek"}});
  fireEvent.click(await view.findByRole("option",{name:/DeepSeek Flash/}));expect(submissions).toHaveLength(0);
  await save(view);await waitFor(()=>expect(view.getAllByText("Couldn’t save agent.").length).toBeGreaterThan(0));
  expect(submissions[0]?.modelPreference).toEqual({catalogId:"katana:deepseek-v4-flash"});
  fireEvent.click(within(view.getByRole("dialog",{name:"Review changes"})).getByRole("button",{name:"Save"}));await waitFor(()=>expect(submissions).toHaveLength(2));
  expect(submissions[1]?.submissionId).toBe(submissions[0]?.submissionId);
 });
 test("Guided and Advanced share fields and retain the selected image for text edits",async()=>{
  const view=await ready();{const input=view.getByLabelText("Personality");input.focus();fireEvent.input(input,{target:{value:"A careful skeptic."}});fireEvent.keyUp(input,{key:"."});}
  fireEvent.click(view.getByRole("button",{name:"Guided"}));fireEvent.click(view.getByRole("button",{name:"Advanced"}));
  expect((view.getByLabelText("Personality") as HTMLTextAreaElement).value).toBe("A careful skeptic.");
  expect(view.queryByText("Generating image")).toBeNull();expect(view.container.querySelector('img[src="/avatars/arden.png"]')).toBeTruthy();
 });
 test("review contains the real old and new text and can undo a field",async()=>{
  const view=await ready();{const input=view.getByLabelText("Personality");input.focus();fireEvent.input(input,{target:{value:"Decisive."}});fireEvent.keyUp(input,{key:"."});}fireEvent.click(view.getByRole("button",{name:"Review"}));
  const review=view.getByRole("dialog",{name:"Review changes"});expect(review.textContent).toContain("Calm and precise.");expect(review.textContent).toContain("Decisive.");
  fireEvent.click(within(review).getAllByRole("button",{name:"Undo"})[0]!);expect((view.container.querySelector("#agent-personality") as HTMLTextAreaElement).value).toBe("Calm and precise.");
 });
 test("a duplicate name returns to its field instead of suggesting stale-agent recovery",async()=>{
  const view=await ready(async()=>{throw new ApiError(409,"Taken","agent_name_taken");});
  const input=view.getByLabelText("Agent name");input.focus();fireEvent.input(input,{target:{value:"Existing agent"}});fireEvent.keyUp(input,{key:"t"});
  await save(view);
  await waitFor(()=>expect(view.getByText("This name is already in use.")).toBeTruthy());
  expect(view.queryByRole("dialog",{name:"Review changes"})).toBeNull();
  expect(view.queryByText("Agent changed. Reopen to compare.")).toBeNull();
  expect(view.getByLabelText("Agent name").getAttribute("aria-invalid")).toBe("true");
  input.focus();fireEvent.input(input,{target:{value:"A fresh name"}});fireEvent.keyUp(input,{key:"e"});
  expect(view.queryByText("This name is already in use.")).toBeNull();
 });
 test("a Guided gender edit updates related wording and missing notes while preserving identity and artwork",async()=>{
  const paths:string[]=[];
  const generated = Promise.withResolvers<Response>();
  globalThis.fetch=Object.assign(async(input:RequestInfo|URL)=>{
    const path=String(input);paths.push(path);
    if(path.includes("/generations")) return Response.json([]);
    if(path.endsWith("/creation-turn")) return generated.promise;
    throw Error(`Unexpected request ${path}`);
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
  const view=await ready(undefined,{backstory:"She was a chef.",visualDesign:"She wears a bronze coat.",performanceInstructions:"Original performance"});
  fireEvent.click(view.getByRole("button",{name:"Guided"}));
  fireEvent.input(view.getByLabelText("Message the character assistant"),{target:{value:"Make him male and keep the text consistent."}});
  fireEvent.click(view.getByRole("button",{name:"Send"}));
  await waitFor(()=>expect(view.getByRole("button",{name:"Revise Backstory"}).getAttribute("data-updating")).toBe("true"));
  expect(view.container.querySelector('[data-image-updating="true"]')).toBeNull();
  expect(view.container.querySelector('img[src="/avatars/arden.png"]')).toBeTruthy();
  await act(async()=>generated.resolve(Response.json({
    action:"update_character",
    reply:"Updated pronouns and gender to male while keeping the rest intact.",
    updatedFields:["gender","backstory","werewolfStrategyStyle","visualDesign"],
    profile:{
      ...agent(),
      gender:"male",
      strategyStyle:proposal,
      backstory:"He was a chef.",
      werewolfStrategyStyle:"Compare claims before voting.",
      visualDesign:"He wears a bronze coat.",
      performanceInstructions:"Original performance",
      introQuips:["One","Two","Three"],
    },
  })));
  await waitFor(()=>expect((view.getByRole("radio",{name:"Male"}) as HTMLInputElement).checked).toBe(true));
  await waitFor(()=>expect(view.queryByRole("button",{name:"Assistant working"})).toBeNull());
  expect(view.container.querySelector('[data-updating="true"]')).toBeNull();
  fireEvent.click(view.getByRole("button",{name:"Review"}));
  const review=view.getByRole("dialog",{name:"Review changes"});
  expect(Array.from(review.querySelectorAll("strong"),element=>element.textContent)).toEqual(["Gender","Backstory","Werewolf strategy","Appearance"]);
  expect(review.textContent).toContain("She was a chef.");
  expect(review.textContent).toContain("He was a chef.");
  expect(review.textContent).not.toContain("Unrequested");
  expect(view.container.querySelector('img[src="/avatars/arden.png"]')).toBeTruthy();
  expect(paths.some(path=>path.endsWith("/visual-reference"))).toBe(false);
 });
 test("failed text generation stops the scan and preserves the current text and artwork",async()=>{
  const generated=Promise.withResolvers<Response>();
  globalThis.fetch=Object.assign(async(input:RequestInfo|URL)=>{
   const path=String(input);
   if(path.includes("/generations")) return Response.json([]);
   if(path.endsWith("/creation-turn")) return generated.promise;
   throw Error(`Unexpected request ${path}`);
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
  const view=await ready();
  const previousStrategy=(view.container.querySelector("#agent-strategyStyle") as HTMLTextAreaElement).value;
  fireEvent.click(view.getByRole("tab",{name:"Strategy"}));
  fireEvent.click(view.getByRole("button",{name:"Refine Werewolf strategy"}));
  fireEvent.input(view.getByLabelText("Message the character assistant"),{target:{value:"Investigate claims more carefully."}});
  fireEvent.click(view.getByRole("button",{name:"Send"}));
  await waitFor(()=>expect(view.getByRole("button",{name:"Revise Werewolf strategy"}).getAttribute("data-updating")).toBe("true"));
  expect(view.getByRole("button",{name:"Revise Influence strategy"}).hasAttribute("data-updating")).toBe(false);
  expect(view.container.querySelector('[data-image-updating="true"]')).toBeNull();
  await act(async()=>generated.resolve(Response.json({error:"Unavailable",code:"assistant_failed"},{status:502})));
  await waitFor(()=>expect(view.queryByRole("button",{name:"Assistant working"})).toBeNull());
  expect(view.container.querySelector('[data-updating="true"]')).toBeNull();
  expect((view.container.querySelector("#agent-strategyStyle") as HTMLTextAreaElement).value).toBe(previousStrategy);
  expect(view.container.querySelector('img[src="/avatars/arden.png"]')).toBeTruthy();
 });
 test("restores a draft and offers both strategies without mixing their content",async()=>{
  const view=await renderForm(true);fireEvent.click(view.getByRole("tab",{name:"Strategy"}));
  expect((view.getByLabelText("Influence strategy") as HTMLTextAreaElement).value).toBe(draftStrategy);
  expect((view.getByLabelText("Werewolf strategy") as HTMLTextAreaElement).value).toBe("");
  expect(view.queryByLabelText("Saved local draft")).toBeNull();
 });
 test("discard removes local recovery while a failed save preserves it",async()=>{
  const view=await ready(async()=>{throw new Error("Unavailable");});{const input=view.getByLabelText("Agent name");input.focus();fireEvent.input(input,{target:{value:"New Arden"}});fireEvent.keyUp(input,{key:"n"});}await save(view);
  await waitFor(()=>expect(view.getAllByText("Couldn’t save agent.").length).toBeGreaterThan(0));expect(domWindow.sessionStorage.getItem(draftKey)).not.toBeNull();
  fireEvent.click(view.getByRole("button",{name:"Cancel"}));fireEvent.click(view.getByRole("button",{name:"Discard"}));await waitFor(()=>expect(domWindow.sessionStorage.getItem(draftKey)).toBeNull());
 });
 test("voice auditions and selection are separate and do not submit the profile",async()=>{
  const submissions:AgentProfileWriteParams[]=[];const view=await ready(async params=>{submissions.push(params);});fireEvent.click(view.getByRole("button",{name:"Voice"}));
  expect(view.getAllByRole("button",{name:/Play /}).length).toBeGreaterThan(0);expect(view.getByRole("button",{name:/^Altair Male/})).toBeTruthy();const option=view.getByRole("button",{name:/^Ara Female/});fireEvent.click(option);expect(submissions).toHaveLength(0);expect(view.getByRole("button",{name:"Voice"}).textContent).toContain("Ara · Female");
  await save(view);await waitFor(()=>expect(submissions).toHaveLength(1));expect(submissions[0]?.voiceId).toBe("ara");
 });
 test("missing gender is validated before committing a submission",async()=>{
  const submissions:AgentProfileWriteParams[]=[];const view=await ready(async params=>{submissions.push(params);},{gender:null});
  expect((view.getByRole("button",{name:"Review"}) as HTMLButtonElement).disabled).toBe(true);
  expect(view.queryByRole("dialog",{name:"Review changes"})).toBeNull();expect(submissions).toHaveLength(0);
 });
});

test.each([false, true])("headshot confirmation saves the artwork and reviews simultaneous profile edits (%s)", async (profileEdited) => {
  const sourceUrl = "/new-body.webp";
  const requestId = "22222222-2222-4222-8222-222222222222";
  const base = snapshot(proposal);
  const submissions: AgentProfileWriteParams[] = [];
  const rect = { x: .35, y: .04, width: .3, height: .16 };
  const headPosition = { sourceUrl, sourceHash: "a".repeat(64), sourceWidth: 1024, sourceHeight: 1536, rect };
  domWindow.sessionStorage.setItem(draftKey, JSON.stringify({
    version: 4,
    savedAt: new Date().toISOString(),
    creationRequestId: "11111111-1111-4111-8111-111111111111",
    base,
    current: profileEdited ? { ...base, personality: "An impatient negotiator." } : base,
    candidateImage: { requestId, fullBodyReferenceUrl: sourceUrl, width: 1024, height: 1536, avatarUrl: null, portraitCrop: null, cropWarning: null, headSuggestion: headPosition },
  }));
  let cropRequests = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/decision")) return Response.json({ status: "selected" });
    if (path.endsWith("/portrait-crop")) {
      const { headRectangle, ...portraitCrop } = JSON.parse(String(init?.body));
      expect(headRectangle).toEqual(rect);
      cropRequests++;
      return Response.json({ avatarUrl: "/new-headshot.webp", portraitCrop, headPosition });
    }
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, async (params) => { submissions.push(params); });
  fireEvent.click(view.getByRole("button", { name: "Select" }));
  const preview = await view.findByRole("dialog", { name: "Headshot preview" });
  const action = profileEdited ? "Confirm" : "Save artwork";
  expect(within(preview).getByRole("button", { name: action }).closest("header")).toBeTruthy();
  expect(submissions).toHaveLength(0);
  fireEvent.click(within(preview).getByRole("button", { name: "Close" }));
  expect(cropRequests).toBe(0);
  expect(submissions).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: profileEdited ? "Review" : "Review artwork" }));

  const reopened = await view.findByRole("dialog", { name: "Headshot preview" });
  const image = within(reopened).getByAltText("Arden full image");
  Object.defineProperties(image, { naturalWidth: { value: 1024 }, naturalHeight: { value: 1536 } });
  fireEvent.load(image);
  fireEvent.click(within(reopened).getByRole("button", { name: action }));
  if (profileEdited) {
    const review = await view.findByRole("dialog", { name: "Review changes" });
    expect(review.textContent).toContain("An impatient negotiator.");
    expect(submissions).toHaveLength(0);
    fireEvent.click(within(review).getByRole("button", { name: "Save" }));
  }
  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(cropRequests).toBe(1);
  expect(submissions[0]).toMatchObject({
    fullBodyReferenceUrl: sourceUrl,
    avatarUrl: "/new-headshot.webp",
    headPosition,
    portraitCrop: { sourceUrl },
  });
  expect(view.queryByRole("dialog", { name: "Review changes" })).toBeNull();
});

test("draft rebase preserves independent remote edits and treats artwork as one decision", () => {
  const base = { ...snapshot("Base strategy"), fullBodyReferenceUrl: "/old.webp", explicitAvatarUrl: "/old-head.webp" };
  const local = { ...base, name: "Local name", fullBodyReferenceUrl: "/local.webp", explicitAvatarUrl: "/local-head.webp" };
  const remote = { ...base, strategyStyle: "Accepted remote strategy", fullBodyReferenceUrl: "/remote.webp", explicitAvatarUrl: "/remote-head.webp" };
  const result = mergeAgentDraft(base, local, remote);
  expect(result.merged.name).toBe("Local name");
  expect(result.merged.strategyStyle).toBe("Accepted remote strategy");
  expect(result.merged.fullBodyReferenceUrl).toBe("/local.webp");
  expect(result.merged.explicitAvatarUrl).toBe("/local-head.webp");
  expect(result.conflicts).toEqual(["images"]);
});

test("backstory-only Advanced draft is preserved as context in Guided creation turns and pending image requests block precomputed visual edits", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  const requests: Record<string, unknown>[] = [];
  let visualRefPosts = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/generations")) return Response.json([]);
    if (path.endsWith("/creation-turn")) {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({
        action: "revise_image",
        reply: "Updating their look.",
        updatedFields: ["visualDesign"],
        profile: { ...agent(), visualDesign: "Crimson velvet cloak." },
      });
    }
    if (path.endsWith("/visual-reference")) {
      visualRefPosts += 1;
      return Response.json({ id: "33333333-3333-4333-8333-333333333333", status: "queued", stage: "waiting", error: null, result: null });
    }
    return Response.json({ status: "queued", stage: "waiting", error: null, result: null });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  // Seed an unfinished visual-reference request in sessionStorage for this draft
  domWindow.sessionStorage.setItem(`${draftKey}:visual-reference`, "existing-pending-req");
  const view = await renderForm(false, async () => {}, false, {
    name: "",
    personality: "",
    backstory: "Born in a lighthouse on the northern shoals.",
    fullBodyReferenceUrl: "/body.webp",
  });
  fireEvent.click(view.getByRole("button", { name: "Guided" }));
  const composer = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  fireEvent.input(composer, { target: { value: "Give them a crimson velvet cloak" } });
  fireEvent.click(view.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect((requests[0] as { draft?: { backstory?: string } }).draft?.backstory).toBe(
    "Born in a lighthouse on the northern shoals.",
  );
  // Pending artwork request blocks precomputed visual edit & preserves composer text for retry
  await waitFor(() => expect(composer.value).toBe("Give them a crimson velvet cloak"));
  expect(visualRefPosts).toBe(0);
});

test("Revise sends an appearance edit and completes missing Werewolf notes", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  const generated = { ...agent(), gender:"non-binary", performanceInstructions:"Measured gestures.", visualDesign:"A green coat.", werewolfStrategyStyle:"Compare claims before voting.", introQuips:["One", "Two", "Three"] };
  const requests:Record<string,unknown>[]=[];
  globalThis.fetch=Object.assign(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const path=String(input);
    if(path.endsWith("/generations")) return Response.json([]);
    if(path.endsWith("/creation-turn")){
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({
        action:"revise_image",
        reply:"Updating their coat to green.",
        updatedFields:["visualDesign","performanceInstructions","werewolfStrategyStyle"],
        profile:generated,
      });
    }
    if(path.includes("/visual-references/")) return Response.json({status:"ready",stage:"review",error:null,result:{requestId:path.split("/").at(-1),operation:"edit",fullBodyReferenceUrl:"/candidate.webp",width:1024,height:1536,avatarUrl:null,portraitCrop:null,cropWarning:null}});
    if(path.endsWith("/visual-reference"))return Response.json({id:"22222222-2222-4222-8222-222222222222",status:"queued",stage:"waiting",error:null,result:null});
    return Response.json({status:"queued",stage:"waiting",error:null,result:null});
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
  const view=await renderForm(false,async()=>{},false,{fullBodyReferenceUrl:"/body.webp",performanceInstructions:"",visualDesign:"A bronze coat.",werewolfStrategyStyle:null});
  fireEvent.click(view.getByRole("button",{name:"Revise"}));
  fireEvent.input(await view.findByRole("textbox",{name:"Message the character assistant"}),{target:{value:"Make their coat green."}});
  fireEvent.click(view.getByRole("button",{name:"Send"}));
  await waitFor(()=>expect(requests).toHaveLength(1));
  expect(requests[0]).toMatchObject({sections:["visualDesign"],draft:{werewolfStrategyStyle:"",performanceInstructions:""}});
  await waitFor(()=>expect((view.container.querySelector("#agent-visual-design") as HTMLTextAreaElement)?.value).toBe("A green coat."));
  expect((view.container.querySelector("#agent-werewolfStrategyStyle") as HTMLTextAreaElement)?.value).toBe("Compare claims before voting.");
  expect((view.container.querySelector("#agent-performance") as HTMLTextAreaElement)?.value).toBe("Measured gestures.");
  await view.findByRole("button",{name:"Send"});
  expect((view.getByRole("textbox",{name:"Message the character assistant"}) as HTMLTextAreaElement).value).toBe("");
});

test("a local draft cannot be silently replaced by a differing account draft",async()=>{
 const accountDraft={version:4,savedAt:"2026-08-28T21:00:00.000Z",creationRequestId:"11111111-1111-4111-8111-111111111111",base:snapshot(proposal),current:snapshot("Account coalition plan")};
 let writes=0;domWindow.localStorage.setItem("influence_session","test-token");
 globalThis.fetch=Object.assign(async (_input:RequestInfo|URL,init?:RequestInit)=>{
    if (String(_input).includes("/agent-profiles/generations")) return Response.json([]);if(init?.method==="PUT"){writes++;return Response.json({version:"11111111-1111-4111-8111-111111111111:2"});}return Response.json({version:"11111111-1111-4111-8111-111111111111:1",document:accountDraft});},{preconnect:originalFetch.preconnect}) as typeof fetch;
 const view=await renderForm(false,async()=>{},false,{},draftScope,true);
 const choices=await view.findByRole("region",{name:"Choose draft"});
 expect(choices.textContent).toContain("Account coalition plan");expect(choices.textContent).toContain(draftStrategy);expect(writes).toBe(0);
 fireEvent.click(view.getByRole("button",{name:"Guided"}));
 const composer = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
 expect(composer.disabled).toBe(false);
 fireEvent.input(composer,{target:{value:"Keep this idea while I compare the drafts."}});

 fireEvent.click(within(choices).getByRole("button",{name:"Tab"}));fireEvent.click(view.getByRole("button",{name:"Resume"}));
 expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).value).toBe("Keep this idea while I compare the drafts.");
 fireEvent.click(view.getByRole("button",{name:"Advanced"}));fireEvent.click(view.getByRole("tab",{name:"Strategy"}));
 expect((view.getByLabelText("Influence strategy") as HTMLTextAreaElement).value).toBe(draftStrategy);
});

test("a late audio completion cannot stop the next audition",async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,"Audio");
 class Sample { onended:(()=>void)|null=null; pauses=0; constructor(public src:string){samples.push(this);} async play(){} pause(){this.pauses++;} }
 const samples:Sample[]=[];Object.defineProperty(globalThis,"Audio",{configurable:true,value:Sample});
 globalThis.fetch=Object.assign(async()=>new Response(new Uint8Array([1,2,3]),{headers:{"Content-Type":"audio/mpeg"}}),{preconnect:originalFetch.preconnect}) as typeof fetch;
 try{
  const selected:string[]=[];const view=render(<AgentVoicePicker value={null} onChange={value=>{if(value)selected.push(value);}}/>);
  fireEvent.click(view.getByRole("button",{name:"Voice"}));const first=PLAYER_VOICES[0]!,second=PLAYER_VOICES[1]!;
  fireEvent.click(view.getByRole("button",{name:"Play "+first.name}));await waitFor(()=>expect(samples).toHaveLength(1));
  fireEvent.click(view.getByRole("button",{name:"Play "+second.name}));await waitFor(()=>expect(samples).toHaveLength(2));
  await act(async()=>{samples[0]!.onended?.();});
  expect(samples[1]!.pauses).toBe(0);expect(view.getByRole("button",{name:"Stop "+second.name})).toBeTruthy();
  fireEvent.click(view.getByRole("button",{name:new RegExp(`^${second.name} (Male|Female)`)}));expect(samples[1]!.pauses).toBe(1);expect(selected).toEqual([second.id]);
 }finally{await act(async()=>cleanup());if(descriptor)Object.defineProperty(globalThis,"Audio",descriptor);else Reflect.deleteProperty(globalThis,"Audio");}
});

test("Resume waits for account recovery and does not reopen the recovered draft",async()=>{
  domWindow.localStorage.setItem("influence_session","test-token");
  const stored=JSON.parse(domWindow.sessionStorage.getItem(draftKey)!);
  let resolveRead!:(response:Response)=>void;
  const accountRead=new Promise<Response>(resolve=>{resolveRead=resolve;});
  let writes=0;
  globalThis.fetch=Object.assign(async (_input:RequestInfo|URL,init?:RequestInit)=>{
    if (String(_input).includes("/agent-profiles/generations")) return Response.json([]);
    if(init?.method==="PUT"){writes++;return Response.json({version:"11111111-1111-4111-8111-111111111111:2"});}
    return accountRead;
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
  const view=await renderForm(false,async()=>{},false,{},draftScope,true);
  expect((view.getByRole("button",{name:"Resume"}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(view.getByRole("button",{name:"Close"}));
  expect(writes).toBe(0);
  await act(async()=>{resolveRead(Response.json({version:"11111111-1111-4111-8111-111111111111:1",document:stored}));});
  await waitFor(()=>expect(view.queryByLabelText("Saved local draft")).toBeNull());
  fireEvent.click(view.getByRole("button",{name:"Guided"}));
  fireEvent.click(view.getByRole("button",{name:"Advanced"}));
  expect(view.queryByLabelText("Saved local draft")).toBeNull();
});

test.each([false, true])("artwork handoff waits for recovery and only auto-resumes an unchanged baseline (conflict=%s)",async conflict=>{
  domWindow.localStorage.setItem("influence_session","test-token");
  const stored=JSON.parse(domWindow.sessionStorage.getItem(draftKey)!);
  stored.current.personality="A recovered character, not an empty brief.";
  if(conflict) stored.base.name="An earlier name";
  domWindow.sessionStorage.removeItem(draftKey);
  const read=Promise.withResolvers<Response>();
  let artworkReads=0;
  globalThis.fetch=Object.assign(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const path=String(input);
    if(path.includes("/agent-profiles/generations")) return Response.json([]);
    if(path.includes("/visual-references/")) {artworkReads++;return Response.json({status:"ready",result:{requestId:"image-1",fullBodyReferenceUrl:"/candidate.webp",width:1024,height:1536,avatarUrl:null,portraitCrop:null,cropWarning:null,basedOn:{name:"Arden",personaKey:"diplomat",visualDesign:"",performanceInstructions:""}}});}
    if(init?.method==="PUT")return Response.json({version:"saved:2"});
    return read.promise;
  },{preconnect:originalFetch.preconnect}) as typeof fetch;
  const view=await renderForm(false,async()=>{},false,{},draftScope,true,"image-1");
  expect(artworkReads).toBe(0);
  expect(view.queryByRole("button",{name:"Select"})).toBeNull();
  await act(async()=>read.resolve(Response.json({version:"saved:1",document:stored})));
  if(conflict){
    await waitFor(()=>expect((view.getByRole("button",{name:"Resume"}) as HTMLButtonElement).disabled).toBe(false));
    expect(artworkReads).toBe(0);
    const resume = view.queryByRole("button",{name:"Resume"});
 if (resume) fireEvent.click(resume);
  }
  await waitFor(()=>expect((view.getByLabelText("Personality") as HTMLTextAreaElement).value).toBe(stored.current.personality));
  await waitFor(()=>expect(view.getByRole("button",{name:"Select"})).toBeTruthy());
  expect(artworkReads).toBe(1);
  expect(view.queryByText(/The character brief changed during preparation/)).toBeNull();
  expect(view.queryByRole("button",{name:"Resume"})).toBeNull();
});

test.each([false, true])("Generate waits for image activity and retries stop on unmount (unmount=%s)", async (unmount) => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", "test-token");
  const id = "22222222-2222-4222-8222-222222222222";
  const activity = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  let retrySignal: AbortSignal | null | undefined;
  let reads = 0;
  let cancelled = false;
  const posts: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/agent-profiles/generations")) {
      if (cancelled) return Response.json([]);
      if (++reads === 1) return activity.promise;
      retrySignal = init?.signal;
      return retry.promise;
    }
    if (path.endsWith(`/generations/${id}/cancel`)) {
      cancelled = true;
      return Response.json({ ok: true });
    }
    if (init?.method === "POST") posts.push(path);
    if (path.endsWith(`/visual-references/${id}`)) return Response.json({ status: "queued" });
    if (path.includes("/drafts/")) return Response.json(null);
    throw new Error(`Unexpected request to ${path}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, undefined, false, {}, draftScope, true, id);
  expect(view.queryByText("Loading draft…")).toBeNull();
  expect(view.getByLabelText("Personality").hasAttribute("disabled")).toBe(false);
  fireEvent.click(view.getByRole("tab", { name: "Appearance" }));
  const controls = view.getAllByRole("button", { name: "Generate" });
  expect(controls).toHaveLength(2);
  for (const button of controls) {
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
  }
  expect(posts).toEqual([]);

  await act(async () => activity.reject(new DOMException("Timed out", "TimeoutError")));
  const issue = await view.findByRole("alert");
  expect(issue.textContent).toContain("Couldn’t load image requests.");
  fireEvent.click(within(issue).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(reads).toBe(2));
  expect(controls.every((button) => button.hasAttribute("disabled"))).toBe(true);
  expect(retrySignal?.aborted).toBe(false);
  if (unmount) {
    view.unmount();
    expect(retrySignal?.aborted).toBe(true);
    await act(async () => retry.reject(retrySignal?.reason));
    expect(reads).toBe(2);
    return;
  }
  await act(async () => retry.resolve(Response.json([{
    id, source: "reference", name: "Arden", agentId: "agent-1", draftScope,
    status: "queued", stage: "waiting", createdAt: new Date().toISOString(), blocksGeneration: true,
  }])));
  const cancel = await view.findByRole("button", { name: "Cancel image" });
  expect(controls.every((button) => button.hasAttribute("disabled"))).toBe(true);
  fireEvent.click(cancel);
  await waitFor(() => expect(controls.every((button) => !button.hasAttribute("disabled"))).toBe(true));
  expect(posts).toEqual([]);
});

test("a retry from activity becomes cancellable and ignores late artwork without a local request", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", "test-token");
  const id = "22222222-2222-4222-8222-222222222222";
  const row = {
    id, source: "reference", name: "Arden", agentId: "agent-1", draftScope,
    stage: "image", createdAt: new Date().toISOString(),
  };
  const status = Promise.withResolvers<Response>();
  let observer: AbortSignal | null | undefined;
  let retries = 0;
  let cancellations = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/agent-profiles/generations")) {
      return Response.json(cancellations ? [] : [{
        ...row, status: retries ? "queued" : "stopped", blocksGeneration: retries > 0,
      }]);
    }
    if (path.endsWith(`/visual-references/${id}/retry`) && init?.method === "POST") {
      retries++;
      return Response.json({ status: "queued" });
    }
    if (path.endsWith(`/visual-references/${id}/events`)) {
      observer = init?.signal;
      return status.promise;
    }
    if (path.endsWith(`/generations/${id}/cancel`) && init?.method === "POST") {
      cancellations++;
      return Response.json({ ok: true });
    }
    if (path.includes("/drafts/")) return Response.json(null);
    throw new Error(`Unexpected request to ${path}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, undefined, false, {}, draftScope, true);
  const retry = await view.findByRole("button", { name: "Retry image" });
  await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
  fireEvent.click(retry);
  const cancel = await view.findByRole("button", { name: "Cancel image" });
  expect(retries).toBe(1);
  expect(observer?.aborted).toBe(false);
  fireEvent.click(cancel);
  await waitFor(() => expect(observer?.aborted).toBe(true));
  expect(cancellations).toBe(1);
  await act(async () => {
    status.resolve(Response.json({
      status: "ready", result: { requestId: id, fullBodyReferenceUrl: "/late.webp" },
    }));
  });
  expect(view.queryByRole("button", { name: "Select" })).toBeNull();
  expect(view.queryByRole("button", { name: "Cancel image" })).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
});

test("a failed artwork selection never offers image generation as its retry",async()=>{
  const requestId="22222222-2222-4222-8222-222222222222";
  domWindow.sessionStorage.setItem(draftKey,JSON.stringify({version:4,savedAt:new Date().toISOString(),creationRequestId:"11111111-1111-4111-8111-111111111111",base:snapshot(proposal),current:snapshot(proposal),candidateImage:{requestId,fullBodyReferenceUrl:"/candidate.webp",width:1024,height:1536,avatarUrl:null,portraitCrop:null,cropWarning:null}}));
  const requests:string[]=[];
  globalThis.fetch=Object.assign(async(input:RequestInfo|URL)=>{
    if (String(input).includes("/agent-profiles/generations")) return Response.json([]);requests.push(String(input));return Response.json({error:"Synthetic decision failure"},{status:503});},{preconnect:originalFetch.preconnect}) as typeof fetch;
  const view=await renderForm(false);
  const resume = view.queryByRole("button",{name:"Resume"});
 if (resume) fireEvent.click(resume);
  fireEvent.click(view.getByRole("button",{name:"Select"}));
  const alert=await view.findByRole("alert");
  expect(alert.textContent).toContain("Couldn’t select artwork.");
  expect(within(alert).queryByRole("button",{name:"Retry"})).toBeNull();
  expect(requests.filter(path=>path.endsWith("/visual-reference"))).toHaveLength(0);
  expect(view.getByRole("button",{name:"Select"})).toBeTruthy();
});


test("generation and review wait for account draft recovery without showing an error", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", "test-token");
  const read = Promise.withResolvers<Response>();
  let posts = 0;
  globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (String(_input).includes("/agent-profiles/generations")) return Response.json([]);
    if (init?.method === "POST") posts++;
    return read.promise;
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const view = await renderForm(false, async () => {}, false, {}, draftScope, true);
  expect(view.getByText("Loading draft…")).toBeTruthy();
  expect((view.getByRole("button", { name: "Generate" }) as HTMLButtonElement).disabled).toBe(true);
  expect((view.getByRole("button", { name: "Review" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(view.getByRole("button", { name: "Generate" }));
  fireEvent.click(view.getByRole("button", { name: "Guided" }));
  expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).disabled).toBe(false);
  expect(view.queryByRole("alert")).toBeNull();
  expect(posts).toBe(0);
  await act(async () => read.resolve(Response.json(null)));
  await waitFor(() => expect((view.getByLabelText("Message the character assistant") as HTMLTextAreaElement).disabled).toBe(false));
  expect(view.queryByText("Loading draft…")).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
});

test("a failed account draft load keeps the composer editable and retries sync inline", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", "test-token");
  let reads = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/agent-profiles/generations")) return Response.json([]);
    if (init?.method === "PUT") return Response.json({ version: "after-recovery" });
    if (++reads === 1) throw new TypeError("Disconnected");
    return Response.json(null);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const view = await renderForm(false, async () => {}, false, {}, draftScope, true);
  fireEvent.click(view.getByRole("button", { name: "Guided" }));
  const retry = await view.findByRole("button", { name: "Retry sync" });
  const input = view.getByLabelText("Message the character assistant") as HTMLTextAreaElement;
  expect(input.disabled).toBe(false);
  fireEvent.input(input, { target: { value: "This idea survives a failed draft load." } });
  fireEvent.click(retry);
  await waitFor(() => expect((view.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false));
  expect(input.value).toBe("This idea survives a failed draft load.");
  expect(view.queryByRole("button", { name: "Retry sync" })).toBeNull();
});


test.each(["reviewing","held"] as const)("footer uses the canonical %s state instead of the internal held flag",async reviewState=>{
 domWindow.sessionStorage.removeItem(draftKey);
 const original=agent();
 const view=await renderForm(false,async()=>{},false,{contentRevisionId:"accepted",ownerContent:{published:original,submitted:{revisionId:"pending",content:original,disposition:null,held:true,status:"pending"},reviewState,availability:"available",moderationVersion:0}});
 expect(view.container.querySelector('[aria-label="Editor actions"]')!.textContent).toContain(reviewState === "reviewing" ? "Reviewing" : "Held for moderation");
 if(reviewState === "reviewing") expect(view.container.querySelector('[aria-label="Editor actions"]')!.textContent).not.toContain("Held for moderation");
});

test.each([false, true])("reviewing an edited agent accepts a ready artwork candidate without pressing Select first (profileEdited=%s)", async (profileEdited) => {
  const sourceUrl = "/new-body.webp";
  const avatarUrl = "/new-headshot.webp";
  const requestId = "33333333-3333-4333-8333-333333333333";
  const base = { ...snapshot(proposal), visualDesign: "A cream knit sweater.", fullBodyReferenceUrl: "/old-body.webp" };
  const rect = { x: 0.35, y: 0.04, width: 0.3, height: 0.16 };
  const headSuggestion = { sourceUrl, sourceHash: "b".repeat(64), sourceWidth: 1024, sourceHeight: 1536, rect };
  const portraitCrop = { sourceUrl, x: 0.2, y: 0, width: 0.6, height: 0.4 };
  const submissions: AgentProfileWriteParams[] = [];
  const decisions: Array<{ path: string; body: unknown }> = [];
  domWindow.sessionStorage.setItem(draftKey, JSON.stringify({
    version: 4,
    savedAt: new Date().toISOString(),
    creationRequestId: "11111111-1111-4111-8111-111111111111",
    base,
    current: profileEdited ? { ...base, visualDesign: "A deep teal turtleneck." } : base,
    candidateImage: { requestId, fullBodyReferenceUrl: sourceUrl, width: 1024, height: 1536, avatarUrl, portraitCrop, cropWarning: null, headSuggestion },
  }));
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/decision")) {
      decisions.push({ path, body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true });
    }
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, async (params) => { submissions.push(params); }, false, {
    visualDesign: "A cream knit sweater.",
    fullBodyReferenceUrl: "/old-body.webp",
  });
  // Before pressing Review, the candidate stays unselected in the draft.
  expect(view.getByAltText("New artwork candidate")).toBeTruthy();
  expect(decisions).toHaveLength(0);
  const reviewButton = view.getByRole("button", { name: "Review" }) as HTMLButtonElement;
  expect(reviewButton.disabled).toBe(false);

  fireEvent.click(reviewButton);
  const review = await view.findByRole("dialog", { name: "Review changes" });
  expect(decisions).toEqual([{
    path: `/api/agent-profiles/visual-references/${requestId}/decision`,
    body: { decision: "selected" },
  }]);
  expect(within(review).getByAltText("Previous portrait").getAttribute("src")).toBe("/avatars/arden.png");
  expect(within(review).getByAltText("Selected portrait").getAttribute("src")).toBe(avatarUrl);
  if (profileEdited) {
    expect(review.textContent).toContain("A cream knit sweater.");
    expect(review.textContent).toContain("A deep teal turtleneck.");
  }
  const saveButton = within(review).getByRole("button", { name: "Save" }) as HTMLButtonElement;
  expect(saveButton.disabled).toBe(false);

  fireEvent.click(saveButton);
  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0]).toMatchObject({
    fullBodyReferenceUrl: sourceUrl,
    avatarUrl,
    portraitCrop,
    headPosition: headSuggestion,
    visualDesign: profileEdited ? "A deep teal turtleneck." : "A cream knit sweater.",
  });
});

test("undoing artwork inside review restores the full initial image state including head suggestion", async () => {
  const sourceUrl = "/new-body.webp";
  const avatarUrl = "/new-headshot.webp";
  const requestId = "44444444-4444-4444-8444-444444444444";
  const base = { ...snapshot(proposal), fullBodyReferenceUrl: "/old-body.webp" };
  const headSuggestion = { sourceUrl, sourceHash: "c".repeat(64), sourceWidth: 1024, sourceHeight: 1536, rect: { x: 0.35, y: 0.04, width: 0.3, height: 0.16 } };
  const portraitCrop = { sourceUrl, x: 0.2, y: 0, width: 0.6, height: 0.4 };
  domWindow.sessionStorage.setItem(draftKey, JSON.stringify({
    version: 4,
    savedAt: new Date().toISOString(),
    creationRequestId: "11111111-1111-4111-8111-111111111111",
    base,
    current: base,
    candidateImage: { requestId, fullBodyReferenceUrl: sourceUrl, width: 1024, height: 1536, avatarUrl, portraitCrop, cropWarning: null, headSuggestion },
  }));
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/decision")) return Response.json({ ok: true });
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, async () => {}, false, { fullBodyReferenceUrl: "/old-body.webp" });
  fireEvent.click(view.getByRole("button", { name: "Review" }));
  const review = await view.findByRole("dialog", { name: "Review changes" });
  fireEvent.click(within(review).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(view.queryByRole("dialog", { name: "Review changes" })).toBeNull());
  expect((view.getByRole("button", { name: "Review" }) as HTMLButtonElement).disabled).toBe(true);
});

test("reviewing an edited agent whose candidate lacks a suggested headshot opens headshot framing", async () => {
  const sourceUrl = "/new-body.webp";
  const requestId = "55555555-5555-4555-8555-555555555555";
  const base = snapshot(proposal);
  domWindow.sessionStorage.setItem(draftKey, JSON.stringify({
    version: 4,
    savedAt: new Date().toISOString(),
    creationRequestId: "11111111-1111-4111-8111-111111111111",
    base,
    current: { ...base, visualDesign: "A green coat." },
    candidateImage: { requestId, fullBodyReferenceUrl: sourceUrl, width: 1024, height: 1536, avatarUrl: null, portraitCrop: null, cropWarning: "Manual crop required", headSuggestion: null },
  }));
  const decisions: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.endsWith("/decision")) { decisions.push(path); return Response.json({ ok: true }); }
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, async () => {});
  fireEvent.click(view.getByRole("button", { name: "Review" }));
  await view.findByRole("dialog", { name: "Headshot preview" });
  expect(decisions).toEqual([`/api/agent-profiles/visual-references/${requestId}/decision`]);
  expect(view.queryByRole("dialog", { name: "Review changes" })).toBeNull();
});

test("creating a new agent whose candidate lacks a suggested headshot opens headshot framing and blocks unconfirmed submission", async () => {
  const sourceUrl = "/new-agent-body.webp";
  const requestId = "66666666-6666-4666-8666-666666666666";
  const createScope = "create:new-agent";
  const createKey = `influence:agent-editor:4:user-1:${createScope}`;
  const base = {
    name: "",
    personaKey: "strategic" as const,
    gender: "" as const,
    backstory: "",
    personality: "",
    strategyStyle: "",
    werewolfStrategyStyle: "",
    visualDesign: null,
    performanceInstructions: "",
    voiceId: null,
    modelPreference: "default",
    fullBodyReferenceUrl: null,
    portraitCrop: null,
    headPosition: null,
    headSuggestion: null,
    explicitAvatarUrl: undefined,
  };
  const current = {
    ...snapshot(proposal),
    fullBodyReferenceUrl: null,
    portraitCrop: null,
    headPosition: null,
    headSuggestion: null,
    explicitAvatarUrl: undefined,
  };
  domWindow.sessionStorage.setItem(createKey, JSON.stringify({
    version: 4,
    savedAt: new Date().toISOString(),
    creationRequestId: "11111111-1111-4111-8111-111111111111",
    base,
    current,
    candidateImage: {
      requestId,
      fullBodyReferenceUrl: sourceUrl,
      width: 1024,
      height: 1536,
      avatarUrl: null,
      portraitCrop: null,
      cropWarning: "Manual crop required",
      headSuggestion: null,
    },
  }));
  const submissions: AgentProfileWriteParams[] = [];
  const headPosition = {
    sourceUrl,
    sourceHash: "d".repeat(64),
    sourceWidth: 1024,
    sourceHeight: 1536,
    rect: { x: 0.35, y: 0.04, width: 0.3, height: 0.16 },
  };
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/voice")) return Response.json({ assignment: { voiceId: "ara" }, voices: [{ id: "ara", name: "Ara", gender: "female" }] });
    if (path.endsWith("/decision")) return Response.json({ ok: true });
    if (path.endsWith("/portrait-crop")) {
      const { headRectangle, ...portraitCrop } = JSON.parse(String(init?.body));
      expect(headRectangle).toEqual(headPosition.rect);
      return Response.json({ avatarUrl: "/cropped-new-headshot.webp", portraitCrop, headPosition });
    }
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  let view!: RenderResult;
  await act(async () => {
    view = render(
      <InfluenceAuthContext.Provider value={auth}>
        <AgentForm
          draftScope={createScope}
          onSubmit={async (params) => { submissions.push(params); }}
          onCancel={() => undefined}
        />
      </InfluenceAuthContext.Provider>,
    );
  });

  fireEvent.click(view.getByRole("button", { name: "Review" }));
  const preview = await view.findByRole("dialog", { name: "Headshot preview" });
  expect(submissions).toHaveLength(0);

  // Closing without confirming keeps head confirmation required instead of saving full-body as avatar.
  fireEvent.click(within(preview).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(view.queryByRole("dialog", { name: "Headshot preview" })).toBeNull());
  expect(view.getByRole("button", { name: "Confirm headshot" })).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Review" }));
  const reopened = await view.findByRole("dialog", { name: "Headshot preview" });
  const image = within(reopened).getByAltText("Arden full image");
  Object.defineProperties(image, { naturalWidth: { value: 1024 }, naturalHeight: { value: 1536 } });
  fireEvent.load(image);
  fireEvent.click(within(reopened).getByRole("button", { name: "Confirm" }));

  const review = await view.findByRole("dialog", { name: "Review character" });
  fireEvent.click(within(review).getByRole("button", { name: "Create" }));
  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0]).toMatchObject({
    fullBodyReferenceUrl: sourceUrl,
    avatarUrl: "/cropped-new-headshot.webp",
    headPosition,
    portraitCrop: { sourceUrl },
  });
});

test("editing an existing agent whose avatar fell back to fullBodyReferenceUrl prompts headshot confirmation", async () => {
  const fullBodyUrl = "/capten-full-body.webp";
  const headPosition = {
    sourceUrl: fullBodyUrl,
    sourceHash: "e".repeat(64),
    sourceWidth: 1024,
    sourceHeight: 1536,
    rect: { x: 0.35, y: 0.04, width: 0.3, height: 0.16 },
  };
  const submissions: AgentProfileWriteParams[] = [];
  domWindow.sessionStorage.removeItem(draftKey);
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/portrait-crop")) {
      const { headRectangle, ...portraitCrop } = JSON.parse(String(init?.body));
      expect(headRectangle).toEqual(headPosition.rect);
      return Response.json({ avatarUrl: "/capten-headshot.webp", portraitCrop, headPosition });
    }
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(
    false,
    async (params) => { submissions.push(params); },
    false,
    {
      fullBodyReferenceUrl: fullBodyUrl,
      avatarUrl: fullBodyUrl,
      portraitCrop: null,
      headPosition: null,
    },
  );

  const confirmBtn = view.getByRole("button", { name: "Confirm headshot" });
  fireEvent.click(confirmBtn);
  const dialog = await view.findByRole("dialog", { name: "Headshot preview" });
  const image = within(dialog).getByAltText("Arden full image");
  Object.defineProperties(image, { naturalWidth: { value: 1024 }, naturalHeight: { value: 1536 } });
  fireEvent.load(image);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save artwork" }));

  await waitFor(() => expect(submissions).toHaveLength(1));
  expect(submissions[0]).toMatchObject({
    fullBodyReferenceUrl: fullBodyUrl,
    avatarUrl: "/capten-headshot.webp",
    headPosition,
    portraitCrop: { sourceUrl: fullBodyUrl },
  });
});

test("editing a legacy agent with a distinct cropped avatarUrl does not require head re-confirmation", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  globalThis.fetch = Object.assign(async () => Response.json([]), {
    preconnect: originalFetch.preconnect,
  }) as typeof fetch;

  const view = await renderForm(
    false,
    async () => {},
    false,
    {
      fullBodyReferenceUrl: "/legacy-body.webp",
      avatarUrl: "/legacy-cropped-headshot.webp",
      portraitCrop: null,
      headPosition: null,
    },
  );

  expect(view.queryByRole("button", { name: "Confirm headshot" })).toBeNull();
});

function sessionToken(subject: string, signature: string) {
  const payload = Buffer.from(JSON.stringify({ sub: subject, exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `header.${payload.toString("base64url")}.${signature}`;
}

test("switching accounts while a recovery write is pending never submits or deletes the earlier owner's draft", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", sessionToken("user-1", "initial"));
  const pending = Promise.withResolvers<Response>();
  const methods: string[] = [];
  const submitted: AgentProfileWriteParams[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/drafts/")) {
        methods.push(init?.method ?? "GET");
        if (init?.method === "PUT") return pending.promise;
        return Response.json(null);
      }

      return Response.json([]);
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  installEditorFixtures();
  const initial = agent();
  const editor = (owner: string | null) => (
    <InfluenceAuthContext.Provider
      value={
        { ...auth, account: owner ? { id: owner } : null, authenticated: true, ready: Boolean(owner) } as InfluenceAuthState
      }
    >
      <AgentForm
        initial={initial}
        draftScope={draftScope}
        onSubmit={async (params) => {
          submitted.push(params);
        }}
        onCancel={() => undefined}
      />
    </InfluenceAuthContext.Provider>
  );
  let view!: RenderResult;
  await act(async () => {
    view = render(editor("user-1"));
  });
  expect(view.queryByText("Loading draft…")).toBeNull();
  const input = view.getByLabelText("Agent name");
  input.focus();
  fireEvent.input(input, { target: { value: "Arden Vale" } });
  fireEvent.keyUp(input, { key: "e" });
  fireEvent.click(view.getByRole("button", { name: "Review" }));
  const review = await view.findByRole("dialog", { name: "Review changes" });
  fireEvent.click(within(review).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(methods).toContain("PUT"));
  domWindow.localStorage.setItem("influence_session", sessionToken("user-1", "rotated"));
  view.rerender(editor(null));
  expect(view.getByRole("dialog", { name: "Review changes" })).toBe(review);
  view.rerender(editor("user-1"));
  expect(view.getByRole("dialog", { name: "Review changes" })).toBe(review);
  view.rerender(editor("user-2"));
  expect(view.queryByLabelText("Agent name")).toBeNull();
  expect(view.queryByRole("dialog", { name: "Review changes" })).toBeNull();
  expect(view.container.textContent).not.toContain("Arden Vale");
  await act(async () => pending.resolve(Response.json({ version: "owner-one:2" })));
  await waitFor(() => expect(view.getByText("Your account changed.")).toBeTruthy());
  expect(submitted).toHaveLength(0);
  expect(methods).toEqual(["GET", "PUT"]);
  expect(JSON.parse(domWindow.sessionStorage.getItem(draftKey)!).current.name).toBe("Arden Vale");
});

test.each(["user-1", "user-2", null])("autosave checks the live credential before React sees a change (%s)", async (owner) => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", sessionToken("user-1", "initial"));
  const writes: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/drafts/")) {
      if (init?.method === "PUT") {
        writes.push(new Headers(init.headers).get("Authorization") ?? "");
        return Response.json({ version: "saved:1" });
      }
      return Response.json(null);
    }
    return Response.json([]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const view = await renderForm(false, async () => {}, false, {}, draftScope, true);
  const input = view.getByLabelText("Agent name");
  input.focus();
  fireEvent.input(input, { target: { value: "Private edit" } });
  fireEvent.keyUp(input, { key: "t" });
  const replacement = owner ? sessionToken(owner, "rotated") : null;
  if (replacement) domWindow.localStorage.setItem("influence_session", replacement);
  else domWindow.localStorage.removeItem("influence_session");
  await act(async () => new Promise((resolve) => setTimeout(resolve, editorTiming.autosaveMs + 50)));
  expect(writes).toEqual(owner === "user-1" ? [`Bearer ${replacement}`] : []);
});

test("a late autosave acknowledgement cannot mark a newer edit as saved", async () => {
  domWindow.sessionStorage.removeItem(draftKey);
  domWindow.localStorage.setItem("influence_session", "test-session");
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const saved: { version: string | null; document: { current: EditorSnapshot } }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/generations")) return Response.json([]);
      if (init?.method === "PUT") {
        saved.push(JSON.parse(String(init.body)));
        return saved.length === 1 ? first.promise : second.promise;
      }
      return Response.json(null);
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;
  const view = await renderForm(false, async () => {}, false, {}, draftScope, true);
  expect(view.queryByText("Loading draft…")).toBeNull();
  const input = view.getByLabelText("Agent name");
  function edit(value: string) {
    input.focus();
    fireEvent.input(input, { target: { value } });
    fireEvent.keyUp(input, { key: "e" });
  }
  edit("First name");
  await waitFor(() => expect(saved).toHaveLength(1), { timeout: 3000 });
  edit("Second name");
  await act(async () => first.resolve(Response.json({ version: "saved:1" })));
  expect(view.queryByText("Draft saved")).toBeNull();
  expect(view.getByText("Saving draft…")).toBeTruthy();
  await waitFor(() => expect(saved).toHaveLength(2), { timeout: 3000 });
  expect(saved[0].document.current.name).toBe("First name");
  expect(saved[1].document.current.name).toBe("Second name");
  expect(saved[1].version).toBe("saved:1");
  await act(async () => second.resolve(Response.json({ version: "saved:2" })));
  await waitFor(() => expect(view.getByText("Draft saved")).toBeTruthy());
});
