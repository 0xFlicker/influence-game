import {expect,test} from "bun:test";
import {withResultPresentation} from "../app/games/[slug]/components/result-presentation";
import {buildStoryScenes} from "../app/games/[slug]/components/house-story";
import type {ClassicPresentationCue,EndgamePresentationCue} from "../app/games/[slug]/components/types";
import type {TranscriptEntry} from "../lib/api";

const result:EndgamePresentationCue = {source:"endgame",kind:"endgame_elimination",key:"exit",round:1,phase:"VOTE",canonicalSequence:11,resultEventSequence:10,playerId:"p1",baseDurationMs:4000};
const house:ClassicPresentationCue = {source:"classic",kind:"classic_transcript",key:"speech",round:1,phase:"VOTE",canonicalSequence:11,baseDurationMs:7000,sceneIndex:0,messageIndex:0,stage:"done",houseSummary:true};
function scenes(revision:"historical"|"results-mc-v1",eventSequence=10) {
  const message:TranscriptEntry={id:1,gameId:"game",round:1,phase:"VOTE",scope:"system",fromPlayerId:null,fromPlayerName:null,toPlayerIds:null,text:"The accepted words remain unchanged.",timestamp:0,dialogueKind:"house_summary",houseResult:{eventSequence,authoringRevision:revision}};
  return buildStoryScenes([message]);
}
test("new adjacent MC speech shares the exact resolved event and preserves source identities",()=>{
  const cues=withResultPresentation([result,house],scenes("results-mc-v1"));
  expect(cues.map(c=>c.key)).toEqual(["exit","speech"]);
  expect(cues[0]!.baseDurationMs).toBe(6000);
  expect(cues[1]).toMatchObject({houseResultCue:{key:"exit"},joinsPreviousResult:true,minimumDurationMs:6000,baseDurationMs:9000});
});
test("exact historical associations share the adjacent shot, with full standalone result timing",()=>{
  const cues=withResultPresentation([result,house],scenes("historical"));
  expect(cues[0]!.baseDurationMs).toBe(6000);
  expect(cues[1]).toMatchObject({houseResultCue:{key:"exit"},joinsPreviousResult:true,baseDurationMs:9000});
  const intervening = {...house,key:"other",houseSummary:false};
  const separated = withResultPresentation([result,intervening,house],scenes("historical"));
  expect(separated[2]).toMatchObject({houseResultCue:{key:"exit"},baseDurationMs:9000});
  expect(separated[2]).not.toHaveProperty("joinsPreviousResult");
});
test("accepted format narration preserves the full walkthrough and links to later announcements", async () => {
  const {compileFormatPresentationPrefix} = await import("../app/games/[slug]/components/format-presentation-model");
  const {formatWalkthroughFixture} = await import("../scripts/format-walkthrough-fixture");
  const {source, decisions} = formatWalkthroughFixture("even_votes_clear", "resolved");
  const compiled = compileFormatPresentationPrefix({gameId:"g",gameKernel:"format",roster:source.game.players,decisions});
  const walkthrough = compiled.cues.find(cue => cue.kind === "format_selected" && cue.stage === "rules_reveal")!;
  const announcement = compiled.cues.find(cue => cue.kind === "format_selected" && cue.repeatPick)!;
  for (const pick of [walkthrough, announcement]) {
    const speech = {...house,phase:pick.phase,round:pick.round};
    const cues = withResultPresentation([pick,speech], scenes("results-mc-v1",pick.canonicalSequence));
    expect(cues[0]!.baseDurationMs).toBe(pick === walkthrough ? walkthrough.baseDurationMs : 2500);
    expect(cues[1]).toMatchObject({houseResultCue:{key:pick.key},baseDurationMs:9000});
    expect("joinsPreviousResult" in cues[1]!).toBe(pick === announcement);
  }
});
test("format selection House announcement moves before walkthrough instructions and merges into the Empowered selection beat", async () => {
  const {compileFormatPresentationPrefix} = await import("../app/games/[slug]/components/format-presentation-model");
  const {formatWalkthroughFixture} = await import("../scripts/format-walkthrough-fixture");
  const {source, decisions} = formatWalkthroughFixture("even_votes_clear", "resolved");
  const compiled = compileFormatPresentationPrefix({gameId:"g",gameKernel:"format",roster:source.game.players,decisions});
  const choice = compiled.cues.find(cue => cue.kind === "format_selected" && cue.stage === "choice_legible" && !cue.repeatPick)!;
  const walkthrough = compiled.cues.find(cue => cue.kind === "format_selected" && cue.stage === "rules_reveal" && cue.canonicalSequence === choice.canonicalSequence)!;
  const speech = {...house,phase:choice.phase,round:choice.round};
  const cues = withResultPresentation([choice,walkthrough,speech], scenes("results-mc-v1",choice.canonicalSequence));
  expect(cues.map(c => c.key)).toEqual([choice.key, speech.key, walkthrough.key]);
  expect(cues[1]).toMatchObject({houseResultCue:{key:choice.key,stage:"choice_legible"},joinsPreviousResult:true});
});
test("missing, future, or ambiguous associations never borrow a result",()=>{
  for(const input of [[result,house],[result,{...result,key:"duplicate"},house]]) {
    const cues=withResultPresentation(input,scenes("historical",input.length===2?20:10));
    expect(cues.at(-1)).not.toHaveProperty("houseResultCue");
    expect(cues.every(c=>c.resultsPresentation)).toBe(true);
  }
});

