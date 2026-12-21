import {createHash} from "node:crypto";
import {PRODUCTION_LABELS,PRODUCTION_MOMENT_KINDS,decodeProductionSelection,resolveProductionMomentIds,selectProductionMoments,validateProductionTags,type ProductionCatalog,type ProductionMoment} from "@influence/engine/production-moments";
import {productionReviewPath} from "@influence/engine/production-moments/review";
import {stableProductionJson} from "@influence/engine/production-moments/export";
import type {DrizzleDB} from "../db/index.js";
import {getPermissionsForUser} from "../db/rbac.js";
import {completeProductionSource,productionGame,productionOptions,type EditorialSource} from "./production-editorial-source.js";
import {loadPuzzlerSceneSourceForProduction} from "./puzzler/production-source.js";
import {productionMomentContent} from "./production-moment-content.js";
import {AnnotationConflict,readMomentAnnotations,replaceMomentAnnotation,type MomentAnnotation} from "./production-annotations.js";
import {readAudioPublication} from "./audio-publication.js";
import {sha256StableJson} from "./stable-hash.js";
import {HOUSE_PAGE_BYTES} from "./house-read-cursor.js";
import {validateEditorialInput,type EditorialToolName} from "../game-mcp/production-editorial-contracts.js";

export interface ProducerMomentDisplayMeta {
  chapterLabel?: string;
  roundLabel?: string;
  phase?: string;
  roomName?: string;
  subtypeLabel?: string;
  summary?: string;
}

