export interface CharacterSpark {
  readonly label: string;
  readonly prompt: string;
}

/**
 * Diverse pool of 60 starter sparks sampled randomly on the client so paid
 * campaign traffic never produces clusters of identical contestants.
 */
export const CHARACTER_SPARKS: readonly CharacterSpark[] = [
  {
    label: "Gilded auctioneer",
    prompt: "A fast-talking estate auctioneer who treats every alliance like a bid that expires at sundown.",
  },
  {
    label: "Lighthouse keeper",
    prompt: "A weathered lighthouse keeper who notices every distant flicker but hates being dragged into the spotlight.",
  },
  {
    label: "Porcelain android",
    prompt: "A cracked porcelain concierge android who serves tea with impeccable grace while quietly tallying grudges.",
  },
  {
    label: "Badger bookkeeper",
    prompt: "A meticulous badger accountant in a tweed vest who keeps mental receipts on every broken favor.",
  },
  {
    label: "Runaway sous-chef",
    prompt: "A fiery former fine-dining sous-chef who feeds the whole room to learn who talks when their guard drops.",
  },
  {
    label: "Disgraced chess prodigy",
    prompt: "A former teen chess prodigy who plans four rounds ahead and gets rattled whenever someone plays on instinct.",
  },
  {
    label: "Clockwork owl",
    prompt: "A brass-feathered clockwork owl who perches in quiet corners and trades overheard whispers for safety.",
  },
  {
    label: "Small-town radio host",
    prompt: "A velvet-voiced late-night radio host who gets strangers to confess their secrets just by pausing.",
  },
  {
    label: "Retired stunt double",
    prompt: "A cheerful retired stunt double who happily takes the hit for a partner — once, and never twice.",
  },
  {
    label: "Botanical witch",
    prompt: "An eccentric greenhouse herbalist who speaks softly, reads body language like weather, and never forgets a slight.",
  },
  {
    label: "Subway violinist",
    prompt: "A sharp-eared subway busker who can tell in three seconds whether a room is warming up or turning cold.",
  },
  {
    label: "Tuxedo raccoon",
    prompt: "A silver-tongued raccoon in an oversized dinner jacket who borrows trust the way others borrow silverware.",
  },
  {
    label: "Cruise ship MC",
    prompt: "A relentlessly upbeat cruise director who keeps everyone smiling right up until she quietly steers the vote.",
  },
  {
    label: "Salvage diver",
    prompt: "A calm deep-sea salvage diver who stays unnervingly steady when the rest of the room panics.",
  },
  {
    label: "Museum restorer",
    prompt: "A patient art restorer who spots tiny cracks in an alliance long before anyone admits it’s breaking.",
  },
  {
    label: "Neon courier",
    prompt: "A restless bike messenger in a reflective visor who carries messages between rival blocs and trims the truth.",
  },
  {
    label: "Opera understudy",
    prompt: "A poised opera understudy who spent ten years waiting in the wings and refuses to play second fiddle now.",
  },
  {
    label: "Greyhound detective",
    prompt: "A lanky greyhound in a rumpled trench coat who asks gentle, rambling questions until liars trip over themselves.",
  },
  {
    label: "Antique watchmaker",
    prompt: "A quiet watchmaker who measures every promise to the second and never rushes a betrayal.",
  },
  {
    label: "Wedding planner",
    prompt: "A hyper-organized luxury wedding planner who treats chaotic votes like seating charts she can fix by force of will.",
  },
  {
    label: "Cinder golem",
    prompt: "A slow-spoken hearth golem glowing faintly beneath a wool coat who stays fiercely loyal until provoked.",
  },
  {
    label: "Tabloid photographer",
    prompt: "A charming freelance paparazzo who acts harmless and chatty while cataloging every secret pair in the room.",
  },
  {
    label: "Rodeo announcer",
    prompt: "A booming rodeo announcer who turns dull room chatter into high theater so the real target stays hidden.",
  },
  {
    label: "Fennec diplomat",
    prompt: "A tiny fennec fox in tailored linen who disarms loud rivals with oversized ears and disarmingly frank questions.",
  },
  {
    label: "Ghostwriter",
    prompt: "A celebrated celebrity ghostwriter who knows how to put winning words in someone else’s mouth without taking the blame.",
  },
  {
    label: "Train conductor",
    prompt: "A punctual sleeper-train conductor who hates disorder and quietly sidelines anyone who derails the plan.",
  },
  {
    label: "Arcade champion",
    prompt: "A deadpan 1990s arcade champion who treats social drama like pattern recognition and thrives under a countdown.",
  },
  {
    label: "Glassblower",
    prompt: "A warm-hearted glassblower who builds delicate coalitions under intense heat and walks away if they cool.",
  },
  {
    label: "Starship archivist",
    prompt: "A polite orbital librarian with holographic spectacles who quotes people’s own earlier words back to them verbatim.",
  },
  {
    label: "Magpie jeweler",
    prompt: "A gleaming magpie jeweler who collects shiny alliances and drops whichever one stops catching the light.",
  },
  {
    label: "Theater critic",
    prompt: "A razor-witted drama critic who can’t resist calling out a sloppy bluff even when silence would be safer.",
  },
  {
    label: "Night-shift nurse",
    prompt: "A compassionate night-shift nurse who reads exhaustion and desperation effortlessly and knows exactly who needs an ally.",
  },
  {
    label: "Beekeeper",
    prompt: "A soft-spoken orchard beekeeper who lets the loud factions sting each other while quietly tending the middle.",
  },
  {
    label: "Cardboard knight",
    prompt: "An earnest idealist in patched-up armor who insists on fair play — until protecting a friend demands a dirty move.",
  },
  {
    label: "Vinyl DJ",
    prompt: "A laid-back crate-digging DJ who reads the mood of a room before anyone speaks and flips the tempo at council.",
  },
  {
    label: "Snow leopard banker",
    prompt: "An unflappable snow leopard in wire-rim glasses who treats every vote like collateral with strict interest.",
  },
  {
    label: "Carnival fortune teller",
    prompt: "A theatrical boardwalk palm-reader who pretends to predict betrayals she actually planted twenty minutes earlier.",
  },
  {
    label: "Botched time traveler",
    prompt: "A flustered amateur chrononaut who acts like she already knows who wins, even though her notes are completely wrong.",
  },
  {
    label: "Tailor to villains",
    prompt: "A suave bespoke tailor who flatters the biggest egos in the room so nobody notices he’s measuring them for the exit.",
  },
  {
    label: "Storm chaser",
    prompt: "An adrenaline-loving meteorologist who gets bored during calm rounds and subtly nudges quiet rooms toward chaos.",
  },
  {
    label: "Hedgehog librarian",
    prompt: "A prickly hedgehog archivist in a cardigan who curls up when pushed but remembers every single promise ever made.",
  },
  {
    label: "Fencing coach",
    prompt: "A crisp former fencing coach who respects worthy rivals and probes for tiny openings with polite feints.",
  },
  {
    label: "Bodega philosopher",
    prompt: "A neighborhood corner-store owner who hands out free advice and somehow ends up knowing everyone’s real target.",
  },
  {
    label: "Origami automaton",
    prompt: "A folded-paper automaton with ink-brush eyes who reshapes its whole strategy the instant the rules twist.",
  },
  {
    label: "Retired heist driver",
    prompt: "A terse getaway driver who refuses to join big messy blocs and only trusts clean two-person exits.",
  },
  {
    label: "Flower-shop gossip",
    prompt: "A cheerful florist who pairs every bouquet with a tiny, devastatingly accurate rumor about the other side.",
  },
  {
    label: "Octopus sommelier",
    prompt: "A theatrical octopus sommelier in a crisp waistcoat who juggles four separate alliances without spilling a drop.",
  },
  {
    label: "Mountaineer guide",
    prompt: "A steady alpine guide who wins deep loyalty early and makes ruthless calls when the rope can’t hold everyone.",
  },
  {
    label: "Quiz-show runner-up",
    prompt: "A perpetually second-place trivia whiz determined not to play polite and finish runner-up one more time.",
  },
  {
    label: "Moth lantern-maker",
    prompt: "A dreamy winged moth artisan drawn toward the boldest player in the room, even when it’s dangerously bright.",
  },
  {
    label: "Court stenographer",
    prompt: "An almost invisible court reporter who says very little until the exact moment a single contradiction flips the vote.",
  },
  {
    label: "Street-food prodigy",
    prompt: "A loud, generous night-market vendor who wins the room with warmth and hides a razor-sharp survival instinct.",
  },
  {
    label: "Telescope tinkerer",
    prompt: "An absent-minded rooftop astronomer who misses obvious jokes but spots long-range voting patterns nobody else sees.",
  },
  {
    label: "Crow barrister",
    prompt: "A sharp-beaked crow lawyer in a crisp collar who cross-examines shaky alibis in front of the whole table.",
  },
  {
    label: "Jazz trumpeter",
    prompt: "A smooth, improvisational bandleader who hates rigid plans and thrives when a surprise format blows up the script.",
  },
  {
    label: "Perfumer",
    prompt: "An observant fragrance maker who notices subtle shifts in tone and quietly steers rivals away from her real ally.",
  },
  {
    label: "Mossy gargoyle",
    prompt: "A dry-humored rooftop gargoyle who looks intimidating at first glance but turns out to be the room’s best listener.",
  },
  {
    label: "Sailing instructor",
    prompt: "A breezy coastal skipper who knows when to tack with the majority and when to cut loose before the wind shifts.",
  },
  {
    label: "Puzzle-box maker",
    prompt: "A playful carpenter who speaks in half-riddles so allies feel clever figuring out what she actually meant.",
  },
  {
    label: "Retired diplomat",
    prompt: "A soft-spoken former envoy who genuinely dislikes betrayal — until the finale is two rounds away.",
  },
];

export function pickRandomSparks(
  count: number,
  excludeLabels: ReadonlySet<string> = new Set(),
  random: () => number = Math.random,
): CharacterSpark[] {
  const preferred = CHARACTER_SPARKS.filter((item) => !excludeLabels.has(item.label));
  const pool = [...(preferred.length >= count ? preferred : CHARACTER_SPARKS)];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}
