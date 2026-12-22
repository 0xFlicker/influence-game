"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Nav } from "@/components/nav";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import { HouseAccessDenied, HouseAccessLanding } from "@/components/auth/house-access-landing";
import { useAuth, AUTH_GENERATION_KEY } from "@/hooks/use-auth";
import { usePermissions } from "@/hooks/use-permissions";
import { usePuzzlerAccess } from "@/hooks/use-puzzler-access";
import { observeAuthSession } from "@/lib/auth-switch-coordination";
import { ADMIN_ENTRIES, adminRoute, permitsAdminEntry, type AdminArea } from "./admin-sections";
import { AdminSessionProvider, useAdminSession } from "./admin-session";

const areas: AdminArea[] = ["Games", "Production", "Operations", "People"];
export function AdminShell({ children }: { children: React.ReactNode }) {
  const auth = useAuth(), path = usePathname(), puzzler = usePuzzlerAccess();
  const access = { ...usePermissions(), puzzlerAllowed: puzzler.allowed };
  const links = ADMIN_ENTRIES.filter(entry => permitsAdminEntry(entry, access));
  const route = adminRoute(path), area = route?.area ?? "Games";
  const productionWorkspace = /^\/admin\/production\/games\/[^/]+\/?$/.test(path);
  const generation = typeof window === "undefined" ? "initial" : window.localStorage.getItem(AUTH_GENERATION_KEY) ?? "initial";
  const scope = `${auth.account?.id ?? "guest"}:${generation}`;
  const checkingPuzzler = puzzler.pending && (route?.access === "competitions" || route?.access === "puzzler_studio");
  const ready = auth.ready && !access.loading && !checkingPuzzler;
  useEffect(() => {
    observeAuthSession(auth.authenticated, auth.account?.id ?? null);
  }, [auth.account?.id, auth.authenticated]);
  return <div className="min-h-screen bg-[#08090b] text-white" data-admin-shell data-production-shell={productionWorkspace || undefined}>
    {!productionWorkspace && <><Nav />
    {ready && auth.authenticated && links.length > 0 && <div className="border-b border-white/10 bg-black/20">
      <nav aria-label="Administration" className="mx-auto flex max-w-[90rem] gap-2 px-4 sm:px-6 lg:px-8">
        {areas.map(name => { const first = links.find(entry => entry.area === name); return first && <Link key={name} href={first.href} aria-current={area === name ? "true" : undefined} className={`min-h-12 border-b-2 px-3 py-3 text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400 ${area === name ? "border-indigo-400 text-white" : "border-transparent text-white/50 hover:text-white"}`}>{name}</Link>; })}
      </nav>
    </div>}</>}
    <main className="mx-auto w-full max-w-[90rem] px-4 py-6 sm:px-6 lg:px-8" data-admin-content>
      {!ready ? <div className="mx-auto max-w-2xl py-8"><HouseColdStartState compact eyebrow="The House · Administration" title="Connecting to administration…" detail="Checking your operator session and permissions." wakingDetail="The House rests between visits. Waking administration — usually ready in about 15 seconds." /></div> : !auth.authenticated ? <HouseAccessLanding preset="admin" /> : <AdminSessionProvider key={scope} scope={scope}>
        <ProductionAccessBoundary />
        {!productionWorkspace && <nav aria-label={`${area} sections`} className="mb-6 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          {links.filter(entry => entry.area === area).map(entry => <Link key={entry.href} href={entry.href} aria-current={route?.href === entry.href ? "page" : undefined} className={route?.href === entry.href ? "py-2 text-white" : "py-2 text-white/45 hover:text-white"}>{entry.label}</Link>)}
        </nav>}
        {route && !permitsAdminEntry(route, access) ? <div role="alert"><HouseAccessDenied eyebrow="The House · Administration" title="Access restricted." message="You do not have access to this administration section." secondaryLinks={[{ href: "/dashboard", label: "Go to dashboard" }, { href: "/", label: "Return to The House" }]} /></div> : children}
      </AdminSessionProvider>}
    </main>
  </div>;
}
function ProductionAccessBoundary() {
  const { roles, hasPermission } = usePermissions(), session = useAdminSession(), client = useQueryClient();
  const allowed = roles.includes("producer");
  const discoveryAllowed = allowed || hasPermission("view_admin") || hasPermission("manage_roles");
  useEffect(() => {
    if (allowed) return;
    const prefix = "/api/admin/production/";
    const privateResource = (url: string) => {
      const path = url.split("?")[0]!;
      const metadata = path === `${prefix}library` || /^\/api\/admin\/production\/games\/[^/]+$/.test(path);
      return url.startsWith("/api/admin/renders") || url.startsWith(prefix) && (!discoveryAllowed || !metadata);
    };
    session.invalidateReadsMatching(privateResource);
    session.clearMatching(key => key.includes(prefix) && ((key.startsWith("draft:") || key.startsWith("operation:") || key.startsWith("ui:")) || privateResource(key.slice(key.indexOf(prefix))))
      || key.includes("/api/admin/renders") && (key.startsWith("draft:") || key.startsWith("operation:") || key.startsWith("ui:")));
    const filter = { predicate: (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === "admin" && query.queryKey[1] === session.scope && privateResource(String(query.queryKey[2])) };
    void client.cancelQueries(filter); client.removeQueries(filter);
  }, [allowed, discoveryAllowed, session, client]);
  return null;
}
