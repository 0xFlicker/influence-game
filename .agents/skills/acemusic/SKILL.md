---
name: acemusic
description: Generates full songs (48 kHz stereo, up to 10 minutes) on the local machine with ACE Music V1 Flash, from a text description and optional lyrics, through the `acemusic` command line. Also covers an existing song (keeps its melody and chords, changes style and voice), regenerates a song from a point, and manages the local song library (upload, list, show, export, edit). Use when the user asks to make, compose, generate or cover a song or instrumental, or to manage ACE Music songs. Not for editing existing audio files (mixing, trimming, effects), speech or text to speech.
metadata:
  version: "0.1.0"
  repository: https://github.com/ACE-Music/ACE-Music-V1-Flash
---

# ACE Music: make songs with the `acemusic` command

`acemusic` is a client of a local service that keeps the music models loaded, as `ollama` is. `service start` explicitly starts in the background and waits for ready models. `run` and `resume` can start the local service automatically; `ps`, `pause`, `stop` and `service stop` never start it. Built-in examples work offline. The first start loads the models (tens of seconds to minutes). Results go to standard output, progress to standard error, and `--json` prints one JSON result. Operational failures exit with 1 and print `Error: …` on standard error; argument errors exit with 2.

## Before the first song

Python 3.12+. Apple silicon Mac (MLX), Linux with an NVIDIA or AMD GPU, Windows with an NVIDIA GPU (PyTorch and vLLM) or with an AMD GPU (the captured-graph runtime with ROCm PyTorch), the C++ backend, or the portable Transformers baseline (`--lm-backend transformers`) on any device Transformers supports. About 13 GB of model files. Covers also need SheetSage2, installed separately.

1. Check the command: `acemusic --version`. If it is missing, install the native CLI or desktop distribution; installing the Python package alone does not install the command. Developers can build it with `cargo build --release --locked`. See the repository README and [service setup](references/service.md).
2. Check the service and models: `acemusic ps --json`. `"readiness": "ready"` means songs can start; `"running": false` means the next generation will start the local service. If loading fails, read `~/.config/acemusic/service.log`.
3. Model and audio directories follow command-line options (`service start --models DIR --out DIR`, or foreground `serve`), saved settings, then defaults. A source checkout defaults to `models/` and `outputs/`; a package installation uses `~/.local/share/acemusic/`. Without weights the service cannot generate; model downloads are not part of installation yet.

For model selection, precision, ports, startup failures or memory use, read [Service guide](references/service.md). `serve` accepts individual `--target`, `--drafter`, `--dit` and `--decoder` paths; `run` uses the already running service's models. Check an existing service before starting another: separate services load separate model copies. Installing this skill supplies instructions, not the CLI or weights.

