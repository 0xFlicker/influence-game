import {expect, test} from "bun:test";
import {portraitRoomDurationMs, portraitRoomPage, portraitRoomPageCount, portraitRoomNameProgress} from "../app/games/[slug]/components/portrait-room-pagination";
import {buildClassicPresentationCues} from "../app/games/[slug]/components/influence-replay-cues";
import {buildStoryScenes} from "../app/games/[slug]/components/house-story";
import {sceneSpeechDurationMs} from "../app/games/[slug]/components/scene-speech-timing";
import {compileTiming, parseTimingProfile, sampleTiming} from "../lib/replay-export/timing";
import {buildExportCues} from "../lib/replay-export/cues";
import type {TranscriptEntry} from "../lib/api";

test("guest names finish inside their own cast page while the speaker keeps the shared clock",()=>{
  expect(portraitRoomNameProgress(.375,0,2,false)).toBe(.75);
  expect(portraitRoomNameProgress(.875,1,2,false)).toBe(.75);
  expect(portraitRoomNameProgress(.875,1,2,true)).toBe(.875);
  expect(portraitRoomNameProgress(.5,0,2,false)).toBe(1);
  expect(portraitRoomNameProgress(.5,1,2,false)).toBe(0);
});

test("legacy portrait-only large social rooms hold cast pages without audio and sample identically on reverse seek", () => {
  const members = Array.from({length:11},(_,index)=>`p${index}`);
  const message:TranscriptEntry = {id:1,entrySequence:1,firstDurableEventSequence:5,gameId:"g",round:1,phase:"FORMAT_MINGLE",scope:"huddle",
    fromPlayerId:"p0",speakerPlayerId:"p0",fromPlayerName:"P0",toPlayerIds:members.slice(1),text:"A short promise.",timestamp:1,
    allianceSession:{sessionId:"s",allianceId:"a",memberIds:members}};
  const cue = buildClassicPresentationCues(buildStoryScenes([message]),[])[0]!;
  const pages = portraitRoomPageCount(members.length);
  expect(pages).toBe(4);
  expect(portraitRoomPageCount(5)).toBe(2);
  expect(portraitRoomPageCount(4)).toBe(1);
  expect(cue.baseDurationMs).toBe(portraitRoomDurationMs(message.text,members.length));
  expect(cue.minimumDurationMs).toBeUndefined();
  expect(cue.minimumThinkingMs).toBeUndefined();
  expect(cue.readingHold).toBeUndefined();
  const times = Array.from({length:pages},(_,index)=>650+(cue.baseDurationMs-1050)*(index+.5)/pages);
  expect(times.map(time=>portraitRoomPage(time,cue.baseDurationMs,members.length))).toEqual([0,1,2,3]);
  expect(times.toReversed().map(time=>portraitRoomPage(time,cue.baseDurationMs,members.length))).toEqual([3,2,1,0]);
});

test("recorded speech and thinking end with the audio in large social rooms without dead silence", () => {
  const players = Array.from({length:11},(_,index)=>({id:`p${index}`,name:`Player ${index}`,persona:"",status:"alive" as const,shielded:false}));
  const members = players.map(player => player.id);
  const message:TranscriptEntry = {id:1,entrySequence:1,firstDurableEventSequence:5,gameId:"g",round:1,phase:"FORMAT_MINGLE",scope:"huddle",
    fromPlayerId:"p0",speakerPlayerId:"p0",fromPlayerName:"Player 0",toPlayerIds:members.slice(1),text:"A short promise.",thinking:"A short thought.",timestamp:1,
    allianceSession:{sessionId:"s",allianceId:"a",memberIds:members}};
  // Portrait-only game (no full bodies): text-only keeps cast-page baseDurationMs, but audio governs reading/thinking.
  const portraitExport = buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players},messages:[message],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[]}}).find(row=>row.speech?.text===message.text)!;
  expect(portraitExport.timing.baseDurationMs).toBe(portraitRoomDurationMs(message.text,members.length));
  expect(portraitExport.timing.minimumDurationMs).toBeUndefined();
  expect(portraitExport.timing.minimumThinkingMs).toBeUndefined();
  expect(portraitExport.timing.readingHold).toBeUndefined();
  const [speech,thought] = compileTiming([
    {...portraitExport.timing,recording:{assetId:"voice",durationMs:2000}},
    {key:"thought",kind:"thinking",baseDurationMs:1,speech:null,thinking:"A short thought.",minimumThinkingMs:portraitExport.timing.minimumThinkingMs,recording:{assetId:"thought-voice",durationMs:2000}},
  ],parseTimingProfile({}),30);
  expect(speech!.speech!.hideAtMs - speech!.speech!.readAtMs).toBe(2000);
  expect(speech!.endMs - speech!.startMs).toBe(650 + 200 + 2000 + 200 + 400);
  // Source content time still progresses across the full portrait-room range so cast and text pages finish with audio.
  const mid = sampleTiming(speech!, speech!.startMs + speech!.speech!.readAtMs + 1000).elapsedMs;
  expect(mid).toBeCloseTo((850 + (portraitExport.timing.baseDurationMs - 600)) / 2, 1);
  expect(thought!.thought!.hideAtMs - thought!.thought!.readAtMs).toBe(2000);
});

