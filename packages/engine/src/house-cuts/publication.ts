import { planCutDiscovery, type CutProposalBatch, type DiscoveryReport } from "./editorial";
import { validateCutSelection } from "./selection";
import type { CutSource } from "./source";
export interface PublishedHouseCut {
  id: string; title: string; context: string; angle: string; payoff: string | null;
  quotes: Array<{ name: string; text: string; sourceRef?: string }>;
  participants: Array<{ id: string; name: string }>;
  sourceRefs: string[]; replayHref: string | null;
}
export interface HouseCutsPublication {
  version: string; audience: CutSource["audience"]; cuts: PublishedHouseCut[];
}
export interface HouseCutsResponse {
  game: CutSource["game"]; audience: CutSource["audience"];
  status: "not_prepared" | "pending" | "ready" | "failed"; publication: HouseCutsPublication | null;
}
export function publishCutSelection(report: DiscoveryReport, selection: CutProposalBatch, version: string): HouseCutsPublication {
  const plan = planCutDiscovery(report.source, { maxCalls: 40, maxInputBytesPerCall: 32000, maxOutputTokensPerCall: 4000 });
  // Final cards bind directly to frozen source, never cached candidate context or URLs.
  const batch = validateCutSelection(selection, report);
  return { version, audience: report.source.audience, cuts: batch.candidates.map((c, i) => {
    const entries = report.source.evidence.filter(e => c.sourceRefs.includes(e.id));
    const ids = new Set(entries.flatMap(e => e.participantIds));
    const context = new Set(plan.windows.filter(w => w.evidence.some(e => c.sourceRefs.includes(e.id))).flatMap(w => w.evidence.map(e => e.id)));
    const replay = report.source.audience === "mystery" ? report.source.evidence.filter(e => context.has(e.id)).at(-1) : entries[0];
    return { id: `${version}-${i + 1}`, title: c.title, context: c.context, angle: c.angle,
      payoff: c.payoff, participants: report.source.cast.filter(p => ids.has(p.id)), sourceRefs: c.sourceRefs,
      replayHref: replay?.replayHref ?? null,
      quotes: c.quotes.map(q => {
        const source = entries.find(e => e.id === q.sourceRef)!;
        if (source.content.kind !== "dialogue") throw new Error("Invalid excerpt provenance");
        const speakerId = source.content.speakerId;
        const speaker = report.source.cast.find(p => p.id === speakerId);
        if (!speaker) throw new Error("Missing canonical Cut speaker");
        return { name: speaker.name, text: q.excerpt, sourceRef: q.sourceRef };
      }) };
  }) };
}

/**
 * Resolve verified opening replay links on read for existing published public
 * Influence cuts whose stored `replayHref` is null. Never mutates quotes,
 * sourceRefs, participants, already-resolved links, or historical cuts whose
 * cited opening evidence lacks a verified canonical anchor.
 */
export function hydrateInfluencePublicationReplayHrefs(
  publication: HouseCutsPublication,
  source: CutSource,
): HouseCutsPublication {
  if (source.game.kind !== "influence" || publication.audience !== "public" || source.audience !== "public") {
    return publication;
  }
  if (!publication.cuts.some(cut => cut.replayHref === null && cut.sourceRefs.length > 0)) {
    return publication;
  }
  const evidenceById = new Map(source.evidence.map(entry => [entry.id, entry] as const));
  let changed = false;
  const cuts = publication.cuts.map(cut => {
    if (cut.replayHref !== null || cut.sourceRefs.length === 0) return cut;
    if (cut.sourceRefs.some(ref => !evidenceById.has(ref))) return cut;
    const opening = source.evidence.find(entry => cut.sourceRefs.includes(entry.id));
    if (!opening?.replayHref) return cut;
    changed = true;
    return { ...cut, replayHref: opening.replayHref };
  });
  return changed ? { ...publication, cuts } : publication;
}
