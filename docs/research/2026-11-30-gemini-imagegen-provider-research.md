---
title: Native Gemini image generation provider research (Visual Mode, harmonization, and cutouts)
date: 2026-11-30
status: implemented
---

# Native Gemini Image Generation Provider Research

Research-only architectural audit and feasibility assessment for adding Google Gemini native image generation (**Nano Banana**) as a separate image provider in The House, covering:

1. **Visual Mode scene generation** (Influence rooms, single-view scenes, and regional multi-panel crops; Werewolf village scenes).
2. **Multi-panel scene harmonization** (`visual-scene-renderer.ts`) and **character variants** (`visual-character-variants.ts`, Werewolf wolf forms).
3. **Agent / character image generation** paired with the deployed **BiRefNet background removal (cutout) service**.

No production code, schema migrations, paid inference calls, or deployments were executed for this audit. All Google model capabilities and prices were audited against the official Gemini Developer API documentation and `@google/genai` SDK source on **2026-11-30**.

---

## Executive Recommendation

**Yes — adding a separate `google` image generation provider is well-suited for The House, best rolled out in two deliberate phases:**

- **Phase 1 (Strong immediate fit — Visual Mode opaque scenes & harmonization):**
  - Target **`gemini-nano-banana-2.1`** (GA Oct 6, 2026) over the existing `@google/genai` `3.6.1` Interactions API (`v1`) client using `GEMINI_API_KEY`, with **`gemini-3-pro-image`** (Nano Banana Pro) as an optional premium/comparison route for complex multi-panel harmonization.
  - All Visual Mode room backgrounds, single-view scenes, regional crops, and multi-panel harmonizations are **`background: "opaque"`** — zero transparency is required.
  - Every regional panel already passes **1 room backdrop + up to 4 cast references (≤ 5 total)**, which aligns directly with Nano Banana 2.1's documented high-consistency envelope (up to 4 character consistency images + up to 10 object images = 14 max).
  - At **`$0.0336` (1K) / `$0.0504` (2K)** per image output (`$30/1M` image output tokens + `$1.50/1M` inputs), `gemini-nano-banana-2.1` is **roughly parity with OpenAI Flare/Sunburst (`~$0.034–$0.047+`)** and **more than 2× cheaper than the xAI `grok-imagine-image-2.0` fallback (`$0.08 + $0.01/ref = $0.13` for a 5-ref scene)**.
  - Keep OpenAI `gpt-6-sol` (`composition-sol-v4`) as the shared post-generation head/identity verifier in Phase 1 so Gemini and OpenAI renders are judged against the exact same acceptance bar.
  - Key Phase 1 caveat to verify empirically in a bounded prototype: **2:1 aspect ratio (`3072×1536`)** used by empty wide panoramas and multi-panel harmonizations (and `1:2` `768×1536` for 4-panel 13–16p crops) is not a named Nano Banana aspect ratio enum (`16:9` and `21:9` exist, not `2:1`).

- **Phase 2 (Opt-in / conditional — Agent portraits & Werewolf wolf forms via BiRefNet cutout):**
  - Gemini Nano Banana does **not** natively generate transparent PNGs with an alpha channel (`ImageResponseFormat` only controls `aspect_ratio`, `image_size`, `mime_type`, and `delivery`).
  - However, The House **already has an inline opaque-to-transparent handoff** (`prepareTransparentCharacterImage` -> `character_cutouts` -> AWS Batch `HouseCutouts-prod` BiRefNet worker), originally built for the opaque xAI fallback.
  - Making an opaque provider *primary* for interactive character generation or Werewolf wolf forms hits **six concrete friction points** in the current codebase/infra (hard-disabled on staging, no local Docker dispatcher, 60–120s Fargate latency, `maxvCpus: 4` / 2-job concurrency cap, `"transparent background with real alpha"` prompts that trigger fake checkerboards, and `#161616` pre-cutout letterboxing). Keep OpenAI Flare/Sunburst primary for interactive character creation until those gaps are explicitly addressed; Gemini + BiRefNet is immediately viable as a prod-only/batch opt-in or fallback alongside xAI once opaque-backdrop prompting is added.

---

## 1. Current House Image Generation Architecture

### 1.1 Active Pipelines & Hardcoded Provider Seam

All modern image generation in The House flows through one provider module and one durable journal:

