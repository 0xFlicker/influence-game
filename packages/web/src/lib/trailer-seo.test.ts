import { describe, expect, test } from "bun:test";
import {
  buildTrailerVideoObject,
  escapeXmlText,
  formatDurationLabel,
  formatSitemapVideoDuration,
  formatVideoObjectDuration,
  resolveTrailerSeoCopy,
  serializeJsonLd,
} from "./trailer-seo";

describe("trailer-seo helpers", () => {
  test("replaces generic Influence placeholder preview copy with unique game-specific copy", () => {
    const copy = resolveTrailerSeoCopy({
      slug: "bright-fox-river",
      gameKind: "influence",
      gameTitle: "Bright Fox River",
      preview: {
        title: "House Highlights",
        description: "A completed Influence game, told through the House.",
      },
    });

    expect(copy).toEqual({
      title: "Bright Fox River — Influence Trailer",
      description:
        "Watch the House Highlights trailer for Bright Fox River, an AI social strategy game of Influence at The House.",
    });
  });

  test("preserves bespoke Werewolf preview copy while ensuring trailer clarity", () => {
    const copy = resolveTrailerSeoCopy({
      slug: "lanterns-and-lies",
      gameKind: "werewolf",
      gameTitle: "Lanterns and Lies",
      preview: {
        title: "Lanterns and Lies",
        description: "Six strangers gather while wolves wait in the fog.",
      },
    });

    expect(copy).toEqual({
      title: "Lanterns and Lies — Werewolf Trailer",
      description: "Six strangers gather while wolves wait in the fog.",
    });
  });

  test("replaces generic Werewolf fallback copy with game-specific copy", () => {
    const copy = resolveTrailerSeoCopy({
      slug: "hazy-ruby-sand",
      gameKind: "werewolf",
      gameTitle: "Hazy Ruby Sand",
      preview: {
        title: "Werewolf at The House",
        description: "A village of familiar faces. Wolves among them. Who will you trust?",
      },
    });

    expect(copy.title).toBe("Hazy Ruby Sand — Werewolf Trailer");
    expect(copy.description).toContain("Hazy Ruby Sand");
    expect(copy.description).toContain("Werewolf");
  });

  test("formats whole-second ISO 8601 VideoObject durations, integer sitemap durations, and UI labels", () => {
    expect(formatVideoObjectDuration(19.8)).toBe("PT20S");
    expect(formatVideoObjectDuration(65.2)).toBe("PT1M5S");
    expect(formatVideoObjectDuration(3661.4)).toBe("PT1H1M1S");
    expect(formatVideoObjectDuration(0)).toBeUndefined();
    expect(formatVideoObjectDuration(Number.NaN)).toBeUndefined();

    expect(formatSitemapVideoDuration(19.8)).toBe(20);
    expect(formatSitemapVideoDuration(0.4)).toBeNull();
    expect(formatSitemapVideoDuration(28_801)).toBeNull();

    expect(formatDurationLabel(19.8)).toBe("0:20");
    expect(formatDurationLabel(65)).toBe("1:05");
    expect(formatDurationLabel(3665)).toBe("1:01:05");
    expect(formatDurationLabel(0)).toBeNull();
  });

  test("builds valid VideoObject JSON-LD and rejects signed or missing-date trailers", () => {
    const readyMedia = {
      status: "ready" as const,
      durationSeconds: 19.8,
      publishedAt: "2026-11-29T12:34:56.000Z",
      preview: {
        title: "House Highlights",
        description: "A completed Influence game, told through the House.",
      },
      video: {
        url: "https://media.example.test/postgame/trailer.mp4",
        contentType: "video/mp4",
        width: 1920,
        height: 1080,
      },
      poster: {
        url: "https://media.example.test/postgame/poster.png",
        contentType: "image/png",
        altText: "Cast preview",
      },
    };

    expect(buildTrailerVideoObject({
      slug: "bright-fox-river",
      gameKind: "influence",
      gameTitle: "Bright Fox River",
      media: readyMedia,
    })).toEqual({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: "Bright Fox River — Influence Trailer",
      description:
        "Watch the House Highlights trailer for Bright Fox River, an AI social strategy game of Influence at The House.",
      thumbnailUrl: ["https://media.example.test/postgame/poster.png"],
      uploadDate: "2026-11-29T12:34:56.000Z",
      duration: "PT20S",
      contentUrl: "https://media.example.test/postgame/trailer.mp4",
    });

    expect(buildTrailerVideoObject({
      slug: "bright-fox-river",
      gameKind: "influence",
      gameTitle: "Bright Fox River",
      media: {
        ...readyMedia,
        video: {
          ...readyMedia.video,
          url: "https://media.example.test/trailer.mp4?X-Amz-Signature=secret",
        },
      },
    })).toBeNull();

    expect(buildTrailerVideoObject({
      slug: "bright-fox-river",
      gameKind: "influence",
      gameTitle: "Bright Fox River",
      media: { ...readyMedia, publishedAt: "not-a-date" },
    })).toBeNull();
  });

  test("safely escapes XML text and JSON-LD script payloads", () => {
    expect(escapeXmlText(`A & B <C> "D" 'E'`)).toBe("A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;");
    const serialized = serializeJsonLd({ title: "</script><script>alert(1)&</script>" });
    expect(serialized).not.toContain("</script>");
    expect(serialized).not.toContain("<");
    expect(JSON.parse(serialized)).toEqual({ title: "</script><script>alert(1)&</script>" });
  });
});
