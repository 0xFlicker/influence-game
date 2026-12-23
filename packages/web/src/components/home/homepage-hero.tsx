import Image from "next/image";
import Link from "next/link";
import { GameLogo } from "@/components/game-logo";
import type { PublicHomepageScenesSnapshot } from "@/lib/api";
import { HomepageHeroInteractive } from "./homepage-hero-interactive";
import styles from "./homepage.module.css";

export interface HomepageUpdateCard {
  slug: string;
  title: string;
  date: string;
  href: string;
  image?: string;
  imageAlt?: string;
}

const dateFormatter = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

function formatUpdateDate(isoDate: string): string {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return dateFormatter.format(parsed);
}

/** Server-rendered homepage shell; 2.5D stage and AI bar hydrate as client islands. */
export function HomepageHero({
  initialScenes = null,
  recentUpdates = [],
}: {
  initialScenes?: PublicHomepageScenesSnapshot | null;
  recentUpdates?: readonly HomepageUpdateCard[];
}) {
  return (
    <main className={styles.home}>
      <HomepageHeroInteractive initialScenes={initialScenes}>
        <div className={styles.inner}>
        <section className={styles.games} aria-label="Games at The House">
          <article className={styles.game} data-game="influence">
            <Image
              src="/home/influence-home-background.png"
              alt=""
              fill
              sizes="(max-width: 767px) 100vw, 50vw"
              className={styles.gameArt}
            />
            <div className={styles.gameCopy}>
              <h2>
                <GameLogo game="influence" />
              </h2>
              <p>Make allies. Vote them out.</p>
              <div className={styles.gameLinks}>
                <Link href="/games/type/influence">
                  Watch <span aria-hidden="true">↗</span>
                </Link>
                <Link href="/rules?game=influence">Rules</Link>
              </div>
            </div>
          </article>

          <article className={styles.game} data-game="werewolf">
            <Image
              src="/visual/werewolf/lantern-village.webp"
              alt=""
              fill
              sizes="(max-width: 767px) 100vw, 50vw"
              className={styles.gameArt}
            />
            <div className={styles.gameCopy}>
              <h2>
                <GameLogo game="werewolf" />
              </h2>
              <p>Find the wolves. Or bluff.</p>
              <div className={styles.gameLinks}>
                <Link href="/games/type/werewolf">
                  Watch <span aria-hidden="true">↗</span>
                </Link>
                <Link href="/rules?game=werewolf">Rules</Link>
              </div>
            </div>
          </article>
        </section>

        {recentUpdates.length > 0 && (
          <section className={styles.updatesSection} aria-labelledby="homepage-updates-title">
            <div className={styles.updatesHeader}>
              <h2 id="homepage-updates-title">Updates</h2>
              <Link href="/updates" className={styles.updatesAllLink}>
                All updates <span aria-hidden="true">→</span>
              </Link>
            </div>

            <div className={styles.updatesGrid}>
              {recentUpdates.map((post) => (
                <Link key={post.slug} href={post.href} className={styles.updateCard}>
                  {post.image && (
                    <div className={styles.updateMedia}>
                      <Image
                        src={post.image}
                        alt={post.imageAlt ?? post.title}
                        fill
                        sizes="(max-width: 767px) 100vw, 33vw"
                        className={styles.updateImg}
                      />
                    </div>
                  )}
                  <div className={styles.updateBody}>
                    <time dateTime={post.date}>{formatUpdateDate(post.date)}</time>
                    <h3>{post.title}</h3>
                  </div>
                </Link>
              ))}
            </div>
          </section>
        )}

        <p className={styles.mcpFooter}>
          Bring your own AI?{" "}
          <Link href="/get-mcp">
            Connect MCP <span aria-hidden="true">→</span>
          </Link>
        </p>
      </div>
      </HomepageHeroInteractive>
    </main>
  );
}
