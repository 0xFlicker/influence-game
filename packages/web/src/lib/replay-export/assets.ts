import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { spawn } from "node:child_process";
import { resolvePublicMediaUrl } from "../public-media-delivery";

export const sha256 = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export interface TrustedAudioMetadata {
  sha256: string;
  durationMs: number;
  sampleRate?: number;
}

const MPEG1_BITRATES = [
  null,
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0], // Layer III
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0], // Layer II
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0], // Layer I
] as const;

const MPEG2_BITRATES = [
  null,
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0], // Layer III
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0], // Layer II
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0], // Layer I
] as const;

const MPEG_SAMPLE_RATES: Record<number, readonly [number, number, number]> = {
  0: [11025, 12000, 8000], // MPEG 2.5
  2: [22050, 24000, 16000], // MPEG 2
  3: [44100, 48000, 32000], // MPEG 1
};

interface ParsedMpegFrame {
  frameLen: number;
  samples: number;
  sampleRate: number;
  versionBits: number;
  channelMode: number;
  hasCrc: boolean;
}

function parseMpegFrame(bytes: Uint8Array, offset: number): ParsedMpegFrame | null {
  if (offset < 0 || offset + 4 > bytes.byteLength) return null;
  const b0 = bytes[offset]!;
  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  const b3 = bytes[offset + 3]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const hasCrc = (b1 & 0x01) === 0;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03;
  if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 0x0f || sampleRateIdx === 3) {
    return null;
  }
  const rateTable = versionBits === 3 ? MPEG1_BITRATES[layerBits] : MPEG2_BITRATES[layerBits];
  const sampleRates = MPEG_SAMPLE_RATES[versionBits];
  if (!rateTable || !sampleRates) return null;
  const bitrateBps = rateTable[bitrateIdx]! * 1000;
  const sampleRate = sampleRates[sampleRateIdx]!;
  if (!bitrateBps || !sampleRate) return null;
  if (layerBits === 3) {
    return {
      frameLen: Math.floor((12 * bitrateBps) / sampleRate + padding) * 4,
      samples: 384,
      sampleRate,
      versionBits,
      channelMode,
      hasCrc,
    };
  }
  const slotFactor = layerBits === 1 && versionBits !== 3 ? 72 : 144;
  return {
    frameLen: Math.floor((slotFactor * bitrateBps) / sampleRate) + padding,
    samples: layerBits === 1 && versionBits !== 3 ? 576 : 1152,
    sampleRate,
    versionBits,
    channelMode,
    hasCrc,
  };
}

function durationMatchesExpected(parsedMs: number, expectedDurationMs?: number, maxDriftMs = 45): boolean {
  if (expectedDurationMs === undefined) return true;
  if (!Number.isFinite(parsedMs) || parsedMs <= 0 || !Number.isFinite(expectedDurationMs) || expectedDurationMs <= 0) {
    return false;
  }
  return Math.abs(parsedMs - expectedDurationMs) <= maxDriftMs;
}

type AudioContainerVerdict = "valid" | "corrupt" | "unsupported";

function readMpegVbrHeader(
  bytes: Uint8Array,
  view: DataView,
  frameStart: number,
  frame: ParsedMpegFrame,
): { kind: "xing_info" | "vbri"; declaredFrames: number | null; declaredBytes: number | null } | null {
  const frameEnd = frameStart + frame.frameLen;
  const sideInfo = frame.versionBits === 3
    ? (frame.channelMode === 3 ? 17 : 32)
    : (frame.channelMode === 3 ? 9 : 17);
  const xingOffset = frameStart + 4 + (frame.hasCrc ? 2 : 0) + sideInfo;
  if (xingOffset + 8 <= frameEnd) {
    const tag = String.fromCharCode(
      bytes[xingOffset]!,
      bytes[xingOffset + 1]!,
      bytes[xingOffset + 2]!,
      bytes[xingOffset + 3]!,
    );
    if (tag === "Xing" || tag === "Info") {
      const flags = view.getUint32(xingOffset + 4, false);
      let cursor = xingOffset + 8;
      let declaredFrames: number | null = null;
      let declaredBytes: number | null = null;
      if ((flags & 0x01) !== 0) {
        if (cursor + 4 > frameEnd) return null;
        declaredFrames = view.getUint32(cursor, false);
        cursor += 4;
      }
      if ((flags & 0x02) !== 0) {
        if (cursor + 4 > frameEnd) return null;
        declaredBytes = view.getUint32(cursor, false);
      }
      return { kind: "xing_info", declaredFrames, declaredBytes };
    }
  }
  const vbriOffset = frameStart + 4 + 32;
  if (vbriOffset + 18 <= frameEnd) {
    const tag = String.fromCharCode(
      bytes[vbriOffset]!,
      bytes[vbriOffset + 1]!,
      bytes[vbriOffset + 2]!,
      bytes[vbriOffset + 3]!,
    );
    if (tag === "VBRI") {
      return {
        kind: "vbri",
        declaredBytes: view.getUint32(vbriOffset + 10, false),
        declaredFrames: view.getUint32(vbriOffset + 14, false),
      };
    }
  }
  return null;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.byteLength) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function findTrailingApeTagStart(
  bytes: Uint8Array,
  view: DataView,
  endOffset: number,
  minStart: number,
): number | null {
  if (endOffset - 32 < minStart) return null;
  const footerStart = endOffset - 32;
  if (!matchesAscii(bytes, footerStart, "APETAGEX")) return null;
  const version = view.getUint32(footerStart + 8, true);
  if (version !== 2000 && version !== 1000) return null;
  const tagSize = view.getUint32(footerStart + 12, true);
  const itemCount = view.getUint32(footerStart + 16, true);
  const flags = view.getUint32(footerStart + 20, true);
  // Bit 29 set means header; trailing footer MUST have bit 29 clear.
  if (tagSize < 32 || (flags & 0x20000000) !== 0) return null;
  const hasHeader = version === 2000 && (flags & 0x80000000) !== 0;
  const tagStart = endOffset - tagSize - (hasHeader ? 32 : 0);
  if (tagStart < minStart) return null;
  if (hasHeader) {
    if (!matchesAscii(bytes, tagStart, "APETAGEX")) return null;
    if (
      view.getUint32(tagStart + 8, true) !== version ||
      view.getUint32(tagStart + 12, true) !== tagSize ||
      view.getUint32(tagStart + 16, true) !== itemCount ||
      (view.getUint32(tagStart + 20, true) & 0x20000000) === 0
    ) {
      return null;
    }
  }
  const itemsStart = tagStart + (hasHeader ? 32 : 0);
  let cursor = itemsStart;
  for (let i = 0; i < itemCount; i++) {
    if (cursor + 8 > footerStart) return null;
    const itemLen = view.getUint32(cursor, true);
    cursor += 8;
    let keyLen = 0;
    while (cursor < footerStart && bytes[cursor] !== 0) {
      const ch = bytes[cursor]!;
      if (ch < 0x20 || ch > 0x7e) return null;
      cursor++;
      keyLen++;
    }
    if (keyLen < 2 || cursor >= footerStart || bytes[cursor] !== 0) return null;
    cursor++;
    if (cursor + itemLen > footerStart) return null;
    cursor += itemLen;
  }
  return cursor === footerStart ? tagStart : null;
}

