import React, { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { SeasonsContent } from "../../app/seasons/seasons-content";
import { SeasonLoadingState } from "../../app/seasons/season-loading-state";
import {
  HouseColdStartState,
  HouseWakeNotice,
} from "../../components/cold-start/house-cold-start";
import { InfluenceAuthContext, type InfluenceAuthState } from "../../hooks/use-auth";
import { setApiBase } from "../../lib/api";
import {
  configureHouseWakeThresholdsForTests,
  markHouseWaking,
  resetHouseWakeForTests,
} from "../../lib/house-wake";
import styles from "../../app/seasons/seasons.module.css";

setApiBase("http://localhost:3001");

declare global {
  interface Window {
    __coldStartFixture?: {
      markWaking: () => void;
      resetWake: () => void;
      setThresholds: (wakingMs: number, extendedMs: number) => void;
    };
  }
}

window.__coldStartFixture = {
  markWaking: () => markHouseWaking(),
  resetWake: () => resetHouseWakeForTests(),
  setThresholds: (wakingMs: number, extendedMs: number) => {
    configureHouseWakeThresholdsForTests({ wakingMs, extendedMs });
  },
};

function ColdStartHarness() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") ?? "seasons-live";
  const wakingMs = Number(params.get("wakingMs") ?? "60000");
  const extendedMs = Number(params.get("extendedMs") ?? "120000");
  const authenticated = params.get("auth") === "1";
  const [auth] = useState<InfluenceAuthState>(
    () =>
      ({
        ready: true,
        authenticated,
        account: authenticated
          ? { id: "acct-1", walletAddress: "0x1234567890abcdef" }
          : null,
        hydrationError: false,
        openSignIn: () => {},
      }) as InfluenceAuthState,
  );

  if (mode === "seasons-loading") {
    return (
      <div className={styles.hub}>
        <header className={styles.navigation}>
          <a href="/seasons" className={styles.wordmark}>
            Seasons <span>/ The House</span>
          </a>
          <div className={styles.navigationSelectPlaceholder} aria-hidden="true">
            <span className={`${styles.skeletonLine} ${styles.skeletonSelectLabel}`} />
            <span className={`${styles.skeletonLine} ${styles.skeletonSelectBox}`} />
          </div>
        </header>
        <SeasonLoadingState
          phase="seasons"
          intakeExpected
          thresholds={{ wakingMs, extendedMs }}
        />
      </div>
    );
  }

  if (mode === "cold-start-primitives") {
    return (
      <main style={{ maxWidth: 1120, margin: "0 auto", padding: "24px 16px", display: "grid", gap: 24 }}>
        <HouseColdStartState
          eyebrow="Your dashboard"
          title="Opening your dashboard…"
          detail="Loading your agents and game history."
          thresholds={{ wakingMs, extendedMs }}
        />
        <HouseWakeNotice
          active
          variant="bar"
          subject="the game library"
          initialLabel="Loading the game library…"
          thresholds={{ wakingMs, extendedMs }}
        />
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            minHeight: 44,
            gap: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 21, fontWeight: 600 }}>Active season</h2>
          <HouseWakeNotice
            active
            variant="inline"
            subject="active season games"
            initialLabel="Loading…"
            thresholds={{ wakingMs, extendedMs }}
          />
        </div>
      </main>
    );
  }

  return (
    <InfluenceAuthContext.Provider value={auth}>
      <SeasonsContent initialBundle={null} />
    </InfluenceAuthContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ColdStartHarness />
  </StrictMode>,
);