| Layer | Owning Files | Current Contract |
|---|---|---|
| Image provider | `packages/api/src/services/visual-image-provider.ts` | Closed union `VisualImageProvider = "openai" \| "xai"`. Hardcoded dispatch loop `["openai", "xai"]`. `VISUAL_IMAGE_QUALITY = "medium"`. Max `5` reference PNGs, no masks. Dimensions: multiples of `16` in `[16, 3840]`, area `655,360–8,294,400` px, aspect `<= 3:1`. `300_000` ms HTTP timeout. |
| OpenAI primary | `visual-image-provider.ts:17-19,76-84` | `operation === "create"` -> `gpt-image-2.6-flare`; `operation === "edit"` -> `gpt-image-2.6-sunburst`. Uses multipart `/v1/images/edits` whenever `references.length > 0`, JSON `/v1/images/generations` when `0`. Requests `output_format: "png"`, `background: "transparent" \| "opaque"`, exact `size: "${width}x${height}"`. |
| xAI fallback | `visual-image-provider.ts:69,84-88,154` | `grok-imagine-image-2.0` on `/v1/images/{edits\|generations}` with `resolution: "2k"`, `quality: "medium"`, `aspect_ratio: "1:1" \| "16:9" \| "2:3"`. Only fires when `allowFallback === true`, `XAI_API_KEY` is set, and OpenAI fails with HTTP `429` or `5xx` (never on 4xx refusals or timeouts). |
| Durable journal | `packages/api/src/services/visual-render-journal.ts`, `schema.ts:3826-3868` | `visual_render_operations` + `visual_render_attempts` (**Postgres `CHECK (provider IN ('openai', 'xai'))`**, migration `0078`). Retains paid bytes in private bucket (`payloads/v1/binary/<sha256>`) and receipts/evidence in `payloads/v1/json-gzip/<sha256>`. Locks uncertain-charge (`chargeUncertain: true`) attempts until reconciled. |
| Pricing | `packages/api/src/services/visual-pricing.ts` | OpenAI image models: `$5/$1.25` per 1M text in/cached, `$8/$2` per 1M image in/cached, `$30/1M` output. xAI: flat `$0.08/image + $0.01/reference`. Unknown models return `null` (unpriced). |
| Verification | `packages/api/src/services/visual-scene-localization.ts`, `packages/engine/src/visual-localization.ts` | Hardcoded to OpenAI **`gpt-6-sol`** (`composition-sol-v4`, `/v1/responses`, `$2/$10` per 1M). Runs 2 sequential calls per strict view (head boxes + numbered identity matching) or 1 call in best-effort mode. Requires `OPENAI_API_KEY` even before image dispatch (`visual-scene-renderer.ts:51-52`). |
| Legacy square PFP | `packages/api/src/services/avatar-generation.ts` | Katana `gen` (`https://kat.imgnai.com/v1/generation-requests`, opaque `1:1` WebP, `$0.0156` fixed estimate). Separate legacy route; out of scope for the Visual Mode provider seam. |

### 1.2 Every Image Call Shape in The House

| Call Site | File & Line | Op / OpenAI Model | Background | Target Dimensions (Aspect) | References Passed | Count |
|---|---|---|---|---|---|---|
| Empty room library (8 Influence rooms) | `visual-game-assets.ts:123` | `create` (`flare`) | `opaque` | `1536×864` (`16:9`) | None | 0 |
| Empty wide panorama (>4p, no backdrop) | `visual-scene-renderer.ts:140` | `create` (`flare`) | `opaque` | `3072×1536` (`2:1`) | None | 0 |
| Single-view scene (≤ 4 players) | `visual-scene-renderer.ts:160` | `create` (`flare`) | `opaque` | `1536×864` (`16:9`) | `[backdrop?, ...cast(1–4)]` | 1–5 |
| Regional panel crop (>4p) | `visual-scene-renderer.ts:160`, `visual-scene-crops.ts:5-13` | `create` (`flare`) | `opaque` | 2p: `1536×1536` (`1:1`)<br>3p: `1024×1536` (`2:3`)<br>4p: `768×1536` (`1:2`) | `[regionCrop, ...cast(1–4)]` | 2–5 |
| Multi-panel harmonization | `visual-scene-renderer.ts:104` | `edit` (`sunburst`) | `opaque` | `3072×1536` (`2:1`) | `[stitchedAssembly, ...panels(2–4)]` | 3–5 |
| Werewolf wolf form variant | `visual-character-variants.ts:34` | `edit` (`sunburst`, `allowFallback: false`) | `transparent` | `1024×1536` (`2:3`) | `[characterRef]` | 1 |
| Game-start missing full-body | `visual-game-assets.ts:105` | `edit` (`sunburst`) | `transparent` | `1024×1536` (`2:3`) | `[portraitRef]` | 1 |
| Workspace full-body / Visual update | `visual-profile-generation.ts:43`, `agent-visual-update-generation.ts:72` | `create` or `edit` | `transparent` | `1024×1536` (`2:3`) | `[existingBodyOrAvatar?]` | 0–1 |
| Championship artwork | `championship-artwork.ts:197` | `create` or `edit` | `transparent` | Body `1024×1536` (`2:3`)<br>Avatar `1024×1024` (`1:1`) | `[companionArt?]` | 0–1 |

