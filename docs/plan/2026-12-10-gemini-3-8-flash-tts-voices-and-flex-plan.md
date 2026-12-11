---
title: Gemini 3.8 Flash TTS (Flex / Batch), Gendered Voice Catalog, and Default Rotation Plan
type: feat
status: approved_decisions_captured
date: 2026-12-10
scope: planning only — no implementation or paid provider calls yet
---

# Gemini 3.8 Flash TTS (Flex & Batch), Gendered Voice Catalog, and Default Rotation

Add **Google Gemini 3.8 Flash TTS** (`gemini-3.8-flash-tts`) as a first-class TTS provider alongside existing **xAI TTS**. Players can audition and pick from Google's **30 featured prebuilt studio voices**, Gemini voices join the deterministic "Automatic" default rotation with explicit gender matching, live Audio Mode games run on **Flex with automatic Standard fallback**, and Studio/MCP backfills let the producer choose between **Flex**, **Flex → Standard fallback**, **Standard**, or **true Gemini Batch API** (50% off, asynchronous).

All existing xAI profiles, frozen tracks, replays, Studio cuts, and exports continue working without regression.

---

## Confirmed Decisions

| Decision | Resolution |
| :--- | :--- |
| **Voice scope (v1)** | Start with Google's **30 featured prebuilt studio voices** (16 male, 14 female → 57 player-eligible voices total with xAI). Extended Voice Library curation is deferred. |
| **Live Audio Mode tier policy** | **Flex with automatic Standard fallback** (`flex_fallback`): run initial attempts on `service_tier: "flex"` (50% off); if Flex sheds capacity (`429`/`503`/`504`) across Flex retries, automatically fall back to Standard tier on the final attempt so live games do not stall. |
| **Backfill delivery policy** | **Producer choice** at queue time (Studio UI + REST + `generate_production_audio` MCP tool): `flex` *(default, 50% off, sync)*, `batch` *(true Gemini Batch API, 50% off, async)*, `flex_fallback` *(Flex → Standard fallback)*, or `standard` *(direct Standard)*. |
| **House voice** | Keep `HOUSE_VOICE` on xAI `helios` **for now (TBD)** until the 30 Gemini voices are auditioned. Keep House voice resolution and `audio-house-refresh.ts` provider-agnostic over the `VoiceAssignment` union so switching House to a Gemini voice later is a simple config/audition decision rather than a rewrite. |
| **Custom voices** | **Deferred** (Voice Design / Remixing / Replication not built now), while shaping `VoiceAssignment` so future `voice_...` custom IDs fit cleanly without breaking migrations. |

---

## Goals & Non-Goals

### Goals
1. **Synthesis on `gemini-3.8-flash-tts`:** Support synchronous Interactions API calls (`POST /v1beta/interactions` with `service_tier: "flex"` or standard) and asynchronous Batch API jobs (`batchGenerateContent` via Files API JSONL) using the existing `GEMINI_API_KEY`.
2. **Frozen, audited Gemini voice catalog with gendering:** Add Google's 30 featured prebuilt studio voices (verified against live `GET /v1beta/voices?type=prebuilt` before freezing) with explicit `gender`, `trait`, and `provider` metadata.
3. **Player selection + audition:** Allow owners to filter by gender, audition cached samples, and select any xAI or Gemini voice in the agent editor UI, REST API, and MCP (`list_agent_voices`, `create_agent`, `update_agent`).
4. **Default automatic rotation:** Include Gemini voices in the deterministic `assignPlayerVoice` pool for unassigned agents and explicit resets to Automatic, respecting declared character gender (`male`, `female`, or full pool for `non-binary` / unspecified).
5. **Mixed-provider tracks & full backward compatibility:** A single game audio track can synthesize both xAI voices (e.g., House `helios` and existing xAI agent profiles) and Gemini voices seamlessly. Never mutate or recompute existing saved `agent_voices`, frozen track snapshots, or historical recordings.
6. **Zero viewer / Studio / export parity drift:** Transcode Gemini's 24 kHz WAV (or raw PCM) output to standard 44.1 kHz / 192 kbps MP3 via `ffmpeg` (already installed in `Dockerfile.api`) with no DSP, then measure with `ffprobe` (`measureAudio`) so every downstream consumer sees identical `audio/mpeg` clips and durations.

