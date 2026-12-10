---
title: SEP-1865 MCP Apps hybrid viewer and House Explorer shell
type: feat
status: complete
date: 2026-12-09
scope: implementation complete
---

# SEP-1865 MCP Apps hybrid viewer and House Explorer shell

Upgrade The House's deployed Game MCP server from its single OpenAI-only stub (`ui://influence/app`) to a standard **SEP-1865 (`io.modelcontextprotocol/ui`)** MCP Apps implementation with additive **pane entrypoints** (`aux_pane` / `global`). Deliver two single-file HTML bundles from one shared frontend package:

1. **Playback Viewer (`ui://influence/playback`)** — a lightweight wrapper around a dedicated MCP embed route (`/embed/mcp/games/[slug]/replay` and `/embed/mcp/featured`) that preserves Presentation Parity and isolates `frameDomains` CSP.
2. **House Explorer Shell (`ui://influence/app`)** — a cross-navigable analytical and management app (round stat sheets, vote matrices, jury breakdowns, turning points, player profiles, alliance graphs, season standings, owned agents, artwork, and learning-review diffs) with zero `frameDomains` and zero `connectDomains`.

In the same track, fix the existing embed routes so **unlisted** and **incomplete/in-progress** matches work properly instead of failing with `404` or "Replay not ready yet".

---

## Decisions and scope

Confirmed on December 9, 2026:

- **Protocol target:** Standard **SEP-1865** (`text/html;profile=mcp-app`, `_meta.ui`, `@modelcontextprotocol/ext-apps`) plus additive pane entrypoints (`_meta["com.google.antigravity/ui"].entrypoints`). Remove legacy OpenAI Apps SDK metadata and bridge (`openai/outputTemplate`, `openai/widgetCSP`, `window.openai`).
- **Host portability:** Every MCP host that supports SEP-1865 (Antigravity, Claude, ChatGPT, Gemini, VS Code, Goose, and future Grok/Meta UI runtimes) gets interactive UI automatically; hosts without UI rendering continue to receive rich `content` text, `structuredContent`, and canonical web links.
- **Hybrid 2-bundle split:** Compile one shared workspace package (`packages/mcp-apps`) into two self-contained HTML files (`playback.html`, `app.html`) rather than one monolithic bundle or per-screen isolated resources.
- **Dedicated MCP embed routes:** Add `/embed/mcp/games/[slug]/replay` and `/embed/mcp/featured` with MCP-specific framing (`frame-ancestors *`) and `postMessage` rules (`event.source === window.parent`), keeping existing `/embed/games/[slug]/replay` (`flick.ing` / Pocket OS) headers untouched.
- **Embed visibility & status fixes:** Allow both `public` and `unlisted` games on direct-slug embed routes (keeping `hiddenAt` as `404` and `/embed/featured` `public`-only), and support incomplete (`in_progress`, `cancelled`, `suspended`) games alongside `completed` games.
- **Auth model:** Explorer views use the caller's existing OAuth bearer token transparently via `app.callServerTool(...)` (no webview cookies). Playback embeds stay strictly read-only and cookie-free for `public`/`unlisted` matches; private/authenticated iframe capability tokens via `postMessage` are documented as an extension point and deferred until truly private game visibility exists.
- **Producer parity:** Remove the `!isProducer` suppression on MCP App resources and tool `_meta.ui` so producer-scoped OAuth tokens receive the same interactive UI surfaces while retaining existing scope/RBAC enforcement on all tool data.
- **Explorer → Playback handoff:** Clicking "Watch replay / Jump to moment" inside `ui://influence/app` sends a message via `app.sendMessage(...)` when the host advertises `message` (opening/updating `ui://influence/playback` in the side pane), and falls back to `app.openLink(canonicalReplayUrl)` on surfaces without conversation messaging (e.g., `global` sidebar views).

