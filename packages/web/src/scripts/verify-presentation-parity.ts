/** Fresh browser/encoded proof. Uses deterministic game fixtures and bundled artwork; no API/providers. */
import {mkdir, mkdtemp, readFile, writeFile, cp, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {tmpdir} from "node:os";
import postcss from "postcss";
import tailwind from "tailwindcss";
import autoprefixer from "autoprefixer";
import {bundle} from "@remotion/bundler";
import {openBrowser, renderStill, renderFrames, renderMedia, selectComposition} from "@remotion/renderer";
import tailwindConfig from "../../tailwind.config";
import {createFormatKernelViewerScenario} from "@influence/engine/fixtures/format-kernel-viewer";
import {werewolfPortraitRoom} from "../components/games/werewolf/werewolf-room-presentation";
import {Phase} from "@influence/engine";
import {completedCurrentWerewolfFixture, completedWerewolfResultsFixture} from "@influence/engine/fixtures/werewolf-results";
import {projectWerewolfProductionWatch} from "@influence/engine/werewolf/watch";
import {SOLO_READ_START_MS, visualSpeechReadingMs} from "@influence/engine/visual-speech";
import type {GamePlayer, GameWatchReplayFrame, TranscriptEntry, ViewerDecisionEvent} from "../lib/api";
import {assembleProductionCatalog} from "@influence/engine/production-moments";
import {buildInfluenceProductionSources} from "@influence/engine/production-moments/influence-source";
import {bindInfluenceProductionPresentation} from "../lib/replay-export/production-presentation";
import {attachGeneratedAudio} from "../lib/replay-export/generated-audio";
import type {ReplaySource} from "../lib/replay-export/source";
import {formatWalkthroughFixture} from "./format-walkthrough-fixture";
import {formatWalkthroughTimeline} from "../app/games/[slug]/components/format-walkthrough-shots";
import {portraitRoomPageCount} from "../app/games/[slug]/components/portrait-room-pagination";
import {WINNER_PAGE_MS, WINNER_PAGE_SIZE} from "../app/games/[slug]/components/winner-scene-timing";
import {buildExportCues, type ExportCue} from "../lib/replay-export/cues";
import {compilePresentation, thinkingSegment} from "../lib/replay-export/presentation";
import {compileTiming, parseTimingProfile, sampleTiming, type CompiledTiming} from "../lib/replay-export/timing";
import {clampPresentationRange, cueIndexAt} from "../lib/replay-export/manifest";
import {wolfTransformationFrame} from "../components/games/werewolf/werewolf-night-motion";
import {compileAudio} from "../lib/replay-export/audio";
import {compareRecordingPcm} from "./recording-alignment";
import type {ReplayManifest} from "../lib/replay-export/manifest";
import {probe, runProcess, sha256} from "../lib/replay-export/assets";

const webRoot = resolve(import.meta.dir,"../.."), repoRoot = resolve(webRoot,"../..");
const output = resolve(process.argv[2] ?? join(repoRoot,".renders",`presentation-parity-${Date.now()}`));
await mkdir(output,{recursive:true});
const cases:{name:string;cue:ExportCue;reference:ExportCue;reducedMotion?:boolean;sequence?:ExportCue[];references?:ExportCue[];range?:(timeline:readonly CompiledTiming[],totalFrames:number,fps:number)=>{fromFrame:number;untilFrame:number}}[] = [];
const fixture = createFormatKernelViewerScenario("safety_bounce_tie");
const players = fixture.roster.map(player => ({...player,persona:"",status:"alive" as const,shielded:false,avatarUrl:"/avatars/personas/strategic.png"}));
const frames:GameWatchReplayFrame[] = fixture.decisions.map(event => ({schemaVersion:3,gameId:"g",slug:"g",sequence:event.sequence,eventType:event.type,timestamp:Date.parse(event.timestamp),round:event.round,phase:event.phase ?? "INIT",players,viewerDecisionEvent:event,
  counts:{totalPlayers:players.length,alivePlayers:players.length,eliminatedPlayers:0,unknownPlayers:0}}));
const influence = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players},messages:[],frames,thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],
  fullBodies:Object.fromEntries(players.map(player=>[player.id,"/avatars/personas/full-body-v1/strategic.webp"]))}});
