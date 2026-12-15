# Puzzler House Presentation, Audio/Music, Thinking & Agentic Reasoning Plan

**Date:** 2026-12-15  
**Status:** Agreed design — ready for phased implementation  
**Scope:** Bring Puzzler (`gameKind = "puzzler"`) up to The House's production presentation, audio/music, thinking, producer reasoning observability, and agentic reasoning standards.

---

## 1. Locked Architectural Decisions

1. **Unified House Pipeline:** Converge Puzzler into the shared `HouseReplay` / Production Studio / audio / Cloud Batch render pipeline rather than maintaining a parallel `PuzzlerReplay` / `PuzzlerStudio` / local-only export stack. Keep Puzzler operator-gated (`manage_competitions` / `producer`) and strictly excluded from public Influence/Werewolf feeds (`ordinaryGameFilter()` split into public-ordinary vs operator-supported inspection/production filters).
2. **Retire Frozen Per-Version `renderer.js` (Clean Break):** With only 1 legacy Puzzler match in staging and 0 in production/dev, backwards compatibility with old frozen `renderer.js` artifacts is not required. Retire per-version `renderer.js` playback blobs and remove the single legacy staging game during rollout. Plugin `rules.js`, `context.js`, and `presentation.js` remain frozen QuickJS bundles.
3. **Bounded Plugin Board Customization (Pure QuickJS Data):** Keep plugins 100% deterministic QuickJS data with zero browser JS execution. Add a bounded declarative `svg` board block (safe vector primitives + host-resolved seat colors/symbols/labels/portrait anchors inside a fixed `viewBox`) alongside upgraded House primitives (`grid`, `zones`, `table`, `inventory`), rendered inside a House-controlled board slot.
4. **Stage Composition & Collapsible Board Policy:**
   - **16:9 Wide (`1600×900` desktop & landscape export):** Composed full-body room (custom background + transparent full-body character cutouts + staggered perspective floor rows + head-anchored bubbles + 450 ms `StageCrossDissolve`) with a docked board panel when present (prominent on `play` beats, compact docked panel on `conversation` beats).
   - **Narrow / Portrait Live Playback:** Auto-expanded board on `play` beats; collapsed to an interactive **Board tab** on `conversation` beats so crop-and-pan full-body speakers and speech/thought bubbles get full mobile readability. Users can expand/collapse the Board tab anytime (zero scrollable containers inside the player).
   - **Narrow / Portrait Video Export:** Deterministic auto-show on `play` / `rules` / `results` beats and auto-hide on `conversation` beats, with an optional Studio cut override.
5. **Strict Spoken Message Beat Timing:** Spoken message display time is driven **only** by spoken message text (`visualSpeechReadingMs(speechTextOnly)` — never player names, participant counts, titles, captions, or multi-page auxiliary blocks). Once TTS audio is attached, `recording.durationMs` drives spoken message time with word-aligned pagination (`alignedPage`). Multi-page `context` or `inventory` blocks must never multiply or hold a conversation message across extra beats.
6. **Thinking Display & Producer Reasoning Traces:** Remove all "no thinking/reasoning" restrictions on Puzzler playback and observability.
   - Surface `Show thinking` on both spoken `conversation` moments (pre-speech) and actor-owned `play` moments (pre-action), reusing the existing House `ThinkingFocus` / `SceneThinkingProvider` layered scale + zoom renderer with the background pinned to the top and `thoughtTiming()`.
   - Keep `pass` turns and intermediate tool lookups out of viewer playback, while persisting **all** turns (including passes and tool lookups) into `private_decision_trace` manifests (`writePrivateDecisionTrace`) and unlocking producer trace inspection (`list_trace_manifests`, `read_trace_content`, `search_reasoning_traces`, `read_game_thinking`).
7. **Host-Owned Agentic Reasoning Stack:** Bake the full House agentic stack into the Puzzler host runtime so every game benefits automatically:
   - Default `reasoning: { effort: "medium" }` with an optional per-match operator override.
   - Per-seat `promptCache: { key }` + stable append-only prefix + cross-turn reasoning passback.
   - Native agentic tool loop (`ModelToolExecutor`) combining plugin `lookup` tools with built-in House `seat-memory-index` vector/stem search over the seat's authorized dialogue and events.
   - Inject `audioDeliveryGuidance` and `THINKING_CONTENT_GUIDANCE` into contestant prompts.