Additional notes verified from source:
- **No prior scene frames are sent as image references.** Seat stability comes from carrying `previous.plan.placements`, and unchanged arrangements reuse the prior scene (`sameVisualArrangement`).
- **Werewolf background plates** (`round-table.png`, `pack-cellar.png`, `moonlit-lane.png`) are static pre-authored assets copied into `visual_artifacts` — no room-generation calls happen for Werewolf (`werewolf-scene-plan.ts:12-23`).
- **Workspace portrait crops** (`exportCharacterPortrait`, `visual-profile-generation.ts:12-26`) perform zero imagegen calls — they detect a head box via `gpt-6-sol` and crop original full-body pixels with Sharp (`512×512` WebP).
- **Character transparency validation** (`character-transparency.ts:3-12`): requires RGBA PNG where raw alpha contains both fully transparent (`=== 0`) and opaque (`>= 250`) pixels.

---

## 2. Deployed Background Removal / Cutout Service Audit

The background removal service is **deployed and live in production** (`house-render-infra/infra/house-cutouts-stack.ts`, `docs/deployment/character-cutouts.md`):

- **Model & worker (`workers/character-cutouts/`):** Pinned recipe `birefnet-general-58f621f0-rembg2.0.86-r1` (`rembg==2.0.86`, `onnxruntime==1.31.0`, `BiRefNet-general-epoch_244.onnx` baked into the image with verified SHA-256). Runs CPU-only (`ARM64`), non-root (`65534:65534`).
- **AWS Batch (`HouseCutouts-prod`, account `978355607658`, `us-west-1`):**
  - Dedicated VPC (0 NAT gateways, TCP 443 egress only), Fargate `maxvCpus: 4`, `spot: false`, `2 vCPU / 16 GiB RAM` per job (20 min timeout, 1 retry).
  - Deployed revision `:2` measured **38.6s** inference+upload and **9.61 GB** peak RSS in prod canary (median 20.74s local ARM64).
- **API & callback flow (`character-cutouts.ts`, `character-cutout-dispatcher.ts`, `routes/character-cutouts.ts`):**
  - Deduped on `(source_hash, recipe)`. Per-job 32-byte random hex Bearer capability token (`token_hash` stored as SHA-256).
  - Worker claims (`POST /api/internal/cutouts/:id/claim`), fetches source (`GET /source`, verifies SHA-256), uploads PNG (`PUT /result`, 32 MiB cap). `acceptCutout` verifies exact dimensions, 4-channel RGBA PNG, and `alpha.some(v === 0) && alpha.some(v >= 250)`.
  - Private cutouts (`privateSource: true`, used by inline generation and wolf forms) stay in private S3 (`payloads/v1/binary/<sha256>`); public cutouts publish to `characters/<sha256>.png`.
  - `startCharacterCutoutDispatcher` polls every **15s** on `game-worker`, hard-capped at **2 concurrent jobs**.
- **Existing inline handoff (`transparent-character-image.ts`):**
  - `visual-render-journal.ts` already passes every `background: "transparent"` result through `prepareTransparentCharacterImage`. If opaque, it enqueues a private BiRefNet job (`enqueueCutout(db, bytes, true)`), either pausing `character_reference_jobs` at `stage = "background"` (`waitForBackground: false`) or polling Postgres every 1s (`wait = true`).
  - Failed cutouts can be retried via `retryCharacterCutout` without re-calling the image provider.

### Gaps If Using an Opaque Provider for Agent Art / Wolf Forms

1. **Staging is hard-disabled (`character-cutouts.ts:15`):** `INFLUENCE_DEPLOYMENT_ENVIRONMENT === "staging"` / `NODE_ENV === "staging"` forces `cutoutMode() === "disabled"`, causing `prepareTransparentCharacterImage` to throw immediately.
2. **Local dev has no auto-dispatcher (`character-cutout-dispatcher.ts:10,17`):** In `CHARACTER_CUTOUT_MODE=local`, the worker skips launching Docker (only `bun run cutouts:backfill` spawns `house-character-cutouts:local`), so inline `prepareTransparentCharacterImage` waits indefinitely unless a local cutout runner is running.
3. **Interactive latency & capacity ceiling:** Adding dispatcher poll (≤15s) + Fargate startup + ~39s BiRefNet takes ~60–120s per character vs ~9.5s for OpenAI Flare native alpha, with a 2-job concurrent cap (`maxvCpus: 4`, shared 8-vCPU account Fargate quota).
4. **Synchronous polling callers:** `visual-character-variants`, `visual-game-assets`, `agent-visual-updates`, and `championship-artwork` all block (`wait = true`), holding worker leases/timeouts during Batch execution.
5. **Prompt & dark-letterbox hazards:** All 5 character prompts explicitly request `"transparent background with real alpha"`, which causes non-transparent models to draw fake checkerboards. Additionally, `visual-image-provider.ts:138-139` pads non-OpenAI images with `#161616` bars via `fit: "contain"` before cutout, risking dark edge bleed on BiRefNet.
6. **Redundant wolf-form cutout demand (`visual-character-variants.ts:48-49`):** Always inserts a `characterCutoutDemands` row even when `renderDurableVisualImage` already returned a transparent PNG via `prepareTransparentCharacterImage`.

