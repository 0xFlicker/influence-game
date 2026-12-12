import type { MetadataRoute } from "next";
import { HOUSE_VENUE } from "@/lib/product-identity";
import { HOUSE_SITE_DESCRIPTION } from "@/lib/site-metadata";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: HOUSE_VENUE.name,
    short_name: HOUSE_VENUE.name,
    description: HOUSE_SITE_DESCRIPTION,
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    background_color: "#0a0a0c",
    theme_color: "#0a0a0c",
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