The installed `acemusic` executable and its `serve` command are Rust. Python remains responsible for models, hyperparameters and audio computation. The service stores records in JSON/JSONL files; it requires no database. Read [service setup](references/service.md) for model selection, interpreter discovery and recovery. Installing this skill supplies instructions; install the program and model dependencies separately. Building the native program requires Rust; users of prebuilt clients do not need it. `acemusic setup` uses an existing compatible uv or installs a private copy, then prepares the shared Python environment without loading models. The desktop uses the same setup code. First setup needs network access; models are supplied separately. It installs the NVIDIA CUDA environment, so on an AMD GPU it stops and names `ACEMUSIC_PYTHON` instead: that machine needs a hand-made ROCm environment (the repository README's *AMD GPU on Windows* section for Windows, the ROCm vLLM commands for Linux).

## Make a song

```sh
acemusic run "warm indie folk, fingerpicked acoustic guitar, soft female vocal, 96 BPM" \
  --lyrics-file lyrics.txt --duration 180 -o folk.flac --json
```

- The description is style, instruments, mood, voice and tempo. Lyrics use section tags such as `[Verse]`, `[Chorus]`, `[Bridge]`; leave them out for an instrumental.
- `--duration` sets the target in seconds. Values over 600 use 600. Without it the model chooses. The model may end a song a little earlier than asked.
- `-o` sets the file and its format (`.flac`, `.mp3`, `.wav`). Without `-o`, a redirected standard output receives the audio itself (`acemusic run "…" > song.flac`); on a terminal the file is named after the song.
- Short of ideas, or the user wants a demo: `acemusic examples` lists 200 example prompts (`--language ja`, `--style jazz`), and `acemusic run --example 042 -o demo.flac` uses one; a description or lyrics given as well replace the example's.
- Prompts the user keeps: `acemusic prompt save "description" --lyrics-file words.txt --name "…"` saves one (the page's prompt library shows it too), `acemusic examples --mine` lists them, `acemusic run --example m1a2b3c` uses one, `acemusic prompt rm m1a2b3c` deletes it.
- `--seed N` sets the sampling seed. Reproduction also depends on model weights, backend, precision and concurrency; a concurrent group does not reproduce each song's standalone token sequence. `--abc` writes a musical score (ABC notation) before the music.
- When a song has a score, saving audio also saves a same-named `.abc` file. Use `--score-format midi` or `--score-format musicxml` for another format, or `--score-output FILE` for a separate path. These options select export format; keep `--abc` when requesting score generation. MIDI/MusicXML need optional converters; see [Score exports](references/workflows.md#score-exports).
- The `--json` result has `id`, `title`, `seconds`, `file`, `format`, `plan` (the tempo, key, metre and duration the model planned) and `seed`. Keep the `id` for follow-up commands; an id prefix of 8 characters or the song's exact title also works.
- When a score file is saved, the result also has `score_file` and `score_format`. Give the user both paths. No score fields are added when the song has no score.

Generation time depends on the device, precision, score and rendering mode. Use the measured configurations in the repository's backend guide when estimating a wait.

## Cover a song

A cover keeps the melody and chords of a song and makes everything else new. It needs SheetSage2, which turns audio into a score. Check it with `acemusic sheetsage2`; when it is not installed the command prints the install steps. The user must request access to two Hugging Face models and accept their non-commercial licence, so leave that step to them.

```sh
acemusic run "jazz trio, upright bass, brushed drums, smoky male vocal" --cover original.mp3 -o jazz.flac --json
```

`--cover` takes an audio file (it is uploaded to the library first) or a library song. The cover is as long as the original and takes the original's lyrics when no lyrics are given. To follow a score you already have, use `--score song.abc` instead.

## Change or reuse songs

| Task | Command |
| --- | --- |
| List the library | `acemusic list --json` (`--limit 0` for all) |
| Details, plan, lyrics, score | `acemusic show ID --json`, or `--lyrics`, `--score`, `--caption` |
| A song's score (transcribed when it has none) | `acemusic score ID -o song.abc` |
| Export MIDI or MusicXML | `acemusic score ID -o song.mid`, or `-o song.musicxml` |
| Keep the first 30 s, write the rest again | `acemusic retake ID --at 30 -o new.flac` |
| Save audio again, another format | `acemusic export ID -o song.mp3` |
| Add an audio file to the library | `acemusic upload song.mp3 --json` (title and lyrics come from its tags) |
| Write an uploaded song's description or lyrics | `acemusic edit ID --description "…" --lyrics-file words.txt` |
| Pause, continue, stop the current song | `acemusic pause`, `acemusic resume ID -o song.flac`, `acemusic stop` |
| What the service is doing | `acemusic ps --json` |
| Benchmark four songs on the selected backend | `acemusic profile --json -o report.json` |
| Compare precision, streaming and AR concurrency on the selected backend | `acemusic profile --full --json` |
| Retrieve or compare benchmark reports | `acemusic profile --list` or `acemusic profile --show latest --compare ID --json` |
| Read the measured M5 Max reference or export a full report | `acemusic profile --show reference` or `acemusic profile --show latest -o report.md` |
| Shut down the service and release its models | `acemusic service stop --json` |

Songs are generated one at a time unless they ask for `--concurrency N` (2–4): queued new songs with the same concurrency and sampling settings can then be generated together (on Apple silicon and with the vLLM language model on Linux GPUs). This option permits grouping with other requests; it does not create N songs. A `run` waits its turn otherwise. Give a song ID to pause or stop a specific concurrent song. Songs stay in the library, also shown by the web page at the service's address (default http://127.0.0.1:23765).

`stop` stops a song; it leaves the service and models loaded. Use `service stop` when the user wants to close the service or release model memory; it targets the service selected by `ACEMUSIC_HOST`. It requests graceful cleanup and waits for the service to stop answering. While `run` occupies a terminal, use `pause ID` / `stop ID` from another terminal or an agent/script. The web buttons use the same per-song HTTP endpoints. Ctrl-C during `run` exits the client with 130 and stops its song. Read [Service guide](references/service.md) for service shutdown and timeouts.

For scripted output, use an explicit audio path with `--json`; do not mix binary audio and JSON on stdout. Read [Workflows](references/workflows.md) for result handling, partial exports, resume and retake.

## When something fails

- `Error: could not reach the ACE Music service`: `ACEMUSIC_HOST` points at another machine that is not running `acemusic serve`.
- `The service could not load its models`: read `~/.config/acemusic/service.log`; usually a missing `models/` folder or not enough memory.
- `A cover needs SheetSage2`: follow the printed steps; the user installs it.
- A song paused by someone else ends `run` with exit code 1 and a `resume` hint. A stopped song ends it with an `export` hint for the partial audio.

## More

- Model selection, service lifecycle, settings and troubleshooting: [references/service.md](references/service.md)
- Generation, covers, control and script output contracts: [references/workflows.md](references/workflows.md)
- Every command and option: [references/cli.md](references/cli.md)
- The HTTP API the command uses, for programs that talk to the service directly: [references/http-api.md](references/http-api.md)
