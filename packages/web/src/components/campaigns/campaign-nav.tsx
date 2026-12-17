"use client";

import Link from "next/link";
import { useContext } from "react";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { SeasonOneNavLink } from "./season-one-nav-link";
import s from "./campaign.module.css";

/**
 * Transparent cinematic navigation bar for Season 1 landing pages.
 * Uses decoded JWT claims when available so signed-in users see accurate
 * Dashboard / Moderation / Admin / Sign out links with zero database wake.
 */
export function CampaignNav({
  ai = false,
  cinematic = false,
}: {
  ai?: boolean;
  cinematic?: boolean;
}) {
  const auth = useContext(InfluenceAuthContext);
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

  return (
    <nav
      className={cinematic ? `${s.nav} ${s.navCinematic}` : s.nav}
      aria-label="Campaign navigation"
    >
      <Link href="/" className={s.wordmark} aria-label="The House home">
        THE HOUSE
      </Link>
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
        {authenticated ? (
          <>
            <Link href="/dashboard" className={s.navLink}>
              Dashboard
            </Link>
            {canModerate && (
              <Link href="/moderation" className={`${s.navLink} ${s.navDesktopOnly}`}>
                Moderation
              </Link>
            )}
            {isAdmin && (
              <Link href="/admin" className={`${s.navLink} ${s.navDesktopOnly}`}>
                Admin
              </Link>
            )}
            <button
              type="button"
              className={s.navButton}
              onClick={() => void auth?.logout()}
            >
              Sign out
            </button>
          </>
        ) : auth ? (
          <button
            type="button"
            className={s.navAction}
            onClick={() => auth.openSignIn()}
          >
            Sign in
          </button>
        ) : (
          <Link href="/sign-in" className={s.navAction}>
            Sign in
          </Link>
        )}
      </div>
    </nav>
  );
}
