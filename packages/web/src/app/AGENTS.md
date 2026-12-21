# Page Loading, Cold-Start, and Reflow Guide (`packages/web/src/app/`)

Every user-facing page in The House must load fast when Aurora PostgreSQL Serverless v2 is paused at `0.0 ACU`, present a calm cold-start state when a DB wake is genuinely needed, and avoid layout reflow across transition stages. These rules complement the root `AGENTS.md`. For concrete CSS/route examples, see [docs/cold-start-loading.md](../../../../docs/cold-start-loading.md).

## 1. Data-Loading Architecture

- **Public projections & SSR first:** Public discovery and profile pages (`/`, `/seasons`, `/games`, `/games/[slug]` metadata cards, `/agents/[id]`, `/profile/[id]`, static pages) must render immediately from SSR + S3-backed canonical public APIs (`/api/homepage/scenes`, `/api/seasons{,/bundle}`, `/api/public-games/{overview,page,preview}`, `/api/games/recently-finished`, `/api/postgame/trailers`, `/api/championships/:slug`, `/api/leaderboard`, `/api/public/agents/:id{,/card,/art}`, `/api/players/:id`) without waking PostgreSQL on cache hit.
- **Segment user-scoped hydration:** Hydrate authenticated data asynchronously inside pre-reserved slots without blocking or hiding rendered public content.
- **No idle background polling:** Never add `setInterval` or TanStack `refetchInterval` loops on idle pages — continuous requests prevent Aurora Serverless v2 from auto-pausing to `0.0 ACU`. Poll only during active jobs, live matches, or waiting lobbies (`refetchIntervalInBackground: false`).
- **No browser-storage API caching:** Never cache API payloads in `localStorage` or `sessionStorage`; use S3 projections, HTTP `Cache-Control`/`ETag`, and CloudFront caching.
- **Keep static routes static:** In `(site)/layout.tsx` and static routes (`/`, `/about`, `/rules`, `/updates`, `/privacy`, `/terms`), avoid unnecessary `headers()`/`cookies()` calls when `WEB_BASE_URL` is set so CloudFront caches cookie-free HTML.

## 2. Required Page States

Every data-dependent page (`loading.tsx` / `<Suspense>`) must handle:
1. **Instant Shell / SSR Paint:** Render `<Nav />` and landmarks on frame 0; never gate public content on client auth readiness.
2. **Initial Loading (`stage="initial"`):** Geometry-matched skeleton; never flash cold-start warnings during fast warm loads (< 2.5–3s) or ship bare `"Loading..."` strings.
3. **Cold-Start Waking (`stage="waking"`):** Promote via `useColdStartStage`, `HouseColdStartState`, or `HouseWakeNotice` on wake threshold or HTTP `503` `code: "database_waking"` (`markHouseWaking()`).
4. **Extended Wake (`stage="extended"`):** Transition smoothly in place (`"Almost ready…"`) while automatic retries finish.
5. **Hydrated / Content:** Populate user-scoped controls/artwork in place inside reserved slots.
6. **Empty:** Genuine empty data only — never fall through to empty while loading or after a wake/network error.
7. **Error / Recovery:** Render `HouseColdStartError` (or waking-aware equivalent) with `Try again` and a safe secondary link.

## 3. Zero-Reflow Layout & Motion Rules

- **Design heroes for cold-start parity; ban `position: absolute` on peer content blocks** (metric panels, enrollment cards, callouts, wake notices). Reserve `position: absolute` for decorative backgrounds, scrims, and masked artwork; keep sibling content in shared Grid/Flex flow so overlap is impossible.
- **Match shell geometry:** Loading shells (`loading.tsx`, `SeasonLoadingState`, `GameLibrarySkeleton`, `GameEntrySkeleton`) must mirror outer width/bleed, margins, `min-height`, column templates, and media `aspect-ratio`. Keep `<Nav />` locked to `min-h-10` and never render `"Checking session..."` in the header.
- **Never pop wake banners into flow above rendered content:** Use reserved `HouseWakeNotice` variants (`bar`, `inline`, `slot`) or a CSS Grid `1 / 1` reservation cell so grid child counts and heights stay fixed (`Δ 0px`) across `initial` → `waking` → `extended` at all viewports (including 360px mobile).
- **Reserve list & card footprints:** Render height-matched skeleton items for async lists; use `font-variant-numeric: tabular-nums` on dynamic counters/standings and explicit `aspect-ratio` on media frames.
- **House-native beacons & accessibility:** Use `HouseWakeEmblem` + `HouseWakeCadence` (`packages/web/src/components/cold-start/house-cold-start.tsx`) — never refilling progress bars or generic spinners. Mark decorative SVGs `aria-hidden="true"`, expose stage changes with `role="status" aria-live="polite"`, and provide `prefers-reduced-motion: reduce` fallbacks.

## 4. Verification Checklist

1. Verify `initial` → `waking` → `extended`, `503 database_waking` recovery, and manual retry.
2. Verify anonymous SSR paint and authenticated hydration cause zero header/hero/content shift and add no idle polling or browser-storage API caches.
3. Run `bun run check`, `bun scripts/check-test-classification.ts`, and affected web tests (`universal-cold-start.test.tsx`, `seasons-cold-start.test.tsx`, `seasons-ssr-snapshots.test.tsx`, `paged-overview.test.tsx`, plus route tests).
4. **Hero or loading-layout changes require real-browser geometry verification:** run `bun run test:e2e:cold-start-layout` (`e2e/cold-start-layout.spec.ts`, 360px–1440px) since `happy-dom` cannot catch CSS overlap or wrapping reflow.