test("composed-room large Lobby and Mingle cues use normal speech timing without cast-page holds in viewer and exports",()=>{
  const players=Array.from({length:12},(_,index)=>({id:`p${index}`,name:`Player ${index}`,persona:"",status:"alive" as const,shielded:false}));
  const fullBodies=Object.fromEntries(players.map(player=>[player.id,"/body.png"]));
  const lobby:TranscriptEntry={id:1,entrySequence:1,gameId:"g",round:1,phase:"LOBBY",scope:"public",speakerPlayerId:"p0",fromPlayerId:"p0",fromPlayerName:"Player 0",toPlayerIds:[],text:"Yes.",thinking:"Listen.",timestamp:1};
  const huddle:TranscriptEntry={id:2,entrySequence:2,gameId:"g",round:1,phase:"MINGLE",scope:"huddle",speakerPlayerId:"p0",fromPlayerId:"p0",fromPlayerName:"Player 0",toPlayerIds:players.slice(1).map(p=>p.id),text:"We stick together.",thinking:"Stay sharp.",timestamp:2,
    allianceSession:{sessionId:"s",allianceId:"a",memberIds:players.map(p=>p.id)}};
  const messages=[lobby,huddle];
  const viewer=buildClassicPresentationCues(buildStoryScenes(messages),[],players,{composeRooms:true,gameKernel:"classic",messages});
  const exported=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players},messages,frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies}});
  for (const message of messages) {
    const cue=viewer.find(row=>row.key===`classic:${message.entrySequence}:done`)!;
    expect(cue.baseDurationMs).toBe(sceneSpeechDurationMs(message.text));
    expect(cue.minimumDurationMs).toBeUndefined();
    expect(cue.minimumThinkingMs).toBeUndefined();
    expect(cue.readingHold).toBeUndefined();
    const exp=exported.find(row=>row.speech?.text===message.text)!;
    expect(exp.timing.baseDurationMs).toBe(cue.baseDurationMs);
    expect(exp.timing.minimumDurationMs).toBeUndefined();
    expect(exp.timing.minimumThinkingMs).toBeUndefined();
    expect(exp.timing.readingHold).toBeUndefined();
    const [timeline]=compileTiming([{...exp.timing,recording:{assetId:"voice",durationMs:1800},thinking:"Listen.",thinkingRecording:{assetId:"thought",durationMs:1500}}],parseTimingProfile({}),30);
    expect(timeline!.thought!.hideAtMs - timeline!.thought!.readAtMs).toBe(1500);
    expect(timeline!.speech!.hideAtMs - timeline!.speech!.readAtMs).toBe(1800);
  }
});

test("portrait-only and mixed-art games keep original Lobby timing in viewer and exports",()=>{
 const players=Array.from({length:12},(_,index)=>({id:`p${index}`,name:`P${index}`,persona:"",status:"alive" as const,shielded:false}));
 const message:TranscriptEntry={id:1,entrySequence:1,gameId:"g",round:1,phase:"LOBBY",scope:"public",speakerPlayerId:"p0",fromPlayerId:"p0",fromPlayerName:"P0",toPlayerIds:[],text:"Yes.",thinking:"Listen.",timestamp:1};
 const viewer=buildClassicPresentationCues(buildStoryScenes([message]),[],players)[0]!;
 expect(viewer.baseDurationMs).toBeLessThan(5000);
 expect(viewer.minimumDurationMs).toBeUndefined();expect(viewer.minimumThinkingMs).toBeUndefined();expect(viewer.readingHold).toBeUndefined();
 for(const fullBodies of [{},Object.fromEntries(players.slice(0,-1).map(player=>[player.id,"/body.png"]))]){
  const cue=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players},messages:[message],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies}}).find(row=>row.speech?.text===message.text)!;
  expect(cue.previousRoomSpeakerId).toBeUndefined();
  expect(cue.timing.baseDurationMs).toBe(viewer.baseDurationMs);expect(cue.timing.minimumDurationMs).toBeUndefined();expect(cue.timing.minimumThinkingMs).toBeUndefined();
  if(cue.picture.kind!=="influence" || cue.picture.beat?.kind!=="portrait-room")throw new Error("Expected the original portrait room");
  expect(cue.picture.beat.participants.every(player=>!player.fullBodyReferenceUrl)).toBe(true);
 }
});

