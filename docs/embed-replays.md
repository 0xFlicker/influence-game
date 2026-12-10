# Embedded Public & Unlisted Replays (`/embed/*` and `/embed/mcp/*`)

The House exposes strictly read-only, cookie-free embed routes for framing **public** and direct-slug **unlisted** **Influence** and **Werewolf** matches (completed, in-progress, or halted, including published **House Cuts**) inside approved host sites (`https://www.flick.ing`, Pocket OS) and SEP-1865 MCP App hosts (`/embed/mcp/*`).

## Routes

### 1. Single Match Replay — `/embed/games/[slug]/replay`

Embeds a single public, completed Influence or Werewolf replay inside a chromeless `100dvh` frame with a compact top bar (~48px), in-frame House Cuts moment switcher (when cuts are published for the active audience), `"Watch on The House ↗"` canonical link, and touch-friendly (`>= 40px`) transport controls.

| Parameter | Scope | Values / Default | Notes |
| --- | --- | --- | --- |
| `audience` | Werewolf / Influence | Werewolf: `mystery` (default), `omniscient` · Influence: `public` (default) | Defaults spoiler-safe (`mystery` for Werewolf, `public` for Influence). |
| `cut` | Both | Published House Cut ID | Resolves the cut's canonical `replayHref` coordinate (sequence + optional cue for Influence; audience-local cursor for Werewolf) without leaving the frame. |
| `step` | Both | Non-negative integer (Influence sequence) · Positive integer cursor (Werewolf when `cursor` omitted) or substep `>= 0` (Werewolf with `cursor`) | Deep-links into a canonical moment. |
| `sequence` | Influence | Non-negative integer | Alias for Influence canonical event sequence. |
| `cursor` | Werewolf | Positive integer (`>= 1`) | Canonical audience-local Werewolf cursor. |
| `cue` | Both | Presentation cue key | Exact presentation cue key (compatible with share links). |
| `t` | Both | Non-negative seconds | Cue-local offset in seconds. |
| `speed` | Both | `0.5`, `1`, `2`, `4` | Playback speed. |
| `thinking` | Both | `0`, `1` | Initial Show thinking toggle (Werewolf Omniscient or Influence). |
| `muted` | Both | `0`, `1` | Music preference (master audio always starts muted on load until user gesture). |
| `volume` | Both | `0`–`1` | Music volume. |
| `theme` | Both | `dark` (default), `light` | Adapts embed chrome (top bar, House Cuts drawer, transport bar, popovers, empty states) while keeping the produced broadcast stage unchanged. |
| `view` | Both | `default` (default), `compact` | Forces compact phone layout; also auto-activates at container width `<= 440px`. |
| `cuts` | Both | `1` / `open`, `0` / `hidden`, omitted (`auto`) | `1` opens the House Cuts drawer on load when cuts exist; `0` hides the switcher button. |

### 2. Curated Showcase — `/embed/featured`

Lightweight read-only showcase listing public completed Influence and Werewolf replays and their published House Cuts, opening any match or cut inline inside the same iframe.

| Parameter | Values / Default | Notes |
| --- | --- | --- |
| `slugs` | Comma-separated public slugs (up to 8) | Optional curated list; non-public, incomplete, or unknown slugs are filtered out. Defaults to recent completed public matches. |
| `game` | `all` (default), `influence`, `werewolf` | Initial game-kind filter. |
| `audience` | `mystery` (default), `omniscient` | Werewolf audience mode for featured cards and inline replay. |
| `theme` | `dark` (default), `light` | Chrome theme. |
| `view` | `default` (default), `compact` | Forces compact layout (auto-adapts `<= 440px`). |

### 3. MCP App Embed Routes — `/embed/mcp/games/[slug]/replay` and `/embed/mcp/featured`

Dedicated read-only, cookie-free embed routes framed by the `ui://influence/playback` SEP-1865 MCP App (`watch_game_replay`). They accept the same query parameters as `/embed/games/[slug]/replay` and `/embed/featured`, allow `public` and direct-slug `unlisted` matches (completed, in-progress, cancelled, or suspended), and keep `/embed/mcp/featured` strictly `public`-only.

