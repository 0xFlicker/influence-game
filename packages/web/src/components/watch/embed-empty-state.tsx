import type { EmbedTheme } from "@/lib/embed-contract";
import styles from "./embed-replay-shell.module.css";

export function EmbedEmptyState({
  eyebrow = "The House",
  title,
  description,
  theme = "dark",
  canonicalHref,
  canonicalLabel = "Visit The House ↗",
  role = "status",
}: {
  eyebrow?: string;
  title: string;
  description: string;
  theme?: EmbedTheme;
  canonicalHref?: string;
  canonicalLabel?: string;
  role?: "status" | "alert";
}) {
  return (
    <main className={`${styles.root} ${styles.emptyShell}`} data-embed-theme={theme} data-embed-state="empty">
      <div className={styles.emptyCard} role={role}>
        <p className={styles.emptyEyebrow}>{eyebrow}</p>
        <h1 className={styles.emptyTitle}>{title}</h1>
        <p className={styles.emptyBody}>{description}</p>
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
    </main>
  );
}
