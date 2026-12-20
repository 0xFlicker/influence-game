import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import type {SceneMoment} from "@influence/engine/competitions/scene";
import {puzzlerNarratorText} from "@influence/engine/puzzler/narrator-text";
import type {RenderInput} from "@influence/engine/render-job";
import {resolveProductionMomentIds,type ProductionCatalog,type ProductionMoment} from "@influence/engine/production-moments";
import {loadProductionReplaySource,type ProductionSnapshot} from "./production-source";
import {bindInfluenceProductionPresentation,bindWerewolfProductionPresentation} from "./production-presentation";
import {collectFreezableUrls,ReplayAssets,runWithConcurrency,sha256,snapshotStageArt} from "./assets";
import {compileAudio} from "./audio";
import {attachGeneratedAudio,recordingIdentity} from "./generated-audio";
import {compilePresentation,type PresentationMoment} from "./presentation";
import {rendererProvenance} from "./provenance";
import {compileTiming} from "./timing";
import {clampPresentationRange,validateManifest,type ReplayManifest} from "./manifest";
import type {PuzzlerSource} from "../puzzler-api";
import {buildPuzzlerExportCues,type PuzzlerAudioClipEntry} from "../../components/games/puzzler/puzzler-cues";

interface PuzzlerProductionPage {
  snapshot: {
    gameId: string;
    gameKind: "puzzler";
    audience: "public" | "omniscient";
    thinking: boolean;
    throughEventSequence: number;
    sourceDigest?: string;
    sourceHash: string;
  };
  status: string;
  puzzlerSource: PuzzlerSource;
  catalog: ProductionCatalog;
}

function decodePuzzlerProductionPage(
  raw: Record<string, unknown>,
  descriptor: Extract<RenderInput, {preparation: unknown}>["preparation"]["descriptor"],
  thinking: boolean,
): PuzzlerProductionPage {
  if (raw.status !== "completed") throw new Error("Frozen render requires a completed source");
  const snapshot = raw.snapshot as PuzzlerProductionPage["snapshot"] | undefined;
  const catalog = raw.catalog as ProductionCatalog | undefined;
  const puzzlerSource = raw.puzzlerSource as PuzzlerSource | undefined;
  if (
    !snapshot || typeof snapshot !== "object" ||
    snapshot.gameId !== descriptor.gameId ||
    snapshot.gameKind !== "puzzler" ||
    snapshot.audience !== descriptor.audience ||
    snapshot.thinking !== thinking ||
    typeof snapshot.sourceHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(snapshot.sourceHash) ||
    snapshot.sourceHash !== descriptor.sourceSnapshot.sourceHash ||
    typeof snapshot.throughEventSequence !== "number" ||
    !Number.isSafeInteger(snapshot.throughEventSequence) ||
    snapshot.throughEventSequence < 1
  ) throw new Error("Invalid production source snapshot");
  if (
    !catalog || typeof catalog !== "object" ||
    catalog.gameId !== descriptor.gameId ||
    catalog.gameKind !== "puzzler" ||
    catalog.audience !== descriptor.audience ||
    !Array.isArray(catalog.moments)
  ) throw new Error("Source does not match this editing scope");
  if (
    !puzzlerSource || typeof puzzlerSource !== "object" ||
    puzzlerSource.gameId !== descriptor.gameId ||
    !Array.isArray(puzzlerSource.moments) ||
    !Array.isArray(puzzlerSource.seats)
  ) throw new Error("Missing Puzzler production source");
  if (
    typeof descriptor.sourceSnapshot.sourceDigest === "string" &&
    puzzlerSource.sourceDigest !== descriptor.sourceSnapshot.sourceDigest
  ) throw new Error("Production source snapshot changed");
  if (descriptor.audience === "public") {
    if (thinking) throw new Error("Public Puzzler audience cannot include private thinking");
    if (puzzlerSource.audience.kind !== "public") throw new Error("Source does not match this editing scope");
  } else if (puzzlerSource.audience.kind === "public") {
    throw new Error("Source does not match this editing scope");
  }
  return { snapshot, status: raw.status, puzzlerSource, catalog };
}

