# Influence Open Conversations & Replay Boundaries

Detailed rules for Lobby, Mingle, Alliance Huddles, and playback framing in Influence.

## Conversation Budgets & Pacing

- Lobby (including Reckoning/Tribunal), ordinary Mingle, and selected alliance huddles use bounded sequential speech/pass decisions.
- **Per-speech limit:** 320 UTF-8 bytes default.
- **Uncapped sublinear budgets:**
  - Lobby / huddles: `round((180·N + 340·√N) / 10) * 10` bytes.
  - Mingle rooms: `280 + 190·N` bytes per room.
- **Roster-adaptive Mingle rounds:** three conversation rounds with two simultaneous movement boundaries when 7+ players remain, tapering to two conversation rounds at 5–6 players.
- Movement intents latch across turns within a beat unless explicitly changed.

## Durability & Execution

- Give every contribution its own durable provider slot and commit before preparing the next context. Event sequence alone cannot identify successive conversation calls.
- Preserve feedback-informed length retries, accepted thinking, available native reasoning, and every sanitized provider attempt.

## Privacy, Passes & Huddles

- Passes are always skipped in playback, including when **Show thinking** is enabled; their thinking stays saved for debugging.
- Private offers, passes, queue state, foreign budgets, and gaps in reference numbering never enter another contestant's prompt.
- Huddles are private House-selected conversations, without new tactical fact atoms or House-generated outcomes. Frozen session participants retain attended dialogue after membership changes; outsiders learn no session existence or scheduling details. A spoken disclosure is a claim, not permission to read the session.
- Spectator huddles show accepted speech and its saved thinking when **Show thinking** is enabled, chronologically after Mingle with an exact-cast room scene or portraits. Passes remain skipped. Spectator visibility never widens contestant/API-owner recall. Historical completed outcomes remain readable.

## Playback & Staging

- Non-visual Lobby playback uses the same circular portrait room as Mingle, with the living cast at that replay point. Historical classic games without frames use the existing elimination display rules on the transcript prefix, never the final roster status.
- Studio thinking shots retain the room label. Introductions retain individual portrait staging.
- Influence playback returns to the canonical winner and standings after `retrospective.completed`. Keep that completion boundary in presentation-only replay frames; unfinished retrospectives must not trigger the closing results screen.
