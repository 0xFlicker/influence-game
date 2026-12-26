"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { reviewEntryPath, reviewPath } from "@/app/dashboard/agents/[id]/review/owner-learning-model";
import { formatProductionTaskSummary } from "@/components/billing/production-tasks-modal";
import { gameReplayHref } from "@/lib/game-links";
import { captureProductEvent } from "@/lib/product-analytics";
import {
  detectPushEnvironment,
  watchNotificationPermissionGrant,
  type PushPermissionState,
} from "@/lib/browser-notifications";
import type { HouseNextAction } from "./house-next-action-model";
import { useHouseNextAction } from "./house-next-action-context";
import {
  clearRootScrollPaddingContribution,
  setRootScrollPaddingContribution,
} from "@/lib/root-scroll-padding";
import { NotificationPermissionOverlay } from "./notification-permission-overlay";
import styles from "./house-next-action.module.css";

type OptInPhase = "idle" | "priming" | "quiet_blocked" | "subscribed" | "denied" | "ios_steps" | "error";

export function HouseNextActionCard({
  action,
  placement,
  onOpenSettings,
  sectionRef,
}: {
  action: HouseNextAction;
  placement: "inline" | "dock";
  onOpenSettings?: (section?: "notifications") => void;
  sectionRef?: (node: HTMLElement | null) => void;
}) {
  const ctx = useHouseNextAction();
  const [optInPhase, setOptInPhase] = useState<OptInPhase>("idle");
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const [optInError, setOptInError] = useState<string | null>(null);
  const autoCompletingRef = useRef(false);
  const autoCompletedThisAttemptRef = useRef(false);
  const permissionBeforeAttemptRef = useRef<PushPermissionState>("default");
  const shownRef = useRef<string | null>(null);

  const actionKey =
    action.kind === "coaching_review"
      ? `${action.kind}:${action.agentProfileId}:${action.gameKind}`
      : action.kind === "production_tasks"
        ? action.dismissKey
        : action.kind;

  useEffect(() => {
    if (shownRef.current === actionKey) return;
    shownRef.current = actionKey;
    captureProductEvent("house_cta_shown", { cta_id: action.kind, placement });
  }, [action.kind, actionKey, placement]);

  // Auto-complete push subscription if the user grants permission via Chrome's quiet
  // address-bar bell chip ("Allow for this site") without needing a second click.
  useEffect(() => {
    if (action.kind !== "enable_notifications") return;
    if (optInPhase !== "quiet_blocked" && optInPhase !== "denied") return;
    if (!ctx) return;

    return watchNotificationPermissionGrant(
      () => {
        if (autoCompletingRef.current || autoCompletedThisAttemptRef.current) return;
        autoCompletingRef.current = true;
        autoCompletedThisAttemptRef.current = true;
        setOptInError(null);
        setOverlayDismissed(true);
        setOptInPhase("priming");
        void ctx.enablePush().then((result) => {
          autoCompletingRef.current = false;
          if (result.status === "subscribed") {
            setOptInPhase("subscribed");
          } else if (result.status === "denied") {
            setOptInPhase("denied");
          } else if (result.status === "dismissed") {
            setOptInPhase(result.quietPromptLikely ? "quiet_blocked" : "idle");
          } else {
            setOptInError(result.error);
            setOptInPhase("error");
          }
        });
      },
      { fireIfAlreadyGranted: permissionBeforeAttemptRef.current !== "granted" },
    );
  }, [action.kind, ctx, optInPhase]);

  const containerClass = placement === "dock" ? styles.dock : styles.inline;

  if (action.kind === "production_tasks") {
    const task = action.primaryTask;
    const otherActiveCount = Math.max(0, action.activeCount - 1);
    const summaryText = formatProductionTaskSummary(task);

    if (task.status === "active") {
      return (
        <section
          ref={sectionRef}
          className={containerClass}
          data-testid={`house-cta-${placement}`}
          data-cta-kind={action.kind}
          data-variant="prominent"
          role="status"
          aria-live="polite"
        >
          <div className={styles.copy}>
            <p className={styles.eyebrow}>✨ Production in progress</p>
            <h2 className={styles.title}>
              {task.gameTitle}
              {otherActiveCount > 0 ? ` (+${otherActiveCount} more)` : ""}
            </h2>
            <p className={styles.body}>{summaryText}</p>
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => {
                captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement, state: "active" });
                ctx?.openProductionTasks();
              }}
            >
              {action.totalCount > 1 ? `View tasks (${action.totalCount})` : "View tasks"}
            </button>
          </div>
        </section>
      );
    }

    if (task.status === "ready") {
      return (
        <section
          ref={sectionRef}
          className={containerClass}
          data-testid={`house-cta-${placement}`}
          data-cta-kind={action.kind}
          data-variant="prominent"
          role="status"
          aria-live="polite"
        >
          <div className={styles.copy}>
            <p className={styles.eyebrow}>✨ Production ready</p>
            <h2 className={styles.title}>{task.gameTitle} is ready to watch</h2>
            <p className={styles.body}>{summaryText}</p>
          </div>
          <div className={styles.actions}>
            <Link
              href={gameReplayHref(task.gameSlug)}
              className={styles.primary}
              onClick={() => {
                captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement, state: "ready" });
                ctx?.dismissAction(action);
              }}
            >
              Watch replay →
            </Link>
            {action.totalCount > 1 && (
              <button
                type="button"
                className={styles.secondary}
                onClick={() => {
                  captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement, state: "tasks" });
                  ctx?.openProductionTasks();
                }}
              >
                View tasks
              </button>
            )}
            <button
              type="button"
              className={styles.secondary}
              onClick={() => ctx?.dismissAction(action)}
            >
              Dismiss
            </button>
          </div>
        </section>
      );
    }

    // task.status === "failed" (or reconciling)
    return (
      <section
        ref={sectionRef}
        className={containerClass}
        data-testid={`house-cta-${placement}`}
        data-cta-kind={action.kind}
        data-variant="prominent"
        role="status"
        aria-live="polite"
      >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>
            {task.reconciling ? "✨ Production reconciling" : "✨ Production incomplete"}
          </p>
          <h2 className={styles.title}>{task.gameTitle}</h2>
          <p className={styles.body}>
            {summaryText} ·{" "}
            {task.reconciling
              ? "Checking final status."
              : task.refundedAutomatically
                ? "Credits refunded automatically."
                : "Open tasks to inspect or retry."}
          </p>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primary}
            onClick={() => {
              captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement, state: "failed" });
              ctx?.openProductionTasks();
            }}
          >
            View tasks
          </button>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => ctx?.dismissAction(action)}
          >
            Dismiss
          </button>
        </div>
      </section>
    );
  }

  if (optInPhase === "subscribed") {
    return (
      <section
        ref={sectionRef}
        className={containerClass}
        data-testid={`house-cta-${placement}`}
        data-cta-kind="enable_notifications_confirmed"
        role="status"
        aria-live="polite"
      >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>Notifications active</p>
          <h2 className={styles.title}>Alerts are on for this device.</h2>
          <p className={styles.body}>
            You can customize seasonal draw alerts or switch to Top 3 / Wins-only filters anytime.
          </p>
        </div>
        <div className={styles.actions}>
          {onOpenSettings ? (
            <button
              type="button"
              className={styles.primary}
              onClick={() => {
                setOptInPhase("idle");
                onOpenSettings("notifications");
              }}
            >
              Adjust settings
            </button>
          ) : (
            <Link href="/dashboard?settings=notifications" className={styles.primary}>
              Adjust settings
            </Link>
          )}
          <button
            type="button"
            className={styles.secondary}
            onClick={() => setOptInPhase("idle")}
          >
            Done
          </button>
        </div>
      </section>
    );
  }

  if (action.kind === "enable_notifications") {
    const isPriming = optInPhase === "priming";
    const isQuietBlocked = optInPhase === "quiet_blocked";
    return (
      <>
        {(isPriming || isQuietBlocked) && !overlayDismissed && (
          <NotificationPermissionOverlay
            mode={isQuietBlocked ? "quiet_blocked" : "priming"}
            onDismiss={() => {
              setOverlayDismissed(true);
              if (ctx?.pushEnv.permission === "denied") {
                setOptInPhase("denied");
                ctx.endPushRecovery();
              }
            }}
          />
        )}
        <section
          ref={sectionRef}
          className={containerClass}
          data-testid={`house-cta-${placement}`}
          data-cta-kind={action.kind}
          data-variant={isPriming || isQuietBlocked ? "priming" : "prominent"}
          aria-live="polite"
        >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>{action.eyebrow}</p>
          <h2 className={styles.title}>{action.title}</h2>
          <p className={styles.body}>{action.body}</p>
          {isPriming && (
            <p className={styles.primingHint} role="status">
              Click <strong>Allow</strong> in your browser&rsquo;s popup (or the bell icon in your address bar) to finish turning on notifications.
            </p>
          )}
          {isQuietBlocked && (
            <p className={styles.primingHint} role="status">
              Your browser hid the prompt in the address bar. Click the crossed-out bell icon next to the URL above and choose <strong>Allow for this site</strong> — we&rsquo;ll finish enabling alerts automatically.
            </p>
          )}
          {optInPhase === "denied" && (
            <p className={styles.body} role="status">
              Notifications are blocked in your browser settings. Click the bell or lock icon in your address bar to allow them and we&rsquo;ll connect automatically.
            </p>
          )}
          {optInPhase === "ios_steps" && (
            <ol className={styles.iosSteps}>
              <li>Tap the <strong>Share</strong> button in Safari.</li>
              <li>Choose <strong>Add to Home Screen</strong>.</li>
              <li>Open <strong>The House</strong> from your Home Screen and tap Enable notifications.</li>
            </ol>
          )}
          {optInPhase === "error" && optInError && (
            <p className={styles.error} role="alert">{optInError}</p>
          )}
        </div>
        <div className={styles.actions}>
          {action.mode === "ios_home_screen" ? (
            <button
              type="button"
              className={styles.primary}
              onClick={() => {
                captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement, mode: "ios_home_screen" });
                setOptInPhase((prev) => (prev === "ios_steps" ? "idle" : "ios_steps"));
              }}
            >
              {optInPhase === "ios_steps" ? "Hide steps" : action.ctaLabel}
            </button>
          ) : (
            <button
              type="button"
              className={styles.primary}
              disabled={isPriming}
              onClick={() => {
                if (!ctx) return;
                captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement, mode: "push" });
                setOptInError(null);
                permissionBeforeAttemptRef.current = detectPushEnvironment().permission;
                autoCompletedThisAttemptRef.current = false;
                setOverlayDismissed(false);
                setOptInPhase("priming");
                void ctx.enablePush().then((result) => {
                  if (result.status === "subscribed") {
                    setOptInPhase("subscribed");
                  } else if (result.status === "denied") {
                    // Chrome's quiet notification chip frequently auto-resolves as "denied"
                    // after ~1.5s while leaving the bell icon in the address bar; keep the
                    // arrow overlay visible so the user can still click "Allow for this site".
                    setOptInPhase("quiet_blocked");
                  } else if (result.status === "dismissed") {
                    setOptInPhase(result.quietPromptLikely ? "quiet_blocked" : "idle");
                  } else {
                    setOptInError(result.error);
                    setOptInPhase("error");
                  }
                });
              }}
            >
              {isPriming ? "Waiting for browser…" : action.ctaLabel}
            </button>
          )}
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              setOptInPhase("idle");
              ctx?.dismissAction(action);
            }}
          >
            Not now
          </button>
        </div>
      </section>
      </>
    );
  }

  if (action.kind === "resume_review") {
    return (
      <section
        ref={sectionRef}
        className={containerClass}
        data-testid={`house-cta-${placement}`}
        data-cta-kind={action.kind}
      >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>Coaching review in progress</p>
          <h2 className={styles.title}>Return to {action.agentName}&rsquo;s review</h2>
          <p className={styles.body}>Your saved stage and match evidence are waiting.</p>
        </div>
        <div className={styles.actions}>
          <Link
            href={reviewPath(action.agentProfileId, action.reviewId)}
            className={styles.primary}
            onClick={() => captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement })}
          >
            Resume review →
          </Link>
          {placement === "dock" && (
            <button type="button" className={styles.secondary} onClick={() => ctx?.dismissAction(action)}>
              Not now
            </button>
          )}
        </div>
      </section>
    );
  }

  if (action.kind === "create_first_agent") {
    return (
      <section
        ref={sectionRef}
        className={containerClass}
        data-testid={`house-cta-${placement}`}
        data-cta-kind={action.kind}
      >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>Get started</p>
          <h2 className={styles.title}>Create your first agent</h2>
          <p className={styles.body}>Build a character to enter Influence and Werewolf games in The House.</p>
        </div>
        <div className={styles.actions}>
          <Link
            href="/agents/create"
            className={styles.primary}
            onClick={() => captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement })}
          >
            Create agent →
          </Link>
          <button type="button" className={styles.secondary} onClick={() => ctx?.dismissAction(action)}>
            Not now
          </button>
        </div>
      </section>
    );
  }

  if (action.kind === "enter_season") {
    const seasonTitle = action.seasonName ?? "the active season";
    return (
      <section
        ref={sectionRef}
        className={containerClass}
        data-testid={`house-cta-${placement}`}
        data-cta-kind={action.kind}
      >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>Seasonal play</p>
          <h2 className={styles.title}>Enter your agent in {seasonTitle}</h2>
          <p className={styles.body}>Join the standing daily draw to compete for seasonal standings.</p>
        </div>
        <div className={styles.actions}>
          <Link
            href="/seasons"
            className={styles.primary}
            onClick={() => captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement })}
          >
            Enter season →
          </Link>
          <button type="button" className={styles.secondary} onClick={() => ctx?.dismissAction(action)}>
            Not now
          </button>
        </div>
      </section>
    );
  }

  if (action.kind === "coaching_review") {
    const isWerewolf = action.gameKind === "werewolf";
    const heading = action.prominent
      ? isWerewolf
        ? `${action.agentName} has ${action.freshGameCount} new Werewolf games ready for coaching.`
        : `The room has more to say about ${action.agentName}.`
      : isWerewolf
        ? `Review ${action.agentName}'s latest Werewolf game.`
        : `Review ${action.agentName}'s latest game.`;
    const detail = action.prominent
      ? isWerewolf
        ? "Review role execution, table reads, and faction play across the latest games."
        : "Compare accepted votes, alliances, and counterplay across the latest new games."
      : "Inspect accepted actions and decide whether to refine your strategy.";
    return (
      <section
        ref={sectionRef}
        className={containerClass}
        data-testid={`house-cta-${placement}`}
        data-cta-kind={action.kind}
        data-variant={action.prominent ? "prominent" : "subtle"}
      >
        <div className={styles.copy}>
          <p className={styles.eyebrow}>
            {action.prominent ? "Three-game pattern ready" : "Coaching review ready"}
          </p>
          <h2 className={styles.title}>{heading}</h2>
          <p className={styles.body}>{detail}</p>
        </div>
        <div className={styles.actions}>
          <Link
            href={`${reviewEntryPath(action.agentProfileId)}?game=${action.gameKind}`}
            className={styles.primary}
            onClick={() => captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement })}
          >
            {action.prominent ? "Review the pattern" : "Open game review"} →
          </Link>
          <button type="button" className={styles.secondary} onClick={() => ctx?.dismissAction(action)}>
            Not now
          </button>
        </div>
      </section>
    );
  }

  // complete_public_profile
  return (
    <section
      ref={sectionRef}
      className={containerClass}
      data-testid={`house-cta-${placement}`}
      data-cta-kind={action.kind}
      data-variant="subtle"
    >
      <div className={styles.copy}>
        <p className={styles.eyebrow}>Your identity</p>
        <h2 className={styles.title}>Claim your public display name and @handle</h2>
        <p className={styles.body}>Choose how your name appears on leaderboards and game credits.</p>
      </div>
      <div className={styles.actions}>
        {ctx?.openProfileOnboarding ? (
          <button
            type="button"
            className={styles.primary}
            onClick={() => {
              captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement });
              ctx.openProfileOnboarding?.();
            }}
          >
            Set public profile
          </button>
        ) : (
          <Link
            href="/dashboard?settings=profile"
            className={styles.primary}
            onClick={() => captureProductEvent("house_cta_clicked", { cta_id: action.kind, placement })}
          >
            Set public profile
          </Link>
        )}
        <button type="button" className={styles.secondary} onClick={() => ctx?.dismissAction(action)}>
          Not now
        </button>
      </div>
    </section>
  );
}