---

## 3. Google Gemini Native Image Generation Audit (`2026-11-30`)

Imagen models are **shut down** in the Gemini API. Native image generation uses the **Nano Banana** model family over the **Interactions API (`v1`)** — the exact same `@google/genai@3.6.1` SDK and `GEMINI_API_KEY` already integrated for text gameplay ([native-google.md](../../native-google.md)).

### 3.1 Model Lineup & Audited Standard Pricing

Audited `2026-11-30` from `https://ai.google.dev/gemini-api/docs/pricing` and `https://ai.google.dev/gemini-api/docs/image-generation`:

| Model ID | Release | Input ($/1M) | Text + Thinking Out ($/1M) | Image Out ($/1M) | Est. Output Cost per Image | Max Refs (Doc Guidance) | Tiers | House Fit |
|---|---|---:|---:|---:|---|---|---|---|
| **`gemini-nano-banana-2.1`** | Oct 2026 (GA) | `$1.50` | `$7.50` | **`$30.00`** | **1K: `$0.0336`** (1,120 tok)<br>**2K: `$0.0504`** (1,680 tok)<br>**4K: `$0.113`**\* | Up to 14 (≤10 objects + ≤4 characters) | Standard, Batch (50% off); **no Flex** | **Primary candidate** (Visual Mode scenes, panels, harmonization) |
| **`gemini-3-pro-image`** (Nano Banana Pro) | Nov 2025 (GA) | `$2.00` (`~$0.0011`/ref @ 560 tok) | `$12.00` | `$120.00` | **1K/2K: `$0.134`** (1,120 tok)<br>**4K: `$0.24`** (2,000 tok) | Up to 14 (≤6 objects + ≤5 characters + ≤3 style) | Standard, Batch; **no Flex** | **Premium / A-B comparison** (complex harmonization, 5-char scenes) |
| `gemini-3.1-flash-image` (Nano Banana 2) | Feb 2026 (GA) | `$0.50` | `$3.00` | `$60.00` | 0.5K: `$0.045`<br>1K: `$0.067`<br>2K: `$0.101`<br>4K: `$0.151` | Up to 14 (≤10 objects + ≤4 characters) | Standard, Batch; **no Flex** | **Skip** — superseded by 2.1 at 2× image output cost |
| `gemini-3.1-flash-lite-image` (Nano Banana 2 Lite) | 2026 (GA) | `$0.25` | `$1.50` | `$30.00` | 1K: `$0.0336` (1,120 tok) | **Not optimized for multi-ref or edits** | Standard, Batch; **no Flex** | **Skip for scenes** — same `$0.0336` 1K image cost as 2.1, weak multi-ref |
| `gemini-2.5-flash-image` | Legacy | — | — | — | 1,290 tok flat | Legacy | Legacy | **Skip** |

\* *Pricing table note:* `pricing.md` states `gemini-nano-banana-2.1` 4K consumes `3,780` tokens (`$0.113`), whereas `image-generation.md` lists `2,520` tokens in its aspect-ratio table. Accounting must always bill from the actual `usage.output_tokens_by_modality` returned on each response, never hardcoded token estimates.

### 3.2 API & SDK Contract Findings (`@google/genai@3.6.1`, Interactions `v1`)

Verified directly from the official OpenAPI v1 schema and `@google/genai` TypeScript source (`image-response-format.ts`, `usage.ts`):

- **Zero-retention synchronous invocation:**
  ```ts
  client.interactions.create({
    model: "gemini-nano-banana-2.1",
    input: [
      { type: "text", text: prompt },
      ...references.map((bytes) => ({
        type: "image" as const,
        mime_type: "image/png",
        data: Buffer.from(bytes).toString("base64"),
      })),
    ],
    store: false,
    stream: false,
    background: false,
    automatic_continuation: false,
    response_format: {
      type: "image",
      mime_type: "image/png", // or "image/jpeg" — always opaque RGB
      aspect_ratio: "16:9",   // optional; omits to match input image aspect
      image_size: "2K",       // "1K" | "2K" | "4K" ("512" is 3.1-flash-image only)
      delivery: "inline",
    },
  }, { retries: { strategy: "none" }, signal })
  ```
