/** Sound preference lasts for this tab session, including reloads. */
let soundEnabled = false;
let playbackIntent: { slug: string; expires: number } | null = null;
export function episodeSoundEnabled() {
  if (typeof window !== "undefined") {
    try { soundEnabled = window.sessionStorage.getItem("episode-sound") === "on"; }
    catch (error) { console.warn("Unable to read trailer sound preference", error); }
  }
  return soundEnabled;
}
export function rememberEpisodeSound(enabled: boolean) {
  soundEnabled = enabled;
  if (typeof window !== "undefined") {
    try { window.sessionStorage.setItem("episode-sound", enabled ? "on" : "off"); }
    catch (error) { console.warn("Trailer sound preference will last until reload", error); }
  }
}
export function requestEpisodePlayback(slug: string) { playbackIntent = { slug, expires: Date.now() + 15_000 }; }
export function consumeEpisodePlayback(slug: string) {
  const requested = playbackIntent?.slug === slug && playbackIntent.expires > Date.now();
  if (requested) playbackIntent = null;
  return requested;
}
export async function playEpisodeVideo(video: HTMLVideoElement): Promise<boolean> {
  video.muted = !episodeSoundEnabled();
  try { await video.play(); return true; } catch {
    if (!video.muted) { video.muted = true; try { await video.play(); return true; } catch { return false; } }
    return false;
  }
}

export const ACTIVE_TRAILER_POLL_INTERVAL_MS = 10_000;
export const ACTIVE_TRAILER_MAX_POLLS = 30;

/**
 * Only statuses backed by an actively progressing render job should be polled.
 * `waiting_inputs` can remain blocked indefinitely (e.g. missing results/jury
 * evidence) and bypasses settled S3 projections, so it must never be polled.
 */
export function isActivePostgameMediaJob(
  media: { status: string } | undefined,
): boolean {
  return media?.status === "queued" || media?.status === "rendering";
}

/**
 * Polls an active background production job while the tab is visible and stops
 * automatically once settled, hidden, unmounted, or past the bounded poll cap.
 */
export function startBoundedVisibilityPoll(options: {
  load: (isCancelled: () => boolean) => Promise<boolean>;
  immediate: boolean;
  intervalMs?: number;
  maxPolls?: number;
  onExhausted?: () => void;
}): () => void {
  const intervalMs = options.intervalMs ?? ACTIVE_TRAILER_POLL_INTERVAL_MS;
  const maxPolls = options.maxPolls ?? ACTIVE_TRAILER_MAX_POLLS;
  let cancelled = false;
  let inFlight = false;
  let polls = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingWhenVisible = false;
  const isCancelled = () => cancelled;

  const isHidden = () =>
    typeof document !== "undefined" && document.visibilityState === "hidden";

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleNext = () => {
    clearTimer();
    if (cancelled) return;
    if (polls >= maxPolls) {
      options.onExhausted?.();
      return;
    }
    if (isHidden()) {
      pendingWhenVisible = true;
      return;
    }
    pendingWhenVisible = false;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, intervalMs);
  };

  const run = async () => {
    if (cancelled || inFlight) return;
    if (isHidden()) {
      pendingWhenVisible = true;
      return;
    }
    inFlight = true;
    pendingWhenVisible = false;
    polls += 1;
    try {
      const keepPolling = await options.load(isCancelled);
      if (cancelled) return;
      if (keepPolling) {
        scheduleNext();
      }
    } finally {
      inFlight = false;
    }
  };

  const onVisibilityChange = () => {
    if (cancelled) return;
    if (isHidden()) {
      if (timer !== undefined) {
        clearTimer();
        pendingWhenVisible = true;
      }
    } else if (pendingWhenVisible && !inFlight) {
      pendingWhenVisible = false;
      void run();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  if (options.immediate) {
    void run();
  } else {
    scheduleNext();
  }

  return () => {
    cancelled = true;
    clearTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}
