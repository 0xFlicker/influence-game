/** Exact on-disk pixel dimensions for built-in static House visual plates under packages/web/public/visual/. */
export const BUILTIN_HOUSE_IMAGE_DIMENSIONS: Readonly<
  Record<string, { readonly width: number; readonly height: number }>
> = {
  "/visual/influence/opening-v1/house-door.jpg": { width: 1344, height: 768 },
  "/visual/influence/opening-v1/house-salon.jpg": { width: 1344, height: 768 },
  "/visual/influence/rooms-v1/council.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/diary.jpg": { width: 1344, height: 756 },
  "/visual/influence/rooms-v1/empower.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/lobby.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/mingle-1.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/mingle-2.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/mingle-3.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/mingle-4.jpg": { width: 1672, height: 941 },
  "/visual/influence/rooms-v1/mingle-5.jpg": { width: 1672, height: 941 },
  "/visual/solo-studio-backdrop.webp": { width: 768, height: 1152 },
  "/visual/werewolf/lantern-village.webp": { width: 1536, height: 1024 },
  "/visual/werewolf/opening-v1/alley.jpg": { width: 1672, height: 941 },
  "/visual/werewolf/opening-v1/door.jpg": { width: 1344, height: 768 },
  "/visual/werewolf/opening-v1/lantern.jpg": { width: 1344, height: 768 },
  "/visual/werewolf/rooms-v1/doctor-room.webp": { width: 1672, height: 941 },
  "/visual/werewolf/rooms-v1/hunter-room.png": { width: 1672, height: 941 },
  "/visual/werewolf/rooms-v1/pack-lair.webp": { width: 1672, height: 941 },
  "/visual/werewolf/rooms-v1/seer-room.webp": { width: 1672, height: 941 },
  "/visual/werewolf/rooms-v1/village-hall.webp": { width: 1672, height: 941 },
  "/visual/werewolf/votes-v1/town-square.jpg": { width: 1672, height: 941 },
};

const prewarmedBuiltinImages = new Map<string, HTMLImageElement>();

function canPrewarmBrowserImages(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined" || typeof Image === "undefined") {
    return false;
  }
  if (typeof navigator !== "undefined" && /HappyDOM|jsdom/i.test(navigator.userAgent)) {
    return false;
  }
  return true;
}

export function getPrewarmedBuiltinImage(url: string): HTMLImageElement | undefined {
  return prewarmedBuiltinImages.get(url);
}

/**
 * Pre-warms static built-in House room plates and the House brand logo once per browser session
 * so room transitions and CSS RoomBackdrops paint from Blink's decoded image cache on frame 0.
 */
export function prewarmBuiltinHouseImages(gameKind?: "influence" | "werewolf" | "puzzler"): void {
  if (!canPrewarmBrowserImages()) return;
  const urls: string[] = ["/logo.png", "/visual/solo-studio-backdrop.webp"];
  for (const path of Object.keys(BUILTIN_HOUSE_IMAGE_DIMENSIONS)) {
    if (gameKind === "influence" && path.startsWith("/visual/werewolf/")) continue;
    if (gameKind === "werewolf" && path.startsWith("/visual/influence/")) continue;
    if (!urls.includes(path)) urls.push(path);
  }
  for (const url of urls) {
    if (prewarmedBuiltinImages.has(url)) continue;
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      if (typeof image.decode === "function") {
        void image.decode().catch(() => undefined);
      }
    };
    image.onerror = () => {
      prewarmedBuiltinImages.delete(url);
    };
    prewarmedBuiltinImages.set(url, image);
    image.src = url;
  }
}