- **No native alpha/transparency:** `ImageResponseFormat` has only `type`, `aspect_ratio`, `image_size`, `mime_type`, and `delivery`. Requesting `mime_type: "image/png"` returns an opaque RGB PNG.
- **Image input limits:** Inline base64 supports up to **100 MB per request** (ample for 5–14 reference PNGs, works identically in localhost dev and prod without needing public URLs). External presigned HTTPS URLs also work up to 15 MB/file in staging/prod.
- **Thinking & interim thought images:** Nano Banana models use internal thinking to plan composition. Interim "thought images" are **not charged**; text/thinking tokens appear in `usage.total_thought_tokens` / `usage.output_tokens_by_modality` and bill at the text+thinking output rate (`$7.50/1M` on 2.1).
- **Exact split-modality accounting:** Interactions `v1` `Usage` provides `input_tokens_by_modality`, `output_tokens_by_modality`, `total_input_tokens`, `total_output_tokens`, and `total_thought_tokens`. A `google` image pricing rule can compute exact microUSD directly from modality token counts without guessing image sizes, and fail closed (`null`) if `output_tokens_by_modality` is absent.
- **No Flex tier & no context caching:** All Nano Banana models list Flex inference and Context Caching as **not supported** (Standard synchronous or 24h Batch only). Do not send `service_tier: "flex"` to Nano Banana image models.
- **SynthID:** All generated outputs carry Google's invisible SynthID watermark.

### 3.3 Aspect Ratio & Resolution Mapping Against The House's Exact Geometry

| House Use Case | House Target (`W×H`, Ratio) | Nano Banana 2.1 Setting | Native Output (`W×H`) | Fit Behavior & Risk |
|---|---|---|---|---|
| Influence empty room / Single-view scene (≤ 4p) | `1536×864` (`16:9` = 1.778) | `aspect_ratio: "16:9"`, `image_size: "2K"` (or `"1K"`) | `2752×1536` (1.792)<br>or `1376×768` (1.792) | **Clean fit.** 2K downscales sharply to `1536×864` (<0.8% aspect diff; negligible crop or pad). 1K is cheaper (`$0.0336` vs `$0.0504`) with slight 1.12× upscale. |
| 2-panel regional crop (5–8p) | `1536×1536` (`1:1` = 1.000) | `aspect_ratio: "1:1"`, `image_size: "2K"` | `2048×2048` (1.000) | **Exact aspect match.** Clean downscale to `1536×1536`. |
| 3-panel regional crop (9–12p) | `1024×1536` (`2:3` = 0.667) | `aspect_ratio: "2:3"`, `image_size: "2K"` | `1696×2528` (0.671) | **Clean fit** (0.6% aspect diff). |
| Character full-body / Wolf form (Phase 2) | `1024×1536` (`2:3` = 0.667) | `aspect_ratio: "2:3"`, `image_size: "2K"` | `1696×2528` (0.671) | **Clean fit**; resize with `fit: "cover"` (not `#161616` contain) before BiRefNet so no dark bars appear. |
| Character square avatar (Championship) | `1024×1024` (`1:1` = 1.000) | `aspect_ratio: "1:1"`, `image_size: "1K"` | `1024×1024` (1.000) | **Exact pixel match** (`$0.0336`). |
| **4-panel regional crop (13–16p)** | **`768×1536` (`1:2` = 0.500)** | Nearest: `aspect_ratio: "9:16"` (`0.558`) | `1536×2752` (0.558) | **Mismatch (~11%).** `fit: "contain"` adds horizontal bars; `fit: "cover"` trims ~5.5% from each vertical edge (risking join discontinuity). |
| **Empty wide panorama & Multi-panel harmonization** | **`3072×1536` (`2:1` = 2.000)** | **No `2:1` enum!** Choices:<br>1. Omit `aspect_ratio` w/ `2K` (doc: matches input `3072×1536` assembly)<br>2. `aspect_ratio: "16:9"` (`2752×1536`, 1.792)<br>3. `aspect_ratio: "21:9"` (`3168×1344`, 2.357) | Depends on empirical probe | **Primary technical risk to test before implementation.** For empty panoramas (0 people), `21:9` at `2K`/`4K` + `fit: "cover"` is completely safe. For harmonizations (all cast present), test omitting `aspect_ratio` first so it inherits `assembly`'s `2:1` ratio; if the API snaps to `16:9`/`21:9`, `contain` creates bars while `cover` risks clipping edge contestants. |

---

## 4. Deep-Dive Assessment: Visual Mode vs. Harmonization vs. Character Art

### 4.1 Visual Mode Scenes (`visual-scene-renderer.ts`) — Best Target (Phase 1)

- **Strengths:**
  - Every scene call is opaque (`background: "opaque"`).
  - Reference count is 1–5 (1 backdrop + 1–4 characters), well within Nano Banana 2.1's 14-image budget and right at its 4-character consistency target.
  - Inline base64 reference PNGs already exist in memory (`members.map(r => r.image)` + `backdrop`), matching `visual-image-provider.ts`'s `readonly Uint8Array[]` contract cleanly.
  - Native thinking + interim thought images are specifically engineered for multi-subject spatial staging and prompt adherence (keeping every head separated, respecting left-to-right cast order, preserving room architecture).
  - Cost at `2K` (`~$0.055/panel` incl. input+thinking) is comparable to OpenAI Flare (`~$0.04–$0.06/panel`) and under half of xAI Grok (`$0.13/panel`), and at `1K` (`~$0.038/panel`) may undercut OpenAI while still delivering `1376×768` for `1536×864` views.
