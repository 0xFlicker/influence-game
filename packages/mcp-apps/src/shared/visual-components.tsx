import { useState, type CSSProperties, type ReactNode } from "react";
import {
  deterministicAgentRgb,
  HOUSE_STATIC_ASSETS,
  personaAvatarPath,
  playerInitials,
  resolveHouseAssetUrl,
  type ResolvedPlayerVisual,
} from "./visual-helpers.js";

export type AvatarRing = "default" | "winner" | "empowered" | "shielded" | "eliminated";
export type AvatarSize = "xs" | "sm" | "md" | "lg";

export function ContestantAvatar({
  name,
  avatarUrl,
  personaKey,
  webOrigin,
  size = "md",
  ring = "default",
  decorative = false,
  className = "",
}: {
  name: string;
  avatarUrl?: string;
  personaKey?: string;
  webOrigin?: string;
  size?: AvatarSize;
  ring?: AvatarRing;
  decorative?: boolean;
  className?: string;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const fallbackPersonaUrl = webOrigin
    ? resolveHouseAssetUrl(personaAvatarPath(personaKey), webOrigin)
    : undefined;
  const candidates = [avatarUrl, fallbackPersonaUrl].filter(
    (url): url is string => Boolean(url && !failed.includes(url)),
  );
  const src = candidates[0];
  const accentRgb = deterministicAgentRgb(name);

  if (!src) {
    return (
      <span
        className={`house-avatar house-avatar-${size} house-avatar-monogram house-ring-${ring} ${className}`.trim()}
        style={{ "--agent-rgb": accentRgb } as CSSProperties}
        aria-hidden={decorative ? "true" : undefined}
        role={decorative ? undefined : "img"}
        aria-label={decorative ? undefined : name}
        title={name}
      >
        {playerInitials(name)}
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={decorative ? "" : name}
      aria-hidden={decorative ? "true" : undefined}
      title={name}
      className={`house-avatar house-avatar-${size} house-ring-${ring} ${className}`.trim()}
      style={{ "--agent-rgb": accentRgb } as CSSProperties}
      onError={() => setFailed(prev => (prev.includes(src) ? prev : [...prev, src]))}
    />
  );
}

/**
 * Full-body character standee with two intentional `/seasons`-inspired framing modes:
 * - `hero`: top-anchored waist-up / mid-thigh cutout with offset & soft bottom mask fade
 * - `full`: 4:5 head-to-toe studio standee over `/visual/solo-studio-backdrop.webp`
 */
export function CharacterStandee({
  name,
  fullBodyUrl,
  avatarUrl,
  personaKey,
  webOrigin = "https://thehouse.game",
  variant = "full",
  backdropUrl,
  ring = "default",
  decorative = false,
  className = "",
}: {
  name: string;
  fullBodyUrl?: string;
  avatarUrl?: string;
  personaKey?: string;
  webOrigin?: string;
  variant?: "hero" | "full";
  backdropUrl?: string;
  ring?: AvatarRing;
  decorative?: boolean;
  className?: string;
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const personaFallback = resolveHouseAssetUrl(personaAvatarPath(personaKey), webOrigin);
  const studioBackdrop =
    resolveHouseAssetUrl(backdropUrl, webOrigin)
    ?? resolveHouseAssetUrl(HOUSE_STATIC_ASSETS.soloStudioBackdrop, webOrigin);

  const candidates: Array<{ src: string; isBody: boolean }> = [
    ...(fullBodyUrl ? [{ src: fullBodyUrl, isBody: true }] : []),
    ...(avatarUrl ? [{ src: avatarUrl, isBody: false }] : []),
    ...(personaFallback ? [{ src: personaFallback, isBody: false }] : []),
  ];
  const active = candidates.find(item => !failed.includes(item.src));
  const accentRgb = deterministicAgentRgb(name);

  return (
    <div
      className={`house-standee house-standee-${variant} house-ring-${ring} ${className}`.trim()}
      data-standee-variant={variant}
      data-standee-kind={active ? (active.isBody ? "full-body" : "portrait") : "monogram"}
      style={
        {
          "--agent-rgb": accentRgb,
          ...(variant === "full" && studioBackdrop
            ? { backgroundImage: `url("${studioBackdrop}")` }
            : {}),
        } as CSSProperties
      }
    >
      {variant === "full" ? <div className="house-standee-scrim" aria-hidden="true" /> : null}
      {active ? (
        <img
          key={active.src}
          src={active.src}
          alt={decorative ? "" : `${active.isBody ? "Full-body portrait of " : ""}${name}`}
          aria-hidden={decorative ? "true" : undefined}
          className={active.isBody ? "house-standee-body" : "house-standee-portrait"}
          onError={() => setFailed(prev => (prev.includes(active.src) ? prev : [...prev, active.src]))}
        />
      ) : (
        <span
          className="house-standee-monogram"
          aria-hidden={decorative ? "true" : undefined}
          role={decorative ? undefined : "img"}
          aria-label={decorative ? undefined : name}
        >
          {playerInitials(name)}
        </span>
      )}
    </div>
  );
}

export function CastAvatarStrip({
  cast,
  webOrigin,
  maxVisible = 5,
  size = "sm",
  showNames = false,
}: {
  cast: ResolvedPlayerVisual[];
  webOrigin?: string;
  maxVisible?: number;
  size?: AvatarSize;
  showNames?: boolean;
}) {
  if (cast.length === 0) return null;
  const visible = cast.slice(0, maxVisible);
  const overflow = Math.max(0, cast.length - visible.length);

  if (showNames) {
    return (
      <div className="house-cast-row" role="group" aria-label="Cast portraits">
        {visible.map((player, idx) => (
          <div key={`${player.name}-${idx}`} className="house-cast-member">
            <ContestantAvatar
              name={player.name}
              avatarUrl={player.avatarUrl}
              personaKey={player.personaKey}
              webOrigin={webOrigin}
              size={size}
              decorative
            />
            <span className="house-cast-name" title={player.name}>
              {player.name}
            </span>
          </div>
        ))}
        {overflow > 0 ? <span className="house-cast-overflow">+{overflow}</span> : null}
      </div>
    );
  }

  return (
    <div className="house-avatar-stack" role="group" aria-label="Cast portraits">
      {visible.map((player, idx) => (
        <ContestantAvatar
          key={`${player.name}-${idx}`}
          name={player.name}
          avatarUrl={player.avatarUrl}
          personaKey={player.personaKey}
          webOrigin={webOrigin}
          size={size}
        />
      ))}
      {overflow > 0 ? <span className="house-avatar-stack-more">+{overflow}</span> : null}
    </div>
  );
}

export function PlayerChip({
  name,
  avatarUrl,
  personaKey,
  webOrigin,
  ring = "default",
  badge,
  onClick,
}: {
  name: string;
  avatarUrl?: string;
  personaKey?: string;
  webOrigin?: string;
  ring?: AvatarRing;
  badge?: string;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <ContestantAvatar
        name={name}
        avatarUrl={avatarUrl}
        personaKey={personaKey}
        webOrigin={webOrigin}
        size="xs"
        ring={ring}
        decorative
      />
      <span className="house-player-chip-name">
        {name}
        {badge ? <span className="house-player-chip-badge"> · {badge}</span> : null}
      </span>
    </>
  );

  if (onClick) {
    return (
      <button type="button" className="house-player-chip house-player-chip-btn" onClick={onClick}>
        {inner}
      </button>
    );
  }

  return <span className="house-player-chip">{inner}</span>;
}

export function HouseHeroBanner({
  backdropUrl,
  gameKind,
  phase,
  compact = false,
  standee,
  children,
}: {
  backdropUrl?: string;
  gameKind?: string;
  phase?: string;
  compact?: boolean;
  standee?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className={`house-hero ${compact ? "house-hero-compact" : ""} ${standee ? "house-hero-with-standee" : ""}`.trim()}
      data-game-kind={gameKind === "werewolf" ? "werewolf" : "influence"}
      data-phase={phase}
    >
      {backdropUrl ? (
        <div
          aria-hidden="true"
          className="house-hero-backdrop"
          style={{ backgroundImage: `url("${backdropUrl}")` }}
        />
      ) : null}
      <div className="house-hero-scrim" aria-hidden="true" />
      <div className="house-hero-atmosphere" aria-hidden="true" />
      <div className="house-hero-content">{children}</div>
      {standee ? <div className="house-hero-standee-slot">{standee}</div> : null}
    </section>
  );
}
