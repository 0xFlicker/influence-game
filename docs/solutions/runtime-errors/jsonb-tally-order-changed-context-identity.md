---
title: JSONB tally ordering changed a durable call's context
date: 2026-11-29
module: Influence contestant and House context
problem_type: runtime_error
tags: [jsonb, context-hash, recovery, tally]
---

# Tally ties changed context on recovery

Production `wild-fawn-vale` stopped at committed turn 149 and event 34 after database errors interrupted turn 150. Its next attempt detected changed source hashes for four pending House diary questions and marked execution `repair_required`. The saved canonical event and dialogue frontiers remained valid. The original errors did not expose their underlying database cause.

Empower and expose tally maps are built in frozen roster order. The context renderer sorted by count only, leaving tied entries in the input map's insertion order. PostgreSQL JSONB changes that order. After recovery, the same tally facts produced a different string and therefore a different context hash. Sort equal counts by canonical roster order instead. The counts, outcome, accepted provider responses and original saved hashes remain unchanged. Unknown IDs receive a deterministic secondary order.

A private, read-only capture validated the committed snapshot and loaded the saved pending intent and provider journal. An offline runner replayed 21 accepted provider results without network calls or writes. With production code it reproduced all four production hash mismatches. Restoring the original immutable tally-event representation alone eliminated them. With the roster-order fix and the database-restored event, all four saved guards passed and the probe stopped before provider reservation. This proves the source mismatch for the captured frontier; it does not prove live recovery or completion.

Engine and PostgreSQL regressions exercise tied counts in an order different from JSONB key order. Continue to reject genuine context changes. Never rewrite events, saved provider hashes or accepted responses to make recovery pass. Verify the deployed version and unchanged frontier before an operator-authorized rearm, then monitor the original game through fresh committed events.