function inspectMpegAudioStream(
  bytes: Uint8Array,
  view: DataView,
  startOffset: number,
  expectedDurationMs?: number,
): AudioContainerVerdict {
  const len = bytes.byteLength;
  let offset = startOffset;
  let skippedZeros = 0;
  while (offset < len && bytes[offset] === 0 && skippedZeros < 32) {
    offset++;
    skippedZeros++;
  }
  const audioStart = offset;
  // Identify structurally valid trailing ID3v1 and/or APEv2 metadata boundaries so complete
  // streams carrying trailing tags stop cleanly without misclassifying metadata as truncation.
  const id3v1Start =
    len - 128 >= audioStart && matchesAscii(bytes, len - 128, "TAG") ? len - 128 : null;
  const apeBeforeId3Start =
    id3v1Start !== null ? findTrailingApeTagStart(bytes, view, id3v1Start, audioStart) : null;
  const apeAtEofStart = findTrailingApeTagStart(bytes, view, len, audioStart);
  const validTrailingTagStarts = new Set<number>();
  if (id3v1Start !== null) validTrailingTagStarts.add(id3v1Start);
  if (apeBeforeId3Start !== null) validTrailingTagStarts.add(apeBeforeId3Start);
  if (apeAtEofStart !== null) validTrailingTagStarts.add(apeAtEofStart);

  let frames = 0;
  let totalDurationMs = 0;
  let firstFrameDurationMs = 0;
  let vbrHeader: { kind: "xing_info" | "vbri"; declaredFrames: number | null; declaredBytes: number | null } | null = null;
  let audioEnd = len;

  while (offset < len) {
    // Allow an exact structurally valid trailing ID3v1 and/or APEv2 tag once at least one MPEG frame was parsed.
    if (frames >= 1 && validTrailingTagStarts.has(offset)) {
      audioEnd = offset;
      break;
    }
    const frame = parseMpegFrame(bytes, offset);
    if (!frame || frame.frameLen < 24 || offset + frame.frameLen > len) {
      // A partial/truncated tail after at least one valid MPEG frame proves truncation.
      return frames >= 1 ? "corrupt" : "unsupported";
    }
    const frameDurationMs = (frame.samples / frame.sampleRate) * 1000;
    if (frames === 0) {
      firstFrameDurationMs = frameDurationMs;
      vbrHeader = readMpegVbrHeader(bytes, view, offset, frame);
    }
    offset += frame.frameLen;
    totalDurationMs += frameDurationMs;
    frames++;
  }
  if (frames < 1 || offset !== audioEnd) return "corrupt";
  if (vbrHeader && frames < 2) return "corrupt";

  const streamBytes = audioEnd - audioStart;
  if (vbrHeader) {
    if (vbrHeader.declaredBytes !== null && streamBytes !== vbrHeader.declaredBytes) {
      return "corrupt";
    }
    if (vbrHeader.declaredFrames !== null) {
      const audioFrames = frames - 1;
      // Xing/Info and VBRI frame 0 is a non-audio metadata frame (`audioFrames === declaredFrames`).
      // Only accept `frames === declaredFrames` when declaredBytes is ALSO present and matched exact byte length.
      const frameCountMatches =
        audioFrames === vbrHeader.declaredFrames ||
        (vbrHeader.declaredBytes !== null && frames === vbrHeader.declaredFrames);
      if (!frameCountMatches) {
        return "corrupt";
      }
    }
  }
  const audioDurationMs = vbrHeader ? totalDurationMs - firstFrameDurationMs : totalDurationMs;
  if (expectedDurationMs !== undefined) {
    if (Math.abs(audioDurationMs - expectedDurationMs) > 250) {
      return "corrupt";
    }
    if (!durationMatchesExpected(audioDurationMs, expectedDurationMs, 45)) {
      return "unsupported";
    }
  }
  return "valid";
}

