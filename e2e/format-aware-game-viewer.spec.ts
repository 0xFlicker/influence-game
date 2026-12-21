import { Phase } from "../packages/engine/src/types";
import {execFileSync} from "node:child_process";
import {writeFile} from "node:fs/promises";
import {werewolfOpening} from "../packages/web/src/components/games/werewolf/werewolf-opening";
import {werewolfCues, werewolfCueMoment} from "../packages/web/src/components/games/werewolf/werewolf-watch-model";
import {projectWerewolfWatch} from "../packages/engine/src/werewolf/watch";
import { soloPresentationDurationMs } from "../packages/web/src/app/games/[slug]/components/solo-presentation-timing";
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import {
  createFormatKernelViewerScenario,
  type FormatKernelViewerScenarioId,
} from "../packages/engine/src/fixtures/format-kernel-viewer";
import {
  displayNameForFormat,
} from "../packages/engine/src/format-presentation-metadata";
import {
  setFormatTranscript,
  installDeterministicClassicGame,
  installDeterministicCompletedClassicGame,
  installDeterministicFormatGame,
} from "./format-aware-game-viewer.fixtures";
import {
  startLocalHarness,
  stopLocalHarness,
  type LocalHarnessProcess,
} from "./local-harness";

const RUN_FORMAT_VIEWER = process.env.PLAYWRIGHT_FORMAT_VIEWER === "1";
async function observeMusic(page: Page) {
  await page.addInitScript(() => {
    const media: HTMLAudioElement[] = [];
    Object.defineProperty(window, "__scoreMedia", {value:media});
    const gains: GainNode[]=[];
    Object.defineProperty(window,"__scoreGains",{value:gains});
    const connect=AudioNode.prototype.connect;
    AudioNode.prototype.connect=new Proxy(connect,{apply(target,node,args) {
      if (node instanceof GainNode && args[0] instanceof AudioDestinationNode) gains.push(node);
      return Reflect.apply(target,node,args);
    }});
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) {super(src); media.push(this);}
    };
  });
}

async function enableMusic(page:Page) {
  const unmute=page.getByRole("button",{name:"Unmute audio",exact:true});
  await unmute.click();
  await page.getByRole("button",{name:"Player settings",exact:true}).click();
  await page.getByRole("checkbox",{name:"Music",exact:true}).check();
  const enable=page.getByRole("button",{name:"Enable music playback",exact:true});
  if (await enable.isVisible()) await enable.click();
  await page.getByRole("button",{name:"Close settings",exact:true}).click();
}

function musicState(page: Page) {
  return page.evaluate(() => (window as unknown as {__scoreMedia: HTMLAudioElement[]}).__scoreMedia.map(audio => ({
    src:audio.getAttribute("src"), time:audio.currentTime, paused:audio.paused, muted:audio.muted, volume:audio.volume, rate:audio.playbackRate, error:audio.error?.code,
  })));
}
const FORMAT_VIEWER_SLUG =
  process.env.PLAYWRIGHT_FORMAT_VIEWER_SLUG ?? "young-ruby-isle";
const CLASSIC_VIEWER_SLUG =
  process.env.PLAYWRIGHT_CLASSIC_VIEWER_SLUG ?? "edge-smoke-dusk";
const COMPLETED_SHARED_SCENARIO_IDS = [
  "save_or_eliminate_clear",
  "vote_bomb_clear",
  "majority_elimination_clear",
  "majority_elimination_tie",
  "safety_bounce_tie",
] as const satisfies readonly FormatKernelViewerScenarioId[];

function formatNameForScenario(
  scenarioId: FormatKernelViewerScenarioId,
): string {
  const selectedFormatId = createFormatKernelViewerScenario(
    scenarioId,
  ).expected.selectedFormatId;
  if (!selectedFormatId) throw new Error(`Missing selected format for ${scenarioId}`);
  return displayNameForFormat(selectedFormatId);
}

function formatBrowserEntry(
  scenarioId: FormatKernelViewerScenarioId,
  slug: string,
): {
  scenarioId: FormatKernelViewerScenarioId;
  slug: string;
  formatName: string;
} {
  return {
    scenarioId,
    slug,
    formatName: formatNameForScenario(scenarioId),
  };
}

const SHARED_FORMAT_NAMES = COMPLETED_SHARED_SCENARIO_IDS.map(
  formatNameForScenario,
);
const COMPLETED_FORMAT_FIXTURES = [
  {
    slug: "dark-coral-horn",
    formats: SHARED_FORMAT_NAMES,
  },
  {
    slug: "mild-cream-rune",
    formats: SHARED_FORMAT_NAMES,
  },
  {
    slug: "young-ruby-isle",
    formats: [
      formatNameForScenario("save_or_eliminate_clear"),
      formatNameForScenario("safety_bounce_tie"),
    ],
  },
] as const;
const FORMAT_BROWSER_MATRIX = [
  formatBrowserEntry(
    "save_or_eliminate_clear",
    "deterministic-save-or-eliminate",
  ),
  formatBrowserEntry("vote_bomb_clear", "deterministic-vote-bomb"),
  formatBrowserEntry(
    "majority_elimination_clear",
    "deterministic-majority-elimination-clear",
  ),
  formatBrowserEntry(
    "majority_elimination_tie",
    "deterministic-majority-elimination-tie",
  ),
  formatBrowserEntry("safety_bounce_tie", "deterministic-safety-bounce"),
] as const;

interface LocalFormatViewerHarness {
  webUrl: string;
}

let harnessProcess: LocalHarnessProcess;
let harness: LocalFormatViewerHarness;

async function installWerewolfGame(page: Page, slug: string, completed = false) {
  // The engine fixture uses Bun's TypeScript support (including declare
  // class fields), outside Playwright's narrower Babel transformation.
  const events = JSON.parse(execFileSync("bun", ["-e", `import {werewolfResultsFixture, completedCurrentWerewolfFixture} from './packages/engine/src/fixtures/werewolf-results'; console.log(JSON.stringify(await ${completed ? `completedCurrentWerewolfFixture(${JSON.stringify(slug)},11)` : `werewolfResultsFixture('village', ${JSON.stringify(slug)})`}));`], {encoding:"utf8",maxBuffer:10*1024*1024})) as Parameters<typeof projectWerewolfWatch>[0];
  await page.route(`**/api/game-entries/${slug}`, route => route.fulfill({json:{id:slug,slug,gameKind:"werewolf"}}));
  await page.route(`**/api/werewolf/${slug}/lobby`, route => route.fulfill({json:{id:slug,slug,visibility:"public",status:"completed",started:true,playerCount:6,modelLabel:"Fixture",preset:"one_wolf",players:[]}}));
  await page.route(`**/api/games/${slug}/audio*`, route => route.fulfill({json:null}));
  await page.route(`**/api/werewolf/${slug}/watch*`, route => {
    const url = new URL(route.request().url());
    const view = projectWerewolfWatch(events, "mystery", Number(url.searchParams.get("fromCursor") ?? 1), 32);
    return route.fulfill({json:{...view,slug,audience:"mystery",status:"completed",publicationCutoff:"2026-10-07T00:00:00Z",media:{}}});
  });
  const view=projectWerewolfWatch(events,"mystery",1,32);
  return {...view,slug,audience:"mystery" as const,status:"completed",publicationCutoff:"2026-10-07T00:00:00Z",media:{}};
}