test("a huddle with complete room artwork still keeps portraits when another frozen contestant lacks a body",()=>{
 const players=Array.from({length:12},(_,index)=>({id:`p${index}`,name:`P${index}`,persona:"",status:"alive" as const,shielded:false}));
 const message:TranscriptEntry={id:1,entrySequence:1,gameId:"g",round:1,phase:"MINGLE",scope:"huddle",speakerPlayerId:"p0",fromPlayerId:"p0",fromPlayerName:"P0",toPlayerIds:["p1","p2","p3"],text:"Let us talk.",timestamp:1};
 const cue=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players},messages:[message],frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies:Object.fromEntries(players.slice(0,-1).map(player=>[player.id,"/body.png"]))}}).find(row=>row.speech?.text===message.text)!;
 if(cue.picture.kind!=="influence" || cue.picture.beat?.kind!=="portrait-room")throw new Error("Expected the original portrait room");
 expect(cue.picture.beat.participants).toHaveLength(4);
 expect(cue.picture.beat.participants.every(player=>!player.fullBodyReferenceUrl)).toBe(true);
});

test("historical full-body Lobby pictures still use the prefix cast rather than final standings",()=>{
 const players=Array.from({length:12},(_,index)=>({id:`p${index}`,name:`Contestant ${index+100}`,persona:"",status:index<2 ? "alive" as const : "eliminated" as const,shielded:false}));
 const opening:TranscriptEntry={id:1,entrySequence:1,gameId:"g",round:1,phase:"LOBBY",scope:"public",speakerPlayerId:"p0",fromPlayerId:"p0",fromPlayerName:"P0",toPlayerIds:[],text:"Yes.",thinking:"Listen.",timestamp:1};
 const exit:TranscriptEntry={...opening,id:2,entrySequence:2,phase:"REVEAL",scope:"system",speakerPlayerId:null,fromPlayerId:null,text:"ELIMINATED: Contestant 111",timestamp:2};
 const later:TranscriptEntry={...opening,id:3,entrySequence:3,round:2,timestamp:3};
 const messages=[opening,exit,later],fullBodies=Object.fromEntries(players.map(player=>[player.id,"/body.png"]));
 const viewer=buildClassicPresentationCues(buildStoryScenes(messages),[],players,{composeRooms:true,gameKernel:"classic",messages});
 const exported=buildExportCues({kind:"influence",game:{id:"g",slug:"g",status:"completed",gameKernel:"classic",players},messages,frames:[],thoughts:{},visual:{enabled:false,status:null,portraits:{},scenes:[],fullBodies}}).filter(row=>row.speech?.text==="Yes.");
 for(const [index,count]of [12,11].entries()) {
  const cue=viewer.find(cue=>cue.round===index+1 && cue.phase==="LOBBY")!;
  expect(cue.baseDurationMs).toBe(sceneSpeechDurationMs("Yes."));
  expect(cue.minimumThinkingMs).toBeUndefined();
  expect(exported[index]!.timing.baseDurationMs).toBe(cue.baseDurationMs);
  const picture=exported[index]!.picture;if(picture.kind!=="influence" || picture.beat?.kind!=="portrait-room")throw new Error("Expected historical Lobby");
  expect(picture.beat.participants).toHaveLength(count);
  if(index===1){expect(picture.beat.participants.map(player=>player.id)).not.toContain("p11");expect(picture.beat.participants.map(player=>player.id)).toContain("p1");}
 }
 const format=buildClassicPresentationCues(buildStoryScenes(messages),[],players,{composeRooms:true,gameKernel:"format",messages});
 expect(format.find(cue=>cue.phase==="LOBBY")!.minimumThinkingMs).toBeUndefined();
});
