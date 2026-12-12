"use client";
import { useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
const COMPACT_THINKING_TEXT_LIMIT = 260;
export interface WatchInspectorSection { reason?: string | null; cards: Array<{id: string; title: string; meta: string; body: string}> }
export function InspectorLabel({
  id,
  panelId,
  active,
  tabIndex,
  buttonRef,
  onClick,
  onKeyDown,
  children,
}: {
  id?: string;
  panelId?: string;
  active?: boolean;
  tabIndex?: number;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  children: string;
}) {
  return (
    <button
      ref={buttonRef}
      id={id}
      type="button"
      role="tab"
      aria-selected={active ? "true" : "false"}
      aria-controls={panelId}
      tabIndex={tabIndex ?? (active ? 0 : -1)}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={`grid place-items-center rounded-md text-[8px] uppercase tracking-[0.12em] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-phase/60 ${
        active
          ? "border border-phase/20 bg-phase/[0.12] text-white/75"
          : "text-white/30 hover:bg-white/[0.03] hover:text-white/55"
      }`}
    >
      {children}
    </button>
  );
}

export function InspectorSection({
  title,
  meta,
  section,
  expandableCards = false,
}: {
  title: string;
  meta?: string;
  section: WatchInspectorSection;
  expandableCards?: boolean;
}) {
  return (
    <section className="rounded-md border border-white/10 bg-white/[0.02] p-3">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="text-[8px] font-semibold uppercase tracking-[0.16em] text-white/55">
          {title}
        </h3>
        {meta ? (
          <span className="truncate text-[7px] uppercase tracking-[0.12em] text-white/25">
            {meta}
          </span>
        ) : null}
      </div>
      {section.cards.length > 0 ? (
        <div className="space-y-3">
          {section.cards.map((card) => (
            <IntelligenceCard
              key={card.id}
              card={card}
              expandable={expandableCards}
            />
          ))}
        </div>
      ) : (
        <EmptyInspectorState reason={section.reason ?? "No intelligence available."} />
      )}
    </section>
  );
}

function IntelligenceCard({
  card,
  expandable,
}: {
  card: WatchInspectorSection["cards"][number];
  expandable?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = expandable && card.body.length > COMPACT_THINKING_TEXT_LIMIT;
  const shouldClamp = expandable ? canExpand && !expanded : true;
  const bodyClassName = shouldClamp ? "line-clamp-5" : "";

  return (
    <div className="border-t border-white/5 pt-3 first:border-t-0 first:pt-0">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h4 className="truncate text-[10px] font-semibold text-white/80">{card.title}</h4>
        <span className="shrink-0 text-[7px] uppercase tracking-[0.12em] text-white/30">
          {card.meta}
        </span>
      </div>
      <p className={`${bodyClassName} whitespace-pre-wrap text-[10px] leading-5 text-white/65`}>
        {card.body}
      </p>
      {canExpand ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="mt-2 rounded border border-white/10 bg-white/[0.03] px-2 py-1 text-[8px] font-semibold uppercase tracking-[0.12em] text-white/45 transition-colors hover:border-white/20 hover:text-white/70"
          title={expanded ? "Collapse thinking" : "Expand thinking"}
        >
          {expanded ? "Show less" : "Show full"}
        </button>
      ) : null}
    </div>
  );
}

export function EmptyInspectorState({ reason }: { reason: string }) {
  return (
    <p className="rounded-md border border-dashed border-white/10 px-3 py-4 text-[10px] leading-5 text-white/38">
      {reason}
    </p>
  );
}


export function WatchInspector({hero, sections}: {hero: ReactNode; sections: Array<{id: string; label: string; content: ReactNode}>}) {
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [selected, setSelected] = useState("overview");
  const matchedIndex = sections.findIndex((section) => section.id === selected);
  const activeIndex = matchedIndex >= 0 ? matchedIndex : 0;
  const current = sections[activeIndex];
  const tabId = (sectionId: string) => `${baseId}-tab-${sectionId}`;
  const panelId = (sectionId: string) => `${baseId}-panel-${sectionId}`;

  const selectAndFocus = (nextIndex: number) => {
    const target = sections[nextIndex];
    if (!target) return;
    setSelected(target.id);
    tabRefs.current[nextIndex]?.focus();
  };

  const handleTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (sections.length <= 1 || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      selectAndFocus((index + 1) % sections.length);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectAndFocus((index - 1 + sections.length) % sections.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectAndFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      selectAndFocus(sections.length - 1);
    }
  };

  return <aside className="flex min-h-0 h-full flex-col overflow-hidden rounded-lg border border-white/10 bg-black/45 shadow-panel backdrop-blur-glass">
    {hero}
    <div className="grid h-11 shrink-0 gap-1 border-b border-white/10 px-2 py-1.5" style={{gridTemplateColumns: `repeat(${sections.length},minmax(0,1fr))`}} role="tablist" aria-label="Inspector sections">
      {sections.map((section, index) => {
        const isActive = current?.id === section.id;
        return (
          <InspectorLabel
            key={section.id}
            id={tabId(section.id)}
            panelId={panelId(section.id)}
            active={isActive}
            tabIndex={isActive ? 0 : -1}
            buttonRef={(element) => { tabRefs.current[index] = element; }}
            onClick={() => setSelected(section.id)}
            onKeyDown={(event) => handleTabKeyDown(index, event)}
          >
            {section.label}
          </InspectorLabel>
        );
      })}
    </div>
    <div
      id={current ? panelId(current.id) : undefined}
      role="tabpanel"
      aria-labelledby={current ? tabId(current.id) : undefined}
      tabIndex={0}
      className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-phase/50"
    >
      {current?.content}
    </div>
  </aside>;
}
