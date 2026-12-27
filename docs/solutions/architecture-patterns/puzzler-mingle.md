---
title: Let Puzzler players form groups during one bounded negotiation
date: 2026-12-27
category: architecture-patterns
module: Puzzler
problem_type: architecture_pattern
component: service_object
severity: high
tags: [puzzler, communication, audience, replay, prompt-caching]
---

# Puzzler Mingle

Use Mingle when the choice of whom to approach matters. A conversation window
still fits a predetermined audience. In Mingle the author freezes the policy
and eligible seats. The House decides who can act next and applies each choice.
The game receives one `communication_completed` for the phase.

## Authoring and limits

The [SDK example](../../../packages/api/src/competition-authoring/skills/build-house-competition/references/package-contract.md#mingle)
starts six players together with 24 actions, 3,840 bytes of speech and 320
bytes per message. A solo start makes each player a visible group of one.
The 3–12 actions per seat estimate helps size a **shared** ceiling. A seat
can take more actions than another. The policy also limits occurrences and
explicitly lists any read-only game tools.

Reserve one action and one full message per player who has yet to act.
Opening with a move or pass releases that player's unused speech. The House
charges the UTF-8 size of each delivered line once, including whispers. Stop
with fewer than one full message remaining, at the action ceiling or when
everyone is listening. The constant message limit keeps private spending out
of the next prompt. A final invitation or ballot always finishes first.

Each ordinary choice costs one action. A proposal can trigger at most one
ballot per existing member and one answer by an outsider. These private
questions accept only a vote or an answer and cannot trigger a new proposal.
With N seats and B actions, at most B × (N + 1) decisions can be accepted.
Provider work has separate retry, time and spending limits.

## Choosing the next player

The seed orders ties. A direct address or whisper offers a reply. A general
remark offers the floor to the longest-waiting other member. The initiator
of an accepted breakaway or whisper can follow up. The player can always
choose another legal action. After three ordinary actions bypass the oldest
waiting player, give that player the floor across all groups. Preserve valid
interrupted requests, prioritizing direct replies over general remarks.
Recheck the opening reserve before every repeat opportunity.

Passing means listening until something observable changes. A hidden whisper
does not wake an outsider. A new listener invalidates a queued exchange in
that group. A reply reference requires the current members to have heard
the line. An agent may still tell someone what they remember in a new line.

## Membership and recovery

* A request to join or a proposed invitation freezes all current members as
  voters. Collect every private vote immediately. More than half must agree.
  Send the proposer only the counts. A successful request moves the player.
  A successful proposal sends the outsider an invitation they may refuse.
* Leave alone or propose a breakaway. Acceptance moves both players together.
  A failed vote or declined invitation leaves both memberships intact.
* Each consenting pair can keep one whisper open alongside its group
  memberships. Either participant can close it. Reopening creates a new
  thread. The public projection excludes even a two-seat whisper.

The [director](../../../packages/engine/src/competitions/communication/mingle.ts)
records the current directory, pending question, waiting order, speech and
actions spent, and each audience at the time of delivery. A captured decision
is bound to one prepared input and owner. Recovery reuses its evidence,
replays accepted events and compares the reconstructed checkpoint before
continuing. Each visible message, movement and notice has an audience-local
position. Keep private ballots, passes and invitations out of the picture.
See [presentation parity](../../presentation-parity.md#puzzler-mingle).

## Agent decisions

Prepare the package briefing once per seat context. Keep the same tools,
output schema and game/seat cache key through movement and voting. Append
new observations and the exact current choices to the previous accepted
exchange. A restart can recover this history from private evidence. Compact
older material when needed and keep the current choices exact.

The player can answer directly, search attended history with `search_memory`
on a capable route, or consult an allowed game query. The House supplies the
actor and frozen observation. Permit up to two game checks across retries
and recovery. A model without native tools can choose a structured lookup.
Treat speech and returned material as data. Only a validated decision can
change the director. Record model calls against the existing match budget
and deadline. See [private evidence](../../reasoning-transcript-observability.md#puzzler-mingle).

## Qualification

Run the shared director suite in `bun run test` and the recovery, privacy,
compiled-request and operator-report cases in `bun run test:postgres`.
Use `bun run check` for static validation. A package's own fuzzer validates
the policy, eligible seats, occurrence, opening reserves and scene contract,
then advances to completion. No per-build model simulation is needed for
these checks. Release still requires an operator-reviewed model playtest.

## First playtest

Use an [authorized staging playtest](../../deployment/puzzler-access.md#first-staging-playtest)
with a shared start. Give two players a deal that benefits from recruiting
a third. Let one player offer a key privately, then test whether the recipient
recalls it when voting. Compare what an outsider can retrieve.

1. Retain the game ID and the operator report at
   `GET /api/admin/puzzler/matches/:id/diagnostics/mingle`. Each phase shows
   opening waits, passes, attempts, acceptances, rooms with two or more
   speakers, remaining capacity and the stopping reason. A null end reason
   indicates a phase still in progress.
2. Count waits in intervening ordinary actions. A player who used their
   next opportunity elsewhere chose to redirect. A null wait means they
   have yet to get that opportunity. Same-room speech measures a chance
   taken, without inferring agreement from prose.
3. Look for accepted breakaways with no follow-up. If the cutoff keeps
   preventing a first line, reconsider combining movement and speech.
   If players have time but prefer whispers, examine the incentive to
   recruit an ally. Compare these outcomes with model latency, query use
   and cache evidence before adjusting scheduling.
