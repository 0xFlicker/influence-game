# The House product analytics

PostHog US project **671431** measures the browser journey. Dashboard:
https://us.posthog.com/project/671431/dashboard/2224772

## Configuration

The web runtime reads `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN` into `/runtime-config`.
Server conversion delivery reads that same environment variable; provide it to
both web and API/worker processes. No separate server token variable is needed.
This is a public ingestion token, not a personal API credential. It is configured
in production Doppler (`social-strategy-agent/prd`) and the local ignored web
`.env.local`. The production release already allows `NEXT_PUBLIC_*` through its
web environment filter. Deployment, including the normal manual production gate,
is required before live visitors emit these events.

The browser SDK sends ingestion requests through `https://k.thehouse.game`, the
PostHog reverse proxy. The proxy and its DNS/TLS routing are managed outside this
repository; confirm they route SDK ingestion and static assets to the US project
before releasing. Source-map uploads still use `https://us.posthog.com`.
The SDK's UI host also stays at `https://us.posthog.com` for toolbar links.

Collection is limited to `thehouse.game`; localhost, previews and staging do not
pollute the production project. Signed-out visitors initialize PostHog as soon as
regional consent and runtime configuration resolve (without waiting for auth
hydration); visitors with a stored browser session token wait for auth hydration
so admin, sysop, and producer accounts are excluded before any event fires.
Admin, OAuth, and callback routes are excluded. Identify uses only the public
account UUID; logout/account switching resets the analytics identity. Global
Privacy Control (GPC) disables advertising measurement (sale/sharing opt-out)
while leaving first-party product analytics governed by regional rules and
user preferences; deprecated Do Not Track (DNT) is ignored. Regional consent
and cookieless fallback rules are described below.

> **PostHog project requirement:** Enable **Cookieless tracking (server hash mode)**
> in PostHog Project 671431 (**Settings → Project → Web analytics**) so pre-consent
> cookieless events from EEA/UK/Switzerland are ingested instead of dropped.

## Event contract

All events have `channel=web` and `environment=production`.

- `$pageview`: sanitized current URL, SDK referrer/device/session attribution,
  and validated campaign attribution (next section).
- `$pageleave`: SDK-managed browser exit event with previous-page duration and
  scroll metadata. In-app navigation carries that metadata on the next pageview;
  no duplicate manual leave event is sent for each route change.
- `$web_vitals`: controlled by the PostHog project's Web Vitals setting. The SDK
  configuration leaves performance capture unset to honor that setting.
- `$exception`: browser errors and promise rejections observed by Next's early
  client entry point, React route and root boundaries, live game transport, and
  runtime configuration load failures. Reports use the active analytics and account preference gate.
- `api_request_failed`: browser API failures carry a controlled code and summary,
  browser release, endpoint template, method, status, duration and first-party
  coordinates (or their absence reason). Expected request cancellation is excluded.
- `agent_creation_opened`: entry into public creation, with `flow`.
- `join_opened`, `join_agent_selected`: saved-agent selector opened/submitted.
  An open selector emits its opening once capture becomes active; selectors
  closed before readiness are never backfilled.
- Operations `agent_creation_turn`, `agent_generation`, `agent_portrait`,
  `agent_save`, `influence_join`, `werewolf_join`, `daily_entry` each emit
  `_requested`, `_succeeded`, `_failed`. Attempts share `attempt_id`. Outcomes
  include `duration_ms`, and requests include an endpoint label. Failures
  include HTTP status (0 when the browser receives no response).
- `watch_opened`, `watch_started`, `watch_seeked`, `watch_progress`,
  `watch_buffer_end_reached`, `watch_moment_reacted`: shared director engagement. Properties include
  `watch_id`, `game_id` (Influence UUID or Werewolf slug), `game_kind`, `watch_mode`
  and canonical `position` when available (`watch_moment_reacted` also records `cue_key`,
  `previous_cue_key`, `sentiment`, `tap_count`, `elapsed_ms`, `cue_duration_ms`,
  `active_part`, and `audience`). First-party watch progress, daily-deduped active view counts
  (HMAC-hashed with 26-hour TTL, zero cookies/PII), and moment reactions are stored independently
  in DynamoDB (`HouseWatchState-{env}`) with zero Aurora wake and lazily flushed to PostgreSQL
  (`game_watch_stats`, `watch_moment_reactions`) on DB wake and daily at 09:05 UTC.