8. **Build-Time Custom Room Background Generation:** Generate custom room backgrounds once per competition version at build time (1 main arena room + additional side-chat/mingle rooms when `design.communication` policies call for them), style-anchored on the operator's chosen Influence/Werewolf room plate via `visual-image-provider.ts` (`operation: "edit"`) with game design details in the prompt, tracked in `visual-render-journal`, stored as `CompetitionMediaAsset` (`provenance: { kind: "generated" }`), and optionally regeneratable by operators from the library/Studio.
9. **Full House TTS + `/acemusic` Puzzler Music Suite:**
   - Generate a shared House Puzzler instrumental music suite locally via `/acemusic` (3–4 tracks: Rules/Intro, Conversation, Strategy/Play, Results) committed under `packages/web/public/music/puzzler/v1/` and wired into `compileAudio()` with speech ducking (`audioGain`) and Studio music/volume controls.
   - Wire full House TTS parity via `audio-source` / `audio-tracks` / `audio-publication`: contestant `AgentProfile` voices for spoken messages and thinking beats, plus House narrator voice for `rules`, `play` action summaries, and `results`.
10. **Host-Orchestrated 4-Role Multi-Model Builder, 2-Gate Validation & Per-Phase Cost Breakdown:**
    - Use Option B (host-orchestrated OpenAI Agents API `sessions.update(id, { agent: { model, reasoning } })` on the same warm `/workspace` container, keeping `multi_agent: { enabled: false }` for deterministic model enforcement and clean pricing attribution).
    - Expose model pickers in the builder form using the standard House `ModelCombobox`, **pre-filtered to applicable OpenAI 6+ tier models only** (e.g. `openai:gpt-6-luna`, `openai:gpt-6.1-sol`, `openai:gpt-6.1-terra`, `openai:gpt-6.2-sol`, `openai:gpt-6.2-astra`, `openai:gpt-6.3-astra` — configured, priced, unretired, not cut off) across four selectable roles:
      - **Planning model** (`designing` + `specifying_tests`)
      - **Engine implementation model** (`authoring_engine`: `rules.ts`, `context.ts`, scenarios)
      - **Rendering implementation model** (`authoring_presentation`: `presentation.ts`, declarative `svg` boards, visual preview checks — e.g. `gpt-6.3-astra`)
      - **Validation / Critic model** (Engine Code Critic + Multimodal Visual Critic)
    - Upgrade build validation to a **2-gate pipeline** before `review_ready`:
      - **Gate 1 (Engine):** Full `tsc --noEmit` semantic typecheck + `compilePlugin` + non-fail-fast collection of **all** independent fixture failures + deterministic adversarial full-game fuzz rollout (random/all-pass/edge-case games to `terminal` verifying termination, `replay` parity, privacy isolation, and valid `actionSchema`s) → **Engine Code Critic** reads `CompetitionDesign` + `rules.ts`/`context.ts` + fuzz trace and returns either `approved` or concrete repair instructions routed back to the engine model.
      - **Gate 2 (Rendering):** `isolatePresenter` (ensuring `rules.ts`/`context.ts` stay untouched) + `validateSceneMoment` across fuzz-captured states → host renders desktop (`1280×720`) and portrait (`316×674`) PNG snapshots → **Multimodal Visual Critic** inspects the PNGs + `presentation.ts` for SVG overlaps, clipping, contrast, or unclear state and routes targeted visual fixes back to the rendering model (bounded to 1–2 polish passes).
    - **Admin UI Cost Reporting:** Persist and display per-phase cost and token usage (`model`, `calls`, `input`/`cached`/`output`/`reasoning` tokens, token estimate + OpenAI `spend_control.consumed` USD) across Planning, Independent Audit, Engine Implementation, Engine Critic, Rendering Implementation, Visual Critic, Build-Time Room Backgrounds, and linked Qualification Playtests / Presentation Revisions.

---

## 2. Phased Milestones (4 Independently Shippable PRs)

### Milestone 1: Strict Message Timing, Agentic Reasoning Stack, Thinking Capture & Producer Traces

**Goal:** Eliminate the 40s+ message-timing regression permanently, upgrade contestant intelligence to House agentic standards, persist structured thinking, and give producers full reasoning trace visibility.

