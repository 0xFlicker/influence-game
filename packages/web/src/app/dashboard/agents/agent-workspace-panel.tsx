"use client";
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { autoUpdate, flip, offset, shift, size, useFloating } from "@floating-ui/react";
import styles from "./agent-workspace.module.css";

/** Details open above the workspace without taking space from its editor. */
export function AgentWorkspacePanel({
  open,
  title,
  onClose,
  children,
  showCloseButton = true,
  dismissible = true,
  className,
  anchor,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  showCloseButton?: boolean;
  dismissible?: boolean;
  className?: string;
  anchor?: HTMLElement | null;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pointerDownOnBackdrop = useRef(false);
  const isOutsideDialogBounds = useCallback(
    (element: HTMLDialogElement, clientX: number, clientY: number) => {
      const rect = element.getBoundingClientRect();
      // In non-layout test DOMs (zero rect), treat direct dialog hits as backdrop clicks.
      if (rect.width === 0 && rect.height === 0) return true;
      return (
        clientX < rect.left
        || clientX > rect.right
        || clientY < rect.top
        || clientY > rect.bottom
      );
    },
    [],
  );
  const { refs, floatingStyles, isPositioned } = useFloating({
    open: open && !!anchor,
    elements: { reference: anchor },
    placement: "bottom-start",
    strategy: "fixed",
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12, crossAxis: true }), size({
      padding: 12,
      apply({ availableHeight, elements }) {
        elements.floating.style.maxHeight = `${Math.max(0, Math.min(700, availableHeight))}px`;
      },
    })],
  });
  const { setFloating } = refs;
  const setDialog = useCallback((element: HTMLDialogElement | null) => {
    dialog.current = element;
    setFloating(element);
  }, [setFloating]);
  useEffect(() => {
    if (!open) return;
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return (
    <dialog
      ref={setDialog}
      style={anchor ? { ...floatingStyles, right: "auto", bottom: "auto", opacity: isPositioned ? 1 : 0 } : undefined}
      data-anchored={!!anchor || undefined}
      className={[styles.workspacePanel, className].filter(Boolean).join(" ")}
      data-workspace-panel
      aria-label={title}
      {...(!dismissible ? { closedby: "none" } : {})}
      onKeyDown={(event) => {
        if (!dismissible && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCancel={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          if (dismissible) onClose();
        }
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        if (!dismissible && open) {
          event.currentTarget.showModal();
          return;
        }
        onClose();
      }}
      onPointerDown={(event) => {
        pointerDownOnBackdrop.current =
          dismissible &&
          event.target === event.currentTarget
          && isOutsideDialogBounds(
            event.currentTarget,
            event.clientX,
            event.clientY,
          );
      }}
      onClick={(event) => {
        const wasBackdropDown = pointerDownOnBackdrop.current;
        pointerDownOnBackdrop.current = false;
        if (!dismissible || event.target !== event.currentTarget) return;
        const outside = isOutsideDialogBounds(
          event.currentTarget,
          event.clientX,
          event.clientY,
        );
        if (outside && (wasBackdropDown || event.detail === 0)) {
          onClose();
        }
      }}
    >
      <header>
        <h2>{title}</h2>
        {showCloseButton && (
          <button
            type="button"
            className={styles.panelClose}
            aria-label="Close"
            onClick={onClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        )}
      </header>
      <div className={styles.panelBody}>{children}</div>
    </dialog>
  );
}
