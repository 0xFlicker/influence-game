import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, cleanup, waitFor, within } from "@testing-library/react";
import { Window } from "happy-dom";
import { AdminSessionProvider } from "../app/admin/admin-session";
import { PuzzlerAdmin } from "../components/games/puzzler/puzzler-admin";
import { setApiBase } from "../lib/api";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { importPuzzlerPackage, type PuzzlerVersion } from "../lib/puzzler-api";

const originalFetch = globalThis.fetch;
const globals = ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event", "CustomEvent",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver"] as const;
const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const api = "/api/admin/puzzler";
const versionPath = api + "/versions/night";
const agents = Array.from({length: 12}, (_, i) => ({ id: "agent-" + i, name: "Agent " + i }));
const model = { providerProfileId: "openai", catalogId: "fixture-model", displayName: "Model fixture", configured: true,
  metadata: { rateCard: { rates: { inputPer1M: 1, outputPer1M: 2 } } } };
const preferred = { ...model, catalogId: "preferred", displayName: "Preferred model" };
let dom: Window, client: QueryClient, version: PuzzlerVersion;
beforeEach(() => {
  dom = new Window({url: "http://localhost:3001/admin/puzzler"});
  const bindings = {
    getComputedStyle: dom.getComputedStyle.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  };
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: Reflect.get(bindings, key) ?? dom[key] });
  setApiBase("");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  version = { competitionId: "night-ferry", digest: "night", title: "Night Ferry", version: 1, status: "candidate",
    checked: false, checkedOutcome: null, playerCount: 3, criteriaId: "score", tiePolicyId: "ties" };
});
afterEach(async () => {
  await act(async () => cleanup());
  client.clear(); dom.close(); globalThis.fetch = originalFetch;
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
      [api + "/models"]: { defaultManifest: [{ catalogId: "expired" }, { catalogId: model.catalogId }], models: [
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
      [api + "/builds"]: { builds: [], available: true, model: "builder-model" },
      [versionPath + "/recordings"]: { matches: [] },
    };
    if (method === "GET" && path in reads) return Response.json(reads[path]);
    if (method === "GET" && path.startsWith(api + "/builds/") && path.endsWith("/activity")) {
      return Response.json({ buildId: "test", updatedAt: "2026-12-11T12:30:00Z", entries: [] });
    }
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

async function pickHouseOption(view: ReturnType<typeof mount>, trigger: HTMLElement, matcher: string | RegExp) {
  fireEvent.mouseDown(trigger);
  fireEvent.click(trigger);
  const option = await waitFor(() => {
    const all = view.getAllByRole("option");
    const found = all.find(el => (typeof matcher === "string" ? el.textContent?.includes(matcher) : matcher.test(el.textContent ?? "")));
    if (!found) throw new Error("Option not found: " + String(matcher));
    return found;
  });
  fireEvent.click(option);
}

async function chooseCast(view: ReturnType<typeof mount>, indices = [1, 2, 3]) {
  fireEvent.click(await view.findByRole("button", { name: "Choose agents" }));
  const dialog = within(view.getByRole("dialog"));
  for (const i of indices) fireEvent.click(dialog.getByRole("checkbox", { name: "Agent " + i }));
  expect(dialog.getByRole("checkbox", { name: "Agent 0" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(dialog.getByRole("button", { name: "Apply cast" }));
}

function searchModel(input: HTMLElement, query: string) {
  fireEvent.focus(input);
  fireEvent.input(input, { target: { value: query } });
  fireEvent.keyDown(input, { key: "Enter" });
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
  await chooseCast(view);
  const match = within(await view.findByRole("region", { name: "Cast and models" }));
  expect(posts.map(item => item.path)).toEqual([versionPath + "/qualify"]);
  expect(match.getByText("Checked outcome · Bottom 1")).toBeTruthy();
  expect(match.queryByLabelText("Match outcome")).toBeNull();
  expect(match.getByText("localhost:3001")).toBeTruthy();
  const defaultModel = match.getByRole("combobox", { name: "Default model" });
  expect(defaultModel).toHaveProperty("value", model.displayName);
  fireEvent.focus(defaultModel);
  await waitFor(() => expect(view.getAllByRole("option")).toHaveLength(1));
  fireEvent.keyDown(defaultModel, { key: "Escape" });
  const start = match.getByText("Start playtest");
  change(match.getByLabelText("Model budget · USD"), "0");
  fireEvent.click(start);
  expect((await match.findByRole("alert")).textContent).toContain("positive model budget");
  change(match.getByLabelText("Model budget · USD"), "1e");
  fireEvent.click(start);
  expect((await match.findByRole("alert")).textContent).toContain("positive model budget");
  change(match.getByLabelText("Model budget · USD"), "1.50");
  expect(match.getByText(/last call can take spending over/)).toBeTruthy();
  fireEvent.click(start);
  const release = await view.findByRole("button", { name: "Release game version" });
  expect(view.getAllByRole("link", { name: "Watch" }).map(link => link.getAttribute("href"))).toContain("/games/real");
  expect(view.getAllByRole("link", { name: "Results" }).map(link => link.getAttribute("href"))).toContain("/games/real/results");
  expect(view.getAllByRole("link", { name: "Edit presentation" }).map(link => link.getAttribute("href"))).toContain("/admin/puzzler/editor/real");
  expect(view.queryByRole("link", { name: /Open (Source and Selected cut|Studio)/ })).toBeNull();
  expect(posts).toHaveLength(3);
  expect(posts[1]).toMatchObject({ path: api + "/matches", body: { qualification: true, maxProviderCostUsd: 1.5,
    versionDigest: "night", commission: { outcome: version.checkedOutcome },
  } });
  expect(posts[1]!.body).toHaveProperty("seats", [1,2,3].map(i => ({ agentProfileId: agents[i]!.id, model: model.catalogId })));
  expect(posts[2]).toEqual({path: api + "/matches/real/run", body: { policy: "models" }});
  fireEvent.click(release);
  await view.findByText("Start match");
  expect(posts[3]).toEqual({path: versionPath + "/release", body: { gameId: "real" }});
  expect(view.queryByText("Release game version")).toBeNull();
  expect(view.getByLabelText("Match outcome")).toBeTruthy();
});

test("cast order and paid routes follow the default, saved preferences and searchable per-agent overrides", async () => {
  version.status = "qualified";
  const alternate = { ...model, catalogId: "alternate", displayName: "Alternate model" };
  const posts: unknown[] = [];
  const view = mount((path, method, body) => {
    if (path === api + "/models") return {
      defaultManifest: [{ catalogId: model.catalogId }], models: [alternate, preferred, model],
    };
    if (path === "/api/agent-profiles") return agents.map((agent, index) => ({
      ...agent, modelPreference: index === 3 ? { catalogId: preferred.catalogId } : index === 1 ? { catalogId: "offline" } : "default",
    }));
    if (method === "POST") { posts.push(body); return { gameId: "played", status: "running" }; }
  });
  await chooseCast(view, [3, 1, 2]);
  const match = within(view.getByRole("region", { name: "Cast and models" }));
  const models = () => match.getAllByRole<HTMLInputElement>("combobox").filter(input => input.tagName === "INPUT" && input.getAttribute("id") !== match.getByLabelText("Fallback model (optional)").getAttribute("id")).map(input => input.value);
  expect(models()).toEqual([model.displayName, preferred.displayName, model.displayName, model.displayName]);
  expect(match.getByText(/Seat 2 · Preference unavailable/)).toBeTruthy();
  const usePreferences = match.getByRole("checkbox", { name: /Use agent preferences/ });
  fireEvent.click(usePreferences);
  expect(models()).toEqual(Array(4).fill(model.displayName));
  fireEvent.click(usePreferences);
  const firstSeat = match.getByLabelText(/Seat 1 ·/);
  searchModel(firstSeat, "default");
  expect(firstSeat).toHaveProperty("value", "Match default · " + model.displayName);
  fireEvent.focus(firstSeat);
  expect(await view.findByRole("option", { selected: true, name: /Match default/ })).toBeTruthy();
  fireEvent.keyDown(firstSeat, { key: "Escape" });
  searchModel(match.getByLabelText(/Seat 3 ·/), "preferred");
  searchModel(match.getByLabelText("Default model"), "alternate");
  expect(models()).toEqual([alternate.displayName, "Match default · " + alternate.displayName, alternate.displayName, preferred.displayName]);
  fireEvent.click(match.getByRole("button", { name: "Reset model for seat 1" }));
  expect(firstSeat).toHaveProperty("value", preferred.displayName);
  fireEvent.click(match.getByText("Edit cast"));
  const dialog = within(view.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Remove Agent 2 from seat 3" }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "Agent 4" }));
  fireEvent.click(dialog.getByText("Apply cast"));
  expect(models()).toEqual([alternate.displayName, preferred.displayName, alternate.displayName, alternate.displayName]);
  fireEvent.click(match.getByText("Start match"));
  await match.findByText("Set up another match");
  expect(posts[0]).toHaveProperty("seats", [
    { agentProfileId: "agent-3", model: preferred.catalogId },
    { agentProfileId: "agent-1", model: alternate.catalogId },
    { agentProfileId: "agent-4", model: alternate.catalogId },
  ]);
});

test("without an eligible House default the operator can resolve every open model choice once", async () => {
  version.status = "qualified";
  const posts: unknown[] = [];
  const view = mount((path, method, body) => {
    if (path === api + "/models") return {
      defaultManifest: [{ catalogId: "offline" }], models: [preferred, model],
    };
    if (method === "POST") { posts.push(body); return { gameId: "played", status: "running" }; }
  });
  await chooseCast(view);
  const match = within(view.getByRole("region", { name: "Cast and models" }));
  fireEvent.click(match.getByText("Start match"));
  expect((await match.findByRole("alert")).textContent).toContain("Choose a default model");
  expect(posts).toHaveLength(0);
  searchModel(match.getByLabelText("Default model"), "fixture");
  fireEvent.click(match.getByText("Start match"));
  await match.findByText("Set up another match");
  expect(posts[0]).toHaveProperty("seats", [1, 2, 3].map(i => ({ agentProfileId: agents[i]!.id, model: model.catalogId })));
});

test("a rejected create refreshes the editable cast and access denial hides cached profiles", async () => {
  version.status = "qualified";
  let stale = false, denied = false;
  const view = mount(path => {
    if (path === api + "/matches") {
      stale = true;
      return Response.json({ error: "Agent archived" }, { status: 400 });
    }
    if (path === "/api/agent-profiles" && stale) {
      if (denied) return Response.json({ error: "Forbidden" }, { status: 403 });
      return agents.filter(agent => agent.id !== "agent-1");
    }
  });
  await chooseCast(view);
  fireEvent.click(view.getByText("Start match"));
  await view.findByText("Agent unavailable. Edit cast to replace.");
  fireEvent.click(view.getByText("Edit cast"));
  const dialog = within(view.getByRole("dialog"));
  expect(dialog.queryByRole("checkbox", { name: "Agent 1" })).toBeNull();
  expect(dialog.getByRole("checkbox", { name: "Agent 2" })).toHaveProperty("checked", true);
  fireEvent.click(dialog.getByRole("checkbox", { name: "Agent 4" }));
  fireEvent.click(dialog.getByText("Apply cast"));
  expect(view.getByText("Agent 4")).toBeTruthy();
  denied = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ["admin", "fixture", "puzzler-cast-options"] }); });
  await view.findByText(/Puzzler access changed/);
  expect(view.queryByRole("region", { name: "Cast and models" })).toBeNull();
  expect(view.queryByText("Agent 2")).toBeNull();
});

test("lost create and run responses retry the same paid match and a confirmed new start uses a fresh identity", async () => {
  version.status = "qualified";
  const ids: string[] = [], runs: string[] = [], requests: unknown[] = [];
  const view = mount((path, method, body) => {
    if (path === api + "/library" && ids.length === 1) throw new Error("Library unavailable");
    if (method !== "POST") return;
    if (path === api + "/matches") {
      const request = body as { requestId: string; qualification: boolean };
      expect(request).not.toHaveProperty("maxProviderCostUsd");
      if (request.qualification) throw new Error("Ordinary matches must use the released version");
      ids.push(request.requestId);
      requests.push(body);
      if (ids.length === 1) throw new Error("Create response lost");
      return { gameId: request.requestId };
    }
    if (path.endsWith("/run")) {
      runs.push(path);
      if (runs.length === 1) throw new Error("Run response lost");
      return { status: "running" };
    }
  });
  await chooseCast(view);
  const match = within(await view.findByRole("region", { name: "Cast and models" }));
  expect(match.getByText(/No spending limit is set.*360 minutes/)).toBeTruthy();
  fireEvent.click(match.getByText("Start match"));
  expect((await match.findByRole("alert")).textContent).toContain("Create response lost");
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["admin", "fixture", "puzzler-library"] });
    client.setQueryData(["admin", "fixture", "puzzler-models"], {
      defaultManifest: [{ catalogId: preferred.catalogId }], models: [model, preferred],
    });
  });
  await view.findByText(/Library unavailable/);
  expect(match.getByLabelText("Default model")).toHaveProperty("value", model.displayName);
  fireEvent.click(match.getByText("Start match"));
  await waitFor(() => expect(match.getByRole("alert").textContent).toContain("Run response lost"));
  fireEvent.click(match.getByText("Retry this match"));
  await waitFor(() => expect(runs).toHaveLength(2));
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(requests[1]).toEqual(requests[0]);
  expect(new Set(runs).size).toBe(1);
  expect(match.queryByText("Start match")).toBeNull();
  fireEvent.click(await match.findByText("Set up another match"));
  expect(match.getByLabelText("Default model")).toHaveProperty("value", preferred.displayName);
  fireEvent.click(match.getByText("Start match"));
  await match.findByText("Set up another match");
  expect(ids).toHaveLength(3);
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

