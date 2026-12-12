import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, cleanup, waitFor, within } from "@testing-library/react";
import { Window } from "happy-dom";
import { AdminSessionProvider } from "../app/admin/admin-session";
import { PuzzlerAdmin } from "../components/games/puzzler/puzzler-admin";
import { setApiBase } from "../lib/api";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import type { PuzzlerVersion } from "../lib/puzzler-api";

const originalFetch = globalThis.fetch;
const globals = ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event", "CustomEvent"] as const;
const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const api = "/api/admin/puzzler";
const versionPath = api + "/versions/night";
const agents = Array.from({length: 12}, (_, i) => ({ id: "agent-" + i, name: "Agent " + i }));
const model = { providerProfileId: "openai", catalogId: "fixture-model", displayName: "Model fixture", configured: true, metadata: { rateCard: {} } };
let dom: Window, client: QueryClient, version: PuzzlerVersion;
beforeEach(() => {
  dom = new Window({url: "http://localhost:3001/admin/puzzler"});
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  setApiBase("");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  version = { competitionId: "night-ferry", digest: "night", title: "Night Ferry", version: 1, status: "candidate",
    checked: false, checkedOutcome: null, playerCount: 3, criteriaId: "score", tiePolicyId: "ties" };
});
afterEach(() => {
  cleanup(); client.clear(); dom.close(); globalThis.fetch = originalFetch;
  for (const key of globals) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function mount(handler: (path: string, method: string, body: unknown) => unknown) {
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, options?: RequestInit) => {
    const path = String(url), method = options?.method ?? "GET";
    const zip = new Headers(options?.headers).get("Content-Type") === "application/zip";
    const value = handler(path, method, zip ? options?.body : options?.body ? JSON.parse(String(options.body)) : null);
    if (value instanceof Response) return value;
    if (value !== undefined) return Response.json(value);
    const reads: Record<string, unknown> = {
      [api + "/models"]: { models: [
        model,
        { ...model, catalogId: "offline", configured: false },
        { ...model, catalogId: "retired", metadata: { rateCard: {}, documented: {retired: true} } },
        { ...model, catalogId: "expired" },
        { ...model, catalogId: "unpriced", metadata: {} },
        { ...model, catalogId: "unavailable", available: false },
        { ...model, catalogId: "local", providerProfileId: "lm-studio" },
      ], cutoffs: { expired: {cutoffDate: "2019-07-02"} } },
      "/api/agent-profiles": agents, [api + "/library"]: { versions: [version] },
      [api + "/package-jobs"]: { jobs: [] },
      [versionPath + "/recordings"]: { matches: [] },
    };
    if (method === "GET" && path in reads) return Response.json(reads[path]);
    throw new Error("Unexpected operator request " + method + " " + path);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const auth = { ready: true, authenticated: true, account: { id: "operator", roles: ["puzzlemaster"], permissions: ["manage_competitions"] } } as InfluenceAuthState;
  return render(<QueryClientProvider client={client}><InfluenceAuthContext.Provider value={auth}>
    <AdminSessionProvider scope="fixture"><PuzzlerAdmin /></AdminSessionProvider>
  </InfluenceAuthContext.Provider></QueryClientProvider>);
}

function change(control: HTMLElement, value: string) {
  if (control.tagName === "SELECT") fireEvent.change(control, {target: { value }});
  else fireEvent.input(control, {target: { value }});
}

test("rules checks create no matches, a paid playtest uses checked stakes, and release cites the eligible recording", async () => {
  const posts: { path: string; body: unknown }[] = [];
  const job = { id: "check-1", kind: "qualify", stage: "ready", versionDigest: "night" };
  let played = false;
  const view = mount((path, method, body) => {
    if (method === "POST") posts.push({ path, body });
    if (path === versionPath + "/qualify") {
      version.checked = true;
      version.checkedOutcome = { kind: "selection", direction: "bottom", count: 1 };
      return job;
    }
    if (path === api + "/package-jobs") return {jobs: version.checked ? [job] : []};
    if (path === api + "/matches") return { gameId: "real" };
    if (path === api + "/matches/real/run") { played = true; return { gameId: "real", status: "running" }; }
    if (path === versionPath + "/recordings" && played) return { matches: [
      { gameId: "other", name: "Other", status: "completed", canRelease: false },
      { gameId: "real", name: "Eligible", status: "completed", canRelease: true },
    ] };
    if (path === versionPath + "/release") { version.status = "qualified"; return { status: "qualified" }; }
  });
  const button = await view.findByRole("button", {name: "Check rules"});
  expect(view.queryByText("Start playtest")).toBeNull();
  expect(view.queryByText(/scripted/i)).toBeNull();
  fireEvent.click(button);
  await view.findByLabelText("Agent 1");
  const match = within(await view.findByRole("region", { name: "Cast and models" }));
  expect(posts.map(item => item.path)).toEqual([versionPath + "/qualify"]);
  expect(match.getByText("Checked outcome · Bottom 1")).toBeTruthy();
  expect(match.queryByLabelText("Match outcome")).toBeNull();
  expect(match.getByText("localhost:3001")).toBeTruthy();
  for (let i = 1; i <= 3; i++) change(match.getByLabelText("Agent " + i), agents[i]!.id);
  expect(within(match.getByLabelText("Agent 1")).getByRole("option", {name: "Agent 2"}).hasAttribute("disabled")).toBe(true);
  expect(within(match.getByLabelText("Model 1")).getAllByRole("option")).toHaveLength(2);
  const start = match.getByText("Start playtest");
  fireEvent.click(start);
  expect((await match.findByRole("alert")).textContent).toContain("positive model budget");
  change(match.getByLabelText("Model budget · USD"), "1.50");
  fireEvent.click(start);
  await waitFor(() => expect(match.getByRole("alert").textContent).toContain("configured model"));
  expect(posts).toHaveLength(1);
  for (let i = 1; i <= 3; i++) change(match.getByLabelText("Model " + i), model.catalogId);
  fireEvent.click(start);
  const release = await view.findByRole("button", { name: "Release game version" });
  expect(view.getAllByRole("link", { name: "Watch" }).map(link => link.getAttribute("href"))).toContain("/games/real");
  expect(view.getAllByRole("link", { name: "Results" }).map(link => link.getAttribute("href"))).toContain("/games/real/results");
  expect(view.queryByRole("link", { name: /Open Source and Selected cut/ })).toBeNull();
  expect(posts).toHaveLength(3);
  expect(posts[1]).toMatchObject({ path: api + "/matches", body: { qualification: true, maxProviderCostUsd: 1.5,
    versionDigest: "night", commission: { outcome: version.checkedOutcome },
    seats: [1,2,3].map(i => ({ id: "s" + i, name: agents[i]!.name, agentProfileId: agents[i]!.id, model: model.catalogId })),
  } });
  expect(posts[2]).toEqual({path: api + "/matches/real/run", body: { policy: "models" }});
  fireEvent.click(release);
  await view.findByText("Start match");
  expect(posts[3]).toEqual({path: versionPath + "/release", body: { gameId: "real" }});
  expect(view.queryByText("Release game version")).toBeNull();
  expect(view.getByLabelText("Match outcome")).toBeTruthy();
});

test("lost create and run responses retry the same paid match and a confirmed new start uses a fresh identity", async () => {
  version.status = "qualified";
  const ids: string[] = [], runs: string[] = [];
  const view = mount((path, method, body) => {
    if (method !== "POST") return;
    if (path === api + "/matches") {
      const request = body as { requestId: string; qualification: boolean };
      if (request.qualification) throw new Error("Ordinary matches must use the released version");
      ids.push(request.requestId);
      if (ids.length === 1) throw new Error("Create response lost");
      return { gameId: request.requestId };
    }
    if (path.endsWith("/run")) {
      runs.push(path);
      if (runs.length === 1) throw new Error("Run response lost");
      return { status: "running" };
    }
  });
  await view.findByLabelText("Agent 1");
  const match = within(await view.findByRole("region", { name: "Cast and models" }));
  for (let i = 1; i <= 3; i++) {
    change(match.getByLabelText("Agent " + i), agents[i]!.id);
    change(match.getByLabelText("Model " + i), model.catalogId);
  }
  change(match.getByLabelText("Model budget · USD"), "2");
  fireEvent.click(match.getByText("Start match"));
  expect((await match.findByRole("alert")).textContent).toContain("Create response lost");
  fireEvent.click(match.getByText("Start match"));
  await waitFor(() => expect(match.getByRole("alert").textContent).toContain("Run response lost"));
  fireEvent.click(match.getByText("Retry this match"));
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(new Set(runs).size).toBe(1);
  expect(match.queryByText("Start match")).toBeNull();
  fireEvent.click(await match.findByText("Set up another match"));
  fireEvent.click(match.getByText("Start match"));
  await waitFor(() => expect(ids).toHaveLength(3));
  expect(ids[2]).not.toBe(ids[0]);
});

test("an operator imports and exports a binary ZIP without starting a game", async () => {
  const requested: string[] = [];
  const file = new dom.File(["PK\x03\x04"], "night-ferry.zip", {type: "application/zip"});
  let imported = false;
  const job = { id: "saved", kind: "install", stage: "ready", versionDigest: version.digest };
  const view = mount((path, method, body) => {
    if (method === "POST") requested.push(path);
    if (path === api + "/library") return { versions: imported ? [version] : [] };
    if (path === api + "/packages/import") {
      expect(body).toBe(file);
      imported = true;
      return job;
    }
    if (path === api + "/package-jobs") return { jobs: imported ? [job] : [] };
    if (path === versionPath + "/export") {
      requested.push(path);
      return new Response("PK\x03\x04", { headers: { "Content-Type": "application/zip" } });
    }
  });
  await view.findByText(/No games yet/);
  fireEvent.change(view.getByLabelText("Plugin ZIP file"), { target: { files: [file] } });
  await view.findByText("Import complete");
  await view.findByText("Night Ferry");
  expect(view.getByText("Check rules")).toBeTruthy();
  expect(view.queryByText("Start playtest")).toBeNull();
  fireEvent.click(view.getByText("Export plugin ZIP"));
  await waitFor(() => expect(requested).toEqual([api + "/packages/import", versionPath + "/export"]));
  expect(view.queryByRole("alert")).toBeNull();
});

test("after reloading, interrupted matches resume with their original ID", async () => {
  const requests: string[] = [];
  const view = mount((path, method) => {
    if (path === versionPath + "/recordings") return { matches: [{
      gameId: "existing", name: "Ferry", status: requests.length ? "running" : "interrupted", failure: requests.length ? null : "Review the last accepted play.", canRelease: false,
    }] };
    if (method === "POST") {
      requests.push(path);
      return { gameId: "existing", status: "running" };
    }
  });
  await view.findByText("Review the last accepted play.");
  fireEvent.click(await view.findByText("Resume match"));
  await view.findByText("Ferry · running");
  expect(view.queryByText("Review the last accepted play.")).toBeNull();
  expect(view.getByRole("link", { name: "Watch" }).getAttribute("href")).toBe("/games/existing");
  expect(view.queryByRole("link", {name: "Results"})).toBeNull();
  expect(requests).toEqual([api + "/matches/existing/run"]);
});

test("a previously ready job cannot unlock a candidate until the new check succeeds", async () => {
  const posts: string[] = [];
  const job = { id: "reused", kind: "qualify", versionDigest: "night", stage: "ready", error: "" };
  const view = mount((path, method) => {
    if (method === "POST") posts.push(path);
    if (path === api + "/package-jobs") return { jobs: [job] };
    if (path === versionPath + "/qualify") {
      if (posts.length === 1) {
        job.stage = "failed";
        job.error = "Wrong ticket total";
      } else {
        version.checked = true;
        version.checkedOutcome = {kind: "ranking"};
        job.stage = "ready";
        job.error = "";
      }
      return job;
    }
  });
  await view.findByText("Rules check · ready");
  fireEvent.click(view.getByText("Check rules"));
  await view.findByText(/Wrong ticket total/);
  expect(view.queryByText("Start playtest")).toBeNull();
  fireEvent.click(view.getByText("Check rules"));
  await view.findByText("Start playtest");
  expect(posts).toEqual([versionPath + "/qualify", versionPath + "/qualify"]);
});

test("an older retried check outside recent activity still unlocks the reviewed version", async () => {
  const job = { id: "older", kind: "qualify", versionDigest: "night", stage: "queued" };
  const view = mount(path => {
    if (path === versionPath + "/qualify") return job;
    if (path === api + "/package-jobs/older") {
      version.checked = true;
      version.checkedOutcome = { kind: "ranking" };
      return { ...job, stage: "ready" };
    }
  });
  fireEvent.click(await view.findByText("Check rules"));
  await view.findByText("Rules check · ready");
  await view.findByText("Start playtest");
});
