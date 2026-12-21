import { afterEach, describe, expect, test } from "bun:test";
import { createAnimationFrameWaiter } from "./frame";

const savedRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
const savedCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");

function restoreGlobals() {
  if (savedRaf) Object.defineProperty(globalThis, "requestAnimationFrame", savedRaf);
  else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
  if (savedCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", savedCaf);
  else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
}

afterEach(() => {
  restoreGlobals();
});

describe("createAnimationFrameWaiter", () => {
  test("waits for two animation frames before resolving", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      value: (cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      value: (id: number) => {
        callbacks.delete(id);
      },
    });

    const waiter = createAnimationFrameWaiter();
    let settled = false;
    const pending = waiter.waitTwoFrames().then(() => {
      settled = true;
    });

    expect(callbacks.size).toBe(1);
    const first = callbacks.get(1)!;
    callbacks.delete(1);
    first(16);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(callbacks.size).toBe(1);

    const second = callbacks.get(2)!;
    callbacks.delete(2);
    second(32);
    await pending;
    expect(settled).toBe(true);
  });

  test("cancels pending frame on teardown and ignores late callbacks after globals are deleted", async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    const cancelledIds: number[] = [];
    let nextId = 10;
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      value: (cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      value: (id: number) => {
        cancelledIds.push(id);
      },
    });

    const waiter = createAnimationFrameWaiter();
    const pending = waiter.waitTwoFrames();
    const leakedCallback = callbacks.get(10)!;

    waiter.cancel();
    await pending;
    expect(cancelledIds).toEqual([10]);

    // Simulate happy-dom teardown removing rAF/cAF before a late timer fires.
    Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    Reflect.deleteProperty(globalThis, "cancelAnimationFrame");

    expect(() => leakedCallback(16)).not.toThrow();
  });

  test("resolves cleanly if requestAnimationFrame is unavailable", async () => {
    Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    Reflect.deleteProperty(globalThis, "cancelAnimationFrame");

    const waiter = createAnimationFrameWaiter();
    await expect(waiter.waitTwoFrames()).resolves.toBeUndefined();
  });
});
