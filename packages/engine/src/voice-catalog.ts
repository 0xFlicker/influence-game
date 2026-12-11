/** Frozen multi-provider stock voice catalog.
 * - xAI catalog audited 2026-10-24 (28 voices; Helios reserved for the House).
 * - Google Gemini 3.8 featured studio catalog (30 voices; verify gender labels
 *   against live GET /v1beta/voices?type=prebuilt during operator audition).
 * Never derive saved identity from the ordering of a live provider response.
 * Provider gender labels describe voices, not inferred character identities.
 */
export const XAI_VOICE_CATALOG_VERSION = "xai-stock-2026-10-24";
export const XAI_VOICE_AUDITION_VERSION = `${XAI_VOICE_CATALOG_VERSION}-gameplay-v1`;
export const GOOGLE_VOICE_CATALOG_VERSION = "google-studio-2026-12-10";
export const GOOGLE_VOICE_AUDITION_VERSION = `${GOOGLE_VOICE_CATALOG_VERSION}-gameplay-v1`;
export const GOOGLE_TTS_MODEL = "gemini-3.8-flash-tts" as const;

export const VOICE_CATALOG_VERSION = "house-stock-2026-12-10";
export const VOICE_AUDITION_VERSION = XAI_VOICE_AUDITION_VERSION;
export const VOICE_ASSIGNMENT_VERSION = 2;

export type VoiceProvider = "xai" | "google";
export type StockVoiceGender = "male" | "female";
export type VoiceGender = StockVoiceGender | "non-binary" | null;

const xaiVoice = <Id extends string>(
  id: Id,
  name: string,
  gender: StockVoiceGender,
  trait: string,
) =>
  Object.freeze({
    id,
    name,
    gender,
    provider: "xai" as const,
    providerVoiceId: id,
    trait,
    auditionVersion: XAI_VOICE_AUDITION_VERSION,
  });

const googleVoice = <Id extends string>(
  id: Id,
  name: string,
  gender: StockVoiceGender,
  trait: string,
) =>
  Object.freeze({
    id,
    name,
    gender,
    provider: "google" as const,
    providerVoiceId: name,
    trait,
    auditionVersion: GOOGLE_VOICE_AUDITION_VERSION,
  });

export const XAI_STOCK_VOICES = Object.freeze([
  xaiVoice("altair", "Altair", "male", "Refined"),
  xaiVoice("ara", "Ara", "female", "Warm"),
  xaiVoice("atlas", "Atlas", "male", "Commanding"),
  xaiVoice("aurora", "Aurora", "female", "Serene"),
  xaiVoice("carina", "Carina", "female", "Soothing"),
  xaiVoice("castor", "Castor", "male", "Easygoing"),
  xaiVoice("celeste", "Celeste", "female", "Reassuring"),
  xaiVoice("cosmo", "Cosmo", "male", "Curious"),
  xaiVoice("eve", "Eve", "female", "Energetic"),
  xaiVoice("helios", "Helios", "male", "Dynamic"),
  xaiVoice("helix", "Helix", "male", "Bold"),
  xaiVoice("iris", "Iris", "female", "Charming"),
  xaiVoice("kepler", "Kepler", "male", "Charismatic"),
  xaiVoice("leo", "Leo", "male", "Authoritative"),
  xaiVoice("liora", "Liora", "female", "Calm"),
  xaiVoice("lumen", "Lumen", "male", "Articulate"),
  xaiVoice("luna", "Luna", "female", "Nurturing"),
  xaiVoice("lux", "Lux", "male", "Grounded"),
  xaiVoice("naksh", "Naksh", "male", "Thoughtful"),
  xaiVoice("orion", "Orion", "male", "Cinematic"),
  xaiVoice("perseus", "Perseus", "male", "Trustworthy"),
  xaiVoice("rex", "Rex", "male", "Confident"),
  xaiVoice("rigel", "Rigel", "male", "Precise"),
  xaiVoice("sal", "Sal", "male", "Balanced"),
  xaiVoice("sirius", "Sirius", "male", "Playful"),
  xaiVoice("ursa", "Ursa", "female", "Steadfast"),
  xaiVoice("zagan", "Zagan", "male", "Dramatic"),
  xaiVoice("zenith", "Zenith", "male", "Focused"),
] as const);

