---
title: The House monetization strategy, Stripe Managed Payments, and unified House Credits
type: feat
status: draft
date: 2026-12-11
scope: multi-phase product, billing, credits, memory, and scene-production plan
---

# The House Monetization & Unified Credits Plan

This plan defines the end-to-end monetization architecture and multi-phase engineering rollout for **The House** (Influence and Werewolf), covering **Stripe Managed Payments** (Merchant of Record), a **single unified House Credits ledger**, the **\$19/mo Game Master Pass**, **standalone non-expiring Credit Packs**, **self-serve custom game creation**, **Cross-Game Agent Memory**, and **scene-level Visual + Audio + MP4 upgrades**.

---

## 1. Confirmed Decisions & Product Boundaries

Confirmed on December 11, 2026:

- **Payment Processor & Tax Compliance:** **Stripe Managed Payments** (Stripe's native Merchant of Record) routed through **Stripe Checkout** and **Stripe Customer Portal**, paying out to Mercury. One vendor, zero EU/UK/US sales tax/VAT filing burden. *(Note: Stripe Managed Payments requires Stripe Checkout or Payment Links — do not use custom Stripe Elements or Clerk Billing.)*
- **Single Unified Currency ("House Credits"):** One credit wallet across all paid and metered actions (`1 credit = $0.01` retail face value; `100 credits = $1.00`) for fine-grained pricing across cheap actions (artwork, reviews, standard games) and heavy actions (Frontier seats, scene Visual+Audio+MP4, full-game production).
- **Credits Never Gated Behind a Subscription:** Anyone — including Free users — can buy standalone Credit Packs (`$5 / $10 / $25 / $50`) and spend them on custom games (private, unlisted, or public), Frontier seats, extra reviews/artwork, and scene upgrades without subscribing. Unspent purchased credits never expire and remain spendable after cancellation.
- **Flagship Subscription ("Game Master Pass" / Pro — `$19/mo`):** Includes a monthly credit allowance (starting calibration: `1,900 credits/mo`, tunable to `1,500–1,900`) with **2× capped rollover while subscribed** (unused monthly credits roll over up to `2×` the monthly grant and expire if the subscription ends), expanded 0-credit **Pro Included** model pool, up to **10 agent slots**, upgraded **Owner Learning Reviews**, and **Cross-Game Agent Memory** (Phase 2).
- **Free Tier Agent Limit (`2` agents):** Free accounts are capped at **2 agents** on new creation. Existing users with `> 2` agents are grandfathered. Cancelling Pro never deletes or locks existing agents — it only prevents creating new agents while over the free cap.
- **Unified Matchmaking Queues:** Paid and Free agents compete in the same Daily Free / Season queues with visible model/memory indicators. Do not split queues unless telemetry shows paid agents dominating win rates.
- **Frontier Model Economics:** Heavyweight Frontier models (Opus, Astra, Fable, Neon, etc.) cost credits for every **completed** game across all tiers, with **100% automatic refunds on incomplete/failed games**. To avoid penalizing winners (who survive longer and consume 5–10× more tokens than Round-1 exits), Frontier seats use a **flat upfront seat fee + 50% Early-Exit Rebate** (triggered on Round-1 Influence elimination or Night-1 Werewolf kill).
- **Scene-Level Production Upgrades:** Rather than forcing hosts to risk `~$15` of raw API spend upfront on a full 12-player Visual + Audio game, players can spend credits on completed games to upgrade specific **scenes/moments** into **Visual + Audio + downloadable MP4**, quoted from exact known scene length before charging.
- **Deferred (Out of Scope for Initial Plan):** Discord free-month promo button (candidate future campaign after Phase 1 launch: card-verified 1-month trial or *"Buy a $5 Credit Pack, get 1st month Pro free"*).

---

## 2. Tiers, Packs, and Unified Credit Ledger

### 2.1 Plan & Pack Lineup

| Offering | Price | Credits | Key Entitlements |
|---|---|---|---|
| **Free Contender** | `$0` | Baseline free starter/earned allowances | Daily Free Influence & Werewolf; **join any custom game free**; up to **2 agents** (existing `> 2` grandfathered); Free model pool; baseline earned Learning Reviews; can purchase & spend Credit Packs. |
| **Game Master Pass (Pro)** | `$19 / mo` | `1,900 cr / mo` *(tunable: 1,500–1,900)* | Expanded **0-credit Pro Included** model pool; up to **10 agents**; upgraded Learning Reviews; **Cross-Game Agent Memory** (Phase 2); monthly allowance usable for hosting games, Frontier seats, and scene production. |
| **Starter Pack** | `$5` | `500 cr` | Non-expiring; no subscription required. |
| **Game Night Pack** | `$10` | `1,000 cr` | Non-expiring; no subscription required. |
| **Host Pack (+4%)** | `$25` | `2,600 cr` | Non-expiring; no subscription required. |
| **Producer Pack (+10%)** | `$50` | `5,500 cr` | Non-expiring; no subscription required. |

> **Stripe Managed Payments effective fees (US domestic baseline):** Subscriptions `~7.1% + $0.30` (`2.9% + $0.30` cards + `3.5%` Managed Payments + `0.7%` Billing → `~$1.65` on `$19`, leaving `$17.35` net before API COGS). One-time Credit Packs `~6.4% + $0.30` (`~$0.62` on `$5`, `~$0.94` on `$10`, `~$1.90` on `$25`, `~$3.50` on `$50`). International cards add `+1.5%`.

### 2.2 Three-Tier Model Access

1. **Tier 1 — Free Pool (`0 credits`, everyone):** Audited low-cost models (Luna Flex, Haiku 5.5, Flash-Lite, DeepSeek V4 Flash, Muse, etc.).
2. **Tier 2 — Pro Included Pool (`0 credits` for Pro subscribers):** Curated mid-tier smart models (exact catalog IDs TBD from audited rate cards in `docs/model-routing.md`) whose per-seat COGS stays low enough (`~$0.05–$0.15/seat`) to include at zero friction in the `$19/mo` pass.
3. **Tier 3 — Frontier Pool (credits per completed game, all tiers):** Heavyweight models (Opus, Astra, Fable, Neon, etc.) priced via flat seat fee + 50% Early-Exit Rebate.

### 2.3 Credit Ledger Invariants

Extend the existing two-bucket transactional architecture in `packages/api/src/services/inference-allowances.ts` and `packages/api/src/db/schema.ts` (`inference_accounts` / `inference_reservations`):

1. **Two Buckets, Expiring Burns First:**
   - `monthly_balance`: credited on each paid subscription billing cycle with **2× capped rollover while subscribed** (`new_balance = min(monthly_balance + monthly_grant, 2 * monthly_grant)`). Resets/expires when the subscription terminates.
   - `purchased_grant`: non-expiring purchased Credit Packs and manual support grants.
   - Every debit reserves from **`monthly_balance` first**, spilling into `purchased_grant` only when `monthly_balance` is exhausted.
2. **Transactional Reserve → Settle → Refund Lifecycle:**
   - **Custom game hosting:** reserve credits at **game start** (not lobby creation), so cancelled or unfilled waiting lobbies cost `0`.
   - **Frontier seats:** reserve at **game start / Daily Free draw**; settle on canonical `completed` event (automatically refunding 50% back to the debited bucket if eliminated in Round 1 of Influence or killed Night 1 of Werewolf).
   - **Incomplete / failed / abnormal games:** 100% automatic refund to the exact source bucket(s).
   - **Insufficient credits at Daily Free draw:** never drop the player from the lobby — gracefully fall back to the free game default model and emit a clear notice/receipt.
3. **Downgrade & Cancellation Rules:**
   - Existing agents `> 2` remain viewable, editable, and playable; only creating new agents is blocked until count `< 2`.
   - Saved Frontier/Pro model preferences on agents remain stored, and start-time entitlement rechecks (`docs/model-routing.md`) automatically fall back to the free default when no longer entitled or funded.
   - Cross-Game Memory Notebooks freeze **read-only** on cancel (pause auto-compaction & lobby injection; never delete) so resubscribing restores full history.
   - Purchased `purchased_grant` credits remain fully spendable with no active subscription.

### 2.4 Starting Credit Menu Calibration

All prices live in versioned Postgres rate tables and are validated against actual spend tracked in `packages/api/src/services/provider-cost-accounting.ts` and `packages/api/src/services/visual-pricing.ts`:

| Action | Starting Credit Price | Retail Value | Est. API COGS | Guardrail / Settlement Rule |
|---|---|---|---|---|
| Host Custom Text Game — Standard (`6p / 8p / 10p / 12p`) | `50 / 80 / 110 / 150 cr` | `$0.50 – $1.50` | `$0.08 – $0.45` | Private, unlisted, or public; guests join free; reserved at start |
| Host Custom Text Game — Pro Pool (`6p / 12p`) | `150 / 400 cr` | `$1.50 – $4.00` | `$0.40 – $1.20` | Covers all seats + House interviewer |
| Host Custom Text Game — Sponsor All-Frontier (`6p / 12p`) | `650 / 2,200 cr` | `$6.50 – $22.00` | `$2.10 – $7.00` | Optional; default lets guests pay their own Frontier seat |
| Frontier Single Seat (`6–8p / 10–12p`) | `150 / 220 cr` | `$1.50 – $2.20` | `$0.35 – $0.75` avg (`~$1.20` winner) | 50% rebate on R1/N1 exit; 100% refund on failed game; winner-safe margin |
| Scene Upgrade: Visual + Audio + MP4 (Phase 3) | `250 – 600 cr` *(exact quote)* | `$2.50 – $6.00` | `$0.70 – $1.80` | Exact quote computed from completed scene shots & TTS chars |
| Full-Game Visual + Audio `12p` (Phase 4) | `3,800 – 4,500 cr` | `$38.00 – $45.00` | `~$15.00` | Requires saved credits or Producer Pack |
| Extra Learning Review / Portrait Gen | `40 cr / 25 cr` | `$0.40 / $0.25` | `$0.08 – $0.12` | Beyond free earned / monthly allowances |

---

## 3. Multi-Phase Engineering Roadmap

Sequenced so revenue, billing, and self-serve Game Creation ship first without blocking on Cross-Game Memory or Scene Production.

### Phase 0 — Billing Foundation, Stripe Managed Payments & Unified Credit Ledger
**Goal:** Ship an audited, idempotent billing and credit-ledger backbone before exposing paid product surfaces.

#### Tailored Stripe Blueprint (`False Floor LLC sandbox` · `acct_1Ulw3R2QlHmoCOWy`)
Generated via `stripe_implementation_planner` (`iguide_61VvKLHte9qLkQb91412QlHmoCOWy`, `integration_shape: hosted_web_0001`).

**Created Sandbox Catalog (`livemode: false`):**

| Catalog Key | Product ID | Price ID | Amount | Tax Code |
|---|---|---|---|---|
| `game_master_monthly` | `prod_VnYJVwKOeCdaJN` | `price_1UlxCX2QlHmoCOWyE7gexo0W` | `$19 / mo` | `txcd_10105001` |
| `credit_pack_500` | `prod_VnYJXBu6mJMHd1` | `price_1UlxCZ2QlHmoCOWyATYMSGR6` | `$5` (`500 cr`) | `txcd_10201000` |
| `credit_pack_1000` | `prod_VnYJvNi3BmwUPe` | `price_1UlxCa2QlHmoCOWy3bs3GW01` | `$10` (`1,000 cr`) | `txcd_10201000` |
| `credit_pack_2600` | `prod_VnYJi0EKlHhu7M` | `price_1UlxCb2QlHmoCOWy2AeNkIgh` | `$25` (`2,600 cr`) | `txcd_10201000` |
| `credit_pack_5500` | `prod_VnYJF0IE9VzF42` | `price_1UlxCc2QlHmoCOWyvZ9vMjwr` | `$50` (`5,500 cr`) | `txcd_10201000` |
| Customer Portal (default) | — | `bpc_1UlxCl2QlHmoCOWyHJ0OaRqm` | — | `at_period_end` cancel |

**Local Dev & Tailscale-Only Staging Webhook Strategy:**
- **Checkout redirects (`success_url` / `cancel_url`)** happen in the user's browser, so `http://localhost:3000` and Tailscale-only `http://influence-staging` work without public ingress.
- **Webhooks** are server-to-server from Stripe:
  - **Local dev:** run `stripe listen --forward-to http://127.0.0.1:3001/api/webhooks/stripe` (outbound WebSocket, zero open ports).
  - **Tailscale-only staging (`influence-staging`):** keep staging private! Either forward sandbox webhooks over Tailscale during E2E via `stripe listen --forward-to http://influence-staging/api/webhooks/stripe` (or a dedicated narrow Cloudflare Tunnel/relay scoped strictly to `POST /api/webhooks/stripe` only if unattended staging webhooks are needed later). Do **not** open general public HTTP/HTTPS on `influence-staging`.

- **Checkout Architecture:** Stripe-hosted Checkout (`ui_mode: "hosted"`, `origin_context: "web"`) with `managed_payments: { enabled: true }` on API version `>= 2025-03-31.basil`:
  - `mode: "subscription"` for **Game Master Pass** (`$19/mo`, flexible billing mode, flat rate).
  - `mode: "payment"` for standalone **Credit Packs** (`$5 / $10 / $25 / $50`).
  - Always attach a persistent `customer` ID mapped 1:1 to `users.id` (never rely on searching Stripe objects).
  - Adaptive Pricing localizes currency automatically under Managed Payments; custom Checkout domains are unsupported (`Sold through Link` + `LINK.COM*` statement descriptor).
- **Managed Payments Tax Codes (required on every Product):**
  - Every product must carry an eligible digital tax code (`Eligible for Managed Payments` in Dashboard), e.g. `txcd_10105001` (*AIaaS - Cloud Based - Personal Use*), `txcd_10201003` (*Video Games - streamed - non subscription - with limited rights*), or `txcd_10201000` (*Video Games - downloaded - non subscription - with permanent rights*, used in Stripe's Managed Payments digital credits guide).
- **Customer Portal & Lifecycle:**
  - Configure `billing_portal.configurations` (`invoice_history`, `payment_method_update`, `subscription_cancel`) and redirect via `POST /v1/billing_portal/sessions` (HTTP `303`).
  - Under Managed Payments, do **not** call the API to mutate `subscription.default_payment_method` (customers update via Customer Portal or `link.com`).
  - Under flexible billing mode, detect scheduled period-end cancellation via `cancel_at !== null` (in addition to `cancel_at_period_end` for classic mode).
  - Enable **Smart Retries + Automated Emails + Automatic Card Updates** in Dashboard Revenue Recovery.
- **Production Reliability & Webhook Invariants:**
  - **Durable intent before Stripe call:** Insert the local checkout/operation record with a stable **idempotency key** and stored request params *before* calling Stripe; resend exact same params on retry and store returned Stripe IDs immediately.
  - **Verify raw body + fresh fetch + atomic CAS:** Verify signatures on the raw request body, match against our stored reference/metadata and expected amounts, **retrieve the owning Stripe object fresh by ID** (never trust stale event payloads or order by 1-second-resolution `event.created`), and apply state transitions via compare-and-set in the same Postgres transaction that marks `stripe_event_id` processed. Return `5xx` if the local record is not ready yet so Stripe retries.
  - **Required webhook subscriptions:**
    - `checkout.session.completed`
    - `checkout.session.async_payment_succeeded` & `checkout.session.async_payment_failed` *(required for global/delayed local payment methods under Managed Payments)*
    - `invoice.paid` *(monthly renewal credit grant)* & `invoice.payment_failed`
    - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` *(plus `customer.subscription.paused` if enabled)*
    - `payment_method.attached`, `payment_method.detached` *(optional display sync)*

- **Database Schema & Migrations (`packages/api/src/db/schema.ts` + `billing-schema.ts`):**
  - Migration `0213_stripe_billing_and_credits.sql` is **pure environment-agnostic DDL** (no sandbox IDs seeded into production DB).
  - `billing_catalog_items` stores per-environment (`stripe_mode`: `test` | `live`) Stripe product/price mappings synced directly from Stripe Product metadata (`app: "the-house"`, `catalog_key`, `kind`, `credits`, `sort_order`, `plan_id`, `rollover_cap_multiplier`) via `bun run billing:sync-catalog` (or `POST /api/admin/billing/sync-catalog`). Rotated prices stay as `active_for_checkout = false` so grandfathered renewals continue validating cleanly.
  - Doppler / AWS SSM store **only** the 2 secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`), never catalog Price IDs.
  - `billing_customers` (`user_id`, `stripe_mode`, `stripe_customer_id`, timestamps).
  - `billing_checkout_operations` (`id`, `user_id`, `idempotency_key`, `kind`, `request_params`, `stripe_session_id`, `status`, timestamps — durable record created *before* calling Stripe).
  - `billing_subscriptions` (`stripe_subscription_id`, `user_id`, `stripe_product_id`, `stripe_price_id`, `plan_id`, `status`, `current_period_start`, `current_period_end`, `cancel_at`, `cancel_at_period_end`).
  - `billing_webhook_events` (`stripe_event_id` primary key, `event_type`, `processed_at`, `payload_hash` — strict idempotency fence).
  - Unified House Credits ledger extending `inference_accounts` / `inference_reservations` / `inference_actions` with explicit `monthly_balance` + `purchased_grant`, credit-unit reservations (replacing split text/image-only counters for paid actions while preserving baseline free starter allowances), and bucket-preserving refunds.
- **Stripe Integration (`packages/api/src/services/` & `packages/api/src/routes/`):**
  - `POST /api/billing/checkout/subscription` → Stripe Checkout session (`mode: "subscription"`, `managed_payments: { enabled: true }`).
  - `POST /api/billing/checkout/credit-pack` → Stripe Checkout session (`mode: "payment"`, `managed_payments: { enabled: true }`) for `$5 / $10 / $25 / $50` packs.
  - `POST /api/billing/portal` → Stripe Customer Portal session redirect (`303`).
  - `POST /api/webhooks/stripe` → raw-body signature verification + fresh-fetch reconciliation + atomic Postgres ledger updates.
- **Account Wallet & Admin Tooling:**
  - User Billing & Credits page showing `monthly_balance`, `purchased_grant`, reservation history, and Stripe receipts / Customer Portal button.
  - Admin read/grant/reconcile endpoints for support refunds and incident recovery.
- **Verification:**
  - Provider-free unit + Postgres transactional tests (`bun run test` + `bun run test:postgres`) with Stripe mocked, explicitly covering: retried checkout creation with identical idempotency key, retry after completion, duplicate webhook, out-of-order older webhook after newer state, webhook arriving before checkout save completes, async payment succeeded/failed, concurrent reservations under `pg_advisory_xact_lock`, burn-monthly-first ordering, partial/full refunds, and downgrade transitions.

### Phase 1 — MVP Monetization & Game Master Launch *(Revenue Milestone)*
**Goal:** Launch the `$19/mo` Game Master Pass, standalone Credit Packs, and self-serve Custom Game Creation.

- **Self-Serve Custom Game Creation (Influence & Werewolf):**
  - Web + API creation flow for any user with sufficient credits: select game kind (Influence or Werewolf), visibility (`private`, `unlisted`, `public`), cast size (`6–12`), format/twist, House Cast fill vs. open invite seats, and host model ceiling.
  - Upfront fixed credit quote preview before start; credits reserved atomically at **game start**; 100% automatic refund if cancelled before start or aborted due to House/provider failure.
  - Free invite links: guests join custom games for `$0` (paying only if they personally opt into a Frontier model seat).
- **3-Tier Model Entitlements & Frontier Settlement:**
  - Enforce Free / Pro Included / Frontier tiers in `packages/api/src/services/game-model-routing.ts` at enrollment preview and start-time manifest freeze.
  - Reserve Frontier seat credits at game start / Daily Free draw; graceful fallback to free default if credits are insufficient at draw time.
  - Wire canonical game completion / elimination events to settle Frontier reservations, automatically applying the **50% Round-1 / Night-1 Early-Exit Rebate** and **100% failed-game refund**.
- **Free 2-Agent Cap (Grandfathered):**
  - Enforce `activeAgents < 2` for Free accounts on creation (`packages/api/src/routes/agent-profiles.ts`), `10` for Game Master Pass. Grandfather all existing agents and never block editing/playing on downgrade.
- **Upgraded Owner Learning Reviews:**
  - Extend `packages/api/src/services/owner-learning-eligibility.ts` and `owner-learning-review.ts` so Pro subscribers get the stronger review model and higher rolling cadence, and any user can spend credits to run extra reviews.
- **Public Pricing Page & Margin Telemetry:**
  - Public pricing & credit menu page wired to Stripe Checkout.
  - Admin margin view built on `provider-cost-accounting.ts` comparing credits collected vs. actual provider micro-USD spend per game and per Frontier seat.
- **Release Comms:** Publish a public-safe launch post under `packages/web/content/updates/` per `packages/web/content/updates/AGENTS.md`.

### Phase 2 — Cross-Game Agent Memory Notebook *(Pro Retention Moat)*
**Goal:** Give Pro subscribers an identity-deepening reason to stay subscribed every month.

- **Two-Layer Structured Memory Notebook:**
  - **Playbook:** Bounded general strategic learnings compacted across games (e.g., `<= 2,000` chars), scoped by `gameKind` (Influence vs. Werewolf) so rules never leak across games.
  - **Opponent Dossiers:** Compact per-opponent impressions keyed by opponent agent profile ID.
- **Deterministic Selective Injection:**
  - At game start, freeze the agent's Playbook + *only* Opponent Dossiers for players actually seated in that lobby into an immutable object-storage snapshot (keeping Postgres lean and replays/traces auditable).
- **Post-Game Auto-Compaction:**
  - Durable strict-schema LLM job triggered after completed games to update Playbook + Dossiers for co-players.
- **Owner UX & Lifecycle:**
  - Per-agent Memory toggle (Pro entitlement) + transparent "Memory Active" badge on player cards.
  - Readable/editable/pinnable/resettable Notebook UI (sanitized/moderated like `strategyStyle`), plus optional one-click *"Save takeaway to Memory"* from Owner Learning Reviews.
  - On Pro cancellation: Notebook freezes **read-only** (no deletion; resumes seamlessly on resubscribe).

### Phase 3 — Scene-Level Visual + Audio Production & MP4 Download *(High-Margin Viral Sink)*
**Goal:** Turn completed game highlights into affordable, pre-quoted, shareable video clips.

- **Scene Selection & Exact Pre-Quote:**
  - On any completed Influence or Werewolf game, allow users to select a scene / beat range (e.g., a Diary Room confessional, Mingle betrayal, or Elimination reveal).
  - Compute exact shot count, TTS character count, and render duration from the completed canonical events → quote an exact upfront credit price before confirming.
- **Scoped Studio / Exporter Pipeline:**
  - Extend the existing Studio `Selected cut` and Remotion/worker export pipeline to generate scene visuals, TTS audio, and downloadable MP4 strictly for the chosen scene slice rather than requiring a whole-game export.
  - Preserve full **Viewer, Studio & Video Presentation Parity** (`docs/presentation-parity.md`) and existing Fargate/Spot preemption-safe retries.
- **Storage, Delivery & Refunds:**
  - Persist generated scene media and final MP4 in object storage with durable upload checks; attach upgraded scene playback to the viewer and expose MP4 download.
  - 100% automatic credit refund if generation exhausts bounded retries and fails.

### Phase 4 — Post-Data Expansion *(Later)*
- **Full-Game Live Visual + Audio Hosting:** Expose full-game Visual + Audio as a high-credit "Premier Episode" creation option once Phases 1 & 3 establish empirical p90 COGS.
- **Discord Growth Campaign:** Add a card-verified 1-month trial or *"Buy a $5 Credit Pack, get your 1st month of Game Master free"* promo triggered from Discord.
- **Annual Subscription:** Optional `$190/yr` (2 months free) once monthly retention stabilizes.
- **Competitive Telemetry Check:** Audit Free vs. Pro/Frontier+Memory win rates in Daily Free to evaluate whether separate competitive brackets are ever needed.

---

## 4. Operator Homework Checklist (Before Phase 0 Coding)

1. **Gather US Entity & Banking Details:** Legal entity name, EIN, business address, beneficial owner ID/SSN, and Mercury ACH routing + account numbers.
2. **Create Stripe Account & Link Mercury:** Complete KYB verification and confirm bank payout connection.
3. **Prepare Underwriting-Safe Public Site Pages:**
   - Live **Terms of Service**, **Privacy Policy**, **Refund/Cancellation Policy**, and a real support email on your production domain.
   - Frame The House clearly as **AI agent social-strategy simulation & entertainment software** — explicitly no wagering, gambling, or cash prizes.
   - State in Terms that **House Credits** are virtual compute credits with no cash value, non-transferable, and refunded to credit balance if a game fails.
4. **Enable Stripe Managed Payments:** In Stripe Dashboard → **Settings → Managed Payments**, submit eligibility review for digital software/SaaS.
5. **Create Test Mode Catalog & Customer Portal:**
   - Recurring product: **Game Master Pass** (`$19/mo`) with Managed Payments enabled.
   - One-time products: **Starter (`$5`)**, **Game Night (`$10`)**, **Host (`$25`)**, **Producer (`$50`)** Credit Packs with Managed Payments enabled.
   - Configure **Stripe Customer Portal** (cancel subscription, update card, view invoices).
6. **Stage Secrets in Doppler:** Add `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` for `dev` and `stg` (live keys into `prd` after staging verification).

---

## 5. Open Calibration Items (Finalize During Phase 0–1)

- **Monthly Pass Grant Size:** Confirm `1,900 credits/mo` (1:1 face value with `$19/mo`; `2×` rollover cap = `3,800 cr`) vs. `1,500 credits/mo` (`2×` rollover cap = `3,000 cr`, extra margin cushion for heavy 0-credit Pro model + Learning Review + Memory users).
- **Exact Pro Included Model List:** Pick the exact catalog IDs from `docs/model-routing.md` that sit in Tier 2 (`0 credits` for Pro) vs. Tier 3 (`Frontier`, credits per completed game).