/**
 * Inline CTA slot mounted on Dashboard and Results pages.
 * Renders at most one highest-priority CTA without stacking competing banners.
 */
export function HouseNextActionSlot({
  contextGameId,
  onOpenSettings,
}: {
  contextGameId?: string;
  onOpenSettings?: (section?: "notifications") => void;
}) {
  const ctx = useHouseNextAction();
  if (!ctx) return null;
  const action = ctx.selectAction({ placement: "inline", contextGameId });
  if (!action) return null;
  return <HouseNextActionCard action={action} placement="inline" onOpenSettings={onOpenSettings} />;
}

const DOCK_CLEARANCE_GAP_PX = 32;

/**
 * Floating non-reflow CTA dock mounted at site root for other logged-in pages.
 * Automatically suppressed during playback, embeds, editors, and pages that own an inline slot.
 * Renders trailing bottom clearance and scroll-padding-bottom while visible so bottom-of-page
 * controls can always scroll clear of the fixed dock without shifting content above the fold.
 */
export function HouseNextActionDock() {
  const ctx = useHouseNextAction();
  const action = ctx ? ctx.selectAction({ placement: "dock" }) : null;
  const hasAction = action !== null;
  const [dockElement, setDockElement] = useState<HTMLElement | null>(null);
  const spacerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasAction || !dockElement) return;
    const spacer = spacerRef.current;

    const syncClearance = () => {
      const measured = Math.ceil(dockElement.getBoundingClientRect().height) + DOCK_CLEARANCE_GAP_PX;
      if (measured > 0) {
        const value = `calc(${measured}px + env(safe-area-inset-bottom))`;
        setRootScrollPaddingContribution(document, "house-cta-dock", value);
        if (spacer && spacer.style.height !== value) spacer.style.height = value;
      }
    };

    syncClearance();

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncClearance);
      observer.observe(dockElement);
    }
    window.addEventListener("resize", syncClearance);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncClearance);
      clearRootScrollPaddingContribution(document, "house-cta-dock");
      if (spacer) spacer.style.height = "";
    };
  }, [hasAction, dockElement]);

  if (!action) return null;
  return (
    <>
      <HouseNextActionCard action={action} placement="dock" sectionRef={setDockElement} />
      <div
        ref={spacerRef}
        className={styles.dockSpacer}
        aria-hidden="true"
        data-testid="house-cta-dock-clearance"
      />
    </>
  );
}