export const GOOGLE_STOCK_VOICES = Object.freeze([
  googleVoice("google-achernar", "Achernar", "female", "Soft"),
  googleVoice("google-achird", "Achird", "male", "Friendly"),
  googleVoice("google-algenib", "Algenib", "male", "Gravelly"),
  googleVoice("google-algieba", "Algieba", "male", "Smooth"),
  googleVoice("google-alnilam", "Alnilam", "male", "Firm"),
  googleVoice("google-aoede", "Aoede", "female", "Breezy"),
  googleVoice("google-autonoe", "Autonoe", "female", "Bright"),
  googleVoice("google-callirrhoe", "Callirrhoe", "female", "Easy-going"),
  googleVoice("google-charon", "Charon", "male", "Informative"),
  googleVoice("google-despina", "Despina", "female", "Smooth"),
  googleVoice("google-enceladus", "Enceladus", "male", "Breathy"),
  googleVoice("google-erinome", "Erinome", "female", "Clear"),
  googleVoice("google-fenrir", "Fenrir", "male", "Excitable"),
  googleVoice("google-gacrux", "Gacrux", "female", "Mature"),
  googleVoice("google-iapetus", "Iapetus", "male", "Clear"),
  googleVoice("google-kore", "Kore", "female", "Firm"),
  googleVoice("google-laomedeia", "Laomedeia", "female", "Upbeat"),
  googleVoice("google-leda", "Leda", "female", "Youthful"),
  googleVoice("google-orus", "Orus", "male", "Firm"),
  googleVoice("google-puck", "Puck", "male", "Upbeat"),
  googleVoice("google-pulcherrima", "Pulcherrima", "female", "Forward"),
  googleVoice("google-rasalgethi", "Rasalgethi", "male", "Informative"),
  googleVoice("google-sadachbia", "Sadachbia", "male", "Lively"),
  googleVoice("google-sadaltager", "Sadaltager", "male", "Knowledgeable"),
  googleVoice("google-schedar", "Schedar", "male", "Even"),
  googleVoice("google-sulafat", "Sulafat", "female", "Warm"),
  googleVoice("google-umbriel", "Umbriel", "male", "Easy-going"),
  googleVoice("google-vindemiatrix", "Vindemiatrix", "female", "Gentle"),
  googleVoice("google-zephyr", "Zephyr", "female", "Bright"),
  googleVoice("google-zubenelgenubi", "Zubenelgenubi", "male", "Casual"),
] as const);

export const STOCK_VOICES = Object.freeze([
  ...XAI_STOCK_VOICES,
  ...GOOGLE_STOCK_VOICES,
] as const);

export type XaiStockVoice = typeof XAI_STOCK_VOICES[number];
export type GoogleStockVoice = typeof GOOGLE_STOCK_VOICES[number];
export type StockVoice = typeof STOCK_VOICES[number];
export type XaiStockVoiceId = XaiStockVoice["id"];
export type GoogleStockVoiceId = GoogleStockVoice["id"];
export type StockVoiceId = StockVoice["id"];
export type PlayerVoiceId = Exclude<StockVoiceId, "helios">;

export const HOUSE_VOICE_ID = "helios";
export const PLAYER_VOICES = Object.freeze(
  STOCK_VOICES.filter(
    (voice): voice is Exclude<StockVoice, { id: "helios" }> => voice.id !== HOUSE_VOICE_ID,
  ),
);

const STOCK_VOICE_BY_ID = new Map<string, StockVoice>(
  STOCK_VOICES.map((voice) => [voice.id, voice]),
);
const PLAYER_VOICE_BY_ID = new Map<string, Exclude<StockVoice, { id: "helios" }>>(
  PLAYER_VOICES.map((voice) => [voice.id, voice]),
);

