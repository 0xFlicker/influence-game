export const ADMIN_TABS = [
  { id: "inference", label: "Inference" },
  { id: "billing", label: "Billing" },
  { id: "seasons", label: "Seasons" },
  { id: "championships", label: "Championships", permission: "manage_championships" },
  { id: "games", label: "Games" },
  { id: "production", label: "Production" },
  { id: "models", label: "Models" },
  { id: "providers", label: "Providers" },
  { id: "reviews", label: "Learning reviews" },
  { id: "free-queue", label: "Free Queue" },
  { id: "agents", label: "Agents" },
  { id: "users", label: "Users" },
  { id: "signups", label: "Signups" },
  { id: "share-attribution", label: "Share attribution" },
  { id: "invites", label: "Invites", permission: "manage_invites" },
] as const;

export type AdminTab = (typeof ADMIN_TABS)[number]["id"];

export function isAdminTab(value: string): value is AdminTab {
  return ADMIN_TABS.some((tab) => tab.id === value);
}

export function adminTabHref(tab: AdminTab): string {
  return `/admin/${tab}`;
}

export function adminTabLabel(tab: AdminTab): string {
  return ADMIN_TABS.find((candidate) => candidate.id === tab)?.label ?? tab;
}


export type AdminAccess = { permissions: readonly string[]; roles: readonly string[]; puzzlerAllowed?: boolean };
export type AdminArea = "Games" | "Production" | "Operations" | "People";
export type AdminEntry = { label: string; href: string; area: AdminArea; access: "championship" | "admin" | "werewolf" | "competitions" | "puzzler_studio" | "producer" | "production" | "roles" | "view_admin" | "operator" | "invites" | "users" };
export const ADMIN_ENTRIES: readonly AdminEntry[] = [
  { label: "Influence", href: "/admin/games", area: "Games", access: "admin" },
  { label: "Werewolf", href: "/admin/werewolf", area: "Games", access: "werewolf" },
  { label: "Puzzler", href: "/admin/puzzler", area: "Games", access: "competitions" },
  { label: "Championships", href: "/admin/championships", area: "Games", access: "championship" },
  { label: "Seasons", href: "/admin/seasons", area: "Games", access: "view_admin" },
  { label: "Production", href: "/admin/production", area: "Production", access: "production" },
  { label: "Render jobs", href: "/admin/production/renders", area: "Production", access: "producer" },
  { label: "Inference", href: "/admin/inference", area: "Operations", access: "operator" },
  { label: "Billing", href: "/admin/billing", area: "Operations", access: "operator" },
  { label: "Models", href: "/admin/models", area: "Operations", access: "operator" },
  { label: "Providers", href: "/admin/providers", area: "Operations", access: "operator" },
  { label: "Free queue", href: "/admin/free-queue", area: "Operations", access: "admin" },
  { label: "Agents", href: "/admin/agents", area: "People", access: "admin" },
  { label: "Learning reviews", href: "/admin/reviews", area: "People", access: "admin" },
  { label: "Users", href: "/admin/users", area: "People", access: "users" },
  { label: "Signups", href: "/admin/signups", area: "People", access: "operator" },
  { label: "Share attribution", href: "/admin/share-attribution", area: "People", access: "view_admin" },
  { label: "Invites", href: "/admin/invites", area: "People", access: "invites" },
];
export function permitsAdminEntry(entry: Pick<AdminEntry, "access">, user: AdminAccess): boolean {
  const permission = (name: string) => user.permissions.includes(name);
  const producer = user.roles.includes("producer");
  const competitions = user.puzzlerAllowed === true && permission("manage_competitions");
  switch (entry.access) {
    case "championship": return permission("manage_championships");
    case "puzzler_studio": return producer && competitions;
    case "competitions": return competitions;
    case "users": return permission("manage_roles") || user.roles.some(role => role === "admin" || role === "sysop");
    case "invites": return permission("manage_invites");
    case "operator": return user.roles.some(role => role === "admin" || role === "sysop");
    case "producer": return producer;
    case "production": return producer || permission("view_admin") || permission("manage_roles");
    case "werewolf": return permission("view_admin") || producer;
    case "roles": return permission("manage_roles");
    case "view_admin": return permission("view_admin");
    default: return permission("view_admin") || permission("manage_roles");
  }
}
export function adminRoute(path: string): AdminEntry | undefined {
  const [root, section, recording, ...rest] = path.split("/").filter(Boolean);
  if (root === "admin" && section === "puzzler" && recording && !rest.length) {
    return { label: "Puzzler Studio", href: path, area: "Production", access: "puzzler_studio" };
  }
  return ADMIN_ENTRIES.filter(entry => path === entry.href || path.startsWith(`${entry.href}/`)).sort((a,b)=>b.href.length-a.href.length)[0];
}
export function adminLanding(user: AdminAccess): string | null {
  return ADMIN_ENTRIES.find(entry => permitsAdminEntry(entry, user))?.href ?? null;
}