test.describe("format-aware game viewer", () => {
  test.skip(
    !RUN_FORMAT_VIEWER,
    "Set PLAYWRIGHT_FORMAT_VIEWER=1 to run the isolated local format viewer story.",
  );
  // Each story owns its page/fixtures. Keep one worker, but run the remaining
  // stories after a failure so CI reports the whole viewer's regressions.
  test.describe.configure({ mode: "default", retries: 0 });

  test.beforeEach(async ({page}) => {
    // Viewer stories do not depend on regional analytics configuration or notices.
    await page.addInitScript(() => localStorage.setItem("house:analytics-consent", JSON.stringify({version:1, analytics:false})));
  });

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    if (process.env.PLAYWRIGHT_VIEWER_FIXTURE_WEB_URL) {
      harness = { webUrl: process.env.PLAYWRIGHT_VIEWER_FIXTURE_WEB_URL };
      return;
    }
    const started = await startLocalFormatViewerHarness();
    harnessProcess = started.process;
    harness = started.harness;
  });

  test.afterAll(async () => {
    if (harnessProcess) await stopLocalFormatViewerHarness(harnessProcess);
  });

  test("plays a persisted historical huddle without a publication slot", async ({page}) => {
    test.skip(Boolean(process.env.PLAYWRIGHT_VIEWER_FIXTURE_WEB_URL), "Requires the isolated historical database fixture.");
    await page.clock.install();
    const response = page.waitForResponse(result => result.url().includes("/api/games/historical-huddle-replay/presentation"));
    await page.goto(viewerUrl("/games/historical-huddle-replay/replay"));
    const presentation = await response;
    expect(presentation.status()).toBe(200);
    const body = await presentation.json() as {messages: Array<{entry: {text: string}}>};
    expect(body.messages.map(message => message.entry.text)).toContain("Historical huddle: we keep our promises.");
    await pauseAutoplay(page, "⏸ Pause");
    await advanceUntilVisible(page, page.getByText("Historical huddle: we keep our promises.", {exact: true}), "historical huddle");
    await expect(page.getByText("Historical huddle: we keep our promises.", {exact: true})).toBeVisible();
  });

  for (const kind of ["influence", "werewolf"] as const) test(`${kind} starts master-muted with low music on the audio taper`,async ({page})=>{
    await observeMusic(page);
    const slug=`volume-default-${kind}`;
    if(kind==="influence") await installDeterministicFormatGame(page,{slug,scenarioId:"save_or_eliminate_clear",status:"completed"});
    else await installWerewolfGame(page,slug);
    await page.goto(viewerUrl(`/games/${slug}/replay?audience=mystery`));
    await expect(page.getByRole("button",{name:"Unmute audio",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Player settings",exact:true}).click();
    await expect(page.getByRole("checkbox",{name:"Music",exact:true})).toBeChecked();
    const volume=page.getByRole("slider",{name:"Music volume",exact:true});
    await expect(volume).toHaveValue("50");
    await volume.fill("70");
    expect(await page.evaluate(()=>JSON.parse(localStorage.getItem("house:watch:viewer:v1")!).musicVolume)).toBeCloseTo(.125,2);
    await page.getByRole("button",{name:"Close settings",exact:true}).click();
    await expect(page.getByRole("button",{name:"Unmute audio",exact:true})).toBeVisible();
    expect((await musicState(page)).every(media=>media.muted || media.paused)).toBe(true);
    await page.getByRole("button",{name:"Unmute audio",exact:true}).click();
    await expect.poll(async () => (await musicState(page)).some(media=>!media.paused && !media.muted && media.volume>0 && !media.src?.endsWith("unlock.wav"))).toBe(true);
    await page.reload();
    await expect(page.getByRole("button",{name:"Unmute audio",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Player settings",exact:true}).click();
    await expect(volume).toHaveValue("70");
  });

  for (const revision of [1, 3]) test(`presentation contract v${revision} protects historical playback and rejects unknown events`, async ({page}) => {
    await page.clock.install();
    const slug = `presentation-contract-${revision}`;
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const decisions = [...scenario.decisions, {...scenario.decisions.at(-1)!, sequence:999, type:"future.unimplemented"}] as typeof scenario.decisions;
    const fixture = await installDeterministicFormatGame(page,{slug,scenarioId:"two_names_declined",status:"completed",decisions});
    await page.route(`**/api/games/${slug}`, route=>route.fulfill({json:{...fixture.currentGame(),gameSchemaVersion:revision}}));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    if (revision === 3) {
      await expect(page.getByRole("alert").filter({hasText:"Playback stopped"})).toContainText("Playback stopped");
      await expect(page.getByRole("alert").filter({hasText:"Playback stopped"})).toContainText("unknown-canonical-event");
    } else {
      await pauseAutoplay(page,"Pause replay");
      await expect(page.getByRole("heading",{name:"Playback stopped",exact:true})).toHaveCount(0);
      await advanceUntilVisible(page,page.locator('[data-format-cue="two_names_initial_names"]'),"historical nomination");
    }
  });

  for (const kind of ["influence", "werewolf"] as const) {
    test(`${kind} player performance: continuous timeline and responsive pause`, async ({page}, testInfo) => {
      const slug = `performance-${kind}`;
      if (kind === "influence") {
        await installDeterministicFormatGame(page, {slug, scenarioId:"save_or_eliminate_clear", status:"completed"});
      } else {
        await installWerewolfGame(page,slug);
      }
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(viewerUrl(`/games/${slug}/replay?audience=mystery`));
      const slider = page.getByRole("slider", {name:"Replay position", exact:true});
      await expect(slider).toBeEnabled();
      await page.getByRole("button", {name:kind === "werewolf" ? "Skip opening" : "Skip intro",exact:true}).click();
      await expect(page.getByRole("button", {name:"Pause replay",exact:true})).toBeVisible();
      const metrics = await page.evaluate(() => new Promise<{samples:number; reversals:number; advanced:number; p95FrameMs:number; maxFrameMs:number}>(resolve => {
        const slider = document.querySelector<HTMLInputElement>('input[aria-label="Replay position"]')!;
        const intervals:number[] = [];
        const start = performance.now(), first = Number(slider.value);
        let previous = start, position = first, reversals = 0;
        const sample = (now:number) => {
          intervals.push(now-previous);previous=now;
          const next = Number(slider.value);
          if (next < position) reversals++;
          position=next;
          if (now-start < 5000) {requestAnimationFrame(sample);return;}
          intervals.sort((a,b)=>a-b);
          resolve({samples:intervals.length,reversals,advanced:position-first,p95FrameMs:intervals[Math.floor(intervals.length*.95)]!,maxFrameMs:intervals.at(-1)!});
        };
        requestAnimationFrame(sample);
      }));
      const metricsPath = testInfo.outputPath("player-performance.json");
      await writeFile(metricsPath, JSON.stringify({project:testInfo.project.name,kind,...metrics},null,2));
      await testInfo.attach("player-performance.json", {path:metricsPath,contentType:"application/json"});
      expect(metrics.reversals).toBe(0);
      expect(metrics.advanced).toBeGreaterThan(30);
      await page.getByRole("button", {name:"Pause replay",exact:true}).click();
      await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
      await page.waitForTimeout(100);
      const paused = await slider.inputValue();
      await page.waitForTimeout(200);
      await expect(slider).toHaveValue(paused);
      expect(errors).toEqual([]);
    });
  }

  for (const mobile of [false, true]) {
    test(`Influence opening reveals cast and preserves navigation on ${mobile ? "phone" : "desktop"}`, async ({page}, testInfo) => {
      await observeMusic(page);
      await page.setViewportSize(mobile ? {width:390,height:844} : {width:1440,height:1000});
      await page.emulateMedia({reducedMotion: mobile ? "reduce" : "no-preference"});
      const slug = `opening-${mobile ? "phone" : "desktop"}`;
      const scenario = createFormatKernelViewerScenario("majority_elimination_clear");
      const roster = scenario.roster.map((player, index) => ({
        ...player, name: index === 0 ? "Alexandria Montgomery" : player.name,
      }));
      await installDeterministicFormatGame(page, {slug, scenarioId:"majority_elimination_clear", status:"completed", roster});
      await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({json:{
        enabled:false, status:null, scenes:[], fullBodies:{[roster[0]!.id]:mobile ? "/missing-opening-body.png" : "/opening-body.svg"},
        portraits:{[roster[0]!.id]:viewerUrl("/avatars/personas/diplomat.png"), [roster[1]!.id]:"/missing-opening-portrait.png"},
      }}));
      const bodyRequests: string[] = [];
      await page.route("**/missing-opening-body.png", route => {bodyRequests.push(route.request().method());return route.fulfill({status:404,body:"missing"});});
      await page.route("**/opening-body.svg", route => route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><rect width="200" height="400" fill="#bda278"/></svg>'}));
      await page.route("**/missing-opening-portrait.png", route => route.fulfill({status:404,body:"missing"}));
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      const opening = page.locator("[data-influence-opening]");
      await expect(opening).toBeVisible();
      await pauseAutoplay(page, "Pause replay");
      expect(await musicState(page)).toEqual([]);
      await page.getByRole("button", {name:"Player settings", exact:true}).click();
      await expect(page.getByRole("slider", {name:"Music volume"})).toBeInViewport();
      await page.getByRole("button", {name:"Close settings", exact:true}).click();
      const slider = page.getByRole("slider", {name:"Replay position",exact:true});
      await slider.fill("450");
      await slider.press("ArrowRight");
      await expect(opening).toHaveAttribute("data-influence-opening", "title");
      if (mobile) {
        await expect(opening.locator("video")).toHaveCount(0);
      } else {
        const video = opening.locator("video");
        await expect(video).toBeVisible();
        await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeCloseTo(15, 0);
        expect(await video.evaluate(element => (element as HTMLVideoElement).paused)).toBe(true);
      }
      await enableMusic(page);
      await page.getByRole("button", {name:"Player settings", exact:true}).click();
      await page.getByRole("slider", {name:"Music volume"}).fill("40");
      await page.getByRole("button", {name:"Close settings", exact:true}).click();
      await page.getByRole("button", {name:"Play replay", exact:true}).click();
      await expect.poll(async () => (await musicState(page)).find(audio => audio.src?.includes("an-invitation"))?.paused).toBe(false);
      await expect.poll(async () => (await musicState(page)).find(audio => audio.src?.includes("an-invitation"))?.time ?? 0).toBeGreaterThan(14.9);
      const introAudio = (await musicState(page)).find(audio => audio.src?.includes("an-invitation"))!;
      expect(introAudio.muted).toBe(false);
      expect(introAudio.time).toBeGreaterThan(14.9);
      expect(introAudio.time).toBeLessThan(18);
      expect(introAudio.volume).toBeCloseTo(.01486,4);
      for (const speedKey of ["3", "4"]) {
        await playbackKey(page, speedKey);
        await expect.poll(async () => (await musicState(page)).find(audio => audio.src?.includes("an-invitation"))?.rate).toBe(1);
        if (!mobile) expect(await opening.locator("video").evaluate(video => (video as HTMLVideoElement).playbackRate)).toBe(1);
      }
      await pauseAutoplay(page, "Pause replay");
      expect((await musicState(page)).every(audio => audio.paused)).toBe(true);
      await slider.fill("630");
      await slider.press("ArrowRight");
      await expect(opening).toHaveAttribute("data-influence-opening", "cast");
      await expect(opening.getByRole("heading", {name:"Alexandria Montgomery"})).toBeVisible();
      await expect(opening.locator("[data-cast-image]")).toHaveAttribute("data-cast-image", mobile ? "headshot" : "full-body");
      await expect(opening.locator("[data-cast-image]")).toHaveAttribute("src", mobile ? /\/avatars\/personas\/diplomat\.png$/ : /\/opening-body\.svg$/);
      expect(bodyRequests).toEqual(mobile ? ["GET", "HEAD"] : []);
      await assertLocatorInsideViewport(opening.getByRole("heading", {name:"Alexandria Montgomery"}), mobile ? 390 : 1440);
      await page.screenshot({path:testInfo.outputPath("opening-cast.png")});
      await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
      await slider.fill("720");
      await slider.press("ArrowRight");
      await expect(opening.locator('[data-cast-image="headshot"]')).toHaveAttribute("src", /\/avatars\/personas\//);
      await expect.poll(() => opening.locator('[data-cast-image="headshot"]').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await page.getByRole("button", {name:"Skip intro",exact:true}).click();
      await expect(opening).toHaveCount(0);
      await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
      await page.getByRole("button", {name:"Play replay",exact:true}).click();
      await expect.poll(async () => (await musicState(page)).some(audio => audio.src?.includes("/music/influence/") && !audio.src.includes("an-invitation") && !audio.paused)).toBe(true);
      expect((await musicState(page)).filter(audio => !audio.paused).every(audio => audio.rate === 1)).toBe(true);
      await pauseAutoplay(page, "Pause replay");
      await restartReplay(page);
      await expect(opening).toHaveAttribute("data-influence-opening", "house");
      await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
      await page.goto(viewerUrl(`/games/${slug}/replay/1`));
      await pauseAutoplay(page, "Pause replay");
      await expect(opening).toHaveCount(0);
    });
  }

  test("unmuted intro, phase and closing music keep playing across background visibility", async ({page}) => {
    await observeMusic(page);
    const slug = "background-music";
    await installDeterministicFormatGame(page, {slug, scenarioId:"majority_elimination_tie", status:"completed", decisions:[{
      type:"jury.winner_determined", sequence:10, round:2, phase:Phase.JURY_VOTE,
      timestamp:"2026-09-23T00:00:00.000Z", payload:{votes:{atlas:"rex"}, winnerId:"rex"},
    }]});
    await setFormatTranscript(page, slug, []);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await enableMusic(page);
    const keepsPlaying = async (track: string) => {
      const audio = async () => (await musicState(page)).find(media => media.src?.includes(track) && !media.paused);
      await expect.poll(async () => (await audio())?.time ?? -1).toBeGreaterThan(.5);
      for (const hidden of [true, false]) {
        const before = (await audio())!.time;
        // Drive the browser visibility boundary deterministically in headless CI;
        // the actual decoded media clock must continue without an unlock gesture.
        await page.evaluate(hidden => {
          Object.defineProperty(document, "hidden", {configurable:true, value:hidden});
          Object.defineProperty(document, "visibilityState", {configurable:true, value:hidden ? "hidden" : "visible"});
          document.dispatchEvent(new Event("visibilitychange"));
          window.dispatchEvent(new Event(hidden ? "blur" : "focus"));
        }, hidden);
        if (hidden) {
          const volume = page.getByRole("slider", {name:"Music volume",exact:true});
          const inSettings = !await volume.isVisible();
          if (inSettings) await page.getByRole("button", {name:"Player settings",exact:true}).click();
          await volume.fill(String(Number(await volume.inputValue()) + 5));
          if (inSettings) await page.getByRole("button", {name:"Close settings",exact:true}).click();
        }
        await expect.poll(async () => (await audio())?.time ?? -1).toBeGreaterThan(before + .2);
        await expect(page.getByRole("button", {name:"Mute audio",exact:true})).toBeVisible();
        await expect(page.getByRole("button", {name:"Pause replay",exact:true})).toBeVisible();
      }
    };
    await keepsPlaying("an-invitation-to-power");
    await skipOpening(page);
    await keepsPlaying("names-on-the-table");
    await pauseAutoplay(page, "Pause replay");
    const position = page.getByRole("slider", {name:"Replay position",exact:true});
    await position.fill(String(Number(await position.getAttribute("max")) - 30));
    await page.getByRole("button", {name:"Play replay",exact:true}).click();
    await expect.poll(async () => (await musicState(page)).find(media => media.src?.includes("the-last-word"))?.time ?? -1).toBeGreaterThan(3);
    await keepsPlaying("the-last-word");
    await pauseAutoplay(page, "Pause replay");
    expect((await musicState(page)).every(media => media.paused)).toBe(true);
  });

  test("Influence closing music continues over results and Pause stops it", async ({page}) => {
    await observeMusic(page);
    const slug = "closing-music";
    await installDeterministicFormatGame(page, {slug, scenarioId:"majority_elimination_tie", status:"completed", decisions:[{
      type:"jury.winner_determined", sequence:10, round:2, phase:Phase.JURY_VOTE,
      timestamp:"2026-09-23T00:00:00.000Z", payload:{votes:{atlas:"rex"}, winnerId:"rex"},
    }]});
    await setFormatTranscript(page, slug, []);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "Pause replay");
    const position = page.getByRole("slider", {name:"Replay position",exact:true});
    await position.fill(String(Number(await position.getAttribute("max")) - 1));
    await enableMusic(page);
    await page.getByRole("button", {name:"Play replay",exact:true}).click();
    await expect.poll(async () => (await musicState(page)).find(audio => audio.src?.includes("the-last-word"))?.time).toBeGreaterThan(3);
    await expect(page.getByRole("button", {name:"Pause replay",exact:true})).toBeVisible();
    await pauseAutoplay(page, "Pause replay");
    expect((await musicState(page)).every(audio => audio.paused)).toBe(true);
    await page.getByRole("button", {name:"Play replay",exact:true}).click();
    await expect.poll(async () => (await musicState(page)).find(audio => audio.src?.includes("the-last-word"))?.paused).toBe(false);
    // Finish the actual media element; an ended score must release the transport.
    await page.evaluate(() => {
      const audio = (window as unknown as {__scoreMedia:HTMLAudioElement[]}).__scoreMedia.find(audio=>audio.src.includes("the-last-word"))!;
      audio.currentTime = audio.duration - .1;
    });
    await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
  });

  test("Influence muted results stop at the end of the visual timeline", async ({page}) => {
    const slug = "muted-closing-music";
    await installDeterministicFormatGame(page, {slug, scenarioId:"majority_elimination_tie", status:"completed", decisions:[{
      type:"jury.winner_determined", sequence:10, round:2, phase:Phase.JURY_VOTE,
      timestamp:"2026-09-23T00:00:00.000Z", payload:{votes:{atlas:"rex"}, winnerId:"rex"},
    }]});
    await setFormatTranscript(page, slug, []);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "Pause replay");
    const position = page.getByRole("slider", {name:"Replay position",exact:true});
    const end = Number(await position.getAttribute("max"));
    await position.fill(String(end - 30));
    await expect(page.getByRole("button", {name:"Unmute audio",exact:true})).toBeVisible();
    await page.getByRole("button", {name:"Play replay",exact:true}).click();
    await expect.poll(async()=>Number(await position.inputValue())).toBe(end);
    await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
  });

  test("Influence scrubber seeks individual frames and pointer seeks preserve pause", async ({page, isMobile}, testInfo) => {
    const slug = "frame-scrubber-fixture";
    await installDeterministicFormatGame(page, {slug, scenarioId:"save_or_eliminate_clear", status:"completed"});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "Pause replay");
    await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
    const slider = page.getByRole("slider", {name:"Replay position", exact:true});
    await expect(slider).toHaveAttribute("step", "1");
    const count = Number(await slider.getAttribute("max"));
    expect(count).toBeGreaterThan(1000);
    await slider.fill("150");
    await expect(slider).toHaveValue("150");
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    await expect(slider).toHaveValue("151");
    await page.keyboard.press("ArrowLeft");
    await expect(slider).toHaveValue("150");
    const box = (await slider.boundingBox())!;
    if (isMobile) {
      await page.touchscreen.tap(box.x + box.width * .7, box.y + box.height / 2);
    } else {
      await page.mouse.move(box.x + box.width * .2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * .7, box.y + box.height / 2, {steps:10});
      await page.mouse.up();
    }
    await expect(page.getByRole("button", {name:"Play replay",exact:true})).toBeVisible();
    const frame = await slider.inputValue();
    expect(Number(frame)).toBeGreaterThan(count * .6);
    await page.waitForTimeout(100);
    await expect(slider).toHaveValue(frame);
    await page.screenshot({path:testInfo.outputPath("influence-frame-scrubber.png")});
  });

  test("captured thinking isolates the speaker before speech on the shared clock", async ({page}, testInfo) => {
    const slug = "thinking-presentation-fixture";
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const fixture = await installDeterministicFormatGame(page, {slug, scenarioId:"two_names_declined", status:"in_progress", initialDecisionCount:0});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    fixture.publish(JSON.stringify({type:"message", entry:{
      entrySequence:1, round:0, phase:"INTRODUCTION", from:scenario.roster[0]!.id,
      scope:"public", text:"I want to hear your explanation before deciding where I stand.",
      thinking:"One precise question may reveal whether their story holds together.", timestamp:Date.now(),
    }}));
    await expect(page.locator('[data-solo-image] blockquote').locator('..')).toHaveCSS("opacity", "1");
    await page.getByRole("button", {name:/Pause/}).filter({visible:true}).click();
    await page.getByRole("button", {name:"Player settings", exact:true}).click();
    const settings = page.getByRole("dialog", {name:"Player settings"});
    await expect(settings.getByText("Keyboard shortcuts")).toBeVisible();
    const slider = page.getByRole("slider", {name:"Replay position",exact:true});
    const withoutThought = Number(await slider.getAttribute("max"));
    await page.getByLabel("Show thinking", { exact: true }).check();
    await expect.poll(async () => Number(await slider.getAttribute("max"))).toBeGreaterThan(withoutThought);
    await expect(page.getByLabel("Thinking order", {exact:true})).toHaveCount(0);
    await page.getByRole("button",{name:"Close settings",exact:true}).click();
    // This fixture has one contribution. Start before its thought, independently
    // of how far autoplay progressed before the browser managed to pause it.
    await slider.fill("0");
    await expect(slider).toHaveValue("0");
    await skipOpening(page);
    const thought = page.locator('[data-in-scene-thinking]');
    await expect(thought).toHaveCount(0);
    await playbackKey(page,"ArrowRight");
    await expect(thought).toHaveCSS("opacity","1");
    await expect(thought).toContainText("One precise question");
    await expect(page.locator('[data-speech-bubble]')).toHaveCount(0);
    const focused = await page.locator('[data-thinking-camera]').getAttribute('style');
    await page.waitForTimeout(150);
    expect(await page.locator('[data-thinking-camera]').getAttribute('style')).toBe(focused);
    await page.screenshot({path:testInfo.outputPath("influence-thinking-focus.png")});
    await page.setViewportSize({width:390,height:844});
    await expect(thought).toContainText("One precise question");
    await expect.poll(() => page.evaluate(() => {
      const box=document.querySelector('[data-in-scene-thinking]')!.getBoundingClientRect();
      const stage=document.querySelector('[data-solo-image]')!.getBoundingClientRect();
      return box.left>=stage.left && box.right<=stage.right && box.bottom<=stage.bottom;
    })).toBe(true);
    await page.screenshot({path:testInfo.outputPath("influence-mobile-thinking.png")});
    await playbackKey(page,"ArrowRight");
    await expect(thought).toHaveCount(0);
    await expect(page.locator('[data-thinking-camera]')).toHaveCSS('transform','matrix(1, 0, 0, 1, 0, 0)');
    await playbackKey(page,"ArrowRight");
    await expect(page.locator('[data-speech-bubble]')).toHaveCSS("opacity","1");
    await expect(thought).toHaveCount(0);
  });

  for (const status of ["completed", "in_progress"] as const) test(`shared Influence moment links open their canonical action and preserve playback intent (${status})`, async ({ page }) => {
    await page.clock.install();
    const slug = "shared-action-fixture";
    const openMoment = async (url: string) => {
      // Autoplay is intentional, but browser/CI latency must not consume a short
      // bridge before this test can take ownership of the paused position.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await expect.poll(async () => {
        await page.clock.runFor(10);
        return page.getByRole("button", { name: "Pause replay", exact: true }).isVisible();
      }).toBe(true);
    };
    const game = await installDeterministicFormatGame(page, { slug, scenarioId: "save_or_eliminate_clear", status });
    // This viewer uses a synthetic game. Model the short-link boundary here;
    // player-card.e2e.test.ts exercises persistence and resolution through the API.
    const links = new Map<string, string>();
    await page.route("**/api/share-links", async route => {
      expect(route.request().method()).toBe("POST");
      const {path} = route.request().postDataJSON() as {path:string};
      const code = String(links.size + 2).padStart(10, "2");
      links.set(code, path);
      await route.fulfill({json:{code}});
    });
    await page.route("**/s/*", async route => {
      const code = new URL(route.request().url()).pathname.split("/").at(-1)!;
      const path = links.get(code);
      expect(path).toBeDefined();
      await route.fulfill({status:302, headers:{location:viewerUrl(path!)}});
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async (url: string) => { document.documentElement.dataset.copiedMoment = url; },
      } });
    });
    const copyMoment = async () => {
      await page.getByRole("button", {name:"Share this moment", exact:true}).click();
      const dialog = page.getByRole("dialog", {name:"Share this moment", exact:true});
      await expect(dialog.getByRole("textbox", {name:"House share link"})).toBeVisible();
      await dialog.getByRole("button", {name:"Share link", exact:true}).click();
      await expect(dialog.getByRole("status")).toHaveText("Share link copied.");
      const href = await page.evaluate(() => document.documentElement.dataset.copiedMoment!);
      expect(new URL(href).pathname).toMatch(/^\/s\/[1-9A-HJ-NP-Za-km-z]{10}$/);
      const target = new URL(links.get(new URL(href).pathname.split("/").at(-1)!)!, href);
      await dialog.getByRole("button", {name:"Close share", exact:true}).click();
      return {href, target};
    };
    // Event 11 is the format choice. Event 16 is already available at the live edge.
    const actionPath = `/games/${slug}/replay/11`;
    await openMoment(viewerUrl(actionPath));
    // The initial transport can render paused before hydration starts autoplay.
    // Observe that start before pausing so this test owns the paused intent.
    await expect(page.getByRole("button", {name:"Pause replay", exact:true})).toBeVisible();
    await pauseAutoplay(page, "Pause replay");
    await page.clock.resume();
    const {href, target} = await copyMoment();
    expect(target.pathname).toBe(actionPath);
    expect(target.searchParams.get("cue")).toBeTruthy();
    await expect(page.getByRole("button", { name: "Play replay", exact: true })).toBeVisible();
    expect((await copyMoment()).target.href).toBe(target.href);
    expect(Number(await page.getByRole("slider", { name: "Replay position", exact: true }).inputValue())).toBeGreaterThan(1);
    const reopenStatuses = status === "in_progress" ? [status, "completed"] as const : [status];
    for (const reopenStatus of reopenStatuses) {
      game.setStatus(reopenStatus);
      await openMoment(href);
      await expect(page.getByRole("button", {name:"Pause replay", exact:true})).toBeVisible();
      await pauseAutoplay(page, "Pause replay");
      await page.clock.resume();
      await expect(page.getByRole("button", {name:"Play replay", exact:true})).toBeVisible();
      const restored = (await copyMoment()).target;
      expect(restored.pathname).toBe(target.pathname);
      for (const key of ["cue", "speed", "thinking", "muted", "volume"]) {
        expect(restored.searchParams.get(key)).toBe(target.searchParams.get(key));
      }
      expect(Math.abs(Number(restored.searchParams.get("t")) - Number(target.searchParams.get("t")))).toBeLessThan(1.5);
    }
    await expect(page.getByRole("button", {name:"Play replay", exact:true})).toBeVisible();
    await page.getByRole("button", { name: "Play replay", exact: true }).click();
    await copyMoment();
    await expect(page.getByRole("button", { name: "Pause replay", exact: true })).toBeVisible();
  });

  test("content-fitted bubbles keep the same frame across all speech pages", async ({page}, testInfo) => {
    await page.setViewportSize({width:1600,height:1000});
    const slug="bubble-pages-fixture", scenario=createFormatKernelViewerScenario("two_names_declined");
    const fixture=await installDeterministicFormatGame(page,{slug,scenarioId:"two_names_declined",status:"in_progress",initialDecisionCount:0});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await expect.poll(()=>fixture.readCount).toBeGreaterThan(0);
    fixture.publish(JSON.stringify({type:"message",entry:{entrySequence:1,round:0,phase:"INTRODUCTION",from:scenario.roster[0]!.id,
      scope:"public",text:"You changed your vote before anyone answered my question. Explain what convinced you, and who you trust now. ".repeat(15),timestamp:Date.now()}}));
    const bubble=page.locator('[data-speech-bubble]');
    await expect(bubble).toHaveCSS("opacity","1");
    await playbackKey(page,"Space");
    const first=await bubble.boundingBox();
    const pageLabel=await bubble.locator('[aria-label^="Page "]').getAttribute("aria-label");
    expect(pageLabel).toMatch(/Page 1 of /);
    await page.screenshot({path:testInfo.outputPath("bubble-fit-page-1.png")});
    await playbackKey(page,"4");await playbackKey(page,"Space");
    await expect(bubble.locator('[aria-label^="Page "]')).not.toHaveAttribute("aria-label",pageLabel!);
    await playbackKey(page,"Space");
    expect(await bubble.boundingBox()).toEqual(first);
    await page.screenshot({path:testInfo.outputPath("bubble-fit-page-2.png")});
  });

  for (const savedSound of [false,true]) test(`Werewolf voice survives the opening handoff and slow first load (${savedSound ? "blocked saved sound" : "first visit"})`, async ({page}) => {
    await observeMusic(page);
    await page.addInitScript(savedSound => {
      if (savedSound) localStorage.setItem("house:watch:viewer:v1",JSON.stringify({musicMuted:false,musicVolume:.3,thinking:false}));
      let gesture = false;
      document.addEventListener("click",() => {gesture=true;setTimeout(()=>{gesture=false;},0);},true);
      const activated = new WeakSet<HTMLMediaElement>();
      const events: unknown[] = [];
      Object.defineProperty(window,"__voiceEvents",{value:events});
      const NativeAudio=window.Audio;
      window.Audio=class extends NativeAudio {
        constructor(src?:string) {
          super(src);
          for(const event of ["loadstart","loadedmetadata","canplay","playing","waiting","seeking","seeked","pause","error","ended"])
            this.addEventListener(event,()=>{
              if(events.length < 500 && this.getAttribute("src")?.includes("fixture-voice")) events.push({event,time:this.currentTime,ready:this.readyState,seeking:this.seeking,paused:this.paused,src:this.getAttribute("src")});
            });
        }
      };
      const nativePlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        const src=this.getAttribute("src") ?? "";
        if (savedSound && this instanceof HTMLAudioElement && !gesture && !activated.has(this)) {
          return Promise.reject(new DOMException("Audio needs a gesture", "NotAllowedError"));
        }
        if (src.includes("/fixture-voice/") && !activated.has(this)) {
          return Promise.reject(new DOMException("Element has not been activated", "NotAllowedError"));
        }
        return nativePlay.call(this).then(() => {activated.add(this);});
      };
      const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,"currentTime")!;
      const seeks: number[] = [];
      Object.defineProperty(window,"__voiceSeeks",{value:seeks});
      Object.defineProperty(HTMLMediaElement.prototype,"currentTime",{...time,set(value:number) {
        if (seeks.length < 500 && this.getAttribute("src")?.includes("/fixture-voice/")) seeks.push(value);
        time.set!.call(this,value);
      }});
    },savedSound);
    const slug="werewolf-voice-handoff", view=await installWerewolfGame(page,slug);
    const spoken=werewolfCues([view]).filter(cue=>werewolfCueMoment(cue).spoken).slice(0,3);
    const clips=spoken.map((cue,index) => {
      const line=werewolfCueMoment(cue);
      return {momentId:cue.key,watch:{kind:"werewolf",cursor:cue.moment.cursor,actorId:line.house ? null : line.actor?.id ?? null,part:"speech"},
        speakerId:line.house ? null : line.actor?.id ?? null,textHash:"fixture",versionId:`voice-${index}`,sha256:"fixture",durationMs:6000,url:`/fixture-voice/${index}.wav`};
    });
    await page.route(`**/api/games/${view.gameId}/audio*`,route=>route.fulfill({json:{id:"voice-track",clips}}));
    // Decode real PCM audio, with a deliberately cold first request.
    const rate=8000, samples=rate*6, wav=Buffer.alloc(44+samples*2);
    wav.write("RIFF",0);wav.writeUInt32LE(wav.length-8,4);wav.write("WAVEfmt ",8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);
    wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write("data",36);wav.writeUInt32LE(samples*2,40);
    for(let index=0;index<samples;index++) wav.writeInt16LE(Math.round(Math.sin(index*2*Math.PI*220/rate)*1000),44+index*2);
    await page.route("**/fixture-voice/*.wav",async route => {
      await new Promise(resolve=>setTimeout(resolve,1200));
      const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? "");
      const start=range ? Number(range[1]) : 0, end=range?.[2] ? Math.min(Number(range[2]),wav.length-1) : wav.length-1;
      await route.fulfill({status:range ? 206 : 200,contentType:"audio/wav",body:wav.subarray(start,end+1),
        headers:{"Accept-Ranges":"bytes",...(range ? {"Content-Range":`bytes ${start}-${end}/${wav.length}`} : {})}});
    });
    await page.goto(viewerUrl(`/games/${slug}/replay?audience=mystery`));
    await enableMusic(page);
    await expect.poll(async () => (await musicState(page)).filter(media=>media.src === "/music/unlock.wav").length).toBeGreaterThan(0);
    // The only unlock gesture is during the opening, before any voice exists.
    await expect.poll(async () => (await musicState(page)).some(media=>media.src === "/music/unlock.wav" && media.paused)).toBe(true);
    await page.getByRole("button",{name:"Skip opening",exact:true}).click();
    const voice=async () => (await musicState(page)).find(media=>media.src?.endsWith("/fixture-voice/0.wav"));
    await expect.poll(async () => (await voice())?.time ?? -1).toBeGreaterThan(.5);
    await expect(page.getByRole("button",{name:"Pause replay",exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"Mute audio",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Mute audio",exact:true}).click();
    await expect.poll(async () => (await voice())?.muted).toBe(true);
    await expect.poll(()=>page.evaluate(()=>(window as unknown as {__scoreGains:GainNode[]}).__scoreGains.every(gain=>gain.gain.value===0))).toBe(true);
    await page.getByRole("button",{name:"Unmute audio",exact:true}).click();
    await expect.poll(async () => (await voice())?.muted).toBe(false);
    await expect.poll(()=>page.evaluate(()=>(window as unknown as {__scoreGains:GainNode[]}).__scoreGains.some(gain=>gain.gain.value>0))).toBe(true);
    const before=(await voice())!.time;
    const seekCount=() => page.evaluate(()=>(window as unknown as {__voiceSeeks:number[]}).__voiceSeeks.length);
    const seeks=await seekCount();
    await expect.poll(async () => (await voice())?.time ?? -1).toBeGreaterThan(before+1.5);
    expect(await seekCount()).toBe(seeks);
    const slider=page.getByRole("slider",{name:"Replay position",exact:true});
    await slider.fill(String(Number(await slider.inputValue())+30));
    await expect.poll(seekCount).toBeGreaterThan(seeks);
    await expect.poll(async () => (await musicState(page)).find(media=>media.src?.endsWith("/fixture-voice/1.wav"))?.time ?? -1,{timeout:15_000}).toBeGreaterThan(.5);
    await expect(page.getByRole("button",{name:"Pause replay",exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"Mute audio",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Player settings",exact:true}).click();
    const musicBounds=await page.getByRole("slider",{name:"Music volume",exact:true}).boundingBox();
    const voiceBounds=await page.getByRole("slider",{name:"Voice volume",exact:true}).boundingBox();
    expect(musicBounds).not.toBeNull();expect(voiceBounds).not.toBeNull();
    expect(voiceBounds!.x).toBe(musicBounds!.x);
    expect(voiceBounds!.width).toBe(musicBounds!.width);
    await expect(page.getByRole("checkbox",{name:"Voice",exact:true})).toBeChecked();
  });

  test.afterEach(async ({page},info) => {
    if (!info.title.startsWith("Werewolf voice survives")) return;
    await info.attach("voice-media-events",{contentType:"application/json",body:JSON.stringify(await page.evaluate(()=>{
      const state=window as unknown as {__voiceEvents:unknown[];__voiceSeeks:number[]};
      return {events:state.__voiceEvents,seeks:state.__voiceSeeks};
    }))});
  });

  test("Werewolf portrait door is centered and fullscreen speech stays light in both color schemes", async ({page},testInfo) => {
    const slug="werewolf-portrait-safari";
    await page.addInitScript(() => Object.defineProperty(document,"fullscreenEnabled",{configurable:true,value:false}));
    await page.setViewportSize({width:390,height:844});
    await page.emulateMedia({colorScheme:"dark"});
    const view=await installWerewolfGame(page,slug);
    const opening=werewolfOpening(view), door=opening.at(-1)!;
    await page.goto(viewerUrl(`/games/${slug}/replay?audience=mystery`));
    await pauseAutoplay(page,"Pause replay");
    const slider=page.getByRole("slider",{name:"Replay position",exact:true});
    const warmDoor=page.locator('video[src$="/door.mp4"]');
    await expect(warmDoor).toBeAttached();
    await expect(warmDoor).toBeHidden();
    await expect.poll(()=>warmDoor.evaluate(video=>(video as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
    const cast=opening.find(cue=>cue.opening.shot === "cast")!;
    await slider.fill(String(Math.round((cast.opening.startMs+cast.baseDurationMs-200)*30/1000)));
    await expect(page.getByRole("heading",{name:cast.opening.player!.name,exact:true}).locator("../..")).toHaveCSS("opacity","0.5");
    await slider.fill(String(Math.round((door.opening.startMs + 1000) * 30 / 1000)));
    const video=page.locator('[data-werewolf-opening="door"] video');
    await expect(video).toBeVisible();
    await expect(video).toHaveCSS("object-position","50% 50%");
    await page.screenshot({path:testInfo.outputPath("werewolf-door-portrait.png")});
    await page.getByRole("button",{name:"Skip opening",exact:true}).click();
    const introduction=view.moments.find(moment=>moment.entry.kind === "speech" && moment.entry.text)!;
    const beforeSpeech=view.playback.filter(step=>step.cursor < introduction.cursor).flatMap(step=>step.durationsMs).reduce((sum,duration)=>sum+duration,0);
    await slider.fill(String(Math.round((door.opening.totalMs + beforeSpeech + 1500) * 30 / 1000)));
    const bubble=page.locator('[data-speech-bubble]');
    await expect(bubble).toBeVisible();
    await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
    await expect(page.locator('[data-player-theater="true"]')).toHaveCSS("width",`${page.viewportSize()!.width}px`);
    await expect(page.locator('[data-player-theater="true"]')).toHaveCSS("height",`${page.viewportSize()!.height}px`);
    expect(await page.evaluate(()=>document.fullscreenElement)).toBeNull();
    await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
    await page.getByRole("button",{name:"Enter fullscreen",exact:true}).click();
    const player=page.locator('[data-player-fullscreen="true"]');
    await expect(player).toHaveAttribute("popover","manual");
    for (const colorScheme of ["dark","light"] as const) {
      await page.emulateMedia({colorScheme});
      await expect(bubble.locator("blockquote")).toHaveCSS("color","rgb(255, 255, 255)");
      await expect(player).toHaveCSS("color-scheme","dark");
      expect(await player.evaluate(element=>element.getBoundingClientRect().width)).toBe(390);
      await page.screenshot({path:testInfo.outputPath(`werewolf-fullscreen-${colorScheme}.png`)});
    }
    await page.getByRole("button",{name:"Exit fullscreen",exact:true}).click();
    await expect(bubble.locator("blockquote")).toHaveCSS("color","rgb(255, 255, 255)");
  });

  test("fullscreen portrait player preserves speech through fallback, rotation and exit", async ({ page }) => {
    const slug = "fullscreen-portrait-fixture";
    await page.emulateMedia({colorScheme:"dark"});
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
    await page.setViewportSize({ width: 390, height: 844 });
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    const speech = "We can make this plan work together. ".repeat(70);
    fixture.publish(JSON.stringify({ type: "message", entry: {
      entrySequence: 1, round: 0, phase: "INTRODUCTION", from: scenario.roster[0]!.id,
      scope: "public", text: speech, timestamp: Date.now(),
    } }));
    await expect(page.getByRole("button", { name: "Enter fullscreen" })).toBeVisible();
    await expect(page.locator('[data-solo-image] blockquote').locator('..')).toHaveCSS("opacity", "1");
    await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "Enter fullscreen" }).click();
    const player = page.locator('[data-player-fullscreen="true"]');
    await expect(player).toBeVisible();
    await expect(player.locator("blockquote")).toHaveCSS("color","rgb(255, 255, 255)");
    await expect(player).toHaveCSS("color-scheme","dark");
    await player.getByRole("button",{name:"Player settings",exact:true}).click();
    const settings = player.getByRole("dialog",{name:"Player settings"});
    await expect(settings.getByText("Keyboard shortcuts")).toBeVisible();
    await settings.getByRole("button",{name:"Close settings",exact:true}).click();
    await expect(player.getByLabel(/Page 1 of/)).toBeVisible();
    const before = await player.locator('[data-solo-image]').getAttribute('aria-label');
    // Fullscreen resize may still repaginate text while retaining the reading position.
    await expect(player.locator('[data-solo-image]')).toHaveAttribute('aria-label', before!);
    await expect(player.getByLabel(/Page 1 of/)).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(player.getByLabel(/Page 1 of/)).toBeVisible();
    // ResizeObserver updates frame geometry and pagination in separate passes.
    // Assert both together so an old page size cannot satisfy an earlier check.
    await expect.poll(() => player.locator('blockquote').evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.top >= 0 && bounds.bottom <= window.innerHeight
        && element.scrollHeight <= element.clientHeight + 1;
    })).toBe(true);
    await player.getByRole("button", { name: /Play\b/ }).filter({ visible: true }).click();
    await player.getByRole("img").click();
    const controls = player.locator('[data-replay-controls]');
    await expect(controls).toHaveClass(/opacity-0/);
    const picture = await player.getByRole("img").boundingBox();
    if (!picture) throw new Error("Missing fullscreen portrait bounds");
    await page.mouse.move(picture.x + 5, picture.y + 5);
    await expect(controls).toHaveClass(/opacity-100/);
    await expect(controls).toHaveClass(/opacity-0/, { timeout: 5000 });
    await page.keyboard.press("Space");
    await expect(controls).toHaveClass(/opacity-100/);
    await page.getByRole("button", { name: "Exit fullscreen" }).press("Escape");
    await expect(player).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Enter fullscreen" })).toBeFocused();
    await expect(page.getByRole("button", { name: /Play\b/ }).filter({ visible: true })).toBeVisible();
    expect(await page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");
  });

  test("room edge fill uses neighboring panels without changing speech or framing", async ({ page }, testInfo) => {
    await page.clock.install();
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const slug = "stage-edge-fill";
    const actor = createFormatKernelViewerScenario("two_names_declined").roster[0]!;
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
    const panel = (name: string) => ({ imageUrl: `/stage-${name}.svg`, annotatedImageUrl: "", participantIds: [actor.id], visibleParticipantIds: [actor.id], pointers: [], anchors: [{ playerId: actor.id, label: 1, confidence: "clear", head: { x: .44, y: .12, width: .12, height: .12 } }] });
    await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: true, status: null, portraits: {}, scenes: [{ id: "room", roomId: "lobby", version: 1, imageUrl: "/stage-center.svg", participantIds: [actor.id], afterDialogueSequence: 0, anchors: panel("center").anchors,
      shots: { mode: "groups", overview: null, groups: [{ ...panel("left"), participantIds: [], visibleParticipantIds: [], anchors: [] }, panel("center"), { ...panel("right"), participantIds: [], visibleParticipantIds: [], anchors: [] }] },
    }] } }));
    for (const [side, color] of [["left", "#856849"], ["center", "#a09583"], ["right", "#5f705b"]]) await page.route(`**/stage-${side}.svg`, route => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200"><defs><linearGradient id="wall"><stop stop-color="${color}"/><stop offset="1" stop-color="#d2c5ac"/></linearGradient></defs><rect width="800" height="1200" fill="url(#wall)"/><path d="M0 860H800V1200H0Z" fill="${color}"/><circle cx="400" cy="212" r="72" fill="#c3a380"/><path d="M330 290H470L490 730H440V1150H395V730H375V1150H335V730H310Z" fill="#485144"/></svg>` }));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: 1, round: 0, phase: "LOBBY", from: actor.id, scope: "public", text: "The room stays clear while the edges extend around us.", visualScene: { id: "room", roomId: "lobby" }, timestamp: Date.now() } }));
    const room = page.getByRole("region", { name: "Current room" });
    await expect(room.locator("[data-speech-bubble]")).toHaveCSS("opacity", "1");
    await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
    const left = room.locator('[data-backdrop-side="left"] img');
    const right = room.locator('[data-backdrop-side="right"] img');
    await expect(left).toHaveAttribute("src", /stage-left.svg$/);
    await expect(right).toHaveAttribute("src", /stage-right.svg$/);
    await expect(left).toHaveCSS("filter", /blur\(8px\)/);
    await expect(room).toHaveAttribute("data-panel-treatment", "separate");
    await expect(room.getByRole("img")).toHaveCount(1);
    await room.screenshot({ path: testInfo.outputPath("room-content-edges.png") });
    await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
    for (const size of [{ width: 1920, height: 1080 }, { width: 3440, height: 1440 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await expect.poll(async () => Math.round((await room.locator("[data-stage-backdrop]").boundingBox())!.width)).toBe(size.width);
      await expect(room.locator("[data-speech-bubble]")).toContainText("The room stays clear");
      await expect(room.getByRole("img")).toHaveAttribute("src", /stage-center.svg$/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await room.screenshot({ path: testInfo.outputPath(`room-edges-${size.width}.png`) });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const next = createFormatKernelViewerScenario("two_names_declined").roster[1]!;
    fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: 2, round: 0, phase: "LOBBY", from: next.id, scope: "public", text: "Now the neighboring panel comes into view.", visualScene: { id: "room", roomId: "lobby" }, timestamp: Date.now() } }));
    await playbackKey(page, "ArrowRight");
    await page.clock.runFor(200);
    await playbackKey(page, "ArrowRight");
    await page.clock.runFor(500);
    const sceneLayers = room.locator('img[alt="Current conversation scene"]');
    await expect(sceneLayers).toHaveCount(2);
    await page.clock.runFor(150);
    const outgoing = room.locator('[data-scene-exiting="true"]');
    await expect.poll(() => outgoing.evaluate(layer => {
      const style = getComputedStyle(layer);
      return Number(style.opacity) > 0 && Number(style.opacity) < 1 && style.filter !== "blur(0px)";
    })).toBe(true);
    await room.screenshot({ path: testInfo.outputPath("room-panel-transition.png") });
    await page.clock.runFor(800);
    await expect(sceneLayers).toHaveCount(1);
    await expect(sceneLayers).toHaveAttribute("src", /stage-left.svg$/);
    await expect(left).toHaveAttribute("src", /stage-left.svg$/);
    await expect(left).toHaveCSS("filter", /blur\(24px\)/);
    await expect(right).toHaveAttribute("src", /stage-center.svg$/);
    await expect(right).toHaveCSS("filter", /blur\(8px\)/);
    await room.screenshot({ path: testInfo.outputPath("room-at-strip-edge.png") });
  });

  test("separate lobby views keep full framing across speakers and blur outgoing scenes", async ({ page }, testInfo) => {
    await page.clock.install();
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const slug = "focal-speaker-camera";
    const cast = createFormatKernelViewerScenario("two_names_declined").roster.slice(0, 3);
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
    const panel = (index: number) => ({ imageUrl: `/camera-${index}.svg`, annotatedImageUrl: "", participantIds: (index ? [cast[2]!] : cast.slice(0, 2)).map(player => player.id),
      visibleParticipantIds: (index ? [cast[2]!] : cast.slice(0, 2)).map(player => player.id), pointers: [],
      anchors: (index ? [cast[2]!] : cast.slice(0, 2)).map((player, seat) => ({ playerId: player.id, label: seat + 1, confidence: "clear", head: { x: index ? .34 : seat ? .70 : .14, y: .12, width: .12, height: .12 } })) });
    await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: true, status: null, portraits: {}, scenes: [{ id: "room", roomId: "lobby", version: 1, imageUrl: panel(0).imageUrl,
      participantIds: cast.map(player => player.id), anchors: panel(0).anchors, afterDialogueSequence: 0, shots: { mode: "groups", overview: null, groups: [panel(0), panel(1)] } }] } }));
    for (const index of [0, 1]) await page.route(`**/camera-${index}.svg`, route => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200"><rect width="800" height="1200" fill="${index ? "#6c7568" : "#9c886f"}"/><path d="M0 860H800V1200H0Z" fill="#4c443c"/>${(index ? [.4] : [.2, .76]).map(x => `<circle cx="${800 * x}" cy="216" r="55" fill="#c3a380"/><rect x="${800 * x - 42}" y="285" width="84" height="800" fill="#485144"/>`).join("")}</svg>` }));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const say = (index: number) => fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: index + 1, round: 0, phase: "LOBBY", from: cast[index]!.id, scope: "public", text: `Accepted line ${index + 1}.`, visualScene: { id: "room", roomId: "lobby" }, timestamp: Date.now() } }));
    say(0);
    const room = page.getByRole("region", { name: "Current room", exact: true });
    await expect(room.getByRole("img")).toHaveAttribute("src", /camera-0.svg$/);
    await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
    await page.clock.runFor(1000);
    const speakerCenter = (x: number) => room.getByRole("img").evaluate((image, point) => { const rect = image.getBoundingClientRect(); return rect.left + rect.width * point; }, x);
    await expect(room).toHaveAttribute("data-panel-treatment", "separate");
    const firstFrame = (await room.getByRole("img").boundingBox())!;
    expect(firstFrame.x + firstFrame.width / 2).toBeCloseTo(960, 0);
    const roomFrame = (await room.boundingBox())!;
    expect(firstFrame.x).toBeGreaterThanOrEqual(roomFrame.x);
    expect(firstFrame.x + firstFrame.width).toBeLessThanOrEqual(roomFrame.x + roomFrame.width);
    await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
    say(1);
    say(2);
    await room.click();
    await page.clock.runFor(200);
    await room.click();
    await page.clock.runFor(650);
    const midPan = await speakerCenter(.76);
    expect(midPan).toBeGreaterThan(960);
    expect(midPan).toBeLessThan(1364);
    const focus = Number.parseFloat(await room.getByRole("img").evaluate(image => (image as HTMLElement).style.getPropertyValue("--focus-x")));
    expect(focus).toBeGreaterThan(20);
    expect(focus).toBeLessThan(76);
    await page.clock.runFor(600);
    await expect(room.locator("[data-speech-bubble]")).toContainText("Accepted line 2.");
    expect(await room.getByRole("img").boundingBox()).toEqual(firstFrame);
    expect(await speakerCenter(.76)).toBeCloseTo(firstFrame.x + firstFrame.width * .76, 0);
    await room.screenshot({ path: testInfo.outputPath("centered-second-speaker.png") });
    await room.click();
    await page.clock.runFor(200);
    await room.click();
    await page.clock.runFor(500);
    await expect(room.locator('[data-scene-exiting="true"]')).toHaveCount(1);
    await page.clock.runFor(150);
    const outgoing = room.locator('[data-scene-exiting="true"]');
    const faded = await outgoing.evaluate(layer => ({ opacity: Number(getComputedStyle(layer).opacity), blur: Number.parseFloat(getComputedStyle(layer).filter.slice(5)) }));
    expect(faded.opacity).toBeGreaterThan(0);
    expect(faded.opacity).toBeLessThan(1);
    expect(faded.blur).toBeGreaterThan(0);
    await room.screenshot({ path: testInfo.outputPath("outgoing-frame-blur.png") });
    await page.clock.runFor(800);
    await expect(room.locator('[data-scene-exiting="true"]')).toHaveCount(0);
    await expect(room.getByRole("img")).toHaveAttribute("src", /camera-1.svg$/);
    expect(await room.getByRole("img").boundingBox()).toEqual(firstFrame);
    expect(await speakerCenter(.4)).toBeCloseTo(firstFrame.x + firstFrame.width * .4, 0);
    await expect(room.locator("[data-speech-bubble]")).toContainText("Accepted line 3.");
  });

  test.describe("fullscreen control inactivity", () => {
  test.use({hasTouch:true});
  for (const mode of ["fullscreen","theater"] as const) test(`${mode} controls hide after inactivity without advancing a crowded huddle`, async ({page}, testInfo) => {
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", {configurable:true,value:false}));
    await page.clock.install();
    await page.setViewportSize({width:844,height:390});
    const slug = "crowded-format-huddle-controls";
    const fixture = createFormatKernelViewerScenario("majority_elimination_clear");
    const roster = [...fixture.roster,...Array.from({length:8},(_,index)=>({...fixture.roster[0]!,id:`extra-${index}`,name:`Contestant ${index+1}`}))];
    await installDeterministicFormatGame(page,{slug,scenarioId:"majority_elimination_clear",status:"completed",roster});
    const members = roster.slice(0,11);
    setFormatTranscript(page,slug,[{id:101,entrySequence:101,firstDurableEventSequence:61,gameId:slug,round:2,phase:"FORMAT_MINGLE",scope:"huddle",dialogueKind:"huddle_speech",fromPlayerId:members[0]!.id,fromPlayerName:members[0]!.name,toPlayerIds:members.slice(1).map(player=>player.id),text:"We can hold our votes together, but only if everyone understands who is actually at risk. I want to hear the people who have not spoken yet before we settle on a name. If the plan changes, tell the whole group rather than leaving one person to discover it when the votes are revealed.",timestamp:101,allianceSession:{sessionId:"s",allianceId:"a",allianceName:"The Night Shift",memberIds:members.map(player=>player.id)}}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"Pause replay");
    await page.getByRole("button",{name:mode === "fullscreen" ? "Enter fullscreen" : "Enter theater mode",exact:true}).click();
    const room=page.locator("[data-paginated-portrait-room]");
    await advanceUntilVisible(page,room,"crowded format huddle",150);
    await page.getByRole("button",{name:"Play replay",exact:true}).click({force:true});
    await page.clock.runFor(1800);
    await page.getByRole("button",{name:"Pause replay",exact:true}).click({force:true});
    await expect(page.locator('[data-active-format="majority_elimination"]')).toBeVisible();
    const controls=page.locator(`[data-player-${mode}="true"] [data-replay-controls]`).filter({has:page.locator("[data-watch-transport]")});
    for (const size of [{width:844,height:390},{width:360,height:240},{width:320,height:480}]) {
      await page.setViewportSize(size);
      await page.mouse.move(2,2);
      await page.evaluate(() => {if(document.activeElement instanceof HTMLElement) document.activeElement.blur();});
      await page.clock.runFor(3600);
      await expect(controls).toHaveClass(/opacity-0/);
      await expect(controls).toHaveCSS("opacity","0");
      await room.screenshot({path:testInfo.outputPath(`crowded-format-huddle-${mode}-${size.width}.png`)});
      await expect(room.locator("[data-speech-bubble] [data-speech-page-copy]")).not.toBeEmpty();
      const before=await room.getAttribute("data-cast-page");
      const frame=await page.getByRole("slider",{name:"Replay position"}).inputValue();
      if(size.width===360) {
        const bounds=await room.boundingBox();
        if(!bounds) throw new Error("Missing room");
        await page.touchscreen.tap(bounds.x+5,bounds.y+5);
      } else if(size.width===320) {
        const bounds=await room.boundingBox();
        if(!bounds) throw new Error("Missing room");
        await page.mouse.move(bounds.x+5,bounds.y+5);
        await expect(controls).toHaveClass(/opacity-100/);
        await page.mouse.click(bounds.x+5,bounds.y+5);
      } else await room.click({position:{x:5,y:5},force:true});
      await expect(controls).toHaveClass(/opacity-100/);
      await expect(room).toHaveAttribute("data-cast-page",before!);
      await expect(page.getByRole("slider",{name:"Replay position"})).toHaveValue(frame);
      await expect(page.getByRole("button",{name:"Play replay",exact:true})).toBeVisible();
    }
    await page.getByRole("button",{name:"Play replay",exact:true}).focus();
    await page.keyboard.press("Tab");
    await expect(controls.locator(":focus-visible")).toHaveCount(1);
    await page.clock.runFor(4000);
    await expect(controls).toHaveClass(/opacity-100/);
    await page.evaluate(() => {if(document.activeElement instanceof HTMLElement) document.activeElement.blur();});
    await page.clock.runFor(3600);
    await expect(controls).toHaveClass(/opacity-0/);
    await page.getByRole("button",{name:"Play replay",exact:true}).focus();
    await expect(controls).toHaveClass(/opacity-100/);
  });

  test("format rules remain readable on a short fullscreen screen", async ({page}) => {
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", {configurable:true,value:false}));
    await page.clock.install();
    await page.setViewportSize({width:320,height:240});
    const slug="short-format-rules";
    const roster=createFormatKernelViewerScenario("safety_bounce_tie").roster;
    await installDeterministicFormatGame(page,{slug,scenarioId:"safety_bounce_tie",status:"completed"});
    setFormatTranscript(page,slug,[{id:101,entrySequence:101,firstDurableEventSequence:31,gameId:slug,round:2,phase:"FORMAT_MINGLE",scope:"huddle",dialogueKind:"huddle_speech",fromPlayerId:roster[0]!.id,fromPlayerName:roster[0]!.name,toPlayerIds:[roster[1]!.id],text:"Let's plan together.",timestamp:101,allianceSession:{sessionId:"s",allianceId:"a",allianceName:"The Night Shift",memberIds:roster.slice(0,2).map(player=>player.id)}}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"Pause replay");
    await page.getByRole("button",{name:"Enter fullscreen",exact:true}).click();
    const button=page.getByRole("button",{name:"Read Safety Bounce format rules"});
    await advanceUntilVisible(page,button,"Safety Bounce Mingle",150);
    await button.click();
    const dialog=page.getByRole("dialog",{name:"Safety Bounce"});
    await expect(dialog).toBeVisible();
    const fits=await dialog.evaluate(element=>{const rect=element.getBoundingClientRect();return rect.top>=0 && rect.bottom<=innerHeight && rect.left>=0 && rect.right<=innerWidth;});
    expect(fits).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();
  });
  });

  test("Mingle without full-body art rotates its exact audience in the shared fullscreen player", async ({ page }, testInfo) => {
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const slug = "stage-portrait-mingle";
    const cast = createFormatKernelViewerScenario("two_names_declined").roster.slice(0, 3);
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
    await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: false, status: null,
      portraits: Object.fromEntries(cast.map((player, index) => [player.id, viewerUrl(`/avatars/personas/${["honest", "social", "aggressive"][index]}.png`)])), fullBodies: {}, scenes: [] } }));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    const say = (index: number, sequence: number) => fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: sequence, round: 1, phase: "FORMAT_MINGLE", from: cast[index]!.id, scope: "mingle", to: cast.filter((_, seat) => seat !== index).map(player => player.id), roomId: 2, text: index ? "We can make this room work together." : "Who wants to make a plan?", timestamp: Date.now() } }));
    say(0, 1);
    const room = page.getByRole("region", { name: "Mingle room 2" });
    await expect(room.locator("[data-room-backdrop]")).toHaveAttribute("data-room-backdrop", "/visual/influence/rooms-v1/mingle-2.jpg");
    await expect(room.locator("[data-room-player]")).toHaveCount(3);
    await expect(room.locator('[data-active-speaker="true"]')).toHaveAttribute("data-room-player", cast[0]!.id);
    await expect(room.locator("[data-speech-bubble]")).toHaveCSS("opacity", "1");
    say(2, 2);
    await expect(room.locator('[data-active-speaker="true"]')).toHaveAttribute("data-room-player", cast[2]!.id);
    await expect(room.locator("[data-speech-bubble]")).toHaveCSS("opacity", "1");
    await expect(room.getByRole("img", { name: cast[2]!.name })).toHaveAttribute("src", /aggressive.png$/);
    await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
    await room.evaluate(element => Object.assign(element.style, { width: "390px", height: "300px", flex: "none" }));
    await expect.poll(async () => {
      const bounds = (await room.boundingBox())!;
      return [Math.round(bounds.width), Math.round(bounds.height)];
    }).toEqual([390, 300]);
    await expect.poll(() => room.evaluate(element => {
      const stage = element.getBoundingClientRect();
      return [...element.querySelectorAll("[data-room-player] img, [data-room-player] p")].every(child => {
        const bounds = child.getBoundingClientRect();
        return bounds.top >= stage.top - 1 && bounds.bottom <= stage.bottom + 1;
      });
    })).toBe(true);
    await room.screenshot({ path: testInfo.outputPath("portrait-mingle-embedded-390x300.png") });
    await room.evaluate(element => {
      for (const property of ["width", "height", "flex"]) element.style.removeProperty(property);
    });
    await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
    for (const size of [{ width: 1920, height: 1080 }, { width: 3440, height: 1440 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      const bubble = room.locator("[data-speech-bubble]");
      await expect(bubble).toContainText("We can make this room work together.");
      await expect.poll(async () => Math.round((await room.boundingBox())!.width)).toBe(size.width);
      await expect.poll(() => room.getByRole("img").evaluateAll(images => images.every(image => {
        const rect = image.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      }))).toBe(true);
      if (size.height >= 600) {
        // The DOM resizes before ResizeObserver updates the portrait layout.
        await expect.poll(() => room.evaluate(element => {
          const bubble = element.querySelector("[data-speech-bubble]")!.getBoundingClientRect();
          const speaker = element.querySelector('[data-active-speaker="true"]')!.getBoundingClientRect();
          return Math.abs(bubble.x + bubble.width / 2 - speaker.x - speaker.width / 2);
        })).toBeLessThan(2);
      }
      const bounds = await bubble.boundingBox();
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(size.height - 120);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await room.screenshot({ path: testInfo.outputPath(`portrait-mingle-${size.width}.png`) });
    }
  });

  test("portrait-room speech uses the space above the speaker before adding pages", async ({ page }, testInfo) => {
    await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const slug = "portrait-speech-space";
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const roster = Array.from({ length: 12 }, (_, index) => ({
      ...scenario.roster[index % scenario.roster.length]!, id: `person-${index}`, name: `Person ${index + 1}`,
    }));
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", roster, status: "in_progress", initialDecisionCount: 0 });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    const text = "I’d probably take the aunt’s notes and pretend they were part of the recipe all along. But first I’d ask everyone what they noticed, because someone always remembers the detail that changes the whole story. If we compare those details now, we can make a plan together instead of guessing who to trust.";
    fixture.publish(JSON.stringify({ type: "message", entry: {
      entrySequence: 1, round: 0, phase: "LOBBY", from: roster[0]!.id,
      scope: "public", text, timestamp: Date.now(),
    } }));
    const room = page.getByRole("region", { name: "Lobby", exact: true });
    const bubble = room.locator("[data-speech-bubble]");
    await expect(bubble).toHaveCSS("opacity", "1");
    await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
    for (const size of [{ width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await expect.poll(async () => Math.round((await room.boundingBox())!.width)).toBe(size.width);
      await expect.poll(() => room.evaluate(element => {
        const stage = element.getBoundingClientRect();
        const bubble = element.querySelector("[data-speech-bubble]")!.getBoundingClientRect();
        const tail = element.querySelector("[data-speech-bubble] > [aria-hidden]")!.getBoundingClientRect();
        const speaker = element.querySelector('[data-active-speaker="true"] img')!.getBoundingClientRect();
        const copy = element.querySelector("[data-speech-bubble] > div")!;
        return bubble.top >= stage.top + 43 && bubble.left >= stage.left
          && bubble.right <= stage.right && speaker.top - tail.bottom >= 4
          && speaker.top - tail.bottom <= 16
          && Math.abs(tail.left + tail.width / 2 - speaker.left - speaker.width / 2) < 2
          && copy.scrollHeight <= copy.clientHeight + 1;
      })).toBe(true);
      await expect(bubble).toContainText(text);
      await expect(bubble.locator('[aria-label^="Page "]')).toHaveCount(0);
      if (size.width < 600) expect((await bubble.boundingBox())!.width).toBeGreaterThan(size.width * .85);
      await room.screenshot({ path: testInfo.outputPath(`portrait-speech-space-${size.width}.png`) });
    }
  });

  for (const [phase, roomId] of [["LOBBY", "lobby"], ["MINGLE", "mingle-1"], ["JURY_QUESTIONS", "finals"]] as const) {
    test(`${phase} bubbles fade, hold a clear scene, and pan between paused clicks`, async ({ page }, testInfo) => {
      await page.clock.install();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
      const slug = `speech-gaps-${roomId}`;
      const scenario = createFormatKernelViewerScenario("two_names_declined");
      const [first, second] = scenario.roster;
      const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
      await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: {
        enabled: true, status: null, portraits: {}, scenes: [{
          id: "room", roomId, version: 1, imageUrl: "/speech-room.svg", participantIds: [first!.id, second!.id], afterDialogueSequence: 0,
          anchors: [first!, second!].map((player, index) => ({ playerId: player.id, label: index + 1, confidence: "clear", head: { x: index === 0 ? .15 : .75, y: .2, width: .08, height: .12 } })),
        }],
      } }));
      await page.route("**/speech-room.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#34324b"/><circle cx="300" cy="240" r="85" fill="#bfa989"/><circle cx="1260" cy="240" r="85" fill="#99bfa9"/></svg>' }));
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
      await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      for (const [index, player] of [first!, second!].entries()) {
        fixture.publish(JSON.stringify({ type: "message", entry: {
          entrySequence: index + 1, round: 0, phase, from: player.id, scope: "public",
          text: index === 0 ? "The first accepted line." : "The second accepted line.",
          visualScene: { id: "room", roomId }, timestamp: Date.now() + index,
        } }));
        if (index === 0) await expect(page.getByRole("region", { name: "Current room" })).toBeVisible();
      }
      const room = page.getByRole("region", { name: "Current room" });
      const bubble = room.locator("[data-speech-bubble]");
      await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
      await page.clock.runFor(900);
      await expect(bubble).toContainText("The first accepted line.");
      await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
      await room.click();
      await page.clock.runFor(100);
      const fading = Number(await bubble.evaluate(element => getComputedStyle(element).opacity));
      expect(fading).toBeGreaterThan(0);
      expect(fading).toBeLessThan(1);
      await page.clock.runFor(100);
      await expect(bubble).toHaveCount(0);
      const oldLeft = await room.getByRole("img").evaluate(element => element.getBoundingClientRect().left);
      await page.clock.runFor(10_000);
      await expect(bubble).toHaveCount(0);
      await room.screenshot({ path: testInfo.outputPath(`${roomId}-clear-scene.png`) });
      const controls = page.locator('[data-player-fullscreen="true"] [data-replay-controls]').filter({has:page.locator("[data-watch-transport]")});
      await expect(controls).toHaveClass(/opacity-0/);
      await room.click();
      await expect(controls).toHaveClass(/opacity-100/);
      expect(await room.getByRole("img").evaluate(element => element.getBoundingClientRect().left)).toBe(oldLeft);
      await room.click();
      await page.clock.runFor(650); // 400 ms clear hold, then 250 ms into the camera pan.
      await expect(bubble).toHaveCount(0);
      const panningLeft = await room.getByRole("img").evaluate(element => element.getBoundingClientRect().left);
      expect(panningLeft).toBeLessThan(oldLeft);
      await page.clock.runFor(400); // Camera has settled; next bubble has not faded in yet.
      await expect(bubble).toHaveCount(0);
      await page.clock.runFor(200);
      await expect(bubble).toContainText("The second accepted line.");
      await expect(bubble).toHaveCSS("opacity", "1");
      await page.clock.runFor(10_000);
      await expect(bubble).toContainText("The second accepted line.");
      await room.click(); // Reveal the hidden transport without advancing the paused scene.
      await expect(page.getByRole("button", { name: /Play\b/ }).filter({ visible: true })).toBeVisible();
    });
  }

  test("fullscreen enters and exits without changing paused speech", async ({ page },testInfo) => {
    const probe = await page.context().newPage();
    await probe.setContent('<button>Fullscreen capability</button>');
    await probe.locator("button").evaluate(button => button.addEventListener("click", () => {
      void document.documentElement.requestFullscreen().then(() => { document.body.dataset.result = "granted"; }, () => { document.body.dataset.result = "rejected"; });
    }));
    await probe.getByRole("button", {name: "Fullscreen capability"}).click();
    await expect.poll(() => probe.locator("body").getAttribute("data-result")).not.toBeNull();
    const nativeAvailable = await probe.locator("body").getAttribute("data-result") === "granted";
    await probe.close();
    await page.addInitScript(() => {
      const request = HTMLElement.prototype.requestFullscreen;
      HTMLElement.prototype.requestFullscreen = async function(options) {
        try { await request.call(this, options); document.documentElement.dataset.fullscreenRequest = "granted"; }
        catch (error) { document.documentElement.dataset.fullscreenRequest = "rejected"; throw error; }
      };
    });
    await page.clock.install();
    const slug = "native-fullscreen-fixture";
    await page.setViewportSize({ width: 1280, height: 800 });
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    fixture.publish(JSON.stringify({ type: "message", entry: {
      entrySequence: 1, round: 0, phase: "INTRODUCTION", from: scenario.roster[0]!.id,
      scope: "public", text: "The same speech stays on screen. ".repeat(20), timestamp: Date.now(),
    } }));
    const speech = page.locator('[data-solo-image] blockquote');
    await expect(page.getByRole("region", { name: "Introduction: Atlas", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Pause/ }).filter({ visible: true })).toBeVisible();
    // Start within the reading interval, after the solo entrance/settling hold.
    // Hydration can briefly render a readable paused seek at elapsed time zero.
    await page.clock.runFor(1_500);
    await expect(speech.locator('..')).toHaveCSS("opacity", "1");
    await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
    await expect(speech).toContainText("The same speech stays on screen.");
    await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
    const theater=page.locator('[data-player-theater="true"]');
    await expect(theater).toHaveCSS("width","1280px");
    await expect(theater).toHaveCSS("height","800px");
    expect(await page.evaluate(()=>document.fullscreenElement)).toBeNull();
    await expect(speech).toContainText("The same speech stays on screen.");
    await page.getByRole("button",{name:"Player settings",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"Player settings"})).toBeVisible();
    await page.screenshot({path:testInfo.outputPath("theater-settings.png")});
    await page.keyboard.press("Escape");
    await expect(theater).toBeVisible();
    await page.getByRole("button",{name:"Exit theater mode",exact:true}).press("Escape");
    await expect(page.getByRole("button",{name:"Enter theater mode",exact:true})).toBeFocused();
    await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
    await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
    await expect(page.locator('[data-player-fullscreen="true"]')).toBeVisible();
    const fullscreenRequest = await page.evaluate(() => document.documentElement.dataset.fullscreenRequest);
    expect(["granted", "rejected"]).toContain(fullscreenRequest);
    if (nativeAvailable) expect(fullscreenRequest).toBe("granted");
    expect(await page.evaluate(() => Boolean(document.fullscreenElement))).toBe(fullscreenRequest === "granted");
    await expect(speech).toContainText("The same speech stays on screen.");
    await expect(page.getByRole("button", { name: /Play\b/ }).filter({ visible: true })).toBeVisible();
    await page.getByRole("button", { name: "Exit fullscreen", exact: true }).click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
    await expect(speech).toContainText("The same speech stays on screen.");
    await expect(page.getByRole("button", { name: "Enter fullscreen", exact: true })).toBeFocused();
  });

  test("solo clicks fade speech before exiting and seeks wait for a reveal click", async ({ page }) => {
    await page.clock.install();
    const slug = "solo-click-fixture";
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const actor = scenario.roster[0]!;
    const target = scenario.roster[1]!;
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
    await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: false, status: null, portraits: {}, scenes: [], fullBodies: { [actor.id]: "/solo-click.svg" } } }));
    await page.route("**/solo-click.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#393532"/></svg>' }));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const send = (entry: Record<string, unknown>) => fixture.publish(JSON.stringify({ type: "message", entry }));
    send({ entrySequence: 1, round: 0, phase: "INTRODUCTION", from: actor.id, scope: "public", text: "I intend to win your trust.", timestamp: Date.now() });
    const solo = page.locator('[data-solo-image="full-body"]');
    await expect(solo).toBeVisible();
    await page.clock.runFor(100);
    await expect(solo.locator("blockquote")).toHaveCount(0);
    await solo.click();
    await page.clock.runFor(300);
    await expect(solo.locator("blockquote")).toContainText("I intend to win your trust.");
    await expect(solo.locator("blockquote").locator("..")).toHaveCSS("opacity", "1");
    send({ entrySequence: 2, round: 0, phase: "INTRODUCTION", from: actor.id, scope: "public", text: "Private thinking must not be spoken.", acceptedBallot: { voterId: actor.id, targetId: target.id, purpose: "empower" }, timestamp: Date.now() + 1 });
    await solo.click();
    await page.clock.runFor(125);
    const opacity = Number(await solo.locator("blockquote").locator("..").evaluate(element => getComputedStyle(element).opacity));
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
    await solo.click();
    await expect(solo).toHaveAttribute("aria-label", `Introduction: ${actor.name}`);
    await page.clock.runFor(875);
    await expect(solo).toHaveAttribute("aria-label", `Ballot: ${actor.name}`);
    await expect(solo.locator("blockquote")).toHaveCount(0);
    await solo.click();
    await page.clock.runFor(300);
    await expect(solo.locator("blockquote")).toContainText(target.name);
    await expect(solo.locator("blockquote")).not.toContainText("Private thinking");
    await restartReplay(page);
    await skipOpening(page);
    await expect(solo.locator("blockquote")).toHaveCount(0);
    await solo.click();
    await page.clock.runFor(300);
    await expect(solo.locator("blockquote")).toContainText("I intend to win your trust.");
    await expect(solo.locator("blockquote").locator("..")).toHaveCSS("opacity", "1");
  });

  for (const confirmedHead of [false, true]) {
    test(`full-body solo speech and House summary stay legible in fullscreen (${confirmedHead ? "confirmed head" : "legacy fallback"})`, async ({ page }, testInfo) => {
      // Chromium cannot resize its native fullscreen window. Exercise rotation
      // in the viewport fallback; native entry/exit is covered separately.
      await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
      const slug = "full-body-solo-fixture";
      const scenario = createFormatKernelViewerScenario("two_names_declined");
      const actor = scenario.roster[0]!;
      const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0 });
      await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: false, status: null, portraits: {}, scenes: [], fullBodies: { [actor.id]: "/solo-fixture.svg" }, fullBodyHeads: confirmedHead ? { [actor.id]: { x: 0.4, y: 0.09, width: 0.2, height: 0.14 } } : {} } }));
      await page.route("**/solo-fixture.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#393532"/><circle cx="200" cy="90" r="40" fill="#bd9d70"/><path d="M160 140H240L260 360H230V560H205V360H195V560H170V360H140Z" fill="#ded4c0"/></svg>' }));
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
      await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
      fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: 1, round: 0, phase: "INTRODUCTION", from: actor.id, scope: "public", text: "I intend to win your trust.", timestamp: Date.now() } }));
      const solo = page.locator('[data-solo-image="full-body"]');
      await expect(solo).toBeVisible();
      await expect(solo.getByRole("img")).toHaveAttribute("src", /\/solo-fixture\.svg$/);
      const enter = page.getByRole("button", { name: "Enter fullscreen", exact: true });
      const fullscreenControl = await enter.boundingBox();
      expect(fullscreenControl!.width).toBeGreaterThanOrEqual(40);
      expect(fullscreenControl!.height).toBeGreaterThanOrEqual(40);
      await enter.click();
      await expect(solo.locator('blockquote').locator('..')).toHaveCSS("opacity", "1");
      await page.getByRole("button", { name: /Pause/ }).filter({ visible: true }).click();
      for (const size of [{ width: 1280, height: 800 }, { width: 3440, height: 1440 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
        await page.setViewportSize(size);
        await expect(solo.getByRole("img")).toHaveCSS("object-fit", "contain");
        const bubble = solo.locator("blockquote");
        await expect(bubble).toContainText("I intend to win your trust.");
        // Character art keeps its aspect ratio and makes room for speech:
        // centered with head-anchored speech beside the face on wide screens,
        // or floor-staged beneath speech on narrow portrait screens.
        const expectBeside = size.width >= 760;
        const headRightFraction = confirmedHead ? 0.4 + 0.2 : 0.38 + 0.24;
        await expect.poll(async () => {
          const image = (await solo.getByRole("img").boundingBox())!;
          const text = (await bubble.boundingBox())!;
          const headRight = image.x + image.width * headRightFraction;
          return image.width > 0 && image.height > 0
            && Math.abs(image.width / image.height - 2 / 3) < .01
            && image.x >= 0 && image.y >= 0
            && image.x + image.width <= size.width + 1 && image.y + image.height <= size.height
            && text.x >= 0 && text.x + text.width <= size.width + 1
            && (expectBeside
              ? headRight <= text.x + 1
              : text.y + text.height <= image.y + 1);
        }).toBe(true);
        const bounds = await bubble.evaluate(el => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, viewport: innerHeight, scroll: el.firstElementChild!.scrollHeight, client: el.firstElementChild!.clientHeight }));
        expect(bounds.top).toBeGreaterThanOrEqual(0);
        expect(bounds.bottom).toBeLessThan(bounds.viewport);
        expect(bounds.scroll).toBeLessThanOrEqual(bounds.client + 1);
        const backdrop = solo.locator("[data-room-backdrop]");
        await expect(backdrop).toHaveAttribute("data-room-backdrop", "/visual/influence/rooms-v1/lobby.jpg");
        await expect(backdrop).toHaveCSS("background-image", /url\(.*\/visual\/influence\/rooms-v1\/lobby\.jpg/);
        expect(await backdrop.evaluate(async element => {
          const image = new Image();
          image.src = element.getAttribute("data-room-backdrop")!;
          await image.decode();
          return image.naturalWidth;
        })).toBeGreaterThan(0);
        expect(Math.round((await backdrop.boundingBox())!.width)).toBe(size.width);
        await solo.screenshot({ path: testInfo.outputPath(`solo-edges-${size.width}.png`) });
      }
      fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: 2, round: 0, phase: "INTRODUCTION", from: null, scope: "system", dialogueKind: "house_summary", text: "The House has heard their promises. Now the game begins.", timestamp: Date.now() } }));
      await expect(page.getByRole("button", { name: "Next scene", exact: true })).toBeEnabled();
      await playbackKey(page, "ArrowRight");
      const house = page.getByRole("region", { name: "House summary" });
      await advanceUntilVisible(page, house, "House summary after hiding solo speech");
      const houseStage = page.locator("[data-influence-stage]");
      await expect(houseStage.locator("[data-room-backdrop]")).toHaveCount(1);
      await expect(houseStage.locator("[data-room-backdrop]")).toBeVisible();
      await expect(house).toContainText("The House has heard their promises.");
      const bounds = await house.boundingBox();
      expect(bounds!.width).toBeGreaterThan(300);
      await house.screenshot({path:testInfo.outputPath("house-summary-scenery.png")});
    });
  }

  for (const fullBody of [true, false]) {
    test(`vote ledger reveals receipts progressively and collects ${fullBody ? "full-body art" : "portraits"} before scene navigation skips the roll call`, async ({ page }, testInfo) => {
      await page.clock.install();
      await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
      await page.setViewportSize({ width: 1920, height: 1080 });
      const slug = `progressive-vote-ledger-${fullBody}`;
      const scenario = createFormatKernelViewerScenario("majority_elimination_clear");
      await installDeterministicFormatGame(page, { slug, scenarioId: "majority_elimination_clear", status: "completed" });
      await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: fullBody, status: null, scenes: [],
        portraits: Object.fromEntries(scenario.roster.map(player => [player.id, `/ledger-${player.id}.svg`])),
        fullBodies: fullBody ? Object.fromEntries(scenario.roster.map(player => [player.id, `/body-${player.id}.svg`])) : {},
      } }));
      await page.route(/\/(?:ledger|body)-[^/]+\.svg$/, route => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="${route.request().url().includes("/body-") ? 1200 : 800}"><rect width="800" height="1200" fill="#7c776b"/><circle cx="400" cy="220" r="100" fill="#d1b490"/><rect x="270" y="340" width="260" height="850" fill="#384950"/></svg>` }));
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
      await pauseAutoplay(page, "⏸ Pause");
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      const first = page.getByRole("region", { name: "Ballot: Atlas", exact: true });
      for (let step = 0; step < 10 && !await first.isVisible(); step++) await page.getByRole("button", { name: "Next scene", exact: true }).click();
      await expect(first).toBeVisible();
      await page.getByRole("button", { name: "Enter fullscreen", exact: true }).click();
      const ledger = page.locator("[data-vote-ledger]");
      // Scene and scrub navigation land on the readable ballot, including its receipt.
      await expect(ledger.locator("[data-ledger-voter]")).toHaveCount(1);
      await expect(page.locator('[data-format-cue="format_aggregate"]')).toHaveCount(0);
      await expect(first.getByRole("blockquote")).toHaveText("Lyra");
      await expect(ledger.locator("[data-ledger-voter]")).toHaveCount(1);
      await expect(ledger.locator('[data-running-total="lyra"]')).toHaveText("1");
      await expect(ledger).not.toContainText("Echo");
      await page.getByRole("button", { name: "Play replay", exact: true }).click();
      await page.clock.runFor(soloPresentationDurationMs("Lyra") - 1250 - 375);
      await page.getByRole("button", { name: "Pause replay", exact: true }).click();
      const collection = page.locator("[data-ballot-collection]");
      await expect(collection).toBeVisible();
      const held = await collection.getAttribute("style");
      await page.clock.runFor(1200);
      await expect(collection).toHaveAttribute("style", held!);
      await page.screenshot({ path: testInfo.outputPath("vote-portrait-collection.png") });
      await page.getByRole("button", { name: "Next scene", exact: true }).click();
      await expect(page.locator('[data-format-cue="format_aggregate"]')).toBeVisible();
      await page.getByRole("button", { name: "Previous room or scene", exact: true }).filter({ visible: true }).click();
      await expect(first).toBeVisible();
      await expect(ledger.locator("[data-ledger-voter]")).toHaveCount(1);
      await expect(collection).toHaveCount(0);
      for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
        await page.setViewportSize(viewport);
        await expect(ledger).toBeInViewport();
        await playbackKey(page, "ArrowRight");
        await page.clock.runFor(300);
        await expect(ledger.locator("[data-ledger-voter]")).toHaveCount(2);
        await assertLocatorInsideViewport(ledger, viewport.width);
        await page.getByRole("button", { name: /^Next (?:scene|▶▶)$/ }).filter({ visible: true }).click();
        await page.getByRole("button", { name: "Previous room or scene", exact: true }).filter({ visible: true }).click();
      }
    });
  }

  test("jury transcript receipts produce only one canonical round of votes before the winner", async ({ page }) => {
    await page.clock.install();
    const slug = "jury-single-reveal";
    const scenario = createFormatKernelViewerScenario("majority_elimination_tie");
    const voters = scenario.roster.slice(0, 3);
    const votes = Object.fromEntries(voters.map(voter => [voter.id, "rex"]));
    const decisions: ReturnType<typeof createFormatKernelViewerScenario>["decisions"] = [{
      type: "jury.winner_determined", sequence: 10, round: 2, phase: Phase.JURY_VOTE,
      timestamp: "2026-09-23T00:00:00.000Z", payload: { votes, winnerId: "rex" },
    }];
    await installDeterministicFormatGame(page, { slug, scenarioId: "majority_elimination_tie", status: "completed", decisions });
    await setFormatTranscript(page, slug, voters.map((voter, i) => ({
      id: i + 1, gameId: slug, entrySequence: i + 1, firstDurableEventSequence: 7 + i,
      phase: "JURY_VOTE", round: 2, scope: "system", dialogueKind: "system_announcement",
      fromPlayerId: null, fromPlayerName: "The House", toPlayerIds: null, text: "Recorded vote receipt", timestamp: i,
      acceptedBallot: { purpose: "winner", voterId: voter.id, targetId: "rex" },
    })));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await skipOpening(page);
    await expect(page.getByRole("region", { name: "Ballot: Atlas" }).locator("blockquote").locator("..")).toHaveCSS("opacity", "1");
    await pauseAutoplay(page, "⏸ Pause");
    for (const voter of voters) {
      await assertSoloBallot(page, voter.name, "Rex");
      // A mounted bubble can still be fading in; finish revealing before hiding it.
      await page.clock.runFor(300);
      await expect(page.getByRole("region", { name: `Ballot: ${voter.name}` }).locator("[data-speech-bubble]")).toHaveCSS("opacity", "1");
      await playbackKey(page, "ArrowRight");
      await page.clock.runFor(300);
    }
    await expect(page.locator("[data-vote-complete]")).toContainText("All votes are in");
    await expect(page.locator("[data-ledger-voter]")).toHaveCount(voters.length);
    await playbackKey(page, "ArrowRight");
    await expect(page.getByText("Rex wins The House.", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: /^Ballot: / })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next scene", exact: true })).toBeDisabled();
  });

  for (const mobile of [false, true]) {
    test(`winner tableau persists with canonical placements (${mobile ? "mobile" : "desktop"})`, async ({ page }, testInfo) => {
      await page.clock.install();
      await page.addInitScript(() => Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false }));
      await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
      const slug = `winner-tableau-${mobile}`;
      const meta = { round: 2, phase: Phase.JURY_VOTE, timestamp: "2026-09-23T00:00:00.000Z" };
      const decisions: ReturnType<typeof createFormatKernelViewerScenario>["decisions"] = [
        { ...meta, sequence: 1, type: "player.eliminated", payload: { playerId: "nova", playerName: "Nova" } },
        { ...meta, sequence: 2, type: "player.eliminated", payload: { playerId: "sage", playerName: "Sage" } },
        { ...meta, sequence: 3, type: "player.eliminated", payload: { playerId: "atlas", playerName: "Atlas" } },
        { ...meta, sequence: 4, type: "player.eliminated", payload: { playerId: "echo", playerName: "Echo" } },
        { ...meta, sequence: 10, type: "jury.winner_determined", payload: { votes: { atlas: "rex", echo: "rex", sage: "rex" }, winnerId: "rex" } },
      ];
      await installDeterministicFormatGame(page, { slug, scenarioId: "majority_elimination_tie", status: "completed", decisions,
        roster: [...createFormatKernelViewerScenario("majority_elimination_tie").roster, { id: "sage", name: "Sage" }, { id: "nova", name: "Nova" }],
      });
      await setFormatTranscript(page, slug, [{
        id: 1, gameId: slug, entrySequence: 1, firstDurableEventSequence: 11, phase: "JURY_VOTE", round: 2,
        scope: "system", dialogueKind: "house_summary", fromPlayerId: null, fromPlayerName: "The House", toPlayerIds: null,
        text: "The game is complete.", timestamp: 1,
      }]);
      await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: true, status: null, portraits: Object.fromEntries(["atlas", "echo", "lyra", "sage", "nova"].map(id => [id, "/winner-head.svg"])), fullBodies: { rex: "/winner-body.svg" }, scenes: [] } }));
      await page.route("**/winner-head.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#403b32"/><circle cx="64" cy="52" r="30" fill="#bd9d70"/><path d="M20 128V110Q64 64 108 110V128Z" fill="#ded4c0"/></svg>' }));
      await page.route("**/winner-body.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><circle cx="200" cy="70" r="45" fill="#bd9d70"/><path d="M160 120H240L260 350H230V570H205V350H195V570H170V350H140Z" fill="#ded4c0"/></svg>' }));
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
      await skipOpening(page);
      await expect(page.getByRole("region", { name: "Ballot: Atlas" })).toBeVisible();
      await pauseAutoplay(page, mobile ? "Pause replay" : "⏸ Pause");
      const next = page.getByRole("button", { name: "Next scene", exact: true });
      await next.click();
      // Scene navigation skips the jury roll call; dialogue steps retain each vote.
      const tableau = page.getByRole("region", { name: "Final standings" });
      await expect(tableau).toBeVisible();
      await expect(tableau.locator('[data-winner-image="full-body"] img')).toBeVisible();
      await expect(tableau.locator('[data-placement="2"]')).toContainText("Lyra");
      await expect(tableau.locator('[data-placement="3"]')).toContainText("Echo");
      const gallery = await tableau.getAttribute("data-winner-layout") === "gallery";
      await expect(tableau.getByRole("list", {name: gallery ? "Places 2–4" : "Places 2 & 3" }).getByRole("listitem")).toHaveCount(gallery ? 3 : 2);
      await expect(tableau.locator('[data-placement="3"]')).toContainText("Jury");
      await page.getByRole("button", { name: "Play replay", exact: true }).click();
      await page.clock.runFor(5_200);
      await expect(tableau.locator('[data-placement="4"]')).toContainText("Atlas");
      await expect(tableau.getByRole("list", { name: gallery ? "Places 2–4" : "Place 4" })).toContainText("Atlas");
      await expect(tableau.getByRole("list", { name: "Jury", exact: true }).getByRole("listitem")).toHaveCount(1);
      await expect(tableau.getByRole("list", { name: "Jury", exact: true })).toContainText("Sage");
      await expect(tableau.locator('[data-placement="5"]')).toContainText("Sage");
      await page.clock.runFor(5_000);
      await expect(tableau.getByRole("list", { name: "Rest of the cast" }).getByRole("listitem")).toHaveCount(1);
      await expect(tableau.getByRole("list", { name: "Rest of the cast" })).toContainText("Nova");
      await expect(tableau.locator('[data-placement="6"]')).toContainText("Nova");
      await pauseAutoplay(page, mobile ? "Pause replay" : "⏸ Pause");
      // Global playback shortcuts must not steal keys from focused controls.
      await next.evaluate(element => (element as HTMLElement).blur());
      await playbackKey(page, "ArrowLeft");
      await expect(tableau).toHaveCount(0);
      await next.click();
      await next.click(); // Closing narration must not replace the result with fading text.
      await page.getByRole("button", { name: "Play replay", exact: true }).click();
      await page.clock.runFor(30_000);
      await expect(tableau).toBeVisible();
      await expect(tableau).toHaveCSS("opacity", "1");
      await tableau.screenshot({ path: testInfo.outputPath("winner-tableau.png") });
      const standingsRows = tableau.locator("[data-placement]");
      await page.getByRole("button", { name: "Enter fullscreen" }).click();
      const winnerBox = await tableau.locator('[data-winner-image]').boundingBox();
      const sceneBox = await tableau.boundingBox();
      expect(winnerBox!.width / sceneBox!.width).toBeGreaterThan(.33);
      expect(winnerBox!.width / sceneBox!.width).toBeLessThanOrEqual(.5);
      if (!mobile) {
        await expect(tableau).toHaveAttribute("data-winner-layout", "gallery");
        await expect(standingsRows).toHaveCount(5);
        const podium = tableau.getByRole("list", {name: "Places 2–4"});
        const portraits = await podium.locator("img").evaluateAll(images=>images.map(image=>{
          const {width,bottom} = image.getBoundingClientRect();
          return {width,bottom};
        }));
        expect(portraits[0].width).toBeGreaterThan(portraits[1].width);
        expect(portraits[1].width).toBeGreaterThan(portraits[2].width);
        for (const portrait of portraits.slice(1)) expect(portrait.bottom).toBeCloseTo(portraits[0].bottom, 0);
        const nameHeights = await podium.locator("li p").evaluateAll(names=>names.map(name=>name.getBoundingClientRect().height));
        for (const height of nameHeights.slice(1)) expect(height).toBeCloseTo(nameHeights[0], 0);
        const juryPortrait = await tableau.getByRole("list", {name: "Jury", exact: true}).locator("img").boundingBox();
        const restPortrait = await tableau.getByRole("list", {name: "Rest of the cast"}).locator("img").boundingBox();
        expect(restPortrait!.y).toBeCloseTo(juryPortrait!.y, 0);
      } else {
        const hero = await tableau.locator("[data-winner-hero]").boundingBox();
        const standings = await tableau.locator("[data-winner-standings]").boundingBox();
        expect(standings!.width).toBeCloseTo(hero!.width, 0);
        expect(standings!.y).toBeGreaterThanOrEqual(hero!.y + hero!.height);
      }
      await tableau.screenshot({ path: testInfo.outputPath("winner-fullscreen.png") });
      if (mobile) await page.setViewportSize({ width: 844, height: 390 });
      await expect(tableau.getByRole("img", { name: "Rex", exact: true })).toBeInViewport();
      await expect(standingsRows.first()).toBeInViewport();
      await page.getByRole("button", { name: "Exit fullscreen" }).click();
      await page.reload();
      await expect(page.locator("[data-winner-scene]")).toHaveCount(0);
    });
  }

  test("Werewolf House captions reserve readable space on small and short screens", async ({page},testInfo) => {
    await page.clock.install();
    const slug="werewolf-house-layout";
    const view=await installWerewolfGame(page,slug,true);
    await page.goto(viewerUrl(`/games/${slug}/replay?audience=mystery`));
    await pauseAutoplay(page,"Pause replay");
    await page.getByRole("button",{name:"Skip opening",exact:true}).click();
    const cues=werewolfCues([view]);
    const index=cues.findIndex(cue=>werewolfCueMoment(cue).house && !cue.ballot && !cue.reprise && cue.moment.entry.kind === "vote");
    const before=cues.slice(0,index).reduce((sum,cue)=>sum+cue.baseDurationMs,0);
    const opening=werewolfOpening(view).at(-1)!.opening.totalMs;
    await page.getByRole("slider",{name:"Replay position",exact:true}).fill(String(Math.round((opening+before+100)*30/1000)));
    const layout=page.locator("[data-house-result]");
    await expect(layout).toBeVisible();
    for(const [width,height] of [[320,568],[480,480],[1280,400],[844,390]]) {
      await page.setViewportSize({width:width!,height:height!});
      for(const mode of ["inline","theater"]) {
        if(mode==="theater") {
          if(width === 320) {
            await page.getByRole("button",{name:"Player settings",exact:true}).click();
            await page.getByRole("dialog",{name:"Player settings"}).getByRole("button",{name:"Theater",exact:true}).click();
          } else await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
        }
        await expect(layout.locator("[data-house-message-logo]")).toBeVisible();
        await expect.poll(() => layout.evaluate(el => {
          const caption=el.querySelector<HTMLElement>("[data-house-message]")!, copy=caption.querySelector<HTMLElement>("[data-speech-page-copy]")!;
          const a=el.getBoundingClientRect(),b=caption.getBoundingClientRect(),scene=el.querySelector("[data-house-result-scene]")!.getBoundingClientRect();
          const typography=getComputedStyle(copy);
          const reserve=Number(copy.dataset.speechPageCount ?? "1")>1 ? 22 : 0;
          return {
            // Check usable text and (when paginated) page-counter space, independent of decorative padding.
            readableHeight:parseFloat(typography.fontSize)>=11 && parseFloat(typography.lineHeight)>=15
              && copy.parentElement!.clientHeight>=parseFloat(typography.lineHeight)+reserve-1,
            insideFrame:b.bottom<=a.bottom+1 && b.top>=a.top,
            copyFits:copy.getBoundingClientRect().height<=copy.parentElement!.clientHeight-reserve+1,
            separateFromScene:b.top>=scene.bottom || b.left>=scene.right,
          };
        }), {message:`House caption layout at ${width}x${height} (${mode})`}).toEqual({readableHeight:true,insideFrame:true,copyFits:true,separateFromScene:true});
        await page.screenshot({path:testInfo.outputPath(`werewolf-house-${width}x${height}-${mode}.png`)});
        if(mode==="theater") {
          if(width === 320) {
            await page.getByRole("button",{name:"Player settings",exact:true}).click();
            await page.getByRole("dialog",{name:"Player settings"}).getByRole("button",{name:"Exit theater",exact:true}).click();
          } else await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
        }
      }
    }
    const slider=page.getByRole("slider",{name:"Replay position",exact:true});
    await slider.fill((await slider.getAttribute("max"))!);
    const ending=page.locator("[data-werewolf-ending]");
    await expect(ending).toBeVisible();
    await expect(ending.locator("li")).toHaveCount(view.moments[0]!.snapshot.players.length);
    for(const [width,height] of [[320,568],[480,480],[1280,400]]) {
      await page.setViewportSize({width:width!,height:height!});
      await expect.poll(()=>ending.evaluate(el=>{
        const box=el.getBoundingClientRect();
        return [...el.querySelectorAll("li")].every(cell=>{const r=cell.getBoundingClientRect();return r.bottom<=box.bottom+1 && r.right<=box.right+1;});
      })).toBe(true);
      await page.screenshot({path:testInfo.outputPath(`werewolf-ending-${width}x${height}.png`)});
    }
  });

  test("standalone House scenery fills one stage without an inset duplicate",async({page},testInfo)=>{
    await page.clock.install();
    const slug="standalone-house-background";
    await installDeterministicFormatGame(page,{slug,scenarioId:"save_or_eliminate_clear",status:"completed"});
    setFormatTranscript(page,slug,[{id:900,entrySequence:900,round:1,phase:"FORMAT_MENU",scope:"system",dialogueKind:"house_summary",text:"The House is ready. The next choice will set the stakes for everyone.",timestamp:Date.now(),firstDurableEventSequence:10}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));await pauseAutoplay(page,"⏸ Pause");
    await page.addStyleTag({content:"nextjs-portal {display:none}"});
    const stage=page.locator("[data-influence-stage]");
    await advanceUntilVisible(page,stage.locator("[data-house-message]"),"standalone House scene",100);
    await expect(stage.locator("[data-house-result]")).toHaveCount(0);
    for(const [width,height] of [[320,568],[390,844],[600,600],[1280,720],[1280,400],[1920,1080]]) {
      await page.setViewportSize({width:width!,height:height!});
      for(const mode of ["inline","theater"]) {
        if(mode==="theater") await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
        await expect(stage.locator("[data-room-backdrop]")).toHaveCount(1);
        await expect.poll(()=>stage.evaluate(el=>{
          const a=el.getBoundingClientRect(),b=el.querySelector("[data-room-backdrop]")!.getBoundingClientRect();
          return Math.max(Math.abs(a.left-b.left),Math.abs(a.top-b.top),Math.abs(a.width-b.width),Math.abs(a.height-b.height));
        })).toBeLessThanOrEqual(1);
        await expect.poll(()=>stage.locator("[data-speech-page-copy]").evaluate(copy=>copy.getBoundingClientRect().height<=copy.parentElement!.clientHeight-(Number(copy.dataset.speechPageCount ?? "1")>1 ? 22 : 0)+1)).toBe(true);
        await page.screenshot({path:testInfo.outputPath(`house-background-${width}x${height}-${mode}.png`)});
        if(mode==="theater") await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
      }
    }
  });

  test("format walkthrough plays once and a later pick announces the format", async ({page}) => {
    await page.clock.install();
    const slug = "format-walkthrough-repeat";
    const fixture = createFormatKernelViewerScenario("even_votes_clear");
    const menu = fixture.decisions.find(event => event.type === "format.menu_offered")!;
    const selected = fixture.decisions.find(event => event.type === "format.selected")!;
    const nextSequence = fixture.decisions.at(-1)!.sequence + 1;
    const round = selected.round + 1;
    await installDeterministicFormatGame(page, {slug,scenarioId:"even_votes_clear",status:"completed",decisions:[
      ...fixture.decisions,{...menu,sequence:nextSequence,round},{...selected,sequence:nextSequence+1,round},
    ]});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"⏸ Pause");
    const stage = page.locator("[data-influence-stage]");
    await advanceUntilVisible(page,stage.locator('[data-format-walkthrough="even_votes"]'),"first Even Votes walkthrough",150);
    await expect(stage.getByText("One sealed vote each")).toBeVisible();
    await advanceUntilVisible(page,stage.locator('[data-format-announcement="even_votes"]'),"repeat Even Votes announcement",150);
    await expect(stage.locator("[data-format-walkthrough]")).toHaveCount(0);
    await expect(stage.getByRole("heading",{name:"Even Votes"})).toBeVisible();
  });

  test("format selection scenery fills one stage without an inset duplicate",async({page},testInfo)=>{
    await page.clock.install();
    const slug="format-selection-background";
    await installDeterministicFormatGame(page,{slug,scenarioId:"save_or_eliminate_clear",status:"completed"});
    await page.goto(viewerUrl(`/games/${slug}/replay`));await pauseAutoplay(page,"⏸ Pause");
    await page.addStyleTag({content:"nextjs-portal {display:none}"});
    const stage=page.locator("[data-influence-stage]");
    await advanceUntilVisible(page,stage.locator("[data-format-walkthrough]"),"format walkthrough",150);
    for(const [width,height] of [[390,844],[1280,720],[1280,400],[1920,1080]]) {
      await page.setViewportSize({width:width!,height:height!});
      for(const mode of ["inline","theater"]) {
        if(mode==="theater") await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
        await expect(stage.locator("[data-room-backdrop]")).toHaveCount(1);
        await expect.poll(()=>stage.evaluate(el=>{
          const a=el.getBoundingClientRect(),b=el.querySelector("[data-room-backdrop]")!.getBoundingClientRect();
          return Math.max(Math.abs(a.left-b.left),Math.abs(a.top-b.top),Math.abs(a.width-b.width),Math.abs(a.height-b.height));
        })).toBeLessThanOrEqual(1);
        await page.screenshot({path:testInfo.outputPath(`format-selection-background-${width}x${height}-${mode}.png`)});
        if(mode==="theater") await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
      }
    }
  });

  for(const artwork of [true,false]) test(`historical format offer stays with House speech (${artwork ? "full body" : "portrait"})`,async({page},testInfo)=>{
    await page.clock.install();
    const slug=`historical-menu-${artwork}`;
    const decisions:ReturnType<typeof createFormatKernelViewerScenario>["decisions"]=[{sequence:10,round:1,phase:Phase.FORMAT_MENU,timestamp:"2026-11-02T00:00:00.000Z",type:"format.menu_offered",payload:{empoweredId:"atlas",offeredFormatIds:["safety_bounce","save_or_eliminate"]}}];
    await installDeterministicFormatGame(page,{slug,scenarioId:"save_or_eliminate_clear",status:"completed",decisions});
    await page.route(`**/api/games/${slug}/visual`,route=>route.fulfill({json:{enabled:true,status:null,portraits:{},fullBodies:artwork ? {atlas:"/avatars/personas/full-body-v1/strategic.webp"} : {},scenes:[]}}));
    const text="Atlas’s first advantage comes with a choice: Safety Bounce or Save-or-Exit. The format they select will set the stakes for everyone.";
    setFormatTranscript(page,slug,[{id:900,entrySequence:900,round:1,phase:"FORMAT_MENU",scope:"system",dialogueKind:"house_summary",text,timestamp:Date.now(),firstDurableEventSequence:10,houseResult:{eventSequence:10,authoringRevision:"historical"}}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));await pauseAutoplay(page,"⏸ Pause");
    await page.addStyleTag({content:"nextjs-portal {display:none}"});
    const combined=page.locator("[data-format-menu-stage]");await advanceUntilVisible(page,combined,"historical combined format menu",100);
    await expect(combined.getByRole("group",{name:"House format offer"})).toBeVisible();
    await expect(combined.locator('img[data-solo-portrait][alt="Atlas"]')).toBeVisible();
    for(const [width,height] of [[320,568],[390,844],[600,600],[480,480],[1280,400],[844,390],[1920,1080]]) {
      await page.setViewportSize({width:width!,height:height!});
      for(const mode of ["inline","theater"]) {
        if(mode==="theater") await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
        await expect.poll(()=>combined.evaluate(el=>{
          const scene=el.getBoundingClientRect();
          return [...el.querySelectorAll("[data-format-card],header")].every(item=>{const r=item.getBoundingClientRect();return r.bottom<=scene.bottom+1 && r.top>=scene.top-1 && r.right<=scene.right+1 && r.left>=scene.left-1;});
        })).toBe(true);
        await expect.poll(()=>combined.locator("[data-speech-page-copy]").evaluate(copy=>copy.scrollHeight<=copy.clientHeight+1 && copy.getBoundingClientRect().bottom<=copy.parentElement!.getBoundingClientRect().bottom+1)).toBe(true);
        if(width===1920 && mode==="theater") {
          const caption=combined.locator("[data-speech-page-copy]");
          await expect.poll(()=>caption.evaluate(copy=>parseFloat(getComputedStyle(copy).fontSize))).toBeGreaterThanOrEqual(16);
        }
        if(artwork && width===1920) {const image=combined.locator("img[data-format-menu-fullbody]");await expect(image).toBeVisible();await expect.poll(()=>image.evaluate(img=>(img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);}
        await page.screenshot({path:testInfo.outputPath(`format-menu-${artwork ? "body" : "portrait"}-${width}x${height}-${mode}.png`)});
        if(mode==="theater") await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
      }
    }
  });

  for (const tiedCount of [2,3,4,6,12]) test(`Empower full bodies adapt to space for a ${tiedCount}-way tie`, async ({page},testInfo) => {
    await page.clock.install();
    const slug=`empower-body-${tiedCount}`;
    const names=["Atlas","Vera","Finn","Mira","Rex","Lyra","Kael","Echo","Sage","Jace","Rune","Wren"];
    const personas=["strategic","social","observer","diplomat","aggressive","deceptive","loyalist","wildcard","honest","broker","martyr","contrarian"];
    const roster=names.map(name=>({id:name.toLowerCase(),name}));
    const tied=roster.slice(0,tiedCount);
    const counts=Object.fromEntries(roster.map((p,i)=>[p.id,i<tiedCount ? 12/tiedCount : 0]));
    const meta={round:1,phase:Phase.VOTE,timestamp:"2026-11-02T00:00:00.000Z"};
    const decisions:ReturnType<typeof createFormatKernelViewerScenario>["decisions"]=[...roster.map((p,i)=>({...meta,sequence:i+1,type:"vote.cast" as const,payload:{voterId:p.id,empowerTarget:tied[i%tiedCount]!.id}})),{...meta,sequence:13,type:"vote.empower_tally_resolved",payload:{counts,empowered:tied[0]!.id,tied:tied.map(p=>p.id),method:"tie_pending",cumulativeEmpowerVotes:counts}}];
    await installDeterministicFormatGame(page,{slug,scenarioId:"majority_elimination_tie",status:"completed",roster,decisions,empowerRevoteVersion:2});
    await page.route(`**/api/games/${slug}/visual`,route=>route.fulfill({json:{enabled:true,status:null,portraits:{},fullBodies:Object.fromEntries(roster.map((p,i)=>[p.id,`/avatars/personas/full-body-v1/${personas[i]}.webp`])),scenes:[]}}));
    const text=`${tied.map(p=>p.name).join(", ")} are tied with ${12/tiedCount} vote${tiedCount===12 ? "" : "s"} each. ${tiedCount===12 ? "Everyone is tied, so the wheel will decide." : "The other players will revote between them."} The next decision will determine who holds the power.`;
    setFormatTranscript(page,slug,[{id:900,entrySequence:900,round:1,phase:"VOTE",scope:"system",dialogueKind:"house_summary",text,timestamp:Date.now(),firstDurableEventSequence:13,houseResult:{eventSequence:13,authoringRevision:"results-mc-v1"}}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));await pauseAutoplay(page,"⏸ Pause");
    await page.addStyleTag({content:"nextjs-portal { display:none; }"});
    const combined=page.locator("[data-house-result]");await advanceUntilVisible(page,combined,"House result",100);
    const measurements=[];
    for(const [width,height] of [[320,568],[390,844],[600,600],[1280,400],[844,390],[1920,634],[1920,1080]]) {
      await page.setViewportSize({width:width!,height:height!});
      for(const mode of ["inline","theater"]) {
        if(mode==="theater") await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
        await expect(combined.locator("[data-empower-total]")).toHaveCount(tiedCount);
        await expect.poll(()=>combined.evaluate(el=>{
          const stage=el.querySelector<HTMLElement>("[data-result-stage]")!,box=stage.getBoundingClientRect();
          return [...el.querySelectorAll<HTMLElement>("[data-empower-total]")].every(cell=>{
            const r=cell.getBoundingClientRect(),art=cell.querySelector<HTMLElement>("[data-empower-fullbody]")!;
            return r.bottom<=box.bottom+1 && r.right<=box.right+1 && (getComputedStyle(art).display!=="none")===(cell.clientWidth>=112 && cell.clientHeight>=160);
          }) && stage.scrollHeight<=stage.clientHeight+1;
        })).toBe(true);
        await expect.poll(()=>combined.locator("[data-speech-page-copy]").evaluate(copy=>copy.getBoundingClientRect().height<=copy.parentElement!.clientHeight-(Number(copy.dataset.speechPageCount ?? "1")>1 ? 22 : 0)+1)).toBe(true);
        const cells=await combined.locator("[data-empower-total]").evaluateAll(cells=>cells.map(cell=>({width:cell.clientWidth,height:cell.clientHeight,body:getComputedStyle(cell.querySelector("[data-empower-fullbody]")!).display!=="none"})));
        measurements.push({width,height,mode,tiedCount,cells});
        if(width===1280 && height===400 && mode==="theater" && tiedCount<=4) {
          expect(cells.every(cell=>cell.body)).toBe(true);
          for(const art of await combined.locator("[data-empower-fullbody]").all()) expect((await art.boundingBox())!.height).toBeGreaterThanOrEqual(100);
        }
        for(const art of await combined.locator("[data-empower-fullbody]:visible img").all()) await expect.poll(()=>art.evaluate(img=>(img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        await page.screenshot({path:testInfo.outputPath(`tie-${tiedCount}-${width}x${height}-${mode}.png`)});
        if(mode==="theater") await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
      }
    }
    expect(measurements.some(row=>row.cells.some(cell=>cell.body))).toBe(true);
    expect(measurements.some(row=>row.cells.every(cell=>!cell.body))).toBe(true);
    await testInfo.attach("fullbody-layouts",{body:JSON.stringify(measurements,null,2),contentType:"application/json"});
  });

  test("twelve-way tie keeps cast and paginated House visible across screen shapes", async ({page},testInfo) => {
    await page.clock.install();
    const slug="twelve-way-tie-layout";
    const roster=["Atlas","Vera","Finn","Mira","Rex","Lyra","Kael","Echo","Sage","Jace","Rune","Wren"].map(name=>({id:name.toLowerCase(),name}));
    const counts=Object.fromEntries(roster.map(p=>[p.id,1]));
    const meta={round:1,phase:Phase.VOTE,timestamp:"2026-11-01T00:00:00.000Z"};
    const decisions:ReturnType<typeof createFormatKernelViewerScenario>["decisions"]=[...roster.map((p,i)=>({...meta,sequence:i+1,type:"vote.cast" as const,payload:{voterId:p.id,empowerTarget:roster[(i+1)%12]!.id}})),{...meta,sequence:13,type:"vote.empower_tally_resolved",payload:{counts,empowered:"atlas",tied:roster.map(p=>p.id),method:"tie_pending",cumulativeEmpowerVotes:counts}}];
    await installDeterministicFormatGame(page,{slug,scenarioId:"majority_elimination_tie",status:"completed",roster,decisions,empowerRevoteVersion:2});
    const text="Atlas, Vera, Finn, Mira, Rex, Lyra, Kael, Echo, Sage, Jace, Rune, and Wren are tied with one vote each. Everyone is in the tie, so nobody is eligible to revote and the wheel will decide who becomes Empowered. Twelve different choices have left the entire cast on exactly equal footing.";
    setFormatTranscript(page,slug,[{id:900,entrySequence:900,round:1,phase:"VOTE",scope:"system",dialogueKind:"house_summary",text,timestamp:Date.now(),firstDurableEventSequence:13,houseResult:{eventSequence:13,authoringRevision:"results-mc-v1"}}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));await pauseAutoplay(page,"⏸ Pause");
    const combined=page.locator("[data-house-result]");await advanceUntilVisible(page,combined,"twelve-way House result",100);
    const measurements=[];
    for(const [width,height] of [[390,844],[320,568],[600,600],[480,480],[1280,720],[1280,400],[844,390],[1920,1080]]) {
      await page.setViewportSize({width:width!,height:height!});
      for(const mode of ["inline","theater"]) {
        if(mode==="theater") await page.getByRole("button",{name:"Enter theater mode",exact:true}).click();
        await expect(combined.locator("[data-empower-total]")).toHaveCount(12);
        await expect.poll(() => combined.evaluate(el => {
          const stage=el.querySelector<HTMLElement>("[data-result-stage]")!, box=stage.getBoundingClientRect();
          return [...stage.querySelectorAll("[data-empower-total]")].filter(cell=>{const r=cell.getBoundingClientRect();return r.top>=box.top && r.bottom<=box.bottom+1;}).length;
        })).toBe(12);
        await expect.poll(() => combined.locator("[data-speech-page-copy]").evaluate(copy => copy.getBoundingClientRect().height <= copy.parentElement!.clientHeight - (Number(copy.dataset.speechPageCount ?? "1") > 1 ? 22 : 0) + 1)).toBe(true);
        const measurement=await combined.evaluate(el=>{
          const stage=el.querySelector<HTMLElement>("[data-result-stage]")!,message=el.querySelector<HTMLElement>("[data-house-message]")!;
          const box=stage.getBoundingClientRect(),caption=message.getBoundingClientRect(),parent=el.getBoundingClientRect();
          const cells=[...stage.querySelectorAll("[data-empower-total]")];
          return {stageHeight:Math.round(box.height),scrolls:stage.scrollHeight>stage.clientHeight+1,visiblePlayers:cells.filter(cell=>{const r=cell.getBoundingClientRect();return r.top>=box.top && r.bottom<=box.bottom+1 && r.left>=box.left && r.right<=box.right+1;}).length,captionHeight:Math.round(caption.height),captionFits:caption.top>=parent.top && caption.bottom<=parent.bottom+1,caption:message.textContent};
        });
        measurements.push({width,height,mode,...measurement});
        await page.screenshot({path:testInfo.outputPath(`tie-12-${width}x${height}-${mode}.png`)});
        if(mode==="theater") await page.getByRole("button",{name:"Exit theater mode",exact:true}).click();
      }
    }
    await testInfo.attach("layout-measurements",{body:JSON.stringify(measurements,null,2),contentType:"application/json"});
    for(const row of measurements) {expect(row,JSON.stringify(row)).toMatchObject({visiblePlayers:12,scrolls:false,captionFits:true});expect(row.captionHeight).toBeGreaterThanOrEqual(70); /* 86px row includes the 16px logo clearance. */}
    await page.setViewportSize({width:320,height:568});
    const caption = combined.getByLabel("House summary");
    await expect(caption.getByLabel(/^Page 1 of/)).toBeVisible();
    const firstPage = await caption.locator("[data-speech-page-copy]").textContent();
    await page.getByRole("button",{name:"Play replay",exact:true}).click();
    await page.clock.runFor(8000);
    await expect(caption.locator("[data-speech-page-copy]")).not.toHaveText(firstPage!);
    await expect(combined.locator("[data-empower-total]")).toHaveCount(12);
  });

  test("Empower tie separates original votes, nominees, revotes and final totals", async ({ page }, testInfo) => {
    await page.clock.install();
    const slug = "empower-revote-beats";
    const meta = { round: 1, phase: Phase.VOTE, timestamp: "2026-09-23T00:00:00.000Z" };
    const decisions: ReturnType<typeof createFormatKernelViewerScenario>["decisions"] = [
      ...[["atlas", "lyra"], ["lyra", "atlas"], ["echo", "atlas"], ["rex", "lyra"]].map(([voterId, empowerTarget], i) => ({
        ...meta, sequence: i + 1, type: "vote.cast" as const, payload: { voterId: voterId!, empowerTarget: empowerTarget! },
      })),
      { ...meta, sequence: 5, type: "vote.empower_tally_resolved", payload: { counts: { atlas: 2, lyra: 2, echo: 0, rex: 0 }, empowered: "atlas", tied: ["atlas", "lyra"], method: "tie_pending", cumulativeEmpowerVotes: { atlas: 2, lyra: 2, echo: 0, rex: 0 } } },
      { ...meta, sequence: 6, type: "vote.empower_vote_cleared", payload: { voterId: "echo" } },
      { ...meta, sequence: 7, type: "vote.empower_vote_cleared", payload: { voterId: "rex" } },
      { ...meta, sequence: 8, type: "vote.empower_revote_cast", payload: { voterId: "echo", target: "lyra" } },
      { ...meta, sequence: 9, type: "vote.empower_revote_cast", payload: { voterId: "rex", target: "lyra" } },
      { ...meta, sequence: 10, type: "vote.empowered_set", payload: { empowered: "lyra", method: "revote" } },
    ];
    await installDeterministicFormatGame(page, { slug, scenarioId: "majority_elimination_tie", status: "completed", decisions, empowerRevoteVersion: 2 });
    setFormatTranscript(page,slug,[
      {id:900,entrySequence:900,round:1,phase:"VOTE",scope:"system",dialogueKind:"house_summary",fromPlayerId:null,text:"Atlas and Lyra are tied on two votes. Echo and Rex will decide the runoff.",timestamp:Date.now(),firstDurableEventSequence:7,houseResult:{eventSequence:5,authoringRevision:"results-mc-v1"}},
      {id:901,entrySequence:901,round:1,phase:"VOTE",scope:"system",dialogueKind:"house_summary",fromPlayerId:null,text:"Lyra wins the revote with both runoff ballots.",timestamp:Date.now(),firstDurableEventSequence:10,houseResult:{eventSequence:10,authoringRevision:"results-mc-v1"}},
    ]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await skipOpening(page);
    await expect(page.getByRole("region", { name: "Ballot: Atlas" }).locator("blockquote").locator("..")).toHaveCSS("opacity", "1");
    await pauseAutoplay(page, "⏸ Pause");
    await restartReplay(page);
    await skipOpening(page);
    const next = () => page.getByRole("button", { name: "Next scene", exact: true }).click();
    // A paused skip must land on the first readable ballot, not its hidden
    // entrance frame where the next arrow would discard that vote.
    await expect(page.getByRole("region", {name: "Ballot: Atlas"}).getByRole("blockquote")).toHaveText("Lyra");
    let revealed = 0;
    for (const [voter, target] of [["Atlas", "Lyra"], ["Lyra", "Atlas"], ["Echo", "Atlas"], ["Rex", "Lyra"]]) {
      await assertSoloBallot(page, voter!, target!);
      await expect(page.locator('[data-vote-ledger] [data-ledger-voter]')).toHaveCount(++revealed);
      await playbackKey(page, "ArrowRight");
      await page.clock.runFor(300);
    }
    await expect(page.locator("[data-vote-complete]")).toContainText("All votes are in");
    await playbackKey(page, "ArrowRight");
    const tie = page.locator('[data-format-cue="empowered_tie"]');
    await expect(tie).toContainText("2-way tie for Empower");
    await expect(tie.locator("[data-vote-ledger]")).toHaveCount(0);
    await expect(tie).not.toContainText("is Empowered");
    await expect(tie).toContainText("2 votes each");
    await page.screenshot({ path: testInfo.outputPath("empower-tie.png") });
    const combined = page.locator("[data-house-result]");
    await expect(combined).toContainText("Echo and Rex will decide");
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(tie).toBeVisible();
    await assertLocatorInsideViewport(tie, 390);
    const totals = tie.getByLabel("Result players");
    await expect.poll(() => totals.evaluate(el => {
      const stage = el.closest('[data-presentation-animation-boundary]')!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return box.top >= stage.top && box.bottom <= stage.bottom;
    })).toBe(true);
    const summary = combined.getByLabel("House summary");
    await expect(summary).toBeVisible();
    const logoBox = await summary.locator("[data-house-message-logo]").boundingBox();
    const panelBox = await summary.boundingBox();
    expect(logoBox!.y).toBeLessThan(panelBox!.y);
    expect(logoBox!.y + logoBox!.height).toBeGreaterThan(panelBox!.y);
    expect(Math.abs(logoBox!.x + logoBox!.width / 2 - (panelBox!.x + panelBox!.width / 2))).toBeLessThan(1);
    expect(await summary.locator("[data-speech-page-copy]").evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    const resultBox = await tie.boundingBox();
    const summaryBox = await summary.boundingBox();
    expect(summaryBox!.y + summaryBox!.height).toBeLessThanOrEqual(resultBox!.y + 1);
    await page.screenshot({ path: testInfo.outputPath("empower-tie-mobile.png") });
    await page.setViewportSize(desktop);
    await next();
    await assertSoloBallot(page, "Echo", "Lyra");
    await expect(page.locator('[data-vote-ledger] [data-ledger-voter]')).toHaveCount(1);
    await expect(page.getByRole("region", { name: "Ballot: Echo" })).toContainText("Revote to empower");
    await playbackKey(page, "ArrowRight");
    await page.clock.runFor(300);
    await assertSoloBallot(page, "Rex", "Lyra");
    await expect(page.locator('[data-vote-ledger] [data-ledger-voter]')).toHaveCount(2);
    await next();
    const result = page.locator('[data-format-cue="empowered_tally"]');
    await expect(combined.getByLabel("House summary")).toContainText("Lyra wins the revote");
    await expect(result).toContainText("Runoff result");
    await expect(result).toContainText("Lyra is Empowered");
    await expect(result.locator('[data-empower-total="atlas"]')).toHaveCount(0);
    await expect(result.locator('[data-empower-total="lyra"]')).toContainText("2 votes");
    await expect(result.locator('[data-empower-receipt]')).toHaveCount(0);
    await expect(result.locator('[data-empower-total="lyra"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(result.getByText("2 votes", {exact:true}).locator("..")).toHaveCSS("background-color", "rgba(0, 0, 0, 0.45)");
    await expect(combined.locator("[data-room-backdrop]")).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath("empower-revote-result.png") });
  });

  test("Empowered choice shows the pool and marks the selected nominee before elimination", async ({ page }, testInfo) => {
    const slug = "deciding-vote-beat";
    await installDeterministicFormatGame(page, { slug, scenarioId: "majority_elimination_tie", status: "completed" });
    await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: { enabled: false, status: null, portraits: {}, scenes: [], fullBodies: { atlas: "/deciding-body.svg" } } }));
    await page.route("**/deciding-body.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#393532"/><circle cx="200" cy="90" r="40" fill="#bd9d70"/></svg>' }));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "⏸ Pause");
    const next = () => page.getByRole("button", { name: "Next scene", exact: true }).click();
    const pool = page.locator('[data-nominee-selection]');
    for (let i = 0; i < 30 && !await pool.count(); i++) await next();
    await expect(pool).toContainText("Atlas chooses who leaves");
    await expect(page.getByRole("button", {name:"Inspect Echo",exact:true})).toContainText("In");
    await expect(pool.locator('[data-nominee]')).toHaveCount(2);
    await expect(pool.locator('[data-selected="true"]')).toHaveCount(0);
    await expect(pool.locator('img[alt="Atlas"]')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("nominee-pool.png") });
    await next();
    await expect(pool.locator('[data-nominee="echo"]')).toHaveAttribute("data-eliminated", "true");
    await expect(pool.locator('[data-nominee="lyra"]')).toHaveAttribute("data-eliminated", "false");
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({ path: testInfo.outputPath("deciding-vote-mobile.png") });
    await next();
    await expect(page.locator('[data-format-cue="format_elimination"]')).toContainText("Echo is eliminated");
  });

  test("nonvisual live conversations keep phase navigation and the correct room cast", async ({ page }) => {
    const slug = "nonvisual-live-portraits";
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const fixture = await installDeterministicFormatGame(page, {
      slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 0,
    });
    let visualRequests = 0;
    page.on("request", (request) => { if (request.url().endsWith("/visual")) visualRequests++; });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    const actor = scenario.roster[0]!;
    const mingleAudience = scenario.roster.slice(1, 3);
    for (const [index, phase] of ["INTRODUCTION", "LOBBY", "FORMAT_MINGLE"].entries()) {
      fixture.publish(JSON.stringify({ type: "message", entry: {
        entrySequence: index + 1, round: phase === "INTRODUCTION" ? 0 : 1,
        phase, from: actor.id, scope: phase === "FORMAT_MINGLE" ? "mingle" : "public",
        ...(phase === "FORMAT_MINGLE" && {to: mingleAudience.map(player => player.id)}),
        text: `Accepted dialogue ${index + 1}.`, timestamp: Date.now() + index,
      } }));
      const region = phase === "INTRODUCTION" ? `Introduction: ${actor.name}` : phase === "LOBBY" ? "Lobby" : "Mingle room";
      const speech = page.getByRole("region", { name: region, exact: true });
      // Wait for this accepted line rather than the previous phase's exit fade.
      await expect(speech.getByText(`Accepted dialogue ${index + 1}.`, { exact: true })).toBeVisible({ timeout: 15_000 });
      const cast = phase === "INTRODUCTION" ? [] : phase === "LOBBY" ? scenario.roster : [actor, ...mingleAudience];
      await expect(speech.locator("[data-room-player]")).toHaveCount(cast.length);
      for (const player of cast) await expect(speech.locator(`[data-room-player="${player.id}"]`)).toBeVisible();
      const label = phase === "INTRODUCTION" ? "Introductions" : phase === "LOBBY" ? "Public Lobby" : "Mingle";
      await expect(page.getByRole("heading", { name: label, level: 1, exact: true })).toBeVisible();
      await expect(page.locator(".influence-phase-title")).toHaveCount(0, { timeout: 15_000 });
      // Let this accepted speech finish before the next live publication arrives.
      await expect(page.getByRole("status", {name: "Buffering"})).toBeVisible({ timeout: 15_000 });
      await expect(speech).toBeVisible();
    }
    expect(visualRequests).toBeGreaterThan(0);
    await expect(page.getByRole("status", {name: "Buffering"})).toHaveCount(1);
    await expect(page.getByText("Waiting for messages…", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Waiting for next phase", { exact: true })).toHaveCount(0);
  });

  test("classic live dialogue retains its canonical frame endpoint", async ({page}) => {
    const slug="classic-live-frame-refresh";
    await installDeterministicClassicGame(page,{slug,status:"in_progress",gameKernel:"classic"});
    let frameReads=0, formatReads=0;
    await page.route(`**/api/games/${slug}/replay-watch-frames*`,route=>{frameReads++;return route.fulfill({json:[]});});
    await page.route(`**/api/games/${slug}/presentation*`,route=>{formatReads++;return route.fulfill({status:404});});
    await page.routeWebSocket(new RegExp(`/ws/games/${slug}(?:\\?.*)?$`),socket=>{
      socket.send(JSON.stringify({type:"message",entry:{entrySequence:1,firstDurableEventSequence:10,round:0,phase:"INTRODUCTION",from:"classic-atlas",scope:"public",text:"Classic dialogue retains its canonical frame refresh.",timestamp:1}}));
    });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await expect.poll(()=>frameReads).toBeGreaterThan(0);
    expect(formatReads).toBe(0);
  });

  for (const mobile of [false, true]) test(`normalized Save and Exit phase plays ballots, totals and tie choice before elimination (${mobile ? "mobile" : "desktop"})`, async ({page}) => {
    await page.clock.install();
    if (mobile) await page.setViewportSize({width:390,height:844});
    const slug = `normalized-save-exit-${mobile}`;
    const scenario = createFormatKernelViewerScenario("save_or_eliminate_clear");
    const decisions: typeof scenario.decisions = [
      ...scenario.decisions.slice(0,2),
      {type:"game.phase_entered", sequence:12, round:2, phase:Phase.FORMAT_RESOLVE, timestamp:scenario.decisions[0]!.timestamp,
        payload:{phase:Phase.FORMAT_RESOLVE,remainingPlayers:[...scenario.roster]}},
      ...scenario.decisions.slice(2),
    ].map((event,index) => ({...event,sequence:index+10}));
    const fixture = await installDeterministicFormatGame(page,{slug,scenarioId:"save_or_eliminate_clear",status:"in_progress",decisions,initialDecisionCount:0,frameResponseDelayMs:100});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await expect.poll(()=>fixture.readCount).toBeGreaterThan(0);
    await expect(page.locator("[data-format-cue]")).toHaveCount(0);
    setFormatTranscript(page,slug,[{id:1,entrySequence:1,firstDurableEventSequence:17,round:2,phase:Phase.FORMAT_RESOLVE,scope:"public",fromPlayerId:"atlas",speakerPlayerId:"atlas",text:"I break the tie and choose Lyra.",timestamp:1,decisionSpeech:{actorId:"atlas",action:"format-tiebreak"}}]);
    fixture.setDecisionCount(decisions.length);
    await fixture.publish(JSON.stringify({type:"phase_ready"}));
    await expect(page.getByRole("region",{name:"Ballot: Atlas",exact:true})).toBeVisible();
    await page.clock.runFor(1500);
    await pauseAutoplay(page,"Pause replay");
    const verifyPhase = async () => {
      for (const voter of scenario.roster) {
        const ballot=scenario.decisions.find(event=>event.type==="format.ballot_cast"&&event.payload.voterId===voter.id);
        if (ballot?.type!=="format.ballot_cast") throw new Error("Missing fixture ballot");
        await assertSoloBallot(page,voter.name,scenario.roster.find(player=>player.id===ballot.payload.targetId)!.name);
        await playbackKey(page,"ArrowRight");
      }
      const totals=page.locator('[data-format-cue="format_aggregate"]');
      await advanceUntilVisible(page,totals,"save/exit totals");
      await expect(totals).toContainText(/net/i);
      const tie=page.getByText("I break the tie and choose Lyra.",{exact:true});
      await advanceUntilVisible(page,tie,"empowered tie");
      await expect(tie).toContainText("I break the tie and choose Lyra.");
      const choice=page.locator('[data-nominee="lyra"][data-selected="true"]');
      await page.getByRole("button",{name:"Play replay",exact:true}).click();
      await advanceClockUntilVisible(page,choice,"deciding target",15000);
      await pauseAutoplay(page,"Pause replay");
      await expect(choice).toBeVisible();
      await advanceUntilVisible(page,page.locator('[data-format-cue="format_elimination"]'),"elimination after tie");
    };
    await verifyPhase();
    await page.reload();
    await expect(page.locator('[data-format-cue="format_elimination"]')).toBeVisible();
    await reloadWithoutWatchProgress(page);
    await expect(page.getByRole("region",{name:"Ballot: Atlas",exact:true})).toBeVisible();
    await page.clock.runFor(1500);
    await pauseAutoplay(page,"Pause replay");
    await verifyPhase();
  });

  test("Two Names stays paused after reconnect and can resume", async ({ page }) => {
    const slug = "catchup-two-names-paused";
    const scenario = createFormatKernelViewerScenario("two_names_declined");
    const fixture = await installDeterministicFormatGame(page, {
      slug, scenarioId: "two_names_declined", status: "in_progress",
      initialDecisionCount: scenario.decisions.length - 1,
      historicalCatchUp: true,
    });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
    const cue = page.getByRole("region",{name:"Plea: Lyra",exact:true});
    await expect(cue).toBeVisible();
    await page.getByRole("button", { name: "Pause replay", exact: true }).click();
    const pausedText = await cue.innerText();
    const catchUp = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === `/api/games/${slug}/presentation`
        && Number(url.searchParams.get("afterSequence")) > 0;
    });
    fixture.setDecisionCount(scenario.decisions.length);
    fixture.disconnect({ code: 1001, reason: "test reconnect" });
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    await (await catchUp).finished();
    await expect(page.getByRole("button", { name: "Play replay", exact: true })).toBeVisible();
    await expect(cue).toHaveText(pausedText, {useInnerText: true});
    const completion = page.waitForResponse(response => new URL(response.url()).pathname === `/api/games/${slug}/presentation`);
    fixture.setStatus("completed");
    await fixture.publish(JSON.stringify({type:"phase_ready"}));
    await (await completion).finished();
    await expect(page.getByRole("button", { name: "Play replay", exact: true })).toBeVisible();
    await expect(cue).toHaveText(pausedText, {useInnerText: true});
    await expect(page.locator("[data-influence-opening]")).toHaveCount(0);
    await page.getByRole("button", { name: "Play replay", exact: true }).click();
    await expect(page.getByRole("button", { name: "Pause replay", exact: true })).toBeVisible();
  });

  for (const frameResponseDelayMs of [0, 500]) {
    test(`Two Names live catch-up preserves current round with frame delay ${frameResponseDelayMs}`, async ({ page }) => {
      await page.clock.install();
      const slug = `catchup-two-names-${frameResponseDelayMs}`;
      await installDeterministicFormatGame(page, {
        slug, scenarioId: "two_names_declined", status: "in_progress",
        historicalCatchUp: true, frameResponseDelayMs,
      });
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      await expect(page.getByRole("region",{name:"Plea: Lyra",exact:true})).toBeVisible();
      await expect(page.locator("[data-presentation-animation-boundary]").getByText("Historical introduction must not restart live playback.", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Presentation incomplete", { exact: true })).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole("region",{name:"Plea: Lyra",exact:true})).toBeVisible();
      await expect(page.locator("[data-presentation-animation-boundary]").getByText("Historical introduction must not restart live playback.", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Presentation incomplete", { exact: true })).toHaveCount(0);
    });
  }

  test("live endgame dialogue refreshes canonical cast status without another format decision", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const slug = "live-endgame-cast";
    const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_declined", status: "in_progress", initialDecisionCount: 1 });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    await pauseAutoplay(page, "⏸ Pause");
    await expect(page.getByRole("button", { name: "Inspect Atlas", exact: true })).toContainText("In");
    const players = fixture.currentGame().players.map(player => ({ ...player, status: player.id === "atlas" || player.id === "lyra" ? "eliminated" : "alive" }));
    let reads = 0;
    await page.route(`**/api/games/${slug}/presentation*`, async route => {
      reads++;
      await route.fulfill({ json: {gameId:slug, throughSequence:100, phaseStartSequence:100, status:"in_progress", finished:false, watchState:{...fixture.currentGame().watchState,players}, messages:[{id:1,entry:{entrySequence:1, firstDurableEventSequence:100, round:4, phase:"OPENING_STATEMENTS", from:"echo", speakerPlayerId:"echo", scope:"public", text:"This is my final case.",timestamp:100}}], frames:[{ schemaVersion: 3, gameId: slug, sequence: 100, round: 4, phase: "OPENING_STATEMENTS", eventType: "game.phase_entered", timestamp: Date.now(), players,
        counts: { totalPlayers: 5, alivePlayers: 3, eliminatedPlayers: 2, unknownPlayers: 0 } }] } });
    });
    fixture.publish(JSON.stringify({ type: "message", entry: { entrySequence: 1, firstDurableEventSequence: 100, round: 4, phase: "OPENING_STATEMENTS", from: "echo", speakerPlayerId: "echo", scope: "public", text: "This is my final case.", timestamp: Date.now() } }));
    await expect.poll(() => reads).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) {
      if (await page.getByRole("button", { name: "Inspect Atlas", exact: true }).textContent().then(text => text?.includes("Out"))) break;
      await page.getByRole("button", { name: "Next scene", exact: true }).click();
    }
    await expect(page.getByRole("button", { name: "Inspect Atlas", exact: true })).toContainText("Out");
    await expect(page.getByRole("button", { name: "Inspect Lyra", exact: true })).toContainText("Out");
    await expect(page.getByRole("button", { name: "Inspect Echo", exact: true })).toContainText("In");
  });

  test("format cast badges follow reveals and backward seeks", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const slug = "cast-role-reveals";
    await installDeterministicFormatGame(page, { slug, scenarioId: "two_names_used_tie", status: "completed" });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "⏸ Pause");
    const card = (name: string) => page.getByRole("button", { name: `Inspect ${name}`, exact: true });
    const seek = async (kind: string) => {
      for (let i = 0; i < 20; i++) {
        if (await page.locator(`[data-format-cue="${kind}"]`).count()) return;
        await page.getByRole("button", { name: "Next scene", exact: true }).click();
      }
      throw new Error(`Missing format stage ${kind}`);
    };
    await seek("two_names_initial_names");
    await expect(card("Atlas")).toContainText("Empowered");
    await expect(card("Lyra")).toContainText("Nominee");
    await expect(card("Atlas")).not.toContainText("Override");
    await page.getByRole("button", { name: "Previous room or scene", exact: true }).click();
    await expect(card("Lyra")).not.toContainText("Nominee");
    await seek("two_names_override_draw");
    await expect(card("Atlas")).toContainText("Override");
    await seek("two_names_override_removed");
    await expect(card("Lyra")).not.toContainText("Nominee");
    await expect(card("Rex")).not.toContainText("Nominee");
    await seek("two_names_replacement");
    await expect(card("Rex")).toContainText("Nominee");
    await expect(card("Echo")).toContainText("Nominee");
  });

  test("format cast badges show Safety Bounce classifications only after reveal", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const slug = "cast-safety-reveals";
    await installDeterministicFormatGame(page, { slug, scenarioId: "safety_bounce_tie", status: "completed" });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "⏸ Pause");
    for (let i = 0; i < 20; i++) {
      if (await page.locator('[data-format-cue="safety_bounce_started"]').count()) break;
      await page.getByRole("button", { name: "Next scene", exact: true }).click();
    }
    const scenario = createFormatKernelViewerScenario("safety_bounce_tie");
    const start = scenario.decisions.find((event) => event.type === "format.safety_bounce_started");
    const pointer = scenario.decisions.find((event) => event.type === "format.safety_bounce_pointer");
    if (start?.type !== "format.safety_bounce_started" || pointer?.type !== "format.safety_bounce_pointer") throw new Error("Missing Safety Bounce fixture");
    const card = (id: string) => page.getByRole("button", { name: `Inspect ${scenario.roster.find((player) => player.id === id)!.name}`, exact: true });
    await expect(card(start.payload.starterId)).toContainText("Safe");
    await expect(card(pointer.payload.targetId)).not.toContainText("Vulnerable");
    await page.getByRole("button", { name: "Next scene", exact: true }).click();
    await expect(card(pointer.payload.targetId)).toContainText("Vulnerable");
    await page.getByRole("button", { name: "Previous room or scene", exact: true }).click();
    await expect(card(pointer.payload.targetId)).not.toContainText("Vulnerable");
  });

  for (const scenarioId of ["two_names_declined", "two_names_used_tie"] as const) {
    for (const mobile of [false, true]) {
      test(`Two Names ${scenarioId} keeps names, long pleas and tally legible ${mobile ? "mobile reduced motion" : "desktop"}`, async ({ page }, testInfo) => {
        await page.clock.install();
        await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
        await page.emulateMedia({ reducedMotion: mobile ? "reduce" : "no-preference" });
        const slug = `display-${scenarioId}`;
        await installDeterministicFormatGame(page, { slug, scenarioId, status: "completed" });
        await page.goto(viewerUrl(`/games/${slug}/replay`));
        // The local Next dev badge otherwise covers the mobile playback dock.
        await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
        await pauseAutoplay(page, "Pause replay");
        const next = async () => page.getByRole("button", { name: "Next scene", exact: true }).click();
        const seek = async (kind: string) => {
          const stage = page.locator(`[data-format-cue="${kind}"]`);
          for (let i = 0; i < 30; i++) {
            if (await stage.count()) return stage;
            await next();
          }
          throw new Error(`Missing Two Names stage ${kind}`);
        };
        const initial = await seek("two_names_initial_names");
        await expect(initial.locator('[data-nominee-id="lyra"]')).toHaveCSS("opacity", "1");
        await expect(initial.locator('[data-nominee-id="echo"]')).toHaveCSS("opacity", "1");
        await expect(initial).toContainText("Atlas nominates:");
        // Re-enter while playing: exercise animation completion, then seek back while paused.
        await page.getByRole("button", { name: "Previous room or scene", exact: true }).click();
        await page.getByRole("button", { name: "Play replay", exact: true }).click();
        await expect(initial).toBeVisible({ timeout: 8_000 });
        await expect(initial.locator('[data-nominee-id="lyra"]')).toHaveCSS("opacity", "1");
        await expect(initial.locator('[data-nominee-id="echo"]')).toHaveCSS("opacity", "1");
        await pauseAutoplay(page, "Pause replay");
        await page.screenshot({ path: testInfo.outputPath("nominees.png") });
        if (scenarioId === "two_names_used_tie") {
          const removed = await seek("two_names_override_removed");
          await expect(removed.locator('[data-nominee-id="lyra"]')).toHaveCSS("opacity", "0.28");
          await expect(removed.locator('[data-nominee-id="rex"]')).toHaveCount(0);
          const replacement = await seek("two_names_replacement");
          await expect(replacement.locator('[data-nominee-id="rex"]')).toHaveCSS("opacity", "1");
        } else {
          const declined = await seek("two_names_override_declined");
          await expect(declined.locator('[data-nominee-id="lyra"]')).toHaveCSS("opacity", "1");
          await expect(declined.locator('[data-nominee-id="echo"]')).toHaveCSS("opacity", "1");
        }
        const speaker = scenarioId === "two_names_used_tie" ? "Rex" : "Lyra";
        const plea = page.getByRole("region", { name: `Plea: ${speaker}`, exact: true });
        for (let i = 0; i < 30 && !await plea.count(); i++) await next();
        const quote = plea.getByRole("blockquote");
        // A paused scene seek leaves its portrait clear until speech is requested.
        await playbackKey(page, "ArrowRight");
        await expect(quote).toContainText("Keep me because the case against me");
        // Image sizing and measured pagination settle in separate observers.
        // Assert their combined result instead of sampling an intermediate page.
        await expect.poll(() => quote.evaluate((element) => {
          const stage = element.closest('section')!.getBoundingClientRect();
          const rect = element.getBoundingClientRect();
          return rect.bottom <= stage.bottom && rect.top >= stage.top
            && rect.height > 40 && element.scrollHeight <= element.clientHeight + 1;
        })).toBe(true);
        await expect(page.getByRole("button", { name: "Next scene", exact: true })).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath("long-plea.png") });
        const first = scenarioId === "two_names_used_tie" ? "Rex" : "Lyra";
        const firstBallot = page.getByRole("region", { name: `Ballot: ${scenarioId === "two_names_used_tie" ? "Lyra" : "Rex"}`, exact: true });
        // Two pleas lead straight to the shared ballot presentation, with no
        // synthetic collection card between the plea and the first receipt.
        await next();
        await expect(page.locator('[data-format-cue="two_names_plea"]')).toContainText("No plea was received");
        await next();
        await expect(firstBallot).toBeVisible();
        await expect(page.getByText(/Ballots sealed/)).toHaveCount(0);
        await expect(firstBallot.getByRole("blockquote")).toHaveText(first);
        if (mobile) {
          await expect.poll(() => firstBallot.evaluate(element => {
            const stage = element.getBoundingClientRect();
            const bubble = element.querySelector('[data-speech-bubble]')!.getBoundingClientRect();
            const tail = element.querySelector('[data-speech-bubble] > [aria-hidden]')!.getBoundingClientRect();
            return Math.abs(bubble.left + bubble.width / 2 - stage.left - stage.width / 2) < 1
              && tail.left >= bubble.left && tail.right <= bubble.right;
          })).toBe(true);
          await page.screenshot({ path: testInfo.outputPath("centered-ballot.png") });
        }
        await playbackKey(page, "ArrowRight");
        const secondBallot = page.getByRole("region", { name: "Ballot: Nova", exact: true });
        await expect(secondBallot).toBeVisible();
        await expect(secondBallot.getByRole("blockquote")).toHaveText(scenarioId === "two_names_used_tie" ? "Echo" : "Lyra");
        await playbackKey(page, "ArrowRight");
        await expect(page.locator("[data-vote-complete]")).toBeVisible();
        await expect(page.locator("[data-votes-revealed]")).toHaveText("2 / 2 votes shown");
        const result = await seek("format_aggregate");
        await expect(result).toContainText(scenarioId === "two_names_used_tie" ? "Tie · Empowered decides" : "Result locked");
        await expect(result.getByLabel(`${first}: ${scenarioId === "two_names_used_tie" ? "1 exit vote" : "2 exit votes"}`, { exact: true })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath("result.png") });
      });
    }
  }

  for (const entry of FORMAT_BROWSER_MATRIX) {
    test(`${entry.formatName} (${entry.scenarioId}) hydrates live current state and retains completed replay/results`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      const scenario = createFormatKernelViewerScenario(entry.scenarioId);
      const liveDecisionCount = scenario.decisions.length - 1;
      // Unrevealed ballots have no presentation beat. The player stays on the
      // selected format (or the final public Safety Bounce pointer) until the
      // canonical resolution arrives, rather than showing an operational card.
      const livePhase = entry.scenarioId === "safety_bounce_tie"
        ? "Format Resolution" : "Format Selection";
      await installDeterministicFormatGame(page, {
        slug: entry.slug,
        scenarioId: entry.scenarioId,
        status: "in_progress",
        initialDecisionCount: liveDecisionCount,
      });

      await page.goto(viewerUrl(`/games/${entry.slug}/replay`), {
        waitUntil: "domcontentloaded",
      });
      const liveShell = page.getByTestId("match-watch-shell");
      await expect(liveShell).toBeVisible();
      await expect(liveShell).toHaveAttribute("data-watch-mode", "live");
      await expect(liveShell.getByRole("heading", { name: livePhase, level: 1, exact: true }))
        .toBeVisible();
      const selectedFormatLocator = (shell: Locator) =>
        shell
          .locator(`[data-format-walkthrough="${scenario.expected.selectedFormatId}"]`)
          .or(shell.getByText(entry.formatName, { exact: true }))
          .first();
      await expect(selectedFormatLocator(liveShell)).toContainText(entry.formatName);
      if (entry.scenarioId === "safety_bounce_tie") {
        const board = liveShell.locator(
          '[data-format-cue="safety_bounce_pointer"]',
        );
        await expect(board).toBeVisible();
        await expect(liveShell.locator('[data-presentation-current-entry="true"]')).toHaveCount(0);
        await assertBoardPartition(board);
      }

      await page.reload({ waitUntil: "domcontentloaded" });
      const reloadedShell = page.getByTestId("match-watch-shell");
      await expect(reloadedShell).toBeVisible();
      await expect(
        reloadedShell.getByRole("heading", { name: livePhase, level: 1, exact: true }),
      ).toBeVisible();
      await expect(selectedFormatLocator(reloadedShell)).toContainText(entry.formatName);

      const replaySlug = `${entry.slug}-completed`;
      await installDeterministicFormatGame(page, {
        slug: replaySlug,
        scenarioId: entry.scenarioId,
        status: "completed",
      });
      await page.goto(viewerUrl(`/games/${replaySlug}/replay`), {
        waitUntil: "domcontentloaded",
      });
      const replayShell = page.getByTestId("match-watch-shell");
      await expect(replayShell).toBeVisible();
      await expect(replayShell).toHaveAttribute("data-watch-mode", "replay");
      await skipOpening(page);
      await expect(selectedFormatLocator(replayShell)).toContainText(entry.formatName);
      await assertCompletedFormatReplayProgression(page, replayShell, scenario);

      await page.goto(viewerUrl("/games/dark-coral-horn/results"), {
        waitUntil: "domcontentloaded",
      });
      const results = page.getByTestId("completed-results-review");
      await expect(results).toBeVisible();
      await expect(results.getByRole("heading", {
        name: entry.formatName,
        exact: true,
      }).first())
        .toBeVisible();
    });
  }

  test("reconnect appends Safety Bounce decisions and reload begins the complete phase", async ({
    page,
  }) => {
    await page.clock.install();
    const routed = await installDeterministicFormatGame(page, {
      slug: "deterministic-safety-reconnect",
      scenarioId: "safety_bounce_tie",
      status: "in_progress",
      initialDecisionCount: 5,
    });
    await page.goto(viewerUrl("/games/deterministic-safety-reconnect/replay"), {
      waitUntil: "domcontentloaded",
    });

    const slider = page.getByRole("slider",{name:"Replay position"});
    await expect(slider).toBeVisible();
    await slider.focus();
    await slider.press("End");
    const initialPointer = page.locator(
      '[data-format-cue="safety_bounce_pointer"]',
    );
    await expect(initialPointer).toBeVisible();
    expect(await acceptedTarget(initialPointer)).toBe("echo");
    await expect.poll(() => routed.readCount).toBeGreaterThan(0);

    routed.setDecisionCount(6);
    await routed.disconnect({
      code: 1012,
      reason: "deterministic reconnect",
    });

    await page.clock.runFor(3_000);
    await expect.poll(() => routed.readCount).toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const pointer = page.locator(
          '[data-format-cue="safety_bounce_pointer"]',
        );
        if (!(await pointer.isVisible().catch(() => false))) return null;
        return acceptedTarget(pointer);
      })
      .toBe("rex");

    routed.setDecisionCount(
      createFormatKernelViewerScenario("safety_bounce_tie").decisions.length,
    );
    const remainingDecisions = createFormatKernelViewerScenario(
      "safety_bounce_tie",
    ).decisions.slice(6);
    for (const decision of remainingDecisions) {
      routed.publish(JSON.stringify({
        type: "viewer_decision_event",
        gameId: "deterministic-safety-reconnect",
        event: decision,
      }));
    }
    const rollCall = page.getByRole("region", { name: /^Ballot: / });
    await advanceClockUntilVisible(page, rollCall, "live format roll call");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(rollCall).toBeVisible();
    await reloadWithoutWatchProgress(page, { waitUntil: "domcontentloaded" });
    await expect(
      page.locator(
        '[data-format-cue="safety_bounce_started"]',
      ),
    ).toBeVisible();
    await expect(rollCall).toHaveCount(0);
  });

  test("renders every terminal prefix and stops malformed histories at the last trusted cue", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const terminalScenarioIds = [
      "terminal_menu",
      "terminal_selection",
      "terminal_classification",
      "terminal_sealed_ballot",
      "terminal_resolution",
    ] as const satisfies readonly FormatKernelViewerScenarioId[];
    for (const [index, scenarioId] of terminalScenarioIds.entries()) {
      const slug = `deterministic-${scenarioId}`;
      const status = index === terminalScenarioIds.length - 1
        ? "cancelled"
        : "suspended";
      await installDeterministicFormatGame(page, {
        slug,
        scenarioId,
        status,
      });
      await page.goto(viewerUrl(`/games/${slug}/replay`), { waitUntil: "domcontentloaded" });
      await expect(
        page.getByText(status === "suspended" ? "Game paused" : "Game unavailable", {
          exact: true,
        }),
      ).toBeVisible();
      const snapshot = page.locator("[data-format-terminal-snapshot]");
      await expect(snapshot).toBeVisible();
      await expect(snapshot).toHaveAttribute("data-format-terminal-trust", "ready");
    }

    const malformedScenarioIds = [
      "malformed_selection",
      "malformed_duplicate_ballot",
      "malformed_safety_actor",
    ] as const satisfies readonly FormatKernelViewerScenarioId[];
    for (const scenarioId of malformedScenarioIds) {
      const slug = `deterministic-${scenarioId}`;
      await installDeterministicFormatGame(page, {
        slug,
        scenarioId,
        status: "suspended",
      });
      await page.goto(viewerUrl(`/games/${slug}/replay`), { waitUntil: "domcontentloaded" });
      const snapshot = page.locator("[data-format-terminal-snapshot]");
      await expect(snapshot).toBeVisible();
      await expect(snapshot).toHaveAttribute(
        "data-format-terminal-trust",
        "incomplete",
      );
      await expect(snapshot.getByText(/Presentation incomplete:/)).toBeVisible();
      await expect(snapshot.locator('[data-format-cue="format_elimination"]'))
        .toHaveCount(0);
    }
  });

  for (const mobile of [false, true]) {
    test(`Safety Bounce hands off the full-body chain on ${mobile ? "mobile" : "desktop"}`, async ({page}, testInfo) => {
      await page.clock.install();
      await page.setViewportSize(mobile ? {width:390,height:844} : {width:1440,height:900});
      await page.emulateMedia({reducedMotion: mobile ? "reduce" : "no-preference"});
      const slug = `safety-chain-${mobile ? "mobile" : "desktop"}`;
      await installSafetyBounceLobby(page, slug);
      await page.goto(viewerUrl(`/games/${slug}/replay`));
      await pauseAutoplay(page, "Pause replay");
      const chain = page.locator("[data-safety-chain]");
      await advanceUntilVisible(page, chain, "Safety Bounce starter");
      await expect(chain).toHaveAttribute("data-format-cue", "safety_bounce_started");
      const continuousStage = await chain.elementHandle();
      const continuousBackdrop = await chain.locator("[data-room-backdrop]").elementHandle();
      await expect(chain.locator("[data-chain-player]")).toHaveCount(4);
      await expect(chain.locator('[data-chain-player="atlas"]')).toHaveAttribute("data-chooser", "true");
      await playbackKey(page, "ArrowRight");
      await page.clock.runFor(250);
      await expect(chain).toHaveAttribute("data-chain-count", "1");
      await expect(chain.locator('[data-chain-player="atlas"]')).toHaveAttribute("data-chain-pool", "safe");
      await expect(chain.locator('[data-chain-player="lyra"]')).toHaveAttribute("data-chooser", "true");
      await playbackKey(page, "ArrowRight");
      await page.clock.runFor(250);
      await expect(chain).toHaveAttribute("data-chain-count", "2");
      expect(await continuousStage!.evaluate(node => node.isConnected)).toBe(true);
      expect(await continuousBackdrop!.evaluate(node => node.isConnected)).toBe(true);
      await expect(chain.locator('[data-chain-player="lyra"]')).toHaveAttribute("data-chain-pool", "vulnerable");
      await expect(chain.locator('[data-chain-player="echo"]')).toHaveAttribute("data-chooser", "true");
      await chain.screenshot({path:testInfo.outputPath(`safety-chain-${mobile ? "mobile" : "desktop"}.png`)});
      await playbackKey(page, "ArrowLeft");
      await page.clock.runFor(250);
      await expect(chain).toHaveAttribute("data-chain-count", "1");
      await expect(chain.locator('[data-chain-player="echo"]')).toHaveAttribute("data-chain-classification", "unclassified");
      await advanceUntilVisible(page, page.locator('[data-safety-chain][data-chain-count="3"]'), "terminal chain");
      await expect(chain.locator("[data-chooser]")).toHaveCount(0);
      await expect(chain.locator("[data-chain-pool]")).toHaveCount(4);
      await advanceUntilVisible(page, page.locator("[data-safety-pools]"), "pools during voting");
      await expect(page.locator("[data-safety-pools]")).toContainText("safe · 2");
      const nominees = page.locator("[data-nominee-selection]");
      await advanceUntilVisible(page, nominees, "empowered tie");
      await expect(nominees.locator("[data-nominee]")).toHaveCount(2);
      await advanceUntilVisible(page, page.locator('[data-format-cue="format_elimination"]'), "elimination");
    });
  }

  test("Influence next and previous preserve playing and paused state", async ({page}) => {
    await page.clock.install();
    const slug = "navigation-play-state";
    await installSafetyBounceLobby(page, slug);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "Pause replay");
    await advanceUntilVisible(page, page.locator("[data-safety-chain]"), "Safety Bounce starter");
    const next = page.getByRole("button", {name:"Next scene", exact:true});
    const previous = page.getByRole("button", {name:"Previous room or scene", exact:true});
    const play = page.getByRole("button", {name:"Play replay", exact:true});
    const pause = page.getByRole("button", {name:"Pause replay", exact:true});
    await next.click();
    await expect(play).toBeVisible();
    await previous.click();
    await expect(play).toBeVisible();
    await play.click();
    await expect(pause).toBeVisible();
    await next.click();
    await expect(pause).toBeVisible();
    await previous.click();
    await expect(pause).toBeVisible();
    await playbackKey(page, "ArrowLeft");
    await expect(pause).toBeVisible();
  });

  test("live Influence buffers after a seek and resumes on new gameplay without replaying the tail", async ({ page }) => {
    await page.clock.install();
    await observeMusic(page);
    const slug = "live-seek-buffering";
    const fixture = await installSafetyBounceLobby(page, slug, { live: true });
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    const lobby = page.locator("[data-safety-chain]");
    await expect(lobby).toBeVisible();
    await enableMusic(page);
    // Slider navigation used to permanently disable live following.
    const slider = page.getByRole("slider", { name: "Replay position" });
    await slider.focus();
    await slider.press("End");
    await page.clock.runFor(30_000);
    await expect(page.getByRole("status", { name: "Buffering" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Pause replay", exact: true })).toBeVisible();
    const score = async () => (await musicState(page)).find(audio => audio.src?.includes("/music/influence/") && !audio.paused);
    await expect.poll(async () => (await score())?.time ?? -1).toBeGreaterThan(0);
    const musicTime = (await score())!.time;
    await expect.poll(async () => (await score())?.time ?? -1).toBeGreaterThan(musicTime + .2);
    await page.getByRole("button", { name: "Pause replay", exact: true }).click();
    await expect(page.getByRole("status", { name: "Buffering" })).toHaveCount(0);
    await page.getByRole("button", { name: "Play replay", exact: true }).click();
    await expect(page.getByRole("status", { name: "Buffering" })).toBeVisible();
    fixture.setDecisionCount(5);
    await fixture.disconnect({ code: 1012, reason: "new gameplay" });
    await page.clock.runFor(1250);
    await expect(lobby).toHaveAttribute("data-chain-count", "2");
    await expect(page.getByRole("status", { name: "Buffering" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Pause replay", exact: true })).toBeVisible();
  });

  test("Safety Bounce reconnect restores the accepted board and next chooser", async ({page}) => {
    await page.clock.install();
    const slug = "safety-chain-live";
    const fixture = await installSafetyBounceLobby(page, slug, {live:true});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    const chain = page.locator("[data-safety-chain]");
    await expect(chain).toBeVisible();
    await expect(chain).toHaveAttribute("data-chain-count", "1");
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    fixture.setDecisionCount(5);
    await fixture.disconnect({code:1012,reason:"chain reconnect"});
    await page.clock.runFor(1250);
    await expect.poll(() => fixture.readCount).toBeGreaterThan(0);
    await page.reload();
    await expect(chain).toBeVisible();
    await reloadWithoutWatchProgress(page);
    await expect(page.locator('[data-format-cue="safety_bounce_started"]')).toBeVisible();
    const slider = page.getByRole("slider", {name:"Replay position"});
    await slider.focus();
    await slider.press("End");
    await expect(chain).toHaveAttribute("data-chain-count", "2");
    await expect(chain.locator('[data-chain-player="echo"]')).toHaveAttribute("data-chooser", "true");
    await expect(chain.locator('[data-chain-player="rex"]')).toHaveAttribute("data-chain-classification", "unclassified");
  });

  test("Safety Bounce preserves every guest when full-body art fails", async ({page}) => {
    await page.clock.install();
    const slug = "safety-chain-art";
    await installSafetyBounceLobby(page, slug, {uncertain:true});
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "Pause replay");
    const chain = page.locator("[data-safety-chain]");
    await advanceUntilVisible(page, chain, "chain without required lobby anchors");
    await expect(chain.locator("[data-chain-player]")).toHaveCount(4);
    const chooser = chain.locator('[data-chain-player="atlas"]');
    await chooser.getByRole("img").first().dispatchEvent("error");
    await expect(chooser).toContainText("Atlas");
    await expect(chain.locator("[data-chain-player]")).toHaveCount(4);
  });

  for (const mobile of [false, true]) test(`Two Names nominee moves into Override on ${mobile ? "mobile" : "desktop"}`, async ({page}, testInfo) => {
    await page.clock.install();
    if (mobile) await page.setViewportSize({width:390,height:844});
    const scenario = createFormatKernelViewerScenario("two_names_used_tie");
    const holderId = mobile ? "echo" : "lyra";
    const decisions = scenario.decisions.slice(0,4).map(event => event.type === "format.two_names_setup"
      ? {...event,payload:{...event.payload,overrideHolderId:holderId}} : event);
    const slug = "two-names-nominee-override";
    await installDeterministicFormatGame(page,{slug,scenarioId:"two_names_used_tie",status:"completed",decisions});
    if (!mobile) {
      await page.route("**/handoff-body.svg", route => route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="600"><circle cx="100" cy="65" r="50" fill="#d8ad83"/><path d="M60 125h80l25 300-40 150h-20V420H95v155H75L35 425Z" fill="#907aca"/></svg>'}));
      await page.route(`**/api/games/${slug}/visual`,route => route.fulfill({json:{enabled:false,status:null,scenes:[],portraits:{},fullBodies:Object.fromEntries(scenario.roster.map(player=>[player.id,"/handoff-body.svg"]))}}));
    }
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"Pause replay");
    const stage = page.locator('[data-format-cue="two_names_override_draw"]');
    await advanceUntilVisible(page,stage,"nominee override");
    await expect(stage.locator("[data-override-handoff-player]")).toHaveCount(2);
    const selected = stage.locator(`[data-override-handoff-player="${holderId}"]`);
    const before = await selected.boundingBox();
    await page.getByRole("button",{name:"Play replay",exact:true}).click();
    await page.clock.runFor(1100);
    await page.getByRole("button",{name:"Pause replay",exact:true}).click();
    await expect(stage.locator("[data-override-handoff-player]")).toHaveCount(1);
    const after = await selected.boundingBox();
    const frame = await stage.boundingBox();
    expect(after!.width).toBeGreaterThan(before!.width * 1.5);
    expect(Math.abs(after!.x + after!.width / 2 - (frame!.x + frame!.width / 2))).toBeLessThan(2);
    await stage.screenshot({path:testInfo.outputPath("nominee-override-landed.png")});
  });

  for (const mobile of [false, true]) test(`Two Names uses full bodies for role and nominee reveals ${mobile ? "mobile" : "desktop"}`, async ({page}, testInfo) => {
    await page.clock.install();
    if (mobile) await page.setViewportSize({width:390,height:844});
    const slug = "two-names-body-reveals";
    await installDeterministicFormatGame(page,{slug,scenarioId:"two_names_used_tie",status:"completed"});
    const fixture = createFormatKernelViewerScenario("two_names_used_tie");
    await page.route("**/two-names-body.svg", route => route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="600"><circle cx="100" cy="65" r="50" fill="#d8ad83"/><path d="M60 125h80l25 300-40 150h-20V420H95v155H75L35 425Z" fill="#907aca"/></svg>'}));
    await page.route(`**/api/games/${slug}/visual`,route => route.fulfill({json:{enabled:false,status:null,scenes:[],portraits:{},fullBodies:Object.fromEntries(fixture.roster.map(player=>[player.id,"/two-names-body.svg"]))}}));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"Pause replay");
    await page.getByRole("button",{name:"Enter fullscreen",exact:true}).click();
    for (const kind of ["two_names_empowered_intro","two_names_initial_names","two_names_override_draw","two_names_override_removed","two_names_replacement","format_aggregate","format_elimination"]) {
      const stage = page.locator(`[data-format-cue="${kind}"]`);
      await advanceUntilVisible(page,stage,kind);
      const stageSize = await stage.boundingBox();
      expect(stageSize!.height).toBeGreaterThan(page.viewportSize()!.height * .7);
      expect(stageSize!.width).toBeGreaterThan(page.viewportSize()!.width * .9);
      await expect(stage.locator('[data-two-names-art="full-body"]')).toHaveCount(kind === "two_names_empowered_intro" || kind === "two_names_override_draw" ? 1 : 2);
      await stage.screenshot({path:testInfo.outputPath(`${kind}-body.png`)});
    }
    // A network failure must retain the selected full body, including after its retry.
    const failedRequests: string[] = [];
    await page.route("**/two-names-body.svg",route => {failedRequests.push(route.request().method());return route.abort();});
    await page.reload();
    await pauseAutoplay(page,"Pause replay");
    const intro = page.locator('[data-format-cue="two_names_empowered_intro"]');
    await advanceUntilVisible(page,intro,"network failure intro");
    await expect.poll(() => failedRequests.includes("HEAD")).toBe(true);
    await page.clock.runFor(1100);
    await expect(intro.locator('[data-two-names-art="full-body"] img')).toHaveAttribute("src", /\/two-names-body\.svg$/);
    await expect(intro.locator('[data-two-names-art="portrait"]')).toHaveCount(0);
    await expect(intro).toContainText("Atlas");

    // Only a confirmed HTTP 404 permits the portrait fallback.
    const missingRequests: string[] = [];
    await page.route("**/two-names-body.svg",route => {missingRequests.push(route.request().method());return route.fulfill({status:404,body:"missing"});});
    await page.reload();
    await pauseAutoplay(page,"Pause replay");
    await advanceUntilVisible(page,intro,"confirmed missing image intro");
    await expect(intro.locator('[data-two-names-art="portrait"]')).toBeVisible();
    expect(missingRequests).toEqual(expect.arrayContaining(["GET", "HEAD"]));
    await expect(intro).toContainText("Atlas");
  });

  for (const scenarioId of ["two_names_declined", "two_names_used_tie"] as const) test(`Two Names ${scenarioId} speaks before nominations and override decisions`, async ({page}, testInfo) => {
    await page.clock.install();
    if (scenarioId === "two_names_declined") await page.setViewportSize({width:390,height:844});
    const slug = `speech-${scenarioId}`;
    await installDeterministicFormatGame(page,{slug,scenarioId,status:"completed"});
    const fixture = createFormatKernelViewerScenario(scenarioId);
    const actions = fixture.decisions.flatMap((event,index) => {
      const action = event.type === "format.two_names_setup" ? "format-two-names-initial-names"
        : event.type === "format.two_names_override_used" || event.type === "format.two_names_override_declined" ? "format-two-names-override"
        : event.type === "format.two_names_replacement_named" ? "format-two-names-replacement" : null;
      const actorId = "empoweredId" in event.payload ? event.payload.empoweredId : "overrideHolderId" in event.payload ? event.payload.overrideHolderId : null;
      const kind = event.type === "format.two_names_setup" ? "two_names_initial_names" : event.type === "format.two_names_override_used" ? "two_names_override_removed" : event.type === "format.two_names_override_declined" ? "two_names_override_declined" : "two_names_replacement";
      return action && actorId ? [{kind,id:index+1,entrySequence:index+1,firstDurableEventSequence:event.sequence,gameId:slug,round:event.round,phase:event.phase,scope:"public",fromPlayerId:actorId,fromPlayerName:actorId,toPlayerIds:null,text:`I choose trust for decision ${index}.`,thinking:`I weigh trust for decision ${index}.`,timestamp:Date.parse(event.timestamp),decisionSpeech:{actorId,action}}] : [];
    });
    await setFormatTranscript(page, slug, actions.map(({kind,...message})=>{void kind;return message;}));
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"Pause replay");
    await page.getByRole("button",{name:"Player settings",exact:true}).click();
    await page.getByLabel("Show thinking",{exact:true}).check();
    await page.getByRole("button",{name:"Close settings",exact:true}).click();
    for (const action of actions) {
      const speaking = page.locator(`[data-two-names-decision-speech="${action.kind}"]`);
      const reveal = page.locator(`[data-two-names-decision-reveal="${action.kind}"]`);
      await advanceUntilVisible(page,speaking.locator("[data-in-scene-thinking]"),`${action.kind} thinking`);
      await expect(speaking.locator('[data-room-backdrop]')).toHaveAttribute("data-room-backdrop","/visual/influence/rooms-v1/council.jpg");
      await expect(reveal).toHaveCount(0);
      await advanceUntilVisible(page,speaking.locator("[data-speech-bubble]"),`${action.kind} speech`);
      await expect(speaking).toContainText("I choose trust");
      await expect(reveal).toHaveCount(0);
      await speaking.screenshot({path:testInfo.outputPath(`${action.kind}-speech.png`)});
      await page.getByRole("button",{name:"Play replay",exact:true}).click();
      await advanceClockUntilVisible(page,reveal,`${action.kind} reveal`);
      await pauseAutoplay(page,"Pause replay");
    }
  });

  for (const mobile of [false,true]) test(`Safety Bounce plays saved thinking and speech at each pick and the empowered tie ${mobile ? "mobile" : "desktop"}`, async ({page}, testInfo) => {
    if (mobile) await page.setViewportSize({width:390,height:844});
    await page.clock.install();
    const slug = "safety-chain-speech";
    await installSafetyBounceLobby(page, slug);
    const scenario = createFormatKernelViewerScenario("safety_bounce_tie");
    const speeches = scenario.decisions.flatMap((event, index) => {
      const actorId = event.type === "format.safety_bounce_pointer" ? event.payload.actorId : event.type === "format.resolved" ? event.payload.tiebreakerId : null;
      if (!actorId) return [];
      const tie = event.type === "format.resolved";
      return [{id:index+1,entrySequence:index+1,firstDurableEventSequence:event.sequence,gameId:slug,round:event.round,phase:event.phase,scope:"public",fromPlayerId:actorId,fromPlayerName:actorId,toPlayerIds:null,
        text:tie ? "I am breaking this tie because I trust the other player." : `I choose this player because we need a stronger balance. Pick ${index}.`,
        thinking:tie ? "My tie decision protects my next round." : `My private chain reasoning ${index}. I want to protect the promise I made earlier while keeping my options open. This choice leaves both sides with a reason to work with me, but I still need to hear what the next player says before deciding who I can trust.`,timestamp:Date.parse(event.timestamp),decisionSpeech:{actorId,action:tie ? "format-tiebreak" : "bounce-pointer"}}];
    });
    const ballots = scenario.decisions.flatMap((event,index) => event.type === "format.ballot_cast" ? [{id:100+index,entrySequence:100+index,firstDurableEventSequence:event.sequence,gameId:slug,round:event.round,phase:event.phase,scope:"system",fromPlayerId:event.payload.voterId,fromPlayerName:event.payload.voterId,toPlayerIds:[],text:`I vote ${event.payload.targetId} because I cannot trust them.`,timestamp:Date.parse(event.timestamp),decisionSpeech:{actorId:event.payload.voterId,action:"format-ballot"}}] : []);
    await setFormatTranscript(page, slug, [...speeches,...ballots]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page, "Pause replay");
    await page.getByRole("button",{name:"Player settings",exact:true}).click();
    await page.getByLabel("Show thinking",{exact:true}).check();
    await page.getByRole("button",{name:"Close settings",exact:true}).click();
    await page.getByRole("button",{name:"Enter fullscreen",exact:true}).click();
    const chain = page.locator("[data-safety-chain]");
    const thinking = chain;
    await advanceUntilVisible(page, thinking.locator("[data-in-scene-thinking]"), "chain thinking");
    await expect(thinking).toContainText("My private chain reasoning");
    await expect(thinking.locator("[data-thought-tail]")).not.toHaveCount(0);
    await expect(thinking.locator("[data-thinking-camera]")).not.toHaveCSS("transform","matrix(1, 0, 0, 1, 0, 0)");
    await expect(thinking.locator("[data-room-backdrop]")).toHaveAttribute("data-room-backdrop","/visual/influence/rooms-v1/council.jpg");
    await expect(thinking.locator("[data-speech-bubble]")).toHaveCount(0);
    await thinking.screenshot({path:testInfo.outputPath("safety-chain-thinking.png")});
    await advanceUntilVisible(page, chain.locator("[data-speech-bubble]"), "chain public speech");
    await expect(chain).toContainText("I choose this player because");
    await expect(chain.locator("[data-speech-tail]")).toHaveCount(1);
    await expect(chain.locator("[data-thinking-camera]")).toHaveCSS("transform","matrix(1, 0, 0, 1, 0, 0)");
    await chain.screenshot({path:testInfo.outputPath("safety-chain-public-speech.png")});
    await expect(chain.locator('[data-chain-player="atlas"]')).toHaveAttribute("data-chooser","true");
    await advanceUntilVisible(page, page.getByRole("blockquote").filter({hasText:"because I cannot trust them"}), "House ballot explanation");
    await expect(page.locator("[data-in-scene-thinking]")).toHaveCount(0);
    await advanceUntilVisible(page, page.locator("[data-in-scene-thinking]").filter({hasText:"My tie decision"}), "empowered thinking");
    await advanceUntilVisible(page, page.locator("[data-nominee-selection] [data-speech-bubble]").filter({hasText:"I am breaking this tie"}), "empowered speech");
    await page.locator("[data-nominee-selection]").screenshot({path:testInfo.outputPath("empowered-public-speech.png")});
    await expect(page.locator('[data-nominee-selection] [data-selected="true"]')).toHaveCount(0);
    await page.getByRole("button", {name:"Play replay", exact:true}).click();
    await advanceClockUntilVisible(page, page.locator('[data-nominee-selection] [data-selected="true"]'), "empowered reveal");
  });

  test("settles canonical Safety Bounce choreography through shared replay controls", async ({
    page,
  }, testInfo) => {
    await page.clock.install();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(viewerUrl(`/games/${FORMAT_VIEWER_SLUG}/replay`), {
      waitUntil: "domcontentloaded",
    });
    await pauseAutoplay(page, "⏸ Pause");

    const pointerStage = page.locator('[data-format-cue="safety_bounce_pointer"]');
    await advanceUntilVisible(page, pointerStage, "Safety Bounce pointer");
    await pauseAutoplay(page, "⏸ Pause");
    await assertCanonicalPointerLanding(pointerStage);
    const desktopBoard = await assertBoardPartition(pointerStage);

    const playButton = page.getByRole("button", {
      name: "Play replay",
      exact: true,
    });
    await expect(playButton).toBeVisible();
    await playButton.click();
    await page.clock.runFor(120);
    const pauseButton = page.getByRole("button", {
      name: "Pause replay",
      exact: true,
    });
    await expect(pauseButton).toBeVisible();
    await pauseButton.click();
    await expect(pointerStage).toBeVisible();

    await page.getByRole("button", { name: "Player settings", exact: true }).click();
    const fastestSpeed = page.getByRole("button", { name: "4×", exact: true });
    await expect(fastestSpeed).toBeVisible();
    await fastestSpeed.click();
    await expect(fastestSpeed).toBeFocused();
    const firstAcceptedTarget = await acceptedTarget(pointerStage);
    await page.keyboard.press("ArrowRight");
    expect(await acceptedTarget(pointerStage)).toBe(firstAcceptedTarget);
    await page.keyboard.press("Escape");
    await playbackKey(page, "ArrowRight");
    await expect
      .poll(async () => {
        const next = page.locator('[data-format-cue="safety_bounce_pointer"]');
        if (!(await next.isVisible().catch(() => false))) return "next-beat";
        return acceptedTarget(next);
      })
      .not.toBe(firstAcceptedTarget);

    const activePointer = page.locator('[data-format-cue="safety_bounce_pointer"]');
    if (await activePointer.isVisible().catch(() => false)) {
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(activePointer).toBeVisible();
      const mobileBoard = await assertBoardPartition(activePointer);
      expect(mobileBoard).toEqual(desktopBoard);
      await assertInsideViewport(activePointer, 390);
      await captureSettledScreenshot(
        page,
        testInfo,
        "safety-bounce-mobile-settled.png",
      );
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    const rollCall = page.getByRole("region", { name: /^Ballot: / });
    await advanceUntilVisible(page, rollCall.getByRole("blockquote"), "format roll call speech");
    const firstVoter = await rollCall.getAttribute("aria-label");
    await expect(rollCall.getByRole("blockquote")).not.toBeEmpty();
    await playbackKey(page, "ArrowRight");
    await page.clock.runFor(250);
    await expect(rollCall).not.toHaveAttribute("aria-label", firstVoter!);
    await expect(rollCall.getByRole("blockquote")).not.toBeEmpty();
    await expect(rollCall).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Unmute audio", exact:true })).toHaveCount(1);
    await captureSettledScreenshot(
      page,
      testInfo,
      "safety-bounce-roll-call-desktop.png",
    );
  });

  test("preserves the same semantic board and canonical landing under reduced motion", async ({
    page,
  }, testInfo) => {
    await page.clock.install();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(viewerUrl(`/games/${FORMAT_VIEWER_SLUG}/replay`), {
      waitUntil: "domcontentloaded",
    });
    await page.clock.runFor(100);
    await pauseAutoplay(page, "Pause replay");

    const pointerStage = page.locator('[data-format-cue="safety_bounce_pointer"]');
    await advanceUntilVisible(page, pointerStage, "Safety Bounce pointer");
    await expect(
      page.locator('[data-presentation-animation-boundary="true"]'),
    ).toHaveAttribute("data-reduced-motion", "reduce");
    await assertCanonicalPointerLanding(pointerStage);
    await assertBoardPartition(pointerStage);
    await assertInsideViewport(pointerStage, 390);
    await expect(
      pointerStage.locator("[data-chain-player]"),
    ).not.toHaveCount(0);
    await captureSettledScreenshot(
      page,
      testInfo,
      "safety-bounce-reduced-motion-mobile.png",
    );
  });

  test("keeps format results complete across persisted games and Replay navigation spoiler-safe", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const fixture of COMPLETED_FORMAT_FIXTURES) {
      await page.goto(viewerUrl(`/games/${fixture.slug}/results`), {
        waitUntil: "domcontentloaded",
      });
      const review = page.getByTestId("completed-results-review");
      await expect(review).toBeVisible();
      for (const formatName of fixture.formats) {
        await expect(review.getByRole("heading", {
          name: formatName,
          exact: true,
        }).first())
          .toBeVisible();
      }
      await expect(review.locator("[data-format-recap-status]")).not.toHaveCount(0);
      const replayLink = review.getByRole("link", {
        name: "Watch Replay",
        exact: true,
      });
      await expect(replayLink).toHaveAttribute(
        "href",
        `/games/${fixture.slug}/replay`,
      );
      await captureSettledScreenshot(
        page,
        testInfo,
        `${fixture.slug}-results-desktop.png`,
      );
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(viewerUrl("/games/dark-coral-horn/results"), {
      waitUntil: "domcontentloaded",
    });
    const mobileReview = page.getByTestId("completed-results-review");
    await expect(mobileReview).toBeVisible();
    await expect(mobileReview.locator("[data-format-recap-status]")).not.toHaveCount(0);
    await assertLocatorInsideViewport(mobileReview, 390);
    await captureSettledScreenshot(
      page,
      testInfo,
      "dark-coral-horn-results-mobile.png",
    );
  });

  test("result MC keeps outcome and scenery visible at desktop and narrow widths", async ({page},testInfo) => {
    await page.clock.install();
    const slug="result-mc-fixture";
    const summaryText="The votes have settled this round. The margin speaks for itself.";
    const scenario=createFormatKernelViewerScenario("majority_elimination_clear");
    const result=scenario.decisions.findLast(event=>event.type === "format.resolved")!;
    await installDeterministicFormatGame(page,{slug,scenarioId:"majority_elimination_clear",status:"completed"});
    setFormatTranscript(page,slug,[{id:900,entrySequence:900,round:result.round,phase:"FORMAT_RESOLVE",scope:"system",dialogueKind:"house_summary",fromPlayerId:null,text:summaryText,timestamp:Date.now(),firstDurableEventSequence:result.sequence,houseResult:{eventSequence:result.sequence,authoringRevision:"results-mc-v1"}}]);
    await page.goto(viewerUrl(`/games/${slug}/replay`));
    await pauseAutoplay(page,"⏸ Pause");
    const combined=page.locator("[data-elimination-stage]:has([data-house-message])");
    await advanceUntilVisible(page,combined,"combined result announcement",80);
    for(const [width,height] of [[1280,720],[390,900],[320,900]] as const) {
      await page.setViewportSize({width,height});
      await expect(combined).toContainText("is eliminated");
      const portrait=combined.locator("[data-solo-portrait]");
      await expect(portrait).toBeVisible();
      const portraitBox=await portrait.boundingBox();
      const stageBox=await combined.boundingBox();
      expect(portraitBox!.y).toBeGreaterThanOrEqual(stageBox!.y - 1);
      const summary=combined.locator("[data-house-message] [data-speech-page-copy]");
      await expect(summary).toHaveText(summaryText);
      await expect(summary).toHaveAttribute("data-speech-page-count","1");
      await expect(combined.locator("[data-house-message]").getByLabel(/^Page \d+ of \d+$/)).toHaveCount(0);
      await expect.poll(()=>summary.evaluate(copy=>copy.getBoundingClientRect().bottom <= copy.parentElement!.getBoundingClientRect().bottom + 1)).toBe(true);
      await expect(combined.locator("[data-room-backdrop]").first()).toBeVisible();
      expect(await combined.evaluate(el=>el.scrollWidth <= el.clientWidth+1)).toBe(true);
      await combined.screenshot({path:testInfo.outputPath(`result-mc-${width}.png`)});
    }
  });

  test("stages completed ballot evidence as roster-ordered roll call then aggregate", async ({
    page,
  }, testInfo) => {
    await page.clock.install();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(viewerUrl("/games/dark-coral-horn/replay"), {
      waitUntil: "domcontentloaded",
    });
    await pauseAutoplay(page, "⏸ Pause");

    await assertSoloBallot(page, "Atlas", "Vera");
    await expect(page.locator('[data-format-cue="format_aggregate"]')).toHaveCount(0);
    await expect(page.locator('[data-vote-ledger] [data-ledger-voter]')).toHaveCount(1);
    await captureSettledScreenshot(page, testInfo, "format-first-revealed-ballot.png");
    await playbackKey(page, "ArrowRight");
    await assertSoloBallot(page, "Vera", "Finn");
    await expect(page.locator('[data-vote-ledger] [data-ledger-voter]')).toHaveCount(2);
    const aggregate = page.locator('[data-format-cue="format_aggregate"]');
    await advanceUntilVisible(page, aggregate, "format aggregate after all votes");
    await captureSettledScreenshot(page, testInfo, "format-aggregate-after-roll-call.png");
  });

  test("keeps the classic replay/results route free of format presentation", async ({
    page,
  }, testInfo) => {
    await page.clock.install();
    await installDeterministicClassicGame(page, {
      slug: "deterministic-classic-active",
      status: "in_progress",
      gameKernel: "classic",
    });
    await page.goto(viewerUrl("/games/deterministic-classic-active/replay"), {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByTestId("match-watch-shell")).toBeVisible();
    await expect(page.getByText("Live", { exact: true }).first()).toBeVisible();
    await expect(page.locator("[data-format-cue]")).toHaveCount(0);

    await installDeterministicClassicGame(page, {
      slug: "deterministic-classic-suspended",
      status: "suspended",
      gameKernel: null,
    });
    await page.goto(viewerUrl("/games/deterministic-classic-suspended/replay"), {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByText("Game paused", { exact: true })).toBeVisible();
    await expect(page.locator("[data-format-terminal-snapshot]")).toHaveCount(0);

    await installDeterministicClassicGame(page, {
      slug: "deterministic-classic-cancelled",
      status: "cancelled",
      gameKernel: "classic",
    });
    await page.goto(viewerUrl("/games/deterministic-classic-cancelled/replay"), {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByText("Game unavailable", { exact: true })).toBeVisible();
    await expect(page.locator("[data-format-terminal-snapshot]")).toHaveCount(0);

    await page.setViewportSize({ width: 1440, height: 900 });
    await installDeterministicCompletedClassicGame(
      page,
      CLASSIC_VIEWER_SLUG,
    );
    await page.goto(viewerUrl(`/games/${CLASSIC_VIEWER_SLUG}/replay`), {
      waitUntil: "domcontentloaded",
    });
    await pauseAutoplay(page, "⏸ Pause");
    await expect(page.getByTestId("match-watch-shell")).toBeVisible();
    await expect(page.locator("[data-format-cue]")).toHaveCount(0);
    await expect(page.locator("[data-active-format]")).toHaveCount(0);
    await captureSettledScreenshot(
      page,
      testInfo,
      "classic-replay-characterization.png",
    );

    await page.goto(viewerUrl(`/games/${CLASSIC_VIEWER_SLUG}/results`), {
      waitUntil: "domcontentloaded",
    });
    const classicResults = page.getByTestId("completed-results-review");
    await expect(classicResults).toBeVisible();
    await expect(classicResults.getByText("Vote History", { exact: true }))
      .toBeVisible();
    await expect(classicResults.locator("[data-format-recap-status]"))
      .toHaveCount(0);
  });
});

async function installSafetyBounceLobby(page: Page, slug: string, options: { uncertain?: boolean; live?: boolean } = {}) {
  const scenario = createFormatKernelViewerScenario("safety_bounce_tie");
  const fixture = await installDeterministicFormatGame(page, { slug, scenarioId: "safety_bounce_tie", status: options.live ? "in_progress" : "completed", initialDecisionCount: options.live ? 4 : undefined });
  await setFormatTranscript(page, slug, [{
    id: 1, entrySequence: 1, firstDurableEventSequence: 29, gameId: slug, round: 2,
    phase: "LOBBY", scope: "public", fromPlayerId: "atlas", fromPlayerName: "Atlas", toPlayerIds: null,
    text: "The House is ready for the next round.", timestamp: 1, visualScene: { id: "bounce-lobby", roomId: "lobby" },
  }]);
  await page.route(`**/api/games/${slug}/visual`, route => route.fulfill({ json: {
    enabled: true, status: null, portraits: {}, fullBodies: Object.fromEntries(scenario.roster.map(player => [player.id, "/bounce-body.svg"])), scenes: [{
      id: "bounce-lobby", roomId: "lobby", version: 1, imageUrl: "/bounce-lobby.svg", afterDialogueSequence: 0,
      participantIds: scenario.roster.map(player => player.id),
      anchors: scenario.roster.map((player, index) => ({ playerId: player.id, label: index + 1,
        confidence: options.uncertain && player.id === "rex" ? "uncertain" : "clear",
        head: { x: .1 + index * .25, y: .28, width: .05, height: .1 },
      })),
    }],
  } }));
  await page.route("**/bounce-body.svg", route => route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="400" height="900"><circle cx="200" cy="120" r="80" fill="#d6b89c"/><path d="M110 220Q200 180 290 220L330 600H270L260 890H200L180 600L160 890H100L110 600H70Z" fill="#766c9a"/></svg>'}));
  await page.route("**/bounce-lobby.svg", route => route.fulfill({ contentType: "image/svg+xml", body:
    '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#24212c"/><path d="M0 600H1600V900H0Z" fill="#443849"/>'
    + scenario.roster.map((player, index) => `<g><rect x="${130 + index * 400}" y="350" width="140" height="320" rx="60" fill="#75667c"/><ellipse cx="${200 + index * 400}" cy="297" rx="40" ry="45" fill="#c9bbaa"/><text x="${200 + index * 400}" y="740" fill="white" text-anchor="middle" font-family="sans-serif" font-size="26">${player.name}</text></g>`).join("") + '</svg>',
  }));
  return fixture;
}

async function assertSoloBallot(page: Page, voter: string, target: string): Promise<void> {
  const ballot = page.getByRole("region", { name: `Ballot: ${voter}`, exact: true });
  await advanceUntilVisible(page, ballot.getByRole("blockquote"), `revealed ballot for ${voter}`);
  await expect(ballot.getByLabel(/^Page \d+ of \d+$/)).toHaveCount(0);
  await expect(ballot.getByRole("blockquote")).toHaveText(target);
  await expect(page.getByRole("region", { name: /^Ballot: / })).toHaveCount(1);
}

async function advanceUntilVisible(
  page: Page,
  locator: Locator,
  stageLabel: string,
  maxAdvances = 1_500,
): Promise<void> {
  for (let index = 0; index < maxAdvances; index += 1) {
    if (await locator.isVisible().catch(() => false)) return;
    await playbackKey(page, "ArrowRight");
    // Flush director/render work before inspecting the next accepted beat.
    await page.clock.runFor(250);
  }
  throw new Error(
    `${stageLabel} did not appear for persisted fixture ${FORMAT_VIEWER_SLUG}.`,
  );
}

async function advanceClockUntilVisible(
  page: Page,
  locator: Locator,
  stageLabel: string,
  maxElapsedMs = 30_000,
): Promise<void> {
  for (let elapsed = 0; elapsed < maxElapsedMs; elapsed += 250) {
    if (await locator.isVisible().catch(() => false)) return;
    await page.clock.runFor(250);
  }
  throw new Error(`${stageLabel} did not appear before ${maxElapsedMs}ms.`);
}

// Gameplay stories enter through the public control; opening stories keep frame zero.
async function skipOpening(page: Page): Promise<void> {
  await page.getByRole("button", {name: "Skip intro", exact: true}).click();
  await expect(page.locator("[data-influence-opening]")).toHaveCount(0);
}

async function restartReplay(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Player settings", exact: true }).click();
  await page.getByRole("button", { name: "Restart replay", exact: true }).click();
}

async function pauseAutoplay(page: Page, _accessibleName: string): Promise<void> {
  await page.mouse.move(20, 20);
  const pauseButton = page.getByRole("button", {
    name: /^(?:⏸ Pause|Pause replay)$/,
    exact: true,
  });
  const playButton = page.getByRole("button", {
    name: /^(?:▶ Play|Play replay)$/,
    exact: true,
  });
  await expect(pauseButton.or(playButton)).toBeVisible();
  if (await pauseButton.isVisible()) {
    // Next.js dev tools occupy this mobile corner in local verification.
    await pauseButton.click({ force: true });
  }
}

async function assertCompletedFormatReplayProgression(
  page: Page,
  replayShell: Locator,
  scenario: ReturnType<typeof createFormatKernelViewerScenario>,
): Promise<void> {
  await pauseAutoplay(page, "⏸ Pause");
  await restartReplay(page);
  await skipOpening(page);
  const initial = await replayPlayerCounts(replayShell);

  // Every accepted ballot remains a separate roster-ordered speech beat.
  // Expected speakers/targets come from fixture events, never transcript prose.
  for (const voter of scenario.roster) {
    const ballot = scenario.decisions.find(event => event.type === "format.ballot_cast" && event.payload.voterId === voter.id);
    if (ballot?.type !== "format.ballot_cast") continue;
    const target = scenario.roster.find(player => player.id === ballot.payload.targetId)!;
    await assertSoloBallot(page, voter.name, target.name);
    await playbackKey(page, "ArrowRight");
  }

  const aggregate = replayShell.locator('[data-format-cue="format_aggregate"]');
  await advanceUntilVisible(page, aggregate, "format aggregate after roll call");
  await expect(aggregate.locator("[data-ledger-voter]")).toHaveCount(0);

  const elimination = replayShell.locator(
    '[data-format-cue="format_elimination"]',
  );
  await advanceUntilVisible(page, elimination, "format elimination");
  await expect(elimination.getByText(/ is eliminated$/)).toBeVisible();
  // The player publishes its canonical frame to the surrounding shell in an effect.
  await expect.poll(() => replayPlayerCounts(replayShell)).toEqual({
    alive: initial.alive - 1, out: initial.out + 1,
  });
}

async function replayPlayerCounts(
  replayShell: Locator,
): Promise<{ alive: number; out: number }> {
  const count = async (label: "In" | "Out") => {
    const value = await replayShell
      .getByLabel(new RegExp(`^\\d+ ${label}$`))
      .locator("strong:visible")
      .textContent();
    const parsed = Number(value);
    if (!Number.isInteger(parsed)) {
      throw new Error(`Replay ${label} count is not canonical: ${value ?? "missing"}.`);
    }
    return parsed;
  };
  return {
    alive: await count("In"),
    out: await count("Out"),
  };
}

async function assertCanonicalPointerLanding(stage: Locator): Promise<void> {
  const accepted = await acceptedTarget(stage);
  await expect(stage.locator(`[data-chain-player="${accepted}"]`)).toHaveCount(1);
  await expect(stage.locator(`[data-chain-player="${accepted}"]`)).not.toHaveAttribute("data-chain-classification", "unclassified");
}
async function acceptedTarget(stage: Locator): Promise<string> {
  const value = await stage.getAttribute("data-accepted-target");
  if (!value) throw new Error("Accepted Safety Bounce target is not explicit.");
  return value;
}
async function assertBoardPartition(stage: Locator): Promise<string[]> {
  const ids = await stage.locator("[data-chain-player]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-chain-player")!));
  expect(ids.length).toBeGreaterThan(2);
  expect(new Set(ids).size).toBe(ids.length);
  return ids.sort();
}
async function assertInsideViewport(stage: Locator, viewportWidth: number): Promise<void> {
  const box = await stage.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThan(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewportWidth);
}

async function captureSettledScreenshot(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<void> {
  await page.screenshot({
    path: testInfo.outputPath(name),
    animations: "disabled",
  });
}

async function assertLocatorInsideViewport(
  locator: Locator,
  viewportWidth: number,
): Promise<void> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  expect(box.width).toBeGreaterThan(0);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
}

function viewerUrl(pathname: string): string {
  if (!harness) throw new Error("Format viewer harness is not ready");
  return new URL(pathname, harness.webUrl).toString();
}

async function startLocalFormatViewerHarness(): Promise<{
  process: LocalHarnessProcess;
  harness: LocalFormatViewerHarness;
}> {
  return startLocalHarness<LocalFormatViewerHarness>({
    script: "packages/api/src/e2e/format-aware-game-viewer-harness.ts",
    readyPrefix: "E2E_FORMAT_VIEWER_READY ",
    startupTimeoutMs: 160_000,
    errorLabel: "Local format viewer harness exited before it was ready.",
  });
}

async function stopLocalFormatViewerHarness(
  child: LocalHarnessProcess,
): Promise<void> {
  await stopLocalHarness(child);
}

/** Explicitly target the player; focused controls own their keyboard input. */
async function playbackKey(page: Page, key: string): Promise<void> {
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.keyboard.press(key);
}

const watchProgressResetInstalled = new WeakSet<Page>();

/**
 * Reload as a fresh viewer session by clearing saved watch-resume keys at the
 * start of the incoming document, after the outgoing page's pagehide flush.
 */
async function reloadWithoutWatchProgress(
  page: Page,
  options?: Parameters<Page["reload"]>[0],
): Promise<void> {
  if (!watchProgressResetInstalled.has(page)) {
    watchProgressResetInstalled.add(page);
    await page.addInitScript(() => {
      if (window.name !== "e2e-clear-watch-progress") return;
      window.name = "";
      for (const storage of [window.sessionStorage, window.localStorage]) {
        for (const key of Object.keys(storage)) {
          if (key.startsWith("house:watch-session:") || key.startsWith("house:watch-progress:")) {
            storage.removeItem(key);
          }
        }
      }
    });
  }
  await page.evaluate(() => {
    window.name = "e2e-clear-watch-progress";
  });
  await page.reload(options);
}
