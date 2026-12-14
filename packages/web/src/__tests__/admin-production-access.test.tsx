import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { fileURLToPath } from "node:url";
import { setApiBase } from "../lib/api";
import type {ProductionLibraryGame} from "../lib/production-studio";
import type {AdminSession} from "../app/admin/admin-session";
import {useEffect} from "react";

const originalFetch = globalThis.fetch;
const globals = ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event"] as const;
const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;
beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  setApiBase("");
});
afterEach(async () => {
  await act(async () => cleanup()); dom.close(); globalThis.fetch = originalFetch;
  for (const key of globals) { const descriptor = saved.get(key); if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});

test("cached Producer capabilities cannot retain editorial or Werewolf recovery after role revocation", async () => {
  // Keep Next and auth mocks within this isolated process.
  if (process.env.HOUSE_STUDIO_ACCESS_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, HOUSE_STUDIO_ACCESS_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" }); return;
  }
  let roles = ["producer"];
  let permissions = ["view_admin", "start_game", "manage_postgame_media"];
  mock.module("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), usePathname: () => "/admin/production/games/wolf", useRouter: () => ({ replace() {} }) }));
  mock.module("@/components/nav", () => ({ Nav: () => null }));
  mock.module("@/hooks/use-auth", () => ({ AUTH_GENERATION_KEY: "influence_auth_generation", useAuth: () => ({ ready: true, authenticated: true, account: { id: "operator", roles, permissions } }) }));
  mock.module("@/hooks/use-permissions", () => ({ usePermissions: () => ({ loading: false, roles, permissions, hasPermission: (permission: string) => permissions.includes(permission) }) }));
  const { AdminShell } = await import("../app/admin/admin-shell");
  const {useAdminSession} = await import("../app/admin/admin-session");
  let session!: AdminSession;
  function SessionProbe() {const current = useAdminSession(); useEffect(() => {session = current;}, [current]); return null;}
  const { ProductionWorkspace } = await import("../app/admin/production/production-workspace");
  const { ProductionSceneInspector } = await import("../app/admin/production/production-scenes");
  let metadataReads = 0;
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input), id = url.includes("/wolf") ? "wolf" : "influence";
    if (url.endsWith("/source") || url.includes("/source?")) return new Promise<Response>(() => {});
    if (url.includes("/api/admin/production/session-spend")) {
      const sessionId = new URL(url, "http://localhost").searchParams.get("sessionId") ?? "11111111-1111-4111-8111-111111111111";
      return Response.json({ sessionId, heldMillicredits: 0, settledMillicredits: 0, providerCostMicrousd: 0, activeHolds: 0, unpricedCount: 0, uncertainCount: 0, byKind: {} });
    }
    if (url.includes("/api/admin/production/tasks")) return Response.json({ tasks: [], summary: { active: 0, failed: 0, needsReconciliation: 0, succeeded: 0 }, stalePins: { visualsBehind: false, audioBehind: false } });
    if (url.includes("/recovery?")) return Response.json({ gameId: id, status: "suspended", recovery: null, formJob: null, unresolvedForm: false, attempts: [], nextOffset: null });
    if (url === "/api/admin/games/influence/visual") return Response.json({ gameId: id, gameStatus: "completed", policy: "best_effort", assets: null, pause: null,
      scenes: [], media: { versions: [], jobs: [], publications: [], requests: [] }, metrics: [], events: [], contextFailures: [],
      accounting: { knownCostMicrousd: 0, unpricedAttempts: 0, uncertainAttempts: 0, attempts: [] } });
    if (url.includes("/running-influence")) {
      return Response.json({ id: "running-influence", slug: "running-influence", gameKind: "influence", status: "in_progress", title: null,
        hidden: false, playerCount: 6, needsAttention: false, capabilities: { editorial: false, visualRead: true, episodeEdit: false, trailerRead: false, trailerRender: false, influenceRecovery: false } });
    }
    metadataReads++;
    return Response.json({ id, slug: id, gameKind: id === "wolf" ? "werewolf" : "influence", status: "completed", title: null,
      hidden: false, playerCount: 6, needsAttention: false, capabilities: { editorial: true, visualRead: true, episodeEdit: true, trailerRead: true, trailerRender: true, influenceRecovery: false } });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (id: string) => <QueryClientProvider client={client}><AdminShell><SessionProbe /><ProductionWorkspace gameId={id} /></AdminShell></QueryClientProvider>;
  const view = render(ui("wolf"));
  await waitFor(() => expect(view.getByText("Loading the complete accepted source prefix and media metadata…")).toBeTruthy());
  expect(view.queryByRole("button", { name: "Visual Recovery" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Publishing & Ops" }));
  const ops = view.getByRole("dialog", { name: "Presentation & Source" }), sections = within(view.getByRole("navigation", {name:"Publishing & Ops"}));
  expect(sections.getByRole("button", { name: "Episode Copy" })).toBeTruthy();
  expect(sections.getByRole("button", { name: "Trailer & Poster" })).toBeTruthy();
  expect(sections.getByRole("button", { name: "House Cuts" })).toBeTruthy();
  fireEvent.click(sections.getByRole("button", { name: "Visual Recovery" }));
  expect(view.getByRole("dialog", { name: "Visual Recovery" })).toBe(ops);
  await waitFor(() => expect(view.getByRole("region", { name: "Game production recovery" })).toBeTruthy());
  const privateDraft = "draft:/api/admin/production/games/wolf:omniscient:moment:pm1:thought";
  act(() => {session.set(privateDraft,{revision:1,rows:[["label.smart","true"]]}); session.set(`${privateDraft}:conflict`,{tags:{private:"evidence"}}); session.set(`${privateDraft}:error`,"Private conflict");});
  // Sysop without producer role must NOT retain Studio editorial, private drafts, or House Cuts access!
  roles = ["sysop"]; view.rerender(ui("wolf"));
  expect(session.get(privateDraft)).toBeUndefined(); expect(session.get(`${privateDraft}:conflict`)).toBeUndefined(); expect(session.get(`${privateDraft}:error`)).toBeUndefined();
  expect(view.queryByText("Loading the complete accepted source prefix and media metadata…")).toBeNull();
  expect(view.queryByRole("button", { name: "House Cuts" })).toBeNull();
  expect(view.queryByRole("navigation", { name: "Publishing & Ops" })).toBeNull();
  expect(view.getByText(/Studio editing requires the producer role\./)).toBeTruthy();
  expect(view.getByText(/Use the game production tools available to your current permissions\./)).toBeTruthy();
  roles = []; view.rerender(ui("wolf"));
  expect(session.get(privateDraft)).toBeUndefined(); expect(session.get(`${privateDraft}:conflict`)).toBeUndefined(); expect(session.get(`${privateDraft}:error`)).toBeUndefined();
  expect(view.queryByText("Loading the complete accepted source prefix and media metadata…")).toBeNull();
  expect(view.queryByText("Visual Recovery")).toBeNull();
  expect(view.queryByRole("navigation", { name: "Publishing & Ops" })).toBeNull();
  expect(view.queryByRole("dialog", { name: "Visual Recovery" })).toBeNull();
  expect(view.queryByRole("region", { name: "Game production recovery" })).toBeNull();
  expect(view.getByRole("button", { name: "Episode Copy" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Trailer & Poster" })).toBeTruthy();
  expect(metadataReads).toBe(1);
  view.rerender(ui("influence"));
  await waitFor(() => expect(view.getByRole("button", { name: "Visual Recovery" })).toBeTruthy());
  expect(view.queryByText("Loading the complete accepted source prefix and media metadata…")).toBeNull();
  expect(view.getByRole("button", { name: "Episode Copy" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Trailer & Poster" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Visual Recovery" }));
  await waitFor(() => expect(within(view.getByRole("dialog", { name: "Visual Recovery" })).getByRole("heading", { name: "Visual production" })).toBeTruthy());
  // Embedded VisualOperations strips standalone ← Games link inside Studio!
  expect(within(view.getByRole("dialog", { name: "Visual Recovery" })).queryByRole("link", { name: /Games/ })).toBeNull();
  const scene={key:"scene",sceneId:"scene",roomName:"Paused room",participants:[],originalFailed:true};
  globalThis.fetch=Object.assign(async(input:string|URL|Request)=>Response.json(String(input).includes("/scenes/scene?")
    ? {scene,media:{versions:[],jobs:[],publications:[],requests:[]},attempts:[{id:"attempt",operationKey:"scene:render:0",sceneId:"scene",status:"needs_reconciliation",costMicrousd:null}],pages:{nextVersionOffset:null,nextJobOffset:null,nextPublicationOffset:null,nextRequestOffset:null,nextAttemptOffset:null}}
    : {gameId:"paused",items:[scene],total:1,nextOffset:null}),{preconnect:originalFetch.preconnect}) as typeof fetch;
  const paused:ProductionLibraryGame={id:"paused",slug:"paused",gameKind:"influence",status:"suspended",createdAt:"2026-10-09T00:00:00Z",hidden:false,playerCount:6,title:null,namingStatus:null,needsAttention:true,recovery:"influence",
    capabilities:{visualRead:true,sceneRepair:true,editorial:true,policy:true,resume:true,influenceRecovery:true,formRepair:false,episodeRead:true,episodeEdit:true,trailerRead:false,trailerRender:false}};
  roles=["producer"];
  const pausedUi=()=><QueryClientProvider client={client}><AdminShell><ProductionSceneInspector game={paused} audience="public" onOpenGameTools={()=>{}}/></AdminShell></QueryClientProvider>;
  view.rerender(pausedUi());
  await waitFor(()=>expect(view.getByRole("button",{name:"Correct images"})).toBeTruthy());
  expect(view.getByRole("button",{name:"Regenerate scene"}).hasAttribute("disabled")).toBe(false);
  expect(view.getByText(/previous provider request has an uncertain cost/)).toBeTruthy();
  expect(view.getByRole("button",{name:"Record reconciliation"})).toBeTruthy();
  permissions=["view_admin","manage_postgame_media"];view.rerender(pausedUi());
  expect(view.queryByRole("button",{name:"Correct images"})).toBeNull();
  expect(view.queryByRole("button",{name:"Regenerate scene"})).toBeNull();
  expect(view.queryByRole("button", { name: "Record reconciliation" })).toBeNull();
  expect(view.getByRole("heading", { name: "Paused room" })).toBeTruthy();
  // Producer viewing a running game sees completion/visual-recovery guidance rather than a permissions error.
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/running-influence")) {
      return Response.json({ id: "running-influence", slug: "running-influence", gameKind: "influence", status: "in_progress", title: null,
        hidden: false, playerCount: 6, needsAttention: false, capabilities: { editorial: false, visualRead: true, episodeEdit: false, trailerRead: false, trailerRender: false, influenceRecovery: false } });
    }
    if (url.includes("/diary-highlights")) return Response.json({ gameId: "influence", slug: "influence", status: "completed", revision: 0, source: "original", publishedAt: null, publishedBy: null, totalExchanges: 0, liveCount: 0, exchanges: [] });
    if (url.endsWith("/source") || url.includes("/source?")) return new Promise<Response>(() => {});
    if (url.includes("/api/admin/production/session-spend")) {
      const sessionId = new URL(url, "http://localhost").searchParams.get("sessionId") ?? "11111111-1111-4111-8111-111111111111";
      return Response.json({ sessionId, heldMillicredits: 0, settledMillicredits: 0, providerCostMicrousd: 0, activeHolds: 0, unpricedCount: 0, uncertainCount: 0, byKind: {} });
    }
    if (url.includes("/api/admin/production/tasks")) return Response.json({ tasks: [], summary: { active: 0, failed: 0, needsReconciliation: 0, succeeded: 0 }, stalePins: { visualsBehind: false, audioBehind: false } });
    return Response.json({ id: "influence", slug: "influence", gameKind: "influence", status: "completed", title: null,
      hidden: false, playerCount: 6, needsAttention: false, capabilities: { editorial: true, visualRead: true, episodeEdit: true, trailerRead: true, trailerRender: true, influenceRecovery: false } });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  roles = ["producer"];
  permissions = ["view_admin", "start_game", "manage_postgame_media"];
  view.rerender(ui("running-influence"));
  await waitFor(() => expect(view.getByText(/The Studio editing deck unlocks once this game completes or pauses for visual recovery\./)).toBeTruthy());
  expect(view.queryByText(/Studio editing requires the producer role/)).toBeNull();
  // Completed Influence game exposes Diary Room curation & dedicated credit slot in the Neon Studio Deck header.
  client.clear();
  view.rerender(ui("influence"));
  await waitFor(() => expect(view.getByRole("button", { name: "Diary Room" })).toBeTruthy());
  const creditSlot = view.container.querySelector("[data-studio-credit-slot]");
  expect(creditSlot?.parentElement?.tagName).toBe("HEADER");
  expect(creditSlot?.querySelector("[data-studio-session-spend-pill]")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Diary Room" }));
  await waitFor(() => expect(view.getByRole("dialog", { name: "Diary Room" })).toBeTruthy());
  await act(async () => {
    view.unmount();
    await client.cancelQueries();
    client.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
