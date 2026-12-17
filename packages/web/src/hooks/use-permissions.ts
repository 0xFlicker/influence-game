"use client";

import { useCallback, useMemo } from "react";
import { useAuth } from "@/hooks/use-auth";
import type { AuthMe } from "@/lib/api";

interface PermissionsState {
  loading: boolean;
  user: AuthMe | null;
  authError: boolean;
  roles: string[];
  permissions: string[];
  isAdmin: boolean;
  hasPermission: (permission: string) => boolean;
  hasAnyPermission: (...perms: string[]) => boolean;
}

export function usePermissions(): PermissionsState {
  const {
    ready,
    authenticated,
    account,
    tokenClaims = null,
    hydrationError,
  } = useAuth();
  const user = authenticated ? account : null;
  const claims = authenticated && !user ? tokenClaims : null;
  const loading = !ready || (authenticated && !user && !claims && !hydrationError);
  const roles = useMemo(
    () => user?.roles ?? claims?.roles ?? [],
    [user, claims],
  );
  const permissions = useMemo(
    () => user?.permissions ?? claims?.permissions ?? [],
    [user, claims],
  );
  const isAdmin = user
    ? user.isAdmin
    : (
      roles.includes("sysop")
      || roles.includes("admin")
      || permissions.includes("view_admin")
    );
  const permissionSet = useMemo(() => new Set(permissions), [permissions]);

  const hasPermission = useCallback(
    (permission: string) => permissionSet.has(permission),
    [permissionSet],
  );
  const hasAnyPermission = useCallback(
    (...perms: string[]) => perms.some((permission) => permissionSet.has(permission)),
    [permissionSet],
  );

  return {
    loading,
    user,
    authError: hydrationError,
    roles,
    permissions,
    isAdmin,
    hasPermission,
    hasAnyPermission,
  };
}
