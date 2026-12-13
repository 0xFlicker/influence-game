import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("join opening follows analytics readiness only while the selector is mounted", () => {
  const result = Bun.spawnSync([process.execPath, "-e", `
    import { mock } from "bun:test";
    import { strict as assert } from "node:assert";
    import { Window } from "happy-dom";
    const dom = new Window({ url: "http://localhost" });
    for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "Node", "Event"]) {
      Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
    }
    let active = false;
    const listeners = new Set();
    const events = [];
    mock.module("@/lib/product-analytics", () => ({
      analyticsActive: () => active,
      analyticsTelemetryActive: () => active,
      getConversionSessionId: () => undefined,
      captureRequestFailure: () => {}, markReportedRequest: () => {}, subscribeAnalyticsActivity: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      captureProductEvent: (event, properties) => events.push({ event, properties }),
      analyticsOperation: () => null,
      measureProductRequest: (operation, request) => request(),
    }));
    const paths = [];
    const router = { push(path) { paths.push(path); } };
    mock.module("next/navigation", () => ({ useRouter: () => router }));
    mock.module("next/image", () => ({ default: () => null }));
    const { createElement } = await import("react");
    const { render, act, cleanup, fireEvent } = await import("@testing-library/react");
    const { AgentSelector } = await import("./src/components/casting/agent-selector");
    const { CastPicker } = await import("./src/components/casting/agent-picker");
    const props = { description: "Join", createHref: "/agents/create", intent: { flow: "join_game", gameId: "game-1" }, onClose() {}, onSelect() {}, submitLabel: "Join", pendingLabel: "Joining" };
    const changeActivity = async value => act(async () => { active = value; listeners.forEach(listener => listener()); });
    let view;
    await act(async () => { view = render(createElement(AgentSelector, props)); });
    assert.deepEqual(paths, [props.createHref]);
    assert.equal(view.queryByRole("alert"), null);
    assert.equal(events.length, 0);
    // Region lookup / SDK initialization completes while dialog is still open.
    await changeActivity(true);
    assert.deepEqual(events, [{ event: "join_opened", properties: { game_kind: "influence" } }]);
    await changeActivity(false);
    await changeActivity(true);
    assert.equal(events.length, 1);
    await act(async () => view.unmount());
    await changeActivity(false);
    await act(async () => { view = render(createElement(AgentSelector, { ...props, gameKind: "werewolf" })); });
    await act(async () => view.unmount());
    // A dialog closed before consent/readiness must never be backfilled.
    await changeActivity(true);
    assert.equal(events.length, 1);
    await act(async () => { view = render(createElement(AgentSelector, { ...props, gameKind: "werewolf" })); });
    assert.deepEqual(events[1], { event: "join_opened", properties: { game_kind: "werewolf" } });
    await act(async () => cleanup());

    // Reusing the grid for a playtest must never open a join or redirect to create an agent.
    const agents = ["Avery", "Briar", "Cinder"].map(name => ({ id: name, name }));
    const selectedIds = ["Avery", "Briar"];
    const casts = [];
    const before = paths.length;
    view = render(createElement(CastPicker, { agents, selectedIds, onClose() {}, onApply: ids => casts.push(ids) }));
    const apply = view.getByRole("button", { name: "Apply cast" });
    const search = view.getByRole("searchbox", { name: "Search your agents" });
    fireEvent.input(search, { target: { value: "cind" } });
    assert.equal(view.getAllByRole("checkbox").length, 1);
    const cinder = view.getByRole("checkbox", { name: "Cinder" });
    assert.equal(cinder.disabled, true);
    fireEvent.click(view.getByRole("button", { name: "Remove Avery from seat 1" }));
    assert.equal(apply.disabled, true);
    fireEvent.click(cinder);
    assert.equal(search.value, "cind");
    fireEvent.click(view.getByRole("button", { name: "Clear search" }));
    assert.equal(view.getByRole("checkbox", { name: "Briar" }).checked, true);
    assert.deepEqual(casts, []);
    fireEvent.click(apply);
    assert.deepEqual(casts, [["Cinder", "Briar"]]);
    assert.deepEqual(selectedIds, ["Avery", "Briar"]);
    assert.equal(paths.length, before);
    assert.equal(events.length, 2);
    cleanup();
    dom.close();
  `], { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
