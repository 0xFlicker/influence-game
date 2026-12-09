# Native Google (Gemini)

The `google` provider uses `@google/genai` `3.6.1` and the native Interactions API
(`v1beta`, required for `labels.safety_identifier`) against `https://generativelanguage.googleapis.com`. Set `GEMINI_API_KEY`
in both the API gateway and game worker environments. OpenAI-compatible endpoint
variables do not redirect this client. Doppler remains the secret source.

## Audited catalog and eligibility

Initial native routes are additive evaluation candidates audited on `2026-11-30`
against the [Gemini Developer API pricing](https://ai.google.dev/gemini-api/docs/pricing)
and [context/thinking docs](https://aistudio.google.com/docs/thinking):

| Catalog ID | Display name | Context / sync output | Standard USD / 1M (input / cached / output) | Flex USD / 1M (input / cached / output) | Eligibility |
| --- | --- | --- | --- | --- | --- |
| `google:gemini-4-carbon` | Gemini 4 Carbon | 1,048,576 / 32,768 | $4.00 / $0.20 / $20.00 *(Dec 1 standard)* | $2.00 / $0.10 / $10.00 | Admin / sysop |
| `google:gemini-4-neon` | Gemini 4 Neon | 1,048,576 / 65,536 | $3.00 / $0.15 / $15.00 | $1.50 / $0.075 / $7.50 | Admin / sysop |
| `google:gemini-4-argon` | Gemini 4 Argon | 1,048,576 / 32,768 | $4.00 / $0.20 / $20.00 *(Dec 1 standard)* | $2.00 / $0.10 / $10.00 | Admin / sysop |
| `google:gemini-4-hydrogen` | Gemini 4 Hydrogen | 1,048,576 / 65,536 | $1.50 / $0.075 / $7.50 | $0.75 / $0.0375 / $3.75 | Admin / sysop |
| `google:gemini-3.5-flash-lite` | Gemini 3.5 Flash-Lite | 1,048,576 / 65,536 | $0.30 / $0.03 / $2.50 | $0.15 / $0.02 / $1.25 | Free + admin |
| `google:gemini-3.1-flash-lite` | Gemini 3.1 Flash-Lite | 1,048,576 / 65,536 | $0.25 / $0.025 / $1.50 | $0.125 / $0.0125 / $0.75 | Free + admin |

- All six entries start as `evaluation-candidate` until qualified via localhost API
  gameplay runs. Global defaults and fallback manifests are unchanged.
- Existing `katana:gemini-*` routes remain readable and selectable without forced
  cutover.
- Discovery (`models.list()`, stripping the `models/` resource prefix) is advisory
  only and never enables un-audited Google model IDs.

## Request and evidence contract

- The shared provider coordinator owns retries, cancellation, semantic validation,
  durable acceptance, context adaptation, and private bucket evidence. SDK retries
  (`retryOptions: { attempts: 1 }`, `retries: { strategy: "none" }`) and automatic
  multi-hop continuation (`automatic_continuation: false`) are disabled so one
  House attempt maps to one remote request.
- Requests send `store: false`, `stream: false`, `background: false`, and
  `service_tier: "flex"` by default on Flex-capable routes (falling back to
  `service_tier: "standard"` when `flexProcessing: false`, `gameConfig.serviceTier: "standard"`,
  or health probes disable Flex). When a game or user safety identifier is configured,
  requests also attach `labels: { safety_identifier }` (lowercase `[a-z0-9_-]`, ≤ 63 chars). Flex dispatches are capped at a 5-minute
  per-attempt deadline (`300_000` ms) so slow Flex queues never stall a turn for
  10–15 minutes. Because Gemini Flex has no server-side fallback and sheds excess
  load with HTTP `503`, `429`, or timeouts, the coordinator fails over the same
  call to `service_tier: "standard"` without consuming semantic-retry budget and
  puts `entry:<catalogId>:tier:flex` on bounded cooldown (5–15 minutes) while
  Standard stays open. System/developer instructions become `system_instruction`;
  user/assistant messages become `user_input` / `model_output` steps. Seat
  function tools (`tools`, `generation_config.tool_choice`, and intra-turn
  `function_call` / `function_result` steps with preserved `thought` step
  signatures) are enabled across the six audited Interactions routes; orphaned
  `function_result` steps and assistant prefilling are rejected.
- Reasoning uses frozen `low` / `medium` / `high` `generation_config.thinking_level`
  with `thinking_summaries: "auto"`. `generation_config.max_output_tokens` uses
  the standardized reasoning effort floor (`16,384` / `32,768` / `65,536`,
  clamped to each model's documented `outputTokens` ceiling such as `32,768` on
  Carbon/Argon) on structured turns so thought tokens do not starve JSON output.
- Structured turns send `response_format: { type: "text", mime_type: "application/json", schema }`.
  Because Gemini's constrained decoding ignores string-length and unique-item
  keywords, local Ajv + semantic validation inside the attempt boundary remains
  mandatory.
- Native thought summaries map to `outcome.reasoning.summary` while opaque thought
  `signature` values stay inside private bucket `nativeResponse` evidence (with
  non-serializable `sdkHttpResponse` stripped). Authored JSON `thinking` remains
  separate.
- Base64 image inputs are stored in private object storage and resolved to signed
  HTTPS `uri` image blocks at dispatch time via `ProviderImageAttachments`.

## Accounting and local evaluation

- Interactions API reports `total_thought_tokens` separately from
  `total_output_tokens`, while billing thought tokens at the output token rate.
  `googleAccounting` combines `total_output_tokens + total_thought_tokens` into
  `completionTokens` so shared rate-card accounting prices output and thinking
  once. `total_input_tokens` already includes `total_cached_tokens`.
- Unexpected tiers (such as `priority` or `deferred`) remain unpriced rather
  than inheriting Standard or Flex rates.
- Local budgeted runs use the separate `googleUsd` currency in
  `INFLUENCE_LOCAL_TASK_BUDGET` (`local-task-budget.ts`) and read
  `generation_config.max_output_tokens`.
- Provider health probes grant `google` the 2,048-token thinking allowance so
  internal reasoning does not truncate the `"OK."` reply.
- API CLI convenience flag: `--provider google` defaults to
  `google:gemini-3.5-flash-lite` (override with `--model <id>`).
