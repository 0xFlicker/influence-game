import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render as renderRoot, within } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { VISUAL_SPEECH_FADE_MS } from "@influence/engine/visual-speech";
import type { AcceptedVisualScene } from "@influence/engine/visual-mode";
import { soloPresentationDurationMs, SOLO_READ_START_MS, SOLO_EXIT_MS, SOLO_SPEECH_FADE_MS } from "../app/games/[slug]/components/solo-presentation-timing";
import { sceneSpeechDurationMs, sceneSpeechOpacity, SCENE_SPEECH_START_MS, SCENE_READ_START_MS, SCENE_EXIT_HOLD_MS } from "../app/games/[slug]/components/scene-speech-timing";
import {INFLUENCE_ROOMS} from "../app/games/[slug]/components/influence-rooms";
import { VisualPresentationFrame, presentationBeatOwnsBackdrop, type VisualPresentationBeat } from "../app/games/[slug]/components/visual-presentation";
import { VisualSceneView } from "../app/games/[slug]/components/visual-scene-view";
import { StageBackdrop, sceneBackdropSources } from "../app/games/[slug]/components/stage-backdrop";
import {composeRoomCast} from "../app/games/[slug]/components/composed-room";
import { PortraitRoom, portraitRoomSeats, portraitRoomTransitionSeats } from "../app/games/[slug]/components/portrait-room";
import { SampledStageProvider } from "../components/watch/sampled-stage";
import {TimedSpeech} from "../app/games/[slug]/components/timed-speech";
import { panelTransition } from "../app/games/[slug]/components/scene-image";

const globals = ["window", "document", "navigator", "Element", "HTMLElement", "Node", "Event", "ResizeObserver", "getComputedStyle"] as const;
const original = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: HappyDOMWindow;
const originalFetch = globalThis.fetch;
beforeEach(() => {
  dom = new HappyDOMWindow({ url: "http://localhost:3000" });
  Object.defineProperty(dom.document, "fonts", { value: { ready: Promise.resolve() } });
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : key === "getComputedStyle" ? dom.getComputedStyle.bind(dom) : dom[key] });
});
afterEach(async () => {
  await act(async () => {});
  cleanup();
  globalThis.fetch = originalFetch;
  dom.close();
  for (const key of globals) {
    const descriptor = original.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
function renderReact(element: Parameters<typeof renderRoot>[0]) {
  const container = document.createElement("div");
  document.body.append(container);
  // Typography probes live outside the player and must not count as visible speech.
  return renderRoot(element, { container, baseElement: container });
}
function loadScene(container: HTMLElement) {
  for (const image of container.querySelectorAll<HTMLImageElement>("[data-scene-preload]")) {
    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 800 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 1200 });
    fireEvent.load(image);
  }
}

test("structured name labels retain text that resembles speech delivery tags", () => {
  const view=render(<TimedSpeech literal text="[laugh] Atlas" elapsedMs={0} progress={0} pageCounter={false}/>);
  expect(view.getByText("[laugh] Atlas")).not.toBeNull();
  view.rerender(<TimedSpeech text="[laugh] Hello" elapsedMs={0} progress={0}/>);
  expect(view.getByText("Hello")).not.toBeNull();
  expect(view.queryByText("[laugh] Hello")).toBeNull();
});
function render(element: Parameters<typeof renderReact>[0]) {
  const view = renderReact(element);
  loadScene(view.container);
  const rerender = view.rerender;
  view.rerender = element => { rerender(element); loadScene(view.container); };
  return view;
}
const rooms: AcceptedVisualScene[] = [1, 2].map((number) => ({
  id: `scene-${number}`, roomId: number === 1 ? "mingle-1" : "mingle-2", version: 1,
  imageUrl: `/scene-${number}.png`, annotatedImageUrl: `/scene-${number}-labels.png`, participantIds: ["p1"],
  anchors: [{ playerId: "p1", label: 1, head: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 }, confidence: "clear" }],
}));
const speech = { id: "speech-1", playerId: "p1", speaker: "Arden", text: "I want to hear your plan." };
const beat: VisualPresentationBeat = { kind: "scene", sceneId: "scene-1", roomId: "mingle-1", speech };

test("room views default to separate framing without compressed overlapping panels", () => {
  const scene = rooms[0]!;
  const group = (imageUrl: string) => ({ imageUrl, annotatedImageUrl: "", participantIds: ["p1"], visibleParticipantIds: ["p1"], anchors: scene.anchors.map(a => ({ ...a })), pointers: [] });
  const view = render(<VisualSceneView scene={{ ...scene, shots: { mode: "groups", overview: null, groups: [group("/left.png"), group("/right.png")] } }} speech={speech} elapsedMs={1000} />);
  expect(view.container.querySelector('[aria-label="Current room"]')?.getAttribute("data-panel-treatment")).toBe("separate");
});

test("a visual social scene retains its speech throughout an extended cast hold", () => {
  const view = render(<VisualSceneView scene={rooms[0]!} speech={speech} elapsedMs={8000} readingElapsedMs={8000} speechDurationMs={15050} />);
  expect(view.container.querySelector("[data-speech-bubble]")).not.toBeNull();
  expect(view.getAllByText(speech.text).length).toBeGreaterThan(0);
  view.rerender(<VisualSceneView scene={rooms[0]!} speech={speech} elapsedMs={15000} readingElapsedMs={15000} speechDurationMs={15050} />);
  expect(view.container.querySelector("[data-speech-bubble]")).toBeNull();
});

test("group shots borrow only accepted adjacent panels and crop the active image at either end", () => {
  const group = (imageUrl: string) => ({ imageUrl, annotatedImageUrl: "", participantIds: ["p1"], visibleParticipantIds: ["p1"], anchors: [], pointers: [] });
  const shots = { mode: "groups" as const, overview: null, groups: [group("/left.png"), group("/center.png"), group("/right.png")] };
  expect(sceneBackdropSources("/center.png", shots)).toEqual({ left: "/left.png", right: "/right.png" });
  expect(sceneBackdropSources("/left.png", shots)).toEqual({ left: "/left.png", right: "/center.png" });
  expect(sceneBackdropSources("/right.png", shots)).toEqual({ left: "/center.png", right: "/right.png" });
  expect(sceneBackdropSources("/other.png", shots)).toEqual({ left: "/other.png", right: "/other.png" });
  expect(sceneBackdropSources("/only.png")).toEqual({ left: "/only.png", right: "/only.png" });
});

test("a broken decorative neighbor falls back to the active image without adding accessible characters", () => {
  const view = render(<StageBackdrop source="/current.png" left="/neighbor.png" />);
  expect(view.queryAllByRole("img")).toHaveLength(0);
  const left = view.container.querySelector('[data-backdrop-side="left"] img')!;
  fireEvent.error(left);
  expect(left.getAttribute("src")).toBe("/current.png");
  fireEvent.error(left);
  expect(left.getAttribute("src")).toBe("/visual/influence/rooms-v1/lobby.jpg");
  expect(view.queryAllByRole("img")).toHaveLength(0);
});

test("panel direction follows saved group order while unrelated images dissolve", () => {
  const group = (imageUrl: string) => ({ imageUrl, annotatedImageUrl: "", participantIds: [], visibleParticipantIds: [], anchors: [], pointers: [] });
  const shots = { mode: "groups" as const, overview: null, groups: [group("/a"), group("/b"), group("/c")] };
  expect(panelTransition("/a", "/b", shots)).toBe(1);
  expect(panelTransition("/c", "/b", shots)).toBe(-1);
  expect(panelTransition("/room", "/b", shots)).toBe(0);
});

test("semicircle rotates the active speaker forward and keeps the frozen cast", () => {
  const cast = ["p1", "p2", "p3"].map((id, index) => ({ id, name: `Person ${index}`, persona: "social", status: "alive" as const, shielded: false }));
  const room: VisualPresentationBeat = { kind: "portrait-room", roomNumber: 2, participants: cast, speech };
  const view = render(<VisualPresentationFrame beat={room} rooms={[]} elapsedMs={SCENE_READ_START_MS} reducedMotion />);
  expect(view.getAllByRole("img")).toHaveLength(3);
  expect(view.container.querySelector('[data-active-speaker="true"]')?.getAttribute("data-room-player")).toBe("p1");
  expect(view.getByText(speech.text)).not.toBeNull();
  const forward = portraitRoomSeats(390, 3, 2);
  expect(forward[2]).toMatchObject({ x: 0, z: 60, scale: 1 });
  expect(forward[0]!.x).toBeGreaterThan(0);
  expect(forward[1]!.x).toBeLessThan(0);
  for (const seat of forward) expect(Math.abs(seat.x) + seat.diameter / 2).toBeLessThan(195);
  view.rerender(<VisualPresentationFrame beat={{ ...room, speech: { ...speech, id: "next", playerId: "p3", speaker: "Person 2" } }} rooms={[]} elapsedMs={SCENE_READ_START_MS} reducedMotion />);
  expect(view.container.querySelector('[data-active-speaker="true"]')?.getAttribute("data-room-player")).toBe("p3");
  expect(view.getAllByRole("img")).toHaveLength(3);
});