### Non-Goals (Deferred)
- **Custom voices** (Gemini Voice Design, Voice Remixing, Voice Replication) — deferred until project quota management (200 stored voices/project, 1-year TTL), owner entitlements, and moderation policy are designed.
- **Re-rolling existing saved agent voices** — persisted rows in `agent_voices` remain untouched unless an owner explicitly edits or resets them.
- **Gemini 3.8 Flash-Lite TTS routing** — keep v1 focused on `gemini-3.8-flash-tts`; model choice is already frozen per assignment so adding Flash-Lite later is additive.
- **Prompt changes to game-playing LLMs** — `audioDeliveryGuidance` stays unchanged; the delivery compiler translates existing parsed annotations into Gemini's native `speech_metadata.style` + inline `<...>` vocal tags.

---

## Architecture & Concrete Changes

### 1. Multi-Provider Frozen Voice Catalog (`packages/engine/src/voice-catalog.ts`)

#### Voice ID & Catalog Contract
- Keep all 28 existing xAI IDs (`ara`, `sirius`, `helios`, …) untouched for 100% backward compatibility.
- Namespace Gemini studio voice IDs as `google-<lowercase-name>` (e.g., `google-zephyr`, `google-puck`, `google-kore`) with `providerVoiceId` storing the exact API speaker name (`"Zephyr"`, `"Puck"`, `"Kore"`):
  - Matches `VALID_VOICE_SEGMENT_RE` (`^[a-z0-9._-]{1,64}$`) in `packages/api/src/services/public-game-projections.ts` without changing pointer-cache validation (`:` would fail that regex).
  - Prevents future collisions if curated voices from Google's Extended Voice Library are added later.
- Each catalog entry carries:
  ```ts
  export type VoiceProvider = "xai" | "google";
  export interface StockVoice {
    readonly id: StockVoiceId;
    readonly name: string;
    readonly gender: "male" | "female";
    readonly provider: VoiceProvider;
    readonly providerVoiceId: string; // e.g. "ara" for xAI, "Zephyr" for Google
    readonly trait?: string;          // e.g. "Bright", "Firm", "Warm"
    readonly auditionVersion: string; // per-voice sample version so existing xAI samples stay cached
  }
  ```
- **Per-voice `auditionVersion`:** Keep `xai-stock-2026-10-24-gameplay-v1` on the 27 existing xAI player voices and use `google-studio-2026-12-10-gameplay-v1` on the 30 Gemini voices. This guarantees **zero paid regeneration of existing xAI audition samples** when rolling out.

#### 30 Gemini Featured Prebuilt Studio Voices (Verify Live Before Freezing)
Before final freeze, run a free read-only check against `GET /v1beta/voices?type=prebuilt` to confirm exact `gender`, `pitch`, and `description` metadata from Google. Expected breakdown (16 male, 14 female):

- **Female (14):** `google-zephyr` (Bright), `google-kore` (Firm), `google-leda` (Youthful), `google-aoede` (Breezy), `google-callirrhoe` (Easy-going), `google-autonoe` (Bright), `google-despina` (Smooth), `google-erinome` (Clear), `google-laomedeia` (Upbeat), `google-achernar` (Soft), `google-gacrux` (Mature), `google-pulcherrima` (Forward), `google-vindemiatrix` (Gentle), `google-sulafat` (Warm).
- **Male (16):** `google-puck` (Upbeat), `google-charon` (Informative), `google-fenrir` (Excitable), `google-orus` (Firm), `google-enceladus` (Breathy), `google-iapetus` (Clear), `google-umbriel` (Easy-going), `google-algieba` (Smooth), `google-algenib` (Gravelly), `google-rasalgethi` (Informative), `google-alnilam` (Firm), `google-schedar` (Even), `google-achird` (Friendly), `google-zubenelgenubi` (Casual), `google-sadachbia` (Lively), `google-sadaltager` (Knowledgeable).

Combined player-eligible pool (`PLAYER_VOICES`, excluding House `helios`): **57 voices total — 34 male (18 xAI + 16 Gemini) and 23 female (9 xAI + 14 Gemini)** (more than doubling female voice variety).

