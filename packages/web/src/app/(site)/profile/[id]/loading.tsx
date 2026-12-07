import { Nav } from "@/components/nav";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import styles from "@/components/public-profile.module.css";

export default function PublicPlayerProfileLoading() {
  return (
    <div className="flex min-h-dvh min-w-0 flex-col overflow-x-hidden">
      <Nav />
      <main
        className="min-w-0 flex-1"
        aria-busy="true"
        aria-label="Loading player profile"
      >
        <div className={styles.page}>
          <header className={styles.hero}>
            <div className={styles.heroInner}>
              <div className="py-10 sm:py-14">
                <HouseColdStartState
                  eyebrow="The House · Architect Profile"
                  title="Opening player profile…"
                  detail="Loading career record, current season standing, and agent roster."
                  wakingDetail="The House rests between visits. Bringing this player profile online — usually ready in about 15 seconds."
                />
              </div>
            </div>
          </header>
          <div className={styles.content} aria-hidden="true">
            <div className="grid gap-7 py-8 lg:grid-cols-[1.5fr_1fr] lg:gap-10">
              <div className="influence-panel h-44 rounded-xl motion-safe:animate-pulse" />
              <div className="influence-panel h-44 rounded-xl motion-safe:animate-pulse" />
            </div>
            <div className="influence-panel h-64 rounded-xl motion-safe:animate-pulse" />
          </div>
        </div>
      </main>
    </div>
  );
}
