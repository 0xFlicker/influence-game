"use client";

import Link from "next/link";

export type AgentOwnerTab = "edit" | "brain" | "analysis";

export function AgentOwnerNav({
  agentId,
  activeTab,
  pendingMemoryCount = 0,
}: {
  agentId: string;
  activeTab: AgentOwnerTab;
  pendingMemoryCount?: number;
}) {
  const encoded = encodeURIComponent(agentId);
  const tabs: Array<{
    key: AgentOwnerTab;
    label: string;
    href: string;
    badge?: number;
    icon?: string;
  }> = [
    { key: "edit", label: "Edit", href: `/dashboard/agents/${encoded}/edit` },
    {
      key: "brain",
      label: "Brain",
      icon: "🧠",
      href: `/dashboard/agents/${encoded}/review`,
      badge: pendingMemoryCount > 0 ? pendingMemoryCount : undefined,
    },
    {
      key: "analysis",
      label: "Season Analysis",
      href: `/dashboard/agents/${encoded}`,
    },
  ];

  return (
    <nav
      aria-label="Agent workspace navigation"
      data-testid="agent-owner-nav"
      className="mt-4 flex flex-wrap items-center gap-1.5 border-b border-border-active/40 pb-3"
    >
      {tabs.map((tab) => {
        const active = tab.key === activeTab;
        return (
          <Link
            key={tab.key}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
              active
                ? "border-amber-300/45 bg-amber-300/12 text-amber-100"
                : "border-transparent text-text-secondary hover:border-border-active/50 hover:bg-surface-raised/60 hover:text-text-primary"
            }`}
          >
            {tab.icon && <span aria-hidden="true">{tab.icon}</span>}
            <span>{tab.label}</span>
            {tab.badge !== undefined && (
              <span
                className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold leading-none text-black tabular-nums"
                aria-label={`${tab.badge} pending memory suggestions`}
              >
                {tab.badge}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
