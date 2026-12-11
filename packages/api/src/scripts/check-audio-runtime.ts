import { measureAudio, transcodeAudioToMp3 } from "../services/audio-provider.js";

// Exercise both WAV->MP3 transcoding (Gemini TTS) and MP3 probing (xAI + Gemini) without providers or a database.
const wavFixture = Bun.spawnSync([
  "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.25",
  "-ar", "24000", "-ac", "1", "-f", "wav", "pipe:1",
], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
if (wavFixture.exitCode !== 0) {
  throw new Error(`Audio WAV fixture failed: ${new TextDecoder().decode(wavFixture.stderr)}`);
}
const mp3Bytes = await transcodeAudioToMp3(wavFixture.stdout, "audio/wav", 24000);
const durationMs = await measureAudio(mp3Bytes);
// MP3 encoder padding makes the measured duration slightly longer than 250 ms.
if (durationMs < 250 || durationMs > 500) {
  throw new Error(`Audio runtime returned unexpected duration: ${durationMs} ms`);
}
console.log(`Audio runtime verified: WAV->MP3 transcoded and measured at ${durationMs.toFixed(1)} ms`);
