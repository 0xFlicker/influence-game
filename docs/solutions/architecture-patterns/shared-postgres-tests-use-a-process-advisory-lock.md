---
title: Shared PostgreSQL Tests Use a Process Advisory Lock
date: 2026-07-25
category: architecture-patterns
module: api test harness
problem_type: test_isolation
component: test-database
severity: high
applies_when:
  - running DB-backed Bun tests against the shared local PostgreSQL database
  - launching focused DB test files from multiple agent processes
  - adding a DB-backed test that truncates shared tables
tags: [testing, postgresql, advisory-lock, concurrency, bun]
related_components: [setupTestDB, test-db, CI]
---

# Shared PostgreSQL Tests Use a Process Advisory Lock

## Problem

DB-backed API tests share one `TEST_DATABASE_URL`, and `setupTestDB()` truncates all Influence tables before each test. Separate Bun processes could therefore overlap: one process could truncate the database while another process was still asserting against it. Telling agents to run files sequentially reduced the risk but did not enforce anything.

## Pattern

`setupTestDB()` acquires a PostgreSQL session advisory lock on a dedicated reserved connection before running migrations or truncating tables. The connection and lock live for the Bun process:

- a second Bun process blocks in `setupTestDB()` until the first process exits;
- PostgreSQL releases the lock automatically if the owning process crashes and its session disconnects;
- migrations and every later truncate in that process occur while the lease is held;
- the application database pool remains separate from the lock connection.

The regression test launches two real Bun processes. The first acquires the database and holds its process window; the second must not finish setup until the first exits.

## Boundary

The lease serializes processes, not tests scheduled concurrently inside one process. DB-backed tests that share this database must not use `test.concurrent` or `describe.concurrent`. New shared-DB tests must call `setupTestDB()` before mutation; code that bypasses the helper also bypasses the lease.

The `bun run test:postgres` runner launches four Bun file shards in parallel by default. Each shard receives a uniquely named disposable database, and tests within that database run with `--max-concurrency 1`. CI selects one shard per independent PostgreSQL service with `--shard=n/4`. The process lease continues to serialize direct Bun processes that use the same `TEST_DATABASE_URL`; `test.concurrent` and `describe.concurrent` remain unsafe for tests sharing a database. Browser tests do not join this lease: each browser harness creates a uniquely named database, owns its API/web children, and drops that database during cleanup.

An isolated browser database can still have competing consumers inside its own harness. The Werewolf admin fixture queues and claims its scripted image job on one single-connection session while holding the existing `visual-media-worker` advisory lock. This prevents the live API child from taking that fixture for provider rendering. The ordinary claim establishes the job lease before the session closes and releases the lock.

The deployment-image check must wait for PostgreSQL over TCP (`pg_isready -h 127.0.0.1`). The official image's temporary initialization server accepts Unix sockets before it restarts, so socket readiness can let the check proceed before the final database server is available.

## Verification

Run:

```bash
bun run test:postgres
```

The lane includes the process-lock regression, which proves that the second process remains blocked during the first process's hold window and proceeds after the first exits.
