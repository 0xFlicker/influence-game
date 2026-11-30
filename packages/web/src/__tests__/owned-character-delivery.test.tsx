import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentList } from "../app/dashboard/agents/agent-list";
import { OwnedCharacterImage } from "../components/owned-character-image";
import type { SavedAgent } from "../lib/api";
import { PublicMediaDeliveryProvider } from "../lib/public-media-delivery-context";

const old = "https://influence-assets-prd.us-iad-10.linodeobjects.com";
const delivery = { version: 1 as const, publicBaseUrl: "https://assets.thehouse.game", legacyBases: [old] };

test("agent gallery renders the AWS copy without changing its stored artwork identity", () => {
  const agent: SavedAgent = { id:"agent", name:"Agent", personality:"Patient", backstory:null, strategyStyle:null, personaKey:"strategic", avatarUrl:null, fullBodyReferenceUrl:`${old}/characters/original.png`, transparentBodyUrl:`${old}/characters/body.png`, gamesPlayed:0, gamesWon:0, createdAt:"2026-01-01", updatedAt:"2026-01-01" };
  const html = renderToStaticMarkup(<PublicMediaDeliveryProvider delivery={delivery}><AgentList agents={[agent]} onEdit={() => {}} onDelete={() => {}} /></PublicMediaDeliveryProvider>);
  expect(html).toContain("https://assets.thehouse.game/characters/body.png");
  expect(html).not.toContain(old);
  expect(agent.transparentBodyUrl).toBe(`${old}/characters/body.png`);
  for (const candidate of [
    {...agent, transparentBodyUrl:null},
    {...agent, transparentBodyUrl:null, fullBodyReferenceUrl:null, avatarUrl:`${old}/pfp/head.png`},
    {...agent, submittedArtwork:{imageUrl:`${old}/characters/submitted.png`,hasFullBody:true}},
  ]) {
    const candidateHtml = renderToStaticMarkup(<PublicMediaDeliveryProvider delivery={delivery}><AgentList agents={[candidate]} onEdit={() => {}} onDelete={() => {}} /></PublicMediaDeliveryProvider>);
    expect(candidateHtml).toContain("https://assets.thehouse.game/");
    expect(candidateHtml).not.toContain(old);
  }
});

test("owner images keep private drafts authenticated and external URLs unchanged", () => {
  const renderImage = (src: string) => renderToStaticMarkup(<PublicMediaDeliveryProvider delivery={delivery}><OwnedCharacterImage src={src} alt="Artwork" /></PublicMediaDeliveryProvider>);
  expect(renderImage("/api/agent-profiles/images/draft")).toContain("Loading image");
  expect(renderImage("https://example.com/art.png")).toContain("https://example.com/art.png");
  expect(renderImage(`${old}/characters/body.png`)).toContain("https://assets.thehouse.game/characters/body.png");
});
