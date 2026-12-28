---
title: Where to change Influence decisions, the browser client, agent editing and public data
date: 2026-12-27
module: Influence
problem_type: developer_experience
component: module boundaries
tags: [decisions, browser, schema, projections, agents]
---

# Influence module guide

Start in the row that owns the behavior. The public entry points define what
callers can use. Inside a feature, import its focused modules directly to keep
dependencies visible and avoid loading the entire entry point from a leaf.

| I need to change | Start here | Keep shared |
| --- | --- | --- |
| What a contestant can do in a phase | [Agent decisions](../../../packages/engine/src/agent/README.md) | The agent owns seat state. Each action gets a fresh turn. Keep provider attempts, trace evidence and durable recovery together. |
| An endpoint, authentication, or a retry | [Browser API](../../../packages/web/src/lib/api/README.md) | Domain clients own wire types and paths. Every domain uses the same configured base, session and request policy. |
| A character field, recovery, generation or review | [Agent editor](../../../packages/web/src/app/dashboard/agents/agent-editor/README.md) | Guided and Advanced share one draft. Keep the account, scope and version attached to asynchronous work. |
| A table, constraint, or foreign key | [PostgreSQL domains](../../../packages/api/src/db/schema/README.md) | One catalog serves migrations and runtime. A move between modules must produce zero SQL changes. |
| A public snapshot or its revocation | [Projection domains](../../../packages/api/src/services/public-projections/README.md) | Reads and refreshes share keys, validators and locks. Test database bypass and revocation together. |

## Choose the configuration point

| Scope | Settings |
| --- | --- |
| One Influence seat | Pass [agent options](../../../packages/engine/src/agent/options.ts) after the backstory. Set action defaults in [policy](../../../packages/engine/src/agent/policy.ts). Existing games keep their frozen model manifest. |
| One web application | [Runtime configuration](../../../packages/web/src/lib/runtime-config.ts) supplies the API origin. Use the [session hook](../../../packages/web/src/hooks/use-session-ready.ts) for account-scoped reads and the [event adapter](../../../packages/web/src/lib/auth-session-events.ts) for immediate cancellation. |
| One editor | [Form props](../../../packages/web/src/app/dashboard/agents/agent-editor/profile-model.ts) supply the initial character, scope and handlers. Keep autosave timing and request deadlines in [the draft model](../../../packages/web/src/app/dashboard/agents/agent-editor/draft-model.ts). |
| One public read | [Read options](../../../packages/api/src/services/public-projections/contracts.ts) select the store, clock and database wake callback. The [S3 adapter](../../../packages/api/src/services/public-projections/store/s3.ts) owns command deadlines. |

All environments register the same [database catalog](../../../packages/api/src/db/schema.ts).
Changing table definitions is a schema change. Selecting a test clock or store
does not change that catalog.

## Trace a change through the boundaries

For a new ballot, begin with the [format rules](../../../packages/engine/src/formats/agent-surface.ts).
Check the exact response schema, semantic decoder and legal fallback in the
agent domain. Exercise the decision through the game runner. Only after the
engine accepts it may public read models reflect the resulting event. Do not
reconstruct a choice from speech or expose private reasoning in a snapshot.

For a new editor field, trace it from the [profile model](../../../packages/web/src/app/dashboard/agents/agent-editor/profile-model.ts)
through the draft, review and submission paths into the [agent API](../../../packages/web/src/lib/api/agents.ts).
If it belongs in a public profile, explicitly review the
[allowlist](../../../packages/api/src/services/public-projections/profiles/validation.ts)
and refresh paths. Owner data stays private by default.

## Check a refactor

Run the focused tests in each module guide, then `bun run check`, `bun run test`
and `bun run test:postgres`. For the form, compare the same saved fixture at
matching viewports using the [editor comparison](../../design-reviews/agent-editor-modules/README.md)
and run the local identity browser harness. For a change to
session handling, use `bun run test:e2e:layered-auth`. The [development guide](../../development-and-operations.md)
describes local services and the [contribution guide](../../../DEVELOPMENT.md)
covers delivery.
