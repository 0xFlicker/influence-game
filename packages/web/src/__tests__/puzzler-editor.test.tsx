import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { useImperativeHandle, useLayoutEffect, useSyncExternalStore, type Ref } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { AdminSessionProvider } from "../app/admin/admin-session";
import type { ViewedMoment } from "../components/games/puzzler/puzzler-movie";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { setApiBase } from "../lib/api";

test("Puzzlemaster reviews an exact moment, retries paid feedback, compares, publishes and restores across recordings", async () => {
  // Keep route and playback mocks out of other web tests. The render proof runs the real movie separately.
  if (process.env.PUZZLER_EDITOR_TEST_CHILD !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, PUZZLER_EDITOR_TEST_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (code) throw new Error(stdout + stderr);
    return;
  }
  const dom = new Window({url: "http://localhost:3001/admin/puzzler/editor/match?revision=sha256%3Aoriginal&moment=event-4-2"});
  for (const key of ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event", "CustomEvent"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  }
  const go = (href: string) => { window.history.replaceState(null, "", href); window.dispatchEvent(new Event("popstate")); };
  const subscribe = (fn: () => void) => { window.addEventListener("popstate", fn); return () => window.removeEventListener("popstate", fn); };
  mock.module("next/navigation", () => ({
    usePathname: () => window.location.pathname,
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => window.location.search)),
    useRouter: () => ({replace: go, push: go}),
  }));
  mock.module("@/components/games/puzzler/puzzler-player", () => ({
    PuzzlerPlayer: function Player({source, selectedIds, onMoment, playerRef, initialFrame}: {
      source: PuzzlerSource; selectedIds: string[]; onMoment: (value: ViewedMoment | null) => void;
      playerRef: Ref<{getCurrentFrame: () => number}>; initialFrame: number;
    }) {
      const momentId = selectedIds?.[0] ?? source.moments[0]!.id;
      useImperativeHandle(playerRef, () => ({getCurrentFrame: () => 24}));
      useLayoutEffect(() => {
        onMoment({momentId, sourceDigest: source.sourceDigest});
        return () => onMoment(null);
      }, [momentId, source.sourceDigest, onMoment]);
      return <div>{source.sourceDigest} · {momentId} · {initialFrame}</div>;
    },
  }));
  const {PresentationEditor} = await import("../components/games/puzzler/presentation-editor");
  const {PuzzlerStudio} = await import("../components/games/puzzler/puzzler-admin");
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  const api = "/api/admin/puzzler";
  const editions = api + "/matches/match/presentation-revisions";
  const paid: unknown[] = [], changes: unknown[] = [];
  let active = "original", generation = 0, proposal = false, denied = false, discarded = false;
  const index = () => ({
    active, generation, versionDigest: "version",
    revisions: ["original", ...proposal ? ["r1"] : [], ...generation ? ["r2"] : [], ...generation > 2 && !discarded ? ["r3"] : []].map(id => ({
      id, label: id === "original" ? "Original" : "Edit " + id, published: id === active,
      everPublished: id !== "r3" && (id !== "r1" || generation > 1), sourceDigest: "sha256:" + id,
    })),
  });
  const job = () => ({id: "job", gameId: "match", versionDigest: "version", sourceDigest: "sha256:original",
    baseRevision: "original", momentId: "event-4-2", feedback: "Emphasize the score.", createdAt: "2026-12-12T10:00:00Z",
    audience: "combined", submissions: 1, estimatedCostUsd: .2, status: proposal ? "ready" : "queued", revisionId: proposal ? "r1" : null,
  });
  setApiBase("");
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), window.location.origin);
    const path = url.pathname;
    if (denied) return Response.json({error: "Unavailable"}, {status: 403});
    if (path === api + "/library") return Response.json({versions: [{title: "The Vault", version: 2, digest: "version"}]});
    if (path === api + "/versions/version/recordings") return Response.json({matches: ["match", "second"].map(gameId =>
      ({gameId, name: gameId, status: "completed", createdAt: job().createdAt}))});
    if (path === api + "/versions/version/feedback") return Response.json({jobs: paid.length > 1 ? [job()] : [], unreadable: 1});
    if (path === api + "/feedback") {
      paid.push(JSON.parse(String(init?.body)));
      if (paid.length === 1) throw new Error("Interrupted");
      return Response.json(job());
    }
    if (path === editions) return Response.json(index());
    if (path === editions + "/discard") {
      changes.push(JSON.parse(String(init?.body)));
      discarded = true;
      return Response.json(index());
    }
    if (path === editions + "/publish") {
      const body = JSON.parse(String(init?.body));
      changes.push(body);
      if (!generation) {
        active = "r2";
        generation++;
        return Response.json({error: "The publication changed."}, {status: 409});
      }
      active = body.revisionId;
      generation++;
      return Response.json(index());
    }
    if (path === "/api/puzzler/match/source") {
      const revision = url.searchParams.get("revision")?.replace("sha256:", "") ?? active;
      return Response.json({gameId: "match", status: "completed", seats: [], audience: {kind: url.searchParams.get("audience")},
        versionDigest: "version", sourceDigest: "sha256:" + revision, moments: [
          {id: "event-4-1", ordinal: 1, scene: {kind: "play", action: "Reveal"}},
          {id: "event-4-2", ordinal: 2, scene: {kind: "play", action: "Score", title: revision}},
        ]});
    }
    throw new Error("Unexpected URL " + url.href);
  }, {preconnect: globalThis.fetch.preconnect}) as typeof fetch;
  try {
    const view = render(<QueryClientProvider client={client}><AdminSessionProvider scope="operator">
      <PresentationEditor gameId="match" />
    </AdminSessionProvider></QueryClientProvider>);
    const click = async (text: string) => fireEvent.click(await view.findByRole("button", {name: text}));
    const change = (label: string, value: string) => fireEvent.change(view.getByLabelText(label), {target: {value}});
    await view.findByText("sha256:original · event-4-2 · 0");
    expect(view.getByText(/Publishing updates past and future matches of The Vault v2/)).toBeTruthy();
    fireEvent.input(view.getByLabelText("Feedback on this moment"), {target: {value: "Emphasize the score."}});
    fireEvent.input(view.getByLabelText("Revision budget · USD"), {target: {value: "1.5"}});
    await click("Propose presentation change");
    await click("Retry same request");
    await view.findByText("Queued");
    expect(view.getByText("One failed request could not load its saved feedback.")).toBeTruthy();
    expect(paid).toHaveLength(2);
    expect(paid[0]).toEqual(paid[1]);
    expect(paid[0]).toEqual({requestId: expect.any(String), audience: "combined", baseRevision: "original",
      gameId: "match", versionDigest: "version", sourceDigest: "sha256:original", momentId: "event-4-2",
      feedback: job().feedback, maxBuildCostUsd: 1.5});
    proposal = true;
    await click("Refresh activity");
    expect((await view.findByRole("link", {name: "Review proposal"})).getAttribute("href")).toBe(
      "/admin/puzzler/editor/match?moment=event-4-2&revision=r1&audience=combined");
    change("Presentation", "r1");
    await view.findByText("sha256:r1 · event-4-2 · 0");
    expect(view.getByText("1 changed moment")).toBeTruthy();
    await click("Published");
    await view.findByText("sha256:original · event-4-2 · 24");
    await click("Proposed");
    await view.findByText("sha256:r1 · event-4-2 · 24");
    await click("Full match (2)");
    await view.findByText("sha256:r1 · event-4-1 · 0");
    await click("Single moment");
    await view.findByText("sha256:r1 · event-4-2 · 0");
    await click("Publish presentation for The Vault v2");
    await click("Confirm publication");
    await view.findByText(/Another operator changed/);
    expect(changes).toHaveLength(1);
    await click("Published");
    await view.findByText("sha256:r2 · event-4-2 · 24");
    await click("Proposed");
    await click("Publish presentation for The Vault v2");
    await click("Confirm publication");
    await view.findByText("Published for every recording of The Vault v2.");
    expect(changes).toEqual([0, 1].map(expectedGeneration => ({revisionId: "r1", expectedGeneration,
      expectedVersionDigest: "version", sourceDigest: "sha256:r1"})));
    change("Presentation", "original");
    await click("Restore presentation for The Vault v2");
    await click("Confirm restore");
    await waitFor(() => expect(changes[2]).toEqual({revisionId: "original", sourceDigest: "sha256:original", expectedVersionDigest: "version", expectedGeneration: 2}));
    await view.findByText("Published for every recording of The Vault v2.");
    change("Presentation", "r3");
    await click("Discard proposal");
    await click("Confirm discard");
    await view.findByText("Proposal discarded.");
    expect(changes[3]).toEqual({revisionId: "r3", sourceDigest: "sha256:r3", expectedVersionDigest: "version", expectedGeneration: 3});
    change("Preview audience", "public");
    await view.findByText("Switch to All agent perspectives to edit or publish.");
    expect(view.queryByText("Feedback on this moment")).toBeNull();
    change("Example recording", "second");
    expect(window.location.pathname + window.location.search).toBe("/admin/puzzler/editor/second?revision=original&audience=public");
    denied = true;
    await click("Refresh activity");
    await view.findByText(/Access to this presentation has changed/);
    expect(view.queryByText("Emphasize the score.")).toBeNull();
    view.unmount();
    denied = false;
    const studio = render(<QueryClientProvider client={client}><AdminSessionProvider scope="producer">
      <PuzzlerStudio gameId="match" />
    </AdminSessionProvider></QueryClientProvider>);
    const link = async () => (await studio.findByRole("link", {name: "Edit this moment"})).getAttribute("href");
    expect(await link()).toBe("/admin/puzzler/editor/match?moment=event-4-1&revision=sha256%3Aoriginal&audience=combined");
    fireEvent.click(studio.getByRole("checkbox", {name: "2 Score"}));
    fireEvent.click(studio.getByText("Selected cut · 1"));
    expect(await link()).toBe("/admin/puzzler/editor/match?moment=event-4-2&revision=sha256%3Aoriginal&audience=combined");
  } finally {
    cleanup();
    client.clear();
    dom.close();
  }
});
