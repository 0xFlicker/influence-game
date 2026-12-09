# Web Cold-Start Loading & Zero-Reflow Layout Patterns

Concrete layout patterns and route examples backing the rules in `packages/web/src/app/AGENTS.md`.

## Hero & Shell Parity Examples

- **Seasons (`/seasons`):** Both `.seasonMasthead` and `.loadingMasthead` share one stacked `.mastheadColumn` on the left (`[title + entry controls or cold-start status]` above `[Season enrollment card or skeleton]` in normal flex-column flow across all viewports) and anchor the full-body agent cutout / silhouette to `.mastheadArt` on the right, preserving `margin-top: 150px` (`130px` on mobile), `padding: 30px clamp(20px, 3vw, 52px)` (`25px 18px` on mobile), and matched height (`min-height: 654px` desktop / `628px` mobile) whenever intake is active.
- **Public profiles (`/agents/[id]`, `/profile/[id]`):** `loading.tsx` must use the full-bleed `public-profile.module.css` `.page` / `.hero` / `.heroInner` / `.content` wrapper rather than a narrow boxed container.
- **Global `<Nav />`:** Keep the nav row locked to `min-h-10` so hydrating `Create agent` / `Sign in` actions never changes header height. Never render `"Checking session..."` text in the header; `InfluenceSessionCoordinator` sets `authenticated: true` optimistically for stored/refreshable sessions while keeping `ready: false` for protected gates (`AuthGate`, `AdminGate`, `ProductAnalytics`) until `/api/auth/me` or `/api/auth/refresh` settles.

## Wake Notice Placement Patterns

- **Dedicated full-panel loading shells** (e.g. `GameEntrySkeleton`): use `<HouseWakeNotice active variant="bar" ... />` so status bar height is reserved from frame 0 and upgrades in place at the wake threshold with 0px shift.
- **Shelf/list skeletons keeping the same heading row** (e.g. `GameLibrarySkeleton` → `EpisodeShelf`): place `<HouseWakeNotice active variant="inline" ... />` inside the already-reserved `44px` `.episode-shelf-heading` row so neither loading-to-waking nor loading-to-hydrated shifts the shelf heading or cards.
- **Fixed-height grid slots** (e.g. `/seasons` `.entrySelection` inside the 6-row `.directEntry` grid): use `<HouseWakeNotice active variant="slot" ... />` inside an already-reserved track so the grid child count never changes.
- **Already-rendered mastheads** (e.g. `/dashboard`): place wake status inline inside the subline using a CSS Grid `1 / 1` reservation container holding the waking and extended strings (with the emblem gutter included) so wrapping on narrow mobile viewports never expands the masthead or pushes columns downward.

## Exact Height Reservation Across Stages (`Δ 0px`)

Do not rely on guessed `min-height` values when copy length changes across `initial` → `waking` → `extended` (especially at 360px mobile where word wraps double). In `HouseColdStartState`, `SeasonLoadingState`, and `HouseWakeNotice`:

- Reserve the exact union of all three stages using a CSS Grid `1 / 1` cell whose invisible `::before` / `::after` (`content: attr(data-reserve-a/b); visibility: hidden`) hold the inactive stage strings, plus an invisible badge sizer reserving the `Cold start` badge wrap.
- This guarantees identical heights across all three stages at every screen width and font zoom level without duplicating DOM text or screen-reader announcements.