export interface XaiVoiceAssignment {
  readonly provider: "xai";
  readonly voiceId: XaiStockVoiceId;
  readonly catalogVersion: string;
  readonly assignmentVersion: 1 | typeof VOICE_ASSIGNMENT_VERSION;
  readonly seedIdentity: string;
  readonly origin: "automatic" | "selected" | "house";
}

export interface GoogleVoiceAssignment {
  readonly provider: "google";
  readonly model: typeof GOOGLE_TTS_MODEL;
  readonly voiceId: GoogleStockVoiceId;
  readonly providerVoiceId: string;
  readonly catalogVersion: string;
  readonly assignmentVersion: typeof VOICE_ASSIGNMENT_VERSION;
  readonly seedIdentity: string;
  readonly origin: "automatic" | "selected" | "house";
}

export type VoiceAssignment = XaiVoiceAssignment | GoogleVoiceAssignment;

export function stockVoiceById(value: unknown): StockVoice | undefined {
  return typeof value === "string" ? STOCK_VOICE_BY_ID.get(value) : undefined;
}

export function playerVoiceById(
  value: unknown,
): Exclude<StockVoice, { id: "helios" }> | undefined {
  return typeof value === "string" ? PLAYER_VOICE_BY_ID.get(value) : undefined;
}

export function isPlayerVoiceId(value: unknown): value is PlayerVoiceId {
  return typeof value === "string" && PLAYER_VOICE_BY_ID.has(value);
}

export function voiceSamplePath(voice: Pick<StockVoice, "id" | "auditionVersion">): string {
  return `/api/agent-profiles/voice-samples/${voice.auditionVersion}/${voice.id}`;
}

/** FNV-1a over UTF-16 code units, matching the engine's established seed convention.
 * Identity distribution only; this is not a security or content-integrity hash.
 */
function voiceSeed(identity: string): number {
  let hash = 0x811c9dc5;
  for (const char of `agent-voice:${VOICE_ASSIGNMENT_VERSION}:${identity}`.split("")) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  }
  return hash >>> 0;
}

/** Resolve only when assigning/resetting or freezing a missing choice. Persist
 * the returned record; existing assignments must never be recomputed on reads.
 * Manual choices may cross gender labels. No names or portraits are inspected.
 */
export function assignPlayerVoice(
  identity: string,
  gender: VoiceGender,
  selected?: unknown,
): VoiceAssignment {
  if (!identity.trim()) {
    throw new Error("A stable character identity is required for voice assignment");
  }
  if (selected !== undefined && !isPlayerVoiceId(selected)) {
    throw new Error("Choose an eligible player stock voice; Helios is reserved for the House");
  }
  const matched =
    gender === "male" || gender === "female"
      ? PLAYER_VOICES.filter((voice) => voice.gender === gender)
      : PLAYER_VOICES;
  const pool = matched.length ? matched : PLAYER_VOICES;
  const chosen =
    selected !== undefined
      ? PLAYER_VOICE_BY_ID.get(selected)!
      : pool[voiceSeed(identity) % pool.length]!;
  const origin = selected === undefined ? "automatic" : "selected";
  if (chosen.provider === "google") {
    return Object.freeze({
      provider: "google",
      model: GOOGLE_TTS_MODEL,
      voiceId: chosen.id,
      providerVoiceId: chosen.providerVoiceId,
      catalogVersion: VOICE_CATALOG_VERSION,
      assignmentVersion: VOICE_ASSIGNMENT_VERSION,
      seedIdentity: identity,
      origin,
    });
  }
  return Object.freeze({
    provider: "xai",
    voiceId: chosen.id,
    catalogVersion: VOICE_CATALOG_VERSION,
    assignmentVersion: VOICE_ASSIGNMENT_VERSION,
    seedIdentity: identity,
    origin,
  });
}

/** Preserves original xAI recipe hashes for existing House clips until auditioned. */
export const HOUSE_VOICE: VoiceAssignment = Object.freeze({
  provider: "xai",
  voiceId: HOUSE_VOICE_ID,
  catalogVersion: XAI_VOICE_CATALOG_VERSION,
  assignmentVersion: 1,
  seedIdentity: "house:global",
  origin: "house",
});