test("a missing scene stays readable with a portrait bubble instead of blocking speech", () => {
  const view = renderReact(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={SCENE_READ_START_MS} reducedMotion />);
  fireEvent.error(view.container.querySelector("[data-scene-preload]")!);
  expect(view.getByText(speech.text)).not.toBeNull();
  expect(view.container.querySelector("[data-headshot-fallback]")).not.toBeNull();
});

test.each([6, 7, 8])("a %s-person room keeps larger mobile portraits and seats listeners into the back", count => {
  const seats = portraitRoomSeats(390, count, 2, 150);
  expect(seats[2]).toMatchObject({x: 0, z: 60, scale: 1, diameter: 100});
  expect(seats[2]!.y).toBeCloseTo(0);
  expect(Math.min(...seats.map(seat => seat.y))).toBeLessThan(-280);
  expect(Math.max(...seats.map(seat => Math.abs(seat.x)))).toBeGreaterThan(140);
});

test("a short narrow portrait stage keeps the front speaker inside its height", () => {
  const prototype = dom.HTMLElement.prototype;
  const dimensions = new Map(["clientWidth", "clientHeight"].map(key => [key, Object.getOwnPropertyDescriptor(prototype, key)]));
  try {
    Object.defineProperty(prototype, "clientWidth", {configurable:true, get:()=>390});
    Object.defineProperty(prototype, "clientHeight", {configurable:true, get:()=>300});
    const cast = Array.from({length:8}, (_,index)=>({id:`p${index+1}`,name:`Person ${index+1}`,persona:"social"}));
    const view = render(<PortraitRoom floorPerspective beat={{kind:"portrait-room",roomNumber:null,participants:cast,speech}}
      elapsedMs={SCENE_READ_START_MS} readingElapsedMs={SCENE_READ_START_MS} reducedMotion controlsInset={0} />);
    const speaker = view.container.querySelector<HTMLElement>('[data-active-speaker="true"]')!;
    expect(Number.parseFloat(speaker.style.top)).toBeGreaterThanOrEqual(0);
    // Happy DOM has no CSS layout; verify the actual emitted portrait box. The
    // browser room checks also cover perspective, labels and measured typography.
    expect(Number.parseFloat(speaker.style.top) + Number.parseFloat(speaker.style.width)).toBeLessThan(300);
  } finally {
    cleanup();
    // Happy DOM shares this prototype across windows and later test files.
    for (const [key, descriptor] of dimensions) {
      if (descriptor) Object.defineProperty(prototype, key, descriptor);
      else Reflect.deleteProperty(prototype, key);
    }
  }
});

test("a speaker jump across the circle rotates the whole ring instead of cutting across it", () => {
  const count = 8;
  const start = portraitRoomSeats(800, count, 0, 150, true);
  const end = portraitRoomSeats(800, count, 4, 150, true);
  expect(portraitRoomTransitionSeats(800, count, 0, 4, 0, 150, true)).toEqual(start);
  const finished = portraitRoomTransitionSeats(800, count, 0, 4, 1, 150, true);
  for (const [index, seat] of finished.entries()) {
    expect(seat.x).toBeCloseTo(end[index]!.x);
    expect(seat.y).toBeCloseTo(end[index]!.y);
    expect(seat.z).toBeCloseTo(end[index]!.z);
    expect(seat.scale).toBeCloseTo(end[index]!.scale);
  }
  const mid = portraitRoomTransitionSeats(800, count, 0, 4, .5, 150, true);
  // Halfway through a half-turn the incoming speaker is at the side of the
  // ring, not at its centre on the straight line between back and front.
  expect(mid[4]!.z).toBeCloseTo(0);
  expect(Math.abs(mid[4]!.x)).toBeGreaterThan(300);
  // A rigid rotation keeps everyone on the ring at their seated spacing.
  const radius = Math.max(...start.map(seat => Math.abs(seat.x)));
  const angle = (seat: (typeof mid)[number]) => Math.atan2(seat.x / radius, seat.z / 60);
  for (let index = 0; index < count; index++) {
    const seat = mid[index]!;
    expect((seat.x / radius) ** 2 + (seat.z / 60) ** 2).toBeCloseTo(1);
    const next = mid[(index + 1) % count]!;
    expect(Math.atan2(Math.sin(angle(next) - angle(seat)), Math.cos(angle(next) - angle(seat)))).toBeCloseTo(Math.PI / 4);
  }
});

test.each([3, 4, 5])("a mobile room still spreads %s survivors into depth", count => {
  const seats = portraitRoomSeats(390, count, 1, 150, true);
  expect(seats[1]).toMatchObject({x: 0, z: 60, scale: 1});
  expect(seats[1]!.diameter).toBeGreaterThanOrEqual(100);
  expect(Math.min(...seats.map(seat => seat.y))).toBeLessThan(-200);
});

test("a live room remount retains its canonical predecessor and samples the same orbit as export", () => {
  const cast = Array.from({length:8},(_,index)=>({id:`p${index+1}`,name:`Person ${index+1}`,persona:"social"}));
  const first: Extract<VisualPresentationBeat,{kind:"portrait-room"}> = {kind:"portrait-room",roomNumber:null,participants:cast,speech};
  const next = {...first,speech:{...speech,id:"next",playerId:"p5",speaker:"Person 5"}};
  const room = (elapsed:number,reduced=false,previous:string|null="p1") => <PortraitRoom beat={next} previousSpeakerId={previous}
    elapsedMs={elapsed} readingElapsedMs={elapsed} reducedMotion={reduced} controlsInset={0} />;
  // Following live unmounts the outgoing room while waiting for the next accepted line.
  const outgoing=render(<PortraitRoom beat={first} elapsedMs={5000} readingElapsedMs={5000} reducedMotion={false} controlsInset={0} />);
  outgoing.unmount();
  const view=render(room(0));
  const transform=()=>view.container.querySelector<HTMLElement>('[data-room-player="p5"]')!.style.transform;
  const initial=transform();
  expect(initial).toContain("-60px");
  view.rerender(room(325));
  const middle=transform();
  expect(middle).not.toBe(initial);
  view.rerender(room(650));
  const final=transform();
  expect(final).toContain("60px) scale(1)");
  expect(final).not.toBe(middle);
  // Direct seeks land at the authored clock position; rewinding does not replay a CSS timer.
  view.rerender(room(5000));expect(transform()).toBe(final);
  view.rerender(room(325));expect(transform()).toBe(middle);
  view.rerender(room(325));expect(transform()).toBe(middle);
  view.rerender(room(0,true));expect(transform()).toBe(final);
  view.rerender(room(0,false,null));expect(transform()).toBe(final);
  view.rerender(<SampledStageProvider value={{images:{},previousScene:null,previousSpeaker:"p1",firstInScene:false}}>{room(325,false,null)}</SampledStageProvider>);
  expect(transform()).toBe(middle);
});

test("a replay without a winner tableau holds a readable last frame only at the tail", () => {
  const portrait: VisualPresentationBeat = { kind: "portrait", purpose: "Farewell", player: { id: "p1", name: "Arden", persona: "diplomat" }, speech };
  const view = render(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={60_000} holdAtTail reducedMotion />);
  expect(view.getByText(speech.text)).not.toBeNull();
  expect(view.getByRole("img").style.opacity).toBe("1");
  view.rerender(<VisualPresentationFrame beat={{ kind: "house", text: "The House closes." }} rooms={[]} elapsedMs={60_000} holdAtTail reducedMotion />);
  expect(view.getByText("The House closes.")).not.toBeNull();
  expect(view.getByRole("region", { name: "House summary" }).querySelector("[data-speech-page-copy]")?.textContent).toBe("The House closes.");
});

