import { attachGeneratedAudio } from "../lib/replay-export/generated-audio";
import {orderCloudReplay} from "../lib/replay-export/cloud";
import {rendererProvenance} from "../lib/replay-export/provenance";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import { prepareReplayBundle } from "../lib/replay-export/prepare";
import { renderReplay } from "../lib/replay-export/render";
import { parseArgs } from "node:util";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { buildPuzzlerExportCues } from "../components/games/puzzler/puzzler-cues";
import {loadProductionReplaySource,type ProductionSnapshot} from "../lib/replay-export/production-source";
import {bindInfluenceProductionPresentation,bindWerewolfProductionPresentation} from "../lib/replay-export/production-presentation";
import {compilePresentation,type PresentationMoment} from "../lib/replay-export/presentation";
import type {ExportCue} from "../lib/replay-export/cues";
import {parseTimingProfile} from "../lib/replay-export/timing";
import {selectProductionMoments,resolveProductionMomentIds} from "@influence/engine/production-moments";
import {decodeProductionExport,stableProductionJson,type ProductionExportDescriptor} from "@influence/engine/production-moments/export";
import { resolveCliApiSession } from "@influence/engine/cli-api-session";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import {
  REPLAY_EXPORT_CLI_OPTIONS,
  assertNoFetchOnlyFlagsWithoutFetch,
  fetchAndFreezeProductionSelection,
  parseFetchSelectionCliOptions,
  saveProductionSelectionFile,
} from "../lib/replay-export/fetch-selection";
import {
  ReplayAssets,
  bundlePath,
  fetchReplay,
  sha256,
  snapshotStageArt,
} from "../lib/replay-export/assets";
import { attachSpeech } from "../lib/replay-export/speech";
import {
  clampPresentationRange,
  validateManifest,
  type ReplayManifest,
} from "../lib/replay-export/manifest";
const webRoot = resolve(import.meta.dir, "../.."),
  repoRoot = resolve(webRoot, "../..");
const resolveInput = (path: string) =>
  resolve(process.env.REPLAY_EXPORT_CWD ?? process.cwd(), path);
