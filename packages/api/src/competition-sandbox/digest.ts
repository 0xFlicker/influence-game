import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

/** Only the synchronous SHA-256 operation used by the shared canonicalizer. */
export function createHash(algorithm: string) {
  if (algorithm !== "sha256") throw new Error("Unsupported digest");
  return { update(text: string) {
    const hash = sha256(new TextEncoder().encode(text));
    return { digest: () => bytesToHex(hash) };
  } };
}
