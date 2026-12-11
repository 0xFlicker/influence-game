import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import matter from "gray-matter";
import { UpdateMarkdown } from "../components/updates/update-markdown";
import { getAllPosts, getPostBySlug } from "../lib/updates";

const webRoot = join(import.meta.dir, "../..");
const postPath = join(
  webRoot,
  "content/updates/2026-07-01-inside-the-house-agentic-architecture.md",
);
const diagramNames = [
  "system-map",
  "agent-decision-loop",
  "influence-evaluation",
  "truth-and-evidence",
  "interface-mesh",
  "authority-lanes",
  "change-contract",
] as const;

describe("genesis architecture update", () => {
  it("publishes the long-form architecture baseline with paired explanations", () => {
    expect(existsSync(postPath)).toBe(true);

    const { data, content } = matter(readFileSync(postPath, "utf8"));
    expect(data.title).toContain("Inside The House");
    expect(data.date).toEqual(new Date("2026-07-01T00:00:00.000Z"));
    expect(data.tags).toEqual(
      expect.arrayContaining(["agents", "architecture", "mcp"]),
    );

    expect(content.match(/> \*\*In plain terms:\*\*/g)).toHaveLength(
      diagramNames.length,
    );
    expect(content.match(/### Technical view/g)).toHaveLength(
      diagramNames.length,
    );
  });

  it("keeps accessible Mermaid sources beside every rendered diagram", () => {
    const content = readFileSync(postPath, "utf8");

    for (const diagramName of diagramNames) {
      const sourcePath = join(
        webRoot,
        `content/updates/diagrams/inside-the-house/${diagramName}.mmd`,
      );
      const publicPath = join(
        webRoot,
        `public/updates/inside-the-house/${diagramName}.svg`,
      );

      expect(content).toContain(
        `/updates/inside-the-house/${diagramName}.svg`,
      );
      expect(existsSync(sourcePath)).toBe(true);
      expect(existsSync(publicPath)).toBe(true);

      const source = readFileSync(sourcePath, "utf8");
      expect(source).toContain("accTitle:");
      expect(source).toContain("accDescr:");

      const svg = readFileSync(publicPath, "utf8");
      expect(svg).toContain("<svg");
      expect(svg).toContain("<title");
      expect(svg).toContain("<desc");
    }
  });

  it("publishes the Gemini TTS voices, serverless AWS, V2 cognition, and Gemini + Nano Banana updates with verified hero art and lightbox diagrams", () => {
    const allSlugs = getAllPosts().map((p) => p.slug);
    expect(allSlugs[0]).toBe("2026-12-10-gemini-voices-and-audio-pipeline");
    expect(allSlugs[1]).toBe("2026-12-06-scale-to-zero-serverless-architecture");
    expect(allSlugs[2]).toBe("2026-12-04-agent-memory-and-reasoning-engine");
    expect(allSlugs[3]).toBe("2026-12-03-gemini-models-and-nano-banana");

    const geminiTtsPost = getPostBySlug("2026-12-10-gemini-voices-and-audio-pipeline");
    expect(geminiTtsPost).not.toBeNull();
    expect(geminiTtsPost!.date).toBe("2026-12-10");
    expect(existsSync(join(webRoot, "public/updates/gemini-tts-voices/hero.webp"))).toBe(true);
    expect(geminiTtsPost!.body.match(/> \*\*In plain terms:\*\*/g)).toHaveLength(1);
    expect(geminiTtsPost!.body.match(/### Technical view/g)).toHaveLength(1);

    const serverlessPost = getPostBySlug("2026-12-06-scale-to-zero-serverless-architecture");
    expect(serverlessPost).not.toBeNull();
    expect(serverlessPost!.date).toBe("2026-12-06");
    expect(existsSync(join(webRoot, "public/updates/serverless-architecture/hero.webp"))).toBe(true);
    expect(serverlessPost!.body.match(/> \*\*In plain terms:\*\*/g)).toHaveLength(5);
    expect(serverlessPost!.body.match(/### Technical view/g)).toHaveLength(5);

    const geminiPost = getPostBySlug("2026-12-03-gemini-models-and-nano-banana");
    expect(geminiPost).not.toBeNull();
    expect(geminiPost!.date).toBe("2026-12-03");
    expect(existsSync(join(webRoot, "public/updates/gemini-nano-banana/hero.webp"))).toBe(true);

    const v2Post = getPostBySlug("2026-12-04-agent-memory-and-reasoning-engine");
    expect(v2Post).not.toBeNull();
    expect(v2Post!.date).toBe("2026-12-04");
    expect(existsSync(join(webRoot, "public/updates/v2-cognition/hero.webp"))).toBe(true);
    expect(v2Post!.body.match(/> \*\*In plain terms:\*\*/g)).toHaveLength(5);
    expect(v2Post!.body.match(/### Technical view/g)).toHaveLength(5);

    const newDiagrams = [
      ["gemini-tts-voices", "dual-provider-audio-pipeline", geminiTtsPost!.body],
      ["serverless-architecture", "serverless-topology", serverlessPost!.body],
      ["serverless-architecture", "read-projections-and-wake", serverlessPost!.body],
      ["serverless-architecture", "durable-game-dispatch", serverlessPost!.body],
      ["serverless-architecture", "serverless-websockets", serverlessPost!.body],
      ["serverless-architecture", "event-driven-media-and-discord", serverlessPost!.body],
      ["gemini-nano-banana", "visual-provider-pipeline", geminiPost!.body],
      ["v2-cognition", "prompt-cache-blocks", v2Post!.body],
      ["v2-cognition", "belief-ledger-loop", v2Post!.body],
      ["v2-cognition", "hybrid-memory-fence", v2Post!.body],
      ["v2-cognition", "intra-turn-tool-loop", v2Post!.body],
      ["v2-cognition", "durable-restart-continuity", v2Post!.body],
    ] as const;

    for (const [folder, name, body] of newDiagrams) {
      const mmdPath = join(webRoot, `content/updates/diagrams/${folder}/${name}.mmd`);
      const svgPath = join(webRoot, `public/updates/${folder}/${name}.svg`);
      expect(body).toContain(`/updates/${folder}/${name}.svg`);
      expect(existsSync(mmdPath)).toBe(true);
      expect(existsSync(svgPath)).toBe(true);

      const mmd = readFileSync(mmdPath, "utf8");
      expect(mmd).toContain("accTitle:");
      expect(mmd).toContain("accDescr:");

      const svg = readFileSync(svgPath, "utf8");
      expect(svg).toContain("<svg");
      expect(svg).toContain("<title");
      expect(svg).toContain("<desc");
      expect(svg).not.toContain("mono:");
    }

    const geminiTtsHtml = renderToStaticMarkup(createElement(UpdateMarkdown, { body: geminiTtsPost!.body }));
    expect(geminiTtsHtml).toContain('src="/updates/gemini-tts-voices/hero.webp"');
    expect(geminiTtsHtml.match(/<dialog/g)).toHaveLength(1);

    const serverlessHtml = renderToStaticMarkup(createElement(UpdateMarkdown, { body: serverlessPost!.body }));
    expect(serverlessHtml).toContain('src="/updates/serverless-architecture/hero.webp"');
    expect(serverlessHtml.match(/<dialog/g)).toHaveLength(5);

    const geminiHtml = renderToStaticMarkup(createElement(UpdateMarkdown, { body: geminiPost!.body }));
    expect(geminiHtml).toContain('src="/updates/gemini-nano-banana/hero.webp"');
    expect(geminiHtml.match(/<dialog/g)).toHaveLength(1);

    const v2Html = renderToStaticMarkup(createElement(UpdateMarkdown, { body: v2Post!.body }));
    expect(v2Html).toContain('src="/updates/v2-cognition/hero.webp"');
    expect(v2Html.match(/<dialog/g)).toHaveLength(5);
  });
});
