# Character and House models

Grok selections use native xAI at the same model generation. Migration 0141
converts mutable character and unsealed waiting-game selections; frozen games
retain Katana. New-game recommended fallbacks are native `anthropic:claude-haiku-5-5`, then `xai:grok-4.3`, each capped at 1,000 actual dispatches per game/owning route budget. The admin form adds configured, available routes for contestants and House; API creation without an explicit routing policy and the weekly cron/free-queue draw use the same defaults for both routes. Existing sealed manifests are unchanged. Native xAI
requires audited facts; discovery cannot enable arbitrary model IDs. See
[native xAI](native-xai.md) for mapping, pricing, credentials and release checks.

Characters have one operational `modelPreference`, shared across Influence and Werewolf. It is independent of strategy text and moderation revisions. Free choices are native Anthropic Haiku 5.5 (`anthropic:claude-haiku-5-5`), OpenAI GPT-6 Luna (Flex), Katana DeepSeek Flash (`deepseek-v4-flash`), Meta Muse Ember 1.1 (`muse-ember-1.1`), native Google Gemini 3.5 Flash-Lite (`google:gemini-3.5-flash-lite`), and native Google Gemini 3.1 Flash-Lite (`google:gemini-3.1-flash-lite`), alongside Default. GLM Flash was removed from free selection after another minimal Katana inference returned HTTP 502 with no output on October 25, 2026 (America/Denver). Meta Muse Ember 1.0 was replaced in free selection by Meta Muse Ember 1.1 in migration `0188_upgrade_muse_ember_1_1`. Meta Muse Spark 1.3 Contributor (`muse-spark-1.3-contributor`) was retired ahead of Meta's December 16, 2026 Contributor mode shutdown, with mutable selections upgraded to `meta-muse:muse-ember-1.1` in migration `0213_upgrade_muse_spark_1_3_contributor_to_ember_1_1`. Admins/sysops can choose any eligible non-retired text model ID understood by a configured adapter. Discovery is advisory, not paid qualification. Unknown capability claims and prices remain labelled as unknown or inferred. Native Anthropic and native Google require audited capability facts; see [native Anthropic](native-anthropic.md) and [native Google](native-google.md).

Edit a character's preference in its editor. Admin creation has separate contestant and House routes. In the admin game list, **Models** opens cast overrides, shared contestant fallbacks, House fallbacks, and exclusions. An explicit Default override selects the game default; removing the override restores the enrollment preference. The short best-effort explanation needs no consent checkbox. Subscription billing and media-model selection are outside this setting.

## Authority and recovery

When creating an Influence or Werewolf game in Admin, type a model name, provider or ID into any contestant or House route dropdown. Use the arrow keys and Enter or click a result to select it. The exact model ID field below each dropdown also accepts manual entry.

The character editor uses a searchable model combobox in a compact preference row. Type a model name, provider or ID to filter; arrow keys navigate and Enter selects. Selection updates the form draft; **Save changes** persists it atomically with the other edits. Cancel discards the change. Admins/sysops can expand “Use an exact model ID” for manual entry. The preference remains operational metadata outside content moderation; the best-effort notice stays beside the control.

`MODEL_CATALOG` and `modelCatalogEntryById` expose resolved model records: audited provider capabilities and the provider-qualified rate card are attached before API, UI, or runtime consumers read them. The inventory adds discovery availability; game creation has no separate model facts or descriptive catalog. Unknown prices remain null, never another model's price. Capability evidence and exact-schema requirements remain structured diagnostics, not picker warning prose.

`provider-model-facts.ts` resolves the checked OpenAI/Katana snapshots and Meta's documented text models. Curated definitions contain product labels and evaluation status only; capabilities and rates come from these facts. Documented OpenAI snapshot aliases share their family's facts, with explicit exceptions such as the pre-structured-output GPT-4o snapshot. No guessed future date inherits rates. Katana capability parameters apply only to Katana's adapter, and local/custom endpoints never inherit hosted pricing merely because an ID matches. Adaptive reasoning respects the frozen model's supported effort levels.