- **Open empirical question:** Because Nano Banana accepts up to **14 reference images**, a future experiment could test whether `gemini-nano-banana-2.1` or `gemini-3-pro-image` can render 5–6 player scenes in a **single `16:9` 2K call** without regional splitting + harmonization (cutting a 6-player scene from 3 image calls + 6 verification calls down to 1 image call + 2 verification calls!). Keep existing regional splitting in Phase 1 to preserve viewer/Studio/export parity and apples-to-apples comparison.

### 4.2 Multi-Panel Harmonization (`visual-scene-renderer.ts:86-132`) — High-Value Phase 1 Benchmark

- Harmonization takes `[assembly, ...panels]` (3–5 **opaque** PNGs) and dissolves the vertical seams at `x = joins` across a `3072×1536` wide image.
- Because the `assembly` reference already anchors every character's exact face, outfit, pose, and horizontal coordinate, this is a **seam-healing / lighting-unification edit** rather than from-scratch identity synthesis — a natural strength of conversational image-editing models like `gemini-nano-banana-2.1` and `gemini-3-pro-image`.
- **Failure safety is already built in:** `harmonize` strictly verifies every head with `gpt-6-sol` (`allowMissing: false`) and gracefully retains the verified source panels (`shots.mode = "groups"`) on `VisualIdentityFailure` (`visual-scene-renderer.ts:122-131`).
- **Two things to verify before finalizing Phase 1 harmonization:**
  1. Does omitting `aspect_ratio` with the `3072×1536` `assembly` input actually return a `2:1` image, or does it snap to `16:9` / `21:9`?
  2. Compare `gemini-nano-banana-2.1` (`~$0.055` at 2K) vs `gemini-3-pro-image` (`~$0.14` at 2K) vs OpenAI `gpt-image-2.6-sunburst` on saved multi-panel assemblies (pass rate on `composition-sol-v4`, seam invisibility, and face fidelity across 6–8 characters).

### 4.3 Character Variants (Werewolf Wolf Forms) & Agent Portraits — Phase 2

- **Wolf forms (`visual-character-variants.ts`):**
  - Currently `allowFallback: false` (OpenAI `sunburst` only), 1 reference image (`1024×1536`), `background: "transparent"`.
  - Gemini Nano Banana 2.1 is well suited to style-preserving character edits (keeping clothing/accessories/art style while transforming head/ears/fur/paws), and `2:3` at `2K` matches `1024×1536`.
  - **Requires BiRefNet cutout** after generation, so it depends on:
    1. Opaque-provider prompt adaptation: replace `"transparent background with real alpha, no scenery or floor"` with `"solid flat neutral mid-grey studio cyclorama background, even soft lighting, no cast shadow on background, no scenery, no floor line, no checkerboard pattern"`.
    2. Resizing `2:3` output with `fit: "cover"` (not `#161616` `contain`) before sending to BiRefNet so no dark letterboxing bars confuse segmentation.
    3. Guarding the redundant `characterCutoutDemands` insert at `visual-character-variants.ts:48-49` so already-cut images are not re-queued.
    4. Enabling cutouts on staging (or keeping wolf forms on OpenAI in environments where `cutoutMode() === "disabled"`).
- **Interactive agent profile generation (`visual-profile-generation.ts`, `character-reference-jobs.ts`):**
  - Even though `waitForBackground: false` already handles async BiRefNet cutouts cleanly in `character_reference_jobs`, the 60–120s Fargate wait and 2-job prod concurrency cap make an opaque provider a poor **default** for interactive user character creation compared to OpenAI Flare (~9.5s native alpha).
  - Where Gemini + BiRefNet *does* shine for agent art: (a) operator/admin batch art refresh or alternative style option, (b) secondary fallback when OpenAI is down (alongside or replacing xAI Grok at less than half the cost), or (c) interactive use if BiRefNet is later given higher Fargate concurrency / warm capacity.

---

## 5. Implementation Surface & Integration Checklist (For When Code Begins)

This section maps the exact files and decisions required if we proceed to implement Phase 1 (and optionally Phase 2). **None of these changes have been made yet.**

### 5.1 Database & Schema Changes
- **New migration** widening `visual_render_attempts` constraint from `CHECK (provider IN ('openai', 'xai'))` (`packages/api/src/db/schema.ts:3865`, `0078_visual_render_journal.sql:27`) to `CHECK (provider IN ('openai', 'xai', 'google'))`.
- No changes needed to `visual_artifacts`, `visual_scenes`, `visual_media_versions`, or `visual_character_variants` storage schemas — binary bytes remain in private object storage (`payloads/v1/binary/<sha256>`), preserving full storage-guardrail compliance and historical replay parity.

