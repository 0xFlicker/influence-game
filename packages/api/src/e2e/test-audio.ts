/** Four silent MPEG-1 Layer 3 frames give Chromium about 104 ms of decodable audio. */
export function buildSilentMp3Bytes(frameCount = 4): Uint8Array {
  const frameSize = 417;
  const out = new Uint8Array(frameSize * frameCount);
  for (let i = 0; i < frameCount; i++) {
    const offset = i * frameSize;
    out[offset] = 0xff;
    out[offset + 1] = 0xfb;
    out[offset + 2] = 0x90;
    out[offset + 3] = 0x00;
  }
  return out;
}