test("large plugin ZIPs upload directly with matching metadata and no House credentials", async () => {
  const file = new File([new Uint8Array(4 * 1024 * 1024 + 1)], "large.zip", {type: "application/zip"});
  const signed = "https://storage.example/fixture?temporary=private";
  const paths: string[] = [], metadata: unknown[] = [];
  const headers = {"Content-Type": "application/zip", "x-amz-checksum-sha256": "fixture"};
  const job = {id: "import", stage: "queued", kind: "install", sourceDigest: "source", gameId: null, versionDigest: null, error: null} as const;
  let put: RequestInit | undefined;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, options?: RequestInit) => {
    const path = String(input);
    paths.push(path);
    if (path === signed) {
      put = options;
      return new Response(null);
    }
    metadata.push(JSON.parse(String(options?.body)));
    return path === api + "/packages/upload" ? Response.json({uploadUrl: signed, headers}) : Response.json(job);
  }, {preconnect: originalFetch.preconnect}) as typeof fetch;
  expect(await importPuzzlerPackage(file)).toEqual(job);
  expect(paths).toEqual([api + "/packages/upload", signed, api + "/packages/import-staged"]);
  expect(metadata).toEqual(Array(2).fill({byteLength: file.size, sha256: new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex")}));
  expect(put?.headers).toEqual(headers);
  expect(put?.body).toBe(file);
  expect(put).toMatchObject({method: "PUT", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer"});
});

test("an oversized, interrupted or failed upload never installs a partial file or exposes a signed URL", async () => {
  const large = new File([new Uint8Array(8 * 1024 * 1024)], "large.zip");
  const oversized = new File([new Uint8Array(1)], "oversized.zip");
  Object.defineProperty(oversized, "size", { value: 32 * 1024 * 1024 + 1 });
  const signed = "https://storage.example/fixture?temporary=private";
  const controller = new AbortController();
  let attempted = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const path = String(input);
    attempted++;
    if (path === api + "/packages/upload") return Response.json({uploadUrl: signed, headers: {}});
    if (path !== signed) throw new Error("Unexpected installation attempt");
    if (attempted === 2) throw new Error(signed);
    if (attempted === 4) return new Response(signed, {status: 403});
    controller.abort();
    return new Response(null);
  }, {preconnect: originalFetch.preconnect}) as typeof fetch;
  await expect(importPuzzlerPackage(oversized)).rejects.toThrow("Choose a plugin ZIP up to 32 MiB.");
  expect(attempted).toBe(0);
  await expect(importPuzzlerPackage(large)).rejects.toThrow(/^Plugin upload interrupted\. Select the ZIP again to retry\.$/);
  await expect(importPuzzlerPackage(large)).rejects.toThrow(/^Plugin upload failed\. Select the ZIP again to retry\.$/);
  await expect(importPuzzlerPackage(large, controller.signal)).rejects.toThrow();
  expect(attempted).toBe(6);
});

test("export plugin ZIP supports presigned object-storage download URLs without buffering through the API", async () => {
  const signedUrl = "https://storage.example/private/night-ferry.puzzler.zip?X-Amz-Signature=fixture";
  const clicked: { href: string; download: string; rel: string; referrerPolicy: string }[] = [];
  const origCreateElement = document.createElement.bind(document);
  const spyCreate = ((tag: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tag, options);
    if (tag.toLowerCase() === "a") {
      (el as HTMLAnchorElement).click = () => {
        clicked.push({
          href: (el as HTMLAnchorElement).href,
          download: (el as HTMLAnchorElement).download,
          rel: (el as HTMLAnchorElement).rel,
          referrerPolicy: (el as HTMLAnchorElement).referrerPolicy,
        });
      };
    }
    return el;
  }) as typeof document.createElement;
  document.createElement = spyCreate;
  try {
    const view = mount((path) => {
      if (path === versionPath + "/export") {
        return Response.json({
          downloadUrl: signedUrl,
          filename: "night-ferry.puzzler.zip",
          byteLength: 18 * 1024 * 1024,
          expiresInSeconds: 120,
        });
      }
    });
    fireEvent.click(await view.findByRole("button", { name: "Export plugin ZIP" }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0]).toEqual({
      href: signedUrl,
      download: "night-ferry.puzzler.zip",
      rel: "noopener noreferrer",
      referrerPolicy: "no-referrer",
    });
  } finally {
    document.createElement = origCreateElement;
  }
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

const buildPath = api + "/builds";
const build = {
  id: "new", createdAt: "2026-12-11T12:30:00Z", stage: "designing", brief: "Trade secret votes across a shifting map.",
  seatCount: 4, outcome: { kind: "ranking" }, backgroundId: "influence/rooms-v1/lobby",
  attempt: 0, maxBuildAttempts: 2, estimatedCostUsd: 0, unpricedAttempts: 0,
};
const builds = { available: true, model: "builder-model" };

test("new games can use released examples while the rules remain independent", async () => {
  const requests: unknown[] = [];
  version.status = "qualified";
  const view = mount((path, method, body) => {
    if (path === api + "/library") return { versions: [version, {...version, digest: "draft", title: "Draft", status: "candidate"}] };
    if (path === buildPath && method === "POST") { requests.push(body); return build; }
    if (path === buildPath + "/new") return build;
  });
  fireEvent.click(await view.findByText("Create game"));
  change(await view.findByLabelText("Game prompt"), build.brief);
  const example = await view.findByRole("combobox", { name: "Reference game (optional)" });
  fireEvent.mouseDown(example);
  fireEvent.click(example);
  const menu = await view.findByRole("listbox", { name: "Reference game (optional)" });
  const opts = within(menu).getAllByRole("option");
  expect(opts).toHaveLength(2);
  expect(opts.map(o => o.textContent)).toEqual([
    expect.stringContaining("No reference"),
    expect.stringContaining("Night Ferry v1"),
  ]);
  fireEvent.click(opts[1]!);
  fireEvent.click(view.getByText("Build game"));
  await view.findAllByText("Designing rules");
  expect(requests[0]).toMatchObject({ brief: build.brief, referenceVersionDigest: "night" });
  expect(requests[0]).not.toHaveProperty("baseVersionDigest");
});

test("inspect changes and resume a failed build from an earlier submission exactly once", async () => {
  const requests: unknown[] = [];
  const failed = {...build, sessionTitle: "Map Trade Draft", stage: "needs_revision", attempt: 2};
  const path = buildPath + "/new/checkpoints";
  const edited = {...build, id: "repair", sessionTitle: "Map Trade Draft", stage: "authoring", resume: {buildId: failed.id, attempt: 1, feedback: "Check tied scores."}};
  const view = mount((url, method, body) => {
    if (url === buildPath) return {...builds, builds: requests.length > 1 ? [edited, failed] : [failed]};
    if (url === buildPath + "/repair") return edited;
    if (url === path) return {checkpoints: [
      {key: "1", attempt: 1, kind: "submission", createdAt: build.createdAt, files: ["main.ts", "removed.ts"], changes: {added: ["main.ts", "removed.ts"], changed: [], removed: []}},
      {key: "2", attempt: 2, kind: "submission", createdAt: build.createdAt, files: ["main.ts"], changes: {added: [], changed: ["main.ts"], removed: ["removed.ts"]}},
    ]};
    if (url === path + "/1") return {files: [{path: "main.ts", content: "before\n"}, {path: "removed.ts", content: "removed\n"}]};
    if (url === path + "/2") return {files: [{path: "main.ts", content: "after\n"}]};
    if (method === "POST") {
      requests.push({url, body});
      if (requests.length === 1) throw new Error("Interrupted");
      return edited;
    }
  });
  await pickHouseOption(view, await view.findByRole("combobox", { name: "Build sessions" }), "Map Trade Draft");
  fireEvent.click(await view.findByText("Inspect saved checkpoints & WIP snapshots"));
  expect((await view.findByLabelText("Submission source")).textContent).toBe("− before\n+ after\n");
  await pickHouseOption(view, view.getByRole("combobox", { name: "Source file" }), "removed.ts");
  expect(view.getByLabelText("Submission source").textContent).toBe("− removed\n");
  await pickHouseOption(view, view.getByRole("combobox", { name: "Saved checkpoint" }), "Submission 1");
  await waitFor(() => expect(view.getByLabelText("Submission source").textContent).toBe("before\n"));
  expect(requests).toHaveLength(0);
  change(view.getByLabelText("Repair instructions (optional)"), "Check tied scores.");
  change(view.getByLabelText("Build budget · USD"), "1.50");
  await pickHouseOption(view, view.getByRole("combobox", { name: "Max submissions" }), "3 submissions");
  fireEvent.click(view.getByText("Fork fresh build from Submission 1"));
  fireEvent.click(await view.findByText("Retry same request"));
  await view.findAllByText("Codex authoring");
  fireEvent.click(view.getByText("Resumed from submission 1"));
  expect(view.getByText("Check tied scores.")).toBeTruthy();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual({url: path + "/1/resume", body: {
    requestId: expect.any(String), maxBuildAttempts: 3, maxWorkspaceMinutes: 45, maxBuildCostUsd: 1.5, feedback: "Check tied scores.",
  }});
  expect(requests[1]).toEqual(requests[0]);
});

test("prompt to reviewed candidate keeps building separate from paid play", async () => {
  const requests: unknown[] = [];
  const reads: string[] = [];
  const ready = { ...build, title: "Secret Votes", sessionTitle: "Secret Votes Session", stage: "review_ready", rules: ["Each voter has one ballot."], attempt: 1,
    estimatedCostUsd: 0.034, unpricedAttempts: 1, versionDigest: "votes" };
  let candidate = false;
  const view = mount((path, method, body) => {
    if (method === "POST") requests.push({ path, body });
    if (method === "GET" && path.startsWith(buildPath) && !path.endsWith("/activity")) reads.push(path);
    if (path === api + "/library") return { versions: candidate ? [
      { ...version, status: "qualified" },
      { ...version, checked: true, checkedOutcome: ready.outcome, digest: "votes", title: ready.title, playerCount: 4 },
    ] : [] };
    if (path === buildPath && method === "POST") { candidate = true; return build; }
    if (path === buildPath + "/new") return ready;
    if (path === buildPath) return { ...builds, builds: candidate ? [ready] : [] };
    if (path === api + "/versions/votes/recordings") return { matches: [] };
  });
  fireEvent.click(await view.findByText("Create game"));
  const form = within(await view.findByRole("form", { name: "Game builder" }));
  expect(form.getByText("builder-model")).toBeTruthy();
  expect(form.getByText(/No token budget is set/)).toBeTruthy();
  expect(form.getByText(/The sandbox fee is separate/)).toBeTruthy();
  expect(form.getByText(/live-extendable workspace window/)).toBeTruthy();
  await pickHouseOption(view, form.getByRole("combobox", { name: "Max submissions" }), "1 submission");
  await pickHouseOption(view, form.getByRole("combobox", { name: "Max submissions" }), "2 submissions");
  change(form.getByLabelText("Game prompt"), build.brief);
  change(form.getByLabelText("Build budget · USD"), "-1");
  fireEvent.click(form.getByText("Build game"));
  expect((await view.findByRole("alert")).textContent).toContain("positive build budget");
  expect(requests).toHaveLength(0);
  change(form.getByLabelText("Build budget · USD"), "");
  fireEvent.click(form.getByText("Build game"));
  await view.findAllByText("Ready for review");
  expect(reads).toEqual([buildPath, buildPath + "/new"]);
  expect(view.getByText("Each voter has one ballot.")).toBeTruthy();
  expect(view.getByText(/1 unpriced call/)).toBeTruthy();
  expect(view.getAllByText(/Submissions 1\/2/).length).toBeGreaterThan(0);
  await view.findByText(/Independent checks passed/);
  expect(requests).toEqual([{ path: buildPath, body: {
    requestId: expect.any(String), brief: build.brief, seatCount: 4, backgroundId: build.backgroundId,
    outcome: { kind: "ranking" }, maxBuildAttempts: 2, maxWorkspaceMinutes: 45,
    reasoning: { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" },
  } }]);
  fireEvent.click(await view.findByText("Set up playtest"));
  await view.findByText("Playtest Secret Votes v1");
  expect(await view.findByRole("button", { name: "Choose agents" })).toBeTruthy();
  expect(view.getByText("4 agents")).toBeTruthy();
  expect(view.getByText("Start playtest")).toBeTruthy();
  expect(requests).toHaveLength(1);
});

test("revision loads the selected source on demand and submits only feedback, settings and its base", async () => {
  version.checked = true;
  version.checkedOutcome = { kind: "selection", direction: "bottom", count: 2 };
  const posts: unknown[] = [];
  let reads = 0;
  const view = mount((path, method, body) => {
    if (path === versionPath + "/brief") {
      reads++;
      return { brief: "The original brief", rules: ["Only the captain votes."], seatCount: 3,
        outcome: version.checkedOutcome, backgroundId: "influence/rooms-v1/mingle-1" };
    }
    if (method === "POST") {
      posts.push({path, body});
      return build;
    }
    if (path === buildPath) return { ...builds, builds: posts.length ? [build] : [] };
    if (path === buildPath + "/new") return build;
  });
  const revise = await view.findByText("Revise rules · Night Ferry v1");
  expect(reads).toBe(0);
  fireEvent.click(revise);
  const form = within(await view.findByRole("form", {name: "Game builder"}));
  expect(reads).toBe(1);
  expect(form.getByText("Only the captain votes.")).toBeTruthy();
  expect(form.getByRole("combobox", { name: "Players" }).textContent).toContain("3 players");
  expect(form.getByRole("combobox", { name: "Build outcome" }).textContent).toContain("Bottom players");
  const feedback = "Allow every passenger one vote.";
  change(form.getByLabelText("What should change?"), feedback);
  await pickHouseOption(view, form.getByRole("combobox", { name: "Players" }), "12 players");
  await pickHouseOption(view, form.getByRole("combobox", { name: "House room" }), /Village Hall/i);
  await pickHouseOption(view, form.getByRole("combobox", { name: "Build outcome" }), "Top players");
  await pickHouseOption(view, form.getByRole("combobox", { name: "Build selection count" }), /^4$/);
  await pickHouseOption(view, form.getByRole("combobox", { name: "Max submissions" }), "3 submissions");
  change(form.getByLabelText("Build budget · USD"), ".50");
  expect(form.getByText(/The token budget is a soft limit/)).toBeTruthy();
  fireEvent.click(form.getByText("Build new version"));
  await view.findAllByText("Designing rules");
  expect(posts).toEqual([{path: buildPath, body: {
    requestId: expect.any(String), brief: feedback, seatCount: 12, outcome: {kind: "selection", direction: "top", count: 4},
    maxBuildAttempts: 3, maxWorkspaceMinutes: 45, maxBuildCostUsd: 0.5, backgroundId: "werewolf/rooms-v1/village-hall", baseVersionDigest: version.digest,
    reasoning: { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" },
  }}]);
});

test("builder separates Codex edits and submissions from independent rules checks", async () => {
  const jobs = [
    { ...build, id: "tests", sessionTitle: "Tests Session", stage: "specifying_tests" },
    { ...build, id: "writing", sessionTitle: "Writing Session", stage: "authoring" },
    { ...build, id: "checking", sessionTitle: "Checking Session", stage: "checking", attempt: 1 },
    { ...build, id: "repair", sessionTitle: "Repair Session", stage: "authoring", attempt: 1, estimatedCostUsd: 0.51, maxBuildCostUsd: 0.5 },
  ];
  const view = mount(path => path === buildPath ? { ...builds, builds: jobs } : undefined);
  const history = await view.findByRole("combobox", { name: "Build sessions" });
  expect((await view.findAllByText("Writing checks")).length).toBeGreaterThan(0);
  await pickHouseOption(view, history, "Writing Session");
  expect(view.getAllByText("Codex authoring").length).toBeGreaterThan(0);
  expect(view.getAllByText(/Submissions 0\/2/).length).toBeGreaterThan(0);
  await pickHouseOption(view, history, "Checking Session");
  expect(view.getAllByText("Running checks").length).toBeGreaterThan(0);
  expect(view.getAllByText(/Submissions 1\/2/).length).toBeGreaterThan(0);
  await pickHouseOption(view, history, "Repair Session");
  const costs = view.getByText(/\$0\.51 spent/).textContent;
  expect(costs).toContain("$0.51 spent");
  expect(costs).toContain("$0.50 soft limit");
  expect(costs).toContain("Sandbox fee excluded");
});

test("a lost build response retries the original request while editing a failed build creates fresh paid work", async () => {
  const requests: { requestId: string; brief: string }[] = [];
  const failed = { ...build, stage: "needs_revision", diagnostic: "Two rules disagree." };
  const view = mount((path, method, body) => {
    if (path === buildPath && method === "POST") {
      requests.push(body as typeof requests[number]);
      if (requests.length === 1) throw new Error("Offline");
      return requests.length === 2 ? failed : { ...build, id: "next" };
    }
    if (path === buildPath) return { ...builds, builds: requests.length === 2 ? [failed] : requests.length > 2 ? [{ ...build, id: "next" }, failed] : [] };
    if (path === buildPath + "/next") return { ...build, id: "next" };
  });
  fireEvent.click(await view.findByText("Create game"));
  change(await view.findByLabelText("Game prompt"), build.brief);
  fireEvent.click(view.getByText("Build game"));
  fireEvent.click(await view.findByText("Retry same request"));
  await view.findByText("Two rules disagree.");
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  fireEvent.click(view.getByText("Edit and retry"));
  const prompt = await view.findByLabelText("Game prompt") as HTMLTextAreaElement;
  expect(prompt.value).toBe(build.brief);
  change(prompt, "Give every player two votes.");
  fireEvent.click(view.getByText("Build game"));
  await view.findAllByText("Designing rules");
  expect(requests[2]?.requestId).not.toBe(requests[0]?.requestId);
  expect(requests[2]?.brief).toBe("Give every player two votes.");
});

test("My builds can retry a failed design unchanged with a fresh request each time", async () => {
  version.status = "qualified";
  const settings = {
    brief: "Run 12 blind auctions.\nLet everyone speak between bidding beats.",
    seatCount: 6, outcome: { kind: "selection", direction: "top", count: 2 },
    backgroundId: "werewolf/rooms-v1/village-hall", referenceVersionDigest: version.digest,
    maxBuildAttempts: 1, maxBuildCostUsd: 1.5, maxWorkspaceMinutes: 45,
    reasoning: { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" },
  };
  const failed = { ...build, ...settings, sessionTitle: "Blind Auction Draft", stage: "needs_revision", diagnostic: "Inconsistent point totals." };
  const requests: { requestId: string }[] = [];
  const view = mount((path, method, body) => {
    if (path !== buildPath) return;
    if (method === "GET") return { ...builds, builds: [failed] };
    requests.push(body as { requestId: string });
    return { ...failed, id: "retry-" + requests.length, sessionTitle: "Retry Session " + requests.length };
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await pickHouseOption(view, await view.findByRole("combobox", { name: "Build sessions" }), "Blind Auction Draft");
    fireEvent.click(await view.findByText("Edit and retry"));
    const form = within(await view.findByRole("form", {name: "Game builder"}));
    expect((form.getByLabelText("Game prompt") as HTMLTextAreaElement).value).toBe(settings.brief);
    fireEvent.click(form.getByText("Build game"));
    await waitFor(() => expect(view.getByRole("combobox", { name: "Build sessions" }).textContent).toContain("Retry Session " + attempt));
  }
  const expected = { ...settings, requestId: expect.any(String) };
  expect(requests).toEqual([expected, expected]);
  expect(requests[0]!.requestId).not.toBe(requests[1]!.requestId);
});

test("reload finds active work, allows cancellation and leaves imports available without the builder", async () => {
  const posts: string[] = [];
  const view = mount((path, method) => {
    if (method === "POST") { posts.push(path); return { ...build, stage: "cancelled" }; }
    if (path === buildPath) return { ...builds, available: false, builds: [posts.length ? { ...build, stage: "cancelled" } : build] };
  });
  fireEvent.click(await view.findByText("Cancel build"));
  await view.findAllByText("Cancelled");
  expect(posts).toEqual([buildPath + "/new/cancel"]);
  expect(view.queryByText("Create game")).toBeNull();
  expect(view.queryByText("Edit and retry")).toBeNull();
  expect(view.getByText("Import plugin ZIP")).toBeTruthy();
});

test("a reviewed revision compares previous rules and test coverage without submitting work", async () => {
  const ready = { ...build, title: "Night Ferry", sessionTitle: "Night Ferry Revision", stage: "review_ready", versionDigest: "night2", baseVersionDigest: version.digest,
    rules: ["Passengers vote.", "Cargo breaks ties."],
    checks: [{id: "ballot", rules: ["Each passenger has one vote."], steps: ["initialize", "propose", "result"]}],
    changes: { rules: [
      {before: "The captain votes.", after: "Passengers vote."}, {before: "Draw a captain."}, {after: "Cargo breaks ties."},
    ], checks: { added: ["tie-by-cargo"], changed: ["ballot"], removed: ["captain-draw"] } } };
  const posts: string[] = [];
  const view = mount((path, method) => {
    if (method === "POST") posts.push(path);
    if (path === buildPath) return { ...builds, builds: [ready] };
    if (path === api + "/library") return {versions: [version, {...version, version: 2, digest: "night2", checked: true, checkedOutcome: ready.outcome}]};
  });
  await pickHouseOption(view, await view.findByRole("combobox", { name: "Build sessions" }), "Night Ferry Revision");
  const summary = await view.findByText("Compare with original · 3 rules · 3 tests");
  fireEvent.click(summary);
  expect(view.getByText("Night Ferry v2")).toBeTruthy();
  expect(view.getByText("Before").parentElement?.textContent).toContain("The captain votes.");
  expect(view.getByText("After").parentElement?.textContent).toContain("Passengers vote.");
  expect(view.getByText("Removed rule").parentElement?.textContent).toContain("Draw a captain.");
  expect(view.getByText("New rule").parentElement?.textContent).toContain("Cargo breaks ties.");
  expect(view.getByText("Tests added").parentElement?.textContent).toContain("tie-by-cargo");
  expect(view.getByText("Tests changed").parentElement?.textContent).toContain("ballot");
  expect(view.getByText("Tests removed").parentElement?.textContent).toContain("captain-draw");
  fireEvent.click(view.getByText("Independent checks · 1"));
  expect(view.getByText("Each passenger has one vote.")).toBeTruthy();
  expect(view.getByText("initialize → propose → result")).toBeTruthy();
  expect(posts).toEqual([]);
});

test("a failed imported candidate remains editable and an old ready build cannot bypass its missing check", async () => {
  const posts: unknown[] = [];
  const failed = { id: "failed", kind: "qualify", versionDigest: "night", stage: "failed", error: "A tie has no winner." };
  const ready = { ...build, stage: "review_ready", title: version.title, sessionTitle: "Night Ferry Build", versionDigest: version.digest };
  const view = mount((path, method, body) => {
    if (path === api + "/library") return { versions: [{ ...version, digest: "released", status: "qualified", version: 2 }, version] };
    if (path === api + "/versions/released/recordings") return { matches: [] };
    if (path === api + "/package-jobs") return {jobs: [failed]};
    if (path === buildPath && method === "POST") {
      posts.push(body);
      return { ...build, id: "fix", stage: "needs_revision" };
    }
    if (path === buildPath) return { ...builds, builds: [ready] };
    if (path === versionPath + "/brief") return { ...build, rules: ["Most cargo wins."] };
  });
  await view.findByText("Play Night Ferry v2");
  await pickHouseOption(view, await view.findByRole("combobox", { name: "Build sessions" }), "Night Ferry Build");
  fireEvent.click(await view.findByText("Review rule checks"));
  await view.findByText("Check rules");
  expect(view.queryByText("Set up playtest")).toBeNull();
  expect(view.queryByText("Start playtest")).toBeNull();
  expect(view.queryByRole("button", { name: "Choose agents" })).toBeNull();
  expect(view.getByText(/A tie has no winner/)).toBeTruthy();
  fireEvent.click(view.getByText("Revise rules · Night Ferry v1"));
  change(await view.findByLabelText("What should change?"), "Use coins to break a tie.");
  fireEvent.click(view.getByText("Build new version"));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({ baseVersionDigest: "night", brief: "Use coins to break a tie." });
});

test("reloading clears an unreadable tracked build and exposes the rest of the library", async () => {
  let reads = 0, polls = 0;
  const view = mount((path, method) => {
    if (path === buildPath && method === "POST") return build;
    if (path === buildPath + "/new") {
      polls++;
      throw new Error("Build inputs unavailable");
    }
    if (path === buildPath) {
      reads++;
      return { ...builds, builds: [], unreadable: reads > 1 ? 1 : 0 };
    }
  });
  fireEvent.click(await view.findByText("Create game"));
  change(await view.findByLabelText("Game prompt"), build.brief);
  fireEvent.click(view.getByText("Build game"));
  fireEvent.click(await view.findByText("Reload builds"));
  await view.findByText("One failed build could not load its saved inputs.");
  expect(view.getByText("Create game")).toBeTruthy();
  expect(view.getByText("Check rules")).toBeTruthy();
  expect(polls).toBe(1);
  expect(reads).toBe(2);
});

test("recorded matches expose saved diagnostics for interrupted runs", async () => {
  const view = mount((path) => {
    if (path === versionPath + "/recordings") {
      return {
        matches: [{
          gameId: "broken-match",
          name: "puzzler-broken-match",
          status: "interrupted",
          head: 0,
          failure: "Execution interrupted. Accepted play and the unfinished opportunity are retained; review the saved diagnostics before resuming.",
          failureCount: 1,
          createdAt: "2026-12-13T00:00:00.000Z",
          canRelease: false,
        }],
      };
    }
    if (path === api + "/matches/broken-match/diagnostics") {
      return {
        gameId: "broken-match",
        slug: "puzzler-broken-match",
        versionDigest: "night",
        status: "interrupted",
        gameStatus: "suspended",
        head: 0,
        failure: "Execution interrupted. Accepted play and the unfinished opportunity are retained; review the saved diagnostics before resuming.",
        purpose: "qualification",
        createdAt: "2026-12-13T00:00:00.000Z",
        startedAt: "2026-12-13T00:00:01.000Z",
        endedAt: null,
        executionDeadlineMs: 1_800_000_000_000,
        maxProviderCostUsd: 1.5,
        admissionError: null,
        seats: [{ id: "p1", name: "Agent 1", model: "fixture-model", providerProfileId: "openai" }],
        cost: { actualCostUsd: 0, estimatedCostUsd: 0, callCount: 0, failedCallCount: 0, unpricedCallCount: 0 },
        failures: [{
          id: "fail-1",
          createdAt: "2026-12-13T00:00:02.000Z",
          ownerEpoch: "epoch-12345678",
          sourceHead: 0,
          reason: "failure",
          context: { stage: "initialize" },
          error: {
            name: "SandboxPackageError",
            message: "Competition package failed its runtime contract",
            privateDiagnostics: { operation: "initialize", guestErrorMessage: "TypeError: missing deck" },
          },
          evidenceUnavailable: false,
        }],
        runOwners: [{
          ownerEpoch: "epoch-12345678",
          status: "closed",
          processId: "worker-1",
          acquiredAt: "2026-12-13T00:00:01.000Z",
          heartbeatAt: "2026-12-13T00:00:01.000Z",
          expiresAt: null,
          closedAt: "2026-12-13T00:00:02.000Z",
          lastPersistedEventSequence: 0,
          failureReason: "Puzzler execution interrupted; accepted state retained",
        }],
        providerAttempts: [],
        turns: [],
      };
    }
  });
  const button = await view.findByRole("button", { name: "View diagnostics (1)" });
  fireEvent.click(button);
  const panel = await view.findByRole("region", { name: "Match diagnostics" });
  expect(within(panel).getByText(/SandboxPackageError: Competition package failed its runtime contract/)).toBeTruthy();
  expect(within(panel).getByText(/stage: initialize/)).toBeTruthy();
  expect(within(panel).getByText(/TypeError: missing deck/)).toBeTruthy();
  expect(within(panel).getByText(/worker-1/)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Hide diagnostics" }));
  expect(view.queryByRole("region", { name: "Match diagnostics" })).toBeNull();
});

test("multi-model builder selects OpenAI 6+ roles via ModelCombobox, displays per-phase cost breakdown, and regenerates rooms", async () => {
  const eligibleModels = [
    { catalogId: "openai:gpt-6.1-terra", modelId: "gpt-6.1-terra", displayName: "OpenAI gpt-6.1-terra", providerProfileId: "openai", supportsImageInput: true, rateCard: { version: "1", catalogId: "openai:gpt-6.1-terra", serviceTier: "default", source: "test", rates: { inputPer1M: 1, outputPer1M: 4 } } },
    { catalogId: "openai:gpt-6.2-sol", modelId: "gpt-6.2-sol", displayName: "OpenAI gpt-6.2-sol", providerProfileId: "openai", supportsImageInput: true, rateCard: { version: "1", catalogId: "openai:gpt-6.2-sol", serviceTier: "default", source: "test", rates: { inputPer1M: 2, outputPer1M: 6 } } },
    { catalogId: "openai:gpt-6.3-astra", modelId: "gpt-6.3-astra", displayName: "OpenAI gpt-6.3-astra", providerProfileId: "openai", supportsImageInput: true, rateCard: { version: "1", catalogId: "openai:gpt-6.3-astra", serviceTier: "default", source: "test", rates: { inputPer1M: 3, outputPer1M: 9 } } },
  ];
  const defaultModels = {
    planning: "openai:gpt-6.1-terra",
    engine: "openai:gpt-6.1-terra",
    rendering: "openai:gpt-6.3-astra",
    validator: "openai:gpt-6.2-sol",
  };
  const posts: { path: string; body: unknown }[] = [];
  const completedBuild = {
    ...build,
    id: "multi-1",
    title: "Council Chamber",
    stage: "review_ready",
    versionDigest: "council-v1",
    attempt: 1,
    estimatedCostUsd: 0.425,
    models: { ...defaultModels, rendering: "openai:gpt-6.2-sol" },
    rooms: [
      { id: "main_arena", label: "Main Arena", purpose: "main board", sha256: "sha256:aaa", mimeType: "image/png", width: 1536, height: 864, provenance: { kind: "generated", jobId: "j1", requestDigest: "sha256:r1" } },
      { id: "side_lounge", label: "Side Lounge", purpose: "group chat", sha256: "sha256:bbb", mimeType: "image/png", width: 1536, height: 864, provenance: { kind: "generated", jobId: "j2", requestDigest: "sha256:r2" } },
    ],
    costBreakdown: [
      { phase: "planning", model: "openai:gpt-6.1-terra", calls: 1, promptTokens: 1200, cachedTokens: 0, completionTokens: 400, reasoningTokens: 100, estimatedCostUsd: 0.02, reportedSpendUsd: 0.02, unpricedCalls: 0 },
      { phase: "audit", model: "openai:gpt-6.1-terra", calls: 1, promptTokens: 1400, cachedTokens: 200, completionTokens: 350, reasoningTokens: 50, estimatedCostUsd: 0.015, reportedSpendUsd: 0.015, unpricedCalls: 0 },
      { phase: "room_backgrounds", model: "gpt-image-2.6-sunburst", calls: 2, promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, estimatedCostUsd: 0.12, reportedSpendUsd: 0.12, unpricedCalls: 0 },
      { phase: "engine", model: "openai:gpt-6.1-terra", calls: 1, promptTokens: 4000, cachedTokens: 500, completionTokens: 1500, reasoningTokens: 300, estimatedCostUsd: 0.08, reportedSpendUsd: 0.08, unpricedCalls: 0 },
      { phase: "engine_critic", model: "openai:gpt-6.2-sol", calls: 1, promptTokens: 2000, cachedTokens: 0, completionTokens: 200, reasoningTokens: 40, estimatedCostUsd: 0.02, reportedSpendUsd: null, unpricedCalls: 0 },
      { phase: "rendering", model: "openai:gpt-6.3-astra", calls: 1, promptTokens: 3000, cachedTokens: 400, completionTokens: 1200, reasoningTokens: 200, estimatedCostUsd: 0.09, reportedSpendUsd: 0.09, unpricedCalls: 0 },
      { phase: "visual_critic", model: "openai:gpt-6.2-sol", calls: 1, promptTokens: 2500, cachedTokens: 0, completionTokens: 180, reasoningTokens: 50, estimatedCostUsd: 0.03, reportedSpendUsd: null, unpricedCalls: 0 },
      { phase: "qualification_playtest", model: "1 playtest match", calls: 12, promptTokens: 9000, cachedTokens: 2000, completionTokens: 1500, reasoningTokens: 400, estimatedCostUsd: 0.05, reportedSpendUsd: 0.05, unpricedCalls: 0 },
    ],
  };
  let created = false;
  const view = mount((path, method, body) => {
    if (method === "POST") posts.push({ path, body });
    if (path === buildPath && method === "GET") return { ...builds, eligibleModels, defaultModels, builds: created ? [completedBuild] : [] };
    if (path === buildPath && method === "POST") { created = true; return completedBuild; }
    if (path === api + "/versions/council-v1/regenerate-rooms" && method === "POST") {
      return { versionDigest: "council-v1", regenerationId: "regen-1", rooms: completedBuild.rooms, estimatedCostUsd: 0.12, unpricedCalls: 0, failures: [] };
    }
  });

  fireEvent.click(await view.findByText("Create game"));
  const form = within(await view.findByRole("form", { name: "Game builder" }));
  const modelsSection = within(form.getByRole("region", { name: "Builder models and reasoning" }));
  expect(modelsSection.getByLabelText("Planning model")).toHaveProperty("value", "OpenAI gpt-6.1-terra");
  expect(modelsSection.getByLabelText("Engine implementation model")).toHaveProperty("value", "OpenAI gpt-6.1-terra");
  expect(modelsSection.getByLabelText("Rendering implementation model")).toHaveProperty("value", "OpenAI gpt-6.3-astra");
  expect(modelsSection.getByLabelText("Validation & critic model")).toHaveProperty("value", "OpenAI gpt-6.2-sol");

  // Switch rendering model via ModelCombobox
  searchModel(modelsSection.getByLabelText("Rendering implementation model"), "6.2");
  expect(modelsSection.getByLabelText("Rendering implementation model")).toHaveProperty("value", "OpenAI gpt-6.2-sol");

  change(form.getByLabelText("Game prompt"), "Negotiate council seats across two rooms.");
  fireEvent.click(form.getByText("Build game"));
  await view.findAllByText("Ready for review");
  expect(posts[0]).toMatchObject({
    path: buildPath,
    body: {
      models: {
        planning: "openai:gpt-6.1-terra",
        engine: "openai:gpt-6.1-terra",
        rendering: "openai:gpt-6.2-sol",
        validator: "openai:gpt-6.2-sol",
      },
    },
  });

  // Verify itemized cost breakdown table renders all 8 phases + total
  const costSection = within(await view.findByRole("region", { name: "Build cost breakdown" }));
  for (const label of ["Planning", "Audit", "Room Backgrounds", "Engine", "Engine Critic", "Rendering", "Visual Critic", "Qualification Playtest", "Total"]) {
    expect(costSection.getByText(label)).toBeTruthy();
  }
  expect(view.getByText(/Custom rooms: Main Arena \(main_arena\) · Side Lounge \(side_lounge\)/)).toBeTruthy();

  // Trigger operator room background regeneration
  fireEvent.click(view.getByRole("button", { name: "Regenerate room backgrounds" }));
  await view.findByText(/Regenerated 2 custom room backgrounds/);
  expect(posts[1]).toEqual({ path: api + "/versions/council-v1/regenerate-rooms", body: { backgroundId: build.backgroundId } });
});

test("baseline House characters are selectable in playtest cast even with zero owned agents", async () => {
  version.checked = true;
  version.checkedOutcome = { kind: "ranking" };
  const posts: { path: string; body: unknown }[] = [];
  const view = mount((path, method, body) => {
    if (path === "/api/agent-profiles") return [];
    if (path === api + "/models") return { defaultManifest: [{ catalogId: model.catalogId }], models: [model, preferred] };
    if (method === "POST") posts.push({ path, body });
    if (path === api + "/matches") return { gameId: "house-playtest-1" };
    if (path === api + "/matches/house-playtest-1/run") return { gameId: "house-playtest-1", status: "running" };
  });

  // Never show a "Create an agent" blocker when owned agents are fewer than playerCount
  const match = within(await view.findByRole("region", { name: "Cast and models" }));
  const chooseButton = await match.findByRole("button", { name: "Choose agents" });
  expect(view.queryByText(/Create an agent/i)).toBeNull();
  expect(chooseButton).toBeTruthy();
  expect(match.getByRole("button", { name: "Fill with House" })).toBeTruthy();

  // Open picker, filter to House baseline, select 3 House characters, and apply
  fireEvent.click(chooseButton);
  const dialog = within(view.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: /House baseline/i }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "Atlas" }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "Vera" }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "Finn" }));
  fireEvent.click(dialog.getByRole("button", { name: "Apply cast" }));

  // Override Seat 2 (Vera) to a different model and start playtest
  expect(match.getByText("Atlas")).toBeTruthy();
  expect(match.getAllByText("House baseline").length).toBe(3);
  searchModel(match.getByLabelText("Seat 2 · Match default"), "Preferred");
  // Pick a fallback model and override reasoning effort to high
  searchModel(match.getByLabelText("Fallback model (optional)"), "Preferred");
  fireEvent.click(match.getByLabelText("Reasoning effort"));
  fireEvent.click(view.getByRole("option", { name: /^High/i }));
  fireEvent.click(match.getByRole("button", { name: "Start playtest" }));
  await match.findByText(/Match submitted/);
  expect(posts[0]).toMatchObject({
    path: api + "/matches",
    body: {
      qualification: true,
      reasoningEffort: "high",
      fallbackModel: "preferred",
      seats: [
        { housePersona: "strategic", model: "fixture-model" },
        { housePersona: "deceptive", model: "preferred" },
        { housePersona: "honest", model: "fixture-model" },
      ],
    },
  });
});
