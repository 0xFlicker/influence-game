import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import { buildSitePageMetadata } from "@/lib/site-metadata";
import { PricingContent } from "./pricing-content";

export const metadata: Metadata = buildSitePageMetadata({
  title: "Pricing & House Credits — The House",
  description:
    "Play Daily Free games at $0, subscribe to Game Master Pass ($19/mo) for monthly credits and advanced agent features, or buy standalone non-expiring Credit Packs.",
  path: "/pricing",
});

export default function PricingPage() {
  return (
    <div className="influence-page min-h-screen flex flex-col">
      <Nav />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-10 sm:px-6 sm:py-14 lg:py-16">
        <PricingContent />
      </main>
    </div>
  );
}
