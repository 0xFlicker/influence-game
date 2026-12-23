# Optional Visual Mode

Presentation changes, including portrait-only mode, must satisfy the
[viewer–Studio–export parity gate](presentation-parity.md). Update the production
binding, independent thought framing, frozen media/layouts and sampled renderer
where affected; verify the new treatment in fresh rendered and encoded output.

**Scrollable containers inside the player are banned.** This includes outer-scene
scrolling, hidden scrollbars and scripted scrolling. Cast/names must fit/reflow;
long speech/thought/House copy must paginate on the presentation clock with enough
reading time. Do not hide required content or shrink it to unreadable text.

Default House characters use the fixed [fourteen-character cast](house-cast.md).
New Influence and Werewolf rosters freeze their approved, already-transparent
`full-body-v1` references. These bundled WebP assets ship beside the headshots;
catalog URLs and SHA-256 hashes are checked before reading them. Scene preparation
copies their verified pixels into the existing private visual-artifact store,
without generating another full-body image. Playback, Studio and exports use the
frozen references. Older started rosters do not acquire new bodies on reads.
Bundled cutouts bypass both new cutout demand and cutout backfill; their approved
pixels are never replaced by an asynchronous background-removal derivative.

Portraits and timed speech bubbles are the standard presentation for every live game and replay. Visual Mode controls generated media, agent imagery and performance cues; it is selected at game creation and defaults off. A visual game always has a complete portrait-and-speech presentation. Generated images improve that presentation. Best effort is the default failure policy; Require visuals is an explicit championship setting. Cue content never causes suspension.

## Availability contract