Success means the browser received and decoded a successful API response, not a
button click. These events are best-effort browser telemetry, **not server audit
records**: blocked analytics or a lost response can omit committed successes.
Authoritative conversions are the server events below; browser events explain
interaction and abandonment and are never the only conversion evidence.
Daily Free acceptance is queue entry, not proof of seating in a match.

## Campaign attribution

Supported fields, retained after format validation in the browser sanitizer
(`packages/web/src/lib/analytics-privacy.ts`), first-party retention
(`packages/web/src/lib/campaign-attribution.ts`) and the server validator
(`packages/api/src/services/campaign-conversions.ts`):

| Field | Query parameter | Meaning |
| --- | --- | --- |
| source / medium / campaign | `utm_source` / `utm_medium` / `utm_campaign` | Campaign source |
| creative | `utm_content` | Creative/ad identity |
| audience | `utm_term` | Audience/keyword identity |
| click ID | `gclid`, `fbclid`, `msclkid`, `ttclid`, `dclid`, `gbraid`, `wbraid` | Platform click identifier |
| landing variant | `landing_variant` | Landing-page variant |
| onboarding variant | `onboarding_variant` | Onboarding experiment assignment (kept separate from acquisition) |
| starter identity | `starter_prompt`, `starter_skill` | Starter prompt/skill **IDs only**, never prompt text |

Before this change, the sanitizer deleted `utm_content`, `utm_term` and
`gclid`/`fbclid`/`msclkid`, and the other click IDs were never captured, so no
creative or click-level attribution survived. Now validated values are kept
(including nested `$set`/`$set_once`/`$initial_*` forms); values that fail the
format checks, unlisted `utm_*` fields and `search_keyword` are dropped.
Credentials, OAuth codes, emails and prompt text are still removed by the
URL/exception scrubbers — that protection is scoped to secret-bearing fields
and is unchanged.

Retention: the first eligible non-direct touch and the latest non-direct touch
are stored with timestamps, first in consent-gated browser storage, then on
`user_campaign_attribution` after authorized account linking
(`POST /api/attribution/retain`, plus the signup request payload). The authenticated
endpoint also synchronizes both effective tracking preferences, including denials
when no attribution exists. First touch
is never overwritten; a direct visit never replaces the last non-direct touch.
The browser exposes a 90-day window helper, but the current report does not
apply a date window or implement assist analysis. It groups recorded outcomes by
first-touch attribution; do not describe it as a dated acquisition-cohort report. Missing attribution is reported as `unknown` — identity is never
inferred from IP addresses or fabricated across devices.

Remaining gaps: pre-consent touches are not queued or backfilled (see Regional
consent), anonymous pre-signup creation is stitched in PostHog by `identify`
but has no server visitor-to-account claim, and cross-device journeys without
sign-in stay unattributed.

## Share attribution

Admin → People → Share attribution reports totals for each active sharing
account and its links. `GET /api/admin/share-attribution` requires `view_admin`
and accepts `account` (the public account UUID) and `page`. Opens count eligible
browser navigations. Signups count committed new accounts whose first eligible
touch was a share link. Agent ready and season entry each count unique accounts
from those signups that reach the outcome. The House report counts each outcome
independently and shows all retained history.

The visitor's analytics permission governs share measurement. An open receipt
records the link and visit time. Signup associates the receipt with a new account
and a receipt can credit one signup. A later campaign retains its usual attribution fields
when an earlier share owns signup credit in the share report. Analytics
withdrawal clears the signup's share attribution and later outcomes while
preserving aggregate opens and permitted campaign fields.

