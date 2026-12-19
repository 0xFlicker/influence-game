"use client";

import { useCallback, useId, useRef, useState } from "react";
import {
  autoUpdate, flip, FloatingPortal, offset, shift, size,
  useClick, useDismiss, useFloating, useInteractions, useListNavigation, useMergeRefs, useRole,
} from "@floating-ui/react";
import styles from "./house-select.module.css";

export type HouseSelectBadgeTone = "cyan" | "emerald" | "amber" | "red" | "neutral";

export interface HouseSelectOption {
  value: string;
  label: string;
  detail?: string;
  badge?: string;
  badgeTone?: HouseSelectBadgeTone;
  disabled?: boolean;
}

const badgeClass: Record<HouseSelectBadgeTone, string> = {
  cyan: styles.badgeCyan,
  emerald: styles.badgeEmerald,
  amber: styles.badgeAmber,
  red: styles.badgeRed,
  neutral: styles.badgeNeutral,
};

export function HouseSelect({
  label,
  ariaLabel,
  value,
  options,
  placeholder = "Select…",
  menuHeader,
  disabled = false,
  compact = false,
  minMenuWidth,
  className,
  onChange,
}: {
  label?: string;
  ariaLabel?: string;
  value: string;
  options: readonly HouseSelectOption[];
  placeholder?: string;
  menuHeader?: string;
  disabled?: boolean;
  compact?: boolean;
  minMenuWidth?: number;
  className?: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<Array<HTMLDivElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | undefined>();

  const selectedIndex = options.findIndex(option => option.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const menuOpen = open && !disabled;

  const handleOpenChange = useCallback((next: boolean) => {
    if (next && disabled) return;
    if (next) {
      setPortalRoot(
        triggerRef.current?.closest<HTMLElement>("dialog")
          ?? (document.fullscreenElement instanceof HTMLElement ? document.fullscreenElement : undefined),
      );
      setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    } else {
      setActiveIndex(null);
    }
    setOpen(next);
  }, [disabled, selectedIndex]);

  const { refs: { setReference, setFloating }, floatingStyles, context } = useFloating({
    open: menuOpen,
    onOpenChange: handleOpenChange,
    placement: "bottom-start",
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ rects, availableHeight, availableWidth, elements }) {
          const desired = Math.max(rects.reference.width, minMenuWidth ?? 0);
          Object.assign(elements.floating.style, {
            width: `${Math.min(desired, availableWidth)}px`,
            maxHeight: `${Math.max(120, Math.min(340, availableHeight))}px`,
          });
        },
      }),
    ],
  });

  const click = useClick(context, { event: "mousedown" });
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: "listbox" });
  const navigation = useListNavigation(context, {
    listRef,
    activeIndex,
    selectedIndex: selectedIndex >= 0 ? selectedIndex : null,
    onNavigate: setActiveIndex,
    loop: false,
    enabled: !disabled,
    disabledIndices: options.flatMap((option, index) => (option.disabled ? [index] : [])),
  });

  const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([
    click,
    dismiss,
    role,
    navigation,
  ]);

  const referenceRef = useMergeRefs([triggerRef, setReference]);

  function select(next: string) {
    handleOpenChange(false);
    onChange(next);
    triggerRef.current?.focus();
  }

  return (
    <div className={`${styles.field}${className ? ` ${className}` : ""}`}>
      {label && <label htmlFor={id} className={styles.label}>{label}</label>}
      <button
        /* eslint-disable-next-line react-hooks/refs -- Floating UI event callbacks read refs only during interaction. */
        {...getReferenceProps({
          onKeyDown: event => {
            if (event.key === "Enter" || event.key === " ") {
              if (menuOpen && activeIndex !== null) {
                event.preventDefault();
                const opt = options[activeIndex];
                if (opt && !opt.disabled) select(opt.value);
              }
            }
          },
        })}
        ref={referenceRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel ?? label}
        aria-haspopup="listbox"
        aria-expanded={menuOpen}
        className={`${styles.trigger}${compact ? ` ${styles.triggerCompact}` : ""}`}
      >
        <span className={styles.triggerContent}>
          <span className={`${styles.triggerText}${!selected ? ` ${styles.placeholder}` : ""}`}>
            {selected ? selected.label : placeholder}
          </span>
          {selected?.badge && (
            <span className={`${styles.badge} ${badgeClass[selected.badgeTone ?? "neutral"]}`}>
              {selected.badge}
            </span>
          )}
        </span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
          className={`${styles.chevron}${menuOpen ? ` ${styles.chevronOpen}` : ""}`}
        >
          <path d="m5 8 5 5 5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {menuOpen && (
        <FloatingPortal root={portalRoot}>
          <div
            {...getFloatingProps()}
            ref={setFloating}
            style={floatingStyles}
            aria-label={ariaLabel ?? label}
            className={styles.menu}
          >
            {menuHeader && <div className={styles.menuHeader} aria-hidden="true">{menuHeader}</div>}
            {options.length === 0 ? (
              <div className={styles.empty}>No options available.</div>
            ) : (
              /* eslint-disable-next-line react-hooks/refs -- Callback refs populate Floating UI's navigation list after commit. */
              options.map((option, index) => (
                <div
                  key={option.value}
                  {...getItemProps({
                    onClick: () => {
                      if (!option.disabled) select(option.value);
                    },
                    onKeyDown: event => {
                      if ((event.key === "Enter" || event.key === " ") && !option.disabled) {
                        event.preventDefault();
                        select(option.value);
                      }
                    },
                  })}
                  ref={node => { listRef.current[index] = node; }}
                  role="option"
                  tabIndex={activeIndex === index ? 0 : -1}
                  aria-selected={option.value === value}
                  aria-disabled={option.disabled || undefined}
                  data-active={activeIndex === index || undefined}
                  className={styles.option}
                >
                  <span className={styles.check} aria-hidden="true">{option.value === value ? "✓" : ""}</span>
                  <span className={styles.optionBody}>
                    <span className={styles.optionTop}>
                      <span className={styles.optionLabel}>{option.label}</span>
                      {option.badge && (
                        <span className={`${styles.badge} ${badgeClass[option.badgeTone ?? "neutral"]}`}>
                          {option.badge}
                        </span>
                      )}
                    </span>
                    {option.detail && <span className={styles.detail}>{option.detail}</span>}
                  </span>
                </div>
              ))
            )}
          </div>
        </FloatingPortal>
      )}
    </div>
  );
}
