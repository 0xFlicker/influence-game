import { useEffect, useMemo, useRef, useState } from "react";
import type { ExplorerNav } from "../types.js";
import { asRecord, formatGameKind, statusPillClass } from "../../shared/data-helpers.js";
import { buildPlaybackMatchContext } from "../../shared/model-context.js";
import {
  isFrameOriginDenied,
  parsePlaybackPayload,
  withThemeParam,
} from "../../shared/playback-helpers.js";

export function ReplayView({
  data,
  nav,
  theme,
  allowedFrameDomains,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
  theme: "light" | "dark";
  allowedFrameDomains?: readonly string[];
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initialThemeRef = useRef<"light" | "dark">(theme);
  const [attachedUrl, setAttachedUrl] = useState<string | null>(null);

  const payload = useMemo(() => parsePlaybackPayload(data), [data]);

  const iframeSrc = useMemo(() => {
    if (!payload) return null;
    return withThemeParam(payload.embedUrl, initialThemeRef.current);
  }, [payload]);

  const hostDeniedFraming = useMemo(() => {
    if (!payload || payload.mode === "unavailable") return false;
    return isFrameOriginDenied(payload.webOrigin, allowedFrameDomains);
  }, [payload, allowedFrameDomains]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !payload) return;
    try {
      win.postMessage({ type: "thehouse:embed:config", theme }, payload.webOrigin);
    } catch {
      // Ignore cross-origin messaging errors before iframe finishes mounting.
    }
  }, [theme, payload]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      if (!payload || event.source !== iframeRef.current?.contentWindow) return;
      const msg = asRecord(event.data);
      if (msg?.type !== "thehouse:embed:ready") return;
      try {
        iframeRef.current?.contentWindow?.postMessage(
          { type: "thehouse:embed:config", theme },
          payload.webOrigin,
        );
      } catch {
        // Ignore postMessage failure.
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [payload, theme]);

  if (!payload) {
    return (
      <div className="card empty-state">
        <p className="muted">Replay payload could not be loaded.</p>
      </div>
    );
  }

  const activeCut = payload.cuts.find(c => c.id === payload.activeCutId);

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
            <span className="pill">
              {payload.game ? formatGameKind(payload.game.gameKind) : "The House"}
            </span>
            <h2 className="section-title" title={payload.game?.title ?? "Featured Replays"}>
              {payload.game ? payload.game.title : "Featured Replays"}
            </h2>
            {payload.game ? (
              <span className={statusPillClass(payload.game.status)}>
                {payload.game.status.replace(/_/g, " ")}
              </span>
            ) : null}
            {payload.game?.visibility === "unlisted" ? (
              <span className="pill">unlisted</span>
            ) : null}
          </div>
          <div className="row">
            {payload.game && nav.features.canUpdateModelContext ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  if (!payload.game) return;
                  const built = buildPlaybackMatchContext({
                    game: payload.game,
                    audience: payload.audience,
                    embedUrl: payload.embedUrl,
                    canonicalUrl: payload.canonicalUrl,
                    activeCut,
                    cuts: payload.cuts,
                  });
                  const currentUrl = payload.embedUrl;
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedUrl(currentUrl);
                    });
                }}
              >
                {attachedUrl === payload.embedUrl ? "Attached ✓" : "Ask about this match"}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(payload.canonicalUrl)}
            >
              Open on The House ↗
            </button>
          </div>
        </div>

        {payload.mode === "unavailable" ? (
          <div className="empty-state">
            <p className="muted">
              {payload.message ?? "This match cannot be embedded right now."}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(payload.canonicalUrl)}
            >
              Open on The House ↗
            </button>
          </div>
        ) : hostDeniedFraming ? (
          <div className="empty-state">
            <p className="muted">
              This host did not grant embedded frame access for {payload.webOrigin}. Open the replay directly on The House instead.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(payload.canonicalUrl)}
            >
              Open on The House ↗
            </button>
          </div>
        ) : (
          <div className="explorer-replay-frame-wrap">
            {iframeSrc ? (
              <iframe
                ref={iframeRef}
                key={iframeSrc}
                className="playback-frame"
                src={iframeSrc}
                title={payload.game ? `${payload.game.title} — The House Replay` : "The House Featured Replays"}
                allow="fullscreen"
              />
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
