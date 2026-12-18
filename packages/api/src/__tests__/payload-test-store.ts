import { setPayloadObjectStoreForTests, type PayloadObjectStore } from "../services/payload-storage.js";

export class MemoryPayloadStore implements PayloadObjectStore {
  readonly objects = new Map<string, Uint8Array>();
  async putIfAbsent(key: string, bytes: Uint8Array, _contentType: string = "application/octet-stream") {
    if (this.objects.has(key)) return false;
    this.objects.set(key, Uint8Array.from(bytes));
    return true;
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error("Test payload missing");
    return Uint8Array.from(bytes);
  }
  async binaryDownloadUrl(
    ref: { key: string },
    options: { contentType: string; expiresIn: number },
  ) {
    if (!this.objects.has(ref.key)) throw new Error("Test payload missing");
    const params = new URLSearchParams({
      contentType: options.contentType,
      expiresIn: String(options.expiresIn),
    });
    return `https://test-payload.invalid/${ref.key}?${params.toString()}`;
  }
}
export const testPayloadStore = new MemoryPayloadStore();
setPayloadObjectStoreForTests(testPayloadStore);
