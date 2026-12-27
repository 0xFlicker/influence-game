import { canonicalDigest } from "../schemas";
import { conversationProfiles } from "../communication";

/** Versioned capabilities available to an imported package. */
export const competitionComponentCatalog = {
  version: 3,
  components: [
    { id: "card-deal.v1", module: "competitions/components/deck", exports: ["shuffleDeck", "dealHands"],
      use: "Shuffle a named draw using the frozen match seed; deal cards to seats in rounds and retain the undealt pile." },
    { id: "grid-geometry.v1", module: "competitions/components/geometry", exports: ["assertGrid", "placementCells", "assertPlacement", "enumeratePlacements", "connectedDistricts"],
      use: "Build rectangular grids and check cell footprints. The game decides what occupies or blocks a cell." },
    { id: "piece-inventory.v1", module: "competitions/components/inventory", exports: ["createPieceInventory", "ownedAvailablePiece", "consumePiece"],
      use: "Allocate and consume individual shape pieces. The game chooses supply and availability." },
    { id: "coin-ledger.v1", module: "competitions/components/ledger", exports: ["assertCoinLedger", "payHouse"],
      use: "Check coin balances and conservation and pay amounts to the House. Item effects belong to the game." },
    { id: "knowledge-grants.v1", module: "competitions/components/knowledge", exports: ["grantRule", "sharedRule", "visibleRuleSlots"],
      use: "Grant knowledge slots to participants and project them to the requested audience." },
    { id: "house-conversation.v1", module: "competitions/communication", exports: ["conversationProfile", "profiledWindow", "serialCommunicationWindows"],
      use: "Describe bounded conversation threads using the House profiles." },
    { id: "house-mingle.v1", module: "competitions/communication", exports: ["MinglePolicy", "MinglePhase"],
      use: "Open a player-led discussion with a shared speech budget and action ceiling. The House handles groups, votes, invitations and private whispers." },
    { id: "house-scene.v1", module: "competitions/scene", exports: ["SceneRecipe", "SceneBlock", "SceneZone", "SceneGridMark"],
      use: "Use zones for competing destinations, offers or ledger changes. Mark spatial boards with coordinates, terrain and participant tokens. Pair a play with its visible inventory and carry the same board into conversation." },
    { id: "sandbox-package.v1", module: "competitions/package-contract", exports: ["packageOperations"],
      use: "Expose exact rules, context and presentation operations from a package." },
  ],
  conversationProfiles,
} as const;
export const competitionComponentCatalogDigest = canonicalDigest(competitionComponentCatalog);
