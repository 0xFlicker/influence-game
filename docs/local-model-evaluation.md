# Local Model Evaluation

For Werewolf v14 alignment checks, inspect `board.players[].alignment` in retained sanitized provider requests after night deaths, Hunter kills and day eliminations. Every contestant should use confirmed wolves/village alignments and the starting wolf count; exact village roles remain hidden. Historical v7–v13 games intentionally omit this field. Provider-free coverage: `bun test packages/engine/src/__tests__/werewolf-alignments.test.ts`. Paid evaluation still requires explicit authorization and durable localhost API games; retain all private evidence, use direct House calls and no `as any`.

For explicitly authorized scene-only rendering probes, `packages/api/src/scripts/probe-visual-panorama.ts` exercises the durable scene renderer with frozen bundled House references, localhost PostgreSQL and local object storage. It creates a retained local game ID without running contestant turns. Set `VISUAL_PROBE_AUTHORIZED=15` and a private absolute `VISUAL_PROBE_DIRECTORY`, then run it through the dev Doppler configuration with cast size `9`, `10`, `12` or `14`. For Werewolf, pass `8 werewolf-village`, `2 werewolf-pack` or `3 werewolf-hunt` instead. These use the production Werewolf planner and approved backgrounds; pack/hunt also generate and strictly verify wolf forms through the durable variant resolver. They share the same $15 ledger as Influence probes. Append `fresh-room` to generate a new empty room using the production room prompt; otherwise the probe uses the bundled background. Run probes serially and reuse the same directory: its ledger reserves provider-call ceilings against a total $15 allowance and settles only fully priced, certain receipts. Never reset it to continue spending. Sanitized requests/responses, references, failures and successful images remain private; the DB/bucket journal is retained too. Check exact identities, distinct crops, head coordinates and elapsed time, not just HTTP success. Full-game paid simulations still use the localhost API. Keep typed evidence and direct House calls; no `as any` shortcuts.

For API evaluations with saved characters, contestant contexts include stored gender frozen at game start. In retained provider requests from `simulate:models`, check Influence's cast identity section or Werewolf's `board.players[].gender`. Characters without stored gender remain unspecified; do not infer gender from names. Offline fixtures only include genders explicitly supplied in their roster. Paid runs still require explicit authorization.

API House fills, `createAgentCast`, and both offline simulation entrypoints share the fixed `HOUSE_CAST` name/archetype/gender map. With Audio Mode enabled, players without saved profiles receive gender-matched defaults from their stored roster value. Verify new rosters; existing recordings keep their frozen voices. Werewolf pools need enough distinct available House characters for their unowned seats; a narrow pool cannot clone a character under another name.

Native Grok uses `XAI_API_KEY` and the localhost API CLI's `--provider xai
--model grok-4.3` selection (also 4.5, 4.6 and 4.20 multi-agent). Existing mutable
Katana choices migrate to identical generations. Catalog discovery is verified;
native Grok 4.3 completed a six-player localhost Werewolf game and retrospective:
`zen-blue-crane`, 51 usable calls, **$0.393445** actual LLM cost. See the
[run report](reviews/2026-10-26-native-xai-werewolf.md). Other models and broader
gameplay/schema coverage remain unqualified. An authorized paid game does not
require a dollar ceiling unless the user requests one. When a hard budget is
configured, the local guards reject xAI because its visible-output cap does not
bound reasoning spend; do not silently remove that guard. Preserve every API game ID, original sanitized request,
response, encrypted reasoning item, usage and actual billing ticks. See
[native xAI](native-xai.md). No `as any` shortcuts or direct House-call bypasses.

Native Anthropic evaluations select `anthropic:claude-haiku-5-5` for both cast and
House routes. Use `ANTHROPIC_API_KEY` from Doppler and a shared local-task ledger
with `anthropicUsd` set to the authorized ceiling. Retain every API game ID and
private attempt, including rejected schemas and billable malformed output. Native
thinking summaries/signatures remain separate from fictional character explanations.
See [native Anthropic setup and accounting](native-anthropic.md). No `as any` or
direct calls around the existing House/provider coordinator are permitted.

Provider parameters follow frozen model capabilities: non-reasoning models omit
reasoning summaries and models without Flex support use their supported tier.
Local task-budget admission rejections retain zero-charge `not_dispatched`
receipts; uncertain dispatches remain reserved. Heartbeat locks serialize game
and gateway writers across processes and recover abandoned locks. Inspect these
receipts alongside retained API game IDs and sanitized provider evidence. New
Influence speech retries include the actual clean UTF-8 overage, and all parallel
calls settle before a failed ballot or diary interview batch releases its owner.
A fatal diary evidence or execution failure blocks further House/agent calls and
provider attempt admissions in that session, including retries. Already-admitted
attempts drain and retain their evidence. Historical accepted
decisions replay without regeneration. Continue using direct House calls and
typed contracts; do not use `as any` to bypass the decision boundary.

Inspect solo-night targets and actor-private explanation provenance in newly frozen
Werewolf retrospective accounts. Existing frozen inputs and recovery hashes are
preserved. Editorial retake generation also honors `INFLUENCE_LOCAL_TASK_BUDGET`
when explicitly configured; leaving it unset adds no spending ceiling.

New shared model calls request primarily English authored prose, including retrospective speech and thinking, while allowing natural brief foreign phrases and preserving names, quotations and structured identifiers. Inspect the actual responses in `--chatty` and private evidence: this is prompt guidance, not language-based validation, and accepted historical output is never translated in place.

Werewolf v11 begins each day with concurrent private `werewolf.speaking_priority`
requests. Each returns only an integer `priority` from 1–100; no authored thinking,
speech or delivery tags. Inspect provider evidence for these scheduling calls,
not Show thinking or dialogue. Higher scores speak earlier; seeded ties, preserved
accepted responses and owner-fenced partial-batch recovery make completion timing
irrelevant. Existing frozen v7–v10 games keep their schedules. No paid rerun was
performed for this change.

When evaluating `thinking` in `--chatty` or Show thinking, look for an in-character
inner monologue that sets up the speech or silent decision. For example, “The
round is almost over, and I can say enough to bring it to a close,” rather than
calculating remaining bytes. Rules, stakes and suspicions belong here; JSON,
internal IDs, prompt compliance and implementation commentary do not. The shared
prompt applies to both games and House responses that request thinking. Assess
this as output quality, not a new acceptance check; preserve imperfect responses
and native provider reasoning in their existing evidence lanes.

The first eight-model Werewolf tag-validation run exposed overlong Haiku thinking
and occasional instruction/byte-limit narration. The native field now repeats the
inner-monologue guidance with a usual 2–4 short-sentence target; repairs remind the
model not to describe the correction. Check repaired responses and deliberate
passes as well as first-attempt speech in the next authorized live evaluation.
Do not mistake passing prompt-contract tests for proof of changed model behavior.
Werewolf's authored thinking limit remains 2,000 UTF-16 code units of clean text.
Overlong thinking receives the same repair feedback as speech: the prior draft,
measured and allowed lengths, exact overage and rejected structured decision.
The model must shorten the field while preserving intent and other valid choices.
The provider output budget remains 8,192 tokens. No paid rerun was requested.

Default delivery-tag evaluation: inspect clean speech and thinking in `--chatty`
(`<warm>Hello</warm>` must retain only `Hello`; unknown `[Ada]` stays literal)
and the localhost API transcript, then inspect private provider evidence for the
original tags. Both audio and non-audio games preserve annotations for later
production; no TTS call is made by text acceptance. Check that the next actor's
prompt and length-repair feedback quote clean dialogue, while system guidance
contains the permitted tag vocabulary. Tagged thinking is valid and must not
trigger a retry by itself. Use direct House calls and no `as any` casts; paid
full-game validation still runs through the localhost API with retained game IDs.


For Influence runs through `bun run simulate:api`, inspect structured recipients when evaluating conversational responsiveness: A → B → A → B excludes A from B's next recipient choices, but B → C gives C the next opportunity. A new pair resets the exchange counter. Group addresses and passes return to fair scheduling; the shared speech allowance still bounds the conversation.

Werewolf v10 solo night turns (Doctor, Seer and one surviving wolf) request `targetId`, one spoken `text` explanation and nullable `cue`, with no separate required `thinking`. Multi-wolf discussion keeps private thinking. Preserve raw responses and available native reasoning in private evidence; do not invent a missing explanation. Omniscient replay and exports show each Doctor/Seer explanation before its role result, in a distinct room. Mystery and contestant observations never receive these asides. New games freeze v11 (including daily speaking priority and the v10 solo-night output policy) at creation; existing games keep their saved version. `bun run simulate:werewolf:api` and `bun run simulate:models --game werewolf` use that same API contract. No `as any`; House calls remain direct.

Recovery identity can be checked without paid inference: run `bun docs/solutions/runtime-errors/durable-context-recovery-probe.ts /absolute/path/to/authorized-private-capture.json`. The [fixture contract and incident proof](solutions/runtime-errors/jsonb-order-changed-context-identity.md) restore the saved pending turn and stop before dispatch or commit. JSONB key order alone must not change its source hash; genuine changes remain errors. Preserve private attempts, exact types without `as any`, and direct House calls.

Retrospectives remain speech-only. The prompt distinguishes beliefs and information available during play from facts revealed after the game, and invites one or two concrete moments rather than a mandatory success/failure recap. Werewolf speakers receive a named canonical reference for their own ballots and night choices, starting role/faction, known pack members, and investigations available before elimination. Death-night checks remain in the revealed account but are excluded from usable in-game knowledge. Fallback actions are marked unavailable; dialogue and earlier final statements cannot establish facts or motives. No private thinking, rationale, or event-reference output is requested. Existing frozen game accounts and accepted speeches are unchanged. The retrospective also receives a named postgame summary of winners, survivors, actual night/day eliminations, and vote tallies/abstentions. It checks earlier final statements against these canonical facts. Winners can include dead teammates. Knowledge differences remain explicit without supplying stock before-and-after phrases; the output remains speech-only.

Werewolf decision prompts name the acting player, identify elimination targets and previous ballots by both ID and name, and distinguish an elimination vote from endorsement. Strategic coaching is selected by assigned role: village roles receive village objectives plus their role advice; wolves receive pack objectives and deception guidance. Shared vote instructions contain mechanics, not faction-specific strategic examples. Public dialogue discloses whatever it says: claiming a personal investigation implies a Seer claim, even without naming the role. Useful contributions can interpret existing arguments or change a vote without adding new facts. Gameplay decisions allow 8,192 completion tokens for native reasoning plus the structured response; the 320-byte speech and existing private-thinking limits remain separate. Replay omits technical discussion-byte readouts; no replacement progress display is introduced.

Werewolf replay skips discussion passes even with **Show thinking** enabled. Pass decisions and their thinking remain saved for debugging through API/MCP; contestants cannot see passes or scheduler metadata.

Contestant privacy: Werewolf model observations expose roster IDs, names, and alive status only; archetypes and image metadata remain spectator-only. Each agent retains its own personality, backstory, and strategy instructions. Influence likewise projects roster identity/status without character metadata. Private reasoning and spectator exports are diagnostics, not contestant context.

Werewolf freezes the effective game-specific strategy at game start: owner notes when present, otherwise a Werewolf archetype default. CLI House characters use those same defaults. Inspect the private starting event when comparing strategy behavior; changing an archetype or saved notes later does not change a running game. The AI editor writes independent Influence and Werewolf blocks without reusing Influence tactics as a fallback.

The shared `/games/new` creator supports 6–8 Werewolf seats, 1–2 wolves, and optional Seer/Doctor roles. The initial event freezes this setup; agents see those public role counts and only receive actions for their actual assigned role. Archetype pool/fill settings apply to House-filled seats. Visual Mode generates spectator scenes through the existing image renderer; it does not add player reasoning or change original speech. CLI presets remain six/eight seats; `--game ID_OR_SLUG` can report a custom UI-created game without inference.

## Werewolf evaluation

Paid evaluation uses `bun run simulate:werewolf:api --audience omniscient --transcript --model-catalog openai:gpt-6-luna` against the localhost dev deployment. Set `WEREWOLF_EVALUATION_BUDGET_USD=15` and `WEREWOLF_EVALUATION_BUDGET_LEDGER=/absolute/path/to/shared-ledger.json` on the **game-worker**, preserving the same ledger across models, retries, compaction, retrospectives and restarts. The server rejects unpriced models under this guard. Do not reset prior spend when switching from file-only runs. Admit one complete game at a time with headroom for its full run; a provider reservation ceiling alone does not guarantee completion. Keep all evidence, including successful thinking and available native reasoning, in private storage. API reports are convenience transcripts, not substitutes for the durable journal. Use absolute `--out` paths; package scripts execute from `packages/engine`.

Fresh games use rules v9. The current day has one shared discussion allowance (400 UTF-8 bytes per living player) and 320 bytes per accepted message. The engine stops offering turns when fewer than one full message allowance remains, or after a complete silent sweep; it does not promise that everyone speaks. A named recipient receives the next opportunity for up to three directed handoffs, with a final redirect/pass. Then every living player receives one seeded, sequential public ballot with optional speech. Voters see earlier choices and messages. Elimination requires a strict majority of all living players; a shortfall ends the day without elimination. It is never plurality and never returns to discussion.

Two wolves make combined speech-and-target proposals for up to three full exchanges, ending as soon as current targets agree. This can take up to six individual decisions but does not force six. A lone wolf selects one target. Pack proposals are private to wolves and Omniscient readers. Accepted speech, public choices, receipts and remaining budgets come from canonical typed entries; do not infer facts from prose. v7/v8 runs keep their historical ordered-thread and sealed-checkpoint behavior.

For quality work, use complete seeded games across multiple days. Quick coverage uses six seats and one wolf. Include full two-wolf games to evaluate proposal behavior. Do not use `--max-days 1` or truncate games as substitutes for whole-game evidence; the default ten-day ceiling allows normal faction victories to end sooner. Inspect `--chatty --transcript`, canonical events, turn JSONL, and provider receipts. Distinguish a chosen pass from provider-unavailable silence, a missed discussion opportunity, and a vote abstention. Review whether commitments are remembered, arguments address the latest exchange, late-turn redirects sound natural, votes use public receipts, and players who never received a floor offer are distributed fairly over whole games. A small batch supports qualitative iteration, not faction-balance claims. See the [v9 full-game quality report](reviews/2026-10-19-werewolf-v9-model-quality.md) for the paid baseline and the separately identified optional-participation prompt refinement. The prompt now explicitly asks for null text when a contribution would only agree, repeat an unchanged suspicion or promise, or repeat that evidence is missing; measure actual voluntary passes rather than assuming this instruction works.

The authorized evaluation ceiling is **$15 aggregate**, shared across all runs. Twenty to thirty complete games is only a planning estimate; stop admitting games when a complete run no longer fits. Set the shared guard on the local game-worker, then use API simulations:

```sh
# In the worker terminal; reuse the existing ledger if the evaluation already began.
WEREWOLF_EVALUATION_BUDGET_USD=15 WEREWOLF_EVALUATION_BUDGET_LEDGER=/tmp/werewolf-v9-budget.json bun run dev:game-worker

