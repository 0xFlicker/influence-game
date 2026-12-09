"use client";

import styles from "@/components/watch/embed-replay-shell.module.css";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className={`${styles.root} ${styles.emptyShell}`} data-embed-theme="dark" data-embed-state="error">
      <div className={styles.emptyCard} role="alert">
        <p className={styles.emptyEyebrow}>The House</p>
        <h1 className={styles.emptyTitle}>Could not load replay</h1>
        <p className={styles.emptyBody}>
          The House may be waking up or temporarily unavailable.
        </p>
        <button type="button" onClick={reset} className={styles.retryButton}>
          Try again
        </button>
      </div>
    </main>
  );
}
