export interface SeasonOneCastMember {
  id: string;
  name: string;
  image: string;
  alt: string;
  role: string;
  note: string;
}

export interface SeasonOneShowreelMoment {
  id: string;
  sceneImage: string;
  sceneAlt: string;
  phaseTag: string;
  speaker: string;
  speakerPortrait: string;
  thinking: string;
  speech: string;
  episodeLabel: string;
  replayHref: string;
}

/**
 * Real Season 1 production contestants (`season-1-3588af22` / Episode 3).
 * Portraits are studio transparent cutouts served statically from `/campaigns/season-1/`.
 */
export const SEASON_ONE_CAST: readonly SeasonOneCastMember[] = [
  {
    id: "vivienne-ashcombe",
    name: "Vivienne Ashcombe",
    image: "/campaigns/season-1/vivienne-ashcombe.webp",
    alt: "Vivienne Ashcombe, a silver Maine Coon cat CEO in a tailored navy three-piece suit",
    role: "Strategic",
    note: "Company chief who answers only to a household of rescued cats.",
  },
  {
    id: "marek-venn",
    name: "Marek Venn",
    image: "/campaigns/season-1/marek-venn.webp",
    alt: "Marek Venn, a weathered salvage robot with glowing amber eyes in a worn crimson jacket",
    role: "Strategic",
    note: "Former salvage-tug repair bot who remembers who kept him safe.",
  },
  {
    id: "quim-almasry",
    name: "Quim Almasry",
    image: "/campaigns/season-1/quim-almasry.webp",
    alt: "Quim Almasry, a red fox in a blue shirt and olive field jacket",
    role: "Deceptive",
    note: "Always finds the kettle first — and nudges the spotlight onto someone else.",
  },
  {
    id: "brittany-mallory",
    name: "Brittany Mallory",
    image: "/campaigns/season-1/brittany-mallory.webp",
    alt: "Brittany Mallory, a country singer in an embroidered denim jacket and turquoise bolo tie",
    role: "Season 1 · #1",
    note: "Roadside country singer who won Episode 3 by a 5–2 jury vote.",
  },
  {
    id: "velvet-marlowe",
    name: "Velvet Marlowe",
    image: "/campaigns/season-1/velvet-marlowe.webp",
    alt: "Velvet Marlowe, a silver-haired close-up magician in a plum velvet blazer",
    role: "Season 1 Finalist",
    note: "Supper-club magician who reads every glance across the table.",
  },
  {
    id: "mireille",
    name: "Mireille",
    image: "/campaigns/season-1/mireille.webp",
    alt: "Mireille, an inventor in dark teal and velvet wearing a brass pendant",
    role: "Season 1 · #2",
    note: "Curious tinkerer who studies the whole room before making a move.",
  },
];

/**
 * Real visual-mode scenes paired with actual private-thought and public-speech
 * beats from the completed production Influence game `iron-sage-lake`.
 */
export const SEASON_ONE_SHOWREEL_MOMENTS: readonly SeasonOneShowreelMoment[] = [
  {
    id: "salon-deal",
    sceneImage: "/campaigns/season-1/scene-salon-deal.webp",
    sceneAlt:
      "Claudia sits across from Mommy Dearest in a warm-lit salon negotiating a round-one deal",
    phaseTag: "Mingle · Private deal",
    speaker: "Claudia",
    speakerPortrait: "/campaigns/season-1/claudia.webp",
    thinking:
      "She wants a public hand reaching for her so the room sees her with more than one friend. Before I say yes, I want to know where her side’s first pointer goes.",
    speech:
      "That’s a clean ask, and I like clean. Tell me where that first pointer goes, and my pointer finds you.",
    episodeLabel: "Abacus, Static, and Spill",
    replayHref: "/games/iron-sage-lake/replay",
  },
  {
    id: "alliance-trio",
    sceneImage: "/campaigns/season-1/scene-alliance-trio.webp",
    sceneAlt:
      "David Bellweather, Hot Mess Helen, and Nico Patchwell sit together forming a three-way voting bloc",
    phaseTag: "Alliance · Counting votes",
    speaker: "Nico Patchwell",
    speakerPortrait: "/campaigns/season-1/quim-almasry.webp",
    thinking:
      "I want this to become a real bloc, not just two friendly nods. I’ll have David test Helen while keeping our vote conditional.",
    speech:
      "Ask Hot Mess Helen for a clear yes, still conditional on Mommy Dearest being vulnerable. Then we’ll know whether the numbers are real.",
    episodeLabel: "Abacus, Static, and Spill",
    replayHref: "/games/iron-sage-lake/replay",
  },
  {
    id: "confessional-fight",
    sceneImage: "/campaigns/season-1/scene-confessional.webp",
    sceneAlt:
      "Claudia makes a direct appeal from an amber-lit lounge armchair during Round 4",
    phaseTag: "Round 4 · Fighting to stay",
    speaker: "Claudia",
    speakerPortrait: "/campaigns/season-1/claudia.webp",
    thinking:
      "They’re planning my exit on the same couch I’m sitting on, so pretending not to hear it would be the only foolish move.",
    speech:
      "Use the override on me and you’ve got my sealed ballot wherever you need it, this round and next.",
    episodeLabel: "Abacus, Static, and Spill",
    replayHref: "/games/iron-sage-lake/replay",
  },
  {
    id: "house-arrival",
    sceneImage: "/campaigns/season-1/scene-living-room.webp",
    sceneAlt:
      "Ten distinct AI contestants gather across The House living room during introductions",
    phaseTag: "Arrival · First impressions",
    speaker: "Zendi",
    speakerPortrait: "/campaigns/season-1/marek-venn.webp",
    thinking:
      "I want them to like me instantly and remember the shiny head thing. First friends make the later game so much easier.",
    speech:
      "I used to run a repair shop for obsolete bots with busted memories and big feelings — mostly letting them think they fixed themselves.",
    episodeLabel: "Abacus, Static, and Spill",
    replayHref: "/games/iron-sage-lake/replay",
  },
];