/**
 * Inspect container & stream completeness for verified internal audio assets:
 * - `"valid"`: full container/stream verified to EOF with consistent header declarations and duration.
 * - `"corrupt"`: proven truncation or contradictory header/byte/frame declarations (fail closed immediately
 *   without falling back to `ffprobe`, which can trust stale Xing/Info metadata on truncated MP3s).
 * - `"unsupported"`: unrecognized or variable-entropy format (e.g. FLAC) that must defer to `ffprobe`.
 */
export function inspectAudioContainer(
  bytes: Uint8Array,
  expectedDurationMs?: number,
): AudioContainerVerdict {
  const len = bytes.byteLength;
  if (len < 24) return "unsupported";
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // MP3 with ID3v2 tag -> require valid complete MPEG frame chain through EOF (or ID3v1 footer).
  if (
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    bytes[3]! < 0xff &&
    bytes[4]! < 0xff &&
    (bytes[6]! & 0x80) === 0 &&
    (bytes[7]! & 0x80) === 0 &&
    (bytes[8]! & 0x80) === 0 &&
    (bytes[9]! & 0x80) === 0
  ) {
    const tagSize =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    const footerSize = (bytes[5]! & 0x10) !== 0 ? 10 : 0;
    const audioOffset = 10 + tagSize + footerSize;
    return inspectMpegAudioStream(bytes, view, audioOffset, expectedDurationMs);
  }

  // Raw MPEG audio frame stream (MP3 / MP2)
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    return inspectMpegAudioStream(bytes, view, 0, expectedDurationMs);
  }

  return inspectNonMpegAudioContainer(bytes, view, expectedDurationMs);
}

export function hasValidAudioContainerHeader(
  bytes: Uint8Array,
  expectedDurationMs?: number,
): boolean {
  return inspectAudioContainer(bytes, expectedDurationMs) === "valid";
}

