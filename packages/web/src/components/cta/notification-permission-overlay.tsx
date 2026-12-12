"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./notification-permission-overlay.module.css";

export type NotificationPermissionOverlayMode = "priming" | "quiet_blocked";

export const NOTIFICATION_PERMISSION_OVERLAY_TEST_ID = "notification-permission-overlay";

export function hasActiveNotificationPermissionOverlay(container: ParentNode | null): boolean {
  return Boolean(container?.querySelector(`[data-testid="${NOTIFICATION_PERMISSION_OVERLAY_TEST_ID}"]`));
}

export function NotificationPermissionOverlayView({
  mode,
  onDismiss,
}: {
  mode: NotificationPermissionOverlayMode;
  onDismiss: () => void;
}) {
  const isQuiet = mode === "quiet_blocked";

  return (
    <div
      className={isQuiet ? styles.backdrop : `${styles.backdrop} ${styles.backdropPriming}`}
      data-testid={NOTIFICATION_PERMISSION_OVERLAY_TEST_ID}
      data-overlay-mode={mode}
      role="dialog"
      aria-modal="false"
      aria-labelledby="notification-permission-overlay-title"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onDismiss();
        }
      }}
    >
      <div className={styles.coachmark}>
        <div className={styles.arrowWrap} aria-hidden="true">
          <svg
            width="44"
            height="54"
            viewBox="0 0 44 54"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M22 50V8M22 8L8 22M22 8L36 22"
              stroke="currentColor"
              strokeWidth="3.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>

        <div className={styles.card}>
          <p className={styles.eyebrow}>
            {isQuiet ? "Browser hid the popup" : "One more click"}
          </p>
          <h3 id="notification-permission-overlay-title" className={styles.title}>
            {isQuiet
              ? "Click the bell icon in your address bar"
              : "Click “Allow” in the popup above"}
          </h3>
          <p className={styles.body}>
            {isQuiet
              ? "Choose “Allow for this site” at the top of your browser — we’ll finish turning on alerts automatically."
              : "Approve notifications in your browser’s prompt above (or click the bell icon in the address bar)."}
          </p>
          <div className={styles.footer}>
            <p className={styles.statusNote} role="status">
              Waiting for browser approval…
            </p>
            <button
              type="button"
              className={styles.dismiss}
              onClick={onDismiss}
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Renders the animated arrow overlay into the nearest open <dialog> (when triggered
 * from Settings) or document.body so it stays above all page content and top-layer modals.
 */
export function NotificationPermissionOverlay({
  mode,
  onDismiss,
}: {
  mode: NotificationPermissionOverlayMode;
  onDismiss: () => void;
}) {
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);

  const attachAnchor = useCallback((node: HTMLSpanElement | null) => {
    if (!node) {
      setPortalTarget(null);
      return;
    }
    const closestDialog = node.closest("dialog");
    setPortalTarget(closestDialog instanceof HTMLElement ? closestDialog : document.body);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }
    };
    const onDialogCancel = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      onDismiss();
    };
    window.addEventListener("keydown", onKeyDown, true);
    const dialogTarget =
      typeof HTMLDialogElement !== "undefined" && portalTarget instanceof HTMLDialogElement
        ? portalTarget
        : null;
    dialogTarget?.addEventListener("cancel", onDialogCancel, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      dialogTarget?.removeEventListener("cancel", onDialogCancel, true);
    };
  }, [onDismiss, portalTarget]);

  return (
    <>
      <span ref={attachAnchor} hidden />
      {portalTarget
        ? createPortal(
            <NotificationPermissionOverlayView mode={mode} onDismiss={onDismiss} />,
            portalTarget,
          )
        : null}
    </>
  );
}