test("winner tableau retains transparent art after a transient image failure", () => {
  const body = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGz4AAAAASUVORK5CYII=";
  const winner: VisualPresentationBeat = { kind: "winner", winner: { id: "w", name: "Winner", persona: "social", status: "alive", shielded: false, fullBodyReferenceUrl: body, avatarUrl: "/winner-head.png" },
    standings: [{ id: "r", name: "Runner-up", persona: "social", status: "alive", shielded: false, avatarUrl: "/runner-head.png", placement: 2, juryMember: false }] };
  const view = render(<VisualPresentationFrame beat={winner} rooms={[]} elapsedMs={0} />);
  expect(view.getByRole("img", { name: "Winner" }).getAttribute("src")).toBe(body);
  view.rerender(<VisualPresentationFrame beat={winner} rooms={[]} elapsedMs={60_000} paused fullscreen reducedMotion />);
  expect(view.getByRole("region", { name: "Final standings" }).style.opacity).not.toBe("0");
  fireEvent.error(view.getByRole("img", { name: "Winner" }));
  expect(view.getByRole("img", { name: "Winner" }).getAttribute("src")).toBe(body);
  expect(view.getByRole("img", { name: "Runner-up" }).getAttribute("src")).toBe("/runner-head.png");
  expect(within(view.getByRole("list", {name: "Place 2"})).getByRole("listitem")).not.toBeNull();
});

test.each([false, true])("room bubbles leave a clear camera interval and hold the scene after hiding (reduced motion: %s)", reducedMotion => {
  const hiddenAt = sceneSpeechDurationMs(speech.text) - SCENE_EXIT_HOLD_MS;
  const view = render(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={SCENE_SPEECH_START_MS} reducedMotion={reducedMotion} paused />);
  expect(view.container.querySelector("[data-speech-bubble]")).toBeNull();
  expect(view.getByRole("img")).not.toBeNull();
  expect(sceneSpeechOpacity(speech.text, SCENE_SPEECH_START_MS + VISUAL_SPEECH_FADE_MS / 2, reducedMotion)).toBe(reducedMotion ? 1 : .5);
  view.rerender(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={SCENE_READ_START_MS} reducedMotion={reducedMotion} paused />);
  expect(view.getByText(speech.text)).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={hiddenAt} reducedMotion={reducedMotion} paused />);
  expect(view.container.querySelector("[data-speech-bubble]")).toBeNull();
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
});

test("missing room images and later published scenes retain the cue's speech timing", () => {
  const portrait: VisualPresentationBeat = { kind: "portrait", purpose: "Conversation", player: { id: "p1", name: "Arden", persona: "diplomat" }, speech };
  const view = render(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={SCENE_READ_START_MS} speechPresentation="scene" paused />);
  expect(view.getByText(speech.text)).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={sceneSpeechDurationMs(speech.text) - SCENE_EXIT_HOLD_MS} speechPresentation="scene" paused />);
  expect(view.queryByText(speech.text)).toBeNull();
  expect(view.getByRole("img").style.opacity).toBe("1");
  view.rerender(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={SOLO_READ_START_MS} speechPresentation="solo" paused />);
  expect(view.getByText(speech.text)).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={soloPresentationDurationMs(speech.text) - SOLO_EXIT_MS + SOLO_SPEECH_FADE_MS} speechPresentation="solo" paused />);
  expect(view.queryByText(speech.text)).toBeNull();
});

test("pinning changes the room but does not restart expired speech", () => {
  const view = render(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={1000} reducedMotion />);
  expect(view.getAllByText(speech.text).length).toBeGreaterThan(0);
  const firstRoom = view.getByRole("region", { name: "Current room" });
  fireEvent.click(view.getByRole("button", { name: "Kitchen corner" }));
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
  loadScene(view.container);
  const secondRoom = view.getByRole("region", { name: "Current room" });
  expect(secondRoom === firstRoom).toBe(true);
  expect(within(secondRoom).queryByText(speech.text) === null).toBe(true);
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-2.png");
  view.rerender(<VisualPresentationFrame beat={{ ...beat, roomLabel: "Quiet Ballots" }} rooms={rooms} elapsedMs={1000} reducedMotion />);
  loadScene(view.container);
  expect(view.queryByRole("navigation", { name: "Mingle rooms" })).toBeNull();
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
  expect(view.getByText(speech.text)).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={sceneSpeechDurationMs(speech.text)} reducedMotion />);
  fireEvent.click(view.getByRole("button", { name: "Follow speaker" }));
  loadScene(view.container);
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
  expect(within(view.getByRole("region", { name: "Current room" })).queryByText(speech.text) === null).toBe(true);
});

test("new-scene dialogue never appears on a retained image during preparation", () => {
  const view = render(<VisualPresentationFrame beat={{ ...beat, sceneId: "scene-3" }} rooms={[]} retainedScene={rooms[0]} elapsedMs={1000} status="preparing" />);
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
  expect(view.queryByText(speech.text)).toBeNull();
  expect(view.getByRole("status").textContent).toContain("Preparing");
});

test("anonymous speech stays unidentified and unanchored", () => {
  const view = render(<VisualPresentationFrame beat={{ ...beat, speech: { ...speech, playerId: null } }} rooms={rooms} elapsedMs={1000} />);
  expect(view.queryByText("Arden")).toBeNull();
  expect(view.getAllByText("Anonymous").length).toBeGreaterThan(0);
});

test("portrait ballot wording is unchanged and expires even with reduced motion", () => {
  const portrait: VisualPresentationBeat = { kind: "portrait", purpose: "Ballot", player: { id: "p1", name: "Arden", persona: "diplomat" }, speech: { ...speech, text: "Eliminate: Mara" } };
  const view = render(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={SOLO_READ_START_MS} reducedMotion paused />);
  expect(view.getByText("Eliminate: Mara")).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={soloPresentationDurationMs(portrait.speech.text)} reducedMotion />);
  expect(view.queryByText("Eliminate: Mara")).toBeNull();
  expect(view.getByRole("img", { name: "Arden" })).not.toBeNull();
});

test("paused seeking leaves the image clear until a click reveals speech", () => {
  const view = render(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={0} paused />);
  expect(view.queryByText(speech.text)).toBeNull();
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
  const portrait: VisualPresentationBeat = { kind: "portrait", purpose: "Conversation", player: { id: "p1", name: "Arden", persona: "diplomat" }, speech };
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={0} paused />);
  expect(view.queryByText(speech.text)).toBeNull();
  expect(view.getByRole("img").style.opacity).toBe("1");
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={SOLO_READ_START_MS} paused />);
  expect(view.getByText(speech.text)).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={soloPresentationDurationMs(speech.text) - SOLO_EXIT_MS + SOLO_SPEECH_FADE_MS} paused />);
  expect(view.queryByText(speech.text)).toBeNull();
  expect(view.getByRole("img").style.opacity).toBe("1");
});

test("solo image stays visible through the speech entrance and exit", () => {
  const portrait: VisualPresentationBeat = { kind: "portrait", purpose: "Ballot", player: { id: "p1", name: "Arden", persona: "diplomat" }, speech };
  const view = render(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={175} paused />);
  expect((view.getByRole("img") as HTMLImageElement).style.opacity).toBe("1");
  expect(view.queryByText(speech.text)).toBeNull();
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={1125} paused />);
  expect((view.getByRole("img") as HTMLImageElement).style.opacity).toBe("1");
  expect(view.container.querySelector("blockquote")?.parentElement?.style.opacity).toBe("0.5");
  view.rerender(<VisualPresentationFrame beat={portrait} rooms={[]} elapsedMs={soloPresentationDurationMs(speech.text) - 175} paused />);
  expect((view.getByRole("img") as HTMLImageElement).style.opacity).toBe("1");
  expect(view.queryByText(speech.text)).toBeNull();
});

test("House uses its logo and preserves full narration on paused seeks and reduced motion", () => {
  const text = "The room waits.\n\n" + "Everyone has something to lose. ".repeat(40);
  const view = render(<VisualPresentationFrame beat={{ kind: "house", text }} rooms={[]} elapsedMs={0} paused />);
  const segment = view.getByRole("region", { name: "House summary" });
  expect(segment.querySelector("[data-speech-page-copy]")?.textContent).toBe(text);
  expect(view.container.innerHTML).toContain(INFLUENCE_ROOMS.lobby);
  expect(view.getByRole("img", { name: "The House" }).getAttribute("src")).toBe("/logo.png");
  view.rerender(<VisualPresentationFrame beat={{ kind: "house", text: null, title: "Mingle" }} rooms={[]} elapsedMs={0} reducedMotion />);
  expect(view.getByRole("heading", { name: "Mingle" })).not.toBeNull();
  expect(view.getByRole("region", { name: "House transition: Mingle" }).style.transform).toBe("none");
});

