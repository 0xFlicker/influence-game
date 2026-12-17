"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AGENT_CREATION_TRAIT_GROUPS, ALL_AGENT_CREATION_TRAITS, type AgentCreationTraitId } from "@influence/engine/agent-creation-traits";

const GROUPS = {
  character: ["scene", "strategy", "gender"],
  appearance: ["form", "style"],
} as const;
const OPENING_COUNTS = { scene: 8, strategy: 4, gender: 3, form: 7, style: 4 } as const;

// Server markup and the first hydration render must agree before showing a local draw.
const subscribeToHydration = () => () => {};
const clientReady = () => true;
const serverReady = () => false;

/** Keep swipe/trackpad scrolling and fade only edges with hidden pills. */
function PillRow({ children, label }: { children: ReactNode; label: string }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = viewport.current;
    const inner = content.current;
    if (!element || !inner) return;
    const update = () => {
      const left = element.scrollLeft > 1;
      const right = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
      element.style.maskImage = `linear-gradient(to right, ${left ? "transparent" : "black"}, black 18px, black calc(100% - 18px), ${right ? "transparent" : "black"})`;
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(element);
    observer?.observe(inner);
    element.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => { observer?.disconnect(); element.removeEventListener("scroll", update); window.removeEventListener("resize", update); };
  }, [children]);
  return (
    <div
      ref={viewport}
      role="group"
      aria-label={label}
      className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <div ref={content} className="flex w-max min-w-full gap-1.5 px-0.5 py-0.5">
        {children}
      </div>
    </div>
  );
}

/** Starter and visual ideas add explicit generation ingredients without sending a request. */
export function AgentCreationIngredients({
  selected,
  onChange,
  disabled,
  mode,
  showSelected = true,
  onClose,
}: {
  mode: "character" | "appearance";
  selected: AgentCreationTraitId[];
  onChange: (ids: AgentCreationTraitId[]) => void;
  disabled: boolean;
  showSelected?: boolean;
  onClose?: () => void;
}) {
  const hydrated = useSyncExternalStore(subscribeToHydration, clientReady, serverReady);
  const groups = AGENT_CREATION_TRAIT_GROUPS
    .filter((group) => (GROUPS[mode] as readonly string[]).includes(group.id))
    .sort((a, b) => (GROUPS[mode] as readonly string[]).indexOf(a.id) - (GROUPS[mode] as readonly string[]).indexOf(b.id))
    .map((group) =>
      group.id === "scene"
        ? {
            ...group,
            traits: AGENT_CREATION_TRAIT_GROUPS.filter(
              (candidate) => candidate.id === "scene" || candidate.id === "background",
            ).flatMap((candidate) => [...candidate.traits]),
          }
        : group,
    );

  function draw(previous?: readonly AgentCreationTraitId[]): AgentCreationTraitId[] {
    return groups.flatMap((group) => {
      const eligible = group.traits.map((trait) => trait.id).filter((id) => !selected.includes(id));
      const fresh = previous ? eligible.filter((id) => !previous.includes(id)) : eligible;
      const pool = fresh.length ? fresh : eligible;
      const count = previous ? 4 : OPENING_COUNTS[group.id as keyof typeof OPENING_COUNTS];
      const drawn: AgentCreationTraitId[] = [];
      while (drawn.length < count && pool.length) {
        const index = Math.floor(Math.random() * pool.length);
        drawn.push(pool.splice(index, 1)[0]!);
      }
      return drawn;
    });
  }

  const [suggestions, setSuggestions] = useState(() => draw());

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-amber-100/60">
          {mode === "appearance" ? "Look & style" : "Character ideas"}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setSuggestions(draw(suggestions))}
            disabled={disabled}
            className="agent-ingredient-action inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-amber-200/85 transition-colors hover:bg-amber-200/10 hover:text-amber-100 disabled:opacity-40"
          >
            ✦ Shuffle
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close ingredients"
              className="agent-ingredient-action inline-flex size-7 items-center justify-center rounded-md text-xs text-white/55 transition-colors hover:bg-white/10 hover:text-white/90"
            >
              ×
            </button>
          )}
        </div>
      </div>
      <div aria-label="Character ingredient suggestions" className="space-y-1">
        {groups.map((group) => (
          <div key={group.id} className="flex items-center gap-2">
            <span className="w-16 shrink-0 text-[10px] font-medium uppercase tracking-[0.06em] text-white/45">
              {group.id === "scene"
                ? "Origin"
                : group.id === "strategy"
                  ? "Strategy"
                  : group.id === "gender"
                    ? "Gender"
                    : group.id === "form"
                      ? "Form"
                      : "Style"}
            </span>
            <PillRow label={`${group.id === "scene" ? "Background" : group.label} suggestions`}>
              {hydrated &&
                suggestions
                  .filter(
                    (id) =>
                      group.traits.some((trait) => trait.id === id) &&
                      !selected.includes(id),
                  )
                  .map((id) => {
                    const label = ALL_AGENT_CREATION_TRAITS.find((trait) => trait.id === id)?.label;
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={disabled || selected.length >= 12}
                        onClick={() => {
                          onChange([...selected, id]);
                          setSuggestions((current) => current.filter((value) => value !== id));
                        }}
                        aria-label={`Add ${label} ingredient`}
                        className="agent-ingredient-pill shrink-0 rounded-full border border-amber-100/15 bg-white/[.04] px-2.5 py-1 text-xs leading-4 text-white/80 transition-colors hover:border-amber-200/40 hover:bg-amber-200/10 hover:text-amber-50 disabled:opacity-40"
                      >
                        {label}
                      </button>
                    );
                  })}
            </PillRow>
          </div>
        ))}
      </div>
      {showSelected && !!selected.length && (
        <div aria-label="Selected character ingredients" className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto pt-1">
          {selected.map((id) => {
            const label = ALL_AGENT_CREATION_TRAITS.find((trait) => trait.id === id)?.label;
            return (
              <button
                key={id}
                type="button"
                disabled={disabled}
                onClick={() => onChange(selected.filter((value) => value !== id))}
                aria-label={`Remove ${label} ingredient`}
                className="agent-ingredient-pill shrink-0 rounded-full border border-amber-200/40 bg-amber-200/15 px-2.5 py-0.5 text-xs leading-4 text-amber-100 disabled:opacity-40"
              >
                {label} <span aria-hidden="true">×</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