#### Frozen `VoiceAssignment` Contract (Voice Identity vs. Track Execution Policy)
Keep `VoiceAssignment` focused strictly on **vocal identity** (not billing/execution tier), because the same agent profile can run in a live game (`flex_fallback`) or a Studio backfill (`batch`, `flex`, or `standard`):
```ts
export interface XaiVoiceAssignment {
  readonly provider: "xai";
  readonly voiceId: XaiStockVoiceId;
  readonly catalogVersion: string;
  readonly assignmentVersion: 1 | 2;
  readonly seedIdentity: string;
  readonly origin: "automatic" | "selected" | "house";
}

export interface GoogleVoiceAssignment {
  readonly provider: "google";
  readonly model: "gemini-3.8-flash-tts";
  readonly voiceId: GoogleStockVoiceId;
  readonly providerVoiceId: string;
  readonly catalogVersion: string;
  readonly assignmentVersion: 2;
  readonly seedIdentity: string;
  readonly origin: "automatic" | "selected" | "house";
}

export type VoiceAssignment = XaiVoiceAssignment | GoogleVoiceAssignment;
```
- Existing stored xAI rows (`provider: "xai"`, `assignmentVersion: 1`, `catalogVersion: "xai-stock-2026-10-24"`) remain valid with zero migration.
- **Deterministic default rotation (`VOICE_ASSIGNMENT_VERSION = 2`):**
  - Bump `VOICE_CATALOG_VERSION` to `"house-stock-2026-12-10"` and `VOICE_ASSIGNMENT_VERSION` to `2`.
  - `assignPlayerVoice(identity, gender, selected?)` hashes `agent-voice:2:${identity}` into the combined gender-filtered `PLAYER_VOICES` pool (`male` → 34; `female` → 23; `non-binary` / `null` → 57).
  - Persisted rows in `agent_voices` are returned verbatim by `readAgentVoice` and are **never recomputed**. Only unassigned profiles and explicit resets to Automatic receive v2 rotation.
- **House voice extensibility:** `HOUSE_VOICE` stays typed as `VoiceAssignment` (initially xAI `helios`) so auditioning and switching House to a Gemini voice later works cleanly with `audio-house-refresh.ts` and `audio-voices.ts`.
- Export helpers `stockVoiceById(voiceId)` and `voiceSampleRouteParams(voiceId)` so API routes, MCP, and UI stay aligned.

---

### 2. Gemini Delivery Compiler (`packages/engine/src/audio-delivery.ts`)

Keep `normalizeAudioDelivery`, `compileAudioDelivery` (xAI), and `audioDeliveryGuidance` (LLM prompt) **unchanged** so contestant prompting, clean context, and existing xAI recipe hashes are untouched.

Add a pure function `compileGeminiAudioDelivery(sourceText: string, context: AudioDeliveryContext)`:
```ts
export interface CompiledGeminiAudioDelivery extends AudioDeliveryDocument {
  context: AudioDeliveryContext;
  style: string | null; // passed in speech_metadata.style (Interactions) or style instruction (Batch)
  text: string;         // verbatim transcript + Gemini <...> inline vocal tags
}
```
Translation rules from the already-parsed `AudioDeliveryDocument.annotations` + `context`:
1. **Context baseline `style`:**
   - `speech`: `null` (unless wrapping tags supply one).
   - `thinking`: `"quiet internal monologue, slightly higher pitch"`.
   - `night-thinking`: `"hushed nighttime internal monologue, lower pitch, tense"`.
   - `night-speech`: `"soft, hushed, low volume"` (or `"whispering urgently"` if full-span `<whisper>`).
2. **Wrapping tags (`AUDIO_WRAPPING_TAGS`):**
   - Never leak xAI XML tags (`<soft>`, `<higher-pitch>`, `<lower-pitch>`, `<loud>`, `<slow>`, `<fast>`, `<sing-song>`, `<singing>`, `<build-intensity>`, `<decrease-intensity>`, `<emphasis>`) into Gemini's `text`.
   - Fold recognized wrappers into concise `style` cues (`<whisper>` → `"whispering"`, `<soft>` → `"softly"`, `<loud>` → `"loud, emphatic"`, `<slow>` → `"speaking slowly"`, `<fast>` → `"speaking quickly"`), deduplicated and bounded.
   - Preserve all enclosed words verbatim so captions and timing stay exact.