// Start with a fresh format-menu scene: its full-body layout hides a lazy
// portrait, which must still finish decoding during export preparation.
const menu = influence.find(cue=>cue.picture.kind === "influence" && cue.picture.cue.kind === "format_menu");
if (!menu) throw new Error("Missing format-menu readiness fixture");
cases.push({name:"format-menu",reference:menu,cue:menu});
{
  const menuDecision = fixture.decisions.find((d) => d.type === "format.menu_offered");
  const selectedDecision = fixture.decisions.find((d) => d.type === "format.selected");
  if (menuDecision?.type === "format.menu_offered" && selectedDecision?.type === "format.selected") {
    const empowered = players.find((p) => p.id === menuDecision.payload.empoweredId)!;
    const selectionMessages: TranscriptEntry[] = [
      {
        id: 700,
        gameId: "g",
        entrySequence: 700,
        round: menuDecision.round,
        phase: "FORMAT_MENU",
        scope: "public",
        fromPlayerId: null,
        fromPlayerName: "The House",
        toPlayerIds: [],
        text: `${empowered.name} is empowered and must choose the next format from Safety Bounce and The Short List. That pick now shapes how this round's votes will count.`,
        timestamp: Date.parse(menuDecision.timestamp),
        dialogueKind: "house_summary",
        firstDurableEventSequence: menuDecision.sequence,
        houseResult: { eventSequence: menuDecision.sequence, authoringRevision: "results-mc-v1" },
      },
      {
        id: 701,
        gameId: "g",
        entrySequence: 701,
        round: selectedDecision.round,
        phase: "FORMAT_PICK",
        scope: "public",
        fromPlayerId: empowered.id,
        fromPlayerName: empowered.name,
        speakerPlayerId: empowered.id,
        toPlayerIds: [],
        text: "I'm choosing Safety Bounce — the highest vote total in the vulnerable pool decides who exits, no fewest-vote tiebreak to manufacture a save.",
        timestamp: Date.parse(selectedDecision.timestamp),
        firstDurableEventSequence: selectedDecision.sequence,
        decisionSpeech: { action: "format-pick", actorId: empowered.id },
      },
      {
        id: 702,
        gameId: "g",
        entrySequence: 702,
        round: selectedDecision.round,
        phase: "FORMAT_PICK",
        scope: "public",
        fromPlayerId: null,
        fromPlayerName: "The House",
        toPlayerIds: [],
        text: `${empowered.name} chose Safety Bounce: safety passes from player to player until the last unchosen contestants enter the vulnerable pool.`,
        timestamp: Date.parse(selectedDecision.timestamp) + 500,
        dialogueKind: "house_summary",
        firstDurableEventSequence: selectedDecision.sequence + 1,
        houseResult: { eventSequence: selectedDecision.sequence, authoringRevision: "results-mc-v1" },
      },
    ];
    const selectionCues = buildExportCues({
      kind: "influence",
      game: { id: "g", slug: "g", status: "completed", gameKernel: "format", players },
      messages: selectionMessages,
      frames,
      thoughts: {},
      visual: {
        enabled: false,
        status: null,
        portraits: {},
        scenes: [],
        fullBodies: Object.fromEntries(players.map((player) => [player.id, "/avatars/personas/full-body-v1/strategic.webp"])),
      },
    });
    const unwrapFormat = (c: ExportCue) => {
      if (c.picture.kind !== "influence" || !c.picture.beat) return null;
      const target = c.picture.beat.kind === "house-result" ? c.picture.beat.result : c.picture.beat;
      return target.kind === "format-result" ? target.cue : null;
    };
    const tallyBeat = selectionCues.find((c) => unwrapFormat(c)?.kind === "empowered_tally");
    const offerBeat = selectionCues.find((c) => c.picture.kind === "influence" && c.picture.beat?.kind === "house-result" && unwrapFormat(c)?.kind === "format_menu")
      ?? selectionCues.find((c) => unwrapFormat(c)?.kind === "format_menu");
    const pickBeat = selectionCues.find((c) => c.picture.kind === "influence" && c.picture.beat?.kind === "portrait" && Boolean(c.picture.beat.formatOffer));
    const choiceBeat = selectionCues.find((c) => {
      const target = unwrapFormat(c);
      return c.picture.kind === "influence" && c.picture.beat?.kind === "house-result" && target?.kind === "format_selected" && target.stage === "choice_legible";
    }) ?? selectionCues.find((c) => {
      const target = unwrapFormat(c);
      return target?.kind === "format_selected" && target.stage === "choice_legible";
    });
    if (!offerBeat || !pickBeat || !choiceBeat) throw new Error("Missing unified format selection sequence fixture");
    const seq = [...(tallyBeat ? [tallyBeat] : []), offerBeat, pickBeat, choiceBeat];
    cases.push({ name: "format-selection-sequence", cue: seq[0]!, reference: seq[0]!, sequence: seq, references: seq });
  }
}
const selectedRules = influence.find(cue => cue.picture.kind === "influence" && cue.picture.cue.source === "format" && cue.picture.cue.kind === "format_selected" && cue.picture.cue.stage === "rules_reveal");
if (!selectedRules) throw new Error("Missing selected rules fixture");
cases.push({name:"format-rules",reference:selectedRules,cue:selectedRules});
if (process.env.FORMAL_SPEECH_PARITY === "1") {
  const roster = players.map((player, index) => index === 1 ? {...player, name:"Lyra of the Northern Observatory"} : player);
  const [kat, milo, vera] = roster;
  const speeches = [
    {phase:Phase.ACCUSATION, actor:kat!, kind:"accusation", targetId:milo!.id, prefix:`[ACCUSES ${milo!.name}]`,
      label:`Accuses ${milo!.name}`, text:"People kept turning to you when the game needed a decision. Each time you sent them away with a different promise."},
    {phase:Phase.DEFENSE, actor:milo!, kind:"defense", prefix:"[DEFENSE]", label:"Defense",
      text:"I didn't hide that vote. Everyone saw it, and I stood apart because I believed it was the right decision."},
    {phase:Phase.JURY_QUESTIONS, actor:vera!, kind:"jury_question", targetId:kat!.id, prefix:`[QUESTION to ${kat!.name}]`,
      label:`Question to ${kat!.name}`, text:"Why did you give your vote to someone else after nearly everyone empowered you?"},
    {phase:Phase.JURY_QUESTIONS, actor:kat!, kind:"jury_answer", targetId:vera!.id, prefix:`[ANSWER to ${vera!.name}]`,
      label:`Answer to ${vera!.name}`, text:"I meant what I wrote in my notes [Round 3]."},
  ] as const;
  const messages: TranscriptEntry[] = speeches.map(({phase, actor, kind, prefix, text, ...info}, index) => ({
    id:1001+index, entrySequence:1001+index, firstDurableEventSequence:1+index, gameId:"g", round:1, phase, scope:"public",
    dialogueKind:"public_speech", speakerPlayerId:actor.id, fromPlayerId:actor.id, fromPlayerName:actor.name,
    toPlayerIds:null, timestamp:1001+index, text:`${prefix} ${text}`, formalSpeech:{kind,text,...("targetId" in info && {targetId:info.targetId})},
    ...(index < 3 && {visualScene:{id:"endgame-room",roomId:"tribunal"}}),
    ...(index === 1 && {thinking:"I can explain exactly what happened."}),
  }));
  const source: Extract<ReplaySource,{kind:"influence"}> = {kind:"influence",projectionVersion:10,
    game:{id:"g",slug:"endgame-room",status:"completed",gameKernel:"format",players:roster},messages,thoughts:{},
    frames:messages.map((message,index)=>({...frames[0]!, sequence:index+1, round:message.round, phase:message.phase, timestamp:message.timestamp,
      eventType:message.phase === Phase.JURY_QUESTIONS ? "judgment.speech_recorded" : "endgame.speech_recorded", players:roster,viewerDecisionEvent:undefined})),
    visual:{enabled:true,status:null,portraits:{},scenes:[{id:"endgame-room",roomId:"tribunal",version:1,afterDialogueSequence:1000,
      imageUrl:"/visual/influence/rooms-v1/council.jpg",participantIds:roster.map(player=>player.id),anchors:roster.flatMap((player,index)=>index === 1 ? [] : [{
        playerId:player.id, label:index+1, confidence:"clear", head:{x:.15+index*.18,y:.22,width:.09,height:.18},
      }])}]}};
  const catalog = assembleProductionCatalog({gameId:"g",gameKind:"influence",audience:"public",
    sources:buildInfluenceProductionSources({gameId:"g",gameKernel:"format",transcripts:messages,frames:source.frames})});
  const bound = await bindInfluenceProductionPresentation({source,catalog,thoughts:[]});
  const references = buildExportCues(source);
  const moments = messages.map(message=>bound.find(moment=>moment.segments.some(cue=>cue.speech?.messageId===String(message.id)))!);
  const reference = (index:number) => references.find(cue=>cue.speech?.messageId===String(messages[index]!.id))!;
  const sequence = moments.map((moment,index)=>{
    const cue = moment?.segments[0], speech = speeches[index]!;
    if (cue?.speech?.text !== speech.text || cue.picture.kind !== "influence" || !cue.picture.beat
      || !("speech" in cue.picture.beat) || cue.picture.beat.speech?.formalLabel !== speech.label) throw new Error("Formal speech did not bind to its caption");
    return cue;
  });
  cases.push({name:"formal-speech-sequence",cue:sequence[0]!,reference:reference(0),sequence,references:speeches.map((_,index)=>reference(index))});
  const thought = bound.find(moment=>moment.segments.some(cue=>cue.picture.kind==="thinking"))!.segments[0]!;
  if (JSON.stringify(thought).includes(speeches[1].text) || JSON.stringify(thought).includes("formalLabel"))
    throw new Error("Omitted formal speech entered a thought-only picture");
  cases.push({name:"formal-speech-thought",cue:thought,reference:reference(1),reducedMotion:true});
  const answer = moments[3]!;
  const {source:recorded} = await attachGeneratedAudio({source:bound,selectedIds:[answer.id],hash:sha256,publication:{id:"endgame-audio",clips:[{
    momentId:answer.id,speakerId:kat!.id,textHash:sha256(messages[3]!.text),sha256:"fixture",versionId:"fixture",durationMs:2000,url:"assets/format-context-voice.wav",
  }]},asset:async clip=>({path:clip.url,sha256:clip.sha256,mediaType:"audio",durationMs:clip.durationMs})});
  cases.push({name:"formal-speech-answer-recorded",reference:reference(3),cue:recorded.find(moment=>moment.id===answer.id)!.segments[0]!,reducedMotion:true});
  await writeFile(join(output,"formal-speech-source.json"),JSON.stringify({source,catalog,selectedIds:moments.map(moment=>moment.id)},null,2));
}
if (process.env.RANGE_PARITY === "1") {
  const roster = players.map((player, index) => index === 1 ? {...player, name:"Lyra", avatarUrl:"/avatars/personas/loyalist.png"} : player);
  const [atlas, lyra] = roster;
  const fullBodies = Object.fromEntries(roster.map((player, index) => [player.id, index === 1 ? "/avatars/personas/full-body-v1/loyalist.webp" : "/avatars/personas/full-body-v1/strategic.webp"]));
  const rangeMessages: TranscriptEntry[] = [
    {id:3001,entrySequence:3001,firstDurableEventSequence:1,gameId:"g",round:1,phase:Phase.LOBBY,scope:"public",dialogueKind:"public_speech",speakerPlayerId:atlas!.id,fromPlayerId:atlas!.id,fromPlayerName:atlas!.name,toPlayerIds:null,timestamp:3001,text:"Opening statement recorded before the range cut-in point."},
    {id:3002,entrySequence:3002,firstDurableEventSequence:2,gameId:"g",round:1,phase:Phase.DIARY_ROOM,scope:"system",dialogueKind:"system_announcement",speakerPlayerId:lyra!.id,fromPlayerId:lyra!.id,fromPlayerName:lyra!.name,toPlayerIds:null,timestamp:3002,text:"Confessional response continuing past the mid-cut transition.",diaryHighlight:{highlightId:"diary:1:LOBBY:lyra:1",role:"answer",playerId:lyra!.id,precedingPhase:Phase.LOBBY,exchangeIndex:1}},
  ];
  const rangeFrames: GameWatchReplayFrame[] = [
    {...frames[0]!,sequence:1,round:1,phase:Phase.LOBBY,timestamp:3000,eventType:"game.phase_entered",players:roster,viewerDecisionEvent:undefined},
    {...frames[0]!,sequence:2,round:1,phase:Phase.DIARY_ROOM,timestamp:3001,eventType:"game.phase_entered",players:roster,viewerDecisionEvent:undefined},
  ];
  const rangeSource: Extract<ReplaySource,{kind:"influence"}> = {
    kind:"influence",projectionVersion:12,
    game:{id:"g",slug:"range-cut-parity",status:"completed",gameKernel:"format",players:roster},
    messages:rangeMessages,frames:rangeFrames,thoughts:{},
    visual:{enabled:false,status:null,portraits:{},fullBodies,scenes:[]},
  };
  const rangeCatalog = assembleProductionCatalog({gameId:"g",gameKind:"influence",audience:"public",
    sources:buildInfluenceProductionSources({gameId:"g",gameKernel:"format",transcripts:rangeMessages,frames:rangeFrames,includeChapters:true})});
  const rangeBound = await bindInfluenceProductionPresentation({source:rangeSource,catalog:rangeCatalog,thoughts:[]});
  const rangeRefs = buildExportCues(rangeSource);
  const selectedRangeMoments = rangeMessages.map(msg =>
    rangeBound.find(m => m.segments.some(c => c.speech?.messageId === String(msg.id)))!,
  );
  const selectedRangeIds = selectedRangeMoments.map(m => m.id);
  const {source:recordedRangeSource} = await attachGeneratedAudio({
    source:rangeBound,selectedIds:selectedRangeIds,hash:sha256,
    publication:{id:"range-audio",clips:selectedRangeMoments.map((moment, idx)=>({
      momentId:moment.id,speakerId:moment.segments[0]!.speech!.speakerId,textHash:sha256(rangeMessages[idx]!.text),
      sha256:"fixture",versionId:`fixture-range-${idx}`,durationMs:2000,url:"assets/format-context-voice.wav",
    }))},
    asset:async clip=>({path:clip.url,sha256:clip.sha256,mediaType:"audio",durationMs:clip.durationMs}),
  });
  const rangeSequence = selectedRangeIds.map(id => recordedRangeSource.find(m => m.id === id)!.segments[0]!);
  const rangeRefSequence = rangeMessages.map(msg => rangeRefs.find(c => c.speech?.messageId === String(msg.id))!);
  cases.push({
    name:"range-cut-mid-recorded",
    cue:rangeSequence[0]!,reference:rangeRefSequence[0]!,sequence:rangeSequence,references:rangeRefSequence,reducedMotion:true,
    range:(timeline,_totalFrames,fps)=>({
      fromFrame:Math.floor(((timeline[0]!.recording!.startMs + 500) * fps) / 1000),
      untilFrame:Math.ceil(((timeline[1]!.recording!.startMs + 1000) * fps) / 1000),
    }),
  });
  cases.push({
    name:"range-cut-clamped-recorded",
    cue:rangeSequence[0]!,reference:rangeRefSequence[0]!,sequence:rangeSequence,references:rangeRefSequence,reducedMotion:true,
    range:(timeline,totalFrames)=>({
      fromFrame:timeline[1]!.startFrame + 10,
      untilFrame:totalFrames + 500,
    }),
  });
  await writeFile(join(output,"range-source.json"),JSON.stringify({source:rangeSource,catalog:rangeCatalog,selectedIds:selectedRangeIds},null,2));
}
if (process.env.RESULT_PARITY === "1") {
  const roster = players.map(player => ({...player, name:player.id === "lyra" ? "Lyra of the Northern Observatory" : player.name}));
  const meta = {round:1, phase:Phase.VOTE, timestamp:"2026-09-23T00:00:00.000Z"};
  const decisions: ViewerDecisionEvent[] = [
    ...[["atlas","lyra"],["lyra","atlas"],["echo","atlas"],["rex","lyra"]].map(([voterId,target], index) => ({
      ...meta, sequence:index+1, type:"vote.cast" as const, payload:{voterId:voterId!,empowerTarget:target!},
    })),
    {...meta,sequence:5,type:"vote.empower_tally_resolved",payload:{counts:{atlas:2,lyra:2,echo:0,rex:0},empowered:"atlas",
      tied:["atlas","lyra"],method:"tie_pending",cumulativeEmpowerVotes:{atlas:2,lyra:2,echo:0,rex:0}}},
    {...meta,sequence:6,type:"vote.empower_vote_cleared",payload:{voterId:"echo"}},
    {...meta,sequence:7,type:"vote.empower_vote_cleared",payload:{voterId:"rex"}},
    {...meta,sequence:8,type:"vote.empower_revote_cast",payload:{voterId:"echo",target:"lyra"}},
    {...meta,sequence:9,type:"vote.empower_revote_cast",payload:{voterId:"rex",target:"lyra"}},
    {...meta,sequence:10,type:"vote.empowered_set",payload:{empowered:"lyra",method:"revote"}},
  ];
  const summaries = [
    {eventSequence:5, firstDurableEventSequence:7, text:"Atlas and Lyra of the Northern Observatory are tied on two votes. Echo and Rex will decide the runoff."},
    {eventSequence:10, firstDurableEventSequence:10, text:"Lyra of the Northern Observatory wins the revote with both runoff ballots."},
  ];
  const messages: TranscriptEntry[] = summaries.map(({eventSequence,firstDurableEventSequence,text},index) => ({
    id:900+index, entrySequence:900+index, round:1, phase:"VOTE", gameId:"g", scope:"system", dialogueKind:"house_summary",
    fromPlayerId:null, fromPlayerName:null, toPlayerIds:null, text, timestamp:Date.parse(meta.timestamp), firstDurableEventSequence,
    houseResult:{eventSequence,authoringRevision:"results-mc-v1"},
  }));
  const source: Extract<ReplaySource,{kind:"influence"}> = {kind:"influence",projectionVersion:9,
    game:{id:"g",slug:"empower-result",status:"completed",gameKernel:"format",empowerRevoteVersion:2,players:roster},messages,thoughts:{},
    frames:decisions.map(event => ({schemaVersion:3,gameId:"g",slug:"empower-result",sequence:event.sequence,eventType:event.type,
      timestamp:Date.parse(event.timestamp),round:event.round,phase:event.phase ?? "VOTE",players:roster,viewerDecisionEvent:event,counts:frames[0]!.counts})),
    visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies:{atlas:"/avatars/personas/full-body-v1/social.webp",lyra:"/avatars/personas/full-body-v1/strategic.webp"}}};
  const catalog = assembleProductionCatalog({gameId:"g",gameKind:"influence",audience:"public",
    sources:buildInfluenceProductionSources({gameId:"g",gameKernel:"format",transcripts:messages,frames:source.frames,keepRepeatedWalkthroughs:false})});
  const bound = await bindInfluenceProductionPresentation({source,catalog,thoughts:[]});
  const profile = parseTimingProfile({ending:{holdMs:0}});
  const compile = (selectedIds:string[]) => compilePresentation({source:bound,selectedIds,profile,fps:30,assets:{},music:false});
  const proof = [];
  for (const [index,name] of ["format-result-tie","format-result-runoff"].entries()) {
    const summaryIndex = bound.findIndex(moment => moment.segments[0]?.speech?.text === summaries[index]!.text);
    const [result,summary] = bound.slice(summaryIndex - 1,summaryIndex + 1);
    if (!result || !summary) throw new Error(`Missing result and summary for ${name}`);
    const before = bound[summaryIndex-2]!;
    const selectedIds = [before.id,result.id,summary.id];
    const paired = compile(selectedIds);
    const cue = paired.cues.at(-1)!;
    if (paired.cues.length !== 2 || paired.joinedResults?.[result.id] !== summary.id || cue.picture.kind !== "influence" || cue.picture.beat?.kind !== "house-result")
      throw new Error(`Result and House summary did not compile into one shot for ${name}`);
    cases.push({name,reference:cue,cue,sequence:paired.cues,references:paired.cues});
    proof.push({name,selectedIds,joinedResults:paired.joinedResults});
    if (index === 1) {
      const isolated = compile([result.id]).cues[0]!;
      cases.push({name:"format-result-only",reference:isolated,cue:isolated,reducedMotion:true});
      cases.push({name:"format-result-summary-recorded",reference:cue,
        cue:{...cue,timing:{...cue.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}}});
    }
  }
  await writeFile(join(output,"result-source.json"),JSON.stringify({source,catalog,proof},null,2));
}
if (process.env.NOMINEE_TIEBREAK_PARITY === "1") {
  cases.length = 0;
  const fullBodyPool = [
    "/avatars/personas/full-body-v1/strategic.webp",
    "/avatars/personas/full-body-v1/social.webp",
    "/avatars/personas/full-body-v1/loyalist.webp",
    "/avatars/personas/full-body-v1/deceptive.webp",
    "/avatars/personas/full-body-v1/wildcard.webp",
  ];
  const makeSource = (scenarioId: "two_names_declined" | "two_names_used_tie", withFullBody: boolean) => {
    const scenario = createFormatKernelViewerScenario(scenarioId);
    const scenarioPlayers: GamePlayer[] = scenario.roster.map((player, index) => ({
      ...player,
      name: player.id === "lyra" ? "Lyra of the Northern Observatory" : player.name,
      persona: "diplomat",
      status: "alive" as const,
      shielded: false,
      avatarUrl: `/avatars/personas/${["strategic", "social", "loyalist", "deceptive", "wildcard"][index % 5]}.png`,
    }));
    const scenarioFrames: GameWatchReplayFrame[] = scenario.decisions.map(event => ({
      schemaVersion: 3, gameId: "g", slug: scenarioId, sequence: event.sequence, eventType: event.type,
      timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT",
      players: scenarioPlayers, viewerDecisionEvent: event,
      counts: {totalPlayers: scenarioPlayers.length, alivePlayers: scenarioPlayers.length, eliminatedPlayers: 0, unknownPlayers: 0},
    }));
    const resolution = scenario.decisions.find(event => event.type === "format.resolved")!;
    const tiebreakerId = resolution.type === "format.resolved" ? resolution.payload.tiebreakerId : null;
    const summaryText = resolution.type === "format.resolved"
      ? `${scenarioPlayers.find(p => p.id === resolution.payload.eliminatedId)?.name ?? "Nominee"} receives the deciding exit votes and leaves the game.`
      : "";
    const messages: TranscriptEntry[] = scenarioId === "two_names_declined" ? [{
      id: 950, entrySequence: 950, round: resolution.round, phase: resolution.phase ?? "FORMAT_RESOLVE", gameId: "g", scope: "system", dialogueKind: "house_summary",
      fromPlayerId: null, fromPlayerName: null, toPlayerIds: null, text: summaryText,
      timestamp: Date.parse(resolution.timestamp) + 1000, firstDurableEventSequence: resolution.sequence,
      houseResult: {eventSequence: resolution.sequence, authoringRevision: "results-mc-v1"},
    }] : [];
    const thoughts = tiebreakerId ? [{
      eventSequence: resolution.sequence,
      actorId: tiebreakerId,
      thinking: "Both nominees built strong cases, but removing the sharper strategic threat protects my path to the finale.",
      defaultThinking: true,
    }] : [];
    const source: Extract<ReplaySource, {kind: "influence"}> = {
      kind: "influence",
      projectionVersion: 9,
      game: {id: "g", slug: scenarioId, status: "completed", gameKernel: "format", players: scenarioPlayers},
      messages,
      frames: scenarioFrames,
      thoughts: {},
      visual: {
        enabled: false,
        status: null,
        portraits: Object.fromEntries(scenarioPlayers.map(player => [player.id, player.avatarUrl!])),
        ...(withFullBody ? {fullBodies: Object.fromEntries(scenarioPlayers.map((player, index) => [player.id, fullBodyPool[index % fullBodyPool.length]!]))} : {}),
        scenes: [],
      },
    };
    return {source, thoughts, resolution};
  };

  // 1. Two Names resolution: format_aggregate -> standalone format_elimination + override declined + grounded House summary.
  const declined = makeSource("two_names_declined", true);
  const declinedStandaloneSource = {...declined.source, messages: []};
  const declinedStandaloneCues = buildExportCues(declinedStandaloneSource);
  const aggCue = declinedStandaloneCues.find(c => c.picture.kind === "influence" && c.picture.cue.kind === "format_aggregate")!;
  const elimCue = declinedStandaloneCues.find(c => c.picture.kind === "influence" && c.picture.cue.kind === "format_elimination")!;
  const overrideDeclinedCue = declinedStandaloneCues.find(c => c.picture.kind === "influence" && c.picture.cue.kind === "two_names_override_declined")!;
  if (!aggCue || !elimCue || !overrideDeclinedCue) throw new Error("Missing Two Names resolution cues");
  cases.push({
    name: "two-names-resolution-sequence",
    cue: aggCue,
    reference: aggCue,
    sequence: [aggCue, elimCue],
    references: [aggCue, elimCue],
  });
  cases.push({
    name: "two-names-override-declined",
    cue: overrideDeclinedCue,
    reference: overrideDeclinedCue,
  });
  const declinedGroundedCues = buildExportCues(declined.source);
  const groundedElimCue = declinedGroundedCues.find(c => c.picture.kind === "influence" && c.picture.beat?.kind === "house-result")!;
  if (!groundedElimCue) throw new Error("Missing Two Names grounded House result cue");
  cases.push({
    name: "two-names-elimination-grounded",
    cue: groundedElimCue,
    reference: groundedElimCue,
  });

  // 2. Empowered tiebreak with thinking (full-body sequence, isolated thought, and portrait-only fallback).
  for (const [suffix, withFullBody] of [["fullbody", true], ["portrait", false]] as const) {
    const tie = makeSource("two_names_used_tie", withFullBody);
    const catalog = assembleProductionCatalog({
      gameId: "g", gameKind: "influence", audience: "public",
      sources: buildInfluenceProductionSources({gameId: "g", gameKernel: "format", transcripts: tie.source.messages, frames: tie.source.frames, thoughts: tie.thoughts, keepRepeatedWalkthroughs: false}),
    });
    const bound = await bindInfluenceProductionPresentation({source: tie.source, catalog, thoughts: tie.thoughts});
    const tieThinkMoment = bound.find(moment => moment.segments[0]?.picture.kind === "thinking")!;
    const tieMoment = bound.find(moment => moment.segments[0]?.picture.kind === "influence" && moment.segments[0].picture.cue.kind === "format_tiebreak")!;
    const decidingMoment = bound.find(moment => moment.segments[0]?.picture.kind === "influence" && moment.segments[0].picture.cue.kind === "format_deciding_vote")!;
    if (!tieThinkMoment || !tieMoment || !decidingMoment) throw new Error(`Missing tiebreak moments for ${suffix}`);
    const profile = parseTimingProfile({ending: {holdMs: 0}});
    const seqCompiled = compilePresentation({
      source: bound,
      selectedIds: [tieThinkMoment.id, tieMoment.id, decidingMoment.id],
      profile,
      fps: 30,
      assets: {},
      music: false,
    });
    const baseCues = buildExportCues(tie.source);
    const tieRef = baseCues.find(c => c.picture.kind === "influence" && c.picture.cue.kind === "format_tiebreak")!;
    const decidingRef = baseCues.find(c => c.picture.kind === "influence" && c.picture.cue.kind === "format_deciding_vote")!;
    if (withFullBody) {
      cases.push({
        name: "tiebreak-thinking-sequence",
        cue: seqCompiled.cues[0]!,
        reference: tieRef,
        sequence: seqCompiled.cues,
        references: [tieRef, tieRef, decidingRef],
      });
    }
    const isolatedThought = compilePresentation({
      source: bound,
      selectedIds: [tieThinkMoment.id],
      profile,
      fps: 30,
      assets: {},
      music: false,
    }).cues[0]!;
    cases.push({
      name: `tiebreak-thinking-${suffix}`,
      cue: isolatedThought,
      reference: tieRef,
    });
  }

  // 3. Full-body exit announcement -> Farewell thinking -> Farewell speech -> grayed-out post-farewell House results.
  {
    const exitScenario = createFormatKernelViewerScenario("majority_elimination_clear");
    const exitPlayers: GamePlayer[] = exitScenario.roster.map((player, index) => ({
      ...player,
      persona: "diplomat",
      status: "alive" as const,
      shielded: false,
      avatarUrl: `/avatars/personas/${["strategic", "social", "loyalist", "deceptive", "wildcard"][index % 5]}.png`,
    }));
    const resolution = exitScenario.decisions.find(event => event.type === "format.resolved")!;
    if (resolution.type !== "format.resolved") throw new Error("Missing majority_elimination resolution");
    const eliminatedId = resolution.payload.eliminatedId;
    const eliminatedPlayer = exitPlayers.find(p => p.id === eliminatedId)!;
    const exitFrames: GameWatchReplayFrame[] = exitScenario.decisions.map(event => ({
      schemaVersion: 3, gameId: "g", slug: "elimination-exit", sequence: event.sequence, eventType: event.type,
      timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT",
      players: exitPlayers, viewerDecisionEvent: event,
      counts: {totalPlayers: exitPlayers.length, alivePlayers: exitPlayers.length, eliminatedPlayers: 0, unknownPlayers: 0},
    }));
    const farewellMessage: TranscriptEntry = {
      id: 960, entrySequence: 960, round: resolution.round, phase: resolution.phase ?? "FORMAT_RESOLVE", gameId: "g", scope: "public",
      fromPlayerId: eliminatedId, speakerPlayerId: eliminatedId, fromPlayerName: eliminatedPlayer.name, toPlayerIds: null,
      text: "You made a bold move tonight, and I respect the play — watch your backs from here.",
      thinking: "Keep my composure and leave a seed of doubt about who drove this vote.",
      timestamp: Date.parse(resolution.timestamp) + 1000,
      firstDurableEventSequence: resolution.sequence + 1,
      presentationPurpose: "farewell",
    };
    const postFarewellSummary: TranscriptEntry = {
      id: 961, entrySequence: 961, round: resolution.round, phase: resolution.phase ?? "FORMAT_RESOLVE", gameId: "g", scope: "system",
      dialogueKind: "house_summary", fromPlayerId: null, fromPlayerName: null, toPlayerIds: null,
      text: `${eliminatedPlayer.name} takes the highest vote count and exits the House, reshaping every alliance left standing.`,
      timestamp: Date.parse(resolution.timestamp) + 2000,
      firstDurableEventSequence: resolution.sequence + 2,
      houseResult: {eventSequence: resolution.sequence, authoringRevision: "results-mc-v1"},
    };
    const exitSource: Extract<ReplaySource, {kind: "influence"}> = {
      kind: "influence",
      projectionVersion: 9,
      game: {id: "g", slug: "elimination-exit", status: "completed", gameKernel: "format", players: exitPlayers},
      messages: [farewellMessage, postFarewellSummary],
      frames: exitFrames,
      thoughts: {},
      visual: {
        enabled: false,
        status: null,
        portraits: Object.fromEntries(exitPlayers.map(player => [player.id, player.avatarUrl!])),
        fullBodies: Object.fromEntries(exitPlayers.map((player, index) => [player.id, fullBodyPool[index % fullBodyPool.length]!])),
        scenes: [],
      },
    };
    const exitCatalog = assembleProductionCatalog({
      gameId: "g", gameKind: "influence", audience: "public",
      sources: buildInfluenceProductionSources({gameId: "g", gameKernel: "format", transcripts: exitSource.messages, frames: exitSource.frames, keepRepeatedWalkthroughs: false}),
    });
    const exitBound = await bindInfluenceProductionPresentation({source: exitSource, catalog: exitCatalog, thoughts: []});
    const elimMoment = exitBound.find(m => m.segments[0]?.picture.kind === "influence" && m.segments[0].picture.cue.kind === "format_elimination")!;
    const farewellThinkMoment = exitBound.find(m => m.segments[0]?.picture.kind === "thinking" && m.segments[0].picture.actor.id === eliminatedId)!;
    const farewellSpeechMoment = exitBound.find(m => m.segments[0]?.speech?.text === farewellMessage.text)!;
    const postHouseMoment = exitBound.find(m => m.segments[0]?.speech?.text === postFarewellSummary.text)!;
    if (!elimMoment || !farewellThinkMoment || !farewellSpeechMoment || !postHouseMoment) {
      throw new Error("Missing exit announcement / farewell / post-farewell moments");
    }
    const exitProfile = parseTimingProfile({ending: {holdMs: 0}});
    const fullExitSeq = compilePresentation({
      source: exitBound,
      selectedIds: [elimMoment.id, farewellThinkMoment.id, farewellSpeechMoment.id, postHouseMoment.id],
      profile: exitProfile,
      fps: 30,
      assets: {},
      music: false,
    });
    const exitBase = buildExportCues(exitSource);
    const elimRef = exitBase.find(c => c.picture.kind === "influence" && c.picture.cue.kind === "format_elimination")!;
    const farewellRef = exitBase.find(c => c.speech?.text === farewellMessage.text)!;
    const postHouseRef = exitBase.find(c => c.speech?.text === postFarewellSummary.text)!;
    cases.push({
      name: "elimination-exit-sequence",
      cue: fullExitSeq.cues[0]!,
      reference: elimRef,
      sequence: fullExitSeq.cues,
      references: [elimRef, farewellRef, farewellRef, postHouseRef],
    });
    const directNoThinkSeq = compilePresentation({
      source: exitBound,
      selectedIds: [elimMoment.id, farewellSpeechMoment.id, postHouseMoment.id],
      profile: exitProfile,
      fps: 30,
      assets: {},
      music: false,
    });
    cases.push({
      name: "elimination-exit-no-thinking",
      cue: directNoThinkSeq.cues[0]!,
      reference: elimRef,
      sequence: directNoThinkSeq.cues,
      references: [elimRef, farewellRef, postHouseRef],
    });
    const isolatedPost = compilePresentation({
      source: exitBound,
      selectedIds: [postHouseMoment.id],
      profile: exitProfile,
      fps: 30,
      assets: {},
      music: false,
    }).cues[0]!;
    cases.push({
      name: "elimination-exit-post-isolated",
      cue: isolatedPost,
      reference: postHouseRef,
    });
  }
}
if (process.env.FORMAT_WALKTHROUGH_PARITY === "1") {
  for (const [name,id] of [
    ["even-votes","even_votes_clear"],["two-names","two_names_used_tie"],["save-or-exit","save_or_eliminate_clear"],
    ["short-list","vote_bomb_clear"],["highest-count","majority_elimination_clear"],["restricted-history","restricted_history_clear"],
  ] as const) {
    const {source} = formatWalkthroughFixture(id, name === "even-votes" ? "resolved" : undefined);
    const cues = buildExportCues(source);
    const lesson = cues.find(cue => cue.picture.kind === "influence" && cue.picture.cue.kind === "format_selected" && cue.picture.cue.stage === "rules_reveal");
    if (!lesson) throw new Error(`Missing walkthrough for ${id}`);
    cases.push({name:`format-rules-${name}`,reference:lesson,cue:lesson});
    if (name === "even-votes") {
      const repeat = cues.find(cue => cue.picture.kind === "influence" && cue.picture.cue.kind === "format_selected" && cue.picture.cue.repeatPick);
      if (!repeat) throw new Error("Missing repeat format announcement");
      cases.push({name:"format-rules-repeat",reference:repeat,cue:repeat,reducedMotion:true});
    }
  }
}
const socialScenario = createFormatKernelViewerScenario("majority_elimination_clear");
const socialFrames:GameWatchReplayFrame[] = socialScenario.decisions.map(event => ({schemaVersion:3,gameId:"g",slug:"g",sequence:event.sequence,eventType:event.type,timestamp:Date.parse(event.timestamp),round:event.round,phase:event.phase ?? "INIT",players,viewerDecisionEvent:event,
  counts:{totalPlayers:players.length,alivePlayers:players.length,eliminatedPlayers:0,unknownPlayers:0}}));