function inspectNonMpegAudioContainer(
  bytes: Uint8Array,
  view: DataView,
  expectedDurationMs?: number,
): AudioContainerVerdict {
  const len = bytes.byteLength;

  // RIFF WAVE -> require exact complete RIFF container, valid `fmt ` chunk, and complete aligned `data` chunk.
  if (
    len >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    const riffSize = view.getUint32(4, true);
    const limit = 8 + riffSize;
    if (riffSize < 36 || limit > len || (limit !== len && limit + (riffSize & 1) !== len)) return "corrupt";
    let offset = 12;
    let validFmt = false;
    let blockAlign = 0;
    let byteRate = 0;
    let dataSize = 0;
    while (offset + 8 <= limit) {
      const id = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
      const chunkSize = view.getUint32(offset + 4, true);
      const dataStart = offset + 8;
      if (dataStart + chunkSize > limit) return "corrupt";
      if (id === "fmt " && chunkSize >= 16) {
        const channels = view.getUint16(dataStart + 2, true);
        const sampleRate = view.getUint32(dataStart + 4, true);
        byteRate = view.getUint32(dataStart + 8, true);
        blockAlign = view.getUint16(dataStart + 12, true);
        if (channels >= 1 && sampleRate > 0 && byteRate > 0 && blockAlign >= 1) validFmt = true;
      } else if (id === "data" && chunkSize > 0) {
        dataSize += chunkSize;
      }
      const paddedNext = dataStart + chunkSize + (chunkSize & 1);
      offset = paddedNext <= limit ? paddedNext : dataStart + chunkSize;
    }
    if (!validFmt || dataSize === 0 || offset !== limit || dataSize % blockAlign !== 0) return "corrupt";
    const wavDurationMs = (dataSize / byteRate) * 1000;
    if (expectedDurationMs !== undefined) {
      if (Math.abs(wavDurationMs - expectedDurationMs) > 250) return "corrupt";
      if (!durationMatchesExpected(wavDurationMs, expectedDurationMs, 25)) return "unsupported";
    }
    return "valid";
  }

  // Ogg / Opus / Vorbis -> walk every OggS page to EOF, requiring BOS first page, EOS final page,
  // positive audio granule, and codec-exact duration verification when expectedDurationMs is provided.
  if (len >= 56 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    let offset = 0;
    let pages = 0;
    let sawBos = false;
    let lastWasEos = false;
    let sawPositiveGranule = false;
    let maxGranule = 0;
    let codecSampleRate = 0;
    let opusPreSkip = 0;
    while (offset < len) {
      if (offset + 27 > len) return "corrupt";
      if (
        bytes[offset] !== 0x4f ||
        bytes[offset + 1] !== 0x67 ||
        bytes[offset + 2] !== 0x67 ||
        bytes[offset + 3] !== 0x53 ||
        bytes[offset + 4] !== 0
      ) {
        return "corrupt";
      }
      const headerType = bytes[offset + 5]!;
      const granuleLo = view.getUint32(offset + 6, true);
      const granuleHi = view.getUint32(offset + 10, true);
      if (pages === 0) {
        if ((headerType & 0x02) === 0) return "corrupt";
        sawBos = true;
      }
      lastWasEos = (headerType & 0x04) !== 0;
      if ((granuleLo !== 0 || granuleHi !== 0) && !(granuleLo === 0xffffffff && granuleHi === 0xffffffff)) {
        sawPositiveGranule = true;
        const granule = granuleHi * 4294967296 + granuleLo;
        if (granule > maxGranule) maxGranule = granule;
      }
      const segmentCount = bytes[offset + 26]!;
      const tableEnd = offset + 27 + segmentCount;
      if (segmentCount === 0 || tableEnd > len) return "corrupt";
      let bodySize = 0;
      for (let i = 0; i < segmentCount; i++) bodySize += bytes[offset + 27 + i]!;
      if (tableEnd + bodySize > len) return "corrupt";
      if (bodySize === 0 && !lastWasEos) return "corrupt";
      if (pages === 0) {
        // Parse OpusHead (48 kHz + preSkip) or Vorbis identification header (sampleRate).
        if (
          bodySize >= 19 &&
          String.fromCharCode(...bytes.subarray(tableEnd, tableEnd + 8)) === "OpusHead"
        ) {
          codecSampleRate = 48000;
          opusPreSkip = view.getUint16(tableEnd + 10, true);
        } else if (
          bodySize >= 16 &&
          bytes[tableEnd] === 0x01 &&
          String.fromCharCode(...bytes.subarray(tableEnd + 1, tableEnd + 7)) === "vorbis"
        ) {
          codecSampleRate = view.getUint32(tableEnd + 12, true);
        }
      }
      offset = tableEnd + bodySize;
      pages++;
    }
    if (!(sawBos && lastWasEos && sawPositiveGranule && pages >= 3 && offset === len)) return "corrupt";
    if (expectedDurationMs !== undefined) {
      if (codecSampleRate <= 0) return "unsupported";
      if (maxGranule <= opusPreSkip) return "corrupt";
      const oggDurationMs = ((maxGranule - opusPreSkip) / codecSampleRate) * 1000;
      if (Math.abs(oggDurationMs - expectedDurationMs) > 250) return "corrupt";
      if (!durationMatchesExpected(oggDurationMs, expectedDurationMs, 45)) return "unsupported";
    }
    return "valid";
  }

  // FLAC frames are variable-length entropy-coded without frame-size headers; always defer to `ffprobe`.
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return "unsupported";
  }

  // MP4 / M4A -> require complete top-level box structure to EOF with `ftyp`, valid `moov` (`mvhd` + `trak`),
  // non-empty `mdat`, and `mvhd` duration verification when expectedDurationMs is provided.
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    let offset = 0;
    let sawFtyp = false;
    let sawValidMoov = false;
    let sawMdat = false;
    let mp4DurationMs: number | null = null;
    while (offset + 8 <= len) {
      let boxSize = view.getUint32(offset, false);
      const boxType = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
      let headerSize = 8;
      if (boxSize === 1) {
        if (offset + 16 > len) return "corrupt";
        const hi = view.getUint32(offset + 8, false);
        const lo = view.getUint32(offset + 12, false);
        boxSize = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = len - offset;
      }
      if (boxSize < headerSize || offset + boxSize > len) return "corrupt";
      if (boxType === "ftyp" && boxSize >= headerSize + 8) {
        sawFtyp = true;
      } else if (boxType === "moov" && boxSize > headerSize) {
        let childOffset = offset + headerSize;
        const moovEnd = offset + boxSize;
        let sawMvhd = false;
        let sawTrak = false;
        while (childOffset + 8 <= moovEnd) {
          let childSize = view.getUint32(childOffset, false);
          const childType = String.fromCharCode(
            bytes[childOffset + 4]!,
            bytes[childOffset + 5]!,
            bytes[childOffset + 6]!,
            bytes[childOffset + 7]!,
          );
          let childHeader = 8;
          if (childSize === 1) {
            if (childOffset + 16 > moovEnd) return "corrupt";
            childSize = view.getUint32(childOffset + 8, false) * 4294967296 + view.getUint32(childOffset + 12, false);
            childHeader = 16;
          } else if (childSize === 0) {
            childSize = moovEnd - childOffset;
          }
          if (childSize < childHeader || childOffset + childSize > moovEnd) return "corrupt";
          if (childType === "mvhd" && childSize > childHeader) {
            sawMvhd = true;
            const mvhdData = childOffset + childHeader;
            const mvhdBodySize = childSize - childHeader;
            const version = bytes[mvhdData]!;
            if (version === 0 && mvhdBodySize >= 20) {
              const timescale = view.getUint32(mvhdData + 12, false);
              const duration = view.getUint32(mvhdData + 16, false);
              if (timescale > 0 && duration > 0) mp4DurationMs = (duration / timescale) * 1000;
            } else if (version === 1 && mvhdBodySize >= 32) {
              const timescale = view.getUint32(mvhdData + 20, false);
              const durHi = view.getUint32(mvhdData + 24, false);
              const durLo = view.getUint32(mvhdData + 28, false);
              const duration = durHi * 4294967296 + durLo;
              if (timescale > 0 && duration > 0) mp4DurationMs = (duration / timescale) * 1000;
            }
          } else if (childType === "trak" && childSize > childHeader) {
            sawTrak = true;
          }
          childOffset += childSize;
        }
        if (childOffset !== moovEnd) return "corrupt";
        if (sawMvhd && sawTrak) sawValidMoov = true;
      } else if (boxType === "mdat" && boxSize > headerSize) {
        sawMdat = true;
      }
      offset += boxSize;
    }
    if (!(sawFtyp && sawValidMoov && sawMdat && offset === len)) return "corrupt";
    if (expectedDurationMs !== undefined) {
      if (mp4DurationMs === null) return "unsupported";
      if (Math.abs(mp4DurationMs - expectedDurationMs) > 250) return "corrupt";
      if (!durationMatchesExpected(mp4DurationMs, expectedDurationMs, 45)) return "unsupported";
    }
    return "valid";
  }

  return "unsupported";
}