3. **Inline tags (`AUDIO_INLINE_TAGS`) → Gemini documented `<...>` vocal bursts:**
   - `[pause]` → `<short pause>`
   - `[long-pause]` → `<long pause>`
   - `[laugh]` → `<laugh>`
   - `[chuckle]` → `<chuckle>`
   - `[giggle]` → `<giggle>`
   - `[cry]` → `<cry>`
   - `[sigh]` → `<sigh>`
   - `[breath]` / `[inhale]` → `<breath>`
   - `[exhale]` → `<exhales>`
   - `[tsk]` → `<tsk>`
   - Unsupported on Gemini (`[hum-tune]`, `[tongue-click]`, `[lip-smack]`) → stripped cleanly (never spoken literally).

---

### 3. Track-Level Gemini Delivery Modes (`flex`, `flex_fallback`, `standard`, `batch`)

Add a small operational column to `game_audio_tracks` (new Drizzle migration):
- `gemini_delivery_mode` (`text`, default `'flex'`, check constraint `in ('flex', 'flex_fallback', 'standard', 'batch')`):
  - **Live tracks (`mode = 'live'`):** frozen to `'flex_fallback'` at game start.
  - **Backfill tracks (`mode = 'backfill'`):** chosen by the producer when queueing (`'flex'` default, or `'batch'`, `'flex_fallback'`, `'standard'`).
  - Existing historical rows default cleanly with no backfill mutation.
- `gemini_batch_state` (`jsonb`, nullable — small operational state only; large JSONL request/response artifacts live in the private bucket as `payloadColumn` evidence):
  ```ts
  export interface GeminiAudioBatchState {
    jobName: string;          // e.g. "batches/..."
    inputFileName: string;    // Gemini Files API URI/name
    requestEvidenceKey: StoredPayload<Record<string, unknown>>; // bucket ref to uploaded JSONL manifest
    state: "JOB_STATE_PENDING" | "JOB_STATE_RUNNING" | "JOB_STATE_SUCCEEDED" | "JOB_STATE_FAILED" | "JOB_STATE_CANCELLED" | "JOB_STATE_EXPIRED";
    clipIds: string[];        // exact pending Google clip IDs included in this batch
    submittedAt: string;
    lastPolledAt: string;
    pollCount: number;
  }
  ```

#### Execution Policy by Mode

| Mode | Where Used | Behavior | Retries / Capacity Shedding |
| :--- | :--- | :--- | :--- |
| **`flex_fallback`** | **Live Audio Mode** *(default)*; optional on Backfill | Attempts 1–2 call Interactions API with `service_tier: "flex"`. | On `429`/`503`/`504`, abortable backoff (`5s`, `15s`); **final attempt (attempt 3) automatically omits `service_tier` (Standard tier)** so live games don't stall. |
| **`flex`** | **Backfill** *(default)* | All attempts call Interactions API with `service_tier: "flex"`. | On `429`/`503`/`504`, abortable backoff (`5s`, `15s`) up to 3 attempts; **never silently upgrades to Standard**. |
| **`standard`** | **Backfill** *(producer opt-in)* | All attempts call Interactions API on Standard tier (no `service_tier`). | Standard retry policy (3 attempts on `429`/`5xx`). |
| **`batch`** | **Backfill** *(producer opt-in)* | Uploads all pending Google clips in one JSONL job to Gemini Batch API (`batchGenerateContent`) at **50% off**, polls asynchronously via delayed job re-enqueue (never holds a worker open or blocks Aurora auto-pause). | Individual failed lines in the completed JSONL remain `pending`/`failed` for Studio **Retry missing clips** (where the producer can retry via Batch, Flex, or Standard without re-billing succeeded clips). |

*(In all modes, non-Google clips in the same track—e.g. xAI `helios` or xAI contestant voices—run normally through `generateXaiAudio`.)*