PostHog receives `share_link_opened` from the browser and the existing server
conversion events with dedicated analytics UUIDs `share_link_id` and
`sharing_account_id` when applicable. The visitor remains the actor on each
event. The House admin report maps those UUIDs to links and accounts. Among the
external analytics destinations, PostHog alone receives the share IDs.
[By sharing account](https://us.posthog.com/project/671431/insights/ozCR40wm) and
[by short link](https://us.posthog.com/project/671431/insights/GDdmCrN7) use the
same breakdown value across the ordered open → signup → agent ready → season
entry steps. Both default to a 30-day reporting period and conversion window.
Measurement starts with new account-owned links. Verify a fresh consented journey
after deployment and compare the event properties with the admin report.

## Server conversion events

Recorded in `campaign_conversion_events` by
`packages/api/src/services/campaign-conversions.ts`, inside the mutation's
transaction where the mutation owns one, with deterministic IDs so retries,
switches, repeated requests and replays cannot duplicate a conversion.
`distinct_id` is always the public account UUID, never the internal user ID.
Attribution is the owner's retained first touch; channel is `web`, `mcp`
(with the OAuth `clientId` from the MCP auth context, never tool arguments)
or `api`.

| Event | Fires when | Deduplication ID |
| --- | --- | --- |
| `signup_completed` | New account row committed (`created === true` only) | `signup:{userId}` |
| `agent_creation_started` | First successful creation-assistant turn per account | `agent_creation_started:{userId}` |
| `agent_created` | Agent profile created (each additional agent counted separately) | `agent_created:{agentId}` |
| `agent_ready` | Agent published and eligible (immediate publish or screening publication) | `agent_ready:{agentId}:{revisionId}` |
| `season_entry` | Enrolled in the intended season (queued or switched) | `season_entry:{userId}:{seasonId}` |
| `game_placed` | Placed in a game (distinct from enrollment; not yet emitted) | reserved |
| `mcp_linked` | MCP account linking (not yet emitted; MCP conversions already carry channel/client) | reserved |
| `owner_returned` | Existing account signs in on a new UTC day (reactivation, never signup) | `owner_returned:{userId}:{date}` |

Signup counts unique new accounts. Ready-agent and season-entry columns count
unique accounts independently; returning owners can contribute to those columns.
They are not yet restricted to the signup cohort. Enrollment
(`season_entry`) is not placement (`game_placed`), and returning viewing is
measured by identified `watch_*` events on days after signup together with
`owner_returned`; no server watch event is claimed.

Privy, managed and Farcaster web signup, Agent Profile submissions, and Daily Free entry
can pass the current PostHog session ID when browser analytics is active. The
server validates the UUID, honors DNT/GPC, and checks the account's analytics
preference under the consent lock. For screened Agent Profiles the submitted
revision carries the session through asynchronous publication. The resulting
`agent_ready` still records the actual publication time and its system
`channel=api`. The session belongs to the original web submission.

Only the PostHog delivery of these three outcomes receives `$session_id`. The
outbox clears it after delivery or analytics withdrawal. Withdrawal also clears
pending revision links, and account deletion removes both. Existing conversions
have no historical session ID to backfill. Apply migration 0177 and roll out
the API and conversion workers before serving the updated web client. In Web
Analytics, select `signup_completed`, `agent_ready`, or `season_entry` via
**Add conversion goal**.
Verify a fresh consented journey in both the event stream and Web Analytics,
including the originating browser session for a screened publication.

Delivery checks the account preference immediately before sending. The account
row lock serializes withdrawal, event capture, and delivery across workers; no
new send starts after withdrawal is acknowledged. Requests already sent cannot
be recalled. PostHog, Meta, Google, TikTok, and X each have independent five-attempt upload budgets and
five-second HTTP timeouts. Missing configuration consumes no attempts. A
delivered destination is not resent when another retries. PostHog receives a
stable event UUID through the [US ingestion API](https://posthog.com/docs/api/capture);
Ad platforms receive a deterministic conversion ID. Unsupported funnel events
are `not_applicable`, not delivered. Google processing has a separate polling
schedule described below. The worker drains on shutdown.

Signup tracking runs in a separate bounded transaction after account creation.
The signup request parser passes both tracking choices and campaign attribution
to this transaction. The server applies privacy overrides, validates campaign
fields, and snapshots delivery eligibility when it records the signup.
Failure logs a payload-free warning and does not prevent session issuance. The
worker reconciles missing signup events from canonical account records older
than one minute (allowing the signup transaction to finish), keeping
the original creation time. Recovery is internal-only (`suppressed`) because
historical permission cannot be inferred; re-running recovery is idempotent.
Historical account recovery is not a new paid conversion.

## Advertising-platform feedback

The server outbox supports Meta, Google Ads Data Manager, TikTok Events API,
and X Conversion API. Configuration is per destination. The adapters are deployed; live provider
acceptance must be verified separately after credentials are configured.
The browser sends no ad pixel. Turnstile and signup capacity are enforced independently of tracking consent and campaign attribution.

Only three authoritative outcomes are sent: `signup_completed`, `agent_ready`,
and `season_entry`. Agent readiness and free season enrollment are never
labelled purchases, and payloads contain no invented revenue. The bidding
objective remains a campaign setup decision.

| Destination | Mapping and matching | Configuration |
| --- | --- | --- |
| Meta | `CompleteRegistration`, `AgentReady`, `SeasonEntry`; SHA-256 public account ID, retained `fbclid` as timestamped `fbc`, and captured browser user agent for web events | `META_PIXEL_ID`, `META_CAPI_ACCESS_TOKEN` |
| Google Ads | A distinct `UPLOAD_CLICKS` conversion action for each outcome; retained `gclid`, `gbraid`, or `wbraid` | OAuth client ID/secret/refresh token, customer ID, three action IDs; see operations guide |
| TikTok | `CompleteRegistration`, custom `AgentReady` and `SeasonEntry`; SHA-256 public account ID and retained `ttclid` | `TIKTOK_PIXEL_ID`, `TIKTOK_EVENTS_ACCESS_TOKEN` |
| X | A distinct Events Manager event ID for each outcome; retained `twclid` | Pixel ID, three event IDs, Ads API consumer key/secret and user access token/secret |

Google and X events without their matching click identifier are
`not_applicable`; we do not substitute email, phone, IP, or fingerprinting.
The event's frozen first acquisition touch supplies identifiers, including
when later outcomes happen over MCP/API. This does not add cross-device or
view-through attribution. TikTok/Meta can receive the hashed public account ID
without a click ID. No payload includes wallet addresses, private strategy,
prompts, or credentials in URLs.

[TikTok custom web events](https://ads.tiktok.com/resources/help/article/custom-events?lang=en)
currently support reporting but not campaign optimization. Optimize toward
standard `CompleteRegistration` until an appropriate supported objective is
chosen; do not rename free enrollment to a purchase. X requires a developer
app with Ads API access and an authorized Ads Manager account. Set up events
in [X Events Manager](https://docs.x.com/x-ads-api/measurement/web-conversions)
using Lead/Custom types appropriate to these free outcomes.

Google uses the current [Data Manager offline conversion API](https://developers.google.com/data-manager/api/devguides/events/google-ads/offline/send-events),
not the legacy Google Ads click-upload endpoint. Enable Data Manager in the
OAuth project; authorize `https://www.googleapis.com/auth/datamanager` with
offline access. Use Website (Import from clicks), type `UPLOAD_CLICKS`, actions
owned by the configured customer. Customer IDs have ten digits without
hyphens; action IDs are numeric. For braided click IDs, do not configure
one-per-click counting, which Google rejects. Complete Google's applicable
account/measurement terms in the Ads UI before activation.

Google receives the affirmative advertising-measurement choice as `adUserData =
CONSENT_GRANTED` only when explicitly recorded at event capture. Regional
default permission is `CONSENT_STATUS_UNSPECIFIED`, not a fabricated grant;
Google may reject it according to account defaults and consent requirements.
`adPersonalization` is always `CONSENT_DENIED`. The saved explicit-choice
metadata does not change the regional policy or re-enable a denied account.
Later acceptance never changes an older event's consent snapshot.

Each destination obeys its purpose-specific account permission and the shared withdrawal lock,
including DNT/GPC and MCP/API outcomes. Migration `0169_ad_platform_conversions`
defaults Google/TikTok/X statuses to `suppressed` on existing rows; only newly
captured permitted events become `pending`. Re-enabling tracking never
backfills suppressed events. Missing configuration consumes no attempts; adding
credentials can deliver eligible new rows that were waiting as `unconfigured`.

Google destination identity, TikTok pixel ID, and X pixel/event IDs are
committed before sending. Credential rotation does not redirect pending retries
to new conversion actions. Correct a misconfigured frozen destination only
after confirming whether that event was already accepted by the provider.

### Delivery acknowledgements and retries

- PostHog and Meta retain their existing HTTP acknowledgement behavior.
- TikTok requires HTTP success and response `code = 0`; HTTP 200 with an error
  code is a failed attempt. X requires HTTP success and exactly one
  `data.conversions_processed`, with no errors.
- Google ingestion returns a `requestId`, which is persisted as `processing`,
  not delivered. Its separate diagnostics check starts after 30 minutes,
  backs off by 1.3 to hourly, and stops after 25 checks or the 24-hour window.
  See [Google diagnostics](https://developers.google.com/data-manager/api/devguides/diagnostics).
- Only Google's matching-destination `SUCCESS` marks delivery. `FAILED` means
  every record failed and can retry under the five-upload budget. A failed
  status read retains the accepted request and never starts another upload.
  `PARTIAL_SUCCESS` or unresolved processing becomes `review_required`;
  inspect diagnostics for the saved request ID before any manual replay.
- Each attempt preserves the original conversion ID and mutation timestamp.
  These provide the platforms' deduplication keys; provider acceptance and
  attribution are distinct, and network ambiguity cannot establish an
  end-to-end exactly-once guarantee.
- Existing `platform_status` and `platform_attempts` remain Meta-specific.
  Google, TikTok, and X each have their own status, attempt, and error columns.
- Google/TikTok/X errors have separate payload-free columns. Retries never
  expose provider response bodies, access tokens, or refresh tokens in logs.
  `delivered_at` is populated only after PostHog and every applicable ad
  destination has completed (historically suppressed destinations are skipped).

Configure worker credentials only for environments authorized to send real
conversions. Verify each configured platform's event diagnostics with an
explicitly authorized test journey before launching advertisements or spend.

## Campaign reporting

Internal source of truth: `GET /api/admin/campaign-report` (admin permission)
returns campaign totals and creative/landing-variant breakdowns with explicit
`level` fields. Campaign totals include cost per signup, ready-agent owner and
season entrant when campaign spend is supplied from the platform export
(`?spend={"campaign":amount}`). Creative rows contain counts and null costs;
campaign-level spend cannot establish a creative-level cost. Spend is never invented or
stored as revenue; generation/service costs are tracked separately from
advertising spend. PostHog dashboard 2224772 remains the interaction funnel
(spend has no in-repo source and stays platform-side until supplied).
Report platform-reported results separately from internal results: they
differ by consent loss, platform attribution windows, conversion delay
(server events carry the mutation timestamp; platform delivery is async),
duplicate handling (deterministic IDs internally; `event_id` on the
platform), and traffic scope. Browser collection excludes non-production hosts, staff and
private routes; the internal server report includes operational outcomes and
requires admin permission. Configure production delivery tokens only in production.
Returning viewers are identified watchers on days after signup; timezone for
daily returning counts is UTC.

## Watching semantics

The director is sampled every 250 ms. Only visible, playing, advancing samples
count. Pauses, loading waits, seek jumps and browser-sleep gaps are excluded.
`watch_progress` flushes deltas every 30 seconds and on visibility/page exit.
`active_seconds` measures wall time; `new_content_seconds` measures the union of
viewed content intervals per cue in this mounted watch session. Rewatching an
interval adds active time but not new coverage. Playback speed therefore affects
content seconds without multiplying wall time. Sampling conservatively omits cue
boundary intervals and the final partial sample. Browser termination can lose a
last batch. These are engagement estimates, not proof of human attention.

Sum `active_seconds` / 60 for total watch minutes. Sum per `watch_id` before taking
median/percentiles for session duration. Never average individual heartbeat
increments to report average session watch time. Coverage is deduplicated within
a mounted watch session only. `watch_buffer_end_reached` is NOT completion: Werewolf
loads bounded windows and seeking can reach the end. No completion percentage is
claimed without a whole-game playable-duration denominator. Trailers are separate
from this full-game instrumentation and are not included in watch time.

## Funnels

Use ordered funnels, production/web filters, and raw counts alongside percentages.

1. Assisted creation: `agent_creation_opened` → `agent_generation_succeeded` →
   `agent_save_succeeded` (7 days). Also retain the direct opened → saved funnel
   for advanced creation and returning drafts.
2. Influence/Werewolf: `join_opened` → respective join requested → succeeded
   (1 day). Filter the opening event by `game_kind`. Direct create-and-join flows
   can bypass the saved-agent selector; use request → success to cover all entry.
3. Daily Free: `daily_entry_requested` → `daily_entry_succeeded`.
4. Watching: `watch_opened` → `watch_started` → `watch_progress`. Hold `watch_id`
   constant to avoid combining unrelated viewing sessions.
5. Navigation: use PostHog paths from `$pageview` and the explicit events. Web
   Analytics provides entry-page/referrer and campaign exploration.

## Privacy and reliability

Analytics omits request/response bodies, agent text, wallet addresses and emails.
Browser error messages follow the controlled classifier rules below. Autocapture,
dead clicks, heatmaps, and surveys are enabled (console log capture is enabled for
session replays). SDK-generated URLs lose queries and fragments; referrers retain
origin and cleaned pathname (query/fragment stripped, emails redacted) so referral
posts remain attributable without leaking secrets. The recorder's URL masking hook
also strips credentials, queries and fragments from rrweb metadata and SPA URLs.
DOM session recording runs across general public and gameplay pages (excluding
`/admin`, `/auth`, `/sign-in`, `/sign-up`, `/oauth`, `/callback`, `/discord`,
`/privacy`, `/embed`, `/dashboard/profile`, and `/dashboard/agents/*/edit|review`)
with `maskAllInputs: true`, `maskTextSelector: "[data-analytics-mask]"`, and
`blockSelector: '[data-analytics-private], iframe'`. Review actual masking
with a controlled account before relying on recordings for diagnosis.

Analytics failure never retries or blocks a product mutation. Tests cover private
URL stripping, operation allowlisting, unchanged API outcomes, speed, seeks,
repeat coverage, pauses, stalled clocks and browser sleep.

## Error reports and source maps

Browser diagnostics use safe classifications (including React error codes,
hydration mismatches, chunk load failures, and network fetch failures) under
full or pre-consent cookieless telemetry. Reports exclude arbitrary exception
messages, rejected values, request and response bodies, credentials, cookies,
and user or agent text. The Next.js browser entry installs listeners before
hydration, starts regional preference lookup early, and buffers up to 10
cold-start errors in volatile memory until consent and SDK initialization
resolve; the buffer is flushed if telemetry activates and discarded immediately
if the visitor opts out or is excluded. A mounted React error boundary can
report its currently displayed failure when telemetry activates, if the failure
was observed under the same preference and had no known denial.

The root fallback includes its own styles and serves the House Host portrait
as a static asset. Retry makes a fresh request for Next.js server-render
errors and resets client errors in place. The portrait is a transparent
Blender render of the streaming model's curious beat from
`house-host/art/blender/house-speaking-v005/house-speaking-v005.blend`, frame 172.

Reports retain the deployed browser SHA and controlled route labels such as
`/season-:number/create`. V8 and WebKit/Firefox stack locations and browser event
coordinates are normalized to first-party production Next.js chunks. PostHog
associates native debug IDs with these URLs and uses the symbolicated frames
for issue grouping. Frameless reports include `no_frames_reason` and use their
controlled category, route and source for grouping. Browser reports of a Next.js
server-render failure carry its numeric digest when available. Match it against
`[server-error]` in private web-server logs.

For generation triage, split `api_request_failed` by the exact anonymous and
authenticated endpoint names and then by `error_origin` and `error_code`. The
existing generation funnel still shares `attempt_id` with this diagnostic. The
API issues a fresh `X-House-Request-Id` per HTTP response. Match the browser's
`request_id` to `[request-error]` in the API logs. The browser's attempt ID stays
local to browser analytics and generation idempotency keeps its separate key.
The API marks application failures and confirmed upstream HTTP, transport,
timeout and output failures. A Cloudflare challenge is explicit proxy evidence.
A gateway status without those signals is unattributed. Where a Cloudflare Ray
ID is available, use it to match the edge request.

Private process logs receive API responses with 5xx status, Next.js request
exceptions and failed server API reads, plus worker job, polling and startup
errors at the instrumented boundaries. These records include a service,
controlled code, release, first-party coordinates or an absence reason, and
available request, render-attempt or job correlation. Durable worker journals
and their existing ownership rules still apply. The cutout worker also records its
recipe and the failing phase. The Discord Lambda records its execution version
and invocation ID when the runtime supplies them. Inspect the edge's operational
logs for failures that never enter an app process.

Main CI web-image builds use `@posthog/nextjs-config` to generate native Turbopack
debug IDs, upload maps to US project 671431, and attach release `the-house-web`
with the full git SHA. The GitHub Actions repository secret
`POSTHOG_PERSONAL_API_KEY` needs PostHog error-tracking write access. It is passed
only to the web build via a BuildKit secret, never a public env var, build arg,
runtime env or image layer. `POSTHOG_UPLOAD_SOURCEMAPS=1` selects this release-build
step; local and PR preview builds do not upload maps or need the credential.
The PostHog integration handles credential and upload failures normally; there
are no separate secret-presence checks. Upload failure stops the build before image push.
The compiler hook scopes upload and deletion to `<distDir>/static`, the browser
bundles. Server and build-tool chunks are excluded: build-tool chunks can lack
native debug IDs, and server exceptions use the private service logs.
The web package pins and explicitly selects PostHog CLI 0.18.10; the plugin's
default resolver otherwise selects its webpack dependency's older CLI, which
does not support these native Turbopack IDs.
The plugin deletes browser maps after upload; Docker additionally checks that no static
`.map` files remain before packaging the runtime. Production promotes this same
immutable image, so the uploaded maps match the shipped chunks.

Tests exercise the installed plugin's compiler hook with a fake upload transport:
release IDs and native debug IDs, upload-before-delete, and failing the build on
upload errors. The local browser proof can match a captured chunk ID and coordinate to its
Turbopack source map without a PostHog upload. Production ingestion and upload
permissions require release verification. In production, use a naturally occurring
consented exception to verify its controlled summary, release and source frame.
Check the packaged image for the absence of public browser source maps.

## Release verification

After the code is deployed, use a non-staff account and a tagged public landing
link. In browser network tools, confirm SDK requests use `k.thehouse.game` and
succeed, including static assets and event ingestion. Confirm one entry in
PostHog Activity, anonymous-to-account continuity, creation/join requested and
confirmed outcomes, and watch increments. Pause and
hide the replay to confirm time stops; seek forward and verify coverage does not
jump. Use existing saved agents where possible; do not spend on generation merely
to test analytics. Navigate between public pages, then leave the site and confirm
the final `$pageleave` and previous-page duration. With Web Vitals enabled in the
project, confirm `$web_vitals` arrives. Both SDK events must carry production/web
properties and obey the same exclusions, URL sanitization and opt-out as custom
events. Verify the opt-out stops events. Dashboard empty/sample states
before production collection are not traffic evidence.

## Regional consent (updated December 11, 2026)

Strict opt-in applies only to the **EEA (EU-27 + IS, LI, NO), the United Kingdom (`GB`),
and Switzerland (`CH`)**, plus unknown/unclassified country values (`null`, `XX`, `T1`).
The **United States and Rest of World** default to **opt-out** (both optional purposes
enabled by default, no bottom banner; users manage choices anytime via **Tracking
preferences** in the site footer or `/privacy#analytics`).

In opt-in regions prior to an explicit choice, the banner displays **Accept all**,
**Reject optional**, and **Customize** (revealing independent checkboxes for Product
analytics and Advertising measurement, **Save choices**, **Purpose details**, and the
Privacy Policy link). While undecided in an opt-in region, PostHog runs in
`cookieless_mode: "on_reject"` with `opt_out_capturing_by_default: true` and
`opt_out_persistence_by_default: true` — zero cookies or localStorage, no `identify()`,
no person profiles, and no session recordings — providing aggregate audience counts,
Web Vitals, and site-reliability diagnostics. Choosing **Reject optional** disables
all optional measurement, including cookieless measurement.

Landing campaign parameters are held in volatile memory (never browser storage) until
consent resolves so accepting on an opt-in banner preserves the initial touch.
Global Privacy Control (`navigator.globalPrivacyControl` / `Sec-GPC: 1`) disables
**advertising measurement** only; first-party product analytics and share attribution
remain governed by regional rules and explicit user choices. Deprecated Do Not Track
(`DNT`) is ignored. Blocked `localStorage` falls back to in-memory session preferences
rather than disabling analytics completely.

`/analytics-region` reads `CF-IPCountry` (with `CF-Ray`) or `CloudFront-Viewer-Country`
(with `X-Amz-Cf-Id`) and returns only country and policy mode with caching disabled.
Privacy Policy version was bumped to `2026-12-11` (`CURRENT_PRIVACY_VERSION` /
`PRESENTED_LEGAL_ACCEPTANCE.privacyVersion`) to reflect these updates.

## Account preference and operational reporting

`user_analytics_preferences` stores independent effective account-wide analytics and advertising choices.
Missing preferences fail closed for collection/delivery, but are not stored as
an explicit rejection. A later resolved regional preference can initialize them;
already-suppressed events remain suppressed. Browser signup transmits the effective choice
only after regional consent is ready; DNT/GPC override acceptance. Signed-in
browsers synchronize even a rejection with no campaign touch. An existing
account denial survives automatic sync from another tab/device; re-enabling
requires a fresh explicit choice with the current preference version. A delayed
enable retry cannot override a newer withdrawal. MCP/API conversions consult the
same record. Attribution writes also require the current version, so an in-flight
touch from before withdrawal cannot be restored after re-enabling. Initial sync
returns the version; subsequent browser requests supply it.

Events captured without a purpose’s permission have its destinations permanently
`suppressed`. Withdrawal suppresses only that purpose’s pending delivery. Shared
attribution is cleared when neither purpose permits it. Re-enabling permits future events only. Browser requests are
serialized and bound to the current account; stale responses cannot enable a
new session, and account switching clears the previous account's touches. A
failed sync stops browser tracking; the server change takes effect only when
acknowledged. Browser choice persists locally. Failed synchronization retries with a bounded
backoff (up to 30 seconds), and navigation also resynchronizes it.

Operational account/agent/enrollment records and internal outcome counts remain
available when analytics is off. They do not authorize optional browser histories
or ad attribution. The privacy page discloses this distinction and Meta, Google, TikTok, and X sharing.
Migration 0173 adds the advertising preference and suppresses pre-disclosure ad
outbox entries without changing PostHog eligibility or operational outcomes.
Apply it with a coordinated API/worker cutover: stop old conversion writers
and delivery workers before the migration, then run the updated API and workers.
Release the browser and server contracts together. An older binary is not a safe
rollback target once independent preferences exist: it does not honor the
advertising choice. No production migration or
provider delivery is part of local verification.

Migration 0167 suppresses pre-existing events without recorded permission and
clears their attribution; it preserves all product records and outcome counts.

`GET /api/admin/campaign-report` returns rows with `level: campaign | creative`.
Campaign rows have null creative/landingVariant fields and use campaign spend
for cost calculations. Creative rows retain outcome counts but all spend/cost
fields are null until actual creative-level spend is supported. Never add the
counts of campaign totals to their creative breakdowns. Spend inputs must be
finite, nonnegative amounts. For $100 and 8 signups the campaign cost per signup
is $12.50; creatives with 6 and 2 signups do not each receive $100 of spend.

Regression coverage: `campaign-conversions.test.ts` exercises real PostgreSQL
withdrawal/re-enable, unknown preferences, MCP behavior, independent delivery
retries, signup write failure/recovery, and campaign/creative totals.
`campaign-consent-sync.test.tsx` exercises the real React component with delayed
transport responses, withdrawal during an allow request, and account switching.
`analytics-consent.test.ts` covers regional policy, GPC, cross-tab withdrawal and
browser attribution clearing. `tracking-preferences.test.tsx` covers controls,
reopening, advertising-only capture without a PostHog token, redirects and account
switching. The four purpose combinations, per-purpose queued withdrawal and
legacy migration are covered by the policy and PostgreSQL conversion tests.
No live provider delivery is required for tests.


### Meta browser request metadata

Migration `0170_campaign_browser_user_agent` adds private browser metadata to
account tracking preferences and conversion events. Authentication and fresh,
version-matched attribution sync read the actual HTTP `User-Agent` header only
when effective advertising permission allows retention. Empty, over-1024-character,
and control-character values are rejected. No IP address is retained.

Each new web conversion snapshots the latest consented browser user agent;
asynchronous agent readiness can use that retained browser context. Retries use
the event snapshot, never the delivery worker's user agent or a later login.
Only Meta receives `user_data.client_user_agent`; it is not a campaign dimension
or a PostHog/custom-event property. API/MCP conversions remain system-generated
and never inherit this browser metadata. Withdrawal clears both the retained
value and event snapshots, including already-delivered records locally.

Historical web events without a captured user agent are suppressed for Meta
without consuming attempts or backfilling metadata. Other destinations retain
their independent behavior. Re-enabling permission does not revive suppressed
rows. Dataset Quality API and browser pixel JavaScript are not required by this
server adapter.

After production credentials are loaded by the API/game worker, delivery can
start automatically. Before spending on ads, verify a consented signup in Meta,
then agent readiness and season entry; confirm denial sends nothing. The worker
does not currently expose a `test_event_code` configuration. A separate Meta
Test Events request must use that code explicitly and must not be confused with
proof that the application's real outbox delivered successfully.

## Account deletion

Account deletion removes account-linked click identifiers, browser user-agent
data, MCP client identifiers, per-user watch resume history (`user_watch_progress`
and DynamoDB `USER#<id>` entries), personal links on `watch_moment_reactions`
(preserving anonymous aggregate moment counts), and the public analytics identity from local
conversion records. It also removes share attribution from the closed account's
conversions and detaches the account from its own short links. Historical
outcome totals and campaign labels remain;
delivery for the closed account stops. Already-accepted entries may still produce
local `game_placed` outcomes, with no public identity or advertising delivery.
This scoped removal prevents continued personal tracking after deletion without
discarding campaign attribution for other accounts. PostHog person/event/recording
erasure is queued separately; see [account deletion](account-deletion.md) for
provider configuration, acknowledgement semantics, and retained-record limits.
