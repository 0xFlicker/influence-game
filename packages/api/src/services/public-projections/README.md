# Public read projections

Public reads serve derived documents from the private data bucket. The database
owns visibility and accepted facts. A current cache hit must return before the
database wake callback. A miss can read PostgreSQL and fill the cache under the
same lock that protects revocation. Some callers explicitly need a cache-only
answer. Their zero-database readers return a miss and leave wake policy to the caller.

## Find the owner

| Change | Start here |
| --- | --- |
| HTTP and MCP readers | [Route exports](../public-read-projections.ts), [read options and results](contracts.ts), [browse wrappers](browse.ts) |
| Object names, cache headers, backend selection | [Keys](keys.ts), [store contract](store/contract.ts), [store selection](store/active.ts), [JSON operations](store/json.ts) |
| Game shelves, filters, paging or freshness | [Discovery](discovery.ts), [collections](games/collections.ts), [catalog](games/catalog.ts), [page slicing](games/catalog-pages.ts), [House filters](games/house-catalog.ts), [active-game freshness](games/freshness.ts) |
| Game details or cached replay views | [Entry](games/entry.ts), [ID lookups](games/id-index.ts), [view names](games/views.ts), [completed](games/completed.ts), [idle](games/idle.ts), [purges](games/purge.ts) |
| Public identity and artwork | [Profile contracts](profiles/contracts.ts), [allowlists](profiles/validation.ts), [builders](profiles/builders.ts), [agents](profiles/agents.ts), [players](profiles/players.ts), [history](profiles/history.ts), [artwork](artwork.ts) |
| Seasons, competition and home | [Season builders](seasons/build.ts), [index](seasons/index-snapshot.ts), [bundle](seasons/bundle.ts), [receipts](seasons/receipts.ts), [championships](championships.ts), [rankings](rankings.ts), [trailers](trailers.ts) |
| Other public documents | [Admission](admission.ts), [billing catalog](billing.ts), [share links](share-links.ts), [asset pointers](asset-pointers.ts) |
| Writes and failures | [Locks](locks.ts), [transition types](refresh/context.ts), [dispatch](refresh/dispatch.ts), [invalidation](refresh/invalidate.ts), [retry](refresh/retry.ts) |

Within this directory, import the owning module directly. The three service
entry points expose the route, [game](../public-game-projections.ts) and
[profile](../public-profile-projections.ts) APIs to other packages and services.

## Configure a reader

Pass `store`, `now` and `ensureDatabaseReady` through `ReadProjectionOptions`.
The clock is a function for reads and a single captured date for each refresh.
The default store uses the shared [object storage configuration](../../lib/object-storage-config.ts)
and the `data` workload. `HOUSE_PUBLIC_PROJECTIONS_DISABLED=1` bypasses the
cache. Without a configured bucket, production and tests use the disabled store.
Local development can use `INFLUENCE_LOCAL_PROJECTION_DIR`. Inject the memory
store per test. Only tests with no injection point should use the process-wide
override, and they must restore it.

The [S3 adapter](store/s3.ts) accepts a client, bucket and per-command
`timeoutMs` (15 seconds by default). JSON and binary PUTs include SHA-256.
AWS S3 verifies the checksum during the PUT. A successful response completes
the write without a HEAD or GET. Other S3-compatible stores retain a HEAD
check for length, content type and checksum. A failed verification must not
remove a newer writer's object. Individual DELETE errors or stalled pagination
fail the purge. Live read-through fills can serve an uncached response on
write failure. Transition writers must propagate storage failures for retry.
For example, a hide worker must reject a failed catalog write so recovery
can remove the stale listing. Profile refreshes publish image pointers before
their artwork source. A retry must sweep old derivatives even if recovery
already removed the source. Use `waitForProjectionWrites` to keep a lock
until all parallel uploads or deletions finish.

## Add a cached view or transition

1. Define the document and validate what can leave the server. Filter hidden,
   unlisted and operator-only records before public pagination. Keep internal
   artwork pointers separate from public JSON.
2. Register keys in [keys.ts](keys.ts). For game views, update the typed lists
   in [views.ts](games/views.ts), including identity, episode and homepage
   dependencies, then wire the [warmer](../completed-game-projection-warmer.ts).
   Completed and waiting/cancelled entries have separate eligibility and keys.
3. Serialize cache-miss writes with the corresponding refresh lock. Recheck
   visibility using the transaction supplied by the lock. Give builders only
   the database methods they use. Pass `{ db: tx, inTransaction: true }` for
   locked profile reads so history queries stay on the same connection.
   Publish game documents through
   [`publishGameProjection`](games/id-index.ts). It writes the UUID lookup first.
   Only after that succeeds does it publish by slug and wait for every alias.
   Use `strictWrite` for workers that must retry. Use strict reads for merge or purge decisions
   where a failed GET must prevent an overwrite or lost pointer. An ID-only
   hide needs the lookup until every dependent document has been removed.
   Preserve it after partial purges and failed reads or deletions.
4. For new events, extend the transition union, exhaustive refresh and failure
   switches, retry payload and [job decoder](../async-job-runner.ts). For
   hides, revoke direct entries and views before rebuilding aggregates. A
   targeted refresh preserves unrelated replay documents. Keep post-commit
   work tracked so Lambda can flush it before freezing.
5. Prove a cache hit with a database callback that throws, database parity on
   a miss, and an overlapping mutation during backfill. Test injected read,
   write and purge failures. Run the focused suite from the repository root.

```sh
bun run test:postgres ./src/__tests__/s3-head-checksum-verification.test.ts \
  ./src/__tests__/public-projection-store.test.ts \
  ./src/__tests__/public-read-projections.test.ts ./src/__tests__/public-game-projections.test.ts \
  ./src/__tests__/public-profile-projections.test.ts ./src/__tests__/public-agent-profile.test.ts \
  ./src/__tests__/mcp-zero-wake-reads.test.ts
```
