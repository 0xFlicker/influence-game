# PostgreSQL schema

[The catalog](../schema.ts) is the one schema loaded by [Drizzle Kit](../../../drizzle.config.ts)
and [the API](../index.ts). Look up a table by its SQL name or TypeScript export
with `rg 'game_turns|gameTurns' packages/api/src/db`. Most features touch one
domain file. Import foreign keys directly from the domain that defines them so
each table is constructed once and modules can load without a catalog cycle.

| Data | Definitions |
| --- | --- |
| Account lifecycle, credentials, roles, browser sessions and OAuth | [accounts](accounts.ts), [authentication](authentication.ts), [permissions](permissions.ts), [oauth](oauth.ts) |
| Acquisition, admissions, sharing, Discord and push | [attribution](attribution.ts), [admission](admission.ts), [sharing](sharing.ts), [Discord](discord.ts), [notifications](notifications.ts) |
| Agent identity, competitive and content revisions, drafts, moderation | [agents](agents.ts), [agent editor](agent-editor.ts), [moderation](moderation.ts) |
| Live seats, seasons, results, Daily Free, ratings and awards | [games](games.ts), [free queue](free-queue.ts), [competition](competition.ts), [championships](championships.ts) |
| Owners, cursors, turns, events, publications and settlement | [execution](execution.ts), [settlement](settlement.ts), [deployment](deployment.ts) |
| History, producer evidence, memory and watch state | [transcripts](transcripts.ts), [game evidence](game-evidence.ts), [game memory](game-memory.ts), [watch](watch.ts), [cross-game memory](../agent-memory-schema.ts) |
| Review calls, evidence, failures and applied changes | [owner learning](owner-learning.ts), [applications](learning-applications.ts) |
| Provider requests, health, costs and user allowances | [journal](provider-journal.ts), [health](provider-health.ts), [costs](provider-costs.ts), [inference](inference.ts), [credits](credits.ts), [billing](../billing-schema.ts) |
| Studio, exports, generated media and editorial assets | [production](production.ts), [postgame media](postgame-media.ts), [audio](audio.ts), [visuals](visuals.ts), [cutouts](cutouts.ts), [game assets](game-assets.ts) |
| Game-specific records | [Werewolf](../werewolf-schema.ts), [Puzzler](../puzzler-schema.ts), [package jobs](../puzzler-package-jobs.ts) |

## Passing a database handle

Use `DrizzleDB` for query helpers that accept either the application database
or an active transaction. Narrow it further for small readers, for example
`Pick<DrizzleDB, "select">`. A helper that must run under a lock should require
the transaction type and reuse the handle supplied by the lock. Only
`DrizzleConnection` from `createDB()` exposes the underlying `$client`.

## Changing a table

1. Keep the table, types, checks, indexes and domain-specific column helpers together.
   Keep mutually referencing tables in one module. For a new domain, add one
   export to [schema.ts](../schema.ts). Keep private helpers unexported.
2. Store large bodies in the existing bucket service. Use [payloadColumn and
   payloadChecks](../payload-column.ts), register migrations in the inventory
   and follow the [cutover procedure](../../../../../docs/deployment/private-payload-storage-cutover.md).
3. For a SQL change, review the migration, journal and test database cleanup
   together. Moving definitions alone must leave Drizzle's generated PostgreSQL
   snapshot unchanged apart from its generated ID.
4. Run `bun run test:postgres ./src/__tests__/schema-catalog.test.ts` from the
   repository root, then the affected domain tests and the full PostgreSQL gate.
   The catalog test discovers exported tables and resolves every foreign key to
   its registered instance. It requires no fixed table count.