# In a separate terminal with the API and web app running:
bun run simulate:werewolf:api --preset one_wolf --model-catalog openai:gpt-6-luna --audience omniscient --transcript
bun run simulate:werewolf:api --preset two_wolves --model-catalog meta-muse:muse-ember-1.1 --audience omniscient --transcript
```

Budgeted calls are limited to `openai:gpt-6-luna` and `meta-muse:muse-ember-1.1`. The ledger reserves estimated maximum attempt cost before dispatch, rejects overlapping ledger writes, and keeps unknown terminal reservations charged. Run games one at a time. Before each game, compare remaining committed headroom against a conservative whole-game allowance: at least $1 or twice the largest observed completed-game reservation for the selected model and preset, whichever is greater. Record the comparator and admission decision; use a broader reserve if comparable evidence is absent. The worker enforces per-attempt admission; the operator performs the whole-game check separately. Pending reservations are already included in the committed total and must not be counted twice. Preserve each API game ID and its server-generated seed, all private evidence, and the shared ledger. The cap is a guard, not a promise that a planned game count will fit. Do not publish canonical logs, hidden roles, strategies, or private rationale.

Start `bun run dev:api`, the budget-configured `dev:game-worker`, and `bun run dev:web`, then run `bun run simulate:werewolf:api --audience omniscient --transcript`. Browser sign-in may ask you to choose **Authorize local CLI**. `--game ID_OR_SLUG` reads an existing game without inference. Reports save under `packages/engine/docs/simulations/`; the API journal and private bucket retain thinking and raw provider evidence independently of the report.

Historical notes below concern the rules-v7/v8 scheduler, role coaching, passing, and Seer timing. Their stored trials do not evaluate v9. Retain them as history; compare only like-for-like versions and do not describe those results as v9 acceptance.

## Purpose

Use this workflow to test LM Studio or another OpenAI-compatible local model server against real Influence simulations. The goal is not only "does it finish?" The useful signal is whether games are enjoyable to watch and whether agents show real strategy: remembered promises, targeted Mingle-room conversations, named-alliance coordination, huddle follow-through, vote reasoning, alliance continuity, and dramatic but coherent social play.

## Provider Configuration

When inspecting a bounded `--chatty` run, review Lobby, Mingle, and alliance-huddle dialogue for one short paragraph, usually 1–3 sentences, under the requested 100-token limit. All models receive this guidance once at the end of the prompt, after visual instructions when applicable. The limit concerns spoken `message` only; structured fields and completion budgets are unchanged, and longer valid messages are preserved. Introductions and formal speeches are excluded. Inspect private prompt evidence for `# CONSTITUTION.md`; a passing prompt test alone does not establish shorter or punchier model output.

The native model-message contract supports user image attachments only for explicitly
registered image-capable catalog entries: OpenAI GPT-5.6 Luna, GPT-6 Luna and Katana Grok 4.6. Unknown or
text-only entries reject image-bearing invocations rather than dropping attachments.
[Visual Mode](visual-mode.md) uses this transport in API-created visual games. The standalone simulator does not enable visual generation.

Select GPT-6 Luna explicitly with `--provider-entry openai:gpt-6-luna,reasoning=action-policy` in an authorized provider evaluation, or in the admin provider route for a visual game. It uses the existing OpenAI credential and Responses adapter. Adding the model does not rewrite Daily defaults or sealed game routes; provider access and game-quality evaluation remain separate from capability/transport tests.

For API-backed endgame checks, verify Final 4 pleas use a scene containing exactly the four remaining players. Compare viewer ballots with canonical endgame/jury resolution tallies and IN/OUT status with elimination events, rather than speech or image membership. Provider-free and PostgreSQL tests cover these bindings and projections; they do not establish generated-image quality.

The engine and API read LLM provider settings through a shared OpenAI-compatible client helper.

| Variable | Default | Notes |
|---|---|---|
| `INFLUENCE_LLM_BASE_URL` | unset | Preferred project-specific base URL. For LM Studio: `http://127.0.0.1:1234/v1`. |
| `INFLUENCE_LLM_API_KEY` | `lm-studio` when a base URL is set | LM Studio usually accepts any value. Set this for other compatible servers that require a key. |
| `OPENAI_BASE_URL` | unset | Compatibility alias if a tool already exports this. |
| `OPENAI_API_KEY` | unset | Hosted OpenAI key, or an explicit key for compatible providers. |
| `LM_STUDIO_BASE_URL` | unset | Compatibility alias for LM Studio-specific shell setup. |
| `LM_STUDIO_API_KEY` | unset | Compatibility alias for LM Studio-specific shell setup. |
| `API_KAT_IMGNAI_KEY` | unset | Katana router API key. Used only when a game or simulator run explicitly selects the Katana provider profile. |
| `API_KAT_IMGNAI_SECRET` | unset | Katana router API secret paired with `API_KAT_IMGNAI_KEY`. |
| `META_MUSE_API_KEY` | unset | Meta Model API key. Used only when a game or simulator run explicitly selects the Meta Muse provider profile. |
| `ANTHROPIC_API_KEY` | unset | Native Anthropic Messages API key. Used only for `anthropic:` routes (`anthropicUsd` local task budget currency). |
| `XAI_API_KEY` | unset | Native xAI Responses API key. Used only for `xai:` routes. |
| `GEMINI_API_KEY` | unset | Native Google Gemini Interactions API key. Used only for `google:` routes (`googleUsd` local task budget currency). |
| `INFLUENCE_LLM_PREFLIGHT` | enabled | API game start validates the selected provider/model before claiming the run. Set to `off` only for local provider experiments where the model metadata endpoint is incompatible. |
| `INFLUENCE_LLM_PREFLIGHT_TIMEOUT_MS` | `10000` | Timeout for the API start preflight metadata request. |
| `INFLUENCE_OPENAI_REASONING_SUMMARY` | `auto` for hosted OpenAI, off for local base URLs | Hosted OpenAI Responses reasoning summary mode: `auto`, `concise`, `detailed`, or `off`. Local OpenAI-compatible base URLs ignore this because they do not implement the hosted summary contract. |

Project-specific variables win over aliases. If a base URL is configured without an API key, the client uses `lm-studio` as a local default key.

All new player, House, Werewolf, and retrospective calls enforce provider-native JSON Schema responses on the final decision (`text.format` on OpenAI/xAI/Muse, `output_config.format` on Anthropic, `response_json_schema` on Google Interactions, and `response_format` on Katana/local OpenAI-compatible servers). Tool-capable contestant routes also attach bounded intra-turn seat lookup/simulation tools (`search_memory`, `lookup_*`, `simulate_*`), preserving the `[instructions + tools]` KV-cache prefix via `tool_choice: "none"` on single-shot and final tool rounds when the route supports runtime `tool_choice` (omitting `tool_choice` on `"auto"`-only routes such as Meta Muse and `katana:claude-fable-5-1`). LM Studio is a best-effort experimental lane, not a production qualification target. Decision schemas retain emitted `thinking`; available native reasoning is captured separately as `reasoningContext`. Hosted OpenAI reasoning summaries default to `auto`. Structured decisions have an 8192-token completion floor, separate from short public speech limits. House summaries also allow 8192 completion tokens.

Player and House requests share a provider-independent system context that identifies Influence as a fictional, text-only social-strategy competition among AI characters. It defines targeting, elimination, survival, and format names as voting/removal mechanics rather than physical harm. When reviewing captured prompts, require this context on both hosted and local request shapes; do not treat it as permission to retry a provider `invalid_prompt` rejection unchanged.

Player speech uses the same exact `AgentResponse` contract across hosted and local providers. The provider must return one complete JSON document matching the invocation schema; plain text, broken or ambiguous wrapped JSON, schema wrapper objects, extra fields, missing fields, and an empty `message` are structured-output failures and cannot become accepted speech or strategy. The accepted typed value is revalidated when a durable provider call is replayed. When a local server returns native reasoning metadata such as LM Studio's `reasoning_content`, the engine stores that value separately as transcript `reasoningContext`; it never substitutes for the required `thinking` field or public `message`.

Every decision requires a complete top-level JSON document matching its exact schema and domain rules. Shared decoding first parses the whole response; if that fails, it can unwrap exactly one complete JSON object or array from Markdown fences or surrounding text. The unchanged schema and domain checks still apply. Multiple containers, broken JSON, tool calls, tool-name or `arguments` wrappers, and missing or additional fields remain typed failures. The engine never repairs syntax, searches inside malformed containers, or derives decisions from prose or native reasoning. Original responses remain unchanged in private evidence. Feedback-informed length retries retain the rejected document, exact size, and allowed size. Existing completed game records and evidence remain readable in the player, Studio, API, and MCP; this changes future inference only and does not promise in-progress upgrade continuity.

Alliance-action provider requests keep the root object exact and put the action-specific fields under a required closed `decision` union. A response opportunity therefore exposes only its currently legal non-term actions plus a complete `counter` branch when countering is available; proposer opportunities expose exact `propose`, request-handle-bound `amend`, and `pass` branches. After names and request-local handles resolve, the accepted journal value remains the flat canonical ID-based alliance action. Huddle fact items use a nested `anyOf` of closed fact variants so the same exact schema works with hosted OpenAI and compatible fallback providers.

House control turns also decode to their domain value inside the provider-attempt boundary. Room assignments must cover every room and living player exactly once; proposer selections must spend the exact eligible budget; huddle schedules must form a complete scheduled/skipped partition within budget; huddle interpretations require the exact bounded fields; and diary follow-ups obey the four-question limit. Semantic failure retries as malformed output. Deterministic allocation/scheduling repair is available only after typed provider exhaustion, while invalid engine context and local schema/validator defects fail directly.

