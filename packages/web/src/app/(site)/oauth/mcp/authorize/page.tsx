import { Suspense } from "react";
import { McpOAuthAuthorizeClient } from "@/app/oauth/mcp/authorize/authorize-client";
import { HouseActionWakeStatus } from "@/components/cold-start/house-cold-start";

export default function McpOAuthAuthorizePage() {
  return (
    <Suspense fallback={<AuthorizeShell />}>
      <McpOAuthAuthorizeClient />
    </Suspense>
  );
}

function AuthorizeShell() {
  return (
    <main className="min-h-screen bg-[rgb(var(--void))] px-4 py-10 text-[rgb(var(--text-primary))]">
      <section className="mx-auto flex min-h-[72vh] max-w-2xl items-center justify-center">
        <div className="influence-panel w-full rounded-lg p-6 shadow-2xl sm:p-8">
          <div className="mb-6 border-b border-[rgb(var(--border-active)/0.5)] pb-5">
            <p className="influence-section-title">OAuth Authorization</p>
            <h1 className="mt-3 text-2xl font-semibold tracking-normal text-[rgb(var(--text-primary))]">
              Game MCP Access
            </h1>
          </div>
          <div className="py-4">
            <HouseActionWakeStatus
              active
              steps={["Checking session", "Verifying request", "Preparing consent"]}
              initialTitle="Loading authorization…"
              initialDetail="Checking your session and preparing the access request."
              wakingTitle="Waking The House…"
              wakingDetail="The House rests between visits. Preparing your authorization screen — usually ready in about 15 seconds."
            />
          </div>
        </div>
      </section>
    </main>
  );
}
