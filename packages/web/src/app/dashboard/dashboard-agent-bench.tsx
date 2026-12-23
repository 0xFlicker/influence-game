import Link from "next/link";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { AgentAvatarPreview } from "@/components/agent-avatar-preview";
import type { SavedAgent } from "@/lib/api";
import type { AgentMemoryPendingBadge } from "@/lib/agent-memory-api";
import { agentNeedsPortraitCrop, hasFullBodyAgentArt } from "@/lib/agent-entry";
import { PERSONAS } from "@/lib/personas";
import styles from "./dashboard.module.css";

export function DashboardAgentBench({
  agents,
  loading,
  error,
  memoryBadges = {},
}: {
  agents: SavedAgent[];
  loading: boolean;
  error: string | null;
  memoryBadges?: Record<string, AgentMemoryPendingBadge>;
}) {
  return <section aria-labelledby="dashboard-agents-title" data-testid="dashboard-agent-bench">
    <div className={styles.sectionHead}><div><h2 id="dashboard-agents-title">Your agents</h2><p>Meet your competitors</p></div><Link className={styles.link} href="/dashboard/agents">Manage agents →</Link></div>
    {error && agents.length > 0 && <p className={styles.message} role="alert">{error} Showing the last loaded agents.</p>}
    {loading && !agents.length ? (
      <div role="status" aria-label="Loading agents">
        <span className="sr-only">Loading agents…</span>
        {[0, 1, 2].map((index) => (
          <div key={index} className={styles.agent} aria-hidden="true">
            <span className={styles.skeletonAvatar} />
            <div className={styles.skeletonStack}>
              <span className={styles.skeletonTitle} />
              <span className={styles.skeletonMeta} />
            </div>
            <span className={styles.skeletonAction} />
          </div>
        ))}
      </div>
    ) : error && !agents.length ? <p className={styles.message} role="alert">{error}</p> : !agents.length ? <p className={styles.message}>No saved agents yet. Create one to get started.</p> : agents.map(agent => {
      const editHref = `/dashboard/agents/${encodeURIComponent(agent.id)}/edit`;
      const viewHref = agent.profileHref ?? editHref;
      const needsHeadshot = agentNeedsPortraitCrop(agent);
      const missingFullBody = !hasFullBodyAgentArt(agent);
      const displayAvatarUrl = agent.transparentAvatarUrl ?? agent.avatarUrl;
      return <div className={styles.agent} key={agent.id}>
        {displayAvatarUrl?.includes("/api/agent-profiles/images/") ? (
          <Link href={viewHref} className="block h-16 w-16 shrink-0 overflow-hidden rounded-full ring-1 ring-white/10">
            <OwnedCharacterImage
              src={displayAvatarUrl}
              alt={`${agent.name} portrait`}
              className={needsHeadshot ? "h-full w-full object-cover object-top scale-[2.35] origin-[50%_10%]" : "h-full w-full object-cover object-[50%_15%]"}
            />
          </Link>
        ) : (
          <AgentAvatarPreview
            avatarUrl={displayAvatarUrl}
            personaKey={agent.personaKey}
            name={agent.name}
            gamesPlayed={agent.gamesPlayed}
            gamesWon={agent.gamesWon}
            size="16"
            uncroppedFullBody={needsHeadshot}
          />
        )}
        <div className="min-w-0">
          <h3 className={styles.agentName}><Link href={viewHref}>{agent.name}</Link></h3>
          <p className={styles.agentMeta}>{PERSONAS.find(persona => persona.key === agent.personaKey)?.name ?? "Agent"} · {agent.gamesPlayed} Influence {agent.gamesPlayed === 1 ? "game" : "games"}</p>
          {(needsHeadshot || missingFullBody) && (
            <p className="mt-1 text-xs font-medium text-amber-300">
              {needsHeadshot ? "Headshot crop needed" : "Full-body image needed"}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Link
            className="inline-flex items-center gap-1 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-amber-300/40 hover:bg-amber-300/10 hover:text-amber-100"
            href={`/dashboard/agents/${encodeURIComponent(agent.id)}/review`}
            aria-label={`Open ${agent.name} Brain${(memoryBadges[agent.id]?.totalPending ?? 0) > 0 ? ` (${memoryBadges[agent.id]!.totalPending} pending suggestions)` : ""}`}
            title="Open Agent Brain (Coaching & Memory)"
          >
            <span aria-hidden="true">🧠</span>
            {(memoryBadges[agent.id]?.totalPending ?? 0) > 0 && (
              <span className="inline-flex min-w-[16px] items-center justify-center rounded-full bg-amber-400 px-1 py-0.5 text-[10px] font-bold leading-none text-black tabular-nums">
                {memoryBadges[agent.id]!.totalPending}
              </span>
            )}
          </Link>
          <Link className={styles.edit} href={editHref}>{needsHeadshot ? "Fix headshot" : "Edit"}</Link>
        </div>
      </div>;
    })}
    <Link className={`${styles.link} ${styles.create}`} href="/agents/create"><span aria-hidden="true">＋ </span>{agents.length ? "Create an agent" : "Create your first agent"}</Link>
  </section>;
}
