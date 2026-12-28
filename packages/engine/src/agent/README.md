# Influence agent

Start at [`InfluenceAgent`](../agent.ts) for the public [`IAgent` contract](../game-runner.types.ts).
Each phase method selects one decision function and gives it a fresh [`DecisionTurn`](turn.ts).
The runner owns eligibility, canonical game events and the point at which a decision commits.

## Where to change a turn

| Concern | Owner |
| --- | --- |
| Lobby, huddles and Mingle | [Conversation](decisions/conversation.ts), [intent and rumors](decisions/mingle.ts), [whispers and rooms](decisions/messages.ts), [alliances](decisions/alliances.ts) |
| Classic Influence | [Empower and candidate selection](decisions/vote.ts), [power and council](decisions/power.ts) |
| Format Influence | [Choice and sealed ballots](decisions/formats.ts), [Two Names](decisions/two-names.ts), [Safety Bounce and tiebreaks](decisions/format-targets.ts), [rule sheets and eligible names](decisions/format-rules.ts) |
| Interviews, exits and finals | [Diary and farewell](decisions/diary-exit.ts), [endgame and jury](decisions/endgame.ts), [retrospective invocation](../retrospective-invocation.ts) |
| Prompt changes | [Stable identity prefix](prompts/identity.ts), [current context and recall](prompts/user.ts), [visual and short-dialogue guidance](prompts/messages.ts) |
| Provider response | [Exact decision artifact](semantics/decision.ts), [speech artifact](semantics/response.ts), [player references](semantics/players.ts), [field checks](semantics/fields.ts) |
| Durable execution | [Provider ordering, retry and recovery](provider.ts), [private evidence and token accounting](private-trace.ts) |

## Add a decision

1. Follow [the vote example](decisions/vote.ts) from the facade to the phase function.
   Use `turn.userPrompt()` for actor-visible context and append only phase-specific instructions.
   For another sealed single-target ballot, use the [shared format runner](../formats/agent-surface.ts).
2. Add the stable trace action and its [policy](policy.ts). Each tool action needs a reasoning effort,
   seat-tool round limit and cognition choice. Enable room images and short dialogue only where applicable.
   The action ID identifies the same decision in the decoder, provider journal and private evidence.
3. Define the strict object in [schemas](schemas/). Derive any legal choices from the same invocation
   inputs used by the decoder. [Strategy fields](schemas/strategy.ts) and [versioned decision speech](../influence-decision-speech.ts)
   are applied centrally. Send typed choices through `turn.decide` and structured dialogue through `turn.speak`.
4. Validate semantics inside the provider attempt. If provider and journal shapes differ, use
   [`mappedAgentToolSemanticDecoder`](semantics/decoder.ts). Supply the live decoder, the exact
   accepted-value schema and the projection back to provider vocabulary. Recovery checks the schema
   and repeats the live decoder to verify a lossless round trip. See [Save-or-Exit](semantics/formats.ts)
   and [Two Names](semantics/two-names.ts). Never derive a target from dialogue. Leave exhausted
   attempts to the applicable phase rules.
5. Exercise malformed and extra fields, illegal choices, successful decoding, exhausted attempts and
   replay of the accepted value without another provider call. Update the runner and its contract when
   the decision is new.

## State and configuration

Create one agent per seat and game. Call `onGameStart` to snapshot the full cast before restoring
the matching [continuity capsule](continuity.ts). The seat exposes copies of accepted beliefs, tactical
notes and passive recall state. Each turn owns its compaction spans and binds the returned candidate
to its round, phase and action. Only the runner calls `commitCognitionCandidate` after acceptance.
For a copied candidate, pass its original context explicitly.

Pass [`InfluenceAgentOptions`](options.ts) directly after the optional backstory in
`new InfluenceAgent(id, name, personality, provider, model, backstory, options)`.
This one configuration object carries the frozen model manifest, speech contract, persona,
strategy and memory. The manifest determines provider order. Ordinary calls default to two structured
attempts, action-specific reasoning and temperature `0.7` where supported. Use `structuredCallMaxAttempts`
for a run-specific attempt limit, `seatToolsEnabled` for tool availability, and `externalMemorySearch`
for the actor-scoped memory backend. Keep provider hooks and private traces out of public game events.
Text-only models receive room text and observable cues without the image.

## Verify locally

From `packages/engine`, run the focused provider-free checks with Bun.

```sh
bun run check
bun test --config=../../bunfig.toml --max-concurrency 1 \
  ./src/__tests__/{agent-turn,agent-structured-output,context-recall-wiring,diary-room-strategy,goodbye-message,format-kernel-integration,durable-game-runner,prompt-thread-worker}.test.ts
```

The prompt-thread handshake and R32 evaluation [discover agent sources](../scripts/engine-sources.ts)
recursively. New production TypeScript modules are included automatically. Refresh evaluation evidence
when those sources change. See [context adaptation](../../../../docs/context-adaptation.md) and
[reasoning observability](../../../../docs/reasoning-transcript-observability.md) for the cross-cutting contracts.
