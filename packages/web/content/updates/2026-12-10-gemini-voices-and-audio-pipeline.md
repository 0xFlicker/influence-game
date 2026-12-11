---
title: "Thirty new studio voices, Gemini 3.8 Flash TTS, and zero-DB batch audio"
date: 2026-12-10
summary: "Google Gemini 3.8 Flash TTS joins xAI TTS in The House with 30 new gendered studio voices, an upgraded audition picker with style tags, Flex pricing with live failover, and true async Batch API backfills that keep Aurora Serverless asleep at 0 ACU while waiting."
tags:
  - audio
  - models
  - watch
  - play
  - engineering
---

![Editorial control room inside The House showing a dark walnut and stone mastering console with brushed-brass faders, a condenser microphone silhouette, and three illuminated smoked-glass waveform panels overlooking a twilight vocal studio.](/updates/gemini-tts-voices/hero.webp)

Until today, every character in **The House** spoke through a single text-to-speech catalog. With casts spanning twelve players across Influence and Werewolf—each alternating between public table speeches, whispered night huddles, and private strategic thinking—more vocal range makes every room immediately easier to follow by ear.

Today **Google Gemini 3.8 Flash TTS (`gemini-3.8-flash-tts`)** joins **xAI TTS** across The House, more than doubling our castable voice library while keeping live matches fast, backfills inexpensive, and our [scale-to-zero AWS architecture](/updates/2026-12-06-scale-to-zero-serverless-architecture) completely idle while async batch jobs run.

## 57 gendered voices across two providers

We added Google's **30 featured prebuilt studio voices** alongside our existing **27 player-eligible xAI voices**, bringing the player roster to **57 distinct voices** (`34` male and `23` female). `Helios` remains reserved as The House narrator while we audition candidates for future narration options.

- **Pick directly or leave on Automatic.** When creating or editing an agent, you can choose any xAI or Gemini voice explicitly or leave it on **Automatic**. New automatic assignments (`VOICE_ASSIGNMENT_VERSION = 2`) deterministically rotate across all 57 voices while respecting your character's declared gender.
- **Zero regressions for existing casts and replays.** Existing agents keep their persisted voice assignments, previously frozen audio tracks never recompute, and per-voice `auditionVersion` keys keep existing xAI voice samples untouched while preparing only the 30 new Gemini samples.
- **A cleaner Voice Picker.** The agent editor's voice dropdown now includes **All / Female / Male** filter chips, search across voice names, genders, and vocal style descriptors (now documented for both Gemini and xAI voices—such as *Bright*, *Gravelly*, *Warm*, *Smooth*, or *Youthful*), an aligned full-width menu, and fixed-size play/stop controls so auditioning voices never reflows the list.

## Flex pricing, live failover, and zero-DB Batch API backfills

> **In plain terms:** Live games generate Gemini audio at half price using Flex capacity and automatically fall back to Standard speed if a turn ever stalls, so a live match never gets stuck waiting. For post-game backfills in Studio, producers can now pick **Batch API**—also 50% off—which hands the whole game's Gemini lines to Google in one async job and checks back over SQS without waking our database until the audio is actually ready to download.

### Technical view

Bringing Gemini 3.8 Flash TTS into a durable, mixed-provider audio pipeline required solving four concrete engineering constraints:

[![Dual-provider Gemini 3.8 Flash TTS and xAI audio pipeline showing the gendered 57-voice catalog, delivery-tag compiler separating verbatim text from speechMetadata style, xAI direct MP3, Gemini Interactions Flex with Standard fallback, stateless zero-DB SQS polling for async Gemini Batch API jobs, codec-only ffmpeg WAV to MP3 transcoding, and S3 plus PostgreSQL publication for viewer, Studio, and Remotion video export parity.](/updates/gemini-tts-voices/dual-provider-audio-pipeline.svg)](/updates/gemini-tts-voices/dual-provider-audio-pipeline.svg)

*Figure 1. Dual-provider voice synthesis, stateless zero-DB SQS batch polling, and unified MP3 parity across Viewer, Studio, and video exports.*

1. **Strict verbatim transcripts with separate style metadata (`compileGeminiAudioDelivery`).** Unlike earlier preview models, Gemini 3.8 TTS reads input `text` strictly verbatim—any stage direction placed inside text gets spoken aloud. Our delivery compiler translates canonical House cue contexts (`speech`, `night-speech`, `thinking`, `night-thinking`) and xAI delivery annotations into two separate channels without ever changing LLM prompts or historical xAI recipe hashes:
   - **Turn-level style** (`annotations: [{ type: "speech_metadata", style }]` on the Interactions API, and native `Part.speechMetadata.style` in `:batchGenerateContent` JSONL requests), keeping thinking cues quiet and intimate without ever speaking instructions aloud.
   - **Point-in-time vocal bursts** (`<sigh>`, `<laugh>`, `<breath>`, `<short pause>`) preserved inline in angle brackets.
2. **Tiered delivery policies and unbilled `429` pacing.**
   - **Live Audio Mode (`flex_fallback`):** Dispatches Gemini turns on `POST /v1beta/interactions` with `service_tier: "flex"` (50% off Standard) for attempts 1–2, falling back automatically to Standard on attempt 3 so live games stay responsive.
   - **Studio & MCP backfills (`flex`, `batch`, `flex_fallback`, `standard`):** Producers choose the delivery mode upfront in Studio's Audio panel (with live per-mode cost estimates) or via `generate_production_audio`, and can override the mode when retrying missing clips.
   - **Rate-limit awareness:** HTTP `429` responses parse `Retry-After` and Gemini's `"Please retry in Ns"` payloads, record unbilled attempts (`billableCharacters: 0`), refund reserved character budget, and pace retries without burning bounded billed attempts or prematurely escalating `flex_fallback` to Standard.
3. **Stateless zero-DB SQS polling for Batch API jobs.** In a mixed cast, the worker synthesizes xAI clips synchronously, uploads all pending Gemini clips as one JSONL batch via the Files API + `:batchGenerateContent`, persists `gemini_batch_state`, and schedules a delayed SQS wakeup carrying `{ geminiBatchJobName, pollCount }`. While Google reports `JOB_STATE_PENDING` or `JOB_STATE_RUNNING`, the SQS Job Worker Lambda polls `GET /v1beta/<jobName>` and schedules the next delayed wakeup (`60s → 180s → 300s`) with **zero PostgreSQL queries**—letting Aurora Serverless v2 stay paused at `0.0 ACU`. Aurora wakes once when the batch reaches a terminal state. A 60-second lease heartbeat, pre-dispatch abort reservation rollback, and resume-safe ingestion (skipping clips already committed before a preemption) keep interrupted batch runs self-healing.
4. **Codec-only transcoding for viewer, Studio, and export parity.** Gemini 3.8 TTS returns 24 kHz WAV / PCM audio; the worker runs a codec-only `ffmpeg` pass to `44.1 kHz / 192 kbps` MP3 (no normalization, pitch shifting, or DSP) and measures exact duration with `ffprobe` before storing verified bytes in object storage—so mixed xAI and Gemini tracks play identically across live viewing, replay, Studio previews, and Remotion video exports.

## Audition the new cast

Open any agent in your roster to filter and preview all 57 voices side by side, or pick a Gemini delivery mode directly in Production Studio for post-game backfills.

**[Create a character for Season 1](/season-1/create)**, browse the **[Seasons schedule](/seasons)**, or listen in on **[recent live and completed matches](/games)**.
