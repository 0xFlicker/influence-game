import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { GlobalWindow } from "happy-dom";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { InfluenceAuthContext, type InfluenceAuthState } from "@/hooks/use-auth";
import {
  FULLY_OPEN_APERTURE,
  ONBOARDING_MEDIA,
  pickDefaultRevealVoice,
  resolveOnboardingMedia,
  sampleCurtainAperture,
} from "@/components/onboarding/curtain-aperture";
import { ContestantRevealStage } from "@/components/onboarding/contestant-reveal-stage";
import { observeCharacterReferenceJob } from "@/app/dashboard/agents/character-reference-stream";

const globalKeys = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "SVGElement",
  "Node",
] as const;
const originalFetch = globalThis.fetch;
const originalAudio = globalThis.Audio;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

const AUTH_STATE = {
  ready: true,
  authenticated: true,
  account: { id: "acct-1", roles: ["user"] },
} as unknown as InfluenceAuthState;

let dom: GlobalWindow;
let savedDescriptors: Map<
  (typeof globalKeys)[number],
  PropertyDescriptor | undefined
>;
let reducedMotionMatches = false;
let playedAudioSrcs: string[] = [];

function installDom(reducedMotion = false) {
  reducedMotionMatches = reducedMotion;
  if (!savedDescriptors) {
    savedDescriptors = new Map(
      globalKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    );
  }
  dom = new GlobalWindow({ url: "http://localhost:3000/agents/create" });
  for (const key of globalKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
  Object.defineProperty(dom, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reducedMotionMatches : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  // Happy DOM HTMLMediaElement.prototype.play is a stub or undefined; provide a clean resolved promise.
  Object.defineProperty(dom.HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: () => Promise.resolve(),
  });
  Object.defineProperty(dom.HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: () => {},
  });
}

describe("curtain-aperture helpers", () => {
  test("sampleCurtainAperture stays closed before parting, opens smoothly, and reaches full spotlight", () => {
    const closed = sampleCurtainAperture(0);
    expect(closed.visible).toBe(false);
    expect(closed.openFraction).toBe(0);
    expect(closed.spotlightBrightness).toBe(0.28);

    const earlyPart = sampleCurtainAperture(2.2);
    const midPart = sampleCurtainAperture(3.2);
    const open = sampleCurtainAperture(5.5);

    expect(earlyPart.visible).toBe(true);
    expect(earlyPart.openFraction).toBeGreaterThan(0);
    expect(midPart.openFraction).toBeGreaterThan(earlyPart.openFraction);
    expect(midPart.spotlightBrightness).toBeGreaterThan(earlyPart.spotlightBrightness);
    expect(open.openFraction).toBe(1);
    expect(open.spotlightBrightness).toBe(1);
    expect(open.clipPath).toBe(FULLY_OPEN_APERTURE.clipPath);
  });

  test("pickDefaultRevealVoice preserves an existing selection and otherwise matches gender", () => {
    const chosen = PLAYER_VOICES[0];
    expect(pickDefaultRevealVoice("male", chosen.id).id).toBe(chosen.id);

    const female = pickDefaultRevealVoice("female", null, () => 0.1);
    expect(female.gender).toBe("female");

    const male = pickDefaultRevealVoice("male", null, () => 0.1);
    expect(male.gender).toBe("male");

    const nb = pickDefaultRevealVoice("non-binary", null, () => 0.5);
    expect(PLAYER_VOICES.some((v) => v.id === nb.id)).toBe(true);
  });

  test("resolveOnboardingMedia uses public CDN origin when configured and falls back locally", () => {
    expect(resolveOnboardingMedia(null)).toEqual(ONBOARDING_MEDIA);
    expect(resolveOnboardingMedia("")).toEqual(ONBOARDING_MEDIA);
    expect(resolveOnboardingMedia("https://assets.thehouse.game/")).toEqual({
      hallBackground: "https://assets.thehouse.game/onboarding/v1/hall-stage-bg.webp",
      stage1Video: "https://assets.thehouse.game/onboarding/v1/stage1.mp4",
      stage1ClosedStill: "https://assets.thehouse.game/onboarding/v1/stage1-closed.webp",
      stage2Video: "https://assets.thehouse.game/onboarding/v1/stage2.mp4",
      stage2OpenStill: "https://assets.thehouse.game/onboarding/v1/stage2-open.webp",
      approachScore: "https://assets.thehouse.game/onboarding/v1/approach-score.mp3",
      revealScore: "https://assets.thehouse.game/onboarding/v1/reveal-score.mp3",
    });
  });
});