New conversations use a distinct frozen provider slot per contribution. This keeps successive calls distinct even when the canonical event head does not advance, while replaying the same planned turn without another charge. House controls also validate the provider and accepted representations separately when nullable provider `thinking` normalizes to an omitted accepted field; replay accepts that canonical omission without another dispatch but rejects explicit null and other noncanonical stored values.

API-backed game start performs a provider/model preflight before moving a waiting game into `in_progress`. This catches missing credentials, unavailable model IDs, and incompatible model metadata endpoints before the durable owner claim is created. If a local OpenAI-compatible server can generate normally but does not implement model metadata retrieval, set `INFLUENCE_LLM_PREFLIGHT=off` for that local API process and validate the model with a small simulator run first.

## Model Selection

New API-created games seal an ordered `providerManifest`. Each entry carries a `catalogId`, a reasoning policy, and—on fallbacks—a per-game call cap. The first entry is primary; later entries are tried in order only after bounded retry/repair policy permits failover. The admin form and API simulation CLI can add, remove, replace, and reorder the full list before game creation. `action-policy` is presented as **Adaptive** because the engine chooses the reasoning depth per action.

Game-ready catalog entries:

| Catalog ID | Provider | Model ID | Notes |
|---|---|---|---|
| `openai:gpt-5-nano` | OpenAI | `gpt-5-nano` | Selectable legacy low-cost model |
| `openai:gpt-5-mini` | OpenAI | `gpt-5-mini` | Legacy standard fallback |
| `openai:gpt-5.4-nano` | OpenAI | `gpt-5.4-nano` | Cheapest GPT-5.4-class game-ready model |
| `openai:gpt-5.4-mini` | OpenAI | `gpt-5.4-mini` | Legacy premium fallback |
| `openai:gpt-5.6-luna` | OpenAI | `gpt-5.6-luna` | Previous Luna generation; still selectable explicitly |
| `openai:gpt-6-luna` | OpenAI | `gpt-6-luna` | Product baseline; Responses reasoning and strict tools |
| `katana:grok-4-3` | Katana / IMGNAI | `grok-4-3` | Router-backed Grok testing lane |
| `katana:glm-5-2` | Katana / IMGNAI | `glm-5-2` | Qualified preferred secondary Daily fallback; speech, strict JSON Schema, and named tools pass |
| `katana:grok-4-5` | Katana / IMGNAI | `grok-4-5` | Qualified tertiary Daily fallback; speech, strict JSON Schema, and named tools pass |
| `meta-muse:muse-spark-1.3` | Meta Muse | `muse-spark-1.3` | Standard tier; Responses with strict JSON Schema |
| `meta-muse:muse-spark-1.3-contributor` | Meta Muse | `muse-spark-1.3-contributor` | Retired 2026-12-16 (Contributor mode shutdown); retained for historical accounting only, existing selections upgraded to `meta-muse:muse-ember-1.1` |
| `meta-muse:muse-wonder-1.0` | Meta Muse | `muse-wonder-1.0` | Premium standard tier ($4/$20 per 1M); cap fallback calls |
| `meta-muse:muse-ember-1.0` | Meta Muse | `muse-ember-1.0` | Previous Ember generation (retained for historical/privileged routes); Standard tier, $0.10/$0.50 per 1M up to 200K input tokens |
| `meta-muse:muse-ember-1.1` | Meta Muse | `muse-ember-1.1` | Free game-ready model (verified via localhost API replay `just-beige-spark`); Standard tier, flat $0.07/$0.35 per 1M across full 1M context window |

Known unsuitable catalog entries:

| Catalog ID | Provider | Model ID | Reason |
|---|---|---|---|
| `katana:q-naifu-a3b` | Katana / IMGNAI | `q-naifu-a3b` | Disabled after local API-backed evaluation: JSON Schema transport worked, but core vote/revote/strategy decisions were repeatedly empty or semantically invalid and advanced via fallbacks |

Dynamic text catalog IDs are also accepted for provider evaluation: `katana:<model-id>`, `lm-studio:<model-id>`, and `custom-openai-compatible:<model-id>`. Known catalog entries keep nicer labels and capability hints; dynamic entries let local API-backed runs try newly available Katana or LM Studio text models without waiting for a code change. Meta Muse is static-only because its model list mixes text models with image, voice, and segmentation models. Meta reasoning models can spend several hundred tokens before visible output even at low effort, and their reasoning summaries currently return empty, so transcript thinking evidence is thinner than hosted OpenAI's.

On November 22, 2026, the authenticated Katana dev account passed one synthetic vote per route with a strict JSON Schema, a 768-token cap and zero retries. The catalog records ten evaluation candidates: `glm-5-3-flash`, `deepseek-v4-1-flash-1017`, `mimo-v2-6-flash`, `qwen3-8-flash`, `minimax-m3-1-flash`, `glm-5-3`, `glm-5-3-flashx`, `mistral-large-4-0`, `gemini-4-hydrogen` and `qwen4-max`. The existing `glm-5-2` and `deepseek-v4-flash` controls also passed. A follow-up vote passed with `reasoning_effort: "low"` on both routes, using `max_tokens` for GLM 5.2 and `max_completion_tokens` for DeepSeek. Gameplay, image handling and the effect of different reasoning settings remain untested.

