"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { apiFetch, listAgents, deleteAgent, type SavedAgent } from "@/lib/api";
import { getAgentRosterQuota } from "@/lib/billing-api";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { agentPreparationHref } from "@/lib/agent-entry";
import { withManagementReturn } from "./agent-management-navigation";
import { AgentList, agentNeedsAttention, agentActivity, agentHasFullBody } from "./agent-list";
import { getAgentMemoryBadges, type AgentMemoryPendingBadge } from "@/lib/agent-memory-api";
import styles from "./agent-workspace.module.css";
import { AgentWorkspacePanel } from "./agent-workspace-panel";
import { AgentGenerations, useAgentGenerations } from "./agent-generations";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
type Draft = { scope: string; name: string; updatedAt: string };
export function AgentsContent() {
  const generations = useAgentGenerations();
  const [attentionOpen, setAttentionOpen] = useState(false);
  const router = useRouter(),
    params = useSearchParams(),
    { authenticated, account } = useAuth();
  const [archive, setArchive] = useState<SavedAgent | null>(null),
    [archiving, setArchiving] = useState(false),
    [actionError, setActionError] = useState<string | null>(null);
  const hasActiveGenerations = generations.rows.some(
    (row) => row.status === "queued" || row.status === "running",
  );
  const collection = useQuery({
    queryKey: ["agent-collection", account?.id],
    enabled: authenticated,
    queryFn: async ({ signal }) => {
      const [agents, drafts] = await Promise.all([
        listAgents(signal),
        apiFetch<Draft[]>("/api/agent-profiles/drafts", { signal }),
      ]);
      return { agents, drafts };
    },
    refetchInterval: (query) => {
      const hasInFlightAgentWork = query.state.data?.agents.some(
        (agent) =>
          agent.reviewState === "reviewing" ||
          agent.visualActivity?.status === "queued" ||
          agent.visualActivity?.status === "processing",
      );
      return hasInFlightAgentWork || hasActiveGenerations ? 5000 : false;
    },
    refetchIntervalInBackground: false,
    retry: false,
  });
  const rosterQuota = useQuery({
    queryKey: ["agent-roster-quota", account?.id],
    enabled: authenticated,
    queryFn: ({ signal }) => getAgentRosterQuota(signal),
    retry: false,
  });
  const hadActiveGenerations = useRef(false);
  const refetchCollection = collection.refetch;
  useEffect(() => {
    if (hadActiveGenerations.current && !hasActiveGenerations && authenticated) {
      void refetchCollection();
    }
    hadActiveGenerations.current = hasActiveGenerations;
  }, [hasActiveGenerations, authenticated, refetchCollection]);
  const hasQueuedAgentVisuals = Boolean(
    collection.data?.agents.some(
      (agent) =>
        agent.visualActivity?.status === "queued" ||
        agent.visualActivity?.status === "processing",
    ),
  );
  const hadQueuedAgentVisuals = useRef(false);
  const refreshGenerations = generations.refresh;
  useEffect(() => {
    if (
      hasQueuedAgentVisuals &&
      !hadQueuedAgentVisuals.current &&
      authenticated &&
      !generations.loading &&
      !hasActiveGenerations
    ) {
      refreshGenerations();
    }
    hadQueuedAgentVisuals.current = hasQueuedAgentVisuals;
  }, [
    hasQueuedAgentVisuals,
    authenticated,
    generations.loading,
    hasActiveGenerations,
    refreshGenerations,
  ]);
  const agents = collection.data?.agents ?? [],
    drafts = collection.data?.drafts ?? [],
    loading = collection.isPending,
    error = collection.error?.message ?? generations.error?.message;
  const [memoryBadges, setMemoryBadges] = useState<Record<string, AgentMemoryPendingBadge>>({});
  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    getAgentMemoryBadges()
      .then((badges) => {
        if (active) setMemoryBadges(badges);
      })
      .catch(() => {
        if (active) setMemoryBadges({});
      });
    return () => {
      active = false;
    };
  }, [authenticated, agents.length]);
  const attention = agents.filter(agentNeedsAttention);
  const query = params.get("q") ?? "",
    attentionOnly = params.get("attention") === "1" && attention.length > 0;
  useEffect(() => {
    if (collection.isSuccess && !attention.length && params.get("attention") === "1") {
      const next = new URLSearchParams(params);
      next.delete("attention");
      router.replace("/dashboard/agents" + (next.size ? "?" + next : ""), { scroll: false });
    }
  }, [collection.isSuccess, attention.length, params, router]);
  function filter(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    router.replace("/dashboard/agents" + (next.size ? "?" + next : ""), {
      scroll: false,
    });
  }
  async function fetchAgents() {
    generations.refresh();
    await Promise.all([collection.refetch(), rosterQuota.refetch()]);
  }
  const restored = useRef(false);
  useEffect(() => {
    if (collection.data && !restored.current) {
      restored.current = true;
      const at = params.get("at");
      if (at)
        document
          .getElementById("agent-" + at)
          ?.scrollIntoView({ block: "center" });
    }
  }, [collection.data, params]);
  function returnPath(id: string) {
    const next = new URLSearchParams(params);
    next.set("at", id);
    return "/dashboard/agents?" + next;
  }
  function edit(agent: SavedAgent) {
    router.push(
      withManagementReturn(
        "/dashboard/agents/" + agent.id + "/edit",
        returnPath(agent.id),
      ),
    );
  }
  async function confirmArchive() {
    if (!archive || archiving) return;
    setArchiving(true);
    setActionError(null);
    try {
      await deleteAgent(archive.id);
      setArchive(null);
      await fetchAgents();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Archive failed");
    } finally {
      setArchiving(false);
    }
  }
  const reviewingAgents = agents.filter((agent) => agent.reviewState === "reviewing"),
    entryAgents = agents.filter(
      (agent) => agent.entryIntent && agent.reviewState === "accepted",
    ),
    filtered = agents.filter(
      (agent) =>
        (!attentionOnly || agentNeedsAttention(agent)) &&
        agent.name.toLowerCase().includes(query.toLowerCase()),
    );
  const activityCount = attention.length + reviewingAgents.length +
    generations.rows.length + entryAgents.length + Number(Boolean(error));
  const activityWorking = reviewingAgents.length > 0 || generations.rows.some(
    (row) => row.status === "queued" || row.status === "running",
  );
  useEffect(() => {
    if (!activityCount) setAttentionOpen(false);
  }, [activityCount]);
  const notifications = (
    <>
      <AgentGenerations
        rows={generations.rows}
        onCancelled={(row) => {
          generations.retire(row.id, row.source);
          setAttentionOpen(false);
          void collection.refetch();
        }}
      />
      {error && (
        <div role="alert">
          <p>{error}</p>
          <button type="button" onClick={() => void fetchAgents()}>
            Retry
          </button>
        </div>
      )}
      {reviewingAgents.length > 0 && (
        <section className={styles.activity} aria-label="Reviewing agents">
          <h2>Reviewing <small>{reviewingAgents.length}</small></h2>
          {reviewingAgents.map((agent) => (
            <div className={styles.attentionRow} key={agent.id}>
              <strong>{agent.name}</strong>
              <Link
                className="action"
                href={withManagementReturn(
                  "/dashboard/agents/" + agent.id + "/edit",
                  returnPath(agent.id),
                )}
              >
                View submission
              </Link>
            </div>
          ))}
        </section>
      )}
      {attention.length > 0 && (
        <section className={styles.attention}>
          <h2>
            Needs attention <small>{attention.length}</small>
          </h2>
          {attention.map((agent) => (
            <div className={styles.attentionRow} key={agent.id}>
              <div>
                <strong>{agent.name}</strong>
                <p className={styles.meta}>
                  {agentNeedsAttention(agent) && !agentHasFullBody(agent)
                    ? "Full-body image missing"
                    : agentActivity(agent)}
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  router.push(
                    withManagementReturn(
                      "/dashboard/agents/" +
                        agent.id +
                        "/edit" +
                        (agent.visualActivity?.id
                          ? "?imageRequest=" + agent.visualActivity.id
                          : ""),
                      returnPath(agent.id),
                    ),
                  )
                }
              >
                {agent.visualActivity?.status === "ready"
                  ? "Review"
                  : agent.visualActivity?.status === "failed"
                    ? "Retry"
                    : "Edit"}
              </button>
            </div>
          ))}
        </section>
      )}
      {entryAgents.map((agent) => (
        <section key={agent.id} className={styles.attentionRow}>
          <p>
            {agent.name} is ready. Continue to your selected{" "}
            {agent.entryIntent?.flow === "join_game" ? "game" : "season"}.
          </p>
          <Link
            className="action"
            href={agentPreparationHref(agent.id, agent.entryIntent!)}
          >
            Continue
          </Link>
        </section>
      ))}
    </>
  );
  return (
    <section className={styles.collection}>
      <Link href="/dashboard">← Dashboard</Link>
      <header className={styles.masthead}>
        <div className="flex flex-wrap items-baseline gap-3">
          <h1>Your agents</h1>
          {rosterQuota.data && !rosterQuota.data.unlimited && rosterQuota.data.limit !== null && (
            <span className="text-xs font-mono text-text-secondary">
              {rosterQuota.data.activeCount} / {rosterQuota.data.limit} slots
              {!rosterQuota.data.canCreate && rosterQuota.data.planId === "free" && (
                <>
                  {" · "}
                  <Link href="/pricing" className="influence-link font-sans">
                    Upgrade for 10
                  </Link>
                </>
              )}
            </span>
          )}
        </div>
        {activityCount > 0 && (
          <button
            type="button"
            className={styles.managementActivity}
            data-working={activityWorking}
            data-activity-count={activityCount}
            aria-label="Activity"
            aria-describedby="agent-management-activity-count"
            aria-haspopup="dialog"
            aria-expanded={attentionOpen}
            title={`${activityCount} activity ${activityCount === 1 ? "item" : "items"}`}
            onClick={() => setAttentionOpen(true)}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity=".25" />
              <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <span className={styles.managementActivityBadge} aria-hidden="true">
              {activityCount}
            </span>
            <span id="agent-management-activity-count" className="sr-only">
              {activityCount} activity {activityCount === 1 ? "item" : "items"}
            </span>
          </button>
        )}
      </header>
      <div className={styles.managementMain}>
        <div className={styles.toolbar}>
          <div>
            <button
              type="button"
              aria-pressed={!attentionOnly}
              onClick={() => filter("attention", "")}
            >
              All {agents.length}
            </button>
            {attention.length > 0 && (
              <button
                type="button"
                aria-pressed={attentionOnly}
                onClick={() => filter("attention", "1")}
              >
                Needs attention
              </button>
            )}
          </div>
          <input
            type="search"
            aria-label="Find an agent"
            placeholder="Find an agent…"
            value={query}
            onChange={(event) => filter("q", event.target.value)}
          />
        </div>
        {loading ? (
          <HouseColdStartState
            compact
            eyebrow="Your roster"
            title="Loading agents…"
            detail="Loading your saved characters and drafts."
            wakingDetail="The House rests between visits. Waking your roster — usually ready in about 15 seconds."
          />
        ) : (
          <AgentList
            agents={filtered}
            returnPath={returnPath}
            memoryBadges={memoryBadges}
            onEdit={edit}
            onDelete={(agent) => {
              setActionError(null);
              setArchive(agent);
            }}
            archivePending={archiving}
          />
        )}
        {!!drafts.length && (
          <section className={styles.drafts}>
            <h2>Drafts</h2>
            {drafts.map((draft) => (
              <div className={styles.draftRow} key={draft.scope}>
                <div>
                  <h3>{draft.name || "Untitled agent"}</h3>
                  <p className={styles.meta}>
                    Saved {new Date(draft.updatedAt).toLocaleString()}
                  </p>
                </div>
                <Link
                  className="action"
                  href={
                    draft.scope.startsWith("edit:")
                      ? "/dashboard/agents/" + draft.scope.slice(5) + "/edit"
                      : "/agents/create?draft=" +
                        encodeURIComponent(draft.scope)
                  }
                >
                  Continue
                </Link>
              </div>
            ))}
          </section>
        )}
      </div>
      <AgentWorkspacePanel
        open={attentionOpen}
        title="Activity"
        onClose={() => setAttentionOpen(false)}
      >
        {notifications}
      </AgentWorkspacePanel>
      <AgentWorkspacePanel
        open={Boolean(archive)}
        title={archive ? `Archive ${archive.name}?` : "Archive agent"}
        onClose={() => setArchive(null)}
        showCloseButton={false}
      >
        <p>Game history is retained.</p>
        {actionError && <p role="alert">{actionError}</p>}
        <div className={styles.confirmationActions}>
          <button
            type="button"
            disabled={archiving}
            onClick={() => setArchive(null)}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={archiving}
            onClick={() => void confirmArchive()}
          >
            {archiving ? "Archiving…" : "Archive"}
          </button>
        </div>
      </AgentWorkspacePanel>
    </section>
  );
}