---

### 4. Synchronous Gemini Provider & WAV → MP3 Transcode (`packages/api/src/services/audio-provider.ts`)

#### Synchronous Interactions API (`generateGeminiAudio`)
- **Auth:** `process.env.GEMINI_API_KEY?.trim()`; fail non-retryably if absent.
- **Endpoint:** `POST https://generativelanguage.googleapis.com/v1beta/interactions`
- **Headers:** `x-goog-api-key`, `Content-Type: application/json`, `Api-Revision: 2026-05-20`.
- **Body:**
  ```json
  {
    "model": "gemini-3.8-flash-tts",
    "service_tier": "flex",
    "input": [{
      "type": "user_input",
      "content": [{
        "type": "text",
        "text": "<compiled.text>",
        "annotations": [{ "type": "speech_metadata", "style": "<compiled.style>" }]
      }]
    }],
    "response_format": {
      "type": "audio",
      "mime_type": "audio/wav",
      "sample_rate": 24000
    },
    "generation_config": {
      "speech_config": [{ "voice": "<providerVoiceId>" }]
    }
  }
  ```
  *(Omit `service_tier` on Standard attempts; omit `annotations` when `compiled.style` is `null`.)*
- **Timeouts & Lease Heartbeat:**
  - Use a `240_000` ms timeout on Flex calls (`120_000` ms on Standard), abortable on `SIGTERM`.
  - Add a periodic DB lease renewal timer (every 60s while a clip call is in flight) inside `runAudioTrack` so a slow Flex call + backoff never loses its 300s `leaseExpiresAt`.
- **Evidence & Error Semantics:**
  - Record `interaction.id`, requested/effective `service_tier`, `usage` (input text tokens + output audio tokens), HTTP status, and request payload in `game_audio_attempts.evidence`.
  - HTTP `429` / `5xx` → `retryable: true`. Transport drop / aborted-after-dispatch → `retryable: false` (prevents double billing, matching xAI).
- **WAV → MP3 Transcode (`transcodeAudioToMp3`):**
  - Supports both RIFF WAV (`audio/wav`) and raw 24 kHz 16-bit mono PCM (`audio/l16`, in case Batch API returns raw PCM) via `ffmpeg` (`-codec:a libmp3lame -ar 44100 -b:a 192k -f mp3 pipe:1`, 30s timeout).
  - **No audio DSP** (no loudness normalization, pitch/speed filters, or EQ — adhering to `docs/audio-mode.md`).
  - Measure output MP3 with existing `measureAudio` (`ffprobe`).
  - Update `packages/api/src/scripts/check-audio-runtime.ts` to verify WAV → MP3 transcode + `ffprobe` in container image validation.

#### Provider Dispatcher
- Add `generateClipAudio(recipe, options, signal)` routing `xai` → `generateXaiAudio` and `google` → `generateGeminiAudio` (passing resolved `serviceTier: "flex" | "standard"` for the current attempt).
- Default `runAudioTrack`, `startAudioWorker`, and `prepareVoiceSamples` to `generateClipAudio`.

---

### 5. True Gemini Batch API Pipeline for Backfills (`packages/api/src/services/audio-gemini-batch.ts`)

Per Gemini's official Batch API docs, Batch currently operates on **`generateContent` JSONL requests** (`POST /v1beta/models/gemini-3.8-flash-tts:batchGenerateContent` via Files API upload).

