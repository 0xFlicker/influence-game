"use client";

import { useContext, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { QueryClientContext } from "@tanstack/react-query";
import { usePermissions } from "@/hooks/use-permissions";
import { usePuzzlerAccess } from "@/hooks/use-puzzler-access";
import { useModerationPendingCount } from "@/hooks/use-moderation-pending-count";
import { useAuth } from "@/hooks/use-auth";
import { useMiniApp } from "@/components/farcaster-miniapp-provider";
import {
  isAccountSwitchPending,
  subscribeAccountSwitch,
} from "@/lib/auth-switch-coordination";
import { HOUSE_VENUE } from "@/lib/product-identity";

function HamburgerIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="21" y2="12" />
      <line x1="3" y1="18" x2="21" y2="18" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function PuzzlerLink({ onClick }: { onClick: () => void }) {
  const { allowed } = usePuzzlerAccess();
  return allowed ? <Link href="/admin/puzzler" className="influence-copy hover:text-text-primary transition-colors" onClick={onClick}>Puzzler</Link> : null;
}

function ModerationNavLinkWithQuery({
  onClick,
  enabled,
  principalScope,
}: {
  onClick: () => void;
  enabled: boolean;
  principalScope: string;
}) {
  const { data } = useModerationPendingCount(enabled, principalScope);
  const count = data?.pendingCount ?? 0;
  const badgeText = count > 99 ? "99+" : String(count);
  const detailParts = data
    ? [
        data.ordinaryPendingCount > 0 ? `${data.ordinaryPendingCount} queue` : null,
        data.escalatedPendingCount > 0 ? `${data.escalatedPendingCount} escalated` : null,
        data.flaggedPendingCount > 0 ? `${data.flaggedPendingCount} flagged` : null,
      ].filter(Boolean)
    : [];
  const tooltip = count > 0
    ? `${count} pending moderation ${count === 1 ? "item" : "items"}${detailParts.length ? ` (${detailParts.join(", ")})` : ""}`
    : undefined;

  return (
    <Link
      href="/moderation"
      className="influence-copy inline-flex items-center gap-1.5 hover:text-text-primary transition-colors"
      onClick={onClick}
      aria-label={count > 0 ? `Moderation (${count} pending ${count === 1 ? "item" : "items"} to review)` : "Moderation"}
      title={tooltip}
    >
      <span>Moderation</span>
      {count > 0 && (
        <span
          aria-hidden="true"
          data-moderation-pending-badge
          className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full border border-amber-400/45 bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-amber-200 tabular-nums"
        >
          {badgeText}
        </span>
      )}
    </Link>
  );
}

export function ModerationNavLink({
  onClick,
  enabled = true,
  principalScope = "default",
}: {
  onClick: () => void;
  enabled?: boolean;
  principalScope?: string;
}) {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) {
    return (
      <Link href="/moderation" className="influence-copy hover:text-text-primary transition-colors" onClick={onClick}>
        Moderation
      </Link>
    );
  }
  return <ModerationNavLinkWithQuery onClick={onClick} enabled={enabled} principalScope={principalScope} />;
}

export function computeModerationNavScope(
  principalId: string,
  roles: readonly string[],
  permissions: readonly string[],
): string {
  const canEscalateModeration =
    (roles.includes("admin") || roles.includes("sysop")) &&
    permissions.includes("review_moderation_escalations");
  return `${principalId}:${[...roles].sort().join(",")}:${canEscalateModeration ? "esc" : "ord"}`;
}