test("live publication conversion preserves the engine-owned association", async()=>{
  const {wsEntryToTranscriptEntry}=await import("../app/games/[slug]/components/transcript-entry-adapter");
  const row=wsEntryToTranscriptEntry({round:1,phase:"VOTE",scope:"system",from:"SYSTEM",text:"Arbitrary speech",timestamp:0,houseResult:{eventSequence:10,authoringRevision:"results-mc-v1"}},"game",1);
  expect(row.houseResult).toEqual({eventSequence:10,authoringRevision:"results-mc-v1"});
});

test("late MC metadata cannot shorten a result already on screen or move the cursor", async()=>{
  const {createPresentationDirector}=await import("../app/games/[slug]/components/influence-presentation-director");
  let time=0;
  const director=createPresentationDirector({clock:{now:()=>time,setTimeout:()=>1,clearTimeout:()=>{}}});
  director.load(withResultPresentation([result],[]));
  director.play();time=1500;
  const elapsed=director.getTimelineElapsedBaseMs();
  director.append(withResultPresentation([result,house],scenes("results-mc-v1")));
  expect(director.getActiveCue()?.key).toBe("exit");
  expect(director.getActiveCue()?.baseDurationMs).toBe(6000);
  expect(director.getTimelineElapsedBaseMs()).toBe(elapsed);
  director.dispose();
});

test("the retained winner still displays accepted unrecorded closing speech", async()=>{
  const {visualWatchPresentation}=await import("../app/games/[slug]/components/visual-watch-model");
  const message=scenes("historical")[0]!.messages[0]!;
  const view=visualWatchPresentation({enabled:false,status:null,portraits:{},scenes:[]},{...result,kind:"endgame_winner",resultsPresentation:true},message,[{id:"p1",name:"Winner",persona:"",status:"alive",shielded:false}]);
  expect(view.beat).toMatchObject({kind:"house-result",text:message.text,result:{kind:"winner"}});
});


test("ballot shots sharing the tally event do not make its House association ambiguous", async () => {
  const {paceVisualBallots} = await import("../app/games/[slug]/components/visual-watch-model");
  const {compileFormatPresentationPrefix} = await import("../app/games/[slug]/components/format-presentation-model");
  const {createFormatKernelViewerScenario} = await import("@influence/engine/fixtures/format-kernel-viewer");
  const fixture = createFormatKernelViewerScenario("majority_elimination_clear");
  const compiled = compileFormatPresentationPrefix({gameId:"g",gameKernel:"format",roster:fixture.roster,decisions:fixture.decisions});
  const tally = {...compiled.cues[0]!,kind:"empowered_tally" as const,round:1,phase:"VOTE" as const,empoweredId:"atlas",counts:{atlas:2,lyra:0},receipts:[{voterId:"lyra",targetId:"atlas",revoteTargetId:null}]};
  expect(tally).toBeDefined();
  const players = fixture.roster.map(player => ({...player,persona:"",status:"alive" as const,shielded:false}));
  const expanded = paceVisualBallots([tally], players);
  expect(expanded.length).toBeGreaterThan(1);
  const cues = withResultPresentation([...expanded,house], scenes("results-mc-v1",tally.canonicalSequence));
  expect(cues.at(-1)).toMatchObject({houseResultCue:{key:tally.key}});
});

 test("historical format-menu speech retains the canonical offer without guessing from text",async()=>{
  const {compileFormatPresentationPrefix}=await import("../app/games/[slug]/components/format-presentation-model");
  const {createFormatKernelViewerScenario}=await import("@influence/engine/fixtures/format-kernel-viewer");
  const fixture=createFormatKernelViewerScenario("save_or_eliminate_clear");
  const compiled=compileFormatPresentationPrefix({gameId:"g",gameKernel:"format",roster:fixture.roster,decisions:fixture.decisions});
  const menu=compiled.cues.find(cue=>cue.kind==="format_menu")!;
  expect(menu).toBeDefined();
  const speech={...house,phase:menu.phase,round:menu.round};
  const linked=withResultPresentation([menu,speech],scenes("historical",menu.canonicalSequence));
  expect(linked[1]).toMatchObject({houseResultCue:{key:menu.key,kind:"format_menu"}});
  expect(linked[0]!.baseDurationMs).toBe(6000);
  expect(linked[1]).toHaveProperty("joinsPreviousResult",true);
  expect(linked[1]!.baseDurationMs).toBeGreaterThanOrEqual(6000);
  expect(withResultPresentation([menu,speech],scenes("historical",menu.canonicalSequence),false)[1]).not.toHaveProperty("houseResultCue");
  expect(withResultPresentation([menu,{...menu,key:"ambiguous"},speech],scenes("historical",menu.canonicalSequence)).at(-1)).not.toHaveProperty("houseResultCue");
 });
