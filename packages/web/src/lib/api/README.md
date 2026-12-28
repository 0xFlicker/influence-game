# Browser API client

Start with the domain that owns the route. Each module keeps its request helpers beside their wire types. The [public API](../api.ts) re-exports those modules for callers that span domains. Imports through either path use the same configured origin, session, refresh promise and error class.

```ts
import { getAgent, type SavedAgent } from "@/lib/api/agents";
import { ApiError } from "@/lib/api/errors";
```

## Find an endpoint

| Area | Modules |
| --- | --- |
| Provider exchanges, legal acceptance and signup | [auth](auth.ts), [session types](session-types.ts), [attribution](attribution.ts) |
| OAuth grants, invites and account settings | [oauth](oauth.ts), [invites](invites.ts), [profiles](profiles.ts), [notifications](notifications.ts) |
| Owned profiles, creation and feedback | [agents](agents.ts), [agent generation](agent-generation.ts), [owner learning](owner-learning.ts) |
| Lobby, model catalog, homepage and recent games | [games](games.ts), [discovery](discovery.ts) |
| Live and replay data | [game viewer](game-viewer.ts), [watch state](watch-state.ts), [cognition](cognition.ts), [alliances](alliances.ts) |
| Results, retrospectives and postgame media | [results](results.ts), [highlights](highlights.ts), [media](media.ts) |
| Queue, seasons and ratings | [free queue](free-queue.ts), [seasons](seasons.ts), [standings](standings.ts) |
| Permissions, operations and diagnostics | [admin](admin.ts), [admin games](admin-games.ts), [admin learning](admin-learning.ts) |

For an existing specialized client, start with its own module, such as [Werewolf](../werewolf-api.ts), [Puzzler](../puzzler-api.ts) or [billing](../billing-api.ts).

## Choose the transport

| Request | Helper | Behavior |
| --- | --- | --- |
| Browser request using the current session | `apiFetch` | Attaches the stored bearer when available. Measures one operation across retries and reports sanitized diagnostics. Accepts an optional response decoder. |
| Owner-only binary | `apiFetchMedia` | Uses the session transport and decodes a Blob. |
| Public snapshot or embedded read | `anonymousApiFetch` | Omits cookies, authorization, session lookup and analytics. The same-origin staging gate still applies. |
| Explicit provider assertion | `providerAuthFetch` | Never inherits the stored bearer or expires a House session on 401. Linking and legal acceptance pass an explicit credential. |
| Next.js server read | [serverApiFetch](../server-api.ts) | Uses server configuration and the server error contract. |

Setting `credentials: "omit"` on `apiFetch` suppresses cookie refresh and still sends the bearer. CLI verification depends on this distinction. Use the anonymous helper for credential-free reads.

[RuntimeConfigProvider](../runtime-config.ts) sets the origin through [setApiBase](base.ts). Before that, `NEXT_PUBLIC_API_URL` applies when set and paths otherwise stay on the web origin. Absolute media URLs and bundled `/avatars/` paths pass through `resolveApiUrl`. Credentialed browser requests must target the configured API origin.

## Add or change a route

1. Put the helper and response type in the closest domain. Reuse engine contracts through type imports. Import sibling modules directly to keep dependencies one-way. Export a new domain from [api.ts](../api.ts) and add it to the table above.
2. Pass unencoded IDs to the helper. Use `gamePathSegment` for games, `encodeURIComponent` for other path segments and `URLSearchParams` for query values. Forward caller cancellation via `signal`.
3. Choose a helper from [transport.ts](transport.ts). [http.ts](http.ts) centralizes wake tracking, retry delays and decoding. [errors.ts](errors.ts) preserves typed codes and masks server and proxy messages.
4. The default wake policy covers GET, HEAD, profile PATCH and the paged Studio source POST. Provider assertions and session refresh also handle explicit database wakes. Other writes require an explicit `retryOnDatabaseWaking` decision, as in [OAuth inspection](oauth.ts). Only opt in when the server guarantees the action has not run. One-use Turnstile warm-ups use `postVerificationProof` exactly once.
5. A wake retry requires HTTP 503 with `code: "database_waking"` and no explicit `retryable: false`. The request loop allows up to two wake retries with a maximum five-second delay per retry. A 401 can replay once after a session refresh for the same known user. A session change cancels a pending retry. Streaming request bodies, failed decoding and network errors never replay automatically. A streaming GET can retry before the response stream opens.
6. Register generation POSTs that need a request ID in [inference.ts](inference.ts). A tab retains each account's pending key across response loss and JWT rotation. A successful decode or an explicit terminal rejection code releases only the matching request ID. Coordinate new generation operations with [product analytics](../product-analytics.ts) and [endpoint redaction](../diagnostic-endpoint.ts).

## React to a session change

[Session storage and refresh](session.ts) bind concurrent requests to the current
generation and account. The [coordinator](../auth-session-coordinator.ts) owns
login, logout and cross-tab transitions. A remote sign-in sends a generation
and source ID. The receiver reads its local session once, even if both storage
and BroadcastChannel deliver the message. Credentials stay out of these messages.

The active session generation changes on successful sign-in, logout or expiry.
A separate shared attempt ID selects which provider dialog can complete a sign-in.
Opening or closing a password prompt leaves pending reads and artwork streams
alone. Only the owning dialog can dismiss its attempt. On passive pages the
coordinator publishes updated roles from the winning token without an API call.

For a read on mount and sign-in, pass a stable callback to
[`useSessionReady`](../../hooks/use-session-ready.ts). Pass the expected account ID
when the component already knows its owner. Check `isCurrent()` after awaiting a
response, including in error and cleanup handlers. It becomes false on a new
session, a superseding read or unmount. Same-account token renewal alone leaves it
valid. [Profile settings](../../app/dashboard/profile/profile-content.tsx) and the
[agent editor](../../app/dashboard/agents/agent-edit-content.tsx) show this pattern.

Use `subscribeSessionReady` when the same effect owns more cleanup, such as
[dashboard history](../../app/dashboard/use-dashboard-history.ts). Ready events in
one turn coalesce. A later event can refresh again. Keep longer request-specific
limits, including the CTA refresh interval, with the caller.

For immediate cancellation, external stores or sign-in UI commands, use
[`subscribeAuthSessionEvents`](../auth-session-events.ts) and return its cleanup
callback. These notifications are synchronous. Keep the coordinated expiry marker
so the provider does not process its own expiry twice.

## Verify locally

From `packages/web`, run the provider-free transport checks with mocked fetch and browser storage.

```sh
bun test --config=../../bunfig.toml --max-concurrency 1 \
  src/__tests__/api-transport.test.ts \
  src/__tests__/auth-session-events.test.ts \
  src/__tests__/auth-session-model.test.ts \
  src/__tests__/zero-wake-shell-web.test.tsx \
  src/__tests__/web-session-refresh-and-optimistic-auth.test.tsx \
  src/__tests__/universal-cold-start.test.tsx \
  src/__tests__/campaign-consent-payload.test.ts \
  src/__tests__/browser-diagnostic-entry.test.ts
bun run typecheck
```

Add behavior tests for the route, including its credential mode, encoded path, cancellation and mutation retry policy where applicable. Exercise a direct domain import and the public surface together when changing shared state.