function parseVp8Keyframe(
  bytes: Uint8Array,
  view: DataView,
  dataStart: number,
  size: number,
): { width: number; height: number } | null {
  // RFC 6386 VP8 keyframe: 3-byte frame tag + 7-byte header + Partition 0 (firstPartSize bytes) + compressed DCT token partition(s).
  if (size <= 10 || dataStart + size > bytes.byteLength) return null;
  const tag = bytes[dataStart]! | (bytes[dataStart + 1]! << 8) | (bytes[dataStart + 2]! << 16);
  const frameType = tag & 0x01;
  const version = (tag >>> 1) & 0x07;
  const showFrame = (tag >>> 4) & 0x01;
  const firstPartSize = tag >>> 5;
  if (frameType !== 0 || version > 3 || showFrame !== 1) return null;
  if (
    bytes[dataStart + 3] !== 0x9d ||
    bytes[dataStart + 4] !== 0x01 ||
    bytes[dataStart + 5] !== 0x2a
  ) {
    return null;
  }
  // Require a non-empty Partition 0 AND at least one byte of compressed macroblock DCT residual data after Partition 0.
  if (firstPartSize < 2 || 10 + firstPartSize >= size) return null;
  const width = view.getUint16(dataStart + 6, true) & 0x3fff;
  const height = view.getUint16(dataStart + 8, true) & 0x3fff;
  if (width < 1 || height < 1 || width > 65535 || height > 65535) return null;
  return { width, height };
}

function parseVp8lBitstream(
  bytes: Uint8Array,
  view: DataView,
  dataStart: number,
  size: number,
): { width: number; height: number } | null {
  // VP8L lossless bitstream: 0x2f signature + 4-byte packed header (version=0) + compressed Huffman pixel payload.
  if (size < 6 || dataStart + size > bytes.byteLength || bytes[dataStart] !== 0x2f) return null;
  const bits = view.getUint32(dataStart + 1, true);
  if ((bits >>> 29) !== 0) return null;
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  if (width < 1 || height < 1 || width > 65535 || height > 65535) return null;
  return { width, height };
}

/**
 * Pure-TS header & container structure parser for static PNG, JPEG, and WebP images.
 * Verifies complete container chunks/stream markers before bypassing `ffprobe`; truncated,
 * animated, or ambiguous payloads return `null` so callers always fall back to `ffprobe`.
 */
