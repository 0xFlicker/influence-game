import type { Metadata } from "next";
import { headers } from "next/headers";
import { Nav } from "@/components/nav";
import { getPublicRuntimeConfig } from "@/lib/server-runtime-config";
import { resolveServerApiUrl } from "@/lib/server-api";
import { CliSessionClient } from "@/app/auth/cli/cli-session-client";
import { authorizeCliSessionTarget, cliRequestWebOrigin, type CliSessionQuery } from "@/app/auth/cli/target";

export const metadata: Metadata = { title: "Authorize local CLI — The House", referrer: "no-referrer", robots: { index: false, follow: false } };

export default async function CliSessionPage({ searchParams }: { searchParams: Promise<CliSessionQuery> }) {
  let request;
  try {
    request = authorizeCliSessionTarget(await searchParams, {
      webOrigin: cliRequestWebOrigin(await headers(), process.env.WEB_BASE_URL),
      publicApiUrl: getPublicRuntimeConfig().API_URL,
      backendAuthUrl: resolveServerApiUrl("/api/auth/me"),
    });
  } catch (error) {
    return (
      <div className="influence-page flex min-h-screen flex-col">
        <Nav />
        <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-6 py-14">
          <section className="rounded-3xl border border-amber-200/20 bg-[#14111b]/95 p-8 shadow-2xl">
            <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-amber-200/80">
              The House · Local CLI
            </p>
            <h1 className="mt-3 font-serif text-3xl font-normal tracking-tight text-amber-50">
              CLI sign-in unavailable
            </h1>
            <div className="mt-5 rounded-xl border border-red-400/30 bg-red-950/30 p-4">
              <p role="alert" className="text-sm leading-relaxed text-red-100">
                {error instanceof Error ? error.message : "This CLI sign-in request could not be verified. Restart the CLI."}
              </p>
            </div>
          </section>
        </main>
      </div>
    );
  }
  return <div className="influence-page flex min-h-screen flex-col"><Nav /><CliSessionClient request={request} /></div>;
}
