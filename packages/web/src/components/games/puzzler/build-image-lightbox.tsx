"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";

export interface SessionLightboxImage {
  id: string;
  label: string;
  caption?: string;
  viewport?: "desktop" | "portrait";
  width?: number;
  height?: number;
  url: string;
}

const blobUrlCache = new Map<string, string>();

function isAdminApiImage(url: string): boolean {
  return url.startsWith("/api/admin/") || url.startsWith("/api/puzzler/");
}

export function useAuthenticatedAdminImage(url: string | null | undefined): {
  src: string | null;
  failed: boolean;
} {
  const [loaded, setLoaded] = useState<{ url: string; src: string | null; failed: boolean } | null>(null);

  const directSrc = !url ? null : !isAdminApiImage(url) ? url : blobUrlCache.get(url) ?? null;

  useEffect(() => {
    if (!url || !isAdminApiImage(url) || blobUrlCache.has(url)) {
      return;
    }
    const controller = new AbortController();
    void apiFetch<Blob>(url, { signal: controller.signal }, response => response.blob())
      .then(blob => {
        if (controller.signal.aborted) return;
        const objectUrl = URL.createObjectURL(blob);
        blobUrlCache.set(url, objectUrl);
        setLoaded({ url, src: objectUrl, failed: false });
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ url, src: null, failed: true });
      });
    return () => {
      controller.abort();
    };
  }, [url]);

  if (directSrc !== null || !url) {
    return { src: directSrc, failed: false };
  }
  if (loaded?.url === url) {
    return { src: loaded.src, failed: loaded.failed };
  }
  return { src: null, failed: false };
}

export function AuthenticatedAdminImage({
  url,
  alt,
  className,
}: {
  url: string;
  alt: string;
  className?: string;
}) {
  const { src, failed } = useAuthenticatedAdminImage(url);
  if (failed) {
    return (
      <div className={`flex items-center justify-center bg-white/[0.04] text-[11px] text-white/45 ${className ?? ""}`}>
        Preview unavailable
      </div>
    );
  }
  if (!src) {
    return <div className={`animate-pulse bg-white/[0.06] ${className ?? ""}`} aria-hidden="true" />;
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={alt} className={className} />;
}

export function SessionImageThumbnails({
  images,
  onSelect,
}: {
  images: readonly SessionLightboxImage[];
  onSelect: (index: number) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="mt-2.5 flex flex-wrap gap-2.5">
      {images.map((img, index) => {
        const isPortrait = img.viewport === "portrait" || (img.width && img.height ? img.height > img.width : false);
        return (
          <button
            key={img.id}
            type="button"
            onClick={() => onSelect(index)}
            className="group relative flex flex-col items-start overflow-hidden rounded-lg border border-white/15 bg-black/50 text-left transition hover:border-cyan-300/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300"
          >
            <div className={`relative overflow-hidden bg-black ${isPortrait ? "h-28 w-16" : "h-24 w-40"}`}>
              <AuthenticatedAdminImage
                url={img.url}
                alt={img.label}
                className="h-full w-full object-cover transition duration-200 group-hover:scale-[1.03]"
              />
            </div>
            <div className="w-full max-w-40 px-2 py-1">
              <div className="truncate text-[11px] font-medium text-white/85">{img.label}</div>
              {img.width && img.height && (
                <div className="font-mono text-[10px] text-white/45">{img.width}×{img.height}</div>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function SessionImageLightbox({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  images: readonly SessionLightboxImage[];
  index: number;
  onIndexChange: (next: number) => void;
  onClose: () => void;
}) {
  const current = images[index];
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "ArrowLeft" && images.length > 1) {
        event.preventDefault();
        onIndexChange((index - 1 + images.length) % images.length);
      } else if (event.key === "ArrowRight" && images.length > 1) {
        event.preventDefault();
        onIndexChange((index + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [images.length, index, onClose, onIndexChange]);

  if (!current) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${current.label}`}
      className="fixed inset-0 z-[70] flex flex-col bg-black/92 backdrop-blur-md"
      onClick={onClose}
    >
      <div
        className="flex items-center justify-between gap-4 border-b border-white/10 px-5 py-3 text-xs text-white/80"
        onClick={event => event.stopPropagation()}
      >
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-white">{current.label}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-white/55">
            {current.caption && <span>{current.caption}</span>}
            {current.width && current.height && (
              <span className="font-mono">{current.width}×{current.height}</span>
            )}
            {images.length > 1 && (
              <span className="font-mono">{index + 1} / {images.length}</span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {images.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => onIndexChange((index - 1 + images.length) % images.length)}
                className="rounded-md border border-white/15 bg-white/[0.06] px-2.5 py-1.5 text-xs text-white hover:bg-white/12"
              >
                ← Prev
              </button>
              <button
                type="button"
                onClick={() => onIndexChange((index + 1) % images.length)}
                className="rounded-md border border-white/15 bg-white/[0.06] px-2.5 py-1.5 text-xs text-white hover:bg-white/12"
              >
                Next →
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-white hover:bg-white/12"
          >
            Close <span className="ml-1 font-mono text-[10px] text-white/60">Esc</span>
          </button>
        </div>
      </div>
      <div
        className="flex min-h-0 flex-1 items-center justify-center p-6"
        onClick={event => event.stopPropagation()}
      >
        <AuthenticatedAdminImage
          url={current.url}
          alt={current.label}
          className="max-h-full max-w-full rounded-lg border border-white/10 object-contain shadow-2xl"
        />
      </div>
    </div>
  );
}