function puzzlerRecordingIdentity(
  moment: ProductionMoment,
  sceneMoment: SceneMoment,
  seatNames: ReadonlyMap<string, string>,
): { messageId: string; speakerId: string | null; text: string } | null {
  if (moment.kind === "thinking") {
    const text = sceneMoment.thinking?.text.trim() ?? "";
    const speakerId = sceneMoment.thinking?.actorId ?? moment.actorId ?? null;
    return text && speakerId ? { messageId: moment.id, speakerId, text } : null;
  }
  if (moment.kind === "speech") {
    const text = sceneMoment.speech?.text.trim() ?? "";
    const speakerId = sceneMoment.speech?.speakerId ?? moment.actorId ?? null;
    return text && speakerId ? { messageId: moment.id, speakerId, text } : null;
  }
  const text = puzzlerNarratorText(sceneMoment, seatNames);
  return text ? { messageId: moment.id, speakerId: null, text } : null;
}

async function preparePuzzlerSelectedReplay(
  input: Extract<RenderInput, {preparation: unknown}>["preparation"],
  thinking: boolean,
  directory: string,
  webRoot: string,
  api: URL,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<ReplayManifest> {
  const { descriptor } = input;
  const page = decodePuzzlerProductionPage(input.source, descriptor, thinking);
  const resolvedMoments = resolveProductionMomentIds(page.catalog, descriptor.momentIds);
  const selectedIds = resolvedMoments.map(moment => moment.id);
  if (selectedIds.length !== descriptor.momentIds.length || selectedIds.some((id, index) => id !== descriptor.momentIds[index])) {
    throw new Error("Frozen selection order changed");
  }
  if (!thinking && resolvedMoments.some(moment => moment.kind === "thinking")) {
    throw new Error("Frozen selection includes unauthorized thinking");
  }

  const assets = new ReplayAssets(directory, join(webRoot, "public"), api, signal, undefined, fetcher);
  const resolvedById = new Map(resolvedMoments.map(moment => [moment.id, moment]));
  const sceneMomentsById = new Map(page.puzzlerSource.moments.map(moment => [moment.id, moment]));
  const seatNames = new Map(page.puzzlerSource.seats.map(seat => [seat.id, seat.name]));
  const clipsByMomentId = new Map(input.audio?.clips.map(clip => [clip.momentId, clip]));
  const audioClips: Record<string, PuzzlerAudioClipEntry> = {};

  await assets.prefetchUrls(
    descriptor.recordings.flatMap(recording => {
      if (!recording.versionId) return [];
      const clip = clipsByMomentId.get(recording.momentId);
      return clip ? [clip.url] : [];
    }),
  );

  await runWithConcurrency(
    descriptor.recordings,
    10,
    async (recording, _index, workerSignal) => {
      workerSignal.throwIfAborted();
      const prodMoment = resolvedById.get(recording.momentId);
      const sceneMoment = prodMoment?.source.kind === "puzzler-moment"
        ? sceneMomentsById.get(prodMoment.source.momentId)
        : undefined;
      const identity = prodMoment && sceneMoment
        ? puzzlerRecordingIdentity(prodMoment, sceneMoment, seatNames)
        : null;

      if (recording.versionId) {
        const clip = clipsByMomentId.get(recording.momentId);
        if (!clip) throw new Error("Frozen audio version is unavailable for this audience");
        if (!identity || identity.speakerId !== clip.speakerId || sha256(identity.text) !== clip.textHash) {
          throw new Error("Generated audio text or speaker changed");
        }
        if (
          recording.versionId !== clip.versionId ||
          recording.sha256 !== clip.sha256 ||
          recording.textHash !== clip.textHash ||
          recording.speakerId !== clip.speakerId ||
          recording.durationMs !== clip.durationMs
        ) throw new Error("Frozen audio version changed");
        const key = await assets.cache(clip.url, false, {
          sha256: clip.sha256,
          durationMs: clip.durationMs,
        }, workerSignal);
        workerSignal.throwIfAborted();
        const asset = assets.table[key]!;
        if (
          asset.sha256 !== clip.sha256 ||
          asset.mediaType !== "audio" ||
          !asset.durationMs ||
          Math.abs(asset.durationMs - clip.durationMs) > 250
        ) {
          throw new Error("Generated audio failed integrity validation");
        }
        audioClips[recording.momentId] = {
          assetId: key,
          durationMs: clip.durationMs,
          ...(recording.alignment ? { alignment: recording.alignment } : {}),
        };
      } else {
        if (
          !identity ||
          identity.speakerId !== recording.speakerId ||
          identity.messageId !== recording.messageId ||
          sha256(identity.text) !== recording.textHash
        ) throw new Error("Imported recording identity changed");
        const key = await assets.cache(join(directory, `assets/${recording.sha256}`), true, undefined, workerSignal);
        workerSignal.throwIfAborted();
        const asset = assets.table[key]!;
        if (asset.sha256 !== recording.sha256 || asset.mediaType !== "audio" || !asset.durationMs || Math.abs(asset.durationMs - recording.durationMs) > 50) {
          throw new Error("Imported recording failed integrity validation");
        }
        audioClips[recording.momentId] = {
          assetId: key,
          durationMs: recording.durationMs,
          ...(recording.alignment ? { alignment: recording.alignment } : {}),
        };
      }
    },
    signal,
  );

  const { width, height, fps, profile, music, volume, reducedMotion, boardMode } = descriptor.settings;
  const rawCues = buildPuzzlerExportCues(page.puzzlerSource, {
    selectedIds,
    // Studio catalog models thinking as explicit `:thinking` entries in `selectedIds`;
    // never attach inline thinking for moments whose `:thinking` entry was omitted.
    thinking: false,
    boardMode: boardMode ?? "auto",
    audioManifest: Object.keys(audioClips).length > 0 ? { clips: audioClips } : null,
  });
  const cuesWithMusic = rawCues.map(cue => ({ ...cue, music: music ? cue.music : null }));
  await assets.prefetch(collectFreezableUrls(cuesWithMusic), 10);
  const frozenCues = [];
  for (const cue of cuesWithMusic) {
    frozenCues.push(await assets.freeze(cue));
  }

  const catalogIds = new Set(page.catalog.moments.map(moment => moment.id));
  const cueKeys = new Set(frozenCues.map(cue => cue.timing.key));
  const overrides = Object.fromEntries(
    Object.entries(profile.overrides).flatMap(([key, value]) => {
      if (!catalogIds.has(key) && !cueKeys.has(key)) throw new Error(`Unresolved timing override: ${key}`);
      return cueKeys.has(key) ? [[key, value] as const] : [];
    }),
  );
  const compiledProfile = { ...profile, overrides };
  const timeline = compileTiming(frozenCues.map(cue => cue.timing), compiledProfile, fps);
  const audio = compileAudio(frozenCues, timeline, assets.table, compiledProfile, music, volume);
  const audience = descriptor.audience === "public" ? ("public" as const) : ("omniscient" as const);
  const hasThinking = frozenCues.some(
    cue =>
      cue.timing.kind === "thinking" ||
      Boolean(cue.timing.thinking) ||
      (cue.picture.kind === "puzzler" && Boolean(cue.picture.thoughtOnly)),
  );
  const manifest: ReplayManifest = {
    schema: "house.replay-export",
    version: 2,
    game: {
      id: page.puzzlerSource.gameId,
      slug: page.puzzlerSource.gameId,
      kind: "puzzler",
      audience,
    },
    width,
    height,
    fps,
    reducedMotion,
    profile: compiledProfile,
    thinking: hasThinking,
    cues: frozenCues,
    timeline,
    audio,
    assets: assets.table,
    staticFiles: await snapshotStageArt(join(webRoot, "public"), directory),
    boundary: {
      sourceHash: page.snapshot.sourceHash,
      selectionHash: descriptor.hash,
      eventSequence: page.snapshot.throughEventSequence,
    },
    range: clampPresentationRange(
      Math.max(1, Math.ceil((audio.durationMs * fps) / 1000)),
      descriptor.settings.range,
    ),
    ...(await rendererProvenance(join(webRoot, "../.."))),
  };
  validateManifest(manifest);
  signal.throwIfAborted();
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  return manifest;
}

/** The assigned worker uses the same source binder, audio validation and compiler as local export. */
export async function prepareSelectedReplay(input:Extract<RenderInput,{preparation:unknown}>["preparation"],directory:string,webRoot:string,api:URL,signal:AbortSignal,fetcher:typeof fetch) {
  const {descriptor}=input,thinking=typeof descriptor.sourceSnapshot.thinking==="boolean"?descriptor.sourceSnapshot.thinking:descriptor.selection.thinking;
  if(descriptor.gameKind==="puzzler")return preparePuzzlerSelectedReplay(input,thinking,directory,webRoot,api,signal,fetcher);
  const loaded=await loadProductionReplaySource(async<T>()=>input.source as T,{gameId:descriptor.gameId,gameKind:descriptor.gameKind,
    audience:descriptor.audience,thinking,snapshot:descriptor.sourceSnapshot as ProductionSnapshot});
  if(loaded.status!=="completed")throw new Error("Frozen render requires a completed source");
  const source=loaded.source;
  if(source.kind==="puzzler")throw new Error("Puzzler selections must use the Puzzler preparation path");
  if(source.kind==="werewolf"&&descriptor.copy.title!==undefined)source.title=descriptor.copy.title;
  const moments=source.kind==="werewolf"?await bindWerewolfProductionPresentation({source,catalog:loaded.catalog,provenance:loaded.provenance,thoughts:loaded.thoughts})
    :await bindInfluenceProductionPresentation({source,catalog:loaded.catalog,thoughts:loaded.acceptedThoughts});
  const selectedIds=resolveProductionMomentIds(loaded.catalog,descriptor.momentIds).map(m=>m.id);
  if(selectedIds.some((id,index)=>id!==descriptor.momentIds[index]))throw new Error("Frozen selection order changed");
  const selected=new Set(selectedIds),assets=new ReplayAssets(directory,join(webRoot,"public"),api,signal,undefined,fetcher);
  let selectedMoments=moments.filter(m=>selected.has(m.id));
  await assets.prefetchUrls(input.audio?.clips.map(clip => clip.url) ?? []);
  const attached=await attachGeneratedAudio({source:selectedMoments,selectedIds,publication:input.audio,hash:sha256,frozen:descriptor.recordings,signal,
    asset:async(clip,clipSignal)=>{const key=await assets.cache(clip.url,false,{sha256:clip.sha256,durationMs:clip.durationMs},clipSignal);return assets.table[key]!;}});
  selectedMoments=attached.source;
  for(const recording of descriptor.recordings.filter(r=>!r.versionId)) {
    const moment=selectedMoments.find(m=>m.id===recording.momentId),candidates=moment?.segments.filter(c=>recordingIdentity(c))??[];
    const cue=candidates[0],identity=cue&&recordingIdentity(cue);
    if(!moment||candidates.length!==1||!identity||identity.speakerId!==recording.speakerId||identity.messageId!==recording.messageId||sha256(identity.text)!==recording.textHash)throw new Error("Imported recording identity changed");
    const key=await assets.cache(join(directory,`assets/${recording.sha256}`),true),asset=assets.table[key]!;
    if(asset.sha256!==recording.sha256||asset.mediaType!=="audio"||!asset.durationMs||Math.abs(asset.durationMs-recording.durationMs)>50)throw new Error("Imported recording failed integrity validation");
    moment.segments=moment.segments.map(c=>c===cue?{...c,timing:{...c.timing,recording:{assetId:key,durationMs:recording.durationMs}},...(recording.alignment?{alignment:recording.alignment}:{})}:c);
  }
  const {width,height,fps,profile,music,volume,reducedMotion,range}=descriptor.settings;
  const momentsWithMusic=selectedMoments.map(moment=>({
    ...moment,
    segments:moment.segments.map(cue=>({...cue,music:music?cue.music:null})),
  }));
  await assets.prefetch(collectFreezableUrls(momentsWithMusic),10);
  const frozen:PresentationMoment[]=[];
  for(const moment of momentsWithMusic) {
    const segments=[];for(const cue of moment.segments)segments.push(await assets.freeze(cue));
    frozen.push({...moment,segments});
  }
  const byId=new Map(frozen.map(m=>[m.id,m]));
  const compiled=compilePresentation({source:moments.map(m=>byId.get(m.id)??{id:m.id,segments:[]}),selectedIds,profile,fps,assets:assets.table,music,volume,range});
  const game=source.kind==="werewolf"?{id:source.windows[0]!.gameId,slug:source.windows[0]!.slug,kind:source.kind,audience:source.windows[0]!.audience}
    :{id:source.game.id,slug:source.game.slug,kind:source.kind};
  const totalFrames=Math.ceil(compiled.audio.durationMs*fps/1000);
  const manifest:ReplayManifest={schema:"house.replay-export",version:2,game,width,height,fps,reducedMotion,profile,
    thinking:compiled.cues.some(c=>c.picture.kind==="thinking"),cues:compiled.cues,timeline:compiled.timeline,audio:compiled.audio,assets:assets.table,
    staticFiles:await snapshotStageArt(join(webRoot,"public"),directory),boundary:{sourceHash:loaded.snapshot.sourceHash,selectionHash:descriptor.hash,
      eventSequence:loaded.snapshot.throughEventSequence,...(loaded.snapshot.throughCursor!==undefined?{cursor:loaded.snapshot.throughCursor}:{})},
    range:compiled.range??clampPresentationRange(totalFrames,range),...await rendererProvenance(join(webRoot,"../.."))};
  validateManifest(manifest);signal.throwIfAborted();await writeFile(join(directory,"manifest.json"),JSON.stringify(manifest));return manifest;
}
