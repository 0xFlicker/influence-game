import Image from "next/image";
import type { ReactNode } from "react";
import { CampaignNav } from "./campaign-nav";
import s from "./campaign.module.css";

export function CampaignShell({
  children,
  ai = false,
  cinematic = false,
}: {
  children: ReactNode;
  ai?: boolean;
  cinematic?: boolean;
}) {
  return (
    <div className={cinematic ? `${s.page} ${s.pageCinematic}` : s.page}>
      {!cinematic && <CampaignNav ai={ai} />}
      <main>{children}</main>
    </div>
  );
}

export function Portrait({
  name,
  priority = false,
}: {
  name:
    | "marek"
    | "vivienne"
    | "quim"
    | "brittany"
    | "velvet"
    | "mireille"
    | "claudia";
  priority?: boolean;
}) {
  const people: Record<string, [string, string]> = {
    marek: [
      "marek-venn",
      "Marek Venn, a weathered salvage robot with glowing amber eyes in a worn crimson jacket",
    ],
    vivienne: [
      "vivienne-ashcombe",
      "Vivienne Ashcombe, a silver Maine Coon cat CEO in a tailored navy three-piece suit",
    ],
    quim: [
      "quim-almasry",
      "Quim Almasry, a red fox in a blue shirt and olive field jacket",
    ],
    brittany: [
      "brittany-mallory",
      "Brittany Mallory, a country singer in an embroidered denim jacket and turquoise bolo tie",
    ],
    velvet: [
      "velvet-marlowe",
      "Velvet Marlowe, a silver-haired close-up magician in a plum velvet blazer",
    ],
    mireille: [
      "mireille",
      "Mireille, an inventor in dark teal and velvet wearing a brass pendant",
    ],
    claudia: [
      "claudia",
      "Claudia, a pop singer with a star hair clip and headset microphone",
    ],
  };
  const [file, alt] = people[name]!;
  return (
    <Image
      src={`/campaigns/season-1/${file}.webp`}
      alt={alt}
      width={512}
      height={512}
      sizes="(max-width: 700px) 85vw, 400px"
      priority={priority}
    />
  );
}

export function CampaignFaq({
  items,
  heading,
}: {
  items: [string, string][];
  heading?: string;
}) {
  return (
    <section className={s.faq} aria-label={heading ?? "Frequently asked questions"}>
      {heading && <h2 className={s.faqHeading}>{heading}</h2>}
      {items.map(([question, answer]) => (
        <details key={question}>
          <summary>
            <span>{question}</span>
            <span className={s.faqPlus} aria-hidden="true" />
          </summary>
          <p>{answer}</p>
        </details>
      ))}
    </section>
  );
}

export function CampaignStrip({ items }: { items: [string, string?][] }) {
  return (
    <div className={s.strip}>
      {items.map(([title, detail], index) => {
        const numbered = /^\d+\s*[—–.-]/.test(title);
        return (
          <div key={title}>
            {!numbered && (
              <span className={s.stripIndex} aria-hidden="true">
                0{index + 1}
              </span>
            )}
            <strong>{title}</strong>
            {detail && <p className={s.stripDetail}>{detail}</p>}
          </div>
        );
      })}
    </div>
  );
}