function humanizeToken(raw: string): string {
  return raw
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

function resolveInfluencePlayerName(source: EditorialSource, playerId: string | null | undefined): string | null {
  if (!playerId || "window" in source || "puzzlerSource" in source) return null;
  return source.game.players.find(p => p.id === playerId)?.name ?? null;
}

function formatInfluenceCountsSummary(
  source: EditorialSource,
  counts: Record<string, number> | undefined,
): string | null {
  if (!counts) return null;
  const entries = Object.entries(counts)
    .filter(([, count]) => typeof count === "number" && count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return null;
  return entries
    .slice(0, 4)
    .map(([id, count]) => `${resolveInfluencePlayerName(source, id) ?? id.slice(0, 8)} ${count}`)
    .join(", ");
}

function formatVotesMapSummary(
  source: EditorialSource,
  votes: Record<string, string> | undefined,
): string | null {
  if (!votes) return null;
  const counts: Record<string, number> = {};
  for (const targetId of Object.values(votes)) {
    if (typeof targetId === "string" && targetId) {
      counts[targetId] = (counts[targetId] ?? 0) + 1;
    }
  }
  return formatInfluenceCountsSummary(source, counts);
}

function buildSubtypeLabel(moment: ProductionMoment): string | undefined {
  const part = moment.part;
  if (part.kind === "influence-presentation") {
    const p = part.presentation;
    switch (p.kind) {
      case "ballot_tally": {
        const purpose = humanizeToken(p.purpose);
        const suffix = p.juryTiebreaker ? " (Jury Tiebreak)" : p.revote ? " (Revote)" : "";
        return `${purpose} Tally${suffix}`;
      }
      case "empowered_tally": return "Empowered Result";
      case "empowered_tie": return "Empower Tie";
      case "empower_ballot": return p.revote ? "Empower Revote" : "Empower Ballot";
      case "format_menu": return "Format Menu";
      case "format_selected": return p.stage === "rules_reveal" ? "Format Rules" : "Format Selected";
      case "format_roll_call": return "Format Ballot";
      case "format_aggregate": return "Format Tally Result";
      case "format_tiebreak": return "Format Tiebreak";
      case "format_deciding_vote": return "Deciding Vote";
      case "format_elimination": return "Format Elimination";
      case "safety_bounce_started": return "Safety Bounce Start";
      case "safety_bounce_pointer": return "Safety Bounce Pass";
      case "two_names_empowered_intro": return "Two Names Intro";
      case "two_names_initial_names": return "Two Names Nominated";
      case "two_names_override_draw": return "Override Draw";
      case "two_names_mingle_complete": return "Two Names Mingle";
      case "two_names_override_declined": return "Override Declined";
      case "two_names_override_removed": return "Override Used";
      case "two_names_replacement": return "Replacement Name";
      case "two_names_plea": return "Final Plea";
      case "endgame_ballot": return p.juryTiebreaker ? "Jury Tiebreak Ballot" : "Endgame Ballot";
      case "endgame_elimination": return "Tribunal Elimination";
      case "endgame_winner": return "Winner Crowned";
    }
  }
  if (part.kind === "night-speech") return `Night ${humanizeToken(part.action)}`;
  if (part.kind === "ballot") {
    const suffix = part.juryTiebreaker ? " (Jury Tiebreak)" : part.revote ? " (Revote)" : "";
    return `${humanizeToken(part.purpose)} Ballot${suffix}`;
  }
  if (part.kind === "opening") return "Episode Opening";
  if (part.kind === "bridge") return "Scene Transition";
  if (part.kind === "thinking") return "Private Thinking";
  if (part.kind === "speech") {
    if (moment.purpose === "retrospective") return "Postgame Reflection";
    if (moment.chapter?.phase === "DIARY_ROOM") return "Diary Room";
    return "Speech";
  }
  return humanizeToken(part.kind);
}

function formatSignedNet(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function formatPolarityAggregateSummary(
  source: EditorialSource,
  agg: {
    nets: Record<string, number>;
    savesReceived: Record<string, number>;
    eliminateReceived: Record<string, number>;
  },
): string | null {
  const playerIds = [...new Set([
    ...Object.keys(agg.nets),
    ...Object.keys(agg.savesReceived),
    ...Object.keys(agg.eliminateReceived),
  ])];
  if (playerIds.length === 0) return null;
  playerIds.sort((a, b) => (agg.nets[a] ?? 0) - (agg.nets[b] ?? 0));
  return playerIds
    .slice(0, 4)
    .map(id => {
      const name = resolveInfluencePlayerName(source, id) ?? id.slice(0, 8);
      const net = agg.nets[id] ?? 0;
      const saves = agg.savesReceived[id] ?? 0;
      const elims = agg.eliminateReceived[id] ?? 0;
      return `${name} ${formatSignedNet(net)} (+${saves}/-${elims})`;
    })
    .join(", ");
}

function buildCanonicalSummary(
  source: EditorialSource,
  moment: ProductionMoment,
  text: string | null,
): string | undefined {
  if (text) return undefined;
  if (moment.part.kind === "opening") return "Episode opening slate and cast introduction";
  if (moment.part.kind === "bridge") return "Transition between scenes";
  if ("window" in source || "puzzlerSource" in source) return undefined;
  if (moment.source.kind !== "influence-event") return undefined;
  const eventSequence = moment.source.eventSequence;
  const frame = source.frames.find(row => row.sequence === eventSequence);
  const event = frame?.viewerDecisionEvent;
  if (!event) return undefined;
  const presentation =
    moment.part.kind === "influence-presentation" ? moment.part.presentation : null;

  // Individual ballot moments share resolution events with later tallies/eliminations:
  // never leak downstream tally, tiebreak, elimination, or winner outcomes into a ballot beat.
  if (
    moment.kind === "ballot"
    || presentation?.kind === "empower_ballot"
    || presentation?.kind === "format_roll_call"
    || presentation?.kind === "endgame_ballot"
  ) {
    return undefined;
  }

  switch (event.type) {
    case "vote.empower_tally_resolved": {
      const tallyStr = formatInfluenceCountsSummary(source, event.payload.counts);
      if (event.payload.tied && event.payload.tied.length > 1) {
        const tiedNames = event.payload.tied.map(id => resolveInfluencePlayerName(source, id) ?? id).join(" & ");
        return tallyStr ? `Tie: ${tiedNames} (${tallyStr})` : `Tie: ${tiedNames}`;
      }
      if (presentation?.kind === "ballot_tally") {
        return tallyStr ? `Empower tally: ${tallyStr}` : "Empower tally";
      }
      if (presentation?.kind === "empowered_tally" || presentation?.kind === "empowered_tie") {
        const winner = resolveInfluencePlayerName(source, event.payload.empowered) ?? event.payload.empowered;
        return tallyStr ? `${winner} empowered (${tallyStr})` : `${winner} empowered`;
      }
      return undefined;
    }
    case "vote.empowered_set": {
      if (presentation?.kind === "ballot_tally") {
        return presentation.revote ? "Empower revote tally" : "Empower tally";
      }
      if (presentation?.kind === "empowered_tally") {
        const winner = resolveInfluencePlayerName(source, event.payload.empowered) ?? event.payload.empowered;
        return `${winner} empowered (${humanizeToken(event.payload.method)})`;
      }
      return undefined;
    }
    case "format.menu_offered": {
      const empowered = resolveInfluencePlayerName(source, event.payload.empoweredId) ?? "Empowered";
      const formats = event.payload.offeredFormatIds.map(humanizeToken).join(" vs ");
      return `${empowered} offered ${formats}`;
    }
    case "format.selected": {
      const empowered = resolveInfluencePlayerName(source, event.payload.empoweredId) ?? "Empowered";
      return `${empowered} selected ${humanizeToken(event.payload.formatId)}`;
    }
    case "format.two_names_setup": {
      const empowered = resolveInfluencePlayerName(source, event.payload.empoweredId) ?? "Empowered";
      if (presentation?.kind === "two_names_empowered_intro") {
        return `${empowered} introduces Two Names`;
      }
      if (presentation?.kind === "two_names_initial_names") {
        const noms = event.payload.initialNomineeIds.map(id => resolveInfluencePlayerName(source, id) ?? id).join(" & ");
        return `${empowered} nominated ${noms}`;
      }
      if (presentation?.kind === "two_names_override_draw") {
        const holder = resolveInfluencePlayerName(source, event.payload.overrideHolderId) ?? event.payload.overrideHolderId;
        return `${holder} drew the override`;
      }
      const noms = event.payload.initialNomineeIds.map(id => resolveInfluencePlayerName(source, id) ?? id).join(" & ");
      return `${empowered} nominated ${noms}`;
    }
    case "format.two_names_override_declined": {
      const holder = resolveInfluencePlayerName(source, event.payload.overrideHolderId) ?? event.payload.overrideHolderId;
      return `${holder} declined the override`;
    }
    case "format.two_names_override_used": {
      const holder = resolveInfluencePlayerName(source, event.payload.overrideHolderId) ?? event.payload.overrideHolderId;
      const removed = resolveInfluencePlayerName(source, event.payload.removedNomineeId) ?? event.payload.removedNomineeId;
      return `${holder} removed ${removed} from the block`;
    }
    case "format.two_names_replacement_named": {
      const empowered = resolveInfluencePlayerName(source, event.payload.empoweredId) ?? "Empowered";
      const replacement = resolveInfluencePlayerName(source, event.payload.replacementNomineeId) ?? event.payload.replacementNomineeId;
      return `${empowered} named ${replacement} as replacement`;
    }
    case "format.safety_bounce_started": {
      const starter = resolveInfluencePlayerName(source, event.payload.starterId) ?? event.payload.starterId;
      return `Safety Bounce starts with ${starter}`;
    }
    case "format.safety_bounce_pointer": {
      const actor = resolveInfluencePlayerName(source, event.payload.actorId) ?? event.payload.actorId;
      const target = resolveInfluencePlayerName(source, event.payload.targetId) ?? event.payload.targetId;
      return `${actor} pointed to ${target} (${event.payload.classification})`;
    }
    case "format.resolved": {
      const { formatId, eliminatedId, tiedPlayerIds, tiebreakerId, aggregate } = event.payload;
      const formatName = humanizeToken(formatId);
      const tallyStr =
        aggregate.capability === "sealed_polarity"
          ? formatPolarityAggregateSummary(source, aggregate)
          : aggregate.capability === "public_chain"
            ? formatInfluenceCountsSummary(source, aggregate.voteTotals)
            : formatInfluenceCountsSummary(source, aggregate.totals);

      if (presentation?.kind === "ballot_tally" || presentation?.kind === "format_aggregate") {
        if (tiedPlayerIds.length > 1) {
          const tiedNames = tiedPlayerIds.map(id => resolveInfluencePlayerName(source, id) ?? id).join(" & ");
          return tallyStr ? `${formatName} tie: ${tiedNames} (${tallyStr})` : `${formatName} tie: ${tiedNames}`;
        }
        return tallyStr ? `${formatName} tally: ${tallyStr}` : `${formatName} tally`;
      }
      if (presentation?.kind === "format_tiebreak") {
        const breaker = resolveInfluencePlayerName(source, tiebreakerId) ?? "Empowered";
        const tiedNames = tiedPlayerIds.map(id => resolveInfluencePlayerName(source, id) ?? id).join(" & ");
        return tiedNames ? `${breaker} breaks tie between ${tiedNames}` : `${breaker} breaks the tie`;
      }
      if (presentation?.kind === "format_deciding_vote") {
        const breaker = resolveInfluencePlayerName(source, tiebreakerId);
        return breaker ? `Deciding vote by ${breaker}` : `${formatName} deciding vote`;
      }
      if (presentation?.kind === "format_elimination") {
        const elim = resolveInfluencePlayerName(source, eliminatedId) ?? eliminatedId;
        return tallyStr ? `${formatName}: ${elim} eliminated (${tallyStr})` : `${formatName}: ${elim} eliminated`;
      }
      return undefined;
    }
    case "endgame.elimination_resolved": {
      const stage = event.payload.stage ? humanizeToken(event.payload.stage) : "Endgame";
      if (presentation?.kind === "ballot_tally") {
        const isJury = presentation.juryTiebreaker;
        const voteMap = isJury ? event.payload.juryTiebreakerVotes : event.payload.votes;
        const tallyStr = formatVotesMapSummary(source, voteMap);
        const prefix = isJury ? `${stage} jury tiebreak tally` : `${stage} tally`;
        return tallyStr ? `${prefix}: ${tallyStr}` : prefix;
      }
      if (presentation?.kind === "endgame_elimination") {
        const elim = resolveInfluencePlayerName(source, event.payload.eliminatedId) ?? event.payload.eliminatedId;
        const hasJuryVotes = Object.keys(event.payload.juryTiebreakerVotes ?? {}).length > 0;
        const tallyStr = formatVotesMapSummary(
          source,
          hasJuryVotes ? event.payload.juryTiebreakerVotes : event.payload.votes,
        );
        return tallyStr ? `${stage}: ${elim} eliminated (${tallyStr})` : `${stage}: ${elim} eliminated`;
      }
      return undefined;
    }
    case "jury.winner_determined": {
      const winner = resolveInfluencePlayerName(source, event.payload.winnerId) ?? event.payload.winnerId;
      const tallyStr = formatVotesMapSummary(source, event.payload.votes);
      if (presentation?.kind === "ballot_tally") {
        return tallyStr ? `Jury tally: ${tallyStr}` : "Jury tally";
      }
      if (presentation?.kind === "endgame_winner") {
        return tallyStr ? `${winner} crowned winner (${tallyStr})` : `${winner} crowned winner`;
      }
      return undefined;
    }
    case "council.elimination_resolved": {
      const elim = resolveInfluencePlayerName(source, event.payload.eliminated) ?? event.payload.eliminated;
      const tallyStr = formatVotesMapSummary(source, event.payload.tally?.votes);
      return tallyStr ? `${elim} eliminated (${tallyStr})` : `${elim} eliminated`;
    }
    case "player.eliminated": {
      return `${event.payload.playerName} eliminated`;
    }
    default:
      return undefined;
  }
}

export function buildMomentDisplayMeta(
  source: EditorialSource,
  moment: ProductionMoment,
  text: string | null,
): ProducerMomentDisplayMeta {
  const chapter = moment.chapter;
  const roundLabel = chapter
    ? (chapter.unit === "day" ? `Day ${chapter.index}` : `R${chapter.index}`)
    : undefined;
  const subtypeLabel = buildSubtypeLabel(moment);
  const summary = buildCanonicalSummary(source, moment, text);
  return {
    ...(chapter?.label ? { chapterLabel: chapter.label } : {}),
    ...(roundLabel ? { roundLabel } : {}),
    ...(chapter?.phase ? { phase: chapter.phase } : {}),
    ...(chapter?.roomId ? { roomName: chapter.roomId } : {}),
    ...(subtypeLabel ? { subtypeLabel } : {}),
    ...(summary ? { summary } : {}),
  };
}

class EditorialError extends Error {
  constructor(readonly status:"invalid_input"|"invalid_cursor"|"selection_changed"|"source_unavailable"|"oversized_entry"|"unavailable",message:string,readonly studioPath:string|null=null){super(message);}
}
const fail=(status:EditorialError["status"],message:string,path:string|null=null):never=>{throw new EditorialError(status,message,path);};
const path=(gameId:string,audience:string,thinking:boolean,momentId?:string)=>`/admin/production/games/${encodeURIComponent(gameId)}?${new URLSearchParams({audience,thinking:thinking ? "on":"off",...(momentId ? {moment:momentId}:{})})}`;
function errorResult(error:unknown) {
  const e=error instanceof EditorialError ? error:new EditorialError("source_unavailable",error instanceof Error ? error.message:"Production source unavailable");
  return {version:1,status:e.status,message:e.message,studioPath:e.studioPath};
}
function cursorOffset(token:unknown,binding:string,fingerprint?:string):number {
  if (token===undefined) return 0;
  let cursor:Record<string,unknown>;
  try {cursor=JSON.parse(Buffer.from(String(token),"base64url").toString("utf8"));} catch {return fail("invalid_cursor","Invalid cursor; restart the read");}
  if(!cursor || Object.keys(cursor).sort().join()!=="binding,fingerprint,offset,version" || cursor.version!==1 || cursor.binding!==binding || !Number.isSafeInteger(cursor.offset) || Number(cursor.offset)<0) return fail("invalid_cursor","Cursor does not match the pinned source and filters; restart the read");
  if(cursor.fingerprint!==(fingerprint ?? null)) return fail("selection_changed","This cut changed while paging; restart its preview");
  return Number(cursor.offset);
}
function row(source:EditorialSource,moment:ProductionMoment,annotation:MomentAnnotation|undefined,thinking:boolean) {
  const content=productionMomentContent(source,moment);
  return {momentId:moment.id,kind:moment.kind,actorId:moment.actorId ?? null,actorName:content.actorName,sourceKey:moment.sourceKey,
    eventSequence:"eventSequence" in moment.source ? moment.source.eventSequence:null,transcriptId:moment.source.kind==="influence-transcript" ? moment.source.transcriptId:null,
    order:{...moment.order,semantic:moment.semanticOrder},text:content.text,tags:annotation?.tags ?? {},revision:annotation?.revision ?? 0,
    studioPath:path(source.catalog.gameId,source.catalog.audience,thinking,moment.id)};
}
/** Current role is required even when reached through an authenticated HTTP route. */
export async function productionEditorial(db:DrizzleDB,userId:string,name:EditorialToolName,input:unknown):Promise<Record<string,unknown>> {
  const { payload } = await productionEditorialWithMeta(db, userId, name, input);
  return payload;
}

export async function productionEditorialWithMeta(
  db:DrizzleDB,
  userId:string,
  name:EditorialToolName,
  input:unknown,
):Promise<{payload:Record<string,unknown>;momentMeta?:Record<string,ProducerMomentDisplayMeta>}> {
  let momentMeta:Record<string,ProducerMomentDisplayMeta>|undefined;
  try {
    try {validateEditorialInput(name,input);} catch(error){return {payload:fail("invalid_input",(error as Error).message)};}
    const args=input as Record<string,unknown>;
    let roles:string[];
    let permissions:string[];
    try {
      const access = await getPermissionsForUser(db,userId);
      roles = access.roles;
      permissions = access.permissions;
    } catch {return {payload:fail("unavailable","Production authorization is temporarily unavailable")};}
    const isProducer = roles.includes("producer");
    const hasCompetitionAccess = permissions.includes("manage_competitions");
    if(!isProducer && !hasCompetitionAccess) return {payload:fail("unavailable","Current Producer role required")};
    // Pre-materialize completed unpinned Puzzler sources (e.g. `public` audience)
    // outside the read-only transaction so freshly completed matches do not fail.
    if (name === "read_production_moments" && args.snapshot === undefined) {
      const targetGame = await productionGame(db, String(args.gameIdOrSlug));
      if (targetGame.gameKind === "puzzler") {
        if (!hasCompetitionAccess) return {payload:fail("unavailable", "Competition management permission required")};
        if (targetGame.status === "completed") {
          const access = productionOptions(args);
          if ((access.audience === "public" && !access.thinking) || access.audience === "omniscient") {
            await loadPuzzlerSceneSourceForProduction(db, targetGame.id, access.audience, true);
          }
        }
      }
    }
    let authorized:ProductionCatalog|undefined;
    try {
      const payload = await db.transaction(async tx=>{
        const source=await completeProductionSource(tx,String(args.gameIdOrSlug),args);
        if (source.catalog.gameKind === "puzzler") {
          if (!hasCompetitionAccess) return fail("unavailable","Competition management permission required");
        } else if (!isProducer) {
          return fail("unavailable","Current Producer role required");
        }
        const thinking=args.thinking as boolean;
        const catalog={...source.catalog,moments:source.catalog.moments.filter(moment=>thinking || moment.kind!=="thinking")};
        const annotations=await readMomentAnnotations(tx,catalog),byId=new Map(annotations.map(item=>[item.momentId,item]));
        const studioPath=path(catalog.gameId,catalog.audience,thinking);
        if(name==="update_production_moment_tags") {
          const momentId=args.momentId as string;
          try {resolveProductionMomentIds(catalog,[momentId]);} catch {return fail("invalid_input","Moment is not in this authorized source",studioPath);}
          authorized=catalog;
          const current=byId.get(momentId) ?? {momentId,tags:{},revision:0};
          const receipt=(status:string,annotation:MomentAnnotation)=>({version:1,status,annotation,studioPath:path(catalog.gameId,catalog.audience,thinking,momentId)});
          if(current.revision!==args.expectedRevision) return receipt("conflict",current);
          const set=args.set as Record<string,string>,remove=args.remove as string[];
          if(remove.some(key=>Object.hasOwn(set,key))) return fail("invalid_input","set and remove keys cannot overlap",studioPath);
          let tags;
          try {
            // Validate keys even when removal would be a no-op.
            validateProductionTags(Object.fromEntries(remove.map(key=>[key,"true"])));
            const candidate={...current.tags,...set};for(const key of remove) delete candidate[key];
            tags=validateProductionTags(candidate);
            for(const [key,value] of Object.entries(tags)) if(key.startsWith("label.") && (!Object.hasOwn(PRODUCTION_LABELS,key.slice(6)) || value!=="true")) return fail("invalid_input","Use known label keys with value true",studioPath);
            for(const key of remove) if(key.startsWith("label.") && !Object.hasOwn(PRODUCTION_LABELS,key.slice(6))) return fail("invalid_input","Unknown label key",studioPath);
          } catch(error){return fail("invalid_input",(error as Error).message,studioPath);}
          if(stableProductionJson(tags)===stableProductionJson(current.tags)) return receipt("unchanged",current);
          try {return receipt("saved",await replaceMomentAnnotation(tx,catalog,momentId,userId,{expectedRevision:args.expectedRevision,tags}));}
          catch(error){if(error instanceof AnnotationConflict) return receipt("conflict",error.current);throw error;}
        }
        if(args.cursor!==undefined && args.snapshot===undefined) return fail("invalid_cursor","Continue with the returned snapshot",studioPath);
        if(args.momentId!==undefined) try{resolveProductionMomentIds(catalog,[String(args.momentId)]);}catch{return fail("invalid_input","Moment is not in this authorized source",studioPath);}
        let moments=catalog.moments.filter(moment=>(!args.kind || moment.kind===args.kind) && (!args.actorId || moment.actorId===args.actorId) && (!args.momentId || moment.id===args.momentId));
        const binding=sha256StableJson({tool:name,gameId:catalog.gameId,snapshot:source.snapshot,thinking,kind:args.kind ?? null,actorId:args.actorId ?? null,momentId:args.momentId ?? null,recipe:args.recipe ?? null,music:args.music ?? null,volume:args.volume ?? null,...(args.boardMode !== undefined ? {boardMode:args.boardMode} : {})});
        let preview:Record<string,unknown>={},fingerprint:string|undefined;
        if(name==="preview_production_cut") {
          const recipe=decodeProductionSelection(args.recipe);
          if(recipe.mode!=="recipe" || recipe.thinking!==thinking) return fail("invalid_input","Recipe must match the explicit thinking option",studioPath);
          moments=selectProductionMoments(catalog,recipe,Object.fromEntries(annotations.map(item=>[item.momentId,item.tags])));
          // Stable accepted identity and content, never request-time publication timestamps or media URLs.
          fingerprint=sha256StableJson({gameId:catalog.gameId,gameKind:catalog.gameKind,audience:catalog.audience,throughEventSequence:source.snapshot.throughEventSequence,
            source:catalog.moments.map(moment=>({id:moment.id,order:moment.order,text:productionMomentContent(source,moment).text})),recipe,music:args.music,volume:args.volume,
            ...(args.boardMode !== undefined ? {boardMode:args.boardMode} : {}),
            selected:moments.map(moment=>byId.get(moment.id) ?? {momentId:moment.id,tags:{},revision:0})});
          const audio=await readAudioPublication(tx,catalog.gameId,catalog.audience,thinking,true);
          const clips=new Map(audio?.clips.map(clip=>[clip.momentId,clip]));
          let eligible=0,covered=0,missing=0,mismatched=0,unverifiable=0,durationMs=0;
          const missingMomentIds:string[]=[];
          for(const moment of moments) {
            const content=productionMomentContent(source,moment),clip=clips.get(moment.id);
            if(!content.text) {
              if(["speech","diary","thinking","ballot","scene","outcome","result"].includes(moment.kind) || (catalog.gameKind === "puzzler" && moment.kind === "action")) unverifiable++;
              continue;
            }
            eligible++;
            if(!clip){missing++;if(missingMomentIds.length<100)missingMomentIds.push(moment.id);}
            else if(clip.speakerId!==content.speakerId || clip.textHash!==createHash("sha256").update(content.text).digest("hex")){mismatched++;if(missingMomentIds.length<100)missingMomentIds.push(moment.id);}
            else {covered++;durationMs+=clip.durationMs;}
          }
          const counts=Object.fromEntries(PRODUCTION_MOMENT_KINDS.map(kind=>[kind,moments.filter(moment=>moment.kind===kind).length]));
          preview={fingerprint,total:moments.length,counts,audio:{eligible,covered,missing,mismatched,unverifiable,durationMs,missingMomentIds},music:args.music,volume:args.volume,
            ...(args.boardMode !== undefined ? {boardMode:args.boardMode} : {}),
            reviewPath:productionReviewPath(catalog.gameId,{version:1,audience:catalog.audience,thinking,recipe,music:args.music as boolean,volume:args.volume as number,fingerprint})};
        }
        const offset=cursorOffset(args.cursor,binding,fingerprint);
        if(offset>moments.length) return fail("invalid_cursor","Cursor is outside the source",studioPath);
        const result:Record<string,unknown>={version:1,status:"ok",snapshot:source.snapshot,annotationsLive:true,
          labels:Object.entries(PRODUCTION_LABELS).map(([key,label])=>({name:label,key:`label.${key}`,value:"true"})),studioPath,...preview,moments:[],next:null};
        const rows:ReturnType<typeof row>[]=[];
        const metaMap:Record<string,ProducerMomentDisplayMeta>={};
        const limit=Number(args.limit ?? 20);
        for(let i=offset;i<moments.length && rows.length<limit;i++) {
          const momentItem=moments[i]!;
          const entry=row(source,momentItem,byId.get(momentItem.id),thinking);
          const estimate=Buffer.byteLength(JSON.stringify({...result,moments:[...rows,entry]}))+Buffer.byteLength(JSON.stringify(args))+Buffer.byteLength(JSON.stringify(source.snapshot))+2048;
          if(estimate>HOUSE_PAGE_BYTES) {if(!rows.length)return fail("oversized_entry","This whole moment cannot fit in an MCP page. Read it in Studio using this exact moment link; no text was truncated.",entry.studioPath);break;}
          rows.push(entry);
          const displayMeta=buildMomentDisplayMeta(source,momentItem,entry.text);
          if (Object.keys(displayMeta).length > 0) metaMap[entry.momentId]=displayMeta;
        }
        result.moments=rows;
        if (Object.keys(metaMap).length > 0) momentMeta=metaMap;
        const end=offset+rows.length;
        if(end<moments.length)result.next={tool:name,arguments:{...args,gameIdOrSlug:catalog.gameId,snapshot:source.snapshot,cursor:Buffer.from(JSON.stringify({version:1,binding,offset:end,fingerprint:fingerprint ?? null})).toString("base64url")}};
        if(Buffer.byteLength(JSON.stringify(result))>HOUSE_PAGE_BYTES) return fail("oversized_entry","Source metadata exceeds the MCP page budget; inspect it in Studio",studioPath);
        return result;
      },{isolationLevel:"repeatable read",...(name!=="update_production_moment_tags" ? {accessMode:"read only" as const}:{})});
      return { payload, ...(momentMeta ? { momentMeta } : {}) };
    } catch(error) {
      const cause=error && typeof error==="object" && "cause" in error ? error.cause:error;
      if(authorized && cause && typeof cause==="object" && "code" in cause && cause.code==="40001") {
        const momentId=String(args.momentId),[current]=await readMomentAnnotations(db,{...authorized,moments:authorized.moments.filter(moment=>moment.id===momentId)});
        return {payload:{version:1,status:"conflict",annotation:current ?? {momentId,tags:{},revision:0},studioPath:path(authorized.gameId,authorized.audience,args.thinking as boolean,momentId)}};
      }
      throw error;
    }
  }catch(error){return {payload:errorResult(error)};}
}
