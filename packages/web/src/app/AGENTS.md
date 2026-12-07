# Page Loading, Cold-Start, and Reflow Guide (`packages/web/src/app/`)

Every user-facing page in The House must load fast when Aurora PostgreSQL Serverless v2 is paused at `0.0 ACU`, present a calm and engaging cold-start state when a database wake is genuinely needed, and avoid layout reflow across transition stages.

These rules complement — and never relax — the root `AGENTS.md` guardrails (including viewer/Studio/video presentation parity, no scrollable containers inside player pictures, and paid attribution preservation).

---

## 1. Data-Loading Architecture

- **Public snapshots & SSR first:** Public discovery and profile pages (`/`, `/seasons`, `/games`, `/games/[slug]` metadata cards, `/agents/[id]`, `/profile/[id]`, static pages) must render immediately from SSR + S3-backed public read projections (`/api/public/snapshots/*`, `/api/public/agents/:id{,/card,/art}`, `/api/players/:id`) without waking PostgreSQL on cache hit.
- **Segment user-scoped hydration:** Authenticated data (user roster, queue enrollment, permissions, dashboard history, drafts) hydrates asynchronously on the client inside pre-reserved slots without blocking or hiding the already-rendered public page.
- **No idle background polling:** Never add `setInterval` or TanStack `refetchInterval` loops on idle pages — continuous background requests prevent Aurora Serverless v2 from auto-pausing to `0.0 ACU`. Poll only while an active in-flight job, live match, or waiting lobby explicitly requires live updates, and stop automatically when idle (`refetchIntervalInBackground: false`).
- **No browser-storage API caching:** Never cache API payloads in `localStorage` or `sessionStorage`. Use server-side S3 projections, HTTP `Cache-Control` / `ETag`, and CloudFront edge caching instead.
- **Keep static routes static:** In `(site)/layout.tsx` and static marketing/reference routes (`/`, `/about`, `/rules`, `/updates`, `/privacy`, `/terms`), do not call `headers()` or `cookies()` unnecessarily when `WEB_BASE_URL` is configured, so CloudFront can cache cookie-free HTML cleanly.

---

## 2. Required Page States

Every data-dependent user-facing page (and its `loading.tsx` / `<Suspense>` boundary) must account for all applicable stages:

1. **Instant Shell / SSR Paint**
   - Render `<Nav />`, page landmarks, and primary structure immediately on frame 0.
   - Public pages must never gate public content behind client auth readiness.
2. **Initial Loading (`stage="initial"`)**
   - Show a calm skeleton matching the loaded page's exact layout geometry.
   - Never flash a cold-start warning during fast warm loads (< 2.5–3s), and never ship bare `"Loading..."` strings on user-facing pages.
3. **Cold-Start Waking (`stage="waking"`)**
   - Automatically promote via `useColdStartStage`, `HouseColdStartState`, or `HouseWakeNotice` once a request crosses the wake threshold or receives HTTP `503` with `code: "database_waking"` (`markHouseWaking()`).
   - Explain clearly that The House rests between visits and is coming online (~15s).
4. **Extended Wake (`stage="extended"`)**
   - Transition smoothly in place to reassuring copy (`"Almost ready…"`) while automatic retries finish.
5. **Hydrated / Content**
   - Populate user-scoped controls and artwork in place inside reserved slots. Public sections already on screen must stay anchored.
6. **Empty**
   - Render honest, domain-specific guidance for genuine empty data only. Never fall through to an empty state when a request is still loading or failed with a wake/network error.
7. **Error / Recovery**
   - Render `HouseColdStartError` (or a domain equivalent with `waking` awareness) with an explicit `Try again` action and a safe secondary navigation link. Never leave users on a raw 500 or unrecoverable blank state.

---

## 3. Zero-Reflow Layout Rules

Layout jumps during `SSR → auth hydration → initial loading → cold-start waking → hydrated` are defects. Follow these rules on every route:

- **Design every hero around cold-start parity — never use `position: absolute` for peer content cards:**
  - Every page hero must be explicitly designed so its cold-start state (House chamber-lantern emblem, heading, waking detail, 3-beat cadence, and companion metadata skeletons) and its hydrated state occupy the exact same flow containers without overlap or vertical jump.
  - **Ban `position: absolute` on peer content blocks** (metric panels, enrollment cards, callouts, wake notices). Reserve `position: absolute` strictly for decorative backgrounds, gradient scrims, and masked artwork anchored to their own non-text region. Sibling content blocks must always share a Grid or Flex stack so overlap is structurally impossible at any viewport width or text length.
  - Loading shells (`loading.tsx`, `SeasonLoadingState`, `GameLibrarySkeleton`, `GameEntrySkeleton`) must mirror the exact outer container width/bleed, top margin, `min-height`, column template, and media `aspect-ratio` of the loaded view.
  - **Example (`/seasons`):** Both `.seasonMasthead` and `.loadingMasthead` share one stacked `.mastheadColumn` on the left (`[title + entry controls or cold-start status]` above `[Season enrollment card or skeleton]` in normal flex-column flow across all viewports) and anchor the full-body agent cutout / silhouette to `.mastheadArt` on the right, preserving `margin-top: 150px` (`130px` on mobile), `padding: 30px clamp(20px, 3vw, 52px)` (`25px 18px` on mobile), and matched height (`min-height: 654px` desktop / `628px` mobile) whenever intake is active.
  - **Example (Public profiles):** `/agents/[id]/loading.tsx` and `/profile/[id]/loading.tsx` must use the full-bleed `public-profile.module.css` `.page` / `.hero` / `.heroInner` / `.content` wrapper rather than a narrow boxed container.
  - **Example (Global `<Nav />`):** Keep the nav row locked to `min-h-10` so hydrating `Create agent` / `Sign in` actions never changes header height. Never render `"Checking session..."` text in the header; `InfluenceSessionCoordinator` sets `authenticated: true` optimistically for stored/refreshable sessions while keeping `ready: false` for protected gates (`AuthGate`, `AdminGate`, `ProductAnalytics`) until `/api/auth/me` or `/api/auth/refresh` settles.
