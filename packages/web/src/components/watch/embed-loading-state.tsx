"use client";

import type { EmbedTheme } from "@/lib/embed-contract";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import styles from "./embed-replay-shell.module.css";

export function EmbedLoadingState({
  theme = "dark",
  eyebrow = "The House · Replay",
  title = "Opening replay…",
  detail = "Loading the match stage, cast, and timeline.",
}: {
  theme?: EmbedTheme;
  eyebrow?: string;
  title?: string;
  detail?: string;
}) {
  return (
    <main
      className={styles.root}
      data-embed-theme={theme}
      data-embed-state="loading"
      aria-busy="true"
      aria-label="Loading House replay"
    >
      <header className={styles.topBar} aria-hidden="true">
        <div className={styles.identity}>
          <span className={styles.badge}>The House</span>
        </div>
      </header>
      <div
        className={styles.emptyShell}
        style={{ flex: "1 1 auto", height: "auto", padding: "1rem" }}
      >
        <div style={{ width: "100%", maxWidth: "460px" }}>
          <HouseColdStartState
            compact
            eyebrow={eyebrow}
            title={title}
            detail={detail}
            wakingDetail="The House rests between visits. Bringing this replay online — usually ready in about 15 seconds."
          />
        </div>
      </div>
    </main>
  );
}
