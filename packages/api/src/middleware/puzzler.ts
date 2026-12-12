import { createMiddleware } from "hono/factory";
import type { DrizzleDB } from "../db";
import { canAccessPuzzler, hasPuzzlerAccess } from "../services/puzzler/access";
import { requireAuth, type AuthEnv } from "./auth";

/** requireAuth loads current grants. Check again before delivering a potentially long read. */
export function requirePuzzlerOperator(db: DrizzleDB) {
  return [
    createMiddleware<AuthEnv>(async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    }),
    requireAuth(db),
    createMiddleware<AuthEnv>(async (c, next) => {
      const forbidden = () => c.json({ error: "Competition operator access required" }, 403);
      if (!hasPuzzlerAccess(c.get("userPermissions"))) return forbidden();
      await next();
      if (c.res.ok && !await canAccessPuzzler(db, c.get("user").id)) {
        c.res = forbidden();
        c.res.headers.delete("Content-Disposition");
      }
    }),
  ] as const;
}
