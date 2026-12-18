"use client";
import { useEffect, useRef, useState, useId } from "react";
import {
  PLAYER_VOICES,
  voiceSamplePath,
  type StockVoiceGender,
} from "@influence/engine/voice-catalog";
import { apiFetchMedia } from "@/lib/api";
import { captureProductEvent } from "@/lib/product-analytics";
import { AgentIssueNotice, useAgentIssue } from "./agent-issue";
import styles from "./agent-workspace.module.css";

type GenderFilter = "all" | StockVoiceGender;

export function AgentVoicePicker({
  value,
  onChange,
  disabled = false,
  defaultGenderFilter = "all",
  allowAutomatic = true,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  defaultGenderFilter?: GenderFilter;
  allowAutomatic?: boolean;
}) {
  const selectedVoice = PLAYER_VOICES.find((voice) => voice.id === value);
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(""),
    [genderFilter, setGenderFilter] = useState<GenderFilter>(defaultGenderFilter),
    [playing, setPlaying] = useState<string | null>(null);
  useEffect(() => {
    setGenderFilter(defaultGenderFilter);
  }, [defaultGenderFilter]);
  const [error, setError] = useAgentIssue("voice");
  const id = useId(),
    root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const player = useRef<HTMLAudioElement | null>(null),
    url = useRef<string | null>(null),
    epoch = useRef(0);
  function stop() {
    epoch.current++;
    player.current?.pause();
    player.current = null;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
    setPlaying(null);
  }
  useEffect(
    () => () => {
      epoch.current++;
      player.current?.pause();
      if (url.current) URL.revokeObjectURL(url.current);
    },
    [],
  );
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !root.current?.contains(event.target)
      ) {
        stop();
        setOpen(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        stop();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    root.current?.querySelector("input")?.focus();
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  async function audition(voiceId: string) {
    stop();
    if (playing === voiceId) return;
    const voice = PLAYER_VOICES.find((option) => option.id === voiceId);
    if (!voice) return;
    captureProductEvent("agent_voice_audition_played", { voice_id: voiceId });
    const request = epoch.current;
    setPlaying(voiceId);
    setError(null);
    try {
      const blob = await apiFetchMedia(voiceSamplePath(voice));
      if (request !== epoch.current) return;
      url.current = URL.createObjectURL(blob);
      const audio = new Audio(url.current);
      player.current = audio;
      audio.onended = () => {
        if (request === epoch.current) stop();
      };
      await audio.play();
    } catch (cause) {
      if (request === epoch.current) {
        stop();
        setError(cause);
      }
    }
  }
  const normalizedQuery = query.trim().toLowerCase();
  const filteredVoices = PLAYER_VOICES.filter((voice) => {
    if (genderFilter !== "all" && voice.gender !== genderFilter) return false;
    if (!normalizedQuery) return true;
    const trait = "trait" in voice ? voice.trait.toLowerCase() : "";
    return (
      voice.name.toLowerCase().includes(normalizedQuery)
      || voice.gender.includes(normalizedQuery)
      || trait.includes(normalizedQuery)
    );
  });
  return (
    <div ref={root} className={styles.voice}>
      <label htmlFor={id}>Voice</label>
      <button
        ref={trigger}
        id={id}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-controls={id + "-options"}
        onClick={() => {
          stop();
          setOpen(!open);
        }}
      >
        <span>
          {selectedVoice
            ? `${selectedVoice.name} · ${selectedVoice.gender === "male" ? "Male" : "Female"}${"trait" in selectedVoice ? ` · ${selectedVoice.trait}` : ""}`
            : "Automatic"}
        </span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="m5 8 5 5 5-5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open && (
        <div
          id={id + "-options"}
          className={styles.voiceMenu}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              stop();
              setOpen(false);
            }
          }}
        >
          <input
            aria-label="Find a voice"
            placeholder="Find a voice or style…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className={styles.voiceFilters} role="group" aria-label="Filter voices by gender">
            {(["all", "female", "male"] as const).map((filter) => (
              <button
                key={filter}
                type="button"
                aria-pressed={genderFilter === filter}
                className={genderFilter === filter ? styles.voiceFilterActive : undefined}
                onClick={() => setGenderFilter(filter)}
              >
                {filter === "all" ? "All" : filter === "female" ? "Female" : "Male"}
              </button>
            ))}
          </div>
          {allowAutomatic && (
            <button
              type="button"
              onClick={() => {
                stop();
                onChange(null);
                setOpen(false);
              }}
            >
              Automatic
            </button>
          )}
          {filteredVoices.map((voice) => (
            <div key={voice.id} className={styles.voiceOption}>
              <button
                type="button"
                aria-pressed={value === voice.id}
                onClick={() => {
                  stop();
                  onChange(voice.id);
                  setOpen(false);
                }}
              >
                <span>{voice.name}</span>
                <span className={styles.voiceGender}>
                  {voice.gender === "male" ? "Male" : "Female"}
                  {"trait" in voice ? ` · ${voice.trait}` : ""}
                </span>
              </button>
              <button
                type="button"
                className={styles.voicePlayButton}
                aria-label={`${playing === voice.id ? "Stop" : "Play"} ${voice.name}`}
                title={playing === voice.id ? "Stop" : "Play"}
                onClick={() => void audition(voice.id)}
              >
                {playing === voice.id ? (
                  <svg width="28" height="28" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <rect x="3" y="3" width="10" height="10" rx="1.5" />
                  </svg>
                ) : (
                  <svg width="28" height="28" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <path d="M4.5 2.75a.75.75 0 0 1 1.13-.65l8 4.75a.75.75 0 0 1 0 1.3l-8 4.75A.75.75 0 0 1 4.5 12.25v-9.5Z" />
                  </svg>
                )}
              </button>
            </div>
          ))}
          <p className={styles.hint}>
            “Every promise matters. Let&apos;s see who keeps theirs.”
          </p>
          {error && <AgentIssueNotice issue={error} />}
        </div>
      )}
    </div>
  );
}