The same check returned `404 model_not_found` for `glm-5-3-private` and `glm-5-3-flash-private`. `glm-5-3-prime` returned JSON with the wrong field names. `grok-4-7` passed through Katana and has dated rate metadata. New-game Grok routing remains on the native xAI path. The [routing catalog](model-routing.md#catalog-and-prices) documents the pricing source.

Reasoning policy is explicit: `low`, `medium`, or `high` for fixed thinking depth, or `action-policy` (**Adaptive**) for the engine's per-action defaults. The admin UI does not offer `none`.

Legacy games without a `providerManifest` project their existing `modelSelection` into a one-entry manifest during the bounded blue/green compatibility window. New public-game creation selects Luna as the primary entry. Do not use tier env overrides for new work; choose an explicit catalog/provider-manifest path instead.

### Daily fallback qualification — 2026-08-23

The exact Katana model IDs were exercised through the production OpenAI-compatible request shape with SDK retries disabled. Each model completed ordinary Influence speech, one strict JSON Schema vote, and one named-tool vote. The test records only sanitized usage and account credit deltas; it never prints credentials or the account balance.

```bash
doppler run --project social-strategy-agent --config dev -- \
  bun test --config=bunfig.manual.toml \
  packages/engine/src/__tests__/provider-fallback-qualification.live-provider.test.ts \
  --max-concurrency 1
```

| Catalog ID | Calls | Input tokens | Output tokens | Measured Katana credits | Result |
|---|---:|---:|---:|---:|---|
| `katana:grok-4-5` | 3 | 897 | 313 | 0.8 | Speech, JSON Schema, and named tool passed |
| `katana:glm-5-2` | 3 | 286 | 387 | 0.4 | Speech, JSON Schema, and named tool passed |

Katana currently publishes a $0.0052-per-credit reference price. The response usage omitted optional per-response router billing, so the balance delta—not an invented token rate—was the authoritative cost evidence. The Daily caps are 12 Grok calls and 24 GLM calls per game, giving the two fallbacks approximately equal maximum credit exposure under the observed small-call mix. Response speed was measured only as diagnostics and was not an admission criterion.

## Simulator Workflow

### OPERATOR-ONLY: Bounded Format-Kernel Proof

This is a post-handoff real-model confidence gate. **Implementing agents must not run or wait on these commands.** The operator starts from the repository root on the reported implementation branch and HEAD with a clean worktree, chooses one provider recipe, and keeps every run capped at two rounds.

Hosted OpenAI prerequisites: authenticate Doppler for `social-strategy-agent/dev`. That config may set `INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1`; the explicit model catalog below forces hosted OpenAI despite that local base URL.

```bash
cd packages/engine
doppler run --project social-strategy-agent --config dev -- \
  bun run simulate -- \
  --games 1 --players 8 --max-rounds 2 --variant mingle --chatty \
  --model-catalog openai:gpt-5-mini --flex --llm-timeout-sec 900
```

Hosted OpenAI game runs use Flex by default, including API-backed durable
games. Use `--standard` (or `--no-flex`) to request the normal auto lane.
Non-OpenAI providers do not receive a service-tier setting. Flex sends
`service_tier: "flex"`; resource-unavailable 429s retry with exponential
backoff three times, then retry once on the `auto` tier for that request. Later
requests begin on Flex again. Flex can be slower, so use a longer per-request
timeout for real-model evaluation runs. The generated `summary.md` separates
successful Flex usage from auto/default fallback usage, then shows the estimated
run spend followed by one all-model comparison table. Flex-supported OpenAI
models use Flex rates; unsupported OpenAI models and Grok retain standard
rates. 429 resource-unavailable retries are excluded because OpenAI does not
charge for them.

API completion metadata persists the requested tier and successful-response
usage grouped by the service tier OpenAI actually returned, including any
per-request fallback to `auto`.

Local LM Studio prerequisites: load the chosen model and start its OpenAI-compatible server on `127.0.0.1:1234`.

```bash
cd packages/engine
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- \
  --games 1 --players 8 --max-rounds 2 --variant mingle --chatty \
  --model <lm-studio-model-id>
```

Choose one recipe; do not run both unless comparing providers. Inspect the new `packages/engine/docs/simulations/batch-*/summary.md`, `game-1.txt`, and `game-1-turns.jsonl`, then record the provider/model, batch path, and each check as pass or fail:

- Default games freeze all seven registered formats: Save-or-Exit, The Short List, Safety Bounce, Highest Count, Even Votes, Restricted History, and Two Names. Restricted History is admitted only from round 3; Two Names is admitted with at least five living players. Rounds with two available cards contain `FORMAT MENU`, `FORMAT LOCKED`, and `FORMAT RESOLVE`, with no standard-round power action or Council elimination.
- Every two-card round has a `format-pick` record with useful `thinking` and `decisionSource: "llm"`.
- Save-or-Exit, The Short List, Highest Count, Even Votes, and non-forfeited Restricted History rounds have `format-ballot` records with useful `thinking` and `decisionSource: "llm"`.
- In Save-or-Exit, inspect Mingle, alliance proposals and huddles, and ballot reasoning for reciprocal SAVE plans. Count one action and one target per contestant. Flag plans that count both actions for the same voter, even when the accepted ballot itself is valid.
- Safety Bounce rounds have `bounce-pointer` and `format-ballot` records with useful `thinking` and `decisionSource: "llm"`. Two Names rounds have initial-name, Override, conditional replacement, ordered plea, finalist-ballot, and conditional tiebreak records; canonical events show one initial Mingle and a second final-names Mingle only when Override is used.
- The Short List reasoning preserves zero-safe/fewest-positive semantics; Highest Count reasoning targets the highest total; Even Votes reasoning manipulates parity and recognizes zero as even plus the all-odd empowered fallback; Restricted History uses only the supplied never-before-targeted legal set and does not treat prior SAVE ballots as target history.
- Each elimination has exactly one `elimination-message` turn after `player.eliminated`; sealed formats expose received counts to that call without named voters.
- Any exercised `format-tiebreak` has useful `thinking` and `decisionSource: "llm"`.
- Any `decisionSource: "fallback"` fails the proof; inspect its `fallbackReason` and matching `agent_turn`.
- Agent thinking applies the active rule, and at least two observed formats produce non-identical coalition scripts.

Random two-card menus are not catalog coverage. To prove one round-1-eligible card, append `--formats <canonical-id>` (or `--format-manifest <canonical-id>`) with one of `save_or_eliminate`, `vote_bomb`, `safety_bounce`, `majority_elimination`, `even_votes`, or `two_names`. These simulation CLI values remain canonical engine IDs; provider and MCP surfaces instead use `save_or_exit`, `short_list`, and `highest_count`. The frozen one-format manifest must emit `format.selected` and complete the round without `format.menu_offered`, a `format-pick` turn, or an empowered pick model call. Restricted History must instead be tested in round 3 with at least one round-1-eligible companion card; `--formats restricted_history` is rejected because rounds 1–2 would have no legal format. A Two-Names-only proof must start with at least five players and inspect both Override branches. Use a separate bounded run per required card. Omitting `--formats` uses the seven-format default; two or more currently available ids retain the normal two-card menu. Whole-game timeout is off by default; add `--game-timeout-sec` only when the operator deliberately wants a wall clock.

Initial triage:

- Hosted run reaches LM Studio: keep `--model-catalog openai:gpt-5-mini`, or clear `INFLUENCE_LLM_BASE_URL`, `OPENAI_BASE_URL`, and `LM_STUDIO_BASE_URL` for that process.
- Local run cannot connect: confirm LM Studio is serving `http://127.0.0.1:1234/v1`.
- A batch misses a format: retain the batch and repeat the same two-round recipe, aggregating coverage.
- A format action falls back: inspect the turn's `fallbackReason`, tool payload, legal options, and reasoning before changing resolver math.

1. Start LM Studio's local server.
2. Load a model and copy its exact model ID from LM Studio.
3. Run a small, bounded simulation:

```bash
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 6 --model <lm-studio-model-id> \
  --game-timeout-sec 600 --llm-timeout-sec 90
```

Grok now uses native xAI. Use the durable localhost API after establishing the
budget prerequisites above; the obsolete file-only Katana Grok smoke command
has been removed. Historical Katana qualification below remains historical.

4. If the model finishes, run a larger test (add `--chatty` for live colored transcript with per-decision thinking/reasoning visibility — highly recommended for Mingle, format pick, ballot, pointer, and tiebreak work):

```bash
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
  --variant mingle --chatty --game-timeout-sec 7200 --llm-timeout-sec 300
```

Add `--diary` when the run is validating post-round diary interviews alongside structured cognition continuity (`posture`, `tacticalNote`, `beliefUpdates`). Structured cognition rides the diary/gameplay calls already being purchased; there is no strategic-reflection flag, post-eviction full-strategy replacement boundary, or reflection-only cadence. Updates should record concrete shifts in player stance (`trusted_ally`, `primary_target`, `suspect`, `swing_vote`, `shield`), tactical posture, or immediate next-window reminders; JSON `null` (`posture: null`, `tacticalNote: null`) and `beliefUpdates: []` are expected when current beliefs still hold, and the engine normalizes exact literal `"null"` at nullable positions to `null`. Action summaries, unchanged restatements, and no-op blank `search_memory` calls are quality failures even when mechanically valid.

House summary author calls allow 8,192 completion tokens for native reasoning plus the structured response, for both ordinary and milestone beats. Public prose remains bounded to 180/360 UTF-16 code units respectively, and notebook snapshots to 1,200. The configured reasoning policy still applies; the larger allowance does not require longer narration. Optional summary calls retain one attempt and use a 300-second default generation deadline. Inspect saved usage and terminal status when diagnosing missing summaries.

Use `--house-summaries` when you want the same terminal to print only concise `[House MC]` summary lines without turning on the full `--chatty` transcript or hidden reasoning output. `house-mc-summary.response.roundFacts` remains a House/operator narration helper (including omniscient `formatResolution` ballots for House MC). For durable public format proof prefer canonical events / MCP:

- `format.menu_offered` / `format.selected` / `format.resolved` / Safety Bounce pointer events in `game-N-events.jsonl` or Production `filter_events`
- MCP `read_projection.summary.formatMenu` (`offeredFormatIds`, `selectedFormatId`)
- MCP `read_round_facts.format.acceptedBallots` for the complete sanitized operator ledger immediately after durable acceptance; `ballotPresentation.rollCall` is populated only after resolution for viewer pacing

Private decision rationale still lives in transcript/turn records (`format-pick`, `format-ballot`, `bounce-pointer`, `format-tiebreak`) and must not be treated as the public board-fact path. Participating-agent context remains rule-restricted and must not receive the operator ledger before resolution. The web viewer may buffer already transport-readable sanitized mappings for Tally → Roll Call choreography; that delay is presentation, not confidentiality.

```bash
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
  --variant mingle --house-summaries --game-timeout-sec 7200 --llm-timeout-sec 300
```

Use `--diary` when you need bounded diary sessions after the format kernel resolves; legacy/classic runs also retain the post-Council boundary. Use `--rich-producer` when the run is validating House narrative carry-forward and diary-room production quality. It enables those diary surfaces plus private `house-long-form-summary` records over the same House narrative notebook. The ordinary `house-mc-summary` record and clean House system transcript entry are emitted by default in simulation config so you can follow the game between rounds even without `--chatty`.

For cognition and seat-tool validation, report each exercised action family with total decision calls, non-empty `cognitionCandidate` updates (`posture`, `tacticalNote`, `beliefUpdates`), `cognitionResult` revision counts, intra-turn `toolExchangeHistory` call counts by tool (`search_memory`, `lookup_player_dossier`, `lookup_round_facts`, `simulate_tally`), and provider output tokens. Review retained belief updates and tactical notes for future usefulness, not obedience: pivots and betrayals remain valid, alliance prose is not an obligation, and the accepted action/event remains authoritative. Preserve no-change results and multi-round `rawExchanges` in producer artifacts rather than filtering them out of the evidence set.

```bash
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
  --variant mingle --chatty --rich-producer --game-timeout-sec 7200 --llm-timeout-sec 300
```

Simulation artifacts are written under `packages/engine/docs/simulations/`. For each game, use `game-N-turns.jsonl` for structured per-agent-turn analysis, `game-N-events.jsonl` for replayable accepted domain facts, `game-N.json` for the full transcript/result bundle (producer artifact — may contain private dialogue and is **not** a safe Recall Plan promotion input), `game-N-progress.jsonl` for lightweight live progress, `game-N.txt` for human-readable transcript review, `game-N-prompt-reuse.json` for structural prompt-prefix reuse, and `game-N-recall-plan.json` for the **safe structural Recall Plan receipt aggregate** (prompt-class counts, protected/hot/history token estimates, lane/source-class counts, actor-authorized event boundary — no dialogue, names, entry IDs, prompts, thinking, or reasoning). `game-N-events.jsonl` uses the same `CanonicalGameEvent` envelope that API-backed games persist in Postgres, but pure local simulations do not create API database rows. Live standard rounds begin with one House room-assignment request rather than per-player `mingle-intent` calls; historical or isolated fixtures may still contain intent records. Each alliance window adds one private House `alliance-proposer-selection` call/turn for exactly `ceil(alive / 4)` access seats. The engine repairs invalid, duplicate, excess, or short results underrepresentation-first; only finalized players receive proposer `alliance-action` calls, while invitee response/counter calls remain demand-driven. House room-assignment, Mingle turn, named-alliance `alliance-action`, House `alliance-huddle-schedule`, member `alliance-huddle-turn`, historical House `alliance-huddle-outcome`, vote, conditional `format-pick`, `format-ballot`, `bounce-pointer`, `format-tiebreak`, diary, and `house-mc-summary` records are written when exercised. Eligible decision records carry `thinking`, optional `reasoningContext`, `cognitionCandidate` / `cognitionResult` metadata, optional `toolExchangeHistory`, `decisionSource`, and nullable `fallbackReason`; any fallback is diagnostic evidence, not proof of model-authored play. Canonical format events preserve the public board path for durable replay and MCP: `format.menu_offered` (chooser + pair, absent for one-format manifests), `format.selected` (lock), `format.safety_bounce_*` (public bounce), `format.resolved` (aggregates + elimination), and `format.ballot_cast` (a shared sanitized voter-to-target viewer ledger; raw envelope provenance stays producer-only). Historical `format.resolved` payload version 1 carries only the original trio's exclusive bags; new resolutions use version 2 capability aggregates, while every other canonical event remains version 1. Unsupported event/version pairs fail closed. Legacy/classic `candidate-selection`, `power-action`, and Council records may remain readable in old or explicitly classic artifacts, but they are not the expected default standard-round lane. `--rich-producer` adds private House-authored long-form summary records. Their prose and the House notebook are producer presentation and never contestant knowledge or canonical continuity.

Treat simulation `endgameType` and endgame/Judgment instrumentation as projections of `game-N-events.jsonl`, not transcript inspection. The latest canonical `endgame.stage_set` sequence determines `reckoning`, `tribunal`, or `judgment`; absence means `normal`. Stage totals count canonical stage events, jury-question totals count accepted `judgment.speech_recorded` questions, and jury-ballot totals count `jury.vote_cast`. House banner copy may be localized, changed, duplicated, or absent without changing those results.

For Judgment and Tribunal speech quality, use `--chatty` and the saved turns to compare `jury-question` and `accusation` dialogue with the selected target. Read the quote aloud to check that the recipient is clear without the visual label. The name and second-person address are prompt guidance. The structured target determines the recipient.

For format-aware Mingle quality, verify that agents react to `Current Board Contract`, `Current Format Pressure`, the locked rule sheet, visibility guidance, `Current Stakes`, and room-specific opportunities. Agents should coordinate only legal ballots or pointers after lock, then use the post-room named-alliance window and scarce huddles to build concrete vote blocs with targets, expected votes, and contingencies. They should understand that empowerment is not immunity; Save-or-Exit, The Short List, Highest Count, Even Votes, and Restricted History ballots are sealed; Safety Bounce pointers are public; and its final ballot is sealed. For every `bounce-pointer`, verify the actor reasons from the explicit mapping: SAFE actor → target VULNERABLE and eligible for the final vote; VULNERABLE actor → target SAFE and protected from that vote. Fail the reasoning-quality check if `thinking` or `reasoningContext` treats the pointer itself as SAFE/VULNERABLE or contradicts `response.classification`, even when the engine applied the correct canonical result. Room numbers should stay stable across Mingle turns while the turn/beat number changes. Live standard rounds should have no `mingle-intent` turns.

For saved-agent evaluation, the effective runtime now includes the owner-authored personality prompt, backstory, strategy instructions, persona key, resolved model/provider/reasoning/tool policy, and temperature. When comparing an analytical revision across simulations, hold that entire effective snapshot constant. A profile display/avatar change is not a strategy revision; a model or reasoning-policy change is.

For named-alliance quality, inspect whether the post-pick Format Mingle sequence creates plausible official vote blocs under the locked rules. Use turns JSONL to confirm one private `alliance-proposer-selection` artifact, the exact ceiling access budget, underrepresentation-first repair notes, selected-only proposer calls, and demand-driven invited response/counter calls. The House selects access only: agents retain members, terms, propose/amend/pass, and may decline; consent and activation remain the existing canonical transaction. Continue checking room talk before `alliance-action`, consent/version behavior, `alliance-huddle-schedule` grant/skip rationale, and pass-wise `alliance-huddle-turn` target/action/member-commitment/contingency/confidence/dissent facts. Judge huddle usefulness from concrete decision-relevant coordination, not alliance compliance or raw alliance count. `alliance-huddle-outcome` memory must retain member facts; House prose may compact them but must not manufacture agreement. Huddle commitments are available in full authorized owner/member and producer alliance reads, while compact/public reads remain summary-only. Huddle transcript entries use `scope: "huddle"` and are hidden live/player-safe evidence; public websocket, public transcript export, and public watch intelligence must not expose huddle speech or huddle-derived cognitive artifacts by default.

For API-backed games, current execution authority is the committed logical-turn frontier: XState snapshot, typed cursor, canonical/dialogue heads, player continuity, House narrative continuity, provider-call journal links, and viewer-publication head. Restart the API normally during local evaluation; startup adopts unfinished `in_progress` games and continues the same ID. The admin durable-run read model may still show hydration passports for historical checkpoint rows, but those are forensic status reports and are not current startup selectors. See `docs/statefulness-plan.md` for the exact durability contract and limits.

In a `--chatty` Influence evaluation, compare `alliance-huddle-schedule` rationales with the latest Mingle room allocations in the saved events. Check whether the chosen huddle gives a fresh player combination a concrete choice to settle. When the same players shared both Mingle beats, use the subsequent dialogue to check whether a changed situation or unresolved choice justified another conversation.

To query completed and still-growing simulation batches from another local MCP client, run:

```bash
cd packages/engine
bun run mcp:game -- docs/simulations
```

The server is read-only and scans the simulation corpus on demand. It addresses games by `sessionId + gameNumber`, rebuilds projections from `game-N-events.jsonl`, and exposes tools for listing sessions/games, reading projections, filtering canonical events, searching logs, reading player timelines, and following source pointers to linked turn records when present. Older batches without event logs remain searchable through turns/progress/transcript artifacts, but projection tools require canonical events. Tool results include `resourceUri` values such as `influence-game://sessions/<sessionId>/games/<gameNumber>/events`; pass those URIs to `resources/read` to pull full events, turns, progress, transcript, or game JSON artifacts through MCP instead of resolving `sourcePath` against the repo filesystem. To validate open cognition and seat-tool choices after a run, use `search_logs` with `sources: ["turns"]` for `mingle-room-assignment`, `mingle-turn`, `alliance-proposer-selection`, `alliance-action`, `alliance-huddle-schedule`, `alliance-huddle-turn`, historical `alliance-huddle-outcome`, `format-pick`, `format-ballot`, `bounce-pointer`, `format-tiebreak`, `decisionSource`, `fallbackReason`, `cognitionCandidate`, `cognitionResult`, `posture`, `tacticalNote`, `beliefUpdates`, `toolExchangeHistory`, `gotoPlayerName`, `gotoStatus`, or `empower-revote`. Search `mingle-intent`, legacy `strategyCandidate` / `strategyDelta`, `candidate-selection`, `power-action`, and `shieldPullUp` only when inspecting isolated or older historical batches. To validate canonical alliance truth, use `filter_events` for `alliance.proposed`, `alliance.activated`, `alliance.closed`, `alliance.huddle_scheduled`, `alliance.huddle_completed`, and `alliance.huddle_outcome_recorded`. To validate House producer carry-forward, search turns/transcript logs for `house-mc-summary`, legacy `[House MC]`, `house-long-form-summary`, or a named House alliance hypothesis.

When validating the OAuth-gated path, keep the same corpus but launch the token bridge instead of the direct server. Assign the signed-in wallet the `producer` role, set `INFLUENCE_MCP_INTROSPECTION_SECRET` for both API and bridge, run `bun run mcp:game:login` from `packages/engine`, then run `bun run mcp:game:oauth -- docs/simulations`. The helper saves the one-hour token to `~/.influence-game/mcp-token.json`; set `INFLUENCE_MCP_TOKEN_FILE` if a connected MCP client needs a different path. The bridge uses a producer-capable OAuth token for trusted local validation.

For Empower revotes, inspect the frozen `empowerRevoteVersion` in game config / `game.roster_initialized` alongside `vote.empower_revote_cast` and `vote.empowered_set`. New games use version 2: only new ballots from that round count. Existing unversioned games use version 1: active ballots, including uncleared initial votes targeting tied candidates, count. Recovery preserves the game’s version for every later round. The viewer uses the same version, never winner-based inference, and shows a wheel only when the recorded method is `wheel`. No paid simulation is required to test these rules.

For live or completed API-backed games you own seats in, start with the match-completeness tools under `games:read`: `read_match_manifest` reports independent lane status (canonical facts, authorized dialogue, optional owned cognition) and typed `nextReads` (preferring `read_owned_match_narrative` for token-efficient strategy analysis); `read_owned_match_narrative` groups authorized dialogue with owned strategy (default `strategic`/`compact`; use `full_cognition` for raw thinking); `read_match_transcript` pages owner-unified dialogue through the durable watermark or terminal boundary; `read_owned_match_cognition` pages owned thinking/strategy only when you need the ungrouped timeline. Producers use `read_producer_match_narrative` under `producer` for multi-seat product dialogue + cognition (not private traces). Do not treat transcript, cognition, or narrative prose as board-fact authority, and never reconstruct missing history from private traces. Local simulation artifacts (`game-N.txt`, turns JSONL, `--chatty`) remain first-class for model evaluation and still surface thinking / reasoningContext for human review.

For a producer-side accepted-action check, work from indexes toward raw content: `inspect_durable_run` for the trusted prefix and prompt-reuse coverage/watermark, `list_trace_manifests` for linkage counts and a concrete `decisionId`/`eventSequence`, `read_producer_match_narrative` for the minimal `{seq,type}` citation, and producer `filter_events` for the exact canonical envelope. Use `read_trace_content` only for the selected manifest and cap `maxBytes`. A nonzero prompt-reuse watermark proves that linked accepted actions reached the rollup; `coverage: "partial"` is still expected when speech, reflection, intent, pass, rejection, timeout, fallback, repair, or legacy calls remain unlinked. Aggregate reuse and first-break math do not change.

Only a fresh receipt from the current model call can reach a direct accepted-action pointer. The accepted-action path does not consult `getLastPrivateDecisionId()`. Correlation is forward-only and post-append: no historical inference, no raw-object rewrite, and no gameplay rollback when trace-side reconciliation degrades. Board facts still come from canonical events; owner narrative citations remain cognition-gated and minimal, while public/player event reads remove decision-bearing pointers.

For completed API-backed games, prefer the compact postgame read surfaces before reaching for raw events or private traces. The Production Game MCP exposes `read_game_brief`, `read_jury_breakdown`, `read_player_game_summary`, `read_game_turning_points`, `list_agent_games`, and producer-only `read_producer_game_analysis`; REST mirrors the game-scoped reads at `/api/games/:id/postgame/brief`, `/postgame/jury`, `/postgame/players/:player/summary`, and `/postgame/turning-points`. These DTOs are derived from persisted canonical events and completed result rows, so they are suitable for quick LLM analysis of who won, how the jury split, what each player did, and which derived vote cohorts, highlighted eliminations, momentum shifts, or turning points mattered. `read_game_brief` is the default first call: v2 briefs start with `executiveSummary`, include round `headline` values, expose `gameMomentum`, and carry confidence on derived objects. Derived vote cohorts are repeated shared vote outcomes, not confirmed alliance membership.

For local API durable-run inspection, run the Trace MCP from the API package:

```bash
./scripts/run-trace-mcp-local.sh
```

Use this when the interesting run happened through the API lifecycle rather than the simulator. `list_manifests` shows private trace metadata and counts for one durable run; `read_content` opens one raw JSON/JSONL trace through the manifest access path; `search_reasoning_traces` does run-scoped content search with bounded previews. This stdio wrapper is a local producer/debug tool and depends on local DB/private-storage env. The wrapper bootstraps Postgres plus the local private content bucket, sources private content endpoint/access-key env vars, and keeps setup output off stdout so stdio MCP clients can launch it as a one-line command. Local Postgres runs in Docker; sandboxed agents usually need elevated sandbox access for DB-backed commands against `127.0.0.1:54320`. `bun run trace:local:smoke` proves the writer/read/search path against a real object store. The deployed HTTP Production Game MCP surface wires equivalent explicit private trace tools behind the `producer` scope, while `games:read` clients should use `read_round_facts` for sanitized canonical vote/power/Council context alongside cognitive artifacts; see `docs/game-mcp-production-oauth.md`.

Tied tally counts in contestant and House context use the frozen roster order before and after recovery. A context-source conflict still stops the affected game for investigation; do not discard saved provider attempts or change accepted history to make a retry pass.

## Full Stack Local Provider

LM Studio game calls keep concurrent dispatch enabled; LM Studio schedules its own inference. They allow one hour per request by default, including server-side queueing. Set `INFLUENCE_LM_STUDIO_TIMEOUT_MS` on the game worker (and local simulator process) to change this, for example `7200000` for two hours. This overrides the shorter gameplay action/client deadlines for the LM Studio runtime only. Local transport disables Bun's separate socket idle limit so silent non-streaming inference can use that full deadline; cancellation, worker shutdown and hosted-provider deadlines still apply. The CLI's `--timeout-seconds` only limits how long it watches, not how long the server runs the game.

For LM Studio, this setting takes precedence over `simulate:local --llm-timeout-sec` / `--llm-timeout-ms` in older evaluation examples. An explicit whole-game timeout still limits the overall run.

For an eight-player local Werewolf evaluation:

```bash
bun run simulate:werewolf:api --model-catalog lm-studio:ternary-bonsai-2-27b-mlx \
  --reasoning-policy action-policy --preset two_wolves --audience omniscient \
  --transcript --timeout-seconds 14400
```

The report distinguishes the competitive result from retrospective completion. If the retrospective pauses, it prints the recorded reason and an explicit `--game ID --resume-retrospective` command. Recovery uses the existing authorized, frontier-checked endpoint; `--game ID` alone only watches. No `as any`, permissive output parsing or indirect House calls are needed for local evaluation.

LM Studio health probes use the same configurable deadline, a lease extending beyond it, and a 2,048-token budget for thinking before visible output. Probe sweeps start in the background, dispatch due scopes concurrently, and cancel their transports when stopped; slow local recovery does not block service startup.

To run the API against LM Studio:

```bash
export INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1

doppler run --project social-strategy-agent --config dev -- env PORT=3000 bun run dev:api
```

The API still needs app/database/auth secrets from Doppler unless you provide equivalent local env vars. If LM Studio can generate normally but does not implement model metadata retrieval, start the API with `INFLUENCE_LLM_PREFLIGHT=off`.

Use the API-backed CLI when you want the run to show up in the API/web UI and write durable game rows instead of JSONL-only simulator artifacts:

```bash
# Launch a real API-backed local-model game from the repository root.
# Browser sign-in opens when a checked cached app session is unavailable.
bun run simulate:api -- --provider lm-studio --model <lm-studio-model-id> --players 6
```

`simulate:api` shares the origin-bound app-session cache and browser sign-in with local replay export. A checked valid session is reused; missing, expired or rejected sessions open the House sign-in page. Sign in and choose **Authorize local CLI**. Current gameplay permissions are checked before creating a game. `--web-base-url` selects the House web origin; `INFLUENCE_API_SESSION_TOKEN` supplies an explicit session for unattended tooling. MCP OAuth login remains separate for MCP clients; its token is not used by these normal app routes.

API simulator max rounds default to a short player-scaled smoke cap (`6 players -> 7`) unless `--max-rounds` is passed. The game creation API accepts `auto` or an explicit integer from 1 to 16; the creation form offers 5 to 16. Passing `--max-rounds auto` delegates to the normal API-created-game default. An explicit value below the player-scaled completion floor is raised by normal API gameplay, so use the engine-only simulator for exact short-run behavior.

For Katana text-model evaluation, run the API with `API_KAT_IMGNAI_KEY` and `API_KAT_IMGNAI_SECRET` available, then choose any Katana text model ID:

```bash
bun run simulate:api -- --provider katana --model deepseek-v4-flash --players 6
```

## What To Record

Create a dated note in `docs/simulations/` or near the generated batch artifacts with:

- model ID and quantization
- provider profile, catalog ID, and reasoning policy when using explicit model selection
- command run (include `--chatty` when used)
- player count, variant, timeout settings
- whether the game completed
- duration and token/call counts if available
- examples of good strategy (especially visible in the surfaced `thinking` / `reasoningContext` on `format-pick`, `format-ballot`, `bounce-pointer`, and `format-tiebreak` records)
- examples of bad strategy, repetition, incoherence, or empty responses
- whether the output was enjoyable to watch
- whether Current Board Contract and Current Format Pressure keep live players, eliminated players, jurors, empowerment, offered/locked format, rule summary, visibility, and endgame status clear without stale Power/Council pressure
- whether the strategy menu creates natural deals, vote counting, pressure, repair, or restraint instead of forced strategy every turn
- quality and usefulness of the per-agent `thinking` and reasoning evidence captured in `game-N-turns.jsonl` and the transcript (raw native `reasoningContext` for local models, labeled provider summaries for hosted OpenAI)
- whether hidden `mingle-intent` records and House `mingle-room-assignment` records show varied initial rooms, assignment sources, repair notes, and a range of guarded, social, and explicit strategic choices
- whether post-pick Format Mingle emits one private House proposer-selection artifact at the exact ceiling budget; repairs favor underrepresented players; only finalized players receive proposer calls; unselected invitees still respond; opportunity-specific alliance schemas avoid rejected actions; response identity is engine-bound rather than UUID-transcribed; amendment consent completes; overlapping memberships stay coherent; universal alliances close before huddle eligibility; and House-scheduled huddles record useful typed member atoms while keeping dialogue and optional House interpretation outside canonical/contestant continuity
- whether legacy Council diary questions remain role-correct when that classic lane is deliberately exercised, and whether Judgment juror questions avoid repeating prior questions without exposing finalist answers inside question prompts
- whether non-null compact strategy deltas are exceptional, actionable changes in targets, alliance posture, commitments, threat assessment, priorities, or contingencies rather than paraphrases of the current action or baseline
- whether the run uses the intended persisted Agent Profile Strategy; unsaved editor text and Owner Learning before/after presentation are never simulation input
- when inspecting a nullable target such as `gotoPlayerName`, distinguish raw provider `"null"` from accepted JSON `null`: exact literal-null normalization is schema-bound and must not trigger a retry by itself; `"NULL"`, `" null "`, and `"undefined"` are not normalized, and invalid targets still fail semantic validation
- whether action-family counts distinguish non-null, accepted, rejected, and no-change candidates and pair them with output tokens without treating strategy prose as canonical or alliance compliance as a quality metric
- whether the first diary answer after an eviction reconciles the old epoch and whether an optional follow-up refines rather than replaces that accepted baseline
- whether House summaries help keep up with teams forming, leverage shifts, and unresolved questions without treating the currently legacy-shaped `roundFacts` payload as format proof
- when using `--rich-producer`, whether House-authored public and long-form copy carries arcs forward through the single private notebook; whether notebook/private canaries stay out of viewer payload fields and contestant prompts; and whether diary/Judgment questions remain specific while using only actor-scoped knowledge

## House narrative evaluation

When evaluating Influence with `--chatty`, inspect `house-alliance-introductions` alongside the saved alliance conversations. The batch runs after those conversations, before the next vote/decision, and produces viewer-only teasers played before each conversation. Check specificity, overlapping loyalties, restrained spoilers, no quoted upcoming lines, no internal scheduling language, and no predicted votes asserted as facts. Context includes current-round dialogue and membership-connected history with shared compaction. Preserve sanitized attempts, usage, failures and accepted copy; contestant observations must contain none of the teasers. Paid proof still runs through `simulate:api` on localhost, with direct House calls and no `as any`.

House narration is a creative provider lane, not a factual proof lane. A material cadence turn makes one exact-schema provider call returning nullable `publicSummary` and `privateNarrativeNotebook` fields. The engine publishes accepted summary bytes unchanged after shape, control-character, and beat-length validation. A non-null notebook replaces the whole bounded private snapshot; null, malformed output, refusal, or exhaustion preserves the previous snapshot. Neither field is parsed into game state.

The narration context is compiled from bounded canonical events, the canonical projection, accepted dialogue, diary Q&A, and private producer context. Milestone turns may receive the omniscient lanes and update the notebook; ordinary turns normally receive the public/canonical delta and preserve the notebook. The context has no evidence aliases, model-authored claims, receipts, source maps, fact-read action, or deterministic renderer. Canonical events and projections remain authoritative because reducers and classifications never consume House prose.

`--rich-producer` enables diary sessions and private House long-form copy. It does not add a Strategy Bible, per-player producer brief, or another House memory call. Diary interviewers and Judgment agents use actor-scoped `PhaseContext` plus that player's own prior diary Q&A. They never receive House summaries, the private notebook, other players' diary answers, peer-only private conversations, or sealed decisions owned by somebody else.

### R32 provider-surface comparison

This opt-in paid lane captures the visible presentation plus engine-generated status, provider calls, latency, usage, and cost for two diary controls, ordinary and milestone summaries, one long-form producer sample, and Judgment Q&A. It generates no semantic pack hashes, prompt fingerprints, source attestations, or automatic factual grades.

```bash
doppler run --config dev -- \
  bun run --cwd packages/engine evaluate:r32-provider-surfaces -- \
    --stage=after \
    --catalog-id=openai:gpt-6-luna \
    --reasoning-policy=low \
    --output-format=json_schema \
    --service-tier=flex \
    --reasoning-summary=auto \
    --samples=3 \
    --output-dir=.local-uploads/r32-provider-surfaces/house-narrative-after
```

Raw prompts, provider payloads, reasoning, private narration context, notebook state, and visible outputs stay in the owner-only `private-run.json`. `manifest.json` is a whitelist of scenario coordinates and operational telemetry. Review the before/after visible outputs side by side for summary legibility, arc continuity, diary specificity, and player-knowledge compliance; record qualitative notes as human review, never by parsing prose into asserted game facts.

Run the provider-free mechanics first:

```bash
bun test --config=../../bunfig.toml \
  ./src/__tests__/house-summary-frontier.test.ts \
  ./src/__tests__/house-interviewer-structured-output.test.ts \
  ./src/__tests__/house-summary-cadence.test.ts \
  ./src/__tests__/house-long-form.test.ts \
  ./src/__tests__/diary-room-strategy.test.ts \
  ./src/__tests__/extracted-modules.test.ts \
  ./src/__tests__/provider-scenario-evaluation.test.ts \
  --max-concurrency 1
bun run --cwd packages/engine typecheck
```

The superseded R21 receipt/frontier comparison is retained only in git history. Its low-legibility deterministic summaries and proof-call overhead motivated this simpler authored-narrative contract; its emission, specificity, alias, fact-read, and receipt gates no longer define success.

When running with `--chatty`, the live terminal (and the written `game-*.txt`) will interleave House action lines with high-contrast bright-white `thinking:` and bright-cyan `reasoning:` blocks. For local models, `reasoning:` is raw native metadata such as `reasoning_content`; for hosted OpenAI simulations, it may be a labeled `OpenAI reasoning summary (...)` when summaries are enabled. These are the primary human-readable artifacts for evaluating whether the model is producing legible, producer-visible strategic reasoning. For scripts, MCP inspection, or post-run scoring, read `game-N-turns.jsonl`; it records House room assignment, Mingle turns, named-alliance actions and huddles, votes, empower revotes, `format-pick`, `format-ballot`, `bounce-pointer`, `format-tiebreak`, diary answers, strategy-operation results, and endgame decisions as clean JSON with `thinking`, `reasoningContext`, and producer/debug fields. Reasoning and strategy prose explain an attempted decision; they are never canonical game facts. Use `game-N-events.jsonl` when the question is board state, accepted outcomes, or deterministic replay.

### Selective context recall evaluation levels

Agent prompts are built from a server-owned **Recall Plan** (protected Board Contract + compact strategy + recent attended huddle dialogue and historical authorized typed huddle facts, hot active-room speech, and — only for `strategic_decision` — budgeted authorized history). Ordinary speech has no historical archive lane. Protected overflow does not erase all strategic recall: decisions retain at most 1,200 archive characters while protected material remains complete. Relevant current-round statements from living players named in compact strategy receive bounded ranking preference; zero-overlap dialogue still cannot enter history. Reviewers should:

1. **Prove the release gate with fixture tests** (deterministic, offline):
   ```bash
   bun test packages/engine/src/__tests__/context-recall-evaluation.test.ts
   bun test packages/engine/src/__tests__/context-recall-plan.test.ts
   bun test packages/engine/src/__tests__/context-recall-replay.test.ts
   ```
   These assert ≥50% estimated input-token reduction vs the frozen late-game baseline, equal model-call count, full protected coverage, zero unauthorized private selections, and a relevant authorized memory under protected overflow. Token estimates use `ceil(characters / 4)`; provider usage is informational only.
2. **Inspect structural receipts** from a simulation via `game-N-recall-plan.json` (`coverage: "structural_recall_receipts"`). Use lane counts and event-boundary rollups only.
3. **Do not** treat full `game-N.json`, private-trace JSON, or turns JSONL as the promotion input for context reduction. Those remain producer debug surfaces; they can contain foreign private dialogue that must never re-enter another seat's Recall Plan.

Use the deterministic fixture gate for structural promotion evidence. If one concrete context decision remains unresolved, use the local [real-thread context evaluator](prompt-thread-context-evaluation.md) to replay an authorized durable thread through isolated policy revisions and blind review. Its `strategic-probe` makes zero provider calls and proves only selection direction for the two real Mingle-intent contexts, not model use or behavior. Inspect its rank slot, lexical/combined score, current-round and target-speaker matches, serialized cost, and terminal reason before changing a reserve. Curator and panel dispatch require separate immutable approvals and must never be launched as an implementation-agent completion step. Use a bounded full-game simulation only for the remaining integration/watchability question. A real-thread win is case-specific, and a full-game impression is not controlled causal evidence.

Privacy contract for call sites and replay: historical Mingle eligibility requires modern `speakerPlayerId` / `audiencePlayerIds` (no display-name upgrade on legacy rows). Huddle protected memory uses immutable `participantPlayerIds` (or recovery from matching completed-session speakers only). See `docs/reasoning-transcript-observability.md` § Selective Context Recall and `CONCEPTS.md` (Recall Plan).

## Current Product Context

Local model evaluation is a first-class lane because Influence needs agents that are fun for the user and friends to watch. The biggest qualitative gap is strategic depth. A cheaper or local model is only useful if it can sustain alliances, plans, betrayals, and endgame arguments across a complete game.

### Shared diary format rules

When evaluating a format with `--chatty --diary`, inspect fresh House question/follow-up and contestant-answer prompts for the same format name, complete existing rule sheet, and active-or-resolved status. After `FORMAT RESOLVE`, the block must describe a completed round rather than invite another ballot. Offered-but-unselected formats, previous rounds, and endgame must not supply stale live rules. Provider-free prompt tests cover all seven formats; fresh diary quality remains a separate gameplay observation. Keep direct House calls and typed contracts, with no `as any`.

### The Short List coordination guidance

For a bounded `--formats vote_bomb --chatty --diary` evaluation (the CLI uses the canonical ID for The Short List), inspect Mingle and huddle negotiations for specific voter-to-target commitments, expected totals, alternative distributions, and contingencies for broken promises. Every player receives the same guidance, including accepting, bargaining over, or resisting a decisive-ballot role. Ballot prompts repeat the same advice; resolved-round diaries frame it as reflection using canonical format identity. Compare proposed placements with accepted canonical ballots to evaluate coordination and vote spread; the prompt tests alone do not establish improved play. Preserve direct House calls and typed contracts, with no `as any`.

### Two Names board context

New Override draws exclude Empowered and include every other living contestant, including both nominees. Inspect the canonical setup event to verify the accepted holder; previously recorded games retain their original holder and are never re-drawn during replay or recovery.

For `--formats two_names --chatty` evaluation with a nominated Override holder, inspect fresh Mingle and Override requests: the holder receives neutral self-removal guidance and a replacement-nominee question; every other player is told self-rescue is most likely. Check that reasoning considers the possible replacement. This advice must disappear once use or decline is selected, including during the Empowered replacement request. Provider-free prompt tests prove delivery and timing; actual model play is a separate evaluation.

Every agent call after initial nominations and before resolution receives the current round's canonical Two Names board: initial and current nominees, Empowered, Override holder and decision, pair finality, and ordinary-voter eligibility. The active board is removed after resolution and in endgame. Mingle and alliance prompts share this board; transcript prose does not establish nominations. Only the Empowered initial nomination request may say no pair is selected. The replacement request labels the pending removal explicitly until Override and replacement commit together. Provider-free outgoing-prompt regressions exercise this contract; old game dialogue cannot prove updated prompt behavior. Continue using direct House calls and no `as any` in simulation integrations.

The Visual Mode runtime hook requires a durable turn store. Provider-free coverage is in `visual-turn-boundary.test.ts`; API ownership and audience checks are in `visual-turn-context.test.ts` and require local PostgreSQL. The current CLI still does not enable Visual Mode. Only matching committed Mingle membership permits image context. Under Best effort, usable group shots survive composition failure; one explicitly missing character can use a portrait overlay. Agent image input uses the selected annotated close shot, with visible IDs and the full canonical room roster in text. When no usable image remains, canonical participants and observable cues remain available as text. Require visuals instead pauses for admin repair before agent dispatch. Both retain the same provider and verification evidence.

`durable-game-runner.test.ts` also checks scene preparation before turn planning, including abort and preparation boundaries. `visual-scene-renderer.test.ts` uses mocked providers to check five-room preparation, source/destination-only updates after movement, and ownership loss before fallback. These checks make no paid provider calls and do not prove live visual quality.

Durable-runner coverage now includes restart after a committed Mingle contribution or simultaneous movement boundary, Two Names initialization/completion replay, and preserved format pressure and revealed vote context across the split. `mingle-window-contract.test.ts` rejects malformed saved windows and inconsistent allocation histories. Local CLI simulations retain the same conversation and simultaneous movement rules without requiring the API's durable coordinator.

### Character-authoring generation

Agent editor refinement is a hosted authoring flow, separate from gameplay model selection. The full-width assistant composer passes the user's requested change alongside the current profile; image generation is an explicit option when editing an existing Agent. The compact archetype selector defaults to a user-selected, schema-locked value; “Let AI choose” exposes all valid archetypes in both the prompt and strict output enum. New-agent creation also offers grouped character-ingredient pills and a varied “Surprise me” draw; the API validates their internal keys and sends only their natural-language descriptions to the model. Draws may include broad multicultural or language roots and one background or upbringing cue, while specific cultural identities stay user-directed; the profile and image prompt preserve chosen non-human forms. While the profile request is pending, the editor rotates playful local studio chatter; after the structured profile arrives, it cycles three generated character quips during image preparation. The strict response includes those short in-character lines alongside performance instructions and visual design. Existing artwork guides identity. Provider-free coverage lives in `agent-profile-generation.test.ts`, `character-image-generation.test.ts`, `character-portrait.test.ts` and `agent-form-draft-recovery.test.tsx`. See [character drafts](agent-content-submissions.md) for the one-full-body-image workflow, durable localization and editable pixel crops. No image provider is called by these required tests.

### GPT-6 Luna default (2026-09-22)

New game forms, Daily Free primary selections, simulator defaults and shared profile-generation helpers use GPT-6 Luna. Existing games retain their sealed provider manifests; explicit model choices and the separately pinned owner-learning workload remain unchanged. No new secret is required: hosted requests use `OPENAI_API_KEY`. The Daily fallback order remains GLM 5.2 (24 calls), then Grok 4.5 (12 calls).

The [model documentation](https://developers.openai.com/api/docs/models/gpt-6-luna) specifies Standard input/cache-read/cache-write/output rates of $0.10/$0.01/$0.125/$0.50 per million tokens; Flex rates are half. Individual prompts above 272,000 input tokens cost 2× for input/cache and 1.5× for output. Aggregate comparisons cannot infer per-request context sizes and use base rates. The catalog selects Responses for reasoning plus strict tools, omits unsupported temperature, and enables the existing 30-minute prompt cache contract. Provider-free tests verify routing and accounting; this change makes no live strategic-quality qualification claim.

House replay links from the Werewolf API simulator now use `/games/:slug/replay?audience=mystery|omniscient`. Player settings offer **Share this moment**, binding the audience and canonical visible-entry cursor. Sharing/presentation makes no model call and does not alter accepted dialogue, captured thinking or game state. See [House entry integration](solutions/architecture-patterns/house-game-entry-and-replay-moments.md).

### Game creation and playback pacing

Creation-time Speed-run/Live and phase timing presets have been removed. API simulations no longer accept `--viewer-mode` or `--timing-preset`; use `--max-rounds` for the Influence game-length limit. Werewolf retains its maximum-day limit. Playback speed, thinking visibility and thinking order belong to the existing House player settings. These preferences do not change model reasoning or execution speed.


### House game visibility

Influence and Werewolf share **Public** (listed; anyone can watch) and **Unlisted** (absent from public discovery; anyone with the link can watch). Public is the default. Both support anonymous casting/replay/media reads; joining and operator actions retain their existing permissions. All API simulation launchers (`simulate:api`, `simulate:werewolf:api`, and `simulate:models`) default to public. Unlisted creation requires the explicit `--visibility unlisted` CLI flag; `INFLUENCE_API_SIM_VISIBILITY` no longer overrides this default. Completion preserves the selection. Unlisted pages use `noindex`; links can still be forwarded.

Private game visibility has been removed. Hidden is a separate moderation control that blocks normal viewer routes and subsequent stream delivery. Audience/cursor/publication rules, raw evidence, owner learning and production permissions are unchanged. Retired or invalid stored visibility is rejected rather than silently made public. No operator database rows are automatically converted.

## Retrospective contract implementation status

[RT-01](game-retrospective-contract.md), [RT-02](game-retrospective-context.md) and [RT-03](game-retrospective-invocation.md) define contract/context fixtures and strict final-statement methods for both games. Run `bun test packages/engine/src/__tests__/retrospective-context.test.ts packages/engine/src/__tests__/retrospective-invocation.test.ts` to inspect context/order, exact native output, capacity and journal replay. Invocation tests mock all HTTP locally and spend nothing. Runtime selection uses the sealed manifest. Capacity estimates do not gate admission; real context-limit responses trigger bounded compaction and retry, preserving the frozen source. No LM Studio/Katana window or tokenizer is guessed. The [runtime](game-retrospective-runtime.md) extends both game runners through the complete epilogue, and simulation artifacts/reports retain its canonical records. Real trials still require separate authorization. The runtime uses the same effective provider manifest and complete frozen context. Keep no `as any`, exact output validation and direct House calls.

The [2026-10-11 paid quality report](reviews/2026-10-11-game-retrospectives-model-quality.md) records three authorized hosted `openai:gpt-6-luna` trials under one $10 cap. All 20 statements passed delivery/context checks, while vote recall, self-attribution, character voice and engagement with earlier final statements exposed quality concerns. Those trials precede the current candid 40–75 word prompt revision and do not qualify it. Use canonical events and the captured dispatched context when reviewing factual claims; accepted speech is immutable, and prose does not become factual authority. Staging acceptance remains separate.

## Retrospective evaluation

Fresh game simulations execute the same required postgame stage as the API worker. A provider-free artifact proof is:

```sh
bun run simulate:werewolf --max-days 1 --seed retrospective-artifact-proof --out /tmp/werewolf-retrospective --chatty --transcript
```

`--out` names a dedicated session directory. Inspect its explicit `session.json`, full event log and final `game-1.json`; local MCP `read_game_retrospective` returns the accepted order/text and canonical event references. `read_werewolf_history` supplies a bounded audience projection using Werewolf's reducer. Influence batches also write an explicit session identity, and `--chatty` exposes retrospective coordinates and accepted speech. Provider receipts keep usage/cost separate from public prose.

Real speech generation uses the sealed models and their exact output contracts. Unknown capacity does not reject the game; actual provider context overflow uses shared adaptation, and exhausted execution follows existing recovery. Do not alter the frozen account or invent a final statement to finish a run. The deterministic command proves local execution and artifacts, not real-model voice, accuracy or watchability. Paid/provider trials and deployed continuation are separate opt-in validation. API Influence's launcher retains its first-advance behavior; the existing worker owns the complete epilogue and House retrospective inspection follows it. Keep no `as any`, strict output validation and direct House calls.

Ordinary Mingle turns contain conversation, optional movement, and private reasoning/strategy updates; agents no longer author `coordinationFact` or `noProposal`. Evaluate their negotiation from dialogue and subsequent canonical decisions. Formal alliance huddles retain structured facts and participant memory. Historical Mingle receipts remain readable in stored events, turn exports, producer reviews, and MCP artifacts; they are not deleted or reinterpreted.


## Context-overflow adaptation

Recognized provider context overflow now triggers bounded, strict structured context summaries before retrying the same decision. API summaries are separately journaled private child calls; they never become agent speech, thinking or canonical facts. Influence/House traces show the adapted request, and local token reports include newly generated `context-summary` calls. See [policy, caller inventory and recovery](context-adaptation.md). `--chatty` remains a way to inspect accepted decisions, not proof of summary fidelity; compare original and adapted private evidence in an opt-in evaluation. Keep exact types without `as any` and call House methods directly.

When inspecting compaction quality, check the summary request's `orientation` as well as its source chunk: the actor, character strategy and pending action must match the original invocation. House orientation must describe the actual interview/narration/scheduling task and its audience, not a contestant objective.


### Dedicated real-provider compaction comparison

Run the opt-in synthetic evaluation with explicitly selected models:

```sh
doppler run --project social-strategy-agent --config dev -- \
  bun run --cwd packages/engine evaluate:context-compaction --samples=2 \
  --models=openai:gpt-6-luna,meta-muse:muse-spark-1.3-contributor
```

It compares full context with the production compaction path after one injected overflow. Summaries and downstream decisions are real provider calls; the injected rejection is not. Three player/House fixtures expose task-guided probes and retain all outputs for qualitative review. Defaults allow up to 32 dispatches per model, use two samples, and stop a model after a lane with only transport failures. Raw evidence is private under `.local-uploads/context-compaction/`; `review.json` is an allowlisted synthetic-only export. It never accepts real game content. The optional `katana:glm-5-3-private` and `katana:glm-5-3-flash-private` candidates use the existing GLM transport template for evaluation only, without changing the product catalog.

The [first real-provider report](evaluations/2026-10-18-context-compaction.md) records paired model outcomes, token cost despite smaller final requests, and minimal-request diagnostics isolating GLM inference failures. This is narrow quality evidence, not rollout or a universal memory guarantee.

Werewolf public ballot playback uses the vote-bloc presentation: the player gives their accepted speech, then their portrait collects into the canonical target or abstention bloc. Each watch moment includes only that day’s committed ballot prefix, so seeking across windows does not reveal future votes. The final tally is shown once before the result. Large top-level ballot/proposal facts overlays are removed; phase labels and outcome cards remain.


### Bounded Influence conversations over localhost API

Run full games through the API for durable player/Studio/MCP inspection:

```sh
bun run simulate:api -- --players 6 --games 1 --model-catalog meta-muse:muse-spark-1.3-contributor --visibility unlisted --no-wait-for-advance
bun run simulate:api -- --players 8 --games 1 --model-catalog openai:gpt-6-luna --visibility unlisted --no-wait-for-advance
```

Use the localhost CLI browser login or a private `INFLUENCE_API_SESSION_TOKEN`; never publish the credential. On the API process, set an explicitly authorized `INFLUENCE_EVALUATION_BUDGET_USD` and a fresh private `INFLUENCE_EVALUATION_BUDGET_LEDGER` path for the evaluation. All concurrent test games share that ledger. The guard reserves pessimistically and also records usage-based estimates; report both without claiming an estimate is a provider invoice.

Default conversations allow 320 UTF-8 bytes per message with uncapped sublinear room budgets (`round((180·N + 340·√N) / 10) * 10` bytes for Lobby/huddles and `280 + 190·N` bytes for Mingle rooms). Ordinary Mingle runs three conversation rounds (two simultaneous movements) when 7+ players remain and tapers to two rounds at 5–6 players. Inspect saved thinking, replies, voluntary passes versus provider absences, unoffered players, latched movement intent, next-decision recall and full-game duration. Huddles generate speech and private strategy, not typed tactical outcomes. Their existence is private from nonparticipants, while spectators can watch room playback with saved structured thinking under Show thinking; passes stay skipped. Save sanitized requests/responses, retries, errors and all available reasoning; never replace a failed run's artifacts with a corrected run. Keep direct House calls and exact types, without `as any`.

## Mixed contestant models and separate House

`bun run simulate:models` (repository root) supports Influence and Werewolf through the localhost API. `--models` is an ordered comma-separated list with exactly one provider-qualified ID (or `default`) per seat. `--roster path.json` instead accepts `{ seats: [{ id, agentProfileId?, preference }], policy }`, where `preference` is `"default"` or `{ catalogId, reasoningPolicy? }` and `policy` is the documented `GameModelRouting` object. A supplied profile must be owned by the authenticated operator.

```sh
bun run simulate:models --game influence --players 8 --models openai:gpt-6-luna,katana:glm-5-3-flash-private,katana:deepseek-v4-flash,meta-muse:muse-spark-1.3-contributor,openai:gpt-5-mini,xai:grok-4.6,katana:q-naifu-a3b,custom-openai-compatible:experimental --provider-entry openai:gpt-6-luna --provider-entry xai:grok-4.6,max-calls=24 --house-entry meta-muse:muse-spark-1.3-contributor --house-entry openai:gpt-6-luna,max-calls=12 --preview
```

Preview is entirely offline and prints resolved assignments, fallback chains and dated/unknown metadata. It does not assert provider availability or quality. Repeated `--provider-entry` still defines the common fallback chain, never the seat list; `--house-entry` independently defines the House chain. Roster files carry their own complete policy. Luna stays Flex.

An explicit seat preference tries its model before the full common route, with duplicates removed. In the example, Kimi would try Kimi → Luna → Grok. Luna's fallback allowance is 24 shared contestant calls by default; set `policy.defaultModelMaxFallbackCalls` in a roster file to change it. Grok retains the explicit 24-call cap. House accounting is separate. A valid future `Retry-After` skips the failed model until its cooldown expires while allowing the next route immediately; it does not impose a matching sleep on the game.

Only after separately authorizing paid execution, omit `--preview`. The runner saves requested policy, game ID/slug and final seat mapping before start under a unique `packages/engine/docs/simulations/mixed-*` directory. It refuses non-local API origins and stops before starting if artifact persistence fails. The API worker retains its canonical random seed/config and full sanitized attempt evidence in the existing durable journal/object store. Keep those API records: JSON reports alone are not a complete replay backup.

```sh
bun run simulate:models --report GAME_ID --api-url http://127.0.0.1:3000
```

Reports use separate append-only files, retain preferred and actual route counts, failure classes, House versus contestant spend, and explicitly unknown costs. Preserve existing `--chatty` inspection for detailed decisions and Studio/MCP inspection of the real game ID. Follow the direct-House-call and no-`as any` disciplines; simulation is not a second execution implementation.


Influence decision tests must return `message` on ballots, format choices, tiebreaks, nominations, vetoes and Safety Bounce pointers. For ballots use a very short line (120 UTF-8 bytes maximum, often just the target name); omit `thinking` on ballots, format choice and tiebreaks. Keep thinking on nominations/replacements, vetoes, pointers and nominee pleas. Inspect accepted public delivery in transcript `decisionSpeech` rows and private/native reasoning in producer evidence. Sealed ballots remain parallel with no cross-voter messages; do not use a paid simulation merely to test this contract.

When evaluating Influence Lobby and empower turns, check saved speech and reasoning for plans that depend on group discussion or approval after the vote. The empower ballot carries no conditions, and only the empowered player chooses from the offered formats.


For an authorized audio qualification, create a localhost API game with
`audioMode: true` (independent of `visualMode`). Apply migration 0132, configure
`XAI_API_KEY` and private bucket access, and make `ffprobe` available to the
execution worker first. Inspect gameplay calls and TTS attempts separately.
Audio failure preserves the accepted text and pauses before the next logical
turn. Existing games gain audio only through explicit Studio generation.
## Inspecting Werewolf House narration

In a retained localhost API game, inspect `/games/<slug>/replay?audience=omniscient` for spoken pack results, Doctor/Seer actions, hunt outcomes, vote results and the House ending summary. Compare Mystery playback to verify that private night details stay hidden. Audio Mode uses the frozen House voice. Existing complete tracks can be previewed and refreshed with `packages/api/src/scripts/refresh-werewolf-house-audio.ts` as documented in `docs/werewolf.md`; gameplay and contestant recordings remain unchanged. Continue retaining `--chatty` and private provider evidence; the presentation copy does not replace it.

Claude selections for new games use native Haiku, Sonnet or Opus 5.5, Fable 5.1 or Fable 5.2.
Migration `0140_native_claude_selections` upgrades mutable preferences and waiting
games; frozen games and private provider evidence retain their original routes.
See [native Anthropic](native-anthropic.md) for cutover details.


### Provider availability recovery

Use `bun run simulate:api -- --help` for the localhost API evaluation options; keep the API game ID and inspect private attempt evidence alongside `--chatty` output. Hosted OpenAI Flex capacity fails over to explicit standard (`default`) on the same model; standard can cost more. If all permitted routes are unavailable, the API delays the same turn and eventually suspends instead of inventing decisions. Deterministic coverage uses `bun run test`, `bun run test:postgres`, and `bun run check`; these do not authorize paid probes. Preserve all sanitized attempts, requested/actual tier, usage and native reasoning. No `as any` or direct House calls. See [model routing](model-routing.md).

### Safety Bounce speech and lifecycle revisions

New Influence games freeze root `gameSchemaVersion: 2` and decision contract v3. Safety Bounce commits its starter draw and each public pointer separately before Format Mingle. The complete Safe/Vulnerable pools and the contestant's own status are present before the first Mingle turn. Sealed ballots follow Mingle; an empowered tiebreak requests private thinking and public speech before its structured choice. Public decision speeches enter the normal durable dialogue record: recent speech remains required under the existing context policy, and older speech remains eligible for authorized recall. No memory write is forced.

Ballots request a private explanation to the House in **one sentence or less**, within the shared 320-byte speech allowance, without a thinking field. These explanations stay out of contestant dialogue and appear only at their canonical spectator reveal. Continue retaining structured thinking, available native reasoning and sanitized attempts; do not parse speech into game facts, use `as any`, or bypass direct House calls.

Unversioned/root-v1 games retain their original execution order and remain viewable. Their chain scenes skip missing speech/thinking. New-root playback checks event ownership and speech consumption; unsupported records stop playback with a diagnostic rather than producing a generic event card. This does not stop the game.

## Mixed-model roster preview

Preview routing without authentication, API requests or generation:

```sh
bun run simulate:models --game werewolf --players 6 --models openai:gpt-6-luna,anthropic:claude-haiku-5-5,meta-muse:muse-spark-1.3-contributor,openai:gpt-6-luna,anthropic:claude-haiku-5-5,meta-muse:muse-spark-1.3-contributor --house-entry openai:gpt-6-luna --preview
```

Removing `--preview` creates a localhost API game and can incur charges; paid
runs require explicit authorization. The default visibility is public; add
`--visibility unlisted` explicitly when needed. Provider discovery is not gameplay
qualification. See [model routing](model-routing.md) for current eligibility,
per-character preferences and independent House fallbacks. Keep direct House
calls, exact schemas and types without `as any`.

Visual Mode permits text-only contestant models, including preferred and recovery routes. Each provider attempt sends scene images only to image-capable models; text-only models receive canonical room participants, observable cues, and performance instructions. Private request evidence records the actual adapted context.

### House Cuts editorial evaluation

House Cuts v3 lets the House paraphrase and publish independently valid cards; exact quotation matching and overlapping-source rejection are removed. The final House invocation edits finished cards. An explicit editorial zero is distinct from exhausted generation. See [the source and recovery contract](solutions/architecture-patterns/house-cuts-editorial-source-boundaries.md).

For an explicitly approved paid evaluation, use `packages/api/src/scripts/evaluate-house-cuts.ts` with a fresh localhost `influence_cuts_eval_*` PostgreSQL database, local private object storage, `DRIZZLE_MIGRATIONS_DIR=packages/api/drizzle`, OpenAI credentials and `CUTS_EVALUATION_OUTPUT`. It exercises authenticated HTTP recovery and published API reads, with three $0.75 audience ceilings. Retain the database and private evidence files; never run it against production or the shared test database. Keep source/game IDs, every sanitized attempt, available native reasoning, rejected responses and usage. No `as any` or direct-House-call bypasses.

## Influence result announcements (`results-mc-v1`)

The existing direct House summary call receives an exact canonical `resultFocus` and the applicable format rule. The House acts as MC: announce the decisive facts, then add one grounded sentence in its own naturally varied voice. Null or failed authoring leaves a readable silent result; no prose parser, template fallback, extra commentary call, or `as any` shortcut determines facts.

Accepted House transcript metadata carries `houseResult.eventSequence` and `authoringRevision`. Historical associations are recovered read-only only from an exact accepted boundary in the committing turn. Missing or ambiguous evidence retains the original speech over room scenery. Saved words, recordings, provider evidence, and contestant observations remain unchanged. New production snapshots use composition version 6; versions 3–5 retain their prior composition.

**Deployment prerequisite:** stop admission and drain all in-progress games and provider calls on the old workers before replacing them. Recover interrupted old-version games on the old version first. The journal does not persist recoverable pre-dispatch request bodies, so this change does not support an in-flight prompt cutover.

For quality evaluation, inspect a sequence of recorded announcements for correct facts, relevance, and natural variation. Paid runs require separate authorization and use the localhost API with durable game IDs, sanitized requests/responses, reasoning when available, usage, retries, and failures. Deterministic tests do not establish real voice quality.

House MC prompts include every player’s frozen game gender on every beat, including exited players. Missing historical gender remains null; use names instead of guessing, honor explicitly stated pronouns, and do not copy gender mistakes from earlier summaries or notebooks. Provider-free coverage checks roster-to-prompt propagation; quality probes should also inspect gendered references. Existing accepted speech and recordings remain unchanged.

### API image evidence and request deadlines

API generation defaults to `INFLUENCE_LLM_REQUEST_TIMEOUT_MS=300000`. Use the localhost API for paid trials, with reachable HTTPS private object storage so remote providers can fetch signed images. A localhost-only bucket endpoint cannot be fetched remotely. Each attempt signs its immutable image references anew; saved gameplay evidence contains references, not base64 images or signed credentials. Preserve all responses, native reasoning, retries and failures. Compare `transportTiming` with total `latencyMs`, and inspect `outcome.timeoutSource` before blaming the provider. Our deadline does not prove remote work or billing stopped. Existing evidence is not converted or deleted. Keep direct House calls and no `as any` shortcuts.

Empower runoff now has a separate direct House summary boundary (`empower_runoff`) after the tied tally and before any runoff ballot. Its structured focus supplies tied names/counts, eligible revoters, and the next rule; the final vote boundary still announces the resolved winner. Both calls retain strict output validation, frozen roster gender, and durable provider evidence. Review tie → announcement → runoff → result; never fabricate historical speech.


Format-menu MC checks: the `format_menu` boundary supplies canonical `format.menu_offered` facts (Empowered player and both offered formats). Review facts plus one grounded sentence without implying the unresolved selection. Playback retains the menu during the saved summary, including historical summaries recovered from their exact committing turn. Use the localhost API for paid review, retain strict schemas and native/provider evidence, and never fabricate or regenerate historical speech.

For Hunter evaluations, use `bun run simulate:werewolf:api --help` and the `--village-roles hunter,doctor` setup through the localhost API. Inspect both the private item decision and public dawn outcome; a held shot is still an Omniscient night beat. Verify old v7–v11 durable plans without adding v12 item fields to their observations. Preserve all sanitized requests/responses and native reasoning; do not use file-only simulations for paid evaluation.

To evaluate generated Werewolf House narration publicly with a Hunter:

```sh
bun run simulate:werewolf:api --preset one_wolf --hunter --max-days 2 --visibility public --audience omniscient --transcript
```

Use the durable API game ID to inspect both Mystery and Omniscient watch windows
and the `werewolf.house-summary.*` provider journal entries. Confirm the Hunter's
shot/hold, dawn casualties and vote result agree with canonical events. Retain
requests/responses, native reasoning, retries, usage and failures. Historical
replays without narration references must keep their factual fallback copy.

For Werewolf announcement evaluation, inspect `requestedParts` and canonical
facts in the saved request. No fallback announcement or prior House prose should
be present. The style prompt requests a concise game-show announcer delivery;
phase prompts contain no dialogue recap, and Mystery calls exclude pack talk.
Historical accepted messages are not regenerated when this prompt changes.


Werewolf strategy coaching now includes a small private glossary (reads, clears,
tunneling, bussing, distancing, pocketing, counterclaims, process of elimination
and parity). Every village role receives shared evidence evaluation and majority
coordination guidance; wolves compare rescue, redirection, no elimination and
sacrifice without mandatory partner defense or bussing. Role-specific guidance
covers investigation value, protection alternatives and the risk of dying with
an unused snipe. Character personality, owner notes and frozen archetype strategies
remain intact; characters retain their voice while updating beliefs. No new
provider calls, decision fields or contestant knowledge are introduced. Historical
accepted decisions remain unchanged. Evaluate future two-wolf games over multiple
days for faction outcomes and decision quality; glossary usage alone is not a
success metric. No paid simulation was run for this prompt update.

### Werewolf v13 nighttime coordination

New games use v13: three turns per wolf, a permanent first target agreement, and
optional strategy speech until the limit or two consecutive post-agreement passes.
Pre-agreement silence cannot end negotiation early. The prompt asks for both the
attack and tomorrow's voting strategy; check that the wolves actually share their
plan in speech and receive it in the following day's observation. Private thinking
alone cannot coordinate partners. No extra planning/summary call is introduced.

Run an authorized evaluation through `bun run simulate:werewolf:api -- --help`
and the existing localhost API workflow, using two wolves and at most eight players.
Retain the actual game ID/watch URL and sanitized provider evidence, accepted
thinking, native reasoning, retries, failures, usage and local report. Review the
next day's speeches and irreversible public ballots for reasonable use or revision
of the plan; verbosity or wolf wins alone are not quality proof. Keep direct House
calls and no `as any` in simulation work. These implementation tests use mocked
providers; they do not establish measured strategy improvements.