export function parseStaticImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const len = bytes.byteLength;
  if (len < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // PNG: 8-byte signature + complete 13-byte IHDR + at least one complete IDAT + complete IEND (no acTL).
  if (
    len >= 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const ihdrLen = view.getUint32(8, false);
    if (
      ihdrLen !== 13 ||
      bytes[12] !== 0x49 ||
      bytes[13] !== 0x48 ||
      bytes[14] !== 0x44 ||
      bytes[15] !== 0x52
    ) {
      return null;
    }
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const compression = bytes[26]!;
    const filter = bytes[27]!;
    const interlace = bytes[28]!;
    if (
      width < 1 ||
      height < 1 ||
      width > 65535 ||
      height > 65535 ||
      compression !== 0 ||
      filter !== 0 ||
      interlace > 1
    ) {
      return null;
    }
    let offset = 8;
    let sawIdat = false;
    let sawIend = false;
    while (offset + 12 <= len) {
      const chunkLen = view.getUint32(offset, false);
      const nextOffset = offset + 12 + chunkLen;
      if (nextOffset <= offset || nextOffset > len) return null;
      const type = String.fromCharCode(
        bytes[offset + 4]!,
        bytes[offset + 5]!,
        bytes[offset + 6]!,
        bytes[offset + 7]!,
      );
      if (type === "acTL") return null;
      if (type === "IDAT" && chunkLen > 0) sawIdat = true;
      if (type === "IEND") {
        if (chunkLen !== 0) return null;
        sawIend = true;
        break;
      }
      offset = nextOffset;
    }
    return sawIdat && sawIend ? { width, height } : null;
  }

  // JPEG: SOI (FF D8) -> valid SOF + SOS + entropy scan data + EOI (FF D9).
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    let dims: { width: number; height: number } | null = null;
    let sawSos = false;
    let scanStart = 0;
    while (offset + 2 <= len) {
      if (bytes[offset] !== 0xff) return null;
      while (offset < len && bytes[offset] === 0xff) offset++;
      if (offset >= len) return null;
      const marker = bytes[offset]!;
      offset++;
      if (marker === 0xd9) return null; // EOI before SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > len) return null;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) return null;
      if (marker === 0xda) {
        sawSos = true;
        scanStart = offset + segLen;
        break;
      }
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7) return null;
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        if (width < 1 || height < 1 || width > 65535 || height > 65535) return null;
        dims = { width, height };
      }
      offset += segLen;
    }
    if (!dims || !sawSos || scanStart + 2 >= len) return null;
    // Locate EOI (FF D9) after non-empty entropy-coded scan data.
    let end = len;
    while (end > scanStart + 2 && bytes[end - 1] === 0x00) end--;
    if (end >= scanStart + 3 && bytes[end - 2] === 0xff && bytes[end - 1] === 0xd9) {
      return dims;
    }
    return null;
  }

  // WebP: complete RIFF....WEBP container with intact chunks and non-empty static VP8/VP8L pixel bitstream.
  if (
    len >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const riffSize = view.getUint32(4, true);
    const limit = 8 + riffSize;
    if (riffSize < 22 || limit > len || (limit !== len && limit + (riffSize & 1) !== len)) return null;
    const firstChunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    const firstSize = view.getUint32(16, true);
    if (20 + firstSize > limit) return null;
    if (firstChunk === "VP8 ") {
      const nextOffset = 20 + firstSize + (firstSize & 1);
      if (nextOffset !== limit && 20 + firstSize !== limit) return null;
      return parseVp8Keyframe(bytes, view, 20, firstSize);
    }
    if (firstChunk === "VP8L") {
      const nextOffset = 20 + firstSize + (firstSize & 1);
      if (nextOffset !== limit && 20 + firstSize !== limit) return null;
      return parseVp8lBitstream(bytes, view, 20, firstSize);
    }
    if (firstChunk === "VP8X") {
      if (firstSize !== 10) return null;
      const flags = bytes[20]!;
      if ((flags & 0x02) !== 0) return null; // Animated WebP -> fall back to ffprobe
      const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      if (width < 1 || height < 1 || width > 65535 || height > 65535) return null;
      let offset = 20 + firstSize + (firstSize & 1);
      let sawImageChunk = false;
      while (offset + 8 <= limit) {
        const tag = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
        const size = view.getUint32(offset + 4, true);
        const dataStart = offset + 8;
        if (dataStart + size > limit) return null;
        if (tag === "ANIM" || tag === "ANMF") return null;
        if (tag === "VP8 ") {
          if (!parseVp8Keyframe(bytes, view, dataStart, size)) return null;
          sawImageChunk = true;
        } else if (tag === "VP8L") {
          if (!parseVp8lBitstream(bytes, view, dataStart, size)) return null;
          sawImageChunk = true;
        }
        const paddedNext = dataStart + size + (size & 1);
        offset = paddedNext <= limit ? paddedNext : dataStart + size;
      }
      return sawImageChunk && offset === limit ? { width, height } : null;
    }
  }

  return null;
}

/** Collect unique URL fields matched by `ReplayAssets.freeze` for bounded-concurrency prefetching. */
export function collectFreezableUrls(value: unknown): string[] {
  const urls = new Set<string>();
  const walk = (item: unknown, key = "", parent = "") => {
    if (
      typeof item === "string" &&
      (/url$|^src$/i.test(key) ||
        /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
      /^(https?:\/\/|\/)/.test(item)
    ) {
      urls.add(item);
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child, key, parent);
      return;
    }
    if (item && typeof item === "object") {
      for (const [name, child] of Object.entries(item)) walk(child, name, key);
    }
  };
  walk(value);
  return [...urls];
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  signal?.throwIfAborted();
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  const innerAbort = new AbortController();
  const effectiveSignal = signal ? AbortSignal.any([signal, innerAbort.signal]) : innerAbort.signal;
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown = null;

  await Promise.allSettled(
    Array.from({ length: limit }, async () => {
      while (!hasError && !effectiveSignal.aborted) {
        const index = nextIndex++;
        if (index >= items.length) return;
        try {
          await worker(items[index]!, index, effectiveSignal);
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
            innerAbort.abort(error);
          }
          return;
        }
      }
    }),
  );

  if (hasError) throw firstError;
  signal?.throwIfAborted();
}

