import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { setApiBase } from "../lib/api";
import { AudioGenerationPanel } from "../app/admin/production/audio-generation-panel";
import { adminTestWrapper } from "./admin-test-wrapper";

const originalFetch = globalThis.fetch;
const globals = ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event"] as const;
const saved = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;

beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  setApiBase("");
});

afterEach(async () => {
  await act(async () => cleanup());
  dom.close();
  globalThis.fetch = originalFetch;
  for (const key of globals) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("AudioGenerationPanel displays clip-level progress, interrupted breakdown, and retry action", async () => {
  const retryCalls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        retryCalls.push(url);
        return Response.json({ queued: true }, { status: 202 });
      }
      return Response.json({
        resumeOwnerEpoch: null,
        previewHash: "sha256:" + "a".repeat(64),
        voices: {
          house: { voiceId: "helios", provider: "xai", providerVoiceId: "helios" },
          p1: { voiceId: "orion", provider: "xai", providerVoiceId: "orion" },
        },
        clipCount: 1521,
        characters: 251800,
        hasGeminiClips: false,
        estimateUsd: 3.777,
        retryBudgetUsd: 11.332,
        tracks: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            status: "failed",
            error: "Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.",
            retryable: true,
            geminiDeliveryMode: "flex",
            clipCounts: {
              total: 1521,
              ready: 412,
              pending: 1108,
              generating: 1,
              failed: 0,
            },
            batchState: null,
          },
        ],
      });
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  const Wrapper = adminTestWrapper();
  const view = render(
    <Wrapper>
      <AudioGenerationPanel root="/api/admin/production/games/g1" />
    </Wrapper>,
  );

  await waitFor(() => expect(view.getByRole("status").textContent).toContain("412 / 1521 clips ready (27%)"));
  expect(view.getByText("1109 remaining (1 interrupted, 1108 pending)")).toBeTruthy();
  const bar = view.getByRole("progressbar") as HTMLProgressElement;
  expect(bar.value).toBe(412);
  expect(bar.max).toBe(1521);

  fireEvent.click(view.getByRole("button", { name: "Retry missing clips" }));
  await waitFor(() =>
    expect(retryCalls).toEqual(["/api/admin/production/games/g1/audio/11111111-1111-4111-8111-111111111111/retry"]),
  );
});

test("AudioGenerationPanel shows running generating count and batch poll count", async () => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        resumeOwnerEpoch: null,
        previewHash: "sha256:" + "b".repeat(64),
        voices: {
          house: { voiceId: "helios", provider: "xai", providerVoiceId: "helios" },
          p1: { voiceId: "google-sulafat", provider: "google", providerVoiceId: "Sulafat" },
        },
        clipCount: 20,
        characters: 2000,
        hasGeminiClips: true,
        estimateUsd: 0.04,
        retryBudgetUsd: 0.12,
        tracks: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            status: "queued",
            error: null,
            retryable: false,
            geminiDeliveryMode: "batch",
            retryAfterAt: new Date(Date.now() + 60_000).toISOString(),
            clipCounts: {
              total: 20,
              ready: 5,
              pending: 0,
              generating: 15,
              failed: 0,
            },
            batchState: {
              jobName: "batches/abc",
              state: "JOB_STATE_RUNNING",
              submittedAt: "2026-12-13T10:00:00.000Z",
              lastPolledAt: "2026-12-13T10:05:00.000Z",
              pollCount: 4,
            },
          },
        ],
      }),
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch;

  const Wrapper = adminTestWrapper();
  const view = render(
    <Wrapper>
      <AudioGenerationPanel root="/api/admin/production/games/g2" />
    </Wrapper>,
  );

  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain("5 / 20 clips ready (25%) · Batch running (poll 4)"),
  );
  expect(view.getByText("15 remaining (15 in batch)")).toBeTruthy();
  expect(view.getByText("Rate-limit backoff active — retrying automatically.")).toBeTruthy();
});
