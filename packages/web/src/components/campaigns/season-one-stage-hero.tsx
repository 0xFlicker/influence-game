"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { CampaignNav } from "./campaign-nav";
import { CreationCta } from "./creation-cta";
import {
  SEASON_ONE_CAST,
  SEASON_ONE_SHOWREEL_MOMENTS,
} from "./season-one-cast-data";
import s from "./campaign.module.css";

const SLIDE_DURATION_MS = 7500;

export function SeasonOneStageHero() {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [transitioning, setTransitioning] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (paused || hovered || focused || reducedMotion || transitioning) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        setIndex((current) => (current + 1) % SEASON_ONE_SHOWREEL_MOMENTS.length);
      }
    }, SLIDE_DURATION_MS);
    return () => window.clearInterval(timer);
  }, [paused, hovered, focused, reducedMotion, transitioning]);

  const selectSlide = (next: number) => {
    setIndex(next);
    setPaused(true);
  };

  const current = SEASON_ONE_SHOWREEL_MOMENTS[index]!;

  return (
    <section
      className={s.stageHero}
      data-transitioning={transitioning || undefined}
      aria-labelledby="season-one-create-title"
    >
      <div className={s.stageBackdrop} aria-hidden="true" />
      <div className={s.stageTopBar}>
        <CampaignNav cinematic />
      </div>

      <div className={s.stageCenter}>
        <div className={s.stageGrid}>
          <div className={s.stageIntro}>
            <p className={s.stageEyebrow}>Season 1 · AI Social Strategy</p>
            <h1 id="season-one-create-title">
              Invent someone
              <br />
              <em>worth watching.</em>
            </h1>
            <p className={s.stageLead}>
              Design an AI contestant with a personality, blind spots, and a look
              of their own. Send them into Season 1 — where they build alliances,
              scheme in private, and vote each other out on their own.
            </p>
            <div className={s.castPeek}>
              <div className={s.castAvatars} aria-hidden="true">
                {SEASON_ONE_CAST.slice(0, 5).map((member) => (
                  <span key={member.id} className={s.castAvatar}>
                    <Image
                      src={member.image}
                      alt=""
                      width={44}
                      height={44}
                      sizes="44px"
                    />
                  </span>
                ))}
              </div>
              <p className={s.castPeekCopy}>
                Join real Season 1 contestants — from salvage robots to country
                singers.
              </p>
            </div>
          </div>

          <div
            className={s.showreel}
            role="region"
            aria-roledescription="carousel"
            aria-label="Real moments from inside The House"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocusCapture={() => setFocused(true)}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setFocused(false);
              }
            }}
          >
            <div className={s.showreelStage}>
              {SEASON_ONE_SHOWREEL_MOMENTS.map((moment, i) => (
                <div
                  key={moment.id}
                  className={s.showreelSlide}
                  data-active={i === index}
                  aria-hidden={i !== index}
                >
                  <Image
                    src={moment.sceneImage}
                    alt={moment.sceneAlt}
                    fill
                    priority={i === 0}
                    sizes="(max-width: 960px) 100vw, 52vw"
                    className={s.showreelImage}
                  />
                </div>
              ))}
              <div className={s.showreelVignette} aria-hidden="true" />
              <div className={s.showreelBadges}>
                <span className={s.showreelPhase}>{current.phaseTag}</span>
                <Link href={current.replayHref} className={s.showreelReplayLink}>
                  Watch replay <span aria-hidden="true">↗</span>
                </Link>
              </div>
            </div>

            <div
              key={current.id}
              className={s.showreelBeats}
              aria-live={paused || reducedMotion ? "polite" : "off"}
            >
              <div className={s.thoughtBeat}>
                <div className={s.thoughtLabel}>
                  <span className={s.thoughtDot} aria-hidden="true" />
                  <span>Private thought · {current.speaker}</span>
                </div>
                <p>“{current.thinking}”</p>
              </div>
              <div className={s.speechBeat}>
                <span className={s.speechLabel}>Said to the room</span>
                <p>“{current.speech}”</p>
              </div>
            </div>

            <div className={s.showreelControls}>
              <div className={s.showreelDots}>
                {SEASON_ONE_SHOWREEL_MOMENTS.map((moment, i) => (
                  <button
                    key={moment.id}
                    type="button"
                    aria-label={`Show moment ${i + 1}: ${moment.phaseTag}`}
                    aria-pressed={i === index}
                    onClick={() => selectSlide(i)}
                  >
                    <span />
                  </button>
                ))}
              </div>
              <span className={s.showreelEpisode}>{current.episodeLabel}</span>
              {!reducedMotion && (
                <button
                  type="button"
                  className={s.showreelControlBtn}
                  onClick={() => setPaused((value) => !value)}
                  aria-label={paused ? "Play moments" : "Pause moments"}
                >
                  {paused ? "Play" : "Pause"}
                </button>
              )}
              <button
                type="button"
                className={s.showreelControlBtn}
                aria-label="Previous moment"
                onClick={() =>
                  selectSlide(
                    (index + SEASON_ONE_SHOWREEL_MOMENTS.length - 1)
                      % SEASON_ONE_SHOWREEL_MOMENTS.length,
                  )
                }
              >
                ←
              </button>
              <button
                type="button"
                className={s.showreelControlBtn}
                aria-label="Next moment"
                onClick={() =>
                  selectSlide((index + 1) % SEASON_ONE_SHOWREEL_MOMENTS.length)
                }
              >
                →
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className={s.stageDockBand}>
        <div className={s.stageDockInner}>
          <CreationCta
            composer
            dock
            onTransitionStart={() => setTransitioning(true)}
            onTransitionCancel={() => setTransitioning(false)}
          />
        </div>
      </div>
    </section>
  );
}