const social:TranscriptEntry = {id:101,entrySequence:101,firstDurableEventSequence:61,gameId:"g",round:2,phase:"FORMAT_MINGLE",scope:"mingle",fromPlayerId:"atlas",speakerPlayerId:"atlas",fromPlayerName:"Atlas",toPlayerIds:["lyra"],text:"We should decide where the votes go before we split up.",thinking:"I need to hear what they really intend.",timestamp:101};
const huddle:TranscriptEntry = {...social,id:102,entrySequence:102,scope:"huddle",dialogueKind:"huddle_speech",allianceSession:{sessionId:"s",allianceId:"a",allianceName:"The Night Shift",memberIds:["atlas","lyra"]},text:"We can hold our votes together.",timestamp:102};
const socialCues = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players},messages:[social,huddle],frames:socialFrames,thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],
  fullBodies:Object.fromEntries(players.map(player=>[player.id,"/avatars/personas/full-body-v1/strategic.webp"]))}});
for (const [name,message] of [["format-mingle",social],["format-huddle",huddle]] as const) {
  const cue = socialCues.find(item => item.speech?.text === message.text);
  if (!cue || cue.activeFormatId !== "majority_elimination") throw new Error(`Missing ${name} format context`);
  cases.push({name,reference:cue,cue});
  cases.push({name:`${name}-thought`,reference:cue,cue:thinkingSegment(cue,`${name}-thought`,message.thinking!,"atlas")});
}
const reply:TranscriptEntry = {...huddle,id:103,entrySequence:103,fromPlayerId:"lyra",speakerPlayerId:"lyra",
  fromPlayerName:"Lyra",toPlayerIds:["atlas"],text:"I’ll check with the others before we commit.",thinking:undefined,timestamp:103};
const publishedHuddleCues = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players},
  messages:[social,huddle,reply],frames:socialFrames,thoughts:{},visual:{enabled:true,status:null,portraits:{},
    bindings:{102:"published-huddle",103:"published-huddle"},scenes:[{id:"published-huddle",roomId:"mingle-5",version:1,afterDialogueSequence:101,huddleOnly:true,
      imageUrl:"/visual/influence/rooms-v1/mingle-5.jpg",participantIds:["atlas","lyra"],anchors:[
        {playerId:"atlas",label:1,confidence:"clear",head:{x:.28,y:.26,width:.12,height:.2}},
        {playerId:"lyra",label:2,confidence:"clear",head:{x:.60,y:.28,width:.12,height:.2}},
      ]}]}});
const publishedSpeech = publishedHuddleCues.find(cue => cue.speech?.text === huddle.text);
const publishedReply = publishedHuddleCues.find(cue => cue.speech?.text === reply.text);
if (!publishedSpeech || publishedSpeech.picture.kind !== "influence" || publishedSpeech.picture.beat?.kind !== "scene"
  || !publishedReply || publishedReply.picture.kind !== "influence" || publishedReply.picture.beat?.kind !== "scene"
  || publishedSpeech.picture.beat.sceneId !== "published-huddle" || publishedReply.picture.beat.sceneId !== "published-huddle") {
  throw new Error("Published huddle did not bind without standalone full-body art");
}
cases.push({name:"format-huddle-published",reference:publishedSpeech,cue:publishedSpeech,sequence:[publishedSpeech,publishedReply],references:[publishedSpeech,publishedReply]});
cases.push({name:"format-huddle-published-speech",reference:publishedSpeech,cue:publishedSpeech,reducedMotion:true});
const publishedThought = thinkingSegment(publishedSpeech,"format-huddle-published-thought",huddle.thinking!,"atlas");
cases.push({name:"format-huddle-published-thought",reference:publishedSpeech,cue:publishedThought});
const publishedPair = compilePresentation({source:[{id:"thought",segments:[publishedThought]},{id:"speech",segments:[publishedSpeech]}],
  selectedIds:["thought","speech"],profile:parseTimingProfile({establishingHoldMs:0,ending:{holdMs:0}}),fps:30,assets:{},music:false}).cues;
cases.push({name:"format-huddle-published-paired",reference:publishedSpeech,cue:publishedPair[0]!,
  sequence:publishedPair,references:[publishedSpeech,publishedSpeech]});
const largePlayers = [...players.map((player,index)=>index === 0 ? {...player,name:"Alexandria Very Long Contestant Name"} : player),...Array.from({length:8},(_,index)=>({...players[0]!,id:`extra-${index}`,name:`Long Contestant Name ${index + 1}`}))];
const winnerPlayers = largePlayers.slice(0,12).map((player,index)=>index === 1 ? {...player,name:"Bartholomew Another Long Contestant Name"} : player);
const winnerEvent = {type:"jury.winner_determined" as const, sequence:100, timestamp:"2026-01-01T00:00:00Z", round:5, phase:Phase.JURY_VOTE,
  payload:{winnerId:winnerPlayers[0]!.id,votes:{[winnerPlayers[2]!.id]:winnerPlayers[0]!.id,[winnerPlayers[3]!.id]:winnerPlayers[1]!.id}}};
const winnerFrame:GameWatchReplayFrame = {...frames[0]!,sequence:100,eventType:winnerEvent.type,phase:"JURY_VOTE",players:winnerPlayers,viewerDecisionEvent:winnerEvent,
  counts:{totalPlayers:winnerPlayers.length,alivePlayers:winnerPlayers.length,eliminatedPlayers:0,unknownPlayers:0}};
const winnerExits:GameWatchReplayFrame[] = winnerPlayers.slice(2).map((player,index)=>{
  const event = {type:"player.eliminated" as const,sequence:index+1,timestamp:"2026-01-01T00:00:00Z",round:index+1,phase:Phase.VOTE,payload:{playerId:player.id,playerName:player.name}};
  return {...winnerFrame,sequence:event.sequence,eventType:event.type,round:event.round,phase:Phase.VOTE,viewerDecisionEvent:event};
});
const winnerSequence = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:winnerPlayers},messages:[],frames:[...winnerExits,winnerFrame],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies:{[winnerPlayers[0]!.id]:"/avatars/personas/full-body-v1/strategic.webp"}}});
const winnerCue = winnerSequence.find(cue=>cue.picture.kind === "influence" && cue.picture.beat?.kind === "winner");
if (!winnerCue) throw new Error("Missing Influence winner fixture");
cases.push({name:"influence-winner",reference:winnerCue,cue:winnerCue});
function winnerBeat(cue: ExportCue) {
  const beat = cue.picture.kind === "influence" ? cue.picture.beat : null;
  const result = beat?.kind === "house-result" ? beat.result : beat;
  return result?.kind === "winner" ? result : null;
}
if (process.env.WINNER_PLACEMENT_PARITY === "1") {
  const cast = [
    ["Mira", "strategic"], ["Vera", "diplomat"], ["Alexandria Bellweather", "loyalist"],
    ["Rex", "contrarian"], ["Nico Patchwell", "honest"], ["Hot Mess Helen", "provocateur"],
    ["Arden", "wildcard"], ["Marnie", "observer"], ["David Bellweather Montgomery", "aggressive"], ["Nova", "social"],
  ] as const;
  const roster = winnerPlayers.slice(0,cast.length).map((player,index)=>{
    const [name, avatar] = cast[index]!;
    return {...player, name, avatarUrl:`/avatars/personas/${avatar}.png`};
  });
  const verdict = {...winnerEvent,payload:{...winnerEvent.payload,
    votes:Object.fromEntries(roster.slice(3).map((juror,index)=>[juror.id,roster[index<5 ? 0 : 1]!.id]))}};
  const recap: TranscriptEntry = {id:101,entrySequence:1,gameId:"g",round:winnerEvent.round,phase:Phase.JURY_VOTE,
    scope:"system",dialogueKind:"house_summary",fromPlayerId:null,fromPlayerName:null,toPlayerIds:null,
    firstDurableEventSequence:101,timestamp:winnerFrame.timestamp+1,houseResult:{eventSequence:100,authoringRevision:"results-mc-v1"},
    text:"Mira wins the jury vote, five to two over Vera. The jury rewarded Mira for sticking to her plan and owning the votes that got her here."};
  const retrospective: TranscriptEntry = {id:102,entrySequence:2,gameId:"g",round:recap.round,phase:Phase.RETROSPECTIVE,
    scope:"public",dialogueKind:"public_speech",fromPlayerId:roster[0]!.id,fromPlayerName:roster[0]!.name,toPlayerIds:null,
    firstDurableEventSequence:102,retrospectiveSource:{eventSequence:102,ordinal:0},timestamp:recap.timestamp+1,
    text:"I learned when to listen."};
  const source: Extract<ReplaySource,{kind:"influence"}> = {
    kind:"influence",projectionVersion:10,game:{id:"g",slug:"winner-recap",status:"completed",gameKernel:"classic",players:roster},
    frames:[...winnerExits.slice(0,roster.length-2),{...winnerFrame,viewerDecisionEvent:verdict},
      {...winnerFrame,sequence:102,phase:Phase.RETROSPECTIVE,eventType:"retrospective.statement_recorded",timestamp:retrospective.timestamp,viewerDecisionEvent:undefined},
    ].map(frame=>({...frame,players:roster})),messages:[recap,retrospective],thoughts:{},
    visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies:{[roster[0]!.id]:"/avatars/personas/full-body-v1/strategic.webp"}},
  };
  const catalog = assembleProductionCatalog({gameId:"g",gameKind:"influence",audience:"public",
    sources:buildInfluenceProductionSources({gameId:"g",gameKernel:"classic",transcripts:source.messages,frames:source.frames})});
  const sourceCues = buildExportCues(source);
  const reference = sourceCues.find(cue=>cue.speech?.messageId === String(recap.id));
  const bound = await bindInfluenceProductionPresentation({source,catalog,thoughts:[]});
  const [ballot, result, summary, next] = bound.slice(-4);
  if (!reference || !ballot || !result || !summary || !next) throw new Error("Missing narrated jury result fixture");
  const profile = parseTimingProfile({ending:{holdMs:0}});
  const selectedIds = [ballot.id,result.id,summary.id,next.id];
  const joined = compilePresentation({source:bound,selectedIds,profile,fps:30,assets:{},music:false});
  if (joined.joinedResults?.[result.id] !== summary.id || joined.cues.length !== 3 || joined.cues[2]?.speech?.text !== retrospective.text)
    throw new Error("The jury result and its recap did not join");
  const cue = joined.cues[1]!;
  cases.push({name:"influence-winner-recap",reference,cue,sequence:joined.cues,references:[ballot.segments[0]!,reference,next.segments[0]!]});
  cases.push({name:"influence-winner-recap-recorded",reference,cue:{...cue,timing:{...cue.timing,
    recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}},reducedMotion:true});
  await writeFile(join(output,"winner-recap-source.json"),JSON.stringify({source,catalog,selectedIds,joinedResults:joined.joinedResults},null,2));
}
const largeFrames = socialFrames.slice(0,2).map(frame => ({...frame,players:largePlayers,counts:{...frame.counts,totalPlayers:largePlayers.length,alivePlayers:largePlayers.length}}));
const huddleMembers = largePlayers.slice(0,-1);
const largeHuddle:TranscriptEntry = {...huddle,id:103,entrySequence:103,toPlayerIds:huddleMembers.slice(1).map(player=>player.id),
  text:"We can hold our votes together, but only if everyone understands who is actually at risk. I want to hear the people who have not spoken yet before we settle on a name. If the plan changes, tell the whole group rather than leaving one person to discover it when the votes are revealed.",
  thinking:"I promised to listen before choosing a target. This room contains several competing commitments, and I need to remember who supports each option. The safest move may be to ask for a clear explanation before accepting a plan that leaves someone else exposed.",
  allianceSession:{sessionId:"large",allianceId:"large",allianceName:"The Exceptionally Long Night Shift Alliance",memberIds:huddleMembers.map(player=>player.id)}};
