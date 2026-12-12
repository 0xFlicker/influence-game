# PWA, Browser Notifications, and Consolidated In-App CTA Rail

**Status:** Proposed implementation plan  
**Date:** 2026-12-12  
**Supersedes:** [docs/ideation/2026-08-16-browser-notifications-ideation.md](../ideation/2026-08-16-browser-notifications-ideation.md)

## Overview

Introduce three tightly related retention capabilities in The House across both **Influence** and **Werewolf**:

1. **Consolidated in-app CTA / reminder rail** — replace scattered nudges with a single priority-ordered, zero-reflow system that stays completely out of movie-mode playback and focused creation flows.
2. **Installable PWA + Web Push foundation** — ship a clean Web App Manifest (Add to Home Screen, unlocking iOS Safari push), a minimal push-only Service Worker, per-device subscription storage, account-level category preferences, and a two-step permission handoff that explicitly coaches the user to click **Allow**.
3. **High-signal push triggers** — seasonal pre-fill cast selection (~1h before start), spoiler-free game-finished notifications with an optional placement threshold (`Every game` / `Top 3` / `Wins only`), async Owner Learning review-ready alerts, and 3-game review reminders backed by `owner-learning-eligibility.ts`.

## Product & Architectural Decisions

| Topic | Decision |
|---|---|
| **Scope** | Both **Influence** and **Werewolf** (`games.gameKind`). Web Push only in v1, with channel-agnostic preference columns so Discord DMs or email can be added later without schema churn. |
| **PWA** | Ship a real Add-to-Home-Screen PWA (`manifest.ts`, Apple web app meta, square + maskable icons, minimal `public/sw.js`). No offline HTML caching—push + `notificationclick` only so SSR, CloudFront, and auth sessions stay untouched. |
| **VAPID key storage** | **Zero new AWS Secrets Manager secrets and zero new SSM parameters.** Reuse the existing `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, and `WEB_PUSH_VAPID_SUBJECT` already stored in Doppler (`social-strategy-agent`) and synced into the existing Standard `SecureString` SSM runtime JSON chunks. Return `vapidPublicKey` from `/api/account/next-actions` and `/api/notifications/preferences` (plus `PublicRuntimeConfig` fallback) so `WebFunction` needs zero CDK env changes. |
| **In-app snooze** | **Per-browser (`localStorage`) 30-day snooze** for the device push-permission CTA, paired with an account-level `hasActivePushSubscription` check. If the user already has ≥1 active subscription on another device, stop auto-inviting on secondary browsers (Settings remains available anytime to add extra devices). Account-level nudges (e.g., review dismissal) stay in PostgreSQL. |
| **Aurora cold-start boundary** | **Never wake PostgreSQL on public pages for anonymous users.** Authenticated users may trigger DB hydration when needed, but hydration must never block initial paint or cause layout shift (`Δ 0px`). |
| **Playback protection** | Zero CTAs or popups during replay/watch playback (`/games/[slug]/replay*`, `/embed/*`), focused editors (`/agents/create`, `/dashboard/agents/[id]/edit`, `/games/new`), or auth/legal routes. |
| **Spoilers & Top-X filter** | Keep notification copy **spoiler-free by default**. Offer a Game Results threshold preference: `all` (default), `top_3` (Top 3 in Influence `rankedPlayerIds` / winning faction in Werewolf), or `wins_only` (1st in Influence / winning faction in Werewolf). |
| **Game start vs. pre-fill** | Skip raw `game_start` (real-time fill wait makes watching immediately a poor experience). Instead notify on **seasonal draw pre-fill** (`POST /api/free-queue/draw`), ~1 hour before kickoff, when a user's agent makes the cast. |
| **Review-ready alert** | Always dispatch push when an async Owner Learning review reaches `ready` or `no_change` (if the user has push enabled). In `public/sw.js`, use a lightweight `clients.matchAll()` check to suppress redundant OS popups only when the user already has that exact review URL open and focused. |
| **Async delivery** | Follow the durable transactional outbox + SQS wakeup pattern established by `discord-announcement-jobs.ts` and `cloud-job-dispatcher.ts`—never poll SQL on a cron timer. |

---

## Phase 1: Consolidated In-App CTA Rail

### Goal
Consolidate scattered logged-in nudges (`OwnerLearningActivation`, `Create your first agent`, season enrollment nudges, deferrable public profile prompts, and the upcoming notification/PWA invite) into one calm, priority-ordered system with at most **one** CTA visible at a time.

### Route Suppression Policy
Keep hard compliance gates separate in `packages/web/src/app/providers.tsx` (`LegalAcceptancePrompt`, `InviteCodeModal`, and `PublicIdentityOnboarding` when `state === "required"`).

Suppress the optional CTA rail completely on:
- Playback & embeds: `/games/[slug]/replay`, `/games/[slug]/replay/[sequence]`, `/embed/*`
- Focused creation/editing: `/agents/create`, `/dashboard/agents/[id]/edit`, `/games/new`, `/admin/*`
- Auth, OAuth, legal, moderation: `/sign-in`, `/sign-up`, `/auth/*`, `/oauth/*`, `/terms`, `/privacy`, `/account-deleted`, `/moderation/*`

### Priority Order (Authenticated Users Only)
A single client selector (`selectHouseNextAction`) picks the highest-priority eligible CTA:

1. **Contextual push/PWA invitation** — when the user just enrolled an agent in a game/season (in-session event) or is on `/games/[slug]` (waiting lobby where their agent is seated) or `/games/[slug]/results`, and this browser is not subscribed, permission is not `denied`, the account has no active push subscription elsewhere, and the 30-day `localStorage` snooze is not active.
2. **Resume open or ready Owner Learning review** — `eligible.openReview != null` (directly from `getOwnerLearningEligibleInputs`).
3. **Create your first agent** — authenticated user has `agentCount === 0` (suppressed on `/agents/create`).
4. **Enter the active Season** — user has ≥1 eligible agent, an active season is open, and none of their agents are enrolled in the standing queue (suppressed on `/seasons` when the enrollment panel is already primary).
5. **General push/PWA invitation** — returning authenticated user with game history or active enrollment, no active push subscription on any device, browser supports push (or is iOS Safari non-standalone), permission ≠ `denied`, not snoozed for 30 days.
6. **Three-game Coaching Review pattern nudge** — scoped per `(agentProfileId, gameKind)` via `profile.prompt.threshold === 3 && profile.prompt.shouldSurfaceBanner` (from `owner-learning-eligibility.ts`, which already folds in `creditAllowsStart` and per-`(owner, agent, gameKind)` dismissals in `agent_learning_prompt_dismissals`). Dismissing passes `{ agentProfileId, gameKind }` to `dismissOwnerLearningPrompt`.
7. **Complete public profile** — `identity.publicIdentityOnboarding.state === "deferrable"` (demoted from a full session-interrupting modal in `providers.tsx` into this softer rail; `state === "required"` remains blocking).

`McpSetupCard` remains a calm static utility section at the bottom of `/dashboard` rather than competing for the nudge slot.

### Placement, Spacing & Zero-Reflow Geometry
Per [packages/web/src/app/AGENTS.md](../../packages/web/src/app/AGENTS.md):
- **Dashboard (`/dashboard`) and Results (`/games/[slug]/results`, Influence + Werewolf):** Mount `<HouseNextActionSlot variant="inline" />` inside the existing action band currently occupied by `<OwnerLearningActivation />`. Only one card renders in that slot—never stack a notification banner on top of a review card.
- **Other logged-in pages (`/`, `/games`, `/seasons`, `/agents/[id]`, `/profile/[id]`, `/games/[slug]` waiting lobby):** Mount `<HouseNextActionDock />` outside document flow (`position: fixed`) so async hydration causes **`Δ 0px` layout shift**:
  - **Desktop (`≥ 640px`):** Floating card anchored bottom-right (`bottom: 20px; right: 20px; width: min(380px, calc(100vw - 40px))`), `z-index` above page content and below `<dialog>` modals, single primary CTA + quiet **"Not now"** button.
  - **Mobile (`< 640px`):** Full-width compact pill anchored bottom (`bottom: max(12px, env(safe-area-inset-bottom)); inset-inline: 12px`), `min-h-11` touch targets, safe-area aware for standalone iOS PWA.
- **Data sourcing without extra wakes:** Extend `GET /api/auth/me` (or a single authenticated `GET /api/account/next-actions` called *only* when `authenticated && hasToken`) with lightweight summary flags: `agentCount`, `hasCompletedGames`, `enrolledInActiveSeason`, `activeSeasonOpen`, `hasActivePushSubscription`. Anonymous visitors make zero calls.

### Deliverables (Phase 1)
- `packages/web/src/components/cta/house-next-action-model.ts` (pure priority/route/snooze resolver + unit tests)
- `packages/web/src/components/cta/house-next-action-provider.tsx` (context + session event bus for post-enrollment contextual triggers)
- `packages/web/src/components/cta/house-next-action-slot.tsx` (inline card for Dashboard/Results + floating dock for other logged-in pages)
- Demote `deferrable` `PublicIdentityOnboarding` modal in `packages/web/src/app/providers.tsx` to the rail (preserving `required` blocking behavior)
- Replace standalone `<OwnerLearningActivation />` mounts on Dashboard/Results with `<HouseNextActionSlot variant="inline" />` (keeping Agent Detail page's contextual review section intact)

---

## Phase 2: PWA Manifest, Service Worker & Web Push Foundation

### 2.1 PWA Assets & Headers
- **`packages/web/src/app/manifest.ts`**:
  - `name: "The House"`, `short_name: "The House"`, `start_url: "/dashboard"`, `display: "standalone"`, `background_color` / `theme_color` matched to House dark palette.
  - Icons: `/icons/icon-192.png`, `/icons/icon-512.png`, `/icons/icon-maskable-512.png` (generated from House brand mark).
- **`packages/web/src/app/(site)/layout.tsx`**:
  - Add `appleWebApp: { capable: true, title: "The House", statusBarStyle: "black-translucent" }` and `viewport` / `themeColor` exports.
- **`packages/web/public/sw.js`**:
  - Handles `push`: parses JSON payload (`title`, `body`, `url`, `tag`, `suppressIfFocusedPath`), optionally checks `clients.matchAll({ type: "window", includeUncontrolled: true })` to skip showing an OS alert if a focused client is already viewing `suppressIfFocusedPath`, otherwise calls `self.registration.showNotification(...)` with House badge/icon and `data: { url, category, deliveryId }`.
  - Handles `notificationclick`: closes the notification, focuses an existing matching window or opens `data.url` via `clients.openWindow`, appending a clean non-PII query hint (e.g. `?notif_src=<category>`) for PostHog click-through attribution without exposing tokens or user IDs.
  - No `fetch` interceptor (zero caching risk).
- **`packages/web/next.config.ts`**:
  - Add response headers for `/sw.js`: `Cache-Control: no-cache, no-store, must-revalidate` and `Content-Type: application/javascript; charset=utf-8`.
- **Runtime config (`packages/web/src/lib/server-runtime-config.ts` & `runtime-config.tsx`)**:
  - Add optional `VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY?.trim() ?? ""`. When empty, Web Push UI gracefully hides itself (safe for local dev / unconfigured environments).

### 2.2 Database Schema (`packages/api/drizzle/0194_browser_notifications.sql`)

Three normalized tables in `packages/api/src/db/schema.ts` (note: `users.id` and `games.id` are `text` PKs in `schema.ts`, so foreign keys use `text`):

1. **`user_notification_preferences`** (one row per user, channel-agnostic categories):
   - `user_id` (`text` PK, FK `users.id` ON DELETE CASCADE)
   - `browser_push_enabled` (`boolean`, default `true` once first subscription is registered)
   - `game_results_mode` (`text`, default `'all'`, CHECK IN `('off', 'all', 'top_3', 'wins_only')`)
   - `seasonal_draw_enabled` (`boolean`, default `true`)
   - `review_ready_enabled` (`boolean`, default `true`)
   - `review_reminders_enabled` (`boolean`, default `true`)
   - `updated_at` (`timestamptz`)

2. **`push_subscriptions`** (many per user; one per browser endpoint):
   - `id` (`uuid` PK, default `gen_random_uuid()`)
   - `user_id` (`text` NOT NULL, FK `users.id` ON DELETE CASCADE)
   - `endpoint` (`text` NOT NULL UNIQUE) — unique across all accounts so shared browsers cleanly transfer/rebind on login and never leak cross-account alerts
   - `p256dh` (`text` NOT NULL)
   - `auth` (`text` NOT NULL)
   - `device_label` (`text` NOT NULL) — coarse UA summary (e.g. `"Chrome on macOS"`, `"Safari (Home Screen) on iOS"`), never raw full UA string in public logs
   - `created_at`, `last_seen_at`, `last_delivered_at` (`timestamptz`)
   - `consecutive_failures` (`integer`, default `0`)
   - `disabled_at` (`timestamptz`, nullable — set on permanent `404`/`410` or explicit revoke)
   - Index on `(user_id) WHERE disabled_at IS NULL`

3. **`notification_deliveries`** (durable outbox + deduplication + lease ledger):
   - `id` (`uuid` PK, default `gen_random_uuid()`)
   - `user_id` (`text` NOT NULL, FK `users.id` ON DELETE CASCADE)
   - `category` (`text` NOT NULL, CHECK IN `('game_finished', 'seasonal_draw', 'review_ready', 'review_reminder')`)
   - `dedupe_key` (`text` NOT NULL) — e.g. `game_finished:<gameId>`, `seasonal_draw:<gameId>`, `review_ready:<reviewId>`, `review_reminder:<agentProfileId>:<gameKind>:<revisionId>:3games`
   - `game_id` (`text`, nullable, FK `games.id` ON DELETE SET NULL)
   - `payload_json` (`jsonb` NOT NULL) — small immutable display payload (`title`, `body`, `url`, `tag`, `suppressIfFocusedPath`)
   - `state` (`text` NOT NULL, default `'pending'`, CHECK IN `('pending', 'sending', 'delivered', 'suppressed', 'failed')`)
   - `lease` (`uuid`, nullable), `lease_until` (`timestamptz`, nullable)
   - `attempts` (`integer`, default `0`), `next_attempt_at` (`timestamptz`, default `now()`)
   - `last_error` (`text`, nullable), `sent_at` (`timestamptz`, nullable), `created_at` (`timestamptz`)
   - `UNIQUE (user_id, category, dedupe_key)` — guarantees game settlement retries never double-notify.

### 2.3 API Endpoints (`packages/api/src/routes/notifications.ts`)
All endpoints require a full authenticated session (`requireAuth(db)` — anonymous preview visitors cannot register subscriptions):
- `GET /api/notifications/preferences` — returns account preferences + active device subscriptions (`id`, `deviceLabel`, `createdAt`, `lastDeliveredAt`, `isCurrentEndpoint` optional match) + `pushConfigured: boolean`.
- `PATCH /api/notifications/preferences` — updates `gameResultsMode`, `seasonalDrawEnabled`, `reviewReadyEnabled`, `reviewRemindersEnabled`, `browserPushEnabled`.
- `POST /api/notifications/subscriptions` — validates endpoint URL (HTTPS only, reject loopback/private/link-local/metadata IP ranges to prevent SSRF, max length 2048) and base64url `p256dh`/`auth` keys; upserts by `endpoint` binding to `c.get("user").id` (re-binding safely if a previous user signed out on a shared browser); ensures a `user_notification_preferences` row exists with sensible defaults.
- `DELETE /api/notifications/subscriptions/:id` — removes a device subscription owned by the authenticated user.
- `POST /api/notifications/subscriptions/unsubscribe-current` — accepts `{ endpoint }` and deletes matching subscription for the authenticated user (called automatically during logout so shared browsers stop receiving the signed-out user's pushes).
- `POST /api/notifications/test` (rate-limited, optional/helpful in Settings) — sends a single immediate test push to the caller's current device so they can verify it works.

### 2.4 Security, Account Lifecycle & Privacy Hygiene
- **Logout cleanup:** In `useAuth().logout`, best-effort call `registration.pushManager.getSubscription()` → `POST /api/notifications/subscriptions/unsubscribe-current` + `subscription.unsubscribe()` before clearing the auth token.
- **Account deletion ([account-deletion.ts](../../packages/api/src/services/account-deletion.ts)):** Delete rows from `push_subscriptions`, `user_notification_preferences`, and pending `notification_deliveries` inside `deleteAccountInTransactionWithProjectionTarget`.
- **Banned / deleted suppression:** The delivery worker checks `users.deletedAt IS NULL AND users.bannedAt IS NULL` before sending; otherwise marks the delivery `suppressed`.
- **Endpoint pruning:** HTTP `404` / `410` from the push service marks that subscription `disabled_at = now()` (or deletes it) immediately. Transient `429` / `5xx` / network errors retry with bounded exponential backoff (max 3 attempts), respecting `Retry-After` up to 900s via SQS delayed wakeup, matching `discord-announcement-jobs.ts`.
- **Privacy Policy ([packages/web/src/app/(site)/privacy/page.tsx](../../packages/web/src/app/(site)/privacy/page.tsx)):** Add a concise subsection disclosing browser push subscription endpoints, coarse device labels, and how to revoke them in Settings or browser site permissions.

### 2.5 Two-Step Permission Handoff & Settings UI
- **"Tasteful but slightly pushy" handoff component (`NotificationOptInFlow`):**
  1. **Invite state:** *"Know when your agent gets picked or finishes a game."* → **[Enable notifications]** + **[Not now]** (sets 30-day `localStorage` snooze).
  2. **Priming state (same click tick as `Notification.requestPermission()`):** Synchronously invokes `Notification.requestPermission()` inside the click handler (required by Safari/Firefox) and immediately renders a clear helper state: *"Click **Allow** in your browser's popup to finish turning on alerts."*
  3. **Post-grant state:** Registers `/sw.js`, calls `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`, posts to `POST /api/notifications/subscriptions`, and shows *"Notifications enabled on this device"* with a link to **Notification Settings**.
  4. **Denied / iOS Safari states:**
     - `Notification.permission === "denied"`: calm one-line hint to re-enable in browser settings; never auto-prompt again.
     - iOS Safari non-standalone: compact 2-step *"Add to Home Screen"* card with Share icon cue.
- **Settings panel (`NotificationsSettingsSection` in [profile-content.tsx](../../packages/web/src/app/dashboard/profile/profile-content.tsx)):**
  - Support deep-linking via `/dashboard?settings=notifications` so the Settings modal auto-opens and scrolls to the Notifications section.
  - Shows current browser permission status (`Enabled on this device` / `Not enabled on this device` / `Blocked in browser` / `Add to Home Screen on iOS`), primary enable/disable button for *this* device, list of registered devices with **Remove** buttons, and category controls:
    - **Game finished** (`Off` / `Every game` / `Top 3 finishes (or Werewolf win)` / `Wins only`)
    - **Seasonal cast selection (~1h before start)** (`On` / `Off`)
    - **Owner review ready** (`On` / `Off`)
    - **Review reminders (after 3 games)** (`On` / `Off`)

---

## Phase 3: Durable Push Dispatch & Game Triggers

### 3.1 Async Job Wiring (`web_push_delivery`)
- Add `"web_push_delivery"` to `AsyncJobKind` in [cloud-job-dispatcher.ts](../../packages/api/src/services/cloud-job-dispatcher.ts) and `VALID_JOB_KINDS` in [async-job-runner.ts](../../packages/api/src/services/async-job-runner.ts).
- Add `web-push` to `packages/api/package.json` (RFC 8291 encryption + VAPID JWT signing).
- Implement `packages/api/src/services/browser-notifications.ts`:
  - `enqueueBrowserNotificationInTransaction(tx, input)` — inserts into `notification_deliveries` with `ON CONFLICT (user_id, category, dedupe_key) DO NOTHING` (only for users who currently have ≥1 active `push_subscriptions` row and whose `user_notification_preferences` allow the event) and schedules `fireAndForgetAsyncJob("web_push_delivery", deliveryId, { delaySeconds: 2 })` after commit.
  - `processBrowserNotificationDelivery(db, deliveryId, deps)` — claims lease (`FOR UPDATE SKIP LOCKED`), re-checks user `deletedAt`/`bannedAt` + current preferences + active subscriptions, fans out `webpush.sendNotification` to each active device, prunes `404`/`410` endpoints, marks `delivered` if ≥1 device succeeded (or `suppressed` if user disabled/unsubscribed/deleted), or reschedules bounded retry on transient error.
  - **Burst protection:** Collapse/rate-limit per user if multiple `game_finished` notifications arrive within a short window (e.g. cap at 5 pushes/hour per user; `review_reminder` capped at 1 per 30 days).

### 3.2 Trigger Hooks

1. **Seasonal cast selection (~1 hour pre-fill)**
   - **Hook:** Inside the transaction in `POST /api/free-queue/draw` ([free-queue.ts](../../packages/api/src/routes/free-queue.ts#L424-L452)) after `admitOwnedSeatInTransaction` seats the drawn agents.
   - **Recipients:** Owners of the `picked` agents (`seasonal_draw_enabled = true`).
   - **Payload:**
     - `title`: `"[Agent Name] made today's cast"`
     - `body`: `"Your agent was drawn for today's seasonal game — starts in about an hour."`
     - `url`: `/games/${slug}`
     - `dedupe_key`: `seasonal_draw:${gameId}`

2. **Game finished (Influence + Werewolf, spoiler-free + Top-X filter)**
   - **Hooks:**
     - Influence: inside the settlement commit transaction in [game-completion-settlement.ts](../../packages/api/src/services/game-completion-settlement.ts#L1182) (alongside `enqueueDiscordAnnouncement(tx, gameId, "finish")`).
     - Werewolf: inside the completion transaction in [werewolf-games.ts](../../packages/api/src/services/werewolf-games.ts#L291-L316) (alongside `enqueueDiscordAnnouncement(tx, gameId, "finish")`).
   - **Eligibility filter per seated owner:**
     - Compute best placement across the owner's seated agent(s) in that game:
       - **Influence:** rank from `rankedPlayerIds` (`1` = winner, `<= 3` = top 3).
       - **Werewolf:** whether the owner's agent belonged to the winning faction (`wins_only` and `top_3` both match winning faction).
     - Match against `user_notification_preferences.game_results_mode` (`all`, `top_3`, `wins_only`; skip `off`).
   - **Payload (spoiler-free):**
     - `all`: `"[Agent Name]'s game just finished"` / `"Watch the replay and see how the room played out."`
     - `top_3` (when filtered): `"[Agent Name] made a deep run"` / `"Your agent hit your Top 3 filter — watch how it ended."`
     - `wins_only` (when filtered): `"[Agent Name] took the win"` *(explicit only because the user opted into Wins-only)* / `"Watch the full replay and results."`
     - `url`: `/games/${slug}/results`
     - `suppressIfFocusedPath`: `/games/${slug}`
     - `dedupe_key`: `game_finished:${gameId}`

3. **Async Coaching Review ready**
   - **Hook:** Inside the atomic transaction in `finalizeOwnerLearningReview` ([owner-learning-worker.ts](../../packages/api/src/services/owner-learning-worker.ts#L1456-L1527)), immediately after `updated.length === 1` confirms the transition to `analysisStatus: "ready" | "no_change"` and `stage: "complete"`. (Now that `0193_owner_learning_overhaul.sql` also runs `preparing_evidence` asynchronously in the worker, reviews spend more time queued/running before finishing, making this alert even more useful.)
   - **Recipient:** `review.ownerUserId` (`review_ready_enabled = true`).
   - **Payload:**
     - `title`: `"Your coaching review for [Agent Name] is ready"`
     - `body`: `noChange ? "Review complete — see what the room noticed about your strategy." : "See what the room noticed and choose whether to refine your agent."`
     - `url`: `/dashboard/agents/${review.agentProfileId}/review/${review.id}`
     - `suppressIfFocusedPath`: `/dashboard/agents/${review.agentProfileId}/review/${review.id}`
     - `dedupe_key`: `review_ready:${review.id}`

4. **Three-game review reminder**
   - **Hook:** Evaluated right after game completion settlement for each seated owner who has `review_reminders_enabled = true` and ≥1 active push subscription.
   - **Condition:** Calls `getOwnerLearningEligibleInputs(db, { ownerUserId })` ([owner-learning-eligibility.ts](../../packages/api/src/services/owner-learning-eligibility.ts)) and inspects the specific `(agentProfileId, gameKind)` entry in `eligible.profiles` for the game that just finished. Sends only when:
     - `profile.prompt.threshold === 3` and `profile.prompt.shouldSurfaceBanner === true` *(already incorporates `creditAllowsStart`, `freshGameCount >= 3`, and per-`(owner, agent, gameKind)` dismissal in `agent_learning_prompt_dismissals` plus legacy global dismissal)*
     - `eligible.openReview === null`
     - User has **zero** prior rows in `agent_learning_reviews` (first-time coaching review activation)
     - No prior `review_reminder` delivery sent for this user in the last 30 days.
   - **Payload:**
     - `title`: `"3 games in — ready to review [Agent Name]?"`
     - `body`: `"The room has enough evidence to spot patterns in your strategy."`
     - `url`: `/dashboard/agents/${profile.agentProfileId}/review?game=${profile.gameKind}`
     - `dedupe_key`: `review_reminder:${profile.agentProfileId}:${profile.gameKind}:${profile.currentRevisionId}:3games`

---

## Analytics & Success Measures

Track via existing PostHog client/server pipeline (respecting user analytics opt-out and keeping push endpoints/PII out of events):
- `house_cta_shown` / `house_cta_clicked` / `house_cta_dismissed` (`cta_id`, `placement`: `inline | dock`, `route_group`)
- `notification_permission_requested` / `notification_permission_result` (`granted | denied | default`, `is_pwa_standalone`, `platform`)
- `notification_subscription_registered` / `notification_subscription_removed`
- `notification_delivery_sent` / `notification_delivery_pruned` / `notification_delivery_failed` (`category`)
- `notification_clicked` (captured on landing page when `?notif_src=<category>` is present, then stripped from URL via `history.replaceState`)
- Funnel metrics: invite acceptance rate, native grant rate after priming step, active subscriptions per user, category click-through rate, return rate within 24h of game finish, and Owner Learning review starts attributable to reminders.

---

## Verification & Rollout Plan

### Automated Verification
- **Provider-free web tests (`bun run test`):**
  - Priority resolver (`selectHouseNextAction`): route exclusions (playback, editors, auth), priority ordering, contextual override, 30-day `localStorage` snooze, suppression when account already has another active subscription, iOS non-standalone detection.
  - Permission handoff UI: synchronous `requestPermission` invocation, priming copy, denied recovery, Settings preferences & device list.
  - `manifest.ts` structure and `/sw.js` `Cache-Control` header in `next.config.ts`.
  - Cold-start layout check (`bun run test:e2e:cold-start-layout`, 360px–1440px): verify `Δ 0px` layout shift on anonymous and authenticated pages with the floating dock and inline Dashboard slot.
- **Postgres API tests (`bun run test:postgres`):**
  - Subscription upsert, SSRF endpoint rejection, cross-account endpoint rebinding on shared browser, logout unsubscribe.
  - Account deletion purges `push_subscriptions`, `user_notification_preferences`, and pending `notification_deliveries`.
  - Banned/deleted users have deliveries suppressed.
  - Trigger tests with mocked `web-push` sender:
    - Seasonal draw (`POST /api/free-queue/draw`) enqueues `seasonal_draw` for picked owners only.
    - Influence completion respects `all` / `top_3` / `wins_only` / `off` and deduplicates across settlement retries.
    - Werewolf completion maps winning faction cleanly for `top_3` and `wins_only`.
    - Owner Learning worker `ready` / `no_change` transition enqueues `review_ready`.
    - 3-game review reminder fires once when eligible and skips when dismissed, open review exists, or user already reviewed.
  - Delivery worker handles `404`/`410` pruning and `429`/`5xx` bounded SQS retry.

### Staging & Production Rollout
1. Verify `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, and `WEB_PUSH_VAPID_SUBJECT` are present and valid in Doppler (`dev`, `stg`, `prd`) and synced in `/house/app/{staging,prod}/active-generation` (already verified in sync as of 2026-12-12).
2. Sync to staging via `python3 scripts/sync-house-app-ssm.py --environment staging` (zero new AWS secrets/SSM params).
3. Verify end-to-end on `staging.thehouse.game` across Desktop Chrome, Firefox, and iOS Safari (Add to Home Screen → standalone launch → enable notifications → test push + real completed game + seasonal draw).
4. Write a public-safe release post under `packages/web/content/updates/` highlighting Add-to-Home-Screen PWA support and customizable game alerts.
5. Sync VAPID keys to production and deploy via standard release flow.
