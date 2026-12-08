import type { MetadataRoute } from "next";

const ORIGIN = "https://thehouse.game";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/admin",
          "/dashboard",
          "/moderation",
          "/sign-in",
          "/sign-up",
          "/agents/create",
          "/agents/prepare",
          "/oauth/",
          "/auth/",
          "/discord/",
          "/api/",
          "/embed/",
        ],
      },
    ],
    sitemap: `${ORIGIN}/sitemap.xml`,
  };
}
