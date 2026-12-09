# Muse Ember 1.1 catalog audit — 2026-12-09

Added `meta-muse:muse-ember-1.1` (Meta Muse Ember 1.1) as a free evaluation candidate replacing `meta-muse:muse-ember-1.0` in `FREE_MODEL_CATALOG_IDS`, and added migration `0188_upgrade_muse_ember_1_1` to upgrade existing mutable `meta-muse:muse-ember-1.0` agent preferences, waiting-game selections, and active season manifests to `meta-muse:muse-ember-1.1`. `meta-muse:muse-ember-1.0` remains documented in the catalog for historical cost accounting, frozen routes, and privileged inspection. No game default, historical frozen route, or gameplay qualification changed.

## Documented facts

Sources checked 2026-12-09:

- [Muse Ember](https://dev.meta.ai/docs/muse-ember): model ID `muse-ember-1.1`, Standard mode only (no Contributor variant), text/image/video/audio/PDF input and text output, 1,048,576-token context window, 524,288 max output tokens, Responses / Chat Completions / Messages endpoints, and the same request schema as `muse-ember-1.0` and Muse Spark (including tool calling and structured output).
- [Pricing and rate limits](https://dev.meta.ai/docs/pricing-rate-limits): standard pay-as-you-go rates of $0.07 input / $0.002 cached input / $0.35 output per million tokens, billed flat across the full 1,048,576-token context window with no long-context surcharge. (Meta also announced a promotional free period through 2026-12-15; the catalog records the standard pay-as-you-go rates for durable cost accounting.)
- [Reasoning](https://dev.meta.ai/docs/reasoning): Meta's `reasoning_effort` dial runs `minimal` to `max` (`none` is unsupported); the catalog keeps the application's supported subset (`low`, `medium`, `high`) already used by the other Muse routes, sent through the existing Meta Responses adapter with strict JSON Schema.

Older Meta Muse facts keep their existing check dates (`2026-11-24` for Spark/Wonder and `2026-11-09` for Ember 1.0); only `muse-ember-1.1` carries `2026-12-09`.

## Account-access evidence and limits

This update was verified from Meta's primary documentation (`dev.meta.ai`). No live Meta API listing, inference call, paid simulation, or external write was run in this workspace, so `muse-ember-1.1` remains `evaluation-candidate` until separately authorized gameplay qualification.

## Coverage

Engine tests pin Ember 1.1's exact documented metadata, flat rates across the 200K boundary, free-but-non-game-ready status, Ember 1.0's removal from `FREE_MODEL_CATALOG_IDS`, and strict-JSON-Schema Responses compilation with `safety_identifier`. API tests pin privileged discovery of both Ember 1.0 and 1.1 alongside ordinary-user free availability of Ember 1.1 only. PostgreSQL migration tests verify `0188_upgrade_muse_ember_1_1.sql` upgrades mutable agent profiles, waiting lobbies/seats, and active seasons while preserving frozen, running, completed, and championship games byte-identically and remaining idempotent.