test("fullscreen forces follow speaker and restores the pinned room on exit", () => {
  const view = render(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={1000} reducedMotion />);
  fireEvent.click(view.getByRole("button", { name: "Kitchen corner" }));
  view.rerender(<VisualPresentationFrame fullscreen beat={beat} rooms={rooms} elapsedMs={1000} reducedMotion />);
  expect(view.queryByRole("navigation", { name: "Mingle rooms" })).toBeNull();
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-1.png");
  expect(view.getByText(speech.text)).not.toBeNull();
  view.rerender(<VisualPresentationFrame beat={beat} rooms={rooms} elapsedMs={1000} reducedMotion />);
  expect(view.getByRole("img").getAttribute("src")).toBe("/scene-2.png");
  expect(within(view.getByRole("region", { name: "Current room" })).queryByText(speech.text) === null).toBe(true);
});


test.each(["Introduction", "Ballot", "Farewell", "Diary", "Conversation"] as const)("%s prefers uncropped full-body art with a speech bubble", (purpose) => {
    const solo: VisualPresentationBeat = { kind: "portrait", purpose, player: { id: "p1", name: "Arden", persona: "diplomat", avatarUrl: "/head.png", fullBodyReferenceUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGz4AAAAASUVORK5CYII=" }, speech };
    const view = render(<VisualPresentationFrame beat={solo} rooms={[]} elapsedMs={SOLO_READ_START_MS} paused fullscreen />);
    expect(view.getByRole("img").getAttribute("src")).toBe(solo.player.fullBodyReferenceUrl!);
    expect(view.getByRole("img").className).toContain("object-contain");
    expect(view.container.querySelector("blockquote")?.textContent).toBe(speech.text);
    expect(view.container.querySelector("video")).toBeNull();
    fireEvent.error(view.getByRole("img"));
    expect(view.getByRole("img").getAttribute("src")).toBe(solo.player.fullBodyReferenceUrl!);
});

test("group shots follow the speaker and a missing character keeps portrait speech over the image", () => {
  const group = { imageUrl: "/group.png", annotatedImageUrl: "", participantIds: ["p1", "p2"], visibleParticipantIds: ["p2"],
    anchors: [{ ...rooms[0]!.anchors[0]!, playerId: "p2" }], pointers: [] };
  const scene: AcceptedVisualScene = { ...rooms[0]!, shots: { mode: "groups", overview: null, groups: [group] } };
  const view = render(<VisualPresentationFrame beat={beat} rooms={[scene]} elapsedMs={SCENE_READ_START_MS} reducedMotion />);
  expect(view.getByAltText("Current conversation scene").getAttribute("src")).toBe("/group.png");
  expect(view.container.querySelector("[data-headshot-fallback]")).not.toBeNull();
  const pointerScene = { ...scene, shots: { ...scene.shots!, groups: [{ ...group, pointers: [{ playerId: "p1", x: .2, y: .5 }] }] } };
  view.rerender(<VisualPresentationFrame beat={beat} rooms={[pointerScene]} elapsedMs={SCENE_READ_START_MS} reducedMotion />);
  expect(view.container.querySelector("[data-headshot-fallback]")).toBeNull();
  const overview = { ...group, imageUrl: "/overview.png" };
  const establishing = { ...scene, shots: { mode: "establishing" as const, overview, groups: [group] } };
  view.rerender(<VisualPresentationFrame beat={beat} rooms={[establishing]} elapsedMs={0} reducedMotion />);
  expect(view.getByAltText("Current conversation scene").getAttribute("src")).toBe("/overview.png");
  view.rerender(<VisualPresentationFrame beat={beat} rooms={[establishing]} elapsedMs={SCENE_READ_START_MS} reducedMotion />);
  expect(view.getByAltText("Current conversation scene").getAttribute("src")).toBe("/group.png");
  const nextBeat: VisualPresentationBeat = { kind: "scene", sceneId: scene.id, roomId: scene.roomId, speech: { ...speech, id: "next-speaker" } };
  view.rerender(<VisualPresentationFrame beat={nextBeat} rooms={[establishing]} elapsedMs={0} reducedMotion />);
  expect(view.getByAltText("Current conversation scene").getAttribute("src")).toBe("/group.png");
});


test("silent character focus selects their panel without inventing a speech bubble", () => {
  const shot = (playerId: string) => ({ imageUrl: `/${playerId}.png`, annotatedImageUrl: "", participantIds: [playerId], visibleParticipantIds: [playerId], pointers: [], anchors: [{ playerId, label: 1, head: { x: .5, y: .3, width: .1, height: .1 }, confidence: "clear" as const }] });
  const scene = { ...rooms[0]!, shots: { mode: "groups" as const, overview: null, groups: [shot("p1"), shot("p2")] } };
  const view = render(<VisualSceneView scene={scene} speech={null} focusPlayerId="p2" elapsedMs={1000} reducedMotion />);
  expect(view.container.querySelector('[data-speech-bubble]')).toBeNull();
  expect(Array.from(view.container.querySelectorAll("img")).some(image => image.getAttribute("src") === "/p2.png")).toBe(true);
});

test("static Influence settings follow numbered rooms and typed ballot purpose", () => {
  const cast = [{id:"p1",name:"Arden",persona:"social"}];
  const frame = (selected: VisualPresentationBeat) => <VisualPresentationFrame beat={selected} rooms={[]} elapsedMs={SCENE_READ_START_MS} reducedMotion />;
  const view = render(frame({kind:"portrait-room",roomNumber:null,participants:cast,speech}));
  const background = () => view.container.querySelector("[data-room-backdrop]")?.getAttribute("data-room-backdrop");
  expect(background()).toBe("/visual/influence/rooms-v1/lobby.jpg");
  for (let roomNumber=1; roomNumber<=5; roomNumber++) {
    view.rerender(frame({kind:"portrait-room",roomNumber,participants:cast,speech}));
    expect(background()).toBe(`/visual/influence/rooms-v1/mingle-${roomNumber}.jpg`);
  }
  const portrait: Extract<VisualPresentationBeat,{kind:"portrait"}> = {kind:"portrait",purpose:"Introduction",player:cast[0]!,speech};
  view.rerender(frame(portrait));
  expect(background()).toBe("/visual/influence/rooms-v1/lobby.jpg");
  view.rerender(frame({...portrait,purpose:"Ballot",ballotPurpose:"empower",caption:"Vote to eliminate"}));
  expect(background()).toBe("/visual/influence/rooms-v1/empower.jpg");
  view.rerender(frame({...portrait,purpose:"Ballot",ballotPurpose:"council",caption:"Vote to empower"}));
  expect(background()).toBe("/visual/influence/rooms-v1/council.jpg");
  for (const purpose of ["Decision","Night decision","Introduction","Retrospective","Ballot","Diary","Farewell","Conversation","Plea"] as const) {
    view.rerender(frame({...portrait,purpose}));
    expect(background()).toMatch(/^\/visual\/influence\/rooms-v1\//);
    expect(view.container.innerHTML).not.toContain("solo-studio-backdrop");
  }
  view.rerender(frame(beat));
  expect(background()).toBeUndefined();
});

test("a confirmed 404 allows a full-body fallback, but a reload selects transparent art again", async () => {
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
  const solo: VisualPresentationBeat = { kind: "portrait", purpose: "Introduction", player: { id: "p1", name: "Arden", persona: "diplomat", avatarUrl: "/head.png", fullBodyReferenceUrl: "/characters/saved.png" }, speech };
  const view = render(<VisualPresentationFrame beat={solo} rooms={[]} elapsedMs={SOLO_READ_START_MS} paused />);
  await act(async () => { fireEvent.error(view.getByRole("img")); });
  expect(view.getByRole("img").getAttribute("src")).toBe("/head.png");
  view.unmount();
  const reloaded = render(<VisualPresentationFrame beat={solo} rooms={[]} elapsedMs={SOLO_READ_START_MS} paused />);
  expect(reloaded.getByRole("img").getAttribute("src")).toBe("/characters/saved.png");
});

test("self-painting beats own the stage backdrop while transparent beats keep the root room", () => {
  const player = { id: "p1", name: "Arden", persona: "social" };
  const owns = (beat: VisualPresentationBeat) => presentationBeatOwnsBackdrop(beat);
  expect(owns({ kind: "canonical-result", headline: "Done", detail: "Detail", players: [player] })).toBe(true);
  expect(owns({ kind: "elimination-result", player })).toBe(true);
  expect(owns({ kind: "house-result", text: "House", result: { kind: "elimination-result", player } })).toBe(true);
  expect(owns({ kind: "portrait-room", roomNumber: null, participants: [player], speech })).toBe(true);
  expect(owns({ kind: "portrait", purpose: "Introduction", player, speech })).toBe(true);
  expect(owns({ kind: "house", text: "House" })).toBe(true);
  expect(owns({ kind: "house", text: null, backgroundUrl: "/room.jpg" })).toBe(true);
  expect(owns({ kind: "house", text: null })).toBe(false);
  expect(owns({ kind: "anonymous", speech })).toBe(false);
  // A composed result stage still contains exactly one room backdrop.
  const view = render(<VisualPresentationFrame beat={{ kind: "canonical-result", headline: "Done", detail: "Detail", players: [player] }} rooms={[]} elapsedMs={0} reducedMotion />);
  expect(view.container.querySelectorAll("[data-room-backdrop]")).toHaveLength(1);
});

test("recorded House captions never remove the result, affected cast, or scenery", () => {
  const result:VisualPresentationBeat={kind:"house-result",text:"Accepted historical narration.",result:{kind:"elimination-result",player:{id:"p1",name:"Arden",persona:"",avatarUrl:"/arden.png"},counts:[{name:"Arden",votes:4}]}};
  const view=render(<VisualPresentationFrame beat={result} rooms={[]} elapsedMs={1200} hideHouseNarration fullscreen />);
  expect(view.container.querySelector("[data-result-stage]")).not.toBeNull();
  expect(view.container.querySelector("[data-room-backdrop]")).not.toBeNull();
  expect(view.container.textContent).toContain("Arden leaves the game");
  expect(view.container.textContent).toContain("Arden: 4");
  expect(view.container.textContent).toContain("Accepted historical narration.");
  expect(view.container.querySelectorAll("[data-house-message]")).toHaveLength(1);
  expect(view.getByRole("img",{name:"The House"})).toBeDefined();
  view.rerender(<VisualPresentationFrame beat={result} rooms={[]} elapsedMs={1200} hideHouseNarration naturalHouseMessages={false} fullscreen />);
  expect(view.container.textContent).not.toContain("Accepted historical narration.");
  view.rerender(<VisualPresentationFrame beat={{kind:"house",text:"Accepted historical narration.",backgroundUrl:"/missing-room.jpg"}} rooms={[]} elapsedMs={1200} hideHouseNarration fullscreen />);
  expect(view.container.querySelector("[data-room-backdrop]")).not.toBeNull();
  fireEvent.error(view.container.querySelector('[data-room-backdrop] img')!);
  expect(view.container.querySelector("[data-room-backdrop]")?.getAttribute("data-room-backdrop")).toBe("/visual/influence/rooms-v1/lobby.jpg");
});

test("complete frozen room art composes full bodies on the portrait-room plate and incomplete art keeps portraits", () => {
  const beat: Extract<VisualPresentationBeat,{kind:"portrait-room"}> = {kind:"portrait-room",roomNumber:2,participants:[
    {id:"a",name:"Arden",persona:"",fullBodyReferenceUrl:"/a-body.png",headRectangle:{x:.4,y:.04,width:.2,height:.16}},
    {id:"b",name:"Marlow",persona:"",fullBodyReferenceUrl:"/b-body.png"}],speech:{id:"speech",playerId:"a",speaker:"Arden",text:"Let us talk."}};
  const images = {"/a-body.png":{width:600,height:900},"/b-body.png":{width:600,height:900},[INFLUENCE_ROOMS.mingle[1]]:{width:1600,height:900}};
  const view = render(<SampledStageProvider value={{images,previousScene:null,previousSpeaker:null,firstInScene:true}}>
    <VisualPresentationFrame beat={beat} rooms={[]} elapsedMs={1200} reducedMotion controlsInset={0}/>
  </SampledStageProvider>);
  expect(view.container.querySelector("[data-composed-room]")).not.toBeNull();
  expect(view.container.querySelector("[data-portrait-room]")).toBeNull();
  expect(view.container.querySelector("[data-room-backdrop]")?.getAttribute("data-room-backdrop")).toBe(INFLUENCE_ROOMS.mingle[1]);
  expect([...view.container.querySelectorAll("[data-room-player]")].map(image=>image.getAttribute("src"))).toEqual(["/a-body.png","/b-body.png"]);
  view.rerender(<VisualPresentationFrame beat={{...beat,participants:[beat.participants[0]!,{...beat.participants[1]!,fullBodyReferenceUrl:null}]}} rooms={[]} elapsedMs={1200} controlsInset={0}/>);
  expect(view.container.querySelector("[data-composed-room]")).toBeNull();
  expect(view.container.querySelector("[data-portrait-room]")).not.toBeNull();
});

test("a new composed Mingle room keeps the previous room visible until its background loads", () => {
  const participants=[{id:"a",name:"Arden",persona:"",fullBodyReferenceUrl:"/a.png"},{id:"b",name:"Marlow",persona:"",fullBodyReferenceUrl:"/b.png"}];
  const images={"/a.png":{width:400,height:900},"/b.png":{width:400,height:900},"/room-a.jpg":{width:1600,height:900}};
  const composition={...composeRoomCast(participants,images),fitCast:true};
  const scene=(imageUrl:string):AcceptedVisualScene=>({id:imageUrl,roomId:"mingle-1",version:1,imageUrl,annotatedImageUrl:"",participantIds:["a","b"],anchors:composition.cast.map((player,index)=>({playerId:player.id,label:index+1,confidence:"clear" as const,head:player.head}))});
  const readiness:boolean[]=[];
  const draw=(url:string)=><SampledStageProvider value={{images,previousScene:null,previousSpeaker:null,firstInScene:false}}><VisualSceneView scene={scene(url)} composition={composition} speech={{id:url,playerId:"a",speaker:"Arden",text:"Hello."}} elapsedMs={1200} onReadyChange={ready=>readiness.push(ready)}/></SampledStageProvider>;
  const view=renderReact(draw("/room-a.jpg"));
  expect(readiness.at(-1)).toBe(true);
  view.rerender(draw("/room-b.jpg"));
  expect(view.container.querySelector("[data-scene-loading]")).not.toBeNull();
  expect(readiness.at(-1)).toBe(false);
  expect(view.container.querySelectorAll("[data-retained-room] img[src$='.png']")).toHaveLength(2);
  expect(view.container.querySelector("[data-speech-bubble]")).toBeNull();
  loadScene(view.container);
  expect(readiness.at(-1)).toBe(true);
  expect(view.container.querySelector("[data-retained-room]")).toBeNull();
});

test("a solo shot holds readiness until its new character image loads",()=>{
 const readiness:boolean[]=[];
 const beat:VisualPresentationBeat={kind:"portrait",purpose:"Ballot",player:{id:"a",name:"Arden",persona:"",fullBodyReferenceUrl:"/a.png"},speech:{id:"vote",playerId:"a",speaker:"Arden",text:"Marlow"}};
 const view=render(<VisualPresentationFrame beat={beat} rooms={[]} elapsedMs={1000} onSceneReadyChange={ready=>readiness.push(ready)}/>);
 expect(readiness.at(-1)).toBe(false);
 const image=view.container.querySelector<HTMLImageElement>("[data-solo-portrait]")!;
 Object.defineProperties(image,{naturalWidth:{configurable:true,value:400},naturalHeight:{configurable:true,value:900}});
 fireEvent.load(image);
 expect(readiness.at(-1)).toBe(true);
});

test.each([2,8,12])("composed %i-player cast fits the floor and retains image aspect ratios", count => {
  const participants = Array.from({length:count},(_,index)=>({id:String(index),name:`Player ${index}`,persona:"",fullBodyReferenceUrl:`/body-${index}.png`,headRectangle:{x:.4,y:.04,width:.2,height:.16}}));
  const images = Object.fromEntries(participants.map((player,index)=>[player.fullBodyReferenceUrl,{width:400 + index * 10,height:900}]));
  const composition = composeRoomCast(participants,images);
  expect(composition.ready).toBe(true);
  expect(composition.cast.map(player=>player.id)).toEqual(participants.map(player=>player.id));
  for (const player of composition.cast) {
    expect(player.frame.left).toBeGreaterThanOrEqual(0);
    expect(player.frame.top).toBeGreaterThanOrEqual(0);
    expect(player.frame.left+player.frame.width).toBeLessThanOrEqual(composition.width);
    expect(player.frame.top+player.frame.height).toBeLessThanOrEqual(composition.height);
    expect(player.frame.width/player.frame.height).toBeCloseTo(images[player.source]!.width/images[player.source]!.height);
  }
  expect(composeRoomCast(participants,{}).ready).toBe(false);
});

test("eight-player staggered rooms keep realistic human scale in a true 16:9 hall without parallax drift", () => {
  const participants = Array.from({length:8},(_,index)=>({id:String(index),name:`Player ${index}`,persona:"",fullBodyReferenceUrl:"/body.png"}));
  const room = composeRoomCast(participants,{"/body.png":{width:400,height:900}});
  const {cast} = room;
  expect(room.width).toBe(1600);
  expect(room.height).toBe(900);
  const center = (player: typeof cast[number]) => player.frame.left + player.frame.width / 2;
  for (let index=0; index<4; index++) {
    const back = cast[index]!, front = cast[index+4]!;
    // Both rows stay realistically human-sized (~51% back, ~58% front)
    expect(back.frame.height / room.height).toBeGreaterThanOrEqual(.5);
    expect(front.frame.height / room.height).toBeGreaterThanOrEqual(.56);
    expect(front.frame.height).toBeGreaterThan(back.frame.height);
    // Front row staggers cleanly between back-row gaps
    expect(Math.abs(center(front) - center(back))).toBeGreaterThan(100);
    expect(back.frame.top + back.frame.height).toBeLessThan(front.frame.top + front.frame.height);
  }
});

test.each([[1280,720],[640,360],[390,700],[360,200]])("responsive cast feet stay on the room floor at %i by %i",(width,height)=>{
  const participants=Array.from({length:8},(_,index)=>({id:String(index),name:`Player ${index}`,persona:"",fullBodyReferenceUrl:"/body.png"}));
  const room=composeRoomCast(participants,{"/body.png":{width:600,height:900}},{width,height});
  for(const player of room.cast) {
    const floor=(player.frame.top+player.frame.height)/room.height;
    expect(floor).toBeGreaterThanOrEqual(.84);
    expect(floor).toBeLessThanOrEqual(.95);
  }
});

test("small composed rooms on narrow portrait viewports stand players on the floor", () => {
  const participants = [
    {id:"a",name:"Arden",persona:"",fullBodyReferenceUrl:"/a.png"},
    {id:"b",name:"Marlow",persona:"",fullBodyReferenceUrl:"/b.png"},
  ];
  const room = composeRoomCast(participants, {"/a.png":{width:600,height:900},"/b.png":{width:600,height:900}}, {width:390,height:700});
  for (const player of room.cast) {
    const floor = (player.frame.top + player.frame.height) / room.height;
    expect(floor).toBeGreaterThanOrEqual(.9);
    expect(floor).toBeLessThanOrEqual(.95);
  }
});

test("a paused composed-room seek matches a fresh frame instead of panning from the previous speaker", () => {
  const prototype = dom.HTMLElement.prototype;
  const dimensions = new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
  try {
    Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>390});
    Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>700});
    const participants = [{id:"a",name:"Arden",persona:"",fullBodyReferenceUrl:"/a.png"},{id:"b",name:"Marlow",persona:"",fullBodyReferenceUrl:"/b.png"}];
    const draw = (id:string,revision:number) => <VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:1,participants,
      speech:{id,playerId:id,speaker:id,text:"Our next contribution."}}} rooms={[]} paused elapsedMs={100} navigationRevision={revision} controlsInset={0}/>;
    const ready = (container:HTMLElement) => {
      for (const image of container.querySelectorAll<HTMLImageElement>("[data-composed-preload]")) {
        Object.defineProperties(image,{naturalWidth:{configurable:true,value:600},naturalHeight:{configurable:true,value:900}});
        fireEvent.load(image);
      }
    };
    const view = render(draw("a",0)); ready(view.container);
    const left = () => JSON.stringify(Array.from(view.container.querySelectorAll<HTMLElement>("[data-room-player]")).map(player=>player.dataset.roomPlayer));
    const initial = left();
    view.rerender(draw("b",1));
    const sought = left();
    expect(sought).toBe(initial);
    view.unmount();
    const fresh = render(draw("b",1)); ready(fresh.container);
    expect(JSON.stringify(Array.from(fresh.container.querySelectorAll<HTMLElement>("[data-room-player]")).map(player=>player.dataset.roomPlayer))).toBe(sought);
  } finally {
    cleanup();
    for (const [key,descriptor] of dimensions) {
      if (descriptor) Object.defineProperty(prototype,key,descriptor);
      else Reflect.deleteProperty(prototype,key);
    }
  }
});