/** Independent durable copy (using copy-on-write clone when supported, never a shared mutable hardlink). */
async function copyDurableFile(source: string, destination: string): Promise<void> {
  try {
    await copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
    return;
  } catch {
    await copyFile(source, destination);
  }
}
export interface CachedAsset {
  path: string;
  sha256: string;
  mediaType: "image" | "audio" | "video";
  width?: number;
  height?: number;
  durationMs?: number;
  sampleRate?: number;
}
export interface Probe {
  streams: {
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    sample_rate?: string;
    duration?: string;
    nb_frames?: string;
  }[];
  format: { duration?: string };
}
export function runProcess(
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let output = "",
      error = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      error = (error + chunk).slice(-4000);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? accept(output)
        : reject(new Error(`${command} exited ${code}: ${error}`)),
    );
  });
}
export async function probe(
  path: string,
  signal?: AbortSignal,
): Promise<Probe> {
  return JSON.parse(
    await runProcess(
      "ffprobe",
      ["-v", "error", "-show_streams", "-show_format", "-of", "json", path],
      signal,
    ),
  );
}
/** Measure actual audio packet duration to EOF rather than trusting container header metadata alone. */
async function probeMeasuredAudioDurationMs(
  path: string,
  signal?: AbortSignal,
): Promise<number | null> {
  const output = await runProcess(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "packet=duration_time",
      "-of",
      "csv=p=0",
      path,
    ],
    signal,
  );
  let totalSec = 0;
  let packets = 0;
  for (const rawLine of output.split(/\r?\n/)) {
    const token = rawLine.trim().split(",")[0]?.trim();
    if (!token) continue;
    const sec = Number(token);
    if (Number.isFinite(sec) && sec > 0) {
      totalSec += sec;
      packets++;
    }
  }
  return packets > 0 && totalSec > 0 ? totalSec * 1000 : null;
}
export function bundlePath(root: string, path: string) {
  const resolved = resolve(root, path),
    inside = relative(root, resolved);
  if (
    !inside ||
    inside === ".." ||
    inside.startsWith(`..${sep}`) ||
    inside.startsWith(sep)
  )
    throw new Error("Asset must be inside the bundle");
  return resolved;
}
/** Redirects never inherit the API credential on another origin. */
export async function fetchReplay(
  url: URL,
  api: URL,
  token: string | undefined,
  signal: AbortSignal,
  fetcher:typeof fetch=fetch,
  init?: { method?: "GET" | "POST"; body?: unknown },
): Promise<Response> {
  const isPost = init?.method === "POST";
  for (let redirect = 0; redirect < 6; redirect++) {
    // Resolve before deciding whether this request may receive the API token.
    url = new URL(resolvePublicMediaUrl(url.toString()));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new Error("Unsupported asset URL");
    const headers: Record<string, string> =
      token && url.origin === api.origin
        ? { Authorization: `Bearer ${token}` }
        : {};
    if (isPost) headers["Content-Type"] = "application/json";
    const response = await fetcher(url, {
      ...(isPost ? { method: "POST", body: JSON.stringify(init.body) } : {}),
      headers,
      redirect: "manual",
      signal,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (isPost) throw new Error(`Replay POST redirected (${response.status}) at ${url.origin}${url.pathname}`);
      const location = response.headers.get("location");
      if (!location) throw new Error("Asset redirect has no location");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok)
      throw new Error(
        `Replay read failed (${response.status}) at ${url.origin}${url.pathname}`,
      );
    return response;
  }
  throw new Error("Too many asset redirects");
}

export class ReplayAssets {
  readonly table: Record<string, CachedAsset> = {};
  private sources = new Map<string, string>();
  private inflight = new Map<string, Promise<string>>();
  constructor(
    private root: string,
    private publicRoot: string,
    private api: URL,
    private signal: AbortSignal,
    private token?: string,
    private fetcher:typeof fetch=fetch,
  ) {}
  async prefetchUrls(sources: Iterable<string>): Promise<void> {
    const hook = (this.fetcher as { prefetchUrls?: (urls: Iterable<string>) => Promise<void> }).prefetchUrls;
    if (hook) {
      await hook(sources);
    }
  }
  async cache(
    source: string,
    local = false,
    trustedAudio?: TrustedAudioMetadata,
    callSignal?: AbortSignal,
  ): Promise<string> {
    const found = this.sources.get(source);
    if (found) return found;
    const pending = this.inflight.get(source);
    if (pending) return pending;
    const effectiveSignal = callSignal ? AbortSignal.any([this.signal, callSignal]) : this.signal;
    const task = this.cacheUncached(source, local, trustedAudio, effectiveSignal);
    this.inflight.set(source, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(source);
    }
  }
  async prefetch(sources: Iterable<string>, concurrency = 10): Promise<void> {
    const unique = [...new Set(sources)].filter((source) => !this.sources.has(source));
    if (unique.length === 0) return;
    await this.prefetchUrls(unique);
    await runWithConcurrency(
      unique,
      concurrency,
      async (source, _index, workerSignal) => {
        await this.cache(source, false, undefined, workerSignal);
      },
      this.signal,
    );
  }
  private async cacheUncached(
    source: string,
    local: boolean,
    trustedAudio: TrustedAudioMetadata | undefined,
    effectiveSignal: AbortSignal,
  ): Promise<string> {
    const found = this.sources.get(source);
    if (found) return found;
    effectiveSignal.throwIfAborted();
    let bytes: Uint8Array;
    if (local || (source.startsWith("/") && !source.startsWith("/api/")))
      bytes = await readFile(
        local ? source : bundlePath(this.publicRoot, source.slice(1)),
      );
    else {
      const response = await fetchReplay(
        new URL(source, this.api),
        this.api,
        this.token,
        AbortSignal.any([effectiveSignal, AbortSignal.timeout(60000)]),
        this.fetcher,
      );
      if (!/^(image|audio|video)\//.test(response.headers.get("content-type") ?? ""))
        throw new Error("Selected replay asset is not image/audio/video content");
      const chunks: Uint8Array[] = [];
      let length = 0;
      if (!response.body) throw new Error("Asset has no body");
      const reader = response.body.getReader();
      try {
        while (true) {
          effectiveSignal.throwIfAborted();
          const { value: chunk, done } = await reader.read();
          if (done) break;
          length += chunk.length;
          if (length > 128 * 1024 * 1024)
            throw new Error("Replay asset exceeds 128 MiB");
          chunks.push(chunk);
        }
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
      bytes = Buffer.concat(chunks);
    }
    effectiveSignal.throwIfAborted();
    const hash = sha256(bytes),
      path = `assets/${hash}`;
    await mkdir(resolve(this.root, "assets"), { recursive: true });
    const absolute = bundlePath(this.root, path);
    await writeFile(absolute, bytes);

    // Trust verified internal audio metadata (verified at ingestion) without spawning `ffprobe`,
    // while keeping strict content-hash + container-stream checks and retaining `ffprobe` for
    // unrecognized/truncated containers and local user-uploaded recordings.
    if (
      !local &&
      trustedAudio &&
      Number.isFinite(trustedAudio.durationMs) &&
      trustedAudio.durationMs > 0
    ) {
      if (hash !== trustedAudio.sha256) {
        throw new Error("Generated audio failed integrity validation");
      }
      const inspection = inspectAudioContainer(bytes, trustedAudio.durationMs);
      if (inspection === "corrupt") {
        throw new Error("Generated audio failed integrity validation");
      }
      if (inspection === "valid") {
        this.table[path] = {
          path,
          sha256: hash,
          mediaType: "audio",
          durationMs: trustedAudio.durationMs,
          ...(trustedAudio.sampleRate ? { sampleRate: trustedAudio.sampleRate } : {}),
        };
        this.sources.set(source, path);
        return path;
      }
    }

    // Parse static PNG/JPEG/WebP dimensions in-process instead of spawning `ffprobe`.
    if (!local) {
      const staticImage = parseStaticImageDimensions(bytes);
      if (staticImage) {
        this.table[path] = {
          path,
          sha256: hash,
          mediaType: "image",
          width: staticImage.width,
          height: staticImage.height,
        };
        this.sources.set(source, path);
        return path;
      }
    }

    const probeSignal = AbortSignal.any([effectiveSignal, AbortSignal.timeout(30000)]);
    const info = await probe(absolute, probeSignal);
    const image = info.streams.find((s) => s.codec_type === "video");
    const audio = info.streams.find((s) => s.codec_type === "audio");
    let durationMs = Number(info.format.duration) * 1000;
    if (!image && audio && !local && trustedAudio) {
      const measuredDurationMs = await probeMeasuredAudioDurationMs(absolute, probeSignal);
      if (
        measuredDurationMs === null ||
        Math.abs(measuredDurationMs - trustedAudio.durationMs) > 250
      ) {
        throw new Error("Generated audio failed integrity validation");
      }
      durationMs = measuredDurationMs;
    }
    const movingImage = image && Number.isFinite(durationMs) && durationMs > 0;
    const asset: CachedAsset = image
      ? {
          path,
          sha256: hash,
          mediaType: movingImage ? "video" : "image",
          ...(movingImage ? { durationMs } : {}),
          width: image.width,
          height: image.height,
        }
      : {
          path,
          sha256: hash,
          mediaType: "audio",
          durationMs,
          sampleRate: Number(audio?.sample_rate),
        };
    if (
      image
        ? !image.width || !image.height
        : !audio || !Number.isFinite(asset.durationMs) || asset.durationMs! <= 0
    )
      throw new Error(`Undecodable asset ${hash}`);
    this.table[path] = asset;
    this.sources.set(source, path);
    return path;
  }
  /** Walk typed presentation data, caching URL fields and URL-valued media maps only. */
  async freeze<T>(value: T): Promise<T> {
    const walk = async (
      item: unknown,
      key = "",
      parent = "",
    ): Promise<unknown> => {
      if (
        typeof item === "string" &&
        (/url$|^src$/i.test(key) ||
          /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
        /^(https?:\/\/|\/)/.test(item)
      )
        return this.cache(item);
      if (Array.isArray(item)) {
        const result: unknown[] = [];
        for (const child of item) result.push(await walk(child, key, parent));
        return result;
      }
      if (item && typeof item === "object") {
        const entries: [string, unknown][] = [];
        for (const [name, child] of Object.entries(item))
          entries.push([name, await walk(child, name, key)]);
        return Object.fromEntries(entries);
      }
      return item;
    };
    return (await walk(value)) as T;
  }
}

/** Freeze the stage's built-in art too; rerenders must not read a changed public tree. */
export async function snapshotStageArt(
  publicRoot: string,
  root: string,
): Promise<Record<string, string>> {
  const entries: Array<{ relPath: string; source: string }> = [];
  async function collect(path: string) {
    const source = bundlePath(publicRoot, path);
    const info = await stat(source);
    if (info.isDirectory()) {
      const names = (await readdir(source)).sort();
      for (const name of names) await collect(`${path}/${name}`);
      return;
    }
    entries.push({ relPath: path, source });
  }
  for (const path of [
    "avatars/personas",
    "visual",
    "logo.png",
    "house-highlights",
  ]) {
    await collect(path);
  }
  const createdDirs = new Set<string>();
  const files: Record<string, string> = {};
  await runWithConcurrency(entries, 16, async ({ relPath, source }) => {
    const destination = bundlePath(root, `static/${relPath}`);
    const parentDir = resolve(destination, "..");
    if (!createdDirs.has(parentDir)) {
      await mkdir(parentDir, { recursive: true });
      createdDirs.add(parentDir);
    }
    await copyDurableFile(source, destination);
    files[`static/${relPath}`] = sha256(await readFile(destination));
  });
  return files;
}
