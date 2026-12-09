"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { EmbedTheme } from "@/lib/embed-contract";
import styles from "./embed-replay-shell.module.css";

const AUTO_RETRY_DELAY_MS = 4500;
const MAX_AUTO_RETRIES = 4;

export function EmbedRetryState({
  eyebrow = "The House",
  waking = false,
  theme = "dark",
  canonicalHref,
  canonicalLabel = "Browse The House ↗",
}: {
  eyebrow?: string;
  waking?: boolean;
  theme?: EmbedTheme;
  canonicalHref?: string;
  canonicalLabel?: string;
}) {
  const router = useRouter();
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (!waking || attempt >= MAX_AUTO_RETRIES) return;
    const timer = setTimeout(() => {
      setRetrying(true);
      setAttempt(current => current + 1);
      router.refresh();
    }, AUTO_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [waking, attempt, router]);

  const handleManualRetry = () => {
    setRetrying(true);
    setAttempt(current => current + 1);
    router.refresh();
  };

  const extendedWake = waking && attempt >= 2;
  const title = waking
    ? extendedWake
      ? "Almost ready…"
      : "The House is waking up"
    : "Could not load replays";
  const description = waking
    ? extendedWake
      ? "Still finishing startup. Automatic retries are continuing."
      : "The House rests between visits and is coming online (~15s)."
    : "Featured replays could not be reached right now. Try again in a moment.";

  return (
    <main
      className={`${styles.root} ${styles.emptyShell}`}
      data-embed-theme={theme}
      data-embed-state={waking ? "waking" : "error"}
    >
      <div
        className={styles.emptyCard}
        role={waking ? "status" : "alert"}
        aria-live={waking ? "polite" : undefined}
      >
        <p className={styles.emptyEyebrow}>{eyebrow}</p>
        <h1 className={styles.emptyTitle}>{title}</h1>
        <p className={styles.emptyBody}>{description}</p>
        <div className={styles.emptyActions}>
          <button
            type="button"
            onClick={handleManualRetry}
            className={styles.retryButton}
          >
            {retrying && waking ? "Checking…" : "Try again"}
          </button>
          {canonicalHref ? (
            <a
              href={canonicalHref}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.retryButton}
            >
              {canonicalLabel}
            </a>
          ) : null}
        </div>
      </div>
    </main>
  );
}
