# Watch-player frame timeline

Changes to timing, seeks, transitions or held frames must satisfy the
[viewer–Studio–export parity checklist](presentation-parity.md), including isolated
cuts and fresh random-access/encoded proof. Sharing `compileTiming` alone does not
prove that every renderer samples the same clock and context.

Influence and Werewolf use a 30 fps presentation-time scrubber. The range value is a zero-based frame, not an event number or cue ordinal. Keyboard arrows on the focused range move one frame. Selecting a position seeks within speech, thinking, openings, transformations and ballot/tally holds. Previous/Next still navigate meaningful scene/cue boundaries. Shared links still identify canonical source positions, not elapsed time.

`watch-timeline.ts` uses the same `compileTiming` function as Studio/export. Absolute boundaries are rounded once, preventing drift from rounding each cue separately. The shared presentation director remains the playback clock; frame sampling does not create a second scheduler. Playback speed changes wall-clock pace, not frame coordinates. A seek preserves play/pause intent. Dragging previews the thumb locally and commits the selected frame on release, avoiding a network request for every pointer movement.

Werewolf watch responses include compact per-step keys and base durations for the full audience-visible history. They cover every ballot and tally, permitted night action and verified wolf transformation. The browser retains bounded scene windows and loads the window containing the selected frame. Duration calculations share the engine's shot timing constants with the renderer. Mystery receives neither private action steps nor private thinking metadata. Openings and the completed retrospective's result reprise are included in the browser timeline.

Live history extends the available range without moving a paused source position. Missing future history has no estimated duration. Go live explicitly selects the latest available moment and follows playback. A stale window request cannot replace a newer seek.

Optional thinking retains the existing on-demand authorized fetch. Its duration enters the timeline when loaded and is cached for that mounted game/audience session; the displayed total can therefore grow as previously unseen thinking is fetched. Switching the thinking preference rebuilds the timeline around the active source position. A late thought does not reset a selected speech offset. This is not an eager full-game thinking download or a fixed-duration movie.

Click, tap, Enter, and ArrowRight advance one measured page at a time through multipage thoughts and speech before proceeding to the existing exit and next-cue behavior. The renderer supplies its word-weighted page boundaries to the director; the director seeks its shared clock, so pause, recorded audio offsets, direct seeking and automatic pagination remain aligned. Werewolf audience switches retain the corresponding source position and playback intent while discarding the previous audience's cached windows.

The Werewolf eye icon opens the mode menu from the existing transport row. On the narrowest players, Theater moves to the existing settings menu so the controls do not add a player row.

Ambient music keeps its existing seek policy. This change does not add recorded speech or claim that ambient music is synchronized to Studio's rendered audio track. Opening media continues to use the opening clock. The watch renderer also retains its immediate-cut camera policy for explicit seeks; this change shares timeline precision, not Studio's entire rendering pipeline.

## Player sampling and Safari

The stage and transport sample the director independently at up to 30 fps. Sampling stops while paused or waiting for readiness; director notifications wake it and are coalesced until the current mutation is complete. The full viewer, cast, and inspector do not subscribe to frame ticks. Audio readiness changes notify subscribers so buffering recovery restarts the samplers.

Recorded timing is compiled once per cue/text/recording combination. Known durations survive Werewolf window eviction as compact timing inputs, without retaining game snapshots. Transport-only changes do not rebuild the timeline. Voice clips are indexed by canonical coordinates and still pass the exact identity matcher; this does not widen audience visibility or transcript matching.

Pointer dragging is explicit because WebKit track clicks do not consistently initiate native range dragging. Keyboard range input remains native. The selected destination and preview release commit together to avoid flashing a stale sampled frame after a seek.

See [Safari player validation](testing/player-safari.md) for WebKit automation, real-device profiling, audio gestures and fullscreen limitations.

Validation covers absolute frame rounding, unequal cue durations, thinking insertion, cached thinking, paused append, distant-window seek offsets, and complete timing-index parity with the Werewolf renderer for both audiences. Browser tests exercise ballot/tally and night-action seeks plus live-window races and opening navigation.

## Local validation — 2026-10-18