export function Nav({ menu = false, createAgentHref = "/agents/create" }: { menu?: boolean; createAgentHref?: string }) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const { ready, authenticated, account, tokenClaims, openSignIn, logout, loggingOut } = useAuth();
  const { isAdmin, roles = [], permissions = [], loading: permissionsLoading, hasPermission } = usePermissions();
  const moderationScope = computeModerationNavScope(
    account?.id ?? tokenClaims?.userId ?? "guest",
    roles,
    permissions,
  );
  const canAccessAdmin = isAdmin || hasPermission("manage_invites");
  const pathname = usePathname();
  const { suppressWebsiteAuthChrome, isMiniApp, contextUser } = useMiniApp();
  const switchingAccount = useSyncExternalStore(
    subscribeAccountSwitch,
    isAccountSwitchPending,
    () => false,
  );
  const isSigningOut = Boolean(loggingOut || switchingAccount);
  const focusedFlow = !pathname || pathname === "/agents/create"
    || /^\/dashboard\/agents\/[^/]+\/edit(?:\/|$)/.test(pathname)
    || pathname === "/games/new"
    || pathname === "/admin/games/new";
  const showCreateActions = (ready || authenticated) && !permissionsLoading && !focusedFlow && pathname !== "/";

  const navLinks = (
    <>
      {showCreateActions && (
        <Link href={createAgentHref} className={`influence-button-primary rounded-md px-4 py-2 whitespace-nowrap ${pathname === "/dashboard" ? "xl:hidden" : ""}`} onClick={() => setMobileOpen(false)}>
          <span aria-hidden="true">＋ </span>Create agent
        </Link>
      )}
      {showCreateActions && (authenticated || hasPermission("create_game")) && (
        <Link href="/games/new" className={`influence-copy whitespace-nowrap hover:text-text-primary transition-colors ${pathname === "/dashboard" ? "xl:hidden" : ""}`} onClick={() => setMobileOpen(false)}>
          <span aria-hidden="true">＋ </span>Create game
        </Link>
      )}
      <Link href="/games" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>
        Games
      </Link>


      <Link href="/seasons" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>
        Seasons
      </Link>

      <Link href="/rules" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>
        Rules
      </Link>

      <Link href="/pricing" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>
        Pricing
      </Link>

      {authenticated && (
        <Link href="/dashboard" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>
          Dashboard
        </Link>
      )}

      {authenticated && hasPermission("review_agent_content") && (
        <ModerationNavLink
          onClick={() => setMobileOpen(false)}
          enabled={authenticated && !isSigningOut}
          principalScope={moderationScope}
        />
      )}
      {authenticated && canAccessAdmin && (
        <Link href="/admin" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>
          Admin
        </Link>
      )}
      {authenticated && !canAccessAdmin && hasPermission("manage_competitions") && (
        <PuzzlerLink onClick={() => setMobileOpen(false)} />
      )}
      {authenticated && !canAccessAdmin && roles.includes("producer") && <Link href="/admin/production" className="influence-copy hover:text-text-primary transition-colors" onClick={() => setMobileOpen(false)}>Production</Link>}

      {isMiniApp && authenticated && contextUser?.username && (
        <span className="influence-copy-muted" title="Farcaster identity">
          @{contextUser.username}
        </span>
      )}

      {(ready || authenticated) && !suppressWebsiteAuthChrome && (
        isSigningOut ? (
          <span role="status" className="influence-copy-muted">
            Signing out…
          </span>
        ) : authenticated ? (
          <button
            onClick={() => { setMobileOpen(false); logout(); }}
            className="influence-copy-muted hover:text-text-primary transition-colors"
          >
            Sign out
          </button>
        ) : (
          <button
            onClick={() => { setMobileOpen(false); openSignIn(); }}
            className="influence-button-primary px-4 py-1.5 rounded-md"
          >
            Sign in
          </button>
        )
      )}
    </>
  );

  if (menu) return <nav aria-label="The House" className="flex flex-col items-start gap-4 text-sm"><Link href="/" className="text-lg font-bold">{HOUSE_VENUE.name}</Link>{navLinks}</nav>;

  return (
    <nav
      className="shrink-0 border-b border-border-active/60 bg-surface-overlay/30 px-6 py-3.5 backdrop-blur-sm"
    >
      <div className="flex min-h-10 items-center justify-between">
        <Link href="/" className="text-lg font-bold tracking-tight text-text-primary">
          {HOUSE_VENUE.name}
        </Link>

        {/* Desktop nav */}
        <div className="hidden xl:flex items-center gap-5 text-sm">
          {navLinks}
        </div>

        {/* Mobile hamburger */}
        <button
          className="xl:hidden influence-copy hover:text-text-primary transition-colors"
          onClick={() => setMobileOpen(!mobileOpen)}
          aria-label={mobileOpen ? "Close menu" : "Open menu"}
          aria-expanded={mobileOpen}
        >
          {mobileOpen ? <CloseIcon /> : <HamburgerIcon />}
        </button>
      </div>

      {/* Mobile menu */}
      {mobileOpen && (
        <div className="xl:hidden mt-4 flex flex-col items-start gap-4 text-sm border-t border-border-active/60 pt-4">
          {navLinks}
        </div>
      )}
    </nav>
  );
}