const largeCues = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players:largePlayers},messages:[largeHuddle],frames:largeFrames,thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[]}});
if (process.env.COMPOSED_ROOM_PARITY === "1") {
  if (process.env.COMPOSED_HISTORICAL_SOURCE) {
    const {proofTranscriptIds,...saved}=JSON.parse(await readFile(process.env.COMPOSED_HISTORICAL_SOURCE,"utf8")) as Omit<Extract<ReplaySource,{kind:"influence"}>,"kind"|"thoughts"> & {proofTranscriptIds:number[]};
    const source:Extract<ReplaySource,{kind:"influence"}>={kind:"influence",...saved,thoughts:{}};
    const references=buildExportCues(source);
    const selected=proofTranscriptIds.map(id=>references.find(cue=>cue.speech?.messageId===String(id)));
    if(selected.length!==2 || selected.some(cue=>!cue))throw new Error("Historical source is missing the selected introduction or Lobby moment");
    const [introduction,lobby]=selected as [ExportCue,ExportCue];
    const selectedPayload=JSON.stringify(selected);
    for(const message of source.messages)if(!proofTranscriptIds.includes(message.id) && message.text && selectedPayload.includes(message.text))throw new Error(`An omitted historical message entered the selected cut: ${message.id}`);
    cases.push({name:"composed-historical-lobby",reference:lobby,cue:lobby});
    cases.push({name:"composed-historical-phase-cut",reference:introduction,cue:introduction,sequence:[introduction,lobby],references:[introduction,lobby]});
    const thought=source.messages.find(message=>message.id===proofTranscriptIds[1])?.thinking;
    if(thought && lobby.speech?.speakerId)cases.push({name:"composed-historical-thought",reference:lobby,cue:thinkingSegment(lobby,"composed-historical-thought",thought,lobby.speech.speakerId)});
  }
  if (process.env.COMPOSED_ROOM_REAL_ART) {
    const visual = JSON.parse(await readFile(process.env.COMPOSED_ROOM_REAL_ART,"utf8")) as {fullBodyHeads:Record<string,{x:number;y:number;width:number;height:number}>};
    const names = ["Marek Venn","Dantae","Demeter McCoy","Damien Mercer","Velvet Marlowe","Milo Ledger","Brittany Mallory","Vivienne Ashcombe","Quim Almasry","Mireille","Claudia","Violetta Ashcombe"];
    const ids = Object.keys(visual.fullBodyHeads);
    if (ids.length !== 12) throw new Error("Real cast proof needs twelve frozen head rectangles");
    const roster = ids.map((id,index)=>({...players[0]!,id,name:names[index]!}));
    const message:TranscriptEntry={id:119,entrySequence:119,gameId:"g",round:1,phase:"LOBBY",scope:"public",speakerPlayerId:ids[4]!,fromPlayerId:ids[4]!,fromPlayerName:names[4]!,toPlayerIds:[],text:"Someone who can say ‘I picked it’ when the room goes quiet, not ‘we all wanted it.’ Would you want the pick, Dantae?",timestamp:1};
    const cue=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:roster},messages:[message],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies:Object.fromEntries(ids.map(id=>[id,`/room-proof/${id}.png`])),fullBodyHeads:visual.fullBodyHeads}}).find(item=>item.speech?.text===message.text);
    if (!cue) throw new Error("Missing real twelve-player Lobby cue");
    cases.push({name:"composed-real-lobby",reference:cue,cue});
    const thought = thinkingSegment(cue,"composed-real-lobby-thought","I want to hear who is willing to own the choice.",ids[4]!);
    cases.push({name:"composed-real-lobby-thought",reference:cue,cue:thought});
    cases.push({name:"composed-real-lobby-thought-recorded",reference:cue,cue:{...thought,timing:{...thought.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}}});
    cases.push({name:"composed-real-lobby-recorded",reference:cue,cue:{...cue,timing:{...cue.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}},reducedMotion:true});
    const roomIds=[ids[0]!,ids[1]!,ids[2]!,ids[4]!,ids[6]!,ids[7]!,ids[8]!,ids[10]!,ids[11]!];
    const mingle:TranscriptEntry={...social,roomId:1,fromPlayerId:ids[4]!,speakerPlayerId:ids[4]!,fromPlayerName:names[4]!,toPlayerIds:roomIds.filter(id=>id!==ids[4]),
      text:"Dantae, if we get a huddle, would you be up for settling on one ballot name together?"};
    const mingleCue=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:roster},messages:[mingle],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies:Object.fromEntries(ids.map(id=>[id,`/room-proof/${id}.png`])),fullBodyHeads:visual.fullBodyHeads}}).find(item=>item.speech?.text===mingle.text);
    if (!mingleCue) throw new Error("Missing real nine-player Mingle cue");
    cases.push({name:"composed-real-mingle",reference:mingleCue,cue:mingleCue});
  }
  const bodies = Object.fromEntries(largePlayers.map(player => [player.id,"/avatars/personas/full-body-v1/strategic.webp"]));
  const cue = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players:largePlayers},messages:[largeHuddle],frames:largeFrames,thoughts:{},
    visual:{enabled:false,status:null,portraits:{},fullBodies:bodies,scenes:[]}}).find(cue => cue.speech?.text === largeHuddle.text)!;
  cases.push({name:"composed-large",reference:cue,cue});
  cases.push({name:"composed-large-reduced",reference:cue,cue,reducedMotion:true});
  cases.push({name:"composed-thought",reference:cue,cue:thinkingSegment(cue,"composed-thought",largeHuddle.thinking!,"atlas")});
  const lobby:TranscriptEntry={id:110,entrySequence:110,gameId:"g",round:1,phase:"LOBBY",scope:"public",speakerPlayerId:largePlayers[0]!.id,fromPlayerId:largePlayers[0]!.id,fromPlayerName:largePlayers[0]!.name,toPlayerIds:[],text:"Yes.",thinking:"Listen.",timestamp:1};
  const historicalLobbyPlayers=largePlayers.map((player,index)=>({...player,status:index<2 ? "alive" as const : "eliminated" as const}));
  const lobbyCue=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:historicalLobbyPlayers},messages:[lobby],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},fullBodies:bodies,scenes:[]}}).find(cue=>cue.speech?.text===lobby.text)!;
  cases.push({name:"composed-lobby-short",reference:lobbyCue,cue:lobbyCue});
  cases.push({name:"composed-lobby-short-thought",reference:lobbyCue,cue:thinkingSegment(lobbyCue,"composed-lobby-short-thought",lobby.thinking!,largePlayers[0]!.id)});
  const fallbackPlayers=historicalLobbyPlayers.map((player,index)=>({...player,name:`P${index}`}));
  const fallbackMessage={...lobby,fromPlayerName:"P0",text:"I want to hear what everyone thinks before we make a decision.",thinking:"I want to answer with a small, genuine detail that builds our shared connection. A sensory memory feels warmer than turning the moment toward strategy."};
  const fallbackCue=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:fallbackPlayers},messages:[fallbackMessage],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[]}}).find(cue=>cue.speech?.text===fallbackMessage.text)!;
  cases.push({name:"composed-lobby-fallback",reference:fallbackCue,cue:fallbackCue});
  cases.push({name:"composed-lobby-fallback-thought",reference:fallbackCue,cue:thinkingSegment(fallbackCue,"composed-lobby-fallback-thought",fallbackMessage.thinking,largePlayers[0]!.id)});
  const eightPlayers = largePlayers.slice(0,8);
  const eightHuddle:TranscriptEntry = {...largeHuddle,toPlayerIds:eightPlayers.slice(1).map(player=>player.id),
    allianceSession:{...largeHuddle.allianceSession!,memberIds:eightPlayers.map(player=>player.id)}};
  const personas = ["strategic","social","diplomat","observer","deceptive","honest","broker","wildcard"];
  const nextHuddle:TranscriptEntry = {...eightHuddle,id:104,entrySequence:104,fromPlayerId:eightPlayers[1]!.id,speakerPlayerId:eightPlayers[1]!.id,
    fromPlayerName:eightPlayers[1]!.name,toPlayerIds:eightPlayers.filter(player=>player.id!==eightPlayers[1]!.id).map(player=>player.id),text:"I want to hear the plan before we commit."};
  const eightSequence = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players:eightPlayers},messages:[eightHuddle,nextHuddle],
    frames:largeFrames.map(frame=>({...frame,players:eightPlayers,counts:{...frame.counts,totalPlayers:8,alivePlayers:8}})),thoughts:{},
    visual:{enabled:false,status:null,portraits:{},fullBodies:Object.fromEntries(eightPlayers.map((player,index)=>[player.id,`/avatars/personas/full-body-v1/${personas[index]}.webp`])),scenes:[]}})
    .filter(cue=>cue.picture.kind === "influence" && cue.picture.beat?.kind === "portrait-room");
  const eight = eightSequence[0]!;
  if(eightSequence.length !== 2) throw new Error("Missing consecutive room camera fixture");
  cases.push({name:"composed-eight",reference:eight,cue:eight});
  cases.push({name:"composed-eight-reduced",reference:eight,cue:eight,reducedMotion:true});
  cases.push({name:"composed-eight-thought",reference:eight,cue:thinkingSegment(eight,"composed-eight-thought",eightHuddle.thinking!,"atlas")});
  cases.push({name:"composed-camera-sequence",reference:eight,cue:eight,sequence:eightSequence,references:eightSequence});
  cases.push({name:"composed-camera-reduced",reference:eight,cue:eight,sequence:eightSequence,references:eightSequence,reducedMotion:true});
  cases.push({name:"composed-camera-isolated",reference:eightSequence[1]!,cue:eightSequence[1]!});
  cases.push({name:"composed-camera-isolated-thought",reference:eightSequence[1]!,cue:thinkingSegment(eightSequence[1]!,"composed-camera-isolated-thought","I need to hear their reasons.",eightPlayers[1]!.id)});
  const roomMessages:TranscriptEntry[]=[0,1].map((room,index)=>({...social,id:130+index,entrySequence:130+index,roomId:room+1,
    fromPlayerId:eightPlayers[index*4]!.id,speakerPlayerId:eightPlayers[index*4]!.id,fromPlayerName:eightPlayers[index*4]!.name,
    toPlayerIds:eightPlayers.slice(index*4+1,index*4+4).map(player=>player.id),text:index ? "The second room has a different group." : "Let's hear from this room."}));
  const roomSequence=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:eightPlayers},messages:roomMessages,frames:[],thoughts:{},
    visual:{enabled:false,status:null,portraits:{},fullBodies:Object.fromEntries(eightPlayers.map((player,index)=>[player.id,`/avatars/personas/full-body-v1/${personas[index]}.webp`])),scenes:[]}})
    .filter(cue=>roomMessages.some(message=>message.text===cue.speech?.text));
  if(roomSequence.length!==2)throw new Error("Missing the two-room Mingle handoff");
  cases.push({name:"composed-room-handoff",reference:roomSequence[0]!,cue:roomSequence[0]!,sequence:roomSequence,references:roomSequence});
  const openingMessages:TranscriptEntry[]=[{...lobby,id:140,entrySequence:140,phase:"INTRODUCTION",fromPlayerName:eightPlayers[0]!.name,fromPlayerId:eightPlayers[0]!.id,speakerPlayerId:eightPlayers[0]!.id,text:"Hello, everyone."},
    {...lobby,id:141,entrySequence:141,fromPlayerName:eightPlayers[1]!.name,fromPlayerId:eightPlayers[1]!.id,speakerPlayerId:eightPlayers[1]!.id,text:"Welcome to the Lobby."}];
  const phaseSequence=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:eightPlayers},messages:openingMessages,frames:[],thoughts:{},
    visual:{enabled:false,status:null,portraits:{},fullBodies:Object.fromEntries(eightPlayers.map((player,index)=>[player.id,`/avatars/personas/full-body-v1/${personas[index]}.webp`])),scenes:[]}})
    .filter(cue=>openingMessages.some(message=>message.text===cue.speech?.text));
  if(phaseSequence.length!==2)throw new Error("Missing the introduction-to-Lobby handoff");
  cases.push({name:"composed-phase-handoff",reference:phaseSequence[0]!,cue:phaseSequence[0]!,sequence:phaseSequence,references:phaseSequence});
  const introMessages:TranscriptEntry[]=[
    {...lobby,id:142,entrySequence:142,phase:"INTRODUCTION",fromPlayerName:eightPlayers[0]!.name,fromPlayerId:eightPlayers[0]!.id,speakerPlayerId:eightPlayers[0]!.id,text:"I read the room before I make a promise, and I never fold under pressure.",thinking:"I want to project calm authority from the first beat without making myself an obvious early target."},
    {...lobby,id:143,entrySequence:143,phase:"INTRODUCTION",fromPlayerName:eightPlayers[1]!.name,fromPlayerId:eightPlayers[1]!.id,speakerPlayerId:eightPlayers[1]!.id,text:"Watch who talks loudest on day one — they usually have the most to hide."},
  ];
  const introSequence=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players:eightPlayers},messages:introMessages,frames:[],thoughts:{},
    visual:{enabled:false,status:null,portraits:{},fullBodies:Object.fromEntries(eightPlayers.map((player,index)=>[player.id,`/avatars/personas/full-body-v1/${personas[index]}.webp`])),scenes:[]}})
    .filter(cue=>introMessages.some(message=>message.text===cue.speech?.text));
  if(introSequence.length!==2)throw new Error("Missing the two-speaker Introduction sequence");
  cases.push({name:"composed-intro-sequence",reference:introSequence[0]!,cue:introSequence[0]!,sequence:introSequence,references:introSequence});
  cases.push({name:"composed-intro-thought",reference:introSequence[0]!,cue:thinkingSegment(introSequence[0]!,"composed-intro-thought",introMessages[0]!.thinking!,eightPlayers[0]!.id)});
  const pair = socialCues.find(cue => cue.speech?.text === social.text)!;
  cases.push({name:"composed-pair-recorded",reference:pair,cue:{...pair,timing:{...pair.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}}});
}
const largeHuddleCue = largeCues.find(cue => cue.speech?.text === largeHuddle.text);
if (!largeHuddleCue || largeHuddleCue.activeFormatId !== "majority_elimination") throw new Error("Missing large huddle format context");
cases.push({name:"format-huddle-large",reference:largeHuddleCue,cue:largeHuddleCue});
cases.push({name:"format-huddle-large-reduced",reference:largeHuddleCue,cue:largeHuddleCue,reducedMotion:true});
const largeThoughtCue = thinkingSegment(largeHuddleCue,"format-huddle-large-thought",largeHuddle.thinking!,"atlas");
cases.push({name:"format-huddle-large-thought",reference:largeHuddleCue,cue:largeThoughtCue});
cases.push({name:"format-huddle-large-thought-recorded",reference:largeHuddleCue,cue:{...largeThoughtCue,timing:{...largeThoughtCue.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}}});
cases.push({name:"format-huddle-large-recorded",reference:largeHuddleCue,cue:{...largeHuddleCue,timing:{...largeHuddleCue.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}}});
const sixPageThought = Array.from({length:10},()=>largeHuddle.thinking!).join(" ");
const sixThoughtCue = thinkingSegment(largeHuddleCue,"format-huddle-six-thought",sixPageThought,"atlas");
cases.push({name:"format-huddle-six-thought",reference:largeHuddleCue,cue:sixThoughtCue});
const fiveMembers = largePlayers.slice(0,5);
const fiveHuddle:TranscriptEntry = {...largeHuddle,id:104,entrySequence:104,toPlayerIds:fiveMembers.slice(1).map(player=>player.id),
  allianceSession:{sessionId:"five",allianceId:"five",allianceName:"The Exceptionally Long Night Shift Alliance",memberIds:fiveMembers.map(player=>player.id)}};
const fiveCue = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"format",players:largePlayers},messages:[fiveHuddle],frames:largeFrames,thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[]}}).find(cue=>cue.speech?.text === fiveHuddle.text);
if (!fiveCue) throw new Error("Missing five-person huddle fixture");
cases.push({name:"format-huddle-five",reference:fiveCue,cue:fiveCue});
const pointers = influence.filter(cue=>cue.picture.kind === "influence" && cue.picture.beat?.kind === "safety-chain" && cue.picture.beat.cue.kind === "safety_bounce_pointer");
for (const index of [0,pointers.length-1]) {
  const reference=pointers[index]!;
  if(reference.picture.kind !== "influence" || reference.picture.beat?.kind !== "safety-chain" || reference.picture.beat.cue.kind !== "safety_bounce_pointer") throw new Error("Missing chain fixture");
  cases.push({name:`chain-${index}`,reference,cue:thinkingSegment(reference,`thought-${index}`,"I need to keep my commitment without giving the other pool control.",reference.picture.beat.cue.actorId)});
}
const events=await completedCurrentWerewolfFixture("render-parity",11);
const suites=[{events,prefix:"",kinds:["night","vote","result","ending"] as const},
  {events:await completedWerewolfResultsFixture("village","render-win"),prefix:"winner-",kinds:["vote","result","ending"] as const}];
for (const suite of suites) for (const audience of ["mystery","omniscient"] as const) {
  const projected=projectWerewolfProductionWatch(suite.events,audience);
  // Replace fixture-only media URLs with local, immutable test artwork.
  for(const moment of projected.moments) for(const player of moment.snapshot.players) {
    player.avatarUrl="/avatars/personas/strategic.png";
    player.fullBodyReferenceUrl="/avatars/personas/full-body-v1/strategic.webp";
  }
  const cues=buildExportCues({kind:"werewolf",windows:[{...projected,audience,status:"completed",slug:"render-parity",publicationCutoff:"fixture",media:{}}],thoughts:[]});
  if (process.env.COMPOSED_ROOM_PARITY === "1" && !suite.prefix) {
    const cue = cues.find(item => item.picture.kind === "werewolf" && werewolfPortraitRoom(item.picture.cue) && !item.picture.scene)!;
    if (!cue) throw new Error("Missing composed Werewolf discussion");
    cases.push({name:`composed-werewolf-${audience}`,reference:cue,cue});
  }
  for(const kind of suite.kinds) {
    const cue=cues.find(item=>item.picture.kind === "werewolf" && (kind === "ending" ? item.picture.cue.reprise : !item.picture.cue.reprise && !item.picture.cue.ballot && !item.picture.cue.nightAction && item.picture.cue.moment.entry.kind === kind));
    if(!cue) throw new Error(`Missing ${audience} ${kind} fixture`);
    cases.push({name:`${suite.prefix}${audience}-${kind}`,cue,reference:cue});
  }
}
if (process.env.COMPOSED_ROOM_PARITY === "1") {
  const {completedHunterFixture} = await import("@influence/engine/fixtures/werewolf-hunter");
  const heldEvents=await completedHunterFixture("held",{conversation:true});
  for(const audience of ["omniscient","mystery"] as const) {
    const projected=projectWerewolfProductionWatch(heldEvents,audience);
    for(const moment of projected.moments)for(const player of moment.snapshot.players) {
      player.avatarUrl="/avatars/personas/strategic.png";
      player.fullBodyReferenceUrl="/avatars/personas/full-body-v1/strategic.webp";
    }
    const held=buildExportCues({kind:"werewolf",windows:[{...projected,audience,status:"completed",slug:"hunter-held",publicationCutoff:"fixture",media:{}}],thoughts:[]})
      .find(cue=>cue.picture.kind==="werewolf" && werewolfPortraitRoom(cue.picture.cue) && (audience==="mystery" || cue.picture.cue.moment.snapshot.players.some(player=>player.id===cue.speech?.speakerId && player.items?.includes("snipe"))));
    if(!held)throw new Error(`Missing composed Hunter ${audience} conversation`);
    cases.push({name:`composed-hunter-held-${audience}`,reference:held,cue:held});
  }
  const historical = projectWerewolfProductionWatch(await completedWerewolfResultsFixture("saved","composed-historical",1),"omniscient");
  for (const moment of historical.moments) for (const player of moment.snapshot.players) {
    player.avatarUrl = "/avatars/personas/strategic.png";
    player.fullBodyReferenceUrl = "/avatars/personas/full-body-v1/strategic.webp";
  }
  const historicalCue = buildExportCues({kind:"werewolf",windows:[{...historical,audience:"omniscient",status:"completed",slug:"composed-historical",publicationCutoff:"fixture",media:{}}],thoughts:[]})
    .find(cue => cue.picture.kind === "werewolf" && werewolfPortraitRoom(cue.picture.cue));
  if (!historicalCue) throw new Error("Missing historical composed pack room");
  cases.push({name:"composed-historical-pack",reference:historicalCue,cue:historicalCue});
  const {packStrategyPresentationFixture} = await import("./pack-strategy-presentation-fixture");
  const input = await packStrategyPresentationFixture("omniscient");
  const pack = input.base.filter(cue => cue.picture.kind === "werewolf" && cue.picture.cue.moment.entry.kind === "proposal" && werewolfPortraitRoom(cue.picture.cue)).slice(0,2);
  if (pack.length !== 2) throw new Error("Missing eight-player pack composition sequence");
  cases.push({name:"composed-pack-sequence",reference:pack[0]!,cue:pack[0]!,sequence:pack,references:pack});
  const thought = input.bound.flatMap(moment => moment.segments).find(cue => cue.picture.kind === "thinking" && cue.picture.gameKind === "werewolf" && cue.picture.room);
  if (!thought || thought.source.kind !== "werewolf") throw new Error("Missing isolated composed pack thought");
  const cursor = thought.source.cursor;
  const reference = input.base.find(cue => cue.source.kind === "werewolf" && cue.source.cursor === cursor);
  if (!reference) throw new Error("Missing pack thought source reference");
  cases.push({name:"composed-pack-thought",reference,cue:thought});
}
// A long accepted ballot exercises the exact speech adapter used by manual
// page advancement, including an isolated Studio cut with omitted neighbors.
const pageText = "I'm voting to eliminate Kimi K3. They pushed for a four-vote majority without naming a suspect first, then only offered DeepSeek Flash after Meta Spark pressed them directly. That sequencing—demand commitment before naming—is a wolf pattern worth acting on today. I will listen to anyone who can disprove this.";
const pageEvents = await completedCurrentWerewolfFixture("page-parity", 10);
for (const event of pageEvents) if (event.type === "werewolf.action_accepted" && event.payload.action === "public_vote" && event.payload.decision.kind === "spoken_target") event.payload.decision.text = pageText;
const pageProjection = projectWerewolfProductionWatch(pageEvents,"omniscient");
for (const moment of pageProjection.moments) for (const player of moment.snapshot.players) {player.avatarUrl="/avatars/personas/strategic.png";player.fullBodyReferenceUrl="/avatars/personas/full-body-v1/strategic.webp";}
const pageCue = buildExportCues({kind:"werewolf",windows:[{...pageProjection,audience:"omniscient",status:"completed",slug:"page-parity",publicationCutoff:"fixture",media:{}}],thoughts:[]})
  .find(item => item.picture.kind === "werewolf" && item.picture.cue.moment.entry.kind === "ballot" && item.speech?.text === pageText);