Out of scope for the initial build:
- Active-match mutations (voting, Mingle/lobby speech, moderator/phase controls) remain forbidden on the Game MCP server.
- Mutating agent edits or `apply_learning_review` execution without explicit user confirmation in chat (learning reviews are rendered read-only with before/after diffs; applying changes still follows the existing fresh-confirmation policy).
- Authenticated/private-match iframe token minting (no `"private"` game visibility currently exists in `packages/engine/src/game-visibility.ts`).

---

## Current state in the codebase

- **Stub MCP App:** [packages/api/src/game-mcp/app-resource.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/api/src/game-mcp/app-resource.ts) registers `ui://influence/app` with `mimeType: "text/html"`, OpenAI-only `_meta` (`openai/outputTemplate`, `openai/widgetCSP`), and inline `<script>` calling `window.openai.callTool("list_games", ...)`.
- **MCP Server wiring:** [packages/api/src/game-mcp/server.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/api/src/game-mcp/server.ts) advertises `capabilities: { resources: {}, tools: {} }`, suppresses the app resource and `list_games` `appMeta` whenever `isProducer` is true (lines 341–354, 904), and already returns schema-validated `structuredContent` on all House read tools.
- **MCP HTTP Audit:** [packages/api/src/routes/mcp.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/api/src/routes/mcp.ts#L621-L632) tracks `app_resource_fetch` only when `params.uri === INFLUENCE_MCP_APP_RESOURCE_URI`.
- **Embed routes & framing headers:**
  - [packages/web/next.config.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/next.config.ts#L40-L79) and [packages/web/src/lib/embed-origins.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/lib/embed-origins.ts) lock `/embed/games/:slug/replay` and `/embed/featured` to `frame-ancestors 'self' https://www.flick.ing https://flick.ing http://localhost:3000 http://127.0.0.1:3000` (+ `EMBED_FRAME_ANCESTORS`), which blocks ephemeral/opaque MCP App sandbox origins.
  - [packages/web/src/app/embed/games/[slug]/replay/page.tsx](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/app/embed/games/[slug]/replay/page.tsx#L30) rejects `game.visibility !== "public"` (breaking `unlisted` games) and line 84 rejects `game.status !== "completed"` (blocking `in_progress`, `cancelled`, and `suspended` games).
  - [packages/web/src/components/watch/embedded-replay.tsx](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/components/watch/embedded-replay.tsx#L130) hard-blocks `game.status !== "completed"` for Influence, whereas [packages/web/src/components/games/werewolf/werewolf-viewer.tsx](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/components/games/werewolf/werewolf-viewer.tsx#L114-L187) already supports `in_progress`, `cancelled`, `suspended`, and `completed` natively.
  - [packages/web/src/components/watch/embed-replay-shell.tsx](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/components/watch/embed-replay-shell.tsx#L187-L201) ignores `thehouse:embed:config` `postMessage` events from origins not in `EMBED_ALLOWED_HOST_ORIGINS`.
- **Docker & CI build:** [Dockerfile.api](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/Dockerfile.api) builds `packages/api/src/index.ts` via `bun build --target=bun` and copies workspace `package.json` files explicitly. [scripts/check-test-classification.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/scripts/check-test-classification.ts) fails closed on any new workspace package not explicitly mapped to a test lane.

---

## Architecture

### 1. Resource & CSP boundaries

| Resource URI | MIME Type | Purpose | `_meta.ui.csp` | `prefersBorder` |
| --- | --- | --- | --- | --- |
| `ui://influence/playback` | `text/html;profile=mcp-app` | Replay/live embed wrapper + compact MCP action bar | `frameDomains: [webOrigin]`, `resourceDomains: []`, `connectDomains: []` | `false` |
| `ui://influence/app` | `text/html;profile=mcp-app` | Interactive House Explorer + inline stat cards | `frameDomains: []`, `resourceDomains: [...assetOrigins]`, `connectDomains: []` | `true` |

Notes on CSP origins:
- `webOrigin` is resolved from `WEB_BASE_URL` (defaulting to `https://thehouse.game`; supports staging/localhost in non-prod).
- `assetOrigins` is derived from configured public asset base URLs (e.g., `https://assets.thehouse.game`, `https://assets-staging.thehouse.game`, or local API origin in dev) so player portraits and scene artwork render directly without inlining base64 into `CallToolResult` (respecting the 1 MiB trajectory result cap and storage-as-storage rules).
- `connectDomains` stays empty on both resources: all authenticated data fetches go through `app.callServerTool(...)` so credentials stay server-side and every read remains auditable in [packages/api/src/routes/mcp.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/api/src/routes/mcp.ts).

### 2. Tool-to-UI mapping and pane entrypoints

| Tool(s) | `_meta.ui.resourceUri` | Entrypoints (`com.google.antigravity/ui`) | Default behavior |
| --- | --- | --- | --- |
| `watch_game_replay` *(new)* | `ui://influence/playback` | `[{ type: "aux_pane", title: "House Replay" }]` | All args optional (`gameIdOrSlug?`, `audience?`, `cutId?`, `sequence?`, `cursor?`, `step?`, `cue?`, `thinking?`). With a game arg: embeds `/embed/mcp/games/[slug]/replay?...` and updates the open side pane. With `{}` (entrypoint launch): embeds `/embed/mcp/featured` and lists recent replays. |
| `list_games` | `ui://influence/app` | `[{ type: "aux_pane", title: "House Explorer" }, { type: "global", title: "The House" }]` | All args already optional (`{}` returns default catalog). Opens full multi-tab Explorer in side pane or sidebar, or catalog card inline. |
| `read_game`, `read_game_results`, `read_game_brief`, `read_round_facts`, `read_jury_breakdown`, `read_game_turning_points`, `read_player_profile`, `player_timeline`, `read_agent_alliances`, `read_season_standings`, `list_agents`, `get_agent`, `read_agent_artwork`, `read_learning_review` | `ui://influence/app` | *(none — inline in chat)* | Renders focused, auto-sized inline cards/stat sheets (`<= 800 px`) in the conversation with in-place drill-down via `app.callServerTool(...)`. |
| `list_production_scenes`, `read_production_scene`, `read_production_moments`, `get_production_render` *(Phase 4)* | `ui://influence/app` | *(none — inline in chat)* | Producer inspection views gated by existing `producer` / `producer:media` / `producer:render` scopes. |

Tool visibility & protocol negotiation:
- Standard read tools omit `visibility` (defaulting to `["model", "app"]`) so both the model and the MCP Apps can call them.
- Any future UI-only helper tool (e.g., if a view needs an aggregated payload or pagination helper the model shouldn't call directly) sets `_meta.ui.visibility: ["app"]`.
- `initialize` advertises:
  ```json
  {
    "capabilities": {
      "resources": {},
      "tools": {},
      "extensions": {
        "io.modelcontextprotocol/ui": {
          "mimeTypes": ["text/html;profile=mcp-app"]
        }
      }
    }
  }
  ```

### 3. `/embed/mcp/*` contract and `postMessage`

Routes under `packages/web/src/app/embed/mcp/`:
- `/embed/mcp/games/[slug]/replay` — shares the loader and `EmbedReplayShell` with `/embed/games/[slug]/replay`, with `embedSurface="mcp"`.
- `/embed/mcp/featured` — shares `EmbedFeaturedShell` with `/embed/featured`, with `embedSurface="mcp"`.

Headers in `packages/web/next.config.ts`:
- Non-embed routes: unchanged (`X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`).
- `/embed/games/:slug/replay` and `/embed/featured`: unchanged strict `frame-ancestors` allowlist (`flick.ing`, `localhost:3000`, `EMBED_FRAME_ANCESTORS`).
- `/embed/mcp` and `/embed/mcp/:path*`:
  - `Content-Security-Policy: frame-ancestors *` (required because MCP App hosts sandbox `ui://` iframes on unique/ephemeral or opaque `null` origins where `frame-ancestors https:` fails).
  - No `X-Frame-Options`.
  - `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: strict-origin-when-cross-origin`.
  - Strictly cookie-free (`anonymousApiFetch`, `credentials: "omit"`), zero analytics/auth providers, zero mutating controls.

`postMessage` on `/embed/mcp/*`:
- **Initial config:** Always passed via URL query params (`?theme=dark|light&audience=...&cut=...&sequence=...&cursor=...&cue=...&thinking=...`) so playback works even without `postMessage`.
- **Live host sync (`embedSurface="mcp"` only):** Accept non-sensitive `thehouse:embed:config` messages when `event.source === window.parent` (no static origin allowlist required) for:
  - `theme: "light" | "dark"` — live theme sync without reloading the iframe or resetting playback.
  - `muted: boolean` — host mute sync.
  - `jump?: { cutId?: string; sequence?: number; cursor?: number; step?: number; cue?: string }` — live moment jump from the MCP wrapper toolbar without reloading.
- **Embed → Parent:** Emit `thehouse:embed:ready` (already non-sensitive metadata: `slug`, `gameKind`, `title`, `canonicalUrl`) using `"*"` target origin on `/embed/mcp/*`.

### 4. Unlisted & incomplete/in-progress embed behavior

1. **Visibility (`public` and `unlisted`):**
   - Extract a shared loader (e.g., `packages/web/src/lib/embed-game-loader.ts`) used by both `/embed/games/[slug]/replay` and `/embed/mcp/games/[slug]/replay`.
   - Accept `game.visibility === "public" || game.visibility === "unlisted"`. Hidden games (`hiddenAt !== null`) remain `404` because `readPublicGameEntrySnapshot` / `/api/game-entries/:idOrSlug/card` already fail closed on hidden games.
   - Keep `/embed/featured` and `/embed/mcp/featured` strictly `public`-only (never enumerate unlisted games in featured lists).
   - Update [packages/web/src/app/embed/not-found.tsx](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/app/embed/not-found.tsx) copy so it accurately reflects unavailable/hidden/unknown games without falsely claiming unlisted games are unsupported.

2. **Status (`completed`, `in_progress`, `cancelled`, `suspended`):**
   - **Werewolf:** Remove the `game.status !== "completed"` gate in `page.tsx`. `WerewolfViewer` already supports `in_progress` (live follow), `cancelled`, `suspended`, and `completed` inside `embedded` + `readOnlyEmbed` mode. Verify non-scroll layout and transport controls for `in_progress` / `cancelled` / `suspended` states.
   - **Influence:**
     - `completed`, `cancelled`, and `suspended`: Remove the `game.status !== "completed"` error in [packages/web/src/components/watch/embedded-replay.tsx](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/web/src/components/watch/embedded-replay.tsx#L130) whenever committed `replay-watch-frames` exist; show a concise status banner (matching Werewolf's halted banner) for `cancelled`/`suspended`.
     - `in_progress` (and pre-start `waiting`/`pending`): Add a read-only, cookie-free live refresh loop (polling `/api/games/:slug`, `/transcript`, and `/replay-watch-frames` or read-only anonymous WS feed) that appends new committed frames into `DramaticReplayViewer` while keeping all stage containers strictly non-scrollable (`overflow-hidden`), falling back to a clean "Match starting soon" state only when zero committed frames exist yet.
   - Update `docs/embed-replays.md` and `embed-replay.e2e.test.ts` to cover unlisted + in-progress + cancelled/suspended games alongside completed public games.

---

## Package & build design (`packages/mcp-apps`)

```text
packages/mcp-apps/
├── package.json              # React 19, @modelcontextprotocol/ext-apps, Vite, vite-plugin-singlefile
├── tsconfig.json
├── vite.config.ts            # Builds two single-file HTML bundles (playback.html, app.html)
├── scripts/
│   └── emit-ts-bundles.ts    # Generates src/generated-bundles.ts exporting HTML strings for packages/api
├── playback.html             # Vite entry 1 -> dist/playback.html
├── app.html                  # Vite entry 2 -> dist/app.html
└── src/
    ├── shared/
    │   ├── mcp-client.ts     # Thin wrapper around @modelcontextprotocol/ext-apps App / useApp / useHostStyles
    │   ├── theme.css         # SEP-1865 --color-* / --font-sans tokens with dark/light fallbacks
    │   ├── capabilities.ts   # Feature detection (message, updateModelContext, openLinks, inline vs pane/global)
    │   └── formatting.ts     # Safe plain-text formatters (never HTML-inject untrusted player prose)
    ├── playback/
    │   ├── main.tsx
    │   └── PlaybackApp.tsx   # /embed/mcp iframe + theme/jump postMessage + context pill + unlisted/unavailable fallback
    └── explorer/
        ├── main.tsx
        ├── ExplorerApp.tsx   # Router/tabs, inline compact mode vs pane/global full explorer, navigation stack
        ├── views/
        │   ├── GamesCatalogView.tsx
        │   ├── GameOverviewView.tsx
        │   ├── RoundFactsView.tsx        # Round stat sheets + vote matrix (Influence & Werewolf)
        │   ├── JuryBreakdownView.tsx     # Jury vote grid + rationale inspection
        │   ├── TurningPointsView.tsx     # Clickable key moments + "Watch moment" handoff
        │   ├── PlayerProfileView.tsx     # Portrait, career stats, timeline, alliances, game history
        │   ├── SeasonStandingsView.tsx   # Leaderboard + drill-down to player/game receipts
        │   ├── AgentsRosterView.tsx      # Owned agents, queue status, portrait/artwork viewer
        │   └── LearningReviewView.tsx    # Persisted before/after diff viewer (read-only)
        └── __tests__/
            └── *.test.tsx                # Provider-free unit tests (bridge lifecycle, views, routing, XSS safety)
```

Build & runtime packaging:
- `bun run --cwd packages/mcp-apps build` runs Vite single-file builds for `playback.html` and `app.html` and emits `packages/mcp-apps/dist/bundles.js` (+ `.d.ts`), exporting `PLAYBACK_APP_HTML` and `EXPLORER_APP_HTML` (plus byte-size assertion failing if either exceeds 1 MiB raw, keeping cold opens snappy and well below the 10 MiB spec cap).
- `packages/api/src/game-mcp/app-resource.ts` imports those compiled strings directly so `bun build src/index.ts` in [Dockerfile.api](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/Dockerfile.api) inlines them cleanly into `dist/index.js` for both Fargate/Compose and AWS Lambda targets.
- For fast local UI iteration without restarting/rebuilding the API, `app-resource.ts` checks optional dev-only env overrides `HOUSE_MCP_PLAYBACK_HTML_PATH` and `HOUSE_MCP_APP_HTML_PATH` (only honored when `NODE_ENV !== "production"`).
- Add `./packages/mcp-apps` to `test:provider-free` in root `package.json`, `packages/mcp-apps/` to `classifyTestFile` in [scripts/check-test-classification.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/scripts/check-test-classification.ts), and `COPY packages/mcp-apps/...` + build step in [Dockerfile.api](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/Dockerfile.api).

---

## Phased implementation plan

### Phase 1 — Embed fixes & `/embed/mcp/*` routes
1. **Shared embed loader & visibility/status support (`packages/web`):**
   - Extract `packages/web/src/lib/embed-game-loader.ts` allowing `visibility` in `["public", "unlisted"]` and removing the `status !== "completed"` hard rejection.
   - Update `packages/web/src/components/watch/embedded-replay.tsx`:
     - Allow Werewolf `in_progress`, `cancelled`, `suspended`, and `completed`.
     - Allow Influence `cancelled` and `suspended` committed-frame replay, and implement read-only live frame refresh for `in_progress` Influence matches with zero scrollable stage containers.
   - Update `packages/web/src/lib/embed-contract.ts` and `packages/web/src/components/watch/embed-replay-shell.tsx`:
     - Add `embedSurface?: "web" | "mcp"` prop.
     - Extend `EmbedConfigMessage` with optional `jump` target (`cutId`, `sequence`, `cursor`, `step`, `cue`).
     - When `embedSurface === "mcp"`, accept `thehouse:embed:config` from `event.source === window.parent` and send `thehouse:embed:ready` to `"*"`.
     - Keep `embedSurface === "web"` (default) strictly locked to `isAllowedEmbedParentOrigin`.
2. **New MCP embed routes & headers (`packages/web`):**
   - Add `packages/web/src/app/embed/mcp/games/[slug]/replay/page.tsx` and `packages/web/src/app/embed/mcp/featured/page.tsx`.
   - Update `packages/web/next.config.ts` to serve `frame-ancestors *` + `X-Robots-Tag: noindex, nofollow` + `Referrer-Policy: strict-origin-when-cross-origin` on `/embed/mcp` and `/embed/mcp/:path*` without loosening `/embed/games/:slug/replay` or non-embed routes.
3. **Tests & parity proof:**
   - Extend `packages/web/src/__tests__/embed-replay.test.ts` and `packages/web/src/__tests__/embed-replay-shell.test.tsx` (unlisted games, incomplete/live games, `/embed/mcp/*` headers, `embedSurface="mcp"` `postMessage` theme/mute/jump).
   - Extend `packages/api/src/e2e/embed-replay.e2e.test.ts` to verify `/embed/mcp/*` headers, unlisted + live/halted rendering, zero-scroll stage invariants at `375×640` and `860×560`, and a cross-origin/sandboxed `<iframe>` framing test.

### Phase 2 — `packages/mcp-apps` scaffold, SEP-1865 server upgrade, and Playback Viewer
1. **Scaffold `packages/mcp-apps`:**
   - Create `packages/mcp-apps` with React 19, `@modelcontextprotocol/ext-apps`, Vite, and `vite-plugin-singlefile`.
   - Implement `src/shared/mcp-client.ts`, `src/shared/theme.css`, and `src/shared/capabilities.ts` (connecting via `App`, registering `ontoolinput` / `ontoolresult` / `onhostcontextchanged` *before* `connect()`, applying `applyDocumentTheme` and `applyHostStyleVariables`).
   - Build `PlaybackApp.tsx` (`dist/playback.html`):
     - Reads `structuredContent` from `watch_game_replay` (or `ontoolinput` while loading).
     - Renders `/embed/mcp/games/[slug]/replay?...` (or `/embed/mcp/featured?...` when launched with `{}`).
     - Syncs host theme changes via `thehouse:embed:config` `postMessage` without reloading.
     - Provides a slim header/toolbar: game title + status badge, House Cuts / Turning Points quick-jump (using `postMessage` `jump`), `"Ask about this moment"` button gated on `updateModelContext` capability, and `"Open on The House ↗"` gated on `openLinks`.
     - Handles unavailable/hidden games gracefully with an inline status message instead of a broken iframe.
   - Build initial `ExplorerApp.tsx` (`dist/app.html`) with the Games Catalog view (`list_games`) and navigation shell so `ui://influence/app` works end-to-end immediately.
2. **Upgrade Game MCP server to SEP-1865 (`packages/api`):**
   - Replace OpenAI metadata in `packages/api/src/game-mcp/app-resource.ts` with:
     - `HOUSE_MCP_APP_RESOURCE_URI = "ui://influence/app"`
     - `HOUSE_MCP_PLAYBACK_RESOURCE_URI = "ui://influence/playback"`
     - `HOUSE_MCP_APP_MIME_TYPE = "text/html;profile=mcp-app"`
     - Dynamic CSP origin resolution (`WEB_BASE_URL` for playback `frameDomains`; public asset origins for explorer `resourceDomains`).
   - Add `watch_game_replay` tool:
     - Register in `packages/api/src/game-mcp/tool-authorization.ts` (`SHARED_GAME_READ_TOOLS`: `games:read` or `producer`), `contracts.ts`, `house-contract-types.ts`, and `server.ts`.
     - Accepts optional `{ gameIdOrSlug?, audience?, cutId?, sequence?, cursor?, step?, cue?, thinking? }`.
     - Resolves the game via `readModel` (or returns recent public games for `{}`), returns concise `content` with canonical replay URL plus typed `structuredContent` containing embed coordinates, title, status, visibility, gameKind, and published cuts.
     - Attaches `_meta: { ui: { resourceUri: "ui://influence/playback" }, "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "House Replay" }] } }`.
     - Regenerate schemas with `bun run mcp:schemas`.
   - Update `packages/api/src/game-mcp/server.ts`:
     - Advertise `io.modelcontextprotocol/ui` in `initialize`.
     - Expose both `ui://influence/app` and `ui://influence/playback` in `resources/list` and `resources/read` whenever `canReadGames(auth)` is true (removing the `!isProducer` guard).
     - Attach SEP-1865 `_meta.ui` + Antigravity entrypoints to `list_games`, and inline `_meta.ui.resourceUri = "ui://influence/app"` to the Explorer read tools.
   - Update `packages/api/src/routes/mcp.ts`:
     - Recognize both `ui://influence/app` and `ui://influence/playback` in `appResourceUriForRequest` for `app_resource_fetch` audit logs.
3. **Wire repo build, CI, and tests:**
   - Update root `package.json`, `scripts/check-test-classification.ts`, and `Dockerfile.api`.
   - Update [packages/api/src/__tests__/production-game-mcp-server.test.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/api/src/__tests__/production-game-mcp-server.test.ts) and [packages/api/src/__tests__/mcp-http-route.test.ts](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/packages/api/src/__tests__/mcp-http-route.test.ts) to assert SEP-1865 MIME types, `_meta.ui`, `entrypoints`, CSP origins, producer-token access, `watch_game_replay`, and audit logging.

### Phase 3 — Core House Explorer views (`ui://influence/app`)
Implement views incrementally inside `packages/mcp-apps/src/explorer/views/`, adapting layout automatically between **inline mode** (`containerDimensions.maxHeight` present — compact, scannable, `<= 800 px`) and **pane/global mode** (persistent top nav tabs, back-button history stack, full drill-downs):

1. **Match Analysis Suite**
   - `GameOverviewView`: Winner/status banner, cast pills, round navigator, `"Watch Replay"` action (`sendMessage` when available, else `openLink`).
   - `RoundFactsView` (`read_round_facts`): Round-by-round stat sheets, **vote breakdown matrix** (voter → target, tallies, shields/powers, eliminations) for both Influence rounds and Werewolf day/night cycles, plus round switcher calling `read_round_facts` in-place.
   - `JuryBreakdownView` (`read_jury_breakdown`): Finalist vote tally bar, juror-by-juror vote cards, optional expandable rationale (safely rendered as plain text).
   - `TurningPointsView` (`read_game_turning_points`): Timeline of pivotal moments with one-click `"Jump in Replay"` handoff and `"Ask about this moment"` (`updateModelContext`).
2. **Players, Alliances & Seasons**
   - `PlayerProfileView` (`read_player_profile`, `player_timeline`, `read_agent_alliances`): Portrait (loaded via `resourceDomains`), win/placement stats, alliance relationship chips, and clickable match history that drills into `GameOverviewView` in-place.
   - `SeasonStandingsView` (`read_season_standings`, `read_season_game_receipts`): Sortable leaderboard table with click-through to any player profile or game receipt.
3. **Owned Agents & Learning Reviews**
   - `AgentsRosterView` (`list_agents`, `get_agent`, `read_agent_artwork`, `get_queue_status`): Owned agent cards, portrait/artwork status, queue badge, and season summary.
   - `LearningReviewView` (`read_learning_review`): Side-by-side persisted before/after strategy diff viewer (read-only; clearly notes that applying changes happens via explicit confirmation in chat).

### Phase 4 — Producer Studio views (optional follow-on)
- Add producer-scoped tabs/inline cards in `ExplorerApp` (hidden unless producer tools are available):
  - Scene artwork version comparison (`list_production_scenes`, `read_production_scene`)
  - Production moment inspection & tag display (`read_production_moments`)
  - Render job status & download summary (`get_production_render`)

---

## Security, parity, and verification checklist

### Security & data discipline
- **Untrusted prose:** Render all player messages, thinking, jury statements, and learning-review prose via React text nodes only (never `dangerouslySetInnerHTML`, never markdown-to-raw-HTML).
- **Strict per-resource CSP:** Verify via unit tests that `ui://influence/app` never emits `frameDomains` or `connectDomains`, and `ui://influence/playback` only emits the configured House web origin in `frameDomains`.
- **Payload limits:** Keep `watch_game_replay` and Explorer tool `CallToolResult` payloads well under 1 MiB; assert compiled `playback.html` and `app.html` bundle sizes stay under 1 MiB each in build tests.
- **Scope preservation:** Every in-app `callServerTool` passes through existing `tool-authorization.ts` scope and RBAC gates; `ui://` resources never expose private data directly in the HTML template.

### Presentation Parity (Phase 1 embed changes)
- Verify zero scrollable containers inside the player stage on `/embed/games/[slug]/replay` and `/embed/mcp/games/[slug]/replay` across `375×640` and `860×560` viewports for both Influence and Werewolf.
- Include historical completed game regression coverage alongside new unlisted and in-progress/halted cases.
- Retain a fresh rendered visual check comparing `/games/[slug]/replay` and `/embed/mcp/games/[slug]/replay`.

### Verification commands
- `bun run mcp:schemas:check` — verify generated MCP output schemas stay in sync.
- `bun run --cwd packages/mcp-apps build` — verify single-file HTML bundles compile cleanly within size budgets.
- `bun run test` — test classification + provider-free unit tests (`engine`, `web`, `mcp-apps`, `prompt-lab-protocol`, `scripts`).
- `bun run test:postgres` — API MCP server, OAuth, and HTTP route tests.
- `bun run check` — workspace-wide typecheck and lint.
- `bun test packages/api/src/e2e/embed-replay.e2e.test.ts` — Chromium E2E proof for embed routes, headers, unlisted/incomplete playback, and `postMessage` sync.
- Manual host smoke test in Antigravity (local or staging MCP server): verify inline card rendering, side-pane `House Replay` + `House Explorer` entrypoints, sidebar `The House` global view, theme switching, and Explorer → Replay handoff.

### Documentation updates (same branch as implementation)
- [docs/embed-replays.md](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/docs/embed-replays.md): document unlisted/incomplete support, `/embed/mcp/*` routes, `frame-ancestors *` rationale, and `embedSurface="mcp"` `postMessage` contract.
- [docs/game-mcp-production-oauth.md](file:///Users/user/.gemini/antigravity/worktrees/influence-game/html_embeds_mcp_shell/docs/game-mcp-production-oauth.md): replace OpenAI Apps SDK widget notes with the SEP-1865 `ui://influence/playback` and `ui://influence/app` contract, `watch_game_replay`, CSP domains, and Antigravity pane entrypoints.