#### Durable, Serverless-Friendly Lifecycle (No Long Blocking Workers)
Inside `runAudioTrack`, when `track.mode === "backfill"` and `track.geminiDeliveryMode === "batch"`:
1. **Handle any pending xAI clips first** (e.g., House `helios` and xAI player voices) via `generateXaiAudio` as usual.
2. **Submit batch (when pending Google clips exist and `track.geminiBatchState === null`):**
   - Build JSONL lines keyed by `clip.id`:
     - `key`: `clip.id`
     - `request`: `GenerateContentRequest` for `gemini-3.8-flash-tts` with `responseModalities: ["AUDIO"]`, `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName = providerVoiceId`, and compiled Gemini prompt/transcript.
   - Store the exact JSONL request manifest in the private bucket (`storeBinary` / `storeJson`) and record `game_audio_attempts` rows (`status: "dispatched"`) + `reserveLocalTaskAudio` budget reservations **before** uploading so local/track budgets remain fail-closed.
   - Upload JSONL via Gemini Files API (`POST /upload/v1beta/files`, resumable protocol) and create the batch job (`POST /v1beta/models/gemini-3.8-flash-tts:batchGenerateContent`).
   - Persist `gemini_batch_state` (`jobName`, `inputFileName`, `state: "JOB_STATE_PENDING"`, `clipIds`, timestamps) on `game_audio_tracks`, release the worker lease (keeping track `status: "queued"` so the worker isn't tied up and Aurora can auto-pause), and enqueue the next poll check via `fireAndForgetAsyncJob("audio_track", track.id, { delaySeconds: 60 })`.
3. **Poll batch (when `track.geminiBatchState !== null`):**
   - Query `GET /v1beta/{jobName}`:
     - `JOB_STATE_PENDING` / `JOB_STATE_RUNNING`: update `lastPolledAt` / `pollCount`, release lease, and re-enqueue with bounded backoff (`60s` → `180s` → `300s`). Never hold a Fargate/Lambda worker or DB connection open while waiting.
     - `JOB_STATE_SUCCEEDED`:
       - Download output JSONL from `dest.fileName` (or read `dest.inlinedResponses`), store raw batch summary/response evidence in the private bucket.
       - For each JSONL line, match `clip.id` via `key`:
         - Extract audio bytes + MIME type (`audio/wav` or `audio/l16`) + token `usage`.
         - Transcode to 44.1 kHz / 192 kbps MP3 via `transcodeAudioToMp3`, upload to private bucket, verify via `readPayload`, measure via `measureAudio`, create `game_audio_versions` row, mark clip `ready` and attempt `succeeded`.
         - If an individual line has an `error`, record its evidence and mark that clip `failed` (without discarding the succeeded clips!).
       - Clear `gemini_batch_state` (preserving bucket evidence) and either finalize the track as `ready` (if zero missing clips remain) or mark the track `failed` with exact failed-clip count so the producer can click **Retry missing clips** (with optional mode override on retry!).
     - `JOB_STATE_FAILED` / `JOB_STATE_CANCELLED` / `JOB_STATE_EXPIRED`:
       - Record batch error evidence, reset unfulfilled batch clips back to `pending`, clear `gemini_batch_state`, and mark track `failed` for explicit producer retry.
4. **Pre-implementation schema verification gate:** Because Gemini Batch uses `generateContent` rather than `interactions`, Phase 2 starts with a tiny 2-clip paid smoke test against `batchGenerateContent` on `gemini-3.8-flash-tts` to verify exact `generateContent` style-prompting, output audio MIME type (`audio/wav` vs `audio/l16`), and `usageMetadata` fields before enabling the Batch option in Studio.

---

### 6. Pricing, Budgeting & Local Task Ledger

#### Provider- & Mode-Aware Cost Estimation (`packages/api/src/services/audio-provider.ts`)
Budget against **Jan 1, 2027 standard rates** from day one so estimates never under-reserve after Dec 31, 2026:
- **Gemini 3.8 Flash TTS rates (from Jan 1, 2027):**
  - Flex / Batch (50% off): **\$0.50 / 1M text input tokens**, **\$9.00 / 1M audio output tokens** (25 audio tokens/sec).
  - Standard: **\$1.00 / 1M text input tokens**, **\$18.00 / 1M audio output tokens**.
- **Conservative character-to-USD pre-dispatch ceilings** (assuming slow-speech upper bound ~12 chars/sec ≈ 2.08 audio tokens/char + 0.35 text tokens/char):
  - `xai`: **\$15 / 1M chars** (unchanged).
  - `google` (`flex` or `batch`): **\$20 / 1M chars** ceiling *(realistic average ~\$14–\$15 / 1M chars)*.
  - `google` (`standard`): **\$40 / 1M chars** ceiling *(realistic average ~\$28–\$30 / 1M chars)*.
  - `google` (`flex_fallback`): estimate displayed at Flex rate (**\$20 / 1M chars**), while `retryBudgetUsd` reserves **2× Flex + 1× Standard** (**\$80 / 1M chars** total across 3 attempts, vs. 3× Flex = \$60) so an automatic Standard fallback on attempt 3 never trips `"Audio spending allowance exhausted"`.
- Store exact Gemini `usage` tokens and computed actual USD (at effective tier) in `game_audio_attempts.evidence`.

#### Local Task Budget (`packages/engine/src/local-task-budget.ts`)
- Update `reserveLocalTaskAudio(id, text, gameId, options?: { provider?: VoiceProvider; serviceTier?: "flex" | "standard" | "batch" }, env?)`:
  - `"xai"` → reserves `xaiUsd` under `catalogId: "xai:tts"` (unchanged).
  - `"google"` → reserves `googleUsd` under `catalogId: "google:gemini-3.8-flash-tts"` with conservative 2× tier-aware ceiling (matching `textReservation` and `reserveLocalTaskEmbedding`).

---

### 7. Audition Samples, Studio UI, Agent Picker & MCP

#### Voice Audition Samples (`packages/api/src/services/voice-samples.ts`, `packages/api/src/routes/agent-profiles.ts`)
- Derive `voiceSampleId(voice)` from `voice.auditionVersion` (`${voice.auditionVersion}:${voice.id}`), preserving exact IDs for all 27 existing xAI samples.
- Validate `version === voice.auditionVersion` in `GET /api/agent-profiles/voice-samples/:version/:voice` so both xAI and Gemini samples serve from the existing pointer cache + private bucket.
- Update `prepareVoiceSamples(db, options?: { provider?: VoiceProvider })` to use `generateClipAudio` (Flex for Google samples) so only the 30 new Gemini samples (~1,530 chars total, < \$0.05) are generated.

#### Agent Voice Picker UI & MCP (`voice-audition-picker.tsx`, `server.ts`, `agent-profiles.ts`)
- **Voice Picker (`packages/web/src/app/dashboard/agents/voice-audition-picker.tsx`):**
  - Add **gender filter buttons** (`All` / `Female` / `Male`) alongside the search input (matching name, gender, or trait like `"warm"`, `"firm"`, `"gravelly"`).
  - Show human-readable labels (`Zephyr · Female · Bright`, `Ara · Female`) and audition via `/api/agent-profiles/voice-samples/${voice.auditionVersion}/${voice.id}`.
- **MCP (`packages/api/src/game-mcp/server.ts`):**
  - `list_agent_voices` returns `id`, `name`, `gender`, `provider`, `trait`, and per-voice `samplePath`.
  - `create_agent` / `update_agent` automatically accept all 30 `google-*` IDs via `isPlayerVoiceId`.

#### Studio Backfill Controls & Producer MCP (`production-studio.ts`, `production-media-contracts.ts`, `audio-generation-panel.tsx`)
- **Preview (`GET /audio` & `read_production_audio`):**
  - Include whether the track contains Google clips (`hasGeminiClips: boolean`) and per-mode cost estimates (`estimatesByMode: { flex, batch, flex_fallback, standard }`) plus active `geminiDeliveryMode` and batch status (`batchState`, `lastPolledAt`) on existing tracks.
  - Display human-readable voice names (`stockVoiceById(voice.voiceId)?.name ?? voice.voiceId`) instead of raw `google-zephyr` slugs in `AudioGenerationPanel`.
- **Queue backfill (`POST /audio` & `generate_production_audio`):**
  - Accept optional `geminiDeliveryMode?: "flex" | "batch" | "flex_fallback" | "standard"` (defaults to `"flex"`, preserving backward compatibility for existing callers).
  - In `AudioGenerationPanel`, when the cast includes Gemini voices, show a clean mode selector before **Generate full audio track**:
    - **Flex (50% off, fast sync)** *(default)*
    - **Batch API (50% off, async up to 24h)**
    - **Flex with Standard fallback**
    - **Standard (full price, fastest)**
  - **Retry missing clips (`POST /audio/:trackId/retry` & `generate_production_audio` retry):** Allow optional `geminiDeliveryMode` override on retry (e.g., if a Batch or Flex-only backfill had a few failed clips, the producer can finish those remaining clips on Flex or Standard without re-billing ready clips!).
- **Live Voice Recovery (`packages/api/src/services/audio-voice-recovery.ts`):**
  - Update `deliveryHash(recipe)` to include `model` (when present) alongside `provider` and `voiceId`.

---

## Rollout, Qualification & Validation Plan

### Phase 1: Provider-Free Implementation & Automated Checks
1. **Database migration:** Add `gemini_delivery_mode` and `gemini_batch_state` to `game_audio_tracks` (plus schema/Drizzle types).
2. **Engine (`@influence/engine`):**
   - Update `voice-catalog.ts` (30 gendered Gemini voices, `VoiceAssignment` union, v2 deterministic rotation, per-voice `auditionVersion`).
   - Add `compileGeminiAudioDelivery` in `audio-delivery.ts` + unit tests (all wrapping/inline tags, night/thinking contexts, malformed controls, Unicode, word preservation, zero leaked XML).
   - Update `local-task-budget.ts` for tier-aware `googleUsd` audio reservations + tests.
   - Update `voice-catalog.test.ts` (57 player voices: 34M / 23F, Helios reserved, deterministic gender matching, backward-compatible xAI preservation).
3. **API (`@influence/api`):**
   - Implement `generateGeminiAudio`, `transcodeAudioToMp3`, `generateClipAudio`, and mode/provider-aware estimates in `audio-provider.ts` with provider-free mocked tests (`flex`, `flex_fallback` Standard fallback on final attempt, `standard`, WAV & raw PCM → MP3 transcode, usage evidence capture).
   - Implement `audio-gemini-batch.ts` (JSONL build, Files API upload, `batchGenerateContent` create, delayed async polling, partial-failure clip isolation, retry override) with mocked provider-free tests.
   - Add lease heartbeat during slow sync Flex synthesis in `audio-tracks.ts` + mixed-provider track & recovery tests.
   - Update `voice-samples.ts`, `agent-profiles.ts`, `production-studio.ts`, `production-media-contracts.ts`, `game-mcp/server.ts`, and `check-audio-runtime.ts`.
4. **Web (`@influence/web`):**
   - Add gender filters, trait labels, and per-voice sample URLs in `voice-audition-picker.tsx`.
   - Add producer Gemini delivery-mode selector, batch status display, and human-readable voice names in `audio-generation-panel.tsx`.
   - Update web tests (`agent-form-draft-recovery.test.tsx`, picker & panel tests).
5. **Baselines:**
   - `bun run test`
   - `bun run test:postgres`
   - `bun run check`
   - `bun packages/api/src/scripts/check-audio-runtime.ts`

### Phase 2: Operator-Approved Paid Audition & Qualification (Separate Budgeted Step)
1. **Verify live voice metadata (free read):** Query `GET /v1beta/voices?type=prebuilt` with `GEMINI_API_KEY` and verify all 30 gender/style labels before freezing.
2. **Generate 30 Gemini audition samples:** Run `prepareVoiceSamples(db, { provider: "google" })` (~1,530 chars total, < \$0.05) and **audition the voices** (including evaluating whether any Gemini voice is a future candidate to replace House `helios`).
3. **2-clip Batch API smoke check:** Verify `batchGenerateContent` request/response shape (audio MIME type, style handling, and `usageMetadata`) on `gemini-3.8-flash-tts` before enabling Batch in production.
4. **Mixed-cast localhost API game qualification:** Run one budgeted localhost Audio Mode game (`flex_fallback`) and one Studio backfill (`flex` / `batch`) with mixed Gemini + xAI cast:
   - Verify Flex `service_tier`, token `usage`, and WAV→MP3 quality across speech, thinking, night-speech, night-thinking, and inline vocal bursts.
   - Verify **viewer–Studio–export parity** (playback timing, seeking, music ducking, Studio preview, and encoded MP4 export) alongside a historical xAI game to prove zero regressions.
5. **Docs update (same branch):** Update `docs/audio-mode.md` with Gemini 3.8 Flash TTS Flex/Batch contracts, dual-provider catalog, WAV→MP3 transcode, and sample preparation instructions.