describe("ContestantRevealStage", () => {
  beforeEach(() => {
    playedAudioSrcs = [];
    installDom(false);
    URL.createObjectURL = () => "blob:voice-audition";
    URL.revokeObjectURL = () => {};
    globalThis.Audio = class MockAudio {
      src: string;
      loop = false;
      volume = 1;
      muted = false;
      currentTime = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(src?: string) {
        this.src = src ?? "";
      }
      play() {
        playedAudioSrcs.push(this.src);
        return Promise.resolve();
      }
      pause() {}
    } as unknown as typeof Audio;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/voices/")) {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "Content-Type": "audio/mpeg" },
          });
        }
        return Response.json({ models: [] });
      },
      { preconnect: originalFetch.preconnect },
    );
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    globalThis.fetch = originalFetch;
    globalThis.Audio = originalAudio;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    if (savedDescriptors) {
      for (const key of globalKeys) {
        const prev = savedDescriptors.get(key);
        if (prev) Object.defineProperty(globalThis, key, prev);
        else delete (globalThis as Record<string, unknown>)[key];
      }
      savedDescriptors = undefined as unknown as typeof savedDescriptors;
    }
  });

  test("flows approach -> backstage_hold -> curtain_open -> revealed with voice audition and no Cancel button", async () => {
    const selectedVoice: { current: string | null } = { current: null };
    let acceptCalls = 0;
    let tryAnotherCalls = 0;
    let refineCalls = 0;

    const renderStage = (candidateImageUrl: string | null, currentVoice: string | null) => (
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Mira Vale"
          archetypeLabel="The Quiet Diplomat"
          gender="female"
          candidateImageUrl={candidateImageUrl}
          acceptLabel="Accept & enter Season 1 →"
          voiceId={currentVoice}
          onVoiceChange={(next) => {
            selectedVoice.current = next;
          }}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {
            acceptCalls += 1;
          }}
          onTryAnotherLook={() => {
            tryAnotherCalls += 1;
          }}
          onRefineInStudio={() => {
            refineCalls += 1;
          }}
        />
      </InfluenceAuthContext.Provider>
    );

    const view = render(renderStage(null, selectedVoice.current));
    const stage = view.getByRole("region", { name: "Revealing Mira Vale" });
    expect(stage.getAttribute("data-reveal-phase")).toBe("approach");
    expect(playedAudioSrcs).toContain(ONBOARDING_MEDIA.approachScore);

    // Stage 1 ends while portrait is still generating -> holds seamlessly behind closed curtains.
    const stage1Video = view.container.querySelector('video[data-stage-video="stage1"]')!;
    expect(stage1Video).toBeTruthy();
    fireEvent.ended(stage1Video);
    expect(stage.getAttribute("data-reveal-phase")).toBe("backstage_hold");
    expect(view.getByText(/taking their place behind the curtain/i)).toBeTruthy();

    // Gender-matched female default voice should have been reported via onVoiceChange.
    await waitFor(() => expect(selectedVoice.current).toBeTruthy());
    const initialVoice = PLAYER_VOICES.find((v) => v.id === selectedVoice.current);
    expect(initialVoice?.gender).toBe("female");

    // Candidate image arrives -> immediately cues Stage 2 curtain opening!
    view.rerender(renderStage("/avatars/personas/full-body-v1/diplomat.webp", selectedVoice.current));
    await waitFor(() => expect(stage.getAttribute("data-reveal-phase")).toBe("curtain_open"));
    expect(playedAudioSrcs).toContain(ONBOARDING_MEDIA.revealScore);

    // Stage 2 ends -> full reveal + controls + automatic voice audition.
    const stage2Video = view.container.querySelector('video[data-stage-video="stage2"]')!;
    fireEvent.ended(stage2Video);
    await waitFor(() => expect(stage.getAttribute("data-reveal-phase")).toBe("revealed"));
    expect(view.container.querySelector('[data-curtain-composite="visible"]')).toBeTruthy();
    expect(view.getByRole("heading", { name: "Mira Vale" })).toBeTruthy();
    expect(view.getByText("The Quiet Diplomat")).toBeTruthy();
    expect(view.queryByRole("button", { name: /^Cancel$/i })).toBeNull();

    // Auto voice audition played the blob URL.
    await waitFor(() => expect(playedAudioSrcs).toContain("blob:voice-audition"));

    // Open the zero-reflow Voice & model drawer, confirm custom AgentVoicePicker defaults to Female filter, and pick another voice.
    const drawerToggle = view.getByRole("button", { name: /Voice & model/i });
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(drawerToggle);
    expect(drawerToggle.getAttribute("aria-expanded")).toBe("true");
    // Open custom AgentVoicePicker menu (no native <select> in this app!).
    expect(view.container.querySelector("select")).toBeNull();
    const voiceTrigger = view.getByLabelText("Voice");
    fireEvent.click(voiceTrigger);
    expect(
      view.getByRole("button", { name: "Female" }).getAttribute("aria-pressed"),
    ).toBe("true");
    const alternateVoice = PLAYER_VOICES.find(
      (v) => v.gender === "female" && v.id !== selectedVoice.current,
    )!;
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: new RegExp(`^${alternateVoice.name}`, "i") }),
      );
    });
    expect(selectedVoice.current).toBe(alternateVoice.id);

    // Primary and secondary actions wire cleanly.
    fireEvent.click(view.getByRole("button", { name: "Accept & enter Season 1 →" }));
    expect(acceptCalls).toBe(1);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Try another look" }));
    });
    expect(tryAnotherCalls).toBe(1);
    fireEvent.click(view.getByRole("button", { name: "Refine in Studio" }));
    expect(refineCalls).toBe(1);
  });

  test("skips backstage hold and opens curtains immediately if portrait finishes during Stage 1", async () => {
    const view = render(
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Julian Vance"
          gender="male"
          candidateImageUrl="/avatars/personas/full-body-v1/honest.webp"
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );

    const stage = view.getByRole("region", { name: "Revealing Julian Vance" });
    expect(stage.getAttribute("data-reveal-phase")).toBe("approach");
    const stage1Video = view.container.querySelector('video[data-stage-video="stage1"]')!;
    const stage2Video = view.container.querySelector('video[data-stage-video="stage2"]')!;
    // Stage 2 is persistently mounted (not display:none) from t=0 so the browser decodes frame 0 during Stage 1.
    expect(stage2Video).toBeTruthy();
    expect(stage2Video.className).not.toContain("hidden");
    expect(stage1Video.getAttribute("data-stage-visible")).toBe("true");
    expect(stage2Video.getAttribute("data-stage-visible")).toBe("false");

    fireEvent.ended(stage1Video);
    expect(stage.getAttribute("data-reveal-phase")).toBe("curtain_open");
    // Stage 1 holds its frozen final closed-curtain frame on top until Stage 2 actually starts painting frames!
    expect(stage1Video.getAttribute("data-stage-visible")).toBe("true");
    expect(stage2Video.getAttribute("data-stage-visible")).toBe("true");

    fireEvent.playing(stage2Video);
    await waitFor(() => expect(stage1Video.getAttribute("data-stage-visible")).toBe("false"));
    expect(stage2Video.getAttribute("data-stage-visible")).toBe("true");

    // Stage 2 stays visible on its final open frame when revealed so closed curtains never fade back in.
    fireEvent.ended(stage2Video);
    await waitFor(() => expect(stage.getAttribute("data-reveal-phase")).toBe("revealed"));
    expect(stage2Video.getAttribute("data-stage-visible")).toBe("true");
  });

  test("prefers-reduced-motion skips videos and swaps cleanly from closed still to revealed still", async () => {
    installDom(true);
    const makeTree = (candidateImageUrl: string | null) => (
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Sera Lin"
          gender="female"
          candidateImageUrl={candidateImageUrl}
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {}}
        />
      </InfluenceAuthContext.Provider>
    );

    const view = render(makeTree(null));
    const stage = view.getByRole("region", { name: "Revealing Sera Lin" });
    expect(stage.getAttribute("data-reduced-motion")).toBe("true");
    expect(stage.getAttribute("data-reveal-phase")).toBe("backstage_hold");
    expect(view.container.querySelector("video")).toBeNull();

    view.rerender(makeTree("/avatars/personas/full-body-v1/honest.webp"));
    await waitFor(() => expect(stage.getAttribute("data-reveal-phase")).toBe("revealed"));
    expect(view.container.querySelector("video")).toBeNull();
    expect(view.container.querySelector('[data-curtain-composite="visible"]')).toBeTruthy();
    expect(view.getByRole("button", { name: "Accept & enter Season 1 →" })).toBeTruthy();
  });

  test("renders recovery controls when portrait generation fails on stage", () => {
    let retries = 0;
    let refined = 0;
    const view = render(
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Nadia Thorne"
          gender="female"
          candidateImageUrl={null}
          errorMessage="Visual provider timed out."
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {
            refined += 1;
          }}
          onRetryArtwork={() => {
            retries += 1;
          }}
        />
      </InfluenceAuthContext.Provider>,
    );

    expect(view.getByRole("alert").textContent).toContain("Visual provider timed out.");
    fireEvent.click(view.getByRole("button", { name: "Retry portrait" }));
    expect(retries).toBe(1);
    fireEvent.click(view.getByRole("button", { name: "Edit in Studio" }));
    expect(refined).toBe(1);
  });

  test("waits quietly while paused behind public-identity onboarding and starts approach once unpaused", () => {
    const makeTree = (paused: boolean) => (
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Mira Vale"
          gender="female"
          candidateImageUrl={null}
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          paused={paused}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {}}
        />
      </InfluenceAuthContext.Provider>
    );

    const view = render(makeTree(true));
    expect(playedAudioSrcs).toEqual([]);

    view.rerender(makeTree(false));
    expect(playedAudioSrcs).toContain(ONBOARDING_MEDIA.approachScore);
  });

  test("shows submission errors inside the reveal apron even after the contestant portrait is ready", () => {
    installDom(true);
    const view = render(
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Mira Vale"
          gender="female"
          candidateImageUrl="/avatars/personas/full-body-v1/diplomat.webp"
          submitErrorMessage="Could not save Mira Vale right now. Please try again."
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );

    expect(view.getByRole("alert").textContent).toContain(
      "Could not save Mira Vale right now. Please try again.",
    );
    expect(view.getByRole("button", { name: "Accept & enter Season 1 →" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Refine in Studio" })).toBeTruthy();
  });

  test("advances cleanly to revealed when even muted video autoplay is blocked by browser policy", async () => {
    Object.defineProperty(dom.HTMLMediaElement.prototype, "play", {
      configurable: true,
      value: () => Promise.reject(new Error("Autoplay blocked")),
    });

    const view = render(
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Mira Vale"
          gender="female"
          candidateImageUrl="/avatars/personas/full-body-v1/diplomat.webp"
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );

    const stage = view.getByRole("region", { name: "Revealing Mira Vale" });
    await waitFor(() => expect(stage.getAttribute("data-reveal-phase")).toBe("revealed"));
    expect(view.container.querySelector('video[data-stage-video="stage1"]')?.getAttribute("data-stage-visible")).toBe("false");
    expect(view.container.querySelector('video[data-stage-video="stage2"]')?.getAttribute("data-stage-visible")).toBe("false");
    expect(view.container.querySelector('[data-curtain-composite="visible"]')).toBeTruthy();
    expect(view.getByRole("button", { name: "Accept & enter Season 1 →" })).toBeTruthy();
  });

  test("slows stage1 playbackRate to 0.85 only while waiting on portrait and restores 1.0 when ready", async () => {
    const makeTree = (candidateImageUrl: string | null) => (
      <InfluenceAuthContext.Provider value={AUTH_STATE}>
        <ContestantRevealStage
          characterName="Orin Vance"
          gender="male"
          candidateImageUrl={candidateImageUrl}
          acceptLabel="Accept & enter Season 1 →"
          voiceId={PLAYER_VOICES[0].id}
          onVoiceChange={() => {}}
          modelPreference="default"
          onModelPreferenceChange={() => {}}
          onAccept={() => {}}
          onTryAnotherLook={() => {}}
          onRefineInStudio={() => {}}
        />
      </InfluenceAuthContext.Provider>
    );

    const view = render(makeTree(null));
    const stage1 = view.container.querySelector('video[data-stage-video="stage1"]') as HTMLVideoElement;
    expect(stage1).toBeTruthy();
    await waitFor(() => expect(stage1.playbackRate).toBe(0.85));

    view.rerender(makeTree("/avatars/personas/full-body-v1/deceiver.webp"));
    await waitFor(() => expect(stage1.playbackRate).toBe(1));
  });

  test("observeCharacterReferenceJob streams SSE early preview then final result and falls back to GET polling", async () => {
    const originalFetch = globalThis.fetch;
    try {
      const encoder = new TextEncoder();
      const snapshots: Array<{ status: string; stage: string; url?: string | null }> = [];
      globalThis.fetch = Object.assign(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    `event: status\ndata: ${JSON.stringify({
                      status: "processing",
                      stage: "portrait",
                      error: null,
                      errorCode: null,
                      retryable: false,
                      createdAt: "2026-12-17T00:00:00Z",
                      result: { fullBodyReferenceUrl: "/api/draft-images/preview.webp", avatarUrl: null },
                    })}\n\n`,
                  ),
                );
                controller.enqueue(
                  encoder.encode(
                    `event: status\ndata: ${JSON.stringify({
                      status: "ready",
                      stage: "review",
                      error: null,
                      errorCode: null,
                      retryable: false,
                      createdAt: "2026-12-17T00:00:00Z",
                      result: {
                        fullBodyReferenceUrl: "/api/draft-images/preview.webp",
                        avatarUrl: "/api/draft-images/avatar.webp",
                      },
                    })}\n\n`,
                  ),
                );
                controller.close();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
        { preconnect: originalFetch.preconnect },
      );

      const terminal = await observeCharacterReferenceJob<{
        fullBodyReferenceUrl: string;
        avatarUrl: string | null;
      }>({
        requestId: "req-sse-1",
        deadlineMs: Date.now() + 10_000,
        isCurrent: () => true,
        onSnapshot: (snap) => {
          snapshots.push({
            status: snap.status,
            stage: snap.stage,
            url: snap.result?.fullBodyReferenceUrl ?? null,
          });
        },
      });

      expect(snapshots).toEqual([
        { status: "processing", stage: "portrait", url: "/api/draft-images/preview.webp" },
        { status: "ready", stage: "review", url: "/api/draft-images/preview.webp" },
      ]);
      expect(terminal?.result?.avatarUrl).toBe("/api/draft-images/avatar.webp");

      // Fallback to GET polling when SSE endpoint returns 404.
      let calls = 0;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          calls += 1;
          if (String(input).endsWith("/events")) {
            return new Response("Not found", { status: 404 });
          }
          return Response.json({
            status: "ready",
            stage: "review",
            error: null,
            errorCode: null,
            retryable: false,
            createdAt: "2026-12-17T00:00:00Z",
            result: { fullBodyReferenceUrl: "/api/draft-images/polled.webp", avatarUrl: "/api/draft-images/a.webp" },
          });
        },
        { preconnect: originalFetch.preconnect },
      );

      const fallback = await observeCharacterReferenceJob<{
        fullBodyReferenceUrl: string;
        avatarUrl: string | null;
      }>({
        requestId: "req-poll-1",
        deadlineMs: Date.now() + 10_000,
        isCurrent: () => true,
        onSnapshot: () => {},
        pollIntervalMs: 10,
      });

      expect(calls).toBe(2);
      expect(fallback?.result?.fullBodyReferenceUrl).toBe("/api/draft-images/polled.webp");

      // Repeatedly errored SSE bodies (even after 200 text/event-stream headers) fall back to GET polling after 2 failures.
      let sseBodyErrors = 0;
      let polledAfterErrors = 0;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          if (String(input).endsWith("/events")) {
            sseBodyErrors += 1;
            return new Response(
              new ReadableStream({
                pull(controller) {
                  controller.error(new Error("Stream interrupted"));
                },
              }),
              { headers: { "Content-Type": "text/event-stream" } },
            );
          }
          polledAfterErrors += 1;
          return Response.json({
            status: "ready",
            stage: "review",
            error: null,
            errorCode: null,
            retryable: false,
            createdAt: "2026-12-17T00:00:00Z",
            result: { fullBodyReferenceUrl: "/api/draft-images/recovered.webp", avatarUrl: "/api/draft-images/b.webp" },
          });
        },
        { preconnect: originalFetch.preconnect },
      );

      const recovered = await observeCharacterReferenceJob<{
        fullBodyReferenceUrl: string;
        avatarUrl: string | null;
      }>({
        requestId: "req-broken-sse-1",
        deadlineMs: Date.now() + 10_000,
        isCurrent: () => true,
        onSnapshot: () => {},
        pollIntervalMs: 10,
      });

      expect(sseBodyErrors).toBe(2);
      expect(polledAfterErrors).toBe(1);
      expect(recovered?.result?.fullBodyReferenceUrl).toBe("/api/draft-images/recovered.webp");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
