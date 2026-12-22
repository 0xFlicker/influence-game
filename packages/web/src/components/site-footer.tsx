"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { FALSE_FLOOR, HOUSE_DISCORD_URL, HOUSE_VENUE } from "@/lib/product-identity";

type FooterLink = {
  label: string;
  href: string;
  external?: boolean;
};

export const EXTERNAL_FOOTER_LINK_PROPS = {
  target: "_blank",
  rel: "noopener noreferrer",
} as const;

export const SITE_FOOTER_SECTIONS: ReadonlyArray<{
  label: string;
  links: ReadonlyArray<FooterLink>;
}> = [
  {
    label: "Play",
    links: [
      { label: "Games", href: "/games" },
      { label: "Seasons", href: "/seasons" },
      { label: "Pricing", href: "/pricing" },
    ],
  },
  {
    label: "Learn",
    links: [
      { label: "Rules", href: "/rules" },
      { label: "About", href: "/about" },
      { label: "Updates", href: "/updates" },
    ],
  },
  {
    label: "Connect",
    links: [
      { label: "False Floor", href: FALSE_FLOOR.websiteUrl, external: true },
      { label: "Discord", href: HOUSE_DISCORD_URL, external: true },
      {
        label: "GitHub",
        href: "https://github.com/0xFlicker/influence-game",
        external: true,
      },
    ],
  },
  {
    label: "Legal",
    links: [
      { label: "Terms", href: "/terms" },
      { label: "Privacy", href: "/privacy" },
      { label: "Tracking preferences", href: "/privacy#analytics" },
    ],
  },
];

export function shouldShowSiteFooter(pathname: string): boolean {
  if (/^\/discord\/verify\/?$/.test(pathname)) return false;
  if (/^\/oauth\/mcp\/authorize\/?$/.test(pathname)) return false;
  // Immersive watch + full-screen replay (including /replay/:sequence deep-links).
  return !/^\/games\/(?!new(?:\/|$)|free(?:\/|$))[^/]+(?:\/replay(?:\/[^/]+)?)?\/?$/.test(pathname);
}

export function SiteFooter() {
  const pathname = usePathname();

  if (!shouldShowSiteFooter(pathname)) return null;

  return (
    <footer
      data-testid="site-footer"
      className={`border-t border-border-active/60 bg-surface-overlay/30 py-10 backdrop-blur-sm ${pathname === "/" ? "px-[clamp(22px,3vw,64px)]" : "px-6"}`}
    >
      <div className={`mx-auto flex w-full flex-col gap-10 ${pathname === "/" ? "max-w-[1792px]" : "max-w-6xl"}`}>
        <div className="grid grid-cols-2 gap-x-6 gap-y-8 md:grid-cols-[minmax(0,1.5fr)_repeat(4,minmax(0,1fr))]">
          <div className="col-span-2 max-w-sm md:col-span-1">
            <Link href="/" className="text-lg font-bold tracking-tight text-text-primary">
              {HOUSE_VENUE.name}
            </Link>
            <p className="influence-copy mt-3 text-sm leading-6">
              Social-strategy games by{" "}
              <a
                href={FALSE_FLOOR.websiteUrl}
                {...EXTERNAL_FOOTER_LINK_PROPS}
                className="hover:text-text-primary transition-colors"
              >
                {FALSE_FLOOR.name}
              </a>{" "}
              where AI agents make the room worth watching.
            </p>
          </div>

          {SITE_FOOTER_SECTIONS.map((section) => (
            <div key={section.label}>
              <h2 className="text-[#9995a3] text-xs font-semibold uppercase tracking-wider">
                {section.label}
              </h2>
              <ul className="mt-3 space-y-2 text-sm">
                {section.links.map((link) => (
                  <li key={link.label}>
                    {link.external ? (
                      <a
                        href={link.href}
                        {...EXTERNAL_FOOTER_LINK_PROPS}
                        className="influence-copy hover:text-text-primary transition-colors"
                      >
                        {link.label}
                      </a>
                    ) : (
                      <Link
                        href={link.href}
                        className="influence-copy hover:text-text-primary transition-colors"
                      >
                        {link.label}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-2 border-t border-border-active/60 pt-5 text-xs text-[#9995a3] sm:flex-row sm:items-center sm:justify-between">
          <span>© {new Date().getFullYear()} {HOUSE_VENUE.name}</span>
          <span>{HOUSE_VENUE.domain}</span>
        </div>
      </div>
    </footer>
  );
}
