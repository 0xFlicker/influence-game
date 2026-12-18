export type TurnstileApi = {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset?(id: string): void;
  remove(id: string): void;
};

type TurnstileWindow = Window & { turnstile?: TurnstileApi };

const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

const pendingLoads = new WeakMap<Document, Promise<TurnstileApi>>();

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
  const doc = document;
  const existingPending = pendingLoads.get(doc);
  if (existingPending) return existingPending;

  let settled = false;
  const promise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = doc.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_SRC}"]`,
    );
    const attach = (script: HTMLScriptElement) => {
      const onReady = () => {
        settled = true;
        pendingLoads.delete(doc);
        script.dataset.turnstileState = "loaded";
        if (win.turnstile) {
          resolve(win.turnstile);
        } else {
          script.remove();
          reject(new Error("Turnstile loaded without exposing window.turnstile."));
        }
      };
      const onError = () => {
        settled = true;
        pendingLoads.delete(doc);
        script.remove();
        reject(new Error("Failed to load Cloudflare Turnstile."));
      };
      script.addEventListener("load", onReady, { once: true });
      script.addEventListener("error", onError, { once: true });
    };

    if (existing) {
      if (existing.dataset.turnstileState === "loading") {
        attach(existing);
        return;
      }
      // Remove any failed or stale script element without window.turnstile so retries reload cleanly.
      existing.remove();
    }

    const script = doc.createElement("script");
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.dataset.turnstileState = "loading";
    attach(script);
    doc.head.appendChild(script);
  });
  if (!settled) {
    pendingLoads.set(doc, promise);
  }
  return promise;
}
