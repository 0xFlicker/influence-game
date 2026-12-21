import Link from "next/link";
import { Suspense } from "react";
import { McpOAuthAuthorizeClient } from "@/app/oauth/mcp/authorize/authorize-client";
import { HouseActionWakeStatus } from "@/components/cold-start/house-cold-start";
import styles from "@/app/oauth/mcp/authorize/authorize.module.css";

export default function McpOAuthAuthorizePage() {
  return (
    <Suspense fallback={<AuthorizeShell />}>
      <McpOAuthAuthorizeClient />
    </Suspense>
  );
}

function AuthorizeShell() {
  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <Link href="/" className={styles.wordmark}>
          <span className={styles.wordmarkCrest} aria-hidden="true">
            {/* eslint-disable-next-line @next/next/no-img-element -- House brand emblem */}
            <img src="/logo.png" alt="" />
          </span>
          The House
        </Link>
        <span className={styles.headerTag}>Game MCP · OAuth</span>
      </header>
      <main className={`${styles.main} ${styles.mainCompact}`}>
        <section className={styles.panel}>
          <div className={styles.panelInner}>
            <div className={styles.consentHeader}>
              <p className={styles.eyebrow}>OAuth Authorization</p>
              <h1 className={styles.title}>Game MCP Access</h1>
            </div>
            <div className="pt-6">
              <HouseActionWakeStatus
                active
                steps={["Checking session", "Verifying request", "Preparing consent"]}
                initialTitle="Loading authorization…"
                initialDetail="Checking your session and preparing the access request."
                wakingTitle="Waking The House…"
                wakingDetail="The House rests between visits. Preparing your authorization screen — usually ready in about 15 seconds."
              />
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
