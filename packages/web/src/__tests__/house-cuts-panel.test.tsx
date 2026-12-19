import { expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { fileURLToPath } from "node:url";

test("Studio Cuts backfills, retries exact unknown requests, enforces producer-only access, and refreshes status", async () => {
  if (process.env.HOUSE_CUTS_PANEL_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], { env: { ...process.env, HOUSE_CUTS_PANEL_TEST: "1" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" }); return;
  }
  const dom = new Window({ url: "http://localhost" });
  const keys = ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event"] as const;
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  let roles = ["producer"];
  mock.module("@/hooks/use-permissions", () => ({
    usePermissions: () => ({ loading: false, roles, permissions: [], hasPermission: () => false }),
  }));
  const { setApiBase } = await import("../lib/api"); setApiBase("");
  const originalFetch = globalThis.fetch;
  let status = "missing", action: string | null = "backfill", failRecovery = true;
  let diagnosticsReads = 0;
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      requests.push({ url: String(input), body: JSON.parse(String(init.body)) });
      if (String(input).endsWith("/recover") && failRecovery) { failRecovery = false; throw new Error("Response lost"); }
      status = "queued"; action = null;
      return Response.json({ id: "job", status });
    }
    diagnosticsReads++;
    return Response.json([{ audience: "public", status, action, budgetUsd: 1, spentUsd: .1, expectedUpdatedAt: "2026-11-01T00:00:00.000Z" }]);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const { AdminSessionProvider } = await import("../app/admin/admin-session");
  const { AdminHouseCutsDialog, AdminHouseCutsPill, HouseCutsPanel, hasProducerRole } = await import("../app/admin/production/house-cuts-panel");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  try {
    expect(hasProducerRole(["producer"])).toBe(true);
    expect(hasProducerRole(["sysop"])).toBe(false);
    expect(hasProducerRole(["admin"])).toBe(false);

    // Non-producer roles (including sysop/admin) cannot read or trigger House Cuts actions.
    roles = ["sysop", "admin"];
    const deniedView = render(<QueryClientProvider client={client}><AdminSessionProvider scope="denied"><HouseCutsPanel gameId="game" slug="slug" /></AdminSessionProvider></QueryClientProvider>);
    expect(deniedView.getByRole("alert").textContent).toContain("Producer access is required");
    expect(diagnosticsReads).toBe(0);
    deniedView.unmount();

    roles = ["producer"];
    const view = render(<QueryClientProvider client={client}><AdminSessionProvider scope="test"><HouseCutsPanel gameId="game" slug="slug" /></AdminSessionProvider></QueryClientProvider>);
    fireEvent.click(await view.findByRole("button", { name: "Generate missing Cuts" }));
    await view.findByText("Queued");
    expect(requests[0]).toEqual({ url: "/api/games/game/cuts/backfill", body: { audience: "public" } });
    status = "failed"; action = "recover";
    await client.invalidateQueries();
    fireEvent.click(await view.findByRole("button", { name: "Retry failed Cuts" }));
    fireEvent.click(await view.findByRole("button", { name: "Retry pending request" }));
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[1]).toEqual(requests[2]);
    expect(requests[1]!.body.expectedUpdatedAt).toBe("2026-11-01T00:00:00.000Z");
    expect(typeof requests[1]!.body.idempotencyKey).toBe("string");
    await view.findByText("Queued");
    status = "ready"; action = null;
    await client.invalidateQueries();
    expect((await view.findByRole("link", { name: "View Cuts" })).getAttribute("href")).toBe("/games/slug/highlights?audience=public");
    expect(view.queryByRole("button", { name: "Generate missing Cuts" })).toBeNull();
    view.unmount();

    // AdminHouseCutsPill renders actionable labels for completed visible games and hides for in-progress/hidden games.
    const onClick = () => {};
    const pillFailed = render(<AdminHouseCutsPill game={{ slug: "wild-fawn-vale", status: "completed", hidden: false, houseCuts: { ready: 0, failed: 1, pending: 0, missing: 0 } }} onClick={onClick} />);
    expect(pillFailed.getByRole("button", { name: "Manage House Cuts for game wild-fawn-vale" }).textContent).toBe("Cuts failed");
    pillFailed.unmount();

    const pillMissing = render(<AdminHouseCutsPill game={{ slug: "missing-cuts", status: "completed", hidden: false, houseCuts: { ready: 0, failed: 0, pending: 0, missing: 1 } }} onClick={onClick} />);
    expect(pillMissing.getByRole("button", { name: "Manage House Cuts for game missing-cuts" }).textContent).toBe("Cuts missing");
    pillMissing.unmount();

    const pillRunning = render(<AdminHouseCutsPill game={{ slug: "running-cuts", status: "completed", hidden: false, houseCuts: { ready: 0, failed: 0, pending: 1, missing: 0 } }} onClick={onClick} />);
    expect(pillRunning.getByRole("button", { name: "Manage House Cuts for game running-cuts" }).textContent).toBe("Cuts running");
    pillRunning.unmount();

    const pillReady = render(<AdminHouseCutsPill game={{ slug: "ready-cuts", status: "completed", hidden: false, houseCuts: { ready: 1, failed: 0, pending: 0, missing: 0 } }} onClick={onClick} />);
    expect(pillReady.getByRole("button", { name: "Manage House Cuts for game ready-cuts" }).textContent).toBe("House Cuts");
    pillReady.unmount();

    const pillHidden = render(<AdminHouseCutsPill game={{ slug: "hidden-cuts", status: "completed", hidden: true, houseCuts: { ready: 0, failed: 1, pending: 0, missing: 0 } }} onClick={onClick} />);
    expect(pillHidden.container.innerHTML).toBe("");
    pillHidden.unmount();

    const pillLive = render(<AdminHouseCutsPill game={{ slug: "live-game", status: "in_progress", hidden: false }} onClick={onClick} />);
    expect(pillLive.container.innerHTML).toBe("");
    pillLive.unmount();

    // AdminHouseCutsDialog embeds HouseCutsPanel, forwards recovery updates, and closes on Escape/button.
    status = "failed"; action = "recover"; failRecovery = false;
    let updatedCount = 0;
    let closedCount = 0;
    const dialogView = render(
      <QueryClientProvider client={client}>
        <AdminSessionProvider scope="test">
          <AdminHouseCutsDialog
            game={{ id: "game", slug: "wild-fawn-vale" }}
            onClose={() => { closedCount++; }}
            onUpdated={() => { updatedCount++; }}
          />
        </AdminSessionProvider>
      </QueryClientProvider>,
    );
    expect(dialogView.getByRole("dialog")).toBeTruthy();
    fireEvent.click(await dialogView.findByRole("button", { name: "Retry failed Cuts" }));
    await dialogView.findByText("Queued");
    await waitFor(() => expect(updatedCount).toBeGreaterThanOrEqual(1));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closedCount).toBe(1);
    fireEvent.click(dialogView.getByRole("button", { name: "Close House Cuts dialog" }));
    expect(closedCount).toBe(2);
    dialogView.unmount();
  } finally {
    cleanup(); client.clear(); globalThis.fetch = originalFetch;
    for (const key of keys) { const value = saved.get(key); if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); }
    await dom.happyDOM.close();
  }
});
