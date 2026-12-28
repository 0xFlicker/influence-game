"use client";

import { captureSession, subscribeSessionReady } from "@/hooks/use-session-ready";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuthenticatedPublicIdentity } from "@/app/providers";
import { useAuth } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import { getAuthToken, listAgents, listGames, type GameSummary, type SavedAgent } from "@/lib/api";
import { getUserBillingWallet, resolveWalletDisplayBalances } from "@/lib/billing-api";
import { playerProfileHref } from "@/lib/player-profile-links";
import { HOUSE_VENUE } from "@/lib/product-identity";
import { DashboardAgentBench } from "./dashboard-agent-bench";
import { getAgentMemoryBadges, type AgentMemoryPendingBadge } from "@/lib/agent-memory-api";
import { DashboardHistory } from "./dashboard-history";
import { useDashboardHistory } from "./use-dashboard-history";
import { ProfileContent } from "./profile/profile-content";
import { JoinGameModal } from "./join-game-modal";
import { HouseNextActionSlot } from "@/components/cta/house-next-action-ui";
import { useHouseNextAction } from "@/components/cta/house-next-action-context";
import { hasActiveNotificationPermissionOverlay } from "@/components/cta/notification-permission-overlay";
import { ProductionUpgradeModal } from "@/components/billing/production-upgrade-modal";
import { dispatchHouseEnrolledEvent } from "@/lib/browser-notifications";
import { HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT } from "@/lib/production-upgrade-api";
import type { HouseParticipation } from "@influence/engine/house-participation";
import { HouseWakeEmblem, useColdStartStage } from "@/components/cold-start/house-cold-start";
import styles from "./dashboard.module.css";

export function McpSetupCard({ hasHistory }: { hasHistory: boolean }) {
  return <section className={styles.mcp} data-testid="dashboard-mcp-setup-card"><div><h2>Connect {HOUSE_VENUE.name} to your Chatbot or AI Agent</h2><p>{hasHistory ? "Use your House game history from an AI coding client without granting maintainer access or internal inspection." : "Join or complete an Influence game, then let an AI coding client read the games tied to your account."}</p></div><Link href="/get-mcp" className={styles.link}>Connect MCP →</Link></section>;
}