Saved-agent cards, casting choices, Daily selection and admin agent rows show an explicit model preference alongside archetype information. Portrait previews on these current-profile surfaces show it too. Default or an absent preference renders nothing. These labels describe the current preference, not a historical game's actual execution or fallback.

Game-view avatar popups in Influence and Werewolf show the selection saved for that game beneath the archetype: a cast override takes precedence over the enrollment snapshot. Default or a missing selection shows no model label. Later profile edits do not change it, and the label does not claim which model answered a particular turn after fallback.

This also applies to existing games with saved selections. Watch hydration, replay player reconstruction and alliance member projections must retain this field through to the avatar popup.

Run `doppler run --project social-strategy-agent --config dev -- bun run audit:models` to check all configured provider listings for missing pricing or undocumented capabilities. It only lists models: no inference or paid tests. Unavailable providers are reported separately without invalidating healthy catalogs. The captured inventory regression test checks every model from the [2026-10-23 audit](audits/2026-10-23-model-catalog.md); refresh the audit and facts together when provider listings change.

All character, cast, contestant and House route controls use the shared `ModelPricing` display: estimated provider USD per million input/output tokens, rounded to at most three decimal places in readable text. Positive rates below $0.001 are shown as “<$0.001”; absent rates show “Pricing unavailable”. Rounding is presentation-only. Stored rates, source dates, cached-input rates, provider minimums and tier adjustments retain full precision for accounting. Luna's displayed rate card remains Flex.

GPT-6.1 Sol has an explicit documented catalog entry and provider-qualified rates, checked against the [OpenAI model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol) on 2026-10-23. Accounting includes cached input, cache writes, Flex and the published >272K-input-token adjustment. This is a documentation audit, not a paid gameplay qualification. Provider discovery and exact-ID validation both exclude known image-generation, audio, video, embedding and moderation model families; text models that accept images remain eligible.

Game creation and model settings use a collapsed “Allowed models” checklist. All models are allowed by default; unchecked choices become exclusions. Longer catalogs are searchable, saved exclusions remain visible when discovery omits them, and models currently used by routes or explicit cast overrides are marked “In use”.

Enrollment snapshots the requested preference. Start rechecks current owner entitlement, unless an admin supplied a cast override, and freezes `config.modelRouting` in the same transaction as roster/start authority. Order is cast override → enrollment preference → game default. A later profile edit affects future enrollments only. Model metadata is frozen with the routes so discovery/catalog updates cannot rewrite an active run. New seats no longer carry a competing `agentConfig.model`.

Documented retirement dates and provider-recommended replacements appear in the character preference picker and admin route editor. Date-only notices become effective at midnight UTC on the stated date. At that boundary, new preferences, game routes and unsealed starts reject a retired model, including when it is listed by the provider or appears as a fallback. A waiting lobby with a retired enrollment can use a valid cast override. Saved preferences change through ordinary edits, and frozen routes keep their original model IDs, fallback order and rate cards. See the [catalog audit](audits/2026-11-24-model-catalog.md) for provider notices.

### Season Daily Free route

Admin → Games → Seasons can save a contestant provider manifest for the active season. The route editor uses the shared provider inventory and shows the same model lookup, retirement status, and per-token rate card as game creation. A season without an override follows the shared default. The Daily Free draw reads the active season route under the enrollment/closeout transaction lock and copies it into the new game's config.modelRouting; the House route continues to use the shared default. Provider-health admission reporting uses the same active season route. Route changes affect later draws only. Games already drawn keep their saved route.

### Model lifecycle

In **Admin → Providers → Model lifecycle**, choose the exact provider-qualified model ID, its replacement, and The House cutoff date. Set the cutoff ahead of the provider retirement to leave time for the transition. Provider and House dates appear separately in the pickers. A provider cutoff still applies when no House rule exists.

Select **Preview changes** to see the affected saved agent preferences, Influence and Werewolf waiting lobbies, active season routes, and shared defaults for new games and Daily Free. The preview shows the ordered routes, call caps, reasoning settings, available rate cards and any account-entitlement or route conflicts. **Approve and apply** makes the previewed changes immediately in a single transaction. If the affected records or policy changed, refresh the preview. The selected date controls when the old ID becomes unavailable for future selection. It does not queue another migration.