- **Never pop status banners into normal flow above rendered content:**
  - Do not conditionally insert a `HouseWakeNotice` (default `variant="banner"`) above already-rendered sections or as an extra child inside a fixed-row CSS grid (e.g., `/seasons`'s 6-row `.directEntry` grid).
  - Inside dedicated loading shells where the hydrated content replaces the entire panel (such as `GameEntrySkeleton`), use `<HouseWakeNotice active variant="bar" ... />` so the status bar height is reserved from frame 0 and upgrades in place at the wake threshold with 0px shift. Inside shelf/list skeletons whose hydrated counterpart keeps the same heading row (such as `GameLibrarySkeleton` → `EpisodeShelf`), place `<HouseWakeNotice active variant="inline" ... />` inside the already-reserved `44px` `.episode-shelf-heading` row so neither loading-to-waking nor loading-to-hydrated shifts the shelf heading or cards.
  - Inside fixed-height grid slots (like `/seasons` `.entrySelection`), use `<HouseWakeNotice active variant="slot" ... />` inside an already-reserved track so the grid child count never changes.
  - Inside an already-rendered masthead (like `/dashboard`), place wake status inline inside the subline using a CSS Grid `1 / 1` reservation container holding the waking and extended strings (with the emblem gutter included) so wrapping on narrow mobile viewports never expands the masthead or pushes columns downward.
- **Keep `HouseColdStartState`, `SeasonLoadingState`, and `HouseWakeNotice` vertically fixed across stages at every viewport width:**
  - Do not rely on guessed `min-height` values when copy length changes across `initial` → `waking` → `extended` (especially at 360px mobile where word wraps double). Reserve the exact union of all three stages using a CSS Grid `1 / 1` cell whose invisible `::before` / `::after` (`content: attr(data-reserve-a/b); visibility: hidden`) hold the inactive stage strings and an invisible badge sizer reserves the `Cold start` badge wrap, so all three stages measure identically (`Δ 0px`) at every screen width and font zoom level without duplicating DOM text or screen-reader announcements.
- **Reserve list & card footprints:**
  - When hydrating async lists (e.g., `/` Recently Finished, `/dashboard` agent bench & history), render skeleton cards/rows matching the real item heights rather than a single line of loading text.
  - Use `font-variant-numeric: tabular-nums` on dynamic counters, countdowns, and standings, and explicit `aspect-ratio` on media/artwork frames.

---

## 4. Activity Indicators & Motion

- **Use House-native beacons — never refilling progress bars:**
  - Use `HouseWakeEmblem` + `HouseWakeCadence` via `HouseColdStartState` and `HouseWakeNotice` (`packages/web/src/components/cold-start/house-cold-start.tsx`).
  - Do not introduce sweeping/refilling indeterminate progress bars or generic spinner-only loading screens for cold-start waiting.
- **Accessible & reduced-motion safe:**
  - Mark decorative SVG emblems and cadence strips `aria-hidden="true"` and expose stage transitions through `role="status" aria-live="polite"`.
  - Provide `@media (prefers-reduced-motion: reduce)` fallbacks for every animation.

---

## 5. Verification Checklist for Page Changes

When adding or editing a user-facing page in `packages/web/src/app/`:

1. Verify all 3 loading/wake transitions (`initial` → `waking` → `extended`) plus `503 database_waking` recovery and manual retry.
2. Verify anonymous SSR paint and authenticated hydration do not shift the header, hero, or primary content blocks (check fixed grid row counts, `margin-top` / `min-height` parity, and reserved wake slots).
3. Confirm no idle polling intervals or `localStorage` / `sessionStorage` data caches were introduced.
4. Run `bun run check`, `bun scripts/check-test-classification.ts`, and affected web test suites (`packages/web/src/__tests__/universal-cold-start.test.tsx`, `seasons-cold-start.test.tsx`, `seasons-ssr-snapshots.test.tsx`, `paged-overview.test.tsx`, and any route-specific tests).
5. **Verify real-browser geometry on hero or loading-state layout changes (`bun run test:e2e:cold-start-layout`):** `happy-dom` unit tests do not compute CSS layout and cannot catch overlapping blocks or wrapping reflow. Run the deterministic local Chromium Playwright geometry suite (`e2e/cold-start-layout.spec.ts`) across mobile (`360px`) through wide desktop (`1440px`) to prove zero sibling overlap, zero vertical shift across `initial → waking → extended → hydrated`, and zero horizontal overflow before merging.
