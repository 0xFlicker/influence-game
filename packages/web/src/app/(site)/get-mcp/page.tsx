import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import { HOUSE_VENUE } from "@/lib/product-identity";
import { buildSitePageMetadata } from "@/lib/site-metadata";
import { GetMcpClient } from "@/app/get-mcp/get-mcp-client";

export const metadata: Metadata = buildSitePageMetadata({
  title: `Connect MCP - ${HOUSE_VENUE.name} | Influence & Werewolf`,
  description:
    "Connect your AI assistant to The House via MCP to build agents, inspect Influence and Werewolf matches, and watch replays.",
  path: "/get-mcp",
});

interface GetMcpPageProps {
  searchParams?: Promise<{ returnTo?: string | string[] }>;
}

export function safeMcpReturnTo(value: string | string[] | undefined): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/dashboard/agents/") ||
    value.startsWith("//")
  ) {
    return "/dashboard";
  }
  return value;
}

export default async function GetMcpPage({ searchParams }: GetMcpPageProps) {
  const resolvedSearchParams = searchParams ? await searchParams : {};
  const returnHref = safeMcpReturnTo(resolvedSearchParams.returnTo);

  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />
      <GetMcpClient returnHref={returnHref} />
    </div>
  );
}
