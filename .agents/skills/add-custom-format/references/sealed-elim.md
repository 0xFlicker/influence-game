# Sealed Non-Polarity Fast Path (`sealed_elim`)

Use this proof-first path for formats that share the `sealed_elim` capability (currently `vote_bomb` / *The Short List*, `majority_elimination` / *Highest Count*, `even_votes` / *Even Votes*, and `restricted_history` / *Restricted History*): collect one non-self target per eligible voter, score ballots, resolve a sole outcome or empowered tiebreak set, and write a version-2 `sealed_elim` aggregate.

Use `packages/engine/src/formats/majority-elimination.ts` as the structural example (or `restricted-history.ts` when round availability or history-constrained targets apply). Preserve the new format's own identity and rules; do not copy another card's product language or outcome policy.

## Confirm capability fit

This fast path applies only when all of these hold:

- Every eligible living voter submits one sealed ballot `{ voterId, targetId }` against a legal non-self target.
- Pure score policy returns `totals` plus the exact `eligibleIds` considered for elimination.
- Pure resolve policy returns either one automatic elimination or a tied set for the empowered player.
- The existing `sealed_elim` aggregate can faithfully represent the public result.

Otherwise, return to [capability-fit.md](capability-fit.md) and design a distinct capability.

## Write the contract before code

Fill in these decisions in the task or plan before editing:

| Decision | Required answer |
| --- | --- |
| Identity | Stable snake-case id and distinct public name |
| Ballot | Legal target policy (normally `alive_non_self`, or a catalog policy such as `restricted_history`) |
| Score | Meaning of each total and which players belong in `eligibleIds` |
| Clear outcome | Exact condition and reason for automatic elimination |
| Tie | Exact tied set the empowered player may choose from |
| Zero votes | Safe, eligible, or otherwise meaningful |
| Agent behavior | Strategy guidance that distinguishes this format from existing cards |
| Decision identity | Typed agent method, tool name, trace action, label, invalid-target reason, fallback text |
| Presentation | Concise rules, full rule sheet, tally label, clear/tie/result wording |
| Availability | Selection policy (`format-selection-policy.ts`) and explicit-manifest vs default-manifest rollout |

Treat `eligibleIds` as part of the rules, not presentation metadata. The canonical aggregate, outcome validator, empowered tiebreak, revealed-round facts, and viewer must agree on it.

## Implementation order

1. **Pure policy first:** Add failing cases to `packages/engine/src/__tests__/format-resolvers.test.ts` (totals, `eligibleIds`, zero-vote behavior, sole outcome, empowered `tiedSet`, illegal self/non-living targets, stale/malformed ballots). Implement `packages/engine/src/formats/<format-id>.ts` (reusing `isLegalSealedElimBallot` when target policy is `alive_non_self`). If shared `sealed_elim` code changes, keep `vote_bomb` (*The Short List*) pinned: zero is safe and fewest positive total exits.
2. **Browser-safe identity and selection policy:** Extend `packages/engine/src/format-presentation-metadata.ts` (keep it browser-safe — no runtime catalog imports), `packages/engine/src/format-selection-policy.ts` if round/roster eligibility applies, and `packages/engine/src/format-rules.ts` when needed. Prove completeness in `packages/engine/src/__tests__/format-presentation-metadata.test.ts`.
3. **Catalog registration:** Extend closed `SealedElimFormatId` and decision-identity unions in `packages/engine/src/formats/catalog.ts` (`score`, `resolve`, `isLegalBallot`, `decision` descriptor, `sealed_elim` aggregate adapter, truthful `presentation.scoring` and `zeroVoteTreatment`). Keep unknown ids and capability mismatches fail-closed; avoid `formatId === ...` branches in shared resolution code.
4. **Agent seam:** Shared tool schema, validation, repair, and trace/model dispatch live in `packages/engine/src/formats/agent-surface.ts`. Wire the typed method in `packages/engine/src/game-runner.types.ts`, its thin delegate in `packages/engine/src/agent.ts`, and deterministic handling in `packages/engine/src/__tests__/mock-agent.ts`. Prove tool name, rule sheet, fallback reason, and repair in `packages/engine/src/__tests__/agent-structured-output.test.ts` (a repaired decision must not retain the rejected model call's `decisionId`).
5. **Shared runtime dispatch:** Prove explicit one-format (auto-selected without a fake `format.menu_offered`, exact v2 `format.resolved` aggregate, single elimination, tiebreak restricted to `tiedSet`) and two-format manifests in `packages/engine/src/__tests__/format-kernel-integration.test.ts` via `resolveSealedElimFormatRound` in `packages/engine/src/phases/format-kernel.ts`. Only add to `DEFAULT_FORMAT_MANIFEST` after the rest of the slice is green.
6. **Canonical readers, recovery, and facts:** Inspect closed unions and validation across `packages/engine/src/canonical-events.ts`, `packages/engine/src/formats/resolution-access.ts`, `packages/engine/src/format-recovery.ts`, `packages/engine/src/revealed-round-facts.ts`, `packages/engine/src/viewer-decision-events.ts`, `packages/engine/src/completed-game-results.ts`, `packages/api/src/services/game-events.ts`, and `packages/api/src/services/game-event-read-model.ts`. Recompute and validate outcomes via the catalog registration; keep historical v1 trio replay green.
7. **Viewer, Studio, and export parity:** Register presentation ownership (`CANONICAL_PRESENTATION_OWNERS`, `VIEWER_EVENT_OWNERS`) and clear/tie scenarios in `FORMAT_KERNEL_VIEWER_SCENARIO_IDS` (`packages/engine/src/fixtures/format-kernel-viewer.ts`). Update `packages/web/src/app/games/[slug]/components/format-presentation-compiler-helpers.ts`, `format-resolution-stage.tsx`, and `completed-results-model.ts` where labels or scoring differ. Prove parity across viewer, Studio, and video export per `docs/presentation-parity.md`. Never extend the frozen classic parser.
8. **Docs and manifests:** Update rules, `CONCEPTS.md`, observability/simulation docs, and `packages/engine/src/simulate.ts` JSDoc when lists or action vocabularies change. API and simulators validate manifests through the catalog — do not add a duplicate allowlist.

## Version contract & non-negotiables

- Historical `format.resolved` v1 carries only the original trio's exclusive bags; new `format.resolved` writes use v2 capability aggregates; other canonical events remain v1. Reject unsupported event/version pairs and never relabel historical events.
- No backward-compatibility aliases or fallbacks for a new format, no production round/player gates to force catalog coverage, no `as any`, no direct model calls outside the agent surface, and no format DSL.
- Run focused tests while iterating, then finish with `bun run test`, `bun run test:postgres`, and `bun run check` (see [verification.md](verification.md)). Do not run paid simulations without explicit approval.
