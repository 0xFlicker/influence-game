import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { PublicAgentProfileView } from "../app/agents/[id]/public-agent-profile";
import { AgentProfileLink, agentProfileHref } from "../components/agent-profile-link";
import { CastCard } from "../components/casting/casting-roster";
import { getServerPublicAgentProfile } from "../lib/server-api";
import type { PublicAgentProfile } from "../lib/api";
import { generateMetadata } from "../app/(site)/agents/[id]/page";

const profile: PublicAgentProfile = {
  name: "Public Agent", avatarUrl: "/avatars/personas/strategic.png", fullBodyImageUrl: null, role: null, profileHref: "/agents/agent-1",
  owner: { publicId: "owner-1", handle: "architect", displayName: "Architect" },
  competition: { gamesPlayed: 4, wins: 1, winRate: .25 },
  werewolfRecord: { wins: 0, losses: 0, draws: 0 },
  awards: [{ id: "award-1", code: "season-0-agent-participant", title: "Season 0 Participant", theme: "season-0", awardedAt: "2026-11-03T00:00:00Z", sourceSeasonId: "s0", sourceEventId: null }], recentResults: [],
};
test("public agent view presents honors, correctly scoped stats and accessible history filters", () => {
  const html = renderToString(<PublicAgentProfileView profile={profile} gameKind="werewolf" />);
  expect(html).toContain("Public Agent");
  expect(html).toContain('href="/profile/architect"');
  expect(html).toContain("Season 0 Participant");
  expect(html).toContain("Rated Influence record");
  expect(html).toContain("25%");
  expect(html).toContain("Recent Werewolf record");
  expect(html).toContain("No public Werewolf results yet.");
  expect(html).toContain('src="/avatars/personas/strategic.png"');
  expect(html).toContain('alt="Portrait of Public Agent"');
  expect(html).toContain('aria-label="Share Public Agent profile"');
  expect(html).toContain('href="/agents/agent-1?game=werewolf"');
  expect(html).toContain('aria-current="page"');
  expect(html).toContain("No completed games in this history yet.");
  expect(html).not.toContain("Sign in to");
});
test("public agent view prioritizes saved full-body artwork and shows faction outcomes alongside Influence", () => {
  const fullBodyImageUrl = "/api/public/agents/agent-1/art?kind=full-body";
  const html = renderToString(<PublicAgentProfileView profile={{
    ...profile,
    fullBodyImageUrl,
    werewolfRecord: { wins: 2, losses: 3, draws: 1 },
  }} gameKind="influence" />);
  expect(html).toContain(`src="${fullBodyImageUrl}"`);
  expect(html).toContain('alt="Full-body portrait of Public Agent"');
  expect(html).not.toContain('src="/avatars/personas/strategic.png"');
  expect(html).toContain("25%");
  expect(html).toContain("Losses");
  expect(html).toContain("Draws");
  expect(html).not.toContain("No public Werewolf results yet.");
});
test("public agent view renders Notes on the cast showcase with headshot, quote, and game link", () => {
  const html = renderToString(<PublicAgentProfileView profile={{
    ...profile,
    publicImpressions: [
      {
        id: "q-1",
        opponentName: "Lyra",
        opponentAvatarUrl: "/portraits/lyra.png",
        opponentProfileHref: null,
        gameSlug: "young-white-crown",
        gameTitle: "Young White Crown",
        gameKind: "werewolf",
        stance: "hindered",
        quote: "Lyra read my bluff on Day 1 and never let the village forget it.",
        createdAt: "2026-12-22T00:00:00.000Z",
      },
    ],
  }} gameKind="all" />);
  expect(html).toContain("Notes on the cast");
  expect(html).toContain("Lyra read my bluff on Day 1 and never let the village forget it.");
  expect(html).toContain('src="/portraits/lyra.png"');
  expect(html).toContain('href="/games/young-white-crown"');
  expect(html).toContain("Werewolf");
});
test("agent name navigation validates canonical targets without wrapping sibling controls", () => {
  const html = renderToString(<div><AgentProfileLink agentId="agent-1">Agent</AgentProfileLink><button>Portrait</button></div>);
  expect(html).toContain('href="/agents/agent-1"');
  expect(html).toContain('</a><button>Portrait</button>');
  expect(agentProfileHref("../private")).toBeNull();
  expect(renderToString(<AgentProfileLink href="https://evil.test">Agent</AgentProfileLink>)).toBe("<span>Agent</span>");
});
test("joining-game cast cards open public agent profiles while keeping seat controls separate", () => {
  const html = renderToString(<CastCard name="Agent" src="/agent.png" index={0} eyebrow="Competitor" detail="In the cast"
    profileHref="/agents/agent-1" onInspect={() => {}} action={<button type="button">Remove</button>} />);
  expect(html).toContain('href="/agents/agent-1"');
  expect(html).toContain("</a><button");
  expect(html).not.toContain('aria-label="Meet Agent"');
  const unlinked = renderToString(<CastCard name="Guest" src="/guest.png" index={1} eyebrow="Competitor" detail="In the cast" onInspect={() => {}} />);
  expect(unlinked).toContain('aria-label="Meet Guest"');
});
test("server public agent fetch sends no authentication and disables caching", async () => {
  const original = globalThis.fetch;
  let requested = "", options: RequestInit | undefined;
  globalThis.fetch = (async (url, init) => { requested = String(url); options = init; return Response.json({ schemaVersion: 1, status: "found", profile }); }) as typeof fetch;
  try {
    expect((await getServerPublicAgentProfile("agent-1", "werewolf")).status).toBe("found");
    expect(requested).toEndWith("/api/public/agents/agent-1?game=werewolf");
    expect(options?.cache).toBe("no-store");
    const headers = new Headers(options?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.has("Cookie")).toBe(false);
  } finally { globalThis.fetch = original; }
});
test("agent social metadata identifies the agent and its public image on both platforms", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => Response.json({ schemaVersion: 1, status: "found", profile }), { preconnect: original.preconnect });
  try {
    const metadata = await generateMetadata({ params: Promise.resolve({ id: "agent-1" }) });
    expect(metadata.openGraph?.title).toBe("Public Agent — The House");
    expect(JSON.stringify(metadata.openGraph?.images)).toContain("/agents/agent-1/card-image");
    expect(JSON.stringify(metadata.twitter)).toContain("/agents/agent-1/card-image");
    expect(JSON.stringify(metadata.twitter)).toContain("summary_large_image");
    const miniapp = JSON.parse(String(metadata.other?.["fc:miniapp"]));
    expect(miniapp.imageUrl).toContain("/agents/agent-1/card-image?format=farcaster");
    expect(miniapp.button.action.url).toContain("/agents/agent-1?app=mini");
    const filtered = await generateMetadata({ params: Promise.resolve({ id: "agent-1" }), searchParams: Promise.resolve({ game: "werewolf" }) });
    expect(JSON.parse(String(filtered.other?.["fc:miniapp"])).button.action.url).toContain("/agents/agent-1?game=werewolf&app=mini");
  } finally { globalThis.fetch = original; }
});
