type ClerkStatusValue = "degraded" | "error" | "loading" | "ready";

export interface ClerkSignOutTarget {
  loaded?: boolean;
  status?: ClerkStatusValue;
  on?: (
    event: "status",
    handler: (status: ClerkStatusValue) => void,
    opt?: { notify: boolean },
  ) => void;
  off?: (event: "status", handler: (status: ClerkStatusValue) => void) => void;
  signOut: (
    signOutCallback?: () => void | Promise<unknown>,
    options?: { sessionId?: string; redirectUrl?: string },
  ) => Promise<void>;
}

export interface ClerkInPlaceSignOutOptions {
  sessionId?: string;
  loadTimeoutMs?: number;
}

const DEFAULT_CLERK_LOAD_TIMEOUT_MS = 2_000;

function currentBrowserRedirectUrl(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const href = window.location?.href;
  if (!href) return undefined;
  try {
    const parsed = new URL(href);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : undefined;
  } catch {
    return undefined;
  }
}

async function waitForClerkReady(
  clerk: ClerkSignOutTarget,
  timeoutMs: number,
): Promise<boolean> {
  if (clerk.loaded !== false) return true;
  if (clerk.status === "error") return false;
  if (typeof clerk.on !== "function") return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      clerk.off?.("status", handleStatus);
      resolve(ready);
    };
    const handleStatus = (status: ClerkStatusValue) => {
      if (status === "error") {
        finish(false);
        return;
      }
      if (clerk.loaded || status === "ready" || status === "degraded") {
        finish(Boolean(clerk.loaded));
      }
    };
    clerk.on?.("status", handleStatus, { notify: true });
    if (!settled) {
      timer = setTimeout(() => finish(Boolean(clerk.loaded)), timeoutMs);
    }
  });
}

/**
 * Signs out of Clerk without letting Clerk navigate away to its default
 * afterSignOutUrl (`/`).
 *
 * Passing a no-op `signOutCallback` keeps sign-out strictly in-place so active
 * OAuth (`/oauth/mcp/authorize`), CLI (`/auth/cli`), and permission-gated
 * routes preserve their URL and query parameters across account switches.
 * Passing the current browser URL as `redirectUrl` also ensures Clerk's
 * fallback cookie-repair bounce returns to the same request instead of `/`.
 */
export async function signOutClerkInPlace(
  clerk: ClerkSignOutTarget,
  options?: ClerkInPlaceSignOutOptions,
): Promise<void> {
  const ready = await waitForClerkReady(
    clerk,
    options?.loadTimeoutMs ?? DEFAULT_CLERK_LOAD_TIMEOUT_MS,
  );
  if (!ready || clerk.loaded === false) return;

  const redirectUrl = currentBrowserRedirectUrl();
  const signOutOptions: { sessionId?: string; redirectUrl?: string } = {};
  if (options?.sessionId) signOutOptions.sessionId = options.sessionId;
  if (redirectUrl) signOutOptions.redirectUrl = redirectUrl;

  await clerk.signOut(
    () => {},
    Object.keys(signOutOptions).length > 0 ? signOutOptions : undefined,
  );
}