### 5.2 Provider & Selection Seam
- **`packages/api/src/services/visual-image-provider.ts`:**
  - Widen `VisualImageProvider = "openai" | "xai" | "google"`.
  - Add an explicit provider/model routing option (e.g. `provider?: "openai" | "google"`, `googleModel?: "gemini-nano-banana-2.1" | "gemini-3-pro-image"`, `imageSize?: "1K" | "2K"`) instead of hardcoding `["openai", "xai"]`.
  - Implement Google dispatch using `@google/genai` `client.interactions.create` (`v1`, `store: false`, `stream: false`, `background: false`, `automatic_continuation: false`, `retries: { strategy: "none" }`, `AbortSignal.any([signal, AbortSignal.timeout(300_000)])`).
  - Extract `interaction.output_image.data`, strip `sdkHttpResponse` and raw base64 image data from `receipt` / `failure` evidence, capture `requestId`, `usage`, and `status`, and classify HTTP `429` / `5xx` as `availabilityFailure: true` while treating `4xx` / safety refusals as non-availability failures and transport errors/timeouts as `chargeUncertain: true`.
  - Decide resize policy per provider/aspect ratio (`fit: "cover"` for 0-person room panoramas and `2:3` pre-cutout bodies; verify `2:1` harmonization behavior).
- **Config & selection (`gameConfig` / admin routes / producer repair):**
  - Add an optional `visualImageProvider` (default `"openai"`, preserving existing behavior for all existing and newly created games unless explicitly selected) and optional `visualImageModel` on `gameConfig` and producer visual repair/harmonize requests so operators can run A/B games or repair/harmonize individual scenes with Gemini without affecting default games.
  - Update hardcoded `provider === "xai"` fallback/export checks in `visual-render-journal.ts:132-149`, `visual-best-effort.ts:22`, and `visual-production-export.ts:23` to derive fallback status from `provider !== primaryProvider` rather than literal `"xai"`.
- **Shared verifier dependency:**
  - `visual-scene-localization.ts` remains on OpenAI `gpt-6-sol` in Phase 1. Document clearly that `OPENAI_API_KEY` is still required for Visual Mode verification even when `visualImageProvider: "google"`, and consider a Phase 3 evaluation of Gemini 4 Neon / Hydrogen as an optional verifier (accounting for Gemini's `[ymin, xmin, ymax, xmax]` 0–1000 box format vs `composition-sol-v4`'s normalized `[x, y, w, h]` cyan-grid schema).

### 5.3 Cost Accounting & Budgeting
- **`packages/api/src/services/visual-pricing.ts`:**
  - Add audited pricing for `google` + `gemini-nano-banana-2.1` (`$1.50/1M` input, `$7.50/1M` text+thought output, `$30/1M` image output) and `gemini-3-pro-image` (`$2.00/1M` input, `$12.00/1M` text+thought output, `$120/1M` image output).
  - Read `usage.output_tokens_by_modality` (`IMAGE` vs `TEXT`) + `usage.total_thought_tokens` + `usage.total_input_tokens`; return `null` (unpriced) if modality breakdown is missing or an unexpected service tier is reported.
- **`packages/engine/src/local-task-budget.ts` (optional safeguard):**
  - Note that Visual Mode calls currently bypass `INFLUENCE_LOCAL_TASK_BUDGET`. Adding an optional `googleUsd` reservation hook (or visual ceiling) keeps local qualification probes strictly bounded.

### 5.4 Verification Plan Before Promoting Gemini Visual Mode
1. **Unit & PostgreSQL tests (provider-free):**
   - `visual-image-provider.test.ts`: Google Interactions request compilation (0 refs, 5 refs, aspect/size mapping, `store: false`, no `service_tier: "flex"`), error classification (`429`/`5xx` availability vs `4xx`/safety refusal vs timeout `chargeUncertain: true`), base64 stripping from failure evidence, and opaque-character handoff.
   - `visual-pricing.test.ts`: exact modality-split microUSD math for `gemini-nano-banana-2.1` (1K/2K/4K + thinking tokens) and `gemini-3-pro-image`, rejecting missing modality breakdown as `null`.
   - `visual-render-journal.test.ts`: DB `CHECK` constraint accepts `"google"`, fallback/repair accounting works when primary is `"google"` or `"openai"`.
2. **Bounded localhost qualification probe (explicitly authorized paid run, ~$1–$2 budget):**
   - Test **2:1 aspect-ratio behavior** on `gemini-nano-banana-2.1`: send a real `3072×1536` stitched 2-panel assembly with `aspect_ratio` omitted vs `"16:9"` vs `"21:9"` and inspect exact returned pixel dimensions.
   - Run an A/B on 1 existing Influence or Werewolf game's frozen references: compare `gpt-image-2.6-flare`/`sunburst` vs `gemini-nano-banana-2.1` (1K and 2K) vs `gemini-3-pro-image` (harmonization) on `gpt-6-sol` identity verification pass rate, latency, visual consistency, and realized dollar cost per scene.
   - *(Phase 2 only)* Test 1–2 character full-body / wolf-form renders on a solid neutral cyclorama through the local `house-character-cutouts:local` BiRefNet container and inspect alpha edges + `hasCharacterTransparency`.

