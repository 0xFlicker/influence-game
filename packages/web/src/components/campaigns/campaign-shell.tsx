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
  name: "marlow" | "marnie" | "veyra";
  priority?: boolean;
}) {
  const people = {
    marlow: ["marlow-reed", "Marlow Reed, a crocodile in a worn brown jacket"],
    marnie: [
      "marnie-hartwell",
      "Marnie Hartwell in a black suit with teal lapels",
    ],
    veyra: ["veyra-solvane", "Veyra Solvane, a winged fantasy character"],
  };
  const [file, alt] = people[name];
  return (
    <Image
      src={`/home/${file}-portrait.webp`}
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
      {items.map(([title, detail], index) => (
        <div key={title}>
          <span className={s.stripIndex} aria-hidden="true">
            0{index + 1}
          </span>
          <strong>{title}</strong>
          {detail && <p className={s.stripDetail}>{detail}</p>}
        </div>
      ))}
    </div>
  );
}
