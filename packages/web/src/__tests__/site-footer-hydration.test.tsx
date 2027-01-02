import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { HOUSE_VENUE } from "../lib/product-identity";

const CHILD_ENV = "SITE_FOOTER_HYDRATION_TEST";

test("SiteFooter hydrates cleanly across the New Year boundary without recoverable hydration errors", async () => {
  if (process.env[CHILD_ENV] !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, [CHILD_ENV]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }

  const { mock, setSystemTime } = await import("bun:test");
  const { act } = await import("react");
  const { renderToString } = await import("react-dom/server");
  const { hydrateRoot } = await import("react-dom/client");
  const { Window } = await import("happy-dom");

  const dom = new Window({ url: "https://thehouse.game/updates" });
  const domKeys = [
    "window",
    "document",
    "navigator",
    "location",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "MutationObserver",
  ] as const;
  const savedDescriptors = new Map(
    domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const savedActEnv = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const originalConsoleError = console.error;

  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });

  mock.module("next/navigation", () => ({
    usePathname: () => "/updates",
  }));

  const { SiteFooter } = await import("../components/site-footer");

  const recoverableErrors: unknown[] = [];
  const consoleErrors: unknown[][] = [];
  let root: ReturnType<typeof hydrateRoot> | null = null;

  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
  };

  try {
    // Server-render on Dec 31, 2026 (local noon so getFullYear() is 2026 in all time zones).
    setSystemTime(new Date(2026, 11, 31, 12, 0, 0));
    const serverHtml = renderToString(<SiteFooter />);

    const container = document.createElement("div");
    container.innerHTML = serverHtml;
    const serverText = container.textContent;
    document.body.appendChild(container);

    // Hydrate on Jan 1, 2027 (local noon so getFullYear() is 2027 in all time zones).
    setSystemTime(new Date(2027, 0, 1, 12, 0, 0));
    act(() => {
      root = hydrateRoot(container, <SiteFooter />, {
        onRecoverableError(error) {
          recoverableErrors.push(error);
        },
      });
    });

    expect(recoverableErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(serverText).toContain(`© ${HOUSE_VENUE.name}`);
    expect(serverText).not.toContain("2026");
    expect(container.textContent).toBe(serverText);
    expect(container.textContent).toContain(`© ${HOUSE_VENUE.name}`);
    expect(container.textContent).toContain(HOUSE_VENUE.domain);
    expect(container.textContent).not.toContain("2027");
  } finally {
    setSystemTime();
    if (root) {
      act(() => {
        root!.unmount();
      });
    }
    console.error = originalConsoleError;
    for (const [key, descriptor] of savedDescriptors) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    if (savedActEnv) {
      Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", savedActEnv);
    } else {
      delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    }
    dom.close();
  }
});
