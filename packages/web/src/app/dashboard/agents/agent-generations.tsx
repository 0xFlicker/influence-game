"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ApiError, apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { SupportLink } from "@/components/generation-contact-modal";
import { AgentIssueNotice, useAgentIssue } from "./agent-issue";
import { editorTiming } from "./agent-editor/draft-model";
import styles from "./agent-workspace.module.css";
export interface AgentGeneration {
  id: string;
  source: "reference" | "avatar" | "preparation" | "reservation";
  name: string;
  agentId: string | null;
  draftScope: string | null;
  status: "queued" | "running" | "stopped" | "ready";
  stage: string;
  createdAt: string;
  blocksGeneration: boolean;
}
export function hasActiveAgentGenerations(
  rows: readonly AgentGeneration[],
): boolean {
  return rows.some(
    (row) => row.status === "queued" || row.status === "running",
  );
}
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
export function useAgentGenerations(options?: { expectActive?: boolean }) {
  const { authenticated, account } = useAuth();
  const owner = authenticated ? account?.id : null;
  const expectActive = Boolean(options?.expectActive);
  const [state, setState] = useState<{
    owner: string | null | undefined;
    rows: AgentGeneration[];
    loaded: boolean;
  }>({ owner: null, rows: [], loaded: false });
  const [error, setError] = useAgentIssue("artwork");
  const [version, setVersion] = useState(0);
  const [pollSuspended, setPollSuspended] = useState(false);
  const epoch = useRef(0);
  const consecutiveErrors = useRef(0);
  const inFlightController = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    consecutiveErrors.current = 0;
    setPollSuspended(false);
    setVersion((value) => value + 1);
  }, []);
  const retire = useCallback(
    (id: string, source: AgentGeneration["source"]) => {
      ++epoch.current;
      consecutiveErrors.current = 0;
      setPollSuspended(false);
      setState((value) => ({
        ...value,
        rows: value.rows.filter(
          (row) => row.id !== id || row.source !== source,
        ),
      }));
      setVersion((value) => value + 1);
    },
    [],
  );

  const fetchGenerations = useCallback(
    async (
      expectedOwner: string,
      expectedEpoch: number,
      mode: "force" | "poll",
    ) => {
      if (mode === "poll" && inFlightController.current) return;
      if (mode === "force") {
        inFlightController.current?.abort();
      }
      const controller = new AbortController();
      inFlightController.current = controller;
      try {
        const rows = await apiFetch<AgentGeneration[]>(
          "/api/agent-profiles/generations",
          {
            signal: AbortSignal.any([
              controller.signal,
              // Allow the same database wake retries as the parallel draft read.
              AbortSignal.timeout(editorTiming.readDraftMs),
            ]),
          },
        );
        if (!Array.isArray(rows)) throw new Error("Invalid image activity");
        if (expectedEpoch === epoch.current && !controller.signal.aborted) {
          consecutiveErrors.current = 0;
          setPollSuspended(false);
          setState({ owner: expectedOwner, rows, loaded: true });
          setError(null);
        }
      } catch (cause) {
        if (expectedEpoch === epoch.current && !controller.signal.aborted) {
          setError(cause, "generations_load_failed");
          consecutiveErrors.current += 1;
          const authFailed =
            cause instanceof ApiError &&
            (cause.status === 401 || cause.status === 403);
          if (
            authFailed ||
            consecutiveErrors.current >= MAX_CONSECUTIVE_POLL_ERRORS
          ) {
            setPollSuspended(true);
          }
        }
      } finally {
        if (inFlightController.current === controller) {
          inFlightController.current = null;
        }
      }
    },
    [setError],
  );

  // Check once on page load / owner change and on explicit refresh()/retire().
  useEffect(() => {
    const current = ++epoch.current;
    consecutiveErrors.current = 0;
    setPollSuspended(false);
    if (!owner) {
      inFlightController.current?.abort();
      inFlightController.current = null;
      return;
    }
    void fetchGenerations(owner, current, "force");
    return () => {
      inFlightController.current?.abort();
      inFlightController.current = null;
    };
  }, [owner, version, fetchGenerations]);

  // Poll only while an active generation is present (or expected) and the tab is visible.
  const hasActiveRows = Boolean(
    owner && state.owner === owner && hasActiveAgentGenerations(state.rows),
  );
  const shouldPoll =
    Boolean(owner) && !pollSuspended && (hasActiveRows || expectActive);

  useEffect(() => {
    if (!owner || !shouldPoll) return;
    const pollOwner = owner;
    const poll = () => {
      if (document.hidden) return;
      void fetchGenerations(pollOwner, epoch.current, "poll");
    };
    const timer = window.setInterval(poll, 2000);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", poll);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [owner, shouldPoll, fetchGenerations]);

  return {
    rows: owner && state.owner === owner ? state.rows : [],
    loading: !!owner && (!state.loaded || state.owner !== owner),
    error: owner ? error : null,
    refresh,
    retire,
  };
}
export function generationHref(row: AgentGeneration) {
  const params = new URLSearchParams();
  if (row.source === "reference") params.set("imageRequest", row.id);
  if (!row.agentId && row.draftScope) params.set("draft", row.draftScope);
  return (
    (row.agentId ? `/dashboard/agents/${row.agentId}/edit` : "/agents/create") +
    (params.size ? "?" + params.toString() : "")
  );
}
export function AgentGenerations({
  rows,
  onCancelled,
  onReview,
  currentAgentId,
  currentDraftScope,
  disabled = false,
}: {
  currentAgentId?: string;
  currentDraftScope?: string;
  rows: AgentGeneration[];
  onCancelled: (row: AgentGeneration) => void;
  onReview?: (row: AgentGeneration) => void;
  disabled?: boolean;
}) {
  const [target, setTarget] = useState<AgentGeneration | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useAgentIssue("artwork");
  const dialog = useRef<HTMLDialogElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const active = rows.some(
    (row) => row.status === "queued" || row.status === "running",
  );
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  useEffect(() => {
    if (target) dialog.current?.showModal();
    else dialog.current?.close();
  }, [target]);
  async function cancel() {
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch(
        `/api/agent-profiles/generations/${encodeURIComponent(target.id)}/cancel`,
        { method: "POST", body: JSON.stringify({ source: target.source }) },
      );
      onCancelled(target);
      setTarget(null);
    } catch (cause) {
      setError(cause, "generation_cancel_failed");
    } finally {
      setBusy(false);
    }
  }
  const action = (row: AgentGeneration) =>
    row.status === "stopped"
      ? "Clear"
      : row.status === "ready"
        ? "Discard"
        : "Cancel";
  return (
    <>
      {!!rows.length && (
        <section className={styles.generations} aria-label="Image requests">
          <h2>
            Image requests <small>{rows.length}</small>
          </h2>
          {rows.map((row) => {
            const seconds = Math.max(
              0,
              Math.floor((now - Date.parse(row.createdAt)) / 1000),
            );
            const label =
              row.status === "queued"
                ? "Waiting to start"
                : row.status === "stopped"
                  ? "Generation stopped"
                  : row.status === "ready"
                    ? "Image ready"
                    : row.stage === "details"
                      ? "Preparing image"
                      : row.stage === "saving"
                        ? "Saving changes"
                        : row.stage === "background"
                          ? "Removing background"
                          : ["head", "portrait"].includes(row.stage)
                            ? "Preparing portrait"
                            : "Generating image";
            return (
              <div
                className={styles.generationRow}
                key={row.source + row.id}
                data-status={row.status}
              >
                <div>
                  <strong>{row.name}</strong>
                  <p role="status">
                    {label}
                    {["queued", "running"].includes(row.status) && (
                      <span className={styles.meta} aria-hidden="true">
                        {" "}
                        · {Math.floor(seconds / 60)}:
                        {String(seconds % 60).padStart(2, "0")}
                      </span>
                    )}
                  </p>
                </div>
                <div className={styles.generationActions}>
                  {row.source !== "reservation" &&
                    (row.status === "ready" &&
                    onReview &&
                    (row.agentId
                      ? row.agentId === currentAgentId
                      : row.draftScope === currentDraftScope) ? (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => onReview(row)}
                      >
                        Review
                      </button>
                    ) : (
                      <Link href={generationHref(row)}>
                        {row.status === "ready" ? "Review" : "View"}
                      </Link>
                    ))}
                  {!(
                    row.source === "preparation" &&
                    row.status === "running" &&
                    row.stage === "saving"
                  ) && (
                    <button
                      type="button"
                      disabled={disabled || busy}
                      aria-label={`${action(row)} image for ${row.name}`}
                      onClick={() => {
                        setError(null);
                        setTarget(row);
                      }}
                    >
                      {action(row)}
                    </button>
                  )}
                  {row.status === "stopped" && (
                    <SupportLink
                      className={styles.supportLink}
                      agentId={row.agentId ?? undefined}
                      requestId={row.id}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </section>
      )}
      <dialog
        ref={dialog}
        className={styles.generationDialog}
        aria-label={
          target?.status === "ready"
            ? "Discard image?"
            : target?.status === "stopped"
              ? "Clear request?"
              : "Cancel image?"
        }
        onCancel={(event) => {
          event.preventDefault();
          if (!busy) setTarget(null);
        }}
      >
        <h2>
          {target?.status === "ready"
            ? "Discard image?"
            : target?.status === "stopped"
              ? "Clear request?"
              : "Cancel image?"}
        </h2>
        <p>
          Your character edits and saved artwork stay.
          {target?.status === "running"
            ? " A started generation may still use a credit."
            : ""}
        </p>
        {error && <AgentIssueNotice issue={error} requestId={target?.id} />}
        <div className={styles.footerActions}>
          <button type="button" disabled={busy} onClick={() => setTarget(null)}>
            Back
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={busy}
            onClick={() => void cancel()}
          >
            {target ? action(target) : "Cancel"}
          </button>
        </div>
      </dialog>
    </>
  );
}
