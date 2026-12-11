import { cache } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Nav } from "@/components/nav";
import { ChampionshipEventView } from "@/app/events/championship-view";
import type { ChampionshipView } from "@/lib/championship";
import { serverApiFetch, ServerApiError } from "@/lib/server-api";
import { buildSitePageMetadata } from "@/lib/site-metadata";

const loadChampionship = cache(async (slug: string): Promise<ChampionshipView | null> => {
  try {
    return await serverApiFetch<ChampionshipView>(`/api/championships/${encodeURIComponent(slug)}`, {
      cache: "no-store",
      credentials: "omit",
    });
  } catch (error) {
    if (error instanceof ServerApiError && error.status === 404) return null;
    throw error;
  }
});

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  try {
    const event = await loadChampionship(slug);
    if (!event) {
      return { title: "Championship — The House", robots: { index: false, follow: false } };
    }
    const seasonLabel = event.season?.name?.trim();
    const description = seasonLabel
      ? `Follow the ${event.name} (${seasonLabel}) championship schedule, contenders, and match links at The House.`
      : `Follow the ${event.name} championship schedule, contenders, and match links at The House.`;
    return buildSitePageMetadata({
      title: `${event.name} — The House`,
      description,
      path: `/events/${encodeURIComponent(event.slug)}`,
    });
  } catch {
    return buildSitePageMetadata({
      title: "Championship — The House",
      description: "Follow championship contenders, schedules, and match links at The House.",
      path: `/events/${encodeURIComponent(slug)}`,
    });
  }
}

export default async function ChampionshipPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const event = await loadChampionship(slug);
  if (!event) notFound();
  return <div className="min-h-screen"><Nav /><main className="mx-auto max-w-[1600px] px-4 py-8 sm:px-8 lg:px-12"><ChampionshipEventView event={event} /></main></div>;
}
