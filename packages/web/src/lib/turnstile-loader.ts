export type TurnstileApi = {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset?(id: string): void;
  remove(id: string): void;
};

type TurnstileWindow = Window & { turnstile?: TurnstileApi };

const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

let pendingLoad: Promise<TurnstileApi> | null = null;

/**
 * Loads the Cloudflare Turnstile explicit-render script once per document and
 * returns `window.turnstile`. Safe for multiple concurrent widgets.
 */
export function loadTurnstileApi(): Promise<TurnstileApi> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Turnstile is only available in the browser."));
  }
  const win = window as TurnstileWindow;
  if (win.turnstile) return Promise.resolve(win.turnstile);
  if (pendingLoad) return pendingLoad;

  pendingLoad = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_SRC}"]`,
    );
    const onReady = () => {
      pendingLoad = null;
      if (win.turnstile) {
        resolve(win.turnstile);
      } else {
        reject(new Error("Turnstile loaded without exposing window.turnstile."));
      }
    };
    const onError = () => {
      pendingLoad = null;
      reject(new Error("Failed to load Cloudflare Turnstile."));
    };
    if (existing) {
      existing.addEventListener("load", onReady, { once: true });
      existing.addEventListener("error", onError, { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.onload = onReady;
    script.onerror = onError;
    document.head.appendChild(script);
  });
  return pendingLoad;
}
