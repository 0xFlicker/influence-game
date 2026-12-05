"use client";

import { captureProductException } from "@/lib/product-analytics";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type GameStatus,
  type WsGameEvent,
  type WsPublicationEvent,
  type WsViewerEvent,
} from "@/lib/api";
import type { ConnStatus } from "./types";

function browserWebSocketBase(): string {
  if (typeof window === "undefined") return "";
  const url = new URL(window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

let WS_BASE =
  process.env.NEXT_PUBLIC_WS_URL ?? browserWebSocketBase();

/** Called by RuntimeConfigProvider once runtime config is fetched. */
export function setWsBase(url: string): void {
  WS_BASE = url;
}

export function isApiGatewayWebSocketBase(wsBase: string): boolean {
  if (!wsBase) return false;
  try {
    const parsed = new URL(wsBase);
    const host = parsed.hostname.toLowerCase();
    return (
      host.startsWith("ws.")
      || host.startsWith("ws-")
      || host.includes(".execute-api.")
      || parsed.pathname.replace(/\/+$/, "") === "/ws"
    );
  } catch {
    return false;
  }
}

export function requiresCrossOriginWsTicket(
  wsBase: string,
  pageLocation?: Pick<Location, "protocol" | "host"> | null,
): boolean {
  if (!isApiGatewayWebSocketBase(wsBase)) return false;
  try {
    const parsed = new URL(wsBase);
    const wsHostLower = parsed.hostname.toLowerCase();
    if (wsHostLower.endsWith(".amazonaws.com")) {
      return true;
    }
    const loc =
      pageLocation !== undefined
        ? pageLocation
        : typeof window !== "undefined"
          ? window.location
          : null;
    if (!loc) return false;
    if (loc.protocol !== "http:" && loc.protocol !== "https:") {
      return false;
    }
    return parsed.host.toLowerCase() !== loc.host.toLowerCase();
  } catch {
    return false;
  }
}

export function appendWsTicketToUrl(
  rawUrl: string,
  ticket: string | null | undefined,
): string {
  if (!ticket) return rawUrl;
  const url = new URL(rawUrl);
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

export function buildGameWebSocketUrl(
  wsBase: string,
  gameLocator: string,
  afterPublicationSequence: number,
  ticket?: string | null,
): { url: string; usesSubscribeFrame: boolean } {
  const base = wsBase || browserWebSocketBase();
  if (isApiGatewayWebSocketBase(base)) {
    const url = new URL(base);
    url.searchParams.set("game", gameLocator);
    url.searchParams.set("afterPublicationSequence", String(afterPublicationSequence));
    if (ticket) {
      url.searchParams.set("ticket", ticket);
    }
    return { url: url.toString(), usesSubscribeFrame: true };
  }
  const url = new URL(`${base.replace(/\/+$/, "")}/ws/games/${gameLocator}`);
  url.searchParams.set("afterPublicationSequence", String(afterPublicationSequence));
  return { url: url.toString(), usesSubscribeFrame: false };
}

/**
 * Orders the overlap between reconnect catch-up and live pub/sub delivery.
 * The server may send the same publication down both lanes, or live N+1 may
 * arrive before catch-up N. Only a contiguous, unseen suffix is released.
 */
export class GamePublicationBuffer {
  private readonly gameId: string;
  private readonly pending = new Map<number, WsPublicationEvent>();
  private appliedSequence: number;

  constructor(gameId: string, afterPublicationSequence = 0) {
    if (!Number.isSafeInteger(afterPublicationSequence) || afterPublicationSequence < 0) {
      throw new Error("afterPublicationSequence must be a non-negative safe integer");
    }
    this.gameId = gameId;
    this.appliedSequence = afterPublicationSequence;
  }

  get cursor(): number {
    return this.appliedSequence;
  }

  accept(event: WsPublicationEvent): WsPublicationEvent[] {
    if (event.gameId !== this.gameId) return [];
    if (!Number.isSafeInteger(event.publicationSequence) || event.publicationSequence < 1) {
      return [];
    }
    if (event.publicationSequence <= this.appliedSequence) return [];

    const pending = this.pending.get(event.publicationSequence);
    if (pending) {
      if (JSON.stringify(pending) !== JSON.stringify(event)) {
        throw new Error(
          `Conflicting publication ${this.gameId}:${event.publicationSequence}`,
        );
      }
      return [];
    }
    this.pending.set(event.publicationSequence, event);
    const ready: WsPublicationEvent[] = [];
    while (true) {
      const nextSequence = this.appliedSequence + 1;
      const next = this.pending.get(nextSequence);
      if (!next) break;
      this.pending.delete(nextSequence);
      this.appliedSequence = nextSequence;
      ready.push(next);
    }
    return ready;
  }
}

/** Holds the reconnect suffix until its snapshot boundary is contiguous. */
export class GamePublicationCatchUp {
  private pending: WsPublicationEvent[] = [];
  private snapshot: Extract<WsGameEvent, { type: "watch_state" }> | null = null;
  ready = false;

  constructor(private readonly buffer: GamePublicationBuffer) {}

  begin(): void { this.ready = false; this.snapshot = null; }

  accept(event: WsGameEvent): WsViewerEvent[] {
    if (event.type === "publication") {
      const publications = this.buffer.accept(event);
      if (this.ready) return publications.map((entry) => this.payload(entry, false));
      this.pending.push(...publications);
    } else if (event.type === "watch_state" && !this.ready) {
      this.snapshot = event;
    } else return [event];

    if (!this.snapshot || this.buffer.cursor < this.snapshot.throughPublicationSequence) return [];
    const snapshot = this.snapshot;
    const events: WsViewerEvent[] = [snapshot, ...this.pending.map((entry) =>
      this.payload(entry, entry.publicationSequence <= snapshot.throughPublicationSequence))];
    this.pending = [];
    this.snapshot = null;
    this.ready = true;
    return events;
  }

  private payload(event: WsPublicationEvent, liveCatchUp: boolean): WsViewerEvent {
    return { ...event.payload, publicationSequence: event.publicationSequence, liveCatchUp };
  }
}

export function useGameWebSocket(
  gameLocator: string,
  canonicalGameId: string,
  gameStatus: GameStatus | undefined,
  onEvent: (ev: WsViewerEvent) => void,
  initialPublicationSequence = 0,
): ConnStatus {
  // Suspension stops the runner, not observation: saved publications are the
  // source of dialogue (and its scene binding) when joining or scrubbing live.
  const enabled = gameStatus === "in_progress" || gameStatus === "suspended";
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const wsRef = useRef<WebSocket | null>(null);
  const onEventRef = useRef(onEvent);
  const publicationBuffer = useMemo(
    () => new GamePublicationBuffer(canonicalGameId, initialPublicationSequence),
    [canonicalGameId, initialPublicationSequence],
  );
  useEffect(() => { onEventRef.current = onEvent; });

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let retryDelay = 1000;
    let retryTimeout: ReturnType<typeof setTimeout> | null = null;
    let ticketAbort: AbortController | null = null;
    const catchUp = new GamePublicationCatchUp(publicationBuffer);

    function scheduleReconnect() {
      if (cancelled) return;
      // Add ±10% jitter to avoid thundering herd when multiple viewers reconnect
      const jitter = retryDelay * 0.1 * (Math.random() * 2 - 1);
      const delay = retryDelay + jitter;
      setStatus("reconnecting");
      retryTimeout = setTimeout(() => {
        retryDelay = Math.min(retryDelay * 2, 30_000);
        connect();
      }, delay);
    }

    function openSocket(url: string, usesSubscribeFrame: boolean) {
      if (cancelled) return;
      catchUp.begin();
      const ws = new WebSocket(url);
      wsRef.current = ws;
      setStatus("connecting");

      ws.onopen = () => {
        retryDelay = 1000;
        if (usesSubscribeFrame && typeof ws.send === "function") {
          ws.send(
            JSON.stringify({
              action: "subscribe",
              game: gameLocator,
              afterPublicationSequence: publicationBuffer.cursor,
            }),
          );
        }
        // The connection is ready only after its catch-up snapshot arrives.
      };

      ws.onclose = (event) => {
        if (cancelled) return;
        if (event?.code === 1008) { setStatus("unavailable"); return; }
        if (event?.code !== undefined && event.code !== 1000 && event.code !== 1001 && retryDelay === 1000) {
          captureProductException(null, "game_socket_closed");
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose handles status, reconnection, and permitted diagnostics.
        if (retryDelay === 1000) console.warn("[useGameWebSocket] live_connection_failed");
      };

      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data as string) as WsGameEvent;
          for (const event of catchUp.accept(data)) onEventRef.current(event);
          if (catchUp.ready) setStatus("live");
        } catch (err) {
          console.warn("[useGameWebSocket] live_message_failed");
          captureProductException(err, "game_socket_message");
        }
      };
    }

    function connect() {
      if (cancelled) return;

      const base = WS_BASE || browserWebSocketBase();
      const { url, usesSubscribeFrame } = buildGameWebSocketUrl(
        base,
        gameLocator,
        publicationBuffer.cursor,
      );

      if (!requiresCrossOriginWsTicket(base)) {
        openSocket(url, usesSubscribeFrame);
        return;
      }

      setStatus("connecting");
      ticketAbort?.abort();
      const abortController = new AbortController();
      ticketAbort = abortController;

      void fetch("/api/ws-ticket", {
        credentials: "same-origin",
        cache: "no-store",
        signal: abortController.signal,
      })
        .then(async (res) => {
          if (cancelled || abortController.signal.aborted) return;
          if (!res.ok) {
            scheduleReconnect();
            return;
          }
          const payload = (await res.json()) as { ticket?: unknown } | null;
          if (cancelled || abortController.signal.aborted) return;
          const ticket =
            typeof payload?.ticket === "string" && payload.ticket.length > 0
              ? payload.ticket
              : null;
          openSocket(appendWsTicketToUrl(url, ticket), usesSubscribeFrame);
        })
        .catch(() => {
          if (cancelled || abortController.signal.aborted) return;
          scheduleReconnect();
        });
    }

    connect();

    return () => {
      cancelled = true;
      ticketAbort?.abort();
      if (retryTimeout) clearTimeout(retryTimeout);
      wsRef.current?.close();
    };
  }, [gameLocator, canonicalGameId, enabled, publicationBuffer]);

  return status;
}