test.each([0,100,225,449,450])("Influence room picture at %i ms matches sampled exports on cold load and paused seeks", elapsedMs => {
  const prototype = dom.HTMLElement.prototype;
  const dimensions = new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
  try {
    Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>390});
    Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>700});
    const participants = [{id:"a",name:"Arden",persona:"",fullBodyReferenceUrl:"/a.png"},{id:"b",name:"Marlow",persona:"",fullBodyReferenceUrl:"/b.png"}];
    const images = {"/a.png":{width:600,height:900},"/b.png":{width:600,height:900},[INFLUENCE_ROOMS.lobby]:{width:1600,height:900}};
    const frame = (paused:boolean,revision:number) => <VisualPresentationFrame previousSpeakerId="a" beat={{kind:"portrait-room",roomNumber:null,roomLabel:"Lobby",participants,
      speech:{id:"next",playerId:"b",speaker:"Marlow",text:"Our next contribution."}}} rooms={[]} paused={paused} elapsedMs={elapsedMs} navigationRevision={revision} controlsInset={0}/>;
    const ready = (container:HTMLElement) => {
      for(const image of container.querySelectorAll<HTMLImageElement>("[data-composed-preload], [data-scene-preload]")) {
        const size=images[image.getAttribute("src") as keyof typeof images]!;
        Object.defineProperties(image,{naturalWidth:{configurable:true,value:size.width},naturalHeight:{configurable:true,value:size.height}});
        fireEvent.load(image);
      }
    };
    const camera = (container:HTMLElement) => JSON.stringify(Array.from(container.querySelectorAll<HTMLElement>("[data-room-player]")).map(player=>[player.dataset.roomPlayer,player.querySelector("img")?.getAttribute("src")]));
    const exported = render(<SampledStageProvider value={{images,previousScene:null,previousSpeaker:"a",firstInScene:false}}>{frame(false,0)}</SampledStageProvider>);
    const expected = camera(exported.container); exported.unmount();
    const viewer = render(frame(false,0)); ready(viewer.container);
    expect(camera(viewer.container)).toBe(expected);
    viewer.rerender(frame(true,1));
    expect(camera(viewer.container)).toBe(expected);
    viewer.unmount();
    const sought=render(frame(true,2));ready(sought.container);
    expect(camera(sought.container)).toBe(expected);
  } finally {
    cleanup();
    for(const [key,descriptor] of dimensions){if(descriptor)Object.defineProperty(prototype,key,descriptor);else Reflect.deleteProperty(prototype,key);}
  }
});

