export interface TimingAdjustments {
  readingRate?:number;thinkingRate?:number;conversationGapMs?:number;ballotHoldMs?:number;
  tallyHoldMs?:number;establishingHoldMs?:number;motionScale?:number;postSpeechHoldMs?:number;
}
export interface TimingProfile extends TimingAdjustments {
  ending:"finish-score"|{holdMs:number};overrides:Record<string,TimingAdjustments>;
}
function record(value:unknown,label:string):Record<string,unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error(`${label} must be an object`);
  return value as Record<string,unknown>;
}
const adjustmentKeys = ["readingRate","thinkingRate","conversationGapMs","ballotHoldMs","tallyHoldMs","establishingHoldMs","motionScale","postSpeechHoldMs"];
function adjustments(value:unknown):TimingAdjustments {
  const input = record(value,"Timing adjustments");
  for (const [key,amount] of Object.entries(input)) {
    if (!adjustmentKeys.includes(key)) throw new Error(`Unknown timing field: ${key}`);
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || ((key.endsWith("Rate") || key === "motionScale") && amount === 0))
      throw new Error(`Invalid timing value: ${key}`);
  }
  return input as TimingAdjustments;
}
/** Shared strict presentation settings for producer requests and both hosts. */
export function parseTimingProfile(value:unknown = {}):TimingProfile {
  const input = {...record(value,"Timing profile")};
  const ending = input.ending ?? "finish-score";
  const overrides = record(input.overrides ?? {},"Cue overrides");
  delete input.ending;delete input.overrides;
  if (ending !== "finish-score") {
    const fixed = record(ending,"Ending");
    if (Object.keys(fixed).length !== 1 || typeof fixed.holdMs !== "number" || !Number.isFinite(fixed.holdMs) || fixed.holdMs < 0)
      throw new Error("Ending requires a nonnegative holdMs");
  }
  if (Object.keys(overrides).length > 50000) throw new Error("Too many timing overrides");
  return {...adjustments(input),ending:ending as TimingProfile["ending"],
    overrides:Object.fromEntries(Object.entries(overrides).map(([key,value]) => [key,adjustments(value)]))};
}
export type ProductionBoardMode = "auto" | "show" | "hide";
export interface ProductionFrameRange {
  fromFrame:number;
  untilFrame:number;
}
export interface ProductionPresentationSettings {
  width:number;height:number;fps:number;reducedMotion:boolean;music:boolean;volume:number;profile:TimingProfile;
  boardMode?:ProductionBoardMode;
  range?:ProductionFrameRange;
}
export function decodeProductionFrameRange(value:unknown):ProductionFrameRange {
  const input = record(value,"Presentation frame range");
  if (Object.keys(input).sort().join() !== "fromFrame,untilFrame"
    || typeof input.fromFrame !== "number" || !Number.isSafeInteger(input.fromFrame) || input.fromFrame < 0
    || typeof input.untilFrame !== "number" || !Number.isSafeInteger(input.untilFrame) || input.untilFrame <= input.fromFrame)
    throw new Error("Invalid presentation frame range");
  return {fromFrame:input.fromFrame,untilFrame:input.untilFrame};
}
const requiredSettingsKeys = ["fps","height","music","profile","reducedMotion","volume","width"] as const;
const allowedSettingsKeys = [...requiredSettingsKeys,"boardMode","range"] as const;
export function decodeProductionSettings(value:unknown):ProductionPresentationSettings {
  const input = record(value,"Presentation settings");
  const keys = Object.keys(input);
  if (keys.some(key => !(allowedSettingsKeys as readonly string[]).includes(key))
    || requiredSettingsKeys.some(key => !Object.hasOwn(input,key)))
    throw new Error("Presentation settings require exact geometry, motion, music, volume and profile fields");
  if (input.boardMode !== undefined && input.boardMode !== "auto" && input.boardMode !== "show" && input.boardMode !== "hide") {
    throw new Error("Invalid board mode setting");
  }
  if (![input.width,input.height].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 128 && n <= 7680 && n%2 === 0)
    || typeof input.fps !== "number" || !Number.isSafeInteger(input.fps) || input.fps < 1 || input.fps > 120
    || typeof input.reducedMotion !== "boolean" || typeof input.music !== "boolean"
    || typeof input.volume !== "number" || !Number.isFinite(input.volume) || input.volume < 0 || input.volume > 1) throw new Error("Invalid presentation geometry or playback settings");
  const range = input.range !== undefined ? decodeProductionFrameRange(input.range) : undefined;
  return {width:input.width as number,height:input.height as number,fps:input.fps,
    reducedMotion:input.reducedMotion,music:input.music,volume:input.volume,profile:parseTimingProfile(input.profile),
    ...(input.boardMode !== undefined ? {boardMode:input.boardMode} : {}),
    ...(range !== undefined ? {range} : {})};
}
export function normalizeProductionSettings(settings:ProductionPresentationSettings):ProductionPresentationSettings {
  return decodeProductionSettings(settings);
}
