# Changing presentation without breaking Studio or video exports

**Viewer, Studio and exported video parity is a completion requirement.** This
applies to bug fixes and cosmetic changes as well as new beats. Until the paths
are unified, every author and reviewer must check the adapters between them.
An unverified surface is an outstanding requirement, not presumed coverage.

Realtime composed-room casts use staggered overlapping floor rows on a true
16:9 (`1600×900`) canvas with perspective scaling so contestants stay
realistically sized relative to the room. Narrow/portrait viewports crop and
pan on the active speaker (matching Visual Mode's camera framing) rather than
shrinking or paging the full cast into tiny thumbnails. The shared composition
coordinates drive the viewer, Studio and fresh exports. Rebuild prepared bundles
and re-encode existing movies to adopt this placement; accepted history and
pinned character identities stay unchanged.
Speech and thinking boxes use a two-pixel, higher-contrast outline, including
speech pointers and the thought-circle trail. Keep these treatments consistent
in the shared scene, solo, portrait and reduced-cast renderers.
Room camera transitions use the adjacent canonical room's speaker, not the last
mounted React picture. Freeze that actor ID before selecting a cut so omitted
neighbors do not change the first 450 ms or contribute their dialogue. Rebuild
old bundles to acquire the canonical predecessor metadata; existing selection
IDs and accepted source remain valid.
Phase boundaries, Mingle room switches, and Introduction handoffs cross-dissolve
over 450 ms on the shared sampled clock (`StageCrossDissolve`) across viewer,
Studio, and video exports, while same-room dialogue, same-actor handoffs, Diary
Room Q→A, ballot roll-calls, and Safety Chains remain continuous without
ghosting the same player.
Influence's Empowered Format Selection keeps the full-size Empowered player on
one unified stage across offer (`format_menu`), head-anchored choice speech
(`format-pick`, caret anchored directly to the speaker's head), and selection
highlight (`format_selected` `choice_legible`, including its merged House
summary ahead of `rules_reveal` walkthrough instructions). When handing off from
`empowered_tally` for the same Empowered player, the single character smoothly
glides into the left full-body slot while only the surrounding UI cross-dissolves.
Rebuild prepared bundles from the same selection and re-encode existing movies
to adopt the cross-dissolve transitions and unified Empowered selection staging;
pinned production moment IDs and accepted source remain valid.

## Define the comparison

Compare the same accepted source/pinned media, audience, moment, elapsed time,
output dimensions, motion/reading settings, thinking selection and audio choices.
Studio monitor scaling is separate from movie geometry. Compare content bounds,
not the surrounding page controls. Fullscreen controls, editing tools and
intentional omissions in a selected cut need not appear in the video.

Within those bounds, preserve cast identity/order, room/board context, framing,
entrances/exits, reveal order, caption content/pagination, readable duration, voice
placement, music continuity and the final held frame. Document any additional
intentional difference and obtain explicit user agreement before implementing it.
Do not use parity work to change accepted gameplay or contestant visibility.

## Trace the consumers before editing

| Boundary | Owning code to inspect | Common missed integration |
| --- | --- | --- |
| Audience-safe accepted source | `packages/api/src/services/influence-production-source.ts`, `werewolf-production-source.ts`; game-owned projections | New metadata exists on viewer HTTP/WebSocket rows but not frozen production rows |
| Catalog and ordering | `packages/engine/src/production-moments/`, game-owned presentation contracts | New beat has no selectable identity, uses wrong source order, or duplicates speech |
| Viewer composition | `dramatic-replay-viewer.tsx`, `visual-watch-model.ts`, `visual-presentation.tsx`; Werewolf watch model/stage | A wrapper supplies layout/props absent from the export call site |
| Export binding and independent moments | `packages/web/src/lib/replay-export/cues.ts`, `production-presentation.ts`, `presentation.ts`, `room-continuity.ts` | Splitting a thought from speech loses the board, cast, room or prior-speaker context |
| Clock, recordings and score | `replay-export/timing.ts`, `audio.ts`, `generated-audio.ts`, shared watch timing | New duration/reveal or House caption uses a different recording clock |
| Offline preparation | `replay-export/assets.ts`, `manifest.ts`, `render.ts`, `src/scripts/export-house-replay.ts` | New image fields are not frozen, or stale measured pages survive |
| Studio and final rendering | Studio workspace/Player, `src/remotion/house-replay/frame.tsx`, relevant worker composition | Shared renderer called with old defaults; Source works but Selected cut/export fails |

Web paths above are under `packages/web/src/` unless stated otherwise. Follow
actual call sites; this table is a starting point, not an exhaustive registry.
House Cuts/trailer renderers are separate consumers when the feature affects
them: record whether they are in scope instead of assuming replay parity covers
every video product.

Prefer a shared layout, renderer and sampled clock. Verify every caller supplies
the required contract. Do not copy the viewer wrapper into a separate exporter
implementation or add an abstraction without completing its consumers.

Influence's post-pick Mingle and huddle shots show the selected format in the
player picture. The selected format comes from the canonical presentation prefix
at that moment, including when a Studio cut selects only a speech or a thought.
The viewer's format button opens the same concise rules and pauses playback;
the interactive panel is player chrome, while the persistent label and the
automatic visual walkthrough are also rendered into fresh exports. Until a
format resolves a round, its walkthrough advances through example shots on the
shared playback clock. Later picks for that format get an announcement. The rule
uses the complete accepted prefix even in an isolated cut. Existing MP4s must
be rendered again, and old export bundles must be rebuilt from the
selection and frozen source to pick up the new framing and timing.
In theater and fullscreen, playback controls fade after three seconds of
inactivity even when paused. Mouse movement, a first tap or keyboard focus
brings them back; that first tap does not advance the picture. Controls remain
visible while hovered or keyboard-focused. This player chrome is not encoded.
Crowded portrait-only Influence Mingle and huddle rooms keep the speaker in view
while the other attendees appear in timed, shared-clock pages; composed full-body
rooms render the whole cast on the 16:9 stage without cast-page holds. Recorded
speech and thinking end when their audio ends in both composed and portrait-only
rooms (multi-page captions and legacy portrait cast pages pace across the
recording duration), while unrecorded portrait-only Mingle and huddle rooms retain
time for every cast page. Werewolf uses its own room presentation and is not
routed through this Influence-specific treatment.

An Influence huddle thought opens on the alliance room before the thought text
or recording starts. Studio retains that entrance in thought-only cuts, even
with the optional establishing hold trimmed to zero. When the same response's
speech immediately follows, it resumes at the speech entrance. An authored
alliance introduction, when included, keeps its earlier source position.
Rebuild prepared bundles from the same selection to adopt the timing. To adopt
a newly published huddle scene, refresh the source visuals before rebuilding.

Influence winner scenes show the full standings when the ranked gallery fits
after the jury tally and recap claim their space. The three highest remaining
placements use descending portrait sizes. Tight stages page the other
contestants in pairs on the sampled presentation clock. Headings name the
visible top placements in both layouts.
The ranked portraits share a bottom edge. Their name row grows to fit the
longest name and jury status starts below that shared row.
When Jury and Rest of the cast fit side by side, they share a heading track
and a portrait row. Portrait stages arrange the winner above full-width
standings, with the roster groups stacked. The portrait recap reserves more
of the picture for the standings.
The standalone result and the result shown with the House recap both reserve
the full standings hold, including when the recap has a shorter recording.
Short stages reserve a compact recap with a readable line of text so the
standings fit above it. The closing page stays visible when playback ends.
Rebuild existing bundles from the same frozen selection and source, then
encode the movie again.

Run the winner standings proof from `packages/web`:

```sh
WINNER_PLACEMENT_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/winner-rows
```

The proof covers the twelve-player standalone result, a ten-player jury result
with both roster groups, the handoff into the first retrospective, and an
isolated result with fixture audio. It encodes the opening six seconds of the
wide and portrait recaps, plus the compact sequences at 640 × 360.

For a new beat, explicitly decide its catalog identity, source position, duration,
speech/thought ownership, recording identity, selection/default inclusion, allowed
framing context and ending/handoff. Use structured canonical coordinates and
metadata; never infer these from prose. Preserve immutable source and media pins.

## Required regression matrix

### No scrolling inside the player — mandatory

Scrollable containers are banned in the live/replay player, Studio preview and
rendered video. This is a viewer requirement as well as an export requirement.
Do not add horizontal or vertical `overflow: auto`/`scroll` (including Tailwind
variants), hide the scrollbar while retaining scrolling, move overflow into an
outer scene, or scroll programmatically to reveal content.

Fit and reflow cast, labels and names within the picture. Paginate long speech,
thoughts and House copy using the shared presentation clock and enough reading
time. Clipping required content, shrinking it to unreadable text, or asking the
viewer to page manually or to use a separate required paging UI are not acceptable
substitutes. Normal keyboard/click advancement follows the shared director's
measured page schedule: a gesture advances one page before the existing exit
and cue transition. Automatic clock-driven pagination remains complete without
interaction. Cropping decorative
scenery is different from hiding required cast/text content. Studio's editorial
lists, inspectors and timeline outside the rendered picture may scroll.

Narrow solo ballots reserve enough speech-bubble height for the role label,
pagination and a complete readable line while keeping the portrait and vote
ledger in their own space. The same solo layout and typography measurement are
used by the viewer, Studio and freshly prepared exports.

Regression coverage must inspect the actual player/stage at narrow, short and
fullscreen geometries with large casts and long names/copy. Reject scrollable
content containers and assert that required content fits or appears across timed
pages. Checking only that a scrollbar is visually hidden is insufficient.

Test the relevant rows below for each changed treatment. Mark a row not applicable
with a concrete reason; don't silently omit it. Both Studio Source and Selected
cut must use the verified path, including the cut a user actually exports.

| Dimension | Cases to cover |
| --- | --- |
| Sequence and selection | Full sequence, entry mid-sequence, beat alone, neighbor omitted; thinking-only/speech-only/result-only when applicable |
| Timeline | Entrance, readable page, reveal/transition, exit/held ending; next beat handoff; direct seek and reverse/random order |
| Context | Correct cast/board at this point, historical missing art, frozen full body/headshot/scene, no omitted response or future decision in an isolated thought |
| Geometry | Intended output size and short/narrow/fullscreen sizes; large cast and long names/copy; no scrollable player containers; all required content fits or appears on clock-driven pages |
| Audio | With/without an existing recording; complete voice duration, single House caption, page progress, music/effects timing and no duplicated audio |
| Settings/audience | Thinking on/off, affected reduced-motion and timing settings, Mystery/Omniscient or other applicable access scopes |
| Persistence | Fresh preparation, offline bundle rendering, explicit frozen-version behavior and missing-asset errors; same selected IDs/media pins |

Tests must fail when the actual integration is missing. Rendering a component
with hand-supplied correct props does not test whether `ReplayFrame` supplies
them. Catalog equality does not prove layout; a browser screenshot does not prove
encoded video; one sequential playback does not prove random-access sampling.
Use integration/render coverage in addition to focused contract tests.

## Fresh render proof

For every visible/timing/audio change, retain a bounded proof of the changed
moments, using deterministic fixtures or already authorized saved games/media.
Do not make paid calls, generate replacement historical media, or write to
staging/production merely to obtain a parity check.

1. Prepare current cues, assets and measured layouts from the selected source.
2. Capture the viewer and Studio/export content at matched settings and sample
   coordinates. Exercise the real changed adapters, including Player behavior
   when the change involves Studio transport, seeks or buffering.
3. Compare entrance/read/reveal/exit and adjacent handoffs as applicable. Include
   a direct seek and reverse/random sampling to detect history-dependent rendering.
4. Encode a fresh short clip from that prepared composition, decode representative
   frames and compare them to the reference. For audio changes, also verify the
   actual encoded audio placement/duration; frame similarity is not audio proof.
5. Inspect the images and retain paths, source/selection identity, settings,
   sampled frames, measured differences/tolerances, assertions and command results.
   Use a justified compression tolerance for decoded video, not a visual guess.

The current opt-in fixture proof compares actual viewer components with the shared
Studio/export composition, including a layout prepass and H.264 verification:

```sh
cd packages/web
bun run src/scripts/verify-presentation-parity.ts \
  ../../.renders/presentation-parity-<change>
```

**Extend its fixtures for the changed beat.** Its existing Safety Bounce/Werewolf
cases do not prove a new alliance introduction or another unrelated treatment.
It is not an end-to-end test of Studio's editing UI. For an actual Studio
selection-to-MP4 check, see `packages/api/src/e2e/studio-export-parity.ts` and its
browser harness consumers. For reverse/random/fresh-browser verification of a
prepared bundle, use `packages/web/src/scripts/verify-house-replay-export.ts` as
documented in [local export](local-replay-export.md#local-verification).

Run the format selection proof with `FORMAT_WALKTHROUGH_PARITY=1 FORMAT_CONTEXT_STUDIO=1`.
It samples each shot and the isolated repeat announcement in Viewer, both Studio
previews, and the export renderer. The 640×360 pass also compares decoded H.264
frames for Safety Bounce, Even Votes, Two Names, and the repeat announcement.
Use `FORMAT_CONTEXT_NARROW=1` for the 360×240 pass.

The Safety Bounce walkthrough keeps “Vulnerable” on one line when it fits
and permits a hyphenated break after “Vulner” on tighter cards. The walkthrough
proof checks that both parts stay intact. Rebuild from the existing selection
and frozen source, then re-encode to apply the change to an existing movie.

Run the required repository baselines (`bun run test`, `bun run test:postgres`,
`bun run check`) and affected browser/render checks. Report failures and proof
limits accurately. Do not substitute source inspection or existing green tests
for the new feature's rendered proof.

## Review and handoff gate

Include this information in the PR or handoff before declaring completion:

- Affected viewer, Studio Source, Studio Selected cut and export/worker consumers,
  with the shared implementation or each necessary adapter change identified.
- Regression cases, fresh rendered/encoded evidence, tested source/settings and
  explicit untested cases or agreed intentional differences.
- Test results, including any interrupted or failing baselines. Local evidence is
  not evidence of staging/production deployment.
- Refresh instructions: whether the existing selection JSON can be reused,
  whether the bundle must be rebuilt, and whether a frozen source must be refreshed.

**Missing consumer or missing proof means presentation parity is incomplete.**
Do not defer exporter support to another PR or describe a viewer-only result as
complete unless the user explicitly changes the scope.

An existing selection JSON can usually rebuild the same cut using current local
code; an old bundle can retain stale layouts or omit newly required framing.
An MP4 must be rendered again. Never silently unpin media or regenerate accepted
history. See [refreshing an existing export](local-replay-export.md#refresh-an-existing-export-after-presentation-updates).

## Influence result and House summary proof

Run the proof from `packages/web`.

```sh
RESULT_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  FORMAT_CONTEXT_CASE=format-result-tie,format-result-runoff,format-result-only,format-result-summary-recorded \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/result-stage
```

The frozen fixture retains both source identities and the exact accepted summary
for the Empower tie and runoff. The paired cuts move directly from the preceding
ballot beat to the result and its caption. A result-only cut keeps the full board
hold, and the recording case verifies one announcement and one audio clip.
The proof samples the transition, direct and reverse seeks, and compares the
viewer, both Studio preview modes and newly encoded H.264 frames. The Chromium
format viewer tests separately exercise a twelve-player cast and the historical
format menu at narrow, short and fullscreen sizes.

Rebuild prepared bundles from the existing selection and frozen v6-or-newer
source when it has the exact result association. For a source frozen before
result composition, refresh the Studio source explicitly and check the cut
before exporting. Re-encode existing MP4s to update them.

## Hunter item proof

Run `HUNTER_PARITY=1 FORMAT_CONTEXT_STUDIO=1 bun run src/scripts/verify-presentation-parity.ts ../../.renders/hunter-parity` from `packages/web`.
The canonical eight-player v12 fixtures cover held and fired private explanations,
independent action selections, snipe-only and two-victim dawns, both audiences,
long frozen names, measured caption pages, reduced motion and recorded/unrecorded
speech. The sequence case includes speech → action → dawn handoffs. The proof
uses the production catalog and binding adapter, the viewer stage, actual Studio
Source/Selected cut Player, and fresh H.264 exports, with reverse-order sampling
and geometry assertions at 1280×720, 640×360, 360×240 and 390×700.

The Hunter room is included by the existing static-art snapshot writer. Reuse the
same selection IDs and pinned source/media to prepare a fresh bundle; render a
new MP4. Reopen/reprepare Studio previews to pick up the new room and corrected
binding. Do not regenerate historical dialogue or alter accepted item decisions.

For generated Werewolf House narration, run the Hunter matrix with saved narration
in the projected source (both audiences, isolated cuts and the full sequence):

```sh
cd packages/web
HUNTER_PARITY=1 HOUSE_NARRATION_PARITY=1 FORMAT_CONTEXT_STUDIO=1 bun run src/scripts/verify-presentation-parity.ts ../../.renders/werewolf-house-narration
```

The provider-free fixture supplies deterministic authored copy; the localhost API
simulation separately proves real House authoring and private journal persistence.
The narration must remain identical through the viewer watch adapter, frozen
Studio source, independent cue selection, caption timing and TTS source. Historical
sources without references keep fixed factual narration; missing referenced copy
must fail integrity checks rather than silently change the movie. Existing movies
need re-encoding, and adopting newer narration requires an explicit source refresh.

## Werewolf v13 pack strategy proof

From `packages/web`, run:

```sh
PACK_STRATEGY_PARITY=1 FORMAT_CONTEXT_STUDIO=1 bun run src/scripts/verify-presentation-parity.ts /absolute/path/to/pack-proof
```

The canonical eight-player v13 fixture agrees at beat two, speaks 320-byte strategy
messages at beats three/four and passes at five/six. It exercises the production
catalog, the full pack → night-actions → dawn sequence and independent
speech/thought/closure binding. Frozen v8 and v12 pack pictures also render. The proof
compares the viewer stage, actual Studio Source/Selected cut Player and fresh
H.264 exports, including long frozen names, reduced motion, recorded/unrecorded
speech, Mystery dawn, direct seeks and reverse-order frames at 1280×720, 640×360,
360×240 and 390×700. `pack-source.json` and `pack-cases.json` retain exact canonical
events, catalog/selection identities, source and settings; comparison/manifest,
frame-audit and page-coverage files retain coordinates and assertions. Pass thinking must not enter the catalog
or movie. The recorded case uses deterministic local fixture audio, not paid TTS.

V7–v12 retain their historical pack sequences; old frozen sources never acquire
v13 speech. Reprepare a bundle from the same selection/source to update rendering
and encode a new movie. Including additional accepted live strategy requires an
explicit source/selection refresh. Never regenerate game history or pinned media.

The first pack thought carries the canonical wolf transformation before its room
and thought shots. If the cut includes its spoken response, the response starts
at its speech entrance. With thinking omitted, that speech still carries the
transformation. A thought-only cut retains the frozen transformation art and room
without carrying the omitted speech. Existing selections can rebuild fresh
bundles from their pinned source. Re-encode existing MP4s to update the order.
In a short landscape picture, the generated first pack thought puts the
caption beside the close-up and wraps the speaker's name to preserve reading space.

To render just the transformation, paired speech and isolated thought cases:

```sh
PACK_STRATEGY_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  FORMAT_CONTEXT_CASE=pack-transformation-pair,pack-transformation-thought,pack-transformation-thought-recorded \
  bun run src/scripts/verify-presentation-parity.ts /absolute/path/to/pack-entrance-proof
```

Shared room names wrap rather than ellipsize. Speech bubbles reserve the measured
speaker-label width before tightening short dialogue; short two-person pictures
reuse the compact room so names and speech fit. Taller rooms retain the circular
staging. Fresh preparation captures the new label-aware layout keys. Rebuild old
bundles from the same frozen selection/source before re-encoding; the selection
does not need new game history or replacement character images.

## Doctor saves and lone-wolf decisions

The v14 Doctor-save fixture in `packages/engine/src/fixtures/werewolf-doctor-save.ts`
backs the permanent alignment and saved-hunt regressions. The implementation was
also verified with the reusable `verify-presentation-parity.ts` harness using
local case JSON and approved local image assets; the one-off case preparation
script is not retained.

The proof covered the saved hunt, surviving wolf's private speech, reduced motion,
recorded speech and Mystery's public dawn with long names. It compared viewer,
Studio Source/Selected cut, reverse/direct samples and fresh encoded clips at
1280×720, 640×360, 360×240 and 390×700. Old source/media pins remain authoritative:
rebuild bundles from the same selection for solo framing; refresh the Studio source
explicitly to adopt a subsequently published saved-hunt image or wolf cutout, then
reselect/rebuild and encode. Existing MP4s never update. No history or media is
regenerated automatically. Older saved hunts without imagery retain portrait
fallbacks; public Mystery exports never receive the private hunt composite.

## Realtime full-body room composition

Full-body rooms use the same floor staging in Lobby, Mingle and huddles. The cast
retains its order and positions between turns; in rooms of nine or more the active
speaker receives a sampled scale and lighting accent. At very short or narrow
geometries, rooms of more than eight page the speaker and three attendees on the
shared clock; rooms of eight or fewer stay together. A speech caret points toward
the active frozen head rectangle with a small gap, while the
existing above/below caption placement and clock-driven pagination remain in use.
Other characters can sit behind the caption. Floating cast names are omitted in
room and portrait compositions; the speaker remains identified in the caption and
audience-safe held-item indicators remain visible. Historical games without
complete full-body art retain the portrait presentation.
Thinking uses the existing sampled focus and zoom, including on compact stages.

Reprepare Studio selections and export bundles from the existing frozen source
and selection to adopt the updated composition, then render a new MP4. Sources
that predate full-body metadata require an explicit source refresh to use the
available art; their existing portrait presentation remains valid.

When every player in the frozen game roster has a full-body reference, portrait
rooms compose the room's audience-safe cast from those transparent images on the
existing static `rooms-v1` backgrounds. Full-body references are treated as
transparent following the artwork migration. A missing reference anywhere in the
game roster retains the circular portraits. Accepted generated scenes keep their
published images and bindings.

`PortraitRoom` selects the shared composition for Influence Lobby/Mingle/huddles
and Werewolf village/pack conversations, including independent Studio/export
thoughts. `VisualSceneView` supplies the existing camera, thinking focus, speech
pagination and sampled clock. Composition coordinates are presentation data;
they never become accepted scene records, contestant observations or model input.
Short or narrow stages use shared-clock full-body cast pages for rooms of more
than eight when the available stage is very short or narrow. Large
Lobby cues reserve at least 3.5 seconds per compact cast page in their canonical
presentation timing, including recorded speech and isolated thinking cuts, only
when the entire frozen game cast has full-body references. The viewer compiles
this timing from the same media snapshot used by export preparation, then freezes
visible images for each active beat. Games with any missing full-body reference
retain their existing portrait-ring layout, thinking focus, caption timing and
existing Mingle/huddle pagination rules. Full-body compact rooms reserve the
visible transport-control inset before sizing cast and captions.
During a Mingle room change the last complete room remains visible while the next
room's background and cast load. Solo shots hold their image across the shot and
pause their director until its image is ready; dialogue retains its own fade.
No provider request or generated image is involved. Saved head boxes follow the
source image; older art uses the same presentation head position as solo shots.

Run the provider-free proof from `packages/web`:

```sh
COMPOSED_ROOM_PARITY=1 FORMAT_CONTEXT_STUDIO=1 bun run src/scripts/verify-presentation-parity.ts ../../.renders/composed-room-parity
```

This covers full-body room composition, reduced motion, independent thoughts,
recorded speech and both Werewolf audiences at wide, short, narrow and tall
geometries. It compares viewer, Studio Source/Selected cut and fresh export frames,
reverse samples and fresh encoded clips. No game rules, source order, audience
membership or pinned art changes. House Cuts has no circular conversation-room
consumer and is unaffected.

Reprepare existing Studio selections and rebuild bundles from the same frozen
source/selection to pick up this renderer. A source that predates full-body room
metadata needs an explicit source refresh to adopt available artwork; it remains
playable with portraits until then. Existing MP4s must be encoded again.

## Influence formal speech

Accusations, defenses, jury questions and jury answers linked by canonical
transcript pointers or recorded correlation keys display a label alongside the
speaker's name, flowing onto one line when space allows and wrapping cleanly
on narrower bubbles. The measured caption and new voice synthesis use the accepted
dialogue. The addressee comes from the same canonical event and the frozen cast.
Historical entries without an exact link retain their archived caption.

From `packages/web`, run:

```sh
FORMAL_SPEECH_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/endgame-formal-speech
```

The proof covers the sequence, an isolated thought and an isolated recorded
answer across Viewer, Studio Source and Selected cut, and the export. It uses
local fixture audio. Pinned v3–v9 sources reopen with their original caption
treatment. Load a fresh v10 source and reprepare the cut to adopt the labels.
Existing audio pins still resolve to the original take. Any spoken label in
that take needs a replacement recording, and existing MP4s need re-encoding.

## Compact dialog typography, floor staging and top vote ledger

Speech and thinking bubbles flow speaker names, formal labels, roles, held-item
badges and captions onto one line when width permits, wrapping cleanly when
narrow. Bubble typography scales down smoothly toward the 14 px readability
floor on narrow or short stages (with tighter chrome padding and 14 px headers)
so more dialogue fits per page before paginating. Full-body solo characters and
narrow composed rooms stand anchored on the floor across wide and portrait
aspect ratios, with narrow speech bubbles positioned above the speaker's head.
Vote presentations place the vote ledger at the top of the stage (fading it out
during thinking close-ups so viewer and isolated thought exports match) so
voters stand on the floor below it across all aspect ratios.

From `packages/web`, run:

```sh
DIALOG_LAYOUT_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/dialog-layout-parity
```

The proof covers formal speech, public ballots (including isolated ballot
thinking cuts), solo full-body introductions, narrow composed rooms and short
mobile Safety Bounce pointer speech (where the top title yields to speech when
headroom is tight) across 1280×720, 900×500, 640×360, 390×700, 390×380 and
320×480 in Viewer, Studio Source, Studio Selected cut, reverse-order sampling
and freshly encoded H.264 clips.
Existing selection JSONs and frozen sources can be reused directly: rebuild
prepared bundles to capture the updated typography layout keys and top-ledger
framing, then re-encode existing MP4s.

## Influence Diary Room producer beat

After each Influence Diary Room session, the House agent selects 0–2 standout
exchanges (scaled by remaining players: `0` under 2 alive, `0..1` for 2–5 alive,
`0..2` for 6+ alive) and emits them as viewer-only `diaryHighlight` beats in the
canonical presentation order. Unselected raw `scope: "diary"` entries remain in
the Inspector Diary tab (scoped to the selected player with chronological Q&A
threading) and never enter live playback, Studio, or video exports.

Both Standard and Visual modes share `DiaryRoomStage`:

- **Standard mode:** the contestant stands full-body, horizontally centered on
  the floor of the velvet-curtained Diary Room backdrop
  (`/visual/influence/rooms-v1/diary.jpg`), at identical coordinates across
  House Question, optional Thinking (`StandardDiaryThinkingStage` /
  `diaryFraming: true`), and Contestant Answer. The contestant holds full
  opacity through the end of the House Question and skips entrance fade-in on
  the paired Answer so there is zero fade-out/fade-in flicker.
- **Visual mode:** the contestant is rendered seated in the Diary Room chair
  once per game and that ready `diary` scene is reused across all subsequent
  diary highlights for that player, bound to both the House question and the
  contestant answer.
- **House question vs. player answer:** House questions render centered below
  the contestant in a gold-bordered House bubble with the bundled House logo
  (`/logo.png` / `staticFile("logo.png")`) and a 2px caret pointing offscreen
  at the bottom edge (falling back above only if a visual-mode head anchor
  leaves `< 110px` below), suppressing duplicate `HouseNarration` captions when
  recorded House audio is attached. Contestant answers use the standard speech
  bubble with a 2px caret attached directly to the contestant's head (beside
  the head on landscape stages, above the head on narrow portrait stages), and
  optional thinking close-ups zoom smoothly from the same centered Diary Room
  backdrop/chair scene.
- **Atomic Q→A ordering:** `applyDiaryHighlightPublicationToTranscriptRows`
  assigns strictly consecutive non-interleaving timestamps per Diary Room
  session so parallel interviews never split a House question from its own
  contestant's Thinking and Answer across public viewer, Studio Source,
  Studio Selected cut, or video exports.

From `packages/web`, run:

```sh
DIARY_ROOM_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/diary-room-parity
```

The proof covers standard-mode Question, Answer, Thinking, recorded House Question
(verifying single-caption audio parity), Q→A sequence continuity, and visual-mode
chair Question, Answer, and Thinking across 1280×720, 640×360, and 390×700 in
Viewer, Studio Source, Studio Selected cut, reverse-order sampling, and freshly
encoded H.264 clips.

Historical games without `diaryHighlight` rows remain byte-for-byte unchanged
across viewer, Studio, and fresh exports. Completed games can also be backfilled
by The House or surgically curated in Studio (**Diary Room** → `[ ] Live`
checkboxes, **Ask The House to pick**, **Backfill & publish**, **Match Selected
cut**, and **Publish canonical Rev N**) via the append-only
`game_diary_highlight_publications` layer without mutating raw `transcripts`
rows. Pinned Studio snapshots (`projectionVersion <= 10`) ignore later Diary
Room publications; fresh/reloaded `projectionVersion: 11+` Studio sources and the
public replay viewer immediately adopt the latest published revision (`projectionVersion: 12`
adds canonical chapter metadata while preserving `v3–v11` historical hashes). Existing
Studio bundles and MP4s do not auto-update and must be re-prepared and re-encoded
to adopt updates to `DiaryRoomStage`, `diary.jpg`, or newly published Diary Room
revisions.

## Realistic-scale staggered composed rooms (Influence & Werewolf)

Both Influence (Lobby, Mingle rooms, Alliance huddles) and Werewolf (Village Hall,
Pack Lair) share `ComposedRoom` + `VisualSceneView` + `RoomBackdrop`:

- **Realistic human scale in a true 16:9 room (zero parallax drift):**
  `composeRoomCast` keeps the virtual room at true 16:9 (`1600×900`, locked 1:1
  to the room backdrop) while sizing every participant realistically (~48–59% of
  stage height) firmly on the room floor. Casts of 5–12 arrange into two
  staggered, naturally overlapping rows (back row peeking cleanly between
  front-row shoulders, painted back-to-front so every face remains unobstructed).
- **Unified 1:1 horizontal camera panning on narrow viewports:** On portrait and
  narrow screens (`width / available < 16 / 9`), `VisualSceneView` pans the
  unified 16:9 room backdrop and cast together (`panOverscan = 1`, identical to
  Visual Mode) to center the active speaker on the shared `elapsedMs` clock
  (`450ms` cubic ease).
- **Full-bleed fullscreen / theater backdrop (no black bar):** `ComposedRoom`
  renders `RoomBackdrop` across 100% of the stage height with zero
  `paddingBottom` clipping. `controlsInset` (measured from the actual replay
  controls bar in fullscreen/theater mode) constrains only the cast floor and
  speech bubble so transport controls never overlap characters or speech while
  the room art stays edge-to-edge.
- **Head-attached speech bubbles across all viewports:** Speech bubbles sit cleanly
  above the active speaker's head (clear of top room/format labels) with a bottom
  caret pointing to their head, and automatically shift beside the speaker's head
  with a horizontal caret on ultra-short viewports (`844×390`, `640×360`, `360×240`)
  without zooming the room out.

From `packages/web`, run:

```sh
COMPOSED_ROOM_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  FORMAT_CONTEXT_CASE="composed-eight,composed-camera-sequence,composed-eight-thought,composed-large,composed-lobby-short,composed-werewolf-omniscient,composed-hunter-held-omniscient,composed-pack-thought" \
  PARITY_GEOMETRIES="1280x720,844x390,640x360,390x700,360x240" \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/panoramic-room-parity
```

Existing prepared Studio bundles and MP4s do not auto-update and must be
re-prepared and re-encoded to adopt the staggered realistic-scale room framing
and full-bleed backdrop.

## Floor-grounded full-body result, role, and reveal scenes

Full-body character stages across Influence and Werewolf stand characters directly
on the room floor instead of pushing their feet above bottom captions or
duplicated backdrops:

- **`HouseResultLayout` (`grounded` mode):** On stacked viewports, grounded
  full-body scenes place `HouseMessage` in the upper ceiling/arch track so the
  character stage spans down to the foreground floor (`paddingBottom: controlsInset`
  with full-bleed `RoomBackdrop` behind). Wide short viewports (`layout === "wide"`)
  place the grounded full-body scene full-height on the left beside `HouseMessage`.
- **Influence scenes:** Empower results/ties (`FormatEmpowerVoteStage`), Format
  Menu offers (`FormatMenuStage`, including stacked mobile portrait full-body),
  Two Names reveals/nominees/results (`TwoNamesStage`, `TwoNamesResultStage`),
  Nominee Selection (`NomineeSelection`), and portrait `WinnerScene` place titles,
  role/vote labels, and format cards above the character art so full-body boots
  touch the floor (`object-bottom`).
- **Werewolf scenes:** Village eliminations (`WerewolfVoteOutcome`), dawn night
  eliminations (`WerewolfNightOutcome`), Doctor/Seer/Hunter role actions
  (`WerewolfRoleStage`), and fallback Pack Hunt views (`WerewolfHuntStage`) share
  the unified `WerewolfHouseLayout` backdrop without duplicating inner room plates
  and place headings/captions above the floor-grounded full-body cutouts.

Existing prepared Studio bundles and MP4s do not auto-update and must be
re-prepared and re-encoded to adopt the floor-grounded framing.

## Centered solo introductions, clean cross-dissolves, and layered thinking zoom

Solo full-body stages (`SoloPresentation` for Influence and Werewolf Introductions,
ballots, decisions, farewells, and retrospectives) and all thinking camera zooms
share one parity contract across live/replay viewer, Studio Source, Studio
Selected cut, and Remotion video export:

- **Centered speaker with head-anchored speech caret (`layoutSoloPresentation`):**
  Full-body solo speakers stand horizontally centered on the room floor rather
  than being pushed off-center beside the transparent PNG bounding box. On
  landscape stages (`width >= 540` with `>= 220px` right of the head), the
  speech bubble attaches directly beside the speaker's measured head rectangle
  (`headRight + 14px`, vertically centered on the face) so the caret connects
  tightly to the head without obscuring the face. Narrow/portrait stages place
  the bubble cleanly above the centered speaker's head with a downward caret.
  `FormatMenuStage` explicitly opts into `"side-by-side"` mode to retain its
  left-standing Empowered player + right format cards layout.
- **Clean cross-dissolves without speech resurrection (`StageCrossDissolve`):**
  `StageCrossDissolve` keeps a stable wrapper around the incoming stage so React
  never unmounts or remounts active stages when a dissolve completes at `450ms`.
  Outgoing dissolve layers (`outgoingDissolve`) keep the settled room and
  character visible while explicitly suppressing already-faded speech bubbles
  across Influence (`SoloPresentation`, `VotePresentation`, `FormatMenuStage`,
  `DiaryRoomStage`, `PortraitRoom`, `VisualSceneView`) and Werewolf
  (`WerewolfHouseLayout` / `WerewolfContentFrame`).
- **Layered 3D parallax thinking zoom with zero letterboxing (`thinkingFocus`):**
  Composed and solo stages (`SoloPresentation`, `DiaryRoomStage`,
  `FormatMenuStage`, `PortraitRoom`, `SafetyChain`, and composed
  `VisualSceneView`) separate the room backdrop (`[data-thinking-camera]`,
  `focus.backgroundStyle`) from the foreground character plane
  (`[data-thinking-foreground]`, `focus.relativeForegroundStyle`). During
  thinking focus, the distant room backdrop zooms gently with all four edges
  strictly pinned (`x <= 0`, `y <= 0`, `x + w*scale >= w`, `y + h*scale >= h` —
  zero top or side letterboxing), while the foreground character translates down
  and scales closer into the spotlight for natural 3D depth separation. Single-layer
  baked Visual Mode scenes (`layered = false`) apply the same four-edge clamp so
  baked rooms never letterbox either.

Existing prepared Studio bundles and MP4s do not auto-update and must be
re-prepared and re-encoded to adopt centered solo framing, clean dissolves, and
layered thinking zoom.

## Steady Two Names nominee portraits and in-place Empowered tiebreak thinking

Two Names nominee stages (`TwoNamesStage`, `TwoNamesResultStage`) and Empowered
tiebreak thinking (`NomineeSelection` + `ThinkingFrame`) share one parity
contract across Viewer, Studio Source, Studio Selected cut, and Remotion video
exports:

- **Steady Two Names nominee headers and portraits (`TwoNamesResultStage`, `DossierPair`):**
  `TwoNamesResultStage` renders the top result heading in a steady height band,
  places both nominee vote cards in a shared `grid-cols-2` header row with an
  always-reserved `Eliminated` / `Safe` status slot (`aria-hidden` when pending
  on `format_aggregate`), and places both `<CharacterArt>` slots in a dedicated
  shared `grid-cols-2` portrait row below. `DossierPair` uses `grid-rows-subgrid`
  so asymmetric or wrapped nominee names never drop one portrait below the other,
  `two_names_override_declined` uses the compact header band, and Two Names
  `format_elimination` joined with a House summary uses grounded
  `HouseResultLayout` with a single shared `RoomBackdrop`. Same-round Two Names
  `format_aggregate` → `format_elimination` transitions update in place without
  cross-dissolving identical portraits.
- **In-place Empowered tiebreak thinking zoom (`NomineeSelection`, `thinkingPicture`, `ThinkingFrame`):**
  `NomineeSelection` keeps one unified stage across normal framing, thinking
  zoom (`focus: 0 → 1 → 0`), speech, and deciding vote reveal rather than
  swapping to centered `SoloPresentation`. The layered 3D parallax thinking
  camera measures the chooser's untransformed art box inside the grid, zooming
  in and out of the chooser's left-of-frame position on desktop/landscape stages
  (`>= 640px`, thought bubble on the right) and top-of-frame position on mobile
  portrait stages (`< 640px`, thought bubble below), with `fitShortFrame: true`
  for compact landscape stages (`360×240`) and zero letterboxing. Export and
  Studio thinking moments carry pre-choice `nomineeSelection` context
  (`selectedId: null`, no speech) so isolated thought cuts match the viewer
  without exposing omitted speech or future choices, and `PreviewFrameReady`
  marks images eager so offscreen avatars under camera zoom never stall Studio
  Player buffering.
- **Unified full-body exit announcement, fade-away card, and grayed-out post-farewell summary (`EliminationStage`, `EliminationOverlayCard`):**
  Single-player Influence exit announcements (`format_elimination` outside Two Names, `endgame_elimination`, and classic single-player `council.elimination_resolved`) replace the small top avatar `ResultStage` bar with `EliminationStage` on `INFLUENCE_ROOMS.council`, placing the exiting player at the exact `layoutSoloPresentation` coordinates used by `SoloPresentation` (Farewell thinking and final speech) so the full-body character never changes size or position across beats. On short, narrow stages where stacking speech above would crush a full-body speaker (e.g. `360×240`), `layoutSoloPresentation` keeps the player tall on the floor and anchors the speech bubble underneath their head over their lower body (`above: false`, upward caret) so both `EliminationStage` and `SoloPresentation` preserve a full-height character. The compact voting results card always sits over their feet, smoothly fades away (`eliminationHandoffOpacity`) into Farewell thinking (when present) or final speech without cross-dissolving the character, and on the post-farewell House summary beat (`house-result`) the voting results strip and `HouseMessage` sit on the bottom while the exited player grays out (`grayscale` + gentle dim, smoothly animating from color when immediately following their Farewell and rendering grayed out immediately in isolated cuts or reduced motion).

From `packages/web`, run:

```sh
NOMINEE_TIEBREAK_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/nominee-tiebreak-parity
```

The proof covers Two Names `format_aggregate` → `format_elimination` (asserting
`<= 1px` portrait steadiness between nominees and across cues with asymmetric
long vs. short names), `two_names_override_declined`, grounded Two Names
`house-result`, Empowered tiebreak thinking (full sequence, isolated full-body
thought, and historical portrait-only fallback), and the 4-beat full-body exit
sequence (`elimination-exit-sequence`, `elimination-exit-no-thinking`, and
`elimination-exit-post-isolated`, asserting `<= 1px` full-body size/position
identity across announcement, farewell, and grayed-out post-farewell House
results) across `1280×720`, `640×360`, `390×700`, and `360×240` in Viewer,
Studio Source, Studio Selected cut, reverse-order sampling, and freshly encoded
H.264 clips.

Existing selection JSONs and frozen sources can be reused directly without
regenerating game history or pinned media: rebuild prepared bundles from the
existing selection/source to pick up `nomineeSelection` thinking framing and
re-encode existing MP4s.

## Cut-level frame In/Out range

Studio selections, local CLI exports (`--from-frame` / `--until-frame` or
`--from-cue` / `--until-cue`), and cloud batch workers honor optional cut-level
`settings.range` (`{ fromFrame, untilFrame }`), clamped safely to `[0, totalFrames]`
with `fromFrame < untilFrame` via `clampPresentationRange` and validated by
`validateManifest`, `orderCloudReplay`, and `render-batch-job.ts`. Both `ReplayFrame`
and `placeAudioClip` sample global time `(frame + range.fromFrame) / fps` and trim
speech/score source offsets deterministically on direct and reverse seeks.

From `packages/web`, run:

```sh
RANGE_PARITY=1 FORMAT_CONTEXT_STUDIO=1 \
  bun run src/scripts/verify-presentation-parity.ts ../../.renders/range-parity
```

The proof verifies a mid-recording cut spanning two recorded cues and an out-of-bounds
clamped range at 640×360 across Viewer, Studio Source, Studio Selected cut, Export,
reverse-order sampling, freshly encoded H.264/AAC output duration, and trimmed AAC PCM
start/duration alignment. Existing selection JSONs without `settings.range` remain
byte-identical; adopting a custom frame range requires saving/freezing a selection
with `settings.range`, re-preparing the bundle, and encoding a fresh MP4.

## Canonical Presentation & Cue IR (Influence, Werewolf, Puzzler)

All three House game kinds (`influence`, `werewolf`, and `puzzler`) compile through one
typed Canonical Presentation & Cue IR (`@influence/engine/presentation-ir` and
`packages/web/src/lib/replay-export/presentation-ir.ts`) attached to every `ExportCue`
feeding `ReplayManifest` (`HouseReplay`), Neon Producer Studio (Beat Browser, Inspector,
Retake Card, Diary Room filters), `recordingIdentity` / `attachCueRecording`, and Remotion
`ReplayFrame`. The IR unifies:

- **Stage chrome:** header bar visibility (`showHeaderBar`, false on openings), header label, active format badge, and Diary Room classification.
- **Thinking focus:** speaker name, role/seat badges, Werewolf item labels (Omniscient only), and standalone vs. inline thought flags.
- **Speech & audio binding:** canonical speaker ID (`null` for The House / narrator), accepted recording text, and Puzzler narrator speech-window synthesis (`attachCueRecording`).
- **Moment-sharing anchors & privacy validation:** deterministic `anchor.canonicalKey` (`data-presentation-anchor`) and unified `validateCanonicalPresentationCueIR` enforcement rejecting mixed game kinds or private thinking/evidence in Mystery Werewolf and public Puzzler bundles.

Historical pre-IR `ReplayManifest` bundles without `cue.ir` remain 100% playable and
valid via on-the-fly derivation in `resolveExportCueIR`, with no history rewriting or
regeneration required. Legacy classic Influence regex helpers in
`packages/web/src/app/games/[slug]/components/message-parsing.ts` are isolated behind
`isLegacyClassicTranscriptEligible` (WebSocket DTO mapping lives in
`transcript-entry-adapter.ts`), ensuring zero format-kernel Influence, Werewolf, or
Puzzler cues ever route through transcript-prose parsing.

To adopt the unified IR metadata, `TwoNamesResultStage` compact `sharedBackdrop` portrait
sizing, or Puzzler narrator audio attachment in previously encoded videos, rebuild the
prepared bundle from the existing selection/source and re-encode a fresh MP4; accepted
game history and pinned media remain unchanged.

## Puzzler Mingle

Use each accepted movement's destination cast for its own narrator cue and each
line's frozen audience for its conversation. Reconstruct both on a direct seek.
Only group movements visible to the entire roster and group lines heard by the
entire roster can appear in public Mingle cuts. A two-seat whisper stays private.
The same shared moment ID binds audio in public and combined views, even after a
private line with identical text. Seat views use local positions. Fixed-only
recordings retain their original event IDs.

Run `bun run src/scripts/verify-puzzler-presentation.ts` in `packages/web`.
Inspect the full sequence, isolated movement, first line after admission and
long-name shared group in the viewer, Studio Source, Selected cut and exported
frames. The harness checks the actual cast, reverse seeks and scrolling, then
compares freshly encoded movement and speech clips with their sampled frames.
Prepare and encode a new export to pick up scene changes. Leave accepted history,
pinned cuts and existing videos intact.
