/** Browser fixture uses the same player adapter mounted by watch and both Studio modes. */
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import type { PlayerRef } from "@remotion/player";
import { PuzzlerPlayer } from "../components/games/puzzler/puzzler-player";
import type { PuzzlerSource } from "../lib/puzzler-api";
import {setApiBase} from "../lib/api";

declare global { interface Window { puzzlerSeek: (frame: number) => void; puzzlerReplace: (input: ProofInput) => void; puzzlerState: () => {frame: number | undefined; playing: boolean | undefined; visibility: string} } }
type ProofInput = { source: PuzzlerSource; selectedIds?: string[]; width: number; height: number; apiOrigin: string; controls?: boolean };
function ProofFrame({ initial }: { initial: ProofInput }) {
  const [input, setInput] = useState(initial);
  const ref = useRef<PlayerRef>(null);
  useEffect(() => { window.puzzlerSeek = frame => { if (!ref.current) throw new Error("Player not mounted"); ref.current.seekTo(frame); }; window.puzzlerReplace = setInput; window.puzzlerState = () => ({frame:ref.current?.getCurrentFrame(),playing:ref.current?.isPlaying(),visibility:document.visibilityState}); }, []);
  return <div data-puzzler-surface={new URLSearchParams(location.search).get("surface")} style={{ width: input.width, height: input.height }}><PuzzlerPlayer {...input} audioManifest={null} playerRef={ref} controls={input.controls ?? false} /></div>;
}
void fetch("/case.json").then(response => response.json()).then((input: ProofInput) => {setApiBase(input.apiOrigin); localStorage.setItem("influence_session", "synthetic-proof-only"); createRoot(document.getElementById("root")!).render(<ProofFrame initial={input} />);});