The migration preserves each supported reasoning setting. When the replacement lacks that setting, the preview shows its default. If a route already contains the replacement, the first occurrence keeps its position and call allowance. The approval is bound to the exact preview, and retrying an already successful approval returns the same receipt. The House settings store the operator and approval timestamp. A separate model ID or dated snapshot can have its own rule. Sealed routes and championship assignments use their own frozen authority.

The operation covers published agent preferences and unsealed waiting seats and policies. Immutable character submissions retain their original snapshot. Publishing a pre-migration submission cannot restore the source model over a preference reached through successive approved migrations. A model may still be selected before a future House cutoff. Preview again to migrate any choices made in that interval.

Every contestant uses its own frozen route, including retrospective speech and context adaptation. An explicit preference runs first, followed by the entire `defaultManifest`, skipping duplicates: for example, Kimi → Luna → Grok. Default starts at the first entry of `defaultManifest`. `defaultModelMaxFallbackCalls` sets the shared contestant allowance for that first entry when it serves as a fallback (default 24, editable before start); primary calls do not consume it. Other fallback entries retain their own caps. `houseManifest` contains the independent House primary and fallbacks. Visual Mode preserves text-only primaries and fallbacks. Each provider attempt sends optional scene images only to image-capable models; text-only models receive canonical room participants, observable cues, and performance instructions. Werewolf scene rendering does not give contestant text calls image inputs.

Existing coordinator behavior handles refusal, bounded retries, provider health, strict-schema failures, and context adaptation. No permissive JSON repair is introduced. A coordinated Luna request prefers Flex, including fallback use, with explicit standard-tier failover owned by the shared coordinator. Empty fallback chains are allowed. Only output-specific exhaustion retains the owning phase's legal absence/error behavior; availability exhaustion defers the turn.

Request parameters respect the frozen model capabilities. Non-reasoning OpenAI models receive neither reasoning effort nor reasoning summaries, even when an action requests a summary. Non-reasoning models and audited OpenAI models without Flex support use their ordinary `auto` service tier; this is the selected model's supported initial lane, not a retry escalation. Flex eligibility is frozen from the audited Flex rate card with new assignments. Older frozen non-reasoning records already identify the incompatible lane; other historical records without explicit Flex capability retain their recorded tier behavior. Luna prefers Flex but may use explicit standard processing on the same model.

Explicit hosted OpenAI Flex HTTP 429 `flex_unavailable` or `resource_unavailable` first retries the **same model** with `service_tier: "default"`, inside the same logical call. Only the tier changes; schema, semantic validation, reasoning, context identity and acceptance fences remain intact. The failed Flex tier cools for 5–15 minutes (bounded Retry-After), persisted under `entry:<catalogId>:tier:flex`. Calls during that interval go directly to standard. After expiry an ordinary call may try Flex again; no paid probe is added. A generic 429 does not trigger this tier change.

Other retryable responses with a valid future `Retry-After` advance immediately to the next permitted model. The failed model stays unavailable until its durable cooldown expires; other models on the same provider remain usable. Repeated service/transport failures without that header use the existing threshold and cooldown. Authentication remains provider-wide; configuration failures stay model-specific and require a successful explicit probe. Cooldowns survive actor changes and worker restarts.