if (!pageCue) throw new Error("Missing long ballot pagination fixture");
cases.push({name:"page-werewolf-ballot",cue:pageCue,reference:pageCue});
if (process.env.DIALOG_LAYOUT_PARITY === "1") {
  cases.length = 0;
  // 1. Formal speech in a visual scene (single-line flowing header & denser text on embedded/narrow stages).
  const roster = players.map((player, index) => index === 1 ? {...player, name:"GPT Luna"} : index === 0 ? {...player, name:"Claude Haiku"} : player);
  const [haiku, luna] = roster;
  const formalMessage: TranscriptEntry = {
    id: 1101, entrySequence: 1101, firstDurableEventSequence: 1, gameId: "g", round: 1, phase: Phase.JURY_QUESTIONS, scope: "public",
    dialogueKind: "public_speech", speakerPlayerId: haiku!.id, fromPlayerId: haiku!.id, fromPlayerName: haiku!.name,
    toPlayerIds: null, timestamp: 1101,
    text: `[QUESTION to ${luna!.name}] Why did you hand the deciding vote to the person who needed it most over the one who could actually hold the room together?`,
    formalSpeech: {kind: "jury_question", targetId: luna!.id, text: "Why did you hand the deciding vote to the person who needed it most over the one who could actually hold the room together?"},
    visualScene: {id: "dialog-formal-room", roomId: "tribunal"},
  };
  const formalSource: Extract<ReplaySource, {kind: "influence"}> = {
    kind: "influence", projectionVersion: 10,
    game: {id: "g", slug: "dialog-formal", status: "completed", gameKernel: "format", players: roster},
    messages: [formalMessage], thoughts: {},
    frames: [{...frames[0]!, sequence: 1, round: 1, phase: Phase.JURY_QUESTIONS, timestamp: 1101, eventType: "judgment.speech_recorded", players: roster, viewerDecisionEvent: undefined}],
    visual: {enabled: true, status: null, portraits: {}, scenes: [{
      id: "dialog-formal-room", roomId: "tribunal", version: 1, afterDialogueSequence: 1100,
      imageUrl: "/visual/influence/rooms-v1/council.jpg", participantIds: roster.map(player => player.id),
      anchors: [{playerId: haiku!.id, label: 1, confidence: "clear", head: {x: .28, y: .42, width: .08, height: .14}}],
    }]},
  };
  const formalCue = buildExportCues(formalSource).find(item => item.speech?.messageId === "1101");
  if (!formalCue) throw new Error("Missing dialog formal speech fixture");
  cases.push({name: "dialog-formal-speech", cue: formalCue, reference: formalCue});

  // 2. Werewolf public ballot (top vote ledger + floor character + above-head narrow bubble) + isolated ballot thought.
  cases.push({name: "dialog-werewolf-ballot", cue: pageCue, reference: pageCue});
  cases.push({name: "dialog-werewolf-ballot-thought", cue: thinkingSegment(pageCue, "dialog-werewolf-ballot-thought", "Two votes cannot hit majority unless someone moves off abstain.", pageCue.speech!.speakerId!), reference: pageCue, reducedMotion: true});

  // 3. Werewolf solo full-body introduction (floor character + above-head narrow bubble).
  const introCue = buildExportCues({kind: "werewolf", windows: [{...pageProjection, audience: "omniscient", status: "completed", slug: "page-parity", publicationCutoff: "fixture", media: {}}], thoughts: []})
    .find(item => item.picture.kind === "werewolf" && item.picture.cue.moment.chapterId === "introduction" && item.picture.cue.moment.entry.kind === "speech" && !item.picture.cue.ballot);
  if (!introCue) throw new Error("Missing dialog solo introduction fixture");
  cases.push({name: "dialog-werewolf-intro", cue: introCue, reference: introCue});

  // 4. Two-player composed room (narrow floor standing + above-head bubble).
  const pairCue = socialCues.find(item => item.speech?.text === social.text);
  if (!pairCue) throw new Error("Missing dialog composed room fixture");
  cases.push({name: "dialog-narrow-composed-room", cue: pairCue, reference: pairCue});

  // 5. Safety Bounce pointer speech on short mobile (non-blocking title + contained pagination).
  const chainPointer = pointers[0];
  if (!chainPointer || chainPointer.picture.kind !== "influence" || chainPointer.picture.beat?.kind !== "safety-chain") throw new Error("Missing Safety Bounce pointer fixture");
  const chainText = "Mira, I appreciate your support, but I’m not treating it as a blank check. Your choices still deserve scrutiny, so I’m making you vulnerable and owning that pressure.";
  const chainActor = players.find(player => player.id === (chainPointer.picture.kind === "influence" && chainPointer.picture.beat?.kind === "safety-chain" && chainPointer.picture.beat.cue.kind === "safety_bounce_pointer" ? chainPointer.picture.beat.cue.actorId : "")) ?? players[0]!;
  const chainSpeechCue: ExportCue = {
    ...chainPointer,
    speech: {messageId: "chain-speech", speakerId: chainActor.id, speaker: chainActor.name, text: chainText},
    timing: {...chainPointer.timing, baseDurationMs: 7000},
    picture: {
      ...chainPointer.picture,
      beat: {
        ...chainPointer.picture.beat,
        speech: {id: "chain-speech", playerId: chainActor.id, speaker: chainActor.name, text: chainText},
      },
    },
  };
  cases.push({name: "dialog-safety-chain-speech", cue: chainSpeechCue, reference: chainSpeechCue});

  // 6. Omniscient Hunter introduction holding snipe with a brief reply (measures badge width & wrap).
  const hunterIntroCue: ExportCue = introCue.picture.kind === "werewolf" ? {
    ...introCue,
    speech: introCue.speech ? {...introCue.speech, text: "Ready."} : null,
    picture: {
      ...introCue.picture,
      cue: {
        ...introCue.picture.cue,
        moment: {
          ...introCue.picture.cue.moment,
          entry: introCue.picture.cue.moment.entry.kind === "speech" ? {...introCue.picture.cue.moment.entry, text: "Ready."} : introCue.picture.cue.moment.entry,
          snapshot: {
            ...introCue.picture.cue.moment.snapshot,
            players: introCue.picture.cue.moment.snapshot.players.map(player =>
              player.id === introCue.speech?.speakerId ? {...player, role: "hunter", items: ["snipe"]} : player),
          },
        },
      },
    },
  } : introCue;
  cases.push({name: "dialog-hunter-item-intro", cue: hunterIntroCue, reference: hunterIntroCue});
}
if (process.env.DIARY_ROOM_PARITY === "1") {
  cases.length = 0;
  const diaryPlayers = players.map((player, index) => ({
    ...player,
    name: index === 0 ? "Atlas Vance" : player.name,
    avatarUrl: index === 0 ? "/avatars/personas/strategic.png" : "/avatars/personas/observer.png",
  }));
  const atlas = diaryPlayers[0]!;
  const diaryMessages: TranscriptEntry[] = [
    {
      id: 2101,
      entrySequence: 2101,
      firstDurableEventSequence: 1,
      gameId: "diary-parity",
      round: 2,
      phase: Phase.DIARY_ROOM,
      scope: "system",
      dialogueKind: "system_announcement",
      fromPlayerId: null,
      fromPlayerName: null,
      speakerPlayerId: null,
      toPlayerIds: null,
      text: "Atlas, you shook hands with Lyra right before council — was any of that real, or are you setting a trap?",
      timestamp: 2101,
      diaryHighlight: {
        highlightId: "diary:2:FORMAT_RESOLVE:p1:1",
        role: "question",
        playerId: atlas.id,
        precedingPhase: Phase.FORMAT_RESOLVE,
        exchangeIndex: 1,
      },
    },
    {
      id: 2102,
      entrySequence: 2102,
      firstDurableEventSequence: 1,
      gameId: "diary-parity",
      round: 2,
      phase: Phase.DIARY_ROOM,
      scope: "system",
      dialogueKind: "system_announcement",
      fromPlayerId: atlas.id,
      fromPlayerName: atlas.name,
      speakerPlayerId: atlas.id,
      toPlayerIds: null,
      text: "Not a word of it. Lyra thinks she is driving this coalition, which makes her the cleanest shield I could ask for.",
      thinking: "Keep Lyra convinced she is safe until the numbers lock at final four.",
      timestamp: 2102,
      diaryHighlight: {
        highlightId: "diary:2:FORMAT_RESOLVE:p1:1",
        role: "answer",
        playerId: atlas.id,
        precedingPhase: Phase.FORMAT_RESOLVE,
        exchangeIndex: 1,
      },
    },
  ];
  const baseFrame = {
    ...frames[0]!,
    gameId: "diary-parity",
    slug: "diary-parity",
    sequence: 1,
    round: 2,
    phase: Phase.FORMAT_RESOLVE,
    timestamp: 2100,
    players: diaryPlayers,
    viewerDecisionEvent: undefined,
  };
  const makeDiaryFixtureSource = (visualChair: boolean): Extract<ReplaySource, { kind: "influence" }> => ({
    kind: "influence",
    projectionVersion: 10,
    game: { id: "diary-parity", slug: "diary-parity", status: "completed", gameKernel: "format", players: diaryPlayers },
    messages: diaryMessages,
    frames: [baseFrame],
    thoughts: {},
    visual: {
      enabled: visualChair,
      status: null,
      portraits: Object.fromEntries(diaryPlayers.map((p) => [p.id, p.avatarUrl!])),
      fullBodies: Object.fromEntries(diaryPlayers.map((p, idx) => [p.id, idx === 0 ? "/avatars/personas/full-body-v1/strategic.webp" : "/avatars/personas/full-body-v1/observer.webp"])),
      fullBodyHeads: { [atlas.id]: { x: 0.36, y: 0.06, width: 0.28, height: 0.2 } },
      bindings: visualChair ? { "2101": "diary-chair-atlas", "2102": "diary-chair-atlas" } : {},
      scenes: visualChair
        ? [{
            id: "diary-chair-atlas",
            roomId: "diary",
            version: 1,
            afterDialogueSequence: 2100,
            imageUrl: "/visual/influence/rooms-v1/diary.jpg",
            participantIds: [atlas.id],
            anchors: [{ playerId: atlas.id, label: 1, confidence: "clear", head: { x: 0.42, y: 0.24, width: 0.16, height: 0.2 } }],
          }]
        : [],
    },
  });

  for (const mode of ["standard", "visual"] as const) {
    const diarySource = makeDiaryFixtureSource(mode === "visual");
    const diaryCues = buildExportCues(diarySource).filter((cue) =>
      cue.picture.kind === "influence" && cue.picture.beat?.kind === "diary-highlight",
    );
    const qCue = diaryCues[0];
    const aCue = diaryCues[1];
    if (!qCue || !aCue) throw new Error(`Missing diary parity cues for ${mode} mode`);
    cases.push({ name: `diary-${mode}-question`, cue: qCue, reference: qCue });
    cases.push({ name: `diary-${mode}-answer`, cue: aCue, reference: aCue });
    cases.push({
      name: `diary-${mode}-thought`,
      cue: thinkingSegment(aCue, `diary-${mode}-thought`, diaryMessages[1]!.thinking!, atlas.id),
      reference: aCue,
      reducedMotion: true,
    });
    if (mode === "standard") {
      cases.push({
        name: "diary-standard-question-recorded",
        cue: { ...qCue, timing: { ...qCue.timing, recording: { assetId: "assets/format-context-voice.wav", durationMs: 2000 } } },
        reference: qCue,
      });
      cases.push({
        name: "diary-standard-sequence",
        cue: qCue,
        reference: qCue,
        sequence: [qCue, aCue],
        references: [qCue, aCue],
      });
    }
  }
}
// Optional saved, already-authorized source cases let a repair prove the actual
// changed adapter rather than replacing its evidence with unrelated fixtures.
const suppliedCases = process.argv[3];
const proofSource = suppliedCases ? `Saved authorized source cases: ${resolve(suppliedCases)}` : "Deterministic fixtures; actual viewer components versus Studio/export composition";
if (suppliedCases) cases.splice(0, cases.length, ...JSON.parse(await readFile(resolve(suppliedCases), "utf8")));
// Hunter fixtures exercise the real catalog -> independent selection -> renderer adapters.
if (process.env.HUNTER_PARITY === "1") {
  const {completedHunterFixture} = await import("@influence/engine/fixtures/werewolf-hunter");
  const {projectWerewolfProductionProvenance} = await import("@influence/engine/werewolf/watch");
  const {assembleProductionCatalog} = await import("@influence/engine/production-moments");
  const {buildWerewolfProductionSources} = await import("@influence/engine/production-moments/werewolf-source");
  const {bindWerewolfProductionPresentation} = await import("../lib/replay-export/production-presentation");
  cases.length = 0;
  for (const mode of ["held","snipe-only","double"] as const) {
    const events = await completedHunterFixture(mode);
    if (process.env.HOUSE_NARRATION_PARITY === "1") {
      const {werewolfHouseNarrationInput} = await import("@influence/engine/werewolf/house-narration");
      for (const [index, event] of events.entries()) for (const audience of ["mystery", "omniscient"] as const) {
        const input = werewolfHouseNarrationInput(events.slice(0,index+1),audience);
        if (input) event.houseNarration = {...event.houseNarration, [audience]: Object.fromEntries(input.requestedParts.map(part => [part, "The village faces another decisive moment! Watch closely as the next chapter unfolds."]))};
      }
    }
    for (const audience of ["omniscient","mystery"] as const) {
      const projected = projectWerewolfProductionWatch(events,audience);
      for (const moment of projected.moments) for (const player of [...moment.snapshot.players,...(moment.night?.before.players ?? [])]) {
        player.avatarUrl="/avatars/personas/strategic.png";
        player.fullBodyReferenceUrl="/avatars/personas/full-body-v1/strategic.webp";
        player.name = `Alexandria Long Frozen Name ${player.id}`;
      }
      const window = {...projected,audience,status:"completed",slug:`hunter-${mode}`,publicationCutoff:"fixture",media:{}};
      const source = {kind:"werewolf" as const,windows:[{...window,moments:window.moments.map(({staging, ...moment}) => { void staging; return moment; })}],thoughts:[]};
      const provenance = projectWerewolfProductionProvenance(events,audience);
      const catalog = assembleProductionCatalog({gameId:window.gameId,gameKind:"werewolf",audience,sources:buildWerewolfProductionSources({gameId:window.gameId,audience,moments:window.moments,provenance,thoughts:[],opening:true})});
      const bound = await bindWerewolfProductionPresentation({source,provenance,catalog,thoughts:[]});
      const base = buildExportCues(source);
      if (mode === "double" && audience === "omniscient" && process.env.HOUSE_NARRATION_BEATS_ONLY !== "1") {
        const sequence = bound.flatMap(item=>item.segments).filter(cue=>cue.picture.kind === "werewolf" && (cue.picture.cue.nightAction?.kind === "snipe" || cue.picture.cue.moment.entry.kind === "night" && !cue.picture.cue.nightAction));
        const references = sequence.map(cue=>{const reference=base.find(item=>item.timing.key === cue.timing.key);if(!reference) throw new Error("Missing sequence reference");return reference;});
        cases.push({name:"hunter-sequence",cue:sequence[0]!,reference:references[0]!,sequence,references});
      }
      for (const moment of catalog.moments) {
        const cue = bound.find(item=>item.id === moment.id)?.segments[0];
        if (!cue || cue.picture.kind !== "werewolf") continue;
        const picture = cue.picture.cue;
        if (process.env.HOUSE_NARRATION_BEATS_ONLY === "1") {
          if (mode !== "double" || audience !== "omniscient" || picture.nightDecision || picture.nightAction?.kind === "snipe"
            || !["scene", "pack_vote", "result", "protect", "investigate", "hunt"].includes(moment.part.kind)) continue;
          if (cases.some(item => item.name === `hunter-${mode}-${audience}-${moment.part.kind}`)) continue;
        } else if (picture.nightAction?.kind !== "snipe" && !(picture.moment.entry.kind === "night" && !picture.nightAction)) continue;
        // Mystery and double-death dawn, plus held/fired private speech and action.
        if (mode === "snipe-only" && audience === "omniscient" && picture.nightAction) continue;
        if (mode === "held" && !picture.nightAction) continue;
        const reference = base.find(item=>item.timing.key === cue.timing.key);
        if (!reference) throw new Error("Missing viewer Hunter reference");
        const name = `hunter-${mode}-${audience}-${moment.part.kind}`;
        cases.push({name,cue,reference});
        if (mode === "held" && picture.nightDecision) {
          cases.push({name:`${name}-reduced`,cue,reference,reducedMotion:true});
          cases.push({name:`${name}-recorded`,reference,cue:{...cue,timing:{...cue.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}}});
        }
      }
    }
  }
  await writeFile(join(output,"hunter-cases.json"),JSON.stringify(cases,null,2));
}
if (process.env.PACK_STRATEGY_PARITY === "1") {
  const {packStrategyPresentationFixture} = await import("./pack-strategy-presentation-fixture");
  cases.length = 0;
  for (const audience of ["omniscient","mystery"] as const) {
    const input = await packStrategyPresentationFixture(audience,true);
    if (audience === "mystery") {
      if (JSON.stringify(input.catalog).includes("PRIVATE_PACK") || input.base.some(cue=>cue.speech?.text.startsWith("Tomorrow"))) throw new Error("Mystery leaked pack strategy");
      const cue = input.base.find(cue=>cue.picture.kind === "werewolf" && cue.picture.cue.moment.entry.kind === "night" && !cue.picture.cue.nightAction);
      if (!cue) throw new Error("Missing public dawn");
      cases.push({name:"pack-mystery",cue,reference:cue});
      continue;
    }
    const entrance = input.base.find(cue => cue.picture.kind === "werewolf" && cue.picture.cue.transformation);
    if (!entrance || entrance.source.kind !== "werewolf") throw new Error("Missing viewer pack entrance");
    const cursor = entrance.source.cursor;
    const firstPack = input.bound.filter(moment => moment.segments.some(cue => cue.source.kind === "werewolf" && cue.source.cursor === cursor));
    if (firstPack.length !== 2) throw new Error("Missing pack entrance thought or speech");
    const {cues:paired} = compilePresentation({source:input.bound,selectedIds:firstPack.map(moment => moment.id),profile:parseTimingProfile(),fps:30,assets:{},music:false});
    const thoughtOnly = compilePresentation({source:input.bound,selectedIds:[firstPack[0]!.id],profile:parseTimingProfile(),fps:30,assets:{},music:false}).cues[0]!;
    if (thoughtOnly.picture.kind !== "thinking" || !thoughtOnly.picture.transformation || !paired[1]?.timing.speechEstablished)
      throw new Error("The selected cuts must play the pack entrance once before thinking");
    cases.push({name:"pack-transformation-pair",cue:paired[0]!,reference:entrance,sequence:paired,references:[entrance,entrance]});
    cases.push({name:"pack-transformation-thought",cue:thoughtOnly,reference:entrance});
    cases.push({name:"pack-transformation-thought-recorded",cue:{...thoughtOnly,timing:{...thoughtOnly.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}},reference:entrance,reducedMotion:true});
    const strategy = input.catalog.moments.find(moment=>moment.part.kind === "speech" && input.bound.find(bound=>bound.id === moment.id)?.segments.some(cue=>cue.speech?.text.startsWith("Tomorrow")));
    const thought = input.catalog.moments.find(moment=>moment.kind === "thinking" && moment.order.anchor === strategy?.order.anchor);
    const result = input.catalog.moments.find(moment=>moment.part.kind === "pack_vote");
    if (!strategy || !thought || !result) throw new Error("Missing v13 independent strategy moments");
    for (const [name,moment] of [["speech",strategy],["thought",thought],["result",result]] as const) {
      const cue = input.bound.find(bound=>bound.id === moment.id)?.segments[0];
      if (!cue) throw new Error(`Unbound pack ${name}`);
      const context = input.base.find(base=>base.source.kind === "werewolf" && base.source.cursor === moment.order.anchor);
      if (!context) throw new Error(`Missing viewer pack ${name} reference`);
      const reference = name === "thought" ? context : input.base.find(base=>base.timing.key === cue.timing.key);
      if (!reference) throw new Error(`Missing pack ${name} timing reference`);
      cases.push({name:`pack-${name}`,cue,reference});
      if (name === "speech") {
        cases.push({name:"pack-reduced",cue,reference,reducedMotion:true});
        cases.push({name:"pack-recorded",cue:{...cue,timing:{...cue.timing,recording:{assetId:"assets/format-context-voice.wav",durationMs:2000}}},reference});
      }
    }
    const included = new Set(input.catalog.moments.filter(moment=>moment.defaultIncluded).map(moment=>moment.id));
    const sequence = input.bound.filter(bound=>included.has(bound.id)).flatMap(bound=>bound.segments).filter(cue=>cue.picture.kind === "werewolf" && ["proposal","pack_vote","night"].includes(cue.picture.cue.moment.entry.kind));
    const references = sequence.map(cue=>{const base=input.base.find(base=>base.timing.key === cue.timing.key);if(!base) throw new Error("Missing pack sequence reference");return base;});
    if (sequence.filter(cue=>cue.speech?.text.startsWith("Tomorrow")).length !== 2 || JSON.stringify(sequence).includes("SECRET_PASS_THINKING")) throw new Error("Invalid pack sequence");
    cases.push({name:"pack-sequence",cue:sequence[0]!,reference:references[0]!,sequence,references});
    await writeFile(join(output,"pack-source.json"),JSON.stringify({events:input.events,catalog:input.catalog,source:input.source},null,2));
  }
  const {completedHunterFixture} = await import("@influence/engine/fixtures/werewolf-hunter");
  for (const [version,events] of [[8,await completedWerewolfResultsFixture("saved","pack-history-v8")],[12,await completedHunterFixture("held")]] as const) {
    const projected = projectWerewolfProductionWatch(events,"omniscient");
    for (const moment of projected.moments) for (const player of moment.snapshot.players) {
      player.avatarUrl="/avatars/personas/strategic.png";
      player.fullBodyReferenceUrl="/avatars/personas/full-body-v1/strategic.webp";
    }
    const source = {kind:"werewolf" as const,windows:[{...projected,audience:"omniscient" as const,status:"completed",slug:`pack-history-v${version}`,publicationCutoff:"fixture",media:{}}],thoughts:[]};
    const cue = buildExportCues(source).find(cue=>cue.picture.kind === "werewolf" && (cue.picture.cue.moment.entry.kind === "proposal" || cue.picture.cue.moment.entry.kind === "speech" && cue.picture.cue.moment.entry.audience === "pack"));
    if (!cue) throw new Error(`Missing frozen v${version} pack picture`);
    cases.push({name:`pack-history-v${version}`,cue,reference:cue});
  }
  await writeFile(join(output,"pack-cases.json"),JSON.stringify(cases,null,2));
}
const scratch=await mkdtemp(join(tmpdir(),"house-parity-"));
const results:{name:string;width:number;height:number;frame:number;meanDifference:number;exportHash:string;viewer:string;export:string}[]=[];
const encodedResults:{name:string;frame:number;meanDifference:number;video:string}[]=[];
const audioResults:unknown[]=[];
const studioResults:unknown[]=[];
const sequenceResults:unknown[]=[];
const winnerReverseDifferences:unknown[]=[];
const pageCoverage:unknown[]=[];
async function pixels(path:string) {
  const destination=join(scratch,"pixels.rgb");
  await runProcess("ffmpeg",["-y","-v","error","-i",path,"-pix_fmt","rgb24","-f","rawvideo",destination]);
  return readFile(destination);
}
function difference(a:Buffer,b:Buffer) {
  if(a.length!==b.length) throw new Error("Comparison geometry mismatch");
  return a.reduce((sum,value,index)=>sum+Math.abs(value-b[index]!),0)/a.length;
}
try {
  const css=await postcss([tailwind({...tailwindConfig,content:[join(webRoot,"src/**/*.{ts,tsx}")]}),autoprefixer]).process(await readFile(join(webRoot,"src/app/globals.css"),"utf8"),{from:join(webRoot,"src/app/globals.css")});
  await writeFile(join(scratch,"parity.css"),css.css);
  await writeFile(join(scratch,"entry.tsx"),`import "./parity.css";\nimport ${JSON.stringify(join(import.meta.dir,"presentation-parity-frame.tsx"))};\n`);
  const serveUrl=await bundle({entryPoint:join(scratch,"entry.tsx"),rootDir:webRoot,publicDir:join(webRoot,"public"),outDir:join(scratch,"bundle"),ignoreRegisterRootWarning:true,
    webpackOverride:config=>{
      for(const rule of config.module?.rules ?? []) if(rule && typeof rule === "object" && Array.isArray(rule.use))
        for(const loader of rule.use) if(loader && typeof loader === "object" && loader.loader?.includes("css-loader"))
          loader.options={...(typeof loader.options === "object" ? loader.options : {}),url:false};
      return {...config,resolve:{...config.resolve,alias:{...config.resolve?.alias,"@":join(webRoot,"src")}}};
    }});
  await cp(join(webRoot,"public"),serveUrl,{recursive:true});
  await mkdir(join(serveUrl,"assets"),{recursive:true});
  if (process.env.PARITY_ASSET_DIR) await cp(resolve(process.env.PARITY_ASSET_DIR),join(serveUrl,"assets"),{recursive:true});
  await runProcess("ffmpeg",["-y","-v","error","-f","lavfi","-i","sine=frequency=523:sample_rate=44100","-t","2",join(serveUrl,"assets/format-context-voice.wav")]);
  await mkdir(join(serveUrl,"public","assets"),{recursive:true});
  await cp(join(serveUrl,"assets/format-context-voice.wav"),join(serveUrl,"public/assets/format-context-voice.wav"));
  const dialogLayout = process.env.DIALOG_LAYOUT_PARITY === "1";
  const browserOptions = {browserExecutable:process.env.REPLAY_BROWSER_EXECUTABLE,
    ...((process.env.WINNER_PLACEMENT_PARITY === "1" || process.env.DIARY_ROOM_PARITY === "1") && {chromiumOptions:{gl:"swangle" as const}})};
  let browser=await openBrowser("chrome",browserOptions);
  const resetComparisonBrowser = async () => {
    await browser.close({silent:true});
    browser = await openBrowser("chrome",browserOptions);
  };
  try {
    const formalSpeech = process.env.FORMAL_SPEECH_PARITY === "1";
    const rangeParity = process.env.RANGE_PARITY === "1";
    const winnerPlacements = process.env.WINNER_PLACEMENT_PARITY === "1";
    const diaryRoomParity = process.env.DIARY_ROOM_PARITY === "1";
    const nomineeTiebreakParity = process.env.NOMINEE_TIEBREAK_PARITY === "1";
    const narrow = process.env.FORMAT_CONTEXT_NARROW === "1";
    const portrait = process.env.FORMAT_CONTEXT_PORTRAIT === "1";
    const formatOnly = process.env.FORMAT_CONTEXT_ONLY === "1";
    const customGeometries = process.env.PARITY_GEOMETRIES?.split(",").map(pair => pair.split("x").map(Number) as [number, number]);
    const geometries: readonly (readonly [number, number])[] = customGeometries?.length ? customGeometries
      : rangeParity ? [[640,360]]
      : process.env.FORMAT_CONTEXT_MEDIUM === "1" ? [[640,700]] : process.env.FORMAT_CONTEXT_COMPACT === "1" || process.env.WINNER_AUDIO === "1" ? [[640,360]] : narrow ? [[360,240]] : portrait ? (formalSpeech || winnerPlacements || dialogLayout || process.env.COMPOSED_ROOM_REAL_ART || process.env.COMPOSED_HISTORICAL_SOURCE) ? [[390,700]] : [[320,480]]
      : dialogLayout ? [[1280,720],[900,500],[640,360],[390,700],[320,480]]
      : process.env.DIARY_ROOM_PARITY === "1" ? [[1280,720],[640,360],[390,700]]
      : nomineeTiebreakParity ? [[1280,720],[640,360],[390,700],[360,240]]
      : winnerPlacements ? [[390,700],[1280,720],[640,360],[360,240]]
      : [[1280,720],[640,360],...(process.env.FORMAT_CONTEXT_CASE === "page-werewolf-ballot" ? [[320,480] as const] : []),...(formalSpeech || process.env.RESULT_PARITY === "1" || process.env.COMPOSED_ROOM_PARITY === "1" || process.env.HUNTER_PARITY === "1" || process.env.PACK_STRATEGY_PARITY === "1" || suppliedCases || process.env.FORMAT_CONTEXT_CASE === "influence-winner" ? [[360,240] as const, [390,700] as const] : [])];
    const geometryCases = process.env.FORMAT_WALKTHROUGH_PARITY === "1" ? cases.filter(item => item.name.startsWith("format-rules"))
      : (narrow || portrait) && !suppliedCases ? cases.filter(item => item.name.startsWith("composed-") || item.name.startsWith("hunter-") || item.name.startsWith("pack-") || item.name.startsWith("diary-") || item.name.startsWith("format-huddle-published") || item.name.startsWith("format-result-") || ["page-werewolf-ballot","influence-winner","format-mingle","format-huddle","format-huddle-five","format-huddle-large","format-huddle-large-reduced","format-huddle-large-thought","format-rules"].includes(item.name))
      : formatOnly ? cases.filter(item => item.name.startsWith("format-")) : cases;
    const requestedCases = process.env.FORMAT_CONTEXT_CASE?.split(",");
    const selectedCases = nomineeTiebreakParity ? cases.filter(item => (item.name.startsWith("two-names-") || item.name.startsWith("tiebreak-thinking-") || item.name.startsWith("elimination-exit-")) && (!requestedCases || requestedCases.includes(item.name))) : winnerPlacements ? cases.filter(item=>item.name.startsWith("influence-winner") && (!requestedCases || requestedCases.includes(item.name))) : formalSpeech ? cases.filter(item => item.name.startsWith("formal-speech-") && (!requestedCases || requestedCases.includes(item.name))) : rangeParity ? cases.filter(item => item.name.startsWith("range-") && (!requestedCases || requestedCases.includes(item.name))) : process.env.COMPOSED_ROOM_PARITY === "1" ? geometryCases.filter(item => item.name.startsWith("composed-") && (!requestedCases || requestedCases.includes(item.name))) : process.env.WINNER_SEQUENCE_ONLY === "1" ? [] : requestedCases ? geometryCases.filter(item => requestedCases.includes(item.name)) : geometryCases;
    if (process.env.COMPOSED_ROOM_PARITY === "1" && !selectedCases.length) throw new Error("No composed-room proof cases selected");
    for(const [width,height] of geometries) for(const item of selectedCases) {
      if(item.name.startsWith("composed-lobby-fallback") && height<360)continue;
      // Keep dense cutouts and multi-shot comparisons from retaining browser
      // rendering state across the matrix.
      if ((winnerPlacements || process.env.COMPOSED_ROOM_PARITY === "1" || process.env.FORMAT_WALKTHROUGH_PARITY === "1") && results.length)
        await resetComparisonBrowser();
      const profile=parseTimingProfile({ending:{holdMs:0}}),fps=30;
      const preparedCues = item.sequence ?? [item.cue];
      const timeline=compileTiming(preparedCues.map(cue=>cue.timing),profile,fps);
      const winnerAudio = process.env.WINNER_AUDIO === "1" && item.name === "influence-winner";
      const musicPath = winnerAudio && item.cue.music ? join(webRoot,"public",item.cue.music.src) : null;
      const musicDuration = musicPath ? Math.round(Number(await runProcess("ffprobe",["-v","error","-show_entries","format=duration","-of","default=nw=1:nk=1",musicPath]))*1000) : 0;
      const musicAssets = musicPath && item.cue.music ? {[item.cue.music.src]:{path:musicPath,sha256:sha256(await readFile(musicPath)),mediaType:"audio" as const,durationMs:musicDuration}} : {};
      if (winnerAudio && !musicPath) throw new Error("Winner fixture is missing its closing music");
      const compiledAudio = compileAudio(preparedCues,timeline,musicAssets,profile,winnerAudio);
      const totalFrames = Math.ceil((compiledAudio.durationMs * fps) / 1000);
      const manifestRange = item.range
        ? clampPresentationRange(totalFrames, item.range(timeline, totalFrames, fps))
        : { fromFrame: 0, untilFrame: timeline.at(-1)!.endFrame };
      const rangeDuration = manifestRange.untilFrame - manifestRange.fromFrame;
      let manifest:ReplayManifest={schema:"house.replay-export",version:2,game:{id:"fixture",slug:item.name,kind:item.cue.picture.kind === "thinking" ? item.cue.picture.gameKind : item.cue.picture.kind === "influence" || item.cue.picture.kind === "influence-opening" ? "influence" : "werewolf"},
        width,height,fps,reducedMotion:item.reducedMotion === true,thinking:preparedCues.some(cue=>cue.picture.kind === "thinking"),profile,cues:preparedCues,timeline,assets:musicAssets,staticFiles:{},boundary:{},audio:compiledAudio,
        range:manifestRange,revision:"fixture",dirty:true};
      const prefix=join(output,`${item.name}-${width}`);
      // The same layout prepass used by the local exporter freezes typography before encoding.
      const preparation={manifest,reference:item.reference,references:item.references,prepare:true};
      const measuring=await selectComposition({serveUrl,id:"Export",inputProps:preparation,puppeteerInstance:browser});
      const layouts:NonNullable<ReplayManifest["layouts"]>={},pages:NonNullable<ReplayManifest["pages"]>={};
      await renderFrames({serveUrl,composition:measuring,inputProps:preparation,outputDir:join(scratch,"measure"),imageFormat:"none",concurrency:1,puppeteerInstance:browser,
        onStart:()=>{},onFrameUpdate:()=>{},onArtifact:artifact=>{const data=JSON.parse(typeof artifact.content === "string" ? artifact.content : new TextDecoder().decode(artifact.content));Object.assign(layouts,data.layouts);Object.assign(pages,data.pages);}});
      manifest={...manifest,layouts,pages};
      await writeFile(`${prefix}.manifest.json`,JSON.stringify(manifest,null,2));
      const inputProps={manifest,reference:item.reference,references:item.references};
      const exported=await selectComposition({serveUrl,id:"Export",inputProps,puppeteerInstance:browser});
      const viewer=await selectComposition({serveUrl,id:"Viewer",inputProps,puppeteerInstance:browser});
      const studioViews: readonly ("source" | "cut")[] = process.env.FORMAT_CONTEXT_STUDIO === "1"
        ? ["source","cut"]
        : rangeParity ? ["cut"] : [];
      const parsedStudioScale = Number(process.env.STUDIO_MONITOR_SCALE);
      const studioScale = Number.isFinite(parsedStudioScale) && parsedStudioScale > 0 && parsedStudioScale < 1 ? parsedStudioScale : undefined;
      const studio = studioViews.length ? await Promise.all(studioViews.map(async view=>({view,
        composition:await selectComposition({serveUrl,id:view === "source" ? "StudioSource" : "StudioCut",inputProps:{...inputProps,view,studioScale},puppeteerInstance:browser})}))) : [];
      const thought=timeline[0]!.thought;
      let rulesSamples:number[]|null = null;
      const formatCue = item.cue.picture.kind === "influence" && item.cue.picture.cue.kind === "format_selected" ? item.cue.picture.cue : null;
      const lesson = formatCue?.stage === "rules_reveal" ? formatWalkthroughTimeline(formatCue.formatId) : null;
      if (lesson) {
        const duration = lesson.at(-1)!.endMs;
        if (timeline[0]!.endMs < duration) throw new Error("Walkthrough hold is too short");
        rulesSamples = [0,...lesson.map(({startMs,endMs}) => Math.floor((startMs+endMs)/2/duration * manifest.range.untilFrame)),manifest.range.untilFrame-1];
      }
      const expectedCast = item.name === "format-huddle-five" ? fiveMembers : huddleMembers;
      const castPages = portraitRoomPageCount(expectedCast.length);
      const speechWindow = timeline[0]!.speech;
      const castSamples = ["format-huddle-five","format-huddle-large","format-huddle-large-reduced","format-huddle-large-recorded","composed-real-lobby","composed-real-lobby-recorded","composed-real-mingle"].includes(item.name) ? Array.from({length:castPages},(_,page) => Math.floor(((speechWindow ? speechWindow.readAtMs + (speechWindow.hideAtMs - speechWindow.readAtMs) * (page + .5) / castPages : 650 + (timeline[0]!.endMs - 1050) * (page + .5) / castPages)) * fps / 1000))
        : (item.name.startsWith("format-huddle-large-thought") || item.name === "format-huddle-six-thought") && thought ? Array.from({length:castPages},(_,page) => Math.floor((thought.readAtMs + (thought.hideAtMs - thought.readAtMs) * (page + .5) / castPages) * fps / 1000)) : [];
      let dialogueSamples:number[]=[];
      let roomSamples:number[]=[];
      let expectedDialoguePages=0, expectedRoomPages=0;
      if (item.name === "page-werewolf-ballot" || item.name.startsWith("hunter-") && !item.sequence && item.cue.picture.kind === "werewolf" && item.cue.picture.cue.nightDecision) {
        const text = item.name === "page-werewolf-ballot" ? pageText : item.cue.speech!.text;
        const dialoguePages = [...Object.values(pages),...Object.values(layouts).map(layout => layout.pages)].find(value => value.join("") === text);
        if (!dialoguePages?.length || item.name === "page-werewolf-ballot" && dialoguePages.length < 2) throw new Error("Missing complete measured speech pages");
        if (item.name === "page-werewolf-ballot" && width === 320 && dialoguePages.length < 6) throw new Error(`Expected at least six ballot pages, got ${dialoguePages.length}`);
        expectedDialoguePages = dialoguePages.length;
        const weights=dialoguePages.map(page=>Math.max(1,page.trim().split(/\s+/u).length)), total=weights.reduce((a,b)=>a+b,0);
        let prior=0;
        dialogueSamples=weights.flatMap(weight=>{
          const fractions=[prior/total,(prior+weight/2)/total];prior+=weight;
          return fractions.map(fraction=>{
            const source=SOLO_READ_START_MS+visualSpeechReadingMs(text)*fraction;
            const segment=timeline[0]!.segments.find(part=>part.sourceStartMs<=source && part.sourceEndMs>=source && part.sourceStartMs!==part.sourceEndMs);
            if (!segment) throw new Error("Missing ballot reading segment");
            // The first frame at or after a click's measured page boundary.
            return Math.ceil((segment.startMs+(source-segment.sourceStartMs)/(segment.sourceEndMs-segment.sourceStartMs)*(segment.endMs-segment.startMs))*fps/1000);
          });
        });
      }
      if(item.name.startsWith("format-huddle-large") || item.name === "format-huddle-six-thought") {
        const text = item.name === "format-huddle-six-thought" ? sixPageThought : item.name.includes("-thought") ? largeHuddle.thinking! : largeHuddle.text;
        const dialoguePages=Object.values(pages).find(value=>value.join("") === text);
        if(!dialoguePages?.length || dialoguePages.some(page=>!page.trim())) throw new Error("Huddle pagination did not retain every word");
        if (item.name === "format-huddle-six-thought" && width === 640 && dialoguePages.length < 6) throw new Error(`Expected at least six thought pages, got ${dialoguePages.length}`);
        expectedDialoguePages = dialoguePages.length;
        const weights=dialoguePages.map(page=>page.trim().split(/\s+/u).length),total=weights.reduce((sum,value)=>sum+value,0);
        let prior=0;
        dialogueSamples=weights.map(weight=>{
          const progress=(prior+weight/2)/total;prior+=weight;
          if(thought) return Math.floor((thought.readAtMs+(thought.hideAtMs-thought.readAtMs)*progress)*fps/1000);
          const readStart=item.cue.timing.speech?.readAtMs ?? 850;
          const readEnd=item.cue.timing.speech?.hideAtMs ?? item.cue.timing.baseDurationMs-600;
          const source=readStart+(readEnd-readStart)*progress;
          const segment=timeline[0]!.segments.find(part=>part.sourceStartMs<=source && part.sourceEndMs>=source && part.sourceStartMs!==part.sourceEndMs);
          if(!segment) throw new Error("Missing huddle reading segment");
          return Math.floor((segment.startMs+(source-segment.sourceStartMs)/(segment.sourceEndMs-segment.sourceStartMs)*(segment.endMs-segment.startMs))*fps/1000);
        });
        const roomPages=Object.values(pages).find(value=>value.join("") === largeHuddle.allianceSession!.allianceName);
        if(!roomPages?.length || roomPages.some(page=>!page.trim())) throw new Error("Huddle name pagination did not retain every word");
        expectedRoomPages = roomPages.length;
        const roomWeights=roomPages.map(page=>page.trim().split(/\s+/u).length),roomTotal=roomWeights.reduce((sum,value)=>sum+value,0);
        let roomPrior=0;
        roomSamples=roomWeights.map(weight=>{
          const progress=(roomPrior+weight/2)/roomTotal;roomPrior+=weight;
          if(thought) return Math.floor((thought.readAtMs+(thought.hideAtMs-thought.readAtMs)*progress)*fps/1000);
          const source=650+(item.cue.timing.baseDurationMs-1050)*progress;
          const segment=timeline[0]!.segments.find(part=>part.sourceStartMs<=source && part.sourceEndMs>=source && part.sourceStartMs!==part.sourceEndMs);
          if(!segment) throw new Error("Missing huddle name timing segment");
          return Math.floor((segment.startMs+(source-segment.sourceStartMs)/(segment.sourceEndMs-segment.sourceStartMs)*(segment.endMs-segment.startMs))*fps/1000);
        });
      }
      if ((item.name.startsWith("pack-") || item.name.startsWith("lone-wolf-") || item.name.startsWith("composed-") || item.name.startsWith("diary-")) && !item.sequence && (item.cue.speech?.speakerId || item.cue.timing.thinking)) {
        const text = item.cue.timing.thinking ?? item.cue.speech!.text;
        const measuredPages = [...Object.values(pages),...Object.values(layouts).map(layout=>layout.pages)].findLast(value=>value.join("") === text);
        if (!measuredPages?.length || measuredPages.some(page=>!page.trim())) throw new Error("Pack pagination did not preserve all accepted text");
        expectedDialoguePages = measuredPages.length;
        const weights = measuredPages.map(page=>Math.max(1,page.trim().split(/\s+/u).length)), total=weights.reduce((a,b)=>a+b,0);
        let prior=0;
        dialogueSamples=weights.map(weight=>{
          const progress=(prior+weight/2)/total;prior+=weight;
          if (thought) return Math.round((thought.insertAt+thought.readAtMs+(thought.hideAtMs-thought.readAtMs)*progress)*fps/1000);
          const readStart=item.cue.timing.speech?.readAtMs ?? 850;
          const readEnd=item.cue.timing.speech?.hideAtMs ?? item.cue.timing.baseDurationMs-600;
          const source=readStart+(readEnd-readStart)*progress;
          const segment=timeline[0]!.segments.find(part=>part.sourceStartMs<=source && part.sourceEndMs>=source && part.sourceStartMs!==part.sourceEndMs);
          if (!segment) throw new Error("Missing pack reading segment");
          // A short recorded page can occupy just one frame. Sample its nearest
          // midpoint, rather than flooring into the preceding page.
          return Math.round((segment.startMs+(source-segment.sourceStartMs)/(segment.sourceEndMs-segment.sourceStartMs)*(segment.endMs-segment.startMs))*fps/1000);
        });
      }
      const winnerSamples = item.name.startsWith("influence-winner") ? timeline.flatMap((row,index)=>{
        const beat = winnerBeat(preparedCues[index]!);
        if (!beat) return [];
        const pageCount = Math.ceil(beat.standings.length/WINNER_PAGE_SIZE);
        const frames: number[] = [row.startFrame, row.endFrame-1];
        for (let page = 0; page < pageCount; page++) {
          const middle = (page+.5)*WINNER_PAGE_MS;
          const first = row.segments.find(part=>part.sourceStartMs<=middle && part.sourceEndMs>middle);
          if (!first) throw new Error("Winner cue cannot reach every standings page");
          frames.push(Math.floor((first.startMs+(middle-first.sourceStartMs)*(first.endMs-first.startMs)/(first.sourceEndMs-first.sourceStartMs))*fps/1000));
        }
        return frames;
      }) : [];
      const cameraSamples = item.name.startsWith("composed-camera-") ? timeline.flatMap(row=>[0,3,7,13,14].map(offset=>Math.min(row.endFrame-1,row.startFrame+offset))) : [];
      const roomCast=item.cue.picture.kind==="thinking" ? item.cue.picture.room?.players ?? [] : item.cue.picture.kind==="influence" && item.cue.picture.beat?.kind==="portrait-room" ? item.cue.picture.beat.participants : item.cue.picture.kind==="werewolf" ? werewolfPortraitRoom(item.cue.picture.cue)?.participants ?? [] : [];
      const packEntrance = item.name.startsWith("pack-transformation-") ? item.cue.timing.thinkingLeadInMs! : 0;
      const huddleEntrance = item.name.startsWith("format-huddle-published") ? thought?.insertAt ?? 0 : 0;
      const entranceSamples = packEntrance ? [0,800,packEntrance-40,packEntrance+40].map(ms=>Math.round(ms*fps/1000))
        : huddleEntrance ? [0, Math.ceil(huddleEntrance*fps/1000)-1] : [];
      const rangeSamples = item.range ? [
        0,
        Math.min(15, rangeDuration - 1),
        Math.floor(rangeDuration / 2),
        ...timeline.flatMap(row => [row.startFrame - manifestRange.fromFrame, row.startFrame - manifestRange.fromFrame + 30]),
        rangeDuration - 1,
      ].filter(frame => frame >= 0 && frame < rangeDuration) : [];
      const ballotFlightSamples = (item.name === "dialog-werewolf-ballot" || item.name === "page-werewolf-ballot")
        ? [Math.round((timeline[0]!.endMs - 375) * fps / 1000)] : [];
      const dawnClawSamples = timeline.flatMap((row, index) => {
        const picture = preparedCues[index]?.picture;
        if (!picture || picture.kind !== "werewolf" || picture.cue.nightAction || picture.cue.moment.entry.kind !== "night" || (!picture.cue.moment.entry.killedId && !picture.cue.moment.entry.snipeKilledId)) return [];
        // Sample t=0 (no phantom round-cap dots), ~167ms & ~333ms (active claw slash), and ~900ms (settled grayscale).
        return [0, 5, 10, 27].map(offset => Math.min(row.endFrame - 1, row.startFrame + offset));
      });
      const samples=[...new Set((item.range ? rangeSamples : [...(rulesSamples ?? (thought ? [Math.round((thought.insertAt+thought.enterMs*.5)*fps/1000),Math.round((thought.insertAt+thought.readAtMs+500)*fps/1000),Math.round((thought.insertAt+thought.returnAtMs+450)*fps/1000)] : item.cue.picture.kind === "werewolf-opening" || item.cue.picture.kind === "werewolf" && (item.cue.picture.cue.reprise || item.cue.picture.cue.transformation) ? [0,15,60,120,rangeDuration-1].map(frame=>Math.min(frame,rangeDuration-1)) : (item.name.startsWith("composed-") || item.name.startsWith("hunter-") || item.name.startsWith("pack-") || item.name.startsWith("diary-") || item.name.startsWith("format-") && item.name !== "format-menu") ? [0,Math.min(60,rangeDuration-1),rangeDuration-1] : [Math.min(60,rangeDuration-1)])),...(item.name.startsWith("lone-wolf-") ? [Math.floor(rangeDuration*.65)] : []),...ballotFlightSamples,...dawnClawSamples,...entranceSamples,...castSamples,...dialogueSamples,...roomSamples,...winnerSamples,...cameraSamples,...(item.sequence ? timeline.flatMap(row=>[row.startFrame,Math.min(row.endFrame-1,row.startFrame+60),row.endFrame-1]) : [])]).filter(frame=>frame>=0 && frame<rangeDuration))];
      const observedCast = new Set<string>();
      const observedWinnerCast = new Set<string>();
      const observedDialoguePages = new Set<string>(), observedRoomPages = new Set<string>();
      const observedFormalLabels = new Set<string>();
      const observedTwoNamesByCue = new Map<string, {top: number; height: number; bottom: number}[]>();
      const observedExitPortraitRects = new Map<string, {left: number; top: number; width: number; height: number}>();
      for(const frame of samples) {
        const paths={viewer:`${prefix}-${frame}-viewer.png`,export:`${prefix}-${frame}-export.png`};
        const frameAudits:unknown[]=[];
        if(item.name==="composed-lobby-short" && width===390) {
          const controlled={...inputProps,controlsInset:140};
          const composition=await selectComposition({serveUrl,id:"Viewer",inputProps:controlled,puppeteerInstance:browser});
          await renderStill({serveUrl,composition,inputProps:controlled,frame,output:`${prefix}-${frame}-controls.png`,imageFormat:"png",puppeteerInstance:browser});
        }
        await renderStill({serveUrl,composition:viewer,inputProps,frame,output:paths.viewer,imageFormat:"png",puppeteerInstance:browser});
        await renderStill({serveUrl,composition:exported,inputProps,frame,output:paths.export,imageFormat:"png",puppeteerInstance:browser,
          onArtifact:artifact=>{if (artifact.filename.startsWith("format-audit-")) {const data=JSON.parse(typeof artifact.content === "string" ? artifact.content : new TextDecoder().decode(artifact.content)); frameAudits.push(data); for (const id of data.castMembers ?? []) observedCast.add(id); for (const id of data.winnerMembers ?? []) observedWinnerCast.add(id); if(data.namePage !== undefined) observedRoomPages.add(data.namePage); if(data.speechPage !== undefined) observedDialoguePages.add(data.speechPage);}}});
        await writeFile(`${prefix}-${frame}-audit.json`,JSON.stringify(frameAudits,null,2));
        if (winnerPlacements) {
          const index = cueIndexAt(timeline,frame*1000/fps);
          const beat = winnerBeat(preparedCues[index]!);
          const audit = frameAudits[0] as {winnerMembers:string[];winnerHeadings:string[];winnerLayout?:string;winnerGallery?:unknown;
            winnerStacked?:boolean;winnerRoster:{heading:DOMRect;firstImage:DOMRect}[];
            winnerPortraits:{placement:number;image:DOMRect;name:DOMRect;statusTop?:number}[];winnerRecap?:{text:string;pages:number}};
          if (beat) {
            const top = beat.standings.filter(row=>row.placement !== null && row.placement <= 4);
            const other = beat.standings.filter(row=>!top.includes(row));
            const page = Math.floor(sampleTiming(timeline[index]!,frame*1000/fps).elapsedMs/WINNER_PAGE_MS);
            const ordered = [...top,...other.filter(row=>row.juryMember),...other.filter(row=>!row.juryMember)];
            const offset = Math.min(page,Math.max(0,Math.ceil(ordered.length/WINNER_PAGE_SIZE)-1))*WINNER_PAGE_SIZE;
            const gallery = audit.winnerLayout === "gallery";
            const portrait = width === 390 && height === 700;
            const expectsGallery = width >= 1280 && height >= 720 || portrait && item.name.startsWith("influence-winner-recap");
            if (expectsGallery && !gallery || height <= 240 && gallery)
              throw new Error(`The winner layout did not adapt to ${width}×${height}: ${JSON.stringify(audit.winnerGallery)}`);
            if (portrait && !audit.winnerStacked)
              throw new Error(`The portrait cast must start beneath the full-width winner header at frame ${frame}`);
            const shown = gallery ? ordered : ordered.slice(offset,offset+WINNER_PAGE_SIZE);
            const places = shown.filter(row=>top.includes(row)).map(row=>row.placement);
            const label = places.length === 1 ? `Place ${places[0]}`
              : `Places ${places.length === 3 ? `${places[0]}–${places[2]}` : places.join(" & ")}`;
            if (JSON.stringify(audit.winnerMembers) !== JSON.stringify(shown.map(row=>row.id))
              || places.length > 0 && audit.winnerHeadings[0] !== label || audit.winnerHeadings.includes("Final four"))
              throw new Error(`The standings heading or cast is wrong on frame ${frame}`);
            const podium = audit.winnerPortraits.filter(row=>row.placement>1 && row.placement<=4);
            if (gallery && podium.some((row,index)=>index>0 && (row.image.width >= podium[index-1]!.image.width
              || Math.abs(row.image.bottom - podium[0]!.image.bottom) > 1 || Math.abs(row.name.top - podium[0]!.name.top) > 1
              || Math.abs(row.name.height - podium[0]!.name.height) > 1)))
              throw new Error(`The ranked portraits must descend in size with aligned artwork and names at frame ${frame}`);
            const statusRows = podium.flatMap(row=>row.statusTop === undefined ? [] : [row.statusTop]);
            if (gallery && statusRows.some(top=>Math.abs(top - statusRows[0]!) > 1))
              throw new Error(`Jury status must start below the shared name row at frame ${frame}`);
            const [jury, rest] = audit.winnerRoster;
            if (width >= 1280 && jury && rest && (rest.heading.left <= jury.heading.left
              || Math.abs(rest.heading.top - jury.heading.top) > 1 || Math.abs(rest.heading.height - jury.heading.height) > 1
              || Math.abs(rest.firstImage.top - jury.firstImage.top) > 1 || Math.abs(rest.firstImage.height - jury.firstImage.height) > 1))
              throw new Error(`The jury and rest of the cast must share a heading and portrait row at frame ${frame}`);
            if (width === 390 && jury && rest && (Math.abs(jury.heading.left - rest.heading.left) > 1 || rest.heading.top <= jury.firstImage.bottom))
              throw new Error(`The portrait jury and rest of the cast must stack at frame ${frame}`);
            const text = preparedCues[index]!.speech?.text;
            if (text && (!audit.winnerRecap?.text.trim() || audit.winnerRecap.pages > text.split(/\s+/).length))
              throw new Error(`The winner recap needs readable pages at frame ${frame}`);
          } else if (audit.winnerMembers.length > 0) {
            throw new Error(`The standings leaked into the neighboring shot at frame ${frame}`);
          }
        }
        if (formalSpeech) {
          const cue = preparedCues[cueIndexAt(timeline,(frame+manifestRange.fromFrame)*1000/fps)]!;
          const audit = frameAudits[0] as {formalLabel?:string;visibleCopy?:string};
          const beat = cue.picture.kind === "influence" ? cue.picture.beat : null;
          const expected = beat && "speech" in beat ? beat.speech?.formalLabel : undefined;
          if (audit.formalLabel) observedFormalLabels.add(audit.formalLabel);
          if (audit.formalLabel && (audit.formalLabel !== expected || !audit.visibleCopy || !cue.speech?.text.includes(audit.visibleCopy.trim())))
            throw new Error(`Wrong formal caption or copy at frame ${frame}`);
        }
        if (item.name.startsWith("format-result-")) {
          const picture = preparedCues[cueIndexAt(timeline,frame*1000/fps)]!.picture;
          const combined = picture.kind === "influence" && picture.beat?.kind === "house-result";
          const audit = frameAudits[0] as {houseResult?:{copy:string;players:number}};
          if (combined ? !audit.houseResult?.copy.trim() || !audit.houseResult.players : audit.houseResult !== undefined)
            throw new Error(`Wrong result and caption composition at ${item.name} frame ${frame}`);
        }
        if (lesson || formatCue?.repeatPick) {
          const audit = frameAudits[0] as {walkthrough?:number; announcement?:string};
          if (lesson) {
            const elapsedMs = sampleTiming(timeline[0]!, frame*1000/fps).elapsedMs;
            const active = lesson.findIndex(({endMs}) => elapsedMs < endMs);
            const expected = active === -1 ? lesson.length-1 : active;
            if (audit.walkthrough !== expected) throw new Error(`Wrong walkthrough shot at frame ${frame}`);
          } else if (audit.announcement !== formatCue!.formatId || audit.walkthrough !== undefined) throw new Error("Repeat pick taught the rules again");
        }
        if (huddleEntrance && frame*1000/fps < huddleEntrance) {
          const audit = frameAudits[0] as {roomLabel:boolean;visibleCopy?:string};
          if (!audit.roomLabel || audit.visibleCopy) throw new Error(`Huddle room must appear alone before thinking at frame ${frame}`);
        }
        if (packEntrance) {
          const ms = frame*1000/fps, index = cueIndexAt(timeline,ms);
          const sample = sampleTiming(timeline[index]!,ms);
          const audit = frameAudits[0] as {wolfForms: string[] | null; visibleCopy?: string};
          const forms = index === 0 && sample.elapsedMs < packEntrance
            ? [0,1].map(wolf => wolfTransformationFrame(sample.elapsedMs,wolf,manifest.reducedMotion).wolf ? "wolf" : "original") : null;
          if (JSON.stringify(audit.wolfForms) !== JSON.stringify(forms) || forms && audit.visibleCopy)
            throw new Error(`Unexpected pack entrance or premature dialogue at frame ${frame}`);
        }
        if (nomineeTiebreakParity) {
          const audit = frameAudits[0] as {
            twoNamesPortraits?: {id: string; cue?: string; rect: DOMRect}[];
            nomineeSelection?: {
              chooserArt?: DOMRect;
              cameraTransform: string;
              foregroundTransform: string;
              thinkingBubble: DOMRect | null;
              thinkingOpacity: number;
              selectedCount: number;
            } | null;
            elimination?: {
              stage: boolean;
              exited: string | null;
              portraitFilter: string | null;
              soloPortraitRect: DOMRect | null;
              overlayRect: DOMRect | null;
              overlayOpacity: number;
            };
          };
          if (item.name.startsWith("elimination-exit-") && audit.elimination?.soloPortraitRect) {
            const cueIndex = cueIndexAt(timeline, frame * 1000 / fps);
            const currentCue = preparedCues[cueIndex]!;
            const cueRole = currentCue.picture.kind === "thinking"
              ? "thinking"
              : currentCue.picture.kind === "influence" && currentCue.picture.beat?.kind === "portrait"
                ? "farewell"
                : currentCue.picture.kind === "influence" && currentCue.picture.beat?.kind === "house-result"
                  ? "post-house"
                  : "announcement";
            if (cueRole !== "thinking") {
              const rect = audit.elimination.soloPortraitRect;
              observedExitPortraitRects.set(cueRole, {left: rect.left, top: rect.top, width: rect.width, height: rect.height});
            }
            if (cueRole === "announcement" && audit.elimination.exited !== "false") {
              throw new Error(`Exit announcement should stay full color before farewell at frame ${frame}`);
            }
            if (cueRole === "post-house") {
              if (audit.elimination.exited !== "true") throw new Error(`Post-farewell House results must mark player exited at frame ${frame}`);
              const elapsedInCue = frame * 1000 / fps - timeline[cueIndex]!.startMs;
              if (elapsedInCue >= 500 && !audit.elimination.portraitFilter?.includes("grayscale")) {
                throw new Error(`Post-farewell exited player did not gray out at frame ${frame}: ${audit.elimination.portraitFilter}`);
              }
            }
          }
          if (item.name === "two-names-resolution-sequence" && audit.twoNamesPortraits?.length === 2) {
            const cueName = audit.twoNamesPortraits[0]!.cue ?? "";
            observedTwoNamesByCue.set(cueName, audit.twoNamesPortraits.map(entry => ({
              top: entry.rect.top, height: entry.rect.height, bottom: entry.rect.bottom,
            })));
          }
          if (item.name.startsWith("tiebreak-thinking-")) {
            const currentCue = preparedCues[cueIndexAt(timeline, frame * 1000 / fps)]!;
            if (!audit.nomineeSelection) throw new Error(`Missing NomineeSelection stage at ${item.name} ${width}×${height} frame ${frame}`);
            if (currentCue.picture.kind === "thinking") {
              if (audit.nomineeSelection.selectedCount !== 0) throw new Error(`Tiebreak thinking revealed a selected nominee at frame ${frame}`);
              const bubble = audit.nomineeSelection.thinkingBubble;
              if (bubble && audit.nomineeSelection.thinkingOpacity > 0.5) {
                if (width >= 640 || height < 340 && width >= height) {
                  if (bubble.left < width * 0.35) throw new Error(`Desktop/landscape tiebreak thought bubble did not open beside left chooser at ${width}×${height}: ${JSON.stringify(bubble)}`);
                } else {
                  if (bubble.top < height * 0.4) throw new Error(`Mobile portrait tiebreak thought bubble did not open below top chooser at ${width}×${height}: ${JSON.stringify(bubble)}`);
                }
              }
            }
          }
        }
        const meanDifference=difference(await pixels(paths.viewer),await pixels(paths.export));
        results.push({name:item.name,width,height,frame,meanDifference,exportHash:sha256(await readFile(paths.export)),...paths});
        await writeFile(join(output,"comparison.json"),JSON.stringify({source:proofSource,frames:results},null,2));
        if(meanDifference>1) throw new Error(`Viewer/export mismatch: ${item.name} ${width} frame ${frame}: ${meanDifference}`);
        for(const {view,composition} of studio) {
          const path=`${prefix}-${frame}-studio-${view}.png`;
          await renderStill({serveUrl,composition,inputProps:{...inputProps,view,studioScale},frame,output:path,imageFormat:"png",puppeteerInstance:browser,timeoutInMilliseconds:60000});
          let referenceExportPath = paths.export;
          let actualStudioPath = path;
          const studioW = studioScale ? Math.round(width * studioScale) : width;
          const studioH = studioScale ? Math.round(height * studioScale) : height;
          if (studioScale) {
            referenceExportPath = join(scratch, `export-scaled-${studioW}x${studioH}.png`);
            actualStudioPath = join(scratch, `studio-cropped-${view}-${studioW}x${studioH}.png`);
            await runProcess("ffmpeg",["-y","-v","error","-i",paths.export,"-vf",`scale=${studioW}:${studioH}:flags=area`,referenceExportPath]);
            await runProcess("ffmpeg",["-y","-v","error","-i",path,"-vf",`crop=${studioW}:${studioH}:0:0`,actualStudioPath]);
          }
          const delta=difference(await pixels(referenceExportPath),await pixels(actualStudioPath));
          studioResults.push({name:item.name,width:studioW,height:studioH,frame,view,meanDifference:delta,path});
          const studioTolerance = studioScale ? 5 : 1;
          if(delta>studioTolerance) throw new Error(`Studio ${view} mismatch: ${item.name} ${width} (scale=${studioScale ?? 1}) frame ${frame}: ${delta}`);
        }
      }
      if (nomineeTiebreakParity && (item.name === "elimination-exit-sequence" || item.name === "elimination-exit-no-thinking")) {
        const announcement = observedExitPortraitRects.get("announcement");
        const farewell = observedExitPortraitRects.get("farewell");
        const postHouse = observedExitPortraitRects.get("post-house");
        if (!announcement || !farewell || !postHouse) {
          throw new Error(`Missing exit sequence portrait measurements at ${width}×${height}: ${JSON.stringify([...observedExitPortraitRects.keys()])}`);
        }
        for (const [label, rect] of [["farewell", farewell], ["post-house", postHouse]] as const) {
          if (
            Math.abs(announcement.left - rect.left) > 1
            || Math.abs(announcement.top - rect.top) > 1
            || Math.abs(announcement.width - rect.width) > 1
            || Math.abs(announcement.height - rect.height) > 1
          ) {
            throw new Error(`Exiting player full-body resized/shifted between announcement and ${label} at ${width}×${height}: ${JSON.stringify({announcement, [label]: rect})}`);
          }
        }
      }
      if (nomineeTiebreakParity && item.name === "two-names-resolution-sequence") {
        const agg = observedTwoNamesByCue.get("format_aggregate");
        const elim = observedTwoNamesByCue.get("format_elimination");
        if (!agg || !elim) throw new Error(`Did not observe both format_aggregate and format_elimination portraits for ${width}×${height}`);
        for (let i = 0; i < 2; i++) {
          if (Math.abs(agg[i]!.top - elim[i]!.top) > 1 || Math.abs(agg[i]!.height - elim[i]!.height) > 1 || Math.abs(agg[i]!.bottom - elim[i]!.bottom) > 1) {
            throw new Error(`Two Names nominee portrait dropped between format_aggregate and format_elimination at ${width}×${height}: ${JSON.stringify({agg: agg[i], elim: elim[i]})}`);
          }
        }
      }
      if((item.name.startsWith("format-huddle-large") || item.name === "format-huddle-six-thought" || item.name === "format-huddle-five") && expectedCast.some(player=>!observedCast.has(player.id))) throw new Error(`Not every huddle member appeared: ${[...observedCast].join(", ")}`);
      if(["composed-real-lobby","composed-real-lobby-recorded","composed-real-mingle"].includes(item.name) && roomCast.some(player=>!observedCast.has(player.id))) throw new Error(`Not every real room member appeared: ${[...observedCast].join(", ")}`);
      if(item.name.startsWith("influence-winner") && winnerBeat(item.cue)?.standings.some(player=>!observedWinnerCast.has(player.id))) throw new Error(`Not every winner-scene cast member appeared: ${[...observedWinnerCast].join(", ")}`);
      if((item.name.startsWith("format-huddle-large") || item.name === "format-huddle-six-thought") && (observedRoomPages.size !== expectedRoomPages || observedDialoguePages.size !== expectedDialoguePages))
        throw new Error(`Not every huddle page appeared: room ${observedRoomPages.size}/${expectedRoomPages}, dialogue ${observedDialoguePages.size}/${expectedDialoguePages}`);
      pageCoverage.push({name:item.name,width,height,expectedDialoguePages,observedDialoguePages:[...observedDialoguePages],samples});
      await writeFile(join(output,"page-coverage.json"),JSON.stringify(pageCoverage,null,2));
      if (expectedDialoguePages > 0 && (item.name === "page-werewolf-ballot" || item.name.startsWith("hunter-") || item.name.startsWith("pack-") || item.name.startsWith("lone-wolf-") || item.name.startsWith("composed-") || item.name.startsWith("diary-")) && observedDialoguePages.size !== expectedDialoguePages)
        throw new Error(`Not every measured dialogue page appeared: ${observedDialoguePages.size}/${expectedDialoguePages}`);
      // Verify random-access stability independently of prior React/browser state.
      if (process.env.COMPOSED_ROOM_PARITY === "1" || packEntrance || formalSpeech || rangeParity || winnerPlacements || diaryRoomParity) await resetComparisonBrowser();
      for(const frame of samples.toReversed()) {
        const path=join(scratch,"reverse.png");
        const winnerAudit = (data: {winnerMembers?:unknown;winnerHeadings?:unknown;winnerRecap?:unknown;winnerLayout?:unknown}) =>
          JSON.stringify([data.winnerMembers,data.winnerHeadings,data.winnerRecap,data.winnerLayout]);
        let reverseAudit: string | undefined;
        await renderStill({serveUrl,composition:exported,inputProps,frame,output:path,imageFormat:"png",puppeteerInstance:browser,
          ...(winnerPlacements && {onArtifact: (artifact: {filename:string;content:string|Uint8Array}) => {
            if (artifact.filename.startsWith("format-audit-"))
              reverseAudit = winnerAudit(JSON.parse(typeof artifact.content === "string" ? artifact.content : new TextDecoder().decode(artifact.content)));
          }})});
        if (winnerPlacements) {
          const [forward] = JSON.parse(await readFile(`${prefix}-${frame}-audit.json`,"utf8"));
          if (winnerAudit(forward) !== reverseAudit) throw new Error(`Reverse seek changed the standings or recap at frame ${frame}`);
        }
        const expected = results.find(row=>row.name===item.name && row.width===width && row.frame===frame)!;
        if (sha256(await readFile(path)) !== expected.exportHash) {
          const reverse = `${prefix}-${frame}-reverse.png`;
          await cp(path,reverse);
          const delta = difference(await pixels(expected.export),await pixels(reverse));
          // Headless Chrome can rasterize a few glyphs differently after a fresh
          // browser launch. Require exact visible DOM content and bound the pixel delta.
          if ((!winnerPlacements && !dialogLayout && !diaryRoomParity && !nomineeTiebreakParity) || delta > .15)
            throw new Error(`Reverse-order render mismatch: ${item.name} ${width}×${height} frame ${frame}, difference ${delta}`);
          winnerReverseDifferences.push({name:item.name,width,height,frame,meanDifference:delta,tolerance:.15,path:reverse});
        }
      }
      if (formalSpeech) for (const cue of preparedCues) {
        const beat = cue.picture.kind === "influence" ? cue.picture.beat : null;
        if (beat && "speech" in beat && beat.speech?.formalLabel && !observedFormalLabels.has(beat.speech.formalLabel))
          throw new Error(`Missing rendered formal speech label: ${beat.speech.formalLabel}`);
      }
      const resultCase = item.name.startsWith("format-result-");
      const encodeWalkthrough = process.env.FORMAT_WALKTHROUGH_PARITY === "1" && ["format-rules", "format-rules-two-names", "format-rules-even-votes", "format-rules-repeat"].includes(item.name);
      const encodeWinnerGallery = (width === 1280 || width === 390) && item.name === "influence-winner-recap";
      const encodeDiaryRoom = diaryRoomParity && width === 640 && ["diary-standard-question", "diary-standard-answer", "diary-standard-question-recorded", "diary-standard-sequence", "diary-visual-question", "diary-visual-answer"].includes(item.name);
      const encodeNomineeTiebreak = nomineeTiebreakParity && (width === 640 || width === 390) && ["two-names-resolution-sequence", "tiebreak-thinking-sequence", "tiebreak-thinking-fullbody", "elimination-exit-sequence", "elimination-exit-no-thinking"].includes(item.name);
      if (encodeWinnerGallery || encodeDiaryRoom || encodeNomineeTiebreak || packEntrance && width === 360 || (dialogLayout && (width === 640 || width === 390) && ["dialog-formal-speech", "dialog-werewolf-ballot", "dialog-werewolf-intro", "dialog-safety-chain-speech"].includes(item.name)) || width===640 && (item.name.startsWith("influence-winner-recap") || formalSpeech || rangeParity || resultCase || encodeWalkthrough || item.name.startsWith("format-huddle-published") || (process.env.COMPOSED_ROOM_PARITY === "1" && ["composed-room-handoff","composed-phase-handoff","composed-intro-sequence","composed-intro-thought","composed-real-lobby","composed-real-lobby-recorded","composed-lobby-fallback","composed-lobby-fallback-thought","composed-lobby-short","composed-lobby-short-thought","composed-large-reduced","composed-hunter-held-omniscient","composed-camera-sequence","composed-eight","composed-eight-thought","composed-thought","composed-pair-recorded","composed-werewolf-omniscient","composed-pack-thought"].includes(item.name)) || process.env.HUNTER_PARITY === "1" || process.env.PACK_STRATEGY_PARITY === "1" || suppliedCases || ["page-werewolf-ballot",...(!winnerPlacements || winnerAudio ? ["influence-winner"] : []),"format-menu","format-selection-sequence","format-mingle","format-huddle-thought","format-huddle-large-recorded","format-huddle-large-thought-recorded","chain-0","winner-mystery-vote"].includes(item.name))) {
        const recorded = item.name.endsWith("-recorded");
        const losslessFrames = item.name.startsWith("influence-winner-recap") || formalSpeech || rangeParity || resultCase || item.name.startsWith("composed-") || dialogLayout || encodeDiaryRoom || encodeNomineeTiebreak || dawnClawSamples.length > 0;
        if (process.env.COMPOSED_ROOM_PARITY === "1" || encodeDiaryRoom || encodeNomineeTiebreak) await resetComparisonBrowser();
        const galleryEndFrame = Math.min(exported.durationInFrames - 1, fps * 6 - 1);
        const boundedClip = encodeWinnerGallery || item.name === "composed-real-lobby-recorded";
        await renderMedia({serveUrl,composition:exported,inputProps,codec:"h264",imageFormat:losslessFrames ? "png" : undefined,crf:item.name === "influence-winner" || losslessFrames ? 10 : undefined,audioCodec:"aac",muted:!recorded && !winnerAudio,outputLocation:`${prefix}.mp4`,concurrency:dialogLayout || encodeDiaryRoom || encodeNomineeTiebreak ? 1 : 2,puppeteerInstance:browser,
          ...(boundedClip && {frameRange:[0,galleryEndFrame]})});
        if (dialogLayout || encodeDiaryRoom || encodeNomineeTiebreak) await resetComparisonBrowser();
        for(const frame of samples.filter(frame=>!boundedClip || frame <= galleryEndFrame)) {
          const encoded=`${prefix}-${frame}-encoded.png`;
          await runProcess("ffmpeg",["-y","-v","error","-i",`${prefix}.mp4`,"-vf",`select=eq(n\\,${frame})`,"-frames:v","1",encoded]);
          const meanDifference=difference(await pixels(`${prefix}-${frame}-viewer.png`),await pixels(encoded));
          encodedResults.push({name:item.name,frame,meanDifference,video:`${prefix}.mp4`});
          if(meanDifference>4) throw new Error(`Encoded/viewer mismatch: ${item.name}: ${meanDifference}`);
        }
        if (recorded) {
          const pcm = async(path:string,destination:string,startMs=0,durationMs=2000) => {
            await runProcess("ffmpeg",["-y","-v","error","-ss",String(startMs/1000),"-i",path,"-t",String(durationMs/1000),"-ar","2000","-ac","1","-f","f32le",destination]);
            const buffer=await readFile(destination);return new Float32Array(buffer.buffer.slice(buffer.byteOffset,buffer.byteOffset+buffer.byteLength));
          };
          if (item.range) {
            const mediaMeta = await probe(`${prefix}.mp4`);
            const videoStream = mediaMeta.streams.find(stream => stream.codec_type === "video");
            const audioStream = mediaMeta.streams.find(stream => stream.codec_type === "audio" && stream.codec_name === "aac");
            const expectedSeconds = rangeDuration / fps;
            if (!videoStream || videoStream.codec_name !== "h264" || Math.abs(Number(videoStream.duration) - expectedSeconds) > 1 / fps + .02)
              throw new Error(`Range encoded video duration mismatch: got ${videoStream?.duration}s, expected ${expectedSeconds}s`);
            if (!audioStream) throw new Error(`Range encoded video is missing AAC audio stream`);
            const rangeStartMs = (manifestRange.fromFrame * 1000) / fps;
            const rangeEndMs = (manifestRange.untilFrame * 1000) / fps;
            const overlappingSpeech = manifest.audio.clips.filter(clip => clip.purpose === "speech" && clip.endMs > rangeStartMs && clip.startMs < rangeEndMs);
            if (!overlappingSpeech.length) throw new Error(`Range fixture ${item.name} must overlap at least one speech recording`);
            for (const [clipIndex, clip] of overlappingSpeech.entries()) {
              const clippedStartMs = Math.max(clip.startMs, rangeStartMs);
              const clippedEndMs = Math.min(clip.endMs, rangeEndMs);
              const clippedDurationMs = clippedEndMs - clippedStartMs;
              const sourceOffsetMs = clippedStartMs - clip.startMs;
              const encodedOffsetMs = clippedStartMs - rangeStartMs;
              const expected=await pcm(join(serveUrl,"assets/format-context-voice.wav"),join(scratch,`expected-range-${clipIndex}.pcm`),sourceOffsetMs,clippedDurationMs);
              const actual=await pcm(`${prefix}.mp4`,join(scratch,`actual-range-${clipIndex}.pcm`),encodedOffsetMs,clippedDurationMs);
              const alignment=compareRecordingPcm(expected,Array.from(actual),2000,50);
              if(alignment.correlation<.97 || alignment.relativeError>.28) throw new Error(`Range recorded audio differs for clip ${clipIndex}: ${JSON.stringify({alignment,sourceOffsetMs,encodedOffsetMs,clippedDurationMs})}`);
              audioResults.push({name:`${item.name}:clip-${clipIndex}`,alignment});
            }
          } else {
            const expected=await pcm(join(serveUrl,"assets/format-context-voice.wav"),join(scratch,"expected.pcm"));
            const actual=await pcm(`${prefix}.mp4`,join(scratch,"actual.pcm"),timeline[0]!.recording!.startMs);
            const alignment=compareRecordingPcm(expected,Array.from(actual),2000,50);
            if(alignment.correlation<.98 || alignment.relativeError>.25) throw new Error(`Recorded audio differs: ${JSON.stringify(alignment)}`);
            audioResults.push({name:item.name,alignment});
          }
        }
        if (winnerAudio && musicPath) {
          for (const startMs of [2000, 25000]) {
            const pcm = async(path:string,destination:string) => {
              await runProcess("ffmpeg",["-y","-v","error","-ss",String(startMs/1000),"-i",path,"-t","3","-ar","48000","-ac","1","-f","f32le",destination]);
              const buffer=await readFile(destination);return new Float32Array(buffer.buffer.slice(buffer.byteOffset,buffer.byteOffset+buffer.byteLength));
            };
            const source=await pcm(musicPath,join(scratch,"winner-source.pcm"));
            const actual=await pcm(`${prefix}.mp4`,join(scratch,"winner-audio.pcm"));
            // Compare at the score's native sample rate; coarse resampling changes
            // phase and underestimates correlation for complex stereo music.
            const alignment=compareRecordingPcm(Float32Array.from(source,value=>value*.3),Array.from(actual),48000,50);
            if(alignment.correlation<.96 || alignment.relativeError>.35) throw new Error(`Winner music differs at ${startMs}ms: ${JSON.stringify(alignment)}`);
            audioResults.push({name:item.name,startMs,alignment});
          }
        }
      }
      console.log(`Verified ${item.name} ${width}×${height}`);
    }
    if (process.env.FORMAT_CONTEXT_CASE === "influence-winner" && process.env.WINNER_AUDIO !== "1") {
      const winnerIndex=winnerSequence.indexOf(winnerCue);
      if (winnerIndex < 1) throw new Error("Missing the winner's preceding ballot");
      const cues=winnerSequence.slice(0,winnerIndex+1).filter(cue=>cue.picture.kind === "influence" && cue.picture.cue.source === "endgame"), width=640, height=360, fps=30;
      if (cues.length < 2) throw new Error("Missing the jury ballot sequence");
      const profile=parseTimingProfile({ending:{holdMs:0}}), timeline=compileTiming(cues.map(cue=>cue.timing),profile,fps);
      let manifest:ReplayManifest={schema:"house.replay-export",version:2,game:{id:"fixture",slug:"influence-winner-sequence",kind:"influence"},width,height,fps,reducedMotion:false,thinking:false,profile,cues,timeline,assets:{},staticFiles:{},boundary:{},audio:compileAudio(cues,timeline,{},profile,false),range:{fromFrame:0,untilFrame:timeline.at(-1)!.endFrame},revision:"fixture",dirty:true};
      const preparation={manifest,reference:cues[0]!,references:cues,prepare:true};
      const measuring=await selectComposition({serveUrl,id:"Export",inputProps:preparation,puppeteerInstance:browser});
      const layouts:NonNullable<ReplayManifest["layouts"]>={}, pages:NonNullable<ReplayManifest["pages"]>={};
      await renderFrames({serveUrl,composition:measuring,inputProps:preparation,outputDir:join(scratch,"sequence-measure"),imageFormat:"none",concurrency:1,puppeteerInstance:browser,onStart:()=>{},onFrameUpdate:()=>{},onArtifact:artifact=>{const data=JSON.parse(typeof artifact.content === "string" ? artifact.content : new TextDecoder().decode(artifact.content));Object.assign(layouts,data.layouts);Object.assign(pages,data.pages);}});
      manifest={...manifest,layouts,pages};
      await writeFile(join(output,"influence-winner-sequence.manifest.json"),JSON.stringify(manifest,null,2));
      const inputProps={manifest,reference:cues[0]!,references:cues};
      const exported=await selectComposition({serveUrl,id:"Export",inputProps,puppeteerInstance:browser});
      const viewer=await selectComposition({serveUrl,id:"Viewer",inputProps,puppeteerInstance:browser});
      const studio=await Promise.all(["source","cut"].map(async view=>({view,composition:await selectComposition({serveUrl,id:view === "source" ? "StudioSource" : "StudioCut",inputProps:{...inputProps,view},puppeteerInstance:browser})})));
      const boundary=timeline.at(-1)!.startFrame;
      const samples=[0,...timeline.slice(1).flatMap(cue=>[Math.max(0,cue.startFrame-1),cue.startFrame]),Math.min(boundary+75,manifest.range.untilFrame-1),manifest.range.untilFrame-1];
      for (const frame of [...new Set(samples)]) {
        const prefix=join(output,`influence-winner-sequence-${frame}`), viewerPath=`${prefix}-viewer.png`, exportPath=`${prefix}-export.png`;
        await renderStill({serveUrl,composition:viewer,inputProps,frame,output:viewerPath,imageFormat:"png",puppeteerInstance:browser});
        await renderStill({serveUrl,composition:exported,inputProps,frame,output:exportPath,imageFormat:"png",puppeteerInstance:browser});
        const delta=difference(await pixels(viewerPath),await pixels(exportPath));
        if(delta>1) throw new Error(`Winner sequence viewer/export mismatch at ${frame}: ${delta}`);
        for (const {view,composition} of studio) {
          const path=`${prefix}-studio-${view}.png`;
          await renderStill({serveUrl,composition,inputProps:{...inputProps,view},frame,output:path,imageFormat:"png",puppeteerInstance:browser,timeoutInMilliseconds:60000});
          const studioDelta=difference(await pixels(exportPath),await pixels(path));
          if(studioDelta>1) throw new Error(`Winner sequence Studio ${view} mismatch at ${frame}: ${studioDelta}`);
          sequenceResults.push({frame,view,meanDifference:studioDelta,path,viewer:viewerPath,export:exportPath});
        }
      }
      console.log("Verified ballot-to-winner sequence and handoff");
    }
  } finally {await browser.close({silent:true});}
  await writeFile(join(output,"comparison.json"),JSON.stringify({source:proofSource,reverseOrder:true,frames:results,studio:studioResults,encoded:encodedResults,audio:audioResults,sequence:sequenceResults,
    ...(process.env.WINNER_PLACEMENT_PARITY === "1" && {winnerReverseDifferences})},null,2));
  console.log(`Saved ${results.length} comparisons and ${new Set(encodedResults.map(row=>row.video)).size} fresh videos: ${output}`);
} finally {await rm(scratch,{recursive:true,force:true});}
