import { Composition, registerRoot, getInputProps } from "remotion";
import { ReplayFrame } from "./frame";
import type { ReplayManifest } from "../../lib/replay-export/manifest";
import { PuzzlerMovie, type PuzzlerMovieProps } from "../../components/games/puzzler/puzzler-movie";
export type PuzzlerRenderInput = { puzzler: PuzzlerMovieProps; width: number; height: number; fps: number; durationInFrames: number };
registerRoot(() => {
  const input = getInputProps<Partial<PuzzlerRenderInput>>();
  if (input.puzzler) return <Composition id="PuzzlerReplay" component={PuzzlerMovie} width={input.width ?? 1280} height={input.height ?? 720} fps={input.fps ?? 30} durationInFrames={input.durationInFrames ?? 1} defaultProps={input.puzzler} />;
  return (
  <Composition
    id="HouseReplay"
    component={ReplayFrame}
    width={1920}
    height={1080}
    fps={30}
    durationInFrames={1}
    defaultProps={getInputProps<{
      manifest: ReplayManifest;
      prepare?: boolean;
    }>()}
    calculateMetadata={({
      props,
    }: {
      props: { manifest: ReplayManifest; prepare?: boolean };
    }) => ({
      width: props.manifest.width,
      height: props.manifest.height,
      fps: props.manifest.fps,
      durationInFrames: props.prepare
        ? props.manifest.cues.length * 2
        : props.manifest.range.untilFrame - props.manifest.range.fromFrame,
    })}
  />
); });
