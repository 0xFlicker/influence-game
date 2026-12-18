"use client";

import Link from "next/link";
import { useRuntimeConfig } from "@/lib/runtime-config";
import { seasonOneHref } from "./season-one-entry";

export function SeasonOneNavLink({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const { SEASON_ONE_SLUG: configuredSlug } = useRuntimeConfig();
  return (
    <Link href={seasonOneHref(configuredSlug)} className={className}>
      {children}
    </Link>
  );
}
