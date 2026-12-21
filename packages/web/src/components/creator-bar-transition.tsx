"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import styles from "./creator-bar-transition.module.css";

export interface BarRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type CreatorBarTransitionPhase = "idle" | "exiting" | "gliding";

interface ActiveHandoff {
  phase: "exiting" | "gliding";
  sourcePath: string;
  from: BarRect;
  to: BarRect | null;
  placeholder: string;
  targetPlaceholder: string;
  glideStarted: boolean;
}

export interface CreatorBarTransitionContextValue {
  phase: CreatorBarTransitionPhase;
  isSourceHidden: boolean;
  isTargetHidden: boolean;
  isTargetEntering: boolean;
  startHandoff: (
    sourceEl: HTMLElement | null,
    options?: { placeholder?: string; targetPlaceholder?: string },
  ) => boolean;
  cancelHandoff: () => void;
  registerTarget: (targetEl: HTMLElement | null) => void;
}

const TARGET_PATH = "/agents/create";
const GLIDE_DURATION_MS = 420;
const GLIDE_SETTLE_BUFFER_MS = 40;
const ROUTE_TIMEOUT_MS = 2_600;
const TARGET_MOUNT_TIMEOUT_MS = 700;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function measureBarRect(el: HTMLElement | null): BarRect | null {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const rect = el.getBoundingClientRect();
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 120 ||
    rect.height < 32
  ) {
    return null;
  }
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

const NOOP_CONTEXT: CreatorBarTransitionContextValue = {
  phase: "idle",
  isSourceHidden: false,
  isTargetHidden: false,
  isTargetEntering: false,
  startHandoff: () => false,
  cancelHandoff: () => {},
  registerTarget: () => {},
};

const CreatorBarTransitionContext =
  createContext<CreatorBarTransitionContextValue>(NOOP_CONTEXT);

export function useCreatorBarTransition(): CreatorBarTransitionContextValue {
  return useContext(CreatorBarTransitionContext);
}