test.each([[390,700],[360,240],[640,360],[640,700]])("crowded composed rooms retain the complete cast at %i by %i", (width,height) => {
  const prototype=dom.HTMLElement.prototype;
  const dimensions=new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
  try {
    Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>width});
    Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>height});
    const participants=Array.from({length:width===640 ? 12 : 8},(_,index)=>({id:String(index),name:`Player ${index}`,persona:"",fullBodyReferenceUrl:"/body.png"}));
    const images={"/body.png":{width:400,height:900},[INFLUENCE_ROOMS.lobby]:{width:1600,height:900}};
    for(const paginateLargeCast of [false,true]) {
    const view=render(<SampledStageProvider value={{images,previousScene:null,previousSpeaker:null,firstInScene:true}}><VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:null,roomLabel:"Lobby",paginateLargeCast:paginateLargeCast ? true : undefined,participants,
      speech:{id:"crowd",playerId:"0",speaker:"Player 0",text:"Let us hear everyone."}}} rooms={[]} elapsedMs={1000} controlsInset={0}/></SampledStageProvider>);
    if (participants.length === 12) {
      expect(view.container.querySelector("[data-paginated-portrait-room]")).toBeNull();
      const cast = [...view.container.querySelectorAll<HTMLImageElement>("[data-room-player]")];
      expect(cast.map(player=>player.dataset.roomPlayer)).toEqual(participants.map(player=>player.id));
      expect(view.container.querySelectorAll("[data-room-player-name]")).toHaveLength(0);
      expect(view.container.querySelector('[data-room-player="0"]')?.getAttribute("data-active-speaker")).toBe("true");
      expect(view.container.querySelector("[data-speech-caret]")).not.toBeNull();
      expect(view.container.querySelector("[data-speaker-connector]")).toBeNull();
      view.unmount();
      continue;
    }
    expect(view.container.querySelector("[data-paginated-portrait-room]")).toBeNull();
    const bodies=view.container.querySelectorAll<HTMLImageElement>("[data-room-player]");
    expect(bodies).toHaveLength(8);
    expect(view.container.querySelectorAll("[data-room-player-name]")).toHaveLength(0);
    expect(Array.from(bodies).map(body=>body.getAttribute("data-room-player"))).toEqual(participants.slice(0,8).map(player=>player.id));
    for(const body of bodies)expect(body.getAttribute("src")).toBe("/body.png");
    view.unmount();
    }
  } finally {
    cleanup();
    for(const [key,descriptor] of dimensions){if(descriptor)Object.defineProperty(prototype,key,descriptor);else Reflect.deleteProperty(prototype,key);}
  }
});

