"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useRuntimeConfig } from "@/lib/runtime-config";
import {
  buildMcpSetupClients,
  getMcpResourceUrl,
  type McpSetupClient,
} from "@/lib/mcp-setup";
import { HOUSE_VENUE } from "@/lib/product-identity";
import { CopyCommandButton } from "./copy-command-button";

interface GetMcpSetupContentProps {
  mcpUrl: string;
  clients?: McpSetupClient[];
  returnHref?: string;
}

export function GetMcpSetupContent({
  mcpUrl,
  clients = buildMcpSetupClients(mcpUrl),
  returnHref = "/dashboard",
}: GetMcpSetupContentProps) {
  useEffect(() => {
    function openLinkedClient() {
      const id = window.location.hash.slice(1);
      if (!clients.some((client) => id === `setup-${client.id}`)) return;
      const section = document.getElementById(id);
      if (section instanceof HTMLDetailsElement) section.open = true;
    }
    openLinkedClient();
    window.addEventListener("hashchange", openLinkedClient);
    return () => window.removeEventListener("hashchange", openLinkedClient);
  }, [clients]);
  return (
    <main className="relative flex-1 overflow-x-hidden bg-[rgb(var(--void))] px-4 py-8 text-[rgb(var(--text-primary))] sm:px-6 sm:py-10 lg:px-8">
      <div className="influence-phase-atmosphere" />
      <div className="influence-phase-vignette" />
      <section className="relative z-10 mx-auto w-full max-w-6xl min-w-0">
        <div className="min-w-0">
          <p className="influence-section-title">Games MCP</p>
          <h1 className="mt-4 max-w-3xl text-3xl font-semibold tracking-tight text-text-primary sm:text-4xl lg:text-5xl">
            Connect {HOUSE_VENUE.name} to your AI.
          </h1>
          <p className="influence-copy mt-5 max-w-2xl text-base leading-7 sm:text-lg sm:leading-8">
            Connect once to explore Influence and Werewolf with your AI. Approve
            access in the browser, then ask about games, agents, rules,
            conversations, and results.
          </p>

          <div className="mt-7 max-w-3xl space-y-3 text-sm leading-6 sm:text-base sm:leading-7">
            {clients.map((client) => client.installUrl && (
              <a
                key={client.id}
                href={client.installUrl}
                target="_blank"
                rel="noreferrer"
                className="influence-button-primary inline-flex items-center rounded-lg px-4 py-3 font-semibold"
              >
                Install in {client.name}
              </a>
            ))}
            <p className="influence-copy">
              The MCP endpoint is{" "}
              <span className="inline-flex max-w-full flex-wrap items-center gap-2 align-middle">
                <code className="max-w-full overflow-x-auto rounded border border-border-active/45 bg-black/30 px-1.5 py-0.5 font-mono text-sm text-text-primary">
                  {mcpUrl}
                </code>
                <CopyCommandButton
                  command={mcpUrl}
                  title="Copy MCP endpoint"
                  className="rounded border border-border-active/45 bg-surface-raised/50 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-text-secondary transition-colors hover:border-border-active hover:text-text-primary"
                />
              </span>
            </p>
          </div>

          <nav aria-label="Choose your AI" className="mt-8 flex flex-wrap gap-2">
            {clients.map((client) => (
              <a key={client.id} href={`#setup-${client.id}`} onClick={() => {
                const section = document.getElementById(`setup-${client.id}`);
                if (section instanceof HTMLDetailsElement) section.open = true;
              }} className="influence-link rounded border border-border-active/45 px-3 py-2 text-sm">
                {client.name}
              </a>
            ))}
          </nav>

          <div className="mt-6 grid min-w-0 gap-4">
            {clients.map((client) => (
              <details key={client.id} id={`setup-${client.id}`} className="influence-panel min-w-0 overflow-hidden rounded-xl p-4 sm:p-6" open={clients.length === 1 || undefined}>
                <summary className="cursor-pointer text-lg font-semibold text-text-primary">
                  {client.name}{client.installUrl && " manual setup"}
                </summary>
                <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    {client.docsUrl ? <a href={client.docsUrl} target="_blank" rel="noreferrer" className="influence-link text-sm">Official setup guide ↗</a> : null}
                  </div>
                  <span className="influence-chip w-fit px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.18em]">
                    HTTP MCP
                  </span>
                </div>

                <div className="mt-5 min-w-0 space-y-3">
                  {client.commands.map((command) => (
                    <div
                      key={command}
                      className="grid min-w-0 gap-3 rounded-lg border border-border-active/50 bg-black/35 p-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center"
                    >
                      <code className="block max-w-full min-w-0 overflow-x-auto whitespace-pre rounded-md font-mono text-xs leading-6 text-text-primary sm:text-sm">
                        {command}
                      </code>
                      <CopyCommandButton command={command} />
                    </div>
                  ))}
                  {client.steps && client.steps.length > 0 ? (
                    <ol className="list-decimal space-y-2 pl-5 text-sm leading-6 text-text-secondary sm:text-base sm:leading-7">
                      {client.steps.map((step) => (
                        <li key={step} className="min-w-0 pl-1">
                          <span className="text-text-primary">{step}</span>
                        </li>
                      ))}
                    </ol>
                  ) : null}
                  {client.prompt ? (
                    <div className="min-w-0 rounded-lg border border-border-active/50 bg-black/35 p-3">
                      <div className="mb-3 flex items-center justify-between gap-3">
                        <span className="text-xs text-text-secondary">{client.promptLabel ?? "Paste into your AI chat"}</span>
                        <CopyCommandButton command={client.prompt} title="Copy connection prompt" />
                      </div>
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-text-primary"><code>{client.prompt}</code></pre>
                    </div>
                  ) : null}
                </div>

                <p className="influence-copy-muted mt-4 text-xs leading-5">
                  {client.authHint}
                </p>
              </details>
            ))}
          </div>

          <Link href={returnHref} className="influence-link mt-6 inline-block text-sm">
            {returnHref === "/dashboard" ? "Back to dashboard" : "Back to agent review"}
          </Link>
        </div>
      </section>
    </main>
  );
}

export function GetMcpClient({ returnHref = "/dashboard" }: { returnHref?: string }) {
  const runtimeConfig = useRuntimeConfig();
  const browserOrigin =
    typeof window === "undefined" ? undefined : window.location.origin;
  const mcpUrl = getMcpResourceUrl(
    runtimeConfig.MCP_OAUTH_RESOURCE_URI,
    browserOrigin,
  );
  return (
    <GetMcpSetupContent
      mcpUrl={mcpUrl}
      returnHref={returnHref}
    />
  );
}
