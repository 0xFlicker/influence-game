# Puzzler operator release

**December 12, 2026.** This is the consolidated delivery plan for the standalone operator release. It supersedes the prototype checklist on the foundation branch. [Operator runbook](../deployment/puzzler-access.md) · [Authoring skill](../../packages/api/src/competition-authoring/skills/build-house-competition/SKILL.md) · [Presentation parity](../presentation-parity.md)

## Release criterion

A Puzzlemaster can sign in through the ordinary House account, describe a new competition, get a checked installation, pick real contestants and watch their game. The operator can point at a confusing moment, direct Codex to improve it, inspect the change and publish or undo it for the entire game version. The same recording supplies the evidence throughout. An operator should never have to find an old game, touch a server setting, edit a database, rebuild an image or rerun a match to correct its picture.

The first test starts with the operator's own idea. No existing plugin, including Night Ferry, is a prerequisite. Migrating the eight experimental games is outside this release. No playable sources belong in the application repository. No provider-free games belong in a shared installation.

## Decisions and ownership

- **Access.** Require a current, active account with `manage_competitions` on requests, admissions and delivery. Current grants are Puzzlemaster, admin and sysop. Producer alone confers no access. Preserve the separate Studio and export permissions. Do not add a per-service flag or another login. Generic discovery and caches remain limited to Influence and Werewolf. #509 is the minimum compatible rollback after shared writes.
- **Execution.** API admission records the request before spending. Named work uses the House SQS launcher and Fargate. Local development uses the existing worker. The OpenAI Agents API provides the network-disabled Codex workspace. The designer and independent reviewer use separate Responses calls. Give the implementer the scoped SDK, offline compiler, accepted design, selected source, tools and Chromium preview. Keep the test answers, operator identity, provider credentials and AWS role outside. Each plugin operation runs in a fresh bounded QuickJS/WASM guest.
- **Storage.** PostgreSQL owns identities, leases, permissions, receipts, generation numbers and verified object references. Private storage owns source, immutable snapshots, fixture documents, compiled artifacts, job checkpoints, provider evidence and playback pictures. Keep working sessions and diagnostics out of downloads. Preserve accepted object references on failure. Retain evidence and account for attempts on recovery.
- **Identities.** The server assigns p1 through pN in seating order. Use these same IDs throughout a match. The gameplay version, a portable base, a complete export with a presentation, and a byte-identical ZIP each have a distinct purpose. A compiled package is local to an installation. The presenter is immutable and scoped to one such version. The active presentation is an append-only sequence of operator decisions.
- **Budget.** Separate optional author and contestant allowances. Count charges including reasoning, record estimates and unknown usage separately. Stop before the next request after reaching a supplied threshold. Enforce bounded attempts, a 30-minute implementation window and a resumable one-hour execution window even with no dollar cap. Conversation limits use turns and content only.

## Operator workflow

1. **Build.** In the library choose a brief, room, 2–12 players and ranking or top/bottom K. The standalone consequence is record result. Inspect progress, cancel, review the design and independent checks, compare retained submissions and recover failed work. A reference game provides examples without its sealed test cases.
2. **Play and release.** Build and play are two deliberate spending decisions. An import or build must never start contestant calls. Check the installed version and choose distinct eligible profiles and their models. Start the first real playtest, see Watch and Results and review the first successful recording against the exact check and commission before release. Each installation makes its own decision.
3. **Correct the picture.** Open a completed recording directly in the library or from Watch or Studio. Carry the accepted moment and pinned picture into the editor. Give feedback on the selected edition. Compile an additional presentation entry with the same exact contract. Only the original game may compute observations, scoring, tools and eligibility. Only the journal supplies dialogue, participants, reveals and accepted outcomes. Validate the new picture on the recording before admitting it. Check the combined perspective and narrower shared audience independently.
4. **Review.** Compare published and proposed at the same moment and geometry. Inspect another recording of this version. Revise the draft or discard an unpublished proposal. Publish using the reviewed version, source and generation. A stale review must reload. Restore any previously published presentation, including the original. A new default read of an earlier or future recording resolves the current presentation. Existing frozen cuts, movie bundles and MP4s retain their picture. Make a new selection and export to adopt a publication.
5. **Revise gameplay.** Changing eligibility, observations, decisions, scoring or rules creates a separate game version. Compare the rules and independent cases. Qualify again on a real playtest. Historical gameplay and its presentation lineage stay bound to their original version.
6. **Promote.** Download the editable plugin ZIP, review it in an independent Git repository if desired, and upload the reviewed file to the destination library. Source, answers, hidden rules and the brief are readable in an export. Transfer no match data, private object paths, accounts or credentials. The destination verifies the file inventory, dependencies and approved room, stores its own copy and compiles or reuses its base. A bundled presenter enters as an unpublished draft. A presenter-only transfer on an existing base needs a recording for preview and no new playtest. A repeat upload is idempotent.

## Reliability and acceptance

| Area | Required proof |
| --- | --- |
| Operator boundary | Exercise signed-out, ordinary, Producer, Puzzlemaster and revoked access. Keep mixed catalogs valid. OAuth must require explicit competition scopes in addition to the current grant. |
| Builder | Verify creation, repair, failed source recovery, cancellation, budget, re-entry and rules forks. Inspect the candidate without creating a game. |
| Presentation | Verify feedback, a second edit, stale review, discard, restore, two recordings of the same version, another version and unchanged accepted events. No new contestant charges. Exercise browser and MCP against the same services. |
| Replay | Verify cold reads coalesce by version, head, revision and audience. Workers resume from retained prefixes. Verify warm reads, pinning, isolated cuts, narrow and short screens, long copy, direct and reverse seek and encoded frames. |
| Transfer | Verify promotion and reimport of source and overlay, missing dependencies, invalid paths, changed gameplay, another installation and independent release. |
| Operations | Verify committed-row dispatch, interrupted and duplicate delivery, late owners, private storage and renderer identity. Preserve the prior release and recovery evidence on failure. |

## Deployment gates

Record branch verification separately from live deployments. A passing test or an accepted PR is not a deployment receipt.

1. **Candidate.** Run local checks, disposable PostgreSQL tests, browser and renderer checks. Complete the PR review loop on the exact head. Preserve the accepted migration hashes and test forward upgrades.
2. **Staging.** After main deploys, confirm the task image, queue, private storage, sandbox project and permission checks. Use the normal operator account and a new idea. Record the build, trial, source pin, accepted result, cost, presentation revision, publication and restore. Check denied links, interrupted work, a freshly encoded excerpt and unchanged original cuts.
3. **Production.** Use the reviewed staging artifact and existing manual approval path. Verify restricted access first. Install only explicitly selected ZIPs, requalify and release separately. On a failure, stop affected admissions, retain accepted history and roll back to a compatible release. No automatic plugin publication or public rollout.

## Later work

Public discovery, embedded Influence rounds, an external Git publishing service and generated background media require separate decisions. For embedded competitions, freeze the parent decision, occurrence, eligible entrants, stakes, accepted head and child seat bindings. The parent engine waits, consumes one result and applies the announced effect exactly once. Examples include choosing the Empowered player, setting exit vulnerability and assigning Override after a Two Names draw.

The Influence context builder must supply recent seat-visible history, notes, beliefs and strategy at entry. Preserve recall, dossier and round tools alongside package tools. Record exact accepted speech with its audience and record when the game observation first reveals each consequential action. Restore the witnessed facts and first-person decisions to that seat on return, with source references and reveal timing. The House MC announces the stakes. The runtime owns continuity. Keep reasoning inside the current decision. Test these boundaries with unit cases and verify the deployed integration on an authorized real round.