function SettingsDialog({
  onClose,
  initialSection,
}: {
  onClose: () => void;
  initialSection?: "notifications" | "profile" | null;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    if (initialSection === "notifications") {
      requestAnimationFrame(() => {
        element?.querySelector("#notifications-settings")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
    return () => element?.close();
  }, [initialSection]);
  return <dialog ref={dialog} className={`${styles.dialog} ph-no-capture`} data-analytics-private aria-labelledby="dashboard-settings-title" onCancel={event => { event.preventDefault(); if (hasActiveNotificationPermissionOverlay(event.currentTarget)) return; onClose(); }}>
    <div className={styles.dialogHeader}><div><p className={styles.eyebrow}>Your account</p><h2 id="dashboard-settings-title">Settings</h2></div><button type="button" className={styles.close} onClick={onClose}>Close</button></div>
    <div className={styles.settingsContent}><ProfileContent onAuthAction={onClose} /></div>
  </dialog>;
}

export function DashboardContent() {
  const { account, authenticated } = useAuth();
  const accountId = account?.id;
  const { hasPermission } = usePermissions();
  const nextAction = useHouseNextAction();
  const identity = useAuthenticatedPublicIdentity();
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedJoinGameId = searchParams.get("joinGameId");
  const requestedSettingsSection = searchParams.get("settings");
  const [settingsOpen, setSettingsOpen] = useState(
    requestedSettingsSection === "notifications" || requestedSettingsSection === "profile",
  );
  const [settingsSection, setSettingsSection] = useState<"notifications" | "profile" | null>(
    requestedSettingsSection === "notifications"
      ? "notifications"
      : requestedSettingsSection === "profile"
        ? "profile"
        : null,
  );
  const openSettings = useCallback((section?: "notifications" | "profile") => {
    setSettingsSection(section ?? null);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsSection(null);
    if (requestedSettingsSection) {
      router.replace("/dashboard");
    }
  }, [requestedSettingsSection, router]);
  const [agents, setAgents] = useState<SavedAgent[]>([]);
  const [memoryBadges, setMemoryBadges] = useState<Record<string, AgentMemoryPendingBadge>>({});
  const history = useDashboardHistory(accountId, authenticated);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [walletSummary, setWalletSummary] = useState<{
    ownerId: string;
    displayTotalCredits: number;
    spendableCredits: number;
    gameMasterActive: boolean;
  } | null>(null);
  const [dataOwner, setDataOwner] = useState<string | null>(null);
  const dataRequest = useRef(0);
  const invalidateDataRequest = useCallback(() => { dataRequest.current++; }, []);
  const [joinTarget, setJoinTarget] = useState<GameSummary | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [upgradeTargetState, setUpgradeTargetState] = useState<{
    ownerId: string;
    entry: HouseParticipation;
  } | null>(null);
  const upgradeTarget =
    authenticated && accountId && upgradeTargetState?.ownerId === accountId
      ? upgradeTargetState.entry
      : null;

  const fetchData = useCallback(() => {
    if (!authenticated || !accountId || !getAuthToken()) return;
    const session = captureSession();
    if (session.ownerId && session.ownerId !== accountId) return;
    const request = ++dataRequest.current;
    const isCurrent = () => request === dataRequest.current && session.isCurrent();
    setAgentsError(null);
    listAgents()
      .then(value => { if (isCurrent()) setAgents(value); })
      .catch(() => { if (isCurrent()) setAgentsError("Could not load your agents."); })
      .finally(() => { if (isCurrent()) setAgentsLoading(false); });
    getAgentMemoryBadges()
      .then((badges) => {
        if (isCurrent()) setMemoryBadges(badges);
      })
      .catch(() => {
        if (isCurrent()) setMemoryBadges({});
      });
    getUserBillingWallet()
      .then((summary) => {
        if (isCurrent()) {
          setWalletSummary({
            ownerId: accountId,
            displayTotalCredits: resolveWalletDisplayBalances(summary.wallet).totalCredits,
            spendableCredits: summary.wallet.totalCredits,
            gameMasterActive: Boolean(summary.entitlements?.gameMasterActive),
          });
        }
      })
      .catch(() => {
        if (isCurrent()) setWalletSummary(null);
      });
  }, [accountId, authenticated]);
  const reloadHistoryRef = useRef(history.reload);
  useEffect(() => {
    reloadHistoryRef.current = history.reload;
  }, [history.reload]);
  useEffect(() => {
    let firstRead = true;
    const unsubscribeAuth = subscribeSessionReady(() => {
      if (firstRead) {
        firstRead = false;
        setAgents([]);
        setMemoryBadges({});
        setWalletSummary(null);
        setUpgradeTargetState(null);
        setAgentsLoading(true);
        setDataOwner(accountId ?? null);
      }
      fetchData();
    }, { ownerId: accountId, initial: true });
    const onUpgradeChanged = () => {
      fetchData();
      reloadHistoryRef.current();
    };
    window.addEventListener(HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT, onUpgradeChanged);
    return () => {
      invalidateDataRequest();
      unsubscribeAuth();
      window.removeEventListener(HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT, onUpgradeChanged);
    };
  }, [accountId, fetchData, invalidateDataRequest]);
  useEffect(() => {
    if (!requestedJoinGameId) return;
    let active = true;
    listGames().then(games => {
      if (!active) return;
      const game = games.find(entry => entry.id === requestedJoinGameId);
      if (game) setJoinTarget(game); else setJoinError("That game is no longer available.");
    }).catch(() => { if (active) setJoinError("Could not load the requested game."); });
    return () => { active = false; };
  }, [requestedJoinGameId]);
  const displayName = identity?.displayName && identity.displayName !== "Anonymous" ? identity.displayName : account?.walletAddress?.slice(0, 10) ?? "Player";
  const visibleAgents = authenticated && dataOwner === accountId ? agents : [];
  const visibleWallet =
    authenticated && accountId && walletSummary && walletSummary.ownerId === accountId
      ? walletSummary
      : null;
  const showCreditReadout = Boolean(
    visibleWallet && (visibleWallet.displayTotalCredits > 0 || visibleWallet.gameMasterActive),
  );
  const isOperator = Boolean(
    authenticated &&
      account?.roles?.some((role) => role === "admin" || role === "sysop" || role === "producer"),
  );
  const canUpgradeHistory = Boolean(
    authenticated && accountId && (isOperator || (visibleWallet && visibleWallet.spendableCredits > 0)),
  );
  const dashboardLoading = dataOwner !== accountId || agentsLoading || history.loading;
  const wakeStage = useColdStartStage(dashboardLoading);
  const closeJoin = () => { setJoinTarget(null); setJoinError(null); router.replace("/dashboard"); };
  return <div className={styles.dashboard}>
    {joinTarget && <JoinGameModal game={joinTarget} onClose={closeJoin} onSuccess={() => { closeJoin(); fetchData(); history.reload(); dispatchHouseEnrolledEvent({ source: "join_game" }); }} />}
    {joinError && <p role="alert" className={styles.message}>{joinError} <button type="button" onClick={closeJoin}>Dismiss</button></p>}
    <header className={styles.masthead}>
      <div>
        <p className={styles.eyebrow}>Your dashboard</p>
        <h1>Welcome back,<br />{displayName}.</h1>
        <p
          className={styles.mastheadSubline}
          data-reserve-a="Waking The House — bringing your dashboard online (~15s)."
          data-reserve-b="Almost ready — still opening the doors after quiet hours."
        >
          {dashboardLoading && wakeStage !== "initial" ? (
            <span
              className={styles.mastheadWakeInline}
              role="status"
              aria-live="polite"
              data-testid="house-wake-notice"
              data-wait-stage={wakeStage}
            >
              <HouseWakeEmblem size="sm" stage={wakeStage} />
              <span>
                {wakeStage === "extended"
                  ? "Almost ready — still opening the doors after quiet hours."
                  : "Waking The House — bringing your dashboard online (~15s)."}
              </span>
            </span>
          ) : (
            <span className={styles.mastheadSublineText}>
              Your agents and their stories in The House.
            </span>
          )}
        </p>
        {showCreditReadout && visibleWallet && (
          <p className={`${styles.mastheadWallet} ph-no-capture`} data-analytics-private>
            <span className={styles.mastheadWalletAmount}>
              {visibleWallet.displayTotalCredits.toLocaleString()}{" "}
              {visibleWallet.displayTotalCredits === 1 ? "credit" : "credits"}
            </span>
            {visibleWallet.gameMasterActive && (
              <>
                <span aria-hidden="true" className={styles.mastheadWalletSep}>·</span>
                <span className={styles.mastheadWalletPass}>Game Master Pass</span>
              </>
            )}
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-3">{(authenticated || hasPermission("create_game")) && <Link href="/games/new" className={styles.settingsButton}>＋ Create game</Link>}<Link href="/billing" className={styles.settingsButton}>Billing &amp; Credits</Link><button type="button" className={styles.settingsButton} onClick={() => setSettingsOpen(true)}>⚙ &nbsp; Settings</button></div>
    </header>
    <div className={styles.review}><HouseNextActionSlot onOpenSettings={openSettings} /></div>
    <div className={styles.columns}>
      <DashboardAgentBench agents={visibleAgents.slice(0, 3)} loading={dataOwner !== accountId || agentsLoading} error={agentsError} memoryBadges={memoryBadges} />
      <div>
        <DashboardHistory
          entries={history.entries}
          loading={history.loading}
          error={history.error}
          kind={history.kind}
          page={history.page}
          hasNext={history.nextCursor !== null}
          canUpgrade={canUpgradeHistory}
          onUpgradeGame={(entry) => {
            if (accountId) setUpgradeTargetState({ ownerId: accountId, entry });
          }}
          onKindChange={history.setKind}
          onPrevious={history.previous}
          onNext={history.next}
          onRetry={history.retry}
        />
        <div className={styles.profileLine}><div><h3>Your public profile</h3><p>{identity?.displayName ?? "Complete your public identity"}{identity?.handle ? ` · @${identity.handle}` : ""}</p></div>{identity?.publicIdentityOnboarding.state === "complete" ? <Link className={styles.link} href={playerProfileHref(identity)}>View profile →</Link> : <button type="button" className={styles.link} onClick={() => setSettingsOpen(true)}>Complete profile →</button>}</div>
      </div>
    </div>
    <McpSetupCard hasHistory={history.hasAnyHistory} />
    {settingsOpen && <SettingsDialog onClose={closeSettings} initialSection={settingsSection} />}
    {upgradeTarget && accountId && (
      <ProductionUpgradeModal
        key={accountId}
        gameId={upgradeTarget.gameId}
        gameSlug={upgradeTarget.gameSlug}
        gameTitle={upgradeTarget.gameTitle}
        onClose={() => setUpgradeTargetState(null)}
        onSubmitted={() => {
          fetchData();
          history.reload();
        }}
        onOpenTasks={nextAction?.openProductionTasks}
      />
    )}
  </div>;
}
