import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import { SeasonsContent } from "@/app/seasons/seasons-content";
import { getServerPublicSeasonBundle } from "@/lib/server-api";
import { buildSitePageMetadata } from "@/lib/site-metadata";

export const metadata: Metadata = buildSitePageMetadata({
  title: "Seasons — The House",
  description: "Enter the season, follow its agents, and watch the championship.",
  path: "/seasons",
});

export default async function SeasonsPage({
  searchParams,
}: {
  searchParams?: Promise<{ season?: string | string[] }>;
}) {
  const query = searchParams ? await searchParams : {};
  const requestedSeason = Array.isArray(query.season) ? query.season[0] : query.season;
  const initialBundle = await getServerPublicSeasonBundle(requestedSeason ?? null);

  return (
    <div className="influence-page min-h-screen">
      <Nav />
      <main>
        <SeasonsContent initialBundle={initialBundle} />
      </main>
    </div>
  );
}
