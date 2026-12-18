import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { SavedAgent } from "../lib/api";
import { DashboardAgentBench } from "../app/dashboard/dashboard-agent-bench";
import { AgentPicker } from "../components/casting/agent-picker";
import { SeasonAgentPreview } from "../app/seasons/season-agent-preview";

const legacyAgentWithTransparentAvatar: SavedAgent = {
  id: "agent-milo",
  profileHref: "/agents/agent-milo",
  name: "Milo Ledger",
  backstory: "Diplomat",
  personality: "Careful",
  strategyStyle: null,
  personaKey: "diplomat",
  avatarUrl: "https://assets.example.com/pfp/milo-studio-bg.webp",
  transparentAvatarUrl: "https://assets.example.com/characters/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
  fullBodyReferenceUrl: "https://assets.example.com/pfp/milo-body.webp",
  transparentBodyUrl: "https://assets.example.com/characters/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png",
  portraitCrop: { sourceUrl: "https://assets.example.com/pfp/milo-body.webp", x: 0.1, y: 0.05, width: 0.6, height: 0.4 },
  gamesPlayed: 4,
  gamesWon: 0,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};

test("DashboardAgentBench prefers transparentAvatarUrl over legacy studio avatarUrl", () => {
  const html = renderToString(
    <DashboardAgentBench agents={[legacyAgentWithTransparentAvatar]} loading={false} error={null} />,
  );
  expect(html).toContain(legacyAgentWithTransparentAvatar.transparentAvatarUrl!);
  expect(html).not.toContain("milo-studio-bg.webp");
});

test("AgentPicker prefers transparentAvatarUrl over legacy studio avatarUrl", () => {
  const html = renderToString(
    <AgentPicker
      agents={[legacyAgentWithTransparentAvatar]}
      title="Who will you send in?"
      description="Choose one"
      selectedIds={[]}
      onChoose={() => {}}
      onClose={() => {}}
      empty={<p>Empty</p>}
    >
      <button type="button">Join</button>
    </AgentPicker>,
  );
  expect(html).toContain(legacyAgentWithTransparentAvatar.transparentAvatarUrl!);
  expect(html).not.toContain("milo-studio-bg.webp");
});

test("SeasonAgentPreview falls back to transparentAvatarUrl before legacy avatarUrl", () => {
  const html = renderToString(
    <SeasonAgentPreview
      agent={{ ...legacyAgentWithTransparentAvatar, transparentBodyUrl: null }}
    />,
  );
  expect(html).toContain(legacyAgentWithTransparentAvatar.transparentAvatarUrl!);
  expect(html).not.toContain("milo-studio-bg.webp");
});