export function CreatorBarTransitionProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname() ?? "";
  const pathnameRef = useRef(pathname);

  const [handoff, setHandoff] = useState<ActiveHandoff | null>(null);
  const handoffRef = useRef<ActiveHandoff | null>(null);

  const targetElRef = useRef<HTMLElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const clearTransition = useCallback(() => {
    clearTimers();
    targetElRef.current = null;
    handoffRef.current = null;
    setHandoff(null);
  }, [clearTimers]);

  const beginGlideToTarget = useCallback(
    (el: HTMLElement | null) => {
      const current = handoffRef.current;
      if (!current || current.phase !== "exiting") return;
      const to = measureBarRect(el);
      if (!to) {
        clearTransition();
        return;
      }
      clearTimers();
      const gliding: ActiveHandoff = {
        ...current,
        phase: "gliding",
        to,
        glideStarted: false,
      };
      handoffRef.current = gliding;
      setHandoff(gliding);
      const startFrame = () => {
        rafIdRef.current = null;
        const freshTo = measureBarRect(targetElRef.current) ?? to;
        setHandoff((prev) => {
          if (!prev || prev.phase !== "gliding") return prev;
          const next: ActiveHandoff = { ...prev, to: freshTo, glideStarted: true };
          handoffRef.current = next;
          return next;
        });
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null;
          clearTransition();
        }, GLIDE_DURATION_MS + GLIDE_SETTLE_BUFFER_MS);
      };
      if (typeof requestAnimationFrame === "function") {
        rafIdRef.current = requestAnimationFrame(() => {
          rafIdRef.current = requestAnimationFrame(startFrame);
        });
      } else {
        startFrame();
      }
    },
    [clearTimers, clearTransition],
  );

  const startHandoff = useCallback(
    (
      sourceEl: HTMLElement | null,
      options?: { placeholder?: string; targetPlaceholder?: string },
    ): boolean => {
      if (prefersReducedMotion()) return false;
      const from = measureBarRect(sourceEl);
      if (!from) return false;
      clearTimers();
      targetElRef.current = null;
      const next: ActiveHandoff = {
        phase: "exiting",
        sourcePath: pathnameRef.current,
        from,
        to: null,
        placeholder: options?.placeholder ?? "Opening…",
        targetPlaceholder: options?.targetPlaceholder ?? "Generating…",
        glideStarted: false,
      };
      handoffRef.current = next;
      setHandoff(next);
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        clearTransition();
      }, ROUTE_TIMEOUT_MS);
      return true;
    },
    [clearTimers, clearTransition],
  );

  const registerTarget = useCallback(
    (el: HTMLElement | null) => {
      targetElRef.current = el;
      if (!el) return;
      if (
        handoffRef.current?.phase === "exiting" &&
        pathnameRef.current === TARGET_PATH
      ) {
        beginGlideToTarget(el);
      }
    },
    [beginGlideToTarget],
  );

  // Sync refs and document-level transition phase for zero-prop-drilling page fade choreography.
  useLayoutEffect(() => {
    pathnameRef.current = pathname;
    handoffRef.current = handoff;
    if (
      pathname === TARGET_PATH &&
      handoff?.phase === "exiting" &&
      targetElRef.current
    ) {
      beginGlideToTarget(targetElRef.current);
    }
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    if (!handoff) {
      delete root.dataset.creatorTransition;
      return;
    }
    root.dataset.creatorTransition =
      handoff.phase === "gliding" ? "entering" : "exiting";
    return () => {
      delete root.dataset.creatorTransition;
    };
  }, [beginGlideToTarget, handoff, pathname]);

  // Cancel if navigation lands anywhere other than the source page or /agents/create,
  // or if /agents/create mounts without registering a composer (e.g. legal acceptance screen).
  useEffect(() => {
    if (!handoff) return;
    if (pathname === TARGET_PATH) {
      if (handoff.phase === "exiting") {
        if (targetElRef.current) {
          beginGlideToTarget(targetElRef.current);
          return;
        }
        const guard = setTimeout(() => {
          if (handoffRef.current?.phase === "exiting") {
            clearTransition();
          }
        }, TARGET_MOUNT_TIMEOUT_MS);
        return () => clearTimeout(guard);
      }
      return;
    }
    if (pathname !== handoff.sourcePath) {
      clearTransition();
    }
  }, [beginGlideToTarget, clearTransition, handoff, pathname]);

  useEffect(() => clearTimers, [clearTimers]);

  const phase: CreatorBarTransitionPhase = handoff?.phase ?? "idle";
  const onTarget = pathname === TARGET_PATH;

  const value = useMemo<CreatorBarTransitionContextValue>(
    () => ({
      phase,
      isSourceHidden: handoff !== null && pathname === handoff.sourcePath,
      isTargetHidden: handoff !== null && onTarget,
      isTargetEntering: handoff?.phase === "gliding" && onTarget,
      startHandoff,
      cancelHandoff: clearTransition,
      registerTarget,
    }),
    [clearTransition, handoff, onTarget, pathname, phase, registerTarget, startHandoff],
  );

  const dx =
    handoff?.glideStarted && handoff.to
      ? handoff.to.left - handoff.from.left
      : 0;
  const dy =
    handoff?.glideStarted && handoff.to
      ? handoff.to.top - handoff.from.top
      : 0;
  const activeWidth =
    handoff?.glideStarted && handoff.to
      ? handoff.to.width
      : handoff?.from.width;
  const activeHeight =
    handoff?.glideStarted && handoff.to
      ? handoff.to.height
      : handoff?.from.height;

  return (
    <CreatorBarTransitionContext.Provider value={value}>
      {children}
      {handoff && (
        <div
          aria-hidden="true"
          data-creator-bar-overlay={handoff.phase}
          data-phase={handoff.glideStarted ? "gliding" : handoff.phase}
          className={styles.floatingBar}
          style={{
            left: `${handoff.from.left}px`,
            top: `${handoff.from.top}px`,
            width: `${activeWidth}px`,
            height: `${activeHeight}px`,
            transform: `translate3d(${dx}px, ${dy}px, 0)`,
          }}
        >
          <span className={styles.ideasPill}>
            <span>✦</span>
            <span className={styles.ideasLabel}>Ideas</span>
          </span>
          <span className={styles.placeholder}>
            {handoff.glideStarted ? handoff.targetPlaceholder : handoff.placeholder}
          </span>
          <span className={styles.submitCircle}>
            <span className={styles.spinner} />
          </span>
        </div>
      )}
    </CreatorBarTransitionContext.Provider>
  );
}