### Legacy X Player Card Routes

`/embed/games/[slug]` and `/embed/games/[slug]/[sequence]` remain intact for existing `twitter:card=player` shares.

## Framing, Access & SEO Security Boundaries

Configured in `packages/web/next.config.ts` and `packages/web/src/lib/embed-origins.ts`:

- **Framing allowlist (`/embed/games/:slug/replay`, `/embed/featured`, `/embed`):**
  - `X-Frame-Options` is omitted.
  - `Content-Security-Policy: frame-ancestors 'self' https://www.flick.ing https://flick.ing http://localhost:3000 http://127.0.0.1:3000`
  - Optional extra preview origins may be supplied via `EMBED_FRAME_ANCESTORS` (comma- or whitespace-separated strict `https://` or `http://localhost` / `http://127.0.0.1` origins; wildcards and CSP metacharacters are rejected).
  - `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: strict-origin-when-cross-origin` (plus `<meta name="robots" content="noindex, nofollow">` and `robots.txt` disallow `/embed/`).
- **MCP App embed routes (`/embed/mcp`, `/embed/mcp/:path*`):**
  - `X-Frame-Options` is omitted.
  - `Content-Security-Policy: frame-ancestors *` (required because MCP App hosts sandbox `ui://` frames on unique/ephemeral or opaque `null` origins).
  - `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: strict-origin-when-cross-origin`.
- **Non-embed routes (all ordinary site, auth, OAuth, dashboard, admin, and `/games/*` routes):**
  - Protected against clickjacking with `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`.
- **Read-only, cookie-free, hidden-safe:**
  - Direct-slug `/embed/games/[slug]/replay` and `/embed/mcp/games/[slug]/replay` serve `public` and `unlisted` matches that have started (`completed`, `in_progress`, `cancelled`, `suspended`); `waiting` matches show a compact pre-start notice, and hidden (`hiddenAt !== null`) or unknown slugs return HTTP `404` with a compact unavailable state and no login prompts.
  - `/embed/featured` and `/embed/mcp/featured` remain strictly `public`-only.
  - Uses `anonymousApiFetch` (`credentials: "omit"`), zero cookies/storage requirements, zero analytics/auth providers, and omits mutating actions (such as share-link creation and operator controls).
- **Audio & motion safety:**
  - Master audio always initializes muted (no autoplay audio on load; user gesture required to unmute).
  - Honors `prefers-reduced-motion`.

## `postMessage` Contract

Strictly non-sensitive public metadata only:

- **Embed → Parent (on player ready):**
  ```json
  {
    "type": "thehouse:embed:ready",
    "slug": "neat-black-orb",
    "gameKind": "influence",
    "title": "Neat Black Orb",
    "canonicalUrl": "https://thehouse.game/games/neat-black-orb/replay"
  }
  ```
- **Parent → Embed (from allowed origins on `/embed/*`, or immediate parent `event.source === window.parent` on `/embed/mcp/*`):**
  ```json
  {
    "type": "thehouse:embed:config",
    "theme": "light",
    "muted": true,
    "jump": { "cutId": "cut-1" }
  }
  ```
  - `theme` switches chrome live without reloading or resetting playback position.
  - `muted: true` immediately silences audio (e.g. Pocket OS Silent Mode); `muted: false` lifts the host mute override without ever autoplaying audio prior to an explicit user unmute gesture.
  - `jump` seeks in-frame to a published `cutId` or canonical `{ sequence, cursor, step, cue }` coordinate without reloading.

## Verification

- Unit & header contract tests: `packages/web/src/__tests__/embed-replay.test.ts` and `packages/web/src/__tests__/embed-replay-shell.test.tsx`.
- Real-browser Chromium E2E tests (headers, 404 boundaries, `375×640` & `860×560` geometry, touch targets, zero scrollable stage containers, House Cut jumps, `postMessage` sync, `/embed/featured`): `packages/api/src/e2e/embed-replay.e2e.test.ts`.