test("compact full-body rooms keep full-bleed backdrop (no black bar) while feet stay above transport inset",()=>{
 const prototype=dom.HTMLElement.prototype;
 const dimensions=new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
 try {
  Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>390});
  Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>700});
  const participants=Array.from({length:8},(_,index)=>({id:String(index),name:`P${index}`,persona:"",fullBodyReferenceUrl:"/body.png"}));
  const view=render(<SampledStageProvider value={{images:{"/body.png":{width:400,height:900}},previousScene:null,previousSpeaker:null,firstInScene:true}}><VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:null,roomLabel:"Lobby",participants,speech:{id:"inset",playerId:"0",speaker:"P0",text:"Yes."}}} rooms={[]} elapsedMs={2000} controlsInset={140}/></SampledStageProvider>);
  // Zero paddingBottom black bar on the room container; backdrop bleeds full height
  expect(view.container.querySelector<HTMLElement>("[data-composed-room]")?.style.paddingBottom).toBe("");
  const players=[...view.container.querySelectorAll<HTMLElement>("[data-room-player]")];
  expect(players).toHaveLength(8);
  // Every cast member's feet stay strictly above the 140px transport inset (700 - 140 = 560)
  for (const player of players) {
    const bottom = parseFloat(player.style.top) + parseFloat(player.style.height);
    expect(bottom).toBeLessThanOrEqual(560.5);
  }
 }finally {cleanup();for(const [key,descriptor]of dimensions){if(descriptor)Object.defineProperty(prototype,key,descriptor);else Reflect.deleteProperty(prototype,key);}}
});

test.each([[1280,720],[640,360],[390,700],[360,240]])("large Mingle keeps realistic staggered scale and pans horizontally on narrow viewports at %i by %i",(width,height)=>{
 const prototype=dom.HTMLElement.prototype;
 const dimensions=new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
 try {
  Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>width});
  Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>height});
  const participants=Array.from({length:12},(_,index)=>({id:String(index),name:`Player ${index}`,persona:"",fullBodyReferenceUrl:"/body.png"}));
  const images={"/body.png":{width:400,height:900},[INFLUENCE_ROOMS.mingle[0]]:{width:1600,height:900}};
  const draw=(speaker:string)=><SampledStageProvider value={{images,previousScene:null,previousSpeaker:null,firstInScene:true}}><VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:1,roomLabel:"Mingle · Room 1",participants,speech:{id:speaker,playerId:speaker,speaker:`Player ${speaker}`,text:"Let us hear everyone."}}} rooms={[]} elapsedMs={1200} controlsInset={0}/></SampledStageProvider>;
  const view=render(draw("0"));
  const readPlayers=()=>[...view.container.querySelectorAll<HTMLImageElement>("[data-room-player]")].map(player=>({id:player.dataset.roomPlayer!,left:parseFloat(player.style.left),top:parseFloat(player.style.top),width:parseFloat(player.style.width),height:parseFloat(player.style.height)}));
  const atZero=readPlayers();
  expect(atZero).toHaveLength(12);
  expect(view.container.querySelectorAll("[data-room-player-name]")).toHaveLength(0);
  expect(view.container.querySelector("[data-speech-caret]")).not.toBeNull();
  expect(view.container.querySelector("[data-speaker-connector]")).toBeNull();
  // Active speaker 0 (back row) stays realistically sized (~48%+ of stage height) and framed in view
  expect(atZero[0]!.height).toBeGreaterThanOrEqual(height * .46);
  expect(atZero[0]!.left).toBeGreaterThanOrEqual(-1);
  expect(atZero[0]!.left + atZero[0]!.width).toBeLessThanOrEqual(width + 1);
  // Switch to player 11 (far right front row): framed cleanly in view, panning horizontally on narrow viewports
  view.rerender(draw("11"));
  const atEleven=readPlayers();
  expect(atEleven[11]!.height).toBeGreaterThanOrEqual(height * .52);
  expect(atEleven[11]!.left).toBeGreaterThanOrEqual(-1);
  expect(atEleven[11]!.left + atEleven[11]!.width).toBeLessThanOrEqual(width + 1);
  if (width / height < 16 / 9) {
    expect(atEleven[0]!.left).toBeLessThan(atZero[0]!.left);
  }
  expect(atEleven[11]!.left - atEleven[0]!.left).toBeCloseTo(atZero[11]!.left - atZero[0]!.left, 2);
  expect(view.container.querySelector('[data-room-player="11"]')?.getAttribute("data-active-speaker")).toBe("true");
 }finally {cleanup();for(const [key,descriptor]of dimensions){if(descriptor)Object.defineProperty(prototype,key,descriptor);else Reflect.deleteProperty(prototype,key);}}
});

test("a very short large room pans to the speaker at realistic scale without slicing the cast into pages",()=>{
 const prototype=dom.HTMLElement.prototype;
 const dimensions=new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
 try {
  Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>360});
  Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>200});
  const participants=Array.from({length:12},(_,index)=>({id:String(index),name:`Player ${index}`,persona:"",fullBodyReferenceUrl:"/body.png"}));
  const images={"/body.png":{width:400,height:900},[INFLUENCE_ROOMS.lobby]:{width:1600,height:900}};
  const view=render(<SampledStageProvider value={{images,previousScene:null,previousSpeaker:null,firstInScene:true}}><VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:null,roomLabel:"Lobby",participants,speech:{id:"speech",playerId:"5",speaker:"Player 5",text:"Let us hear everyone."}}} rooms={[]} elapsedMs={1800} controlsInset={0}/></SampledStageProvider>);
  expect(view.container.querySelectorAll("[data-room-player-name]")).toHaveLength(0);
  const active = view.container.querySelector<HTMLImageElement>('[data-room-player="5"]')!;
  expect(parseFloat(active.style.height)).toBeGreaterThanOrEqual(200 * .46);
  expect(parseFloat(active.style.left)).toBeGreaterThanOrEqual(-1);
  expect(parseFloat(active.style.left) + parseFloat(active.style.width)).toBeLessThanOrEqual(361);
 }finally {cleanup();for(const [key,descriptor]of dimensions){if(descriptor)Object.defineProperty(prototype,key,descriptor);else Reflect.deleteProperty(prototype,key);}}
});

test("large Lobby without full-body art retains the circular gallery and original caption timing",()=>{
 const participants=Array.from({length:12},(_,index)=>({id:String(index),name:`P${index}`,persona:""}));
 const view=render(<VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:null,roomLabel:"Lobby",participants,speech:{id:"fallback",playerId:"0",speaker:"P0",text:"Yes."}}} rooms={[]} elapsedMs={6000} controlsInset={0}/>);
 expect(view.container.querySelector("[data-paginated-portrait-room]")).toBeNull();
 expect(view.container.querySelectorAll("[data-thinking-camera] [data-room-player]")).toHaveLength(12);
 expect(view.container.querySelector("[data-speech-bubble]")).toBeNull();
});

