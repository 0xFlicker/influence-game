/** Approved, bundled House room plates. IDs and file paths are stable library identities. */
export const competitionBackgrounds = [
  {id: "influence/rooms-v1/lobby", label: "Influence · Lobby", extension: "jpg", mimeType: "image/jpeg", format: "jpeg"},
  {id: "influence/rooms-v1/mingle-1", label: "Influence · Garden Colonnade", extension: "jpg", mimeType: "image/jpeg", format: "jpeg"},
  {id: "influence/rooms-v1/mingle-2", label: "Influence · Ember Chamber", extension: "jpg", mimeType: "image/jpeg", format: "jpeg"},
  {id: "influence/rooms-v1/mingle-3", label: "Influence · Archive Chamber", extension: "jpg", mimeType: "image/jpeg", format: "jpeg"},
  {id: "werewolf/rooms-v1/village-hall", label: "Werewolf · Village Hall", extension: "webp", mimeType: "image/webp", format: "webp"},
  {id: "werewolf/rooms-v1/pack-lair", label: "Werewolf · Pack Lair", extension: "webp", mimeType: "image/webp", format: "webp"},
] as const;

export type CompetitionBackgroundId = typeof competitionBackgrounds[number]["id"];
export const defaultCompetitionBackgroundId = competitionBackgrounds[0].id;