const options = REPLAY_EXPORT_CLI_OPTIONS;
async function main() {
  const { values: args, positionals } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options,
    allowPositionals: true,
    strict: true,
  });
  if (args.help) {
    console.log(`Export a completed House replay locally, or freeze/download a Studio selection JSON.
Usage: bun run replay:export -- <slug> --output <file.mp4> [options]
       bun run replay:export -- <slug> --fetch-selection <file.json> [options]
       bun run replay:export -- <slug> --fetch-selection <file.json> --output <file.mp4> [options]
       bun run replay:export -- --selection "$HOME/Downloads/<slug>-selection.json" --output .renders/<slug>.mp4
       bun run replay:export -- --bundle <directory> --output <file.mp4>
--api-base-url URL       API origin (default http://127.0.0.1:3000)
--web-base-url URL       House sign-in origin (default http://localhost:3001)
--audience public|mystery|omniscient  Werewolf (default mystery) or Puzzler (default public)
--thinking off|on|smart  Default off; smart requires --fetch-selection (label.smart thinking)
--selection FILE         Frozen Studio selection; uses its exact IDs and presentation settings
--fetch-selection FILE   Freeze and save <slug>-selection.json from the API (optional --output to chain export)
--thinking-labels LIST   Comma-separated thinking labels (smart,fourth_wall,mistake); requires --fetch-selection
--speech all|none        Speech policy override; requires --fetch-selection
--speech-labels LIST     Comma-separated speech labels (smart,mistake,aggressive); requires --fetch-selection
--base full|empty        Recipe baseline (default full); requires --fetch-selection
--tag KEY=VALUE          Tag filter predicate (repeatable, cannot mix with recipe flags); requires --fetch-selection
--include-id ID          Pin moment ID into recipe (repeatable or comma-separated); requires --fetch-selection
--exclude-id ID          Exclude moment ID from recipe (repeatable or comma-separated); requires --fetch-selection
--exclude-label LABEL    Exclude moments with label (smart,fourth_wall,mistake,aggressive); requires --fetch-selection
--opening on|off         Include/exclude opening moment; requires --fetch-selection
--result on|off          Include/exclude result moment; requires --fetch-selection
--board-mode auto|show|hide  Puzzler board mode (default auto); requires --fetch-selection
--title TEXT             Custom episode title for frozen selection copy; requires --fetch-selection
--timing FILE            JSON presentation adjustments
--speech-manifest FILE   Existing recorded messages, never generated
--music on|off           Default on; --volume 0..1 (default 0.3)
--width N --height N --fps N   Default 1920x1080 at 30fps
--reduced-motion        Explicit output motion preference
--from-cue KEY --until-cue KEY  Inclusive/exclusive cue range
--from-frame N --until-frame N  Inclusive/exclusive frame range (clamped to timeline; frozen with --fetch-selection)
--inspect               Prepare the sibling .bundle and print cue IDs
--cloud --request-key KEY  Upload a selected bundle and order a cloud render
--overwrite             Replace output/selection; with a slug, freshly prepare its bundle too
Production reads reuse a cached Producer session; browser sign-in opens when needed.
INFLUENCE_API_SESSION_TOKEN supplies an explicit session for unattended local tooling.
Run these commands from the influence-game repository root.
Paths are relative to the invoking directory. --bundle uses frozen settings.
Use the actual downloaded filename for --selection if your browser renamed or moved it.`);
    return;
  }
  assertNoFetchOnlyFlagsWithoutFetch(args);
  const fetchOptions = args["fetch-selection"] !== undefined
    ? parseFetchSelectionCliOptions(args, positionals)
    : null;
  if (!fetchOptions && (!args.output || !args.output.endsWith(".mp4")))
    throw new Error("--output requires an .mp4 path");
  if (!fetchOptions && args.cloud && (!args.selection || !args["request-key"] || args.inspect))
    throw new Error("Cloud rendering requires --selection and --request-key, without --inspect");
  if ((args["from-cue"] && args["from-frame"]) || (args["until-cue"] && args["until-frame"]))
    throw new Error("Specify either --from-cue/--until-cue or --from-frame/--until-frame, not both");
  const parseFrameFlag = (name: "from-frame" | "until-frame") => {
    const raw = args[name];
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0)
      throw new Error(`--${name} must be a non-negative integer`);
    return parsed;
  };
  const cliFromFrame = parseFrameFlag("from-frame");
  const cliUntilFrame = parseFrameFlag("until-frame");
  const hasCliRange = fetchOptions
    ? Boolean(args["from-cue"] || args["until-cue"])
    : Boolean(args["from-cue"] || args["until-cue"] || cliFromFrame !== undefined || cliUntilFrame !== undefined);
  if (
    !fetchOptions &&
    (args.bundle
      ? positionals.length ||
        Object.keys(args).some(
          (key) =>
            ![
              "bundle",
              "output",
              "overwrite",
              "inspect",
              "from-cue",
              "until-cue",
              "from-frame",
              "until-frame",
              ...(args.cloud?["selection","cloud","request-key","api-base-url","web-base-url"]:[]),
            ].includes(key),
        )
      : args.selection ? positionals.length > 1 || Object.keys(args).some(key => !["selection","output","overwrite","inspect","api-base-url","web-base-url","speech-manifest","cloud","request-key","from-cue","until-cue","from-frame","until-frame"].includes(key)) : positionals.length !== 1)
  )
    throw new Error("Supply one game OR --bundle; bundle settings are frozen");
  if(args.bundle&&args.selection&&!args.cloud)throw new Error("A bundle and selection can only be combined for a cloud order");
  let descriptor: ProductionExportDescriptor | null = args.selection
    ? decodeProductionExport(JSON.parse(await readFile(resolveInput(args.selection),"utf8")))
    : null;
  if (args.cloud && descriptor?.settings.range && hasCliRange)
    throw new Error("Frozen selection already defines a frame range; omit CLI range overrides for --cloud");
  if (descriptor) {
    const {hash,...frozen} = descriptor;
    if (hash !== `sha256:${sha256(stableProductionJson(frozen))}`) throw new Error("Frozen selection checksum mismatch");
    if (!descriptor.momentIds.length) throw new Error("Selected cut is empty; tag moments before exporting");
    if (descriptor.recordings.some(recording => !recording.versionId) && !args["speech-manifest"]) throw new Error("This frozen cut requires its local --speech-manifest and audio files");
    if (!descriptor.recordings.length && args["speech-manifest"]) throw new Error("Import recordings into the studio before freezing this cut");
  }
  const fetchSelectionTarget = fetchOptions ? resolveInput(fetchOptions.fetchSelectionPath) : null;
  if (fetchSelectionTarget && !args.overwrite && (await Bun.file(fetchSelectionTarget).exists()))
    throw new Error("Selection output exists; choose another path or --overwrite");
  const output = args.output ? resolveInput(args.output) : null;
  if (fetchSelectionTarget && output && !args.bundle) {
    const plannedBundleDir = output.replace(/\.mp4$/, ".bundle");
    const isInsideOrEqual = (parentDir: string, candidatePath: string): boolean => {
      const rel = relative(parentDir, candidatePath);
      return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
    };
    const isErrnoWithCode = (error: unknown, codes: readonly string[]): boolean =>
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "string" &&
      codes.includes((error as { code: string }).code);
    const resolveCanonicalPath = async (targetPath: string, rejectDanglingLeaf: boolean): Promise<string> => {
      const absolute = resolve(targetPath);
      const trailingSegments: string[] = [];
      let current = absolute;
      while (true) {
        try {
          const canonical = await realpath(current);
          return trailingSegments.length > 0 ? join(canonical, ...trailingSegments.reverse()) : canonical;
        } catch (error) {
          if (!isErrnoWithCode(error, ["ENOENT", "ENOTDIR"])) {
            throw error;
          }
          if (rejectDanglingLeaf && current === absolute) {
            try {
              const leafStat = await lstat(current);
              if (leafStat.isSymbolicLink()) {
                throw new Error("Selection output path cannot be a dangling symlink");
              }
            } catch (lstatError) {
              if (!isErrnoWithCode(lstatError, ["ENOENT", "ENOTDIR"])) {
                throw lstatError;
              }
            }
          }
          const parent = dirname(current);
          if (parent === current) {
            return absolute;
          }
          trailingSegments.push(basename(current));
          current = parent;
        }
      }
    };
    const [canonicalSelection, canonicalBundleDir] = await Promise.all([
      resolveCanonicalPath(fetchSelectionTarget, true),
      resolveCanonicalPath(plannedBundleDir, false),
    ]);
    const selectionAbs = resolve(fetchSelectionTarget);
    const bundleAbs = resolve(plannedBundleDir);
    let traversesBundle =
      isInsideOrEqual(bundleAbs, selectionAbs) ||
      isInsideOrEqual(canonicalBundleDir, canonicalSelection);
    if (!traversesBundle) {
      // Check every existing prefix along the selection path so a symlinked parent
      // pointing into the bundle followed by an outward symlink is also rejected.
      let prefix = dirname(selectionAbs);
      while (true) {
        const canonicalPrefix = await resolveCanonicalPath(prefix, false);
        if (isInsideOrEqual(canonicalBundleDir, canonicalPrefix)) {
          traversesBundle = true;
          break;
        }
        const parent = dirname(prefix);
        if (parent === prefix) break;
        prefix = parent;
      }
    }
    if (traversesBundle) {
      throw new Error("Selection output path cannot be inside the replay .bundle directory being prepared");
    }
  }
  if (output && !args.overwrite && (await Bun.file(output).exists()))
    throw new Error("Output exists; choose another path or --overwrite");
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("Replay export cancelled"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    let cachedSessionToken: string | undefined;
    const resolveSession = async (api: URL) => {
      if (cachedSessionToken !== undefined) return cachedSessionToken;
      cachedSessionToken = await resolveCliApiSession({
        apiOrigin: api.origin,
        webOrigin: args["web-base-url"] ?? process.env.INFLUENCE_WEB_BASE_URL ?? "http://localhost:3001",
        requiredRoles: ["producer"],
        signal: abort.signal,
      });
      return cachedSessionToken;
    };
    if (fetchOptions && fetchSelectionTarget) {
      const api = new URL(args["api-base-url"] ?? "http://127.0.0.1:3000");
      if (api.username || api.password || api.search || api.pathname !== "/")
        throw new Error("API base must be an origin without credentials");
      const token = await resolveSession(api);
      console.log("Loading completed replay to freeze selection…");
      const read = async <T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T> => {
        const response = await fetchReplay(
          new URL(path, api),
          api,
          token,
          AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]),
          fetch,
          init,
        );
        return (await response.json()) as T;
      };
      const postSelection = async (gameId: string, body: Record<string, unknown>): Promise<unknown> => {
        const response = await fetch(
          new URL(`/api/admin/production/games/${encodeURIComponent(gameId)}/selection`, api),
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]),
            headers: {
              "Content-Type": "application/json",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
          },
        );
        if (!response.ok) {
          throw new Error(`Selection freeze failed (${response.status}): ${await response.text()}`);
        }
        return response.json();
      };
      const profile = parseTimingProfile(
        args.timing ? JSON.parse(await readFile(resolveInput(args.timing), "utf8")) : {},
      );
      const fetched = await fetchAndFreezeProductionSelection({
        gameIdOrSlug: fetchOptions.gameIdOrSlug,
        audience: fetchOptions.audience,
        recipe: fetchOptions.recipe,
        settings: {
          width: fetchOptions.width,
          height: fetchOptions.height,
          fps: fetchOptions.fps,
          music: fetchOptions.music,
          volume: fetchOptions.volume,
          reducedMotion: fetchOptions.reducedMotion,
          profile,
          ...(fetchOptions.boardMode !== undefined ? { boardMode: fetchOptions.boardMode } : {}),
          ...(fetchOptions.range !== undefined ? { range: fetchOptions.range } : {}),
        },
        title: fetchOptions.title,
        read,
        postSelection,
      });
      await saveProductionSelectionFile(fetchSelectionTarget, fetched.descriptor, !!args.overwrite);
      console.log(
        `Saved frozen selection (${fetched.descriptor.gameKind}, ${fetched.descriptor.momentIds.length} moments, ${fetched.descriptor.hash}) to ${fetchSelectionTarget}`,
      );
      if (!output) return;
      descriptor = fetched.descriptor;
    }
    if (!output) throw new Error("--output requires an .mp4 path");
    const bundleDir = args.bundle
      ? resolveInput(args.bundle)
      : output.replace(/\.mp4$/, ".bundle");
    let manifest: ReplayManifest;
    if (args.bundle) {
      manifest = JSON.parse(
        await readFile(join(bundleDir, "manifest.json"), "utf8"),
      );
      if (
        manifest.schema !== "house.replay-export" ||
        manifest.version !== 2 ||
        !manifest.cues.length ||
        manifest.timeline.length !== manifest.cues.length
      )
        throw new Error("Invalid or obsolete replay bundle; re-prepare it from the game");
      validateManifest(manifest);
      for (const [path, hash] of Object.entries(manifest.staticFiles))
        if (sha256(await readFile(bundlePath(bundleDir, path))) !== hash)
          throw new Error(`Stage art checksum mismatch: ${path}`);
      for (const asset of Object.values(manifest.assets))
        if (
          sha256(await readFile(bundlePath(bundleDir, asset.path))) !==
          asset.sha256
        )
          throw new Error(`Asset checksum mismatch: ${asset.path}`);
    } else {
      manifest = await prepareReplayBundle(bundleDir, !!args.overwrite, async (preparationDir) => {
        const number = (name: "width" | "height" | "fps", fallback: number) =>
          args[name] === undefined ? fallback : Number(args[name]);
        const width = descriptor?.settings.width ?? number("width", 1920),
          height = descriptor?.settings.height ?? number("height", 1080),
          fps = descriptor?.settings.fps ?? number("fps", 30);
        if (
          ![width, height].every(
            (value) =>
              Number.isSafeInteger(value) &&
              value >= 128 &&
              value <= 7680 &&
              value % 2 === 0,
          ) ||
          !Number.isSafeInteger(fps) ||
          fps < 1 ||
          fps > 120
        )
          throw new Error("Use even dimensions 128–7680 and integer FPS 1–120");
        if (!descriptor) {
          if (args.audience && !["mystery", "omniscient"].includes(args.audience))
            throw new Error("Invalid audience");
          if (
            (args.thinking && !["on", "off"].includes(args.thinking)) ||
            (args.music && !["on", "off"].includes(args.music))
          )
            throw new Error("thinking/music must be on or off");
        }

        const api = new URL(args["api-base-url"] ?? "http://127.0.0.1:3000");
        if (api.username || api.password || api.search || api.pathname !== "/")
          throw new Error("API base must be an origin without credentials");
        const token = await resolveSession(api);
        console.log("Loading completed replay…");
        const read = async <T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<T> => {
          const response = await fetchReplay(
            new URL(path, api),
            api,
            token,
            AbortSignal.any([abort.signal, AbortSignal.timeout(60000)]),
            fetch,
            init,
          );
          return (await response.json()) as T;
        };
        const entry = await read<{id:string;slug:string;gameKind:string}>(descriptor
          ? `/api/admin/production/games/${encodeURIComponent(descriptor.gameId)}`
          : `/api/game-entries/${encodeURIComponent(positionals[0]!)}`);
        if (!isOrdinaryGameKind(entry.gameKind) && entry.gameKind !== "puzzler") throw new Error("This exporter supports Influence, Werewolf, and Puzzler");
        if (descriptor && (entry.id !== descriptor.gameId || entry.gameKind !== descriptor.gameKind)) throw new Error("Frozen selection belongs to another game");
        if (descriptor && positionals[0] && positionals[0] !== entry.id && positionals[0] !== entry.slug) throw new Error("Frozen selection belongs to another game");
        const audience = descriptor?.audience ?? (entry.gameKind === "werewolf" ? args.audience as "mystery"|"omniscient"|undefined ?? "mystery" : entry.gameKind === "puzzler" ? (args.audience === "omniscient" ? "omniscient" : "public") : "public");
        if (entry.gameKind === "influence" && args.audience) throw new Error("--audience applies only to Werewolf and Puzzler");
        const thinking = descriptor ? typeof descriptor.sourceSnapshot.thinking === "boolean" ? descriptor.sourceSnapshot.thinking : descriptor.selection.thinking : args.thinking === "on";
        if (descriptor) {
          const response = await fetch(new URL(`/api/admin/production/games/${encodeURIComponent(entry.id)}/selection/validate`,api),{
            method:"POST",redirect:"error",signal:AbortSignal.any([abort.signal,AbortSignal.timeout(60000)]),
            headers:{"Content-Type":"application/json",...(token ? {Authorization:`Bearer ${token}`} : {})},body:JSON.stringify(descriptor)});
          if (!response.ok) throw new Error(`Selection authorization failed: ${response.status} ${await response.text()}`);
        }
        const loaded = await loadProductionReplaySource(read,{gameId:entry.id,gameKind:entry.gameKind as "influence"|"werewolf"|"puzzler",audience,thinking,
          snapshot:descriptor?.sourceSnapshot as ProductionSnapshot|undefined});
        if (loaded.status !== "completed") throw new Error("Export requires a completed game; paused snapshots are preview-only");
        const source = loaded.source;
        if (source.kind === "werewolf" && descriptor?.copy.title !== undefined) source.title = descriptor.copy.title;
        const moments = source.kind === "werewolf"
          ? await bindWerewolfProductionPresentation({source,catalog:loaded.catalog,provenance:loaded.provenance,thoughts:loaded.thoughts})
          : source.kind === "puzzler"
            ? (() => {
                const ids = loaded.catalog.moments.map((moment) => moment.id);
                const puzzlerCues = buildPuzzlerExportCues(source.puzzlerSource, {
                  selectedIds: ids,
                  thinking: false,
                  boardMode: descriptor?.settings.boardMode ?? "auto",
                });
                return loaded.catalog.moments.map((moment, index) => ({
                  id: moment.id,
                  segments: [{ ...puzzlerCues[index]!, momentId: moment.id }],
                }));
              })()
            : await bindInfluenceProductionPresentation({source,catalog:loaded.catalog,thoughts:loaded.acceptedThoughts});
        const selectedIds = descriptor ? resolveProductionMomentIds(loaded.catalog,descriptor.momentIds).map(moment => moment.id)
          : selectProductionMoments(loaded.catalog,{mode:"full",thinking:args.thinking === "on"}).map(moment => moment.id);
        if (descriptor) {
          const expectedIds = descriptor.momentIds;
          if (selectedIds.some((id,index) => id !== expectedIds[index])) throw new Error("Frozen IDs must preserve source order");
        }
        const selected = new Set(selectedIds),permittedSpeech = moments.flatMap(moment => moment.segments);
        let selectedMoments = moments.filter(moment => selected.has(moment.id));
        const assets = new ReplayAssets(
          preparationDir,
          join(webRoot, "public"),
          api,
          abort.signal,
          token,
        );
        if (args["speech-manifest"])
          await attachSpeech(resolveInput(args["speech-manifest"]),selectedMoments.flatMap(moment => moment.segments),assets,permittedSpeech,descriptor?.recordings);
        if (!args["speech-manifest"]) {
          let publication: PublishedAudioTrack | null;
          if (descriptor) {
            const response = await fetch(new URL(`/api/admin/production/games/${encodeURIComponent(entry.id)}/audio/versions`,api),{
              method:"POST",redirect:"error",signal:AbortSignal.any([abort.signal,AbortSignal.timeout(60000)]),
              headers:{"Content-Type":"application/json",...(token ? {Authorization:`Bearer ${token}`} : {})},
              body:JSON.stringify({audience,thinking,versionIds:descriptor.recordings.flatMap(recording => recording.versionId ? [recording.versionId] : [])})});
            if (!response.ok) throw new Error(`Frozen audio versions unavailable (${response.status}): ${await response.text()}`);
            publication = await response.json() as PublishedAudioTrack | null;
          } else publication = await read<PublishedAudioTrack | null>(`/api/admin/production/games/${encodeURIComponent(entry.id)}/audio/manifest?audience=${audience}&thinking=${thinking ? "on" : "off"}`);
          const attached = await attachGeneratedAudio({source:selectedMoments, selectedIds, publication, hash:sha256, frozen:descriptor?.recordings, signal:abort.signal,
            asset:async (clip, clipSignal) => {const key = await assets.cache(clip.url, false, {sha256:clip.sha256, durationMs:clip.durationMs}, clipSignal);return {...assets.table[key]!,path:key};}});
          selectedMoments = attached.source;
        }
        const profile = descriptor?.settings.profile ?? parseTimingProfile(args.timing ? JSON.parse(await readFile(resolveInput(args.timing),"utf8")) : {});
        const music = descriptor?.settings.music ?? args.music !== "off",volume = descriptor?.settings.volume ?? (args.volume === undefined ? .3 : Number(args.volume));
        const frozenMoments:PresentationMoment[] = [];
        for (const moment of selectedMoments) {
          const segments:ExportCue[] = [];
          for (const cue of moment.segments) segments.push(await assets.freeze({...cue,music:music ? cue.music : null}));
          frozenMoments.push({...moment,segments});
        }
        // Preserve the complete source ID namespace for legal overrides, without carrying omitted payload into preparation.
        const frozenById = new Map(frozenMoments.map(moment => [moment.id,moment]));
        const preparationSource = moments.map(moment => frozenById.get(moment.id) ?? {id:moment.id,segments:[]});
        const compiled = compilePresentation({source:preparationSource,selectedIds,profile,fps,assets:assets.table,music,volume,range:descriptor?.settings.range});
        const {cues,timeline,audio} = compiled;
        console.log(`Preparing media for ${cues.length} cues…`);
        const game =
          source.kind === "werewolf"
            ? {
                id: source.windows[0]!.gameId,
                slug: source.windows[0]!.slug,
                kind: source.kind,
                audience: source.windows[0]!.audience,
              }
            : source.kind === "puzzler"
              ? {
                  id: source.puzzlerSource.gameId,
                  slug: entry.slug,
                  kind: source.kind,
                  ...(audience !== "public" ? { audience } : {}),
                }
              : { id: source.game.id, slug: source.game.slug, kind: source.kind };
        const staticFiles = await snapshotStageArt(
          join(webRoot, "public"),
          preparationDir,
        );
        const boundary =
          source.kind === "werewolf"
            ? {
                cursor: source.windows[0]!.latestCursor,
                publicationCutoff: source.windows[0]!.publicationCutoff,
              }
            : source.kind === "puzzler"
              ? {
                  eventSequence: loaded.snapshot.throughEventSequence,
                  publicationCutoff: loaded.snapshot.publicationCutoff,
                }
              : {
                  eventSequence: source.frames.at(-1)?.sequence,
                  transcriptCount: source.messages.length,
                  publications: source.visual.publicationSnapshot,
                };
        const totalFrames = Math.ceil((audio.durationMs * fps) / 1000);
        const findPreparedCue = (key: string) => {
          const cue = timeline.find((entry) => entry.key === key);
          if (!cue) throw new Error(`Unknown cue: ${key}`);
          return cue.startFrame;
        };
        const preparedRange = (() => {
          const base = compiled.range ?? clampPresentationRange(totalFrames, descriptor?.settings.range);
          if (!hasCliRange) return base;
          const fromFrame = args["from-cue"] ? findPreparedCue(args["from-cue"]) : cliFromFrame ?? base.fromFrame;
          const untilFrame = args["until-cue"] ? findPreparedCue(args["until-cue"]) : cliUntilFrame ?? base.untilFrame;
          if (fromFrame >= untilFrame) throw new Error("Range must contain at least one frame");
          return clampPresentationRange(totalFrames, { fromFrame, untilFrame });
        })();
        const prepared: ReplayManifest = {
          schema: "house.replay-export",
          version: 2,
          game,
          width,
          height,
          fps,
          reducedMotion: descriptor?.settings.reducedMotion ?? Boolean(args["reduced-motion"]),
          thinking: cues.some(cue => cue.picture.kind === "thinking"),
          profile,
          cues,
          timeline,
          assets: assets.table,
          staticFiles,
          boundary:{...boundary,sourceHash:loaded.snapshot.sourceHash,...(descriptor && {selectionHash:descriptor.hash})},
          audio,
          range: preparedRange,
          ...await rendererProvenance(repoRoot),
        };
        validateManifest(prepared);
        abort.signal.throwIfAborted();
        await writeFile(
          join(preparationDir, "manifest.json"),
          JSON.stringify(prepared, null, 2),
        );
        return prepared;
      });
    }
    const find = (key: string) => {
      const cue = manifest.timeline.find((cue) => cue.key === key);
      if (!cue) throw new Error(`Unknown cue: ${key}`);
      return cue.startFrame;
    };
    const totalFrames = Math.ceil((manifest.audio.durationMs * manifest.fps) / 1000);
    const baseRange = clampPresentationRange(totalFrames, descriptor?.settings.range ?? manifest.range);
    const resolvedRange = (() => {
      if (!hasCliRange) return baseRange;
      const fromFrame = args["from-cue"] ? find(args["from-cue"]) : cliFromFrame ?? baseRange.fromFrame;
      const untilFrame = args["until-cue"] ? find(args["until-cue"]) : cliUntilFrame ?? baseRange.untilFrame;
      if (fromFrame >= untilFrame) throw new Error("Range must contain at least one frame");
      return clampPresentationRange(totalFrames, { fromFrame, untilFrame });
    })();
    manifest = {
      ...manifest,
      range: resolvedRange,
    };
    console.log(
      `${manifest.game.kind}: ${manifest.cues.length} cues, ${Object.keys(manifest.assets).length} assets, ${((manifest.range.untilFrame - manifest.range.fromFrame) / manifest.fps).toFixed(2)}s at ${manifest.width}×${manifest.height}/${manifest.fps}fps`,
    );
    if (manifest.boundary.selectionHash) console.log(`Frozen selection: ${manifest.boundary.selectionHash}`);
    if(args.cloud) {
      if(!descriptor||!args["request-key"])throw new Error("Cloud rendering requires --selection and a stable --request-key");
      const api=new URL(args["api-base-url"] ?? "http://127.0.0.1:3000");
      const token=await resolveSession(api);
      const job=await orderCloudReplay({api,token,descriptor,bundleDir,requestKey:args["request-key"],signal:abort.signal});
      console.log(`Cloud render ${job.id}: ${job.state}. Status: ${api.origin}/api/admin/renders/${job.id}`);
      return;
    }
    if (args.inspect) {
      for (const [index, cue] of manifest.cues.entries())
        console.log(
          JSON.stringify({
            key: cue.timing.key,
            seconds:
              (manifest.timeline[index]!.endMs -
                manifest.timeline[index]!.startMs) /
              1000,
            source: cue.source,
            voice: !!cue.timing.recording,
            ...(cue.speech
              ? {
                  messageId: cue.speech.messageId,
                  speakerId: cue.speech.speakerId,
                  textHash: sha256(cue.speech.text),
                }
              : {}),
          }),
        );
      console.log(`Bundle: ${bundleDir}`);
      return;
    }
    await renderReplay(
      manifest,
      bundleDir,
      output,
      !!args.overwrite,
      abort.signal,
    );
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
