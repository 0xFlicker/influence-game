"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentAvatarUrl } from "@/components/agent-avatar";
import type { PublicAgentProfile } from "@/lib/api";
import { publicAgentArtworkSrcSet } from "@/lib/public-agent-artwork";
import styles from "@/components/public-profile.module.css";

type Artwork = Pick<PublicAgentProfile, "name" | "avatarUrl" | "fullBodyImageUrl" | "role">;

const FULL_BODY_FILL_STYLE = {
  position: "absolute",
  height: "100%",
  width: "100%",
  inset: 0,
} as const;

const FULL_BODY_SIZES = "(max-width: 800px) 76vw, 44vw";
export function ProfileArtwork({
  name, avatarUrl, fullBodyImageUrl, role, decorative = false, fetchPriority = decorative ? "auto" : "high", onSettled,
}: Artwork & { decorative?: boolean; fetchPriority?: "high" | "auto" | "low"; onSettled?: (image: HTMLImageElement) => void }) {
  const [failedBody, setFailedBody] = useState<string | null>(null);
  const [failedPortrait, setFailedPortrait] = useState<string | null>(null);
  const onSettledRef = useRef(onSettled);
  useEffect(() => { onSettledRef.current = onSettled; }, [onSettled]);
  const avatar = useAgentAvatarUrl();
  const portrait = avatar(avatarUrl, "", name, role?.key);
  const fallback = avatar(null, "", name, role?.key);
  const portraitSource = failedPortrait === portrait ? fallback : portrait;
  const fullBodySrcSet = publicAgentArtworkSrcSet(fullBodyImageUrl, [256, 400, 800]);

  // Use native <img> instead of next/image because next/image's ref callback
  // reassigns `img.src = img.src` whenever `onError` is present or changes
  // identity, which forces redundant refetches of public artwork.
  const handleBodyRef = useCallback((image: HTMLImageElement | null) => {
    if (!image || !image.complete) return;
    if (image.naturalWidth > 0) {
      onSettledRef.current?.(image);
    } else if (fullBodyImageUrl && typeof image.decode === "function") {
      void image.decode().catch(() => {
        if (image.isConnected) setFailedBody(fullBodyImageUrl);
      });
    }
  }, [fullBodyImageUrl]);

  const handlePortraitRef = useCallback((image: HTMLImageElement | null) => {
    if (!image || !image.complete) return;
    if (image.naturalWidth > 0) {
      onSettledRef.current?.(image);
    } else if (typeof image.decode === "function") {
      void image.decode().catch(() => {
        if (!image.isConnected) return;
        if (portraitSource === fallback) onSettledRef.current?.(image);
        else setFailedPortrait(portrait);
      });
    }
  }, [fallback, portrait, portraitSource]);

  return (
    <div className={styles.artwork}>
      {fullBodyImageUrl && fullBodyImageUrl !== failedBody ? (
        // eslint-disable-next-line @next/next/no-img-element -- Published agent artwork uses JIT-resized CloudFront/S3 API routes with explicit srcSet widths; avoid next/image's img.src self-assignment refetch.
        <img
          key={`full-body:${fullBodyImageUrl}`}
          ref={handleBodyRef}
          src={fullBodyImageUrl}
          srcSet={fullBodySrcSet}
          sizes={fullBodySrcSet ? FULL_BODY_SIZES : undefined}
          alt={decorative ? "" : `Full-body portrait of ${name}`}
          loading="eager"
          decoding="async"
          fetchPriority={fetchPriority}
          className={styles.bodyImage}
          style={FULL_BODY_FILL_STYLE}
          onLoad={event => onSettledRef.current?.(event.currentTarget)}
          onError={() => setFailedBody(fullBodyImageUrl)}
        />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- Published agent portrait uses bundled or cached public artwork with deterministic fallback.
        <img
          key={`portrait:${portraitSource}`}
          ref={handlePortraitRef}
          data-profile-portrait
          src={portraitSource}
          alt={decorative ? "" : `Portrait of ${name}`}
          width={512}
          height={512}
          loading="eager"
          decoding="async"
          fetchPriority={fetchPriority}
          className={styles.portraitImage}
          onLoad={event => onSettledRef.current?.(event.currentTarget)}
          onError={event => {
            if (portraitSource === fallback) onSettledRef.current?.(event.currentTarget);
            else setFailedPortrait(portrait);
          }}
        />
      )}
    </div>
  );
}
