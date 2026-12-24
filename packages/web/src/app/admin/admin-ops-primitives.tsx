"use client";

import Link from "next/link";
import type { ReactNode } from "react";

export type OpsTone = "default" | "indigo" | "emerald" | "amber" | "rose" | "muted";

const TONE_CARD_STYLES: Record<OpsTone, string> = {
  default: "border-white/10 bg-white/[0.025]",
  indigo: "border-indigo-400/25 bg-indigo-500/[0.07]",
  emerald: "border-emerald-400/25 bg-emerald-500/[0.06]",
  amber: "border-amber-400/30 bg-amber-500/[0.07]",
  rose: "border-rose-400/30 bg-rose-500/[0.07]",
  muted: "border-white/10 bg-white/[0.015]",
};

const TONE_PILL_STYLES: Record<OpsTone, string> = {
  default: "border-white/15 bg-white/[0.07] text-white/85",
  indigo: "border-indigo-400/35 bg-indigo-500/15 text-indigo-200",
  emerald: "border-emerald-400/35 bg-emerald-500/15 text-emerald-200",
  amber: "border-amber-400/35 bg-amber-500/15 text-amber-200",
  rose: "border-rose-400/35 bg-rose-500/20 text-rose-200",
  muted: "border-white/10 bg-white/[0.04] text-white/55",
};

export const opsControlClass =
  "min-h-10 rounded-lg border border-white/15 bg-[#0c0d12] px-3 text-sm text-white placeholder:text-white/35 transition-colors hover:border-white/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 disabled:opacity-40";

export const opsButtonClass =
  "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3.5 text-sm font-medium text-white/85 transition-colors hover:border-white/25 hover:bg-white/[0.08] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 disabled:opacity-40";

export const opsPanelClass =
  "rounded-xl border border-white/10 bg-white/[0.025]";

export function formatMicroUsd(microusd: number, minFractionDigits = 4): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: minFractionDigits,
    maximumFractionDigits: Math.max(minFractionDigits, 4),
  }).format(microusd / 1_000_000);
}

export function formatCompactUsd(microusd: number): string {
  const usd = microusd / 1_000_000;
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return formatMicroUsd(microusd, 4);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(usd);
}

export function formatRelativeTime(value: string | null | undefined, nowMs = Date.now()): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  const diffSec = Math.round((nowMs - ms) / 1000);
  if (diffSec < 0) return "just now";
  if (diffSec < 60) return `${Math.max(1, diffSec)}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function RelativeTime({
  value,
  fallback = "No activity",
  className = "text-white/55",
}: {
  value: string | null | undefined;
  fallback?: string;
  className?: string;
}) {
  if (!value) return <span className="text-white/35">{fallback}</span>;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return <span className="text-white/35">{fallback}</span>;
  const iso = new Date(ms).toISOString();
  const full = new Date(ms).toLocaleString();
  return (
    <time dateTime={iso} title={full} className={`tabular-nums whitespace-nowrap ${className}`}>
      {formatRelativeTime(value)}
    </time>
  );
}

export function AdminPageHeader({
  eyebrow,
  title,
  description,
  asOf,
  actions,
}: {
  eyebrow: string;
  title: string;
  description: ReactNode;
  asOf?: string | null;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-4 border-b border-white/10 pb-5 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <p className="font-mono text-[11px] uppercase tracking-[0.22em] text-indigo-300/75">
          {eyebrow}
        </p>
        <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-white">
          {title}
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-white/60">{description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5 sm:justify-end">
        {asOf && (
          <span className="text-xs text-white/40">
            Updated <RelativeTime value={asOf} className="text-white/55" />
          </span>
        )}
        {actions}
      </div>
    </header>
  );
}

export function AdminKpiStrip({ children }: { children: ReactNode }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
      {children}
    </div>
  );
}

export function AdminKpiStripSkeleton({ count = 5 }: { count?: number }) {
  return (
    <div
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5"
      aria-busy="true"
      aria-label="Loading summary metrics"
    >
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="flex min-h-[5.75rem] flex-col justify-between rounded-xl border border-white/10 bg-white/[0.025] p-4"
        >
          <div className="h-3 w-24 animate-pulse rounded bg-white/10" />
          <div className="mt-2 h-6 w-16 animate-pulse rounded bg-white/10" />
          <div className="mt-2 h-3 w-32 animate-pulse rounded bg-white/10" />
        </div>
      ))}
    </div>
  );
}

export function AdminKpiCard({
  label,
  value,
  sub,
  tone = "default",
  href,
  onClick,
  active,
}: {
  label: string;
  value: string | number;
  sub?: ReactNode;
  tone?: OpsTone;
  href?: string;
  onClick?: () => void;
  active?: boolean;
}) {
  const baseClass = `flex flex-col justify-between rounded-xl border p-4 text-left transition-colors ${TONE_CARD_STYLES[tone]} ${
    active ? "ring-1 ring-indigo-400/70" : ""
  }`;
  const content = (
    <>
      <p className="text-[11px] font-medium uppercase tracking-wider text-white/50">
        {label}
      </p>
      <p className="mt-1.5 text-xl font-semibold tracking-tight text-white tabular-nums">
        {typeof value === "number" ? value.toLocaleString() : value}
      </p>
      {sub && <div className="mt-1 text-xs text-white/55">{sub}</div>}
    </>
  );

  if (href) {
    return (
      <Link
        href={href}
        className={`${baseClass} hover:border-white/25 hover:bg-white/[0.045] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400`}
      >
        {content}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`${baseClass} hover:border-white/25 hover:bg-white/[0.045] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400`}
      >
        {content}
      </button>
    );
  }
  return <div className={baseClass}>{content}</div>;
}

export function AdminStatusPill({
  children,
  tone = "default",
  className = "",
}: {
  children: ReactNode;
  tone?: OpsTone;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${TONE_PILL_STYLES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function AdminFilterBar({
  children,
  resultSummary,
  hasActiveFilters,
  onClearFilters,
}: {
  children: ReactNode;
  resultSummary?: ReactNode;
  hasActiveFilters?: boolean;
  onClearFilters?: () => void;
}) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5">
      <div className="flex flex-wrap items-center gap-2.5">{children}</div>
      {(resultSummary || (hasActiveFilters && onClearFilters)) && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-2.5 text-xs text-white/50">
          <div>{resultSummary}</div>
          {hasActiveFilters && onClearFilters && (
            <button
              type="button"
              onClick={onClearFilters}
              className="rounded px-2 py-1 text-indigo-300 transition-colors hover:bg-white/5 hover:text-indigo-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400"
            >
              Reset filters
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function AdminTableSkeleton({ rows = 6, cols = 6 }: { rows?: number; cols?: number }) {
  return (
    <div className={`${opsPanelClass} overflow-hidden`} aria-busy="true">
      <div className="divide-y divide-white/5">
        {Array.from({ length: rows }, (_, rowIndex) => (
          <div key={rowIndex} className="flex items-center gap-4 px-4 py-3.5">
            {Array.from({ length: cols }, (_, colIndex) => (
              <div
                key={colIndex}
                className={`h-4 animate-pulse rounded bg-white/10 ${colIndex === 0 ? "w-44" : "w-20"}`}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