#### 1.1 Strict Spoken Message Timing Fix
- **Files:** `packages/web/src/components/games/puzzler/scene-timing.ts`, `packages/web/src/components/games/puzzler/scene-timing.test.ts`
- **Changes:**
  - For `conversation` moments: `composePages` paginates **strictly on `speechPages.length`** (never `Math.max(..., context.length, participantInventories.length, namePages...)`). Context/inventories/captions/names fit or show page 0 (or advance proportionally within `speechPages` without ever creating extra beats).
  - Compute spoken page duration strictly from `visualSpeechReadingMs(page.text)` (zero billing of `title`, `headline`, `kicker`, `caption`, `detail`, `boardText`, or `...Object.values(names)`). Remove the stray `+ 650` padding on unvoiced pages where no 650 ms entry delay exists, and prepare the hook so an attached `recording.durationMs` overrides text timing directly.
  - For `play` beats: stop billing participant names on every page and stop multiplying pages due to auxiliary shelf overflow.
- **Verification:** Add regression tests asserting a short 1-sentence message in an 8-player lobby with a 6-page context table and 4-page inventories produces **1 beat** whose duration equals `visualSpeechReadingMs(speechText)` alone (identical regardless of player count, name length, or context size).

#### 1.2 Host-Owned Agentic Reasoning Upgrades
- **Files:** `packages/api/src/services/puzzler/package-provider.ts`, `packages/api/src/services/puzzler/package-runtime.ts`, `packages/api/src/services/puzzler/operations.ts`, `packages/api/src/services/puzzler/turn-continuation.ts`, `packages/api/src/services/puzzler/character.ts`, `packages/api/src/game-mcp/puzzler-contracts.ts`, `packages/web/src/components/games/puzzler/puzzler-admin.tsx`
- **Changes:**
  - **Reasoning effort:** Default to `"medium"` (when supported by the route's `allowedReasoningEfforts`, falling back cleanly if unsupported). Add optional `reasoningEffort` (`"low" | "medium" | "high"`) to `createPuzzlerInputSchema`, `create_puzzler_match`, and `MatchForm` UI, frozen in `PackageMatchInput`.
  - **Prompt caching & prefix stability:** Pass `promptCache: { key: puzzlerPromptCacheKey(gameId, seat.id) }` on every invocation and preserve stable system + static rules prefix ordering via `PromptReuseCollector`-aligned structure.
  - **Cross-turn reasoning passback:** Persist and pass back the seat's prior turn reasoning/assistant context across turns within the match (respecting `appendOnly` & provider compaction policy) rather than resetting at every turn boundary.
  - **Native agentic tool loop + built-in vector/stem memory search:**
    - Upgrade Puzzler's `anyOf` JSON-schema lookup workaround to the shared `ModelToolExecutor` agentic tool loop (supporting both plugin-declared `lookup` tools and built-in House seat-memory tools).
    - Index each seat's authorized dialogue (`checkpoint.director.contributions` filtered by `audience`) and visible domain events into `seat-memory-index`, exposing a bounded read-only `search_memory` tool so contestants can recall earlier promises, votes, and exchanges via vector/stem search without leaking unauthorized private info.
  - **Speech & thinking guidance:** Inject `audioDeliveryGuidance` and `THINKING_CONTENT_GUIDANCE` into `puzzlerCharacterContext` / contestant system prompts so spoken text is clean for TTS and `thinking` reads cleanly in `Show thinking` (no raw `p1`/UUID leaks in prose).

#### 1.3 Thinking Capture & Producer Reasoning Trace Unlock
- **Files:** `packages/api/src/services/puzzler/package-provider.ts`, `packages/api/src/services/puzzler/package-runtime.ts`, `packages/api/src/services/puzzler/scene-source.ts`, `packages/engine/src/competitions/scene.ts`, `packages/api/src/services/game-visibility.ts`, `packages/api/src/services/evidence-access.ts`, `packages/api/src/services/private-trace-read-model.ts`, `packages/api/src/services/house-game-inspection.ts`, `packages/api/src/game-mcp/read-model.ts`
- **Changes:**
  - Return `{ decision, thinking }` from `executePackageProviderDecision` and persist `thinking` in `puzzler_turns` / accepted turn evidence so `scene-source.ts` can project `moment.thinking` (`{ actorId, text }`) on spoken `conversation` and actor-owned `play` moments for `combined` / `operator` audiences (strictly omitted in `public` audience).
  - Emit `writePrivateDecisionTrace` (`PRIVATE_TRACE_EVIDENCE_TYPE = "private_decision_trace"`) on every Puzzler contestant turn (speech, pass, action, and tool lookup subcalls), including structured `thinking`, native provider reasoning, tool calls/results, prompt/usage metadata, and accepted decision.
  - Split `ordinaryGameFilter()` cleanly:
    - Public/player discovery & collections keep `["influence", "werewolf"]`.
    - Producer/operator trace & thinking inspection (`PrivateTraceReadModel`, `evidence-access.ts`, `read_game_thinking`, `list_trace_manifests`, `read_trace_content`, `search_reasoning_traces`) admits `"puzzler"` when the caller holds producer/sysop or `manage_competitions` authority.
- **Verification:** Postgres API tests proving `writePrivateDecisionTrace` runs for Puzzler speech/pass/action/lookup turns, `list_trace_manifests` + `read_trace_content` + `search_reasoning_traces` + `read_game_thinking` succeed for authorized producers and fail closed for unauthorized/public callers, and `public` `PuzzlerSceneSource` excludes `thinking`.

#### 1.4 Multi-Model Builder (OpenAI 6+ Tier), 2-Gate Validation & Per-Phase Cost Breakdown
- **Files:** `packages/api/src/services/competitions/authoring/build-provider.ts`, `packages/api/src/services/competitions/authoring/build-store.ts`, `packages/api/src/services/competitions/authoring/build-session.ts`, `packages/api/src/services/competitions/authoring/build-worker.ts`, `packages/api/src/services/competitions/authoring/codex-client.ts`, `packages/api/src/services/competitions/authoring/codex-build.ts`, `packages/api/src/services/competitions/authoring/prompts.ts`, `packages/api/src/services/competitions/qualification/fixture-runner.ts`, `packages/api/src/competition-sandbox/compiler.ts`, `packages/web/src/components/games/puzzler/build-form.tsx`, `packages/web/src/components/games/puzzler/game-builder.tsx`, `packages/web/src/lib/puzzler-api.ts`
- **Changes:**
  - **OpenAI 6+ tier model selection:** Add `eligibleBuilderModels(db)` filtering the House catalog to `providerProfileId === "openai"`, major version `>= 6` (`/^gpt-(?:[6-9]|\d{2,})(?:\.|-|$)/`), configured, `rateCard` present, `!isModelRetired`, and `!isHouseModelCutoffActive`. Persist `models: { planning, engine, rendering, validator }` on `BuildRequest` and `BuildCheckpoint`. Render four pickers in `BuildForm` using the standard House `ModelCombobox` (with sensible defaults and a quick-sync option).
  - **Host-orchestrated split authoring (`sessions.update()`):**
    - Run `designing` + `specifying_tests` on `models.planning`.
    - Open hosted Codex session on `models.engine` for `authoring_engine` (`rules.ts`, `context.ts`, minimal placeholder `presentation.ts`).
    - Once Gate 1 passes, call `sessions.update(id, { agent: { model: models.rendering } })` on the same warm `/workspace` container for `authoring_presentation` (strictly scoped to `presentation.ts` via `isolatePresenter` check so rules/context cannot regress).
  - **2-Gate Deterministic + Critic Validation:**
    - Upgrade `compilePlugin` with real TypeScript semantic diagnostics (`ts.createProgram` / `getPreEmitDiagnostics` against the bundled SDK `.d.ts` definitions).
    - Upgrade `runCompetitionFixtures` with a collect-all mode returning every failing case/step instead of stopping at the first error.
    - Add a deterministic adversarial fuzz rollout runner (5–10 randomized / all-pass / boundary games from `initialize` → `terminal` in QuickJS, asserting bounded termination, full `replay` hash parity, audience/privacy isolation, and valid `actionSchema`s).
    - Add **Engine Code Critic** (`models.validator`) reviewing `CompetitionDesign` + `rules.ts`/`context.ts` + fuzz summary before advancing to rendering, and **Multimodal Visual Critic** (`models.validator`) inspecting desktop (`1280×720`) + portrait (`316×674`) rendered PNGs + `presentation.ts` after rendering, routing concrete repair briefs back to the owning implementation model.
  - **Admin UI Cost Reporting:** Persist structured per-phase cost entries (`phase`, `model`, `calls`, `promptTokens`, `cachedTokens`, `completionTokens`, `reasoningTokens`, `estimatedCostUsd`, `reportedSpendUsd`, `unpricedCalls`) in `BuildCheckpoint` and display an itemized cost table in `BuildReview` covering Planning, Audit, Engine, Engine Critic, Rendering, Visual Critic, Room Image Gen, and linked Qualification Playtest / Evaluation spend.

---

### Milestone 2: Unified `HouseReplay` Stage, Composed Full-Body Rooms, Declarative `svg` Board Block, Collapsible Board & `ThinkingFocus`

**Goal:** Replace the standalone Puzzler stage/headshot renderer with a first-class `HouseReplay` stage matching Influence & Werewolf standards, including full-body cutouts, `ThinkingFocus`, declarative SVG boards, and collapsible responsive board controls.

#### 2.1 Bounded Declarative `svg` Scene Block
- **Files:** `packages/engine/src/competitions/scene.ts`, `packages/engine/src/competitions/scene.test.ts`, `packages/api/src/competition-authoring/skills/build-house-competition/references/presentation-components.md`, `packages/api/src/competition-authoring/skills/build-house-competition/SKILL.md`
- **Changes:**
  - Add `{ kind: "svg"; viewBox: { width: number; height: number }; title: string; elements: SceneSvgElement[] }` to `SceneBlock`.
  - Allow strictly validated safe vector primitives (`rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `text`, `g`) with bounded element counts, validated numeric coordinates, no raw HTML/scripts/external `href`s/event handlers, and optional semantic bindings (`seatColorOf: playerId`, `seatSymbolOf: playerId`, `seatNameOf: playerId`) resolved by House at render time.
  - Update authoring skill docs and workbench preview so Codex can author bespoke, crisp game boards (tracks, graphs, card tables, hex maps, auctions) without rigid grid hacks.

#### 2.2 First-Class `puzzler` Cue in `HouseReplay` & `ReplayManifest`
- **Files:** `packages/web/src/lib/replay-export/cues.ts`, `packages/web/src/lib/replay-export/manifest.ts`, `packages/web/src/lib/replay-export/timing.ts`, `packages/web/src/remotion/house-replay/frame.tsx`, `packages/web/src/components/games/puzzler/puzzler-stage.tsx` (new unified stage), `packages/web/src/components/games/puzzler/puzzler-board-panel.tsx` (new), `packages/web/src/components/games/puzzler/puzzler-player.tsx`
- **Changes:**
  - Compile `PuzzlerSceneSource` into `ExportCue[]` (`picture: { kind: "puzzler", ... }`) consumed by the shared `ReplayFrame` (`HouseReplay`), `TimingProfile`, `SampledStageProvider`, and `SceneThinkingProvider`.
  - **Composed Full-Body Room (16:9 `1600×900`):**
    - Render the scene's room background (via `RoomBackdrop` + `StageCrossDissolve` 450 ms transitions across room/phase changes).
    - Render full-body transparent contestant cutouts (`agent-transparent-bodies.ts` / `fullBodyReferenceUrl`) on staggered perspective floor rows with active-speaker focus and head-anchored speech pointers (`HouseSpeechFrame` + two-pixel high-contrast outlines), falling back gracefully to portraits only if a profile lacks transparent full-body art.
    - Narrow/portrait viewports crop-and-pan on the active speaker (matching Influence/Werewolf composed-room camera framing).
  - **Collapsible Board Panel:**
    - **16:9 Wide:** Prominent board stage alongside the acting full-body contestant on `play` beats; compact docked board panel on `conversation` beats when the moment carries a board/context.
    - **Narrow / Portrait Live Playback:** Auto-expanded on `play` beats; collapsed to an interactive **Board tab** (player chrome, outside the encoded frame) on `conversation` beats, expandable/collapsible on demand without scrolling inside the player.
    - **Narrow / Portrait Video Export:** Deterministic auto-show on `play`/`rules`/`results` beats, auto-hide on `conversation` beats, with an optional Studio cut toggle (`boardMode: "auto" | "show" | "hide"`).
  - **Thinking Display (`ThinkingFocus`):**
    - Reuse `ThinkingFocus` + `SceneThinkingProvider` + `thoughtTiming()` (layered scale + zoom with the background always pinned to the top) for pre-speech thoughts on spoken `conversation` moments and pre-action thoughts on actor-owned `play` moments.
    - Respect `Show thinking` toggle in Watch, Studio, and export cuts (including thought-only and speech-only isolated cuts).
  - **Results Scene:** Align Puzzler `results` staging with House ranked standings layout (shared bottom-edge placement row, deterministic pagination if cast > fits, final held closing frame).

#### 2.3 Parity Proof
- Update `packages/web/src/scripts/verify-puzzler-presentation.ts` to render live viewer vs `HouseReplay` export comparisons across `1280×720`, `640×360`, and portrait `316×674` / `720×1280` on full sequences, isolated thought-only/speech-only/play-only cuts, SVG + grid + zones boards, and reverse seeks, verifying zero scrollable containers.

---

### Milestone 3: Build-Time Custom Room Background Generation

**Goal:** Stop defaulting Puzzler games to unmodified Influence/Werewolf stock plates; generate custom, game-themed House room backgrounds per competition version (supporting multiple rooms when needed).

#### 3.1 Room Planning & Style-Anchored Generation at Build Time
- **Files:** `packages/api/src/services/competitions/authoring/package.ts`, `packages/api/src/services/competitions/authoring/background.ts`, `packages/api/src/services/competitions/authoring/build-worker.ts`, `packages/api/src/services/competitions/authoring/types.ts`, `packages/api/src/services/competitions/portable-package.ts`, `packages/engine/src/competitions/manifest.ts`, `packages/api/src/services/puzzler/presentation-assets.ts`
- **Changes:**
  - Replace hardcoded `maxImageRequests: 0` in `competitionHandoff` (`authoring/package.ts:27`) with a bounded room image allowance (e.g., 1 main arena room + up to 2–3 distinct side-chat / whisper / mingle rooms derived from `CompetitionDesign.communication` policies).
  - During build (after `designing` + `specifying_tests` succeed, or in parallel with `authoring`), call `visual-image-provider.ts` with `operation: "edit"` passing the operator's chosen Influence/Werewolf library room plate as the style/architecture reference image and a deterministic prompt synthesized from `CompetitionDesign` (game title, setting/theme, table/board props, lighting, *"empty wide room, zero people, matching The House architectural aesthetic, 16:9"*).
  - Record every image generation attempt and cost in `visual-render-journal` (counted against optional build budget caps).
  - Store generated rooms in the competition package as `CompetitionMediaAsset` entries (`role: "background"`, `provenance: { kind: "generated", jobId, requestDigest }`), pinned by SHA-256 in `puzzler.lock.json` so portable ZIP export/import carries the custom room plates seamlessly.
  - Expose declared room IDs (e.g. `main_arena`, `side_lounge`, `whisper_alcove`) in `brief.json` and `manifest.presentation.assets` so `present()` and `scene-source.ts` automatically map `play`/`rules`/`results` to the main arena and `group`/`whisper` conversations to side-chat rooms (with `StageCrossDissolve` transitioning cleanly between rooms).
  - Add an operator endpoint/button in the Puzzler library & Studio to regenerate a version's custom room backgrounds without altering rules, events, or qualification status.

---

### Milestone 4: TTS, `/acemusic` Puzzler Music Suite, Production Studio, Cloud Batch Export & Legacy Cleanup

**Goal:** Deliver voiced Puzzler playback with audio-driven timing, original Puzzler music generated with `/acemusic`, unified Production Studio + Cloud Batch MP4 exports, and clean removal of legacy standalone Puzzler export code and the 1 legacy staging game.

#### 4.1 Generate Shared House Puzzler Music Suite via `/acemusic`
- **Assets:** `packages/web/public/music/puzzler/v1/*.mp3` (4 loopable instrumental tracks generated locally with `/acemusic` and converted/normalized to House loudness standards):
  1. `rules-intro-v1.mp3` — Rules / opening setup bed
  2. `conversation-v1.mp3` — Lobby / negotiation / whisper bed
  3. `strategy-play-v1.mp3` — Active moves / board play tension bed
  4. `results-v1.mp3` — Closing standings / winner resolution (`continueAtEnd: true`, non-repeating)
- **Code:** Create `packages/web/src/components/games/puzzler/puzzler-music.ts` (mirroring `influence-music.ts` / `werewolf-music.ts`) returning `MusicSection` per cue kind, wired into `compileAudio()` (`packages/web/src/lib/replay-export/audio.ts`) with 700 ms crossfades, `audioGain()` speech ducking, and Studio music/volume controls.

#### 4.2 Full House TTS Pipeline & Audio-Driven Timing
- **Files:** `packages/api/src/services/audio-source.ts`, `packages/api/src/services/audio-tracks.ts`, `packages/api/src/services/audio-publication.ts`, `packages/api/src/routes/audio.ts`, `packages/api/src/routes/production-studio.ts`
- **Changes:**
  - Add `"puzzler"` branch to `readAudioSource` emitting stable, audience-scoped audio clips for:
    - Spoken `conversation` messages (contestant's frozen `AgentProfile` voice)
    - `thinking` beats for spoken conversations and actor-owned `play` moments (contestant's voice with inner-thought treatment)
    - House narrator clips for `rules` lines, `play` action summaries (`scene.text`), and `results` announcements
  - Gate Puzzler audio generation/delivery by `manage_competitions` / `producer` (never exposed to unauthenticated public routes while Puzzler stays operator-only).
  - In `HouseReplay` timing compilation (`lib/replay-export/timing.ts`), replace text-estimated reading duration with `recording.durationMs` and advance multi-page bubbles via `alignedPage` (`speech-alignment.ts`).

#### 4.3 Production Studio, Studio MCP & Cloud Batch Render Unification
- **Files:** `packages/api/src/routes/production-studio.ts`, `packages/api/src/services/production-library.ts`, `packages/api/src/services/production-editorial-source.ts`, `packages/api/src/services/render-jobs.ts`, `packages/api/src/services/render-job-monitor.ts`, `packages/api/src/game-mcp/server.ts`, `packages/web/src/remotion/house-replay/index.tsx`
- **Changes:**
  - Extend Production Studio routes, Studio MCP tools (`read_production_moments`, `preview_production_cut`, `get_production_render`, `get_production_render_download`), and Cloud Batch `render-jobs.ts` to accept `"puzzler"` matches for authorized operators/producers while keeping `list_games` and public collections strictly Influence/Werewolf.
  - Support Puzzler cut selection, thinking toggle, music/volume controls, portrait `boardMode` override, and Cloud Batch H.264 MP4 + audio muxing through the unified `HouseReplay` Remotion composition.

#### 4.4 Retire Legacy Puzzler Renderer & Clean Up Single Staging Game
- **Files to retire/remove:** `PuzzlerReplay` branch in `packages/web/src/remotion/house-replay/index.tsx`, standalone `packages/web/src/lib/replay-export/puzzler.ts`, `packages/web/src/scripts/export-puzzler.ts`, `packages/api/src/services/puzzler/renderer-build.ts`, `packages/web/src/components/games/puzzler/trusted-scene-renderer-entry.ts`, and `packages/web/src/components/games/puzzler/load-renderer.ts` (update `packages/api/src/scripts/check-puzzler-runtime.ts` and `codex-workspace.ts` preview accordingly).
- **Staging cleanup:** Retire pre-unification Puzzler matches, competitions, builds, and Puzzler-scoped runtime/audio/render rows automatically on deploy via the idempotent, policy-pinned Drizzle SQL migration `packages/api/drizzle/0213_retire_legacy_puzzler_pre_unification.sql` (strictly scoped to `game_kind = 'puzzler'` so Influence and Werewolf rows remain untouched).

---

## 3. Cross-Cutting Verification & Parity Checklist

- [ ] **No 40s message bug:** Unit + integration tests confirming spoken message duration depends strictly on `speechText` (unvoiced) or `recording.durationMs` (voiced), independent of player count, names, context pages, or inventory pages.
- [ ] **No scrolling inside player:** Real-browser Playwright verification across desktop (`1280×720`), compact (`640×360`), and mobile (`316×674`, `390×844`) confirming zero `overflow-auto`/`overflow-scroll` elements in Watch, Studio, and Remotion exports.
- [ ] **Viewer ↔ Studio ↔ Export parity:** Fresh rendered frame & clip comparison (`HouseReplay` vs browser Watch vs Studio Source/Selected cut), including isolated thought-only, speech-only, play-only cuts, collapsible board auto-show/auto-hide, and direct/reverse seek.
- [ ] **Agentic reasoning & traces:** Postgres API tests for `medium` default + override, `promptCache` key binding, `seat-memory-index` authorization isolation (seat never sees foreign private whispers), `writePrivateDecisionTrace` capture, and producer MCP trace queries.
- [ ] **Access boundaries:** Verify Puzzler remains invisible in public/unauthenticated `list_games`, public profiles, and public audio/visual routes, while fully accessible to authorized `manage_competitions` / `producer` operators.