`openai:gpt-6-luna` is an explicit image-capable choice for Visual Mode, including fallback slots. Provider inventory uses the shared model catalog; newly discovered unknown IDs remain text-only until their capabilities are registered. GPT-6 Luna uses Responses for image input, strict tools and reasoning, with the existing Adaptive/Low/Medium/High controls and prompt-cache options. GPT-6 Luna is the shared default for new selections; existing sealed game manifests remain unchanged. Model support and Standard/Flex pricing were checked against the [OpenAI model documentation](https://developers.openai.com/api/docs/models/gpt-6-luna) on September 22, 2026; published rates include the input-only long-context threshold above 272K tokens. Provider-free tests verify transport, inventory and creation UI; they do not prove a deployment's account access or model quality.

At a committed conversational boundary, gameplay waits for pending visual preparation within a bounded timeout. A failed arrangement receives at most one best-effort repair. Under Best effort, once that allowance is exhausted, gameplay and timers proceed with portraits. Under Require visuals, unavailable required imagery stops advancement at the committed boundary for admin repair. A provider fallback consumes the repair allowance; it does not create another retry chain. Uncertain paid requests are recorded and never blindly repeated. Later changed arrangements get their own bounded preparation. Unchanged arrangements reuse their accepted scene or exhausted fallback decision, including after restart.

Each scene attempt is bounded to ten minutes (600 seconds). Abort and owner/turn guards prevent late work from publishing after the boundary has changed. Successful paid outputs and receipts remain durable even when publication is no longer permitted. Generation runs outside game transactions; only short reservation and acceptance transactions hold locks.

The policy is explicit at creation (`visualFailurePolicy: best_effort | require_visuals`) and can be changed by an admin. Both policies retain the same evidence. Best effort never waits for operator recovery; future arrangements still generate. Influence Require visuals needs full-body references, room backgrounds, verified composition and agent-facing annotations. An unanchored viewer image alone does not satisfy it. A policy change does not itself resume a paused game.

A visual pause preserves the committed execution cursor and transcripts, expires only the fenced current owner, and is stored as `suspended` with a `visualPause` reason in game configuration. Resume clears only that visual pause and returns the game to the existing durable worker adoption path. It does not reset the game, rewind accepted dialogue, or resume unrelated suspensions. The public watch retains its current presentation during visual repair, shows a concise paused status, and refreshes operational status to reconnect automatically after resume.

The observer publication connection stays active in both `in_progress` and `suspended`. Joining a paused game still hydrates accepted dialogue and its saved scene references; structured replay frames alone do not contain conversational speech. Publication materialization selects the stored safe context and emits only its public presentation fields (scene reference, accepted ballot, farewell purpose and anonymity), without exposing private decision IDs. Paused scrubbing displays a bubble immediately at the start of its beat; this does not advance the playback clock or revive expired speech.

Explicitly marked farewell dialogue remains in the presentation sequence during `FORMAT_RESOLVE`. The resolution-phase transcript filter suppresses result prose, but preserves these accepted farewell portrait beats; it never identifies farewells by their wording.

### Werewolf policy adapter

Werewolf shares the policy vocabulary, selection UI, diagnostics and media worker. Its owner-fenced canonical event head supplies the recovery boundary, rather than an Influence turn snapshot. Require visuals checks scheduled scene imagery and the required wolf derivatives. Individual introductions, role cards and lone-wolf meetings gain no new scene requirements. New scenes use the shared distinct-room-region path; explicit producer harmonization can retain saved panels after identity rejection.

A visual-owned suspension is discoverable in common Production. The exact pending scene can be rendered before an accepted conversation exists; lone-form jobs have no synthetic scene. Publish a reviewed scene (or finish the verified form repair), then explicitly Resume with `start_game` permission. Changing policy or publishing alone cannot advance the game. The existing live viewer can receive the selected recovery publication without accepting unrelated later edits. See [Werewolf recovery](werewolf.md#required-visuals-and-recovery) for controls, migration and audience behavior.

## Presentation and rooms

The common style uses simple contemporary architecture, warm light, recognizable furniture, minimal clutter and natural conversation. Eight versioned settings are supported:

| Setting | Direction |
| --- | --- |
| Lobby | Ivory plaster, oak, rust couch, cream chairs, kitchen bar, dark garden windows |
| Mingle 1 — Garden nook | Muted green upholstery, pale stone, garden windows |
| Mingle 2 — Kitchen corner | Terracotta, oak cabinets, pale counter, stools |
| Mingle 3 — Reading lounge | Muted blue upholstery, dark wood, sparse shelves |
| Mingle 4 — Music room | Ochre upholstery, warm wood, upright piano |
| Mingle 5 — Den | Muted plum upholstery, warm grey plaster, walnut, sconces |
| Tribunal | Charcoal walls, dark wood, restrained overhead light; not a courtroom |
| Finals | Pale stone, warm brass, symmetrical finalist/jury staging |

Finals scene membership is the two finalists plus the active jury, using the same `selectActiveJury` helper as agent context. The active jury consists of the last eligible eliminations in canonical order: three jurors for 5–6 players, five for 7–9, and seven for 10–12. Early eliminations outside that jury are not staged in Finals. This applies to openings, jury questions/answers and closing arguments. Stored scenes still require exact participant matching before agents receive their annotations; correcting the planner does not silently rewrite an already stored incorrect plan.

Existing Mingle room-count rules remain authoritative. Position inventories do not impose capacity limits. Scenes use canonical participants, explicit House alliance groups and furniture-relative staging; transcript prose never determines membership or game facts.

Introductions, accepted ballots, diaries and farewells use saved full-body art or substantial framed portraits. Mingle uses a matching room image only when its participants have full-body references; otherwise the room becomes a rotating semicircle of frozen headshots. Other conversations use a matching verified scene when available, otherwise the solo portrait treatment. Format results retain canonical choreography. Ballot wording comes from accepted structured facts at existing reveal points, without a model call or invented quotation. House text appears separately. Anonymous speech remains unidentified.

Bubbles use a reading duration of 200 words/minute plus one second, at least three seconds, with no upper cap. Room speech reserves 650 ms for camera settling before its 200 ms fade-in, retains the complete reading duration, then fades out over 200 ms and holds the unobstructed scene for 400 ms. Their clock follows playback pause, speed and seeking. Loading a room image holds this shared clock, including thinking, until the image loads or fails; the previous image can remain visible without being zoomed using the incoming speaker's head coordinates. Thinking framing starts only after the selected image's transition settles. Image failure releases playback to the existing portrait fallback. A visual becoming available cannot switch the active speech beat away from its chosen presentation. The scene fits the available watch frame and measures the complete rendered bubble: prefer above the verified head when it fits, otherwise below when that fits. If neither fits, reserve headroom by moving the image down and reducing it proportionally. Speech has no scrollbar or truncation, and outer-scene scrolling is also banned; long speech uses readable, presentation-clock-driven pagination inside the player bounds. Narrow frames and scenes without reliable anchors use a named speech panel below the image. Replay only reads saved artifacts and canonical speech bindings; it never generates media.

## House-hosted playback

The content frame plays accepted conversation, portrait beats, canonical format decisions/results and saved House narration. REST and live publications carry `dialogueKind` and `firstDurableEventSequence`; the viewer never recognizes banners, summaries or allocations by matching their text. Operational transcript rows remain available through transcript/producer access but consume no presentation time. Diaries retain their separate inspector archive.

`house-story.ts` builds chronological conversation scenes without allocation overviews or prose-based room reconstruction. `house_summary` entries remain in voting, menu, selection and resolution phases; at an equal event sequence their cue follows the canonical reveal stages. An outgoing phase's summary serves as its bridge. A closed phase without narration gets one two-second logo/title cue before the next phase's first content. Room movement inside Mingle adds no bridge.

`house-segment.tsx` presents the existing logo, gold accents and complete saved text. Reading duration uses the speech clock; entrance and exit take approximately 300 ms. Pause, speed, reduced motion and seeking use the same presentation director as dialogue. Stable dialogue-sequence keys survive REST/live identity changes. Reconnect preserves elapsed time; backfilled summaries cannot interrupt an on-air title. Seeking an operational-only event lands on the next presentable cue. No playback operation generates narration or media.

At the live tail, the last House segment remains readable with a buffering indicator while music continues. Pausing mid-fade freezes opacity; a paused seek to the start remains readable. New content advances the director normally.

The old `phase-transition.tsx`, `endgame-entry.tsx`, random flavor copy and `buildReplayScenes` allocation/parser path were removed. Their last version is available at git commit `c7f7b48f` under `packages/web/src/app/games/[slug]/components/`. Phase/format context stays in watch chrome and playback controls, not an independent overlay. Provider execution and visual failure policy are unchanged.

## Profiles, identity and agent context

Profile editing and agent tools support full-body references and performance instructions. Selected profile values are frozen for the game. Missing full-body references receive bounded generation; if unavailable, the frozen PFP remains a usable identity reference. Missing room backgrounds do not prohibit later scene generation from the room specification and character references.

New scenes with more than four participants take one wide empty-room background, normalize it to 3072×1536, and split it into distinct, non-overlapping horizontal regions **before** adding contestants. Each edit receives only its own room crop plus at most four character references. Nine through twelve participants use three regions; furniture and camera direction are constrained to that region. If a frozen background is unavailable, one empty panorama is generated and durably stored first. Small scenes still use a single 1536×864 wide view.

New scene generation permits natural head turns, side profiles, leaning and gestures rather than requiring front/three-quarter faces or camera eye contact. Every head must still be visible, separated, in frame and recognizable from its reference. Each regional prompt names an explicit left-to-right cast order by head center and asks the model to preserve the crop framing and room geometry at the joining edges. Verification uses two sequential checks: locate/count heads, then match each reference identity to a unique numbered head. Missing or extra occupants, duplicate identities/labels, head boxes overlapping by more than 60% of the smaller box, and uncertain matches are rejected. The overlap threshold is an existing duplicate-anchor heuristic, not proof that physical heads cannot occlude one another. There is no separate unnumbered cast precheck. Detection runs after generation and does not modify the image. Trial artifacts and provider evidence remain local, outside git.

New Werewolf village plans allow natural seating around the table; pack seats permit facing one another, and hunts permit profiles while retaining their foreground target/background wolves. Existing frozen plans and accepted images are not rewritten. A previously reserved scene image operation resumes its exact saved prompt; successful paid output is reused, and uncertain requests retain the existing recovery fence. New template text applies only when a new operation is reserved. Previously prepared selections, bundles and MP4s retain their pinned media; this change requires no refresh to play them. Adopting newly generated media requires the existing explicit producer generation/publication and source-selection refresh flow, followed by a fresh bundle and encode.

Frozen custom scene direction and individual placement instructions remain part of each populated-view prompt, including when a background is supplied. Werewolf retains village seating, pack masonry seats, and the separated foreground target/background wolves in hunts. Crop bounds remain authoritative for regional views; generic room-library repair settings do not override the supplied backdrop.

Each populated region is verified and retained before preparing the next one. Complete sets are assembled in their original left-to-right order at 3072×1536 and automatically harmonized into one continuous wide image. The prompt identifies the exact joins in the assembly, repeats each panel’s intended cast order, and asks the model to reconcile room geometry, lighting and furniture across the joins. It permits adjustments to limbs and seating while keeping recognizable identities, visible heads and the cast order. Strict whole-cast verification checks the result before it becomes the playable scene. Original views remain saved for review and recovery. The original full room is never supplied repeatedly as each region's background. Existing identity-rejection behavior retains verified views and records the failed composite; provider failures remain explicit recovery work. Best effort permits at most one explicitly missing identity per source view, with no extra or duplicate people; incomplete source sets do not attempt full-cast harmonization. Require visuals still needs full-cast head coverage. Explicit verification of an existing full panorama can also derive pixel crops between observed heads, transforming coordinates and numbered annotations into crop space.

Producer reviews can explicitly accept a rejected picture and mark the identities themselves. A speech pointer is a separate presentation-only target, not a claimed head or agent identity. Numbered agent images contain only verified or manually identified heads; the agent receives the selected close group image, the full canonical room roster, and explicit visible/off-camera IDs. People missing from the image remain in the room.

Before each agent call, the context reader checks the current canonical audience, frozen profile and committed boundary. A matching verified annotated image may accompany the turn; otherwise the agent receives canonical participants and applicable observable cues as text. Ballots and diaries receive no room imagery. Visual cues continue when imagery is unavailable, cannot execute actions or movement, and remain separate from private cognition. Diary cues are producer-only. Cue strings have surrounding whitespace trimmed and are otherwise preserved without text matching, filtering or interpretation; malformed game actions remain invalid.

### Multi-panel harmonization and review

New scenes and Producer **Regenerate scene** jobs use the room-region path above. Existing immutable group panels remain inspectable and playable. Explicit **Harmonize existing panels** is a separate producer operation: it recomposes saved views into one wide room, verifies the whole frozen cast, and retains the source panels if identity verification rejects the candidate. It never runs automatically during scene preparation.

The Producer **Versions and review** comparison displays every source panel and the harmonized scene when available, with clean/numbered views and enlargement. Select a version with at least two saved group panels, then choose **Harmonize existing panels** to attempt a panorama without regenerating or re-verifying those panels. Only the composite generation and its strict whole-cast verification incur new provider charges. The job binds the selected immutable media version, preserving its exact clean pixels, participant metadata, anchors and pointers. A rejected composite retains those panels. Failed regional renders expose a partial candidate: use **Continue failed repair** or **Correct images**, rather than rechecking that one region against the whole cast. The API rejects that invalid recheck before queueing provider work. Review the candidate, then **Publish for viewers**; existing publication and gameplay remain unchanged. **Regenerate scene** instead creates freshly populated views from distinct regions of the wide room background.

Harmonization uses the normal durable media worker, request receipts, ownership leases and accounting reconciliation. **Continue failed repair** carries the same saved source version and reuses successful exact-input stages, including across worker restarts. Missing or foreign sources, portrait-only versions, single panels, invalid panel metadata and unavailable panel artifacts are rejected before queueing. Migration `0104_visual_panel_harmonization` adds the immutable source-version binding and harmonize job mode; it contains no Werewolf functionality.

## Durable implementation

- `visual_game_assets` freezes profiles, references and room assets.
- `visual_scenes` stores canonical arrangement plans, boundary/dialogue sequence, render revision, artifacts, localization and diagnostics.
- `visual_operation_events` is an idempotent, durable operational journal, written atomically with provider reservations and completions. It retains failures and presentation decisions even when a turn cannot commit. Pending records are copied as producer-visible `visual.operation_recorded` canonical events in the next committed turn, without changing rules or agent context. Paused-game diagnostics are available immediately from the journal; canonical promotion occurs on resume.
- `visual_render_operations` reserves immutable input hashes and request descriptions; `visual_render_attempts` retains provider dispatches, outputs, receipts, costs and reconciliation.
- `visual-best-effort.ts` owns the per-arrangement initial/repair policy and timeout. Repeated unchanged turns cannot reset the budget.
- `visual-turn-context.ts` supplies image or text context without generating media.
- Accepted transcript metadata records the chosen scene and structured ballot facts. Producer exports include frozen profiles, cues, plans, observed anchors and accounting.

OpenAI generates images; xAI is the availability fallback within the same bounded allowance. GPT-6 Sol first locates/counts heads and then verifies numbered character identities. Malformed or unavailable geometry cannot publish a new unanchored scene; existing accepted unanchored media remains readable. The explicit one-missing-person best-effort path remains separate. Existing accepted verification is reused, and uncertain attempts require recovery before another paid dispatch. Pricing records known costs and explicitly retains unpriced/uncertain receipts. There is no spending cap. The admin visual-production page exposes diagnostics, saved images, exports and accounting reconciliation with policy, repair and resume controls. Provider error bodies and rejected verification responses are retained with typed failure evidence (response evidence bounded to 64 KiB, with truncation indicated). Credentials and request authorization headers are never stored.

## Operator workflow

Open **Admin → Production → game**, at `/admin/production/games/<id>`. The playable source/cut preview, bounded scene inspector and **Game production and recovery** tools share this workspace. Inspect the scene revision, candidate image, exact rejected verifier response, provider request ID, duration, cost and uncertainty before authorizing repair. Provider P50/P95 timings are per request, not total boundary wait. The production export includes this evidence and the immutable request description. Private evidence endpoints retain their operation-specific permissions and cannot publish an unverified image to viewers. See [Production Studio](production-studio.md) for moment tagging, pinned preview refresh and local export.

Click a scene thumbnail to view the complete image full-screen. Escape or Close returns to the same grid position; Open original opens the source image separately. Candidate and provider-attempt images open in the same viewer with distinct labels, without duplicating images inside scene cards.

For Require visuals games:

1. Diagnose the failure; fix provider configuration or availability as needed.
2. Reconcile uncertain paid requests using provider billing/request evidence. Unknown charges are never treated as zero.
3. Choose **Prepare game recovery** at the paused scene (or missing assets). This prepares agent-execution recovery and still requires Resume. The independent **Regenerate scene** / **Recheck image** controls dispatch media jobs immediately. Publishing a correction with a matching frozen plan makes it available at the next boundary; Require visuals still needs complete head coverage, followed by explicit Resume.
4. **Resume game** queues the unchanged cursor for worker adoption. A repair gets one explicit new scene revision; a failed repair pauses again under Require visuals.
5. To finish with portraits instead, select Best effort and resume. Future arrangements remain eligible for generation.

Manual actions are permission checked, audited and guarded against stale revisions. An old owner or obsolete arrangement cannot publish results. Late paid completions remain journal evidence even when publication is no longer allowed. Image fallback consumes a shared per-scene repair allowance; a transport failure with no response does not authorize a second paid request.

## Verification and operator review

Provider-free checks cover opaque cue preservation with strict gameplay validation, timed bubbles, anonymous presentation and replay selection. PostgreSQL checks cover scene identity acceptance, movement reuse, durable attempts, restart budgets, bounded failures, hanging providers, uncertain charges and late completions. Browser checks must cover portraits, generated scenes, pause/speed/seek, mobile overflow and room selection.

Use Doppler dev for explicitly authorized bounded live-provider tests. Local review servers must use the local development database, never an implicit remote Doppler database. The earlier live rehearsal exposed duplicate occupants and overlapping model-estimated anchors; those cases now have explicit rejection and fallback coverage. A synthetic primary rate limit followed by a real xAI edit succeeded. Current verification results belong in the operator handoff; historical green results do not prove later changes.

Research scripts are archived on `codex/visual-research` (`089a91db`). Generated samples and temporary rehearsal scripts are not feature-branch dependencies. Video rendering, new format-specific environments, camera-angle changes and agent-controlled visual movement remain outside scope.

Performance cues are `string | null`. Trim surrounding whitespace only. Preserve the cue content, including `"37"` and empty strings. Do not classify, text-match, infer meaning, or filter cue content. Null means no cue. The provider is prompted for free-form performance text; non-string optional metadata supplies no cue without rejecting otherwise valid gameplay. Strict gameplay validation remains separate; cues cannot execute game actions.

## Removed presentation paths

The replay theater no longer branches on Visual Mode to render scrolling chat feeds, stacked diary/whisper conversations, or typing/typewriter spotlights. Both live and recorded playback use the same portrait/scene presentation and reading-time clock; structured format results keep their dedicated choreography. Live playback reports its cursor to the current phase labels and bottom progress dock just as recorded playback does. The redundant top phase rail and Strategy Lens label are removed; the inspector remains directly available. Newly published first speech receives its full reading time; historical catch-up does not replay old introductions. The duplicate House intro and floating phase-ending overlays were removed; a single in-flow waiting status sits above playback controls. The transcript inspector remains available.

For historical reference, the removed theater branches are in `packages/web/src/app/games/[slug]/components/dramatic-replay-viewer.tsx` at commit `d2e11ad8548bba6c0329f6b52b1a8a64189cb9e4` (`git show <commit>:<path>`). They are not an alternate replay mode to restore.

Visual input to contestant models is optional, including when Visual Mode and Require visuals are enabled. Creation, enrollment, startup, and recovery must accept text-only models without skipping, replacing, or reordering their routes or changing their call caps. Require visuals governs generated scene availability, not model eligibility. Image-capable models may receive annotated scene images; text-only models receive canonical room participants, observable cues, and performance instructions. A visual game can use an entirely text-only contestant route.

## Character submissions

Profile generation and uploads edit a current-tab draft. Final submission atomically saves the selected content and creates durable moderation evidence; pending generation never attaches images after saving. See [Character drafts and moderation evidence](agent-content-submissions.md) for timeouts, cancellation, content revisions, review receipts and operator inspection. Pending moderation does not gate visual games.

### Incorrect Finals cast at a suspended boundary

The current-problem panel compares the saved Finals plan with canonical eligible jurors. It distinguishes a verified image from an image applicable to an agent turn, and lists missing/extra participants. Context rejection events retain the room, scene revision, agent, expected cast and scene cast; provider failure counts remain separate.

Choose **Rebuild scene from current game state** after reviewing that cast preview, then **Resume game**. Rebuild changes only the unused Finals scene at the current suspended boundary. It grants one render revision and saves the complete prior scene and replacement plan in the repair audit; it makes no provider calls itself. It rejects stale previews, uncertain paid attempts, earlier boundaries and scenes already used by accepted dialogue. The worker recomputes the same plan after restart and fences late completions from the old revision. Recheck/regenerate of an unchanged incorrect plan is not the appropriate repair.

The admin export includes `rebuildPreview`, `rebuildError` and `contextFailures`. The existing `repair_scene` control accepts `mode: "rebuild"` with the preview's `sceneId`, `expectedRevision` and `previewHash`; it does not accept a caller-authored cast or plan. This targeted rebuild is supported for Finals. Other scene repairs retain their existing verification/regeneration controls. Neither this control nor its diagnostics introduces new game pause conditions.


## Correcting saved pictures

**Correct images** is shared by the game visual-operations page and Admin → Production. It loads the scene's original image, versions, rejected candidates and saved image attempts. Select a picture and choose **Use as overview**, **Use as group shot**, or **Reject this picture**. Select each visible character and click their head; the size slider adjusts the marked head rectangle. **Use headshot fallback** clears that character's markers. **Speech pointer only** removes the headshot and directs speech at a chosen location without asserting a visible identity.

Choose **Use the reviewed image**, **Brief overview, then group shots**, **Group shots only**, or **Reject all images; use portraits**. The brief overview uses the existing 650 ms settling interval on entry to the scene; subsequent speech stays on the group shots. Seeking resets that entry view. **Save reviewed version** makes an immutable candidate with no provider call. **Publish for viewers** activates it; existing publication snapshots remain readable. Editing captures the starting version, so another repair or saved review requires a refresh instead of overwriting it. The same typed review action is available through both admin and producer media HTTP APIs.

## Independent scene repair and reviewed publication

### Backfill a completed replay from Production

Open `/admin/production` as **Producer** or **Sysop** and use **Replay images** on a completed game's existing row. Its controls expand inside that row, including for games played with Visual Mode off. Producer-only accounts see the same list layout with completed games. Ordinary admin permissions do not grant access to this panel's API. Every read, render, evidence and reconciliation request checks current database role assignments; revoking a role invalidates an existing session's access.

1. Click **Replay images** on the game you want. Opening its controls does not generate images or create plans.
2. Review the missing scene's room, round and recorded participants. Click **Render missing image** on one scene. Another render for that game is blocked while a job is queued, rendering or verifying; the existing worker renders one job globally at a time.
3. Open **Versions and review**, inspect the clean candidate and numbered annotations, then **Publish for viewers**. Failed candidates stay private. Use **Continue failed repair** or **Recheck image** when appropriate.
4. If a response is lost, **Check render request** / **Check request** resends the same request ID. It does not authorize another paid job. Progress and provider receipts remain available after reload.
5. **Regenerate scene** queues a fresh, potentially billable render even when an old charge is uncertain. Record externally confirmed billing evidence under **Provider receipts**. Missing or unpriced receipts never count as free inference.

Missing plans are reconstructed from trusted canonical event prefixes at committed dialogue turns, stored room IDs and exact private audiences. Lobby casts follow the surviving roster; Finals include the active jury. Transcript prose never supplies participants, room assignments or outcomes. Missing canonical evidence leaves portraits and reports unsupported beats. Introductions, ballots, diaries and farewells keep portrait presentation.

Backfill copies existing game-start character references or saved portraits; it does not generate a batch of full-body references or room backgrounds. A missing background uses the renderer's room direction. Plans, jobs, verified versions, publications and provider receipts use existing tables; backfill needs no dedicated schema additions. The source-version binding for **Harmonize existing panels** requires migration `0104_visual_panel_harmonization`. The original game configuration, accepted events, turns, transcripts and agent context remain unchanged. Published images are exposed by the normal visual viewer endpoint even when the game was played with Visual Mode off, and are adopted at the next playback beat.

Production endpoints live under `/api/admin/production`: `GET /games` (completed game summaries and Werewolf visual pauses for Production accounts), `GET /games/:id/visual`, `POST /games/:id/visual/missing` (`key`, `previewHash`, `requestId`), and `POST /games/:id/visual/media` (the existing media control contract). The server recomputes the preview before accepting a missing scene and never accepts a caller-authored cast or plan. Private artifact and attempt reconciliation endpoints use the same role gate. Tests: `visual-replay-production.test.ts`, `replay-visual-production.test.tsx`, and `replay-visual-production.e2e.test.ts`.

### Existing scene controls

Every existing scene has independent media controls in running, suspended and completed games. Game state and visual failure policy do not gate them. **Regenerate scene** queues one durable job using the saved cast, reference artifacts, background, placements and cues. The job also freezes room/style directions. It renders and verifies independent sections and retains their original pixels. Rejected composition never causes automatic regeneration. Empty rooms verify zero occupants.

**Correct images → Reject and regenerate** queues a fresh candidate without selecting heads, saving a reviewed version, or publishing the unwanted image. Existing versions remain available as history; accepting the new image still requires publication. Uncertain charges from previous attempts stay visible in provider receipts. Use **Check request** to retry delivery with the original request ID if the response was lost.

**Versions and review** compares the published clean image with a selected candidate. Numbered annotations, verified identities, anchors, errors and publication history are available here. **Harmonize existing panels** combines the selected version's saved panels into a strictly verified candidate without regenerating the panels. **Recheck image** verifies a selected single image. Collections of group shots use **Correct images**, avoiding a paid whole-room check against just one group. **Continue failed repair** follows the selected failed job's immutable source chain, reusing successful exact-input steps. Successful sections survive a failed section, further continuations and worker restarts. Original failed gameplay attempts can be continued through the same journal reuse path.

Each scene shows its own accepted/rejected receipt, job ID, candidate number, step, elapsed time and known/unpriced cost. Active status is polled; refresh failures retain the last content and review selection. A lost request response exposes **Check request**, which repeats the same idempotency key rather than dispatching a new operation. Rejected requests retain reason codes and do not consume candidate numbers. Request inputs and accepted candidate versions are immutable; job inputs are immutable while lease/progress fields remain mutable.

A repair's provider attempt without a receipt is **pending** while its current job has a live rendering/verifying lease. It does not show a reconciliation warning or form, and the API refuses to reconcile it while in progress. An expired/interrupted dispatch or a receipt with uncertain charges remains **needs reconciliation**. HTTP errors and failed identity verification are shown separately from accounting uncertainty; a successful HTTP response can still produce an unusable image. Future scene renders require visible, separated, recognizable heads; natural head turns and profiles are allowed. Identity failures name the participants from strict verification output, retain the candidate for review, and never trigger automatic regeneration.

**Publish for viewers** explicitly selects a verified version. **Restore for viewers** uses the same audited publication action for an earlier selection or the original image. Publication selects a machine-verified or explicitly producer-reviewed version. Previously accepted or explicitly producer-reviewed media without anchors still uses a named speech panel; the viewer never guesses a head position. New automated verification fails when geometry is unavailable rather than accepting an unanchored result. Continuing an old repair, rechecking or harmonizing still requires reconciliation of uncertain attempts. **Regenerate scene** starts a fresh job and leaves old receipts, costs and versions intact. Active repairs remain blocked; late receipts cannot publish an old candidate. Manual correction of saved pixels makes no provider call. Unpublished candidates never become agent context. A published correction may supply imagery to future agent turns only when its entire frozen plan matches the current canonical scene. It never rewrites past context, accepted speech, game policy, status, timers, decisions or results.

Public `/api/games/:id/visual` returns `publicationSnapshot` (a scene-to-publication-revision map), selected clean images, publication revisions and canonical dialogue bindings. Live and completed-game viewers poll the latest published selection automatically. Updates are adopted at the next beat; the entire active beat's media is pinned and the director clock is untouched. Refresh failures retain cached images and retry in the background, without adding maintenance controls or notices to the viewer. A new session starts with current publications. Previously published clean URLs remain accessible; unpublished candidates and numbered artifacts require admin authorization.

Historical portrait-fallback dialogue can acquire viewer media without rewriting transcript/agent-context artifacts. Bindings use stored committed turns, scene boundaries, dialogue sequences, canonical endgame stages and private-room audience membership. Missing or contradictory evidence leaves portraits. Individual introductions, ballots, diaries and farewells retain portrait presentation. Scene publication is not a mechanism for rewriting which characters were present.

Admin POST `/api/admin/games/:id/visual/media` accepts `requestId`, `sceneId`, `expectedVersion` and one action: `regenerate` (optional `regenerateForms` for Werewolf), `verify` (`sourceVersionId`), `continue` (`sourceJobId`, omitted for the failed original), `review` (`review` containing mode, selected scene-owned source IDs, participants, visible heads and optional speech pointers), or `publish` (`versionId`, `expectedPublication`). Accepted queue receipts contain job/version IDs immediately; failed authorization is rejected before control execution. Image review also requires the inspected scene revision and plan hash. Expected-version conflicts and other authorized control rejections are durable receipts. One active repair per scene is enforced in PostgreSQL. Producer exports keep original `scenes` and separate `media.jobs`, `media.versions`, `media.publications` and `media.requests`; provider attempts remain linked to their durable operations.

Exports also include `selectedViewerMedia`, with the current publication snapshot and canonical dialogue bindings. Request-ID reuse with different inputs and malformed authorized controls are audited as diagnostic rejections; the original request receipt remains immutable.

Provider-free regression coverage lives in `visual-media-repair.test.ts`, `scene-repair-panel.test.tsx` and `visual-watch-model.test.ts`. The PostgreSQL fixtures exercise all game states, duplicate requests, historical room acceptance, repeated failed-harmonization continuation, lease loss, uncertain attempts, immutable records, publication conflicts, restoration and canonical fallback-dialogue binding. UI tests cover inline feedback, reconnect, comparison, explicit publication and preserving media on refresh failure.

Local browser review on 2026-09-22 verified the completed `odd-lime-vine` controls, original lobby clean/numbered comparison, and inline Finals harmonization uncertainty. No paid requests or publication changes were made to that game. Publication/restoration execution was verified with provider-free fixtures. The unresolved original Finals attempt remains accounting evidence.

See [game-worker operations](deployment/game-worker-operations.md#independent-visual-media-queue) for leases, shutdown and reconciliation. This feature adds no prompt editor, manual anchor editor, new rooms, video generation or automatic publication.

### Fullscreen player and responsive speech

`DramaticReplayViewer` owns fullscreen on the existing content-player element.
Browser fullscreen falls back to a top-layer viewport presentation; neither path
remounts the director. Escape restores the trigger focus and page scroll. Cast,
inspector, navigation and surrounding progress stay outside. Playback controls
float over a gradient, hide after three idle seconds while playing, and remain
available on pointer, touch, keyboard, focus or pause. Content clicks use the same
speech staging inside and outside fullscreen. While playing, the first click when
controls are hidden reveals controls; subsequent clicks advance one speech page at a time before moving past the stage.
While paused, each click shows or hides speech. Fullscreen Mingle temporarily follows the active
speaker; leaving restores the normal pinned-room selection.

Cast and inspector badges follow the director's last revealed format snapshot in
the current round. Two Names shows Empowered, current Nominees and the Override
holder, allowing multiple roles on one player. Removing a nominee clears that
badge immediately; the replacement appears at its reveal. Safety Bounce shows
Safe and Vulnerable only after classification, with no safety inference for
unclassified players or other formats. Backward seeks rewind badges, including
reveals sharing one canonical event; new rounds and endgame clear old roles.

Cast status uses IN/OUT. Each published dialogue boundary refreshes missing
canonical frames, including endgame phases whose WebSocket notifications use
dedicated phase/elimination messages. Displayed status follows the active cue,
not the latest server head. Final 4 and Final 3 vote resolutions supply accepted
ballots for solo vote segments, followed by the canonical elimination; jury
ballots precede the winner. These segments never parse system transcript prose.

The winner reveal becomes a persistent final standings scene: the winner's frozen
full-body reference is contained without cropping, alongside saved headshots for
the remaining cast in placement order (runner-up at 2, followed by reverse
elimination order). Placements come from canonical `player.eliminated` events and
the winner frame's surviving finalist, never narration or image membership.
Missing placement evidence is labeled unavailable. Missing or failed full-body
art uses the winner's portrait. Closing narration and elapsed playback cannot
fade this final scene to black; seeking before the winner reveal hides it again.
The winner occupies 46% of the wide stage (half on narrow screens). Places 2–4
form a descending portrait group, while places 5 onward use separate compact
Jury and Rest of the cast groups. Jury participation comes from the accepted
voters in `jury.winner_determined`, not elimination order. Final-four jurors carry
a Jury caption and are not duplicated in the lower groups. Container-based
layout must support mobile, fullscreen and rotation with a fitted/reflowed large
cast and no scrollable player container. Deterministic browser checks cover the final vote, backward seeking,
closing narration and the stopped final frame.

Final 4 Reckoning pleas share the exact surviving cast's lobby image. Boundary
preparation reuses a matching arrangement or generates it before the step;
historical viewer binding selects only an image with exactly those participants.
Without a match, portraits remain available. Finals images intentionally include
both finalists and the active jury; appearing in that image does not mean IN.

Scene framing measures the loaded immutable image and actual frame. Wide frames
contain the whole scene; narrow frames cover and center on that version's clear
head anchor. Unknown, uncertain and anonymous speakers retain the whole image.
`visual-scene-layout.ts` owns pure framing, coordinate transforms, bounded bubble
placement and the 450 ms pan interpolation. Same-image automatic and click-driven
speech changes pan on director time while bubbles are absent; explicit seeks and resizing set framing directly.
Room and scene-image changes crossfade over 250 ms in independently framed layers,
without carrying the outgoing camera position into the incoming room. Reduced
motion switches immediately. No provider inference or transcript parsing supplies anchors.

Speech stays in named bubbles. `TimedSpeech` measures at the rendered font size,
prefers sentence boundaries then word boundaries, and preserves the entire text.
Pages divide the existing reading interval by word count, so pause/speed/seek and
rotation share the same reading position instead of starting separate timers.
Clicking to hide a paginated line preserves its visible page throughout fade-out;
skipping the remaining reading interval never flashes its final page.
Fullscreen portraits and House summaries use the same bounded pages. Scene
bubbles reserve room for controls and prefer above the head, then below; extreme
close-ups without room for readable speech use an unanchored panel. Published
media remains pinned to the active beat through `useVisualWatch`.

Provider-free fullscreen browser regression (portrait-only live fixture):
`bun run test:e2e:format-viewer --grep 'fullscreen portrait player'`.
Before updating the PR, run the complete `bun run test:e2e:format-viewer` suite:
the fullscreen subset does not cover reconnects, format pleas, individual sealed
votes, or persisted replay/results. Stories run with one worker and independent
pages; a failing story does not skip the remaining stories. Vote assertions use
canonical fixture speakers and targets in solo bubbles and check compact
totals at their existing reveal position. Long pleas must fit their measured
pages rather than an internal transcript scrollbar.
When the usual dev server already owns `.next/dev`, run this route-mocked test
with `PLAYWRIGHT_VIEWER_FIXTURE_WEB_URL=http://127.0.0.1:3001` to reuse that web
server. Other tests that require seeded backend data still use the isolated
harness. The fixture checks fallback fullscreen, unchanged speech, paged long
text, rotation, control visibility, Escape focus and scroll restoration.

### Safety Bounce on the lobby image

Safety Bounce reuses the saved lobby from the current round's preceding dialogue when its participant set exactly matches the canonical chain. An explicit dialogue scene binding selects that image version; later publications and future dialogue cannot substitute a different room while seeking backward. Games without an applicable lobby keep the existing classification picker. A failed image also returns to the picker without changing the presentation cursor.

The lobby stays fully in view, including on narrow screens. Saved, clear head rectangles anchor small badges below each face: a green check for Safe, an amber warning triangle for Vulnerable, and a neutral dotted circle for Unclassified. A white ring identifies the chooser. Numbered chain positions match the named strip below the scene. Uncertain or missing head rectangles remain represented in that strip and never receive invented coordinates or arrows.

Each accepted pointer adds a directed arrow, colored by the target's new classification: Safe chooses Vulnerable; Vulnerable chooses Safe. The latest link is emphasized and draws over 450 ms on the director clock; earlier links remain subdued. Paused seeks, reduced motion and live current-state hydration show settled links. Only the trusted pointer prefix is retained in presentation snapshots, so backward seeks remove later links and classifications. This is a visualization of accepted choices, not a simulation of candidate selection.

The completed chain remains on the lobby for the vote tally and tie announcement. Vote totals appear only at the canonical aggregate reveal; automatic sole-vulnerable elimination does not invent a vote total. Elimination uses the existing result presentation; the lobby never marks someone eliminated. Individual ballot and deciding-vote speech retains the existing portrait treatment. No new images, model calls, game rules or event types are introduced.

Browser coverage verifies desktop/mobile geometry against the loaded image, alternating Safe/Vulnerable arrows, backward seeking, tally/tie reveals, the transition to the existing elimination presentation, uncertain anchors and failed-image fallback. The existing viewer suite continues to cover games without lobby media.

### Solo character presentation

Introductions, accepted ballot reveals, diaries, farewells and isolated dialogue use saved full-body art with a speech bubble. The image fills the content frame vertically. Wide edges use the assigned House room background; a narrow mask feathers the full-body image into that background. Narrow frames trim the image's sides while preserving its full height. Speech overlays the image below the head region, with its tail pointing upward. A missing or failed full-body image uses a larger circular portrait, centered beside speech on wide frames and above it on narrow frames. Failed portraits use the deterministic persona image. No talking-head clips are generated. Both use measured, director-timed text pages, including outside fullscreen; fullscreen controls reserve bubble space without shrinking the image.

Existing upright single-character references, including `odd-lime-vine`, do not carry saved head rectangles. Their temporary presentation-only fallback reserves the top 22% of the source for the head. This is not localization evidence, must not be used for room scenes, and does not change historical assets or game state. New selections now use [confirmed character head positions](plans/2026-09-22-confirmed-character-head-positions.md). Historical games are not backfilled from current profiles.

Solo shots use the director's base clock: 350 ms image fade-in, 650 ms settling hold, 250 ms speech fade-in, the complete existing reading duration, 250 ms speech fade-out, a 400 ms unobstructed-image hold, then 350 ms image fade-out to black. The next solo shot starts its own entrance. A completed replay without a canonical winner tableau retains its last readable portrait or House segment; live waiting behavior stays unchanged. Bubble pages consume only the reading interval. Cue duration and speech staging come from committed dialogue/ballot metadata, so media loading and publication refreshes cannot restart or resize the active clock. A historical portrait beat later published as a room scene, or a room beat displayed with a fallback portrait, retains its original speech timing.

Room dialogue (including Lobby, Mingle and Finals), anonymous dialogue, and solo speech/ballots share a show/hide interaction. During playback, clicking before speech starts begins its fade-in; clicking readable speech begins its fade-out. Repeated clicks cannot skip a running fade or the clear interval. Pausing freezes automatic playback. A subsequent click runs only the requested fade on the director clock, then holds: show the current line, hide it while retaining the fully visible image, then transition and show the next line on the following click. The final hidden image remains available while paused, including while live dialogue buffers. Seeking cancels a pending click transition and lands on an unobstructed image; speech needs a reveal click when paused. Resume continues normal playback from the current position. Speed scales transitions, and reduced motion preserves clear intervals and reading time without intermediate opacity. No independent bubble timer or gameplay events are introduced. These clear image states prepare the viewer for a future scene-sharing control; this change adds no export or share action.

The visual endpoint supplies `fullBodies` for every game, including games without generated room scenes. It selects immutable prepared cast artifacts (excluding references marked as portrait fallbacks), then game-start profile references. Current agent edits never supply these images. The public artifact handler allows these cast images but still excludes private annotations, unpublished scene candidates and performance instructions. Initial media hydration fills an empty selection once; subsequent refreshes remain pinned until the next beat.

Sealed ballots remain at their canonical reveal position. Each voter says the target's name only; the caption identifies the ballot's purpose/polarity. Private thinking is never presented as an invented spoken justification. Existing roll-call order, forfeits and result authority are unchanged. Totals use compact unboxed layouts. House segments align their logo to the bottom of the upper half and summary to the top of the lower half, with timed pages for overflow. Fullscreen has a 48-pixel corner-icon control with a 32-pixel glyph and accessible entry/exit labels.

Confirmed head geometry is frozen at game start and bound to the selected full-body image. `fullBodyHeads` accompanies `fullBodies`; prepared cast artifacts override both together, dropping unmatched geometry. Solo framing centers an edge-positioned confirmed head within narrow crops. Speech sits below the head, or above a low head when that gives more reading room, with the tail transformed through the same image coordinates. Missing geometry retains the existing single-person fallback. This does not affect room-scene localization, publication timing or director duration.

## Deployment runtime verification

The API gateway and game-worker use the same API image. Sharp is external to the JavaScript bundle; the image includes its locked, platform-specific native dependency closure from the isolated Bun install. Default persona PNGs are packaged locally under `/app/assets/personas`, selected by `INFLUENCE_PERSONA_ASSET_DIR`. Local source execution uses the web public asset directory. No public HTTPS origin or extra storage secret is needed to read default portraits.

All three Dockerfiles include every workspace manifest when installing the frozen lockfile, including the private producer workspace manifest; this does not add its source code to the API/web bundle. The final API build runs `dist/check-visual-runtime.js` to decode all 13 defaults and resize them with Sharp. PR checks, ephemeral builds and staging builds also run `bash scripts/test-api-image.sh <image>` before publication. That check starts both API roles in validation mode against a disposable PostgreSQL container on an internal network, verifies health, and removes its containers/network. It uses fixture credentials only, makes no provider calls and does not activate job claims.

Ephemeral QA still needs the environment's existing database, authentication, object-storage and worker configuration, plus OpenAI credentials and `XAI_API_KEY` for the xAI availability fallback. The asset-directory setting is supplied by the image, not Doppler. Apply the branch's migrations and restart both API roles using the same candidate image. Container smoke checks are provider-free deployment evidence; they do not prove live generation or fallback credentials.

Fullscreen browser coverage separates native entry/exit from responsive rotation. Chromium forbids resizing a native fullscreen window through its automation protocol; rotation/layout cases use the viewport fullscreen fallback. Both paths retain the same player and paused speech.

### Empower ties and deciding votes

All roll calls precede the complete format aggregate and resolution. During each
solo vote reveal, a compact lower ledger groups only the revealed receipts by
recipient, with headshots, voter names and running totals. Save-or-Exit shows
saves, exits and their current net without forecasting final eligibility. The
current receipt enters when its speech becomes fully visible. Short embedded
portrait stages put the speech beside the headshot to retain a complete text line
above the ledger rather than paginating names into letters. After speech fades,
the saved full-body image shrinks and crossfades into its headshot at the voter
entry in that recipient's row. Portrait-only games use the same collection.
The lower ledger fits all revealed receipts within its reserved stage space
instead of scrolling. Long names retain their full accessible labels and hover
titles. Collection destinations are remeasured when the ledger fits or moves so the
moving portrait lands on the displayed headshot.
Collection follows the director's clock, including pause, speed and manual
speech exits; reduced motion settles the headshot directly. Seeking reconstructs
the revealed prefix without retaining future rows. Prev/Next treats each roll
call as one scene; dialogue steps and scrubbing retain every individual ballot.

An accepted `vote.empower_tally_resolved` with `tie_pending` reveals the original named votes, then one compact tie beat with the original totals and tied nominees. It never names the placeholder as Empowered. The accepted `vote.empowered_set` reveals only the non-nominees' revotes, followed by the final revote totals and winner. A remaining tie labels the accepted wheel decision; a manual resolution labels its original totals explicitly. Original ballots are not replayed before the final result. Tally beats show compact totals and the completed voter-to-recipient ledger. Revotes use their own running ledger without combining original receipts into the revote totals.

A format elimination tiebreak has two beats before elimination: a compact explanation naming the tied nominees and empowered decision-maker, then the decision-maker's saved full-body shot with a speech bubble saying the eliminated player's name. The caption reads “Deciding vote · Vote to eliminate”. Missing full-body art retains the static portrait treatment. The chosen target comes from the validated canonical resolution, never from thinking or transcript prose. Solo timing, click-to-reveal, pause, speed and seeking use the existing director.

Both tie and final beats have stable keys at their committed event sequences. A pending tie stays in the same position when a live revote result arrives or a connection reloads; no new transition or repeated original vote is inserted. Provider-free browser fixtures cover the original-vote/tie/revote/result sequence and the full-body deciding-vote/elimination sequence.

Jury winner ballots are presented only from `jury.winner_determined`, in roster order before the winner and saved House summary. Transcript entries carrying `acceptedBallot.purpose = winner` stay in the transcript archive but do not produce additional story beats. This rule also applies before winner-event hydration, so live append/reconnect cannot replay votes first as transcript speech and then as canonical ballots. Ordinary jury dialogue is unaffected; the viewer never deduplicates by matching prose.

New custom games and daily season matches default to GPT-6 Luna with Grok 4.6
as the only fallback (24 fallback calls per game, adaptive reasoning). Both
models support image context. GLM 5.2 remains an explicit model choice but is
not part of the default route. Custom-game setup adds Grok when provider inventory
reports it configured and available. Existing sealed game manifests are unchanged.

## Room edges and panel transitions

Content and fullscreen room stages fill their available width. Decorative left/right layers use the immediately adjacent accepted group panels with an 8 px blur. At the end of a panel strip, or for an image without group shots, they crop the corresponding edge of the active image with a stronger 24 px blur, keeping repeated characters subdued. The character-free studio edges around full-body presentations use a lighter 6 px blur. Broken decorative neighbors use the active image with the repeated-edge treatment, then the bundled studio backdrop. Decorative layers contain no identity anchors or accessible duplicate cast. Sharp scene pixels and bubble coordinates keep their existing framing.

`VisualSceneView` defaults to `panelTreatment="separate"`: full-width panel travel over 450 ms, narrow side feather, and aligned neighboring edges with 2% enlargement. Distinct room views are not compressed into an overlapping panorama. The optional `focal` treatment remains an explicit presentation preset; it is no longer the default for room views. Both presets live in `PANEL_TREATMENTS` in `visual-scene-layout.ts`. Neither changes speech coordinates, image loading, reading time or reduced-motion behavior.

The current sharp image remains mounted until its replacement loads. Adjacent panels move together in the saved group order, with overlapping entrances/exits. The outgoing image and its neighboring backdrop fade fully to zero while its image blurs up to 14 px; the incoming image sharpens from 8 px as it fades in. The vignette follows the same progress. Camera framing, masks, image blur, backdrop placement and both opacities use the director's clock, so pausing freezes them and playback speed scales them together. Loading an image late starts this transition at its actual ready time rather than skipping to the end of a cue's camera interval. Unrelated room images and establishing shots dissolve in place. Seeking, resizing and genuine reduced-motion preferences switch loaded images directly to their settled framing. New speech waits for the incoming image and transition, so it cannot be attached to outgoing pixels. A failed room image leaves a named headshot bubble over the backdrop.

## Portrait Mingle rooms

This is a room presentation in the shared visual player, not a game format or a restored legacy viewer. Missing room imagery or any room participant without a frozen full-body reference selects this variation. Introductions, ballots, format decisions, House narration and the final tableau keep their existing presentations and authority.

The saved speaker and exact private audience supply the participants. Saved seat IDs resolve directly; historical name fields resolve only against unique exact frozen roster names. Missing audiences show only the known speaker instead of guessing who shared the room. An ambiguous name stays readable without attaching it to a seat. No room membership, ballot, elimination or outcome is inferred from speech.

Portraits sit on a semicircle projected through CSS perspective. Speaker changes rotate the circular cast order toward the camera, bringing the speaker to the front center while projecting the other seats across the visible semicircle. The named bubble points toward that headshot; short landscape frames put speech beside the cast. Seat identities stay stable within the room. Reduced motion snaps to the focused speaker. Measured pages, manual show/hide, pause, speed, seek, fullscreen and canonical format overlays stay on the shared director. Mingle keeps room speech timing even without generated assets.

The historical, no-longer-selected character-free studio asset is `/visual/solo-studio-backdrop.webp`. Its prompt and generation provenance are in [the fallback review](visual-fallback-review.md). No replay operation calls an image provider.

Solo character shots keep this backdrop fixed to the stage edges, outside the thinking camera transform. Only the character moves during the close-up, so vertical camera shifts cannot expose a black band above the backdrop at wide or short aspect ratios.


## Werewolf production workspace

Completed Werewolf games use the shared media jobs, references, review, immutable versions and publication controls through `/admin/werewolf/[id]/production`. `werewolf-production.ts` derives room membership from Werewolf events; it never constructs an Influence GameState. The lobby contains the living cast; `mingle-1` is the private pack room. Scene boundaries are Werewolf event-prefix positions, and unchanged room rosters reuse images.

References use the game's captured content revision bytes. Missing full-body captures fall back to captured portraits; missing custom captures remain an explicit error. The authenticated framing preview reuses the lobby renderer, preserves any number of good source panels, and shows an individual on a neutral background for uncovered characters. It does not require stitched images. Visual publication always targets `public` for replay and Studio (`audience = "private"` is retired; any historical `"private"` rows remain unpublished), while Werewolf images remain excluded from Influence visual DTOs/artifact endpoints and Mystery playback hides pack and hunt scenes at read time. Existing Influence production retains its public publication behavior.

See [Werewolf operations](werewolf.md#admin-and-production-workspace) for the current role/action matrix. No new visual model, database migration or gameplay hook is required. Deterministic fixture renderers prove job/review/publication and framing integration; they do not evaluate live image quality.


### Multi-panel harmonization and Werewolf camera continuity (2026-10-02)

New multi-panel scenes and Producer **Regenerate scene** jobs generate and verify each panel, then attempt one durable harmonization stage. The composite is verified against the entire frozen cast using the strict head-count/numbered-identity contract, even when the game permits missing people in individual panels. A verified composite becomes the playable scene; original verified panels remain in the version for inspection and correction. Identity rejection retains the original group presentation and records the reason. Provider/transport failures and uncertain charges still use the existing job recovery/reconciliation flow; they are not silently treated as identity rejection. Failed individual panels do not trigger harmonization of an incomplete set.

The legacy Producer **Versions and review** comparison now displays every source panel and the harmonized scene when available, with clean/numbered views and enlargement. There is no new harmonization-only action in this pass: use **Regenerate scene**, review the candidate, then **Publish for viewers**. This incurs normal panel generation plus harmonization and verification costs. Existing published versions are not automatically regenerated or replaced.

Werewolf keeps the shared `VisualSceneView` mounted across consecutive speakers in the same scene/version. Readiness and timeout state are scoped to the current cue and selected image, so stale loads cannot release another cue. Natural playback retains pan/slide/dissolve camera state. Explicit navigation has its own revision and snaps to the requested view; paused manual advancement also settles immediately without requiring the clock to play. Reduced motion continues to settle directly.


### Individual Werewolf introductions and stable thinking framing (2026-10-02)

Werewolf introductions use the shared individual reveal with frozen full-body art or portrait. They do not schedule or bind generated lobby scenes, including in older games with a published introduction lobby. The first daytime thread prepares a lobby for the actual living cast after night resolution. A protected target or a night without an agreed attack can leave the full starting roster; membership comes from canonical living IDs. Influence retains its individual introductions and full-roster round-one lobby.

Individual presentations keep the contained portrait and speech bubble together as a centered group, including on ultrawide screens. Werewolf omniscient speech uses a separate, untruncated role label beside the speaker name, with the action caption on the next line; Mystery omits the role. Bubble pagination reserves space for both header lines.

When Show thinking is enabled, every captured thought is a separate shot before speech. The shared clock pushes into the speaker's head, dims the surroundings with a soft circular vignette, fades in the thought, then fades it out and returns to the normal speaking view. Thought and speech bubbles never overlap; there is no order preference. Full-body art and verified scene heads use a larger push; portrait fallbacks use a smaller one. Visual scenes retain their selected speaker frame, and unavailable head geometry uses the named speaker's portrait. Responsive framing places face and thought side by side in landscape, stacked in portrait. A speaker on the right of a visual scene stays on the right, with the thought on the left; left-side speakers use the opposite arrangement. Reduced motion cuts to a still close-up with the same face isolation instead of animating the camera. Pause, speed, manual advance and arbitrary-frame exports sample the same timing; no CSS animation clock owns these effects.

### Device playback preferences (2026-10-02)

Werewolf opens playing from the first playable contribution, including when a live game is still waiting for its first line. Both House game viewers load the device's saved Show thinking and thinking order before mounting playback. The versioned localStorage key is `house:watch:viewer:v1`; Mystery hides thinking without overwriting it. Explicit production embeds can pass `preferenceScope="production"` to use a separate `house:watch:production:v1` choice. Storage failure leaves session controls usable; cleared or invalid preferences use thinking off / thinking first. This preference is browser-local, not an account setting.


### Safety Bounce chain staging

Safety Bounce uses the existing council background and resolved cast art, independently of generated lobby scenes. The starter stands apart from the crowd. Consecutive picks retain the same mounted stage and backdrop so handoffs do not reload or flash the scene. The full-body chain bypasses legacy picker entrance effects; its accepted-target marker must never trigger a fade or scale of the whole stage. Saved thinking (when enabled), public speech, structured pick, and handoff share the player clock. The picked contestant moves into the chooser position; the prior chooser moves to their existing Safe/Vulnerable pool and becomes a headshot. The terminal target joins their pool without a fabricated turn. Both pools remain visible through voting.

Use transparent full-body art, ordinary full-body art in the same placement, then an avatar. Image overlap is intentional and has no collision rule. Missing art never removes a contestant. Pause, seeking and reduced motion derive from canonical before/after boards. Old games use this scene with absent speech/thinking omitted. Production source snapshots v4 attach speeches to decision moments; frozen v3 snapshots retain their existing source identities.

Two Names decision beats reuse the portrait/full-body speaking scene for saved thinking and public speech before initial nominees, override use/decline, or replacement are revealed. Pause, seek, reduced motion, live current-state entry, and the sidebar share the cue's pre/post snapshots. Snapshot v5 attaches these deliveries in Studio/export; frozen v3/v4 snapshots retain their separate speech identities. Missing historical dialogue never blocks the existing silent decision scene.

Two Names role introductions and nominee/replacement reveals use the visual API's frozen full-body selection (transparent cutout first, original full body when unavailable) over the council room. Missing or failed images retain the historical portrait presentation. Live playback, speech-to-reveal handoffs, and export receive the same cast artwork; role badges remain compact headshots.

Two Names aggregate and elimination reveals share the council environment and full-body nominee staging, with portrait fallback for historical games without body artwork. Totals come from the published aggregate; elimination labels appear only at the canonical elimination cue. Farewell uses the council environment. Empowered tiebreak thinking and Safety Bounce export thinking also use council. Diaries use the fifth Mingle room; retrospectives and individual conversation fallbacks use the lobby. Missing decorative images also use the lobby. The old gray studio asset is no longer selected by playback or exports.


### Presentation coverage and historical continuity

**THOU SHALT NOT BREAK AN OLD GAME.** New Influence games freeze root schema v3; existing absent/v1/v2 roots retain their existing validation and rendering behavior. No historical records are upgraded. Schema v3 preserves v2 gameplay and decision contract v3 while rejecting invalid format presentation and visible events that fail to produce their declared cues. A playback error stops the viewer, never the running game.

Canonical event ownership is exhaustive over the engine event union. Viewer events must declare required format cues or an explicit reason for no standalone shot (for example, sealed receipts or ownership by endgame). New events cannot be silently ignored. Visual beat dispatch and format rendering are exhaustive TypeScript branches. Format fixture tests cover every cue kind and every valid prefix under absent/v1/v2/v3 roots, including Empower ties/revotes. Missing required cues are tested as failures only for v3. Existing endgame, classic, live/reconnect, and export tests remain mandatory; declarations alone are not rendering proof.

When adding a format, phase, event, or cue, extend executable fixtures and verify its actual rendering, timing, and history. Do not bypass coverage by assigning an inaccurate no-shot reason. New portrait purposes must explicitly select a room; broken or absent artwork retains portrait fallback, never a missing-renderer error.

All thinking cameras transform the complete scene frame: room background, cast, labels, and any board panels move together. Thought bubbles and playback controls stay in screen space. Solo, portrait-room, generated-scene, and Safety Bounce presentations use this same behavior. Safety Bounce keeps actors at their chain-board positions during thinking. The shared thinking camera targets measured, untransformed image pixels and saved head rectangles, then returns to the exact board position. Thinking uses the shared adaptive typography and dotted thought bubble; public speech uses the same SpeechBubble component as solo presentation. Saved head rectangles are supplied for chain actors and empowered tiebreaks. Two Names decision thinking continues to use the same shared treatment.

Safety Bounce public speech sits directly below the actor’s head over their body on desktop, leaving the crowd visible; on mobile it sits immediately above the actor’s head. Both placements retain the shared bubble sizing and pagination. The council backdrop fills the entire player, including the reserved controls area; the board and dialogue layout are inset above the controls, while zoomed thinking art and its vignette extend to the full player edge.

Bundled `/avatars/` character images resolve on the web origin, including deployments with a separate API origin. API-hosted cutouts and visual artifacts continue to resolve on the API origin. Frozen roster artwork paths are unchanged.

Influence Next/Previous scene buttons and previous-contribution navigation preserve the existing play/pause state. Navigation does not implicitly pause playback.

Empower voting, ties/revotes, the empowered reveal, and format selection share the round’s “Terms and Conditions” music section without restarting at those boundaries. Elimination ballots retain “Names on the Table.”

Music always runs at 1×, including Influence and Werewolf opening tracks. Changing playback speed or pausing/resuming does not seek music to the accelerated visual clock; explicit navigation still aligns it. Influence’s first 20 seconds (entrance and title) retain real-time pacing at every speed; cast cards afterward use the selected speed.

## Text-only contestant models

Visual Mode does not restrict contestant admission or remove recovery models. Text-only models receive canonical room participants, observable cues, and performance instructions; image-capable models also receive the scene image. Adaptation happens per provider attempt without rewriting sealed assignments or frozen context authority. Private provider evidence records the actual request. Required image inputs outside this optional scene contract still fail validation when unsupported.

## Image provider policy

Default image generation uses Google Gemini Nano Banana 3 (`google:gemini-nano-banana-3`) over Google Interactions `v1beta` (`Api-Revision: 2026-05-20`, `image/png`, 2K) with native RGBA alpha support for character references and Werewolf wolf-form variants. Cross-provider fallback defaults to OpenAI GPT Image 2.6 (`openai:gpt-image-2.6`, mapping `create` to `gpt-image-2.6-flare` and `edit` to `gpt-image-2.6-sunburst` at medium quality); when OpenAI 2.6 is selected as primary, fallback defaults to `google:gemini-nano-banana-3`. Legacy Google models (`google:gemini-nano-banana-2.1`, `google:gemini-3-pro-image`) remain selectable on `v1/interactions` and route transparent character requests through the neutral `#808080` cyclorama + BiRefNet cutout pipeline.

All Visual Mode image calls still declare an explicit semantic operation (`create` vs `edit`) and background (`opaque` vs `transparent`). Native-alpha models (`gemini-nano-banana-3`, `gpt-image-2.6`) preserve transparency prompts, validate real alpha on source pixels before resize/padding, and short-circuit BiRefNet cutouts (`hasCharacterTransparency`). An opaque response from a native-alpha model for a transparent request is a failed alpha contract, not successful transparency. Scene head/identity localization remains on OpenAI `gpt-6.2-sol`.

Historical accepted rooms, bodies, variants, frozen game assets, and pre-NB3 OpenAI render-journal operations are reused without regeneration or hash mismatch. Legacy Katana square PFP generation (`avatar-generation.ts` and `/api/agent-profiles/.../avatar/generate*`) has been retired while preserving historical `avatar_generation_requests` accounting/audit tables and Katana LLM/video credentials. See [deployment and qualification](deployment/agent-workspace.md).
