"use client";

import Link from "next/link";
import { useContext, useEffect, useRef, useState } from "react";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { SeasonOneNavLink } from "./season-one-nav-link";
import s from "./campaign.module.css";

/**
 * Transparent cinematic navigation bar for Season 1 landing pages.
 * Uses decoded JWT claims when available so signed-in users see accurate
 * Dashboard / Moderation / Admin / Sign out links with zero database wake,
 * and collapses cleanly into a mobile menu on narrow screens.
 */
export function CampaignNav({
  ai = false,
  cinematic = false,
}: {
  ai?: boolean;
  cinematic?: boolean;
}) {
  const auth = useContext(InfluenceAuthContext);
  const [menuOpen, setMenuOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  const authenticated = auth ? auth.authenticated : false;
  const roles = authenticated
    ? (auth?.account?.roles ?? auth?.tokenClaims?.roles ?? [])
    : [];
  const permissions = authenticated
    ? (auth?.account?.permissions ?? auth?.tokenClaims?.permissions ?? [])
    : [];
  const isAdmin = authenticated && (
    auth?.account?.isAdmin
    || roles.includes("sysop")
    || roles.includes("admin")
    || permissions.includes("view_admin")
    || permissions.includes("manage_invites")
  );
  const canModerate = authenticated && permissions.includes("review_agent_content");

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && navRef.current && !navRef.current.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const closeMenu = () => setMenuOpen(false);

  const authAction = authenticated ? (
    <button
      type="button"
      className={s.navButton}
      onClick={() => {
        closeMenu();
        void auth?.logout();
      }}
    >
      Sign out
    </button>
  ) : auth ? (
    <button
      type="button"
      className={s.navAction}
      onClick={() => {
        closeMenu();
        auth.openSignIn();
      }}
    >
      Sign in
    </button>
  ) : (
    <Link href="/sign-in" className={s.navAction} onClick={closeMenu}>
      Sign in
    </Link>
  );

  return (
    <nav
      ref={navRef}
      className={cinematic ? `${s.nav} ${s.navCinematic}` : s.nav}
      aria-label="Campaign navigation"
    >
      <Link href="/" className={s.wordmark} aria-label="The House home">
        THE HOUSE
      </Link>

      {/* Desktop links */}
      <div className={s.navside}>
        <Link href="/games" className={s.navLink}>
          Games
        </Link>
        <SeasonOneNavLink className={s.navLink}>Season 1</SeasonOneNavLink>
        {ai && (
          <Link href="#connect" className={s.navLink}>
            Connect your AI
          </Link>
        )}
        {authenticated && (
          <>
            <Link href="/dashboard" className={s.navLink}>
              Dashboard
            </Link>
            {canModerate && (
              <Link href="/moderation" className={s.navLink}>
                Moderation
              </Link>
            )}
            {isAdmin && (
              <Link href="/admin" className={s.navLink}>
                Admin
              </Link>
            )}
          </>
        )}
        {authAction}
      </div>

      {/* Compact mobile controls (keeps primary auth action + collapsible menu inside 360px) */}
      <div className={s.navMobileControls}>
        {authenticated ? (
          <Link href="/dashboard" className={s.navAction} onClick={closeMenu}>
            Dashboard
          </Link>
        ) : (
          authAction
        )}
        <button
          type="button"
          className={s.navMenuButton}
          aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          {menuOpen ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          )}
        </button>
      </div>

      {menuOpen && (
        <div className={s.navMobilePanel}>
          <Link href="/games" className={s.navMobileItem} onClick={closeMenu}>
            Games
          </Link>
          <span onClick={closeMenu} className={s.navMobileWrap}>
            <SeasonOneNavLink className={s.navMobileItem}>Season 1</SeasonOneNavLink>
          </span>
          {ai && (
            <Link href="#connect" className={s.navMobileItem} onClick={closeMenu}>
              Connect your AI
            </Link>
          )}
          {authenticated && (
            <>
              <Link href="/dashboard" className={s.navMobileItem} onClick={closeMenu}>
                Dashboard
              </Link>
              {canModerate && (
                <Link href="/moderation" className={s.navMobileItem} onClick={closeMenu}>
                  Moderation
                </Link>
              )}
              {isAdmin && (
                <Link href="/admin" className={s.navMobileItem} onClick={closeMenu}>
                  Admin
                </Link>
              )}
              <button
                type="button"
                className={s.navMobileItem}
                onClick={() => {
                  closeMenu();
                  void auth?.logout();
                }}
              >
                Sign out
              </button>
            </>
          )}
        </div>
      )}
    </nav>
  );
}