- `bun run check`: typecheck and lint passed.
- `bun run test:postgres`: 2,070 passed; final focused watch/admin/Studio source checks: 18 passed.
- Final `bun run test` after rebasing onto `origin/main`, outside the network sandbox: 2,644 passed, 5 skipped, zero failures. The unrelated privacy-date failure belonged to the removed PostHog branch commits.
- Six deterministic browser cases passed: Werewolf live-window races, openings, ballots/tally, private night-action steps; Influence individual frames/native drag and thinking seeks. Focused director, timing-index parity, cache and readiness tests also passed after the final changes.

Final typecheck, lint and provider-free tests passed on the rebased branch. PostgreSQL and browser results above were obtained before removing two unrelated inherited PostHog commits; the scrubber implementation rebased without conflicts. No staging or production deployment was performed.

## Player display and sound controls

Influence and Werewolf share icon-only theater and fullscreen controls. Theater expands the existing player to the browser viewport, leaving browser chrome visible; fullscreen requests browser fullscreen. Neither remounts playback. Escape exits the expanded view (or closes open settings first), restores scrolling, and returns focus to its control.

The transport speaker icon is a master mute for both voice and music, including opening and closing music. Player settings contain separate Voice and Music enable switches and volume sliders. Master mute preserves those channel selections and levels; unmuting restores them. Muting does not pause or seek the game.

New player sessions start master-muted, with voice enabled. New browsers also default to music enabled at 50% on the audio-taper slider (about 3.1% linear gain). The music slider maps its travel exponentially across a roughly 60 dB range, with exact silence at zero, giving low levels more room and reserving high gains for the right edge. Stored and shared music gains retain their actual loudness; the slider displays their corresponding position on the curve.

## Watch resume, card progress, view counts, and moment reactions

Influence and Werewolf viewers persist canonical cue coordinates (`cueKey`, `elapsedMs`, plus Influence `canonicalSequence` or Werewolf `cursor` and `audience`) with strict priority: **explicit shared/deep link > tab `sessionStorage` > episode singleton (`localStorage` merged with server DynamoDB by `updatedAtMs`)**.

- **Reload & cross-tab safety:** `sessionStorage` survives reloads and browser tab discards scoped to that tab, while `localStorage` (namespaced by viewer scope, LRU-capped at 200) and DynamoDB (`HouseWatchState-{env}`, authenticated statelessly via JWT with zero Aurora wake) act as the episode singleton. Idle/background tabs never flush stale state on hide/unload, and open tabs never auto-seek each other.
- **Dead zones & live games:** Replays skip saving within the first 5 seconds of cue 0 unless seeked, and reset to 0:00 (marked `completed: true`) after reaching 95% of replays at least 20 seconds long or reaching the natural end/tail of any replay (including shorter replays under 20 seconds). Same-tab reloads while live always restore the tab's spot; fresh visits rejoin the live edge if previously `followingLive`, or resume spoiler-safe if previously paused/rewound behind live. When Werewolf audience changes, saved positions translate via `watch-position` with graceful fallback. Embeds and Production Studio (`preferenceScope="production"`) are excluded.
- **Card progress bars:** `/games` SSR stays global and edge-cacheable; `WatchProgressProvider` hydrates zero-CLS bottom progress bars from `localStorage` immediately and issues bounded DynamoDB batch lookups of up to 100 distinct mounted game IDs per request when signed in.
- **Active views & moment reactions:** Crossing 15 seconds of real active playback (or 50% with a 3-second floor for short episodes) fires one daily-deduped `/api/watch/view` ping (excluding bots, crawlers, staff, and Studio; currently surfaced internally on Admin Games and Admin Werewolf with a "Most watched" sort). Scrubber-row stateless 👍/👎 buttons animate a floating wiggle particle with no toggle state or visible toast, batch bursts up to 10 taps per cue per session with boundary-lag metadata (`elapsedMs`, `cueDurationMs`, `previousCueKey`, `activePart`), write first-party to DynamoDB, and mirror `watch_moment_reacted` to PostHog. Dirty views and reactions flush lazily to PostgreSQL (`game_watch_stats`, `watch_moment_reactions`) on natural DB wakes, admin reads, and a daily 09:05 UTC zero-DB-when-clean EventBridge sweep.
