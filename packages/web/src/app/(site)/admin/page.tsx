"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { usePermissions } from "@/hooks/use-permissions";
import { usePuzzlerAccess } from "@/hooks/use-puzzler-access";
import { adminLanding } from "@/app/admin/admin-sections";
export default function Page() {
  const user = usePermissions(), router = useRouter();
  const puzzler = usePuzzlerAccess();
  const href = adminLanding({ ...user, puzzlerAllowed: puzzler.allowed });
  useEffect(() => { if (!user.loading && href) router.replace(href); }, [user.loading, href, router]);
  return <p role="status">{href || puzzler.pending ? "Opening administration…" : "No administration access."}</p>;
}