---

## 6. Open Decisions Needed Before Writing Code

1. **Scope for initial implementation:** Start with **Phase 1 only** (Visual Mode opaque rooms, scenes, regional crops, and multi-panel harmonization, keeping OpenAI for transparent character generation & wolf forms), or also include **Phase 2** (wolf forms / character art routed through BiRefNet with solid-backdrop prompts)?
2. **Selection UX:** Expose Gemini imagegen as an explicit opt-in per-game / admin / producer-repair choice (`visualImageProvider: "google"`), or also make it an automatic fallback when OpenAI returns `429`/`5xx` (before or instead of xAI `grok-imagine-image-2.0`)?
3. **Default resolution for Gemini Visual Mode:** Prefer **`2K`** (`$0.0504` image output — crisp downscale to `1536×864`, `1536×1536`, `1024×1536`) or **`1K`** (`$0.0336` image output — cheaper, slight upscale on `1536×864` / `1536×1536`)?
4. **Verifier coupling:** Confirm keeping OpenAI `gpt-6-sol` (`OPENAI_API_KEY`) as the shared head/identity verifier in Phase 1 (recommended for fair A/B comparison), or prioritize a Gemini-based verifier in parallel?

---

## 7. Implementation Record (2026-12-01)

All operator-approved recommendations from this research were implemented on `house_game_initial_review`:

1. **Scene verifier upgraded to `gpt-6.2-sol`** (`visual-scene-localization.ts`, `visual-pricing.ts`):
   - Upgraded `VISUAL_LOCALIZATION_MODEL` from `gpt-6-sol` to `gpt-6.2-sol` with `max_output_tokens: 32_768` (medium reasoning ceiling) and standard/long-context pricing while retaining historical `gpt-6-sol` accounting.
2. **Native Google Gemini image provider & xAI fallback replacement** (`visual-mode.ts`, `visual-image-provider.ts`, `visual-pricing.ts`, `visual-render-journal.ts`, migration `0182_visual_google_provider.sql`):
   - Added `google:gemini-nano-banana-2.1` and `google:gemini-3-pro-image` over Interactions `v1` (`POST /v1/interactions`, `store: false`, `model_output`-only extraction, base64 stripped from failure evidence, `fit: "cover"` for close aspect ratios & empty panoramas, omitted `aspect_ratio` for `2:1` harmonization edits).
   - Replaced the `xai` (`grok-imagine-image-2.0`) fallback with `google` (`gemini-nano-banana-2.1`), added symmetric `google` -> `openai` fallback, widened `visual_render_attempts_provider_check` to `('openai', 'xai', 'google')`, and preserved historical `xai` reads/pricing.
   - Added fail-closed split-modality pricing via `output_tokens_by_modality` + `total_thought_tokens`.
3. **Gemini + BiRefNet transparent cutout pipeline** (`visual-image-provider.ts`, `visual-character-variants.ts`, `character-cutout-dispatcher.ts`, `package.json`):
   - Adapted transparent-character prompts for Google requests to use a flat neutral mid-grey (`#808080`) studio cyclorama and mid-grey pre-cutout padding so BiRefNet cleanly removes the backdrop.
   - Skipped redundant `character_cutout_demands` when the rendered character already has real alpha.
   - Added local Docker BiRefNet auto-dispatch (`CHARACTER_CUTOUT_MODE=local`, lazy `0.0.0.0:3018` callback listener for `host.docker.internal:3018`, `house-character-cutouts:local`) wired into `dev:game-worker` and `dev:api`.
   - Kept OpenAI primary for interactive agent profile PFP creation for now, with Google + BiRefNet as its fallback.
4. **Per-game & Studio model selection UI/API** (`visual-policy.ts`, `routes/games.ts`, `routes/werewolf.ts`, `werewolf-lobbies.ts`, `visual-media-repair.ts`, `visual-media-control.ts`, `visual-media-worker.ts`, `create-game-form.tsx`, `scene-repair-panel.tsx`, `production-scenes.tsx`, `production-recovery-tools.tsx`, `visual-operations.tsx`):
   - Added `"Visual image model"` selector (`openai:gpt-image-2.6`, `google:gemini-nano-banana-2.1`, `google:gemini-3-pro-image`) to Influence & Werewolf game creation when Visual Mode is enabled, persisted in frozen game config.
   - Added `"Image model"` override selector to Studio scene repair/harmonize/continue, missing-scene render confirmation, wolf-form recovery, and Influence `VisualOperations` without breaking default historical `inputHash` stability.
   - Remaining optional follow-up: bounded live paid check on an existing 6+ player Werewolf game to empirically confirm `2:1` harmonization dimensions and Gemini + BiRefNet wolf-form alpha edge quality.