Katana Claude requests and native Anthropic `tools[].input_schema` definitions compile nullable enums to equivalent `anyOf` branches at the adapter boundary. Routes whose documented `parameters` omit `tool_choice` (such as Meta Muse Responses, which accepts only `"auto"` and rejects `"none"`, `"required"`, and named function choices with HTTP 400, and `katana:claude-fable-5-1`) omit static `tools` on single-shot turns and omit `tools`/`tool_choice` on the final intra-turn synthesis step rather than sending `tool_choice: "none"`. Local semantic validation still uses the original exact schema, including legal IDs, required fields and rejection of extra fields. This follows the [Claude structured-output schema reference](https://platform.claude.com/docs/en/build-with-claude/structured-outputs); provider-free equivalence tests do not establish live Katana acceptance.

Fallback caps count dispatch reservations, shared across contestants by route, with a separate House allowance. Primary use and accepted replay do not count. Retries and uncertain dispatches do. Game-level advisory locking serializes reservations from game workers and episode-naming workers. Call caps are not dollar budgets.

## House text inventory

| Responsibility | Owner and route |
|---|---|
| Mingle rooms, alliance proposers, selected huddles | `LLMHouseInterviewer`, injected House runtimes |
| Live narrative summaries and long-form gameplay summary | Same House interviewer and strict coordinator |
| Diary question and follow-up/close | Same House interviewer |
| Episode title and description | `episode-presentation.ts`, House runtimes and durable provider journal; fenced by episode revision/lease |
| Contestant actions, reasoning, retrospective speeches | Contestant runtime, never the House model |
| Context compaction | Original invocation's route and audience boundary |
| Outside-game character generation; images/audio/video | Existing independent settings; not part of this policy |

Never call a provider directly from a new House responsibility. Inject the game route and use the shared coordinator, exact schema, semantic validator, journal and evidence storage. Do not use `as any` to bypass invocation contracts.

## API and MCP

| Operation | HTTP | MCP |
|---|---|---|
| Role-filtered model metadata | `GET /api/provider-models` | `read_model_catalog` |
| Save owned character preference | `PATCH /api/agent-profiles/:id/model-preference` | `set_agent_model` |
| Inspect assignments and execution report | `GET /api/model-routing/games/:id` | `read_game_model_routing` |
| Edit waiting game's policy/overrides | `PUT /api/model-routing/games/:id` | `set_game_model_routing` |

HTTP and MCP use the same ownership and current-database-role checks. An admin override does not grant the profile owner broader model access. Saved configuration cannot supply sealed assignments. Game policy writes stop at start. New game creation accepts `modelRouting`; the existing manifest input remains an admin creation shorthand that is normalized into the single policy.

Catalog discovery reports `complete`, `partial`, or `unavailable`, plus a `providers` array with each configured provider's display name and catalog status. One failed lookup (such as offline LM Studio) does not discard successful listings or mark their models unavailable. These diagnostics remain in the API/MCP response; model forms do not display catalog-status banners. Recommended automatic fallbacks come only from confirmed available listings. Catalog status describes discovery, not inference health; raw upstream errors, credentials and endpoint URLs are not returned.

## Catalog and prices

The normalized Katana snapshot in `packages/engine/src/katana-catalog-snapshot.json` uses [Katana's public model metadata](https://kat.imgnai.com/v1/models/text). The original rows retain their October 23, 2026 check date. The November 22 refresh adds individually dated facts for the probed models, including image input, structured output, context and output limits, request parameters, cached-token rates and minimum/rounding charges. These facts describe the Katana route, including for Gemini 4 Hydrogen.

| Route | Input / cached input / output USD per million | Evidence |
|---|---|---|
| Luna Flex | 0.05 / 0.005 / 0.25 | [OpenAI model page](https://developers.openai.com/api/docs/models/gpt-6-luna), October 23; long-context/cache-write tiers retained |
| Haiku 5.5 Standard | 0.10 / 0.01 / 0.50 | [October 25 native audit](research/2026-10-25-anthropic-native-provider/README.md); all rates increase fivefold above 100K prompt tokens |
| GLM 5.3 Flash (`katana:glm-5-3-flash`) | 0.041097 / 0.0309 / 0.080752 | Katana November 22 metadata |
| GLM 5.2 (`katana:glm-5-2`) | 0.6386 / 0.1442 / 2.4926 | Katana November 22 metadata |
| DeepSeek V4 Flash (`katana:deepseek-v4-flash`) | 0.0927 / 0.01854 / 0.1854 | Katana November 22 metadata |
| Muse Contributor (retired 2026-12-16) | 0.10 / 0.002 / 0.20 | Historical [Meta pricing](https://dev.meta.ai/docs/pricing-rate-limits) record retained for past games; Contributor mode shut down 2026-12-16 (see [retirement audit](audits/2026-12-15-meta-muse-spark-contributor-retirement.md)) |
| Muse Ember 1.0 | 0.10 / 0.004 / 0.50 up to 200K input tokens; 0.30 / 0.012 / 1.50 in full above 200K | [Muse Ember](https://dev.meta.ai/docs/muse-ember) and [pricing](https://dev.meta.ai/docs/pricing-rate-limits#muse-ember-pricing), checked 2026-11-09; see [Ember audit](audits/2026-11-09-meta-muse-ember.md) |
| Muse Ember 1.1 | 0.07 / 0.002 / 0.35 flat across 1M context | [Muse Ember](https://dev.meta.ai/docs/muse-ember) and [pricing](https://dev.meta.ai/docs/pricing-rate-limits), checked 2026-12-09; see [Ember 1.1 audit](audits/2026-12-09-meta-muse-ember-1-1.md) |

Muse Ember (`meta-muse:muse-ember-1.0`) is a free evaluation candidate: documented image input, strict structured output, tools and the application's low/medium/high reasoning controls, with a 1,048,576-token context window and 524,288 max output tokens. It is Standard mode only (no Contributor variant), is available to every user as a character model preference, and is not a default or gameplay-qualified model; its live listing on 2026-11-09 proved account visibility only — no inference or paid gameplay qualification was run. Older Meta Muse facts keep their 2026-10-23 check date.

Katana's 0.1-credit increment and minimum at the documented USD reference produce a $0.00052 request minimum. Small calls can cost more than the nominal token-rate estimate. Grok 4.6 has a route-qualified price and a 200,000-input-token tier. Accounting uses the dated rate card for the exact route. Consult its source and date before budgeting an evaluation.

Rate cards are provider-qualified and captured on attempts before dispatch. Terminal receipts retain their version/source, unsuccessful billable attempts, and separate provider-reported versus estimated costs. An unknown route retains usage with an unknown price; it never borrows Luna pricing. This last behavior fixes an existing reporting bug.

See [cutover](deployment/game-model-routing-cutover.md), [simulation usage](local-model-evaluation.md), and the [House character proposal](plans/house-character-model-assignments.md).

Claude selections for new games use native Haiku, Sonnet or Opus 5.5, Fable 5.1 or Fable 5.2.
Migration `0140_native_claude_selections` upgrades mutable preferences and waiting
games; frozen games and private provider evidence retain their original routes.
See [native Anthropic](native-anthropic.md) for cutover details.


## Availability recovery

Availability, transport, authentication, configuration, admission and budget exhaustion cannot create empty speech, engine ballots or unavailable abstentions. The shared coordinator traverses compatible sealed fallback routes, including another provider when one provider circuit is open. Only output-specific failures retain phase-owned rules-legal fallback policies. If any route was unavailable and none succeeded, the logical call raises `ProviderDeferredError` rather than disguising incomplete execution as an invalid model decision.

The API preserves the uncommitted Influence turn or Werewolf event slot and accepted sibling results. A fenced transaction records `games.config.providerRetry` (logical call ID, wave, ready time, safe code) and releases the owner. Influence and Werewolf adoption reject early claims. Transient failures retry after 1, 2, 4, 8, 16, then 30 minutes, capped at 24 waves per unfinished call; exhaustion suspends. Configuration/authentication/budget blockers suspend for repair when no route succeeds and no transiently unavailable route remains to retry. Suspensions are excluded from automatic startup recovery. After suspension, operator repair is required; this change does not add a generic provider-suspension resume endpoint. The saved turn and accepted results remain recoverable, and frozen fallback caps are not reset.

Each dispatch has its own ordinal, reservation, sanitized request/response, tier and usage evidence. Flex availability and indeterminate attempts do not consume the semantic-output repair budget. Accepted values replay before request preparation. A crash after remote dispatch but before durable terminalization remains indeterminate: without provider idempotency, duplicate remote inference/billing cannot be ruled out. The guarantee is one durable accepted result and one canonical effect, not exactly-once remote execution.

The shared path covers Influence agents, House structured/text calls, Werewolf agents, retrospective and context-compaction calls, and House Cuts editorial invocations. House Cuts retains its own journal and trial budget, with the shared tier switch replacing its old `auto` retry loop. Uncoordinated SDK helpers outside gameplay retain their separate transport policy; they do not own canonical game acceptance.