test("portrait-only galleries keep their original speaker-to-speaker ring rotation",()=>{
 const prototype=dom.HTMLElement.prototype;
 const dimensions=new Map(["clientWidth","clientHeight"].map(key=>[key,Object.getOwnPropertyDescriptor(prototype,key)]));
 try {
  Object.defineProperty(prototype,"clientWidth",{configurable:true,get:()=>1280});Object.defineProperty(prototype,"clientHeight",{configurable:true,get:()=>720});
  const participants=Array.from({length:4},(_,index)=>({id:String(index),name:`P${index}`,persona:""}));
  const frame=(playerId:string,elapsedMs:number)=><VisualPresentationFrame beat={{kind:"portrait-room",roomNumber:null,roomLabel:"Lobby",participants,speech:{id:playerId,playerId,speaker:`P${playerId}`,text:"Yes."}}} rooms={[]} elapsedMs={elapsedMs} controlsInset={0}/>;
  const transforms=(container:HTMLElement)=>Array.from(container.querySelectorAll<HTMLElement>("[data-room-player]")).map(node=>node.style.transform);
  const view=render(frame("0",1000)),before=transforms(view.container);
  view.rerender(frame("1",0));expect(transforms(view.container)).toEqual(before);
  view.rerender(frame("1",650));expect(transforms(view.container)).not.toEqual(before);
 }finally {cleanup();for(const [key,descriptor]of dimensions){if(descriptor)Object.defineProperty(prototype,key,descriptor);else Reflect.deleteProperty(prototype,key);}}
});

test("outgoing solo cross-dissolve preserves narrow full-body speech-space geometry without jumping", () => {
  const prototype = dom.HTMLElement.prototype;
  const dimensions = new Map(["clientWidth", "clientHeight"].map(key => [key, Object.getOwnPropertyDescriptor(prototype, key)]));
  try {
    Object.defineProperty(prototype, "clientWidth", { configurable: true, get: () => 390 });
    Object.defineProperty(prototype, "clientHeight", { configurable: true, get: () => 700 });
    const intro1: VisualPresentationBeat = {
      kind: "portrait",
      purpose: "Introduction",
      player: { id: "p1", name: "Lyra", persona: "", fullBodyReferenceUrl: "/body-lyra.webp" },
      speech: { id: "1", playerId: "p1", speaker: "Lyra", text: "First introduction line." },
    };
    const intro2: VisualPresentationBeat = {
      kind: "portrait",
      purpose: "Introduction",
      player: { id: "p2", name: "Rex", persona: "", fullBodyReferenceUrl: "/body-rex.webp" },
      speech: { id: "2", playerId: "p2", speaker: "Rex", text: "Second introduction line." },
    };

    const settledView = render(<VisualPresentationFrame beat={intro1} rooms={[]} elapsedMs={1500} controlsInset={0} />);
    const settledImg = settledView.container.querySelector<HTMLImageElement>("[data-solo-portrait]")!;
    Object.defineProperty(settledImg, "naturalWidth", { configurable: true, value: 1024 });
    Object.defineProperty(settledImg, "naturalHeight", { configurable: true, value: 1536 });
    fireEvent.load(settledImg);
    const activeRect = { top: settledImg.style.top, height: settledImg.style.height, width: settledImg.style.width };
    cleanup();

    const dissolveView = render(<VisualPresentationFrame beat={intro2} previousBeat={intro1} rooms={[]} elapsedMs={200} controlsInset={0} />);
    const outgoingLayer = dissolveView.container.querySelector<HTMLElement>("[data-stage-dissolve-outgoing]")!;
    const outgoingImg = outgoingLayer.querySelector<HTMLImageElement>("[data-solo-portrait]")!;
    Object.defineProperty(outgoingImg, "naturalWidth", { configurable: true, value: 1024 });
    Object.defineProperty(outgoingImg, "naturalHeight", { configurable: true, value: 1536 });
    fireEvent.load(outgoingImg);

    expect(outgoingLayer.querySelector("[data-speech-bubble]")).toBeNull();
    expect({ top: outgoingImg.style.top, height: outgoingImg.style.height, width: outgoingImg.style.width }).toEqual(activeRect);
  } finally {
    cleanup();
    for (const [key, descriptor] of dimensions) {
      if (descriptor) Object.defineProperty(prototype, key, descriptor);
      else Reflect.deleteProperty(prototype, key);
    }
  }
});

test("outgoing Visual Mode grouped scene dissolve hides speech while preserving the outgoing speaker's shot", () => {
  const groupedScene: AcceptedVisualScene = {
    id: "scene-mingle-1",
    roomId: "mingle-1",
    version: 1,
    imageUrl: "/scenes/group-0.webp",
    annotatedImageUrl: "",
    participantIds: ["p1", "p2", "p3", "p4"],
    anchors: [
      { playerId: "p1", label: 1, confidence: "clear", head: { x: 0.2, y: 0.2, width: 0.1, height: 0.15 } },
      { playerId: "p2", label: 2, confidence: "clear", head: { x: 0.7, y: 0.2, width: 0.1, height: 0.15 } },
    ],
    shots: {
      mode: "groups",
      overview: null,
      groups: [
        {
          imageUrl: "/scenes/group-0.webp",
          annotatedImageUrl: "",
          participantIds: ["p1", "p2", "p3", "p4"],
          visibleParticipantIds: ["p1", "p2"],
          pointers: [],
          anchors: [
            { playerId: "p1", label: 1, confidence: "clear", head: { x: 0.2, y: 0.2, width: 0.1, height: 0.15 } },
            { playerId: "p2", label: 2, confidence: "clear", head: { x: 0.7, y: 0.2, width: 0.1, height: 0.15 } },
          ],
        },
        {
          imageUrl: "/scenes/group-1.webp",
          annotatedImageUrl: "",
          participantIds: ["p1", "p2", "p3", "p4"],
          visibleParticipantIds: ["p3", "p4"],
          pointers: [],
          anchors: [
            { playerId: "p3", label: 3, confidence: "clear", head: { x: 0.3, y: 0.2, width: 0.1, height: 0.15 } },
            { playerId: "p4", label: 4, confidence: "clear", head: { x: 0.7, y: 0.2, width: 0.1, height: 0.15 } },
          ],
        },
      ],
    },
  };
  const outgoingSceneBeat: VisualPresentationBeat = {
    kind: "scene",
    sceneId: "scene-mingle-1",
    roomId: "mingle-1",
    speech: { id: "s1", playerId: "p3", speaker: "Vera", text: "OUTGOING_SCENE_LINE_MUST_STAY_HIDDEN" },
  };
  const nextIntroBeat: VisualPresentationBeat = {
    kind: "portrait",
    purpose: "Decision",
    player: { id: "p1", name: "Lyra", persona: "", fullBodyReferenceUrl: "/body-lyra.webp" },
    speech: { id: "s2", playerId: "p1", speaker: "Lyra", text: "Next phase." },
  };
  const images = {
    "/scenes/group-0.webp": { width: 1280, height: 720 },
    "/scenes/group-1.webp": { width: 1280, height: 720 },
  };
  const view = render(
    <SampledStageProvider value={{ images, previousScene: null, previousSpeaker: null, firstInScene: true }}>
      <VisualPresentationFrame
        beat={nextIntroBeat}
        rooms={[]}
        previousBeat={outgoingSceneBeat}
        previousRooms={[groupedScene]}
        elapsedMs={200}
        controlsInset={0}
      />
    </SampledStageProvider>,
  );
  const outgoingLayer = view.container.querySelector<HTMLElement>("[data-stage-dissolve-outgoing]")!;
  expect(outgoingLayer).not.toBeNull();
  expect(outgoingLayer.textContent).not.toContain("OUTGOING_SCENE_LINE_MUST_STAY_HIDDEN");
  expect(outgoingLayer.querySelector("[data-speech-bubble]")).toBeNull();
  const sceneLayerSources = Array.from(outgoingLayer.querySelectorAll<HTMLImageElement>("[data-scene-layer] img")).map(img => img.getAttribute("src"));
  expect(sceneLayerSources).toEqual(["/scenes/group-1.webp"]);
});
